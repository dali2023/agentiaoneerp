import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../dist/app.js';
import { Db } from '../dist/database/db.js';
import { DEFAULT_POINTS, leadSignals } from '../dist/leads/leads.js';
import { provisionTenant } from '../dist/modules/provision.js';
import { tick } from '../dist/tenders/jobs.js';

const PW = 'motdepasse-de-test-1';
let app: INestApplication, base: string, db: any, owner: pg.Client, A: string, B: string, r1: string, r2: string, ids: Record<string, string> = {};
async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${base}/api/v1${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
// Adresse distincte par envoi : la limite par adresse est vérifiée à part.
const post = (key: string, fields: Record<string, string>) => fetch(`${base}/api/v1/forms/${key}`, { method: 'POST', body: new URLSearchParams(fields) });
const lead = (o: object = {}, token = A) => call('POST', '/leads', token, { fullName: 'Leila Fictive', channel: 'phone', phone: `+2167${Math.floor(1e6 + Math.random() * 9e6)}`, ...o });

beforeAll(async () => {
  app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); db = new Db();
  owner = new pg.Client(process.env.TEST_OWNER_URL); await owner.connect();
  const login = async (organization: string, email: string) => (await (await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organization, email, password: PW }) })).json()).accessToken;
  for (const slug of ['leads-a', 'leads-b']) ids[slug] = (await provisionTenant(db, { name: slug, slug, language: 'fr', admin: { email: 'a@x.example', fullName: 'Admin', password: PW } }, 't')).id;
  A = await login('leads-a', 'a@x.example'); B = await login('leads-b', 'a@x.example');
  for (const e of ['r1', 'r2']) ids[e] = (await call('POST', '/users', A, { email: `${e}@x.example`, fullName: e, password: PW, language: 'fr', roles: ['sales_rep'] })).body.id;
  r1 = await login('leads-a', 'r1@x.example'); r2 = await login('leads-a', 'r2@x.example');
});
afterAll(async () => { await app?.close(); await db?.onModuleDestroy(); await owner?.end(); });

test('score : points positifs et négatifs, expliqués et plafonnés', () => {
  const l = { channel: 'referral', email: 'x@gmail.com', phone: null, companyName: 'Alpha', message: 'court' };
  const r = leadSignals(l, { no_answer: 9, meeting: 1, note: 4 }, DEFAULT_POINTS);
  expect(r.signals).toEqual([{ signal: 'free_email', count: 1, points: -5 }, { signal: 'company', count: 1, points: 10 }, { signal: 'referral', count: 1, points: 20 }, { signal: 'meeting', count: 1, points: 25 }, { signal: 'no_answer', count: 3, points: -15 }]);
  expect(r.total).toBe(35);
  expect(leadSignals({ ...l, email: 'x@alpha.tn' }, {}, DEFAULT_POINTS).signals[0]!.signal).toBe('professional_email');
});

test('formulaire public : consentement, robots, campagne, doublon fusionné, texte échappé', async () => {
  expect((await call('POST', '/lead-forms', r1, {})).status).toBe(403);
  const f = (await call('POST', '/lead-forms', A, { name: 'Site', language: 'fr', title: 'Parlons <b>ERP</b>', consentText: 'J’accepte d’être recontacté.' })).body;
  const page = await fetch(`${base}/api/v1/forms/${f.key}?utm_source=google&utm_campaign=%22%3E%3Cscript%3E`);
  const html = await page.text();
  expect(page.status).toBe(200); expect(html).toContain('Parlons &#60;b&#62;ERP'); expect(html).not.toContain('<script>');
  const good = { fullName: 'Sami Fictif', companyName: 'Alpha Fictive', email: 'Sami@Alpha.example', message: 'Nous cherchons un ERP pour trois sites.', consent: '1', utm_source: 'google' };
  const { consent: _, ...noConsent } = good;
  expect((await post(f.key, noConsent)).status).toBe(422);
  expect((await post(f.key, { ...good, email: '' })).status).toBe(422);
  expect((await post(f.key, { ...good, website: 'http://spam.example' })).status).toBe(200);
  expect((await call('GET', '/leads', A)).body.total).toBe(0); // rien n'a été retenu jusqu'ici
  const [x, y] = await Promise.all([post(f.key, good), post(f.key, good)]);
  expect([x.status, y.status]).toEqual([200, 200]);
  const list = (await call('GET', '/leads?status=open', A)).body.items;
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ email: 'sami@alpha.example', channel: 'website', campaign: { utm_source: 'google' }, consentText: 'J’accepte d’être recontacté.', points: 40, assignedTo: null });
  expect((await call('GET', '/lead-forms', A)).body[0]).toMatchObject({ views: 1, submissions: 2 });
  await call('PATCH', `/lead-forms/${f.id}`, A, { isActive: false });
  expect((await post(f.key, good)).status).toBe(410);
  expect((await post(`${ids['leads-b']}.${f.id}`, good)).status).toBe(404);
  expect((await post('n-importe-quoi', good)).status).toBe(404);
});

