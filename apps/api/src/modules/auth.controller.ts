import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Controller, ForbiddenException, Get, HttpCode, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { hash, verify } from '@node-rs/argon2';
import type { Response } from 'express';
import { z } from 'zod';
import { signToken } from '../common/access.guard.js';
import { config } from '../common/config.js';
import { audit, Auth, Authenticated, CurrentAuth, DocBody, Platform, Public, ZBody, type AppRequest } from '../common/http.js';
import { Db, type Tx } from '../database/db.js';
import { provisionTenant } from './provision.js';

export const emailField = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const passwordField = z.string().min(12, '12 caractères minimum').max(200);
const slug = z.string().trim().toLowerCase().max(100).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

const loginSchema = z.strictObject({ organization: slug, email: emailField, password: z.string().min(1).max(200) });
const platformLoginSchema = loginSchema.omit({ organization: true });
const passwordSchema = z.strictObject({ currentPassword: z.string().min(1).max(200), newPassword: passwordField });
const tenantSchema = z.strictObject({
  name: z.string().trim().min(2).max(200), slug, language: z.enum(['fr', 'ar', 'en']).default('fr'),
  admin: z.strictObject({ email: emailField, fullName: z.string().trim().min(2).max(200), password: passwordField }),
});

const COOKIE = 'oneai_refresh';
const ROTATION_GRACE_MS = 10_000; // deux onglets qui renouvellent en même temps
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const LoginLimit = () => Throttle({ default: { limit: () => config().loginRateLimit, ttl: 60_000 } });
// Même coût de calcul quand le compte n'existe pas, pour ne pas révéler les emails connus.
const dummyHash = hash(randomBytes(16).toString('hex'));
const badCredentials = () => new UnauthorizedException({ code: 'invalid_credentials', message: 'Identifiants incorrects' });

@ApiTags('Auth') @Controller('auth')
export class AuthController {
  constructor(private readonly db: Db) {}

