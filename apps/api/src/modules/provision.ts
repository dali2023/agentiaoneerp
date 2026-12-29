import { randomUUID } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import type { Db, Tx } from '../database/db.js';
import { audit } from '../common/http.js';
import { DEFAULT_ROLES, DEFAULT_STAGES } from '../common/permissions.js';
import { DEFAULT_CHECKLIST, DEFAULT_POINTS } from '../leads/leads.js';
import { DEFAULT_WEIGHTS } from './scoring.js';

export interface NewTenant { name: string; slug: string; language: string; admin: { email: string; fullName: string; password: string } }

export async function insertUser(tx: Tx, tenantId: string, u: { email: string; fullName: string; password: string; language: string; roles: string[] }): Promise<string> {
  const { id } = (await tx.one<{ id: string }>(
    'INSERT INTO users (tenant_id, email, full_name, password_hash, language) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [tenantId, u.email, u.fullName, await hash(u.password), u.language]))!;
  await setRoles(tx, tenantId, id, u.roles);
  return id;
}

export async function setRoles(tx: Tx, tenantId: string, userId: string, roles: string[]) {
  await tx.many('DELETE FROM user_roles WHERE user_id = $1', [userId]);
  await tx.many('INSERT INTO user_roles (tenant_id, user_id, role_id) SELECT $1, $2, id FROM roles WHERE key = ANY($3)', [tenantId, userId, roles]);
}

/** Crée l'organisation, ses rôles, son pipeline, ses pondérations et son administrateur, en une transaction. */
export function provisionTenant(db: Db, input: NewTenant, requestId: string): Promise<{ id: string; adminId: string }> {
  const id = randomUUID();
  return db.tenant(id, async (tx) => {
    await tx.many('INSERT INTO tenants (id, name, slug, default_language) VALUES ($1,$2,$3,$4)', [id, input.name, input.slug, input.language]);
    for (const [key, permissions] of Object.entries(DEFAULT_ROLES)) {
      await tx.many(
        `WITH r AS (INSERT INTO roles (tenant_id, key) VALUES ($1,$2) RETURNING id)
         INSERT INTO role_permissions (tenant_id, role_id, permission) SELECT $1, r.id, p FROM r, unnest($3::text[]) p`, [id, key, permissions]);
    }
    for (const [i, [key, kind, probability]] of DEFAULT_STAGES.entries()) {
      await tx.many('INSERT INTO pipeline_stages (tenant_id, key, position, kind, probability) VALUES ($1,$2,$3,$4,$5)', [id, key, i + 1, kind, probability]);
    }
    await tx.many('INSERT INTO scoring_configs (tenant_id, weights) VALUES ($1,$2)', [id, JSON.stringify(DEFAULT_WEIGHTS)]);
    await tx.many('INSERT INTO ai_settings (tenant_id) VALUES ($1)', [id]);
    await tx.many('INSERT INTO email_settings (tenant_id) VALUES ($1)', [id]);
    await tx.many('INSERT INTO lead_settings (tenant_id, points, checklist) VALUES ($1,$2,$3)', [id, JSON.stringify(DEFAULT_POINTS), JSON.stringify(DEFAULT_CHECKLIST)]);
    const adminId = await insertUser(tx, id, { ...input.admin, language: input.language, roles: ['tenant_admin'] });
    await audit(tx, { tenantId: id, userId: null, requestId }, 'tenant.create', 'tenant', id, { slug: input.slug });
    return { id, adminId };
  });
}
