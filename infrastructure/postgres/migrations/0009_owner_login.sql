-- ============================================================================
-- MoraVoz 2.0 — Migration 0009: Login do proprietário (dono / global admin)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0008_refresh_tokens.sql`
--
-- Decisão (04/12/2026, autorizada pelo Marcio — dono da plataforma):
-- o proprietário (administrador global MoraVoz) faz login SEM vínculo
-- com nenhum condomínio/organização. O login até aqui exigia pelo menos
-- um vínculo ativo (`organization_memberships`), por isso a conta do
-- dono — criada sem vínculo — era sempre recusada com 401.
--
-- O que instala:
--   1. `moravoz_core.users.is_global_admin BOOLEAN NOT NULL DEFAULT FALSE`
--      — marca o dono. Só a conta do Marcio recebe `TRUE`, por operação
--      manual auditável (nunca por seed nem por omissão). A coluna NÃO
--      cria nenhum papel em `organization_memberships`: o dono continua
--      sem vínculo, e o token dele NÃO dá acesso a dados de tenants.
--   2. `moravoz_core.refresh_tokens.tenant_id` passa a NULLABLE — a
--      sessão de refresh do dono não tem condomínio (`tenant_id IS NULL`).
--      As políticas RLS da tabela usam `can_access_tenant(tenant_id)`,
--      que no escopo `global_admin` (o único com privilégios na tabela)
--      devolve TRUE mesmo com `tenant_id` NULL; nada muda para as
--      sessões de tenant (`tenant_id` continua obrigatório na prática,
--      via FK + aplicação).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0008 nem nenhuma política RLS.
--   - NÃO cria vínculo, organização nem papel novo: o dono não aparece
--     em `organization_memberships` e nenhum endpoint de dados de
--     tenant aceita o token do dono (ver `docs/architecture/
--     auth-jwt-ed25519.md`, secção «Login do dono / proprietário»).
--   - NÃO marca nenhum utilizador como dono: a marcação é um UPDATE
--     separado, só na conta do Marcio.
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
      'Migration 0009 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. USERS.is_global_admin (marca do proprietário)
-- ============================================================================
ALTER TABLE moravoz_core.users
  ADD COLUMN IF NOT EXISTS is_global_admin BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN moravoz_core.users.is_global_admin IS
  'TRUE só para a conta do proprietário da plataforma (administrador global MoraVoz). O dono faz login sem vínculo com nenhuma organização; o token dele tem âmbito global e NÃO dá acesso a dados de tenants.';

-- ============================================================================
-- 2. REFRESH_TOKENS.tenant_id NULLABLE (sessão do dono não tem tenant)
-- ============================================================================
ALTER TABLE moravoz_core.refresh_tokens
  ALTER COLUMN tenant_id DROP NOT NULL;

COMMENT ON COLUMN moravoz_core.refresh_tokens.tenant_id IS
  'Condomínio do vínculo usado no login que criou a sessão. NULL só para a sessão do proprietário (is_global_admin), que não tem vínculo nem tenant.';

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_owner_user
  ON moravoz_core.refresh_tokens (user_id)
  WHERE tenant_id IS NULL;

-- ============================================================================
-- 3. Verificação fail-fast: a coluna tem de existir e tenant_id tem de
--    aceitar NULL após a migration.
-- ============================================================================
DO $$
DECLARE
  owner_col_exists BOOLEAN;
  refresh_nullable BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'users'
      AND column_name = 'is_global_admin'
  ) INTO owner_col_exists;
  IF NOT owner_col_exists THEN
    RAISE EXCEPTION 'Migration 0009: a coluna moravoz_core.users.is_global_admin não ficou criada.';
  END IF;

  SELECT (is_nullable = 'YES') FROM information_schema.columns
  WHERE table_schema = 'moravoz_core'
    AND table_name = 'refresh_tokens'
    AND column_name = 'tenant_id'
  INTO refresh_nullable;
  IF refresh_nullable IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0009: moravoz_core.refresh_tokens.tenant_id continua NOT NULL.';
  END IF;
END;
$$;

COMMIT;
