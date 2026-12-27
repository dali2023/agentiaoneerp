-- Référentiels et CRM.
CREATE TABLE countries (
  code char(2) PRIMARY KEY,
  name_fr varchar(80) NOT NULL, name_ar varchar(80) NOT NULL, name_en varchar(80) NOT NULL,
  region varchar(40) NOT NULL
);
INSERT INTO countries VALUES
 ('TN','Tunisie','تونس','Tunisia','north_africa'),
 ('DZ','Algérie','الجزائر','Algeria','north_africa'),
 ('MA','Maroc','المغرب','Morocco','north_africa'),
 ('LY','Libye','ليبيا','Libya','north_africa'),
 ('EG','Égypte','مصر','Egypt','north_africa'),
 ('CD','RD Congo','جمهورية الكونغو الديمقراطية','DR Congo','central_africa'),
 ('CM','Cameroun','الكاميرون','Cameroon','central_africa'),
 ('GA','Gabon','الغابون','Gabon','central_africa'),
 ('CG','Congo','الكونغو','Congo','central_africa'),
 ('KE','Kenya','كينيا','Kenya','east_africa'),
 ('RW','Rwanda','رواندا','Rwanda','east_africa'),
 ('UG','Ouganda','أوغندا','Uganda','east_africa'),
 ('TZ','Tanzanie','تنزانيا','Tanzania','east_africa'),
 ('SN','Sénégal','السنغال','Senegal','west_africa'),
 ('CI','Côte d''Ivoire','ساحل العاج','Côte d''Ivoire','west_africa'),
 ('BJ','Bénin','بنين','Benin','west_africa');

CREATE TABLE sectors (
  key varchar(40) PRIMARY KEY,
  name_fr varchar(80) NOT NULL, name_ar varchar(80) NOT NULL, name_en varchar(80) NOT NULL
);
INSERT INTO sectors VALUES
 ('public','Secteur public','القطاع العام','Public sector'),
 ('education','Éducation','التعليم','Education'),
 ('health','Santé','الصحة','Health'),
 ('industry','Industrie','الصناعة','Industry'),
 ('agriculture','Agriculture','الفلاحة','Agriculture'),
 ('retail','Commerce et distribution','التجارة والتوزيع','Retail and distribution'),
 ('finance','Banque et assurance','البنوك والتأمين','Banking and insurance'),
 ('energy','Énergie','الطاقة','Energy'),
 ('transport','Transport et logistique','النقل واللوجستيك','Transport and logistics'),
 ('construction','BTP','البناء والأشغال العامة','Construction'),
 ('technology','Technologies','التكنولوجيا','Technology'),
 ('tourism','Tourisme','السياحة','Tourism'),
 ('services','Services','الخدمات','Services'),
 ('other','Autre','أخرى','Other');

CREATE TABLE markets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(200) NOT NULL,
  description text,
  country_codes char(2)[] NOT NULL DEFAULT '{}',
  sector_keys varchar(40)[] NOT NULL DEFAULT '{}',
  keywords text[] NOT NULL DEFAULT '{}',
  is_priority boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, name)
);

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name varchar(255) NOT NULL,
  normalized_name varchar(255) NOT NULL,
  country_code char(2) REFERENCES countries(code),
  sector_key varchar(40) REFERENCES sectors(key),
  city varchar(120),
  website text,
  domain varchar(253),
  company_type varchar(30) CHECK (company_type IN ('public','private','association','other')),
  description text,
  -- Provenance (cahier des charges 8.5)
  source_url text,
  source_method varchar(20) NOT NULL DEFAULT 'manual' CHECK (source_method IN ('manual','import','agent')),
  verification_status varchar(20) NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('confirmed','estimated','unverified','unknown')),
  collected_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX ON companies (tenant_id, created_at DESC);
