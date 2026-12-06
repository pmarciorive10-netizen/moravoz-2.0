-- ============================================================================
-- MoraVoz 2.0 — Migration 0015: Notificações guardadas da chamada recebida
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--     (tabelas `moravoz_core.organizations`, `moravoz_core.users` e
--     `moravoz_core.organization_memberships`)
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`
--     (tabela `moravoz_core.call_sessions`, com o UNIQUE
--     `uq_call_sessions_tenant_id_id (tenant_id, id)`)
--   - `infrastructure/postgres/migrations/0007_push_tokens.sql`
--     (padrão de RLS por tenant + grants desta migration)
--
-- Modelo de produto (decisão do Marcio, 05/12/2026 — notificações
-- guardadas): o morador vê no app as chamadas recebidas mesmo depois
-- de o toque passar — a lista "Notificações" mostra cada chamada
-- recebida com o visitante, a unidade, o resultado e se já foi lida.
-- Ver `docs/architecture/push-notifications.md`.
--
-- O que instala:
--   1. `moravoz_core.mobile_notifications` — uma linha por MORADOR que
--      recebeu o toque de uma chamada (não por chamada nem por
--      aparelho): a chamada dirigida regista só o morador-alvo; a
--      chamada para a unidade regista cada membro ativo da unidade.
--      O registo acontece no mesmo fluxo do push FCM
--      (`PushService.sendIncomingCall`, a seguir a `POST /guest/calls`)
--      e NÃO depende de haver token FCM — a notificação é o evento da
--      chamada recebida, não só o push. O índice único
--      `uq_mobile_notifications_call_user` impõe uma linha por
--      (chamada, morador): um segundo envio do push da mesma chamada
--      não duplica (`ON CONFLICT DO NOTHING`).
--   2. `call_id` com FK composta `(tenant_id, call_id)` para
--      `call_sessions (tenant_id, id)` com `ON DELETE CASCADE`: a
--      notificação só existe enquanto a chamada existir; apagar a
--      chamada apaga as suas notificações (não há notificação órfã).
--   3. O resultado (`outcome`) NÃO é guardado: deriva-se em leitura
--      com JOIN a `call_sessions` (`ringing` -> `ringing`,
--      `answered`/`ended` -> `answered`, `missed` -> `missed`,
--      `canceled` -> `canceled`) — ver
--      `backend/src/core/notifications/notifications.service.ts`.
--      Assim o resultado está sempre atualizado sem escrita dupla.
--   4. `read_at` NULL até o morador marcar a notificação como lida
--      (`POST /mobile/notifications/:id/read` ou `/read-all`).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0014.
--   - NÃO cria dados: nenhuma notificação é semeada.
--   - NÃO toca em auth/Firebase/WebRTC/fluxo de chamadas.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY; políticas
--     por `can_access_tenant` (a cerca do condomínio — a cerca do
--     utilizador é o `user_id` da sessão, aplicado nas queries do
--     serviço, como em `push_tokens` na 0007).
--   - Privilégios mínimos: `moravoz_app` só lê e marca como lida
--     (SELECT, UPDATE); `moravoz_global_admin` só insere (INSERT —
--     o registo corre pelo pool global de sistema, em
--     `PushService.sendIncomingCall`). Ninguém apaga notificações
--     avulsas: morrem com a chamada (CASCADE).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0015 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. MOBILE_NOTIFICATIONS (notificações guardadas da chamada recebida)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.mobile_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Condomínio da chamada (o morador pode pertencer a vários
  -- condomínios; a notificação fica no condomínio da chamada).
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  -- Morador que recebeu o toque (o utilizador da sessão que lê a
  -- lista é sempre este — nunca o do corpo do pedido).
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE CASCADE,
  -- Chamada que gerou a notificação (FK composta anti-cross-tenant;
  -- CASCADE: sem chamada não há notificação).
  call_id UUID NOT NULL,
  -- Cópia dos dados da chamada no momento do toque (o visitante, a
  -- unidade e o condomínio que o app mostra na lista).
  visitor_name TEXT NULL,
  unit_code TEXT NULL,
  organization_name TEXT NULL,
  -- Quando o toque chegou ao morador.
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  -- Quando o morador marcou a notificação como lida (NULL = por ler).
  read_at TIMESTAMPTZ NULL,
  CONSTRAINT fk_mobile_notifications_tenant_call
    FOREIGN KEY (tenant_id, call_id)
    REFERENCES moravoz_core.call_sessions (tenant_id, id)
    ON DELETE CASCADE
);

-- Uma linha por (chamada, morador): o registo é idempotente — um
-- segundo push da mesma chamada não duplica a notificação.
CREATE UNIQUE INDEX IF NOT EXISTS uq_mobile_notifications_call_user
  ON moravoz_core.mobile_notifications (tenant_id, call_id, user_id);

-- Lista do morador (mais recentes primeiro) e contagem de por ler.
CREATE INDEX IF NOT EXISTS idx_mobile_notifications_tenant_user_delivered
  ON moravoz_core.mobile_notifications (tenant_id, user_id, delivered_at DESC);

CREATE INDEX IF NOT EXISTS idx_mobile_notifications_unread
  ON moravoz_core.mobile_notifications (tenant_id, user_id)
  WHERE read_at IS NULL;

ALTER TABLE moravoz_core.mobile_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.mobile_notifications FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mobile_notifications_select_policy ON moravoz_core.mobile_notifications;
CREATE POLICY mobile_notifications_select_policy ON moravoz_core.mobile_notifications
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS mobile_notifications_insert_policy ON moravoz_core.mobile_notifications;
CREATE POLICY mobile_notifications_insert_policy ON moravoz_core.mobile_notifications
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS mobile_notifications_update_policy ON moravoz_core.mobile_notifications;
CREATE POLICY mobile_notifications_update_policy ON moravoz_core.mobile_notifications
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- ============================================================================
-- 2. Privilégios na tabela (sem GRANTs, as roles de runtime recebem
--    "permission denied" — verificado em 04/12/2026 no primeiro deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.mobile_notifications
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum): o morador lê as suas notificações e
-- marca-as como lidas. Nunca insere (o registo é do sistema) nem
-- apaga (morrem com a chamada).
GRANT SELECT, UPDATE ON TABLE moravoz_core.mobile_notifications
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz): só
-- insere — o registo da notificação corre pelo pool global de
-- sistema em `PushService.sendIncomingCall`.
GRANT INSERT ON TABLE moravoz_core.mobile_notifications
TO moravoz_global_admin;

-- ============================================================================
-- 3. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  table_ok BOOLEAN;
  cols_ok BOOLEAN;
  fk_ok BOOLEAN;
  uq_ok BOOLEAN;
  rls_ok BOOLEAN;
  app_grants_ok BOOLEAN;
  admin_grants_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
  ) INTO table_ok;
  IF table_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: a tabela moravoz_core.mobile_notifications não ficou criada.';
  END IF;

  SELECT count(*) = 9 INTO cols_ok
    FROM information_schema.columns
   WHERE table_schema = 'moravoz_core'
     AND table_name = 'mobile_notifications'
     AND column_name IN ('id', 'tenant_id', 'user_id', 'call_id',
       'visitor_name', 'unit_code', 'organization_name',
       'delivered_at', 'read_at');
  IF cols_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: as colunas de moravoz_core.mobile_notifications não estão completas (esperadas 9).';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'moravoz_core.mobile_notifications'::regclass
      AND conname = 'fk_mobile_notifications_tenant_call'
      AND pg_get_constraintdef(oid) LIKE '%ON DELETE CASCADE%'
  ) INTO fk_ok;
  IF fk_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: a FK fk_mobile_notifications_tenant_call (ON DELETE CASCADE) não ficou criada.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'moravoz_core'
      AND tablename = 'mobile_notifications'
      AND indexname = 'uq_mobile_notifications_call_user'
  ) INTO uq_ok;
  IF uq_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: o índice único uq_mobile_notifications_call_user não ficou criado.';
  END IF;

  SELECT relrowsecurity AND relforcerowsecurity INTO rls_ok
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'moravoz_core'
     AND c.relname = 'mobile_notifications';
  IF rls_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: o RLS (ENABLE + FORCE) não ficou ativo em moravoz_core.mobile_notifications.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
      AND grantee = 'moravoz_app'
      AND privilege_type = 'SELECT'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
      AND grantee = 'moravoz_app'
      AND privilege_type = 'UPDATE'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
      AND grantee = 'moravoz_app'
      AND privilege_type IN ('INSERT', 'DELETE')
  ) INTO app_grants_ok;
  IF app_grants_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: os grants de moravoz_app em mobile_notifications não são SELECT + UPDATE (sem INSERT/DELETE).';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
      AND grantee = 'moravoz_global_admin'
      AND privilege_type = 'INSERT'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.role_table_grants
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'mobile_notifications'
      AND grantee = 'moravoz_global_admin'
      AND privilege_type IN ('SELECT', 'UPDATE', 'DELETE')
  ) INTO admin_grants_ok;
  IF admin_grants_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0015: os grants de moravoz_global_admin em mobile_notifications não são só INSERT.';
  END IF;
END;
$$;

COMMIT;
