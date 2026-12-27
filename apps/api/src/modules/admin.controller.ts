import { BadRequestException, Controller, ForbiddenException, Get, Patch, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { audit, Auth, Authenticated, CurrentAuth, DocBody, DocQuery, found, Id, like, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { DEFAULT_ROLES } from '../common/permissions.js';
import { Db } from '../database/db.js';
import { emailField, passwordField } from './auth.controller.js';
import { insertUser, setRoles } from './provision.js';
import { CRITERIA } from './scoring.js';

const roles = z.array(z.enum(Object.keys(DEFAULT_ROLES) as [keyof typeof DEFAULT_ROLES])).min(1);
const language = z.enum(['fr', 'ar', 'en']);
const userCreate = z.strictObject({ email: emailField, fullName: z.string().trim().min(2).max(200), password: passwordField, language: language.default('fr'), roles });
const userPatch = z.strictObject({ fullName: z.string().trim().min(2).max(200).optional(), language: language.optional(), isActive: z.boolean().optional(), roles: roles.optional() });
const auditQuery = pageQuery.extend({ entityType: z.string().max(50).optional(), entityId: z.uuid().optional() });
const marketBody = z.strictObject({
  name: z.string().trim().min(2).max(200), description: optionalText(5000),
  countryCodes: z.array(z.string().length(2)).max(60).optional(), sectorKeys: z.array(z.string().max(40)).max(60).optional(),
  keywords: z.array(z.string().trim().min(1).max(100)).max(100).optional(), isPriority: z.boolean().optional(),
});
const weightsBody = z.strictObject(Object.fromEntries(CRITERIA.map((c) => [c, z.number().int().min(0).max(100)])) as Record<(typeof CRITERIA)[number], z.ZodNumber>)
  .refine((w) => Object.values(w).reduce((a, b) => a + b, 0) === 100, 'La somme des pondérations doit être égale à 100');

@ApiTags('Utilisateurs') @ApiBearerAuth() @Controller('users')
export class UsersController {
  constructor(private readonly db: Db) {}

  @Get() @Require('users:read') @DocQuery(pageQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    const where = new Where();
    if (q.q) where.add('(u.full_name ILIKE ? OR u.email ILIKE ?)', like(q.q), like(q.q));
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `u.id, u.email, u.full_name, u.language, u.is_active, u.last_login_at,
        ARRAY(SELECT r.key FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id ORDER BY r.key)::text[] AS roles`,
      from: 'users u', where, orderBy: 'u.full_name, u.id', ...q,
    }));
  }

  @Post() @Require('users:manage') @DocBody(userCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(userCreate) b: z.infer<typeof userCreate>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const id = await insertUser(tx, auth.tenantId, b);
      await audit(tx, auth, 'user.create', 'user', id, { email: b.email, roles: b.roles });
      return { id };
    });
  }

  @Patch(':id') @Require('users:manage') @DocBody(userPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(userPatch) b: z.infer<typeof userPatch>) {
    // Empêche un administrateur de se retirer lui-même l'accès, donc de laisser l'organisation sans administrateur.
    if (id === auth.userId && (b.roles || b.isActive === false)) throw new ForbiddenException('Vous ne pouvez pas modifier vos propres droits');
    const { roles: newRoles, ...fields } = b;
    return this.db.tenant(auth.tenantId, async (tx) => {
      found(await patch(tx, 'users', id, fields, false));
      if (newRoles) await setRoles(tx, auth.tenantId, id, newRoles);
      if (b.isActive === false) await tx.many('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
      await audit(tx, auth, 'user.update', 'user', id, b);
      return { id };
    });
  }
}

@ApiTags('Référentiels') @ApiBearerAuth() @Controller()
export class ReferenceController {
  constructor(private readonly db: Db) {}

  @Get('reference') @Authenticated()
  reference(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      countries: await tx.many('SELECT * FROM countries ORDER BY name_fr'),
      sectors: await tx.many('SELECT * FROM sectors ORDER BY name_fr'),
      stages: await tx.many('SELECT id, key, name, position, kind, probability FROM pipeline_stages ORDER BY position'),
      weights: (await tx.one('SELECT weights FROM scoring_configs')).weights,
    }));
  }

  @Put('scoring/weights') @Require('scoring:manage') @DocBody(weightsBody)
  weights(@CurrentAuth() auth: Auth, @ZBody(weightsBody) b: z.infer<typeof weightsBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const before = await tx.one('SELECT weights FROM scoring_configs');
      await tx.many('UPDATE scoring_configs SET weights = $1, updated_at = now()', [JSON.stringify(b)]);
      await audit(tx, auth, 'scoring.weights', null, null, { before: before.weights, after: b });
      return b;
    });
  }

  @Get('markets') @Require('companies:read')
  markets(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, (tx) => tx.many(
      `SELECT m.*, (SELECT count(*)::int FROM prospects p WHERE p.market_id = m.id) AS prospect_count FROM markets m ORDER BY is_priority DESC, name`));
  }

  @Post('markets') @Require('markets:manage') @DocBody(marketBody)
  createMarket(@CurrentAuth() auth: Auth, @ZBody(marketBody) b: z.infer<typeof marketBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.checkRefs(tx, b);
      const m = (await tx.one(
        `INSERT INTO markets (tenant_id, name, description, country_codes, sector_keys, keywords, is_priority) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [auth.tenantId, b.name, b.description ?? null, b.countryCodes ?? [], b.sectorKeys ?? [], b.keywords ?? [], b.isPriority ?? false]));
      await audit(tx, auth, 'market.create', 'market', m.id, b);
      return m;
    });
  }

  @Patch('markets/:id') @Require('markets:manage') @DocBody(marketBody.partial())
  updateMarket(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(marketBody.partial()) b: Partial<z.infer<typeof marketBody>>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.checkRefs(tx, b);
      const m = found(await patch(tx, 'markets', id, b, false));
      await audit(tx, auth, 'market.update', 'market', id, b);
      return m;
    });
  }

  // Les tableaux PostgreSQL n'ont pas de clé étrangère : contrôle explicite.
  private async checkRefs(tx: Parameters<Parameters<Db['tenant']>[1]>[0], b: { countryCodes?: string[]; sectorKeys?: string[] }) {
    const r = await tx.one(
      `SELECT NOT EXISTS (SELECT unnest($1::text[]) EXCEPT SELECT code::text FROM countries)
          AND NOT EXISTS (SELECT unnest($2::text[]) EXCEPT SELECT key::text FROM sectors) AS ok`, [b.countryCodes ?? [], b.sectorKeys ?? []]);
    if (!r.ok) throw new BadRequestException('Pays ou secteur inconnu');
  }

  @Get('audit-logs') @Require('audit:read') @DocQuery(auditQuery)
  audit(@CurrentAuth() auth: Auth, @ZQuery(auditQuery) q: z.infer<typeof auditQuery>) {
    const where = new Where();
    if (q.q) where.add('a.action ILIKE ?', like(q.q));
    if (q.entityType) where.add('a.entity_type = ?', q.entityType);
    if (q.entityId) where.add('a.entity_id = ?', q.entityId);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 'a.*, u.full_name AS user_name', from: 'audit_logs a LEFT JOIN users u ON u.id = a.user_id', where, orderBy: 'a.created_at DESC, a.id', ...q,
    }));
  }
}
