import { type Page, type PageFetcher, PageFetcher as Fetcher, siteOf } from '../ai/fetcher.js';
import { PageError } from '../ai/errors.js';
import { allowedResult, braveSearch, placesSearch, SearchError, searchKey } from '../ai/search.js';
import { normalizeName } from '../common/normalize.js';
import type { Db } from '../database/db.js';
import { readContacts } from './contacts.js';

export interface LeadSearchJob { tenantId: string; searchId: string }
interface Target { placeId: string | null; name: string | null; url: string | null }
// Encyclopédies et places de marché : jamais le site d'une entreprise recherchée.
const NOT_A_COMPANY = /(^|\.)(wikipedia\.org|pinterest\.\w+|amazon\.[\w.]+|google\.[\w.]+|tripadvisor\.[\w.]+)$/i;
const PARALLEL = 5, WEB_PAGE = 20;
const site = (url: string) => { try { return siteOf(url); } catch { return null; } };

/** Trouve des entreprises, puis lit leurs coordonnées sur leur propre site. Aucune transaction n'est ouverte pendant un appel réseau. */
export async function runLeadSearch(deps: { db: Db; fetcher?: PageFetcher }, { tenantId, searchId }: LeadSearchJob): Promise<void> {
  const { db } = deps;
  const s = await db.tenant(tenantId, (tx) => tx.one("UPDATE lead_searches SET status = 'running' WHERE id = $1 AND status IN ('queued','running') RETURNING *", [searchId]));
  if (!s) return;
  const fetcher = deps.fetcher ?? new Fetcher();
  let problem: string | null = null;
  try {
    const ctx = await db.tenant(tenantId, async (tx) => ({
      key: await searchKey(tx, s.source === 'maps' ? 'google' : 'brave'),
      country: (await tx.one('SELECT name_fr FROM countries WHERE code = $1', [s.countryCode]))?.nameFr as string | undefined,
      language: (await tx.one('SELECT language FROM users WHERE id = $1', [s.createdBy])).language as string,
    }));
    if (!ctx.key) throw new SearchError('search_auth', 'clé absente');
    const billed = () => db.tenant(tenantId, (tx) => tx.many('UPDATE lead_searches SET requests = requests + 1 WHERE id = $1', [searchId]));
    const share = Math.ceil(s.maxResults / s.keywords.length);
    const perKeyword: Target[][] = [];
    for (const keyword of s.keywords as string[]) {
      const query = [keyword, s.place, ctx.country].filter(Boolean).join(' '), list: Target[] = [];
      perKeyword.push(list);
      try {
        if (s.source === 'maps') {
          let pageToken: string | null | undefined;
          for (let page = 0; page < 3 && list.length < share && pageToken !== null; page++) {
            await billed();
            const r = await placesSearch(ctx.key, { query, country: s.countryCode, language: ctx.language, pageToken });
            list.push(...r.places.map((p) => ({ placeId: p.id, name: p.name, url: p.website && allowedResult(p.website) ? p.website : null })));
            pageToken = r.next;
          }
        } else {
          for (let page = 0; page < 3 && list.length < share; page++) {
            await billed();
            const urls = await braveSearch(ctx.key, WEB_PAGE)(query, page);
            for (const u of urls) { const h = site(u); if (h && allowedResult(u) && !NOT_A_COMPANY.test(h) && !list.some((x) => site(x.url!) === h)) list.push({ placeId: null, name: null, url: u }); }
            if (urls.length < WEB_PAGE) break;
          }
        }
      } catch (e) {
        if (!(e instanceof SearchError)) throw e;
        report(searchId, e);
        problem = e.code;
        if (e.code !== 'search_failed') break; // clé refusée ou quota : les mots-clés suivants échoueraient aussi
      }
    }

    // Un résultat de chaque mot-clé à tour de rôle, sans doublon.
    const targets = new Map<string, Target>();
    for (let i = 0; perKeyword.some((l) => l[i]) && targets.size < s.maxResults; i++) for (const l of perKeyword) {
      const t = l[i], h = t?.url && site(t.url);
      if (t && targets.size < s.maxResults && ![...targets.values()].some((x) => (t.placeId && x.placeId === t.placeId) || (h && x.url && site(x.url) === h))) targets.set(t.placeId ?? h!, t);
    }
    if (problem && !targets.size) { await failLeadSearch(db, tenantId, searchId, problem); return; }

    const queue = [...targets.values()].map((t, position) => ({ ...t, position }));
    let cancelled = false;
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let t; !cancelled && (t = queue.shift());) {
        const h = t.url && site(t.url);
        const state = await db.tenant(tenantId, async (tx) => {
          if ((await tx.one('SELECT status FROM lead_searches WHERE id = $1', [searchId]))?.status !== 'running') return 'cancelled';
          if (await tx.one('SELECT 1 AS x FROM lead_finds WHERE search_id = $1 AND (place_id = $2 OR site = $3)', [searchId, t!.placeId, h])) return 'done'; // reprise après un arrêt brutal
          if (await tx.one("SELECT 1 AS x FROM lead_finds WHERE status IN ('accepted','rejected') AND (place_id = $1 OR site = $2)", [t!.placeId, h])) {
            await tx.many('UPDATE lead_searches SET already_known = already_known + 1 WHERE id = $1', [searchId]);
            return 'done';
          }
          return 'new';
        });
        if (state === 'cancelled') cancelled = true;
        if (state !== 'new') continue;
        const f = await visit(fetcher, t);
        await db.tenant(tenantId, (tx) => tx.many(
          `INSERT INTO lead_finds (tenant_id, search_id, position, place_id, site, name, normalized_name, emails, phones, source_url, status, reason) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
          [tenantId, searchId, t!.position, t!.placeId, f.site, f.name, f.name && normalizeName(f.name), f.emails, f.phones, f.sourceUrl, f.reason ? 'unusable' : 'pending', f.reason]));
      }
    }));
    await db.tenant(tenantId, (tx) => tx.many("UPDATE lead_searches SET status = $2, error_code = $3, completed_at = now() WHERE id = $1 AND status = 'running'", [searchId, problem ? 'partial' : 'success', problem]));
  } catch (e) {
    if (!(e instanceof SearchError)) console.error(JSON.stringify({ level: 'error', msg: 'lead_search', searchId, error: (e as Error)?.stack }));
    await failLeadSearch(db, tenantId, searchId, e instanceof SearchError ? e.code : 'internal_error');
  } finally { if (!deps.fetcher) await fetcher.close(); }
}

const report = (searchId: string, e: Error) => console.error(JSON.stringify({ level: 'warn', msg: 'lead_search', searchId, error: e.message.slice(0, 300) }));
export const failLeadSearch = (db: Db, tenantId: string, searchId: string, code: string) => db.tenant(tenantId, (tx) => tx.many(
  "UPDATE lead_searches SET status = 'failed', error_code = $2, completed_at = now() WHERE id = $1 AND status IN ('queued','running')", [searchId, code]));

interface Visit { site: string | null; name: string | null; emails: string[]; phones: string[]; sourceUrl: string | null; reason: string | null }
async function visit(fetcher: PageFetcher, t: Target): Promise<Visit> {
  const none: Visit = { site: null, name: null, emails: [], phones: [], sourceUrl: null, reason: null };
  if (!t.url) return { ...none, reason: 'no_website' };
  const host = site(t.url);
  // Pour un lieu Google, l'adresse du site vient de Google : elle n'est conservée que si nous avons pu lire ce site.
  const kept = t.placeId ? none : { ...none, site: host, sourceUrl: t.url };
  if (!host) return { ...kept, reason: 'unreadable' };
  const get = (url: string) => fetcher.get(url, (h) => h === host);
  try {
    let home: Page;
    try { home = await get(new URL('/', t.url).href); } catch (e) { if (new URL(t.url).pathname === '/') throw e; home = await get(t.url); }
    const link = home.links.find((l) => /contact|coordonn|اتصل/i.test(`${l.label} ${l.url}`));
    const contact = link && await get(link.url).catch(() => undefined);
    const c = readContacts(contact ? [home, contact] : [home], t.name);
    const base = { ...none, site: host, name: c.name, sourceUrl: contact && !readContacts([home]).emails.length ? contact.url : home.url };
    if (c.directory) return { ...base, reason: 'directory' };
    return c.emails.length || c.phones.length ? { ...base, emails: c.emails, phones: c.phones } : { ...base, reason: 'no_contact' };
  } catch (e) {
    return { ...kept, reason: e instanceof PageError && e.code === 'robots' ? 'robots' : 'unreadable' };
  }
}
