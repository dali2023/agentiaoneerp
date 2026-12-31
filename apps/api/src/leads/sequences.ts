import { audit } from '../common/http.js';
import { notify } from '../common/notify.js';
import type { Db, Tx } from '../database/db.js';
import { BlockedError, submitMessage, supersede } from '../messages/compose.js';
import { hasBounced } from '../messages/inbox.js';
import { addEvent, usersWith } from './leads.js';

export interface Step { delayDays: number; mode: 'template' | 'ai'; subject: string; body: string; instructions: string | null }
export const VARIABLES = ['nom', 'entreprise', 'responsable'] as const;
/** Champs {{…}} inconnus d'un modèle. */
export const unknownVariables = (text: string) => [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1]!).filter((v) => !(VARIABLES as readonly string[]).includes(v));
/** Une valeur absente laisse le champ visible : le message reste alors en brouillon, à compléter par une personne. */
export const fillTemplate = (text: string, values: Record<string, string | null>) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (all, k) => values[k]?.replace(/\s+/g, ' ').trim() || all);

const PREPARED = "('drafting','draft','pending','approved','failed','rejected')";
/** Annule les emails non partis d'un lead. Un envoi commencé n'est pas touché. */
export async function cancelMessages(tx: Tx, leadId: string, enrollmentId: string | null = null) {
  const rows = await tx.many(`UPDATE messages SET status = 'cancelled', error_code = NULL, error_detail = NULL, updated_at = now() WHERE lead_id = $1 AND ($2::uuid IS NULL OR enrollment_id = $2) AND status IN ${PREPARED} RETURNING id`, [leadId, enrollmentId]);
  for (const m of rows) await supersede(tx, m.id);
}

/** À appeler avec la ligne du lead verrouillée. Retourne vrai si une séquence était en cours. */
export async function stopSequence(tx: Tx, tenantId: string, leadId: string, reason: string, userId: string | null): Promise<boolean> {
  const e = await tx.one("UPDATE lead_enrollments SET status = 'stopped', stop_reason = $2, ended_at = now(), next_at = NULL WHERE lead_id = $1 AND status = 'active' RETURNING id", [leadId, reason]);
  if (!e) {
    // Réponse au dernier email : elle compte pour la séquence, même terminée.
    if (reason === 'replied') await tx.many("UPDATE lead_enrollments SET status = 'stopped', stop_reason = 'replied' WHERE id = (SELECT id FROM lead_enrollments WHERE lead_id = $1 ORDER BY started_at DESC LIMIT 1) AND status = 'finished'", [leadId]);
    return false;
  }
  await cancelMessages(tx, leadId, e.id);
  await addEvent(tx, tenantId, leadId, 'sequence_stopped', userId, reason);
  return true;
}

export type Skip = 'closed' | 'no_email' | 'bounced' | 'opted_out' | 'already_active';
export async function enroll(tx: Tx, tenantId: string, lead: any, sequence: any, userId: string | null): Promise<Skip | null> {
  if (!['new', 'contacted'].includes(lead.status)) return 'closed';
  if (!lead.email) return 'no_email';
  if (await tx.one('SELECT 1 AS x FROM email_optouts WHERE email = lower($1)', [lead.email])) return 'opted_out';
  if (await hasBounced(tx, lead.email)) return 'bounced';
  const e = await tx.one(`INSERT INTO lead_enrollments (tenant_id, sequence_id, lead_id, next_at, started_by) VALUES ($1,$2,$3,now() + make_interval(days => $4),$5)
    ON CONFLICT (tenant_id, lead_id) WHERE status = 'active' DO NOTHING RETURNING id`, [tenantId, sequence.id, lead.id, sequence.steps[0].delayDays, userId]);
  if (!e) return 'already_active';
  await addEvent(tx, tenantId, lead.id, 'sequence_started', userId, sequence.name);
  return null;
}

/** Après un envoi : le délai suivant part de l'envoi réel, pas de la date prévue. */
export async function advance(tx: Tx, m: { enrollmentId: string | null; step: number | null }) {
  if (!m.enrollmentId) return;
  await tx.many(`UPDATE lead_enrollments e SET step = e.step + 1,
      status = CASE WHEN jsonb_array_length(s.steps) > e.step + 1 THEN 'active' ELSE 'finished' END,
      ended_at = CASE WHEN jsonb_array_length(s.steps) > e.step + 1 THEN NULL ELSE now() END,
      next_at = now() + make_interval(days => (s.steps->(e.step + 1)->>'delayDays')::int)
    FROM lead_sequences s WHERE s.id = e.sequence_id AND e.id = $1 AND e.step = $2 AND e.status = 'active'`, [m.enrollmentId, m.step]);
}

/** Soumet l'email d'une séquence, ou prévient la personne qui doit le compléter. */
export async function submitStep(tx: Tx, m: any) {
  try {
    await submitMessage(tx, m, { tenantId: m.tenantId, userId: null, requestId: 'sequence' });
    await notify(tx, m.tenantId, await usersWith(tx, 'messages:approve'), 'approvals', `approvals:${new Date().toISOString().slice(0, 10)}`, {});
  } catch (e) {
    if (!(e instanceof BlockedError)) throw e;
    await needsPerson(tx, m);
  }
}
export async function needsPerson(tx: Tx, m: any) {
  const l = await tx.one('SELECT full_name FROM leads WHERE id = $1', [m.leadId]);
  if (l) await notify(tx, m.tenantId, [m.createdBy], 'lead_draft', `draft:${m.id}`, { messageId: m.id, title: l.fullName });
}

