import { Body, ConflictException, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, Id, like, optionalText, pageQuery, paginate, patch, Public, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { normalizePhone } from '../common/normalize.js';
import { Db, type Tx } from '../database/db.js';
import { addEvent, CHANNELS, receiveLead, rescore, SIGNALS, signalsOf, type Points } from '../leads/leads.js';
import { cancelMessages, stopSequence } from '../leads/sequences.js';
import { emailField } from './auth.controller.js';
import { insertCompany, insertContact } from './companies.controller.js';
import { assignee, scope, visible } from './crm.controller.js';

const MAX_IMPORT = 500, FORM_DAILY = 500;
const channel = z.enum(CHANNELS);
const phone = z.string().trim().transform(normalizePhone).pipe(z.string().regex(/^\+?\d{6,15}$/, 'Numéro invalide'));
const leadFields = z.strictObject({
  fullName: z.string().trim().min(2).max(200), companyName: optionalText(255), jobTitle: optionalText(200), email: emailField.nullable().optional(), phone: phone.nullable().optional(),
  countryCode: z.string().length(2).nullable().optional(), message: optionalText(5000),
});
const reachable = (l: { email?: string | null; phone?: string | null }) => !!(l.email || l.phone);
const leadCreate = leadFields.extend({ channel, assignedTo: z.uuid().nullable().optional() }).refine(reachable, { path: ['email'], message: 'Indiquez un email ou un téléphone' });
const leadPatch = leadFields.partial().extend({ channel: channel.optional(), assignedTo: z.uuid().nullable().optional(), checks: z.array(z.string().max(40)).max(20).optional() });
const importBody = z.strictObject({ channel, rows: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_IMPORT) });
const leadQuery = pageQuery.extend({ status: z.enum(['open', 'new', 'contacted', 'converted', 'disqualified']).optional(), channel: channel.optional(), assignedTo: z.union([z.uuid(), z.literal('none')]).optional() });
const eventBody = z.strictObject({ type: z.enum(['note', 'call', 'meeting', 'no_answer', 'not_interested', 'replied']), content: optionalText(5000) }).refine((e) => e.type !== 'note' || !!e.content, { path: ['content'], message: 'Écrivez la note' });
const convertBody = z.strictObject({ companyId: z.uuid().optional(), companyName: z.string().trim().min(2).max(255).optional(), confirmDuplicate: z.boolean().default(false), opportunityTitle: z.string().trim().min(2).max(255).nullable().optional() })
  .refine((b) => !!b.companyId || !!b.companyName, { path: ['companyName'], message: "Indiquez l'entreprise" });
const disqualifyBody = z.strictObject({ reason: z.string().trim().min(2).max(500) });
const settingsBody = z.strictObject({
  points: z.strictObject(Object.fromEntries(SIGNALS.map((s) => [s, z.number().int().min(-100).max(100)])) as Record<(typeof SIGNALS)[number], z.ZodNumber>),
  checklist: z.array(z.strictObject({ key: z.string().regex(/^[a-z0-9_]{1,40}$/), label: optionalText(200), required: z.boolean() })).max(15).refine((l) => new Set(l.map((x) => x.key)).size === l.length, 'Étape en double'),
  responseHours: z.number().int().min(1).max(720),
});
const formBody = z.strictObject({ name: z.string().trim().min(2).max(120), channel: channel.default('website'), language: z.enum(['fr', 'ar', 'en']), title: z.string().trim().min(2).max(200), intro: optionalText(2000), consentText: z.string().trim().min(10).max(500) });
const formPatch = formBody.partial().extend({ isActive: z.boolean().optional() });
const ruleBody = z.strictObject({ name: z.string().trim().min(2).max(120), channels: z.array(channel).max(CHANNELS.length).default([]), countries: z.array(z.string().length(2)).max(30).default([]), assignees: z.array(z.uuid()).min(1).max(20) });
const rulePatch = ruleBody.partial().extend({ isActive: z.boolean().optional(), position: z.number().int().min(0).max(1000).optional() });
const statsQuery = z.object({ days: z.coerce.number().int().min(1).max(730).default(90) });

