import { Controller, ForbiddenException, Get, HttpCode, Patch, Post, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, httpUrl, Id, like, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { Db, type Tx } from '../database/db.js';
import { contactsOf } from './companies.controller.js';
import { computeScore, CRITERIA } from './scoring.js';

/** Sans crm:read_all, un utilisateur ne voit que ce qui lui est affecté. */
export const scope = (where: Where, auth: Auth, column: string) => (auth.permissions.has('crm:read_all') ? where : where.add(`${column} = ?`, auth.userId));

/** Affectation demandée, ou soi-même par défaut ; affecter à autrui exige crm:assign. */
export function assignee(auth: Auth, requested: string | null | undefined): string | null {
  if (requested === undefined || requested === auth.userId) return auth.userId;
  if (!auth.permissions.has('crm:assign')) throw new ForbiddenException('Vous ne pouvez pas affecter à un autre utilisateur');
  return requested;
}

export async function visible(tx: Tx, auth: Auth, table: 'prospects' | 'opportunities' | 'tasks' | 'leads', id: string, lock = false) {
  const where = scope(new Where().add('id = ?', id), auth, 'assigned_to');
  return found(await tx.one(`SELECT * FROM ${table} ${where.sql} ${lock ? 'FOR UPDATE' : ''}`, where.params));
}

const prospectStatus = z.enum(['detected', 'to_qualify', 'qualified', 'watch', 'disqualified']);
const user = z.uuid().nullable().optional();
const when = z.iso.datetime({ offset: true });
const prospectCreate = z.strictObject({ companyId: z.uuid(), marketId: z.uuid().nullable().optional(), needs: optionalText(5000), assignedTo: user, nextActionAt: when.nullable().optional() });
const prospectPatch = prospectCreate.omit({ companyId: true }).extend({ status: prospectStatus.optional() });
const prospectQuery = pageQuery.extend({
  status: prospectStatus.optional(), grade: z.enum(['A', 'B', 'C', 'D']).optional(), country: z.string().length(2).optional(), sector: z.string().max(40).optional(), assignedTo: z.uuid().optional(),
});
const scoreBody = z.strictObject({
  assessments: z.array(z.strictObject({
    criterion: z.enum(CRITERIA),
    value: z.number().int().min(0).max(100).nullable(), // null : donnée redevenue inconnue
    status: z.enum(['confirmed', 'estimated', 'unverified']).default('unverified'),
    evidence: optionalText(2000), sourceUrl: httpUrl.nullable().optional(),
  }).refine((a) => a.value === null || a.status !== 'confirmed' || !!a.evidence, { path: ['evidence'], message: 'Une donnée confirmée exige un justificatif' })).max(6).default([]),
});
const activityBody = z.strictObject({
  prospectId: z.uuid(), opportunityId: z.uuid().nullable().optional(), type: z.enum(['note', 'call', 'meeting', 'email']),
  content: z.string().trim().min(1).max(10000), occurredAt: when.optional(),
});
const activityQuery = pageQuery.extend({ prospectId: z.uuid() });
const opportunityCreate = z.strictObject({
  prospectId: z.uuid(), title: z.string().trim().min(2).max(255), stageId: z.uuid().optional(),
  amount: z.number().min(0).max(999_999_999_999).multipleOf(0.001).nullable().optional(), currency: z.string().regex(/^[A-Z]{3}$/).default('TND'),
  probability: z.number().int().min(0).max(100).optional(), expectedCloseOn: z.iso.date().nullable().optional(), assignedTo: user, lossReason: optionalText(2000),
});
const opportunityPatch = opportunityCreate.omit({ prospectId: true, currency: true }).partial().extend({ currency: z.string().regex(/^[A-Z]{3}$/).optional() });
const opportunityQuery = pageQuery.extend({
  stageId: z.uuid().optional(), prospectId: z.uuid().optional(), assignedTo: z.uuid().optional(), country: z.string().length(2).optional(), sector: z.string().max(40).optional(),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});
const taskCreate = z.strictObject({ title: z.string().trim().min(2).max(255), prospectId: z.uuid().nullable().optional(), dueAt: when.nullable().optional(), assignedTo: z.uuid().optional() });
const taskPatch = taskCreate.omit({ prospectId: true }).partial().extend({ status: z.enum(['open', 'done']).optional() });
const taskQuery = pageQuery.extend({ status: z.enum(['open', 'done']).optional(), prospectId: z.uuid().optional() });

/** Enregistre les évaluations fournies, recalcule avec les pondérations en vigueur et historise. */
export async function saveScore(tx: Tx, auth: Auth, id: string, assessments: z.infer<typeof scoreBody>['assessments']) {
  for (const a of assessments) {
    if (a.value === null) await tx.many('DELETE FROM prospect_assessments WHERE prospect_id = $1 AND criterion = $2', [id, a.criterion]);
    else await tx.many(
      `INSERT INTO prospect_assessments (tenant_id, prospect_id, criterion, value, status, evidence, source_url, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (prospect_id, criterion) DO UPDATE SET value = excluded.value, status = excluded.status, evidence = excluded.evidence,
         source_url = excluded.source_url, updated_by = excluded.updated_by, updated_at = now()`,
      [auth.tenantId, id, a.criterion, a.value, a.status, a.evidence, a.sourceUrl, auth.userId]);
  }
  const { weights } = await tx.one('SELECT weights FROM scoring_configs');
  const r = computeScore(weights, await tx.many('SELECT * FROM prospect_assessments WHERE prospect_id = $1', [id]));
  await tx.many('UPDATE prospects SET score = $2, grade = $3, score_confidence = $4, updated_at = now() WHERE id = $1', [id, r.score, r.grade, r.confidence]);
  await tx.many(
    'INSERT INTO prospect_scores (tenant_id, prospect_id, score, grade, confidence, breakdown, missing, computed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [auth.tenantId, id, r.score, r.grade, r.confidence, JSON.stringify(r.breakdown), r.missing, auth.userId]);
  await audit(tx, auth, 'prospect.score', 'prospect', id, { score: r.score, grade: r.grade });
  return r;
}

@ApiTags('Prospects') @ApiBearerAuth() @Controller('prospects')
export class ProspectsController {
  constructor(private readonly db: Db) {}

  @Get() @Require('crm:read') @DocQuery(prospectQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(prospectQuery) q: z.infer<typeof prospectQuery>) {
    const where = scope(new Where(), auth, 'p.assigned_to');
    if (q.q) where.add('c.name ILIKE ?', like(q.q));
    if (q.status) where.add('p.status = ?', q.status);
    if (q.grade) where.add('p.grade = ?', q.grade);
    if (q.country) where.add('c.country_code = ?', q.country);
    if (q.sector) where.add('c.sector_key = ?', q.sector);
    if (q.assignedTo) where.add('p.assigned_to = ?', q.assignedTo);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 'p.*, c.name AS company_name, c.country_code, c.sector_key, u.full_name AS assigned_name',
      from: 'prospects p JOIN companies c ON c.id = p.company_id LEFT JOIN users u ON u.id = p.assigned_to',
      where, orderBy: 'p.score DESC NULLS LAST, p.created_at DESC, p.id', ...q,
    }));
  }

  @Get(':id') @Require('crm:read')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const p = await visible(tx, auth, 'prospects', id);
      const opp = scope(new Where().add('o.prospect_id = ?', id), auth, 'o.assigned_to');
      const lead = scope(new Where().add('l.prospect_id = ?', id), auth, 'l.assigned_to');
      return {
        ...p,
        company: await tx.one('SELECT * FROM companies WHERE id = $1', [p.companyId]),
        contacts: await contactsOf(tx, p.companyId),
        assignedName: (await tx.one('SELECT full_name FROM users WHERE id = $1', [p.assignedTo]))?.fullName ?? null,
        assessments: await tx.many('SELECT * FROM prospect_assessments WHERE prospect_id = $1', [id]),
        scores: await tx.many('SELECT * FROM prospect_scores WHERE prospect_id = $1 ORDER BY created_at DESC LIMIT 20', [id]),
        leads: await tx.many(`SELECT l.id, l.full_name, l.channel FROM leads l ${lead.sql} ORDER BY l.created_at`, lead.params),
        opportunities: await tx.many(`SELECT o.*, s.key AS stage_key, s.name AS stage_name FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id ${opp.sql} ORDER BY o.created_at DESC`, opp.params),
      };
    });
  }

  @Post() @Require('crm:write') @DocBody(prospectCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(prospectCreate) b: z.infer<typeof prospectCreate>) {
    const assignedTo = assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      const p = await tx.one(
        'INSERT INTO prospects (tenant_id, company_id, market_id, needs, assigned_to, next_action_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [auth.tenantId, b.companyId, b.marketId, b.needs, assignedTo, b.nextActionAt]);
      await audit(tx, auth, 'prospect.create', 'prospect', p.id, { companyId: b.companyId, assignedTo });
      return p;
    });
  }

  @Patch(':id') @Require('crm:write') @DocBody(prospectPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(prospectPatch) b: z.infer<typeof prospectPatch>) {
    if (b.assignedTo !== undefined) assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'prospects', id, true);
      const p = await patch(tx, 'prospects', id, b);
      await audit(tx, auth, 'prospect.update', 'prospect', id, b);
      return p;
    });
  }

  @Post(':id/score') @HttpCode(200) @Require('crm:write') @DocBody(scoreBody)
  score(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(scoreBody) b: z.infer<typeof scoreBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'prospects', id, true);
      return saveScore(tx, auth, id, b.assessments);
    });
  }
}

