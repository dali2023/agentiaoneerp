-- Rapports : date de qualification, rapports programmés et rapports produits.

-- Première qualification, posée par la base quel que soit le chemin (saisie, conversion d'un lead, proposition de l'IA).
ALTER TABLE prospects ADD COLUMN qualified_at timestamptz;
CREATE FUNCTION mark_qualified() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'qualified' AND NEW.qualified_at IS NULL AND (TG_OP = 'INSERT' OR OLD.status <> 'qualified') THEN NEW.qualified_at := now(); END IF;
  RETURN NEW;
END $$;
-- Reprise : la date vient du journal ou de la conversion du lead. Sans trace, elle reste inconnue.
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE prospects p SET qualified_at = x.at FROM (
      SELECT id, min(at) AS at FROM (
        SELECT entity_id AS id, created_at AS at FROM audit_logs WHERE tenant_id = t AND action = 'prospect.update' AND details->>'status' = 'qualified'
        UNION ALL SELECT q.id, q.created_at FROM prospects q JOIN leads l ON l.prospect_id = q.id AND l.closed_at = q.created_at WHERE q.tenant_id = t AND l.tenant_id = t
      ) e GROUP BY id) x
    WHERE p.tenant_id = t AND p.id::text = x.id::text;
  END LOOP;
END $$;
CREATE TRIGGER prospects_qualified BEFORE INSERT OR UPDATE OF status ON prospects FOR EACH ROW EXECUTE FUNCTION mark_qualified();
CREATE INDEX ON prospects (tenant_id, created_at);
CREATE INDEX ON opportunities (tenant_id, closed_at);

/* Prochain passage après « since », à l'heure locale choisie ; weekday : 1 lundi à 7 dimanche, NULL chaque jour. */
CREATE FUNCTION next_report_run(since timestamptz, tz text, at_hour int, weekday int) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT min(at) FROM (
    SELECT (d::date + make_time(at_hour, 0, 0)) AT TIME ZONE tz AS at
    FROM generate_series((since AT TIME ZONE tz)::date::timestamp, (since AT TIME ZONE tz)::date::timestamp + interval '8 days', interval '1 day') d
    WHERE weekday IS NULL OR extract(isodow FROM d) = weekday) x
  WHERE at > since
$$;

CREATE TABLE report_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,                       -- seul destinataire, dans l'application
  name varchar(120) NOT NULL,
  frequency varchar(10) NOT NULL CHECK (frequency IN ('daily','weekly')),
  weekday smallint CHECK (weekday BETWEEN 1 AND 7),
  hour smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  time_zone varchar(64) NOT NULL,
  sections text[] NOT NULL CHECK (cardinality(sections) > 0),
  filters jsonb NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  next_run_at timestamptz NOT NULL,
  last_run_at timestamptz,
  last_error varchar(30),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((frequency = 'weekly') = (weekday IS NOT NULL)),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
CREATE TABLE report_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  schedule_id uuid,
  user_id uuid NOT NULL,
  name varchar(120) NOT NULL,
  data jsonb NOT NULL,                         -- chiffres figés au moment du rapport
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES report_schedules(tenant_id, id) ON DELETE SET NULL (schedule_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON report_runs (tenant_id, user_id, created_at DESC);
SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['report_schedules','report_runs']) t;
