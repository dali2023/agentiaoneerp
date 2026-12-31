import { notify } from '../common/notify.js';
import type { Db, Tx } from '../database/db.js';
import { buildReport } from './report.js';

/** Produit le rapport avec les droits actuels du destinataire. Quotidien : la veille ; hebdomadaire : les 7 jours précédents. */
export async function produce(tx: Tx, s: any): Promise<string | null> {
  const u = await tx.one(`SELECT coalesce(array_agg(rp.permission) FILTER (WHERE rp.permission IS NOT NULL), '{}')::text[] AS permissions FROM users u
    LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE u.id = $1 AND u.is_active GROUP BY u.id`, [s.userId]);
  if (!u?.permissions.includes('reports:read')) return null;
  const p = await tx.one("SELECT (d - $2::int)::text AS from, (d - 1)::text AS to FROM (SELECT (now() AT TIME ZONE $1)::date AS d) x", [s.timeZone, s.frequency === 'daily' ? 1 : 7]);
  const data = await buildReport(tx, { userId: s.userId, permissions: new Set(u.permissions) }, { ...p, timeZone: s.timeZone, filters: s.filters, sections: s.sections });
  const run = await tx.one('INSERT INTO report_runs (tenant_id, schedule_id, user_id, name, data) VALUES ($1,$2,$3,$4,$5) RETURNING id', [s.tenantId, s.id, s.userId, s.name, JSON.stringify(data)]);
  await notify(tx, s.tenantId, [s.userId], 'report', `report:${run.id}`, { runId: run.id, title: s.name });
  return run.id;
}

const NEXT = 'next_run_at = next_report_run(now(), time_zone, hour, weekday)';
/** Rapports dus. Après un arrêt du serveur, un seul rapport est produit, pas un par jour manqué. */
export async function runDueReports(db: Db, tenantId: string) {
  const due = await db.tenant(tenantId, (tx) => tx.many('SELECT id FROM report_schedules WHERE is_active AND next_run_at <= now() ORDER BY next_run_at'));
  for (const { id } of due) {
    try {
      await db.tenant(tenantId, async (tx) => {
        const s = await tx.one('SELECT * FROM report_schedules WHERE id = $1 AND is_active AND next_run_at <= now() FOR UPDATE SKIP LOCKED', [id]);
        if (!s) return;
        await produce(tx, s);
        await tx.many(`UPDATE report_schedules SET last_run_at = now(), last_error = NULL, ${NEXT} WHERE id = $1`, [id]);
      });
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'report', id, error: (e as Error)?.stack ?? String(e) }));
      await db.tenant(tenantId, (tx) => tx.many(`UPDATE report_schedules SET last_error = 'internal_error', ${NEXT} WHERE id = $1`, [id]));
    }
  }
}
