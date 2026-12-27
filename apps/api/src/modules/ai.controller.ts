import { ConflictException, Controller, Get, HttpCode, Patch, Post, Put, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { PageError } from '../ai/errors.js';
import { checkUrl } from '../ai/fetcher.js';
import { failTask, type MissionInput } from '../ai/mission.js';
import { MissionQueue } from '../ai/queue.js';
import { config } from '../common/config.js';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, httpUrl, Id, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { Db, type Tx } from '../database/db.js';
import { insertCompany, insertContact } from './companies.controller.js';
import { saveScore } from './crm.controller.js';

const MAX_ACTIVE = 3;
const publicUrl = httpUrl.superRefine((v, ctx) => { try { checkUrl(v); } catch (e) { ctx.addIssue(e instanceof PageError && e.code === 'private_address' ? 'Adresse non publique' : 'Adresse invalide'); } });
const sourceBody = z.strictObject({ name: z.string().trim().min(2).max(200), url: publicUrl, countryCode: z.string().length(2).nullable().optional() });
const sourcePatch = sourceBody.partial().extend({ isActive: z.boolean().optional() });
const settingsBody = z.strictObject({ businessProfile: optionalText(4000), monthlyTokenLimit: z.number().int().min(0).max(1_000_000_000).optional() });
const researchBody = z.strictObject({
  objective: z.string().trim().min(10).max(2000), countries: z.array(z.string().length(2)).max(20).default([]), sectors: z.array(z.string().max(40)).max(20).default([]),
  keywords: z.array(z.string().trim().min(1).max(100)).max(20).default([]), sourceIds: z.array(z.uuid()).max(30).default([]),
  maxResults: z.number().int().min(1).max(100).default(25), useWebSearch: z.boolean().default(false), enrich: z.boolean().default(true),
});
const decisionBody = z.strictObject({ decision: z.enum(['accept', 'reject']), confirmDuplicate: z.boolean().default(false) });

/** Sans crm:read_all, un utilisateur ne voit que ses propres missions. */
const own = (where: Where, auth: Auth) => (auth.permissions.has('crm:read_all') ? where : where.add('t.created_by = ?', auth.userId));
async function visibleTask(tx: Tx, auth: Auth, id: string) {
  const w = own(new Where().add('t.id = ?', id), auth);
  return found(await tx.one(`SELECT t.*, u.full_name AS created_by_name FROM ai_tasks t JOIN users u ON u.id = t.created_by ${w.sql}`, w.params));
}

@ApiTags('Sources') @ApiBearerAuth() @Controller('data-sources')
export class DataSourcesController {
  constructor(private readonly db: Db) {}

  @Get() @Require('ai:run')
  list(@CurrentAuth() auth: Auth) { return this.db.tenant(auth.tenantId, (tx) => tx.many('SELECT * FROM data_sources ORDER BY name')); }

  @Post() @Require('ai:manage') @DocBody(sourceBody)
  create(@CurrentAuth() auth: Auth, @ZBody(sourceBody) b: z.infer<typeof sourceBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = await tx.one('INSERT INTO data_sources (tenant_id, name, url, country_code) VALUES ($1,$2,$3,$4) RETURNING *', [auth.tenantId, b.name, checkUrl(b.url).href, b.countryCode]);
      await audit(tx, auth, 'source.create', 'data_source', s.id, b);
      return s;
    });
  }

  @Patch(':id') @Require('ai:manage') @DocBody(sourcePatch)
  update(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(sourcePatch) b: z.infer<typeof sourcePatch>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = found(await patch(tx, 'data_sources', id, { ...b, url: b.url && checkUrl(b.url).href }, false));
      await audit(tx, auth, 'source.update', 'data_source', id, b);
      return s;
    });
  }
}

@ApiTags('Agents IA') @ApiBearerAuth() @Controller('ai')
export class AiController {
  constructor(private readonly db: Db, private readonly queue: MissionQueue) {}