test('affectation : première règle remplie, tour de rôle, visibilité et droits', async () => {
  await call('POST', '/lead-rules', A, { name: 'Salons Tunisie', channels: ['trade_show'], countries: ['TN'], assignees: [ids.r1, ids.r2] });
  const all = (await call('POST', '/lead-rules', A, { name: 'Le reste', assignees: [ids.r2] })).body;
  expect((await call('POST', '/lead-rules', A, { name: 'Autre', assignees: [ids['leads-b']] })).status).toBe(422);
  const created = [];
  for (let i = 0; i < 3; i++) created.push((await lead({ channel: 'trade_show', countryCode: 'TN' })).body.id);
  const owners = []; for (const id of created) owners.push((await call('GET', `/leads/${id}`, A)).body.assignedName);
  expect(owners).toEqual(['r1', 'r2', 'r1']);
  expect((await call('GET', `/leads/${(await lead({ countryCode: 'MA' })).body.id}`, A)).body.assignedName).toBe('r2');
  expect((await call('GET', `/leads/${created[0]}`, r2)).status).toBe(404); // un commercial ne voit que les siens
  expect((await call('GET', `/leads/${created[0]}`, B)).status).toBe(404);
  expect((await call('PATCH', `/leads/${created[0]}`, r1, { assignedTo: ids.r2 })).status).toBe(403);
  expect((await call('GET', '/notifications', r1)).body.items.filter((n: any) => n.type === 'lead_new')).toHaveLength(2);
  await call('DELETE', `/lead-rules/${all.id}`, A);
});

test('import : lignes vérifiées une à une, doublons fusionnés', async () => {
  const rows = [{ fullName: 'Imed Un', email: 'imed@beta.example', countryCode: 'TN' }, { fullName: 'Imed bis', email: 'IMED@beta.example' }, { fullName: 'Sans contact' }, { fullName: 'Mauvais', email: 'pas-un-email' }, { fullName: 'Pays inconnu', phone: '00 216 71 222 333', countryCode: 'ZZ' }];
  const r = (await call('POST', '/leads/import', r1, { channel: 'partner', rows })).body;
  expect(r).toMatchObject({ created: 2, merged: 1 }); expect(r.rejected.map((x: any) => x.row)).toEqual([3, 4]);
  const [before, again, after] = [await call('GET', '/leads?channel=partner', r1), await call('POST', '/leads/import', r1, { channel: 'partner', rows }), await call('GET', '/leads?channel=partner', r1)];
  expect(again.body).toMatchObject({ created: 0, merged: 3 }); expect(after.body.items.map((l: any) => l.points)).toEqual(before.body.items.map((l: any) => l.points));
  const big = await call('POST', '/leads/import', r1, { channel: 'other', rows: Array.from({ length: 200 }, () => ({ fullName: 'x', message: 'm'.repeat(2000) })) }); expect(big.body.rejected).toHaveLength(200);
  const mine = (await call('GET', '/leads?channel=partner', r1)).body.items;
  expect(mine).toHaveLength(2); expect(mine.find((l: any) => l.fullName === 'Pays inconnu')).toMatchObject({ phone: '+21671222333', countryCode: null, assignedName: 'r1' });
});

