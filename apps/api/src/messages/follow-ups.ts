import type { Where } from '../common/http.js';

/** Prospects à relancer : date de prochaine action dépassée ou, sans date, aucune activité depuis le délai choisi. */
export const FOLLOW_UPS = `prospects p JOIN companies c ON c.id = p.company_id CROSS JOIN email_settings s
        CROSS JOIN LATERAL (SELECT max(occurred_at) AS last_at FROM activities a WHERE a.prospect_id = p.id) l
        CROSS JOIN LATERAL (SELECT count(*) AS total, count(*) FILTER (WHERE g.kind NOT IN ('won','lost')) AS live, coalesce(bool_or(g.key = 'proposal'), false) AS proposal FROM opportunities x JOIN pipeline_stages g ON g.id = x.stage_id WHERE x.prospect_id = p.id) o`;
export const toFollowUp = (where: Where) => where
  .add("p.status <> 'disqualified'").add('CASE WHEN p.next_action_at IS NULL THEN coalesce(l.last_at, p.created_at) < now() - make_interval(days => s.follow_up_days) ELSE p.next_action_at < now() END')
  .add("NOT EXISTS (SELECT 1 FROM messages m WHERE m.prospect_id = p.id AND m.status IN ('drafting','draft','pending','approved','sending','uncertain'))")
  .add('(o.total = 0 OR o.live > 0)'); // affaires toutes gagnées ou perdues : plus rien à relancer