  @Get('status') @Require('ai:run')
  status(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      configured: config().aiConfigured, webSearch: !!config().braveApiKey, model: config().llm.model ?? null,
      ...(await tx.one('SELECT business_profile, monthly_token_limit FROM ai_settings')),
      usage: await tx.one(
        `SELECT coalesce(sum(input_tokens + output_tokens), 0)::float8 AS tokens, sum(cost_usd) AS cost_usd, count(*)::int AS calls, count(error_code)::int AS errors
         FROM ai_runs WHERE created_at >= date_trunc('month', now())`),
    }));
  }

  @Put('settings') @Require('ai:manage') @DocBody(settingsBody)
  settings(@CurrentAuth() auth: Auth, @ZBody(settingsBody) b: z.infer<typeof settingsBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = await tx.one(
        `UPDATE ai_settings SET business_profile = CASE WHEN $1 THEN $2 ELSE business_profile END, monthly_token_limit = coalesce($3, monthly_token_limit), updated_at = now()
         RETURNING business_profile, monthly_token_limit`, [b.businessProfile !== undefined, b.businessProfile, b.monthlyTokenLimit]);
      await audit(tx, auth, 'ai.settings', null, null, b);
      return s;
    });
  }

  @Post('research') @HttpCode(202) @Require('ai:run') @DocBody(researchBody)
  async research(@CurrentAuth() auth: Auth, @ZBody(researchBody) b: z.infer<typeof researchBody>) {
    if (!config().aiConfigured) throw new ServiceUnavailableException({ code: 'ai_not_configured', message: 'Les agents IA ne sont pas configurés sur ce serveur' });
    if (b.useWebSearch && !config().braveApiKey) throw new UnprocessableEntityException({ code: 'search_not_configured', message: 'La recherche web n’est pas configurée sur ce serveur' });
    const { objective, ...rest } = b;
    const input: MissionInput = { ...rest, sourceIds: [...new Set(b.sourceIds)] };
    if (!input.sourceIds.length && !b.useWebSearch) throw new UnprocessableEntityException({ code: 'source_required', message: 'Choisissez au moins une source' });
    const taskId = await this.db.tenant(auth.tenantId, async (tx) => {
      const settings = await tx.one('SELECT monthly_token_limit FROM ai_settings FOR UPDATE'); // sérialise les lancements d'une même organisation
      const n = await tx.one(`SELECT (SELECT count(*)::int FROM data_sources WHERE is_active AND id = ANY($1::uuid[])) AS sources,
        (SELECT count(*)::int FROM ai_tasks WHERE status IN ('queued','running')) AS active,
        (SELECT coalesce(sum(input_tokens + output_tokens), 0)::float8 FROM ai_runs WHERE created_at >= date_trunc('month', now())) AS used`, [input.sourceIds]);
      if (n.sources !== input.sourceIds.length) throw new UnprocessableEntityException('Source inconnue ou désactivée');
      if (n.active >= MAX_ACTIVE) throw new ConflictException({ code: 'too_many_missions', message: `${MAX_ACTIVE} missions sont déjà en cours` });
      if (n.used >= settings.monthlyTokenLimit) throw new UnprocessableEntityException({ code: 'quota_exceeded', message: 'Le quota IA du mois est atteint' });
      const t = await tx.one("INSERT INTO ai_tasks (tenant_id, created_by, agent_type, objective, input) VALUES ($1,$2,'research',$3,$4) RETURNING id", [auth.tenantId, auth.userId, objective, JSON.stringify(input)]);
      await audit(tx, auth, 'ai.research', 'ai_task', t.id, { objective, ...input });
      return t.id as string;
    });
    try { await this.queue.add({ tenantId: auth.tenantId, taskId }); } catch {
      await failTask(this.db, auth.tenantId, taskId, 'queue_unavailable');
      throw new ServiceUnavailableException({ code: 'queue_unavailable', message: 'La file de tâches est indisponible, réessayez plus tard' });
    }
    return { taskId, status: 'queued' };
  }

  @Get('tasks') @Require('ai:run') @DocQuery(pageQuery)
  tasks(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `t.*, u.full_name AS created_by_name, (SELECT count(*)::int FROM ai_candidates c WHERE c.task_id = t.id) AS found,
        (SELECT count(*)::int FROM ai_candidates c WHERE c.task_id = t.id AND c.status = 'pending') AS pending`,
      from: 'ai_tasks t JOIN users u ON u.id = t.created_by', where: own(new Where(), auth), orderBy: 't.created_at DESC, t.id', ...q,
    }));
  }

  @Get('tasks/:id') @Require('ai:run')
  task(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      ...(await visibleTask(tx, auth, id)),
      events: await tx.many('SELECT id::text, agent, type, data, created_at FROM ai_task_events WHERE task_id = $1 ORDER BY id', [id]),
      candidates: await tx.many('SELECT c.*, d.name AS duplicate_name FROM ai_candidates c LEFT JOIN companies d ON d.id = c.duplicate_of WHERE c.task_id = $1 ORDER BY c.score DESC NULLS LAST, c.name', [id]),
      usage: await tx.one('SELECT coalesce(sum(input_tokens + output_tokens), 0)::int AS tokens, sum(cost_usd) AS cost_usd, count(*)::int AS calls FROM ai_runs WHERE task_id = $1', [id]),
    }));
  }

  @Post('tasks/:id/cancel') @HttpCode(200) @Require('ai:run')
  cancel(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visibleTask(tx, auth, id);
      const t = await tx.one("UPDATE ai_tasks SET status = 'cancelled', completed_at = now() WHERE id = $1 AND status IN ('queued','running') RETURNING id", [id]);
      if (!t) throw new ConflictException('Cette mission est déjà terminée');
      await audit(tx, auth, 'ai.cancel', 'ai_task', id);
      return { id, status: 'cancelled' };
    });
  }

  /** Seul passage d'une proposition d'agent vers le CRM : la décision d'une personne. */
  @Post('candidates/:id/decision') @HttpCode(200) @Require('ai:run') @DocBody(decisionBody)
  decide(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(decisionBody) b: z.infer<typeof decisionBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const c = found(await tx.one('SELECT * FROM ai_candidates WHERE id = $1 FOR UPDATE', [id]));
      await visibleTask(tx, auth, c.taskId);
      if (c.status !== 'pending') throw new ConflictException('Une décision a déjà été prise');
      let prospectId: string | null = null;
      if (b.decision === 'accept') {
        const company = await insertCompany(tx, auth, {
          name: c.name, countryCode: c.countryCode, sectorKey: c.sectorKey, city: c.city, website: c.website, companyType: c.companyType, description: c.description, sourceUrl: c.sourceUrl,
        }, b.confirmDuplicate, 'agent');
        const emails = new Set<string>();
        for (const k of c.contacts) {
          const email = k.email && !emails.has(k.email) ? k.email : null; // une adresse générique partagée n'est gardée qu'une fois
          if (email) emails.add(email);
          await insertContact(tx, auth, { companyId: company.id, fullName: k.fullName, jobTitle: k.jobTitle, email, phone: k.phone, sourceUrl: k.sourceUrl }, 'agent');
        }
        prospectId = (await tx.one("INSERT INTO prospects (tenant_id, company_id, status, assigned_to) VALUES ($1,$2,'to_qualify',$3) RETURNING id", [auth.tenantId, company.id, auth.userId])).id;
        await audit(tx, auth, 'prospect.create', 'prospect', prospectId, { companyId: company.id, candidateId: id });
        if (c.assessments.length) await saveScore(tx, auth, prospectId!, c.assessments);
      }
      const status = b.decision === 'accept' ? 'accepted' : 'rejected';
      await tx.many('UPDATE ai_candidates SET status = $2, decided_by = $3, decided_at = now(), prospect_id = $4 WHERE id = $1', [id, status, auth.userId, prospectId]);
      await audit(tx, auth, `ai.candidate_${status}`, 'ai_candidate', id, { taskId: c.taskId, prospectId });
      return { id, status, prospectId };
    });
  }
}
