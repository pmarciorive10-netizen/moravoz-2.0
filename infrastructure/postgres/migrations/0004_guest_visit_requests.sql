-- ============================================================================
-- MoraVoz 2.0 — Migration 0004: Pedidos de visita de convidados (fluxo guest)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabela `moravoz_core.unit_invitations`, origem dos convites)
--
-- Tabela criada no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.guest_visit_requests (pedidos de visita registados a
--      partir de um convite válido; o morador ainda não aprova nem recusa
--      pelo painel nesta etapa — o estado fica `pending` até o próximo passo)
--
-- O convite em si continua a ser `moravoz_core.unit_invitations`: o token
-- que o visitante recebe é validado pelo hash SHA-256 (64 hex) guardado em
-- `activation_token_hash`. O token puro nunca é armazenado nem devolvido
-- pela API. Ver `docs/architecture/guest-visits.md`.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY.
--   - FK composta `(tenant_id, invitation_id)` anti-cross-tenant.
--   - Remoção de `DELETE` para `moravoz_app` (só o escopo global apaga).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0004 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. GUEST_VISIT_REQUESTS (Pedidos de visita de convidados)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.guest_visit_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Convite que originou o pedido (sempre do mesmo tenant — FK composta)
  invitation_id UUID NOT NULL,
  -- Nome do visitante tal como foi digitado no formulário (2 a 80 caracteres)
  visitor_name TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(visitor_name)) BETWEEN 2 AND 80
  ),
  -- Estado do pedido. `pending` é o único estado escrito nesta etapa:
  -- a aprovação/recusa pelo morador e a chamada WebRTC são o próximo passo.
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'canceled')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- FK composta anti-cross-tenant
  CONSTRAINT fk_guest_visit_requests_tenant_invitation
    FOREIGN KEY (tenant_id, invitation_id)
    REFERENCES moravoz_core.unit_invitations (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT uq_guest_visit_requests_tenant_id_id UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_guest_visit_requests_tenant_status_created
  ON moravoz_core.guest_visit_requests (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_guest_visit_requests_tenant_invitation
  ON moravoz_core.guest_visit_requests (tenant_id, invitation_id);

DROP TRIGGER IF EXISTS trg_guest_visit_requests_set_updated_at ON moravoz_core.guest_visit_requests;
CREATE TRIGGER trg_guest_visit_requests_set_updated_at
  BEFORE UPDATE ON moravoz_core.guest_visit_requests
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.guest_visit_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.guest_visit_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS guest_visit_requests_select_policy ON moravoz_core.guest_visit_requests;
CREATE POLICY guest_visit_requests_select_policy ON moravoz_core.guest_visit_requests
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_visit_requests_insert_policy ON moravoz_core.guest_visit_requests;
CREATE POLICY guest_visit_requests_insert_policy ON moravoz_core.guest_visit_requests
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_visit_requests_update_policy ON moravoz_core.guest_visit_requests;
CREATE POLICY guest_visit_requests_update_policy ON moravoz_core.guest_visit_requests
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS guest_visit_requests_delete_global_only_policy ON moravoz_core.guest_visit_requests;
CREATE POLICY guest_visit_requests_delete_global_only_policy ON moravoz_core.guest_visit_requests
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. Privilégios nas tabelas (sem GRANTs, as roles de runtime recebem
--    "permission denied" — verificado em 04/12/2026 no primeiro deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.guest_visit_requests
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant): SEM DELETE (cancelamento ocorre
-- exclusivamente via transições de estado, preservando o histórico).
GRANT SELECT, INSERT, UPDATE ON TABLE moravoz_core.guest_visit_requests
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz):
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.guest_visit_requests
TO moravoz_global_admin;

COMMIT;
