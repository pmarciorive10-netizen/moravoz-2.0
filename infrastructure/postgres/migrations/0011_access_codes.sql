-- ============================================================================
-- MoraVoz 2.0 — Migration 0011: Senhas de acesso da casa de temporada
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabelas `moravoz_core.unit_invitations` e `moravoz_core.gate_access_logs`)
--   - `infrastructure/postgres/migrations/0010_admin_audit_log.sql`
--     (tabela `moravoz_core.admin_audit_log`)
--
-- Modelo de produto (decisão do Marcio, 05/12/2026): a casa de temporada
-- é um ambiente DIFERENTE do condomínio — NÃO há chamada para o hóspede.
-- O hóspede lê o QR fixo da casa, abre uma página diferente, digita a
-- senha da estadia e o portão abre. Senhas por estadia/hóspede (`guest`)
-- e temporárias para visitantes (`visitor`), com validade início/fim
-- escolhida pelo dono. O dono gere tudo no painel do proprietário e o
-- morador-proprietário gere no app. Ver `docs/architecture/access-codes.md`.
--
-- O que instala:
--   1. `moravoz_core.access_codes` — senhas de acesso por unidade:
--      só o hash scrypt é guardado (mesmo formato das senhas de login,
--      `scrypt$v=1$N=16384$r=8$p=1$<salt>$<hash>` — ver
--      `backend/src/core/auth/password-hash.ts`); a senha em claro (6
--      dígitos) só é devolvida uma vez, na criação. A abertura pelo
--      código usa o mesmo caminho de `POST /gate/open` e fica registada
--      em `gate_access_logs` com origem `guest_access_code`.
--   2. `gate_access_logs.trigger_source` passa a aceitar
--      `'guest_access_code'` (a origem da abertura por senha). Sem
--      hardware ligado, o resultado continua `device_offline` — nunca
--      se inventa uma abertura.
--   3. `admin_audit_log` passa a aceitar as ações
--      `access_code_created` / `access_code_revoked` e o tipo de
--      entidade `access_code` (o Relatório do painel mostra a criação
--      e a revogação de senhas pelo dono).
--   4. `unit_invitations.is_fixed_seasonal_invitation` — marca o
--      convite FIXO de longa validade da unidade única da casa de
--      temporada (o QR impresso no portão). Só há um convite fixo
--      ativo por unidade; a regeneração revoga o anterior e emite
--      outro token. O token em claro nunca é guardado — só o hash
--      SHA-256, como nos restantes convites.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0010 (só acrescenta uma coluna
--     nova e alarga CHECKs existentes, como a 0010 fez com
--     `organization_type`).
--   - NÃO cria dados: nenhuma senha nem convite é semeado.
--   - NÃO toca em auth/WebRTC/notificações/Firebase.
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
      'Migration 0011 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. ACCESS_CODES (Senhas de acesso da casa de temporada)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.access_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Unidade a que a senha abre o portão (sempre do mesmo tenant — FK composta)
  unit_id UUID NOT NULL,
  -- Hash scrypt da senha de 6 dígitos, no formato exato das senhas de
  -- login (`scrypt$v=1$N=16384$r=8$p=1$<salt>$<hash>`). A senha em claro
  -- NUNCA é guardada nem volta a ser devolvida depois da criação.
  code_hash TEXT NOT NULL CHECK (
    pg_catalog.length(code_hash) BETWEEN 20 AND 500
  ),
  -- Rótulo legível (ex.: «Estadia 12–19 dez · Família Duarte»).
  label TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 2 AND 80
  ),
  -- `guest`: senha da estadia/hóspede; `visitor`: senha temporária de
  -- um visitante do hóspede, com validade própria.
  kind TEXT NOT NULL CHECK (kind IN ('guest', 'visitor')),
  -- Janela de validade escolhida pelo dono. Fora dela, a senha é
  -- recusada com a mesma resposta genérica da senha errada.
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  -- `active` é o único estado que abre; a revogação é lógica
  -- (o registo e o histórico de uso ficam preservados).
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'revoked')
  ),
  -- Quem criou a senha (dono global ou utilizador do tenant); NULL só
  -- para senhas criadas por um processo de sistema futuro.
  created_by UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Última abertura bem-sucedida com esta senha (NULL se nunca usada).
  last_used_at TIMESTAMPTZ NULL,
  -- Nº de aberturas bem-sucedidas com esta senha.
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  -- FK composta anti-cross-tenant
  CONSTRAINT fk_access_codes_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_access_codes_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_access_codes_valid_window CHECK (valid_until > valid_from)
);

-- Abertura por senha: só códigos ativos da unidade, dentro da janela.
CREATE INDEX IF NOT EXISTS idx_access_codes_tenant_unit_active_window
  ON moravoz_core.access_codes (tenant_id, unit_id, status, valid_from, valid_until);

CREATE INDEX IF NOT EXISTS idx_access_codes_tenant_created_desc
  ON moravoz_core.access_codes (tenant_id, created_at DESC, id DESC);

