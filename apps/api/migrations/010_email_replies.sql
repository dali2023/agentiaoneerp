-- Lecture des réponses : boîte de réception (IMAP, lecture seule) et réponses à nos emails.
CREATE TABLE mailbox_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  host varchar(253) NOT NULL, port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  security varchar(10) NOT NULL CHECK (security IN ('tls','starttls','none')),
  username varchar(254) NOT NULL,
  password_ciphertext text NOT NULL,           -- AES-256-GCM, lié à l'organisation
  folder varchar(200) NOT NULL DEFAULT 'INBOX',
  uid_validity bigint, last_uid bigint,        -- point de reprise ; NULL : relire les 30 derniers jours
  reading_since timestamptz,                   -- une seule lecture à la fois
  last_read_at timestamptz,
  last_error varchar(30), last_error_detail text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Seuls les messages rattachés à un email envoyé par l'application sont conservés.
CREATE TABLE email_replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  message_id uuid NOT NULL,
  kind varchar(10) NOT NULL CHECK (kind IN ('reply','stop','auto','bounce')),
  matched_by varchar(10) NOT NULL CHECK (matched_by IN ('reference','address')),
  dedupe_key char(64) NOT NULL,
  recipient varchar(254) NOT NULL,             -- adresse à laquelle nous avions écrit
  from_address varchar(254), from_name varchar(200),
  subject varchar(300) NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  attachments text[] NOT NULL DEFAULT '{}',    -- noms seulement
  received_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, message_id) REFERENCES messages(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON email_replies (tenant_id, message_id);
CREATE INDEX ON email_replies (tenant_id, received_at DESC);
CREATE INDEX ON email_replies (tenant_id, recipient) WHERE kind = 'bounce';

ALTER TABLE activities DROP CONSTRAINT activities_type_check, ADD CONSTRAINT activities_type_check CHECK (type IN
  ('note','call','meeting','email','stage_change','email_received','auto_reply','bounced','opted_out'));
ALTER TABLE lead_events DROP CONSTRAINT lead_events_type_check, ADD CONSTRAINT lead_events_type_check CHECK (type IN
  ('received','resubmitted','assigned','note','call','meeting','no_answer','not_interested','converted','disqualified','reopened','email','replied','sequence_started','sequence_stopped','auto_reply','bounced','opted_out'));

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['mailbox_settings','email_replies']) t;
