import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { config } from '../common/config.js';
import { domainOf, normalizeName } from '../common/normalize.js';
import type { Db } from '../database/db.js';
import { findDuplicates } from '../modules/companies.controller.js';
import { type Assessment, computeScore } from '../modules/scoring.js';
import { assess, type Brief, enrichFromSite, extractOrganizations, type Found, planSearches } from './agents.js';
import { LlmError, MissionError, PageError } from './errors.js';
import { type Page, PageFetcher, siteOf } from './fetcher.js';
import { Llm } from './llm.js';
import { resolveLlm } from './providers.js';
import { allowedResult, braveSearch, type SearchFn } from './search.js';

export interface MissionInput { countries: string[]; sectors: string[]; keywords: string[]; sourceIds: string[]; maxResults: number; useWebSearch: boolean; enrich: boolean }
export interface MissionDeps { db: Db; fetcher?: PageFetcher; search?: SearchFn; llmRetryMs?: number }

interface Candidate extends Found { normalizedName: string; duplicateOf: string | null; duplicateMatch: string | null; evidence: { url: string; text: string }[]; assessments: Assessment[] | null }
interface Target { url: string; site: string; depth: number; sourceId: string | null }
type Stop = LlmError['code'] | 'cancelled';

const State = Annotation.Root({
  frontier: Annotation<Target[]>, seen: Annotation<string[]>, pagesRead: Annotation<number>, attempts: Annotation<number>,
  candidates: Annotation<Candidate[]>, warnings: Annotation<string[]>, stop: Annotation<Stop | null>,
});
type S = typeof State.State;

const MAX_DEPTH = 3;
const maxPages = (n: number) => Math.min(60, 10 + Math.ceil(n / 2));
const add = (list: string[], ...w: string[]) => [...new Set([...list, ...w])];

async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => { for (let x; (x = queue.shift()) !== undefined;) await fn(x); }));
}

