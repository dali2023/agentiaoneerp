-- Communication : brouillons, approbations liées au contenu exact, envoi, désinscriptions.
CREATE TABLE email_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  host varchar(253), port integer CHECK (port BETWEEN 1 AND 65535),
  security varchar(10) NOT NULL DEFAULT 'starttls' CHECK (security IN ('tls','starttls','none')),
  username varchar(254),
  password_ciphertext text,                    -- AES-256-GCM, lié à l'organisation
  from_name varchar(120), from_email varchar(254), reply_to varchar(254),
  signature text,
  daily_limit integer NOT NULL DEFAULT 50 CHECK (daily_limit BETWEEN 0 AND 2000),
  follow_up_days integer NOT NULL DEFAULT 7 CHECK (follow_up_days BETWEEN 1 AND 365),
  require_second_person boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prospect_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  kind varchar(20) NOT NULL CHECK (kind IN ('prospecting','follow_up')),
  language varchar(2) NOT NULL CHECK (language IN ('fr','ar','en')),
  instructions text,
  subject varchar(200) NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  ai_generated boolean NOT NULL DEFAULT false,
  rationale text,
  facts jsonb NOT NULL DEFAULT '[]',           -- éléments fournis à l'agent, avec leur source
  used_facts integer[] NOT NULL DEFAULT '{}',  -- ceux qu'il dit avoir utilisés
  status varchar(12) NOT NULL DEFAULT 'draft' CHECK (status IN ('drafting','draft','pending','approved','sending','sent','failed','uncertain','rejected')),
  error_code varchar(60),
  error_detail text,
  created_by uuid NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id),
  FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON messages (tenant_id, status, updated_at DESC);
CREATE INDEX ON messages (tenant_id, prospect_id);

-- Une approbation vaut pour un contenu et un destinataire précis : l'instantané et son empreinte.
CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  action varchar(30) NOT NULL DEFAULT 'email_send' CHECK (action IN ('email_send')),
  message_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  content_hash char(64) NOT NULL,
  risk varchar(10) NOT NULL CHECK (risk IN ('low','medium','high')),
  risk_reasons text[] NOT NULL DEFAULT '{}',
  status varchar(12) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
  note text,
  requested_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status NOT IN ('approved','rejected') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON approvals (tenant_id, status, created_at);
CREATE UNIQUE INDEX one_live_approval ON approvals (tenant_id, message_id) WHERE status IN ('pending','approved');

-- Par adresse et non par contact : l'opposition vaut pour toutes les fiches qui la portent.
CREATE TABLE email_optouts (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email varchar(254) NOT NULL,
  source varchar(20) NOT NULL CHECK (source IN ('recipient','user')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, email)
);

ALTER TABLE ai_runs ALTER COLUMN task_id DROP NOT NULL;
ALTER TABLE ai_runs ADD COLUMN message_id uuid;
ALTER TABLE ai_runs ADD FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id) ON DELETE CASCADE;
ALTER TABLE ai_runs ADD CHECK (num_nonnulls(task_id, message_id) = 1);

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['email_settings','messages','approvals','email_optouts']) t;
REVOKE DELETE ON approvals FROM oneai_app;

DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO email_settings (tenant_id) VALUES (t);
    INSERT INTO role_permissions (tenant_id, role_id, permission)
      SELECT t, id, 'messages:approve' FROM roles WHERE key IN ('tenant_admin','sales_director','sales_manager','approver')
      UNION ALL SELECT t, id, 'messages:manage' FROM roles WHERE key = 'tenant_admin' ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
