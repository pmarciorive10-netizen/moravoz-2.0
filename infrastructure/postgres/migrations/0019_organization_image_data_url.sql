-- ============================================================================
-- MoraVoz 2.0 — Migration 0019: Imagens do imóvel embutidas (upload do
-- dispositivo) em `logo_url` / `entrance_photo_url`
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0010_admin_audit_log.sql`
--     (colunas `organizations.logo_url` e `organizations.entrance_photo_url`
--     com CHECK de comprimento 1..500).
--
-- Modelo de produto (pedido do Marcio, 10/12/2026): na página de editar
-- o imóvel, o logótipo e a fotografia da entrada só aceitavam "colar
-- URL" — o dono quer escolher a imagem nos ficheiros do telemóvel ou
-- do computador. O painel passa a comprimir a imagem no navegador e
-- a guardá-la na própria coluna como data URL
-- (`data:image/jpeg;base64,…` ou `data:image/png;base64,…`); uma
-- imagem comprimida para ~300 KB fica com ~400 000 caracteres em
-- base64, por isso o CHECK de 500 caracteres tem de alargar.
--
-- O que instala:
--   1. `organizations.logo_url` — CHECK alargado para 1..400 000
--      caracteres (URL http/https ou data URL de imagem).
--   2. `organizations.entrance_photo_url` — o mesmo.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0018.
--   - NÃO cria dados nem altera dados existentes: URLs curtas já
--     guardadas continuam válidas (o novo intervalo contém o antigo).
--   - NÃO toca em auth/Firebase/WebRTC/fluxo de chamadas, QR ou
--     convites. O backend valida o prefixo (http/https ou
--     data:image/jpeg|png|webp|gif) antes de chegar ao banco.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT).
--   - A tabela já tem RLS (ENABLE + FORCE) da 0001; nenhuma política
--     nova é precisa — as colunas herdam as políticas existentes.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0019 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Alargar o CHECK das imagens do imóvel para data URLs (até 400 000)
-- ============================================================================
ALTER TABLE moravoz_core.organizations
  DROP CONSTRAINT IF EXISTS organizations_logo_url_check,
  DROP CONSTRAINT IF EXISTS organizations_entrance_photo_url_check;

ALTER TABLE moravoz_core.organizations
  ADD CONSTRAINT organizations_logo_url_check CHECK (
    logo_url IS NULL
    OR pg_catalog.length(pg_catalog.btrim(logo_url)) BETWEEN 1 AND 400000
  ),
  ADD CONSTRAINT organizations_entrance_photo_url_check CHECK (
    entrance_photo_url IS NULL
    OR pg_catalog.length(pg_catalog.btrim(entrance_photo_url)) BETWEEN 1 AND 400000
  );

COMMENT ON COLUMN moravoz_core.organizations.logo_url IS
  'Logótipo do imóvel: URL (http/https) ou imagem embutida (data:image/jpeg|png|webp|gif;base64,…) carregada do dispositivo e comprimida no navegador (até ~300 KB). Aparece na página do visitante.';
COMMENT ON COLUMN moravoz_core.organizations.entrance_photo_url IS
  'Fotografia da entrada do imóvel: URL (http/https) ou imagem embutida (data:image/jpeg|png|webp|gif;base64,…) carregada do dispositivo e comprimida no navegador (até ~300 KB).';

-- ============================================================================
-- 2. Verificações estruturais (fail-fast: sem elas, COMMIT não acontece)
-- ============================================================================
DO $$
DECLARE
  logo_def text;
  photo_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO logo_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.organizations'::regclass
     AND conname = 'organizations_logo_url_check';
  SELECT pg_get_constraintdef(oid) INTO photo_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.organizations'::regclass
     AND conname = 'organizations_entrance_photo_url_check';
  IF logo_def IS NULL OR photo_def IS NULL THEN
    RAISE EXCEPTION 'Migration 0019: falta um dos CHECKs de imagem em moravoz_core.organizations.';
  END IF;
  IF logo_def NOT LIKE '%400000%' OR photo_def NOT LIKE '%400000%' THEN
    RAISE EXCEPTION 'Migration 0019: CHECKs de imagem sem o limite 400000 (logo: %, foto: %).', logo_def, photo_def;
  END IF;
END;
$$;

COMMIT;