/** Exécute une mission de recherche. Aucune transaction n'est gardée ouverte pendant un appel réseau. */
export async function runMission(deps: MissionDeps, tenantId: string, taskId: string): Promise<void> {
  const { db } = deps;
  const task = await db.tenant(tenantId, (tx) => tx.one(
    `UPDATE ai_tasks SET status = 'running', started_at = coalesce(started_at, now()) WHERE id = $1 AND status IN ('queued','running') RETURNING *`, [taskId]));
  if (!task) return; // annulée avant de commencer, ou déjà terminée
  const input: MissionInput = task.input;
  const fetcher = deps.fetcher ?? new PageFetcher();
  try {
    const ctx = await db.tenant(tenantId, async (tx) => ({
      llm: (await resolveLlm(tx))!,
      settings: await tx.one('SELECT * FROM ai_settings'),
      weights: (await tx.one('SELECT weights FROM scoring_configs')).weights,
      countries: (await tx.many('SELECT code FROM countries')).map((c) => c.code as string),
      sectors: (await tx.many('SELECT key FROM sectors')).map((s) => s.key as string),
      sources: await tx.many('SELECT * FROM data_sources WHERE is_active AND id = ANY($1::uuid[]) ORDER BY name', [input.sourceIds]),
    }));
    if (!ctx.llm) throw new MissionError('ai_not_configured');
    const event = (agent: string, type: string, data: object = {}) => db.tenant(tenantId, (tx) =>
      tx.many('INSERT INTO ai_task_events (tenant_id, task_id, agent, type, data) VALUES ($1,$2,$3,$4,$5)', [tenantId, taskId, agent, type, JSON.stringify(data)]));
    const cancelled = async () => (await db.tenant(tenantId, (tx) => tx.one('SELECT status FROM ai_tasks WHERE id = $1', [taskId])))?.status === 'cancelled';
    const llm = new Llm(ctx.llm, {
      beforeCall: async () => {
        const used = (await db.tenant(tenantId, (tx) => tx.one(
          "SELECT coalesce(sum(input_tokens + output_tokens), 0)::float8 AS n FROM ai_runs WHERE created_at >= date_trunc('month', now())")))!.n;
        if (used >= ctx.settings.monthlyTokenLimit) throw new LlmError('quota_exceeded', 'quota mensuel atteint', true);
      },
      record: async (r) => {
        await db.tenant(tenantId, (tx) => tx.many(
          'INSERT INTO ai_runs (tenant_id, task_id, agent, model, prompt_version, input_tokens, output_tokens, cost_usd, latency_ms, error_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [tenantId, taskId, r.agent, r.model, r.promptVersion, r.inputTokens, r.outputTokens, r.costUsd, r.latencyMs, r.errorCode]));
      },
    }, deps.llmRetryMs);
    const b: Brief = { objective: task.objective, countries: input.countries, sectors: input.sectors, keywords: input.keywords, businessProfile: ctx.settings.businessProfile };

    const plan = async (): Promise<Partial<S>> => {
      const frontier: Target[] = ctx.sources.map((s) => ({ url: s.url, site: siteOf(s.url), depth: 0, sourceId: s.id }));
      const warnings: string[] = [];
      const search = deps.search ?? (config().braveApiKey ? braveSearch : undefined);
      if (input.useWebSearch && search) {
        const queries = await planSearches(llm, b);
        await event('planner', 'planned', { queries });
        for (const q of queries) {
          try { for (const url of (await search(q)).filter(allowedResult)) if (!frontier.some((f) => f.url === url)) frontier.push({ url, site: siteOf(url), depth: 1, sourceId: null }); } catch (e) {
            console.error(JSON.stringify({ level: 'warn', msg: 'search', error: String(e) }));
            warnings.push('search_failed');
          }
        }
      }
      return { frontier, warnings: add([], ...warnings), seen: [], pagesRead: 0, attempts: 0, candidates: [], stop: null };
    };

    const read = async (s: S): Promise<Partial<S>> => {
      const [target, ...rest] = s.frontier;
      if (!target) return {};
      if (await cancelled()) return { stop: 'cancelled' };
      const base = { frontier: rest, seen: [...s.seen, target.url], attempts: s.attempts + 1 };
      const checked = (status: string) => (target.sourceId
        ? db.tenant(tenantId, (tx) => tx.many('UPDATE data_sources SET last_checked_at = now(), last_status = $2 WHERE id = $1', [target.sourceId, status])) : null);
      let page: Page;
      try { page = await fetcher.get(target.url, (site) => site === target.site); } catch (e) {
        const code = e instanceof PageError ? e.code : 'network';
        await event('research', 'page_refused', { url: target.url, reason: code });
        await checked(code);
        return { ...base, warnings: add(s.warnings, 'pages_refused') };
      }
      await checked('ok');
      try {
        const r = await extractOrganizations(llm, b, page, ctx);
        const candidates = [...s.candidates];
        let added = 0;
        for (const f of r.found) {
          const normalizedName = normalizeName(f.name), domain = domainOf(f.website);
          const known = candidates.find((c) => c.normalizedName === normalizedName || (domain && domainOf(c.website) === domain));
          const proof = { url: page.url, text: f.excerpt };
          if (known) {
            known.website ??= f.website; known.city ??= f.city; known.countryCode ??= f.countryCode; known.sectorKey ??= f.sectorKey; known.description ??= f.description;
            known.contacts.push(...f.contacts.filter((x) => !known.contacts.some((y) => y.fullName === x.fullName)));
            if (!known.evidence.some((e) => e.text === proof.text)) known.evidence.push(proof);
          } else if (candidates.length < input.maxResults) {
            candidates.push({ ...f, normalizedName, duplicateOf: null, duplicateMatch: null, evidence: [proof], assessments: null });
            added++;
          }
        }
        // Une page consacrée à une seule organisation sert de preuve complète pour le score.
        if (r.found.length === 1) candidates.find((c) => c.normalizedName === normalizeName(r.found[0]!.name))?.evidence.push({ url: page.url, text: page.text.slice(0, 6000) });
        await event('research', 'page', { url: page.url, title: page.title, found: added, rejected: r.rejected });
        const queued = new Set([...base.seen, ...rest.map((t) => t.url)]);
        const next = target.depth >= MAX_DEPTH ? [] : r.follow.filter((u) => !queued.has(u)).map((url) => ({ url, site: target.site, depth: target.depth + 1, sourceId: null }));
        return {
          ...base, frontier: [...rest, ...next], pagesRead: s.pagesRead + 1, candidates,
          warnings: add(s.warnings, ...(r.rejected ? ['ungrounded_dropped'] : []), ...(r.truncated ? ['page_truncated'] : [])),
        };
      } catch (e) {
        if (!(e instanceof LlmError)) throw e;
        await event('research', 'page_failed', { url: page.url, reason: e.code });
        return { ...base, warnings: add(s.warnings, 'pages_not_analyzed'), stop: e.fatal ? e.code : null };
      }
    };
    const more = (s: S) => (!s.stop && s.frontier.length && s.candidates.length < input.maxResults && s.attempts < maxPages(input.maxResults) ? 'read' : 'dedupe');

    const dedupe = async (s: S): Promise<Partial<S>> => {
      if (!s.pagesRead && s.stop !== 'cancelled') throw new MissionError(s.stop ?? (s.warnings.includes('pages_not_analyzed') ? 'llm_invalid_output' : 'no_page_read'));
      await db.tenant(tenantId, async (tx) => {
        for (const c of s.candidates) {
          const [d] = await findDuplicates(tx, c);
          if (d) { c.duplicateOf = d.id; c.duplicateMatch = d.match; }
        }
      });
      await event('orchestrator', 'deduped', { candidates: s.candidates.length, duplicates: s.candidates.filter((c) => c.duplicateMatch).length });
      return { candidates: s.candidates };
    };

    /** Étape par organisation : un échec isolé est signalé, un échec fatal arrête les suivantes. */
    const each = async (s: S, items: Candidate[], size: number, warning: string, fn: (c: Candidate) => Promise<void>): Promise<Partial<S>> => {
      let stop = s.stop, warnings = s.warnings;
      await pool(items, size, async (c) => {
        if (stop || (await cancelled() && (stop = 'cancelled'))) return;
        try { await fn(c); } catch (e) {
          if (e instanceof PageError || e instanceof LlmError) warnings = add(warnings, warning); else throw e;
          if (e instanceof LlmError && e.fatal) stop ??= e.code;
        }
      });
      return { stop, warnings, candidates: s.candidates };
    };
    // Un doublon exact est déjà dans le CRM : inutile de payer son analyse.
    const fresh = (s: S) => s.candidates.filter((c) => c.duplicateMatch !== 'exact');

    const enrich = async (s: S): Promise<Partial<S>> => {
      const items = fresh(s).filter((c) => c.website && allowedResult(c.website)).slice(0, 30);
      if (!input.enrich || s.stop || !items.length) return {};
      let done = 0;
      const r = await each(s, items, 3, 'enrichment_incomplete', async (c) => {
        const site = siteOf(c.website!);
        const home = await fetcher.get(c.website!, (x) => x === site).catch(async (e) => {
          await event('enrichment', 'page_refused', { url: c.website, reason: e instanceof PageError ? e.code : 'network' });
          throw e;
        });
        const link = home.links.find((l) => /contact|اتصل/i.test(`${l.label} ${l.url}`));
        const contactPage = link && await fetcher.get(link.url, (x) => x === site).catch(() => undefined);
        for (const page of [home, contactPage]) {
          if (!page) continue;
          const info = await enrichFromSite(llm, c.name, page);
          await event('enrichment', 'page', { url: page.url, title: page.title, matched: !!info });
          if (!info) break;
          c.description ??= info.description; c.city ??= info.city;
          c.contacts.push(...info.contacts.filter((x) => !c.contacts.some((y) => y.fullName === x.fullName)));
          c.evidence.push({ url: page.url, text: page.text.slice(0, 6000) });
        }
        done++;
      });
      await event('enrichment', 'enriched', { count: done });
      return r;
    };

    const score = async (s: S): Promise<Partial<S>> => {
      if (s.stop) return {};
      let done = 0;
      const r = await each(s, fresh(s), 4, 'scoring_incomplete', async (c) => {
        c.assessments = await assess(llm, b, c.name, c.evidence.slice(0, 4));
        done++;
      });
      await event('scoring', 'scored', { count: done });
      return r;
    };

    const save = async (s: S): Promise<Partial<S>> => {
      await db.tenant(tenantId, async (tx) => {
        await tx.many("DELETE FROM ai_candidates WHERE task_id = $1 AND status = 'pending'", [taskId]); // reprise après un arrêt brutal
        for (const c of s.candidates) {
          const r = c.assessments && computeScore(ctx.weights, c.assessments);
          await tx.many(
            `INSERT INTO ai_candidates (tenant_id, task_id, name, normalized_name, country_code, sector_key, city, website, company_type, description, excerpt, source_url, contacts,
               assessments, score, grade, score_confidence, duplicate_of, duplicate_match)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT DO NOTHING`,
            [tenantId, taskId, c.name, c.normalizedName, c.countryCode, c.sectorKey, c.city, c.website, c.companyType, c.description, c.excerpt, c.sourceUrl, JSON.stringify(c.contacts.slice(0, 20)),
              JSON.stringify(c.assessments ?? []), r?.score, r?.grade, r?.confidence, c.duplicateOf, c.duplicateMatch]);
        }
        const warnings = s.stop && s.stop !== 'cancelled' ? add(s.warnings, s.stop) : s.warnings;
        // Une annulation arrivée entre-temps garde son statut.
        await tx.many("UPDATE ai_tasks SET status = CASE WHEN status = 'cancelled' THEN status ELSE $2 END, warnings = $3, completed_at = now() WHERE id = $1",
          [taskId, warnings.length ? 'partial' : 'success', JSON.stringify(warnings)]);
      });
      return {};
    };

    const graph = new StateGraph(State)
      .addNode('plan', plan).addNode('read', read).addNode('dedupe', dedupe).addNode('enrich', enrich).addNode('score', score).addNode('save', save)
      .addEdge(START, 'plan').addConditionalEdges('plan', more, ['read', 'dedupe']).addConditionalEdges('read', more, ['read', 'dedupe'])
      .addEdge('dedupe', 'enrich').addEdge('enrich', 'score').addEdge('score', 'save').addEdge('save', END).compile();
    await graph.invoke({}, { recursionLimit: 100 });
  } catch (e) {
    const code = e instanceof MissionError || e instanceof LlmError ? e.code : 'internal_error';
    if (code === 'internal_error') console.error(JSON.stringify({ level: 'error', msg: 'mission', taskId, error: (e as Error)?.stack }));
    await failTask(db, tenantId, taskId, code);
  } finally {
    if (!deps.fetcher) await fetcher.close();
  }
}

export const failTask = (db: Db, tenantId: string, taskId: string, code: string) => db.tenant(tenantId, (tx) => tx.many(
  "UPDATE ai_tasks SET status = 'failed', error_code = $2, completed_at = now() WHERE id = $1 AND status IN ('queued','running')", [taskId, code]));