test('traitement puis conversion : liste de contrôle, doublon d’entreprise, prospect, opportunité', async () => {
  const id = (await lead({ fullName: 'Nour Fictive', companyName: 'Gamma Textile Fictif', email: 'nour@gamma.example', countryCode: 'TN', message: 'Remplacer notre logiciel de stock en 2027' }, r1)).body.id;
  await call('POST', `/leads/${id}/events`, r1, { type: 'call', content: 'Rappel mardi' });
  const l = (await call('GET', `/leads/${id}`, r1)).body;
  expect(l).toMatchObject({ status: 'contacted', points: 45 }); expect(l.firstResponseAt).toBeTruthy();
  expect(l.signals.reduce((s: number, x: any) => s + x.points, 0)).toBe(l.points);
  const convert = (o: object = {}) => call('POST', `/leads/${id}/convert`, r1, { companyName: 'Gamma Textile Fictif', opportunityTitle: 'ERP stock', ...o });
  expect((await convert()).body.error).toMatchObject({ code: 'checklist_incomplete', details: { todo: ['need'] } });
  await call('PATCH', `/leads/${id}`, r1, { checks: ['need'] });
  const c = (await call('POST', '/companies', A, { name: 'Gamma Textile Fictif', countryCode: 'TN' })).body;
  const dup = await convert(); expect(dup.body.error.code).toBe('possible_duplicate');
  const done = (await convert({ companyId: c.id })).body;
  expect(done.companyId).toBe(c.id);
  const p = (await call('GET', `/prospects/${done.prospectId}`, r1)).body;
  expect(p).toMatchObject({ status: 'qualified', needs: 'Remplacer notre logiciel de stock en 2027', assignedName: 'r1' });
  expect(p.contacts.map((k: any) => k.email)).toEqual(['nour@gamma.example']); expect(p.opportunities[0]).toMatchObject({ title: 'ERP stock', stageKey: 'qualified' });
  expect((await call('GET', `/activities?prospectId=${p.id}`, r1)).body.items[0].content).toContain('Rappel mardi');
  expect((await convert({ companyId: c.id })).status).toBe(409);
  // Deuxième lead de la même entreprise : même prospect, contact non dupliqué.
  const again = (await lead({ fullName: 'Nour F.', email: 'nour@gamma.example', phone: null }, r1)).body; expect(again.merged).toBe(false);
  await call('PATCH', `/leads/${again.id}`, r1, { checks: ['need'] });
  expect((await call('POST', `/leads/${again.id}/convert`, r1, { companyId: c.id })).body).toMatchObject({ prospectId: p.id, contactId: done.contactId, opportunityId: null });
});

test('écarter, rouvrir, effacer ; réglages réservés et score recalculé', async () => {
  const id = (await lead({ fullName: 'À écarter', email: 'z@gmail.com' }, r1)).body.id;
  expect((await call('POST', `/leads/${id}/disqualify`, r1, {})).status).toBe(400);
  await call('POST', `/leads/${id}/disqualify`, r1, { reason: 'Étudiant' });
  expect((await call('POST', `/leads/${id}/events`, r1, { type: 'call' })).status).toBe(409);
  expect((await call('POST', `/leads/${id}/reopen`, r1)).body.status).toBe('new');
  const s = (await call('GET', '/leads/settings', r1)).body;
  expect((await call('PUT', '/leads/settings', r1, s)).status).toBe(403);
  await call('PUT', '/leads/settings', A, { ...s, points: { ...s.points, free_email: -40 } });
  expect((await call('GET', `/leads/${id}`, r1)).body.points).toBe(-35);
  expect((await call('DELETE', `/leads/${id}`, r1)).status).toBe(403); expect((await call('DELETE', `/leads/${id}`, A)).status).toBe(204);
  expect((await owner.query('SELECT count(*)::int AS n FROM lead_events WHERE lead_id = $1', [id])).rows[0].n).toBe(0);
});

test('rappel unique des leads sans réponse, et mesures par canal et par commercial', async () => {
  const id = (await lead({ fullName: 'Oublié' }, r2)).body.id;
  await owner.query("UPDATE leads SET created_at = now() - interval '2 days' WHERE id = $1", [id]);
  await tick(db, async () => {}, async () => {}); await tick(db, async () => {}, async () => {});
  expect((await call('GET', '/notifications?pageSize=100', r2)).body.items.filter((n: any) => n.type === 'lead_late')).toHaveLength(1);
  const st = (await call('GET', '/leads/stats', A)).body;
  expect(st.byChannel.reduce((s: number, c: any) => s + c.total, 0)).toBe(st.total.total); expect(st.total.converted).toBe(2);
  expect(st.byChannel.find((c: any) => c.channel === 'phone')).toMatchObject({ converted: 2 }); expect(st.total.medianHours).toBeGreaterThanOrEqual(0);
  const mine = (await call('GET', '/leads/stats', r1)).body;
  expect(mine.byOwner.map((o: any) => o.owner)).toEqual(['r1']); expect(mine.forms).toEqual([]);
});

test('formulaire public : trop d’envois depuis une même adresse sont refusés', async () => {
  const f = (await call('POST', '/lead-forms', A, { name: 'Limite', language: 'en', title: 'Contact', consentText: 'I agree to be contacted.' })).body;
  const codes = []; for (let i = 0; i < 12; i++) codes.push((await post(f.key, {})).status);
  expect(codes).toContain(429);
});
