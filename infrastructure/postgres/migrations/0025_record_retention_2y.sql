-- ============================================================================
-- MoraVoz — Migration 0025: Retenção de 2 anos dos registros
-- (chamadas, visitas, portão e auditoria de gestão)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos: migrations 0001–0024 (em especial 0002 chamadas/logs
-- do portão, 0004 visitas, 0010/0021 auditoria, 0015 notificações,
-- 0024 foto do visitante com retenção de 25 dias).
--
-- Decisão (Marcio, 14/12/2026): «Apagar registros após 2 anos».
-- Regra exata: 2 anos de calendário (interval '2 years' do
-- PostgreSQL, que respeita anos bissextos), NÃO 730 dias. Um
-- registro só pode ser apagado quando o seu instante é anterior a
-- now() - interval '2 years'. O texto da Política de Privacidade
-- tem de dizer exatamente isto: registros de chamadas, visitas,
-- entradas/aberturas do portão e auditoria de gestão são apagados
-- automaticamente depois de 2 anos.
--
-- Âmbito (o que é apagado, por esta ordem no job diário):
--   1. gate_access_logs        (executed_at) — primeiro, porque
--      referencia call_sessions com ON DELETE RESTRICT;
--   2. guest_visit_requests    (created_at) — pedidos de visita;
--   3. admin_audit_log         (created_at) — auditoria de gestão
--      (dono e administrador do imóvel);
--   4. call_sessions           (created_at) — a foto do visitante
--      já foi apagada aos 25 dias (0024); as mobile_notifications
--      da chamada morrem com ela (FK ON DELETE CASCADE da 0015,
--      por desenho: «sem chamada não há notificação»).
-- Uma chamada vencida cujo log de portão ainda não venceu (abertura
-- minutos depois do início, na fronteira dos 2 anos) fica para o
-- ciclo seguinte: o job exclui chamadas ainda referenciadas.
--
-- O que NÃO é apagado: contas, vínculos, imóveis, unidades,
-- módulos, convites, senhas/links de acesso (credenciais, não
-- registros de evento — o uso delas fica nos logs do portão, que
-- vencem) nem qualquer outra tabela.
--
-- Como a exceção é estreita (mesmo padrão da 0024):
--   - O prazo é imposto NO BANCO, em três camadas: trigger BEFORE
--     DELETE recusa qualquer linha com menos de 2 anos (mesmo para
--     quem tenha privilégio de DELETE); as políticas RLS de DELETE
--     só existem no âmbito global_admin e só para linhas vencidas;
--     o privilégio DELETE só é concedido a moravoz_global_admin
--     (pool de sistema do job), nunca a moravoz_app (tenant).
--   - UPDATE continua impossível nos logs do portão (append-only)
--     e TRUNCATE continua bloqueado. Nada mais fica mutável.
--   - Mudar o prazo no futuro exige nova migration (a constante
--     RECORD_RETENTION_YEARS do job tem de acompanhar).
--
-- O que NÃO faz:
--   - NÃO altera as migrations 0001–0024.
--   - NÃO apaga dados: quem apaga é o job diário do backend
--     (RecordRetentionService), em lotes, usando esta exceção.
--
-- Garantias: idempotente (CREATE OR REPLACE / DROP IF EXISTS) e
-- verificação fail-fast no fim (sem triggers, políticas e grants
-- exatos, o COMMIT não acontece).
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0025 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. TRIGGER DE PRAZO — DELETE só de linhas com mais de 2 anos
-- ============================================================================
-- Uma função para as três tabelas cujo instante é created_at.
-- gate_access_logs usa executed_at e mantém a função histórica
-- prevent_audit_log_mutation (secção 2), que também bloqueia
-- UPDATE e TRUNCATE.
CREATE OR REPLACE FUNCTION moravoz_core.enforce_record_retention_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
BEGIN
  IF OLD.created_at < now() - interval '2 years' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION
    'DELETE bloqueado: registros em %.% só podem ser apagados depois de 2 anos (retenção).',
    TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.enforce_record_retention_delete() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_call_sessions_retention_delete
  ON moravoz_core.call_sessions;
