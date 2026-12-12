-- ============================================================================
-- MoraVoz 2.0 — Migration 0022: Técnico emite/revoga o convite QR fixo
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (trigger `validate_unit_invitation_write` em
--     `moravoz_core.unit_invitations`).
--   - `infrastructure/postgres/migrations/0018_qr_invitation_image_trigger.sql`
--     (exceção da imagem do QR na mesma função — preservada aqui).
--
-- Contexto (12/12/2026): o passo 4 deu ao técnico a superfície do
-- painel do imóvel, incluindo gerar/regenerar o QR fixo
-- (POST /tenant/qr-invitation), mas o trigger da 0002/0018 só aceita
-- emissor/revogador `org_admin`/`syndic`/`resident_owner` — gerar o
-- QR como técnico rebentava com 500 (42501 não tratado), reproduzido
-- no E2E do registo de módulo pelo painel. Esta migration substitui
-- APENAS essa função de trigger (CREATE OR REPLACE, como a 0018),
-- alargando os papéis de emissão e de revogação para incluir
-- `technician`. A aprovação/rejeição (pending_approval) continua só
-- org_admin/syndic; a exceção da imagem do QR (0018) fica intacta.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0021.
--   - NÃO cria dados nem altera dados existentes.
--   - NÃO afrouxa as outras regras do trigger: imutabilidade dos
--     campos estruturais e do token, estados terminais e transições
--     1–4 ficam exatamente iguais (só os papéis acima alargam).
--   - NÃO toca em auth/Firebase/WebRTC/fluxo de chamadas.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (CREATE OR REPLACE FUNCTION).
--   - Verificação fail-fast no fim: sem `technician` nos dois
--     sítios e sem a exceção da imagem, o COMMIT não acontece.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0022 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Exceção estreita no trigger de convites: só a imagem do QR
-- ============================================================================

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

    IF v_membership.role NOT IN ('org_admin', 'syndic', 'technician', 'resident_owner') THEN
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
    -- Exceção (0018): guardar a imagem do QR fixo é a única atualização
    -- sem transição de estado. Só vale quando muda APENAS a imagem
    -- (updated_at muda sempre, pelo trigger set_updated_at): qualquer
    -- outro campo alterado continua a ser recusado como antes.
    IF NEW.qr_image_data_url IS DISTINCT FROM OLD.qr_image_data_url
       AND NEW.invited_full_name IS NOT DISTINCT FROM OLD.invited_full_name
       AND NEW.invited_phone_e164 IS NOT DISTINCT FROM OLD.invited_phone_e164
       AND NEW.reviewed_by_user_id IS NOT DISTINCT FROM OLD.reviewed_by_user_id
       AND NEW.reviewed_by_membership_id IS NOT DISTINCT FROM OLD.reviewed_by_membership_id
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.review_note IS NOT DISTINCT FROM OLD.review_note
       AND NEW.revoked_by_user_id IS NOT DISTINCT FROM OLD.revoked_by_user_id
       AND NEW.revoked_by_membership_id IS NOT DISTINCT FROM OLD.revoked_by_membership_id
       AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
       AND NEW.revocation_reason IS NOT DISTINCT FROM OLD.revocation_reason
       AND NEW.accepted_by_user_id IS NOT DISTINCT FROM OLD.accepted_by_user_id
       AND NEW.accepted_membership_id IS NOT DISTINCT FROM OLD.accepted_membership_id
       AND NEW.accepted_at IS NOT DISTINCT FROM OLD.accepted_at
       AND NEW.is_fixed_qr_invitation IS NOT DISTINCT FROM OLD.is_fixed_qr_invitation
       AND NEW.is_fixed_seasonal_invitation IS NOT DISTINCT FROM OLD.is_fixed_seasonal_invitation THEN
      RETURN NEW;
    END IF;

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

  -- 2) Revogação: a partir de pending_approval ou approved por org_admin, syndic, technician ou resident_owner da unidade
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

    IF v_membership.role NOT IN ('org_admin', 'syndic', 'technician')
       AND NOT (v_membership.role = 'resident_owner' AND v_membership.unit_id = OLD.unit_id) THEN
      RAISE EXCEPTION
        'Somente org_admin, syndic, technician ou resident_owner da própria unidade pode revogar o convite.'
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

-- ============================================================================
-- 2. Verificações estruturais (fail-fast: sem elas, COMMIT não acontece)
-- ============================================================================
DO $$
BEGIN
  IF pg_get_functiondef('moravoz_core.validate_unit_invitation_write()'::regprocedure)
     NOT LIKE '%qr_image_data_url IS DISTINCT FROM OLD.qr_image_data_url%' THEN
    RAISE EXCEPTION 'Migration 0022: a exceção da imagem do QR (0018) não ficou na função validate_unit_invitation_write.';
  END IF;
  IF pg_get_functiondef('moravoz_core.validate_unit_invitation_write()'::regprocedure)
     NOT LIKE '%''org_admin'', ''syndic'', ''technician'', ''resident_owner''%' THEN
    RAISE EXCEPTION 'Migration 0022: o papel technician não ficou nos emissores do trigger validate_unit_invitation_write.';
  END IF;
  IF pg_get_functiondef('moravoz_core.validate_unit_invitation_write()'::regprocedure)
     NOT LIKE '%''org_admin'', ''syndic'', ''technician''%' THEN
    RAISE EXCEPTION 'Migration 0022: o papel technician não ficou nos revogadores do trigger validate_unit_invitation_write.';
  END IF;
END;
$$;

COMMIT;
