import type { Tx } from '../database/db.js';
import { notify } from '../common/notify.js';
import { stopSequence } from './sequences.js';

export const CHANNELS = ['website', 'ads', 'social', 'trade_show', 'referral', 'phone', 'partner', 'search', 'other'] as const;
export type Channel = (typeof CHANNELS)[number];
/** Signaux notés : renseignements fournis, puis interactions. Points négatifs admis. */
export const SIGNALS = ['professional_email', 'free_email', 'phone', 'company', 'message', 'referral', 'resubmitted', 'replied', 'call', 'meeting', 'no_answer', 'not_interested'] as const;
export type Signal = (typeof SIGNALS)[number];
export type Points = Record<Signal, number>;
export const DEFAULT_POINTS: Points = { professional_email: 10, free_email: -5, phone: 5, company: 10, message: 10, referral: 20, resubmitted: 10, replied: 20, call: 10, meeting: 25, no_answer: -5, not_interested: -30 };
export interface CheckItem { key: string; label: string | null; required: boolean }
export const DEFAULT_CHECKLIST: CheckItem[] = [{ key: 'need', label: null, required: true }, { key: 'decision_maker', label: null, required: false }, { key: 'budget', label: null, required: false }, { key: 'timing', label: null, required: false }];

export const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|aol|proton|protonmail|gmx|topnet|planet|gnet|hexabyte|laposte|orange|free|wanadoo)\.[a-z.]+$/i;
const REPEATED = ['resubmitted', 'replied', 'call', 'meeting', 'no_answer', 'not_interested'] as const;

/** Score explicable : chaque signal, son nombre d'occurrences et ses points. Les tentatives répétées sont plafonnées à trois. */
export function leadSignals(l: { channel: string; email: string | null; phone: string | null; companyName: string | null; message: string | null }, events: Record<string, number>, points: Points) {
  const n: Partial<Record<Signal, number>> = {
    ...(l.email && { [FREE_MAIL.test(l.email) ? 'free_email' : 'professional_email']: 1 }), ...(l.phone && { phone: 1 }), ...(l.companyName && { company: 1 }),
    ...((l.message?.length ?? 0) >= 20 && { message: 1 }), ...(l.channel === 'referral' && { referral: 1 }),
  };
  for (const e of REPEATED) if (events[e]) n[e] = Math.min(3, events[e]!);
  const signals = SIGNALS.filter((s) => n[s]).map((signal) => ({ signal, count: n[signal]!, points: n[signal]! * points[signal] }));
  return { signals, total: signals.reduce((s, x) => s + x.points, 0) };
}
export async function signalsOf(tx: Tx, lead: any) {
  const events = Object.fromEntries((await tx.many('SELECT type, count(*)::int AS n FROM lead_events WHERE lead_id = $1 GROUP BY 1', [lead.id])).map((e) => [e.type, e.n]));
  return leadSignals(lead, events, (await tx.one('SELECT points FROM lead_settings')).points);
}
export async function rescore(tx: Tx, id: string) {
  const l = await tx.one('SELECT * FROM leads WHERE id = $1', [id]);
  await tx.many('UPDATE leads SET points = $2, updated_at = now() WHERE id = $1', [id, (await signalsOf(tx, l)).total]);
}
export const addEvent = (tx: Tx, tenantId: string, leadId: string, type: string, userId: string | null, content: string | null = null) => tx.many(
  'INSERT INTO lead_events (tenant_id, lead_id, type, content, created_by) VALUES ($1,$2,$3,$4,$5)', [tenantId, leadId, type, content, userId]);

async function route(tx: Tx, channel: string, country: string | null | undefined): Promise<string | null> {
  const rules = await tx.many("SELECT id, assignees, turn FROM lead_rules WHERE is_active AND (channels = '{}' OR $1 = ANY(channels)) AND (countries = '{}' OR $2 = ANY(countries)) ORDER BY position, created_at, id FOR UPDATE", [channel, country]);
  for (const r of rules) {
    const active = new Set((await tx.many('SELECT id FROM users WHERE is_active AND id = ANY($1::uuid[])', [r.assignees])).map((u) => u.id));
    const people = r.assignees.filter((u: string) => active.has(u));
    if (!people.length) continue; // tous partis : règle suivante
    await tx.many('UPDATE lead_rules SET turn = turn + 1 WHERE id = $1', [r.id]);
    return people[r.turn % people.length];
  }
  return null;
}
export const usersWith = async (tx: Tx, permission: string) => (await tx.many(
  'SELECT DISTINCT u.id FROM users u JOIN user_roles r ON r.user_id = u.id JOIN role_permissions p ON p.role_id = r.role_id AND p.permission = $1 WHERE u.is_active', [permission])).map((u) => u.id as string);