CREATE TRIGGER trg_call_sessions_retention_delete
  BEFORE DELETE ON moravoz_core.call_sessions
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.enforce_record_retention_delete();

DROP TRIGGER IF EXISTS trg_guest_visit_requests_retention_delete
  ON moravoz_core.guest_visit_requests;
CREATE TRIGGER trg_guest_visit_requests_retention_delete
  BEFORE DELETE ON moravoz_core.guest_visit_requests
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.enforce_record_retention_delete();

DROP TRIGGER IF EXISTS trg_admin_audit_log_retention_delete
  ON moravoz_core.admin_audit_log;
CREATE TRIGGER trg_admin_audit_log_retention_delete
  BEFORE DELETE ON moravoz_core.admin_audit_log
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.enforce_record_retention_delete();

-- ============================================================================
-- 2. GATE_ACCESS_LOGS — exceção estreita na função append-only
-- ============================================================================
-- A função da 0002 bloqueava UPDATE, DELETE e TRUNCATE sem exceção.
-- Passa a permitir APENAS o DELETE de linha vencida (executed_at
-- anterior a now() - 2 anos). UPDATE e TRUNCATE continuam
-- bloqueados sempre; DELETE dentro do prazo continua bloqueado.
CREATE OR REPLACE FUNCTION moravoz_core.prevent_audit_log_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
BEGIN
  -- Exceção (0025): retenção de 2 anos dos logs do portão.
  IF TG_OP = 'DELETE'
     AND TG_TABLE_NAME = 'gate_access_logs'
     AND OLD.executed_at < now() - interval '2 years' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION
    'Operação % bloqueada: registros em %.% são estritamente imutáveis (append-only), exceto o apagamento por retenção depois de 2 anos.',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION moravoz_core.prevent_audit_log_mutation() FROM PUBLIC;

-- ============================================================================
-- 3. POLÍTICAS RLS DE DELETE — só âmbito global, só linhas vencidas
-- ============================================================================
-- call_sessions e guest_visit_requests já tinham política de DELETE
-- global-only (0002/0004); ficam mais estreitas com o prazo.
-- gate_access_logs e admin_audit_log ganham a primeira política de
-- DELETE, já com âmbito global + prazo.
DROP POLICY IF EXISTS call_sessions_delete_global_only_policy
  ON moravoz_core.call_sessions;
CREATE POLICY call_sessions_delete_global_only_policy
  ON moravoz_core.call_sessions
  FOR DELETE
  USING (
    moravoz_core.is_global_admin_scope()
    AND created_at < now() - interval '2 years'
  );

DROP POLICY IF EXISTS guest_visit_requests_delete_global_only_policy
  ON moravoz_core.guest_visit_requests;
CREATE POLICY guest_visit_requests_delete_global_only_policy
  ON moravoz_core.guest_visit_requests
  FOR DELETE
  USING (
    moravoz_core.is_global_admin_scope()
    AND created_at < now() - interval '2 years'
  );

DROP POLICY IF EXISTS gate_access_logs_delete_retention_policy
  ON moravoz_core.gate_access_logs;
CREATE POLICY gate_access_logs_delete_retention_policy
  ON moravoz_core.gate_access_logs
  FOR DELETE
  USING (
    moravoz_core.is_global_admin_scope()
    AND executed_at < now() - interval '2 years'
  );

DROP POLICY IF EXISTS admin_audit_log_delete_retention_policy
  ON moravoz_core.admin_audit_log;
CREATE POLICY admin_audit_log_delete_retention_policy
  ON moravoz_core.admin_audit_log
  FOR DELETE
  USING (
    moravoz_core.is_global_admin_scope()
    AND created_at < now() - interval '2 years'
  );

-- ============================================================================
-- 4. PRIVILÉGIOS — DELETE só para o pool global de sistema
-- ============================================================================
-- call_sessions/guest_visit_requests já concediam DELETE a
-- moravoz_global_admin; gate_access_logs e admin_audit_log passam
-- a conceder. moravoz_app (tenant) nunca tem DELETE nestas tabelas:
-- nenhum imóvel apaga registros, nem os próprios.
REVOKE DELETE ON TABLE
  moravoz_core.call_sessions,
  moravoz_core.guest_visit_requests,
  moravoz_core.gate_access_logs,
  moravoz_core.admin_audit_log