  @Post('login') @HttpCode(200) @Public() @LoginLimit() @DocBody(loginSchema)
  async login(@ZBody(loginSchema) b: z.infer<typeof loginSchema>, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const tenant = await this.db.global((tx) => tx.one<{ id: string; status: string }>('SELECT * FROM tenant_by_slug($1)', [b.organization]));
    const user = tenant && await this.db.tenant(tenant.id, (tx) => tx.one('SELECT id, password_hash, is_active FROM users WHERE email = $1', [b.email]));
    const ok = await verify(user?.passwordHash ?? await dummyHash, b.password);
    const who = { tenantId: tenant?.id ?? '', userId: user?.id ?? null, requestId: req.requestId };
    if (!tenant || !user || !ok || !user.isActive || tenant.status !== 'active') {
      if (tenant) await this.db.tenant(tenant.id, (tx) => audit(tx, who, 'auth.login_failed', 'user', user?.id ?? null));
      throw badCredentials();
    }
    return this.db.tenant(tenant.id, async (tx) => {
      await tx.many('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
      await audit(tx, who, 'auth.login', 'user', user.id);
      return this.session(tx, res, tenant.id, user.id, randomUUID());
    });
  }

  @Post('refresh') @HttpCode(200) @Public()
  async refresh(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const parsed = this.readCookie(req);
    if (!parsed) throw new UnauthorizedException('Session absente');
    const session = await this.db.tenant(parsed.tenantId, async (tx) => {
      const t = await tx.one(
        `SELECT r.*, u.is_active, tn.status AS tenant_status FROM refresh_tokens r
         JOIN users u ON u.id = r.user_id JOIN tenants tn ON tn.id = r.tenant_id
         WHERE r.token_hash = $1 FOR UPDATE OF r`, [sha256(parsed.secret)]);
      if (!t || t.revokedAt || t.expiresAt < new Date() || !t.isActive || t.tenantStatus !== 'active') return null;
      if (t.rotatedAt && Date.now() - t.rotatedAt.getTime() > ROTATION_GRACE_MS) {
        // Un jeton déjà consommé revient : vol probable, toute la session est coupée.
        await tx.many('UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [t.familyId]);
        await audit(tx, { tenantId: t.tenantId, userId: t.userId, requestId: req.requestId }, 'auth.refresh_reuse', 'user', t.userId);
        return null;
      }
      await tx.many('UPDATE refresh_tokens SET rotated_at = coalesce(rotated_at, now()) WHERE id = $1', [t.id]);
      return this.session(tx, res, t.tenantId, t.userId, t.familyId);
    });
    if (!session) {
      this.clearCookie(res);
      throw new UnauthorizedException('Session expirée');
    }
    return session;
  }

  @Post('logout') @HttpCode(204) @Public()
  async logout(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const parsed = this.readCookie(req);
    if (parsed) {
      await this.db.tenant(parsed.tenantId, (tx) => tx.many(
        `UPDATE refresh_tokens SET revoked_at = now() WHERE revoked_at IS NULL
         AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`, [sha256(parsed.secret)]));
    }
    this.clearCookie(res);
  }

  @Get('me') @Authenticated() @ApiBearerAuth()
  async me(@CurrentAuth() auth: Auth) {
    const user = await this.db.tenant(auth.tenantId, (tx) => tx.one(
      `SELECT u.id, u.email, u.full_name, u.language, t.name AS tenant_name, t.slug AS tenant_slug
       FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = $1`, [auth.userId]));
    return { ...user, permissions: [...auth.permissions] };
  }

  @Post('password') @HttpCode(204) @Authenticated() @LoginLimit() @ApiBearerAuth() @DocBody(passwordSchema)
  async changePassword(@CurrentAuth() auth: Auth, @ZBody(passwordSchema) b: z.infer<typeof passwordSchema>) {
    await this.db.tenant(auth.tenantId, async (tx) => {
      const u = await tx.one('SELECT password_hash FROM users WHERE id = $1', [auth.userId]);
      if (!await verify(u.passwordHash, b.currentPassword)) throw new ForbiddenException('Mot de passe actuel incorrect');
      await tx.many('UPDATE users SET password_hash = $2 WHERE id = $1', [auth.userId, await hash(b.newPassword)]);
      await tx.many('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [auth.userId]);
      await audit(tx, auth, 'auth.password_change', 'user', auth.userId);
    });
  }

  private async session(tx: Tx, res: Response, tenantId: string, userId: string, familyId: string) {
    const secret = randomBytes(32).toString('base64url');
    await tx.many(
      `INSERT INTO refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
      [tenantId, userId, familyId, sha256(secret), config().refreshTtlSeconds]);
    res.cookie(COOKIE, `${tenantId}.${secret}`, { ...this.cookieOptions(), maxAge: config().refreshTtlSeconds * 1000 });
    return { accessToken: await signToken('tenant', userId, { tid: tenantId }), expiresIn: config().accessTtlSeconds };
  }
  private cookieOptions() {
    return { httpOnly: true, sameSite: 'strict' as const, secure: config().cookieSecure, path: '/api/v1/auth' };
  }
  private clearCookie(res: Response) { res.clearCookie(COOKIE, this.cookieOptions()); }
  private readCookie(req: AppRequest) {
    const m = /^([0-9a-f-]{36})\.([\w-]{43})$/.exec(String(req.cookies?.[COOKIE] ?? ''));
    return m && z.uuid().safeParse(m[1]).success ? { tenantId: m[1]!, secret: m[2]! } : null;
  }
}

@ApiTags('Plateforme SaaS') @Controller('platform')
export class PlatformController {
  constructor(private readonly db: Db) {}

  @Post('login') @HttpCode(200) @Public() @LoginLimit() @DocBody(platformLoginSchema)
  async login(@ZBody(platformLoginSchema) b: z.infer<typeof platformLoginSchema>) {
    const admin = await this.db.global((tx) => tx.one('SELECT id, password_hash FROM platform_admins WHERE email = $1', [b.email]));
    if (!await verify(admin?.passwordHash ?? await dummyHash, b.password) || !admin) throw badCredentials();
    return { accessToken: await signToken('platform', admin.id), expiresIn: config().accessTtlSeconds };
  }

  @Get('tenants') @Platform() @ApiBearerAuth()
  tenants() { return this.db.global((tx) => tx.many('SELECT * FROM platform_list_tenants()')); }

  @Post('tenants') @Platform() @ApiBearerAuth() @DocBody(tenantSchema)
  create(@ZBody(tenantSchema) b: z.infer<typeof tenantSchema>, @Req() req: AppRequest) {
    return provisionTenant(this.db, b, req.requestId);
  }
}
