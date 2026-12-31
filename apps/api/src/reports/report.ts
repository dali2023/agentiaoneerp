import { Where } from '../common/http.js';
import type { Tx } from '../database/db.js';
import { FOLLOW_UPS, toFollowUp } from '../messages/follow-ups.js';

export const SECTIONS = ['indicators', 'breakdown', 'forecast', 'news', 'todo'] as const;
export type Section = (typeof SECTIONS)[number];
export interface Filters { assignedTo?: string; country?: string; sector?: string; marketId?: string }
export interface Viewer { userId: string; permissions: Set<string> }
export interface ReportOptions { from: string; to: string; timeZone: string; filters: Filters; sections: readonly Section[] }

const OPPS = 'opportunities o JOIN pipeline_stages s ON s.id = o.stage_id JOIN prospects p ON p.id = o.prospect_id JOIN companies c ON c.id = p.company_id';
const PROSPECTS = 'prospects p JOIN companies c ON c.id = p.company_id';
const WEIGHTED = 'round(sum(o.amount * o.probability / 100), 3)';
const rate = (n: number, total: number) => (total ? Math.round((n / total) * 1000) / 10 : null);
const sum = (rows: any[], k: string) => rows.reduce((s, r) => s + r[k], 0);

/** Prévision : la confiance dépend de l'historique d'affaires closes et de la part d'affaires ouvertes complètes (montant et date à venir). */
export function forecastConfidence(closed: number, open: number, complete: number): 'high' | 'medium' | 'low' {
  const share = open ? complete / open : 0;
  return closed >= 30 && share >= 0.8 ? 'high' : closed >= 10 && share >= 0.5 ? 'medium' : 'low';
}

/**
 * Tous les chiffres viennent des enregistrements visibles de la personne ; « null » signifie que la donnée n'existe pas
 * pour ce périmètre, jamais zéro. Les montants ne sont pas additionnés entre devises.
 */
