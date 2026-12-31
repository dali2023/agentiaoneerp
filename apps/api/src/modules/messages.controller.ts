import {
  ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, Param, Patch, Post, Put, Res, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { JobQueue } from '../ai/queue.js';
import { resolveLlm } from '../ai/providers.js';
import { config } from '../common/config.js';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, Id, optionalText, pageQuery, paginate, Public, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { encryptSecret } from '../common/secrets.js';
import { Db, type Tx } from '../database/db.js';
import { BlockedError, buildSnapshot, readUnsubscribeToken, recipientOf, submitMessage, supersede, unsupported } from '../messages/compose.js';
import { recordSent, smtpConfig, smtpContext } from '../messages/jobs.js';
import { stopSequence } from '../leads/sequences.js';
import { IMAP_PORTS, imapContext, InboxError, readInbox } from '../messages/inbox.js';
import { ALLOWED_PORTS, MailError, sendMail } from '../messages/smtp.js';
import { emailField } from './auth.controller.js';
import { scope, visible } from './crm.controller.js';

const STATUSES = ['drafting', 'draft', 'pending', 'approved', 'sending', 'sent', 'failed', 'uncertain', 'rejected', 'cancelled'] as const;
/** Modifiables ; une modification annule toute approbation en cours. */
const EDITABLE = ['draft', 'pending', 'approved', 'failed', 'rejected'];
const language = z.enum(['fr', 'ar', 'en']);
const subject = z.string().trim().max(200).regex(/^[^\r\n]*$/, 'Une seule ligne'), body = z.string().trim().max(10_000);
const messageCreate = z.strictObject({
  prospectId: z.uuid().optional(), contactId: z.uuid().optional(), leadId: z.uuid().optional(), kind: z.enum(['prospecting', 'follow_up']).default('prospecting'), language: language.default('fr'),
  useAi: z.boolean().default(false), instructions: optionalText(2000), subject: subject.default(''), body: body.default(''),
}).refine((m) => (m.leadId ? !m.prospectId && !m.contactId : !!m.prospectId && !!m.contactId), 'Indiquez un lead, ou un prospect et son contact');
const messagePatch = z.strictObject({ contactId: z.uuid().optional(), subject: subject.optional(), body: body.optional() });
const messageQuery = pageQuery.extend({ status: z.enum([...STATUSES, 'to_review', 'outgoing']).optional(), prospectId: z.uuid().optional(), leadId: z.uuid().optional() });
const batchBody = z.strictObject({ prospectIds: z.array(z.uuid()).min(1).max(20), language: language.default('fr'), instructions: optionalText(2000) });
const resolveBody = z.strictObject({ outcome: z.enum(['sent', 'not_sent']) });
const approvalQuery = pageQuery.extend({ status: z.enum(['pending', 'decided']).default('pending') });
const decisionBody = z.strictObject({ decision: z.enum(['approve', 'reject']), contentHash: z.string().length(64), note: optionalText(1000) });
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n<>"]*$/, 'Caractère non autorisé');
const settingsBody = z.strictObject({
  host: z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9.:-]+$/, 'Nom de serveur invalide'), port: z.number().int().min(1).max(65535), security: z.enum(['tls', 'starttls', 'none']),
  username: line(254).nullable().optional(), password: z.string().min(1).max(500).nullable().optional(),
  fromName: line(120), fromEmail: emailField, replyTo: emailField.nullable().optional(), signature: z.string().trim().min(2).max(2000),
  dailyLimit: z.number().int().min(0).max(2000), followUpDays: z.number().int().min(1).max(365), requireSecondPerson: z.boolean(),
});

const mailboxBody = z.strictObject({ host: settingsBody.shape.host, port: settingsBody.shape.port, security: settingsBody.shape.security, username: line(254), password: z.string().min(1).max(500).nullable().optional(), folder: line(200).default('INBOX') });

