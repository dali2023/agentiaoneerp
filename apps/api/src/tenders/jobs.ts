import { createHash } from 'node:crypto';
import { LlmError, MissionError, PageError } from '../ai/errors.js';
import { decodeName, type Page, PageFetcher, siteOf } from '../ai/fetcher.js';
import { fold } from '../ai/grounding.js';
import type { Llm } from '../ai/llm.js';
import { meteredLlm } from '../ai/metered.js';
import { resolveLlm } from '../ai/providers.js';
import type { Db, Tx } from '../database/db.js';
import { notify } from '../common/notify.js';
import { inboxDue } from '../messages/inbox.js';
import { runSequences } from '../leads/sequences.js';
import { remindLateLeads, usersWith } from '../leads/leads.js';
import { runDueReports } from '../reports/schedule.js';
import { explainScore } from '../modules/scoring.js';
import { assessFit, chunkPages, extractRequirements, MAX_CHUNKS, MAX_REQUIREMENTS, pickNotices, readNotice, type Requirement, requirementKey, type SourcePage, TENDER_CRITERIA, TENDER_WEIGHTS } from './agents.js';
import { DocumentError, extractDocument, MAX_DOC_BYTES, sniff } from './extract.js';

export interface TenderDeps { db: Db; fetcher?: PageFetcher; llmRetryMs?: number }
export interface TenderJob { tenantId: string; tenderId: string }
export interface WatchJob { tenantId: string; ruleId: string }

const MAX_NOTICES = 15, MAX_LINKED = 6, MAX_SHOWN = 150;
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const codeOf = (e: unknown) => (e instanceof LlmError || e instanceof PageError || e instanceof DocumentError || e instanceof MissionError ? e.code : null);
const report = (msg: string, id: string, e: unknown) => { if (!codeOf(e)) console.error(JSON.stringify({ level: 'error', msg, id, error: (e as Error)?.stack ?? String(e) })); };
/** Jour courant à l'extrémité ouest du monde : un avis n'est dit expiré que lorsqu'il l'est partout. */
export const lastOpenDay = () => new Date(Date.now() - 12 * 3600_000).toISOString().slice(0, 10);

/** Personnes qui traitent les appels d'offres. */
const handlers = (tx: Tx) => usersWith(tx, 'tenders:write');

async function modelFor(db: Db, tenantId: string, ref: { tenderId?: string; ruleId?: string }, retryMs?: number): Promise<Llm> {
  const cfg = await db.tenant(tenantId, (tx) => resolveLlm(tx));
  if (!cfg) throw new MissionError('ai_not_configured');
  return meteredLlm(db, tenantId, cfg, ref, retryMs);
}

/* ---------- Surveillance ---------- */

