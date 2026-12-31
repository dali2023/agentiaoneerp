import type { Job } from 'bullmq';
import { draftEmail } from '../ai/agents.js';
import { LlmError } from '../ai/errors.js';
import { meteredLlm } from '../ai/metered.js';
import { resolveLlm } from '../ai/providers.js';
import { decryptSecret } from '../common/secrets.js';
import type { Db, Tx } from '../database/db.js';
import { addEvent } from '../leads/leads.js';
import { advance, needsPerson, submitStep } from '../leads/sequences.js';
import { BlockedError, buildSnapshot, type Fact } from './compose.js';
import { MailError, sendMail, type SmtpConfig } from './smtp.js';

export interface MessageJob { tenantId: string; messageId: string; approvalId?: string }
export interface MessageDeps { db: Db; llmRetryMs?: number }

export const smtpContext = (tenantId: string) => `email_settings:${tenantId}`;
export function smtpConfig(s: any): SmtpConfig {
  let password: string | null = null;
  if (s.passwordCiphertext) try { password = decryptSecret(s.passwordCiphertext, smtpContext(s.tenantId)); } catch { throw new MailError('smtp_auth', 'mot de passe illisible : SECRETS_KEY absente ou modifiée'); }
  return { host: s.host, port: s.port, security: s.security, username: s.username, password };
}


const log = (tx: Tx, tenantId: string, action: string, messageId: string, details: object) => tx.many(
  'INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, details, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
  [tenantId, null, action, 'message', messageId, JSON.stringify(details), 'worker']);

/** Éléments du CRM transmis au modèle. Jamais d'email, de téléphone ni de nom du contact. */
export async function gatherFacts(tx: Tx, m: any): Promise<{ facts: Fact[]; company: string; jobTitle: string | null; contactName: string; llm: any }> {
  if (m.leadId) return leadFacts(tx, m);
  const r = await tx.one(`SELECT c.name, c.description, c.source_url, p.needs, k.job_title, k.full_name, s.business_profile FROM prospects p JOIN companies c ON c.id = p.company_id
    JOIN contacts k ON k.id = $2 CROSS JOIN ai_settings s WHERE p.id = $1`, [m.prospectId, m.contactId]);
  const facts: Fact[] = [];
  const push = (type: Fact['type'], text: string | null, url: string | null = null) => { if (text?.trim()) facts.push({ type, text: text.trim().slice(0, 2000), url }); };
  push('profile', r.businessProfile); push('instructions', m.instructions); push('need', r.needs); push('description', r.description, r.sourceUrl);
  for (const a of await tx.many("SELECT evidence, source_url FROM prospect_assessments WHERE prospect_id = $1 AND evidence IS NOT NULL ORDER BY criterion", [m.prospectId])) push('assessment', a.evidence, a.sourceUrl);
  for (const a of await tx.many("SELECT type, content, occurred_at FROM activities WHERE prospect_id = $1 AND type NOT IN ('stage_change','auto_reply','bounced') ORDER BY occurred_at DESC LIMIT 5", [m.prospectId])) {
    push('activity', `${a.occurredAt.toISOString().slice(0, 10)} (${a.type}) : ${hideContact(a.content, r.fullName).slice(0, 600)}`);
  }
  return { facts, company: r.name, jobTitle: r.jobTitle, contactName: r.fullName, llm: await resolveLlm(tx) };
}
async function leadFacts(tx: Tx, m: any) {
  const l = await tx.one('SELECT l.*, s.business_profile FROM leads l CROSS JOIN ai_settings s WHERE l.id = $1', [m.leadId]);
  const facts: Fact[] = [], clean = (s: string) => hideContact(s, l.fullName).slice(0, 2000);
  if (l.businessProfile) facts.push({ type: 'profile', text: l.businessProfile, url: null });
  if (m.instructions) facts.push({ type: 'instructions', text: m.instructions, url: null });
  if (l.channel === 'search') facts.push({ type: 'activity', text: 'Entreprise trouvée par notre recherche sur son site public. Elle ne nous a pas contactés et n’a rien demandé.', url: l.sourceUrl });
  if (l.message) facts.push({ type: 'need', text: clean(l.message), url: null });
  for (const e of await tx.many("SELECT type, content, created_at FROM lead_events WHERE lead_id = $1 AND content IS NOT NULL AND type IN ('note','call','meeting','no_answer','resubmitted','email','replied') ORDER BY id DESC LIMIT 5", [m.leadId])) {
    facts.push({ type: 'activity', text: `${e.createdAt.toISOString().slice(0, 10)} (${e.type}) : ${clean(e.content).slice(0, 600)}`, url: null });
  }
  return { facts, company: l.companyName ?? 'inconnue', jobTitle: l.jobTitle, contactName: l.fullName, llm: await resolveLlm(tx) };
}
const hideContact = (text: string, name: string) => text.replaceAll(name, '{{contact}}').replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '(email)').replace(/\+?\d[\d ().-]{7,}\d/g, (x) => (x.replace(/\D/g, '').length >= 8 && !/^\d{4}-\d\d-\d\d$/.test(x) ? '(téléphone)' : x));

