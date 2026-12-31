import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../dist/app.js';
import { Db } from '../dist/database/db.js';
import { provisionTenant } from '../dist/modules/provision.js';
import { forecastConfidence } from '../dist/reports/report.js';
import { tick } from '../dist/tenders/jobs.js';

const PW = 'motdepasse-de-test-1', TZ = 'Africa/Tunis';
let app: INestApplication, base: string, db: any, owner: pg.Client, A: string, B: string, rep: string, viewer: string, T: string, repId: string, adminId: string;
const P: Record<string, string> = {}, stage: Record<string, string> = {};
async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const JUNE = `from=2026-06-01&to=2026-06-30&timeZone=${TZ}`;
const report = async (token = A, q = JUNE) => (await call('GET', `/reports?${q}`, token)).body;
/** Affaire datée à la main : l'API horodate toujours à maintenant. */
async function opp(p: string, s: string, created: string, closed: string | null, o: { amount?: number | null; currency?: string; by?: string; reason?: string; probability?: number; expected?: string } = {}) {
  await owner.query('INSERT INTO opportunities (tenant_id, prospect_id, title, stage_id, amount, currency, probability, created_at, closed_at, assigned_to, loss_reason, expected_close_on) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [T, P[p], `Affaire ${p}`, stage[s], o.amount === undefined ? 1000 : o.amount, o.currency ?? 'TND', o.probability ?? 50, created, closed, o.by ?? adminId, o.reason ?? null, o.expected ?? null]);
}

beforeAll(async () => {
  app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); db = new Db();
  owner = new pg.Client(process.env.TEST_OWNER_URL); await owner.connect();
  const login = async (organization: string, email: string) => (await (await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organization, email, password: PW }) })).json()).accessToken;
  for (const slug of ['rep-a', 'rep-b']) { const t = await provisionTenant(db, { name: slug, slug, language: 'fr', admin: { email: 'a@x.example', fullName: 'Admin', password: PW } }, 't'); if (slug === 'rep-a') { T = t.id; adminId = t.adminId; } }
  A = await login('rep-a', 'a@x.example'); B = await login('rep-b', 'a@x.example');
  repId = (await call('POST', '/users', A, { email: 'r@x.example', fullName: 'Rania', password: PW, language: 'fr', roles: ['sales_rep'] })).body.id;
  await call('POST', '/users', A, { email: 'v@x.example', fullName: 'Lecteur', password: PW, language: 'fr', roles: ['viewer'] });
  rep = await login('rep-a', 'r@x.example'); viewer = await login('rep-a', 'v@x.example');
  await owner.query("SELECT set_config('app.tenant_id', $1, false)", [T]);
  for (const s of (await owner.query('SELECT id, key FROM pipeline_stages WHERE tenant_id = $1', [T])).rows) stage[s.key] = s.id;
  for (const [name, countryCode, sectorKey, by, created] of [['Un', 'TN', 'health', adminId, '2026-06-10T10:00Z'], ['Deux', 'TN', 'finance', repId, '2026-06-30T22:30Z'], ['Trois', 'CD', 'health', repId, '2026-06-30T23:30Z'], ['Quatre', 'CD', 'health', adminId, '2026-05-20T10:00Z']] as const) {
    const c = (await call('POST', '/companies', A, { name, countryCode, sectorKey })).body;
    P[name] = (await call('POST', '/prospects', A, { companyId: c.id, assignedTo: by })).body.id;
    await owner.query('UPDATE prospects SET created_at = $2 WHERE id = $1', [P[name], created]);
  }
});
afterAll(async () => { await app?.close(); await db?.onModuleDestroy(); await owner?.end(); });

