-- ============================================================================
-- MoraVoz 2.0 — Migration 0023: Foto do visitante na chamada QR
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabela `moravoz_core.call_sessions` e trigger
--     `validate_call_session_write`).
--   - `infrastructure/postgres/migrations/0006_directed_calls.sql`
--     (versão atual da função do trigger, com `target_user_id`).
--
-- Contexto (12/12/2026): o desenho original do produto prevê a foto
-- do visitante guardada automaticamente durante a chamada, ligada
-- ao registo da chamada (LGPD). A página do visitante captura um
-- fotograma da própria câmara quando a chamada é atendida, comprime
-- no navegador (JPEG pequeno, dezenas de KB) e envia-o ao backend
-- com o token efémero da sessão da chamada. A foto fica no registo
-- da chamada e só aparece no histórico de quem pertence ao imóvel
-- (moradores da unidade, administrador/síndico/técnico e o dono) —
-- nunca num URL público.
--
-- O que faz:
--   1. `call_sessions.visitor_photo_data_url` — a foto embutida
--      (`data:image/jpeg;base64,…`, mesmo padrão das imagens do
--      imóvel da 0019) ou NULL quando a chamada não tem foto
--      (câmara negada, só áudio, chamada nunca atendida ou
--      chamadas anteriores a esta migration).
--   2. `call_sessions.visitor_photo_captured_at` — quando a foto
--      foi guardada (par estrito com a foto: ou os dois NULL, ou
--      os dois preenchidos).
--   3. Exceção estreita no trigger `validate_call_session_write`
--      (mesmo padrão da exceção da imagem do QR, 0018): guardar a
--      foto é a única atualização sem transição de estado — e vale
--      mesmo depois de a chamada terminar, porque o envio pode
--      chegar instantes depois de desligar. Só vale quando muda
--      APENAS a foto (de NULL para um valor, uma única vez) e o
--      instante de captura; qualquer outro campo alterado continua
--      a ser recusado como antes, e a foto guardada é imutável
--      (entra nos campos estruturais das transições).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0022.
--   - NÃO cria dados nem altera dados existentes (chamadas antigas
--     ficam sem foto: NULL).
--   - NÃO afrouxa as outras regras do trigger: imutabilidade dos
--     campos estruturais, estados terminais e transições 1–4 ficam
--     exatamente iguais (só a exceção da foto entra).
--   - NÃO toca em auth/Firebase/WebRTC/notificações.
--   - A retenção é a do registo da chamada (sem expiração
--     automática nesta etapa); a página do visitante avisa que uma
--     foto pode ser registada durante a chamada (LGPD).
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (ADD COLUMN IF NOT EXISTS + CREATE OR
--     REPLACE FUNCTION).
--   - Verificação fail-fast no fim: sem as colunas, sem o CHECK e
--     sem a exceção da foto na função, o COMMIT não acontece.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0023 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. CALL_SESSIONS.VISITOR_PHOTO_DATA_URL (+ instante de captura)
-- ============================================================================
-- A página do visitante comprime a foto no navegador (JPEG, largura
-- máxima 480 px) e o backend valida até 200 000 caracteres; o CHECK
-- aceita até 300 000, com folga para o prefixo `data:image/jpeg;base64,`
-- (mesma folga da 0019). Só JPEG: é o formato da captura, e aceitar
-- só um formato mantém a validação estrita nos dois lados.
ALTER TABLE moravoz_core.call_sessions
  ADD COLUMN IF NOT EXISTS visitor_photo_data_url TEXT NULL
    CHECK (
      visitor_photo_data_url IS NULL
      OR (
        visitor_photo_data_url LIKE 'data:image/jpeg;base64,%'
        AND pg_catalog.length(visitor_photo_data_url) <= 300000
      )
    );

ALTER TABLE moravoz_core.call_sessions
  ADD COLUMN IF NOT EXISTS visitor_photo_captured_at TIMESTAMPTZ NULL;

-- Par estrito: foto e instante de captura andam juntos.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'chk_call_sessions_visitor_photo_pair'
       AND conrelid = 'moravoz_core.call_sessions'::pg_catalog.regclass
  ) THEN
    ALTER TABLE moravoz_core.call_sessions
      ADD CONSTRAINT chk_call_sessions_visitor_photo_pair CHECK (
        (visitor_photo_data_url IS NULL AND visitor_photo_captured_at IS NULL)
        OR (visitor_photo_data_url IS NOT NULL AND visitor_photo_captured_at IS NOT NULL)
      );
  END IF;
END;
$$;

COMMENT ON COLUMN moravoz_core.call_sessions.visitor_photo_data_url IS
  'Foto do visitante capturada automaticamente na página guest quando a chamada é atendida (JPEG embutido, data URL). NULL sem foto. Só visível no histórico de quem pertence ao imóvel; nunca num URL público.';

