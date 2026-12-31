import { ConflictException, Controller, Delete, Get, HttpCode, Patch, Post, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { audit, Auth, CurrentAuth, DocBody, found, Id, optionalText, Require, ZBody } from '../common/http.js';
import { Db, type Tx } from '../database/db.js';
import { CHANNELS } from '../leads/leads.js';
import { enroll, type Skip, stopSequence, unknownVariables } from '../leads/sequences.js';
import { visible } from './crm.controller.js';

const template = (max: number) => z.string().trim().max(max).default('').refine((s) => !unknownVariables(s).length, 'Champ inconnu. Champs possibles : {{nom}}, {{entreprise}}, {{responsable}}');
const step = z.strictObject({
  delayDays: z.number().int().min(0).max(180), mode: z.enum(['template', 'ai']),
  subject: template(200).refine((s) => !/[\r\n]/.test(s), 'Une seule ligne'), body: template(10_000), instructions: optionalText(2000).default(null),
}).refine((s) => s.mode === 'ai' || (!!s.subject && !!s.body), { path: ['body'], message: 'Objet et texte obligatoires' });
const fields = z.strictObject({
  name: z.string().trim().min(2).max(120), language: z.enum(['fr', 'ar', 'en']), autoOn: z.enum(['new', 'no_answer']).nullable().default(null),
  channels: z.array(z.enum(CHANNELS)).max(CHANNELS.length).default([]), minPoints: z.number().int().min(-1000).max(1000).nullable().default(null),
  steps: z.array(step).min(1).max(8).refine((l) => l.slice(1).every((s) => s.delayDays >= 1), 'Au moins un jour entre deux emails'),
});
const active = z.strictObject({ isActive: z.boolean() });
const enrollBody = z.strictObject({ leadIds: z.array(z.uuid()).min(1).max(100) });

@ApiTags('Relances des leads') @ApiBearerAuth() @Controller()
export class LeadSequencesController {
  constructor(private readonly db: Db) {}

  /** Résultats compris : emails partis et réponses, au total et par étape. */
  @Get('lead-sequences') @Require('crm:read')
  list(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      emailReady: !!await tx.one('SELECT 1 AS x FROM email_settings WHERE host IS NOT NULL AND from_email IS NOT NULL AND signature IS NOT NULL'),
      items: await tx.many(`SELECT s.*, n.*, (SELECT coalesce(jsonb_agg(jsonb_build_object('sent', x.sent, 'replied', x.replied) ORDER BY g), '[]') FROM generate_series(0, jsonb_array_length(s.steps) - 1) g
            CROSS JOIN LATERAL (SELECT count(*) AS sent, count(*) FILTER (WHERE e.stop_reason = 'replied' AND NOT EXISTS (SELECT 1 FROM messages z WHERE z.enrollment_id = e.id AND z.status = 'sent' AND z.step > m.step)) AS replied
              FROM messages m JOIN lead_enrollments e ON e.id = m.enrollment_id WHERE e.sequence_id = s.id AND m.step = g AND m.status = 'sent') x) AS step_results
          FROM lead_sequences s CROSS JOIN LATERAL (SELECT count(*)::int AS started, count(*) FILTER (WHERE e.status = 'active')::int AS running, count(*) FILTER (WHERE e.stop_reason = 'replied')::int AS replied,
            count(*) FILTER (WHERE e.stop_reason = 'opted_out')::int AS opted_out, count(*) FILTER (WHERE l.status = 'converted')::int AS converted FROM lead_enrollments e JOIN leads l ON l.id = e.lead_id WHERE e.sequence_id = s.id) n
          ORDER BY s.created_at DESC, s.id`),
    }));
  }

  @Post('lead-sequences') @Require('leads:manage') @DocBody(fields)
  create(@CurrentAuth() auth: Auth, @ZBody(fields) b: z.infer<typeof fields>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = await tx.one('INSERT INTO lead_sequences (tenant_id, name, language, steps, auto_on, channels, min_points, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [auth.tenantId, b.name, b.language, JSON.stringify(b.steps), b.autoOn, b.channels, b.minPoints, auth.userId]);
      await audit(tx, auth, 'lead_sequence.create', 'lead_sequence', s.id, b);
      return s;
    });
  }

  /** Les emails déjà préparés ne changent pas ; les étapes suivantes suivent la nouvelle version. */
  @Patch('lead-sequences/:id') @Require('leads:manage') @DocBody(fields)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(fields) b: z.infer<typeof fields>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = found(await tx.one(`UPDATE lead_sequences SET name = $2, language = $3, steps = $4, auto_since = CASE WHEN $5::text IS NOT NULL AND auto_on IS DISTINCT FROM $5::text THEN now() ELSE auto_since END, auto_on = $5::text, channels = $6, min_points = $7, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, b.name, b.language, JSON.stringify(b.steps), b.autoOn, b.channels, b.minPoints]));
      await audit(tx, auth, 'lead_sequence.update', 'lead_sequence', id, b);
      return s;
    });
  }

  /** En pause, une séquence ne prépare plus rien. À la reprise, les leads arrivés entre-temps ne démarrent pas seuls. */
  @Post('lead-sequences/:id/active') @HttpCode(200) @Require('leads:manage') @DocBody(active)
  activate(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(active) b: z.infer<typeof active>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = found(await tx.one('UPDATE lead_sequences SET auto_since = CASE WHEN $2 AND NOT is_active THEN now() ELSE auto_since END, is_active = $2, updated_at = now() WHERE id = $1 RETURNING *', [id, b.isActive]));
      await audit(tx, auth, 'lead_sequence.active', 'lead_sequence', id, b);
      return s;
    });
  }

  @Delete('lead-sequences/:id') @HttpCode(204) @Require('leads:manage')
  remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = found(await tx.one('SELECT name FROM lead_sequences WHERE id = $1 FOR UPDATE', [id]));
      if (await tx.one('SELECT 1 AS x FROM lead_enrollments WHERE sequence_id = $1 LIMIT 1', [id])) throw new ConflictException({ code: 'sequence_used', message: 'Cette séquence a déjà servi : mettez-la en pause pour garder ses résultats' });
      await tx.many('DELETE FROM lead_sequences WHERE id = $1', [id]);
      await audit(tx, auth, 'lead_sequence.delete', 'lead_sequence', id, { name: s.name });
    });
  }

  @Post('lead-sequences/:id/enroll') @HttpCode(200) @Require('crm:write') @DocBody(enrollBody)
  enroll(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(enrollBody) b: z.infer<typeof enrollBody>) {
    return this.db.tenant(auth.tenantId, async (tx: Tx) => {
      const s = found(await tx.one('SELECT * FROM lead_sequences WHERE id = $1', [id]));
      if (!s.isActive) throw new UnprocessableEntityException({ code: 'sequence_paused', message: 'Cette séquence est en pause' });
      const started: string[] = [], skipped: { leadId: string; reason: Skip }[] = [];
      for (const leadId of [...new Set(b.leadIds)].sort()) {
        const reason = await enroll(tx, auth.tenantId, await visible(tx, auth, 'leads', leadId, true), s, auth.userId);
        if (reason) skipped.push({ leadId, reason }); else started.push(leadId);
      }
      await audit(tx, auth, 'lead_sequence.enroll', 'lead_sequence', id, { started, skipped });
      return { started, skipped };
    });
  }

  @Post('leads/:id/stop-sequence') @HttpCode(200) @Require('crm:write')
  stop(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'leads', id, true);
      if (!await stopSequence(tx, auth.tenantId, id, 'person', auth.userId)) throw new ConflictException('Aucune relance en cours pour ce lead');
      return { stopped: true };
    });
  }
}
