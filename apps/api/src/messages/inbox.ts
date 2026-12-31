import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { ImapFlow } from 'imapflow';
import { type ParsedMail, simpleParser } from 'mailparser';
import { fold } from '../ai/grounding.js';
import { notify } from '../common/notify.js';
import { decryptSecret } from '../common/secrets.js';
import type { Db, Tx } from '../database/db.js';
import { addEvent, FREE_MAIL, rescore, usersWith } from '../leads/leads.js';
import { stopSequence } from '../leads/sequences.js';
import { MailError, resolveHost } from './smtp.js';

export type InboxErrorCode = 'imap_host' | 'imap_connect' | 'imap_auth' | 'imap_folder';
export class InboxError extends Error { constructor(readonly code: InboxErrorCode, detail: string) { super(detail); } }
export const IMAP_PORTS = [143, 993];
export const imapContext = (tenantId: string) => `mailbox_settings:${tenantId}`;
export type Kind = 'reply' | 'stop' | 'auto' | 'bounce';

const FIRST_DAYS = 30, ADDRESS_DAYS = 90, BATCH = 100, MAX_PER_READ = 1000, MAX_BYTES = 1_000_000;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** Nos emails portent l'identifiant de leur approbation : <uuid@domaine>. */
export const ourIds = (text: string) => [...new Set([...text.matchAll(new RegExp(`<(${UUID})@`, 'gi'))].map((m) => m[1]!.toLowerCase()))];