COMMENT ON COLUMN moravoz_core.call_sessions.visitor_photo_captured_at IS
  'Instante em que a foto do visitante foi guardada (par estrito com visitor_photo_data_url).';

-- ============================================================================
-- 2. Exceção estreita no trigger de chamadas: só a foto do visitante
-- ============================================================================
-- Função completa da 0006, com três diferenças assinaladas:
--   a) INSERT recusa foto (chamada nova nasce sem foto);
--   b) exceção da foto no UPDATE, antes da recusa de estado
--      terminal (o envio pode chegar depois de desligar);
--   c) foto e instante de captura entram nos campos estruturais
--      imutáveis das transições (foto guardada nunca muda).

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
       OR NEW.end_reason IS NOT NULL
       -- (0023) A foto do visitante só existe depois do atendimento.
       OR NEW.visitor_photo_data_url IS NOT NULL
       OR NEW.visitor_photo_captured_at IS NOT NULL THEN
      RAISE EXCEPTION
        'Nova chamada em "ringing" não pode iniciar com dados de atendimento, encerramento ou foto do visitante.'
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

  -- Exceção (0023): guardar a foto do visitante é a única
  -- atualização sem transição de estado, e vale mesmo em estado
  -- terminal (o envio pode chegar instantes depois de desligar).
  -- Só vale de NULL para um valor (uma única vez) e quando muda
  -- APENAS a foto e o instante de captura (`updated_at` muda
  -- sempre, pelo trigger set_updated_at): qualquer outro campo
  -- alterado continua a ser recusado como antes. A chamada tem de
  -- ter sido atendida — sem atendimento não há foto.
  IF OLD.visitor_photo_data_url IS NULL
     AND NEW.visitor_photo_data_url IS NOT NULL
     AND NEW.visitor_photo_captured_at IS NOT NULL
     AND OLD.answered_at IS NOT NULL
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
     AND NEW.qr_call_point_id IS NOT DISTINCT FROM OLD.qr_call_point_id
     AND NEW.target_unit_id IS NOT DISTINCT FROM OLD.target_unit_id
     AND NEW.target_user_id IS NOT DISTINCT FROM OLD.target_user_id
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.answered_by_user_id IS NOT DISTINCT FROM OLD.answered_by_user_id
     AND NEW.answered_by_membership_id IS NOT DISTINCT FROM OLD.answered_by_membership_id
     AND NEW.answered_device_label IS NOT DISTINCT FROM OLD.answered_device_label
     AND NEW.visitor_display_name IS NOT DISTINCT FROM OLD.visitor_display_name
     AND NEW.guest_session_token_hash IS NOT DISTINCT FROM OLD.guest_session_token_hash
     AND NEW.webrtc_room_id IS NOT DISTINCT FROM OLD.webrtc_room_id
     AND NEW.ring_started_at IS NOT DISTINCT FROM OLD.ring_started_at
     AND NEW.answered_at IS NOT DISTINCT FROM OLD.answered_at
     AND NEW.ended_at IS NOT DISTINCT FROM OLD.ended_at
     AND NEW.end_reason IS NOT DISTINCT FROM OLD.end_reason
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
    RETURN NEW;
  END IF;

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
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     -- (0023) A foto guardada é imutável nas transições de estado.
     OR NEW.visitor_photo_data_url IS DISTINCT FROM OLD.visitor_photo_data_url
     OR NEW.visitor_photo_captured_at IS DISTINCT FROM OLD.visitor_photo_captured_at THEN
    RAISE EXCEPTION
      'Campos estruturais da chamada (QR, unidade alvo, sala WebRTC, token, início e foto do visitante) são imutáveis.'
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

-- ============================================================================
-- 3. Verificações estruturais (fail-fast: sem elas, COMMIT não acontece)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'moravoz_core'
       AND c.relname = 'call_sessions'
       AND a.attname = 'visitor_photo_data_url'
       AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'Migration 0023: a coluna visitor_photo_data_url não ficou em call_sessions.';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'moravoz_core'
       AND c.relname = 'call_sessions'
       AND a.attname = 'visitor_photo_captured_at'
       AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'Migration 0023: a coluna visitor_photo_captured_at não ficou em call_sessions.';
  END IF;
  IF pg_get_functiondef('moravoz_core.validate_call_session_write()'::regprocedure)
     NOT LIKE '%NEW.visitor_photo_data_url IS NOT NULL%' THEN
    RAISE EXCEPTION 'Migration 0023: a exceção da foto do visitante não ficou na função validate_call_session_write.';
  END IF;
  IF pg_get_functiondef('moravoz_core.validate_call_session_write()'::regprocedure)
     NOT LIKE '%OLD.answered_at IS NOT NULL%' THEN
    RAISE EXCEPTION 'Migration 0023: a guarda de atendimento da foto não ficou na função validate_call_session_write.';
  END IF;
END;
$$;

COMMIT;
