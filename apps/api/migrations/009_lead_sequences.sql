-- Relances des leads : séquences d'emails préparées automatiquement, jamais envoyées sans approbation.
CREATE TABLE lead_sequences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(120) NOT NULL,
  language varchar(2) NOT NULL CHECK (language IN ('fr','ar','en')),
  steps jsonb NOT NULL,                        -- [{delayDays, mode: template|ai, subject, body, instructions}]
  auto_on varchar(12) CHECK (auto_on IN ('new','no_answer')),  -- NULL : démarrage par une personne
  auto_since timestamptz NOT NULL DEFAULT now(),               -- les leads plus anciens ne démarrent jamais seuls
  channels text[] NOT NULL DEFAULT '{}',
  min_points integer,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);

CREATE TABLE lead_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  sequence_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','stopped')),
  step integer NOT NULL DEFAULT 0,             -- étape à préparer, ou en attente d'envoi
  next_at timestamptz,                         -- NULL : l'email de l'étape est préparé et attend une personne
  stop_reason varchar(20),
  started_by uuid,                             -- NULL : démarrage automatique
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, sequence_id) REFERENCES lead_sequences(tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, started_by) REFERENCES users(tenant_id, id)
);
CREATE UNIQUE INDEX one_active_enrollment ON lead_enrollments (tenant_id, lead_id) WHERE status = 'active';
CREATE INDEX ON lead_enrollments (tenant_id, next_at) WHERE status = 'active';
CREATE INDEX ON lead_enrollments (tenant_id, sequence_id);

-- Un email s'adresse à un contact de prospect ou à un lead. Ni l'un ni l'autre : lead effacé, contenu vidé.
ALTER TABLE messages ALTER COLUMN prospect_id DROP NOT NULL, ALTER COLUMN contact_id DROP NOT NULL,
  ADD COLUMN lead_id uuid, ADD COLUMN enrollment_id uuid, ADD COLUMN step integer,
  DROP CONSTRAINT messages_status_check,
  ADD CONSTRAINT messages_status_check CHECK (status IN ('drafting','draft','pending','approved','sending','sent','failed','uncertain','rejected','cancelled')),
  ADD CHECK (num_nonnulls(prospect_id, lead_id) <= 1), ADD CHECK ((prospect_id IS NULL) = (contact_id IS NULL)),
  ADD FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, id) ON DELETE SET NULL (lead_id),
  ADD FOREIGN KEY (tenant_id, enrollment_id) REFERENCES lead_enrollments(tenant_id, id) ON DELETE SET NULL (enrollment_id);
CREATE INDEX ON messages (tenant_id, lead_id);
CREATE UNIQUE INDEX one_message_per_step ON messages (tenant_id, enrollment_id, step);

ALTER TABLE lead_events DROP CONSTRAINT lead_events_type_check, ADD CONSTRAINT lead_events_type_check CHECK (type IN
  ('received','resubmitted','assigned','note','call','meeting','no_answer','not_interested','converted','disqualified','reopened','email','replied','sequence_started','sequence_stopped'));

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['lead_sequences','lead_enrollments']) t;

DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE lead_settings SET points = '{"replied":20}'::jsonb || points;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
