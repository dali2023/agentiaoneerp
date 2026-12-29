import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Res, ServiceUnavailableException, StreamableFile, UnprocessableEntityException, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';
import { LlmError, PageError } from '../ai/errors.js';
import { checkUrl } from '../ai/fetcher.js';
import { resolveLlm } from '../ai/providers.js';
import { JobQueue } from '../ai/queue.js';
import { config } from '../common/config.js';
import { audit, Auth, Authenticated, CurrentAuth, DocBody, DocQuery, found, httpUrl, Id, like, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { Db, type Tx } from '../database/db.js';
import { KINDS } from '../tenders/agents.js';
import { MAX_DOC_BYTES, sniff } from '../tenders/extract.js';
import { failAnalysis, lastOpenDay, releaseRule } from '../tenders/jobs.js';

const MAX_DOCUMENTS = 20, MAX_RULES = 20;
const day = z.iso.date();
const publicUrl = httpUrl.superRefine((v, ctx) => { try { checkUrl(v); } catch (e) { ctx.addIssue(e instanceof PageError && e.code === 'private_address' ? 'Adresse non publique' : 'Adresse invalide'); } });
const tenderBody = z.strictObject({
  title: z.string().trim().min(3).max(500), buyer: optionalText(255), reference: optionalText(120), countryCode: z.string().length(2).nullable().optional(), url: publicUrl.nullable().optional(),
  description: optionalText(4000), publishedOn: day.nullable().optional(), deadlineOn: day.nullable().optional(), deadlineTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Heure attendue : HH:MM').nullable().optional(), assignedTo: z.uuid().nullable().optional(),
});
const tenderPatch = tenderBody.omit({ url: true }).partial();
const STATUSES = ['new', 'go', 'no_go', 'submitted', 'won', 'lost'] as const;
const listQuery = pageQuery.extend({ status: z.enum([...STATUSES, 'followed', 'closed']).optional(), countryCode: z.string().length(2).optional() });
const requirementBody = z.strictObject({ kind: z.enum(KINDS), label: z.string().trim().min(3).max(500), mandatory: z.boolean().default(false) });
const requirementPatch = z.strictObject({ status: z.enum(['unverified', 'met', 'missing', 'not_applicable']).optional(), note: optionalText(1000) });
const decisionBody = z.strictObject({ to: z.enum(STATUSES), reason: optionalText(2000) });
const ruleBody = z.strictObject({
  name: z.string().trim().min(2).max(200), sourceIds: z.array(z.uuid()).min(1).max(20), keywords: z.array(z.string().trim().min(1).max(100)).max(30).default([]), countries: z.array(z.string().length(2)).max(20).default([]),
  frequencyHours: z.union([z.literal(6), z.literal(12), z.literal(24), z.literal(72), z.literal(168)]).default(24),
});
const rulePatch = ruleBody.partial().extend({ isActive: z.boolean().optional() });

/** Étapes possibles. Le dépôt de l'offre se fait hors de l'application : elle n'enregistre que la décision. */
const NEXT: Record<string, string[]> = { new: ['go', 'no_go'], go: ['submitted', 'no_go', 'new'], no_go: ['new'], submitted: ['won', 'lost', 'go'], won: ['submitted'], lost: ['submitted'] };
const LIST = `t.id, t.origin, t.title, t.buyer, t.reference, t.country_code, t.url, t.published_on, t.deadline_on, t.deadline_time, t.status, t.analysis_status, t.score, t.grade, t.score_confidence, t.created_at,
  t.assigned_to, u.full_name AS assigned_name`;
const DOCS = 'id, origin, file_name, url, doc_type, size_bytes, page_count, ocr_pages, truncated, status, error_code, created_at, content IS NOT NULL AS downloadable';

async function readyForAi(tx: Tx) {
  if (!config().redisUrl || !await resolveLlm(tx).catch((e) => { throw new UnprocessableEntityException({ code: (e as LlmError).code, message: 'La clé IA enregistrée est illisible' }); })) throw new ServiceUnavailableException({ code: 'ai_not_configured', message: 'Les agents IA ne sont pas configurés' });
}

@ApiTags("Appels d'offres") @ApiBearerAuth() @Controller('tenders')
export class TendersController {
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  @Get() @Require('tenders:read') @DocQuery(listQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(listQuery) q: z.infer<typeof listQuery>) {
    const where = new Where();
    if (q.status === 'followed') where.add("t.status IN ('go','submitted')");
    else if (q.status === 'closed') where.add("t.status IN ('no_go','won','lost')");
    else if (q.status) where.add('t.status = ?', q.status);
    if (q.countryCode) where.add('t.country_code = ?', q.countryCode);
    if (q.q) where.add('(t.title ILIKE ? OR t.buyer ILIKE ? OR t.reference ILIKE ?)', like(q.q), like(q.q), like(q.q));
    // D'abord les échéances à venir, de la plus proche à la plus lointaine, puis les dates inconnues, puis les passées.
    const today = `'${lastOpenDay()}'::date`;
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, { select: LIST, from: 'tenders t LEFT JOIN users u ON u.id = t.assigned_to', where,
      orderBy: `CASE WHEN t.deadline_on >= ${today} THEN 0 WHEN t.deadline_on IS NULL THEN 1 ELSE 2 END, CASE WHEN t.deadline_on >= ${today} THEN t.deadline_on END, t.deadline_on DESC, t.created_at DESC, t.id`, page: q.page, pageSize: q.pageSize }));
  }

  @Post() @Require('tenders:write') @DocBody(tenderBody)
  create(@CurrentAuth() auth: Auth, @ZBody(tenderBody) b: z.infer<typeof tenderBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const t = await tx.one(
        `INSERT INTO tenders (tenant_id, origin, title, buyer, reference, country_code, url, description, published_on, deadline_on, deadline_time, assigned_to, created_by)
         VALUES ($1,'manual',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [auth.tenantId, b.title, b.buyer, b.reference, b.countryCode, b.url && checkUrl(b.url).href, b.description, b.publishedOn, b.deadlineOn, b.deadlineTime, b.assignedTo ?? auth.userId, auth.userId]);
      await audit(tx, auth, 'tender.create', 'tender', t.id, { title: b.title });
      return t;
    });
  }

  @Get(':id') @Require('tenders:read')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      ...found(await tx.one('SELECT t.*, u.full_name AS assigned_name, r.name AS rule_name FROM tenders t LEFT JOIN users u ON u.id = t.assigned_to LEFT JOIN monitoring_rules r ON r.id = t.rule_id WHERE t.id = $1', [id])),
      documents: await tx.many(`SELECT ${DOCS} FROM tender_documents WHERE tender_id = $1 ORDER BY created_at, origin DESC, file_name, id`, [id]),
      requirements: await tx.many(`SELECT q.*, d.file_name, u.full_name AS checked_name FROM tender_requirements q LEFT JOIN tender_documents d ON d.id = q.document_id LEFT JOIN users u ON u.id = q.checked_by
        WHERE q.tender_id = $1 ORDER BY q.mandatory DESC, q.position, q.created_at, q.id`, [id]),
      decisions: await tx.many('SELECT d.*, u.full_name AS decided_name FROM tender_decisions d JOIN users u ON u.id = d.decided_by WHERE d.tender_id = $1 ORDER BY d.created_at DESC', [id]),
      usage: await tx.one('SELECT coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens, sum(cost_usd) AS cost_usd FROM ai_runs WHERE tender_id = $1', [id]),
    }));
  }

  @Patch(':id') @Require('tenders:write') @DocBody(tenderPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(tenderPatch) b: z.infer<typeof tenderPatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = found(await tx.one('SELECT deadline_on, deadline_time FROM tenders WHERE id = $1 FOR UPDATE', [id]));
      const moved = (b.deadlineOn !== undefined && b.deadlineOn !== old.deadlineOn) || (b.deadlineTime !== undefined && b.deadlineTime !== old.deadlineTime);
      const t = await patch(tx, 'tenders', id, { ...b, ...(moved && { deadlineQuote: null }) }); // le passage cité ne prouve plus la date saisie
      await audit(tx, auth, 'tender.update', 'tender', id, b);
      return t;
    });
  }

  @Post(':id/documents') @Require('tenders:write') @ApiConsumes('multipart/form-data') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_DOC_BYTES, files: 1, fields: 5 } }))
  upload(@CurrentAuth() auth: Auth, @Id() id: string, @UploadedFile() file?: Express.Multer.File) {
    if (!file?.size) throw new BadRequestException({ code: 'file_required', message: 'Choisissez un fichier' });
    const type = sniff(file.buffer);
    if (!type) throw new UnprocessableEntityException({ code: 'doc_type', message: 'Seuls les fichiers PDF et Word (.docx) sont acceptés' });
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/[\p{Cc}/\\]/gu, ' ').trim().slice(0, 255) || `document.${type}`;
    return this.db.tenant(auth.tenantId, async (tx) => {
      found(await tx.one('SELECT id FROM tenders WHERE id = $1 FOR UPDATE', [id]));
      if ((await tx.one('SELECT count(*)::int AS n FROM tender_documents WHERE tender_id = $1', [id])).n >= MAX_DOCUMENTS) throw new UnprocessableEntityException(`${MAX_DOCUMENTS} documents au maximum par appel d'offres`);
      const hash = createHash('sha256').update(file.buffer).digest('hex');
      if (await tx.one('SELECT 1 AS x FROM tender_documents WHERE tender_id = $1 AND sha256 = $2', [id, hash])) throw new ConflictException('Ce document est déjà présent');
      const d = await tx.one(`INSERT INTO tender_documents (tenant_id, tender_id, origin, file_name, doc_type, size_bytes, sha256, content, uploaded_by) VALUES ($1,$2,'upload',$3,$4,$5,$6,$7,$8) RETURNING ${DOCS}`, [auth.tenantId, id, name, type, file.size, hash, file.buffer, auth.userId]);
      await audit(tx, auth, 'tender.document_add', 'tender', id, { documentId: d.id, name });
      return d;
    });
  }

  @Get(':id/documents/:documentId/file') @Require('tenders:read')
  async download(@CurrentAuth() auth: Auth, @Id() id: string, @Param('documentId', new ParseUUIDPipe()) documentId: string, @Res({ passthrough: true }) res: Response) {
    const d = found(await this.db.tenant(auth.tenantId, (tx) => tx.one('SELECT file_name, content FROM tender_documents WHERE id = $1 AND tender_id = $2 AND content IS NOT NULL', [documentId, id])));
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(d.content, { type: 'application/octet-stream', disposition: `attachment; filename*=UTF-8''${encodeURIComponent(d.fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` });
  }

  @Delete(':id/documents/:documentId') @HttpCode(204) @Require('tenders:write')
  removeDocument(@CurrentAuth() auth: Auth, @Id() id: string, @Param('documentId', new ParseUUIDPipe()) documentId: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const d = found(await tx.one('DELETE FROM tender_documents WHERE id = $1 AND tender_id = $2 RETURNING file_name', [documentId, id]));
      await audit(tx, auth, 'tender.document_remove', 'tender', id, { documentId, name: d.fileName });
    });
  }

  @Post(':id/analyze') @HttpCode(202) @Require('tenders:write') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async analyze(@CurrentAuth() auth: Auth, @Id() id: string) {
    await this.db.tenant(auth.tenantId, async (tx) => {
      const t = found(await tx.one('SELECT url, analysis_status, updated_at, (SELECT count(*)::int FROM tender_documents d WHERE d.tender_id = t.id) AS documents FROM tenders t WHERE id = $1 FOR UPDATE', [id]));
      if (['queued', 'running'].includes(t.analysisStatus) && Date.now() - t.updatedAt.getTime() < 2 * 3600_000) throw new ConflictException('Une analyse est déjà en cours');
      if (!t.url && !t.documents) throw new UnprocessableEntityException({ code: 'no_document', message: 'Ajoutez un document ou une adresse avant de lancer l’analyse' });
      await readyForAi(tx);
      await tx.many("UPDATE tenders SET analysis_status = 'queued', analysis_error = NULL, analysis_requested_by = $2, updated_at = now() WHERE id = $1", [id, auth.userId]);
      await audit(tx, auth, 'tender.analyze', 'tender', id);
    });
    try { await this.queue.analyzeTender({ tenantId: auth.tenantId, tenderId: id }); } catch {
      await failAnalysis(this.db, auth.tenantId, id, 'queue_unavailable');
      throw new ServiceUnavailableException({ code: 'queue_unavailable', message: 'La file de tâches est indisponible, réessayez plus tard' });
    }
    return { id, analysisStatus: 'queued' };
  }

  @Post(':id/requirements') @Require('tenders:write') @DocBody(requirementBody)
  addRequirement(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(requirementBody) b: z.infer<typeof requirementBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      found(await tx.one('SELECT id FROM tenders WHERE id = $1', [id]));
      const r = await tx.one("INSERT INTO tender_requirements (tenant_id, tender_id, origin, kind, label, mandatory, position) VALUES ($1,$2,'manual',$3,$4,$5,1000) RETURNING *", [auth.tenantId, id, b.kind, b.label, b.mandatory]);
      await audit(tx, auth, 'tender.requirement_add', 'tender', id, { requirementId: r.id, ...b });
      return r;
    });
  }

  @Patch(':id/requirements/:requirementId') @Require('tenders:write') @DocBody(requirementPatch)
  checkRequirement(@CurrentAuth() auth: Auth, @Id() id: string, @Param('requirementId', new ParseUUIDPipe()) requirementId: string, @ZBody(requirementPatch) b: z.infer<typeof requirementPatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const r = found(await tx.one(
        `UPDATE tender_requirements SET status = coalesce($3, status), note = CASE WHEN $4 THEN $5 ELSE note END, checked_by = CASE WHEN $3::text IS NULL THEN checked_by ELSE $6::uuid END, checked_at = CASE WHEN $3::text IS NULL THEN checked_at ELSE now() END
         WHERE id = $1 AND tender_id = $2 RETURNING *`, [requirementId, id, b.status, b.note !== undefined, b.note, auth.userId]));
      await audit(tx, auth, 'tender.requirement_check', 'tender', id, { requirementId, ...b });
      return r;
    });
  }

  @Post(':id/decision') @HttpCode(200) @Require('tenders:decide') @DocBody(decisionBody)
  decide(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(decisionBody) b: z.infer<typeof decisionBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const t = found(await tx.one('SELECT * FROM tenders WHERE id = $1 FOR UPDATE', [id]));
      if (!NEXT[t.status]!.includes(b.to)) throw new ConflictException({ code: 'invalid_transition', message: 'Cette étape n’est pas possible depuis le statut actuel' });
      if (['no_go', 'lost'].includes(b.to) && !b.reason) throw new UnprocessableEntityException({ code: 'reason_required', message: 'Indiquez le motif' });
      if (t.status === 'new' && b.to === 'go' && t.deadlineOn && t.deadlineOn < lastOpenDay()) throw new UnprocessableEntityException({ code: 'deadline_passed', message: 'La date limite est dépassée' });
      const counts = await tx.one("SELECT count(*) FILTER (WHERE status = 'unverified')::int AS unverified, count(*) FILTER (WHERE status = 'missing')::int AS missing, count(*) FILTER (WHERE status = 'missing' AND mandatory)::int AS mandatory_missing FROM tender_requirements WHERE tender_id = $1", [id]);
      await tx.many('UPDATE tenders SET status = $2, updated_at = now() WHERE id = $1', [id, b.to]);
      const context = { score: t.score, scoreConfidence: t.scoreConfidence, deadlineOn: t.deadlineOn, ...counts };
      await tx.many('INSERT INTO tender_decisions (tenant_id, tender_id, from_status, to_status, reason, context, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7)', [auth.tenantId, id, t.status, b.to, b.reason, JSON.stringify(context), auth.userId]);
      if (t.status === 'new' && b.to === 'go') {
        // Rappel deux jours avant la date limite ; sans date connue, la tâche n'a pas d'échéance.
        await tx.many("INSERT INTO tasks (tenant_id, title, due_at, assigned_to, created_by) VALUES ($1,$2,CASE WHEN $3::date IS NOT NULL THEN greatest(now(), $3::date - interval '2 days') END,$4,$5)",
          [auth.tenantId, `Préparer la réponse : ${t.title}`.slice(0, 255), t.deadlineOn, t.assignedTo ?? auth.userId, auth.userId]);
      }
      await audit(tx, auth, `tender.${b.to}`, 'tender', id, { from: t.status, reason: b.reason, ...context });
      return { id, status: b.to };
    });
  }
}

