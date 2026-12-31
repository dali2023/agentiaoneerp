import { ConflictException, Controller, Delete, Get, HttpCode, Param, Post, Put, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { JobQueue } from '../ai/queue.js';
import { placeDetails, SEARCH_PROVIDERS, searchContext, SearchError, searchKey, testSearchKey } from '../ai/search.js';
import { config } from '../common/config.js';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, Id, optionalText, pageQuery, paginate, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { encryptSecret } from '../common/secrets.js';
import { Db, type Tx } from '../database/db.js';
import { addEvent, receiveLead } from '../leads/leads.js';
import { failLeadSearch } from '../leads/search.js';

const MAX_ACTIVE = 3;
const provider = z.enum(SEARCH_PROVIDERS);
const keyBody = z.strictObject({ provider, apiKey: z.string().trim().min(16, 'Clé trop courte').max(500).regex(/^[\x21-\x7e]+$/, 'Clé invalide') });
const searchBody = z.strictObject({
  source: z.enum(['maps', 'web']), keywords: z.array(z.string().trim().min(2).max(100)).min(1).max(5), place: optionalText(120), countryCode: z.string().length(2).nullable().optional(), maxResults: z.number().int().min(1).max(60).default(20),
});
const decisionBody = z.strictObject({
  decision: z.enum(['accept', 'reject']),
  finds: z.array(z.strictObject({ id: z.uuid(), name: z.string().trim().min(2).max(200).optional() })).min(1).max(60).refine((l) => new Set(l.map((f) => f.id)).size === l.length, 'Résultat en double'),
});
const own = (where: Where, auth: Auth) => (auth.permissions.has('crm:read_all') ? where : where.add('s.created_by = ?', auth.userId));
async function visibleSearch(tx: Tx, auth: Auth, id: string) {
  const w = own(new Where().add('s.id = ?', id), auth);
  return found(await tx.one(`SELECT s.*, u.full_name AS created_by_name FROM lead_searches s JOIN users u ON u.id = s.created_by ${w.sql}`, w.params));
}
const providerError = (e: unknown) => { if (e instanceof SearchError) throw new UnprocessableEntityException({ code: e.code, message: 'Le service de recherche a refusé la demande' }); throw e; };

@ApiTags('Recherche de leads') @ApiBearerAuth() @Controller('lead-searches')
export class LeadSearchController {
  constructor(private readonly db: Db, private readonly queue: JobQueue) {}

  /** Les clés ne ressortent jamais. Leurs quatre derniers caractères ne sont visibles que de qui peut les changer. */
  @Get('providers') @Require('ai:run')
  providers(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const saved = await tx.many('SELECT provider, key_hint, updated_at FROM search_providers'), admin = auth.permissions.has('ai:credentials');
      const state = (p: string) => { const s = saved.find((x) => x.provider === p); return { ready: !!s || (p === 'brave' && !!config().braveApiKey), saved: !!s, hint: admin ? s?.keyHint ?? null : null }; };
      return { canStoreKeys: !!config().secretsKey, google: state('google'), brave: state('brave') };
    });
  }

  @Put('providers') @Require('ai:credentials') @DocBody(keyBody)
  saveKey(@CurrentAuth() auth: Auth, @ZBody(keyBody) b: z.infer<typeof keyBody>) {
    if (!config().secretsKey) throw new ServiceUnavailableException({ code: 'secrets_not_configured', message: 'Le serveur ne peut pas encore chiffrer les clés : SECRETS_KEY doit être définie' });
    return this.db.tenant(auth.tenantId, async (tx) => {
      await tx.many(`INSERT INTO search_providers (tenant_id, provider, key_ciphertext, key_hint) VALUES ($1,$2,$3,$4)
        ON CONFLICT (tenant_id, provider) DO UPDATE SET key_ciphertext = excluded.key_ciphertext, key_hint = excluded.key_hint, updated_at = now()`, [auth.tenantId, b.provider, encryptSecret(b.apiKey, searchContext(auth.tenantId, b.provider)), b.apiKey.slice(-4)]);
      await audit(tx, auth, 'search.key_save', null, null, { provider: b.provider });
      return { provider: b.provider };
    });
  }

  @Delete('providers/:provider') @HttpCode(204) @Require('ai:credentials')
  removeKey(@CurrentAuth() auth: Auth, @Param('provider') p: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      found(await tx.one('DELETE FROM search_providers WHERE provider = $1 RETURNING provider', [p]));
      await audit(tx, auth, 'search.key_delete', null, null, { provider: p });
    });
  }

  @Post('providers/:provider/test') @HttpCode(200) @Require('ai:credentials') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async test(@CurrentAuth() auth: Auth, @Param('provider') raw: string) {
    const p = found(provider.safeParse(raw).data);
    try {
      await testSearchKey(p, found(await this.db.tenant(auth.tenantId, (tx) => searchKey(tx, p))));
      return { ok: true };
    } catch (e) {
      if (!(e instanceof SearchError)) throw e;
      return { ok: false, code: e.code };
    }
  }

  @Get() @Require('ai:run') @DocQuery(pageQuery)
  list(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, {
      select: `s.*, u.full_name AS created_by_name, (SELECT count(*)::int FROM lead_finds f WHERE f.search_id = s.id AND f.status <> 'unusable') AS found, (SELECT count(*)::int FROM lead_finds f WHERE f.search_id = s.id AND f.status = 'pending') AS pending`,
      from: 'lead_searches s JOIN users u ON u.id = s.created_by', where: own(new Where(), auth), orderBy: 's.created_at DESC, s.id', page: q.page, pageSize: q.pageSize,
    }));
  }

  @Post() @HttpCode(202) @Require('ai:run') @DocBody(searchBody)
  async start(@CurrentAuth() auth: Auth, @ZBody(searchBody) b: z.infer<typeof searchBody>) {
    const keywords = b.keywords.filter((k, i) => b.keywords.findIndex((x) => x.toLowerCase() === k.toLowerCase()) === i);
    const id = await this.db.tenant(auth.tenantId, async (tx) => {
      await tx.one('SELECT 1 AS x FROM lead_settings FOR UPDATE'); // sérialise les lancements d'une même organisation
      const key = await searchKey(tx, b.source === 'maps' ? 'google' : 'brave').catch(providerError);
      if (!key) throw new UnprocessableEntityException({ code: 'search_not_configured', message: 'Un administrateur doit d’abord saisir la clé de ce service' });
      if ((await tx.one("SELECT count(*)::int AS n FROM lead_searches WHERE status IN ('queued','running')")).n >= MAX_ACTIVE) throw new ConflictException({ code: 'too_many_searches', message: `${MAX_ACTIVE} recherches sont déjà en cours` });
      const s = await tx.one('INSERT INTO lead_searches (tenant_id, source, keywords, place, country_code, max_results, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [auth.tenantId, b.source, keywords, b.place, b.countryCode, b.maxResults, auth.userId]);
      await audit(tx, auth, 'lead_search.start', 'lead_search', s.id, { ...b, keywords });
      return s.id as string;
    });
    try { await this.queue.searchLeads({ tenantId: auth.tenantId, searchId: id }); } catch {
      await failLeadSearch(this.db, auth.tenantId, id, 'queue_unavailable');
      throw new ServiceUnavailableException({ code: 'queue_unavailable', message: 'La file de tâches est indisponible, réessayez plus tard' });
    }
    return { id, status: 'queued' };
  }

  @Get(':id') @Require('ai:run')
  get(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => ({
      ...(await visibleSearch(tx, auth, id)),
      finds: await tx.many(
        `SELECT f.id, f.place_id IS NOT NULL AS on_maps, f.site, f.name, f.emails, f.phones, f.source_url, f.status, f.reason, f.lead_id, c.id AS company_id, c.name AS company_name,
           EXISTS (SELECT 1 FROM leads l WHERE l.status IN ('new','contacted') AND f.status = 'pending' AND (lower(l.email) = f.emails[1] OR l.phone = f.phones[1])) AS lead_exists,
           EXISTS (SELECT 1 FROM email_optouts o WHERE o.email = f.emails[1]) AS opted_out
         FROM lead_finds f LEFT JOIN LATERAL (SELECT id, name FROM companies WHERE domain = f.site OR (normalized_name = f.normalized_name AND country_code IS NOT DISTINCT FROM (SELECT country_code FROM lead_searches WHERE id = f.search_id)) LIMIT 1) c ON f.status <> 'accepted'
         WHERE f.search_id = $1 ORDER BY f.position`, [id]),
    }));
  }

  @Post(':id/cancel') @HttpCode(200) @Require('ai:run')
  cancel(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await visibleSearch(tx, auth, id);
      if (!await tx.one("UPDATE lead_searches SET status = 'cancelled', completed_at = now() WHERE id = $1 AND status IN ('queued','running') RETURNING id", [id])) throw new ConflictException('Cette recherche est déjà terminée');
      await audit(tx, auth, 'lead_search.cancel', 'lead_search', id);
      return { id, status: 'cancelled' };
    });
  }

  /** Fiche Google d'un résultat, lue à la demande et jamais enregistrée. */
  @Get(':id/finds/:find/place') @Require('ai:run') @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async place(@CurrentAuth() auth: Auth, @Id() id: string, @Id('find') find: string) {
    const { key, placeId, language } = await this.db.tenant(auth.tenantId, async (tx) => {
      await visibleSearch(tx, auth, id);
      const f = found(await tx.one('SELECT place_id FROM lead_finds WHERE id = $1 AND search_id = $2 AND place_id IS NOT NULL', [find, id]));
      await tx.many('UPDATE lead_searches SET requests = requests + 1 WHERE id = $1', [id]);
      return { key: await searchKey(tx, 'google').catch(providerError), placeId: f.placeId as string, language: (await tx.one('SELECT language FROM users WHERE id = $1', [auth.userId])).language as string };
    });
    if (!key) throw new UnprocessableEntityException({ code: 'search_not_configured', message: 'La clé Google n’est plus enregistrée' });
    return placeDetails(key, placeId, language).catch(providerError);
  }

  /** Seul passage d'un résultat vers les leads : la décision d'une personne. */
  @Post(':id/decisions') @HttpCode(200) @Require('crm:write') @DocBody(decisionBody)
  decide(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(decisionBody) b: z.infer<typeof decisionBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      const s = await visibleSearch(tx, auth, id);
      const rows = await tx.many('SELECT * FROM lead_finds WHERE search_id = $1 AND id = ANY($2::uuid[]) ORDER BY position FOR UPDATE', [id, b.finds.map((f) => f.id)]);
      if (rows.length !== b.finds.length) found(null);
      if (rows.some((f) => f.status !== 'pending')) throw new ConflictException('Une décision a déjà été prise pour un de ces résultats');
      const result = { created: 0, merged: 0, rejected: 0 };
      const assignedTo = auth.permissions.has('crm:assign') ? undefined : auth.userId;
      for (const f of rows) {
        let leadId: string | null = null;
        if (b.decision === 'accept') {
          const name = b.finds.find((x) => x.id === f.id)!.name ?? f.name;
          const r = await receiveLead(tx, auth.tenantId, { channel: 'search', fullName: name, companyName: name, email: f.emails[0] ?? null, phone: f.phones[0] ?? null, countryCode: s.countryCode, sourceUrl: f.sourceUrl, assignedTo }, auth.userId, true);
          const others = [...f.emails.slice(1), ...f.phones.slice(1)];
          if (others.length && !r.merged) await addEvent(tx, auth.tenantId, r.id, 'note', auth.userId, others.join('\n'));
          leadId = r.id;
          r.merged ? result.merged++ : result.created++;
        } else result.rejected++;
        // Les coordonnées ne sont gardées que sur le lead : l'effacer suffit à les supprimer.
        await tx.many("UPDATE lead_finds SET status = $2, lead_id = $3, decided_by = $4, decided_at = now(), emails = '{}', phones = '{}' WHERE id = $1", [f.id, b.decision === 'accept' ? 'accepted' : 'rejected', leadId, auth.userId]);
      }
      await audit(tx, auth, 'lead_search.decide', 'lead_search', id, result);
      return result;
    });
  }
}
