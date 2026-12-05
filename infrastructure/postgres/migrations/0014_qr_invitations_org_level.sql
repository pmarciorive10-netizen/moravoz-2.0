-- ============================================================================
-- MoraVoz 2.0 — Migration 0014: Convite QR fixo por imóvel (nível de
-- organização) + cadastro de unidades + unidade no pedido de visita
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--     (tabelas `moravoz_core.organizations` e `moravoz_core.units`)
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabelas `moravoz_core.unit_invitations` e
--     `moravoz_core.qr_call_points`)
--   - `infrastructure/postgres/migrations/0004_guest_visit_requests.sql`
--     (tabela `moravoz_core.guest_visit_requests`)
--   - `infrastructure/postgres/migrations/0010_admin_audit_log.sql` e
--     `0011_access_codes.sql` (CHECK de ações de `admin_audit_log`)
--
-- Modelo de produto (decisão do Marcio, 05/12/2026 — cadastro completo
-- do imóvel): o dono regista as unidades do condomínio/residência no
-- painel e emite o QR fixo do imóvel. O QR do condomínio é da PORTARIA
-- (convite ao nível da organização, sem unidade): o visitante lê o QR,
-- escolhe a unidade e depois o morador, e a chamada toca só para ele.
-- O QR da residência é da sua unidade única (ou da unidade escolhida).
-- A casa de temporada continua no convite fixo próprio da 0011
-- (`POST .../seasonal-invitation`) e NÃO usa este fluxo.
-- Ver `docs/architecture/admin-panel.md`.
--
-- O que instala:
--   1. `moravoz_core.unit_invitations.unit_id` deixa de ser NOT NULL:
--      o convite QR do condomínio é da organização (`unit_id` NULL) e
--      o visitante escolhe a unidade na página. A FK composta
--      `(tenant_id, unit_id)` continua a valer quando a unidade existe
--      (NULL passa no MATCH SIMPLE, como já acontece em
--      `organization_memberships` e `user_invitations`); o trigger
--      `validate_unit_invitation_write` da 0002 não exige unidade —
--      só exige emissor ativo com papel `org_admin`/`syndic`/
--      `resident_owner` (o dono emite como `org_admin`, sem unidade).
--   2. `moravoz_core.unit_invitations.is_fixed_qr_invitation` — marca
--      o convite QR FIXO de longa validade (5 anos) do imóvel. Só há
--      um aprovado por condomínio: o índice único parcial
--      `uq_unit_invitations_fixed_qr_per_tenant` impõe-no no banco
--      (a regeneração revoga o anterior antes de emitir outro token,
--      como o convite fixo da casa de temporada). O token em claro
--      nunca é guardado — só o hash SHA-256, como nos restantes
--      convites.
--   3. `moravoz_core.guest_visit_requests.unit_id` — a unidade
--      escolhida pelo visitante quando o convite é da organização
--      (NULL nos pedidos antigos e nos de convite de unidade, onde a
--      unidade vem do convite). FK composta anti-cross-tenant
--      `(tenant_id, unit_id)` para `units`.
--   4. `admin_audit_log` passa a aceitar as ações `unit_created` e
--      `qr_invitation_created` (o Relatório do painel mostra o
--      cadastro de unidades e a emissão do QR fixo pelo dono).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0013 (só acrescenta uma coluna
--     nova, alarga um CHECK existente e relaxa um NOT NULL, como a
--     0011 fez com `organization_type`).
--   - NÃO cria dados: nenhuma unidade, convite ou ponto QR é semeado.
--   - NÃO toca em auth/WebRTC/notificações/Firebase.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY inalterados
--     (as políticas ao nível da tabela já cobrem as colunas novas).
--   - FK composta `(tenant_id, unit_id)` anti-cross-tenant no pedido
--     de visita.
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0014 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. UNIT_INVITATIONS — convite ao nível da organização + marca do QR fixo
-- ============================================================================
-- O convite QR do condomínio não tem unidade: o visitante escolhe-a
-- na página do convite. (Sem IF EXISTS para DROP NOT NULL: a
-- operação é idempotente — não falha quando a coluna já é anulável.)
ALTER TABLE moravoz_core.unit_invitations
  ALTER COLUMN unit_id DROP NOT NULL;