@ApiTags('Activités') @ApiBearerAuth() @Controller('activities')
export class ActivitiesController {
  constructor(private readonly db: Db) {}

  @Get() @Require('crm:read') @DocQuery(activityQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(activityQuery) q: z.infer<typeof activityQuery>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'prospects', q.prospectId);
      return paginate(tx, {
        select: 'a.*, u.full_name AS user_name', from: 'activities a LEFT JOIN users u ON u.id = a.created_by',
        where: new Where().add('a.prospect_id = ?', q.prospectId), orderBy: 'a.occurred_at DESC, a.id', ...q,
      });
    });
  }

  @Post() @Require('crm:write') @DocBody(activityBody)
  create(@CurrentAuth() auth: Auth, @ZBody(activityBody) b: z.infer<typeof activityBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'prospects', b.prospectId);
      if (b.opportunityId) {
        const o = await visible(tx, auth, 'opportunities', b.opportunityId);
        if (o.prospectId !== b.prospectId) throw new UnprocessableEntityException('Cette opportunité appartient à un autre prospect');
      }
      const a = await tx.one(
        'INSERT INTO activities (tenant_id, prospect_id, opportunity_id, type, content, occurred_at, created_by) VALUES ($1,$2,$3,$4,$5,coalesce($6::timestamptz, now()),$7) RETURNING *',
        [auth.tenantId, b.prospectId, b.opportunityId, b.type, b.content, b.occurredAt, auth.userId]);
      await audit(tx, auth, 'activity.create', 'activity', a.id, { prospectId: b.prospectId, type: b.type });
      return a;
    });
  }
}