export async function buildReport(tx: Tx, viewer: Viewer, o: ReportOptions) {
  const all = viewer.permissions.has('crm:read_all');
  const f: Filters = { ...o.filters, assignedTo: all ? o.filters.assignedTo : viewer.userId };
  const has = (s: Section) => o.sections.includes(s);
  // Bornes : jours entiers dans le fuseau de la personne ; période précédente de même durée, juste avant.
  const b = (await tx.one(
    `SELECT $1::date::timestamp AT TIME ZONE $3 AS "from", ($2::date + 1)::timestamp AT TIME ZONE $3 AS "to", ($1::date - ($2::date - $1::date + 1))::timestamp AT TIME ZONE $3 AS prev,
       ($1::date - ($2::date - $1::date + 1))::text AS prev_from, ($1::date - 1)::text AS prev_to, $2::date - $1::date + 1 AS days, (now() AT TIME ZONE $3)::date::text AS today`,
    [o.from, o.to, o.timeZone]))!;

  /** Filtres communs ; owner : colonne du responsable selon le sujet compté. */
  const scoped = (owner: string, country = 'c.country_code') => {
    const w = new Where();
    if (f.assignedTo) w.add(`${owner} = ?`, f.assignedTo);
    if (f.country) w.add(`${country} = ?`, f.country);
    if (f.sector) w.add('c.sector_key = ?', f.sector);
    if (f.marketId) w.add('p.market_id = ?', f.marketId);
    return w;
  };
  /** Compte sur la période et sur la précédente, d'après la date « at ». */
  async function compare(from: string, where: Where, at: string, select: Record<string, string>) {
    where.add(`${at} >= ? AND ${at} < ?`, b.prev, b.to);
    const keys = Object.keys(select);
    const rows = await tx.many(`SELECT ${at} >= $${where.params.length + 1} AS cur, ${keys.map((k) => `${select[k]} AS "${k}"`).join(', ')} FROM ${from} ${where.sql} GROUP BY 1`, [...where.params, b.from]);
    const now = rows.find((r) => r.cur), before = rows.find((r) => !r.cur);
    return Object.fromEntries(keys.map((k) => [k, { current: now?.[k] ?? 0, previous: before?.[k] ?? 0 }])) as Record<string, { current: number; previous: number }>;
  }
  async function compareAmounts(where: Where, at: string) {
    where.add(`${at} >= ? AND ${at} < ?`, b.prev, b.to);
    const n = `$${where.params.length + 1}`;
    return tx.many(`SELECT o.currency, coalesce(sum(o.amount) FILTER (WHERE ${at} >= ${n}), 0) AS current, coalesce(sum(o.amount) FILTER (WHERE ${at} < ${n}), 0) AS previous,
        count(*) FILTER (WHERE ${at} >= ${n} AND o.amount IS NULL)::int AS without_amount FROM ${OPPS} ${where.sql} GROUP BY 1 ORDER BY 1`, [...where.params, b.from]);
  }
  const ratio = (n: { current: number; previous: number }, d: { current: number; previous: number }) => ({ current: rate(n.current, d.current), previous: rate(n.previous, d.previous), basis: d.current });

  // Un lead et un appel d'offres n'ont ni secteur ni marché : avec ces filtres, leur nombre serait trompeur.
  const generic = !f.sector && !f.marketId, unfiltered = all && generic && !f.country && !f.assignedTo;
  const seesTenders = viewer.permissions.has('tenders:read') && generic;
  const n = 'count(*)::int';

  async function indicators() {
    const created = await compare(PROSPECTS, scoped('p.assigned_to'), 'p.created_at', { n, withOpp: 'count(*) FILTER (WHERE EXISTS (SELECT 1 FROM opportunities x WHERE x.prospect_id = p.id))::int' });
    const qualified = await compare(PROSPECTS, scoped('p.assigned_to'), 'p.qualified_at', { n });
    // Un contact appartient à une entreprise : le responsable est celui du prospect rattaché.
    const contacts = await compare('contacts k JOIN companies c ON c.id = k.company_id LEFT JOIN prospects p ON p.company_id = c.id', scoped('p.assigned_to'), 'k.created_at', { n });
    const opps = await compare(OPPS, scoped('o.assigned_to'), 'o.created_at', { n });
    const closed = await compare(OPPS, scoped('o.assigned_to').add("s.kind IN ('won','lost')"), 'o.closed_at', { n, won: "count(*) FILTER (WHERE s.kind = 'won')::int", lost: "count(*) FILTER (WHERE s.kind = 'lost')::int",
      days: "round(avg(extract(epoch FROM o.closed_at - o.created_at) / 86400) FILTER (WHERE s.kind = 'won'), 1)" });
    const acts = await compare('activities a JOIN prospects p ON p.id = a.prospect_id JOIN companies c ON c.id = p.company_id', scoped('a.created_by').add('a.occurred_at <= now()'), 'a.occurred_at', {
      calls: "count(*) FILTER (WHERE a.type = 'call')::int", meetings: "count(*) FILTER (WHERE a.type = 'meeting')::int" });
    const mails = await compare('messages m LEFT JOIN prospects p ON p.id = m.prospect_id LEFT JOIN companies c ON c.id = p.company_id LEFT JOIN leads l ON l.id = m.lead_id',
      scoped('m.created_by', 'coalesce(c.country_code, l.country_code)').add("m.status = 'sent'"), 'm.sent_at', { n, replied: "count(*) FILTER (WHERE EXISTS (SELECT 1 FROM email_replies r WHERE r.message_id = m.id AND r.kind = 'reply'))::int" });
    const leads = generic ? await compare('leads l', scoped('l.assigned_to', 'l.country_code'), 'l.created_at', { n, converted: "count(*) FILTER (WHERE l.status = 'converted')::int" }) : null;
    const tenders = seesTenders ? await compare('tenders t', scoped('t.assigned_to', 't.country_code'), 't.created_at', { detected: "count(*) FILTER (WHERE t.origin = 'agent')::int", n, go: "count(*) FILTER (WHERE t.status IN ('go','submitted','won','lost'))::int" }) : null;
    const wonDays = (v: number, k: number) => (k ? v : null);
    return {
      prospectsNew: created.n!, prospectsQualified: qualified.n!, contactsNew: contacts.n!, opportunitiesNew: opps.n!, won: closed.won!, lost: closed.lost!,
      winRate: ratio(closed.won!, closed.n!), prospectConversion: ratio(created.withOpp!, created.n!),
      cycleDays: { current: wonDays(closed.days!.current, closed.won!.current), previous: wonDays(closed.days!.previous, closed.won!.previous), basis: closed.won!.current },
      calls: acts.calls!, meetings: acts.meetings!, emailsSent: mails.n!, replyRate: ratio(mails.replied!, mails.n!),
      leadsNew: leads?.n ?? null, leadConversion: leads && ratio(leads.converted!, leads.n!),
      tendersDetected: tenders?.detected ?? null, tendersGo: tenders?.go ?? null,
      amounts: { created: await compareAmounts(scoped('o.assigned_to'), 'o.created_at'), won: await compareAmounts(scoped('o.assigned_to').add("s.kind = 'won'"), 'o.closed_at') },
      // Prospects qualifiés avant que la date ne soit enregistrée : absents du décompte, donc signalés.
      undatedQualified: await count(PROSPECTS, scoped('p.assigned_to').add("p.status = 'qualified' AND p.qualified_at IS NULL")),
    };
  }
  const count = async (from: string, w: Where) => (await tx.one(`SELECT count(*)::int AS n FROM ${from} ${w.sql}`, w.params)).n as number;

  async function trend() {
    const unit = b.days <= 31 ? 'day' : b.days <= 182 ? 'week' : 'month';
    const series = async (from: string, w: Where, at: string) => {
      w.add(`${at} >= ? AND ${at} < ?`, b.from, b.to);
      const k = w.params.length;
      return Object.fromEntries((await tx.many(`SELECT date_trunc($${k + 1}, ${at} AT TIME ZONE $${k + 2})::date::text AS d, count(*)::int AS n FROM ${from} ${w.sql} GROUP BY 1`, [...w.params, unit, o.timeZone])).map((r) => [r.d, r.n]));
    };
    const s = {
      prospectsNew: await series(PROSPECTS, scoped('p.assigned_to'), 'p.created_at'), prospectsQualified: await series(PROSPECTS, scoped('p.assigned_to'), 'p.qualified_at'),
      opportunitiesNew: await series(OPPS, scoped('o.assigned_to'), 'o.created_at'), won: await series(OPPS, scoped('o.assigned_to').add("s.kind = 'won'"), 'o.closed_at'),
    };
    const days = await tx.many("SELECT d::date::text AS d FROM generate_series(date_trunc($3, $1::date::timestamp), $2::date::timestamp, ('1 ' || $3)::interval) d", [o.from, o.to, unit]);
    return { unit, points: days.map(({ d }) => ({ on: d < o.from ? o.from : d, ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v[d] ?? 0])) })) };
  }

  async function breakdown(key: { p: string; o: string; a?: string; m?: string }) {
    const rows = new Map<string | null, any>();
    const at = (k: string | null) => rows.get(k) ?? rows.set(k, { key: k, prospects: 0, qualified: 0, opportunities: 0, won: 0, lost: 0, open: 0, amounts: [], ...(key.a && { calls: 0, meetings: 0, emails: 0 }) }).get(k);
    const query = async (from: string, w: Where, k: string, select: string, extra = '') => {
      const i = w.params.length, during = (c: string) => `${c} >= $${i + 1} AND ${c} < $${i + 2}`;
      return tx.many(`SELECT ${k} AS key${extra}, ${select.replace(/\[(.+?)\]/g, (_, c) => during(c))} FROM ${from} ${w.sql} ${w.sql ? 'AND' : 'WHERE'} $${i + 1}::timestamptz < $${i + 2}::timestamptz GROUP BY 1${extra && ', 2'}`, [...w.params, b.from, b.to]);
    };
    const add = (list: any[]) => { for (const { key: k, ...v } of list) if (Object.values(v).some(Boolean)) Object.assign(at(k), v); };
    add(await query(PROSPECTS, scoped('p.assigned_to'), key.p, 'count(*) FILTER (WHERE [p.created_at])::int AS prospects, count(*) FILTER (WHERE [p.qualified_at])::int AS qualified'));
    add(await query(OPPS, scoped('o.assigned_to'), key.o, `count(*) FILTER (WHERE [o.created_at])::int AS opportunities, count(*) FILTER (WHERE s.kind = 'won' AND [o.closed_at])::int AS won,
      count(*) FILTER (WHERE s.kind = 'lost' AND [o.closed_at])::int AS lost, count(*) FILTER (WHERE s.kind = 'open')::int AS open`));
    for (const { key: k, ...v } of await query(OPPS, scoped('o.assigned_to').add('o.amount IS NOT NULL'), key.o, `coalesce(sum(o.amount) FILTER (WHERE s.kind = 'won' AND [o.closed_at]), 0) AS won,
      coalesce(round(sum(o.amount * o.probability / 100) FILTER (WHERE s.kind = 'open'), 3), 0) AS weighted`, ', o.currency')) if (v.won || v.weighted) at(k).amounts.push(v);
    if (key.a) add(await query('activities a JOIN prospects p ON p.id = a.prospect_id JOIN companies c ON c.id = p.company_id', scoped('a.created_by').add('a.occurred_at <= now()'), key.a,
      "count(*) FILTER (WHERE a.type = 'call' AND [a.occurred_at])::int AS calls, count(*) FILTER (WHERE a.type = 'meeting' AND [a.occurred_at])::int AS meetings"));
    if (key.m) add(await query('messages m LEFT JOIN prospects p ON p.id = m.prospect_id LEFT JOIN companies c ON c.id = p.company_id LEFT JOIN leads l ON l.id = m.lead_id',
      scoped('m.created_by', 'coalesce(c.country_code, l.country_code)').add("m.status = 'sent'"), key.m, 'count(*) FILTER (WHERE [m.sent_at])::int AS emails'));
    return [...rows.values()].map((r) => ({ ...r, winRate: rate(r.won, r.won + r.lost) })).sort((x, y) => y.won - x.won || y.open - x.open || y.prospects - x.prospects);
  }

  async function breakdowns() {
    const names = Object.fromEntries((await tx.many('SELECT id, full_name FROM users')).map((u) => [u.id, u.fullName]));
    const lost = scoped('o.assigned_to').add("s.kind = 'lost' AND o.closed_at >= ? AND o.closed_at < ?", b.from, b.to);
    const reasons = await tx.many(`SELECT (array_agg(trim(o.loss_reason) ORDER BY o.closed_at, o.id))[1] AS reason, count(*)::int AS count FROM ${OPPS} ${lost.sql} GROUP BY lower(trim(o.loss_reason)) ORDER BY 2 DESC, 1`, lost.params);
    const open = scoped('o.assigned_to');
    return {
      trend: await trend(),
      byUser: (await breakdown({ p: 'p.assigned_to', o: 'o.assigned_to', a: 'a.created_by', m: 'm.created_by' })).map((r) => ({ ...r, name: r.key && names[r.key] })),
      byCountry: await breakdown({ p: 'c.country_code', o: 'c.country_code' }),
      bySector: await breakdown({ p: 'c.sector_key', o: 'c.sector_key' }),
      byStage: await tx.many(`SELECT g.key, g.name, count(x.id)::int AS count FROM pipeline_stages g LEFT JOIN (SELECT o.id, o.stage_id FROM ${OPPS} ${open.sql}) x ON x.stage_id = g.id WHERE g.kind = 'open' GROUP BY g.id ORDER BY g.position`, open.params),
      lossReasons: reasons.length > 8 ? [...reasons.slice(0, 7), { reason: null, count: sum(reasons.slice(7), 'count') }] : reasons,
      ai: unfiltered ? await ai() : null,
      targets: unfiltered ? await targets() : null,
    };
  }

  const ai = () => tx.many(`SELECT agent, count(*)::int AS runs, count(*) FILTER (WHERE error_code IS NOT NULL)::int AS errors, sum(input_tokens + output_tokens)::float8 AS tokens, sum(cost_usd) AS cost_usd, count(*) FILTER (WHERE cost_usd IS NULL)::int AS unpriced
    FROM ai_runs WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY 2 DESC`, [b.from, b.to]);

  /** Objectifs du § 19 du cahier des charges, sur les 30 derniers jours. Une part sans base reste « null ». */
  async function targets() {
    const r = await tx.one(`SELECT (SELECT count(*)::int FROM prospects WHERE qualified_at > now() - interval '30 days') AS qualified,
      (SELECT count(*)::int FROM data_sources WHERE is_active) AS sources, (SELECT count(*)::int FROM tenders WHERE analyzed_at > now() - interval '30 days') AS analyzed,
      (SELECT count(*)::int FROM prospects) AS prospects, (SELECT count(*)::int FROM ${PROSPECTS} WHERE c.source_url IS NOT NULL) AS sourced,
      (SELECT count(*)::int FROM messages WHERE kind = 'follow_up' AND created_at > now() - interval '30 days') AS follow_ups,
      (SELECT count(*)::int FROM messages WHERE kind = 'follow_up' AND (ai_generated OR enrollment_id IS NOT NULL) AND created_at > now() - interval '30 days') AS prepared,
      (SELECT count(*)::int FROM messages m WHERE m.status = 'sent' AND m.sent_at > now() - interval '30 days' AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.message_id = m.id AND a.status = 'approved')) AS unapproved`);
    return [
      { key: 'qualified', value: r.qualified, target: 200 }, { key: 'sources', value: r.sources, target: 30 }, { key: 'analyzed', value: r.analyzed, target: 50 },
      { key: 'sourced', value: rate(r.sourced, r.prospects), target: 95, percent: true }, { key: 'prepared', value: rate(r.prepared, r.followUps), target: 80, percent: true },
      { key: 'unapproved', value: r.unapproved, target: 0 },
    ];
  }

  async function forecast() {
    const w = scoped('o.assigned_to').add("s.kind = 'open'"), i = w.params.length;
    const bucket = `CASE WHEN o.expected_close_on IS NULL THEN 'undated' WHEN o.expected_close_on < $${i + 1}::date THEN 'overdue'
      WHEN o.expected_close_on >= date_trunc('month', $${i + 1}::date) + interval '12 months' THEN 'later' ELSE to_char(o.expected_close_on, 'YYYY-MM') END`;
    const rows = await tx.many(`SELECT ${bucket} AS bucket, o.currency, ${n} AS count, count(*) FILTER (WHERE o.amount IS NULL)::int AS without_amount, sum(o.amount) AS total, ${WEIGHTED} AS weighted, sum(o.probability)::int AS prob
      FROM ${OPPS} ${w.sql} GROUP BY 1, 2`, [...w.params, b.today]);
    const rank = (k: string) => (k === 'overdue' ? '0' : k === 'later' ? '8' : k === 'undated' ? '9' : `1${k}`);
    rows.sort((x, y) => x.currency.localeCompare(y.currency) || rank(x.bucket).localeCompare(rank(y.bucket)));
    const past = scoped('o.assigned_to').add("s.kind IN ('won','lost') AND o.closed_at > now() - interval '12 months'");
    const h = await tx.one(`SELECT ${n} AS closed, count(*) FILTER (WHERE s.kind = 'won')::int AS won FROM ${OPPS} ${past.sql}`, past.params);
    const dated = rows.filter((r) => !['undated', 'overdue'].includes(r.bucket));
    const open = sum(rows, 'count'), complete = await count(OPPS, scoped('o.assigned_to').add("s.kind = 'open' AND o.amount IS NOT NULL AND o.expected_close_on >= ?::date", b.today));
    return {
      rows: rows.map(({ prob: _, ...r }) => r), open, complete, dated: sum(dated, 'count'),
      withoutAmount: sum(rows, 'withoutAmount'), undated: sum(rows.filter((r) => r.bucket === 'undated'), 'count'), overdue: sum(rows.filter((r) => r.bucket === 'overdue'), 'count'),
      closed: h.closed, observedWinRate: rate(h.won, h.closed), averageProbability: open ? Math.round((sum(rows, 'prob') / open) * 10) / 10 : null,
      confidence: forecastConfidence(h.closed, open, complete),
    };
  }

  const list = async (select: string, from: string, w: Where, order: string) => ({ count: await count(from, w), items: await tx.many(`SELECT ${select} FROM ${from} ${w.sql} ORDER BY ${order} LIMIT 10`, w.params) });
  const during = (w: Where, at: string) => w.add(`${at} >= ? AND ${at} < ?`, b.from, b.to);
  const PROSPECT = 'p.id, c.name AS title, c.country_code, p.score, p.grade, p.score_confidence';

  const news = async () => ({
    opportunities: await list('p.id, o.title, c.name AS company_name, o.amount, o.currency', OPPS, during(scoped('o.assigned_to'), 'o.created_at'), 'o.created_at DESC, o.id'),
    prospects: await list(PROSPECT, PROSPECTS, during(scoped('p.assigned_to'), 'p.created_at'), 'p.created_at DESC, p.id'),
    // Les appels d'offres sont communs à l'organisation : ceux sans responsable comptent aussi pour chacun.
    tenders: seesTenders ? await list('t.id, t.title, t.country_code, t.deadline_on', 'tenders t', during(openTenders(), 't.created_at'), 't.created_at DESC, t.id') : null,
  });
  function openTenders() {
    const w = new Where();
    if (f.assignedTo) w.add('(t.assigned_to = ? OR t.assigned_to IS NULL)', f.assignedTo);
    if (f.country) w.add('t.country_code = ?', f.country);
    return w;
  }

  async function todo() {
    const TASKS = 'tasks t LEFT JOIN prospects p ON p.id = t.prospect_id LEFT JOIN companies c ON c.id = p.company_id';
    const overdue = await list('t.id, p.id AS prospect_id, t.title, t.due_at, c.name AS company_name', TASKS, scoped('t.assigned_to').add("t.status = 'open' AND t.due_at < now()"), 't.due_at, t.id');
    const followUps = await list(PROSPECT, FOLLOW_UPS, toFollowUp(scoped('p.assigned_to')), 'p.score DESC NULLS LAST, p.id');
    const today = scoped('a.created_by').add("a.type = 'meeting' AND (a.occurred_at AT TIME ZONE ?)::date = ?::date", o.timeZone, b.today);
    const late = await count(OPPS, scoped('o.assigned_to').add("s.kind = 'open' AND o.expected_close_on < ?::date", b.today));
    const undated = await count(OPPS, scoped('o.assigned_to').add("s.kind = 'open' AND o.expected_close_on IS NULL"));
    const tenders = seesTenders ? await count('tenders t', openTenders().add("t.status = 'new' AND t.deadline_on BETWEEN (now() AT TIME ZONE 'UTC' - interval '12 hours')::date AND ?::date + 7", b.today)) : 0;
    const leads = generic ? await count('leads l', scoped('l.assigned_to', 'l.country_code').add("l.status = 'new'")) : 0;
    const approvals = viewer.permissions.has('messages:approve') && generic && !f.country ? await count('approvals a', new Where().add("a.status = 'pending'")) : 0;
    return {
      overdueTasks: overdue, followUps,
      meetings: await list('p.id, c.name AS title, a.occurred_at', 'activities a JOIN prospects p ON p.id = a.prospect_id JOIN companies c ON c.id = p.company_id', today, 'a.occurred_at'),
      priority: await list(PROSPECT, PROSPECTS, scoped('p.assigned_to').add("p.grade = 'A' AND p.status <> 'disqualified'"), 'p.score DESC, p.id'),
      // Actions recommandées : règles simples sur des faits enregistrés, de la plus urgente à la moins urgente.
      actions: Object.entries({ tenders, leads, overdueTasks: overdue.count, approvals, followUps: followUps.count, late, undated }).filter(([, c]) => c > 0).map(([key, count]) => ({ key, count })),
    };
  }

  return {
    from: o.from, to: o.to, previousFrom: b.prevFrom as string, previousTo: b.prevTo as string, timeZone: o.timeZone, today: b.today as string, generatedAt: new Date().toISOString(),
    scope: all ? 'all' : 'own', filters: f, sections: o.sections,
    indicators: has('indicators') ? await indicators() : null, breakdown: has('breakdown') ? await breakdowns() : null,
    forecast: has('forecast') ? await forecast() : null, news: has('news') ? await news() : null, todo: has('todo') ? await todo() : null,
  };
}
