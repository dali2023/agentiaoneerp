import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import { MockAgent } from 'undici';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { PageFetcher } from '../dist/ai/fetcher.js';
import { startWorker } from '../dist/ai/queue.js';
import { createApp } from '../dist/app.js';
import { Db } from '../dist/database/db.js';
import { provisionTenant } from '../dist/modules/provision.js';
import { tick } from '../dist/tenders/jobs.js';

// File et modèle propres à ce fichier : les autres tests tournent en parallèle.
process.env.REDIS_URL += '/4';
process.env.LLM_BASE_URL = 'http://127.0.0.1:18092/v1';
const PW = 'motdepasse-de-test-1', PORTAL = 'https://marches.example';
const file = (n: string) => readFileSync(new URL(`fixtures/${n}`, import.meta.url));
const far = `${new Date().getUTCFullYear() + 1}-02-15`, farText = `15/02/${far.slice(0, 4)}`;
const html = (title: string, body: string) => `<html><title>${title}</title><body>${body}</body></html>`;
const PAGES: Record<string, string> = {
  '/': html('Avis', '<p>Portail fictif des marchés publics, liste des avis publiés.</p><a href="/avis/1">Acquisition d’un ERP hospitalier</a><a href="/avis/2">Fourniture de mobilier</a><a href="/avis/3">ERP ancien</a><a href="/avis/ferme">ERP en panne</a><a href="/contact">Contact</a>'),
  '/avis/1': html('Avis 1', `<h1>Acquisition d’un ERP hospitalier</h1><p>Acheteur : Ministère Fictif de la Santé. Référence AO-2027/04.</p><p>Date limite de réception des offres : ${farText} à 10h00.</p><a href="/docs/cahier.pdf">Cahier des charges</a><a href="https://ailleurs.example/x.pdf">Autre site</a>`),
  '/avis/3': html('Avis 3', '<h1>ERP ancien pour une administration fictive</h1><p>Date limite de réception des offres : 15/02/2021 à 10h00.</p>'),
};
let app: INestApplication, base: string, db: any, worker: any, web: MockAgent, llm: Server, owner: pg.Client;
let A: string, B: string, rep: string, viewer: string, approver: string, tenantA: string, sourceId: string, calls: { agent: string; user: string }[], handlers: Record<string, (user: string) => any>;

