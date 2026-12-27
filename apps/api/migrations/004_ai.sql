-- Agents IA : sources autorisées, missions, traces, propositions.
CREATE TABLE ai_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  business_profile text,                       -- offre et client idéal, donnés aux agents
  monthly_token_limit integer NOT NULL DEFAULT 2000000 CHECK (monthly_token_limit >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE data_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(200) NOT NULL,
  url text NOT NULL,
  country_code char(2) REFERENCES countries(code),
  is_active boolean NOT NULL DEFAULT true,
  last_checked_at timestamptz,
  last_status varchar(40),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, url)
);

CREATE TABLE ai_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  created_by uuid NOT NULL,
  agent_type varchar(40) NOT NULL,
  objective text NOT NULL,
  input jsonb NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','success','partial','failed','cancelled')),
  error_code varchar(60),
  warnings jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON ai_tasks (tenant_id, created_at DESC);

-- Étapes visibles : pages lues ou refusées, dédoublonnage, etc.
CREATE TABLE ai_task_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent varchar(40) NOT NULL,
  type varchar(40) NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES ai_tasks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON ai_task_events (tenant_id, task_id, id);

-- Un enregistrement par appel au modèle : coût, latence, erreurs.
CREATE TABLE ai_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent varchar(40) NOT NULL,
  model varchar(120) NOT NULL,
  prompt_version varchar(40) NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cost_usd numeric(12,6),                      -- NULL si aucun tarif n'est configuré
  latency_ms integer NOT NULL,
  error_code varchar(60),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, task_id) REFERENCES ai_tasks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON ai_runs (tenant_id, created_at);
CREATE INDEX ON ai_runs (tenant_id, task_id);

-- Propositions des agents : rien n'entre dans le CRM sans décision humaine.
CREATE TABLE ai_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  name varchar(255) NOT NULL,
  normalized_name varchar(255) NOT NULL,
  country_code char(2) REFERENCES countries(code),
  sector_key varchar(40) REFERENCES sectors(key),
  city varchar(120),
  website text,
  company_type varchar(30),
  description text,
  excerpt text NOT NULL,                       -- passage de la page qui cite l'organisation
  source_url text NOT NULL,
  contacts jsonb NOT NULL DEFAULT '[]',
  assessments jsonb NOT NULL DEFAULT '[]',
  score numeric(5,2), grade char(1), score_confidence numeric(5,2),
  duplicate_of uuid,
  duplicate_match varchar(10) CHECK (duplicate_match IN ('exact','probable')),
  status varchar(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  decided_by uuid,
  decided_at timestamptz,
  prospect_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (task_id, normalized_name),
  FOREIGN KEY (tenant_id, task_id) REFERENCES ai_tasks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, duplicate_of) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users(tenant_id, id)
);

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY[
  'ai_settings','data_sources','ai_tasks','ai_task_events','ai_runs','ai_candidates']) t;
REVOKE UPDATE, DELETE ON ai_task_events, ai_runs FROM oneai_app;

-- Organisations existantes : réglages et nouvelles permissions.
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO ai_settings (tenant_id) VALUES (t);
    INSERT INTO role_permissions (tenant_id, role_id, permission)
      SELECT t, r.id, p.permission FROM roles r JOIN (VALUES
        ('tenant_admin','ai:run'),('tenant_admin','ai:manage'),('sales_director','ai:run'),('sales_director','ai:manage'),
        ('sales_manager','ai:run'),('sales_manager','ai:manage'),('intelligence_analyst','ai:run'),('intelligence_analyst','ai:manage'),
        ('sales_rep','ai:run')) AS p(role_key, permission) ON p.role_key = r.key
      ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
