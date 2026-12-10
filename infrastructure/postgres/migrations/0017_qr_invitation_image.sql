-- ============================================================================
-- MoraVoz 2.0 — Migration 0017: Imagem do QR fixo guardada no convite
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0014_qr_fixo_e_indices.sql`
--     (tabela `moravoz_core.unit_invitations`, coluna
--     `is_fixed_qr_invitation`).
--
-- Modelo de produto (decisão do Marcio, 09/12/2026): o painel do dono
-- mostra o QR fixo do imóvel e oferece "Enviar por WhatsApp", mas o
-- token do convite só fica guardado como hash SHA-256 — depois de
-- recarregar a página, o painel já não consegue mostrar o QR atual
-- nem enviá-lo. A imagem do QR (PNG, gerada no navegador no momento
-- da geração) passa a ficar guardada no próprio convite fixo, para o
-- painel a mostrar e enviar quando o dono quiser, de qualquer
-- aparelho, sem gerar um QR novo.
--
-- Segurança: a imagem do QR codifica o mesmo token que fica impresso
-- na placa da entrada — é pública para quem passa no portão. Guardá-la
-- não alarga o acesso: a coluna herda o RLS da tabela (0001) e só o
-- dono a lê/escreve, pelos endpoints de admin. O token em claro
-- continua sem nunca ficar guardado nem em logs; só o hash fica na
-- base, como antes.
--
-- O que instala:
--   1. `unit_invitations.qr_image_data_url` — `data:image/png;base64,…`
--      da imagem do QR fixo, ou NULL quando ainda não foi guardada
--      (QRs gerados antes desta migration não têm imagem: o dono
--      gera um QR novo uma vez e a imagem fica guardada a partir daí).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0016.
--   - NÃO cria dados nem altera dados existentes: nenhum QR é
--     regenerado e nenhum token muda — a coluna nasce NULL.
--   - NÃO toca em auth/Firebase/WebRTC/fluxo de chamadas nem no
--     caminho de convites existente (o comportamento antigo fica
--     intacto quando não há imagem guardada).
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (`IF NOT EXISTS`).
--   - A tabela já tem RLS (ENABLE + FORCE) da 0001; nenhuma política
--     nova é precisa — a coluna nova herda as políticas existentes.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0017 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Imagem do QR fixo no convite
-- ============================================================================

ALTER TABLE moravoz_core.unit_invitations
  ADD COLUMN IF NOT EXISTS qr_image_data_url TEXT NULL
    CHECK (
      qr_image_data_url IS NULL
      OR qr_image_data_url LIKE 'data:image/png;base64,%'
    );

COMMENT ON COLUMN moravoz_core.unit_invitations.qr_image_data_url IS
  'Imagem do QR fixo (PNG em data URL) guardada na geração, para o painel do dono mostrar e enviar o QR atual sem gerar um novo. O token em claro continua sem ficar guardado — só o hash.';

-- ============================================================================
-- 2. Verificações estruturais (fail-fast: sem elas, COMMIT não acontece)
-- ============================================================================
DO $$
DECLARE
  missing_cols integer;
BEGIN
  SELECT COUNT(*) INTO missing_cols
    FROM (VALUES ('qr_image_data_url')) AS expected(col)
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'moravoz_core'
        AND table_name = 'unit_invitations'
        AND column_name = expected.col
   );
  IF missing_cols <> 0 THEN
    RAISE EXCEPTION 'Migration 0017: faltam % coluna(s) em moravoz_core.unit_invitations.', missing_cols;
  END IF;
END;
$$;

COMMIT;
