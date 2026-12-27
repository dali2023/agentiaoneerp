-- Isolation : toute table portant tenant_id est filtrée par PostgreSQL lui-même.
-- Les prochaines migrations doivent appeler enable_tenant_rls() pour chaque nouvelle
-- table métier ; un test échoue si l'une d'elles est oubliée.
CREATE FUNCTION enable_tenant_rls(t regclass) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO oneai_app', t);
END $$;
REVOKE ALL ON FUNCTION enable_tenant_rls(regclass) FROM PUBLIC;

SELECT enable_tenant_rls(t::regclass) FROM unnest(ARRAY[
  'users','roles','role_permissions','user_roles','refresh_tokens','audit_logs',
  'markets','companies','contacts','prospects','scoring_configs','prospect_assessments',
  'prospect_scores','pipeline_stages','opportunities','activities','tasks']) t;

-- Journaux en ajout seul pour l'application.
REVOKE UPDATE, DELETE ON audit_logs, prospect_scores FROM oneai_app;

-- tenants : pas de FORCE, les deux fonctions SECURITY DEFINER doivent pouvoir la lire.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_self ON tenants USING (id = current_tenant_id()) WITH CHECK (id = current_tenant_id());
GRANT SELECT, INSERT, UPDATE ON tenants TO oneai_app;

GRANT USAGE ON SCHEMA public TO oneai_app;
GRANT SELECT ON countries, sectors, platform_admins TO oneai_app;
REVOKE ALL ON FUNCTION tenant_by_slug(text), platform_list_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenant_by_slug(text), platform_list_tenants() TO oneai_app;
