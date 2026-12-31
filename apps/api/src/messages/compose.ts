import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { fold } from '../ai/grounding.js';
import { config } from '../common/config.js';
import { type Auth, audit } from '../common/http.js';
import type { Tx } from '../database/db.js';
import { hasBounced } from './inbox.js';

export type BlockCode = 'email_not_configured' | 'no_recipient' | 'opted_out' | 'empty_content' | 'placeholder_left';
const BLOCKED: Record<BlockCode, string> = {
  email_not_configured: 'L’envoi d’emails n’est pas réglé : serveur, expéditeur et signature sont nécessaires', no_recipient: 'Ce contact n’a pas d’adresse email',
  opted_out: 'Cette personne ne souhaite plus recevoir d’emails', empty_content: 'L’objet et le texte sont obligatoires', placeholder_left: 'Le texte contient encore un champ à compléter entre crochets ou accolades',
};
export class BlockedError extends UnprocessableEntityException {
  constructor(readonly block: BlockCode) { super({ code: block, message: BLOCKED[block] }); }
}

export interface Fact { type: 'need' | 'description' | 'assessment' | 'activity' | 'profile' | 'instructions'; text: string; url: string | null }
export interface Snapshot { from: { name: string; address: string }; to: { name: string; address: string }; replyTo: string | null; subject: string; text: string; unsubscribeUrl: string | null }

const mac = (value: string) => createHmac('sha256', config().jwtSecret).update(`unsubscribe:${value}`).digest('base64url');
export const unsubscribeToken = (tenantId: string, messageId: string) => `${tenantId}.${messageId}.${mac(`${tenantId}.${messageId}`)}`;
export function readUnsubscribeToken(token: string): { tenantId: string; messageId: string } | null {
  const m = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.([\w-]{43})$/.exec(token);
  if (!m || !timingSafeEqual(Buffer.from(m[3]!), Buffer.from(mac(`${m[1]}.${m[2]}`)))) return null;
  return { tenantId: m[1]!, messageId: m[2]! };
}

const FOOTER = {
  fr: (u: string | null) => (u ? `Pour ne plus recevoir nos emails : ${u}` : 'Pour ne plus recevoir nos emails, répondez STOP.'),
  ar: (u: string | null) => (u ? `لإيقاف استلام رسائلنا: ${u}` : 'لإيقاف استلام رسائلنا، أجب بكلمة STOP.'),
  en: (u: string | null) => (u ? `To stop receiving our emails: ${u}` : 'To stop receiving our emails, reply STOP.'),
};

/** Destinataire : contact d'un prospect, ou lead pas encore converti. */
export async function recipientOf(tx: Tx, m: any): Promise<any> {
  if (m.contactId) return tx.one('SELECT k.*, EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(k.email)) AS opted_out FROM contacts k WHERE k.id = $1', [m.contactId]);
  const l = await tx.one('SELECT id, full_name, job_title, email, consent_at, EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(l.email)) AS opted_out FROM leads l WHERE id = $1', [m.leadId]);
  return l ? { ...l, fullName: l.fullName.replace(/\s+/g, ' '), verificationStatus: 'unverified', sourceUrl: null } : { fullName: '', email: null };
}
export const supersede = (tx: Tx, messageId: string) => tx.many("UPDATE approvals SET status = 'superseded' WHERE message_id = $1 AND status IN ('pending','approved')", [messageId]);

/** Demande d'approbation sur le contenu exact. Le message doit être verrouillé et modifiable. */
export async function submitMessage(tx: Tx, m: any, by: Pick<Auth, 'tenantId' | 'requestId'> & { userId: string | null }) {
  const { snapshot, hash, contact } = await buildSnapshot(tx, m);
  const { risk, reasons } = await assessRisk(tx, m, contact);
  const a = await tx.one('INSERT INTO approvals (tenant_id, message_id, snapshot, content_hash, risk, risk_reasons, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
    [m.tenantId, m.id, JSON.stringify(snapshot), hash, risk, reasons, by.userId ?? m.createdBy]);
  await tx.many("UPDATE messages SET status = 'pending', error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1", [m.id]);
  await audit(tx, by, 'message.submit', 'message', m.id, { approvalId: a.id, contentHash: hash, risk });
  return a;
}

