-- Socle multi-tenant, identité, audit.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Tenant courant, posé par transaction. NULL => aucune ligne visible.
CREATE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(200) NOT NULL,
  slug varchar(100) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  status varchar(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  default_language char(2) NOT NULL DEFAULT 'fr' CHECK (default_language IN ('fr','ar','en')),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Super Admin SaaS : hors de tout tenant.
CREATE TABLE platform_admins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email varchar(254) NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email varchar(254) NOT NULL CHECK (email = lower(email)),
  full_name varchar(200) NOT NULL,
  password_hash text NOT NULL,
  language char(2) NOT NULL DEFAULT 'fr' CHECK (language IN ('fr','ar','en')),
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, email)
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key varchar(50) NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, key)
);

CREATE TABLE role_permissions (
  tenant_id uuid NOT NULL,
  role_id uuid NOT NULL,
  permission varchar(60) NOT NULL,
  PRIMARY KEY (role_id, permission),
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE user_roles (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role_id uuid NOT NULL,
  PRIMARY KEY (user_id, role_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, role_id) REFERENCES roles(tenant_id, id) ON DELETE CASCADE
);

-- Sessions : seul le hash du jeton de renouvellement est conservé.
CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  family_id uuid NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX ON refresh_tokens (tenant_id, user_id);
CREATE INDEX ON refresh_tokens (tenant_id, family_id);

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid,
  action varchar(80) NOT NULL,
  entity_type varchar(50),
  entity_id uuid,
  details jsonb NOT NULL DEFAULT '{}',
  request_id varchar(64),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (tenant_id, created_at DESC);
CREATE INDEX ON audit_logs (tenant_id, entity_type, entity_id);

-- Seules lectures possibles hors contexte tenant (connexion, administration SaaS).
CREATE FUNCTION tenant_by_slug(p_slug text) RETURNS TABLE (id uuid, status varchar)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT t.id, t.status FROM tenants t WHERE t.slug = p_slug $$;

CREATE FUNCTION platform_list_tenants()
RETURNS TABLE (id uuid, name varchar, slug varchar, status varchar, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS
$$ SELECT t.id, t.name, t.slug, t.status, t.created_at FROM tenants t ORDER BY t.created_at DESC $$;