FROM PUBLIC, moravoz_app;

GRANT DELETE ON TABLE
  moravoz_core.call_sessions,
  moravoz_core.guest_visit_requests,
  moravoz_core.gate_access_logs,
  moravoz_core.admin_audit_log
TO moravoz_global_admin;

-- ============================================================================
-- 5. ÍNDICES para a varredura diária de retenção (por instante)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_call_sessions_created_at
  ON moravoz_core.call_sessions (created_at);
CREATE INDEX IF NOT EXISTS idx_guest_visit_requests_created_at
  ON moravoz_core.guest_visit_requests (created_at);
CREATE INDEX IF NOT EXISTS idx_gate_access_logs_executed_at
  ON moravoz_core.gate_access_logs (executed_at);
-- admin_audit_log já tem idx_admin_audit_log_created_at (0010).

COMMENT ON TABLE moravoz_core.admin_audit_log IS
  'Registo append-only das ações de gestão: do proprietário (tenant_id NULL) e do administrador do imóvel (tenant_id = imóvel). Apagado automaticamente depois de 2 anos pela retenção (migration 0025); dentro do prazo é imutável.';

-- ============================================================================
-- 6. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  t TEXT;
BEGIN
  IF pg_get_functiondef('moravoz_core.enforce_record_retention_delete()'::regprocedure)
     NOT LIKE '%OLD.created_at < now() - interval ''2 years''%' THEN
    RAISE EXCEPTION 'Migration 0025: o trigger de retenção não impõe o prazo de 2 anos.';
  END IF;
  IF pg_get_functiondef('moravoz_core.prevent_audit_log_mutation()'::regprocedure)
     NOT LIKE '%OLD.executed_at < now() - interval ''2 years''%' THEN
    RAISE EXCEPTION 'Migration 0025: a exceção de retenção dos logs do portão não ficou na função append-only.';
  END IF;

  FOREACH t IN ARRAY ARRAY[
    'call_sessions', 'guest_visit_requests', 'admin_audit_log'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger tr
        JOIN pg_class c ON c.oid = tr.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'moravoz_core' AND c.relname = t
         AND tr.tgname = 'trg_' || t || '_retention_delete'
         AND NOT tr.tgisinternal
    ) THEN
      RAISE EXCEPTION 'Migration 0025: falta o trigger de retenção em %.', t;
    END IF;
  END LOOP;

  -- Políticas de DELETE: exatamente uma por tabela, todas com o prazo.
  FOREACH t IN ARRAY ARRAY[
    'call_sessions', 'guest_visit_requests',
    'gate_access_logs', 'admin_audit_log'
  ] LOOP
    IF (SELECT count(*) FROM pg_policy p
          JOIN pg_class c ON c.oid = p.polrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'moravoz_core' AND c.relname = t
           AND p.polcmd = 'd') <> 1 THEN
      RAISE EXCEPTION 'Migration 0025: % não tem exatamente uma política de DELETE.', t;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policy p
        JOIN pg_class c ON c.oid = p.polrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'moravoz_core' AND c.relname = t
         AND p.polcmd = 'd'
         AND pg_get_expr(p.polqual, p.polrelid) LIKE '%2 years%'
         AND pg_get_expr(p.polqual, p.polrelid) LIKE '%is_global_admin_scope%'
    ) THEN
      RAISE EXCEPTION 'Migration 0025: a política de DELETE de % não é global + 2 anos.', t;
    END IF;
    IF NOT has_table_privilege('moravoz_global_admin',
         'moravoz_core.' || t, 'DELETE') THEN
      RAISE EXCEPTION 'Migration 0025: moravoz_global_admin sem DELETE em %.', t;
    END IF;
    IF has_table_privilege('moravoz_app',
         'moravoz_core.' || t, 'DELETE') THEN
      RAISE EXCEPTION 'Migration 0025: moravoz_app tem DELETE em % (isolamento quebrado).', t;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