export interface NewLead {
  channel: Channel; fullName: string; companyName?: string | null; jobTitle?: string | null; email?: string | null; phone?: string | null; countryCode?: string | null; message?: string | null;
  formId?: string; campaign?: Record<string, string>; consentText?: string; sourceUrl?: string | null; assignedTo?: string | null;
}
/**
 * Entrée unique de tous les canaux. Une personne déjà en cours de traitement (même email ou téléphone)
 * n'est pas dupliquée : son nouveau message s'ajoute à sa fiche, sans rien écraser.
 */
export async function receiveLead(tx: Tx, tenantId: string, b: NewLead, userId: string | null, fromFile = false): Promise<{ id: string; merged: boolean }> {
  // Deux envois simultanés de la même personne ne doivent pas créer deux fiches.
  for (const k of [b.email?.toLowerCase(), b.phone].filter(Boolean).sort()) await tx.many('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`lead:${tenantId}:${k}`]);
  const same = await tx.one("SELECT id, assigned_to, full_name FROM leads WHERE status IN ('new','contacted') AND (lower(email) = lower($1) OR phone = $2) ORDER BY created_at DESC LIMIT 1 FOR UPDATE", [b.email, b.phone]);
  if (same) {
    if (fromFile) { // réimporter un fichier n'est pas une nouvelle demande de la personne
      if (b.message && !(await tx.one('SELECT 1 FROM leads WHERE id = $1 AND message = $2 UNION SELECT 1 FROM lead_events WHERE lead_id = $1 AND content = $2', [same.id, b.message]))) await addEvent(tx, tenantId, same.id, 'note', userId, b.message);
      return { id: same.id, merged: true };
    }
    await addEvent(tx, tenantId, same.id, 'resubmitted', userId, b.message ?? null);
    await stopSequence(tx, tenantId, same.id, 'resubmitted', userId); // la personne s'est manifestée : à une personne de répondre
    await rescore(tx, same.id);
    if (same.assignedTo && same.assignedTo !== userId) await notify(tx, tenantId, [same.assignedTo], 'lead_again', `again:${same.id}:${Date.now()}`, { leadId: same.id, title: same.fullName });
    return { id: same.id, merged: true };
  }
  const assignedTo = b.assignedTo === undefined ? await route(tx, b.channel, b.countryCode) : b.assignedTo;
  const { id } = await tx.one(
    `INSERT INTO leads (tenant_id, channel, form_id, campaign, full_name, company_name, job_title, email, phone, country_code, message, consent_text, consent_at, assigned_to, created_by, source_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::text,CASE WHEN $12::text IS NOT NULL THEN now() END,$13,$14,$15) RETURNING id`,
    [tenantId, b.channel, b.formId, JSON.stringify(b.campaign ?? {}), b.fullName, b.companyName, b.jobTitle, b.email, b.phone, b.countryCode, b.message, b.consentText, assignedTo, userId, b.sourceUrl]);
  await addEvent(tx, tenantId, id, 'received', userId);
  await rescore(tx, id);
  const people = assignedTo ? [assignedTo] : await usersWith(tx, 'leads:manage');
  await notify(tx, tenantId, people.filter((p) => p !== userId), 'lead_new', `lead:${id}`, { leadId: id, title: b.companyName ? `${b.fullName}, ${b.companyName}` : b.fullName });
  return { id, merged: false };
}

/** Leads restés sans réponse au-delà du délai choisi : un rappel, une fois. Une entreprise trouvée par recherche n'attend rien de nous. */
export async function remindLateLeads(tx: Tx, tenantId: string) {
  const late = await tx.many(`SELECT id, full_name, assigned_to FROM leads WHERE status = 'new' AND channel <> 'search' AND first_response_at IS NULL AND created_at < now() - make_interval(hours => (SELECT response_hours FROM lead_settings))
    AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'late:' || leads.id) LIMIT 200`);
  const managers = late.some((l) => !l.assignedTo) ? await usersWith(tx, 'leads:manage') : [];
  for (const l of late) await notify(tx, tenantId, l.assignedTo ? [l.assignedTo] : managers, 'lead_late', `late:${l.id}`, { leadId: l.id, title: l.fullName });
}
