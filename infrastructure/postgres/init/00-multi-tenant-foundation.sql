-- ============================================================================
-- MoraVoz 2.0 — Fundação Estrutural Multiempresa e Segurança RLS (PostgreSQL 16)
-- Etapas 1, 3.0 e 3.2:
--   - Separação estrita de papéis (moravoz_migrator, moravoz_app, moravoz_global_admin)
--   - Extensão pgcrypto e schema estrutural moravoz_core
--   - Funções auxiliares de contexto transacional fail-closed com search_path seguro
--   - Bloqueio em nível de banco contra escalonamento para global_admin por moravoz_app
--
-- Nenhuma tabela de negócio, dado fictício ou credencial fixa é criado neste script.
-- Execução 100% idempotente.
-- ============================================================================

-- 1. Criação idempotente das 3 roles separadas (sem senhas hardcoded; NOLOGIN por padrão).
--    As senhas e o atributo LOGIN são ativados exclusivamente via variáveis de ambiente
--    (ver 01-configure-role-credentials.sh ou provisionamento seguro por ambiente).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'moravoz_migrator') THEN
    CREATE ROLE moravoz_migrator
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE moravoz_migrator
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'moravoz_app') THEN
    CREATE ROLE moravoz_app
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE moravoz_app
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'moravoz_global_admin') THEN
    CREATE ROLE moravoz_global_admin
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE moravoz_global_admin
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END;
$$;

-- Garante ausência total de herança entre roles de runtime e administrativa
REVOKE moravoz_global_admin FROM moravoz_app;
REVOKE moravoz_migrator FROM moravoz_app;
REVOKE moravoz_migrator FROM moravoz_global_admin;
REVOKE moravoz_app FROM moravoz_global_admin;

-- Restringe criação de objetos no schema public pelo público geral
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- 2. Extensão criptográfica e schema estrutural de propriedade do moravoz_migrator
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS moravoz_core AUTHORIZATION moravoz_migrator;
ALTER SCHEMA moravoz_core OWNER TO moravoz_migrator;

-- 3. Funções auxiliares de contexto transacional (RLS) com search_path fixo e fail-closed

-- Retorna o identificador UUID do tenant configurado na transação atual.
-- Valida o formato UUID antes do cast para evitar SQLSTATE 22P02 em valores inválidos,
-- falhando de forma segura (fail-closed) retornando NULL.
CREATE OR REPLACE FUNCTION moravoz_core.current_tenant_id()
RETURNS UUID
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.current_tenant_id', true)
         ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    THEN pg_catalog.current_setting('app.current_tenant_id', true)::UUID
    ELSE NULL::UUID
  END;
$$;

-- Retorna o escopo de acesso da transação atual ('tenant', 'global_admin' ou 'none').
-- Qualquer valor ausente ou desconhecido retorna 'none' (fail-closed).
CREATE OR REPLACE FUNCTION moravoz_core.current_access_scope()
RETURNS TEXT
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
  SELECT CASE pg_catalog.current_setting('app.current_access_scope', true)
    WHEN 'tenant' THEN 'tenant'
    WHEN 'global_admin' THEN 'global_admin'
    ELSE 'none'
  END;
$$;

-- Autorização de escopo administrativo global no PostgreSQL:
-- EXIGE cumulativamente:
--   1. Identidade efetiva da role PostgreSQL dedicada (current_user = 'moravoz_global_admin');
--   2. Escopo transacional explícito ('global_admin').
-- Assim, moravoz_app JAMAIS consegue assumir global_admin via set_config() ou SET.
CREATE OR REPLACE FUNCTION moravoz_core.is_global_admin_scope()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
  SELECT
    current_user = 'moravoz_global_admin'
    AND moravoz_core.current_access_scope() = 'global_admin';
$$;

-- Predicado padrão obrigatório para futuras políticas de Row-Level Security (RLS)
-- em tabelas com coluna `tenant_id UUID NOT NULL` (com ENABLE + FORCE ROW LEVEL SECURITY):
--   USING (moravoz_core.can_access_tenant(tenant_id))
--   WITH CHECK (moravoz_core.can_access_tenant(tenant_id))
CREATE OR REPLACE FUNCTION moravoz_core.can_access_tenant(target_tenant_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, moravoz_core
AS $$
  SELECT
    moravoz_core.is_global_admin_scope()
    OR (
      moravoz_core.current_access_scope() = 'tenant'
      AND target_tenant_id IS NOT NULL
      AND target_tenant_id = moravoz_core.current_tenant_id()
    );
$$;

-- Propriedade explícita das funções atribuída ao moravoz_migrator (nunca às roles de runtime)
ALTER FUNCTION moravoz_core.current_tenant_id() OWNER TO moravoz_migrator;
ALTER FUNCTION moravoz_core.current_access_scope() OWNER TO moravoz_migrator;
ALTER FUNCTION moravoz_core.is_global_admin_scope() OWNER TO moravoz_migrator;
ALTER FUNCTION moravoz_core.can_access_tenant(UUID) OWNER TO moravoz_migrator;

-- 4. Privilégios mínimos (least privilege) no banco e no schema moravoz_core
DO $$
DECLARE
  target_db TEXT := pg_catalog.current_database();
BEGIN
  EXECUTE pg_catalog.format('REVOKE ALL ON DATABASE %I FROM PUBLIC', target_db);
  EXECUTE pg_catalog.format(
    'GRANT CONNECT, CREATE ON DATABASE %I TO moravoz_migrator',
    target_db
  );
  EXECUTE pg_catalog.format(
    'GRANT CONNECT ON DATABASE %I TO moravoz_app, moravoz_global_admin',
    target_db
  );
END;
$$;

REVOKE ALL ON SCHEMA moravoz_core FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA moravoz_core FROM PUBLIC;

GRANT USAGE ON SCHEMA moravoz_core TO moravoz_app, moravoz_global_admin;
GRANT EXECUTE ON FUNCTION moravoz_core.current_tenant_id() TO moravoz_app, moravoz_global_admin;
GRANT EXECUTE ON FUNCTION moravoz_core.current_access_scope() TO moravoz_app, moravoz_global_admin;
GRANT EXECUTE ON FUNCTION moravoz_core.is_global_admin_scope() TO moravoz_app, moravoz_global_admin;
GRANT EXECUTE ON FUNCTION moravoz_core.can_access_tenant(UUID) TO moravoz_app, moravoz_global_admin;
