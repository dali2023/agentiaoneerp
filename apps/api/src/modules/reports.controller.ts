import { Controller, Delete, Get, HttpCode, Patch, Post, UnprocessableEntityException } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { audit, Auth, CurrentAuth, DocBody, DocQuery, found, Id, pageQuery, paginate, patch, Require, Where, ZBody, ZQuery } from '../common/http.js';
import { Db } from '../database/db.js';
import { buildReport, SECTIONS } from '../reports/report.js';
import { produce } from '../reports/schedule.js';

const MAX_DAYS = 1100, MAX_SCHEDULES = 10;
const timeZone = z.string().max(64).refine((v) => { try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; } }, 'Fuseau horaire inconnu');
const filters = { assignedTo: z.uuid().optional(), country: z.string().length(2).optional(), sector: z.string().max(40).optional(), marketId: z.uuid().optional() };
const period = { from: z.iso.date(), to: z.iso.date() };
const inOrder = (p: { from: string; to: string }) => p.from <= p.to && Date.parse(p.to) - Date.parse(p.from) < MAX_DAYS * 86_400_000;
const PERIOD = { path: ['to'], message: 'La fin suit le début, trois ans au plus' };
const reportQuery = z.strictObject({ ...period, timeZone: timeZone.default('UTC'), ...filters }).refine(inOrder, PERIOD);
const exportBody = z.strictObject({ ...period, format: z.enum(['csv', 'xlsx', 'print']), table: z.string().max(40).optional(), runId: z.uuid().optional(), ...filters }).refine(inOrder, PERIOD);
const fields = {
  name: z.string().trim().min(2).max(120), frequency: z.enum(['daily', 'weekly']), weekday: z.number().int().min(1).max(7).nullable().default(null), hour: z.number().int().min(0).max(23),
  timeZone, sections: z.array(z.enum(SECTIONS)).min(1).transform((s) => SECTIONS.filter((x) => s.includes(x))), filters: z.strictObject(filters).default({}),
};
const scheduleBody = z.strictObject(fields).refine((s) => (s.frequency === 'weekly') === (s.weekday !== null), { path: ['weekday'], message: 'Jour attendu pour un rapport hebdomadaire seulement' });
const activeBody = z.strictObject({ isActive: z.boolean() });

@ApiTags('Rapports') @ApiBearerAuth() @Controller('reports')
export class AdvancedReportsController {
  constructor(private readonly db: Db) {}

  /** Rapport d'une période, comparé à la précédente. Sans crm:read_all, limité à ses propres enregistrements. */
  @Get() @Require('reports:read') @DocQuery(reportQuery)
  report(@CurrentAuth() auth: Auth, @ZQuery(reportQuery) { from, to, timeZone, ...f }: z.infer<typeof reportQuery>) {
    return this.db.tenant(auth.tenantId, (tx) => buildReport(tx, auth, { from, to, timeZone, filters: f, sections: ['indicators', 'breakdown', 'forecast'] }));
  }

  /** Le fichier est produit dans le navigateur, à partir de chiffres déjà affichés ; l'export est journalisé avant. */
  @Post('exports') @HttpCode(204) @Require('reports:read') @DocBody(exportBody)
  async exported(@CurrentAuth() auth: Auth, @ZBody(exportBody) b: z.infer<typeof exportBody>) {
    await this.db.tenant(auth.tenantId, (tx) => audit(tx, auth, 'report.export', 'report', b.runId ?? null, b));
  }

  @Get('runs') @Require('reports:read') @DocQuery(pageQuery)
  runs(@CurrentAuth() auth: Auth, @ZQuery(pageQuery) q: z.infer<typeof pageQuery>) {
    return this.db.tenant(auth.tenantId, (tx) => paginate(tx, { select: "id, name, created_at, data->>'from' AS \"from\", data->>'to' AS \"to\"", from: 'report_runs', where: new Where().add('user_id = ?', auth.userId), orderBy: 'created_at DESC, id', ...q }));
  }
  @Get('runs/:id') @Require('reports:read')
  run(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => found(await tx.one('SELECT id, name, created_at, data FROM report_runs WHERE id = $1 AND user_id = $2', [id, auth.userId])));
  }

  @Get('schedules') @Require('reports:read')
  schedules(@CurrentAuth() auth: Auth) {
    return this.db.tenant(auth.tenantId, (tx) => tx.many('SELECT * FROM report_schedules WHERE user_id = $1 ORDER BY created_at, id', [auth.userId]));
  }
  @Post('schedules') @Require('reports:read') @DocBody(scheduleBody)
  create(@CurrentAuth() auth: Auth, @ZBody(scheduleBody) b: z.infer<typeof scheduleBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await tx.one('SELECT id FROM users WHERE id = $1 FOR UPDATE', [auth.userId]);
      if ((await tx.one('SELECT count(*)::int AS n FROM report_schedules WHERE user_id = $1', [auth.userId])).n >= MAX_SCHEDULES) throw new UnprocessableEntityException({ code: 'too_many_schedules', message: `${MAX_SCHEDULES} rapports programmés au plus` });
      const s = await tx.one(`INSERT INTO report_schedules (tenant_id, user_id, name, frequency, weekday, hour, time_zone, sections, filters, next_run_at)
        VALUES ($1,$2,$3,$4,$5::int,$6::int,$7::text,$8,$9,next_report_run(now(),$7::text,$6::int,$5::int)) RETURNING *`, [auth.tenantId, auth.userId, b.name, b.frequency, b.weekday, b.hour, b.timeZone, b.sections, b.filters]);
      await audit(tx, auth, 'report_schedule.create', 'report_schedule', s.id, b);
      return s;
    });
  }
  @Patch('schedules/:id') @Require('reports:read') @DocBody(activeBody)
  toggle(@CurrentAuth() auth: Auth, @Id() id: string, @ZBody(activeBody) b: z.infer<typeof activeBody>) {
    return this.db.tenant(auth.tenantId, async (tx) => {
      await this.own(tx, auth, id);
      await patch(tx, 'report_schedules', id, b, false);
      await audit(tx, auth, 'report_schedule.update', 'report_schedule', id, b);
      return tx.one('UPDATE report_schedules SET next_run_at = next_report_run(now(), time_zone, hour, weekday) WHERE id = $1 RETURNING *', [id]);
    });
  }
  @Delete('schedules/:id') @HttpCode(204) @Require('reports:read')
  async remove(@CurrentAuth() auth: Auth, @Id() id: string) {
    await this.db.tenant(auth.tenantId, async (tx) => {
      await this.own(tx, auth, id);
      await tx.many('DELETE FROM report_schedules WHERE id = $1', [id]);
      await audit(tx, auth, 'report_schedule.delete', 'report_schedule', id);
    });
  }
  /** Produit tout de suite un exemplaire, sans changer la programmation. */
  @Post('schedules/:id/run') @Require('reports:read')
  now(@CurrentAuth() auth: Auth, @Id() id: string) {
    return this.db.tenant(auth.tenantId, async (tx) => ({ id: await produce(tx, await this.own(tx, auth, id)) }));
  }
  private async own(tx: any, auth: Auth, id: string) { return found(await tx.one('SELECT * FROM report_schedules WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, auth.userId])) as any; }
}
