-- ============================================================================
-- MoraVoz 2.0 — Migration 0001: Modelo de Domínio Principal (Etapa 4.1)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisito: `infrastructure/postgres/init/00-multi-tenant-foundation.sql`.
--
-- Tabelas criadas no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.organizations              (condomínios / empreendimentos)
--   2. moravoz_core.units                      (casas / apartamentos / lotes)
--   3. moravoz_core.users                      (identidade global de conta)
--   4. moravoz_core.organization_memberships   (vínculo N:N usuário <-> org/unidade + papel)
--   5. moravoz_core.gate_devices               (dispositivos ESP32 / relés / portões)
--
-- Garantias estruturais:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY em TODAS as tabelas.
--   - Chaves estrangeiras compostas `(tenant_id, id)` para impedir vínculos cross-tenant.
--   - Privilégios mínimos explícitos para `moravoz_app` e `moravoz_global_admin`.
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- Garante que a migration só seja executada pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0001 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- Função de trigger para atualização automática de updated_at com search_path fixo
CREATE OR REPLACE FUNCTION moravoz_core.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.set_updated_at() FROM PUBLIC;

-- ============================================================================
-- 1. ORGANIZATIONS (Condomínios / Empreendimentos — Entidade Raiz de Tenant)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 2 AND 160),
  slug TEXT NOT NULL CHECK (
    slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
    AND pg_catalog.length(slug) BETWEEN 2 AND 80
  ),
  document_number TEXT NULL CHECK (
    document_number IS NULL
    OR document_number ~ '^[0-9A-Za-z.-]{8,32}$'
  ),
  organization_type TEXT NOT NULL DEFAULT 'condominium' CHECK (
    organization_type IN (
      'condominium',
      'residential_complex',
      'commercial_building',
      'enterprise'
    )
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'suspended', 'archived')
  ),
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo' CHECK (
    pg_catalog.length(pg_catalog.btrim(timezone)) BETWEEN 3 AND 64
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_organizations_slug UNIQUE (slug)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_organizations_document_number
  ON moravoz_core.organizations (document_number)
  WHERE document_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_organizations_status
  ON moravoz_core.organizations (status);

DROP TRIGGER IF EXISTS trg_organizations_set_updated_at ON moravoz_core.organizations;
CREATE TRIGGER trg_organizations_set_updated_at
  BEFORE UPDATE ON moravoz_core.organizations
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.organizations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS organizations_select_policy ON moravoz_core.organizations;
CREATE POLICY organizations_select_policy ON moravoz_core.organizations
  FOR SELECT
  USING (moravoz_core.can_access_tenant(id));

DROP POLICY IF EXISTS organizations_update_policy ON moravoz_core.organizations;
CREATE POLICY organizations_update_policy ON moravoz_core.organizations
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(id))
  WITH CHECK (moravoz_core.can_access_tenant(id));

DROP POLICY IF EXISTS organizations_insert_global_only_policy ON moravoz_core.organizations;
CREATE POLICY organizations_insert_global_only_policy ON moravoz_core.organizations
  FOR INSERT
  WITH CHECK (moravoz_core.is_global_admin_scope());

DROP POLICY IF EXISTS organizations_delete_global_only_policy ON moravoz_core.organizations;
CREATE POLICY organizations_delete_global_only_policy ON moravoz_core.organizations
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. UNITS (Casas / Apartamentos / Lotes vinculados à Organization)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  code TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(code)) BETWEEN 1 AND 40),
  block_label TEXT NULL CHECK (
    block_label IS NULL
    OR pg_catalog.length(pg_catalog.btrim(block_label)) BETWEEN 1 AND 40
  ),
  floor_label TEXT NULL CHECK (
    floor_label IS NULL
    OR pg_catalog.length(pg_catalog.btrim(floor_label)) BETWEEN 1 AND 20
  ),
  unit_type TEXT NOT NULL DEFAULT 'apartment' CHECK (
    unit_type IN ('apartment', 'house', 'lot', 'commercial_room', 'common_area')
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'inactive', 'archived')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Chave única composta para permitir FKs compostas anti-cross-tenant
  CONSTRAINT uq_units_tenant_id_id UNIQUE (tenant_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_units_tenant_block_code
  ON moravoz_core.units (
    tenant_id,
    pg_catalog.lower(COALESCE(pg_catalog.btrim(block_label), '')),
    pg_catalog.lower(pg_catalog.btrim(code))
  );

CREATE INDEX IF NOT EXISTS idx_units_tenant_status
  ON moravoz_core.units (tenant_id, status);

DROP TRIGGER IF EXISTS trg_units_set_updated_at ON moravoz_core.units;
CREATE TRIGGER trg_units_set_updated_at
  BEFORE UPDATE ON moravoz_core.units
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.units ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.units FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS units_tenant_isolation_policy ON moravoz_core.units;
CREATE POLICY units_tenant_isolation_policy ON moravoz_core.units
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 3. USERS (Identidade Global de Conta — multi-organização via memberships)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(full_name)) BETWEEN 2 AND 160),
  email TEXT NOT NULL CHECK (
    email = pg_catalog.lower(pg_catalog.btrim(email))
    AND pg_catalog.length(email) BETWEEN 5 AND 254
    AND pg_catalog.strpos(email, '@') > 1
  ),
  phone_e164 TEXT NULL CHECK (
    phone_e164 IS NULL
    OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'
  ),
  -- Reservado para futura etapa de autenticação (hash seguro; nunca texto plano)
  password_hash TEXT NULL CHECK (
    password_hash IS NULL
    OR pg_catalog.length(password_hash) >= 20
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('invited', 'active', 'suspended', 'archived')
  ),
  email_verified_at TIMESTAMPTZ NULL,
  last_login_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_users_email UNIQUE (email)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_phone_e164
  ON moravoz_core.users (phone_e164)
  WHERE phone_e164 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_status
  ON moravoz_core.users (status);

