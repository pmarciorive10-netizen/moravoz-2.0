-- ============================================================================
-- MoraVoz 2.0 — Migration 0013: Convites de moradores/síndicos e
-- recuperação de senha
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--     (tabelas `moravoz_core.organizations`, `moravoz_core.units`,
--     `moravoz_core.users` e `moravoz_core.organization_memberships`)
--   - `infrastructure/postgres/migrations/0008_refresh_tokens.sql`
--     (tabela `moravoz_core.refresh_tokens`, revogada no reset de senha)
--   - `infrastructure/postgres/migrations/0009_owner_login.sql`
--     (coluna `moravoz_core.users.is_global_admin`)
--
-- Modelo de produto (decisão do Marcio, 05/12/2026 — item 2 da lista
-- de prioridades): o morador regista-se com NOME + EMAIL (o email é o
-- identificador; o telefone NÃO é obrigatório), ligado a organização +
-- unidade, e no primeiro acesso recebe um convite automático por email
-- para criar a senha. O mesmo mecanismo dá acesso ao painel ao
-- síndico / dono do imóvel. Até aqui as contas só existiam via seed.
-- A recuperação de senha (lacuna conhecida) entra nesta migration.
-- Ver `docs/architecture/invites-and-recovery.md`.
--
-- O que instala:
--   1. `moravoz_core.user_invitations` — convites de primeiro acesso:
--      só o hash SHA-256 do token é guardado (mesmo formato dos
--      convites de visita e dos links de convidado); o token em claro
--      (32 bytes aleatórios, base64url) só é devolvido uma vez, na
--      criação, dentro da URL de primeiro acesso. O convite cria o
--      utilizador em estado `invited` (sem senha válida) + o vínculo
--      (`organization_memberships`, estado `invited`); aceitar o
--      convite define a senha (scrypt), ativa a conta e o vínculo.
--   2. `moravoz_core.password_reset_tokens` — tokens de recuperação
--      de senha: só o hash SHA-256 do token é guardado; validade
--      curta (1 hora, imposta na aplicação). Usar o token define a
--      nova senha, marca o token como usado e revoga TODAS as
--      sessões de refresh do utilizador.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0012.
--   - NÃO cria dados: nenhum convite nem token é semeado.
--   - NÃO toca em auth (JWT/WebRTC), notificações ou Firebase.
--   - NÃO guarda nenhum token em claro, em nenhuma tabela.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY.
--   - FK composta `(tenant_id, unit_id)` anti-cross-tenant nos
--     convites; `password_reset_tokens` não tem tenant (a identidade
--     do utilizador é global) e só é tocada pelo pool global dedicado
--     — as suas políticas RLS só aceitam o escopo `global_admin`, e
--     `moravoz_app` NÃO recebe GRANTs nela.
--   - Sem `DELETE` para `moravoz_app` em nenhuma das duas tabelas
--     (a revogação é uma transição de estado, preservando o
--     histórico).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0013 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. USER_INVITATIONS (Convites de primeiro acesso)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.user_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Unidade do convidado (NULL para síndico/org_admin, que não têm
  -- unidade; OBRIGATÓRIA para resident_owner/resident/dependent —
  -- a constraint abaixo impõe-no, tal como a 0001 faz nos vínculos).
  unit_id UUID NULL,
  -- Utilizador criado (ou já existente) para este convite; NULL só
  -- até a aplicação o ligar (nunca acontece em uso normal: o
  -- utilizador é criado na mesma transação do convite).
  user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  -- Email do convidado (identificador da conta), sempre normalizado
  -- (minúsculas, sem espaços) pela aplicação e pelo CHECK.
  email TEXT NOT NULL CHECK (
    email = pg_catalog.lower(pg_catalog.btrim(email))
    AND pg_catalog.length(email) BETWEEN 5 AND 254
    AND pg_catalog.strpos(email, '@') > 1
  ),
  -- Nome completo do convidado (2–160 caracteres).
  full_name TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(full_name)) BETWEEN 2 AND 160
  ),
  -- Papel que o convite concede no condomínio. Doorman/technician
  -- NÃO são convidáveis por aqui (ver
  -- `docs/architecture/invites-and-recovery.md`): o pessoal
  -- operacional é registado pelo dono noutro fluxo.
  role TEXT NOT NULL CHECK (
    role IN (
      'org_admin',
      'syndic',
      'resident_owner',
      'resident',
      'dependent'
    )
  ),
  -- Quem convidou (dono global ou utilizador do tenant); NULL só
  -- para convites criados por um processo de sistema futuro.
  invited_by UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  -- Hash SHA-256 em hexadecimal (64 caracteres) do token do convite.
  -- O token em claro NUNCA é guardado nem volta a ser devolvido
  -- depois da criação (só dentro da URL, uma vez).
  token_hash TEXT NOT NULL CHECK (
    pg_catalog.length(token_hash) = 64
  ),
  -- Validade do convite: 7 dias a partir da criação (imposta na
  -- aplicação; `valid_until > created_at` é garantido pelo CHECK).
  valid_until TIMESTAMPTZ NOT NULL,
  -- `pending` é o único estado aceitável; `expired` é marcado pela
  -- aplicação quando um token fora de validade é apresentado
  -- (a validade é sempre reavaliada contra `valid_until`).
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'accepted', 'revoked', 'expired')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Quando o convite foi aceite (NULL enquanto pendente).
  accepted_at TIMESTAMPTZ NULL,
  -- FK composta anti-cross-tenant
  CONSTRAINT fk_user_invitations_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_user_invitations_tenant_id_id UNIQUE (tenant_id, id),
  -- Um token só existe uma vez (32 bytes aleatórios; a unicidade
  -- protege contra um erro de geração duplicada).
  CONSTRAINT uq_user_invitations_token_hash UNIQUE (token_hash),
  -- Papéis de moradia exigem unidade vinculada (igual à 0001).
  CONSTRAINT chk_user_invitations_resident_requires_unit CHECK (
    role NOT IN ('resident_owner', 'resident', 'dependent')
    OR unit_id IS NOT NULL
  ),
  CONSTRAINT chk_user_invitations_valid_until CHECK (
    valid_until > created_at
  ),
  CONSTRAINT chk_user_invitations_accepted_at CHECK (
    (status = 'accepted' AND accepted_at IS NOT NULL)
    OR (status <> 'accepted' AND accepted_at IS NULL)
  )
);