const SEPARATOR = /^\s*(?:-{2,}\s*(?:original message|message d['’]origine|message original|الرسالة الأصلية)\s*-{2,}|_{10,}|(?:from|de|من)\s?:\s.*(?:@|<).*)\s*$/i;
const ATTRIBUTION = /^\s*(?:on\s.+wrote|le\s.+a\s+écrit|في\s.+كتب.*)\s*:\s*$/i;
/** Ce que la personne a écrit, sans le texte cité. */
export function ownText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').replaceAll('\0', '').split('\n'), kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\s*>/.test(l)) continue;
    // La ligne « Le …, X a écrit : » tient parfois sur deux ou trois lignes.
    const span = [1, 2, 3].find((n) => ATTRIBUTION.test(lines.slice(i, i + n).join(' ')));
    if (span) {
      const next = lines.slice(i + span).find((x) => x.trim());
      if (next && !/^\s*>/.test(next)) break; // citation sans chevrons : tout ce qui suit est cité
      i += span - 1; continue;
    }
    if (SEPARATOR.test(l)) break;
    kept.push(l);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const STOP = /^(?:stop|arret(?:er|ez)?|desabonne(?:r|z|ment)|desinscri(?:re|ption|vez)(?:[ -]moi)?|(?:me|merci de me) desinscrire|unsubscribe(?: me)?|remove me|توقف|ايقاف|إيقاف|الغاء الاشتراك|إلغاء الاشتراك)$/;
export const asksToStop = (own: string) => STOP.test(fold(own.split('\n').find((l) => l.trim()) ?? '').replace(/["'«».,!?]/g, ' ').replace(/\s+/g, ' ').trim());

const header = (m: ParsedMail, name: string) => { const v = m.headers.get(name); return v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v); };
const sender = (m: ParsedMail) => m.from?.value[0];
const isAuto = (m: ParsedMail) => (!!header(m, 'auto-submitted') && !/^no\b/i.test(header(m, 'auto-submitted'))) || m.headers.has('x-autoreply') || m.headers.has('x-autorespond') || /auto.?reply/i.test(header(m, 'precedence'));
const isBulk = (m: ParsedMail) => m.headers.has('list') || /bulk|list|junk/i.test(header(m, 'precedence'));
const reportType = (m: ParsedMail) => { const c: any = m.headers.get('content-type'); return c?.value === 'multipart/report' ? String(c.params?.['report-type'] ?? '').toLowerCase() : null; };
const isDaemon = (m: ParsedMail) => /^(mailer-daemon|postmaster)@/i.test(sender(m)?.address ?? '');

/** Avis de non-remise définitif. Un simple retard, encore susceptible d'aboutir, n'en est pas un. */
export function readBounce(raw: string): { ids: string[]; detail: string } | null {
  const text = raw.replace(/=\r?\n/g, '').replace(/\r?\n[ \t]+/g, ' ');
  const status = /^Status:\s*([245])\.\d+\.\d+/im.exec(text)?.[1], action = /^Action:\s*(\w+)/im.exec(text)?.[1]?.toLowerCase();
  if (action ? action !== 'failed' : status !== '5') return null;
  return { ids: ourIds(text), detail: (/^Diagnostic-Code:\s*(.+)$/im.exec(text)?.[1] ?? '').trim().slice(0, 500) };
}

async function connect(s: any): Promise<ImapFlow> {
  let pass: string;
  try { pass = decryptSecret(s.passwordCiphertext, imapContext(s.tenantId)); } catch { throw new InboxError('imap_auth', 'mot de passe illisible : SECRETS_KEY absente ou modifiée'); }
  const clean = (e: any) => String(e?.responseText || e?.message || e).replace(/\s+/g, ' ').replaceAll(pass, '***').slice(0, 300);
  let address: string;
  try { address = await resolveHost(s.host); } catch (e) {
    if (e instanceof MailError) throw new InboxError(e.code === 'smtp_host' ? 'imap_host' : 'imap_connect', e.message);
    throw e;
  }
  const client = new ImapFlow({
    host: address, port: s.port, secure: s.security === 'tls', doSTARTTLS: s.security === 'tls' ? undefined : s.security === 'starttls', servername: isIP(s.host) ? undefined : s.host,
    auth: { user: s.username, pass }, logger: false, disableAutoIdle: true, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
  client.on('error', () => {}); // l'opération en cours échoue d'elle-même
  try { await client.connect(); } catch (e: any) { client.close(); throw new InboxError(e?.authenticationFailed ? 'imap_auth' : 'imap_connect', clean(e)); }
  // Lecture seule : rien n'est marqué comme lu, déplacé ni supprimé.
  try { await client.mailboxOpen(s.folder, { readOnly: true }); } catch (e) {
    const lost = !client.usable;
    client.close(); throw new InboxError(lost ? 'imap_connect' : 'imap_folder', clean(e));
  }
  return client;
}

export interface ReadResult { examined: number; replies: number; auto: number; bounces: number }

/** Lit les nouveaux messages. Le contenu d'un message étranger à nos envois n'est ni demandé au serveur ni conservé. */
export async function readInbox(db: Db, tenantId: string): Promise<ReadResult | null> {
  const s = await db.tenant(tenantId, (tx) => tx.one("UPDATE mailbox_settings SET reading_since = date_trunc('milliseconds', now()) WHERE reading_since IS NULL OR reading_since < now() - interval '15 minutes' RETURNING *"));
  if (!s) return null; // pas de boîte réglée, ou lecture déjà en cours
  // Réglages changés pendant la lecture : ne pas écrire le point de reprise d'une autre boîte.
  const save = (sql: string, params: unknown[] = []) => db.tenant(tenantId, (tx) => tx.many(`UPDATE mailbox_settings SET ${sql} WHERE reading_since = $1`, [s.readingSince, ...params]));
  const result: ReadResult = { examined: 0, replies: 0, auto: 0, bounces: 0 };
  let client: ImapFlow | undefined;
  try {
    client = await connect(s);
    const box = client.mailbox as any, validity = String(box.uidValidity);
    const last = s.lastUid !== null && String(s.uidValidity) === validity ? Number(s.lastUid) : null;
    const found = await client.search(last === null ? { since: new Date(Date.now() - FIRST_DAYS * 864e5) } : { uid: `${last + 1}:*` }, { uid: true });
    if (!found) throw new InboxError('imap_connect', 'recherche refusée par le serveur');
    // « n:* » renvoie toujours au moins le dernier message, même déjà lu.
    const uids = found.filter((u) => u > (last ?? 0)).sort((a, b) => a - b).slice(0, MAX_PER_READ);
    if (last === null && !uids.length) await save('uid_validity = $2, last_uid = $3', [validity, Math.max(0, Number(box.uidNext) - 1)]);
    for (let i = 0; i < uids.length; i += BATCH) {
      const part = uids.slice(i, i + BATCH), heads: { uid: number; date: Date; head: ParsedMail }[] = [];
      for await (const m of client.fetch(part, { uid: true, internalDate: true, headers: true }, { uid: true })) {
        heads.push({ uid: m.uid, date: new Date(m.internalDate ?? Date.now()), head: await simpleParser(m.headers ?? Buffer.alloc(0)) });
      }
      for (const w of await match(db, tenantId, s, heads)) {
        const f = await client.fetchOne(String(w.uid), { uid: true, source: { start: 0, maxLength: MAX_BYTES } }, { uid: true });
        if (!f || !f.source) continue;
        try {
          const kind = await record(db, tenantId, w, f.source);
          if (kind) result[kind === 'auto' ? 'auto' : kind === 'bounce' ? 'bounces' : 'replies']++;
        } catch (e) { console.error(JSON.stringify({ level: 'error', msg: 'inbox_message', tenantId, uid: w.uid, error: (e as Error)?.stack })); }
      }
      result.examined += part.length;
      await save('uid_validity = $2, last_uid = $3', [validity, part.at(-1)]);
    }
    await save('reading_since = NULL, last_read_at = now(), last_error = NULL, last_error_detail = NULL');
    return result;
  } catch (e) {
    const err = e instanceof InboxError ? e : new InboxError('imap_connect', String((e as Error)?.message ?? e).slice(0, 300));
    await db.tenant(tenantId, async (tx) => {
      const mine = await tx.one('UPDATE mailbox_settings SET reading_since = NULL, last_read_at = now(), last_error = $2, last_error_detail = $3 WHERE reading_since = $1 RETURNING 1 AS x', [s.readingSince, err.code, err.message]);
      // Une coupure passagère n'alerte personne ; un accès refusé demande une action.
      if (mine && err.code !== 'imap_connect') await notify(tx, tenantId, await usersWith(tx, 'messages:manage'), 'mailbox_error', `mailbox:${new Date().toISOString().slice(0, 10)}`, {});
    });
    throw err;
  } finally { if (client?.usable) await client.logout().catch(() => {}); client?.close(); }
}

interface Wanted { uid: number; date: Date; head: ParsedMail; matchedBy: 'reference' | 'address' | 'report'; messageId?: string }
/** Choisit, sur les seuls en-têtes, les messages à lire. */
async function match(db: Db, tenantId: string, s: any, heads: { uid: number; date: Date; head: ParsedMail }[]): Promise<Wanted[]> {
  return db.tenant(tenantId, async (tx) => {
    const own = (await tx.one('SELECT from_email, reply_to FROM email_settings'));
    const ours = new Set([own.fromEmail, own.replyTo, s.username, ...(await tx.many('SELECT email FROM users')).map((u) => u.email)].filter(Boolean).map((a: string) => a.toLowerCase()));
    const domain = own.fromEmail && !FREE_MAIL.test(own.fromEmail) ? own.fromEmail.toLowerCase().split('@')[1] : null;
    const out: Wanted[] = [];
    for (const { uid, date, head } of heads) {
      const from = sender(head)?.address?.toLowerCase() ?? '', report = reportType(head);
      if (report === 'delivery-status' || (isDaemon(head) && report === null)) { out.push({ uid, date, head, matchedBy: 'report' }); continue; }
      if (report !== null || !from || ours.has(from)) continue; // accusé de lecture, ou l'un de nous en copie
      const ids = ourIds(`${header(head, 'in-reply-to')} ${header(head, 'references')}`);
      const byId = ids.length ? await tx.one(
        `SELECT m.id, a.snapshot->'to'->>'address' AS recipient FROM approvals a JOIN messages m ON m.id = a.message_id
         WHERE a.id = ANY($1::uuid[]) AND m.status IN ('sent','sending','uncertain') AND num_nonnulls(m.prospect_id, m.lead_id) = 1 ORDER BY m.sent_at DESC NULLS LAST LIMIT 1`, [ids]) : null;
      if (byId) {
        // Un collègue qui répond en nous gardant en copie n'est pas une réponse du client.
        if (domain && from.endsWith(`@${domain}`) && !byId.recipient?.toLowerCase().endsWith(`@${domain}`)) continue;
        out.push({ uid, date, head, matchedBy: 'reference', messageId: byId.id }); continue;
      }
      // Certains serveurs changent l'identifiant de nos emails : on reconnaît alors l'adresse exacte à laquelle nous avons écrit.
      if (isAuto(head) || isBulk(head)) continue;
      const byAddress = await tx.one(
        `SELECT m.id FROM messages m JOIN approvals a ON a.message_id = m.id AND a.status = 'approved'
         WHERE lower(a.snapshot->'to'->>'address') = $1 AND m.status = 'sent' AND m.sent_at BETWEEN $2::timestamptz - make_interval(days => $3) AND $2::timestamptz + interval '1 minute' AND num_nonnulls(m.prospect_id, m.lead_id) = 1
         ORDER BY m.sent_at DESC LIMIT 1`, [from, date, ADDRESS_DAYS]);
      if (byAddress) out.push({ uid, date, head, matchedBy: 'address', messageId: byAddress.id });
    }
    return out;
  });
}

async function record(db: Db, tenantId: string, w: Wanted, source: Buffer): Promise<Kind | null> {
  const clean = (v: string | undefined | null, max: number) => (v ?? '').replaceAll('\0', '').slice(0, max);
  const from = sender(w.head), subject = clean(w.head.subject?.replace(/\s+/g, ' '), 300);
  let kind: Kind, body: string, attachments: string[] = [], ids: string[] = [];
  if (w.matchedBy === 'report') {
    const b = readBounce(source.toString('latin1'));
    if (!b?.ids.length) return null;
    kind = 'bounce'; body = clean(b.detail, 500); ids = b.ids;
  } else {
    const mail = await simpleParser(source, { skipImageLinks: true });
    const full = clean(mail.text, 100_000), own = ownText(full);
    kind = isAuto(w.head) ? 'auto' : asksToStop(own) ? 'stop' : 'reply';
    body = (own || full.trim()).slice(0, 20_000);
    attachments = mail.attachments.filter((a) => !a.related && a.filename).map((a) => clean(a.filename, 200)).slice(0, 20);
  }
  const key = createHash('sha256').update(w.head.messageId || JSON.stringify([from?.address, w.date.toISOString(), subject])).digest('hex');
  return db.tenant(tenantId, async (tx) => {
    const m = await tx.one(`SELECT m.*, a.snapshot->'to'->>'address' AS recipient FROM messages m JOIN approvals a ON a.message_id = m.id AND a.decided_at IS NOT NULL
      WHERE (m.id = $1 OR a.id = ANY($2::uuid[])) AND m.status IN ('sent','sending','uncertain') AND num_nonnulls(m.prospect_id, m.lead_id) = 1 ORDER BY a.decided_at DESC LIMIT 1`, [w.messageId ?? null, ids]);
    if (!m?.recipient) return null;
    const lead = m.leadId && await tx.one('SELECT id, full_name, assigned_to, status, prospect_id FROM leads WHERE id = $1 FOR UPDATE', [m.leadId]);
    if (m.leadId && !lead) return null;
    const r = await tx.one(`INSERT INTO email_replies (tenant_id, message_id, kind, matched_by, dedupe_key, recipient, from_address, from_name, subject, body, attachments, received_at)
      VALUES ($1,$2,$3,$4,$5,lower($6),$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
      [tenantId, m.id, kind, w.matchedBy === 'address' ? 'address' : 'reference', key, m.recipient, clean(from?.address, 254) || null, clean(from?.name, 200) || null, subject, body, attachments, w.date]);
    if (!r) return null; // déjà lue
    if (kind === 'stop') await tx.many("INSERT INTO email_optouts (tenant_id, email, source) VALUES ($1, lower($2), 'recipient') ON CONFLICT (tenant_id, email) DO UPDATE SET source = 'recipient'", [tenantId, m.recipient]);
    const content = [subject, body].filter(Boolean).join('\n\n');
    const prospectId = m.prospectId ?? lead.prospectId;
    if (lead) await onLead(tx, tenantId, lead, kind, content);
    if (prospectId) {
      await tx.many('INSERT INTO activities (tenant_id, prospect_id, type, content, occurred_at) VALUES ($1,$2,$3,$4,$5)', [tenantId, prospectId, { reply: 'email_received', stop: 'opted_out', auto: 'auto_reply', bounce: 'bounced' }[kind], content || '…', w.date]);
      if (kind !== 'auto') await tx.many('UPDATE prospects SET next_action_at = now(), updated_at = now() WHERE id = $1', [prospectId]); // à traiter maintenant
    }
    if (kind !== 'auto') {
      const p = prospectId && await tx.one('SELECT p.assigned_to, c.name FROM prospects p JOIN companies c ON c.id = p.company_id WHERE p.id = $1', [prospectId]);
      await notify(tx, tenantId, [p?.assignedTo ?? lead?.assignedTo ?? m.createdBy], kind === 'reply' ? 'email_reply' : kind === 'stop' ? 'email_stop' : 'email_bounce', `reply:${r.id}`, { messageId: m.id, title: lead?.fullName ?? p?.name });
    }
    return kind;
  });
}

/** Même effet qu'une réponse notée à la main. Une réponse d'absence n'arrête rien. */
async function onLead(tx: Tx, tenantId: string, lead: any, kind: Kind, content: string) {
  await addEvent(tx, tenantId, lead.id, { reply: 'replied', stop: 'opted_out', auto: 'auto_reply', bounce: 'bounced' }[kind], null, content || null);
  if (kind === 'auto') return;
  await stopSequence(tx, tenantId, lead.id, { reply: 'replied', stop: 'opted_out', bounce: 'bounced' }[kind], null);
  if (kind === 'reply') await rescore(tx, lead.id);
}
/** Adresse qui a refusé un email, sans réponse depuis. */
export const hasBounced = async (tx: Tx, email: string) => (await tx.one('SELECT kind FROM email_replies WHERE recipient = lower($1) AND kind <> \'auto\' ORDER BY received_at DESC LIMIT 1', [email]))?.kind === 'bounce';
/** Boîtes à relire. Un accès refusé n'est retenté que toutes les six heures, pour ne pas faire bloquer le compte. */
export const inboxDue = (tx: Tx) => tx.one("SELECT 1 AS x FROM mailbox_settings WHERE last_error IS NULL OR last_error = 'imap_connect' OR last_read_at < now() - interval '6 hours'");