const LIST = 'l.*, u.full_name AS assigned_name';
async function openLead(tx: Tx, auth: Auth, id: string) {
  const l = await visible(tx, auth, 'leads', id, true);
  if (['converted', 'disqualified'].includes(l.status)) throw new ConflictException('Ce lead est déjà clos');
  return l;
}

@ApiTags('Leads') @ApiBearerAuth() @Controller('leads')
export class LeadsController {
  constructor(private readonly db: Db) {}

  @Get() @Require('crm:read') @DocQuery(leadQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(leadQuery) q: z.infer<typeof leadQuery>) {
    const where = scope(new Where(), auth, 'l.assigned_to');
    if (q.status === 'open') where.add("l.status IN ('new','contacted')"); else if (q.status) where.add('l.status = ?', q.status);
    if (q.channel) where.add('l.channel = ?', q.channel);
    if (q.assignedTo === 'none') where.add('l.assigned_to IS NULL'); else if (q.assignedTo) where.add('l.assigned_to = ?', q.assignedTo);
    if (q.q) where.add('(l.full_name ILIKE ? OR l.company_name ILIKE ? OR l.email ILIKE ? OR l.phone ILIKE ?)', like(q.q), like(q.q), like(q.q), like(q.q));
    return this.db.tenant(auth.tenantId, async (tx) => ({
      responseHours: (await tx.one('SELECT response_hours FROM lead_settings')).responseHours,
      ...await paginate(tx, { select: LIST, from: 'leads l LEFT JOIN users u ON u.id = l.assigned_to', where, orderBy: "l.status IN ('new','contacted') DESC, l.points DESC, l.created_at DESC, l.id", page: q.page, pageSize: q.pageSize }),
    }));
  }

  /** Par canal, par commercial et par formulaire, sur les leads reçus pendant la période. */
  @Get('stats') @Require('crm:read') @DocQuery(statsQuery)
  stats(@CurrentAuth() auth: Auth, @ZQuery(statsQuery) q: z.infer<typeof statsQuery>) {
    const w = scope(new Where().add('l.created_at > now() - make_interval(days => ?::int)', q.days), auth, 'l.assigned_to');
    const measures = `count(*)::int AS total, count(*) FILTER (WHERE l.first_response_at IS NOT NULL)::int AS answered, count(*) FILTER (WHERE l.status = 'converted')::int AS converted, count(*) FILTER (WHERE l.status = 'disqualified')::int AS disqualified,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id AND s.kind = 'won' WHERE o.prospect_id = l.prospect_id AND o.created_at >= l.created_at))::int AS won,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM l.first_response_at - l.created_at) / 3600))::numeric, 1) AS median_hours`;
    return this.db.tenant(auth.tenantId, async (tx) => ({
      total: await tx.one(`SELECT ${measures} FROM leads l ${w.sql}`, w.params),
      byChannel: await tx.many(`SELECT l.channel, ${measures} FROM leads l ${w.sql} GROUP BY 1 ORDER BY 2 DESC, 1`, w.params),
      byOwner: await tx.many(`SELECT u.full_name AS owner, ${measures} FROM leads l LEFT JOIN users u ON u.id = l.assigned_to ${w.sql} GROUP BY l.assigned_to, u.full_name ORDER BY 2 DESC, 1`, w.params),
      forms: auth.permissions.has('crm:read_all') ? await tx.many('SELECT id, name, views, submissions FROM lead_forms ORDER BY submissions DESC, name') : [],
    }));
  }

  @Get('settings') @Require('crm:read')
  settings(@CurrentAuth() auth: Auth) { return this.db.tenant(auth.tenantId, (tx) => tx.one('SELECT points, checklist, response_hours FROM lead_settings')); }

