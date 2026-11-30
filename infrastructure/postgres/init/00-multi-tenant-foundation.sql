-- ============================================================================
-- MoraVoz 2.0 — Fundação Estrutural Multiempresa (PostgreSQL 16)
-- Etapa 1: Preparação de extensões e helper de isolamento por sessão (RLS).
-- Nenhuma tabela de negócio ou dado fictício é criado nesta etapa.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS moravoz_core;

-- Retorna o identificador do tenant configurado na sessão atual do PostgreSQL.
-- Em etapas futuras, as políticas de Row-Level Security (RLS) utilizarão esta função
-- para garantir isolamento estrito entre empresas.
CREATE OR REPLACE FUNCTION moravoz_core.current_tenant_id()
RETURNS UUID
LANGUAGE SQL
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::UUID;
$$;
