-- ============================================================================
-- MoraVoz 2.0 — Migration 0010: Painel do proprietário (organizações,
-- módulos do portão e registo de auditoria do administrador)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0009_owner_login.sql`
--
-- Decisão (04/12/2026, autorizada pelo Marcio — dono da plataforma):
-- o proprietário gere TODOS os imóveis (condomínios, residências e
-- casas de temporada) a partir do painel do dono, por endpoints
-- próprios sob o âmbito `global_admin` (`/admin/*`). O token do dono
-- continua a NÃO abrir dados de tenant — estes endpoints usam o pool
-- dedicado `moravoz_global_admin` e nunca o pool comum.
--
-- O que instala:
--   1. `moravoz_core.organizations` — colunas do painel:
--      `logo_url`, `address`, `latitude`/`longitude` (GPS),
--      `plan` ('basic' | 'professional' | 'business',
--      Básico/Profissional/Empresarial), `entrance_photo_url`
--      (foto da entrada) e `declared_unit_count` (nº de unidades
--      declarado no cadastro; o nº real vive em `units`).
--      O `organization_type` passa a aceitar também `'residence'`
--      (residência individual) e `'seasonal_house'` (casa de
--      temporada, aluguer por diária ou temporada), além dos quatro
--      valores da 0001. Os tipos de imóvel do painel são estes três:
--      'condominium', 'residence' e 'seasonal_house'.
--   2. `moravoz_core.gate_devices` — colunas do painel:
--      `activation_type` ('dry_contact_pulse' | 'active_pulse' |
--      'ppa_motor': pulso contato seco, pulso ativo/eletroímã, motor
--      PPA) e `wifi_ssid` (rede Wi-Fi do módulo).
--   3. `moravoz_core.admin_audit_log` — registo de auditoria do
--      administrador (o «Relatório» do painel): cada ação do dono
--      (criar/editar/remover imóvel ou módulo) fica aqui, com ação,
--      entidade, ator e data/hora. Tabela SEM `tenant_id` (âmbito
--      global por desenho) e APPEND-ONLY: só `SELECT` e `INSERT`
--      para `moravoz_global_admin`; `moravoz_app` não tem qualquer
--      acesso; não há políticas nem privilégios de UPDATE/DELETE.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0009.
--   - NÃO cria papéis nem vínculos: o dono continua sem vínculo e
--     nenhum papel de condomínio (síndico, porteiro, morador) ganha
--     acesso a outros condomínios.
--   - NÃO apaga dados: a «remoção» de um imóvel ou módulo é feita
--     pela aplicação como arquivamento (`organizations.status =
--     'archived'`) ou revogação (`gate_devices.status = 'revoked'`),
--     porque `gate_devices` é referenciado por `qr_call_points` e
--     `gate_access_logs` e `organizations` por todas as tabelas de
--     tenant (FKs `ON DELETE RESTRICT`). O registo de auditoria
--     guarda o que foi removido.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0010 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. ORGANIZATIONS — colunas do painel do proprietário
-- ============================================================================
ALTER TABLE moravoz_core.organizations
  ADD COLUMN IF NOT EXISTS logo_url TEXT NULL CHECK (
    logo_url IS NULL
    OR pg_catalog.length(pg_catalog.btrim(logo_url)) BETWEEN 1 AND 500
  ),
  ADD COLUMN IF NOT EXISTS address TEXT NULL CHECK (
    address IS NULL
    OR pg_catalog.length(pg_catalog.btrim(address)) BETWEEN 2 AND 500
  ),
  ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NULL CHECK (
    latitude IS NULL OR (latitude BETWEEN -90 AND 90)
  ),
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NULL CHECK (
    longitude IS NULL OR (longitude BETWEEN -180 AND 180)
  ),
  ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'basic' CHECK (
    plan IN ('basic', 'professional', 'business')
  ),
  ADD COLUMN IF NOT EXISTS entrance_photo_url TEXT NULL CHECK (
    entrance_photo_url IS NULL
    OR pg_catalog.length(pg_catalog.btrim(entrance_photo_url)) BETWEEN 1 AND 500
  ),
  ADD COLUMN IF NOT EXISTS declared_unit_count INTEGER NULL CHECK (
    declared_unit_count IS NULL OR declared_unit_count BETWEEN 1 AND 100000
  );

COMMENT ON COLUMN moravoz_core.organizations.logo_url IS
  'Logótipo do imóvel (URL). Aparece na página do visitante.';
COMMENT ON COLUMN moravoz_core.organizations.address IS
  'Endereço do imóvel (rua, número, bairro, cidade, UF).';
COMMENT ON COLUMN moravoz_core.organizations.latitude IS
  'Latitude GPS do imóvel (-90 a 90). NULL quando não marcada.';
COMMENT ON COLUMN moravoz_core.organizations.longitude IS
  'Longitude GPS do imóvel (-180 a 180). NULL quando não marcada.';
COMMENT ON COLUMN moravoz_core.organizations.plan IS
  'Plano comercial do imóvel: basic (Básico), professional (Profissional), business (Empresarial). Limites e preços ainda por formalizar.';
COMMENT ON COLUMN moravoz_core.organizations.entrance_photo_url IS
  'Fotografia da entrada do imóvel (URL).';
COMMENT ON COLUMN moravoz_core.organizations.declared_unit_count IS
  'Nº de unidades declarado no cadastro do imóvel. O nº real de unidades registadas vive em moravoz_core.units.';

-- Tipos de imóvel do painel: residência individual e casa de temporada
-- juntam-se aos quatro valores da migration 0001. A constraint tem de
-- ser substituída (o CHECK inline da 0001 não aceita ALTER).
ALTER TABLE moravoz_core.organizations
  DROP CONSTRAINT IF EXISTS organizations_organization_type_check;
ALTER TABLE moravoz_core.organizations
  ADD CONSTRAINT organizations_organization_type_check CHECK (
    organization_type IN (
      'condominium',
      'residence',
      'seasonal_house',
      'residential_complex',
      'commercial_building',
      'enterprise'
    )
  );

COMMENT ON COLUMN moravoz_core.organizations.organization_type IS
  'Tipo de imóvel. O painel do proprietário usa condominium (Condomínio), residence (Residência) e seasonal_house (Casa de temporada); os outros três valores são herança da 0001.';

CREATE INDEX IF NOT EXISTS idx_organizations_type_status
  ON moravoz_core.organizations (organization_type, status);

-- ============================================================================
-- 2. GATE_DEVICES — tipo de acionamento e rede Wi-Fi do módulo
-- ============================================================================
ALTER TABLE moravoz_core.gate_devices
  ADD COLUMN IF NOT EXISTS activation_type TEXT NOT NULL DEFAULT 'dry_contact_pulse' CHECK (
    activation_type IN ('dry_contact_pulse', 'active_pulse', 'ppa_motor')
  ),
  ADD COLUMN IF NOT EXISTS wifi_ssid TEXT NULL CHECK (
    wifi_ssid IS NULL
    OR pg_catalog.length(pg_catalog.btrim(wifi_ssid)) BETWEEN 1 AND 64
  );

COMMENT ON COLUMN moravoz_core.gate_devices.activation_type IS
  'Tipo de acionamento do portão: dry_contact_pulse (pulso contato seco, ~1 s), active_pulse (pulso ativo / eletroímã) ou ppa_motor (motor PPA).';
COMMENT ON COLUMN moravoz_core.gate_devices.wifi_ssid IS
  'Rede Wi-Fi a que o módulo ESP32 se liga (só o nome da rede, nunca a senha).';

-- ============================================================================
-- 3. ADMIN_AUDIT_LOG — registo de auditoria do administrador (Relatório)
-- ============================================================================
-- Sem tenant_id (âmbito global por desenho) e append-only: só SELECT e
-- INSERT para moravoz_global_admin; sem políticas nem privilégios de
-- UPDATE/DELETE — o registo é permanente, como o painel anuncia.
CREATE TABLE IF NOT EXISTS moravoz_core.admin_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  -- Nome do ator no momento da ação (snapshot: o relatório mostra quem
  -- fez, mesmo que o utilizador mude de nome depois).
  actor_name TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(actor_name)) BETWEEN 1 AND 160),
  actor_role TEXT NOT NULL DEFAULT 'global_admin' CHECK (
    actor_role IN ('global_admin')
  ),
  -- Categoria do filtro do Relatório: add (adicionados), edit
  -- (alterações), remove (removidos).
  category TEXT NOT NULL CHECK (
    category IN ('add', 'edit', 'remove')
  ),
  action TEXT NOT NULL CHECK (
    action IN (
      'organization_created',
      'organization_updated',
      'organization_removed',
      'gate_device_created',
      'gate_device_updated',
      'gate_device_removed'
    )
  ),
  entity_type TEXT NOT NULL CHECK (
    entity_type IN ('organization', 'gate_device')
  ),
  -- UUID da entidade no momento da ação (pode já não existir como
  -- linha ativa quando a remoção foi arquivamento/revogação).
  entity_id UUID NULL,
  -- Nome da entidade no momento da ação (snapshot).
  entity_name TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(entity_name)) BETWEEN 1 AND 160),
  -- Descrição legível para o Relatório (ex.: «de Básico para
  -- Profissional» ou «removido com as suas 24 unidades»).
  details TEXT NULL CHECK (
    details IS NULL
    OR pg_catalog.length(pg_catalog.btrim(details)) BETWEEN 1 AND 1000
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at
  ON moravoz_core.admin_audit_log (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_category_created_at
  ON moravoz_core.admin_audit_log (category, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_actor
  ON moravoz_core.admin_audit_log (actor_user_id, created_at DESC);

COMMENT ON TABLE moravoz_core.admin_audit_log IS
  'Registo permanente (append-only) das ações do proprietário no painel: criar/editar/remover imóveis e módulos do portão, com ator e data/hora. Lido só pelo Relatório do painel do dono, sob âmbito global_admin.';

ALTER TABLE moravoz_core.admin_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.admin_audit_log FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_audit_log_select_global_only_policy ON moravoz_core.admin_audit_log;
CREATE POLICY admin_audit_log_select_global_only_policy ON moravoz_core.admin_audit_log
  FOR SELECT
  USING (moravoz_core.is_global_admin_scope());

DROP POLICY IF EXISTS admin_audit_log_insert_global_only_policy ON moravoz_core.admin_audit_log;
CREATE POLICY admin_audit_log_insert_global_only_policy ON moravoz_core.admin_audit_log
  FOR INSERT
  WITH CHECK (moravoz_core.is_global_admin_scope());

-- Sem políticas de UPDATE/DELETE: essas operações são recusadas pelo RLS.

-- ============================================================================
-- 4. PRIVILÉGIOS MÍNIMOS (LEAST PRIVILEGE)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.admin_audit_log FROM PUBLIC;

-- moravoz_global_admin (pool dedicado do proprietário): só lê e regista.
GRANT SELECT, INSERT ON TABLE moravoz_core.admin_audit_log TO moravoz_global_admin;

-- moravoz_app: nenhum privilégio (a tabela não é de tenant).

-- ============================================================================
-- 5. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  org_type_ok BOOLEAN;
  audit_ok BOOLEAN;
  audit_rls BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'organizations'
      AND column_name IN (
        'logo_url', 'address', 'latitude', 'longitude', 'plan',
        'entrance_photo_url', 'declared_unit_count'
      )
    HAVING count(*) = 7
  ) INTO org_type_ok;
  IF org_type_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0010: as colunas do painel não ficaram criadas em moravoz_core.organizations.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moravoz_core.organizations'::regclass
      AND conname = 'organizations_organization_type_check'
      AND pg_get_constraintdef(oid) LIKE '%seasonal_house%'
  ) THEN
    RAISE EXCEPTION 'Migration 0010: o CHECK de organization_type não aceita residence/seasonal_house.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'gate_devices'
      AND column_name IN ('activation_type', 'wifi_ssid')
    HAVING count(*) = 2
  ) INTO audit_ok;
  IF audit_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0010: as colunas do painel não ficaram criadas em moravoz_core.gate_devices.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'admin_audit_log'
  ) AND EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND c.relname = 'admin_audit_log'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) INTO audit_rls;
  IF audit_rls IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0010: a tabela moravoz_core.admin_audit_log não ficou criada com RLS forçado.';
  END IF;
END;
$$;

COMMIT;