/** Prépare l'étape échue d'un lead. Retourne l'identifiant du message si l'agent doit le rédiger. */
async function prepare(tx: Tx, tenantId: string, leadId: string): Promise<string | null> {
  const l = await tx.one('SELECT * FROM leads WHERE id = $1 FOR UPDATE', [leadId]);
  const e = l && await tx.one("SELECT * FROM lead_enrollments WHERE lead_id = $1 AND status = 'active'", [leadId]);
  if (!e) return null;
  const optedOut = l.email && await tx.one('SELECT 1 AS x FROM email_optouts WHERE email = lower($1)', [l.email]);
  if (!l.email || optedOut) { await stopSequence(tx, tenantId, leadId, l.email ? 'opted_out' : 'no_email', null); return null; }
  if (!e.nextAt || e.nextAt > new Date()) return null;
  const s = await tx.one('SELECT * FROM lead_sequences WHERE id = $1 AND is_active', [e.sequenceId]);
  if (!s) return null;
  const step: Step | undefined = s.steps[e.step];
  if (!step) { await tx.many("UPDATE lead_enrollments SET status = 'finished', ended_at = now(), next_at = NULL WHERE id = $1", [e.id]); return null; } // séquence raccourcie entre-temps
  const author = l.assignedTo ?? e.startedBy ?? s.createdBy;
  const values = { nom: l.fullName, entreprise: l.companyName, responsable: (await tx.one('SELECT full_name FROM users WHERE id = $1', [author])).fullName };
  const ai = step.mode === 'ai';
  const m = await tx.one(`INSERT INTO messages (tenant_id, lead_id, enrollment_id, step, kind, language, instructions, subject, body, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [tenantId, leadId, e.id, e.step, e.step === 0 && !l.firstResponseAt ? 'prospecting' : 'follow_up', s.language, step.instructions, ai ? '' : fillTemplate(step.subject, values).slice(0, 200), ai ? '' : fillTemplate(step.body, values), ai ? 'drafting' : 'draft', author]);
  await tx.many('UPDATE lead_enrollments SET next_at = NULL WHERE id = $1', [e.id]);
  await audit(tx, { tenantId, userId: null, requestId: 'sequence' }, 'message.create', 'message', m.id, { leadId, sequenceId: s.id, step: e.step, useAi: ai });
  if (ai) return m.id;
  await submitStep(tx, m);
  return null;
}

/** Les entreprises trouvées par recherche n'ont rien demandé : elles ne démarrent seules que si leur canal est choisi. */
async function autoEnroll(tx: Tx, tenantId: string) {
  for (const s of await tx.many('SELECT * FROM lead_sequences WHERE is_active AND auto_on IS NOT NULL ORDER BY created_at, id')) {
    const leads = await tx.many(`SELECT l.* FROM leads l WHERE l.email IS NOT NULL AND l.created_at >= $1 AND (l.channel = ANY($2::text[]) OR ($2 = '{}' AND l.channel <> 'search')) AND ($3::int IS NULL OR l.points >= $3)
        AND CASE WHEN $4 = 'new' THEN l.status = 'new' ELSE l.status = 'contacted' AND EXISTS (SELECT 1 FROM lead_events v WHERE v.lead_id = l.id AND v.type = 'no_answer') END
        AND NOT EXISTS (SELECT 1 FROM lead_events v WHERE v.lead_id = l.id AND v.type IN ('call','meeting','replied','not_interested'))
        AND NOT EXISTS (SELECT 1 FROM lead_enrollments e WHERE e.lead_id = l.id)
        AND NOT EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(l.email)) ORDER BY l.id LIMIT 200 FOR UPDATE OF l SKIP LOCKED`, [s.autoSince, s.channels, s.minPoints, s.autoOn]);
    for (const l of leads) await enroll(tx, tenantId, l, s, null);
  }
}

/** Appelé par l'horloge. Un lead par transaction : l'échec de l'un ne bloque pas les autres. */
export async function runSequences(db: Db, tenantId: string, draft: (job: { tenantId: string; messageId: string }) => Promise<void>) {
  const leads = await db.tenant(tenantId, async (tx) => {
    await autoEnroll(tx, tenantId);
    // Envoi non réglé : les séquences attendent, sans produire de messages impossibles à soumettre.
    if (!await tx.one('SELECT 1 AS x FROM email_settings WHERE host IS NOT NULL AND from_email IS NOT NULL AND signature IS NOT NULL')) return [];
    return tx.many(`SELECT e.lead_id FROM lead_enrollments e JOIN leads l ON l.id = e.lead_id JOIN lead_sequences s ON s.id = e.sequence_id
      WHERE e.status = 'active' AND ((s.is_active AND e.next_at <= now()) OR l.email IS NULL OR EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(l.email))) ORDER BY e.next_at LIMIT 200`);
  });
  for (const { leadId } of leads) {
    try {
      const messageId = await db.tenant(tenantId, (tx) => prepare(tx, tenantId, leadId));
      if (messageId) try { await draft({ tenantId, messageId }); } catch {
        await db.tenant(tenantId, async (tx) => {
          const m = await tx.one("UPDATE messages SET status = 'draft', error_code = 'queue_unavailable' WHERE id = $1 AND status = 'drafting' RETURNING *", [messageId]);
          if (m) await needsPerson(tx, m);
        });
      }
    } catch (e) { console.error(JSON.stringify({ level: 'error', msg: 'sequence', leadId, error: (e as Error)?.stack })); }
  }
}
