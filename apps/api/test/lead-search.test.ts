import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { htmlToPage, PageFetcher } from '../dist/ai/fetcher.js';
import { startWorker } from '../dist/ai/queue.js';
import { createApp } from '../dist/app.js';
import { Db } from '../dist/database/db.js';
import { readContacts } from '../dist/leads/contacts.js';
import { provisionTenant } from '../dist/modules/provision.js';
import { tick } from '../dist/tenders/jobs.js';

/** Vraie API, vraie file, vrai worker ; Google, Brave et les sites sont simulés. */
const PW = 'motdepasse-de-test-1', GOOGLE = 'AIza-cle-google-fictive-1234', BRAVE = 'BSA-cle-brave-fictive-5678';
let app: INestApplication, base: string, db: any, worker: any, web: MockAgent, owner: pg.Client, A: string, B: string, r1: string, r2: string, tenantA: string;
let calls: { url: string; headers: any; body: any }[], places: any[], results: string[], fail: { status: number; body: string } | null, hold: Promise<void> | null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (u: any, o: any = {}) => {
  const url = new URL(String(u));
  if (url.hostname === '127.0.0.1') return realFetch(u, o);
  calls.push({ url: url.href, headers: o.headers, body: o.body && JSON.parse(o.body) });
  await hold;
  if (fail) return new Response(fail.body, { status: fail.status });
  if (url.hostname === 'api.search.brave.com') return Response.json({ web: { results: results.map((x) => ({ url: x })) } });
  if (url.pathname.endsWith(':searchText')) { const from = Number(calls.at(-1)!.body.pageToken ?? 0); return Response.json({ places: places.slice(from, from + 20), ...(places.length > from + 20 && { nextPageToken: String(from + 20) }) }); }
  return Response.json({ displayName: { text: 'Café Sans Site Fictif' }, formattedAddress: 'Sfax', internationalPhoneNumber: '+216 74 000 111', googleMapsUri: 'https://maps.google.com/?cid=1' });
}) as any;

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await realFetch(`${base}/api/v1${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const finish = async (id: string, token = A) => { for (let i = 0; i < 150; i++) { const { body } = await call('GET', `/lead-searches/${id}`, token); if (body.completedAt) return body; await new Promise((r) => setTimeout(r, 60)); } throw new Error('recherche non terminée'); };
const run = async (body: object, token = A) => { const r = await call('POST', '/lead-searches', token, { source: 'maps', keywords: ['menuiserie'], place: 'Sfax', countryCode: 'TN', ...body }); expect(r.status, JSON.stringify(r.body)).toBe(202); return finish(r.body.id, token); };
const place = (id: string, name: string, websiteUri?: string, o: object = {}) => ({ id, displayName: { text: name }, websiteUri, businessStatus: 'OPERATIONAL', ...o });

const SITES: Record<string, string> = {
  'https://alpha.example/': '<title>Accueil | Menuiserie Alpha Fictive</title><h1>Portes et fenêtres sur mesure à Sfax</h1><a href="/contact">Contactez-nous</a><footer>Site réalisé par <a href="mailto:hello@agence-web.example">Agence</a></footer>',
  'https://alpha.example/contact': '<title>Contact</title><p>Tél : 74 555 666 — Fax : 74 555 667</p><p>karim@alpha.example ou <a href="mailto:contact@alpha.example">écrivez-nous</a></p><a href="tel:+21698555444">Appeler</a> Matricule 12345678',
  'https://beta.example/': '<title>Beta Bois Fictif</title><p>Une menuiserie présentée ici, sans aucune coordonnée visible sur le site.</p>',
  'https://annuaire.example/': `<title>Annuaire</title>${Array.from({ length: 8 }, (_, i) => `<p>Entreprise ${i} : info@societe${i}.example</p>`).join('')}`,
  'https://gamma.example/': '<title>Gamma Menuiserie Fictive - Sousse</title><p>Écrivez à gamma.menuiserie@gmail.com pour un rendez-vous, du lundi au samedi.</p>',
};

beforeAll(async () => {
  web = new MockAgent(); web.disableNetConnect();
  for (const o of new Set(Object.keys(SITES).map((u) => new URL(u).origin))) web.get(o).intercept({ path: '/robots.txt' }).reply(404).persist();
  for (const [u, html] of Object.entries(SITES)) web.get(new URL(u).origin).intercept({ path: new URL(u).pathname }).reply(200, html, { headers: { 'content-type': 'text/html' } }).persist();
  web.get('https://ferme.example').intercept({ path: '/robots.txt' }).reply(200, 'User-agent: *\nDisallow: /').persist();
  app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl(); db = new Db();
  worker = startWorker({ db, fetcher: new PageFetcher(web, 0) });
  owner = new pg.Client(process.env.TEST_OWNER_URL); await owner.connect();
  const login = async (organization: string, email: string) => (await (await realFetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organization, email, password: PW }) })).json()).accessToken;
  for (const slug of ['srch-a', 'srch-b']) { const t = await provisionTenant(db, { name: slug, slug, language: 'fr', admin: { email: 'a@x.example', fullName: 'Admin', password: PW } }, 't'); if (slug === 'srch-a') tenantA = t.id; }
  A = await login('srch-a', 'a@x.example'); B = await login('srch-b', 'a@x.example');
  for (const e of ['r1', 'r2']) await call('POST', '/users', A, { email: `${e}@x.example`, fullName: e, password: PW, language: 'fr', roles: ['sales_rep'] });
  r1 = await login('srch-a', 'r1@x.example'); r2 = await login('srch-a', 'r2@x.example');
});
beforeEach(() => { calls = []; places = []; results = []; fail = null; hold = null; });
afterAll(async () => { await worker?.close(); await app?.close(); await db?.onModuleDestroy(); await owner?.end(); globalThis.fetch = realFetch; });

test('coordonnées : recopiées du site, jamais devinées', () => {
  const p = (html: string, url = 'https://www.alpha.com.tn/') => readContacts([htmlToPage(html, url)]);
  const a = p('<title>Bienvenue | Alpha</title>Tel: +216 71 222 333, Tél 71 222 333, Fax +216 71 222 334, GSM : 98.111.222. RC B1234567890, réf 20261231, icone@2x.png, x@alpha.tn, info@alpha.com.tn, pub@agence.tn, votre@email.com');
  expect(a).toEqual({ name: 'Alpha', emails: ['info@alpha.com.tn', 'x@alpha.tn'], phones: ['+21671222333', '98111222'], directory: false });
  expect(p('<title>Accueil</title>Aucune coordonnée 71222333')).toMatchObject({ name: 'alpha.com.tn', emails: [], phones: [] });
  expect(p('<p>هاتف : 71 222 333 — فاكس : 71 222 999</p>').phones).toEqual(['71222333']);
  expect(p('<a href="tel:0021671222333">Appelez</a>').phones).toEqual(['+21671222333']);
});

test('clés : réservées aux administrateurs, chiffrées, jamais rendues, propres à l’organisation', async () => {
  expect((await call('POST', '/lead-searches', A, { source: 'maps', keywords: ['bois'] })).body.error.code).toBe('search_not_configured');
  expect((await call('PUT', '/lead-searches/providers', r1, { provider: 'google', apiKey: GOOGLE })).status).toBe(403);
  for (const [provider, apiKey] of [['google', GOOGLE], ['brave', BRAVE]]) expect((await call('PUT', '/lead-searches/providers', A, { provider, apiKey })).status).toBe(200);
  const seen = await call('GET', '/lead-searches/providers', A);
  expect(seen.body.google).toEqual({ ready: true, saved: true, hint: '1234' }); expect(JSON.stringify(seen.body)).not.toContain('fictive');
  expect((await call('GET', '/lead-searches/providers', r1)).body.google.hint).toBeNull();
  expect((await call('GET', '/lead-searches/providers', B)).body.google.ready).toBe(false);
  expect((await call('GET', '/ai/status', A)).body.webSearch).toBe(true); expect((await call('GET', '/ai/status', B)).body.webSearch).toBe(false);
  const rows = (await owner.query('SELECT key_ciphertext FROM search_providers')).rows; expect(rows).toHaveLength(2); expect(JSON.stringify(rows)).not.toContain('fictive');
  expect((await call('POST', '/lead-searches/providers/google/test', A)).body).toEqual({ ok: true });
  expect(calls[0]!.headers['x-goog-api-key']).toBe(GOOGLE);
  fail = { status: 400, body: '{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}' };
  expect((await call('POST', '/lead-searches/providers/google/test', A)).body).toEqual({ ok: false, code: 'search_auth' });
});

test('Google Maps : seul l’identifiant est conservé, les coordonnées viennent du site', async () => {
  places = [place('p1', 'Menuiserie Alpha Fictive', 'https://alpha.example/?utm=maps'), place('p2', 'Café Sans Site Fictif'), place('p3', 'Page sociale', 'https://www.facebook.com/x'), place('p4', 'Nom Google Beta', 'https://beta.example/'),
    place('p5', 'Site fermé aux robots', 'https://ferme.example/'), place('p6', 'Fermée', 'https://gamma.example/', { businessStatus: 'CLOSED_PERMANENTLY' }), place('p7', 'Alpha bis', 'https://www.alpha.example/')];
  const s = await run({});
  expect(calls[0]!.body).toMatchObject({ textQuery: 'menuiserie Sfax Tunisie', regionCode: 'TN' }); expect(calls[0]!.url).toBe('https://places.googleapis.com/v1/places:searchText');
  expect(s).toMatchObject({ status: 'success', requests: 1 });
  expect(s.finds.map((f: any) => [f.name, f.status, f.reason])).toEqual([['Menuiserie Alpha Fictive', 'pending', null], [null, 'unusable', 'no_website'], [null, 'unusable', 'no_website'], ['Beta Bois Fictif', 'unusable', 'no_contact'], [null, 'unusable', 'robots']]);
  expect(s.finds[0]).toMatchObject({ emails: ['contact@alpha.example', 'karim@alpha.example'], phones: ['+21698555444', '74555666'], sourceUrl: 'https://alpha.example/contact', site: 'alpha.example' });
  const stored = JSON.stringify((await owner.query('SELECT * FROM lead_finds')).rows);
  for (const google of ['Café Sans Site', 'Nom Google Beta', 'Site fermé aux robots', 'facebook', 'ferme.example']) expect(stored).not.toContain(google);
  // La fiche Google s'affiche à la demande, sans être enregistrée.
  const d = await call('GET', `/lead-searches/${s.id}/finds/${s.finds[1].id}/place`, A);
  expect(d.body).toMatchObject({ name: 'Café Sans Site Fictif', phone: '+216 74 000 111' });
  expect(JSON.stringify((await owner.query('SELECT * FROM lead_finds')).rows)).not.toContain('74 000 111');
  expect((await call('GET', `/lead-searches/${s.id}/finds/${s.finds[1].id}/place`, B)).status).toBe(404);
});

test('web : plusieurs mots-clés, doublons, annuaires et sites exclus ; décision humaine puis lead', async () => {
  results = ['https://gamma.example/produits/portes', 'https://gamma.example/autre', 'https://annuaire.example/sfax', 'https://fr.wikipedia.org/wiki/Bois', 'https://www.linkedin.com/company/x'];
  web.get('https://gamma.example').intercept({ path: '/produits/portes' }).reply(404).persist();
  const s = await run({ source: 'web', keywords: ['menuiserie', 'Menuiserie', 'portes'] }, r1);
  expect(s.keywords).toEqual(['menuiserie', 'portes']); expect(calls).toHaveLength(2); expect(calls[0]!.headers['x-subscription-token']).toBe(BRAVE);
  expect(s.finds.map((f: any) => [f.site, f.status, f.reason])).toEqual([['gamma.example', 'pending', null], ['annuaire.example', 'unusable', 'directory']]);
  expect((await call('GET', `/lead-searches/${s.id}`, r2)).status).toBe(404); // un commercial ne voit pas les recherches des autres
  expect((await call('GET', `/lead-searches/${s.id}`, A)).status).toBe(200);
  expect((await call('GET', '/leads', r1)).body.total).toBe(0); // rien sans décision

  const accept = { decision: 'accept', finds: [{ id: s.finds[0].id, name: 'Gamma Menuiserie' }] };
  expect((await call('POST', `/lead-searches/${s.id}/decisions`, r1, { ...accept, finds: [{ id: s.finds[1].id }] })).status).toBe(409);
  expect((await call('POST', `/lead-searches/${s.id}/decisions`, r1, accept)).body).toEqual({ created: 1, merged: 0, rejected: 0 });
  expect((await call('POST', `/lead-searches/${s.id}/decisions`, r1, accept)).status).toBe(409);
  const after = (await call('GET', `/lead-searches/${s.id}`, r1)).body.finds[0];
  expect(after).toMatchObject({ status: 'accepted', emails: [], phones: [] });
  const l = (await call('GET', `/leads/${after.leadId}`, r1)).body;
  expect(l).toMatchObject({ fullName: 'Gamma Menuiserie', email: 'gamma.menuiserie@gmail.com', channel: 'search', sourceUrl: 'https://gamma.example/', countryCode: 'TN', assignedName: 'r1', consentAt: null });

  // Relancer la même recherche ne repropose pas ce qui a été tranché.
  const again = await run({ source: 'web' }, r1);
  expect(again).toMatchObject({ alreadyKnown: 1 }); expect(again.finds.map((f: any) => f.site)).toEqual(['annuaire.example']);
  // Effacer le lead efface les coordonnées partout.
  expect((await call('DELETE', `/leads/${after.leadId}`, A)).status).toBe(204);
  expect(JSON.stringify((await owner.query('SELECT * FROM lead_finds')).rows)).not.toContain('gamma.menuiserie@');
});

test('un lead trouvé n’a rien demandé : ni rappel de retard, ni séquence sans choix explicite', async () => {
  const s = (await call('GET', '/lead-searches?pageSize=50', A)).body.items.find((x: any) => x.source === 'maps');
  const f = (await call('GET', `/lead-searches/${s.id}`, A)).body.finds[0];
  await call('POST', `/lead-searches/${s.id}/decisions`, A, { decision: 'accept', finds: [{ id: f.id }] });
  const id = (await call('GET', `/lead-searches/${s.id}`, A)).body.finds[0].leadId;
  expect((await call('GET', `/leads/${id}`, A)).body.events.find((e: any) => e.type === 'note').content).toBe('karim@alpha.example\n74555666');
  const step = { delayDays: 0, mode: 'template', subject: 'Bonjour', body: 'Bonjour {{nom}}, un texte de test.', instructions: null };
  const seq = await call('POST', '/lead-sequences', A, { name: 'Accueil', language: 'fr', steps: [step], autoOn: 'new' });
  expect(seq.status, JSON.stringify(seq.body)).toBe(201);
  await owner.query("UPDATE lead_sequences SET auto_since = now() - interval '9 days'"); await owner.query("UPDATE leads SET created_at = now() - interval '5 days' WHERE id = $1", [id]);
  const clock = () => tick(db, async () => {}, async () => {});
  await clock();
  const n = async (sql: string) => Number((await owner.query(sql, [id])).rows[0].count);
  expect(await n('SELECT count(*) FROM lead_enrollments WHERE lead_id = $1')).toBe(0);
  expect(await n("SELECT count(*) FROM notifications WHERE dedupe_key = 'late:' || $1::text")).toBe(0);
  await call('PATCH', `/lead-sequences/${seq.body.id}`, A, { name: 'Accueil', language: 'fr', steps: [step], autoOn: 'new', channels: ['search'] });
  await owner.query("UPDATE lead_sequences SET auto_since = now() - interval '9 days'"); await clock();
  expect(await n('SELECT count(*) FROM lead_enrollments WHERE lead_id = $1')).toBe(1);
});

test('erreurs, annulation, limite et pages suivantes', async () => {
  fail = { status: 403, body: 'non' };
  expect(await run({ keywords: ['un', 'deux mots'] })).toMatchObject({ status: 'failed', errorCode: 'search_auth', requests: 1 });
  fail = { status: 429, body: '' };
  expect(await run({ source: 'web' })).toMatchObject({ status: 'failed', errorCode: 'search_quota' });
  fail = null; places = Array.from({ length: 45 }, (_, i) => place(`q${i}`, `Sans site ${i}`));
  const many = await run({ maxResults: 25 });
  expect(many).toMatchObject({ requests: 2 }); expect(many.finds).toHaveLength(25);
  let release!: () => void; hold = new Promise((r) => { release = r; });
  const ids = []; for (let i = 0; i < 3; i++) ids.push((await call('POST', '/lead-searches', A, { source: 'maps', keywords: ['bois'] })).body.id);
  expect((await call('POST', '/lead-searches', A, { source: 'maps', keywords: ['bois'] })).body.error.code).toBe('too_many_searches');
  expect((await call('POST', `/lead-searches/${ids[0]}/cancel`, A)).status).toBe(200);
  release(); hold = null;
  expect((await finish(ids[1])).status).toBe('success'); await finish(ids[2]);
  expect((await call('GET', `/lead-searches/${ids[0]}`, A)).body).toMatchObject({ status: 'cancelled', finds: [] });
  expect((await call('POST', '/lead-searches', A, { source: 'maps', keywords: [] })).status).toBe(400);
  expect((await owner.query('SELECT count(*)::int AS n FROM lead_searches WHERE tenant_id <> $1', [tenantA])).rows[0].n).toBe(0);
});