const defaults = (): typeof handlers => ({
  tender_watch: (u) => ({ notices: [...u.matchAll(/^(\d+)\. (.*) ->/gm)].filter((m) => /ERP/.test(m[2]!)).map((m) => +m[1]!).concat(999) }),
  tender_notice: (u) => {
    const old = u.includes('2021');
    const q = `Date limite de réception des offres : ${old ? '15/02/2021' : farText} à 10h00`;
    return { isOpenTender: true, matchesWatch: true, title: old ? 'ERP ancien pour une administration fictive' : 'Acquisition d’un ERP hospitalier', buyer: 'Ministère Fictif de la Santé', reference: old ? 'INVENTEE-9' : 'AO-2027/04', countryCode: 'TN', description: 'ERP pour hôpitaux.', published: { date: '2026-01-01', time: null, quote: 'publié le 01/01/2026' }, deadline: { date: old ? '2021-02-15' : far, time: '10:00', quote: q } };
  },
  tender_requirements: () => ({ requirements: [
    { kind: 'reference', label: 'Trois références similaires en cinq ans', quote: 'Le soumissionnaire doit justifier de trois références similaires', mandatory: true },
    { kind: 'guarantee', label: 'Caution provisoire', quote: 'Caution provisoire de 5 000 dinars valable 90 jours', mandatory: true },
    { kind: 'lot', label: 'Lot 1', quote: 'Lot 1 : gestion des stocks de pharmacie', mandatory: false },
    { kind: 'qualification', label: 'ISO 27001', quote: 'Le soumissionnaire doit être certifié ISO 27001', mandatory: true },
  ], deadline: { date: '2027-02-15', time: '10:00', quote: 'Date limite de réception des offres : 15 février 2027 à 10h00' } }),
  tender_fit: () => ({ summary: 'ERP hospitalier en deux lots.', assessments: [
    { criterion: 'functional', value: 90, requirement: 2, profileQuote: 'ERP avec gestion des stocks', reason: 'Le module existe.' },
    { criterion: 'references', value: 100, requirement: 0, profileQuote: 'cinquante hôpitaux équipés', reason: 'Inventé.' },
  ], matches: [{ requirement: 2, profileQuote: 'gestion des stocks' }, { requirement: 0, profileQuote: 'cinquante hôpitaux équipés' }] }),
});
async function call(method: string, path: string, token: string, body?: unknown) {
  const form = body instanceof FormData;
  const res = await fetch(`${base}/api/v1${path}`, { method, body: body === undefined ? undefined : form ? body : JSON.stringify(body), headers: { ...(!form && { 'content-type': 'application/json' }), authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function wait<T>(fn: () => Promise<T | null | false | undefined>): Promise<T> {
  for (let i = 0; i < 400; i++) { const r = await fn(); if (r) return r; await new Promise((x) => setTimeout(x, 40)); }
  throw new Error('délai dépassé');
}
const analyzed = (id: string) => wait(async () => { const t = (await call('GET', `/tenders/${id}`, A)).body; return ['done', 'failed'].includes(t.analysisStatus) && t; });
const upload = (id: string, name: string, data: Buffer, token = rep) => { const f = new FormData(); f.set('file', new Blob([data]), name); return call('POST', `/tenders/${id}/documents`, token, f); };
async function run(id: string) {
  expect((await call('POST', `/monitoring/rules/${id}/run`, A)).status).toBe(202);
  return wait(async () => { const r = (await call('GET', '/monitoring/rules', A)).body.find((x: any) => x.id === id); return r.status === 'idle' && r; });
}
const profile = (businessProfile: string | null) => call('PUT', '/ai/settings', A, { businessProfile });

beforeAll(async () => {
  llm = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; }).on('end', () => {
      const b = JSON.parse(raw), agent = b.response_format.json_schema.name, user = b.messages[1].content;
      calls.push({ agent, user });
      const out = handlers[agent]!(user);
      if (typeof out === 'number') { res.writeHead(out).end('{}'); return; }
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }));
    });
  });
  await new Promise<void>((r) => llm.listen(18092, '127.0.0.1', r));
  web = new MockAgent(); web.disableNetConnect();
  const site = web.get(PORTAL);
  site.intercept({ path: '/robots.txt' }).reply(200, 'User-agent: *\nDisallow: /prive/').persist();
  for (const [path, body] of Object.entries(PAGES)) site.intercept({ path }).reply(200, body, { headers: { 'content-type': 'text/html' } }).persist();
  site.intercept({ path: '/avis/ferme' }).reply(503, '').persist();
  site.intercept({ path: '/docs/cahier.pdf' }).reply(200, file('avis.pdf'), { headers: { 'content-type': 'application/pdf' } }).persist();
  app = await createApp(); await app.listen(0, '127.0.0.1'); base = await app.getUrl();
  db = new Db(); worker = startWorker({ db, fetcher: new PageFetcher(web, 0), llmRetryMs: 1 });
  owner = new pg.Client(process.env.TEST_OWNER_URL); await owner.connect();
  const login = async (organization: string, email: string) => (await (await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ organization, email, password: PW }) })).json()).accessToken;
  for (const slug of ['ao-alpha', 'ao-beta']) { const t = await provisionTenant(db, { name: slug, slug, language: 'fr', admin: { email: 'a@x.example', fullName: 'Admin', password: PW } }, 't'); if (slug === 'ao-alpha') tenantA = t.id; }
  A = await login('ao-alpha', 'a@x.example'); B = await login('ao-beta', 'a@x.example');
  for (const [email, role] of [['rep@x.example', 'sales_rep'], ['vue@x.example', 'viewer'], ['ok@x.example', 'approver']]) await call('POST', '/users', A, { email, fullName: email, password: PW, language: 'fr', roles: [role] });
  rep = await login('ao-alpha', 'rep@x.example'); viewer = await login('ao-alpha', 'vue@x.example'); approver = await login('ao-alpha', 'ok@x.example');
  sourceId = (await call('POST', '/data-sources', A, { name: 'Portail fictif', url: `${PORTAL}/`, countryCode: 'TN' })).body.id;
  await profile('Éditeur tunisien d’un ERP avec gestion des stocks.');
});
beforeEach(() => { handlers = defaults(); calls = []; });
afterAll(async () => { await worker?.close(); await app?.close(); await db?.onModuleDestroy(); await owner?.end(); llm?.close(); });

