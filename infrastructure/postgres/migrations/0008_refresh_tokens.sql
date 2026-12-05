-- ============================================================================
-- MoraVoz 2.0 — Migration 0008: Refresh tokens rotativos (sessão longa)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--
-- Tabela criada no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.refresh_tokens (refresh tokens opacos do login,
--      um por sessão/aparelho — ver `backend/src/core/auth/` e
--      `docs/architecture/auth-jwt-ed25519.md`)
--
-- Desenho (decisão do Marcio, 04/12/2026: o morador faz login UMA vez
-- e só sai quando ele quiser — tocar em Sair):
--   - SEM expiração por tempo: a tabela NÃO tem `expires_at`. Uma
--     sessão de refresh só termina por (1) logout, (2) deteção de
--     reutilização de um token já rodado (revoga a família toda) ou
--     (3) suspensão do usuário/vínculo/organização (verificado a cada
--     refresh). O access token (JWT, 15 min) continua a expirar — e
--     continua a NÃO ser revogável antes do `exp`.
--   - O valor do refresh token NUNCA é guardado: só o hash SHA-256
--     hexadecimal (`token_hash`, 64 caracteres). Quem ler a tabela não
--     consegue usar nenhum token.
--   - Rotação a cada uso: cada `POST /auth/refresh` revoga o token
--     apresentado (com `replaced_by_token_hash` a apontar para o
--     sucessor) e emite um novo token da MESMA família (`family_id`).
--     Reutilizar um token já rodado é sinal de roubo: revoga-se a
--     família inteira desse utilizador/condomínio.
--   - Uma família = uma sessão (um login). Um utilizador pode ter
--     várias famílias ativas (vários aparelhos); o logout com o token
--     da sessão revoga só essa família, o logout sem token revoga
--     todas as famílias do utilizador/condomínio.
--
-- Diferenças para as tabelas de domínio (deliberadas):
--   - Os acessos correm SEMPRE pelo pool administrativo global
--     (`moravoz_global_admin`, escopo `global_admin`) — o refresh
--     acontece sem sessão válida (o access token expirou) e o login
--     ainda não existe, por isso não há contexto de tenant nem
--     `moravoz_app` envolvido. As políticas RLS usam
--     `can_access_tenant`, que passa no escopo global — ver
--     `is_global_admin_scope()` na fundação.
--   - Privilégios SÓ para `moravoz_global_admin`: a role `moravoz_app`
--     nunca lê nem escreve nesta tabela (ao contrário de
--     `push_tokens`, cujo registo corre sob a sessão do morador).
--   - O hash do token é um segredo de autenticação (quem o tiver não
--     consegue usá-lo — precisa do valor em claro — mas nunca sai em
--     respostas nem em logs na mesma).
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - `token_hash` único em toda a tabela, exatamente 64 caracteres
--     hexadecimais (SHA-256); `replaced_by_token_hash` igual quando
--     presente.
--   - `updated_at` mantido pelo trigger `set_updated_at()` (0001).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0008 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. REFRESH_TOKENS (refresh tokens opacos do login)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Condomínio do vínculo usado no login que criou a sessão.
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Dono da sessão.
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE CASCADE,
  -- Hash SHA-256 hexadecimal do valor do refresh token (64 caracteres).
  -- O valor em claro NUNCA é guardado.
  token_hash TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.length(token_hash) = 64
    AND token_hash ~ '^[0-9a-f]{64}$'
  ),
  -- Família de rotação: um login cria uma família; cada refresh emite
  -- um novo token da mesma família e revoga o anterior.
  family_id UUID NOT NULL,
  -- Quando foi revogado (logout, rotação ou reutilização detetada).
  -- NULL = token ativo (e sem expiração por tempo — ver cabeçalho).
  revoked_at TIMESTAMPTZ NULL,
  -- Hash do token sucessor, quando a revogação foi por rotação.
  -- NULL quando a revogação foi por logout (ou por reutilização).
  -- Reutilizar um token com sucessor = roubo: revoga-se a família.
  replaced_by_token_hash TEXT NULL CHECK (
    replaced_by_token_hash IS NULL
    OR (
      pg_catalog.length(replaced_by_token_hash) = 64
      AND replaced_by_token_hash ~ '^[0-9a-f]{64}$'
    )
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_tenant_user
  ON moravoz_core.refresh_tokens (tenant_id, user_id);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family
  ON moravoz_core.refresh_tokens (family_id);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_created_at
  ON moravoz_core.refresh_tokens (created_at DESC);

DROP TRIGGER IF EXISTS trg_refresh_tokens_set_updated_at ON moravoz_core.refresh_tokens;
CREATE TRIGGER trg_refresh_tokens_set_updated_at
  BEFORE UPDATE ON moravoz_core.refresh_tokens
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.refresh_tokens FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS refresh_tokens_select_policy ON moravoz_core.refresh_tokens;
CREATE POLICY refresh_tokens_select_policy ON moravoz_core.refresh_tokens
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS refresh_tokens_insert_policy ON moravoz_core.refresh_tokens;
CREATE POLICY refresh_tokens_insert_policy ON moravoz_core.refresh_tokens
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS refresh_tokens_update_policy ON moravoz_core.refresh_tokens;
CREATE POLICY refresh_tokens_update_policy ON moravoz_core.refresh_tokens
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS refresh_tokens_delete_policy ON moravoz_core.refresh_tokens;
CREATE POLICY refresh_tokens_delete_policy ON moravoz_core.refresh_tokens
  FOR DELETE
  USING (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 2. Privilégios na tabela (sem GRANTs, as roles de runtime recebem
--    "permission denied" — verificado em 04/12/2026 no primeiro deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.refresh_tokens
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_global_admin (pool dedicado): o ÚNICO que lê/escreve
-- refresh tokens — emissão no login, rotação no refresh, revogação
-- no logout. A role moravoz_app NÃO recebe privilégios aqui.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.refresh_tokens
TO moravoz_global_admin;

COMMIT;
