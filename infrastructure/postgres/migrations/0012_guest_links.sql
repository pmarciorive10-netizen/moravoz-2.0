-- ============================================================================
-- MoraVoz 2.0 — Migration 0012: Links de convidado para visitantes
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabelas `moravoz_core.units` e `moravoz_core.gate_access_logs`)
--   - `infrastructure/postgres/migrations/0011_access_codes.sql`
--     (o CHECK de `gate_access_logs.trigger_source` já inclui
--     `'guest_access_code'`; esta migration acrescenta `'guest_link'`)
--
-- Modelo de produto (decisão do Marcio, 05/12/2026): o morador abre a
-- função Visitante no app, gera um link de convidado (nome do
-- visitante + período de validade em datas, de um dia a outro) e
-- partilha-o pelo WhatsApp do visitante (ou copia/partilha). O
-- visitante abre o link e vê uma página com um botão "Abrir Portão";
-- depois da validade, o link é inválido. Não há chamada nem é preciso
-- instalar a app. Ver `docs/architecture/guest-links.md`.
--
-- O que instala:
--   1. `moravoz_core.guest_links` — links de convidado por unidade:
--      só o hash SHA-256 do token é guardado (mesmo formato dos
--      convites, `backend/src/core/guest/guest-token.ts`); o token em
--      claro (32 bytes aleatórios, base64url) só é devolvido uma vez,
--      na criação, dentro da URL completa do link. A abertura pelo
--      link usa o mesmo caminho de `POST /gate/open` e fica registada
--      em `gate_access_logs` com origem `guest_link`.
--   2. `gate_access_logs.trigger_source` passa a aceitar
--      `'guest_link'` (a origem da abertura por link de convidado).
--      Sem hardware ligado, o resultado continua `device_offline` —
--      nunca se inventa uma abertura.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0011 (só acrescenta uma tabela
--     nova e alarga o CHECK existente, como a 0011 fez com
--     `trigger_source`).
--   - NÃO cria dados: nenhum link é semeado.
--   - NÃO toca em auth/WebRTC/notificações/Firebase.
--   - NÃO guarda o número de WhatsApp do visitante: é só o destino
--     da partilha no app do morador, não um dado do servidor.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY.
--   - FK composta `(tenant_id, unit_id)` anti-cross-tenant.
--   - Remoção de `DELETE` para `moravoz_app` (a revogação é uma
--     transição de estado `active` -> `revoked`, preservando o
--     histórico de uso).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0012 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. GUEST_LINKS (Links de convidado para visitantes)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.guest_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Unidade cujo portão o link abre (sempre do mesmo tenant — FK composta)
  unit_id UUID NOT NULL,
  -- Hash SHA-256 em hexadecimal (64 caracteres) do token do link. O
  -- token em claro NUNCA é guardado nem volta a ser devolvido depois
  -- da criação (só dentro da URL, uma vez).
  token_hash TEXT NOT NULL CHECK (
    pg_catalog.length(token_hash) = 64
  ),
  -- Nome do visitante (2–80 caracteres), mostrado na página do link.
  visitor_name TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(visitor_name)) BETWEEN 2 AND 80
  ),
  -- Janela de validade escolhida pelo morador (datas de início/fim).
  -- Fora dela, o link responde com a mesma resposta genérica do link
  -- inválido.
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  -- Nº máximo de aberturas com este link; NULL = ilimitado dentro da
  -- janela de validade (a expiração é o que limita o risco).
  max_uses INTEGER NULL CHECK (max_uses IS NULL OR max_uses >= 1),
  -- Nº de aberturas bem-sucedidas com este link.
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  -- `active` é o único estado que abre; a revogação é lógica
  -- (o registo e o histórico de uso ficam preservados).
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'revoked')
  ),
  -- Quem criou o link (morador do tenant); NULL só para links criados
  -- por um processo de sistema futuro.
  created_by UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Última abertura bem-sucedida com este link (NULL se nunca usado).
  last_used_at TIMESTAMPTZ NULL,
  -- FK composta anti-cross-tenant
  CONSTRAINT fk_guest_links_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_guest_links_tenant_id_id UNIQUE (tenant_id, id),
  -- Um token só existe uma vez (32 bytes aleatórios; a unicidade
  -- protege contra um erro de geração duplicada).
  CONSTRAINT uq_guest_links_token_hash UNIQUE (token_hash),
  CONSTRAINT chk_guest_links_valid_window CHECK (valid_until > valid_from),
  CONSTRAINT chk_guest_links_use_count_within_max CHECK (
    max_uses IS NULL OR use_count <= max_uses
  )
);