DROP TRIGGER IF EXISTS trg_users_set_updated_at ON moravoz_core.users;
CREATE TRIGGER trg_users_set_updated_at
  BEFORE UPDATE ON moravoz_core.users
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.users FORCE ROW LEVEL SECURITY;

-- ============================================================================
-- 4. ORGANIZATION_MEMBERSHIPS (Vínculo Usuário <-> Organization/Unit + Papel)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.organization_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  unit_id UUID NULL,
  role TEXT NOT NULL CHECK (
    role IN (
      'org_admin',
      'syndic',
      'doorman',
      'technician',
      'resident_owner',
      'resident',
      'dependent'
    )
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('invited', 'active', 'suspended', 'revoked')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FK composta garante matematicamente que unit_id pertence ao mesmo tenant_id
  CONSTRAINT fk_memberships_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  -- Papéis de moradia exigem unidade vinculada; papéis de gestão/operação podem ser globais à org
  CONSTRAINT chk_memberships_resident_requires_unit CHECK (
    role NOT IN ('resident_owner', 'resident', 'dependent')
    OR unit_id IS NOT NULL
  ),
  CONSTRAINT uq_memberships_tenant_id_id UNIQUE (tenant_id, id)
);

-- Evita duplicidade do mesmo papel organizacional (sem unidade) para o mesmo usuário na mesma org
CREATE UNIQUE INDEX IF NOT EXISTS uq_memberships_org_role_without_unit
  ON moravoz_core.organization_memberships (tenant_id, user_id, role)
  WHERE unit_id IS NULL;

-- Evita duplicidade do mesmo papel na mesma unidade para o mesmo usuário na mesma org
CREATE UNIQUE INDEX IF NOT EXISTS uq_memberships_org_unit_role
  ON moravoz_core.organization_memberships (tenant_id, user_id, unit_id, role)
  WHERE unit_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memberships_user_tenant
  ON moravoz_core.organization_memberships (user_id, tenant_id);

CREATE INDEX IF NOT EXISTS idx_memberships_tenant_unit
  ON moravoz_core.organization_memberships (tenant_id, unit_id)
  WHERE unit_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memberships_tenant_status
  ON moravoz_core.organization_memberships (tenant_id, status);

DROP TRIGGER IF EXISTS trg_memberships_set_updated_at ON moravoz_core.organization_memberships;
CREATE TRIGGER trg_memberships_set_updated_at
  BEFORE UPDATE ON moravoz_core.organization_memberships
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.organization_memberships FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memberships_tenant_isolation_policy ON moravoz_core.organization_memberships;
CREATE POLICY memberships_tenant_isolation_policy ON moravoz_core.organization_memberships
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- Políticas RLS de `users` (definidas após `organization_memberships`):
-- - `SELECT`: global_admin vê todos; tenant (`moravoz_app`) vê EXCLUSIVAMENTE usuários com vínculo na org ativa.
-- - `INSERT`/`UPDATE`/`DELETE`: restritos a `global_admin` no acesso direto à tabela, evitando
--   que um tenant altere credenciais/email de uma conta compartilhada com outro condomínio.
DROP POLICY IF EXISTS users_select_policy ON moravoz_core.users;
CREATE POLICY users_select_policy ON moravoz_core.users
  FOR SELECT
  USING (
    moravoz_core.is_global_admin_scope()
    OR EXISTS (
      SELECT 1
      FROM moravoz_core.organization_memberships m
      WHERE m.user_id = moravoz_core.users.id
        AND moravoz_core.can_access_tenant(m.tenant_id)
    )
  );