-- Marca do convite QR FIXO do imóvel (condomínio ou residência).
ALTER TABLE moravoz_core.unit_invitations
  ADD COLUMN IF NOT EXISTS is_fixed_qr_invitation BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN moravoz_core.unit_invitations.is_fixed_qr_invitation IS
  'TRUE só no convite QR FIXO do imóvel (condomínio: convite da portaria, unit_id NULL, o visitante escolhe a unidade; residência: convite da sua unidade única ou da unidade escolhida; validade de 5 anos). A regeneração revoga o anterior e emite outro token.';

-- No máximo UM convite QR fixo aprovado por condomínio — imposto no
-- banco, não só na aplicação (a revogação liberta o lugar: o estado
-- passa a revoked e deixa de contar no índice parcial).
CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_invitations_fixed_qr_per_tenant
  ON moravoz_core.unit_invitations (tenant_id)
  WHERE is_fixed_qr_invitation AND status = 'approved';

-- ============================================================================
-- 2. GUEST_VISIT_REQUESTS — unidade escolhida pelo visitante
-- ============================================================================
ALTER TABLE moravoz_core.guest_visit_requests
  ADD COLUMN IF NOT EXISTS unit_id UUID NULL;

COMMENT ON COLUMN moravoz_core.guest_visit_requests.unit_id IS
  'Unidade escolhida pelo visitante quando o convite é da organização (QR da portaria). NULL nos pedidos de convite de unidade (a unidade vem do convite) e nos pedidos anteriores à 0014.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND t.relname = 'guest_visit_requests'
      AND c.conname = 'fk_guest_visit_requests_tenant_unit'
  ) THEN
    ALTER TABLE moravoz_core.guest_visit_requests
      ADD CONSTRAINT fk_guest_visit_requests_tenant_unit
        FOREIGN KEY (tenant_id, unit_id)
        REFERENCES moravoz_core.units (tenant_id, id)
        ON DELETE RESTRICT;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_guest_visit_requests_tenant_unit
  ON moravoz_core.guest_visit_requests (tenant_id, unit_id)
  WHERE unit_id IS NOT NULL;

-- ============================================================================
-- 3. ADMIN_AUDIT_LOG — ações do cadastro de unidades e do QR fixo
--    (o Relatório do painel mostra o cadastro de unidades e a emissão
--    do QR pelo dono; o tipo de entidade continua `organization`, por
--    isso o CHECK de entity_type não muda).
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
      'access_code_revoked',
      'unit_created',
      'qr_invitation_created'
    )
  );

-- ============================================================================
-- 4. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  unit_nullable BOOLEAN;
  fixed_flag_ok BOOLEAN;
  fixed_index_ok BOOLEAN;
  visit_unit_ok BOOLEAN;
  visit_fk_ok BOOLEAN;
  audit_ok BOOLEAN;
BEGIN
  SELECT is_nullable = 'YES'
    INTO unit_nullable
    FROM information_schema.columns
   WHERE table_schema = 'moravoz_core'
     AND table_name = 'unit_invitations'
     AND column_name = 'unit_id';
  IF unit_nullable IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: unit_invitations.unit_id continua NOT NULL.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'unit_invitations'
      AND column_name = 'is_fixed_qr_invitation'
  ) INTO fixed_flag_ok;
  IF fixed_flag_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: a coluna is_fixed_qr_invitation não ficou criada em moravoz_core.unit_invitations.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'moravoz_core'
      AND tablename = 'unit_invitations'
      AND indexname = 'uq_unit_invitations_fixed_qr_per_tenant'
  ) INTO fixed_index_ok;
  IF fixed_index_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: o índice único parcial uq_unit_invitations_fixed_qr_per_tenant não ficou criado.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'guest_visit_requests'
      AND column_name = 'unit_id'
  ) INTO visit_unit_ok;
  IF visit_unit_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: a coluna unit_id não ficou criada em moravoz_core.guest_visit_requests.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moravoz_core.guest_visit_requests'::regclass
      AND conname = 'fk_guest_visit_requests_tenant_unit'
  ) INTO visit_fk_ok;
  IF visit_fk_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: a FK fk_guest_visit_requests_tenant_unit não ficou criada em moravoz_core.guest_visit_requests.';
  END IF;

  SELECT pg_get_constraintdef(oid) LIKE '%unit_created%'
     AND pg_get_constraintdef(oid) LIKE '%qr_invitation_created%'
    INTO audit_ok
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
     AND conname = 'admin_audit_log_action_check';
  IF audit_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0014: o CHECK de admin_audit_log não aceita as ações unit_created / qr_invitation_created.';
  END IF;
END;
$$;

COMMIT;