  @Put('settings') @Require('leads:manage') @DocBody(settingsBody)
  saveSettings(@CurrentAuth() auth: Auth, @ZBody(settingsBody) b: z.infer<typeof settingsBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = await tx.one('SELECT points FROM lead_settings FOR UPDATE');
      await tx.many('UPDATE lead_settings SET points = $1, checklist = $2, response_hours = $3, updated_at = now()', [JSON.stringify(b.points), JSON.stringify(b.checklist.map((c) => ({ ...c, label: c.label ?? null }))), b.responseHours]);
      if (SIGNALS.some((s) => (old.points as Points)[s] !== b.points[s])) for (const l of await tx.many("SELECT id FROM leads WHERE status IN ('new','contacted')")) await rescore(tx, l.id);
      await audit(tx, auth, 'leads.settings', 'lead_settings', null, b);
      return { saved: true };
    });
  }

  @Post() @Require('crm:write') @DocBody(leadCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(leadCreate) b: z.infer<typeof leadCreate>) {
    // Un commercial garde ce qu'il saisit ; un responsable laisse agir les règles s'il ne choisit personne.
    const assignedTo = b.assignedTo === undefined && auth.permissions.has('crm:assign') ? undefined : assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      const r = await receiveLead(tx, auth.tenantId, { ...b, assignedTo }, auth.userId);
      await audit(tx, auth, 'lead.create', 'lead', r.id, { channel: b.channel, merged: r.merged });
      return r;
    });
  }

  /** Import d'un fichier (salon, partenaire). Chaque ligne est vérifiée ; les lignes refusées sont rendues avec leur motif. */
  @Post('import') @HttpCode(200) @Require('crm:write') @DocBody(importBody) @Throttle({ default: { limit: 10, ttl: 60_000 } })
  import(@CurrentAuth() auth: Auth, @ZBody(importBody) b: z.infer<typeof importBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const countries = new Set((await tx.many('SELECT code FROM countries')).map((c) => c.code));
      const result = { created: 0, merged: 0, rejected: [] as { row: number; message: string }[] };
      const assignedTo = auth.permissions.has('crm:assign') ? undefined : auth.userId;
      for (const [i, raw] of b.rows.entries()) {
        const r = leadFields.refine(reachable, { path: ['email'], message: 'email ou téléphone absent' }).safeParse(raw);
        if (!r.success) { result.rejected.push({ row: i + 1, message: r.error.issues.map((x) => `${x.path.join('.')} : ${x.message}`).join(' ; ').slice(0, 300) }); continue; }
        const lead = { ...r.data, countryCode: r.data.countryCode && countries.has(r.data.countryCode) ? r.data.countryCode : null };
        (await receiveLead(tx, auth.tenantId, { ...lead, channel: b.channel, assignedTo }, auth.userId, true)).merged ? result.merged++ : result.created++;
      }
      await audit(tx, auth, 'lead.import', 'lead', null, { channel: b.channel, created: result.created, merged: result.merged, rejected: result.rejected.length });
      return result;
    });
  }

  @Get(':id') @Require('crm:read')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const l = await visible(tx, auth, 'leads', id);
      const s = await tx.one('SELECT checklist, response_hours FROM lead_settings');
      return {
        ...l, ...s, assignedName: (await tx.one('SELECT full_name FROM users WHERE id = $1', [l.assignedTo]))?.fullName ?? null, formName: (await tx.one('SELECT name FROM lead_forms WHERE id = $1', [l.formId]))?.name ?? null,
        signals: (await signalsOf(tx, l)).signals,
        optedOut: !!(l.email && await tx.one('SELECT 1 AS x FROM email_optouts WHERE email = lower($1)', [l.email])),
        sequence: await tx.one(`SELECT e.status, e.step, e.next_at, e.stop_reason, s.name, s.is_active, jsonb_array_length(s.steps) AS steps, (SELECT m.id FROM messages m WHERE m.enrollment_id = e.id AND m.step = e.step) AS message_id
          FROM lead_enrollments e JOIN lead_sequences s ON s.id = e.sequence_id WHERE e.lead_id = $1 ORDER BY e.started_at DESC LIMIT 1`, [id]) ?? null,
        events: await tx.many('SELECT e.id::text, e.type, e.content, e.created_at, u.full_name AS user_name FROM lead_events e LEFT JOIN users u ON u.id = e.created_by WHERE e.lead_id = $1 ORDER BY e.id DESC', [id]),
      };
    });
  }

  @Patch(':id') @Require('crm:write') @DocBody(leadPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(leadPatch) b: z.infer<typeof leadPatch>) {
    if (b.assignedTo !== undefined) assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = await openLead(tx, auth, id);
      if (!reachable({ email: b.email === undefined ? old.email : b.email, phone: b.phone === undefined ? old.phone : b.phone })) throw new UnprocessableEntityException('Indiquez un email ou un téléphone');
      await patch(tx, 'leads', id, b);
      if (b.assignedTo !== undefined && b.assignedTo !== old.assignedTo) await addEvent(tx, auth.tenantId, id, 'assigned', auth.userId, b.assignedTo && (await tx.one('SELECT full_name FROM users WHERE id = $1', [b.assignedTo]))?.fullName);
      await rescore(tx, id);
      await audit(tx, auth, 'lead.update', 'lead', id, { fields: Object.keys(b) }); // pas de coordonnées dans le journal
      return tx.one('SELECT * FROM leads WHERE id = $1', [id]);
    });
  }

  @Post(':id/events') @Require('crm:write') @DocBody(eventBody)
  event(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(eventBody) b: z.infer<typeof eventBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await openLead(tx, auth, id);
      await addEvent(tx, auth.tenantId, id, b.type, auth.userId, b.content);
      if (b.type !== 'note') await tx.many("UPDATE leads SET first_response_at = coalesce(first_response_at, now()), status = 'contacted' WHERE id = $1", [id]);
      if (['call', 'meeting', 'replied', 'not_interested'].includes(b.type)) await stopSequence(tx, auth.tenantId, id, b.type, auth.userId);
      await rescore(tx, id);
      return { id };
    });
  }

  /** Crée ou complète l'entreprise, le contact et le prospect, puis au besoin l'opportunité. */
  @Post(':id/convert') @HttpCode(200) @Require('companies:write') @DocBody(convertBody)
  convert(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(convertBody) b: z.infer<typeof convertBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const l = await openLead(tx, auth, id);
      const { checklist } = await tx.one('SELECT checklist FROM lead_settings');
      const todo = checklist.filter((c: any) => c.required && !l.checks.includes(c.key)).map((c: any) => c.key);
      if (todo.length) throw new UnprocessableEntityException({ code: 'checklist_incomplete', message: 'Terminez les étapes obligatoires avant de convertir', details: { todo } });
      const companyId = b.companyId ? found(await tx.one('SELECT id FROM companies WHERE id = $1', [b.companyId])).id
        : (await insertCompany(tx, auth, { name: b.companyName!, countryCode: l.countryCode }, b.confirmDuplicate)).id;
      const known = l.email && await tx.one('SELECT id FROM contacts WHERE company_id = $1 AND lower(email) = lower($2)', [companyId, l.email]);
      const contactId = known ? known.id : (await insertContact(tx, auth, { companyId, fullName: l.fullName, jobTitle: l.jobTitle, email: l.email, phone: l.phone })).id;
      const owner = l.assignedTo ?? auth.userId;
      const existing = await tx.one('SELECT id, needs FROM prospects WHERE company_id = $1 FOR UPDATE', [companyId]);
      const prospectId = existing?.id ?? (await tx.one("INSERT INTO prospects (tenant_id, company_id, status, needs, assigned_to) VALUES ($1,$2,'qualified',$3,$4) RETURNING id", [auth.tenantId, companyId, l.message, owner])).id;
      const notes = (await tx.many("SELECT type, content, created_at FROM lead_events WHERE lead_id = $1 AND type IN ('resubmitted','note','call','meeting','no_answer','email','replied') ORDER BY id", [id]));
      const history = [l.message, ...notes.map((n) => `${n.createdAt.toISOString().slice(0, 10)} (${n.type}) ${n.content ?? ''}`.trim())].filter(Boolean).join('\n');
      if (history) await tx.many("INSERT INTO activities (tenant_id, prospect_id, type, content, created_by) VALUES ($1,$2,'note',$3,$4)", [auth.tenantId, prospectId, `Lead ${l.fullName}\n${history}`.slice(0, 10_000), auth.userId]);
      let opportunityId: string | null = null;
      if (b.opportunityTitle) opportunityId = (await tx.one(
        `INSERT INTO opportunities (tenant_id, prospect_id, title, stage_id, probability, assigned_to) SELECT $1,$2,$3,id,probability,$4 FROM pipeline_stages WHERE kind = 'open' ORDER BY (key = 'qualified') DESC, position LIMIT 1 RETURNING id`,
        [auth.tenantId, prospectId, b.opportunityTitle, owner])).id;
      await stopSequence(tx, auth.tenantId, id, 'converted', auth.userId);
      await cancelMessages(tx, id);
      await tx.many("UPDATE leads SET status = 'converted', prospect_id = $2, closed_at = now(), updated_at = now() WHERE id = $1", [id, prospectId]);
      await addEvent(tx, auth.tenantId, id, 'converted', auth.userId);
      await audit(tx, auth, 'lead.convert', 'lead', id, { companyId, contactId, prospectId, opportunityId, existingProspect: !!existing });
      return { id, companyId, contactId, prospectId, opportunityId };
    });
  }

  @Post(':id/disqualify') @HttpCode(200) @Require('crm:write') @DocBody(disqualifyBody)
  disqualify(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(disqualifyBody) b: z.infer<typeof disqualifyBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await openLead(tx, auth, id);
      await stopSequence(tx, auth.tenantId, id, 'disqualified', auth.userId);
      await cancelMessages(tx, id);
      await tx.many("UPDATE leads SET status = 'disqualified', disqualify_reason = $2, closed_at = now(), updated_at = now() WHERE id = $1", [id, b.reason]);
      await addEvent(tx, auth.tenantId, id, 'disqualified', auth.userId, b.reason);
      await audit(tx, auth, 'lead.disqualify', 'lead', id, { reason: b.reason });
      return { id, status: 'disqualified' };
    });
  }

  @Post(':id/reopen') @HttpCode(200) @Require('crm:write')
  reopen(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const l = await visible(tx, auth, 'leads', id, true);
      if (l.status !== 'disqualified') throw new ConflictException('Seul un lead écarté peut être rouvert');
      const status = l.firstResponseAt ? 'contacted' : 'new';
      await tx.many('UPDATE leads SET status = $2, disqualify_reason = NULL, closed_at = NULL, updated_at = now() WHERE id = $1', [id, status]);
      await addEvent(tx, auth.tenantId, id, 'reopened', auth.userId);
      await audit(tx, auth, 'lead.reopen', 'lead', id);
      return { id, status };
    });
  }

  /** Droit à l'effacement : la fiche et son historique disparaissent. Ce qui a été converti vit dans le CRM. */
  @Delete(':id') @HttpCode(204) @Require('leads:manage')
  remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      found(await tx.one('SELECT id FROM leads WHERE id = $1 FOR UPDATE', [id]));
      await cancelMessages(tx, id);
      if (await tx.one("SELECT 1 AS x FROM messages WHERE lead_id = $1 AND status = 'sending'", [id])) throw new ConflictException('Un email est en cours d’envoi à ce lead : réessayez dans un instant');
      // Les approbations ne s'effacent pas : on garde qui a approuvé et l'empreinte, sans aucune donnée de la personne.
      await tx.many("UPDATE approvals SET snapshot = '{}', note = NULL WHERE message_id IN (SELECT id FROM messages WHERE lead_id = $1)", [id]);
      await tx.many('DELETE FROM email_replies WHERE message_id IN (SELECT id FROM messages WHERE lead_id = $1)', [id]);
      await tx.many("UPDATE messages SET subject = '', body = '', instructions = NULL, rationale = NULL, facts = '[]', used_facts = '{}', error_detail = NULL, updated_at = now() WHERE lead_id = $1", [id]);
      await tx.many("DELETE FROM notifications WHERE data->>'messageId' IN (SELECT id::text FROM messages WHERE lead_id = $1)", [id]);
      await tx.one('DELETE FROM leads WHERE id = $1 RETURNING id', [id]);
      await tx.many("DELETE FROM notifications WHERE data->>'leadId' = $1", [id]);
      await audit(tx, auth, 'lead.delete', 'lead', id);
    });
  }
}

