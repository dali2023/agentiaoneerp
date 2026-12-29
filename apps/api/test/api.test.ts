import type { INestApplication } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../dist/app.js';

let app: INestApplication, base: string, owner: pg.Client, raw: pg.Client;
const PW = 'motdepasse-de-test-1';

async function call(method: string, path: string, o: { token?: string; body?: unknown; cookie?: string } = {}) {
  const res = await fetch(`${base}/api/v1${path}`, {
    method, body: o.body === undefined ? undefined : JSON.stringify(o.body),
    headers: { 'content-type': 'application/json', ...(o.token && { authorization: `Bearer ${o.token}` }), ...(o.cookie && { cookie: o.cookie }) },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}
const login = (organization: string, email: string, password = PW) => call('POST', '/auth/login', { body: { organization, email, password } });
const ok = async (p: ReturnType<typeof call>) => { const r = await p; if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`); return r.body; };

let platform: string, A: string, B: string, tenantA: string, tenantB: string, rep: string, repId: string, viewer: string, stages: any[];

beforeAll(async () => {
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  owner = new pg.Client(process.env.TEST_OWNER_URL); await owner.connect();
  raw = new pg.Client(process.env.DATABASE_URL); await raw.connect();
  await owner.query('INSERT INTO platform_admins (email, password_hash) VALUES ($1,$2)', ['root@saas.example', await hash(PW)]);
  platform = (await ok(call('POST', '/platform/login', { body: { email: 'root@saas.example', password: PW } }))).accessToken;
  const mk = (slug: string) => ok(call('POST', '/platform/tenants', { token: platform, body: { name: slug, slug, admin: { email: 'admin@x.example', fullName: 'Admin', password: PW } } }));
  tenantA = (await mk('alpha')).id; tenantB = (await mk('beta')).id;
  A = (await ok(login('alpha', 'admin@x.example'))).accessToken;
  B = (await ok(login('beta', 'admin@x.example'))).accessToken;
  const user = (email: string, role: string) => ok(call('POST', '/users', { token: A, body: { email, fullName: email, password: PW, roles: [role] } }));
  repId = (await user('rep@x.example', 'sales_rep')).id;
  await user('viewer@x.example', 'viewer');
  rep = (await ok(login('alpha', 'rep@x.example'))).accessToken;
  viewer = (await ok(login('alpha', 'viewer@x.example'))).accessToken;
  stages = (await ok(call('GET', '/reference', { token: A }))).stages;
});
afterAll(async () => { await app?.close(); await raw?.end(); await owner?.end(); });

let n = 0;
const company = async (token: string, body: object = {}) => ok(call('POST', '/companies', { token, body: { name: `Zone ${String.fromCharCode(97 + n)}${n++ * 7919} unique`, confirmDuplicate: true, ...body } }));
const prospect = async (token: string, body: object = {}) => ok(call('POST', '/prospects', { token, body: { companyId: (await company(token)).id, ...body } }));

describe('REC-001 / REC-016 : isolation des organisations', () => {
  test('chaque table portant tenant_id a un RLS forcé et une politique', async () => {
    const { rows } = await owner.query(
      `SELECT c.relname FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
       WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
         AND NOT (c.relrowsecurity AND c.relforcerowsecurity AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))`);
    expect(rows).toEqual([]);
  });

  test('le rôle applicatif ne voit rien sans contexte et ne peut pas écrire chez autrui', async () => {
    await company(A);
    const role = await raw.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    for (const t of ['companies', 'users', 'tenants', 'audit_logs']) expect((await raw.query(`SELECT * FROM ${t}`)).rowCount).toBe(0);
    await raw.query('BEGIN');
    await raw.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);
    await expect(raw.query("INSERT INTO companies (tenant_id, name, normalized_name) VALUES ($1,'x','x')", [tenantA])).rejects.toThrow(/row-level security/);
    await raw.query('ROLLBACK');
    expect((await raw.query('SELECT * FROM companies')).rowCount).toBe(0);
  });

  test('aucun accès croisé par API : lecture, modification, rattachement', async () => {
    const c = await company(A), p = await prospect(A);
    const o = await ok(call('POST', '/opportunities', { token: A, body: { prospectId: p.id, title: 'Projet' } }));
    for (const path of [`/companies/${c.id}`, `/prospects/${p.id}`, `/activities?prospectId=${p.id}`]) expect((await call('GET', path, { token: B })).status).toBe(404);
    expect((await call('PATCH', `/companies/${c.id}`, { token: B, body: { name: 'pirate' } })).status).toBe(404);
    expect((await call('PATCH', `/opportunities/${o.id}`, { token: B, body: { title: 'pirate' } })).status).toBe(404);
    expect((await call('POST', '/prospects', { token: B, body: { companyId: c.id } })).status).toBe(422);
    expect((await call('POST', '/contacts', { token: B, body: { companyId: c.id, fullName: 'X Y' } })).status).toBe(422);
    const pb = await prospect(B);
    expect((await call('PATCH', `/prospects/${pb.id}`, { token: B, body: { assignedTo: repId } })).status).toBe(422);
    expect((await call('PATCH', `/users/${repId}`, { token: B, body: { isActive: false } })).status).toBe(404);
    expect((await call('GET', '/companies?pageSize=100', { token: B })).body.items.map((x: any) => x.id)).not.toContain(c.id);
  });
});

describe('authentification', () => {
  test('même réponse pour un mauvais mot de passe, un compte ou une organisation inconnus', async () => {
    const rs = await Promise.all([login('alpha', 'admin@x.example', 'mauvais'), login('alpha', 'inconnu@x.example'), login('nulle-part', 'admin@x.example')]);
    for (const r of rs) { expect(r.status).toBe(401); expect(r.body.error.code).toBe('invalid_credentials'); }
  });

  test('un jeton d’une audience n’ouvre pas l’autre', async () => {
    expect((await call('GET', '/companies', { token: platform })).status).toBe(401);
    expect((await call('GET', '/platform/tenants', { token: A })).status).toBe(401);
    expect((await call('GET', '/companies')).status).toBe(401);
    expect((await call('GET', '/platform/tenants', { token: platform })).body.map((t: any) => t.slug)).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  test('rotation du jeton, puis coupure de la session si un ancien jeton est rejoué', async () => {
    const first = (await login('alpha', 'admin@x.example')).cookie!;
    const second = await call('POST', '/auth/refresh', { cookie: first });
    expect(second.status).toBe(200);
    expect(second.cookie).not.toBe(first);
    expect((await call('POST', '/auth/refresh', { cookie: first })).status).toBe(200); // délai de grâce multi-onglets
    await owner.query("UPDATE refresh_tokens SET rotated_at = rotated_at - interval '1 minute' WHERE rotated_at IS NOT NULL");
    expect((await call('POST', '/auth/refresh', { cookie: first })).status).toBe(401);
    expect((await call('POST', '/auth/refresh', { cookie: second.cookie })).status).toBe(401);
  });

  test('la déconnexion révoque la session', async () => {
    const { cookie } = await login('alpha', 'admin@x.example');
    expect((await call('POST', '/auth/logout', { cookie })).status).toBe(204);
    expect((await call('POST', '/auth/refresh', { cookie })).status).toBe(401);
  });
});

describe('REC-002 : rôles et permissions', () => {
  test('le lecteur lit tout mais n’écrit rien', async () => {
    const p = await prospect(A);
    expect((await call('GET', `/prospects/${p.id}`, { token: viewer })).status).toBe(200);
    expect((await call('POST', '/companies', { token: viewer, body: { name: 'Interdit' } })).status).toBe(403);
    expect((await call('GET', '/audit-logs', { token: viewer })).status).toBe(403);
    expect((await call('GET', '/users', { token: viewer })).status).toBe(403);
  });

  test('le commercial ne voit que son portefeuille et ne réaffecte pas', async () => {
    const mine = await prospect(rep), other = await prospect(A);
    expect(mine.assignedTo).toBe(repId);
    const ids = (await ok(call('GET', '/prospects?pageSize=100', { token: rep }))).items.map((x: any) => x.id);
    expect(ids).toContain(mine.id); expect(ids).not.toContain(other.id);
    expect((await call('GET', `/prospects/${other.id}`, { token: rep })).status).toBe(404);
    expect((await call('POST', `/prospects/${other.id}/score`, { token: rep, body: {} })).status).toBe(404);
    expect((await call('POST', '/opportunities', { token: rep, body: { prospectId: other.id, title: 'Vol' } })).status).toBe(404);
    expect((await call('PATCH', `/prospects/${mine.id}`, { token: rep, body: { assignedTo: null } })).status).toBe(403);
    expect((await ok(call('GET', '/reports/dashboard', { token: rep }))).prospects.total).toBe(ids.length);
  });

  test('désactivation immédiate, et un admin ne peut pas se retirer ses droits', async () => {
    const { id } = await ok(call('POST', '/users', { token: A, body: { email: 'tmp@x.example', fullName: 'Tmp', password: PW, roles: ['viewer'] } }));
    const s = await login('alpha', 'tmp@x.example');
    await ok(call('PATCH', `/users/${id}`, { token: A, body: { isActive: false } }));
    expect((await call('GET', '/companies', { token: s.body.accessToken })).status).toBe(401);
    expect((await call('POST', '/auth/refresh', { cookie: s.cookie })).status).toBe(401);
    const me = await ok(call('GET', '/auth/me', { token: A }));
    expect((await call('PATCH', `/users/${me.id}`, { token: A, body: { roles: ['viewer'] } })).status).toBe(403);
  });
});

describe('REC-005 : doublons', () => {
  test('exact, probable, puis création confirmée', async () => {
    await ok(call('POST', '/companies', { token: A, body: { name: 'Société Tunisienne de Câblage SARL', countryCode: 'TN', website: 'https://www.cablage.example' } }));
    const dup = (body: object) => call('POST', '/companies', { token: A, body });
    for (const [body, match] of [
      [{ name: 'TUNISIENNE DE CABLAGE', countryCode: 'TN' }, 'exact'],
      [{ name: 'Tout autre nom', website: 'http://cablage.example/contact' }, 'exact'],
      [{ name: 'Tunisienne du Cablage', countryCode: 'TN' }, 'probable'],
    ] as const) {
      const r = await dup(body);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: 'possible_duplicate', details: { duplicates: [{ match }] } });
    }
    expect((await dup({ name: 'TUNISIENNE DE CABLAGE', countryCode: 'TN', confirmDuplicate: true })).status).toBe(201);
  });
});

describe('REC-006 : score explicable', () => {
  test('justificatif exigé, calcul historisé, retrait d’une donnée', async () => {
    const p = await prospect(A), url = `/prospects/${p.id}/score`;
    expect((await call('POST', url, { token: A, body: { assessments: [{ criterion: 'financial', value: 90, status: 'confirmed' }] } })).status).toBe(400);
    const r = await ok(call('POST', url, { token: A, body: { assessments: [{ criterion: 'fit', value: 80, status: 'confirmed', evidence: 'Entretien' }, { criterion: 'need', value: 50 }] } }));
    expect(r).toMatchObject({ score: 30, grade: 'D', confidence: 31 });
    await ok(call('POST', url, { token: A, body: { assessments: [{ criterion: 'need', value: null }] } }));
    const full = await ok(call('GET', `/prospects/${p.id}`, { token: A }));
    expect(full.score).toBe(20);
    expect(full.scores.map((s: any) => s.score)).toEqual([20, 30]);
    expect(full.scores[0].missing).toContain('need');
  });

  test('les pondérations doivent totaliser 100', async () => {
    const w = { fit: 30, need: 20, financial: 15, decision_maker: 15, project: 15, strategic: 10 };
    expect((await call('PUT', '/scoring/weights', { token: B, body: w })).status).toBe(400);
    expect((await call('PUT', '/scoring/weights', { token: B, body: { ...w, fit: 25 } })).status).toBe(200);
    expect((await call('PUT', '/scoring/weights', { token: rep, body: { ...w, fit: 25 } })).status).toBe(403);
  });
});

describe('REC-011 / REC-012 : pipeline et tâches', () => {
  test('les 12 étapes, déplacement, motif de perte, réouverture', async () => {
    expect(stages).toHaveLength(12);
    const id = (key: string) => stages.find((s) => s.key === key).id;
    const p = await prospect(A);
    const o = await ok(call('POST', '/opportunities', { token: A, body: { prospectId: p.id, title: 'ERP', amount: 1500.125 } }));
    expect(o).toMatchObject({ stageId: id('detected'), amount: 1500.125, probability: 5 });
    const move = (body: object) => call('PATCH', `/opportunities/${o.id}`, { token: A, body });
    expect((await move({ stageId: id('lost') })).status).toBe(422);
    const lost = await ok(move({ stageId: id('lost'), lossReason: 'Budget' }));
    expect(lost).toMatchObject({ probability: 0, lossReason: 'Budget' }); expect(lost.closedAt).toBeTruthy();
    expect(await ok(move({ stageId: id('proposal') }))).toMatchObject({ probability: 60, lossReason: null, closedAt: null });
    expect((await ok(call('GET', `/activities?prospectId=${p.id}`, { token: A }))).items).toHaveLength(2);
  });

  test('les montants ne sont pas additionnés entre devises', async () => {
    const p = await prospect(B);
    for (const [amount, currency] of [[100, 'TND'], [50, 'TND'], [70, 'USD']]) await ok(call('POST', '/opportunities', { token: B, body: { prospectId: p.id, title: 'Offre', amount, currency, probability: 50 } }));
    const d = await ok(call('GET', '/reports/dashboard', { token: B }));
    expect(d.pipeline).toEqual([{ currency: 'TND', total: 150, weighted: 75, count: 2 }, { currency: 'USD', total: 70, weighted: 35, count: 1 }]);
  });

  test('tâche créée, terminée, rouverte', async () => {
    const t = await ok(call('POST', '/tasks', { token: rep, body: { title: 'Relancer', dueAt: '2027-01-05T09:00:00+01:00' } }));
    expect((await ok(call('PATCH', `/tasks/${t.id}`, { token: rep, body: { status: 'done' } }))).completedAt).toBeTruthy();
    expect((await ok(call('PATCH', `/tasks/${t.id}`, { token: rep, body: { status: 'open' } }))).completedAt).toBeNull();
  });
});

describe('REC-017 : audit et conventions API', () => {
  test('actions tracées, journal non modifiable par l’application', async () => {
    const c = await company(A);
    const logs = await ok(call('GET', `/audit-logs?entityId=${c.id}`, { token: A }));
    expect(logs.items).toMatchObject([{ action: 'company.create', userName: 'Admin' }]);
    await expect(raw.query('UPDATE audit_logs SET action = $1', ['x'])).rejects.toThrow(/permission denied/);
    await expect(raw.query('DELETE FROM audit_logs')).rejects.toThrow(/permission denied/);
  });

  test('erreurs normalisées', async () => {
    const r = await call('POST', '/companies', { token: A, body: { name: 'Site piégé', website: 'javascript:alert(1)', tenantId: tenantB } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatchObject({ code: 'validation_error', requestId: expect.any(String) });
    expect((await call('GET', '/companies/pas-un-uuid', { token: A })).status).toBe(400);
    expect((await call('GET', "/companies?q=%25'%3B--", { token: A })).status).toBe(200);
    expect((await call('GET', '/rien', { token: A })).status).toBe(404);
  });

  test('chaque route documentée est protégée, sauf la liste publique', async () => {
    const doc = await (await fetch(`${base}/api/openapi.json`)).json();
    const open: string[] = [];
    for (const [path, ops] of Object.entries<any>(doc.paths)) for (const m of Object.keys(ops)) {
      const res = await fetch(base + path.replace('{id}', tenantA).replace('{provider}', 'openai'), { method: m.toUpperCase() });
      if (res.status !== 401) open.push(`${m} ${path}`);
    }
    expect(open.sort()).toEqual(['get /api/v1/forms/{key}', 'get /api/v1/health', 'get /api/v1/unsubscribe/{token}', 'post /api/v1/auth/login', 'post /api/v1/auth/logout', 'post /api/v1/forms/{key}', 'post /api/v1/platform/login', 'post /api/v1/unsubscribe/{token}']);
  });
});
