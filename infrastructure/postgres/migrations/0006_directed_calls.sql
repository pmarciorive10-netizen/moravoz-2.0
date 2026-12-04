-- ============================================================================
-- MoraVoz 2.0 — Migration 0006: Chamadas dirigidas a um morador
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--
-- O visitante escolhe o morador na página de convidados e a chamada
-- toca só para ele (ver `backend/src/core/guest/` e `GET
-- /guest/invitations/:token/residents`):
--   1. `moravoz_core.call_sessions.target_user_id` (nulo = chamada para
--      a unidade, como antes; preenchido = chamada dirigida ao morador).
--   2. `validate_call_session_write()` passa a validar o alvo no
--      INSERT (vínculo ativo com a unidade chamada), a tratar o alvo
--      como campo estrutural imutável e a só deixar o morador-alvo
--      atender uma chamada dirigida.
--
-- Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0006 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. CALL_SESSIONS.TARGET_USER_ID (morador-alvo da chamada dirigida)
-- ============================================================================
ALTER TABLE moravoz_core.call_sessions
  ADD COLUMN IF NOT EXISTS target_user_id UUID NULL
    REFERENCES moravoz_core.users (id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_call_sessions_target_user_id
  ON moravoz_core.call_sessions (tenant_id, target_user_id)
  WHERE target_user_id IS NOT NULL;

-- ============================================================================
-- 2. VALIDATE_CALL_SESSION_WRITE (validação da chamada dirigida)
-- ============================================================================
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

    -- Chamada dirigida a um morador: o alvo tem de ter vínculo ativo
    -- com a unidade chamada (qualquer papel vinculado à unidade).
    IF NEW.target_user_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
          FROM moravoz_core.organization_memberships m
         WHERE m.tenant_id = NEW.tenant_id
           AND m.user_id = NEW.target_user_id
           AND m.unit_id IS NOT DISTINCT FROM NEW.target_unit_id
           AND m.status = 'active'
      ) THEN
        RAISE EXCEPTION
          'Chamada dirigida exige um morador com vínculo ativo na unidade chamada.'
          USING ERRCODE = '22023';
      END IF;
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
     OR NEW.target_user_id IS DISTINCT FROM OLD.target_user_id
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

    -- Chamada dirigida: só o morador escolhido pelo visitante atende.
    IF OLD.target_user_id IS NOT NULL
       AND NEW.answered_by_user_id IS DISTINCT FROM OLD.target_user_id THEN
      RAISE EXCEPTION
        'Chamada dirigida a outro morador.'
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


COMMIT;
