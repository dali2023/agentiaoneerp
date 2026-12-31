import { ConflictException, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { LlmError, PageError } from '../ai/errors.js';
import { checkUrl } from '../ai/fetcher.js';
import { Llm } from '../ai/llm.js';
import { failTask, type MissionInput } from '../ai/mission.js';
import { type LlmConfig, listModels, PROVIDERS, QWEN_REGIONS, type QwenRegion, resolveLlm, secretContext, toLlmConfig } from '../ai/providers.js';
import { JobQueue } from '../ai/queue.js';
import { searchKey } from '../ai/search.js';
import { config } from '../common/config.js';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, httpUrl, Id, optionalText, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { encryptSecret } from '../common/secrets.js';
import { Db, type Tx } from '../database/db.js';
import { insertCompany, insertContact } from './companies.controller.js';
import { saveScore } from './crm.controller.js';

const MAX_ACTIVE = 3;
const publicUrl = httpUrl.superRefine((v, ctx) => { try { checkUrl(v); } catch (e) { ctx.addIssue(e instanceof PageError && e.code === 'private_address' ? 'Adresse non publique' : 'Adresse invalide'); } });
const sourceBody = z.strictObject({ name: z.string().trim().min(2).max(200), url: publicUrl, countryCode: z.string().length(2).nullable().optional() });
const sourcePatch = sourceBody.partial().extend({ isActive: z.boolean().optional() });
const settingsBody = z.strictObject({ businessProfile: optionalText(4000), monthlyTokenLimit: z.number().int().min(0).max(1_000_000_000).optional() });
const modelName = z.string().trim().max(120).regex(/^[\w.:\/-]+$/, 'Nom de modèle invalide');
const price = z.number().min(0).max(10_000).nullable().optional();
const providerBody = z.strictObject({
  provider: z.enum(PROVIDERS), apiKey: z.string().trim().min(16, 'Clé trop courte').max(500).regex(/^[\x21-\x7e]+$/, 'Clé invalide').nullable().optional(),
  model: modelName, fastModel: modelName.nullable().optional(), region: z.enum(Object.keys(QWEN_REGIONS) as [QwenRegion]).nullable().optional(), priceInput: price, priceOutput: price,
});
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
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  @Get('status') @Require('ai:run')
  status(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      let llm: LlmConfig | null = null, problem: string | null = null;
      try { llm = await resolveLlm(tx); } catch (e) { problem = (e as LlmError).code; }
      return {
        configured: !!(config().redisUrl && llm), problem, provider: llm?.provider ?? null, model: llm?.model ?? null, webSearch: !!await searchKey(tx, 'brave').catch(() => null),
        ...(await tx.one('SELECT business_profile, monthly_token_limit FROM ai_settings')),
        usage: await tx.one(
          `SELECT coalesce(sum(input_tokens + output_tokens), 0)::float8 AS tokens, sum(cost_usd) AS cost_usd, count(*)::int AS calls, count(error_code)::int AS errors
           FROM ai_runs WHERE created_at >= date_trunc('month', now())`),
      };
    });
  }

  /** Les clés ne ressortent jamais : seuls leurs quatre derniers caractères sont affichés. */
  @Get('providers') @Require('ai:credentials')
  providers(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      active: (await tx.one('SELECT active_provider FROM ai_settings')).activeProvider, serverModel: config().serverLlm?.model ?? null, canStoreKeys: !!config().secretsKey,
      saved: await tx.many('SELECT provider, region, model, fast_model, price_input, price_output, key_hint, updated_at FROM ai_providers ORDER BY provider'),
    }));
  }

  /** Enregistre le fournisseur et le rend actif. Sans apiKey, la clé déjà enregistrée est conservée. */
  @Put('providers') @Require('ai:credentials') @DocBody(providerBody)
  saveProvider(@CurrentAuth() auth: Auth, @ZBody(providerBody) b: z.infer<typeof providerBody>) {
    if (!config().secretsKey) throw new ServiceUnavailableException({ code: 'secrets_not_configured', message: 'Le serveur ne peut pas encore chiffrer les clés : SECRETS_KEY doit être définie' });
    return this.db.tenant(auth.tenantId, async (tx) => {
      const old = await tx.one('SELECT key_ciphertext, key_hint FROM ai_providers WHERE provider = $1 FOR UPDATE', [b.provider]);
      if (!b.apiKey && !old) throw new UnprocessableEntityException({ code: 'key_required', message: 'Saisissez la clé de ce fournisseur' });
      const cipher = b.apiKey ? encryptSecret(b.apiKey, secretContext(auth.tenantId, b.provider)) : old!.keyCiphertext;
      await tx.many(
        `INSERT INTO ai_providers (tenant_id, provider, region, model, fast_model, price_input, price_output, key_ciphertext, key_hint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant_id, provider) DO UPDATE SET region = excluded.region, model = excluded.model, fast_model = excluded.fast_model, price_input = excluded.price_input,
           price_output = excluded.price_output, key_ciphertext = excluded.key_ciphertext, key_hint = excluded.key_hint, updated_at = now()`,
        [auth.tenantId, b.provider, b.provider === 'qwen' ? b.region ?? 'singapore' : null, b.model, b.fastModel, b.priceInput, b.priceOutput, cipher, b.apiKey ? b.apiKey.slice(-4) : old!.keyHint]);
      await tx.many('UPDATE ai_settings SET active_provider = $1, updated_at = now()', [b.provider]);
      const { apiKey, ...visible } = b;
      await audit(tx, auth, 'ai.provider_save', null, null, { ...visible, keyChanged: !!apiKey });
      return { provider: b.provider };
    });
  }

  @Delete('providers/:provider') @HttpCode(204) @Require('ai:credentials')
  removeProvider(@CurrentAuth() auth: Auth, @Param('provider') provider: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await tx.many('UPDATE ai_settings SET active_provider = NULL WHERE active_provider = $1', [provider]);
      found(await tx.one('DELETE FROM ai_providers WHERE provider = $1 RETURNING provider', [provider]));
      await audit(tx, auth, 'ai.provider_delete', null, null, { provider });
    });
  }

  @Get('providers/:provider/models') @Require('ai:credentials')
  async models(@CurrentAuth() auth: Auth, @Param('provider') provider: string) { return listModels(await this.saved(auth, provider)); }

  /** Appel réel, minimal, avec chaque modèle enregistré. */
  @Post('providers/:provider/test') @HttpCode(200) @Require('ai:credentials') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async test(@CurrentAuth() auth: Auth, @Param('provider') provider: string) {
    const c = await this.saved(auth, provider);
    const llm = new Llm(c, { beforeCall: async () => {}, record: async () => {} }, 500);
    const tiers = c.fastModel === c.model ? ['strong'] as const : ['strong', 'fast'] as const;
    for (const tier of tiers) {
      const model = tier === 'fast' ? c.fastModel : c.model;
      try {
        await llm.call({ agent: 'connection_test', promptVersion: 'test-1', tier, schema: z.strictObject({ ok: z.boolean() }), system: 'Test de connexion. Renvoie ok à true au format JSON.', user: 'ok ?' });
      } catch (e) {
        if (!(e instanceof LlmError)) throw e;
        return { ok: false, code: e.code, model, detail: e.message };
      }
    }
    return { ok: true, model: c.model };
  }

  private async saved(auth: Auth, provider: string) {
    const row = found(await this.db.tenant(auth.tenantId, (tx) => tx.one('SELECT * FROM ai_providers WHERE provider = $1', [provider])));
    try { return toLlmConfig(row); } catch (e) { throw new UnprocessableEntityException({ code: (e as LlmError).code, message: 'Clé illisible, saisissez-la de nouveau' }); }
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
    const ready = config().redisUrl && await this.db.tenant(auth.tenantId, resolveLlm).catch(() => null);
    if (!ready) throw new ServiceUnavailableException({ code: 'ai_not_configured', message: 'Aucun modèle d’IA utilisable : vérifiez le fournisseur et sa clé' });
    if (b.useWebSearch && !await this.db.tenant(auth.tenantId, (tx) => searchKey(tx, 'brave')).catch(() => null)) throw new UnprocessableEntityException({ code: 'search_not_configured', message: 'La recherche web n’est pas configurée' });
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
