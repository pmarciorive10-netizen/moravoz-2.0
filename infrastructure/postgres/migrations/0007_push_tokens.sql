-- ============================================================================
-- MoraVoz 2.0 — Migration 0007: Tokens push (FCM) dos moradores
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--
-- Tabela criada no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.push_tokens (tokens FCM do app do morador, um por
--      aparelho, para o backend enviar a notificação de chamada recebida
--      quando o app está fechado ou em segundo plano — ver
--      `backend/src/core/push/` e `docs/architecture/push-notifications.md`)
--
-- Diferenças para as tabelas de domínio (deliberadas):
--   - SEM vínculo a unidade: o token pertence ao utilizador (um morador
--     pode ter vários aparelhos; um aparelho pode mudar de utilizador,
--     e o upsert move o token — `ON CONFLICT (token) DO UPDATE`).
--   - COM `tenant_id` e RLS pelo padrão `can_access_tenant`: o registo
--     (`POST /mobile/push-token`) corre sob a sessão validada do morador
--     (pool `moravoz_app`, escopo de tenant) e o serviço vincula sempre
--     `user_id` ao utilizador da sessão — a política RLS é a cerca do
--     condomínio; a query é a cerca do utilizador. O envio (leitura dos
--     tokens do morador-alvo) corre pelo pool administrativo global
--     (`moravoz_global_admin`, escopo `global_admin`), que passa em
--     `can_access_tenant` — ver `is_global_admin_scope()` na fundação.
--   - DELETE permitido no tenant (o próprio morador apaga o token no
--     logout), ao contrário das tabelas de domínio, onde apagar é só
--     global: aqui o registo não é auditoria nem dado de negócio, é um
--     endereço de entrega descartável.
--   - O token FCM é um segredo de entrega (quem o tiver recebe as
--     chamadas do morador): nunca sai em respostas nem em logs — o
--     endpoint só devolve `{registered: true}` / `{removed: ...}`.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - `token` único em toda a tabela e limitado a 2048 caracteres
--     (um token FCM tem ~150 caracteres; a folga é para rotação futura).
--   - `platform` restrito a 'android' | 'ios'.
--   - `updated_at` mantido pelo trigger `set_updated_at()` (0001).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0007 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. PUSH_TOKENS (tokens FCM do app do morador)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.push_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Condomínio do vínculo ativo no momento do registo (o morador pode
  -- pertencer a vários condomínios; o token fica no condomínio da
  -- sessão que o registou e o upsert muda-o se ele mudar de sessão).
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Dono do token (o utilizador da sessão que o registou).
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE CASCADE,
  -- Token FCM do aparelho (único: um token só pertence a um utilizador
  -- de cada vez; o upsert move-o quando o aparelho muda de conta).
  token TEXT NOT NULL UNIQUE CHECK (
    pg_catalog.length(pg_catalog.btrim(token)) BETWEEN 10 AND 2048
  ),
  -- Plataforma do aparelho ('android' hoje; 'ios' quando houver APNs).
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_push_tokens_tenant_user
  ON moravoz_core.push_tokens (tenant_id, user_id);

CREATE INDEX IF NOT EXISTS idx_push_tokens_updated_at
  ON moravoz_core.push_tokens (updated_at DESC);

DROP TRIGGER IF EXISTS trg_push_tokens_set_updated_at ON moravoz_core.push_tokens;
CREATE TRIGGER trg_push_tokens_set_updated_at
  BEFORE UPDATE ON moravoz_core.push_tokens
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.push_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.push_tokens FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS push_tokens_select_policy ON moravoz_core.push_tokens;
CREATE POLICY push_tokens_select_policy ON moravoz_core.push_tokens
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS push_tokens_insert_policy ON moravoz_core.push_tokens;
CREATE POLICY push_tokens_insert_policy ON moravoz_core.push_tokens
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS push_tokens_update_policy ON moravoz_core.push_tokens;
CREATE POLICY push_tokens_update_policy ON moravoz_core.push_tokens
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- Apagar é permitido no tenant (logout do morador) — ver o comentário
-- no cabeçalho desta migration; o serviço vincula sempre `user_id`
-- ao utilizador da sessão, por isso um morador nunca apaga o token
-- de outro morador do mesmo condomínio.
DROP POLICY IF EXISTS push_tokens_delete_policy ON moravoz_core.push_tokens;
CREATE POLICY push_tokens_delete_policy ON moravoz_core.push_tokens
  FOR DELETE
  USING (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 2. Privilégios na tabela (sem GRANTs, as roles de runtime recebem
--    "permission denied" — verificado em 04/12/2026 no primeiro deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.push_tokens
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum): registo e remoção do próprio token.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.push_tokens
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz): leitura
-- dos tokens do morador-alvo para o envio FCM e limpeza dos tokens
-- inválidos que o Firebase devolve.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.push_tokens
TO moravoz_global_admin;

COMMIT;