export async function runDraft(deps: MessageDeps, { tenantId, messageId }: MessageJob) {
  const { db } = deps;
  const done = (sql: string, params: unknown[] = []) => db.tenant(tenantId, async (tx) => {
    const m = await tx.one(`UPDATE messages SET status = 'draft', updated_at = now(), ${sql} WHERE id = $1 AND status = 'drafting' RETURNING *`, [messageId, ...params]);
    if (m?.enrollmentId) await (m.errorCode ? needsPerson(tx, m) : submitStep(tx, m)); // étape d'une séquence : soumise, jamais envoyée d'office
  });
  try {
    const ctx = await db.tenant(tenantId, async (tx) => {
      const m = await tx.one("SELECT * FROM messages WHERE id = $1 AND status = 'drafting'", [messageId]);
      return m && { m, ...await gatherFacts(tx, m) };
    });
    if (!ctx) return;
    if (!ctx.llm) return void await done("error_code = 'ai_not_configured'");
    const r = await draftEmail(meteredLlm(db, tenantId, ctx.llm, { messageId }, deps.llmRetryMs), ctx.m, ctx);
    const fill = (s: string) => s.replace(/\{\{\s*contact\s*\}\}/gi, ctx.contactName);
    await done('subject = $2, body = $3, rationale = $4, facts = $5, used_facts = $6, ai_generated = true, error_code = NULL',
      [fill(r.subject).slice(0, 200), fill(r.body), r.rationale, JSON.stringify(ctx.facts), r.usedFacts]);
  } catch (e) {
    if (!(e instanceof LlmError)) console.error(JSON.stringify({ level: 'error', msg: 'draft', messageId, error: (e as Error)?.stack }));
    await done('error_code = $2', [e instanceof LlmError ? e.code : 'internal_error']);
  }
}

/** Trace l'envoi dans le CRM et programme le suivi suivant. */
export async function recordSent(tx: Tx, m: any, snapshot: { subject: string; text: string }) {
  if (m.leadId) await tx.one('SELECT 1 AS x FROM leads WHERE id = $1 FOR UPDATE', [m.leadId]); // même ordre de verrous que l'arrêt d'une séquence
  await tx.many("UPDATE messages SET status = 'sent', sent_at = now(), error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1", [m.id]);
  if (m.leadId) {
    await addEvent(tx, m.tenantId, m.leadId, 'email', m.createdBy, `${snapshot.subject}\n\n${snapshot.text}`.slice(0, 20_000));
    await tx.many("UPDATE leads SET first_response_at = coalesce(first_response_at, now()), status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END, updated_at = now() WHERE id = $1", [m.leadId]);
    await advance(tx, m);
    return;
  }
  await tx.many("INSERT INTO activities (tenant_id, prospect_id, type, content, created_by) VALUES ($1,$2,'email',$3,$4)", [m.tenantId, m.prospectId, `${snapshot.subject}\n\n${snapshot.text}`.slice(0, 20_000), m.createdBy]);
  await tx.many('UPDATE prospects SET next_action_at = now() + make_interval(days => (SELECT follow_up_days FROM email_settings)), updated_at = now() WHERE id = $1', [m.prospectId]);
}