const PEOPLE = 'LEFT JOIN prospects p ON p.id = m.prospect_id LEFT JOIN companies c ON c.id = p.company_id LEFT JOIN contacts k ON k.id = m.contact_id LEFT JOIN leads l ON l.id = m.lead_id';
const FROM = `messages m ${PEOPLE} LEFT JOIN users u ON u.id = m.created_by`;
const OWNER = 'coalesce(p.assigned_to, l.assigned_to)', COMPANY = 'coalesce(c.name, l.company_name, l.full_name) AS company_name';
/** La personne a répondu à un autre email depuis que celui-ci attend. */
const NEW_REPLY = "(SELECT max(r.received_at) FROM email_replies r JOIN messages o ON o.id = r.message_id WHERE r.kind = 'reply' AND r.created_at > a.created_at AND (o.contact_id = m.contact_id OR o.lead_id = m.lead_id)) AS replied_at";
const LAST_REPLY = "(SELECT r.kind FROM email_replies r WHERE r.message_id = m.id ORDER BY r.kind = 'auto', r.received_at DESC LIMIT 1) AS reply";
/** Un message sans prospect ni lead est celui d'un lead effacé : il ne reste que sa trace d'approbation. */
const kept = () => new Where().add('num_nonnulls(m.prospect_id, m.lead_id) = 1');

/** Message du périmètre visible, verrouillé si demandé. Toujours verrouillé avant ses approbations. */
async function message(tx: Tx, auth: Auth, id: string, lock = false) {
  const where = scope(kept().add('m.id = ?', id), auth, OWNER);
  return found(await tx.one(`SELECT m.* FROM messages m ${PEOPLE} ${where.sql} ${lock ? 'FOR UPDATE OF m' : ''}`, where.params));
}
const conflict = (code: string, message: string) => new ConflictException({ code, message });

async function checkContact(tx: Tx, prospectId: string, contactId: string) {
  if (!await tx.one('SELECT 1 AS x FROM contacts k JOIN prospects p ON p.company_id = k.company_id WHERE k.id = $1 AND p.id = $2', [contactId, prospectId])) {
    throw new UnprocessableEntityException({ code: 'wrong_contact', message: 'Ce contact n’appartient pas à ce prospect' });
  }
}