test('période : jours entiers du fuseau choisi, comparés à la période précédente', async () => {
  const r = await report();
  // Tunis est à UTC+1 : 22 h 30 UTC le 30 est encore en juin, 23 h 30 UTC ne l'est plus.
  expect(r.indicators.prospectsNew).toEqual({ current: 2, previous: 1 });
  expect([r.previousFrom, r.previousTo]).toEqual(['2026-05-02', '2026-05-31']);
  expect((await report(A, 'from=2026-06-01&to=2026-06-30')).indicators.prospectsNew.current).toBe(3); // en UTC
  const points = r.breakdown.trend.points;
  expect(points).toHaveLength(30); expect(points.at(-1)).toMatchObject({ on: '2026-06-30', prospectsNew: 1 });
  expect(points.reduce((s: number, p: any) => s + p.prospectsNew, 0)).toBe(2);
  const year = await report(A, `from=2026-01-15&to=2026-12-31&timeZone=${TZ}`);
  expect(year.breakdown.trend.unit).toBe('month'); expect(year.breakdown.trend.points).toHaveLength(12); expect(year.breakdown.trend.points[0].on).toBe('2026-01-15');
  for (const bad of ['from=2026-06-30&to=2026-06-01', 'from=2020-01-01&to=2026-01-01', 'from=2026-06-01&to=2026-06-30&timeZone=Mars/Base', 'from=hier&to=2026-06-01']) expect((await call('GET', `/reports?${bad}`, A)).status).toBe(400);
});

test('affaires : taux de réussite, délai, devises séparées, motifs de perte', async () => {
  await opp('Un', 'won', '2026-06-01T10:00Z', '2026-06-11T10:00Z', { amount: 5000 });
  await opp('Deux', 'won', '2026-05-12T10:00Z', '2026-06-01T10:00Z', { amount: 700, currency: 'EUR', by: repId });
  await opp('Quatre', 'lost', '2026-05-12T10:00Z', '2026-06-05T10:00Z', { reason: 'Prix trop élevé' });
  await opp('Quatre', 'lost', '2026-05-12T10:00Z', '2026-06-06T10:00Z', { reason: 'prix trop élevé ', by: repId });
  await opp('Quatre', 'lost', '2026-05-02T10:00Z', '2026-05-06T10:00Z', { reason: 'Budget' });
  const r = await report(), i = r.indicators;
  expect(i.won).toEqual({ current: 2, previous: 0 }); expect(i.lost).toEqual({ current: 2, previous: 1 });
  expect(i.winRate).toEqual({ current: 50, previous: 0, basis: 4 });
  expect(i.cycleDays).toEqual({ current: 15, previous: null, basis: 2 }); // (10 + 20) / 2 ; aucun gain avant : inconnu, pas zéro
  expect(i.prospectConversion).toEqual({ current: 100, previous: 100, basis: 2 });
  expect(i.amounts.won).toEqual([{ currency: 'EUR', current: 700, previous: 0, withoutAmount: 0 }, { currency: 'TND', current: 5000, previous: 0, withoutAmount: 0 }]);
  expect(r.breakdown.lossReasons).toEqual([{ reason: 'Prix trop élevé', count: 2 }]);
  expect(r.breakdown.byUser.find((u: any) => u.key === repId)).toMatchObject({ name: 'Rania', won: 1, lost: 1, winRate: 50, amounts: [{ currency: 'EUR', won: 700, weighted: 0 }] });
  expect(r.breakdown.byCountry.find((c: any) => c.key === 'CD')).toMatchObject({ prospects: 0, won: 0, lost: 2, winRate: 0 });
  expect(r.breakdown.bySector.find((c: any) => c.key === 'finance')).toMatchObject({ prospects: 1, won: 1, winRate: 100 });
});

test('filtres et périmètre : un commercial ne voit que ses chiffres', async () => {
  const mine = await report(rep, `${JUNE}&assignedTo=${adminId}`);
  expect(mine).toMatchObject({ scope: 'own', filters: { assignedTo: repId } });
  expect(mine.indicators.won.current).toBe(1); expect(mine.indicators.prospectsNew.current).toBe(1);
  expect(mine.breakdown.byUser.map((u: any) => u.key)).toEqual([repId]);
  expect(mine.breakdown).toMatchObject({ ai: null, targets: null });
  const health = await report(A, `${JUNE}&sector=health`);
  expect(health.indicators.prospectsNew.current).toBe(1); expect(health.indicators.won.current).toBe(1);
  expect(health.indicators).toMatchObject({ leadsNew: null, tendersDetected: null }); // sans secteur connu, pas de chiffre trompeur
  expect((await report(A, `${JUNE}&country=CD`)).indicators.lost.current).toBe(2);
  expect((await report(A, `${JUNE}&assignedTo=${repId}`)).indicators.won.current).toBe(1);
  const other = await report(B);
  expect(other.indicators).toMatchObject({ prospectsNew: { current: 0, previous: 0 }, winRate: { current: null, basis: 0 } });
  expect((await report(viewer)).indicators.won.current).toBe(2);
});