DROP TRIGGER IF EXISTS trg_access_codes_set_updated_at ON moravoz_core.access_codes;
CREATE TRIGGER trg_access_codes_set_updated_at
  BEFORE UPDATE ON moravoz_core.access_codes
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.access_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.access_codes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS access_codes_select_policy ON moravoz_core.access_codes;
CREATE POLICY access_codes_select_policy ON moravoz_core.access_codes
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS access_codes_insert_policy ON moravoz_core.access_codes;
CREATE POLICY access_codes_insert_policy ON moravoz_core.access_codes
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS access_codes_update_policy ON moravoz_core.access_codes;
CREATE POLICY access_codes_update_policy ON moravoz_core.access_codes
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS access_codes_delete_global_only_policy ON moravoz_core.access_codes;
CREATE POLICY access_codes_delete_global_only_policy ON moravoz_core.access_codes
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. GATE_ACCESS_LOGS — a origem `guest_access_code` junta-se ao
--    vocabulário de `trigger_source` (a constraint tem de ser
--    substituída: o CHECK inline da 0002 não aceita ALTER).
--    A abertura por senha NÃO exige ator (`triggered_by_*` pode ser
--    NULL: o hóspede é anónimo) nem `call_session_id` — o CHECK de
--    atribuição da 0002 só exige ator para `resident_app`,
--    `web_admin` e `call_session`, e o trigger de validação só valida
--    o ator quando o resultado é `dispatched` com membership.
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
      'guest_access_code'
    )
  );

COMMENT ON COLUMN moravoz_core.gate_access_logs.trigger_source IS
  'Origem do comando de abertura. guest_access_code: abertura com a senha da estadia da casa de temporada (hóspede anónimo, sem ator nem chamada).';

-- ============================================================================
-- 3. ADMIN_AUDIT_LOG — ações e entidade das senhas de acesso
--    (o Relatório do painel mostra a criação/revogação de senhas).
-- ============================================================================
ALTER TABLE moravoz_core.admin_audit_log
  DROP CONSTRAINT IF EXISTS admin_audit_log_action_check;
ALTER TABLE moravoz_core.admin_audit_log
  ADD CONSTRAINT admin_audit_log_action_check CHECK (
    action IN (
      'organization_created',
      'organization_updated',
      'organization_removed',
      'gate_device_created',
      'gate_device_updated',
      'gate_device_removed',
      'access_code_created',
      'access_code_revoked'
    )
  );

ALTER TABLE moravoz_core.admin_audit_log
  DROP CONSTRAINT IF EXISTS admin_audit_log_entity_type_check;
ALTER TABLE moravoz_core.admin_audit_log
  ADD CONSTRAINT admin_audit_log_entity_type_check CHECK (
    entity_type IN ('organization', 'gate_device', 'access_code')
  );

-- ============================================================================
-- 4. UNIT_INVITATIONS — marca do convite FIXO da casa de temporada
-- ============================================================================
-- O convite fixo é o convite de longa validade (5 anos) da unidade
-- única da casa de temporada — o QR impresso no portão. Só há um
-- ativo por unidade: a regeneração revoga o anterior antes de emitir
-- outro token. Convites de moradores nunca têm esta marca.
ALTER TABLE moravoz_core.unit_invitations
  ADD COLUMN IF NOT EXISTS is_fixed_seasonal_invitation BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN moravoz_core.unit_invitations.is_fixed_seasonal_invitation IS
  'TRUE só no convite FIXO da unidade única de uma casa de temporada (QR impresso no portão, validade de 5 anos). A regeneração revoga o anterior e emite outro token.';

CREATE INDEX IF NOT EXISTS idx_unit_invitations_tenant_fixed_seasonal
  ON moravoz_core.unit_invitations (tenant_id, unit_id)
  WHERE is_fixed_seasonal_invitation = TRUE;

-- ============================================================================
-- 5. Privilégios na tabela nova (sem GRANTs, as roles de runtime
--    recebem "permission denied" — verificado em 04/12/2026 no primeiro
--    deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.access_codes
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant): SEM DELETE (a revogação é
-- só uma transição de estado, preservando o histórico de uso).
GRANT SELECT, INSERT, UPDATE ON TABLE moravoz_core.access_codes
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
-- gere as senhas de todos os imóveis.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.access_codes
TO moravoz_global_admin;

-- ============================================================================
-- 6. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  table_ok BOOLEAN;
  rls_ok BOOLEAN;
  trigger_source_ok BOOLEAN;
  audit_ok BOOLEAN;
  fixed_flag_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'access_codes'
      AND column_name IN (
        'id', 'tenant_id', 'unit_id', 'code_hash', 'label', 'kind',
        'valid_from', 'valid_until', 'status', 'created_by',
        'created_at', 'updated_at', 'last_used_at', 'use_count'
      )
    HAVING count(*) = 14
  ) INTO table_ok;
  IF table_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0011: a tabela moravoz_core.access_codes não ficou criada com as 14 colunas.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND c.relname = 'access_codes'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) INTO rls_ok;
  IF rls_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0011: a tabela moravoz_core.access_codes não ficou com RLS forçado.';
  END IF;

  SELECT pg_get_constraintdef(oid) LIKE '%guest_access_code%'
    INTO trigger_source_ok
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.gate_access_logs'::regclass
     AND conname = 'gate_access_logs_trigger_source_check';
  IF trigger_source_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0011: o CHECK de trigger_source em gate_access_logs não aceita guest_access_code.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
      AND conname = 'admin_audit_log_action_check'
      AND pg_get_constraintdef(oid) LIKE '%access_code_created%'
      AND pg_get_constraintdef(oid) LIKE '%access_code_revoked%'
  ) AND EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
      AND conname = 'admin_audit_log_entity_type_check'
      AND pg_get_constraintdef(oid) LIKE '%access_code%'
  ) INTO audit_ok;
  IF audit_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0011: os CHECKs de admin_audit_log não aceitam as ações/entidade de access_code.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'unit_invitations'
      AND column_name = 'is_fixed_seasonal_invitation'
  ) INTO fixed_flag_ok;
  IF fixed_flag_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0011: a coluna is_fixed_seasonal_invitation não ficou criada em moravoz_core.unit_invitations.';
  END IF;
END;
$$;

COMMIT;