test('REC-007/008 : surveillance, fiche créée une fois, puis analyse sourcée du cahier des charges', async () => {
  const rule = (await call('POST', '/monitoring/rules', A, { name: 'ERP santé', sourceIds: [sourceId], keywords: ['ERP'], countries: ['TN'] })).body;
  const first = await run(rule.id);
  expect(first).toMatchObject({ lastError: null, lastResult: { sources: 1, examined: 3, created: 1, expired: 1, failed: 1 } });
  const list = (await call('GET', '/tenders?q=hospitalier', viewer)).body.items;
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ origin: 'agent', buyer: 'Ministère Fictif de la Santé', reference: 'AO-2027/04', countryCode: 'TN', deadlineOn: far, deadlineTime: '10:00', publishedOn: null, status: 'new' });
  const id = list[0].id;
  const mine = (await call('GET', '/notifications', rep)).body;
  expect(mine).toMatchObject({ unread: 1 }); expect(mine.items[0]).toMatchObject({ type: 'tender_new', data: { tenderId: id } });
  expect((await call('GET', '/notifications', viewer)).body.unread).toBe(0);

  // Deuxième passage : seul le lien en panne est réexaminé.
  calls = [];
  expect((await run(rule.id)).lastResult).toMatchObject({ examined: 1, created: 0, failed: 1 });
  expect(calls.map((c) => c.agent)).toEqual(['tender_watch']); expect(calls[0]!.user).not.toContain('/avis/1');

  expect((await call('POST', `/tenders/${id}/analyze`, viewer)).status).toBe(403);
  expect((await call('POST', `/tenders/${id}/analyze`, rep)).status).toBe(202);
  expect((await call('POST', `/tenders/${id}/analyze`, rep)).status).toBe(409);
  const t = await analyzed(id);
  expect(t).toMatchObject({ analysisStatus: 'done', analysisError: null, summary: 'ERP hospitalier en deux lots.' });
  expect(t.documents.map((d: any) => [d.origin, d.status, d.fileName])).toEqual([['notice', 'ready', 'Avis 1'], ['link', 'ready', 'cahier.pdf']]);
  // L'exigence ISO 27001, absente du dossier, est écartée ; les autres citent leur page.
  expect(t.requirements.map((r: any) => [r.kind, r.page, r.status, r.hint])).toEqual([['reference', 2, 'unverified', null], ['guarantee', 1, 'unverified', null], ['lot', 1, 'unverified', 'gestion des stocks']]);
  expect(t.analysisWarnings).toContain('ungrounded_dropped');
  // Une capacité absente de notre profil ne rapporte rien : 90 × 30 %.
  expect(t.score).toBe(27); expect(t.missing).toEqual(['technical', 'references', 'geographic', 'financial', 'capacity', 'administrative']);
  expect(t.usage.tokens).toBeGreaterThan(0);
  expect((await call('GET', '/notifications', rep)).body.items[0].type).toBe('tender_analyzed');
  const doc = await fetch(`${base}/api/v1/tenders/${id}/documents/${t.documents[1].id}/file`, { headers: { authorization: `Bearer ${viewer}` } });
  expect(doc.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''cahier.pdf"); expect(doc.headers.get('content-type')).toBe('application/octet-stream');
  expect(Buffer.from(await doc.arrayBuffer()).equals(file('avis.pdf'))).toBe(true);

  // La consommation reste comptée quand la règle est supprimée, et la fiche est conservée.
  const runs = async () => (await owner.query('SELECT count(*)::int AS n FROM ai_runs WHERE tenant_id = $1', [tenantA])).rows[0].n;
  const before = await runs();
  expect((await call('DELETE', `/monitoring/rules/${rule.id}`, A)).status).toBe(204);
  expect(await runs()).toBe(before); expect((await call('GET', `/tenders/${id}`, A)).body.ruleId).toBeNull();
}, 30_000);

