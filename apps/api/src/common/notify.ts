import type { Tx } from '../database/db.js';

/** dedupe : la même alerte n'arrive qu'une fois à chaque personne. */
export const notify = (tx: Tx, tenantId: string, userIds: string[], type: string, dedupe: string, data: object) => tx.many(
  'INSERT INTO notifications (tenant_id, user_id, type, dedupe_key, data) SELECT $1, u, $3, $4, $5 FROM unnest($2::uuid[]) u ON CONFLICT DO NOTHING', [tenantId, userIds, type, dedupe, JSON.stringify(data)]);