@ApiTags('Leads') @ApiBearerAuth() @Controller('lead-forms')
export class LeadFormsController {
  constructor(private readonly db: Db) {}
  @Get() @Require('leads:manage')
  list(@CurrentAuth() auth: Auth) { return this.db.tenant(auth.tenantId, (tx) => tx.many("SELECT *, tenant_id || '.' || id AS key FROM lead_forms ORDER BY created_at DESC, id")); }

  @Post() @Require('leads:manage') @DocBody(formBody)
  create(@CurrentAuth() auth: Auth, @ZBody(formBody) b: z.infer<typeof formBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const f = await tx.one('INSERT INTO lead_forms (tenant_id, name, channel, language, title, intro, consent_text) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', [auth.tenantId, b.name, b.channel, b.language, b.title, b.intro, b.consentText]);
      await audit(tx, auth, 'lead_form.create', 'lead_form', f.id, b);
      return { ...f, key: `${auth.tenantId}.${f.id}` };
    });
  }
  @Patch(':id') @Require('leads:manage') @DocBody(formPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(formPatch) b: z.infer<typeof formPatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const f = found(await patch(tx, 'lead_forms', id, b));
      await audit(tx, auth, 'lead_form.update', 'lead_form', id, b);
      return f;
    });
  }
}

@ApiTags('Leads') @ApiBearerAuth() @Controller('lead-rules')
export class LeadRulesController {
  constructor(private readonly db: Db) {}
  private async people(tx: Tx, ids?: string[]) {
    if (ids && (await tx.one('SELECT count(*)::int AS n FROM users WHERE is_active AND id = ANY($1::uuid[])', [ids])).n !== new Set(ids).size) throw new UnprocessableEntityException('Responsable inconnu ou désactivé');
  }
  @Get() @Require('leads:manage')
  list(@CurrentAuth() auth: Auth) { return this.db.tenant(auth.tenantId, (tx) => tx.many('SELECT * FROM lead_rules ORDER BY position, created_at, id')); }