@ApiTags("Appels d'offres") @ApiBearerAuth() @Controller('monitoring/rules')
export class MonitoringController {
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  @Get() @Require('tenders:read')
  list(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, (tx) => tx.many('SELECT r.*, (SELECT count(*)::int FROM tenders t WHERE t.rule_id = r.id) AS tenders FROM monitoring_rules r ORDER BY r.name, r.id'));
  }

  private async sources(tx: Tx, ids?: string[]) {
    if (ids && (await tx.one('SELECT count(*)::int AS n FROM data_sources WHERE is_active AND id = ANY($1::uuid[])', [ids])).n !== new Set(ids).size) throw new UnprocessableEntityException('Source inconnue ou désactivée');
  }

  @Post() @Require('ai:manage') @DocBody(ruleBody)
  create(@CurrentAuth() auth: Auth, @ZBody(ruleBody) b: z.infer<typeof ruleBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.sources(tx, b.sourceIds);
      if ((await tx.one('SELECT count(*)::int AS n FROM monitoring_rules')).n >= MAX_RULES) throw new UnprocessableEntityException(`${MAX_RULES} surveillances au maximum`);
      const r = await tx.one('INSERT INTO monitoring_rules (tenant_id, name, source_ids, keywords, countries, frequency_hours, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *', [auth.tenantId, b.name, b.sourceIds, b.keywords, b.countries, b.frequencyHours, auth.userId]);
      await audit(tx, auth, 'monitoring.create', 'monitoring_rule', r.id, b);
      return r;
    });
  }

  @Patch(':id') @Require('ai:manage') @DocBody(rulePatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(rulePatch) b: z.infer<typeof rulePatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.sources(tx, b.sourceIds);
      const old = found(await tx.one('SELECT keywords, countries FROM monitoring_rules WHERE id = $1 FOR UPDATE', [id]));
      const r = await patch(tx, 'monitoring_rules', id, b);
      // Autres critères : les liens écartés auparavant méritent d'être réexaminés.
      if (JSON.stringify([old.keywords, old.countries]) !== JSON.stringify([r.keywords, r.countries])) await tx.many('DELETE FROM monitoring_seen WHERE rule_id = $1', [id]);
      await audit(tx, auth, 'monitoring.update', 'monitoring_rule', id, b);
      return r;
    });
  }

  @Delete(':id') @HttpCode(204) @Require('ai:manage')
  remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const r = found(await tx.one('DELETE FROM monitoring_rules WHERE id = $1 RETURNING name', [id]));
      await audit(tx, auth, 'monitoring.delete', 'monitoring_rule', id, { name: r.name });
    });
  }

  @Post(':id/run') @HttpCode(202) @Require('ai:manage') @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async run(@CurrentAuth() auth: Auth, @Id() id: string) {
    await this.db.tenant(auth.tenantId, async (tx) => {
      const r = found(await tx.one('SELECT status, status_at FROM monitoring_rules WHERE id = $1 FOR UPDATE', [id]));
      if (r.status !== 'idle' && Date.now() - r.statusAt.getTime() < 2 * 3600_000) throw new ConflictException('Cette surveillance est déjà en cours');
      await readyForAi(tx);
      await tx.many("UPDATE monitoring_rules SET status = 'queued', status_at = now(), next_run_at = now() + make_interval(hours => frequency_hours) WHERE id = $1", [id]);
      await audit(tx, auth, 'monitoring.run', 'monitoring_rule', id);
    });
    try { await this.queue.watchTenders({ tenantId: auth.tenantId, ruleId: id }); } catch {
      await releaseRule(this.db, auth.tenantId, id, 'queue_unavailable');
      throw new ServiceUnavailableException({ code: 'queue_unavailable', message: 'La file de tâches est indisponible, réessayez plus tard' });
    }
    return { id, status: 'queued' };
  }
}

@ApiTags('Notifications') @ApiBearerAuth() @Controller('notifications')
export class NotificationsController {
  constructor(private readonly db: Db) {}
  @Get() @Authenticated() @DocQuery(pageQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      unread: (await tx.one('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [auth.userId])).n,
      ...await paginate(tx, { select: 'id, type, data, read_at, created_at', from: 'notifications', where: new Where().add('user_id = ?', auth.userId), orderBy: 'created_at DESC, id', page: q.page, pageSize: q.pageSize }),
    }));
  }
  @Post('read') @HttpCode(204) @Authenticated()
  async read(@CurrentAuth() auth: Auth) { await this.db.tenant(auth.tenantId, (tx) => tx.many('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [auth.userId])); }
}