-- Um só convite pendente por (condomínio, email, papel): um segundo
-- convite igual responde 409 na aplicação (e a constraint impede a
-- corrida). Um email pode ter convites pendentes para papéis
-- diferentes (ex.: resident numa unidade, dependent noutra).
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_invitations_pending
  ON moravoz_core.user_invitations (tenant_id, email, role)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_user_invitations_tenant_status_created_desc
  ON moravoz_core.user_invitations (tenant_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_user_invitations_email
  ON moravoz_core.user_invitations (email);

DROP TRIGGER IF EXISTS trg_user_invitations_set_updated_at ON moravoz_core.user_invitations;
CREATE TRIGGER trg_user_invitations_set_updated_at
  BEFORE UPDATE ON moravoz_core.user_invitations
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.user_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.user_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_invitations_select_policy ON moravoz_core.user_invitations;
CREATE POLICY user_invitations_select_policy ON moravoz_core.user_invitations
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS user_invitations_insert_policy ON moravoz_core.user_invitations;
CREATE POLICY user_invitations_insert_policy ON moravoz_core.user_invitations
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS user_invitations_update_policy ON moravoz_core.user_invitations;
CREATE POLICY user_invitations_update_policy ON moravoz_core.user_invitations
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS user_invitations_delete_global_only_policy ON moravoz_core.user_invitations;
CREATE POLICY user_invitations_delete_global_only_policy ON moravoz_core.user_invitations
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. PASSWORD_RESET_TOKENS (Recuperação de senha)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Utilizador que pediu a recuperação (identidade global, sem
  -- tenant: um utilizador pode ter vínculos em vários condomínios
  -- e a senha é da CONTA, não do vínculo).
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  -- Hash SHA-256 em hexadecimal (64 caracteres) do token de reset.
  -- O token em claro NUNCA é guardado nem volta a ser devolvido.
  token_hash TEXT NOT NULL CHECK (
    pg_catalog.length(token_hash) = 64
  ),
  -- Validade curta: 1 hora a partir da criação (imposta na
  -- aplicação; `valid_until > created_at` é garantido pelo CHECK).
  valid_until TIMESTAMPTZ NOT NULL,
  -- `pending` é o único estado utilizável; `expired` é marcado pela
  -- aplicação quando um token fora de validade é apresentado.
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'used', 'revoked', 'expired')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Quando o token foi usado (NULL enquanto pendente).
  used_at TIMESTAMPTZ NULL,
  -- Um token só existe uma vez (32 bytes aleatórios).
  CONSTRAINT uq_password_reset_tokens_token_hash UNIQUE (token_hash),
  CONSTRAINT chk_password_reset_tokens_valid_until CHECK (
    valid_until > created_at
  ),
  CONSTRAINT chk_password_reset_tokens_used_at CHECK (
    (status = 'used' AND used_at IS NOT NULL)
    OR (status <> 'used' AND used_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_created_desc
  ON moravoz_core.password_reset_tokens (user_id, created_at DESC, id DESC);

DROP TRIGGER IF EXISTS trg_password_reset_tokens_set_updated_at ON moravoz_core.password_reset_tokens;
CREATE TRIGGER trg_password_reset_tokens_set_updated_at
  BEFORE UPDATE ON moravoz_core.password_reset_tokens
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.password_reset_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.password_reset_tokens FORCE ROW LEVEL SECURITY;

-- A tabela não tem tenant: só o escopo `global_admin` (pool dedicado)
-- a toca — os endpoints públicos de recuperação correm nesse pool
-- (ver `DatabaseAccessService.withInvitationOperation`). O pool comum
-- (`moravoz_app`) nem sequer recebe GRANTs nela.
DROP POLICY IF EXISTS password_reset_tokens_global_only_policy ON moravoz_core.password_reset_tokens;
CREATE POLICY password_reset_tokens_global_only_policy ON moravoz_core.password_reset_tokens
  FOR ALL
  USING (moravoz_core.is_global_admin_scope())
  WITH CHECK (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 3. Privilégios nas tabelas novas
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.user_invitations
FROM PUBLIC, moravoz_app, moravoz_global_admin;
REVOKE ALL ON TABLE moravoz_core.password_reset_tokens
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant): convites com RLS de tenant,
-- SEM DELETE (a revogação é só uma transição de estado).
GRANT SELECT, INSERT, UPDATE ON TABLE moravoz_core.user_invitations
TO moravoz_app;

-- moravoz_app NÃO recebe nada em password_reset_tokens (ver §2).

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
-- gere os convites e os resets de todos os imóveis.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.user_invitations,
  moravoz_core.password_reset_tokens
TO moravoz_global_admin;

-- ============================================================================
-- 4. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  invitations_ok BOOLEAN;
  reset_ok BOOLEAN;
  invitations_rls_ok BOOLEAN;
  reset_rls_ok BOOLEAN;
  reset_app_grant_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'user_invitations'
      AND column_name IN (
        'id', 'tenant_id', 'unit_id', 'user_id', 'email', 'full_name',
        'role', 'invited_by', 'token_hash', 'valid_until', 'status',
        'created_at', 'updated_at', 'accepted_at'
      )
    HAVING count(*) = 14
  ) INTO invitations_ok;
  IF invitations_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0013: a tabela moravoz_core.user_invitations não ficou criada com as 14 colunas.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'password_reset_tokens'
      AND column_name IN (
        'id', 'user_id', 'token_hash', 'valid_until', 'status',
        'created_at', 'updated_at', 'used_at'
      )
    HAVING count(*) = 8
  ) INTO reset_ok;
  IF reset_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0013: a tabela moravoz_core.password_reset_tokens não ficou criada com as 8 colunas.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND c.relname IN ('user_invitations', 'password_reset_tokens')
      AND c.relrowsecurity AND c.relforcerowsecurity
    HAVING count(*) = 2
  ) INTO invitations_rls_ok;
  IF invitations_rls_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0013: as tabelas novas não ficaram com RLS forçado.';
  END IF;

  -- moravoz_app não pode tocar em password_reset_tokens.
  SELECT NOT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'password_reset_tokens'
      AND grantee = 'moravoz_app'
  ) INTO reset_app_grant_ok;
  IF reset_app_grant_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0013: moravoz_app ficou com GRANTs em moravoz_core.password_reset_tokens.';
  END IF;
END;
$$;

COMMIT;