  @Post() @Require('leads:manage') @DocBody(ruleBody)
  create(@CurrentAuth() auth: Auth, @ZBody(ruleBody) b: z.infer<typeof ruleBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.people(tx, b.assignees);
      const r = await tx.one('INSERT INTO lead_rules (tenant_id, name, position, channels, countries, assignees) VALUES ($1,$2,(SELECT coalesce(max(position), 0) + 1 FROM lead_rules),$3,$4,$5) RETURNING *', [auth.tenantId, b.name, b.channels, b.countries, b.assignees]);
      await audit(tx, auth, 'lead_rule.create', 'lead_rule', r.id, b);
      return r;
    });
  }
  @Patch(':id') @Require('leads:manage') @DocBody(rulePatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(rulePatch) b: z.infer<typeof rulePatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.people(tx, b.assignees);
      const r = found(await patch(tx, 'lead_rules', id, b));
      await audit(tx, auth, 'lead_rule.update', 'lead_rule', id, b);
      return r;
    });
  }
  @Delete(':id') @HttpCode(204) @Require('leads:manage')
  remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const r = found(await tx.one('DELETE FROM lead_rules WHERE id = $1 RETURNING name', [id]));
      await audit(tx, auth, 'lead_rule.delete', 'lead_rule', id, { name: r.name });
    });
  }
}

