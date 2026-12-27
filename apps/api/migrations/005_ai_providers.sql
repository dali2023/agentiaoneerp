-- Fournisseur d'IA et clé propres à chaque organisation.
CREATE TABLE ai_providers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  provider varchar(20) NOT NULL CHECK (provider IN ('openai','qwen','gemini')),
  region varchar(20),
  model varchar(120) NOT NULL,
  fast_model varchar(120),
  price_input numeric(10,4) CHECK (price_input >= 0),     -- USD par million de jetons
  price_output numeric(10,4) CHECK (price_output >= 0),
  key_ciphertext text NOT NULL,                           -- AES-256-GCM, lié à l'organisation et au fournisseur
  key_hint varchar(4) NOT NULL,                           -- quatre derniers caractères, pour la reconnaître
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, provider)
);
SELECT enable_tenant_rls('ai_providers');

-- NULL : modèle défini par le serveur, s'il existe.
ALTER TABLE ai_settings ADD COLUMN active_provider varchar(20);
ALTER TABLE ai_settings ADD FOREIGN KEY (tenant_id, active_provider) REFERENCES ai_providers(tenant_id, provider);

-- Clés réservées aux administrateurs de l'organisation.
DO $$
DECLARE t uuid;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    INSERT INTO role_permissions (tenant_id, role_id, permission) SELECT t, id, 'ai:credentials' FROM roles WHERE key = 'tenant_admin' ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