/** Reconstruit exactement ce qui partirait maintenant. Utilisé à la soumission, à l'approbation et juste avant l'envoi. */
export async function buildSnapshot(tx: Tx, m: any): Promise<{ snapshot: Snapshot; hash: string; settings: any; contact: any }> {
  const s = await tx.one('SELECT * FROM email_settings');
  if (!s.host || !s.port || !s.fromEmail || !s.fromName || !s.signature) throw new BlockedError('email_not_configured');
  const contact = await recipientOf(tx, m);
  if (!contact.email) throw new BlockedError('no_recipient');
  if (contact.optedOut) throw new BlockedError('opted_out');
  if (!m.subject.trim() || !m.body.trim()) throw new BlockedError('empty_content');
  if (/\{\{|\}\}|\[[^\]\n]{2,60}\]/.test(`${m.subject}\n${m.body}`)) throw new BlockedError('placeholder_left');
  const base = config().publicUrl;
  const unsubscribeUrl = base ? `${base}/api/v1/unsubscribe/${unsubscribeToken(m.tenantId, m.id)}` : null;
  const snapshot: Snapshot = {
    from: { name: s.fromName, address: s.fromEmail }, to: { name: contact.fullName, address: contact.email }, replyTo: s.replyTo, subject: m.subject,
    text: `${m.body.trim()}\n\n${s.signature.trim()}\n\n-- \n${FOOTER[m.language as keyof typeof FOOTER](unsubscribeUrl)}\n`, unsubscribeUrl,
  };
  const hash = createHash('sha256').update(JSON.stringify([snapshot.from.name, snapshot.from.address, snapshot.to.name, snapshot.to.address, snapshot.replyTo, snapshot.subject, snapshot.text])).digest('hex');
  return { snapshot, hash, settings: s, contact };
}

/** Chiffres, liens et adresses du texte qui ne figurent dans aucun élément fourni à l'agent. */
export function unsupported(text: string, facts: Fact[]): string[] {
  const digits = (s: string) => s.replace(/(\d)[\s.,\u00a0\u202f](?=\d{3}(?!\d))/g, '$1');
  const known = digits(fold(facts.map((f) => f.text).join('\n')));
  const numbers = new Set(known.match(/\d+(?:[.,]\d+)?/g) ?? []);
  const body = digits(fold(text));
  const links = body.match(/(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) ?? [];
  const rest = links.reduce((t, l) => t.replace(l, ' '), body);
  return [...new Set([...links.filter((l) => !known.includes(l.replace(/[.,;)]+$/, ''))), ...(rest.match(/\d+(?:[.,]\d+)?\s?%?/g) ?? []).map((n) => n.trim()).filter((n) => !numbers.has(n.replace(/\s?%$/, '')))])].slice(0, 10);
}

const COMMITMENT = /\b(prix|tarifs?|devis|remises?|rabais|gratuit(?:e|es|s|ement)?|garanti(?:e|es|s|ssons|r)?|contrats?|nous nous engageons|price|pricing|quote|discount|free|guaranteed?|contract|we commit)\b|[€$£]|\b(?:tnd|eur|usd|dzd|mad)\b|سعر|أسعار|خصم|مجان|ضمان|نضمن|عقد/iu;

/** Risque calculé par des règles, jamais par le modèle. */
export async function assessRisk(tx: Tx, m: any, contact: any): Promise<{ risk: 'low' | 'medium' | 'high'; reasons: string[] }> {
  const reasons: string[] = [], text = `${m.subject}\n${m.body}`;
  if (COMMITMENT.test(text)) reasons.push('commitment');
  if (m.aiGenerated && unsupported(text, m.facts).length) reasons.push('unsupported_facts');
  const high = reasons.length > 0;
  if (m.leadId) { if (!contact.consentAt) reasons.push('no_consent'); } else if (contact.verificationStatus !== 'confirmed') reasons.push('unverified_recipient');
  if (await hasBounced(tx, contact.email)) reasons.push('bounced');
  if (!await tx.one("SELECT 1 AS x FROM messages WHERE (contact_id = $1 OR lead_id = $1) AND status = 'sent' LIMIT 1", [contact.id])) reasons.push('first_contact');
  return { risk: high ? 'high' : reasons.length ? 'medium' : 'low', reasons };
}