DROP POLICY IF EXISTS users_write_global_only_policy ON moravoz_core.users;
CREATE POLICY users_write_global_only_policy ON moravoz_core.users
  FOR INSERT
  WITH CHECK (moravoz_core.is_global_admin_scope());

DROP POLICY IF EXISTS users_update_global_only_policy ON moravoz_core.users;
CREATE POLICY users_update_global_only_policy ON moravoz_core.users
  FOR UPDATE
  USING (moravoz_core.is_global_admin_scope())
  WITH CHECK (moravoz_core.is_global_admin_scope());

DROP POLICY IF EXISTS users_delete_global_only_policy ON moravoz_core.users;
CREATE POLICY users_delete_global_only_policy ON moravoz_core.users
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 5. GATE_DEVICES (Dispositivos ESP32 / Relés / Portões vinculados à Organization)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.gate_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 2 AND 120),
  device_code TEXT NOT NULL CHECK (device_code ~ '^[a-zA-Z0-9._-]{3,64}$'),
  hardware_uid TEXT NOT NULL CHECK (hardware_uid ~ '^[A-Za-z0-9:_-]{6,64}$'),
  device_type TEXT NOT NULL DEFAULT 'esp32_relay' CHECK (
    device_type IN ('esp32_relay', 'esp32_intercom_bridge', 'access_controller')
  ),
  relay_channel SMALLINT NOT NULL DEFAULT 1 CHECK (relay_channel BETWEEN 1 AND 16),
  pulse_duration_ms INTEGER NOT NULL DEFAULT 1000 CHECK (pulse_duration_ms BETWEEN 100 AND 15000),
  mqtt_client_id TEXT NOT NULL CHECK (mqtt_client_id ~ '^[a-zA-Z0-9._-]{6,128}$'),
  mqtt_topic_prefix TEXT NOT NULL,
  firmware_version TEXT NULL CHECK (
    firmware_version IS NULL
    OR pg_catalog.length(pg_catalog.btrim(firmware_version)) BETWEEN 1 AND 40
  ),
  status TEXT NOT NULL DEFAULT 'provisioning' CHECK (
    status IN ('provisioning', 'active', 'maintenance', 'disabled', 'revoked')
  ),
  last_seen_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_gate_devices_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT uq_gate_devices_tenant_device_code UNIQUE (tenant_id, device_code),
  CONSTRAINT uq_gate_devices_hardware_uid UNIQUE (hardware_uid),
  CONSTRAINT uq_gate_devices_mqtt_client_id UNIQUE (mqtt_client_id),
  -- Garante em nível de banco que o prefixo MQTT está estritamente escopado ao tenant_id
  CONSTRAINT chk_gate_devices_mqtt_topic_tenant_scope CHECK (
    mqtt_topic_prefix = 'moravoz/' || tenant_id::TEXT || '/devices/' || device_code
  )
);

CREATE INDEX IF NOT EXISTS idx_gate_devices_tenant_status
  ON moravoz_core.gate_devices (tenant_id, status);

DROP TRIGGER IF EXISTS trg_gate_devices_set_updated_at ON moravoz_core.gate_devices;
CREATE TRIGGER trg_gate_devices_set_updated_at
  BEFORE UPDATE ON moravoz_core.gate_devices
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.gate_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.gate_devices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gate_devices_tenant_isolation_policy ON moravoz_core.gate_devices;
CREATE POLICY gate_devices_tenant_isolation_policy ON moravoz_core.gate_devices
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 6. PRIVILÉGIOS MÍNIMOS (LEAST PRIVILEGE) PARA AS ROLES DE RUNTIME
-- ============================================================================
REVOKE ALL ON TABLE
  moravoz_core.organizations,
  moravoz_core.units,
  moravoz_core.users,
  moravoz_core.organization_memberships,
  moravoz_core.gate_devices
FROM PUBLIC;

-- moravoz_app (pool comum multi-tenant):
--   - organizations: somente leitura/atualização do próprio tenant (não cria/exclui orgs)
--   - users: somente leitura dos usuários vinculados ao tenant ativo (evita takeover cross-tenant)
--   - units, organization_memberships, gate_devices: CRUD restrito por RLS ao tenant ativo
GRANT SELECT, UPDATE ON TABLE moravoz_core.organizations TO moravoz_app;
GRANT SELECT ON TABLE moravoz_core.users TO moravoz_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.units,
  moravoz_core.organization_memberships,
  moravoz_core.gate_devices
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.organizations,
  moravoz_core.units,
  moravoz_core.users,
  moravoz_core.organization_memberships,
  moravoz_core.gate_devices
TO moravoz_global_admin;

COMMIT;
