import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { jwtVerify, SignJWT } from 'jose';
import { Db } from '../database/db.js';
import { config } from './config.js';
import { ACCESS, type Access, type AppRequest } from './http.js';

type Audience = 'tenant' | 'platform';
export const signToken = (audience: Audience, sub: string, claims: Record<string, unknown> = {}) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience(audience).setIssuer('oneai')
    .setIssuedAt().setExpirationTime(`${config().accessTtlSeconds}s`).sign(config().jwtSecret);

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const access = this.reflector.getAllAndOverride<Access | undefined>(ACCESS, [ctx.getHandler(), ctx.getClass()]);
    if (!access) throw new ForbiddenException('Route sans règle d’accès');
    if (access.kind === 'public') return true;

    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Authentification requise');
    const { payload } = await jwtVerify(token, config().jwtSecret, {
      audience: access.kind === 'platform' ? 'platform' : 'tenant', issuer: 'oneai', algorithms: ['HS256'],
    }).catch(() => { throw new UnauthorizedException('Session invalide ou expirée'); });

    if (access.kind === 'platform') {
      req.platformAdminId = payload.sub;
      return true;
    }
    // Droits relus à chaque requête : une désactivation ou un retrait de rôle est immédiat.
    const tenantId = payload.tid as string;
    const row = await this.db.tenant(tenantId, (tx) => tx.one<{ permissions: string[] }>(
      `SELECT coalesce(array_agg(DISTINCT rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}')::text[] AS permissions
       FROM users u JOIN tenants t ON t.id = u.tenant_id AND t.status = 'active'
       LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN role_permissions rp ON rp.role_id = ur.role_id
       WHERE u.id = $1 AND u.is_active GROUP BY u.id`, [payload.sub]));
    if (!row) throw new UnauthorizedException('Compte ou organisation inactif');
    req.auth = { tenantId, userId: payload.sub!, permissions: new Set(row.permissions), requestId: req.requestId };
    if (access.kind === 'permission' && !req.auth.permissions.has(access.permission)) throw new ForbiddenException('Permission insuffisante');
    return true;
  }
}
