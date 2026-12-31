-- Recherche d'entreprises par mots-clés (web ou Google Maps), à transformer en leads.
CREATE TABLE search_providers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider varchar(20) NOT NULL CHECK (provider IN ('google','brave')),
  key_ciphertext text NOT NULL,
  key_hint varchar(4) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, provider)
);

CREATE TABLE lead_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  source varchar(10) NOT NULL CHECK (source IN ('maps','web')),
  keywords text[] NOT NULL CHECK (cardinality(keywords) BETWEEN 1 AND 5),
  place varchar(120),
  country_code char(2) REFERENCES countries(code),
  max_results integer NOT NULL CHECK (max_results BETWEEN 1 AND 60),
  status varchar(10) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','success','partial','failed','cancelled')),
  error_code varchar(30),
  requests integer NOT NULL DEFAULT 0,         -- appels facturables au fournisseur
  already_known integer NOT NULL DEFAULT 0,    -- déjà traités lors d'une recherche précédente
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON lead_searches (tenant_id, created_at DESC);

-- Les conditions de Google interdisent de conserver ses contenus, sauf l'identifiant du lieu.
-- Nom, email et téléphone viennent donc toujours du site de l'entreprise (source_url).
CREATE TABLE lead_finds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  search_id uuid NOT NULL,
  position integer NOT NULL,
  place_id varchar(300),
  site varchar(253),
  name varchar(200),
  normalized_name varchar(255),
  emails text[] NOT NULL DEFAULT '{}',
  phones text[] NOT NULL DEFAULT '{}',
  source_url varchar(2000),
  status varchar(10) NOT NULL CHECK (status IN ('pending','accepted','rejected','unusable')),
  reason varchar(20),                          -- pourquoi elle n'est pas exploitable
  lead_id uuid,
  decided_by uuid,
  decided_at timestamptz,
  FOREIGN KEY (tenant_id, search_id) REFERENCES lead_searches(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads(tenant_id, id) ON DELETE SET NULL (lead_id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES users(tenant_id, id),
  CHECK (status = 'unusable' OR (name IS NOT NULL AND source_url IS NOT NULL)),
  CHECK (place_id IS NOT NULL OR site IS NOT NULL),
  UNIQUE (tenant_id, search_id, place_id), UNIQUE (tenant_id, search_id, site)
);
CREATE INDEX ON lead_finds (tenant_id, site);
CREATE INDEX ON lead_finds (tenant_id, place_id);
SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY['search_providers','lead_searches','lead_finds']) t;

ALTER TABLE leads ADD COLUMN source_url varchar(2000);
ALTER TABLE leads DROP CONSTRAINT leads_channel_check;
ALTER TABLE leads ADD CONSTRAINT leads_channel_check CHECK (channel IN ('website','ads','social','trade_show','referral','phone','partner','search','other'));