@ApiTags('Messages') @ApiBearerAuth() @Controller('messages')
export class MessagesController {
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  @Get() @Require('crm:read') @DocQuery(messageQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(messageQuery) q: z.infer<typeof messageQuery>) {
    const where = scope(kept(), auth, OWNER);
    if (q.status === 'to_review') where.add("m.status IN ('drafting','draft','failed','uncertain','rejected')");
    else if (q.status === 'outgoing') where.add("m.status IN ('approved','sending','sent')");
    else if (q.status) where.add('m.status = ?', q.status);
    if (q.prospectId) where.add('(m.prospect_id = ? OR l.prospect_id = ?)', q.prospectId, q.prospectId); // avec les emails échangés avant la conversion
    if (q.leadId) where.add('m.lead_id = ?', q.leadId);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `m.id, m.prospect_id, m.lead_id, m.kind, m.language, m.subject, m.status, m.error_code, m.ai_generated, m.sent_at, m.updated_at, ${LAST_REPLY}, ${COMPANY}, coalesce(k.full_name, l.full_name) AS contact_name, u.full_name AS created_name`,
      from: FROM, where, orderBy: 'm.updated_at DESC, m.id', ...q,
    }));
  }

  @Get(':id') @Require('crm:read')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id);
      let preview = null, blocked: string | null = null;
      try { preview = (await buildSnapshot(tx, m)).snapshot; } catch (e) { if (e instanceof BlockedError) blocked = e.block; else throw e; }
      return {
        ...m, preview, blocked, unsupported: m.aiGenerated ? unsupported(`${m.subject}\n${m.body}`, m.facts) : [],
        companyName: (await tx.one(`SELECT ${COMPANY} FROM messages m ${PEOPLE} WHERE m.id = $1`, [id])).companyName,
        contact: await recipientOf(tx, m),
        replies: await tx.many('SELECT id, kind, matched_by, from_address, from_name, subject, body, attachments, received_at FROM email_replies WHERE message_id = $1 ORDER BY received_at', [id]),
        approvals: await tx.many(
          `SELECT a.*, r.full_name AS requested_name, d.full_name AS decided_name FROM approvals a JOIN users r ON r.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by
           WHERE a.message_id = $1 ORDER BY a.created_at DESC`, [id]),
      };
    });
  }

  @Post() @Require('crm:write') @DocBody(messageCreate)
  async create(@CurrentAuth() auth: Auth, @ZBody(messageCreate) b: z.infer<typeof messageCreate>) {
    if (b.useAi) await this.checkAi(auth);
    const m = await this.db.tenant(auth.tenantId, async (tx) => {
      if (b.leadId) {
        const l = await visible(tx, auth, 'leads', b.leadId, true);
        if (!['new', 'contacted'].includes(l.status)) throw conflict('lead_closed', 'Ce lead est déjà clos');
      } else {
        await visible(tx, auth, 'prospects', b.prospectId!);
        await checkContact(tx, b.prospectId!, b.contactId!);
      }
      return this.insert(tx, auth, b);
    });
    if (b.useAi) await this.enqueueDraft(auth, m.id);
    return m;
  }

  /** Relances : un brouillon par prospect, pour le premier contact joignable. Rien n'est envoyé. */
  @Post('batch-drafts') @HttpCode(202) @Require('crm:write') @DocBody(batchBody)
  async batch(@CurrentAuth() auth: Auth, @ZBody(batchBody) b: z.infer<typeof batchBody>) {
    await this.checkAi(auth);
    const skipped: { prospectId: string; reason: string }[] = [];
    const ids = await this.db.tenant(auth.tenantId, async (tx) => {
      const created: string[] = [];
      for (const prospectId of new Set(b.prospectIds)) {
        const p = await visible(tx, auth, 'prospects', prospectId, true);
        if (await tx.one("SELECT 1 AS x FROM messages WHERE prospect_id = $1 AND status IN ('drafting','draft','pending','approved','sending') LIMIT 1", [prospectId])) { skipped.push({ prospectId, reason: 'already_prepared' }); continue; }
        const k = await tx.one(
          `SELECT k.id FROM contacts k WHERE k.company_id = $1 AND k.email IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = lower(k.email))
           ORDER BY (SELECT max(m.sent_at) FROM messages m WHERE m.contact_id = k.id) DESC NULLS LAST, k.verification_status = 'confirmed' DESC, k.created_at LIMIT 1`, [p.companyId]);
        if (!k) { skipped.push({ prospectId, reason: 'no_recipient' }); continue; }
        const known = await tx.one(`SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM activities WHERE prospect_id = $1 AND type IN ('call','meeting','email','email_received'))
          OR EXISTS (SELECT 1 FROM opportunities o JOIN pipeline_stages g ON g.id = o.stage_id WHERE o.prospect_id = $1 AND g.key IN ('contacted','need_identified','meeting','proposal','negotiation'))`, [prospectId]);
        created.push((await this.insert(tx, auth, { ...b, prospectId, contactId: k.id, kind: known ? 'follow_up' : 'prospecting', useAi: true, subject: '', body: '' })).id);
      }
      return created;
    });
    for (const id of ids) await this.enqueueDraft(auth, id);
    return { created: ids, skipped };
  }

  @Patch(':id') @Require('crm:write') @DocBody(messagePatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(messagePatch) b: z.infer<typeof messagePatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id, true);
      if (!EDITABLE.includes(m.status)) throw conflict('not_editable', 'Ce message ne peut plus être modifié');
      if (b.contactId && m.leadId) throw new UnprocessableEntityException({ code: 'wrong_contact', message: 'Ce message s’adresse à un lead' });
      if (b.contactId) await checkContact(tx, m.prospectId, b.contactId);
      await supersede(tx, id);
      const r = await tx.one(
        `UPDATE messages SET contact_id = coalesce($2, contact_id), subject = coalesce($3, subject), body = coalesce($4, body), status = 'draft', error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, b.contactId, b.subject, b.body]);
      await audit(tx, auth, 'message.update', 'message', id, { fields: Object.keys(b), from: m.status });
      return r;
    });
  }

  @Delete(':id') @HttpCode(204) @Require('crm:write')
  remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id, true);
      if (m.status !== 'draft' || await tx.one('SELECT 1 AS x FROM approvals WHERE message_id = $1 LIMIT 1', [id])) throw conflict('not_deletable', 'Un message déjà soumis est conservé dans l’historique');
      if (m.enrollmentId) throw conflict('sequence_message', 'Cet email fait partie d’une relance : arrêtez la relance depuis la fiche du lead');
      await tx.many('DELETE FROM messages WHERE id = $1', [id]);
      await audit(tx, auth, 'message.delete', 'message', id);
    });
  }

  @Post(':id/submit') @HttpCode(200) @Require('crm:write')
  submit(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id, true);
      if (!['draft', 'failed', 'rejected'].includes(m.status)) throw conflict('not_submittable', 'Ce message n’est pas un brouillon');
      return submitMessage(tx, m, auth);
    });
  }

  /** Retire un message soumis ou approuvé, tant que l'envoi n'a pas commencé. */
  @Post(':id/withdraw') @HttpCode(200) @Require('crm:write')
  withdraw(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id, true);
      if (!['pending', 'approved'].includes(m.status)) throw conflict('not_withdrawable', 'Trop tard : l’envoi a commencé ou est terminé');
      await supersede(tx, id);
      await tx.many("UPDATE messages SET status = 'draft', error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1", [id]);
      await audit(tx, auth, 'message.withdraw', 'message', id);
      return { status: 'draft' };
    });
  }

  /** Envoi interrompu au mauvais moment : seule une personne peut vérifier s'il est parti. */
  @Post(':id/resolve') @HttpCode(200) @Require('messages:approve') @DocBody(resolveBody)
  resolve(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(resolveBody) b: z.infer<typeof resolveBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const m = await message(tx, auth, id, true);
      if (m.status !== 'uncertain') throw conflict('not_uncertain', 'L’état de cet envoi est déjà connu');
      if (b.outcome === 'sent') await recordSent(tx, m, (await tx.one("SELECT snapshot FROM approvals WHERE message_id = $1 AND status = 'approved'", [id])).snapshot);
      else {
        await supersede(tx, id);
        await tx.many("UPDATE messages SET status = 'draft', error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1", [id]);
      }
      await audit(tx, auth, 'message.resolve', 'message', id, b);
      return { status: b.outcome === 'sent' ? 'sent' : 'draft' };
    });
  }

  private async insert(tx: Tx, auth: Auth, b: z.infer<typeof messageCreate>) {
    const m = await tx.one(
      'INSERT INTO messages (tenant_id, prospect_id, contact_id, kind, language, instructions, subject, body, status, created_by, lead_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',
      [auth.tenantId, b.prospectId, b.contactId, b.kind, b.language, b.instructions, b.subject, b.body, b.useAi ? 'drafting' : 'draft', auth.userId, b.leadId]);
    await audit(tx, auth, 'message.create', 'message', m.id, { prospectId: b.prospectId, leadId: b.leadId, kind: b.kind, useAi: b.useAi });
    return m;
  }
  private async checkAi(auth: Auth) {
    if (!auth.permissions.has('ai:run')) throw new ForbiddenException('Permission insuffisante');
    if (!config().redisUrl || !await this.db.tenant(auth.tenantId, resolveLlm).catch(() => null)) throw new ServiceUnavailableException({ code: 'ai_not_configured', message: 'Aucun modèle d’IA utilisable : vérifiez le fournisseur et sa clé' });
  }
  private async enqueueDraft(auth: Auth, messageId: string) {
    try { await this.queue.draft({ tenantId: auth.tenantId, messageId }); } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'queue', error: String(e) }));
      await this.db.tenant(auth.tenantId, (tx) => tx.many("UPDATE messages SET status = 'draft', error_code = 'queue_unavailable' WHERE id = $1 AND status = 'drafting'", [messageId]));
    }
  }
}

@ApiTags('Validation') @ApiBearerAuth() @Controller('approvals')
export class ApprovalsController {
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  @Get() @Require('messages:approve') @DocQuery(approvalQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(approvalQuery) q: z.infer<typeof approvalQuery>) {
    const where = scope(kept(), auth, OWNER);
    where.add(q.status === 'pending' ? "a.status = 'pending'" : 'a.decided_at IS NOT NULL');
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `a.*, m.status AS message_status, m.kind, m.ai_generated, m.rationale, m.facts, m.used_facts, m.prospect_id, m.lead_id, ${COMPANY}, ${NEW_REPLY}, coalesce(k.job_title, l.job_title) AS job_title, r.full_name AS requested_name, d.full_name AS decided_name`,
      from: `approvals a JOIN messages m ON m.id = a.message_id ${PEOPLE} JOIN users r ON r.id = a.requested_by LEFT JOIN users d ON d.id = a.decided_by`,
      where, orderBy: q.status === 'pending' ? 'a.created_at, a.id' : 'a.decided_at DESC, a.id', ...q,
    }));
  }

  /** contentHash : empreinte du contenu affiché à la personne. Elle n'approuve que ce qu'elle a lu. */
  @Post(':id/decision') @HttpCode(200) @Require('messages:approve') @DocBody(decisionBody)
  async decide(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(decisionBody) b: z.infer<typeof decisionBody>) {
    const r = await this.db.tenant(auth.tenantId, async (tx) => {
      const ref = found(await tx.one('SELECT message_id FROM approvals WHERE id = $1', [id]));
      const m = await message(tx, auth, ref.messageId, true);
      const a = await tx.one('SELECT * FROM approvals WHERE id = $1 FOR UPDATE', [id]);
      if (a.status !== 'pending') throw conflict('already_decided', 'Cette demande n’est plus en attente');
      if (a.contentHash !== b.contentHash) throw conflict('content_changed', 'Le contenu affiché n’est plus à jour, rechargez la page');
      const decide = (status: string) => tx.many('UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), note = $4 WHERE id = $1', [id, status, auth.userId, b.note]);
      const setMessage = (status: string) => tx.many('UPDATE messages SET status = $2, error_code = NULL, error_detail = NULL, updated_at = now() WHERE id = $1', [m.id, status]);
      if (b.decision === 'reject') {
        await decide('rejected'); await setMessage('rejected');
        await audit(tx, auth, 'approval.reject', 'approval', id, { messageId: m.id, contentHash: a.contentHash });
        return { status: 'rejected' as const };
      }
      const s = await tx.one('SELECT * FROM email_settings FOR UPDATE'); // sérialise le décompte quotidien
      if (s.requireSecondPerson && a.requestedBy === auth.userId) throw new ForbiddenException({ code: 'second_person_required', message: 'Votre organisation exige la validation par une autre personne' });
      const current = await buildSnapshot(tx, m);
      if (current.hash !== a.contentHash) {
        await supersede(tx, m.id); await setMessage('draft');
        await audit(tx, auth, 'approval.superseded', 'approval', id, { messageId: m.id });
        return { status: 'superseded' as const };
      }
      const { n } = await tx.one("SELECT count(*)::int AS n FROM approvals a JOIN messages m ON m.id = a.message_id WHERE a.status = 'approved' AND a.decided_at > now() - interval '24 hours'");
      if (n >= s.dailyLimit) throw new UnprocessableEntityException({ code: 'daily_limit', message: 'Limite d’envois atteinte pour les dernières 24 heures' });
      await decide('approved'); await setMessage('approved');
      await audit(tx, auth, 'approval.approve', 'approval', id, { messageId: m.id, contentHash: a.contentHash, risk: a.risk });
      return { status: 'approved' as const, messageId: m.id as string };
    });
    if (r.status === 'superseded') throw conflict('content_changed', 'Le destinataire ou l’expéditeur a changé depuis la demande : le message est revenu en brouillon');
    if (r.status === 'approved') {
      try { await this.queue.send({ tenantId: auth.tenantId, messageId: r.messageId, approvalId: id }); } catch (e) {
        console.error(JSON.stringify({ level: 'error', msg: 'queue', error: String(e) }));
        await this.db.tenant(auth.tenantId, async (tx) => {
          if (await tx.one("UPDATE messages SET status = 'failed', error_code = 'queue_unavailable', updated_at = now() WHERE id = $1 AND status = 'approved' RETURNING id", [r.messageId])) await supersede(tx, r.messageId);
        });
        throw new ServiceUnavailableException({ code: 'queue_unavailable', message: 'File d’envoi indisponible : le message n’est pas parti' });
      }
    }
    return { status: r.status };
  }
}

@ApiTags('Emails') @ApiBearerAuth() @Controller()
export class EmailSettingsController {
  constructor(private readonly db: Db) {}

  @Get('email/settings') @Require('messages:manage')
  settings(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const { passwordCiphertext, tenantId: _, ...s } = await tx.one('SELECT * FROM email_settings');
      return { ...s, hasPassword: !!passwordCiphertext, canStorePassword: !!config().secretsKey, unsubscribeLink: !!config().publicUrl, allowPlain: config().smtpAllowPrivateHosts };
    });
  }

  @Put('email/settings') @Require('messages:manage') @DocBody(settingsBody)
  save(@CurrentAuth() auth: Auth, @ZBody(settingsBody) b: z.infer<typeof settingsBody>) {
    if (!config().smtpAllowPrivateHosts) {
      if (b.security === 'none') throw new UnprocessableEntityException({ code: 'tls_required', message: 'Une connexion chiffrée est obligatoire' });
      if (!ALLOWED_PORTS.includes(b.port)) throw new UnprocessableEntityException({ code: 'port_refused', message: `Port d’envoi attendu : ${ALLOWED_PORTS.join(', ')}` });
    }
    if (b.password && !config().secretsKey) throw new ServiceUnavailableException({ code: 'secrets_not_configured', message: 'Le serveur ne peut pas encore chiffrer les mots de passe : SECRETS_KEY doit être définie' });
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = await tx.one('SELECT * FROM email_settings FOR UPDATE');
      let cipher: string | null = b.password ? encryptSecret(b.password, smtpContext(auth.tenantId)) : old.passwordCiphertext;
      if (!b.username) cipher = null;
      // Sinon, changer de serveur suffirait à se faire envoyer le mot de passe enregistré.
      else if (!b.password && (!cipher || b.host !== old.host || b.port !== old.port || b.security !== old.security || b.username !== old.username)) {
        throw new UnprocessableEntityException({ code: 'password_required', message: 'Ressaisissez le mot de passe du compte d’envoi' });
      }
      await tx.many(
        `UPDATE email_settings SET host = $1, port = $2, security = $3, username = $4, password_ciphertext = $5, from_name = $6, from_email = $7, reply_to = $8, signature = $9,
           daily_limit = $10, follow_up_days = $11, require_second_person = $12, updated_at = now()`,
        [b.host, b.port, b.security, b.username, cipher, b.fromName, b.fromEmail, b.replyTo, b.signature, b.dailyLimit, b.followUpDays, b.requireSecondPerson]);
      const { password, ...rest } = b;
      await audit(tx, auth, 'email.settings_update', null, null, { ...rest, passwordChanged: !!password });
      return { saved: true };
    });
  }

  /** Envoie un message de contrôle à la personne connectée, et à elle seule. */
  @Post('email/settings/test') @HttpCode(200) @Require('messages:manage') @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async test(@CurrentAuth() auth: Auth) {
    const { s, me } = await this.db.tenant(auth.tenantId, async (tx) => ({ s: await tx.one('SELECT * FROM email_settings'), me: await tx.one('SELECT email, full_name FROM users WHERE id = $1', [auth.userId]) }));
    if (!s.host || !s.fromEmail) throw new BlockedError('email_not_configured');
    try {
      await sendMail(smtpConfig(s), {
        from: { name: s.fromName, address: s.fromEmail }, to: { name: me.fullName, address: me.email }, replyTo: s.replyTo, unsubscribeUrl: null, messageId: `<test-${auth.requestId}@${s.fromEmail.split('@')[1]}>`,
        subject: 'ONE AI : test d’envoi', text: `L’envoi d’emails fonctionne.\n\nVotre signature :\n\n${s.signature}\n`,
      });
      return { ok: true, to: me.email };
    } catch (e) {
      if (e instanceof MailError) return { ok: false, code: e.code, detail: e.message };
      throw e;
    }
  }

  /** Réponses reçues, absences et non-remises, des plus récentes aux plus anciennes. */
  @Get('email/replies') @Require('crm:read') @DocQuery(pageQuery)
  replies(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    const where = scope(kept(), auth, OWNER);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `r.id, r.kind, r.matched_by, r.from_address, r.from_name, r.subject, r.body, r.attachments, r.received_at, r.message_id, m.lead_id, m.prospect_id, ${COMPANY}, coalesce(k.full_name, l.full_name) AS contact_name`,
      from: `email_replies r JOIN messages m ON m.id = r.message_id ${PEOPLE}`, where, orderBy: 'r.received_at DESC, r.id', ...q }));
  }

  @Get('email/mailbox') @Require('messages:manage')
  mailbox(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const { passwordCiphertext, tenantId: _, uidValidity: _v, lastUid: _u, readingSince: _r, ...s } = await tx.one('SELECT * FROM mailbox_settings') ?? {};
      const own = await tx.one('SELECT from_email, reply_to FROM email_settings');
      return { ...s, connected: !!passwordCiphertext, repliesTo: own.replyTo ?? own.fromEmail, canStorePassword: !!config().secretsKey, allowPlain: config().smtpAllowPrivateHosts };
    });
  }

  @Put('email/mailbox') @Require('messages:manage') @DocBody(mailboxBody)
  saveMailbox(@CurrentAuth() auth: Auth, @ZBody(mailboxBody) b: z.infer<typeof mailboxBody>) {
    if (!config().smtpAllowPrivateHosts) {
      if (b.security === 'none') throw new UnprocessableEntityException({ code: 'tls_required', message: 'Une connexion chiffrée est obligatoire' });
      if (!IMAP_PORTS.includes(b.port)) throw new UnprocessableEntityException({ code: 'port_refused', message: `Port de lecture attendu : ${IMAP_PORTS.join(', ')}` });
    }
    if (b.password && !config().secretsKey) throw new ServiceUnavailableException({ code: 'secrets_not_configured', message: 'Le serveur ne peut pas encore chiffrer les mots de passe : SECRETS_KEY doit être définie' });
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = await tx.one('SELECT * FROM mailbox_settings FOR UPDATE');
      const same = old && b.host === old.host && b.port === old.port && b.security === old.security && b.username === old.username;
      if (!b.password && !same) throw new UnprocessableEntityException({ code: 'password_required', message: 'Ressaisissez le mot de passe de la boîte' });
      await tx.many(`INSERT INTO mailbox_settings (tenant_id, host, port, security, username, password_ciphertext, folder) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (tenant_id) DO UPDATE SET host = $2, port = $3, security = $4, username = $5, password_ciphertext = $6, folder = $7, reading_since = NULL, last_error = NULL, last_error_detail = NULL,
          last_uid = CASE WHEN $8 THEN mailbox_settings.last_uid END, updated_at = now()`,
        [auth.tenantId, b.host, b.port, b.security, b.username, b.password ? encryptSecret(b.password, imapContext(auth.tenantId)) : old.passwordCiphertext, b.folder, !!same && b.folder === old.folder]);
      const { password, ...rest } = b;
      await audit(tx, auth, 'mailbox.update', null, null, { ...rest, passwordChanged: !!password });
      return { saved: true };
    });
  }

  @Delete('email/mailbox') @HttpCode(204) @Require('messages:manage')
  removeMailbox(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => { await tx.many('DELETE FROM mailbox_settings'); await audit(tx, auth, 'mailbox.delete', null, null); });
  }

  /** Lecture immédiate : sert aussi de test de connexion. */
  @Post('email/mailbox/read') @HttpCode(200) @Require('messages:manage') @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async readNow(@CurrentAuth() auth: Auth) {
    try {
      const r = await readInbox(this.db, auth.tenantId);
      if (!r) throw conflict('mailbox_busy', 'Aucune boîte réglée, ou lecture déjà en cours');
      return { ok: true, ...r };
    } catch (e) {
      if (e instanceof InboxError) return { ok: false, code: e.code, detail: e.message };
      throw e;
    }
  }

  @Post('leads/:id/opt-out') @HttpCode(200) @Require('crm:write')
  leadOptOut(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const l = await visible(tx, auth, 'leads', id, true);
      if (!l.email) throw new BlockedError('no_recipient');
      await tx.many("INSERT INTO email_optouts (tenant_id, email, source) VALUES ($1, lower($2), 'user') ON CONFLICT DO NOTHING", [auth.tenantId, l.email]);
      await stopSequence(tx, auth.tenantId, id, 'opted_out', auth.userId);
      await audit(tx, auth, 'lead.opt_out', 'lead', id);
      return { optedOut: true };
    });
  }

  @Delete('leads/:id/opt-out') @HttpCode(204) @Require('messages:manage')
  leadOptIn(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const l = await visible(tx, auth, 'leads', id);
      if (!await tx.one("DELETE FROM email_optouts WHERE email = lower($1) AND source = 'user' RETURNING email", [l.email])) throw conflict('opt_out_by_recipient', 'Cette personne s’est désinscrite elle-même');
      await audit(tx, auth, 'lead.opt_in', 'lead', id);
    });
  }

  @Post('contacts/:id/opt-out') @HttpCode(200) @Require('companies:write')
  optOut(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const k = found(await tx.one('SELECT email FROM contacts WHERE id = $1', [id]));
      if (!k.email) throw new BlockedError('no_recipient');
      await tx.many("INSERT INTO email_optouts (tenant_id, email, source) VALUES ($1, lower($2), 'user') ON CONFLICT DO NOTHING", [auth.tenantId, k.email]);
      await audit(tx, auth, 'contact.opt_out', 'contact', id);
      return { optedOut: true };
    });
  }

  /** Seulement si l'opposition a été saisie par un utilisateur : celle du destinataire est définitive ici. */
  @Delete('contacts/:id/opt-out') @HttpCode(204) @Require('messages:manage')
  optIn(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const k = found(await tx.one('SELECT email FROM contacts WHERE id = $1', [id]));
      if (!await tx.one("DELETE FROM email_optouts WHERE email = lower($1) AND source = 'user' RETURNING email", [k.email])) throw conflict('opt_out_by_recipient', 'Cette personne s’est désinscrite elle-même');
      await audit(tx, auth, 'contact.opt_in', 'contact', id);
    });
  }
}

@ApiTags('Relances') @ApiBearerAuth() @Controller('follow-ups')
export class FollowUpsController {
  constructor(private readonly db: Db) {}

  /** Prospects à relancer : date de prochaine action dépassée ou, sans date, aucune activité depuis le délai choisi. */
  @Get() @Require('crm:read') @DocQuery(pageQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    const where = scope(new Where(), auth, 'p.assigned_to');
    where.add("p.status <> 'disqualified'").add('CASE WHEN p.next_action_at IS NULL THEN coalesce(l.last_at, p.created_at) < now() - make_interval(days => s.follow_up_days) ELSE p.next_action_at < now() END');
    where.add("NOT EXISTS (SELECT 1 FROM messages m WHERE m.prospect_id = p.id AND m.status IN ('drafting','draft','pending','approved','sending','uncertain'))");
    where.add('(o.total = 0 OR o.live > 0)'); // affaires toutes gagnées ou perdues : plus rien à relancer
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `p.id, c.name AS company_name, p.score, p.grade, p.next_action_at, l.last_at AS last_activity_at, CASE WHEN o.proposal THEN 'proposal' WHEN p.next_action_at IS NOT NULL THEN 'due' WHEN l.last_at IS NULL THEN 'never' ELSE 'inactive' END AS reason,
        EXISTS (SELECT 1 FROM contacts k WHERE k.company_id = p.company_id AND k.email IS NOT NULL AND NOT EXISTS (SELECT 1 FROM email_optouts x WHERE x.email = lower(k.email))) AS reachable`,
      from: `prospects p JOIN companies c ON c.id = p.company_id CROSS JOIN email_settings s
        CROSS JOIN LATERAL (SELECT max(occurred_at) AS last_at FROM activities a WHERE a.prospect_id = p.id) l
        CROSS JOIN LATERAL (SELECT count(*) AS total, count(*) FILTER (WHERE g.kind NOT IN ('won','lost')) AS live, coalesce(bool_or(g.key = 'proposal'), false) AS proposal FROM opportunities x JOIN pipeline_stages g ON g.id = x.stage_id WHERE x.prospect_id = p.id) o`,
      where, orderBy: 'p.score DESC NULLS LAST, p.id', ...q,
    }));
  }
}

const PAGE = {
  fr: ['Ne plus recevoir nos emails', 'Confirmer', 'C’est noté. Vous ne recevrez plus nos emails.'], ar: ['إيقاف استلام رسائلنا', 'تأكيد', 'تم التسجيل. لن تصلك رسائلنا بعد الآن.'], en: ['Stop receiving our emails', 'Confirm', 'Done. You will no longer receive our emails.'],
};
/** Page publique. Le GET ne désinscrit pas : les antivirus ouvrent les liens des emails. */
@ApiTags('Désinscription') @Controller('unsubscribe')
export class UnsubscribeController {
  constructor(private readonly db: Db) {}

  @Get(':token') @Public()
  async show(@Param('token') token: string, @Res() res: Response) {
    const { m } = await this.load(token);
    this.page(res, m.language, `<form method="post"><button>${PAGE[m.language as 'fr'][1]}</button></form>`);
  }

  @Post(':token') @HttpCode(200) @Public()
  async confirm(@Param('token') token: string, @Res() res: Response) {
    const { tenantId, messageId, m } = await this.load(token);
    await this.db.tenant(tenantId, async (tx) => {
      // L'adresse réellement utilisée, même si la fiche a changé depuis.
      await tx.many("INSERT INTO email_optouts (tenant_id, email, source) VALUES ($1, lower($2), 'recipient') ON CONFLICT (tenant_id, email) DO UPDATE SET source = 'recipient'", [tenantId, m.address]);
      await audit(tx, { tenantId, userId: null, requestId: 'unsubscribe' }, 'contact.unsubscribe', 'message', messageId);
    });
    this.page(res, m.language, `<p>${PAGE[m.language as 'fr'][2]}</p>`);
  }

  private async load(token: string) {
    const t = found(readUnsubscribeToken(token));
    const m = found(await this.db.tenant(t.tenantId, (tx) => tx.one(
      "SELECT m.language, a.snapshot->'to'->>'address' AS address FROM messages m JOIN approvals a ON a.message_id = m.id WHERE m.id = $1 AND a.decided_at IS NOT NULL ORDER BY a.decided_at DESC LIMIT 1", [t.messageId])));
    found(m.address); // vide si le lead a été effacé depuis
    return { ...t, m };
  }
  private page(res: Response, lang: string, content: string) {
    res.type('html').set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').send(
      `<!doctype html><html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${PAGE[lang as 'fr'][0]}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1 style="font-size:1.4rem">${PAGE[lang as 'fr'][0]}</h1>${content}</body></html>`);
  }
}