export async function runWatch(deps: TenderDeps, { tenantId, ruleId }: WatchJob) {
  const { db } = deps, fetcher = deps.fetcher ?? new PageFetcher();
  const result = { sources: 0, examined: 0, created: 0, expired: 0, duplicates: 0, failed: 0, remaining: 0 };
  let error: string | null = null;
  try {
    const ctx = await db.tenant(tenantId, async (tx) => {
      const rule = await tx.one("UPDATE monitoring_rules SET status = 'running', status_at = now() WHERE id = $1 AND status IN ('queued','running') RETURNING *", [ruleId]);
      return rule && {
        rule, profile: (await tx.one('SELECT business_profile FROM ai_settings')).businessProfile as string | null,
        countries: (await tx.many('SELECT code FROM countries')).map((c) => c.code as string), people: await handlers(tx),
        sources: await tx.many('SELECT id, name, url, country_code FROM data_sources WHERE is_active AND id = ANY($1::uuid[]) ORDER BY name', [rule.sourceIds]),
      };
    });
    if (!ctx) return;
    if (!ctx.sources.length) throw new MissionError('no_active_source');
    const llm = await modelFor(db, tenantId, { ruleId }, deps.llmRetryMs);
    const watch = { keywords: ctx.rule.keywords, countries: ctx.rule.countries, businessProfile: ctx.profile };
    const seen = (url: string) => db.tenant(tenantId, (tx) => tx.many('INSERT INTO monitoring_seen (tenant_id, rule_id, url_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [tenantId, ruleId, sha(url)]));

    for (const source of ctx.sources) {
      const allowed = (s: string) => s === siteOf(source.url);
      let page: Page;
      const mark = (status: string) => db.tenant(tenantId, (tx) => tx.many('UPDATE data_sources SET last_checked_at = now(), last_status = $2 WHERE id = $1', [source.id, status]));
      try { page = await fetcher.get(source.url, allowed); await mark('ok'); result.sources++; } catch (e) {
        if (!(e instanceof PageError)) throw e;
        await mark(e.code); result.failed++; continue;
      }
      const all = [...page.links, ...page.documents].filter((l) => l.url !== page.url);
      const known = new Set((await db.tenant(tenantId, (tx) => tx.many('SELECT url_hash FROM monitoring_seen WHERE rule_id = $1 AND url_hash = ANY($2)', [ruleId, all.map((l) => sha(l.url))]))).map((r) => r.urlHash));
      const fresh = all.filter((l) => !known.has(sha(l.url)));
      const shown = fresh.slice(0, MAX_SHOWN);
      result.remaining += fresh.length - shown.length;
      if (!shown.length) continue; // rien de nouveau : aucun appel au modèle
      const picked = await pickNotices(llm, watch, page, shown);
      for (const [i, l] of shown.entries()) if (!picked.includes(i)) await seen(l.url);
      result.remaining += Math.max(0, picked.length - MAX_NOTICES);
      for (const i of picked.slice(0, MAX_NOTICES)) {
        const link = shown[i]!;
        result.examined++;
        try {
          const outcome = await examine(link, source.countryCode, allowed);
          if (outcome) result[outcome]++;
          await seen(link.url);
        } catch (e) {
          if (e instanceof LlmError && e.fatal) throw e;
          report('tender_notice', ruleId, e);
          result.failed++;
          // Une panne passagère sera réessayée au prochain passage ; un refus définitif, non.
          if (!(e instanceof PageError && ['network', 'http_error'].includes(e.code)) && !(e instanceof LlmError)) await seen(link.url);
        }
      }
    }

    async function examine(link: { url: string; label: string }, sourceCountry: string | null, allowed: (s: string) => boolean): Promise<'created' | 'expired' | 'duplicates' | null> {
      const isDoc = /\.(pdf|docx)$/i.test(new URL(link.url).pathname);
      let source: { url: string; title: string; text: string }, documents: { url: string; label: string }[], file: Buffer | null = null;
      if (isDoc) {
        file = await fetcher.file(link.url, allowed, MAX_DOC_BYTES);
        const doc = await extractDocument(file);
        source = { url: link.url, title: link.label, text: doc.pages.map((p) => p.text).join('\n') };
        documents = [link];
      } else { const p = await fetcher.get(link.url, allowed); source = p; documents = p.documents; }
      const n = await readNotice(llm, watch, source, ctx!.countries);
      if (!n) return null;
      const country = n.countryCode ?? sourceCountry;
      if (country && watch.countries.length && !watch.countries.includes(country)) return null;
      if (n.deadline && n.deadline.on < lastOpenDay()) return 'expired';
      return db.tenant(tenantId, async (tx) => {
        // Le même avis publié sur deux portails : même référence et même acheteur.
        if (n.reference && n.buyer) {
          const same = await tx.many('SELECT buyer, reference FROM tenders WHERE reference IS NOT NULL AND buyer IS NOT NULL AND lower(reference) = lower($1)', [n.reference]);
          if (same.some((s) => fold(s.buyer) === fold(n.buyer!))) return 'duplicates' as const;
        }
        const t = await tx.one(
          `INSERT INTO tenders (tenant_id, origin, rule_id, title, buyer, reference, country_code, url, description, published_on, deadline_on, deadline_time, deadline_quote)
           VALUES ($1,'agent',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (tenant_id, url) DO NOTHING RETURNING id, title`,
          [tenantId, ruleId, n.title, n.buyer, n.reference, country, link.url, n.description, n.publishedOn, n.deadline?.on, n.deadline?.time, n.deadline?.quote]);
        if (!t) return 'duplicates' as const;
        if (!isDoc) await addNotice(tx, tenantId, t.id, source);
        for (const d of documents.slice(0, MAX_LINKED)) await addLink(tx, tenantId, t.id, d);
        await notify(tx, tenantId, ctx!.people, 'tender_new', `new:${t.id}`, { tenderId: t.id, title: t.title, deadlineOn: n.deadline?.on ?? null });
        return 'created' as const;
      });
    }
  } catch (e) { report('watch', ruleId, e); error = codeOf(e) ?? 'internal_error'; } finally {
    if (!deps.fetcher) await fetcher.close();
  }
  await db.tenant(tenantId, (tx) => tx.many(
    "UPDATE monitoring_rules SET status = 'idle', status_at = now(), last_run_at = now(), last_error = $2, last_result = $3 WHERE id = $1 AND status <> 'idle'", [ruleId, error, JSON.stringify(result)]));
}

const addNotice = (tx: Tx, tenantId: string, tenderId: string, p: { url: string; title: string; text: string }) => tx.many(
  "INSERT INTO tender_documents (tenant_id, tender_id, origin, file_name, url, doc_type, pages, status) VALUES ($1,$2,'notice',$3,$4,'html',$5,'ready') ON CONFLICT DO NOTHING",
  [tenantId, tenderId, (p.title || p.url).slice(0, 255), p.url, JSON.stringify([{ n: null, text: p.text, ocr: false }])]);
const addLink = (tx: Tx, tenantId: string, tenderId: string, d: { url: string; label: string }) => tx.many(
  "INSERT INTO tender_documents (tenant_id, tender_id, origin, file_name, url) VALUES ($1,$2,'link',$3,$4) ON CONFLICT DO NOTHING", [tenantId, tenderId, (decodeName(new URL(d.url)) || d.label).slice(0, 255), d.url]);

/* ---------- Analyse d'un dossier ---------- */

export async function runAnalysis(deps: TenderDeps, { tenantId, tenderId }: TenderJob) {
  const { db } = deps, fetcher = deps.fetcher ?? new PageFetcher(), warnings = new Set<string>();
  try {
    const t = await db.tenant(tenantId, (tx) => tx.one("UPDATE tenders SET analysis_status = 'running', updated_at = now() WHERE id = $1 AND analysis_status IN ('queued','running') RETURNING *", [tenderId]));
    if (!t) return;
    const llm = await modelFor(db, tenantId, { tenderId }, deps.llmRetryMs);

    if (t.url) {
      const allowed = (s: string) => s === siteOf(t.url), isDoc = /\.(pdf|docx)$/i.test(new URL(t.url).pathname);
      if (isDoc) await db.tenant(tenantId, (tx) => addLink(tx, tenantId, tenderId, { url: t.url, label: '' }));
      else if (!await db.tenant(tenantId, (tx) => tx.one("SELECT 1 AS x FROM tender_documents WHERE tender_id = $1 AND origin = 'notice'", [tenderId]))) {
        try {
          const p = await fetcher.get(t.url, allowed);
          await db.tenant(tenantId, async (tx) => { await addNotice(tx, tenantId, tenderId, { ...p, url: t.url }); for (const d of p.documents.slice(0, MAX_LINKED)) await addLink(tx, tenantId, tenderId, d); });
        } catch (e) { if (!(e instanceof PageError)) throw e; warnings.add('notice_unread'); }
      }
    }
    await readDocuments(db, fetcher, tenantId, tenderId, t.url);

    const docs = await db.tenant(tenantId, (tx) => tx.many("SELECT id, file_name, origin, pages, ocr_pages, truncated, status FROM tender_documents WHERE tender_id = $1 ORDER BY origin = 'notice' DESC, created_at, id", [tenderId]));
    const ready = docs.filter((d) => d.status === 'ready');
    if (docs.some((d) => d.status === 'failed')) warnings.add('documents_failed');
    if (docs.some((d) => d.ocrPages > 0)) warnings.add('ocr_used');
    if (docs.some((d) => d.truncated)) warnings.add('documents_truncated');
    if (!ready.length) throw new MissionError('no_document');
    if (!ready.some((d) => d.origin !== 'notice')) warnings.add('notice_only');

    const chunks = chunkPages(ready.flatMap((d): SourcePage[] => d.pages.map((p: any) => ({ ...p, documentId: d.id, name: d.fileName }))));
    if (chunks.length > MAX_CHUNKS) warnings.add('documents_truncated');
    const found = new Map<string, Requirement>();
    let deadline: Awaited<ReturnType<typeof extractRequirements>>['deadline'] = null;
    for (const c of chunks.slice(0, MAX_CHUNKS)) {
      const r = await extractRequirements(llm, c);
      for (const q of r.requirements) if (!found.has(requirementKey(q))) found.set(requirementKey(q), q);
      deadline ??= r.deadline;
      if (r.rejected) warnings.add('ungrounded_dropped');
    }
    const requirements = [...found.values()].slice(0, MAX_REQUIREMENTS);
    if (found.size > MAX_REQUIREMENTS) warnings.add('documents_truncated');
    if (!requirements.length) warnings.add('no_requirement');
    const profile = await db.tenant(tenantId, async (tx) => (await tx.one('SELECT business_profile FROM ai_settings')).businessProfile as string | null);
    if (!profile) warnings.add('no_profile');
    const fit = await assessFit(llm, t, requirements, profile);
    const score = profile ? explainScore(TENDER_CRITERIA, TENDER_WEIGHTS, fit.assessments) : null;

    await db.tenant(tenantId, async (tx) => {
      const now = await tx.one('SELECT deadline_on, deadline_quote, title, created_by, analysis_requested_by FROM tenders WHERE id = $1 FOR UPDATE', [tenderId]);
      // Les vérifications faites par une personne survivent à une nouvelle analyse.
      await tx.many("DELETE FROM tender_requirements WHERE tender_id = $1 AND origin = 'agent' AND status = 'unverified' AND note IS NULL", [tenderId]);
      const kept = new Set((await tx.many('SELECT quote, label FROM tender_requirements WHERE tender_id = $1', [tenderId])).map((r) => requirementKey(r as any)));
      for (const [i, q] of requirements.entries()) if (!kept.has(requirementKey(q))) await tx.many(
        `INSERT INTO tender_requirements (tenant_id, tender_id, origin, kind, label, quote, document_id, page, ocr, mandatory, hint, position)
         VALUES ($1,$2,'agent',$3,$4,$5,(SELECT id FROM tender_documents WHERE id = $6),$7,$8,$9,$10,$11)`,
        [tenantId, tenderId, q.kind, q.label, q.quote, q.documentId, q.page, q.ocr, q.mandatory, fit.hints.get(i), i]);
      // Une date déjà connue n'est pas écrasée : l'écart est signalé, une personne tranche.
      if (deadline && !now.deadlineOn) await tx.many('UPDATE tenders SET deadline_on = $2, deadline_time = $3, deadline_quote = $4 WHERE id = $1', [tenderId, deadline.on, deadline.time, deadline.quote]);
      else if (deadline && deadline.on !== now.deadlineOn) warnings.add('deadline_conflict');
      if (!deadline && !now.deadlineOn) warnings.add('no_deadline');
      await tx.many(
        `UPDATE tenders SET analysis_status = 'done', analysis_error = NULL, analysis_warnings = $2, analyzed_at = now(), summary = $3, score = $4, grade = $5, score_confidence = $6, breakdown = $7, missing = $8, updated_at = now() WHERE id = $1`,
        [tenderId, [...warnings], fit.summary, score?.score, score?.grade, score?.confidence, score && JSON.stringify(score.breakdown), score?.missing ?? []]);
      if (now.analysisRequestedBy) await notify(tx, tenantId, [now.analysisRequestedBy], 'tender_analyzed', `analyzed:${tenderId}:${Date.now()}`, { tenderId, title: now.title });
    });
  } catch (e) {
    report('tender_analysis', tenderId, e);
    await failAnalysis(db, tenantId, tenderId, codeOf(e) ?? 'internal_error', [...warnings]);
  } finally { if (!deps.fetcher) await fetcher.close(); }
}
export const failAnalysis = (db: Db, tenantId: string, tenderId: string, code: string, warnings: string[] = []) => db.tenant(tenantId, (tx) => tx.many(
  "UPDATE tenders SET analysis_status = 'failed', analysis_error = $2, analysis_warnings = $3, updated_at = now() WHERE id = $1 AND analysis_status IN ('queued','running')", [tenderId, code, warnings]));

async function readDocuments(db: Db, fetcher: PageFetcher, tenantId: string, tenderId: string, tenderUrl: string | null) {
  // Un échec de téléchargement est retenté à chaque analyse ; un fichier illisible, non.
  const pending = await db.tenant(tenantId, (tx) => tx.many("SELECT id, origin, url FROM tender_documents WHERE tender_id = $1 AND (status = 'pending' OR (status = 'failed' AND content IS NULL AND origin = 'link')) ORDER BY created_at, id", [tenderId]));
  for (const d of pending) {
    try {
      let content: Buffer;
      if (d.origin === 'link') {
        content = await fetcher.file(d.url, (s) => s === siteOf(tenderUrl ?? d.url), MAX_DOC_BYTES);
        const type = sniff(content);
        if (!type) throw new DocumentError('doc_type');
        const twin = await db.tenant(tenantId, (tx) => tx.one('SELECT 1 AS x FROM tender_documents WHERE tender_id = $1 AND sha256 = $2 AND id <> $3', [tenderId, sha(content), d.id]));
        if (twin) { await db.tenant(tenantId, (tx) => tx.many('DELETE FROM tender_documents WHERE id = $1', [d.id])); continue; }
        await db.tenant(tenantId, (tx) => tx.many('UPDATE tender_documents SET content = $2, size_bytes = $3, sha256 = $4, doc_type = $5 WHERE id = $1', [d.id, content, content.length, sha(content), type]));
      } else content = (await db.tenant(tenantId, (tx) => tx.one('SELECT content FROM tender_documents WHERE id = $1', [d.id])))?.content;
      if (!content) continue; // supprimé entre-temps
      const x = await extractDocument(content);
      // PostgreSQL refuse le caractère nul, que certains PDF contiennent.
      const pages = JSON.stringify(x.pages.map((p) => ({ ...p, text: p.text.replaceAll('\0', '') })));
      await db.tenant(tenantId, (tx) => tx.many("UPDATE tender_documents SET status = 'ready', error_code = NULL, pages = $2, page_count = $3, ocr_pages = $4, truncated = $5 WHERE id = $1", [d.id, pages, x.pageCount, x.ocrPages, x.truncated]));
    } catch (e) {
      report('tender_document', d.id, e);
      await db.tenant(tenantId, (tx) => tx.many("UPDATE tender_documents SET status = 'failed', error_code = $2 WHERE id = $1", [d.id, codeOf(e) ?? 'internal_error']));
    }
  }
}

/* ---------- Horloge ---------- */

const REMINDERS = [7, 2];
/** Toutes les cinq minutes : surveillances dues, échéances proches, leads sans réponse et relances, organisation par organisation. */
export async function tick(db: Db, watch: (job: WatchJob) => Promise<void>, draft: (job: { tenantId: string; messageId: string }) => Promise<void>, read: (tenantId: string) => Promise<void> = async () => {}) {
  const tenants = await db.global((tx) => tx.many("SELECT id FROM platform_list_tenants() WHERE status = 'active'"));
  for (const { id: tenantId } of tenants) {
    try {
      const due = await db.tenant(tenantId, async (tx) => {
        await tx.many("UPDATE monitoring_rules SET status = 'idle', last_error = 'interrupted' WHERE status <> 'idle' AND status_at < now() - interval '2 hours'");
        const today = new Date().toISOString().slice(0, 10);
        const near = await tx.many("SELECT id, title, deadline_on, assigned_to, deadline_on - $1::date AS days FROM tenders WHERE status IN ('new','go') AND deadline_on BETWEEN $1::date AND $1::date + $2::int", [today, REMINDERS[0]]);
        const people = near.some((t) => !t.assignedTo) ? await handlers(tx) : [];
        for (const t of near) {
          const step = REMINDERS.filter((d) => t.days <= d).at(-1)!; // clé avec la date : une échéance reportée prévient de nouveau
          await notify(tx, tenantId, t.assignedTo ? [t.assignedTo] : people, 'tender_deadline', `deadline:${t.id}:${t.deadlineOn}:${step}`, { tenderId: t.id, title: t.title, deadlineOn: t.deadlineOn });
        }
        await remindLateLeads(tx, tenantId);
        return tx.many("UPDATE monitoring_rules SET status = 'queued', status_at = now(), next_run_at = now() + make_interval(hours => frequency_hours) WHERE is_active AND status = 'idle' AND next_run_at <= now() RETURNING id");
      });
      if (await db.tenant(tenantId, inboxDue)) try { await read(tenantId); } catch (e) { report('inbox_enqueue', tenantId, e); }
      await runDueReports(db, tenantId);
      await runSequences(db, tenantId, draft);
      for (const r of due) try { await watch({ tenantId, ruleId: r.id }); } catch (e) { report('watch_enqueue', r.id, e); await releaseRule(db, tenantId, r.id, 'queue_unavailable'); }
    } catch (e) { report('tick', tenantId, e); }
  }
}
export const releaseRule = (db: Db, tenantId: string, ruleId: string, code: string) => db.tenant(tenantId, (tx) => tx.many("UPDATE monitoring_rules SET status = 'idle', status_at = now(), last_error = $2 WHERE id = $1 AND status <> 'idle'", [ruleId, code]));