test('qualification : datée une seule fois, quel que soit le chemin', async () => {
  const today = new Date().toISOString().slice(0, 10), q = `from=${today}&to=${today}`;
  await call('PATCH', `/prospects/${P.Un}`, A, { status: 'qualified' });
  const at = async () => (await owner.query('SELECT qualified_at FROM prospects WHERE id = $1', [P.Un])).rows[0].qualified_at.getTime();
  const first = await at();
  await call('PATCH', `/prospects/${P.Un}`, A, { status: 'watch' }); await call('PATCH', `/prospects/${P.Un}`, A, { status: 'qualified' });
  expect(await at()).toBe(first);
  const r = await report(A, q);
  expect(r.indicators.prospectsQualified.current).toBe(1); expect(r.indicators.undatedQualified).toBe(0);
  expect(r.breakdown.targets.find((t: any) => t.key === 'qualified')).toMatchObject({ value: 1, target: 200 });
  expect(r.breakdown.targets.find((t: any) => t.key === 'prepared').value).toBeNull(); // aucune relance : pas de taux
});

test('prévision : hypothèses, échéances absentes ou dépassées à part, confiance', async () => {
  const next = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  await opp('Un', 'proposal', '2026-06-02T10:00Z', null, { amount: 1000, probability: 60, expected: next });
  await opp('Un', 'proposal', '2026-06-02T10:00Z', null, { amount: 300, probability: 50, expected: next, currency: 'EUR' });
  await opp('Un', 'proposal', '2026-06-02T10:00Z', null, { amount: 200, probability: 10, expected: '2026-01-02' });
  await opp('Un', 'proposal', '2026-06-02T10:00Z', null, { amount: null, probability: 20 });
  const { forecast: f } = await report();
  expect(f.rows).toEqual([
    { bucket: next.slice(0, 7), currency: 'EUR', count: 1, withoutAmount: 0, total: 300, weighted: 150 },
    { bucket: 'overdue', currency: 'TND', count: 1, withoutAmount: 0, total: 200, weighted: 20 },
    { bucket: next.slice(0, 7), currency: 'TND', count: 1, withoutAmount: 0, total: 1000, weighted: 600 },
    { bucket: 'undated', currency: 'TND', count: 1, withoutAmount: 1, total: null, weighted: null },
  ]);
  expect(f).toMatchObject({ open: 4, complete: 2, withoutAmount: 1, undated: 1, overdue: 1, averageProbability: 35, confidence: 'low' });
  expect([forecastConfidence(30, 10, 8), forecastConfidence(30, 10, 7), forecastConfidence(10, 10, 5), forecastConfidence(9, 10, 10), forecastConfidence(50, 0, 0)]).toEqual(['high', 'medium', 'medium', 'low', 'low']);
});