const TEXT = {
  fr: { name: 'Nom et prénom', company: 'Entreprise', job: 'Fonction', email: 'Email', phone: 'Téléphone', message: 'Votre besoin', send: 'Envoyer', thanks: 'Merci. Votre message est bien arrivé.', invalid: 'Vérifiez votre nom, votre email ou téléphone, et cochez la case d’accord.', closed: 'Ce formulaire ne reçoit plus de messages.', one: 'Indiquez au moins un email ou un téléphone.' },
  ar: { name: 'الاسم واللقب', company: 'المؤسسة', job: 'الوظيفة', email: 'البريد الإلكتروني', phone: 'الهاتف', message: 'حاجتكم', send: 'إرسال', thanks: 'شكرًا. وصلتنا رسالتكم.', invalid: 'يرجى التحقق من الاسم ومن البريد أو الهاتف، وتأكيد الموافقة.', closed: 'هذا النموذج لا يستقبل الرسائل حاليًا.', one: 'اذكروا بريدًا إلكترونيًا أو رقم هاتف على الأقل.' },
  en: { name: 'Full name', company: 'Company', job: 'Job title', email: 'Email', phone: 'Phone', message: 'What do you need?', send: 'Send', thanks: 'Thank you. We received your message.', invalid: 'Check your name, your email or phone, and tick the consent box.', closed: 'This form no longer accepts messages.', one: 'Give at least an email or a phone number.' },
};
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const UTM = ['utm_source', 'utm_medium', 'utm_campaign'] as const;
const blank = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);