@ApiTags('Opportunités') @ApiBearerAuth() @Controller('opportunities')
export class OpportunitiesController {
  constructor(private readonly db: Db) {}

  @Get() @Require('crm:read') @DocQuery(opportunityQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(opportunityQuery) q: z.infer<typeof opportunityQuery>) {
    const where = scope(new Where(), auth, 'o.assigned_to');
    if (q.q) where.add('(o.title ILIKE ? OR c.name ILIKE ?)', like(q.q), like(q.q));
    if (q.stageId) where.add('o.stage_id = ?', q.stageId);
    if (q.prospectId) where.add('o.prospect_id = ?', q.prospectId);
    if (q.assignedTo) where.add('o.assigned_to = ?', q.assignedTo);
    if (q.country) where.add('c.country_code = ?', q.country);
    if (q.sector) where.add('c.sector_key = ?', q.sector);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 'o.*, c.name AS company_name, c.country_code, u.full_name AS assigned_name, p.next_action_at',
      from: 'opportunities o JOIN prospects p ON p.id = o.prospect_id JOIN companies c ON c.id = p.company_id LEFT JOIN users u ON u.id = o.assigned_to',
      where, orderBy: 'o.updated_at DESC, o.id', ...q,
    }));
  }

  @Post() @Require('crm:write') @DocBody(opportunityCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(opportunityCreate) b: z.infer<typeof opportunityCreate>) {
    const assignedTo = assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'prospects', b.prospectId);
      const stage = await this.stage(tx, b.stageId);
      if (stage.kind === 'lost' && !b.lossReason) throw new UnprocessableEntityException('Un motif de perte est obligatoire');
      const o = await tx.one(
        `INSERT INTO opportunities (tenant_id, prospect_id, title, stage_id, amount, currency, probability, expected_close_on, assigned_to, loss_reason, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [auth.tenantId, b.prospectId, b.title, stage.id, b.amount, b.currency, b.probability ?? stage.probability, b.expectedCloseOn, assignedTo,
          stage.kind === 'lost' ? b.lossReason : null, ['won', 'lost'].includes(stage.kind) ? new Date() : null]);
      await audit(tx, auth, 'opportunity.create', 'opportunity', o.id, { ...b, stage: stage.key });
      return o;
    });
  }

  @Patch(':id') @Require('crm:write') @DocBody(opportunityPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(opportunityPatch) b: z.infer<typeof opportunityPatch>) {
    if (b.assignedTo !== undefined) assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      const before = await visible(tx, auth, 'opportunities', id, true);
      const fields: Record<string, unknown> = { ...b };
      const moved = b.stageId && b.stageId !== before.stageId;
      const to = await this.stage(tx, b.stageId ?? before.stageId);
      if (to.kind === 'lost') {
        if (!(b.lossReason === undefined ? before.lossReason : b.lossReason)) throw new UnprocessableEntityException({ code: 'loss_reason_required', message: 'Un motif de perte est obligatoire' });
      } else fields.lossReason = null;
      if (moved) {
        const from = await this.stage(tx, before.stageId);
        fields.probability = b.probability ?? to.probability;
        fields.closedAt = ['won', 'lost'].includes(to.kind) ? new Date() : null;
        await tx.many(
          `INSERT INTO activities (tenant_id, prospect_id, opportunity_id, type, content, created_by) VALUES ($1,$2,$3,'stage_change',$4,$5)`,
          [auth.tenantId, before.prospectId, id, `${from.name ?? from.key} → ${to.name ?? to.key}`, auth.userId]);
      }
      const o = await patch(tx, 'opportunities', id, fields);
      await audit(tx, auth, moved ? 'opportunity.move' : 'opportunity.update', 'opportunity', id, b);
      return o;
    });
  }

  private async stage(tx: Tx, id?: string) {
    const s = id ? await tx.one('SELECT * FROM pipeline_stages WHERE id = $1', [id]) : await tx.one('SELECT * FROM pipeline_stages ORDER BY position LIMIT 1');
    if (!s) throw new UnprocessableEntityException('Étape inconnue');
    return s;
  }
}

@ApiTags('Tâches') @ApiBearerAuth() @Controller('tasks')
export class TasksController {
  constructor(private readonly db: Db) {}

  @Get() @Require('crm:read') @DocQuery(taskQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(taskQuery) q: z.infer<typeof taskQuery>) {
    const where = scope(new Where(), auth, 't.assigned_to');
    if (q.q) where.add('t.title ILIKE ?', like(q.q));
    if (q.status) where.add('t.status = ?', q.status);
    if (q.prospectId) where.add('t.prospect_id = ?', q.prospectId);
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: 't.*, c.name AS company_name, u.full_name AS assigned_name',
      from: 'tasks t LEFT JOIN prospects p ON p.id = t.prospect_id LEFT JOIN companies c ON c.id = p.company_id JOIN users u ON u.id = t.assigned_to',
      where, orderBy: 't.status DESC, t.due_at NULLS LAST, t.id', ...q,
    }));
  }

  @Post() @Require('crm:write') @DocBody(taskCreate)
  create(@CurrentAuth() auth: Auth, @ZBody(taskCreate) b: z.infer<typeof taskCreate>) {
    const assignedTo = assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      if (b.prospectId) await visible(tx, auth, 'prospects', b.prospectId);
      const t = await tx.one('INSERT INTO tasks (tenant_id, prospect_id, title, due_at, assigned_to, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [auth.tenantId, b.prospectId, b.title, b.dueAt, assignedTo, auth.userId]);
      await audit(tx, auth, 'task.create', 'task', t.id, b);
      return t;
    });
  }

  @Patch(':id') @Require('crm:write') @DocBody(taskPatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(taskPatch) b: z.infer<typeof taskPatch>) {
    if (b.assignedTo) assignee(auth, b.assignedTo);
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visible(tx, auth, 'tasks', id, true);
      const t = await patch(tx, 'tasks', id, { ...b, completedAt: b.status && (b.status === 'done' ? new Date() : null) }, false);
      await audit(tx, auth, 'task.update', 'task', id, b);
      return t;
    });
  }
}

@ApiTags('Rapports') @ApiBearerAuth() @Controller('reports')
export class ReportsController {
  constructor(private readonly db: Db) {}

  /** Indicateurs du périmètre visible. Les montants ne sont jamais additionnés entre devises. */
  @Get('dashboard') @Require('reports:read')
  dashboard(@CurrentAuth() auth: Auth) {
    const p = scope(new Where(), auth, 'p.assigned_to');
    const o = scope(new Where(), auth, 'o.assigned_to');
    const t = scope(new Where().add("t.status = 'open'"), auth, 't.assigned_to');
    return this.db.tenant(auth.tenantId, async (tx) => ({
      prospects: await tx.one(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'qualified')::int AS qualified,
          count(*) FILTER (WHERE grade = 'A')::int AS priority, count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last30_days FROM prospects p ${p.sql}`, p.params),
      pipeline: await tx.many(
        `SELECT o.currency, sum(o.amount) AS total, round(sum(o.amount * o.probability / 100), 3) AS weighted, count(*)::int AS count
         FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id AND s.kind = 'open' ${o.sql} GROUP BY 1 ORDER BY 3 DESC NULLS LAST`, o.params),
      outcomes: await tx.one(
        `SELECT count(*) FILTER (WHERE s.kind = 'open')::int AS open, count(*) FILTER (WHERE s.kind = 'won')::int AS won, count(*) FILTER (WHERE s.kind = 'lost')::int AS lost
         FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id ${o.sql}`, o.params),
      byStage: await tx.many(
        `SELECT s.id, s.key, s.name, count(o.id)::int AS count FROM pipeline_stages s
         LEFT JOIN (SELECT o.id, o.stage_id FROM opportunities o ${o.sql}) o ON o.stage_id = s.id GROUP BY s.id ORDER BY s.position`, o.params),
      byCountry: await tx.many(
        `SELECT c.country_code, count(*)::int AS count FROM prospects p JOIN companies c ON c.id = p.company_id ${p.sql} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 8`, p.params),
      topProspects: await tx.many(
        `SELECT p.id, c.name AS company_name, c.country_code, p.score, p.grade, p.score_confidence FROM prospects p JOIN companies c ON c.id = p.company_id
         ${p.sql ? `${p.sql} AND` : 'WHERE'} p.score IS NOT NULL AND p.status <> 'disqualified' ORDER BY p.score DESC, p.id LIMIT 5`, p.params),
      tasks: await tx.one(`SELECT count(*)::int AS open, count(*) FILTER (WHERE t.due_at < now())::int AS overdue FROM tasks t ${t.sql}`, t.params),
      upcomingTasks: await tx.many(`SELECT t.id, t.title, t.due_at, t.prospect_id FROM tasks t ${t.sql} ORDER BY t.due_at NULLS LAST, t.id LIMIT 5`, t.params),
    }));
  }
}