const SCHEDULE = { name: 'Chaque matin', frequency: 'daily', hour: 7, timeZone: TZ, sections: ['todo', 'indicators', 'news'] };
test('rapports programmés : heure locale, un seul exemplaire, droits relus, isolation', async () => {
  const next = async (since: string, tz: string, h: number, d: number | null) => (await owner.query('SELECT next_report_run($1,$2,$3,$4) AS at', [since, tz, h, d])).rows[0].at.toISOString();
  expect(await next('2026-06-10T05:59Z', TZ, 7, null)).toBe('2026-06-10T06:00:00.000Z');
  expect(await next('2026-06-10T06:00Z', TZ, 7, null)).toBe('2026-06-11T06:00:00.000Z');
  expect(await next('2026-06-10T06:00Z', TZ, 7, 3)).toBe('2026-06-17T06:00:00.000Z'); // le mercredi suivant
  expect(await next('2026-03-28T12:00Z', 'Europe/Paris', 7, null)).toBe('2026-03-29T05:00:00.000Z'); // passage à l'heure d'été

  expect((await call('POST', '/reports/schedules', rep, { ...SCHEDULE, frequency: 'weekly' })).status).toBe(400);
  const s = (await call('POST', '/reports/schedules', rep, SCHEDULE)).body;
  expect(s.sections).toEqual(['indicators', 'news', 'todo']);
  for (const t of [A, B]) { expect((await call('DELETE', `/reports/schedules/${s.id}`, t)).status).toBe(404); expect((await call('GET', '/reports/schedules', t)).body).toEqual([]); }
  await call('POST', '/tasks', A, { title: 'Rappeler', prospectId: P.Deux, assignedTo: repId, dueAt: '2026-06-01T10:00:00Z' });
  await call('POST', '/activities', rep, { prospectId: P.Deux, type: 'meeting', content: 'Démonstration' });

  const clock = () => tick(db, async () => {}, async () => {});
  await clock(); expect((await call('GET', '/reports/runs', rep)).body.total).toBe(0);
  await owner.query("UPDATE report_schedules SET next_run_at = now() - interval '3 days' WHERE id = $1", [s.id]);
  await Promise.all([clock(), clock()]); await clock();
  const runs = (await call('GET', '/reports/runs', rep)).body;
  expect(runs.total).toBe(1); expect(runs.items[0].from).toBe(runs.items[0].to);
  const { data } = (await call('GET', `/reports/runs/${runs.items[0].id}`, rep)).body;
  expect(data).toMatchObject({ scope: 'own', forecast: null, breakdown: null, todo: { overdueTasks: { count: 1 }, meetings: { count: 1 } } });
  expect(data.todo.actions).toContainEqual({ key: 'overdueTasks', count: 1 });
  expect((await call('GET', `/reports/runs/${runs.items[0].id}`, A)).status).toBe(404);
  expect((await call('GET', '/notifications', rep)).body.items.find((n: any) => n.type === 'report').data).toEqual({ runId: runs.items[0].id, title: 'Chaque matin' });

  expect((await call('POST', `/reports/schedules/${s.id}/run`, rep)).body.id).toBeTruthy();
  await call('PATCH', `/reports/schedules/${s.id}`, rep, { isActive: false });
  await owner.query('UPDATE report_schedules SET next_run_at = now() WHERE id = $1', [s.id]);
  await clock(); expect((await call('GET', '/reports/runs', rep)).body.total).toBe(2);
  await call('PATCH', `/reports/schedules/${s.id}`, rep, { isActive: true });
  await owner.query('UPDATE report_schedules SET next_run_at = now() WHERE id = $1', [s.id]);
  await call('PATCH', `/users/${repId}`, A, { isActive: false });
  await clock(); expect((await owner.query('SELECT count(*)::int AS n FROM report_runs WHERE user_id = $1', [repId])).rows[0].n).toBe(2); // compte désactivé : rien
  await call('PATCH', `/users/${repId}`, A, { isActive: true });
  expect((await call('DELETE', `/reports/schedules/${s.id}`, rep)).status).toBe(204);
  expect((await call('GET', '/reports/runs', rep)).body.total).toBe(2); // les rapports déjà produits restent
});

test('export journalisé, et dix programmations au plus', async () => {
  expect((await call('POST', '/reports/exports', viewer, { from: '2026-06-01', to: '2026-06-30', format: 'xlsx' })).status).toBe(204);
  expect((await call('GET', '/audit-logs?action=report.export', A)).body.items[0]).toMatchObject({ action: 'report.export', details: { format: 'xlsx' } });
  const all = await Promise.all(Array.from({ length: 12 }, () => call('POST', '/reports/schedules', viewer, SCHEDULE)));
  expect(all.filter((r) => r.status === 201)).toHaveLength(10);
});