test('documents déposés : scan lu par OCR, doublons et types refusés, vérifications humaines conservées', async () => {
  const id = (await call('POST', '/tenders', rep, { title: 'Dossier déposé' })).body.id;
  expect((await call('POST', `/tenders/${id}/analyze`, rep)).body.error.code).toBe('no_document');
  expect((await upload(id, 'x.pdf', Buffer.from('MZ pas un pdf'))).body.error.code).toBe('doc_type');
  expect((await upload(id, 'gros.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(20_000_001)]))).status).toBe(413);
  const d = await upload(id, 'Dossier numérisé « طلب ».pdf', file('scan.pdf'));
  expect(d.status, JSON.stringify(d.body)).toBe(201); expect(d.body.fileName).toBe('Dossier numérisé « طلب ».pdf'); expect(d.body.content).toBeUndefined();
  expect((await upload(id, 'copie.pdf', file('scan.pdf'))).status).toBe(409);
  expect((await upload(id, 'x.pdf', file('avis.pdf'), viewer)).status).toBe(403);
  await call('POST', `/tenders/${id}/analyze`, rep);
  const t = await analyzed(id);
  expect(t).toMatchObject({ analysisStatus: 'done', deadlineOn: '2027-02-15', deadlineTime: '10:00' });
  expect(t.analysisWarnings).toContain('ocr_used'); expect(t.requirements.every((r: any) => r.ocr)).toBe(true);
  const q = t.requirements.find((r: any) => r.kind === 'guarantee');
  await call('PATCH', `/tenders/${id}/requirements/${q.id}`, rep, { status: 'met', note: 'Vu avec la banque' });
  await call('POST', `/tenders/${id}/requirements`, rep, { kind: 'document', label: 'Attestation fiscale', mandatory: true });
  // Date corrigée à la main : elle n'est plus présentée comme citée et n'est pas écrasée.
  expect((await call('PATCH', `/tenders/${id}`, rep, { deadlineOn: '2027-03-01' })).body.deadlineQuote).toBeNull();
  await call('POST', `/tenders/${id}/analyze`, rep);
  const again = await analyzed(id);
  expect(again.deadlineOn).toBe('2027-03-01'); expect(again.analysisWarnings).toContain('deadline_conflict');
  const same = again.requirements.filter((r: any) => r.kind === 'guarantee');
  expect(same).toHaveLength(1); expect(same[0]).toMatchObject({ id: q.id, status: 'met', note: 'Vu avec la banque', checkedName: 'rep@x.example' });
  expect(again.requirements.some((r: any) => r.origin === 'manual')).toBe(true);
}, 40_000);

test('la décision est humaine, réservée, motivée et tracée', async () => {
  const id = (await call('POST', '/tenders', rep, { title: 'À décider', deadlineOn: far })).body.id;
  await call('POST', `/tenders/${id}/requirements`, rep, { kind: 'document', label: 'Attestation', mandatory: true });
  const decide = (to: string, token = approver, reason?: string) => call('POST', `/tenders/${id}/decision`, token, { to, reason });
  expect((await decide('go', rep)).status).toBe(403);
  expect((await decide('submitted')).body.error.code).toBe('invalid_transition');
  expect((await decide('no_go')).body.error.code).toBe('reason_required');
  expect((await decide('go')).body).toEqual({ id, status: 'go' });
  const t = (await call('GET', `/tenders/${id}`, viewer)).body;
  expect(t.decisions[0]).toMatchObject({ fromStatus: 'new', toStatus: 'go', decidedName: 'ok@x.example', context: { unverified: 1, missing: 0 } });
  const task = (await call('GET', '/tasks', rep)).body.items.find((x: any) => x.title === 'Préparer la réponse : À décider');
  expect(task.dueAt.slice(0, 10)).toBe(`${far.slice(0, 8)}13`);
  await decide('submitted'); await decide('lost', approver, 'Prix');
  expect((await call('GET', '/tenders?status=closed', viewer)).body.items.map((x: any) => x.id)).toContain(id);
  const late = (await call('POST', '/tenders', rep, { title: 'Trop tard', deadlineOn: '2021-01-01' })).body.id;
  expect((await call('POST', `/tenders/${late}/decision`, approver, { to: 'go' })).body.error.code).toBe('deadline_passed');
});

test('isolation : une autre organisation ne voit ni fiche, ni document, ni règle', async () => {
  const id = (await call('POST', '/tenders', rep, { title: 'Confidentiel' })).body.id, doc = (await upload(id, 'a.pdf', file('avis.pdf'))).body.id;
  const rule = (await call('POST', '/monitoring/rules', A, { name: 'Règle A', sourceIds: [sourceId] })).body.id;
  for (const [m, p, b] of [['GET', `/tenders/${id}`], ['GET', `/tenders/${id}/documents/${doc}/file`], ['DELETE', `/tenders/${id}/documents/${doc}`], ['POST', `/tenders/${id}/analyze`], ['POST', `/tenders/${id}/decision`, { to: 'go' }], ['POST', `/monitoring/rules/${rule}/run`], ['PATCH', `/monitoring/rules/${rule}`, { name: 'xx' }]] as const) expect((await call(m, p, B, b)).status, `${m} ${p}`).toBe(404);
  expect((await call('GET', '/tenders', B)).body.total).toBe(0); expect((await call('GET', '/monitoring/rules', B)).body).toEqual([]);
  expect((await call('POST', '/monitoring/rules', B, { name: 'Vol', sourceIds: [sourceId] })).status).toBe(422);
  await call('DELETE', `/monitoring/rules/${rule}`, A);
});

test('horloge : règles dues lancées une fois, rappels d’échéance uniques', async () => {
  const soon = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  const id = (await call('POST', '/tenders', rep, { title: 'Bientôt clos', deadlineOn: soon })).body.id;
  const rule = (await call('POST', '/monitoring/rules', A, { name: 'Due', sourceIds: [sourceId] })).body.id;
  const jobs: any[] = [], go = () => tick(db, async (j: any) => { if (j.tenantId === tenantA) jobs.push(j); }, async () => {});
  await go(); await go();
  expect(jobs).toEqual([{ tenantId: tenantA, ruleId: rule }]);
  const reminders = async () => (await call('GET', '/notifications?pageSize=100', rep)).body.items.filter((n: any) => n.type === 'tender_deadline' && n.data.tenderId === id);
  expect(await reminders()).toHaveLength(1);
  await call('PATCH', `/tenders/${id}`, rep, { deadlineOn: new Date(Date.now() + 864e5).toISOString().slice(0, 10) });
  await go(); expect(await reminders()).toHaveLength(2);
  expect((await call('POST', '/notifications/read', rep)).status).toBe(204); expect((await call('GET', '/notifications', rep)).body.unread).toBe(0);
  await owner.query("UPDATE monitoring_rules SET status = 'idle' WHERE id = $1", [rule]);
});

test('panne ou quota du modèle : l’analyse échoue proprement et peut être relancée', async () => {
  const id = (await call('POST', '/tenders', rep, { title: 'Panne' })).body.id; await upload(id, 'a.docx', file('avis.docx'));
  handlers.tender_requirements = () => 401;
  await call('POST', `/tenders/${id}/analyze`, rep);
  expect(await analyzed(id)).toMatchObject({ analysisStatus: 'failed', analysisError: 'llm_auth', requirements: [] });
  handlers = defaults(); await profile(null);
  await call('POST', `/tenders/${id}/analyze`, rep);
  const t = await analyzed(id);
  expect(t).toMatchObject({ analysisStatus: 'done', score: null }); expect(t.analysisWarnings).toContain('no_profile'); expect(t.requirements).toHaveLength(3);
});
