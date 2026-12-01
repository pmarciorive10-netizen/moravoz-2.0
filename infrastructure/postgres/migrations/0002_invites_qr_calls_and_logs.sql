-- ============================================================================
-- MoraVoz 2.0 — Migration 0002: Convites, QR Calls, Chamadas WebRTC e Logs Imutáveis
-- Etapas 4.2 e 4.2.1 (Hardening de Integridade, Máquina de Estados e Auditoria 3 Estágios)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql` (preservada intacta)
--
-- Tabelas criadas no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.unit_invitations  (convites de moradores com aprovação, RBAC e token hash)
--   2. moravoz_core.qr_call_points    (pontos de chamada QR: portaria geral ou unidade específica)
--   3. moravoz_core.call_sessions     (chamadas WebRTC de visitantes com atendimento atômico)
--   4. moravoz_core.gate_access_logs  (auditoria append-only em 3 estágios físicos/eletrônicos)
--
-- Garantias estruturais:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY em TODAS as tabelas.
--   - FKs compostas de 3 colunas `(tenant_id, membership_id, user_id)` + CHECK de pareamento
--     estrito para impedir vínculos cruzados entre usuários, memberships e tenants.
--   - Triggers `SECURITY INVOKER` com `SET search_path = pg_catalog, moravoz_core` e filtros
--     explícitos por `tenant_id`, operando sem superuser, owner ou BYPASSRLS.
--   - Remoção de `DELETE` para `moravoz_app` (histórico preservado por máquina de estados).
--   - Proteção de `gate_access_logs` contra UPDATE, DELETE e TRUNCATE (ver modelo de ameaça
--     sobre limites frente a superusuários e administradores DDL na documentação).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0002 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- 0.1 Adiciona constraint única composta de 3 colunas em `organization_memberships`
--     sem alterar a Migration 0001 (idempotente; totalmente compatível com PK `id` e
--     com `uq_memberships_tenant_id_id`). Permite FKs compostas `(tenant_id, membership_id, user_id)`.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'moravoz_core'
      AND t.relname = 'organization_memberships'
      AND c.conname = 'uq_memberships_tenant_id_user_id'
  ) THEN
    ALTER TABLE moravoz_core.organization_memberships
      ADD CONSTRAINT uq_memberships_tenant_id_user_id
      UNIQUE (tenant_id, id, user_id);
  END IF;
END;
$$;

-- ============================================================================
-- FUNÇÕES DE TRIGGER (SECURITY INVOKER, search_path fixo, sem BYPASSRLS)
-- ============================================================================

-- Função de trigger para proteção append-only em logs de auditoria (UPDATE, DELETE e TRUNCATE).
-- Nota de segurança: bloqueia mutações das roles de runtime e erros acidentais de manutenção,
-- porém superusuários (POSTGRES_USER) e administradores com poder de DDL (moravoz_migrator)
-- ainda podem desabilitar ou remover triggers. A aplicação NUNCA deve operar com essas roles.
CREATE OR REPLACE FUNCTION moravoz_core.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
BEGIN
  RAISE EXCEPTION
    'Operação % bloqueada: registros em %.% são estritamente imutáveis (append-only).',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.prevent_audit_log_mutation() FROM PUBLIC;

-- ============================================================================
-- 1. UNIT_INVITATIONS (Convites de moradores com aprovação, RBAC e uso único)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.unit_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  unit_id UUID NOT NULL,
  invited_email TEXT NOT NULL CHECK (
    invited_email = pg_catalog.lower(pg_catalog.btrim(invited_email))
    AND pg_catalog.length(invited_email) BETWEEN 5 AND 254
    AND pg_catalog.strpos(invited_email, '@') > 1
  ),
  invited_full_name TEXT NULL CHECK (
    invited_full_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(invited_full_name)) BETWEEN 2 AND 160
  ),
  invited_phone_e164 TEXT NULL CHECK (
    invited_phone_e164 IS NULL
    OR invited_phone_e164 ~ '^\+[1-9][0-9]{7,14}$'
  ),
  target_role TEXT NOT NULL DEFAULT 'resident' CHECK (
    target_role IN ('resident_owner', 'resident', 'dependent')
  ),
  status TEXT NOT NULL DEFAULT 'approved' CHECK (
    status IN (
      'pending_approval',
      'approved',
      'rejected',
      'accepted',
      'expired',
      'revoked'
    )
  ),
  -- Indica se o convite exigiu aprovação administrativa (ex.: limite de moradores da unidade excedido)
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  -- Hash SHA-256 (64 hex) do token de ativação de uso único (nunca armazenar token puro)
  activation_token_hash TEXT NOT NULL CHECK (
    activation_token_hash ~ '^[0-9a-f]{64}$'
  ),
  invited_by_user_id UUID NOT NULL,
  invited_by_membership_id UUID NOT NULL,
  reviewed_by_user_id UUID NULL,
  reviewed_by_membership_id UUID NULL,
  reviewed_at TIMESTAMPTZ NULL,
  review_note TEXT NULL CHECK (
    review_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(review_note)) BETWEEN 1 AND 300
  ),
  revoked_by_user_id UUID NULL,
  revoked_by_membership_id UUID NULL,
  revoked_at TIMESTAMPTZ NULL,
  revocation_reason TEXT NULL CHECK (
    revocation_reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(revocation_reason)) BETWEEN 1 AND 300
  ),
  accepted_by_user_id UUID NULL,
  accepted_membership_id UUID NULL,
  accepted_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FKs compostas anti-cross-tenant e vinculação estrita (tenant_id, membership_id, user_id)
  CONSTRAINT fk_unit_invitations_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_unit_invitations_invited_by_membership
    FOREIGN KEY (tenant_id, invited_by_membership_id, invited_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_unit_invitations_reviewed_by_membership
    FOREIGN KEY (tenant_id, reviewed_by_membership_id, reviewed_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_unit_invitations_revoked_by_membership
    FOREIGN KEY (tenant_id, revoked_by_membership_id, revoked_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_unit_invitations_accepted_membership
    FOREIGN KEY (tenant_id, accepted_membership_id, accepted_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_unit_invitations_token_hash UNIQUE (activation_token_hash),
  CONSTRAINT uq_unit_invitations_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_unit_invitations_expires_after_created CHECK (expires_at > created_at),
  -- Pareamento estrito (anula brecha de MATCH SIMPLE com colunas parcialmente nulas)
  CONSTRAINT chk_unit_invitations_review_pair CHECK (
    (reviewed_by_user_id IS NULL AND reviewed_by_membership_id IS NULL AND reviewed_at IS NULL)
    OR (reviewed_by_user_id IS NOT NULL AND reviewed_by_membership_id IS NOT NULL AND reviewed_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_revoke_pair CHECK (
    (revoked_by_user_id IS NULL AND revoked_by_membership_id IS NULL AND revoked_at IS NULL)
    OR (revoked_by_user_id IS NOT NULL AND revoked_by_membership_id IS NOT NULL AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_accept_pair CHECK (
    (accepted_by_user_id IS NULL AND accepted_membership_id IS NULL AND accepted_at IS NULL)
    OR (accepted_by_user_id IS NOT NULL AND accepted_membership_id IS NOT NULL AND accepted_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_pending_flag CHECK (
    status <> 'pending_approval'
    OR requires_approval = TRUE
  ),
  CONSTRAINT chk_unit_invitations_rejected_requires_review CHECK (
    status <> 'rejected'
    OR (reviewed_by_user_id IS NOT NULL AND reviewed_by_membership_id IS NOT NULL AND reviewed_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_revoked_requires_actor CHECK (
    status <> 'revoked'
    OR (revoked_by_user_id IS NOT NULL AND revoked_by_membership_id IS NOT NULL AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_accepted_requires_actor CHECK (
    status <> 'accepted'
    OR (accepted_by_user_id IS NOT NULL AND accepted_membership_id IS NOT NULL AND accepted_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_open_no_terminal_actors CHECK (
    status NOT IN ('pending_approval', 'approved')
    OR (accepted_by_user_id IS NULL AND revoked_by_user_id IS NULL)
  )
);

-- Evita convites abertos duplicados para o mesmo e-mail na mesma unidade do mesmo tenant
CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_invitations_active_email_per_unit
  ON moravoz_core.unit_invitations (tenant_id, unit_id, invited_email)
  WHERE status IN ('pending_approval', 'approved');

CREATE INDEX IF NOT EXISTS idx_unit_invitations_tenant_status_expires
  ON moravoz_core.unit_invitations (tenant_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_unit_invitations_tenant_unit
  ON moravoz_core.unit_invitations (tenant_id, unit_id);

CREATE INDEX IF NOT EXISTS idx_unit_invitations_tenant_invited_by
  ON moravoz_core.unit_invitations (tenant_id, invited_by_user_id);

CREATE INDEX IF NOT EXISTS idx_unit_invitations_tenant_accepted_by
  ON moravoz_core.unit_invitations (tenant_id, accepted_by_user_id)
  WHERE accepted_by_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION moravoz_core.validate_unit_invitation_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
DECLARE
  v_membership RECORD;
  v_user RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('pending_approval', 'approved') THEN
      RAISE EXCEPTION
        'Convite só pode ser criado nos estados "pending_approval" ou "approved" (recebido: "%").',
        NEW.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.requires_approval = TRUE AND NEW.status <> 'pending_approval' THEN
      RAISE EXCEPTION
        'Convite com requires_approval=true deve iniciar em "pending_approval".'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.reviewed_by_user_id IS NOT NULL
       OR NEW.revoked_by_user_id IS NOT NULL
       OR NEW.accepted_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION
        'Convite recém-criado não pode conter atores de revisão, revogação ou aceitação.'
        USING ERRCODE = '22023';
    END IF;

    SELECT m.status, m.role, m.unit_id
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.invited_by_membership_id
       AND m.user_id = NEW.invited_by_user_id;

    IF NOT FOUND OR v_membership.status <> 'active' THEN
      RAISE EXCEPTION
        'O emissor do convite deve possuir membership ativo no tenant informado.'
        USING ERRCODE = '42501';
    END IF;

    IF v_membership.role NOT IN ('org_admin', 'syndic', 'resident_owner') THEN
      RAISE EXCEPTION
        'Papel "%" não tem autorização para emitir convites de unidade.',
        v_membership.role
        USING ERRCODE = '42501';
    END IF;

    IF v_membership.role = 'resident_owner' AND v_membership.unit_id IS DISTINCT FROM NEW.unit_id THEN
      RAISE EXCEPTION
        'resident_owner só pode emitir convites para a sua própria unidade.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.status IN ('rejected', 'accepted', 'expired', 'revoked') THEN
    RAISE EXCEPTION
      'Convite em estado terminal "%" não pode ser alterado.',
      OLD.status
      USING ERRCODE = '22023';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
     OR NEW.invited_email IS DISTINCT FROM OLD.invited_email
     OR NEW.target_role IS DISTINCT FROM OLD.target_role
     OR NEW.requires_approval IS DISTINCT FROM OLD.requires_approval
     OR NEW.activation_token_hash IS DISTINCT FROM OLD.activation_token_hash
     OR NEW.invited_by_user_id IS DISTINCT FROM OLD.invited_by_user_id
     OR NEW.invited_by_membership_id IS DISTINCT FROM OLD.invited_by_membership_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'Campos estruturais e token de ativação do convite são imutáveis após a criação.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION
      'Atualização de convite exige transição explícita de estado (estado atual: "%").',
      OLD.status
      USING ERRCODE = '22023';
  END IF;

  -- 1) Aprovação ou rejeição: somente a partir de pending_approval e por org_admin/syndic ativo
  IF OLD.status = 'pending_approval' AND NEW.status IN ('approved', 'rejected') THEN
    IF NEW.reviewed_by_user_id IS NULL
       OR NEW.reviewed_by_membership_id IS NULL
       OR NEW.reviewed_at IS NULL THEN
      RAISE EXCEPTION
        'Transição para "%" exige revisor (usuário, membership e timestamp).',
        NEW.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.revoked_by_user_id IS NOT NULL OR NEW.accepted_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION
        'Transição para "%" não pode preencher dados de revogação ou aceitação.',
        NEW.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.status = 'approved' AND pg_catalog.now() > OLD.expires_at THEN
      RAISE EXCEPTION
        'Convite expirado não pode ser aprovado.'
        USING ERRCODE = '22023';
    END IF;

    SELECT m.status, m.role
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.reviewed_by_membership_id
       AND m.user_id = NEW.reviewed_by_user_id;

    IF NOT FOUND
       OR v_membership.status <> 'active'
       OR v_membership.role NOT IN ('org_admin', 'syndic') THEN
      RAISE EXCEPTION
        'Somente org_admin ou syndic com membership ativo no tenant pode aprovar ou rejeitar convites.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- 2) Revogação: a partir de pending_approval ou approved por org_admin, syndic ou resident_owner da unidade
  IF OLD.status IN ('pending_approval', 'approved') AND NEW.status = 'revoked' THEN
    IF NEW.revoked_by_user_id IS NULL
       OR NEW.revoked_by_membership_id IS NULL
       OR NEW.revoked_at IS NULL THEN
      RAISE EXCEPTION
        'Revogação de convite exige ator (usuário, membership e timestamp).'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.accepted_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION
        'Convite revogado não pode conter dados de aceitação.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.reviewed_by_user_id IS DISTINCT FROM OLD.reviewed_by_user_id
       OR NEW.reviewed_by_membership_id IS DISTINCT FROM OLD.reviewed_by_membership_id
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
      RAISE EXCEPTION
        'Histórico de revisão do convite não pode ser alterado durante revogação.'
        USING ERRCODE = '42501';
    END IF;

    SELECT m.status, m.role, m.unit_id
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.revoked_by_membership_id
       AND m.user_id = NEW.revoked_by_user_id;

    IF NOT FOUND OR v_membership.status <> 'active' THEN
      RAISE EXCEPTION
        'Quem revoga o convite deve possuir membership ativo no tenant.'
        USING ERRCODE = '42501';
    END IF;

    IF v_membership.role NOT IN ('org_admin', 'syndic')
       AND NOT (v_membership.role = 'resident_owner' AND v_membership.unit_id = OLD.unit_id) THEN
      RAISE EXCEPTION
        'Somente org_admin, syndic ou resident_owner da própria unidade pode revogar o convite.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- 3) Expiração: a partir de pending_approval ou approved, somente após expires_at
  IF OLD.status IN ('pending_approval', 'approved') AND NEW.status = 'expired' THEN
    IF pg_catalog.now() < OLD.expires_at THEN
      RAISE EXCEPTION
        'Convite só pode ser marcado como "expired" após o vencimento (expires_at).'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.accepted_by_user_id IS NOT NULL OR NEW.revoked_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION
        'Convite expirado não pode conter dados de aceitação ou revogação.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.reviewed_by_user_id IS DISTINCT FROM OLD.reviewed_by_user_id
       OR NEW.reviewed_by_membership_id IS DISTINCT FROM OLD.reviewed_by_membership_id
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
      RAISE EXCEPTION
        'Histórico de revisão do convite não pode ser alterado durante expiração.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  -- 4) Aceitação: exclusivamente approved -> accepted, dentro da validade, com membership
  --    criado na mesma transação e usuário ativo com e-mail verificado idêntico ao convidado
  IF OLD.status = 'approved' AND NEW.status = 'accepted' THEN
    IF pg_catalog.now() > OLD.expires_at THEN
      RAISE EXCEPTION
        'Convite expirado não pode ser aceito.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.accepted_by_user_id IS NULL
       OR NEW.accepted_membership_id IS NULL
       OR NEW.accepted_at IS NULL THEN
      RAISE EXCEPTION
        'Aceitação de convite exige accepted_by_user_id, accepted_membership_id e accepted_at.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.revoked_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION
        'Convite aceito não pode conter dados de revogação.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.reviewed_by_user_id IS DISTINCT FROM OLD.reviewed_by_user_id
       OR NEW.reviewed_by_membership_id IS DISTINCT FROM OLD.reviewed_by_membership_id
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
      RAISE EXCEPTION
        'Histórico de revisão do convite não pode ser alterado durante aceitação.'
        USING ERRCODE = '42501';
    END IF;

    SELECT m.status, m.role, m.unit_id
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.accepted_membership_id
       AND m.user_id = NEW.accepted_by_user_id;

    IF NOT FOUND
       OR v_membership.status <> 'active'
       OR v_membership.unit_id IS DISTINCT FROM OLD.unit_id
       OR v_membership.role IS DISTINCT FROM OLD.target_role THEN
      RAISE EXCEPTION
        'Membership aceitante deve estar ativo e corresponder exatamente ao tenant, unidade e papel do convite.'
        USING ERRCODE = '42501';
    END IF;

    -- Visível sob moravoz_app via users_select_policy porque o membership já foi inserido nesta transação
    SELECT u.email, u.email_verified_at, u.status
      INTO v_user
      FROM moravoz_core.users u
     WHERE u.id = NEW.accepted_by_user_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION
        'Usuário aceitante não encontrado ou inacessível sob o contexto de RLS atual.'
        USING ERRCODE = '42501';
    END IF;

    IF v_user.status <> 'active' THEN
      RAISE EXCEPTION
        'Somente usuários com conta ativa podem aceitar convites.'
        USING ERRCODE = '42501';
    END IF;

    IF v_user.email_verified_at IS NULL THEN
      RAISE EXCEPTION
        'Aceitação de convite exige conta com e-mail previamente verificado.'
        USING ERRCODE = '42501';
    END IF;

    IF v_user.email IS DISTINCT FROM OLD.invited_email THEN
      RAISE EXCEPTION
        'O e-mail do usuário aceitante não corresponde ao e-mail convidado.'
        USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'Transição de estado inválida em unit_invitations: "%" -> "%".',
    OLD.status, NEW.status
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.validate_unit_invitation_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_unit_invitations_validate ON moravoz_core.unit_invitations;
CREATE TRIGGER trg_unit_invitations_validate
  BEFORE INSERT OR UPDATE ON moravoz_core.unit_invitations
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.validate_unit_invitation_write();

DROP TRIGGER IF EXISTS trg_unit_invitations_set_updated_at ON moravoz_core.unit_invitations;
CREATE TRIGGER trg_unit_invitations_set_updated_at
  BEFORE UPDATE ON moravoz_core.unit_invitations
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.unit_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.unit_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS unit_invitations_tenant_isolation_policy ON moravoz_core.unit_invitations;
DROP POLICY IF EXISTS unit_invitations_select_policy ON moravoz_core.unit_invitations;
CREATE POLICY unit_invitations_select_policy ON moravoz_core.unit_invitations
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS unit_invitations_insert_policy ON moravoz_core.unit_invitations;
CREATE POLICY unit_invitations_insert_policy ON moravoz_core.unit_invitations
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS unit_invitations_update_policy ON moravoz_core.unit_invitations;
CREATE POLICY unit_invitations_update_policy ON moravoz_core.unit_invitations
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS unit_invitations_delete_global_only_policy ON moravoz_core.unit_invitations;
CREATE POLICY unit_invitations_delete_global_only_policy ON moravoz_core.unit_invitations
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. QR_CALL_POINTS (Pontos de chamada via QR Code: portaria geral ou unidade)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.qr_call_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- NULL quando ponto geral do condomínio/portaria; preenchido quando QR individual de unidade
  unit_id UUID NULL,
  default_gate_device_id UUID NULL,
  point_scope TEXT NOT NULL CHECK (
    point_scope IN ('condominium_entrance', 'unit_direct')
  ),
  label TEXT NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 2 AND 120),
  location_description TEXT NULL CHECK (
    location_description IS NULL
    OR pg_catalog.length(pg_catalog.btrim(location_description)) BETWEEN 1 AND 240
  ),
  -- Token público opaco de alta entropia (>= 32 chars base64url ≈ 192+ bits) impresso no QR
  public_token TEXT NOT NULL CHECK (
    public_token ~ '^[A-Za-z0-9_-]{32,128}$'
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'disabled', 'revoked')
  ),
  revoked_by_user_id UUID NULL,
  revoked_by_membership_id UUID NULL,
  revoked_at TIMESTAMPTZ NULL,
  revocation_reason TEXT NULL CHECK (
    revocation_reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(revocation_reason)) BETWEEN 1 AND 300
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FKs compostas anti-cross-tenant
  CONSTRAINT fk_qr_call_points_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_qr_call_points_tenant_gate_device
    FOREIGN KEY (tenant_id, default_gate_device_id)
    REFERENCES moravoz_core.gate_devices (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_qr_call_points_revoked_by_membership
    FOREIGN KEY (tenant_id, revoked_by_membership_id, revoked_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_qr_call_points_public_token UNIQUE (public_token),
  CONSTRAINT uq_qr_call_points_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_qr_call_points_scope_unit CHECK (
    (point_scope = 'condominium_entrance' AND unit_id IS NULL)
    OR (point_scope = 'unit_direct' AND unit_id IS NOT NULL)
  ),
  CONSTRAINT chk_qr_call_points_revoke_pair CHECK (
    (revoked_by_user_id IS NULL AND revoked_by_membership_id IS NULL AND revoked_at IS NULL)
    OR (revoked_by_user_id IS NOT NULL AND revoked_by_membership_id IS NOT NULL AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT chk_qr_call_points_revoked_consistency CHECK (
    (status <> 'revoked' AND revoked_by_user_id IS NULL AND revoked_by_membership_id IS NULL AND revoked_at IS NULL AND revocation_reason IS NULL)
    OR (status = 'revoked' AND revoked_by_user_id IS NOT NULL AND revoked_by_membership_id IS NOT NULL AND revoked_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_qr_call_points_tenant_status
  ON moravoz_core.qr_call_points (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_qr_call_points_tenant_unit
  ON moravoz_core.qr_call_points (tenant_id, unit_id)
  WHERE unit_id IS NOT NULL;

CREATE OR REPLACE FUNCTION moravoz_core.validate_qr_call_point_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
DECLARE
  v_membership RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('active', 'disabled') THEN
      RAISE EXCEPTION
        'Ponto QR só pode ser criado nos estados "active" ou "disabled" (recebido: "%").',
        NEW.status
        USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION
      'Ponto QR revogado é terminal e não pode ser reativado ou modificado.'
      USING ERRCODE = '22023';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.point_scope IS DISTINCT FROM OLD.point_scope
     OR NEW.unit_id IS DISTINCT FROM OLD.unit_id
     OR NEW.public_token IS DISTINCT FROM OLD.public_token
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'Campos estruturais (point_scope, unit_id, public_token) do ponto QR são imutáveis após a criação.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'revoked' THEN
    SELECT m.status, m.role, m.unit_id
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.revoked_by_membership_id
       AND m.user_id = NEW.revoked_by_user_id;

    IF NOT FOUND OR v_membership.status <> 'active' THEN
      RAISE EXCEPTION
        'Quem revoga o ponto QR deve possuir membership ativo no tenant.'
        USING ERRCODE = '42501';
    END IF;

    IF v_membership.role NOT IN ('org_admin', 'syndic')
       AND NOT (
         OLD.point_scope = 'unit_direct'
         AND v_membership.role = 'resident_owner'
         AND v_membership.unit_id = OLD.unit_id
       ) THEN
      RAISE EXCEPTION
        'Somente org_admin, syndic ou resident_owner da unidade vinculada pode revogar este ponto QR.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.validate_qr_call_point_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_qr_call_points_validate ON moravoz_core.qr_call_points;
CREATE TRIGGER trg_qr_call_points_validate
  BEFORE INSERT OR UPDATE ON moravoz_core.qr_call_points
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.validate_qr_call_point_write();

DROP TRIGGER IF EXISTS trg_qr_call_points_set_updated_at ON moravoz_core.qr_call_points;
CREATE TRIGGER trg_qr_call_points_set_updated_at
  BEFORE UPDATE ON moravoz_core.qr_call_points
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.qr_call_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.qr_call_points FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS qr_call_points_tenant_isolation_policy ON moravoz_core.qr_call_points;
DROP POLICY IF EXISTS qr_call_points_select_policy ON moravoz_core.qr_call_points;
CREATE POLICY qr_call_points_select_policy ON moravoz_core.qr_call_points
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS qr_call_points_insert_policy ON moravoz_core.qr_call_points;
CREATE POLICY qr_call_points_insert_policy ON moravoz_core.qr_call_points
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS qr_call_points_update_policy ON moravoz_core.qr_call_points;
CREATE POLICY qr_call_points_update_policy ON moravoz_core.qr_call_points
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS qr_call_points_delete_global_only_policy ON moravoz_core.qr_call_points;
CREATE POLICY qr_call_points_delete_global_only_policy ON moravoz_core.qr_call_points
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 3. CALL_SESSIONS (Chamadas WebRTC iniciadas pelo visitante — atendimento atômico)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.call_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  qr_call_point_id UUID NOT NULL,
  -- Unidade chamada (obrigatória e idêntica ao ponto QR quando unit_direct; opcional na portaria)
  target_unit_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'ringing' CHECK (
    status IN ('ringing', 'answered', 'canceled', 'missed', 'ended')
  ),
  -- Registro atômico de quem atendeu (garantido no mesmo tenant e membership)
  answered_by_user_id UUID NULL,
  answered_by_membership_id UUID NULL,
  answered_device_label TEXT NULL CHECK (
    answered_device_label IS NULL
    OR pg_catalog.length(pg_catalog.btrim(answered_device_label)) BETWEEN 1 AND 80
  ),
  visitor_display_name TEXT NULL CHECK (
    visitor_display_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(visitor_display_name)) BETWEEN 1 AND 80
  ),
  -- Hash SHA-256 único do token efêmero de sessão do visitante (sinalização WebRTC futura)
  guest_session_token_hash TEXT NOT NULL CHECK (
    guest_session_token_hash ~ '^[0-9a-f]{64}$'
  ),
  webrtc_room_id TEXT NOT NULL CHECK (
    webrtc_room_id ~ '^[a-zA-Z0-9._-]{12,128}$'
  ),
  ring_started_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  answered_at TIMESTAMPTZ NULL,
  ended_at TIMESTAMPTZ NULL,
  end_reason TEXT NULL CHECK (
    end_reason IS NULL
    OR end_reason IN (
      'caller_hangup',
      'callee_hangup',
      'timeout',
      'rejected',
      'network_error',
      'system_canceled'
    )
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FKs compostas anti-cross-tenant e vinculação estrita de 3 colunas do atendente
  CONSTRAINT fk_call_sessions_tenant_qr_point
    FOREIGN KEY (tenant_id, qr_call_point_id)
    REFERENCES moravoz_core.qr_call_points (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_call_sessions_tenant_target_unit
    FOREIGN KEY (tenant_id, target_unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_call_sessions_tenant_answered_membership
    FOREIGN KEY (tenant_id, answered_by_membership_id, answered_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_call_sessions_guest_session_token_hash UNIQUE (guest_session_token_hash),
  CONSTRAINT uq_call_sessions_webrtc_room_id UNIQUE (webrtc_room_id),
  CONSTRAINT uq_call_sessions_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_call_sessions_answered_requires_actor CHECK (
    status <> 'answered'
    OR (
      answered_by_user_id IS NOT NULL
      AND answered_by_membership_id IS NOT NULL
      AND answered_at IS NOT NULL
    )
  ),
  -- Pareamento estrito (anula brecha de MATCH SIMPLE)
  CONSTRAINT chk_call_sessions_answer_pair CHECK (
    (answered_by_user_id IS NULL AND answered_by_membership_id IS NULL AND answered_at IS NULL)
    OR (answered_by_user_id IS NOT NULL AND answered_by_membership_id IS NOT NULL AND answered_at IS NOT NULL)
  ),
  CONSTRAINT chk_call_sessions_terminal_requires_ended_at CHECK (
    status NOT IN ('canceled', 'missed', 'ended')
    OR ended_at IS NOT NULL
  ),
  CONSTRAINT chk_call_sessions_timeline CHECK (
    (answered_at IS NULL OR answered_at >= ring_started_at)
    AND (ended_at IS NULL OR ended_at >= ring_started_at)
    AND (answered_at IS NULL OR ended_at IS NULL OR ended_at >= answered_at)
  )
);

CREATE INDEX IF NOT EXISTS idx_call_sessions_tenant_active_unit
  ON moravoz_core.call_sessions (tenant_id, target_unit_id, status)
  WHERE status IN ('ringing', 'answered');

CREATE INDEX IF NOT EXISTS idx_call_sessions_tenant_created_desc
  ON moravoz_core.call_sessions (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_call_sessions_tenant_qr_point
  ON moravoz_core.call_sessions (tenant_id, qr_call_point_id);

CREATE INDEX IF NOT EXISTS idx_call_sessions_tenant_answered_by
  ON moravoz_core.call_sessions (tenant_id, answered_by_user_id)
  WHERE answered_by_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION moravoz_core.validate_call_session_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
DECLARE
  v_qr RECORD;
  v_membership RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ringing' THEN
      RAISE EXCEPTION
        'Nova chamada WebRTC deve iniciar exclusivamente no estado "ringing" (recebido: "%").',
        NEW.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.answered_by_user_id IS NOT NULL
       OR NEW.answered_by_membership_id IS NOT NULL
       OR NEW.answered_at IS NOT NULL
       OR NEW.ended_at IS NOT NULL
       OR NEW.end_reason IS NOT NULL THEN
      RAISE EXCEPTION
        'Nova chamada em "ringing" não pode iniciar com dados de atendimento ou encerramento.'
        USING ERRCODE = '22023';
    END IF;

    SELECT q.status, q.point_scope, q.unit_id
      INTO v_qr
      FROM moravoz_core.qr_call_points q
     WHERE q.tenant_id = NEW.tenant_id
       AND q.id = NEW.qr_call_point_id;

    IF NOT FOUND OR v_qr.status <> 'active' THEN
      RAISE EXCEPTION
        'Chamada bloqueada: o ponto QR informado não está ativo no tenant.'
        USING ERRCODE = '22023';
    END IF;

    IF v_qr.point_scope = 'unit_direct' AND NEW.target_unit_id IS DISTINCT FROM v_qr.unit_id THEN
      RAISE EXCEPTION
        'Chamada em ponto QR unit_direct exige target_unit_id igual à unidade vinculada ao ponto QR.'
        USING ERRCODE = '22023';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.status IN ('canceled', 'missed', 'ended') THEN
    RAISE EXCEPTION
      'Chamada em estado terminal "%" não pode ser alterada.',
      OLD.status
      USING ERRCODE = '22023';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.qr_call_point_id IS DISTINCT FROM OLD.qr_call_point_id
     OR NEW.target_unit_id IS DISTINCT FROM OLD.target_unit_id
     OR NEW.guest_session_token_hash IS DISTINCT FROM OLD.guest_session_token_hash
     OR NEW.webrtc_room_id IS DISTINCT FROM OLD.webrtc_room_id
     OR NEW.ring_started_at IS DISTINCT FROM OLD.ring_started_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION
      'Campos estruturais da chamada (QR, unidade alvo, sala WebRTC, token e início) são imutáveis.'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION
      'Atualização em call_sessions exige transição válida de estado (estado atual: "%").',
      OLD.status
      USING ERRCODE = '22023';
  END IF;

  -- Transição 1: ringing -> answered (captura única e atômica)
  IF OLD.status = 'ringing' AND NEW.status = 'answered' THEN
    IF NEW.answered_by_user_id IS NULL
       OR NEW.answered_by_membership_id IS NULL
       OR NEW.answered_at IS NULL THEN
      RAISE EXCEPTION
        'Atendimento exige answered_by_user_id, answered_by_membership_id e answered_at.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.ended_at IS NOT NULL OR NEW.end_reason IS NOT NULL THEN
      RAISE EXCEPTION
        'Chamada em transição para "answered" não pode conter ended_at ou end_reason.'
        USING ERRCODE = '22023';
    END IF;

    SELECT m.status, m.role, m.unit_id
      INTO v_membership
      FROM moravoz_core.organization_memberships m
     WHERE m.tenant_id = NEW.tenant_id
       AND m.id = NEW.answered_by_membership_id
       AND m.user_id = NEW.answered_by_user_id;

    IF NOT FOUND OR v_membership.status <> 'active' THEN
      RAISE EXCEPTION
        'Somente membership ativo no tenant pode atender a chamada.'
        USING ERRCODE = '42501';
    END IF;

    IF OLD.target_unit_id IS NOT NULL THEN
      IF v_membership.unit_id IS DISTINCT FROM OLD.target_unit_id
         AND v_membership.role NOT IN ('doorman', 'syndic', 'org_admin') THEN
        RAISE EXCEPTION
          'Usuário não pertence à unidade chamada nem possui papel de portaria/gestão.'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      IF v_membership.role NOT IN ('doorman', 'syndic', 'org_admin') THEN
        RAISE EXCEPTION
          'Chamada de portaria geral só pode ser atendida por doorman, syndic ou org_admin.'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  -- Transição 2: ringing -> canceled
  IF OLD.status = 'ringing' AND NEW.status = 'canceled' THEN
    IF NEW.answered_by_user_id IS NOT NULL
       OR NEW.answered_by_membership_id IS NOT NULL
       OR NEW.answered_at IS NOT NULL THEN
      RAISE EXCEPTION
        'Chamada cancelada antes do atendimento não pode registrar atendente.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.ended_at IS NULL
       OR NEW.end_reason NOT IN ('caller_hangup', 'rejected', 'system_canceled', 'network_error') THEN
      RAISE EXCEPTION
        'Cancelamento de chamada exige ended_at e end_reason compatível.'
        USING ERRCODE = '22023';
    END IF;

    RETURN NEW;
  END IF;

  -- Transição 3: ringing -> missed
  IF OLD.status = 'ringing' AND NEW.status = 'missed' THEN
    IF NEW.answered_by_user_id IS NOT NULL
       OR NEW.answered_by_membership_id IS NOT NULL
       OR NEW.answered_at IS NOT NULL THEN
      RAISE EXCEPTION
        'Chamada perdida (missed) não pode registrar atendente.'
        USING ERRCODE = '22023';
    END IF;

    IF NEW.ended_at IS NULL OR NEW.end_reason IS DISTINCT FROM 'timeout' THEN
      RAISE EXCEPTION
        'Transição para "missed" exige ended_at e end_reason = "timeout".'
        USING ERRCODE = '22023';
    END IF;

    RETURN NEW;
  END IF;

  -- Transição 4: answered -> ended (congela atribuição do atendente)
  IF OLD.status = 'answered' AND NEW.status = 'ended' THEN
    IF NEW.answered_by_user_id IS DISTINCT FROM OLD.answered_by_user_id
       OR NEW.answered_by_membership_id IS DISTINCT FROM OLD.answered_by_membership_id
       OR NEW.answered_at IS DISTINCT FROM OLD.answered_at
       OR NEW.answered_device_label IS DISTINCT FROM OLD.answered_device_label THEN
      RAISE EXCEPTION
        'Dados do atendente são imutáveis após o atendimento da chamada.'
        USING ERRCODE = '42501';
    END IF;

    IF NEW.ended_at IS NULL
       OR NEW.end_reason NOT IN ('caller_hangup', 'callee_hangup', 'network_error', 'system_canceled') THEN
      RAISE EXCEPTION
        'Encerramento de chamada atendida exige ended_at e end_reason compatível.'
        USING ERRCODE = '22023';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION
    'Transição de estado inválida em call_sessions: "%" -> "%".',
    OLD.status, NEW.status
    USING ERRCODE = '22023';
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.validate_call_session_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_call_sessions_validate ON moravoz_core.call_sessions;
CREATE TRIGGER trg_call_sessions_validate
  BEFORE INSERT OR UPDATE ON moravoz_core.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.validate_call_session_write();

DROP TRIGGER IF EXISTS trg_call_sessions_set_updated_at ON moravoz_core.call_sessions;
CREATE TRIGGER trg_call_sessions_set_updated_at
  BEFORE UPDATE ON moravoz_core.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.call_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS call_sessions_tenant_isolation_policy ON moravoz_core.call_sessions;
DROP POLICY IF EXISTS call_sessions_select_policy ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_select_policy ON moravoz_core.call_sessions
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS call_sessions_insert_policy ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_insert_policy ON moravoz_core.call_sessions
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS call_sessions_update_policy ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_update_policy ON moravoz_core.call_sessions
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS call_sessions_delete_global_only_policy ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_delete_global_only_policy ON moravoz_core.call_sessions
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 4. GATE_ACCESS_LOGS (Auditoria append-only em 3 estágios: dispatch, relé e sensor físico)
-- ============================================================================
-- Separação semântica estrita (nunca confundir envio, pulso de relé e abertura física):
--   1. command_dispatch      : decisão/envio do backend ao broker MQTT (ou recusa/offline)
--   2. device_ack            : confirmação exclusiva do ESP32/relé (relay_triggered ≠ portão aberto)
--   3. physical_confirmation : confirmação exclusiva de sensor físico (reed/fim de curso/óptico/hall)
CREATE TABLE IF NOT EXISTS moravoz_core.gate_access_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Correlaciona os até 3 eventos append-only do mesmo comando de abertura
  command_id UUID NOT NULL,
  event_stage TEXT NOT NULL CHECK (
    event_stage IN ('command_dispatch', 'device_ack', 'physical_confirmation')
  ),
  gate_device_id UUID NOT NULL,
  trigger_source TEXT NOT NULL CHECK (
    trigger_source IN (
      'resident_app',
      'web_admin',
      'call_session',
      'qr_assisted',
      'local_emergency',
      'system_test'
    )
  ),
  triggered_by_user_id UUID NULL,
  triggered_by_membership_id UUID NULL,
  call_session_id UUID NULL,
  qr_call_point_id UUID NULL,
  -- Snapshot dos parâmetros físicos aplicados ao relé ESP32
  relay_channel SMALLINT NOT NULL CHECK (relay_channel BETWEEN 1 AND 16),
  pulse_duration_ms INTEGER NOT NULL CHECK (pulse_duration_ms BETWEEN 100 AND 15000),
  result TEXT NOT NULL,
  result_code TEXT NULL CHECK (
    result_code IS NULL
    OR pg_catalog.length(pg_catalog.btrim(result_code)) BETWEEN 1 AND 64
  ),
  -- Identificação obrigatória do sensor físico exclusivamente em `physical_confirmation`
  physical_sensor_type TEXT NULL CHECK (
    physical_sensor_type IS NULL
    OR physical_sensor_type IN (
      'reed_switch',
      'limit_switch',
      'optical_sensor',
      'hall_sensor',
      'gate_controller_contact'
    )
  ),
  physical_sensor_id TEXT NULL CHECK (
    physical_sensor_id IS NULL
    OR physical_sensor_id ~ '^[a-zA-Z0-9._-]{2,64}$'
  ),
  correlation_id TEXT NULL CHECK (
    correlation_id IS NULL
    OR correlation_id ~ '^[a-zA-Z0-9._-]{8,64}$'
  ),
  executed_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FKs compostas anti-cross-tenant e vinculação estrita de 3 colunas do autor
  CONSTRAINT fk_gate_access_logs_tenant_device
    FOREIGN KEY (tenant_id, gate_device_id)
    REFERENCES moravoz_core.gate_devices (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_membership
    FOREIGN KEY (tenant_id, triggered_by_membership_id, triggered_by_user_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_call_session
    FOREIGN KEY (tenant_id, call_session_id)
    REFERENCES moravoz_core.call_sessions (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_qr_point
    FOREIGN KEY (tenant_id, qr_call_point_id)
    REFERENCES moravoz_core.qr_call_points (tenant_id, id)
    ON DELETE RESTRICT,
  -- No máximo 1 registro por estágio para cada (tenant_id, command_id)
  CONSTRAINT uq_gate_access_logs_tenant_command_stage
    UNIQUE (tenant_id, command_id, event_stage),
  -- Pareamento estrito (anula brecha de MATCH SIMPLE)
  CONSTRAINT chk_gate_access_logs_actor_pair CHECK (
    (triggered_by_user_id IS NULL AND triggered_by_membership_id IS NULL)
    OR (triggered_by_user_id IS NOT NULL AND triggered_by_membership_id IS NOT NULL)
  ),
  -- Consistência de rastreabilidade conforme a origem do acionamento
  CONSTRAINT chk_gate_access_logs_source_attribution CHECK (
    (
      trigger_source NOT IN ('resident_app', 'web_admin', 'call_session')
      OR (triggered_by_user_id IS NOT NULL AND triggered_by_membership_id IS NOT NULL)
    )
    AND (trigger_source <> 'call_session' OR call_session_id IS NOT NULL)
    AND (trigger_source <> 'qr_assisted' OR qr_call_point_id IS NOT NULL)
  ),
  -- Vocabulário de resultado estritamente escopado por estágio
  CONSTRAINT chk_gate_access_logs_stage_result CHECK (
    (event_stage = 'command_dispatch' AND result IN ('dispatched', 'rejected', 'device_offline', 'error'))
    OR (event_stage = 'device_ack' AND result IN ('relay_triggered', 'timeout', 'rejected', 'error'))
    OR (event_stage = 'physical_confirmation' AND result IN ('gate_opened', 'gate_not_opened', 'sensor_timeout', 'sensor_error'))
  ),
  -- Sensor físico obrigatório em physical_confirmation e proibido em command_dispatch / device_ack
  CONSTRAINT chk_gate_access_logs_physical_sensor_binding CHECK (
    (event_stage = 'physical_confirmation' AND physical_sensor_type IS NOT NULL AND physical_sensor_id IS NOT NULL)
    OR (event_stage IN ('command_dispatch', 'device_ack') AND physical_sensor_type IS NULL AND physical_sensor_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_executed_desc
  ON moravoz_core.gate_access_logs (tenant_id, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_device_executed_desc
  ON moravoz_core.gate_access_logs (tenant_id, gate_device_id, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_command
  ON moravoz_core.gate_access_logs (tenant_id, command_id, executed_at ASC);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_call_session
  ON moravoz_core.gate_access_logs (tenant_id, call_session_id)
  WHERE call_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_triggered_by
  ON moravoz_core.gate_access_logs (tenant_id, triggered_by_user_id)
  WHERE triggered_by_user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION moravoz_core.validate_gate_access_log_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
DECLARE
  v_membership RECORD;
  v_call RECORD;
  v_dispatch RECORD;
  v_ack RECORD;
BEGIN
  IF NEW.event_stage = 'command_dispatch' THEN
    IF NEW.result = 'dispatched' AND NEW.triggered_by_membership_id IS NOT NULL THEN
      SELECT m.status, m.role
        INTO v_membership
        FROM moravoz_core.organization_memberships m
       WHERE m.tenant_id = NEW.tenant_id
         AND m.id = NEW.triggered_by_membership_id
         AND m.user_id = NEW.triggered_by_user_id;

      IF NOT FOUND OR v_membership.status <> 'active' THEN
        RAISE EXCEPTION
          'Envio de comando (dispatched) exige membership ativo no tenant.'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.trigger_source = 'web_admin'
         AND v_membership.role NOT IN ('org_admin', 'syndic', 'doorman', 'technician') THEN
        RAISE EXCEPTION
          'Acionamento via web_admin exige papel administrativo/operacional.'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.trigger_source = 'resident_app'
         AND v_membership.role NOT IN ('resident_owner', 'resident', 'dependent', 'syndic', 'org_admin') THEN
        RAISE EXCEPTION
          'Acionamento via resident_app exige papel compatível no tenant.'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    IF NEW.call_session_id IS NOT NULL THEN
      SELECT cs.status, cs.answered_by_user_id, cs.qr_call_point_id
        INTO v_call
        FROM moravoz_core.call_sessions cs
       WHERE cs.tenant_id = NEW.tenant_id
         AND cs.id = NEW.call_session_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION
          'call_session_id não encontrado no tenant.'
          USING ERRCODE = '23503';
      END IF;

      IF NEW.qr_call_point_id IS NOT NULL
         AND NEW.qr_call_point_id IS DISTINCT FROM v_call.qr_call_point_id THEN
        RAISE EXCEPTION
          'qr_call_point_id diverge do ponto QR associado à call_session.'
          USING ERRCODE = '22023';
      END IF;

      IF NEW.result = 'dispatched'
         AND (v_call.status NOT IN ('answered', 'ended') OR v_call.answered_by_user_id IS NULL) THEN
        RAISE EXCEPTION
          'Acionamento vinculado a call_session exige chamada efetivamente atendida.'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  -- Para device_ack e physical_confirmation: exige command_dispatch prévio com result = 'dispatched'
  SELECT g.gate_device_id,
         g.trigger_source,
         g.triggered_by_user_id,
         g.triggered_by_membership_id,
         g.call_session_id,
         g.qr_call_point_id,
         g.relay_channel,
         g.pulse_duration_ms,
         g.result,
         g.executed_at
    INTO v_dispatch
    FROM moravoz_core.gate_access_logs g
   WHERE g.tenant_id = NEW.tenant_id
     AND g.command_id = NEW.command_id
     AND g.event_stage = 'command_dispatch';

  IF NOT FOUND OR v_dispatch.result <> 'dispatched' THEN
    RAISE EXCEPTION
      'Estágio "%" exige um registro prévio de "command_dispatch" com resultado "dispatched" para o mesmo tenant_id e command_id.',
      NEW.event_stage
      USING ERRCODE = '22023';
  END IF;

  IF NEW.executed_at < v_dispatch.executed_at THEN
    RAISE EXCEPTION
      'O horário do estágio "%" não pode ser anterior ao "command_dispatch".',
      NEW.event_stage
      USING ERRCODE = '22023';
  END IF;

  IF NEW.gate_device_id IS DISTINCT FROM v_dispatch.gate_device_id
     OR NEW.trigger_source IS DISTINCT FROM v_dispatch.trigger_source
     OR NEW.triggered_by_user_id IS DISTINCT FROM v_dispatch.triggered_by_user_id
     OR NEW.triggered_by_membership_id IS DISTINCT FROM v_dispatch.triggered_by_membership_id
     OR NEW.call_session_id IS DISTINCT FROM v_dispatch.call_session_id
     OR NEW.qr_call_point_id IS DISTINCT FROM v_dispatch.qr_call_point_id
     OR NEW.relay_channel IS DISTINCT FROM v_dispatch.relay_channel
     OR NEW.pulse_duration_ms IS DISTINCT FROM v_dispatch.pulse_duration_ms THEN
    RAISE EXCEPTION
      'Evento de estágio "%" deve ser estritamente coerente com o dispositivo, canal, pulso, origem e atores do "command_dispatch".',
      NEW.event_stage
      USING ERRCODE = '22023';
  END IF;

  -- Modo resiliente para physical_confirmation: permitido mesmo sem device_ack,
  -- mas bloqueado caso exista device_ack com resultado explícito "rejected".
  IF NEW.event_stage = 'physical_confirmation' THEN
    SELECT g.result
      INTO v_ack
      FROM moravoz_core.gate_access_logs g
     WHERE g.tenant_id = NEW.tenant_id
       AND g.command_id = NEW.command_id
       AND g.event_stage = 'device_ack';

    IF FOUND AND v_ack.result = 'rejected' THEN
      RAISE EXCEPTION
        'Não é permitido registrar "physical_confirmation" para comando cujo "device_ack" foi "rejected".'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.validate_gate_access_log_insert() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_gate_access_logs_validate_insert ON moravoz_core.gate_access_logs;
CREATE TRIGGER trg_gate_access_logs_validate_insert
  BEFORE INSERT ON moravoz_core.gate_access_logs
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.validate_gate_access_log_insert();

-- Proteção append-only em camada de trigger: bloqueia UPDATE, DELETE e TRUNCATE
DROP TRIGGER IF EXISTS trg_gate_access_logs_immutable ON moravoz_core.gate_access_logs;
CREATE TRIGGER trg_gate_access_logs_immutable
  BEFORE UPDATE OR DELETE ON moravoz_core.gate_access_logs
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.prevent_audit_log_mutation();

DROP TRIGGER IF EXISTS trg_gate_access_logs_no_truncate ON moravoz_core.gate_access_logs;
CREATE TRIGGER trg_gate_access_logs_no_truncate
  BEFORE TRUNCATE ON moravoz_core.gate_access_logs
  FOR EACH STATEMENT
  EXECUTE FUNCTION moravoz_core.prevent_audit_log_mutation();

ALTER TABLE moravoz_core.gate_access_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.gate_access_logs FORCE ROW LEVEL SECURITY;

-- Políticas RLS estritamente append-only (apenas SELECT e INSERT; sem política de UPDATE/DELETE)
DROP POLICY IF EXISTS gate_access_logs_select_policy ON moravoz_core.gate_access_logs;
CREATE POLICY gate_access_logs_select_policy ON moravoz_core.gate_access_logs
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS gate_access_logs_insert_policy ON moravoz_core.gate_access_logs;
CREATE POLICY gate_access_logs_insert_policy ON moravoz_core.gate_access_logs
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 5. PRIVILÉGIOS MÍNIMOS (LEAST PRIVILEGE) PARA AS ROLES DE RUNTIME
-- ============================================================================
REVOKE ALL ON TABLE
  moravoz_core.unit_invitations,
  moravoz_core.qr_call_points,
  moravoz_core.call_sessions,
  moravoz_core.gate_access_logs
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant):
--   - unit_invitations, qr_call_points, call_sessions: SEM DELETE (cancelamento/revogação
--     ocorrem exclusivamente via transições de estado, preservando o histórico operacional).
GRANT SELECT, INSERT, UPDATE ON TABLE
  moravoz_core.unit_invitations,
  moravoz_core.qr_call_points,
  moravoz_core.call_sessions
TO moravoz_app;

-- gate_access_logs: ESTRITAMENTE APPEND-ONLY (somente SELECT e INSERT — sem UPDATE/DELETE/TRUNCATE)
GRANT SELECT, INSERT ON TABLE moravoz_core.gate_access_logs TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.unit_invitations,
  moravoz_core.qr_call_points,
  moravoz_core.call_sessions
TO moravoz_global_admin;

-- Mesmo moravoz_global_admin recebe apenas SELECT e INSERT em gate_access_logs (auditoria append-only)
GRANT SELECT, INSERT ON TABLE moravoz_core.gate_access_logs TO moravoz_global_admin;

COMMIT;