export async function runSend(deps: MessageDeps, job: Job<MessageJob>) {
  const { db } = deps, { tenantId, messageId, approvalId } = job.data;
  const fail = (code: string, detail: string | null = null, status = 'failed') => db.tenant(tenantId, async (tx) => {
    const m = await tx.one("UPDATE messages SET status = $2, error_code = $3, error_detail = $4, updated_at = now() WHERE id = $1 AND status IN ('approved','sending') RETURNING *", [messageId, status, code, detail]);
    if (!m) return;
    // Un échec définitif consomme l'approbation : renvoyer exige une nouvelle validation.
    if (status === 'failed') await tx.many("UPDATE approvals SET status = 'superseded' WHERE id = $1 AND status = 'approved'", [approvalId]);
    await log(tx, tenantId, `message.${status}`, messageId, { code, approvalId });
    if (m.enrollmentId) await needsPerson(tx, m);
  });

  let ready: { m: any; snapshot: Awaited<ReturnType<typeof buildSnapshot>>['snapshot']; smtp: SmtpConfig } | 'interrupted' | undefined;
  try {
    ready = await db.tenant(tenantId, async (tx) => {
      const m = await tx.one('SELECT * FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
      const a = await tx.one("SELECT * FROM approvals WHERE id = $1 AND message_id = $2 AND status = 'approved'", [approvalId, messageId]);
      if (!m || !a) return undefined;
      if (m.status === 'sending') return 'interrupted' as const; // un worker s'est arrêté pendant l'envoi : ne pas risquer un doublon
      if (m.status !== 'approved') return undefined;
      if (!await tx.one("SELECT 1 AS x FROM tenants WHERE id = $1 AND status = 'active'", [tenantId])) throw new MailError('smtp_refused', 'organisation inactive');
      const { snapshot, hash, settings } = await buildSnapshot(tx, m);
      if (hash !== a.contentHash) throw new ContentChanged();
      const smtp = smtpConfig(settings);
      await tx.many("UPDATE messages SET status = 'sending', updated_at = now() WHERE id = $1", [messageId]);
      return { m, snapshot, smtp };
    });
  } catch (e) {
    if (e instanceof ContentChanged) return fail('content_changed');
    if (e instanceof BlockedError) return fail(e.block);
    if (e instanceof MailError) return fail(e.code, e.message);
    throw e;
  }
  if (!ready) return;
  if (ready === 'interrupted') return fail('smtp_uncertain', null, 'uncertain');

  const { m, snapshot, smtp } = ready;
  try {
    // Identifiant stable : un serveur ou une personne peut reconnaître le même message.
    await sendMail(smtp, { ...snapshot, messageId: `<${approvalId}@${snapshot.from.address.split('@')[1]}>` });
  } catch (e) {
    const err = e instanceof MailError ? e : new MailError('smtp_uncertain', String(e));
    if (err.code === 'smtp_uncertain') return fail(err.code, err.message, 'uncertain');
    if (!err.transient || job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) return fail(err.code, err.message);
    await db.tenant(tenantId, (tx) => tx.many("UPDATE messages SET status = 'approved', error_code = $2, error_detail = $3, updated_at = now() WHERE id = $1 AND status = 'sending'", [messageId, err.code, err.message]));
    throw err; // nouvel essai différé par la file, avec la même approbation
  }
  await db.tenant(tenantId, async (tx) => {
    await recordSent(tx, m, snapshot);
    await log(tx, tenantId, 'message.sent', messageId, { approvalId });
  });
}
class ContentChanged extends Error {}

/** Dernier recours, quand la file abandonne un travail interrompu. */
export async function abandonJob(db: Db, name: string, d: MessageJob) {
  await db.tenant(d.tenantId, async (tx) => {
    const m = await tx.one(name === 'draft'
      ? "UPDATE messages SET status = 'draft', error_code = 'internal_error', updated_at = now() WHERE id = $1 AND status = 'drafting' RETURNING *"
      : "UPDATE messages SET status = 'uncertain', error_code = 'smtp_uncertain', updated_at = now() WHERE id = $1 AND status = 'sending' RETURNING *", [d.messageId]);
    if (m?.enrollmentId) await needsPerson(tx, m);
  });
}
