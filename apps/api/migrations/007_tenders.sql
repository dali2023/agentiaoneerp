-- Appels d'offres : surveillance des portails, documents, exigences, décisions, notifications.
CREATE TABLE monitoring_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(200) NOT NULL,
  source_ids uuid[] NOT NULL CHECK (cardinality(source_ids) BETWEEN 1 AND 20),
  keywords text[] NOT NULL DEFAULT '{}',
  countries char(2)[] NOT NULL DEFAULT '{}',
  frequency_hours integer NOT NULL DEFAULT 24 CHECK (frequency_hours IN (6,12,24,72,168)),
  is_active boolean NOT NULL DEFAULT true,
  status varchar(10) NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','queued','running')),
  status_at timestamptz NOT NULL DEFAULT now(),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz,
  last_error varchar(60),
  last_result jsonb,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);

-- Liens déjà examinés par une règle : ils ne sont ni relus ni refacturés.
CREATE TABLE monitoring_seen (
  tenant_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  url_hash char(64) NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rule_id, url_hash),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES monitoring_rules(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE tenders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  origin varchar(10) NOT NULL CHECK (origin IN ('manual','agent')),
  rule_id uuid,
  title varchar(500) NOT NULL,
  buyer varchar(255),
  reference varchar(120),
  country_code char(2) REFERENCES countries(code),
  url text,
  description text,
  published_on date,
  -- Date et heure telles que publiées, à l'heure locale de l'acheteur : aucune conversion.
  deadline_on date,
  deadline_time varchar(5) CHECK (deadline_time ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  deadline_quote text,                         -- passage qui prouve la date, NULL si saisie
  status varchar(12) NOT NULL DEFAULT 'new' CHECK (status IN ('new','go','no_go','submitted','won','lost')),
  assigned_to uuid,
  analysis_status varchar(10) NOT NULL DEFAULT 'none' CHECK (analysis_status IN ('none','queued','running','done','failed')),
  analysis_error varchar(60),
  analysis_warnings text[] NOT NULL DEFAULT '{}',
  analysis_requested_by uuid,
  analyzed_at timestamptz,
  summary text,
  score numeric(5,2), grade char(1), score_confidence numeric(5,2),
  breakdown jsonb,
  missing text[] NOT NULL DEFAULT '{}',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, url),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES monitoring_rules(tenant_id, id) ON DELETE SET NULL (rule_id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, analysis_requested_by) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON tenders (tenant_id, status, deadline_on);

CREATE TABLE tender_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  tender_id uuid NOT NULL,
  origin varchar(10) NOT NULL CHECK (origin IN ('upload','link','notice')),
  file_name varchar(255) NOT NULL,
  url text,
  doc_type varchar(5) CHECK (doc_type IN ('pdf','docx','html')),
  size_bytes integer,
  sha256 char(64),
  content bytea,                               -- NULL pour une page web et tant que le lien n'est pas lu
  pages jsonb,                                 -- [{n, text, ocr}]
  page_count integer,
  ocr_pages integer NOT NULL DEFAULT 0,
  truncated boolean NOT NULL DEFAULT false,
  status varchar(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ready','failed')),
  error_code varchar(60),
  uploaded_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tender_id, url), UNIQUE (tender_id, sha256),
  FOREIGN KEY (tenant_id, tender_id) REFERENCES tenders(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, uploaded_by) REFERENCES users(tenant_id, id)
);

CREATE TABLE tender_requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  tender_id uuid NOT NULL,
  origin varchar(10) NOT NULL CHECK (origin IN ('manual','agent')),
  kind varchar(20) NOT NULL CHECK (kind IN ('lot','administrative','technical','reference','qualification','guarantee','obligation','document')),
  label varchar(500) NOT NULL,
  quote text,                                  -- passage exact du document
  document_id uuid,
  page integer,
  ocr boolean NOT NULL DEFAULT false,
  mandatory boolean NOT NULL DEFAULT false,
  hint text,                                   -- passage de notre profil qui semble y répondre ; ne vaut pas vérification
  status varchar(15) NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','met','missing','not_applicable')),
  note text,
  checked_by uuid,
  checked_at timestamptz,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'unverified' OR checked_by IS NOT NULL),
  FOREIGN KEY (tenant_id, tender_id) REFERENCES tenders(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES tender_documents(tenant_id, id) ON DELETE SET NULL (document_id),
  FOREIGN KEY (tenant_id, checked_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON tender_requirements (tenant_id, tender_id, position);

CREATE TABLE tender_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  tender_id uuid NOT NULL,
  from_status varchar(12) NOT NULL,
  to_status varchar(12) NOT NULL,
  reason text,
  context jsonb NOT NULL,                      -- score, exigences non vérifiées et manquantes au moment de la décision
  decided_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, tender_id) REFERENCES tenders(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON tender_decisions (tenant_id, tender_id, created_at);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  type varchar(30) NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  dedupe_key varchar(120) NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, dedupe_key),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON notifications (tenant_id, user_id, created_at DESC);

-- La consommation reste comptée dans le quota quand l'objet concerné est supprimé.
ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_check, DROP CONSTRAINT ai_runs_tenant_id_message_id_fkey;
ALTER TABLE ai_runs ADD COLUMN tender_id uuid, ADD COLUMN rule_id uuid;
ALTER TABLE ai_runs ADD FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id) ON DELETE SET NULL (message_id),
  ADD FOREIGN KEY (tenant_id, tender_id) REFERENCES tenders(tenant_id, id) ON DELETE SET NULL (tender_id),
  ADD FOREIGN KEY (tenant_id, rule_id) REFERENCES monitoring_rules(tenant_id, id) ON DELETE SET NULL (rule_id),
  ADD CHECK (num_nonnulls(task_id, message_id, tender_id, rule_id) <= 1);
CREATE INDEX ON ai_runs (tenant_id, tender_id);

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY[
  'monitoring_rules','monitoring_seen','tenders','tender_documents','tender_requirements','tender_decisions','notifications']) t;
REVOKE UPDATE, DELETE ON tender_decisions FROM oneai_app;

DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO role_permissions (tenant_id, role_id, permission)
      SELECT t, id, 'tenders:read' FROM roles WHERE key IN ('tenant_admin','sales_director','sales_manager','sales_rep','intelligence_analyst','approver','viewer')
      UNION ALL SELECT t, id, 'tenders:write' FROM roles WHERE key IN ('tenant_admin','sales_director','sales_manager','sales_rep','intelligence_analyst')
      UNION ALL SELECT t, id, 'tenders:decide' FROM roles WHERE key IN ('tenant_admin','sales_director','sales_manager','approver') ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
