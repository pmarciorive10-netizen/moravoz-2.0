-- ============================================================================
-- MoraVoz 2.0 — Migration 0003: Extensão pg_session_jwt (Etapa 4.3)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/init/00-multi-tenant-foundation.sql`
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql` (preservada intacta)
--   - `infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql` (preservada intacta)
--
-- O que instala:
--   - Extensão `pg_session_jwt` (validada na versão 0.5.0 na branch de
--     testes `moravoz-auth-ed25519-test` em 04/12/2026), que expõe o schema
--     `auth` com `auth.init()`, `auth.jwt_session_init(token)`,
--     `auth.user_id()` e `auth.session()`.
--
-- O que NÃO faz (por desenho):
--   - NÃO guarda nenhuma chave no banco: a JWK pública Ed25519 é entregue
--     ao PostgreSQL no startup de cada conexão do pool da API
--     (`options: '-c pg_session_jwt.jwk=<JWK compacta>'`, ver
--     `backend/src/core/database/postgres-pool.service.ts`). Sem ela, a
--     extensão devolve `Missing runtime parameter: pg_session_jwt.jwk`.
--   - NÃO altera tabelas, políticas RLS nem papéis existentes.
--   - NÃO cria rota de emissão de token: a emissão continua server-side,
--     só após verificação de credencial (login, Etapa 4.3).
--
-- Nota Neon: no Neon, `CREATE EXTENSION` é permitido ao dono do banco.
-- Se a role `moravoz_migrator` não tiver esse privilégio no projeto,
-- executar esta migration uma única vez como dono do projeto e registar
-- o facto; não contornar com superusuário em produção.
-- ============================================================================

BEGIN;

-- Garante que a migration só seja executada pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0003 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

CREATE EXTENSION IF NOT EXISTS pg_session_jwt;

-- Verificação fail-fast: a extensão tem de estar registada após o CREATE.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_session_jwt'
  ) THEN
    RAISE EXCEPTION 'Extensão pg_session_jwt não ficou instalada após CREATE EXTENSION.';
  END IF;
END;
$$;

COMMIT;
