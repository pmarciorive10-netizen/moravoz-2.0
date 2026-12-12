-- ============================================================================
-- MoraVoz 2.0 — Migration 0021: Auditoria das ações do administrador
-- do imóvel (`admin_audit_log` passa a aceitar atores de tenant)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0010_admin_audit_log.sql`
--     (tabela append-only, `actor_role` só 'global_admin', sem tenant)
--   - `0011_access_codes.sql` e `0014_qr_invitations_org_level.sql`
--     (CHECKs de ação/entidade alargados)
--
-- Modelo de produto (decisão do Marcio, 12/12/2026): as ações de
-- gestão do administrador do imóvel (convidar, remover morador,
-- regenerar o QR fixo, senhas de acesso, editar o imóvel, módulo
-- padrão do ponto QR) ficam registadas no mesmo Relatório das ações
-- do dono, com ator, papel e imóvel. Até aqui era a lacuna
-- conhecida dos passos 3–5: o CHECK de `actor_role` só aceitava
-- 'global_admin' e a tabela nem tinha tenant nem acesso para a
-- role de tenant (`moravoz_app`).
--
-- O que instala:
--   1. `tenant_id` (NULL nas linhas do dono; obrigatório nas linhas
--      de tenant — CHECK de coerência). É a chave do isolamento:
--      o administrador só vê as linhas do seu imóvel (RLS).
--   2. `actor_role` alargado: 'global_admin' + papéis de tenant que
--      gerem ('org_admin', 'syndic', 'technician' e
--      'resident_owner' — este gere senhas de acesso no app,
--      `ACCESS_CODE_MANAGE_ROLES`). 'resident'/'dependent'/
--      'doorman' continuam fora: não fazem gestão.
--   3. Ações novas: 'member_invited', 'member_invite_revoked',
--      'member_removed', 'qr_point_default_device_changed'
--      (QR regenerado reutiliza 'qr_invitation_created', senha
--      reutiliza 'access_code_created'/'access_code_revoked' e
--      editar o imóvel reutiliza 'organization_updated').
--      Entidades novas: 'member', 'invitation', 'qr_call_point'.
--   4. RLS + GRANTs para `moravoz_app`: SELECT/INSERT só das linhas
--      do tenant da transação (`app.current_tenant_id`), nunca
--      linhas do dono nem de outro imóvel. Sem UPDATE/DELETE para
--      ninguém — continua append-only.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0020 nem linhas existentes
--     (as do dono ficam com tenant_id NULL e continuam válidas).
--   - NÃO decide QUEM pode fazer cada ação: isso é regra da
--     aplicação (sessões validadas no banco). O banco só garante
--     coerência (ator de tenant ⇔ tenant presente) e isolamento.
--   - NÃO toca em auth, notificações, WebRTC ou Firebase.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (ADD COLUMN IF NOT EXISTS,
--     DROP CONSTRAINT/POLICY IF EXISTS + ADD/CREATE).
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0021 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. TENANT_ID — imóvel da ação (NULL = ação do dono)
-- ============================================================================
ALTER TABLE moravoz_core.admin_audit_log
  ADD COLUMN IF NOT EXISTS tenant_id UUID NULL
    REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT;

COMMENT ON COLUMN moravoz_core.admin_audit_log.tenant_id IS
  'Imóvel da ação quando o ator é do tenant (org_admin/syndic/technician/resident_owner). NULL nas ações do dono (global_admin). Chave do isolamento RLS da auditoria por imóvel.';

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_tenant_created_at
  ON moravoz_core.admin_audit_log (tenant_id, created_at DESC, id DESC);

-- ============================================================================
-- 2. CHECKS — ator, coerência tenant, ações e entidades de tenant
-- ============================================================================
ALTER TABLE moravoz_core.admin_audit_log
  DROP CONSTRAINT IF EXISTS admin_audit_log_actor_role_check;
ALTER TABLE moravoz_core.admin_audit_log
  ADD CONSTRAINT admin_audit_log_actor_role_check CHECK (
    actor_role IN (
      'global_admin',
      'org_admin',
      'syndic',
      'technician',
      'resident_owner'
    )
  );

-- Ator de tenant ⇔ tenant presente; dono ⇔ tenant ausente.
ALTER TABLE moravoz_core.admin_audit_log
  DROP CONSTRAINT IF EXISTS admin_audit_log_tenant_scope_check;
ALTER TABLE moravoz_core.admin_audit_log
  ADD CONSTRAINT admin_audit_log_tenant_scope_check CHECK (
    (actor_role = 'global_admin' AND tenant_id IS NULL)
    OR (actor_role <> 'global_admin' AND tenant_id IS NOT NULL)
  );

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
      'qr_invitation_created',
      'member_invited',
      'member_invite_revoked',
      'member_removed',
      'qr_point_default_device_changed'
    )
  );

ALTER TABLE moravoz_core.admin_audit_log
  DROP CONSTRAINT IF EXISTS admin_audit_log_entity_type_check;
ALTER TABLE moravoz_core.admin_audit_log
  ADD CONSTRAINT admin_audit_log_entity_type_check CHECK (
    entity_type IN (
      'organization',
      'gate_device',
      'access_code',
      'member',
      'invitation',
      'qr_call_point'
    )
  );

COMMENT ON TABLE moravoz_core.admin_audit_log IS
  'Registo permanente (append-only) das ações de gestão: do proprietário (tenant_id NULL) e do administrador do imóvel (tenant_id = imóvel, papéis org_admin/syndic/technician/resident_owner). Lido pelo Relatório do dono (tudo) e pela atividade recente do painel do imóvel (só o seu tenant, via RLS).';

-- ============================================================================
-- 3. RLS + PRIVILÉGIOS — tenant só vê/regista as linhas do seu imóvel
-- ============================================================================
DROP POLICY IF EXISTS admin_audit_log_select_tenant_policy
  ON moravoz_core.admin_audit_log;
CREATE POLICY admin_audit_log_select_tenant_policy
  ON moravoz_core.admin_audit_log
  FOR SELECT
  USING (
    moravoz_core.current_access_scope() = 'tenant'
    AND tenant_id IS NOT NULL
    AND tenant_id = moravoz_core.current_tenant_id()
  );

DROP POLICY IF EXISTS admin_audit_log_insert_tenant_policy
  ON moravoz_core.admin_audit_log;
CREATE POLICY admin_audit_log_insert_tenant_policy
  ON moravoz_core.admin_audit_log
  FOR INSERT
  WITH CHECK (
    moravoz_core.current_access_scope() = 'tenant'
    AND tenant_id IS NOT NULL
    AND tenant_id = moravoz_core.current_tenant_id()
    AND actor_role IN ('org_admin', 'syndic', 'technician', 'resident_owner')
  );

-- moravoz_app (pool de tenant): só lê e regista; RLS acima limita ao
-- tenant da transação. Sem UPDATE/DELETE (append-only).
GRANT SELECT, INSERT ON TABLE moravoz_core.admin_audit_log TO moravoz_app;

-- ============================================================================
-- 4. Verificação estrutural (fail-fast: sem ela, COMMIT não acontece)
-- ============================================================================
DO $$
DECLARE
  actor_def text;
  action_def text;
  entity_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO actor_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
     AND conname = 'admin_audit_log_actor_role_check';
  IF actor_def IS NULL
     OR actor_def NOT LIKE '%''org_admin''%'
     OR actor_def NOT LIKE '%''syndic''%'
     OR actor_def NOT LIKE '%''technician''%'
     OR actor_def NOT LIKE '%''resident_owner''%' THEN
    RAISE EXCEPTION 'Migration 0021: CHECK de actor_role sem os papéis de tenant (def: %).', actor_def;
  END IF;
  IF actor_def LIKE '%''resident''::%' OR actor_def LIKE '%''doorman''%' THEN
    RAISE EXCEPTION 'Migration 0021: CHECK de actor_role passou a aceitar resident/doorman (def: %).', actor_def;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'moravoz_core'
       AND table_name = 'admin_audit_log'
       AND column_name = 'tenant_id'
       AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'Migration 0021: falta a coluna tenant_id (nullable) em admin_audit_log.';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO action_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
     AND conname = 'admin_audit_log_action_check';
  IF action_def IS NULL
     OR action_def NOT LIKE '%''member_invited''%'
     OR action_def NOT LIKE '%''member_removed''%'
     OR action_def NOT LIKE '%''qr_point_default_device_changed''%' THEN
    RAISE EXCEPTION 'Migration 0021: CHECK de ação sem as ações de tenant (def: %).', action_def;
  END IF;

  SELECT pg_get_constraintdef(oid) INTO entity_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.admin_audit_log'::regclass
     AND conname = 'admin_audit_log_entity_type_check';
  IF entity_def IS NULL
     OR entity_def NOT LIKE '%''member''%'
     OR entity_def NOT LIKE '%''invitation''%'
     OR entity_def NOT LIKE '%''qr_call_point''%' THEN
    RAISE EXCEPTION 'Migration 0021: CHECK de entidade sem member/invitation/qr_call_point (def: %).', entity_def;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policy
     WHERE polrelid = 'moravoz_core.admin_audit_log'::regclass
       AND polname = 'admin_audit_log_select_tenant_policy'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_policy
     WHERE polrelid = 'moravoz_core.admin_audit_log'::regclass
       AND polname = 'admin_audit_log_insert_tenant_policy'
  ) THEN
    RAISE EXCEPTION 'Migration 0021: faltam as políticas RLS de tenant em admin_audit_log.';
  END IF;
END;
$$;

COMMIT;
