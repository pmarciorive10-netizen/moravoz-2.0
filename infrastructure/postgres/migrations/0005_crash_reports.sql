-- ============================================================================
-- MoraVoz 2.0 — Migration 0005: Relatórios de crash do app móvel
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--
-- Tabela criada no schema `moravoz_core` (propriedade: `moravoz_migrator`):
--   1. moravoz_core.mobile_crash_reports (relatórios de crash do app
--      Android enviados no arranque seguinte ao crash, pelo endpoint
--      público `POST /mobile/crash-reports` — ver
--      `backend/src/core/crash-reports/`)
--
-- Diferenças para as tabelas de domínio (deliberadas):
--   - SEM RLS e SEM `tenant_id`: o relatório é anónimo e o app pode
--     estar sem sessão válida quando reabre depois do crash, por isso
--     não há tenant a que vincular o registo. O relatório nunca
--     contém dados do utilizador: só a versão do app, plataforma,
--     versão do SO, modelo do aparelho, tipo ('java' | 'js'), stack
--     trace e um contexto pequeno (ecrã atual, em chamada sim/não).
--   - Só INSERT para as roles de runtime; SELECT só para
--     `moravoz_global_admin` (a equipa lê os relatórios com o pool
--     administrativo global). Nenhuma role de runtime apaga.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Limites de tamanho em CHECK (stack trace até 20 KB, contexto
--     JSON até 2 KB), iguais aos validados no backend.
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0005 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. MOBILE_CRASH_REPORTS (Relatórios de crash do app móvel)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.mobile_crash_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Versão do app que crashou (ex.: "0.1.0").
  app_version TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(app_version)) BETWEEN 1 AND 50
  ),
  -- Plataforma do aparelho (ex.: "android"; "ios" no futuro).
  platform TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(platform)) BETWEEN 1 AND 20
  ),
  -- Versão do sistema operativo (ex.: "14", "13 (SDK 33)").
  os_version TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(os_version)) BETWEEN 1 AND 50
  ),
  -- Modelo do aparelho (ex.: "Pixel 8", "SM-A546E").
  device_model TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(device_model)) BETWEEN 1 AND 100
  ),
  -- Origem do erro: 'java' (exceção não tratada no Android, apanhada
  -- pelo UncaughtExceptionHandler) ou 'js' (erro JS não tratado,
  -- apanhado pelo ErrorUtils.setGlobalHandler).
  report_type TEXT NOT NULL CHECK (report_type IN ('java', 'js')),
  -- Stack trace completo, truncado a 20 KB pelo app e pelo backend.
  stack_trace TEXT NOT NULL CHECK (
    pg_catalog.length(stack_trace) BETWEEN 1 AND 20480
  ),
  -- Contexto pequeno do momento do crash (ex.: {"screen": "call",
  -- "inCall": true, "restartedAfterCrash": true}). Sem dados pessoais.
  context JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (
    pg_catalog.length(context::text) <= 2048
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_mobile_crash_reports_created_at
  ON moravoz_core.mobile_crash_reports (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mobile_crash_reports_type_created_at
  ON moravoz_core.mobile_crash_reports (report_type, created_at DESC);

-- ============================================================================
-- 2. Privilégios na tabela (sem GRANTs, as roles de runtime recebem
--    "permission denied" — verificado em 04/12/2026 no primeiro deploy)
-- ============================================================================
REVOKE ALL ON TABLE moravoz_core.mobile_crash_reports
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum): só INSERT (o endpoint é público e anónimo).
GRANT INSERT ON TABLE moravoz_core.mobile_crash_reports
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário MoraVoz): INSERT
-- (é este o pool usado pelo endpoint) e SELECT (leitura dos relatórios).
GRANT SELECT, INSERT ON TABLE moravoz_core.mobile_crash_reports
TO moravoz_global_admin;

COMMIT;