/** Formulaire public, à partager par lien. */
@ApiTags('Formulaire public') @Controller('forms')
export class PublicFormController {
  constructor(private readonly db: Db) {}

  @Get(':key') @Public()
  async show(@Param('key') key: string, @Query() query: Record<string, unknown>, @Res() res: Response) {
    const { tenantId, form } = await this.load(key);
    if (form.isActive) await this.db.tenant(tenantId, (tx) => tx.many('UPDATE lead_forms SET views = views + 1 WHERE id = $1', [form.id]));
    this.page(res, form, form.isActive ? 200 : 410, form.isActive ? this.fields(form, query) : `<p>${TEXT[form.language as 'fr'].closed}</p>`);
  }

  @Post(':key') @HttpCode(200) @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async submit(@Param('key') key: string, @Body() raw: Record<string, unknown>, @Res() res: Response) {
    const { tenantId, form } = await this.load(key), t = TEXT[form.language as 'fr'], body = raw ?? {};
    if (!form.isActive) return this.page(res, form, 410, `<p>${t.closed}</p>`);
    const thanks = () => this.page(res, form, 200, `<p role="status">${t.thanks}</p>`);
    if (blank(body.website)) return thanks(); // champ invisible : rempli par un robot
    const parsed = leadFields.omit({ countryCode: true }).refine(reachable).safeParse(Object.fromEntries(['fullName', 'companyName', 'jobTitle', 'email', 'phone', 'message'].map((k) => [k, blank(body[k])])));
    if (!parsed.success || !body.consent) return this.page(res, form, 422, `<p role="alert">${t.invalid}</p>${this.fields(form, body)}`);
    const campaign = Object.fromEntries(UTM.flatMap((k) => (blank(body[k]) ? [[k, String(body[k]).slice(0, 200)]] : [])));
    const full = await this.db.tenant(tenantId, async (tx) => {
      // Verrou de la ligne : le plafond quotidien tient aussi sous un afflux.
      await tx.many('SELECT 1 FROM lead_forms WHERE id = $1 FOR UPDATE', [form.id]);
      if ((await tx.one("SELECT count(*)::int AS n FROM leads WHERE form_id = $1 AND created_at > now() - interval '1 day'", [form.id])).n >= FORM_DAILY) return true;
      await tx.many('UPDATE lead_forms SET submissions = submissions + 1 WHERE id = $1', [form.id]);
      const r = await receiveLead(tx, tenantId, { ...parsed.data, channel: form.channel, formId: form.id, campaign, consentText: form.consentText }, null);
      await audit(tx, { tenantId, userId: null, requestId: 'form' }, 'lead.form_received', 'lead', r.id, { formId: form.id, merged: r.merged });
      return false;
    });
    return full ? this.page(res, form, 429, `<p>${t.closed}</p>`) : thanks();
  }

