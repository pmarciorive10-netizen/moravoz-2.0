-- ============================================================================
-- MoraVoz 2.0 — Migration 0002: Convites, QR Calls, Chamadas WebRTC e Logs Imutáveis (Etapa 4.2)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--
-- Tabelas criadas no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.unit_invitations  (convites de moradores com fluxo de aprovação e token hash)
--   2. moravoz_core.qr_call_points    (pontos de chamada QR: portaria geral ou unidade específica)
--   3. moravoz_core.call_sessions     (chamadas WebRTC de visitantes e controle de atendimento único)
--   4. moravoz_core.gate_access_logs  (auditoria IMUTÁVEL / append-only de acionamento de portões)
--
-- Garantias estruturais:
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY em TODAS as tabelas.
--   - Chaves estrangeiras compostas `(tenant_id, ...)` impedindo vínculos cross-tenant.
--   - Imutabilidade técnica (Grants + RLS + Trigger) em `gate_access_logs`.
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0002 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- Função de trigger para garantir imutabilidade absoluta (append-only) em logs de auditoria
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
-- 1. UNIT_INVITATIONS (Convites de moradores com aprovação e token de ativação)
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
  -- Hash SHA-256 (64 hex) do token de ativação (nunca armazenar token puro no banco)
  activation_token_hash TEXT NOT NULL CHECK (
    activation_token_hash ~ '^[0-9a-f]{64}$'
  ),
  invited_by_user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  reviewed_by_user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  reviewed_at TIMESTAMPTZ NULL,
  review_note TEXT NULL CHECK (
    review_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(review_note)) BETWEEN 1 AND 300
  ),
  accepted_by_user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  accepted_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FK composta garante que unit_id pertence ao mesmo tenant_id
  CONSTRAINT fk_unit_invitations_tenant_unit
    FOREIGN KEY (tenant_id, unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_unit_invitations_token_hash UNIQUE (activation_token_hash),
  CONSTRAINT uq_unit_invitations_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_unit_invitations_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT chk_unit_invitations_rejected_requires_review CHECK (
    status <> 'rejected'
    OR (reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_accepted_requires_actor CHECK (
    status <> 'accepted'
    OR (accepted_by_user_id IS NOT NULL AND accepted_at IS NOT NULL)
  ),
  CONSTRAINT chk_unit_invitations_pending_flag CHECK (
    status <> 'pending_approval'
    OR requires_approval = TRUE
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

DROP TRIGGER IF EXISTS trg_unit_invitations_set_updated_at ON moravoz_core.unit_invitations;
CREATE TRIGGER trg_unit_invitations_set_updated_at
  BEFORE UPDATE ON moravoz_core.unit_invitations
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.unit_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.unit_invitations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS unit_invitations_tenant_isolation_policy ON moravoz_core.unit_invitations;
CREATE POLICY unit_invitations_tenant_isolation_policy ON moravoz_core.unit_invitations
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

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
  -- Token público opaco de alta entropia impresso no QR Code para leitura pelo visitante
  public_token TEXT NOT NULL CHECK (
    public_token ~ '^[A-Za-z0-9_-]{24,128}$'
  ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'disabled', 'revoked')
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
  CONSTRAINT uq_qr_call_points_public_token UNIQUE (public_token),
  CONSTRAINT uq_qr_call_points_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_qr_call_points_scope_unit CHECK (
    (point_scope = 'condominium_entrance' AND unit_id IS NULL)
    OR (point_scope = 'unit_direct' AND unit_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_qr_call_points_tenant_status
  ON moravoz_core.qr_call_points (tenant_id, status);

CREATE INDEX IF NOT EXISTS idx_qr_call_points_tenant_unit
  ON moravoz_core.qr_call_points (tenant_id, unit_id)
  WHERE unit_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_qr_call_points_set_updated_at ON moravoz_core.qr_call_points;
CREATE TRIGGER trg_qr_call_points_set_updated_at
  BEFORE UPDATE ON moravoz_core.qr_call_points
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.qr_call_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.qr_call_points FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS qr_call_points_tenant_isolation_policy ON moravoz_core.qr_call_points;
CREATE POLICY qr_call_points_tenant_isolation_policy ON moravoz_core.qr_call_points
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 3. CALL_SESSIONS (Chamadas WebRTC iniciadas pelo visitante)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.call_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  qr_call_point_id UUID NOT NULL,
  -- Unidade chamada (preenchida para chamada à residência; NULL se direcionada à portaria geral)
  target_unit_id UUID NULL,
  status TEXT NOT NULL DEFAULT 'ringing' CHECK (
    status IN ('ringing', 'answered', 'canceled', 'missed', 'ended')
  ),
  -- Registro de quem atendeu para encerrar o toque simultâneo nos demais dispositivos da unidade
  answered_by_user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  answered_by_membership_id UUID NULL,
  answered_device_label TEXT NULL CHECK (
    answered_device_label IS NULL
    OR pg_catalog.length(pg_catalog.btrim(answered_device_label)) BETWEEN 1 AND 80
  ),
  visitor_display_name TEXT NULL CHECK (
    visitor_display_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(visitor_display_name)) BETWEEN 1 AND 80
  ),
  -- Hash SHA-256 do token efêmero de sessão do visitante (sinalização WebRTC futura)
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
  -- FKs compostas anti-cross-tenant
  CONSTRAINT fk_call_sessions_tenant_qr_point
    FOREIGN KEY (tenant_id, qr_call_point_id)
    REFERENCES moravoz_core.qr_call_points (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_call_sessions_tenant_target_unit
    FOREIGN KEY (tenant_id, target_unit_id)
    REFERENCES moravoz_core.units (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_call_sessions_tenant_answered_membership
    FOREIGN KEY (tenant_id, answered_by_membership_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id)
    ON DELETE RESTRICT,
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

DROP TRIGGER IF EXISTS trg_call_sessions_set_updated_at ON moravoz_core.call_sessions;
CREATE TRIGGER trg_call_sessions_set_updated_at
  BEFORE UPDATE ON moravoz_core.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.call_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS call_sessions_tenant_isolation_policy ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_tenant_isolation_policy ON moravoz_core.call_sessions
  FOR ALL
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 4. GATE_ACCESS_LOGS (Auditoria IMUTÁVEL / append-only de acionamento de portões)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.gate_access_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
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
  triggered_by_user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  triggered_by_membership_id UUID NULL,
  call_session_id UUID NULL,
  qr_call_point_id UUID NULL,
  -- Snapshot dos parâmetros físicos efetivamente aplicados ao relé ESP32
  relay_channel SMALLINT NOT NULL CHECK (relay_channel BETWEEN 1 AND 16),
  pulse_duration_ms INTEGER NOT NULL CHECK (pulse_duration_ms BETWEEN 100 AND 15000),
  result TEXT NOT NULL CHECK (
    result IN (
      'dispatched',
      'acknowledged',
      'timeout',
      'rejected',
      'device_offline',
      'error'
    )
  ),
  result_code TEXT NULL CHECK (
    result_code IS NULL
    OR pg_catalog.length(pg_catalog.btrim(result_code)) BETWEEN 1 AND 64
  ),
  correlation_id TEXT NULL CHECK (
    correlation_id IS NULL
    OR correlation_id ~ '^[a-zA-Z0-9._-]{8,64}$'
  ),
  executed_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FKs compostas anti-cross-tenant
  CONSTRAINT fk_gate_access_logs_tenant_device
    FOREIGN KEY (tenant_id, gate_device_id)
    REFERENCES moravoz_core.gate_devices (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_membership
    FOREIGN KEY (tenant_id, triggered_by_membership_id)
    REFERENCES moravoz_core.organization_memberships (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_call_session
    FOREIGN KEY (tenant_id, call_session_id)
    REFERENCES moravoz_core.call_sessions (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_gate_access_logs_tenant_qr_point
    FOREIGN KEY (tenant_id, qr_call_point_id)
    REFERENCES moravoz_core.qr_call_points (tenant_id, id)
    ON DELETE RESTRICT,
  -- Consistência de rastreabilidade conforme a origem do acionamento
  CONSTRAINT chk_gate_access_logs_source_attribution CHECK (
    (trigger_source NOT IN ('resident_app', 'web_admin') OR triggered_by_user_id IS NOT NULL)
    AND (trigger_source <> 'call_session' OR call_session_id IS NOT NULL)
    AND (trigger_source <> 'qr_assisted' OR qr_call_point_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_executed_desc
  ON moravoz_core.gate_access_logs (tenant_id, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_device_executed_desc
  ON moravoz_core.gate_access_logs (tenant_id, gate_device_id, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_gate_access_logs_tenant_call_session
  ON moravoz_core.gate_access_logs (tenant_id, call_session_id)
  WHERE call_session_id IS NOT NULL;

-- Imutabilidade em camada de trigger (bloqueia UPDATE e DELETE mesmo para roles privilegiadas)
DROP TRIGGER IF EXISTS trg_gate_access_logs_immutable ON moravoz_core.gate_access_logs;
CREATE TRIGGER trg_gate_access_logs_immutable
  BEFORE UPDATE OR DELETE ON moravoz_core.gate_access_logs
  FOR EACH ROW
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
FROM PUBLIC;

-- moravoz_app (pool comum multi-tenant)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.unit_invitations,
  moravoz_core.qr_call_points,
  moravoz_core.call_sessions
TO moravoz_app;

-- gate_access_logs: ESTRITAMENTE APPEND-ONLY (somente SELECT e INSERT — sem UPDATE/DELETE/TRUNCATE)
GRANT SELECT, INSERT ON TABLE moravoz_core.gate_access_logs TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  moravoz_core.unit_invitations,
  moravoz_core.qr_call_points,
  moravoz_core.call_sessions
TO moravoz_global_admin;

-- Mesmo moravoz_global_admin recebe apenas SELECT e INSERT em gate_access_logs (auditoria imutável)
GRANT SELECT, INSERT ON TABLE moravoz_core.gate_access_logs TO moravoz_global_admin;

COMMIT;