-- Abertura por link: só o link daquele hash (índice único acima).
CREATE INDEX IF NOT EXISTS idx_guest_links_tenant_unit_created_desc
  ON moravoz_core.guest_links (tenant_id, unit_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_guest_links_tenant_status_created_desc
  ON moravoz_core.guest_links (tenant_id, status, created_at DESC, id DESC);

DROP TRIGGER IF EXISTS trg_guest_links_set_updated_at ON moravoz_core.guest_links;
CREATE TRIGGER trg_guest_links_set_updated_at
  BEFORE UPDATE ON moravoz_core.guest_links
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.guest_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.guest_links FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS guest_links_select_policy ON moravoz_core.guest_links;
CREATE POLICY guest_links_select_policy ON moravoz_core.guest_links
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_links_insert_policy ON moravoz_core.guest_links;
CREATE POLICY guest_links_insert_policy ON moravoz_core.guest_links
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_links_update_policy ON moravoz_core.guest_links;
CREATE POLICY guest_links_update_policy ON moravoz_core.guest_links
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_links_delete_global_only_policy ON moravoz_core.guest_links;
CREATE POLICY guest_links_delete_global_only_policy ON moravoz_core.guest_links
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. GATE_ACCESS_LOGS — a origem `guest_link` junta-se ao vocabulário
--    de `trigger_source` (a constraint tem de ser substituída: o CHECK
--    inline da 0002 não aceita ALTER). A abertura por link NÃO exige
--    ator (`triggered_by_*` pode ser NULL: o visitante é anónimo) nem
--    `call_session_id` — o CHECK de atribuição da 0002 só exige ator
--    para `resident_app`, `web_admin` e `call_session`, e o trigger de
--    validação só valida o ator quando o resultado é `dispatched` com
--    membership.
-- ============================================================================
ALTER TABLE moravoz_core.gate_access_logs
  DROP CONSTRAINT IF EXISTS gate_access_logs_trigger_source_check;
ALTER TABLE moravoz_core.gate_access_logs
  ADD CONSTRAINT gate_access_logs_trigger_source_check CHECK (
    trigger_source IN (
      'resident_app',
      'web_admin',
      'call_session',
      'qr_assisted',
      'local_emergency',
      'system_test',
      'guest_access_code',
      'guest_link'
    )
  );

COMMENT ON COLUMN moravoz_core.gate_access_logs.trigger_source IS
  'Origem do comando de abertura. guest_access_code: abertura com a senha da estadia da casa de temporada (hóspede anónimo, sem ator nem chamada). guest_link: abertura com o link de convidado do visitante (anónimo, sem ator nem chamada).';

-- ============================================================================
-- 3. Privilégios na tabela nova (sem GRANTs, as roles de runtime
--    recebem "permission denied" — verificado em 04/12/2026 no primeiro
--    deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.guest_links
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant): SEM DELETE (a revogação é
-- só uma transição de estado, preservando o histórico de uso).
GRANT SELECT, INSERT, UPDATE ON TABLE moravoz_core.guest_links
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
-- gere os links de todos os imóveis.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.guest_links
TO moravoz_global_admin;

-- ============================================================================
-- 4. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  table_ok BOOLEAN;
  rls_ok BOOLEAN;
  trigger_source_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'guest_links'
      AND column_name IN (
        'id', 'tenant_id', 'unit_id', 'token_hash', 'visitor_name',
        'valid_from', 'valid_until', 'max_uses', 'use_count', 'status',
        'created_by', 'created_at', 'updated_at', 'last_used_at'
      )
    HAVING count(*) = 14
  ) INTO table_ok;
  IF table_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0012: a tabela moravoz_core.guest_links não ficou criada com as 14 colunas.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND c.relname = 'guest_links'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) INTO rls_ok;
  IF rls_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0012: a tabela moravoz_core.guest_links não ficou com RLS forçado.';
  END IF;

  SELECT pg_get_constraintdef(oid) LIKE '%guest_link%'
    INTO trigger_source_ok
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.gate_access_logs'::regclass
     AND conname = 'gate_access_logs_trigger_source_check';
  IF trigger_source_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0012: o CHECK de trigger_source em gate_access_logs não aceita guest_link.';
  END IF;
END;
$$;

COMMIT;