  private async load(key: string) {
    const [tenantId, id] = z.tuple([z.uuid(), z.uuid()]).safeParse(key.split('.')).data ?? [];
    const form = found(id && await this.db.tenant(tenantId!, (tx) => tx.one("SELECT f.* FROM lead_forms f JOIN tenants t ON t.id = f.tenant_id AND t.status = 'active' WHERE f.id = $1", [id])));
    return { tenantId: tenantId!, form: form as any };
  }
  private fields(form: any, v: Record<string, unknown>) {
    const t = TEXT[form.language as 'fr'];
    const input = (name: string, label: string, attrs: string) => `<label>${label}<input name="${name}" value="${esc(blank(v[name]))}" ${attrs}></label>`;
    return `<form method="post">${input('fullName', `${t.name} *`, 'required minlength="2" maxlength="200" autocomplete="name"')}${input('companyName', t.company, 'maxlength="255" autocomplete="organization"')}${input('jobTitle', t.job, 'maxlength="200" autocomplete="organization-title"')}
      ${input('email', t.email, 'type="email" dir="ltr" maxlength="254" autocomplete="email"')}${input('phone', t.phone, 'type="tel" dir="ltr" maxlength="30" autocomplete="tel"')}<small>${t.one}</small>
      <label>${t.message}<textarea name="message" rows="5" maxlength="5000">${esc(blank(v.message))}</textarea></label>
      <p class="trap" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></p>${UTM.map((k) => (blank(v[k]) ? `<input type="hidden" name="${k}" value="${esc(String(v[k]).slice(0, 200))}">` : '')).join('')}
      <label class="check"><input type="checkbox" name="consent" value="1" required><span>${esc(form.consentText)}</span></label><button>${t.send}</button></form>`;
  }
  private page(res: Response, form: any, status: number, content: string) {
    res.status(status).type('html').set('Cache-Control', 'no-store').send(`<!doctype html><html lang="${form.language}" dir="${form.language === 'ar' ? 'rtl' : 'ltr'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(form.title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.25rem;color:#1c1917}h1{font-size:1.5rem;line-height:1.25}label{display:block;margin-top:1rem;font-weight:500}input,textarea{box-sizing:border-box;width:100%;margin-top:.25rem;padding:.6rem .7rem;border:1px solid #a8a29e;border-radius:6px;font:inherit}small{color:#57534e}.check{display:flex;gap:.6rem;font-weight:400;align-items:flex-start}.check input{width:1.1rem;height:1.1rem;flex:none}button{margin-top:1.25rem;padding:.65rem 1.4rem;border:0;border-radius:6px;background:#0f5c4a;color:#fff;font:inherit;font-weight:500;cursor:pointer}[role=alert]{padding:.6rem .8rem;border-radius:6px;background:#fef2f2;color:#7f1d1d}.trap{position:absolute;left:-9999px;margin:0}</style>
<body><h1>${esc(form.title)}</h1>${form.intro ? `<p style="white-space:pre-line">${esc(form.intro)}</p>` : ''}${content}</body></html>`);
  }
}