CREATE INDEX ON companies (tenant_id, domain);
CREATE INDEX ON companies (tenant_id, normalized_name);
CREATE INDEX ON companies USING gin (normalized_name gin_trgm_ops);

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  company_id uuid NOT NULL,
  full_name varchar(200) NOT NULL,
  job_title varchar(200),
  email varchar(254),
  phone varchar(30),
  source_url text,
  source_method varchar(20) NOT NULL DEFAULT 'manual' CHECK (source_method IN ('manual','import','agent')),
  verification_status varchar(20) NOT NULL DEFAULT 'unverified' CHECK (verification_status IN ('confirmed','estimated','unverified','unknown')),
  collected_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, email),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE prospects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  company_id uuid NOT NULL,
  market_id uuid,
  status varchar(20) NOT NULL DEFAULT 'detected' CHECK (status IN ('detected','to_qualify','qualified','watch','disqualified')),
  needs text,
  score numeric(5,2) CHECK (score BETWEEN 0 AND 100),
  grade char(1) CHECK (grade IN ('A','B','C','D')),
  score_confidence numeric(5,2) CHECK (score_confidence BETWEEN 0 AND 100),
  assigned_to uuid,
  next_action_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  FOREIGN KEY (tenant_id, market_id) REFERENCES markets(tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON prospects (tenant_id, status);
CREATE INDEX ON prospects (tenant_id, assigned_to);
CREATE INDEX ON prospects (tenant_id, score DESC NULLS LAST);

CREATE TABLE scoring_configs (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  weights jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Évaluation courante de chaque critère ; une absence de ligne = donnée manquante.
CREATE TABLE prospect_assessments (
  tenant_id uuid NOT NULL,
  prospect_id uuid NOT NULL,
  criterion varchar(30) NOT NULL CHECK (criterion IN ('fit','need','financial','decision_maker','project','strategic')),
  value smallint NOT NULL CHECK (value BETWEEN 0 AND 100),
  status varchar(20) NOT NULL CHECK (status IN ('confirmed','estimated','unverified')),
  evidence text,
  source_url text,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prospect_id, criterion),
  CHECK (status <> 'confirmed' OR length(trim(coalesce(evidence, ''))) > 0),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id) ON DELETE CASCADE
);

-- Historique immuable : chaque calcul garde ses pondérations et ses justificatifs.
CREATE TABLE prospect_scores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  prospect_id uuid NOT NULL,
  score numeric(5,2) NOT NULL,
  grade char(1) NOT NULL,
  confidence numeric(5,2) NOT NULL,
  breakdown jsonb NOT NULL,
  missing text[] NOT NULL,
  computed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON prospect_scores (tenant_id, prospect_id, created_at DESC);

CREATE TABLE pipeline_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key varchar(40) NOT NULL,
  name varchar(80),            -- libellé personnalisé ; NULL = traduction standard de la clé
  position smallint NOT NULL,
  kind varchar(10) NOT NULL CHECK (kind IN ('open','won','lost','watch')),
  probability smallint NOT NULL CHECK (probability BETWEEN 0 AND 100),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, key)
);

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prospect_id uuid NOT NULL,
  title varchar(255) NOT NULL,
  stage_id uuid NOT NULL,
  amount numeric(15,3) CHECK (amount >= 0),
  currency char(3) NOT NULL DEFAULT 'TND',
  probability smallint NOT NULL CHECK (probability BETWEEN 0 AND 100),
  expected_close_on date,
  loss_reason text,
  assigned_to uuid,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id),
  FOREIGN KEY (tenant_id, stage_id) REFERENCES pipeline_stages(tenant_id, id),
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON opportunities (tenant_id, stage_id);
CREATE INDEX ON opportunities (tenant_id, prospect_id);
CREATE INDEX ON opportunities (tenant_id, assigned_to);

CREATE TABLE activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prospect_id uuid NOT NULL,
  opportunity_id uuid,
  type varchar(20) NOT NULL CHECK (type IN ('note','call','meeting','email','stage_change')),
  content text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, opportunity_id) REFERENCES opportunities(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON activities (tenant_id, prospect_id, occurred_at DESC);

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prospect_id uuid,
  title varchar(255) NOT NULL,
  due_at timestamptz,
  status varchar(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  assigned_to uuid NOT NULL,
  created_by uuid,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, prospect_id) REFERENCES prospects(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES users(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX ON tasks (tenant_id, assigned_to, status, due_at);
