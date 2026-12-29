-- Leads : contacts entrants, avant leur conversion en entreprise, contact et prospect.
CREATE TABLE lead_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  points jsonb NOT NULL,
  checklist jsonb NOT NULL,                    -- [{key, label, required}] ; label NULL : libellé traduit par l'interface
  response_hours integer NOT NULL DEFAULT 24 CHECK (response_hours BETWEEN 1 AND 720),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE lead_forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(120) NOT NULL,
  channel varchar(20) NOT NULL DEFAULT 'website',
  language varchar(2) NOT NULL CHECK (language IN ('fr','ar','en')),
  title varchar(200) NOT NULL,
  intro text,
  consent_text varchar(500) NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  views integer NOT NULL DEFAULT 0,
  submissions integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

-- Première règle active dont toutes les conditions sont remplies ; tour de rôle entre ses responsables.
CREATE TABLE lead_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(120) NOT NULL,
  position integer NOT NULL,
  channels text[] NOT NULL DEFAULT '{}',
  countries char(2)[] NOT NULL DEFAULT '{}',
  assignees uuid[] NOT NULL CHECK (cardinality(assignees) BETWEEN 1 AND 20),
  turn integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  channel varchar(20) NOT NULL CHECK (channel IN ('website','ads','social','trade_show','referral','phone','partner','other')),
  form_id uuid,
  campaign jsonb NOT NULL DEFAULT '{}',        -- utm_source, utm_medium, utm_campaign
  full_name varchar(200) NOT NULL,
  company_name varchar(255),
  job_title varchar(200),
  email varchar(254),
  phone varchar(20),
  country_code char(2) REFERENCES countries(code),
  message text,
  consent_text varchar(500), consent_at timestamptz,
  status varchar(12) NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','converted','disqualified')),
  disqualify_reason varchar(500),
  assigned_to uuid,
  points integer NOT NULL DEFAULT 0,
  checks text[] NOT NULL DEFAULT '{}',
  first_response_at timestamptz,
  closed_at timestamptz,
  prospect_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status <> 'disqualified' OR disqualify_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, form_id) REFERENCES lead_forms(tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id) ON DELETE SET NULL (prospect_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON leads (tenant_id, status, points DESC);
CREATE INDEX ON leads (tenant_id, assigned_to);
CREATE INDEX ON leads (tenant_id, lower(email));
CREATE INDEX ON leads (tenant_id, phone);

CREATE TABLE lead_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  type varchar(20) NOT NULL CHECK (type IN ('received','resubmitted','assigned','note','call','meeting','no_answer','not_interested','converted','disqualified','reopened')),
  content text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON lead_events (tenant_id, lead_id, id);

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['lead_settings','lead_forms','lead_rules','leads','lead_events']) t;

DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO lead_settings (tenant_id, points, checklist) VALUES (t,
      '{"professional_email":10,"free_email":-5,"phone":5,"company":10,"message":10,"referral":20,"resubmitted":10,"call":10,"meeting":25,"no_answer":-5,"not_interested":-30}',
      '[{"key":"need","label":null,"required":true},{"key":"decision_maker","label":null,"required":false},{"key":"budget","label":null,"required":false},{"key":"timing","label":null,"required":false}]');
    INSERT INTO role_permissions (tenant_id, role_id, permission)
      SELECT t, id, 'leads:manage' FROM roles WHERE key IN ('tenant_admin','sales_director','sales_manager') ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
