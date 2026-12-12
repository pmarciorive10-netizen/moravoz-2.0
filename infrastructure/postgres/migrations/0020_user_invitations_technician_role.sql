-- ============================================================================
-- MoraVoz 2.0 — Migration 0020: Convite de técnico (alargar o CHECK de
-- papel de `user_invitations` para incluir `technician`)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0013_invitations_and_password_reset.sql`
--     (tabela `moravoz_core.user_invitations` com o CHECK inline de papel
--     `user_invitations_role_check`, que só aceita
--     org_admin/syndic/resident_owner/resident/dependent).
--
-- Modelo de produto (passo 4, decisão do Marcio, 11/12/2026): o dono
-- da plataforma regista os técnicos (para já ele próprio e o Lucas) na
-- página de técnicos do painel do proprietário e atribui-lhes os
-- imóveis. Um técnico com email novo entra pelo mesmo fluxo de convite
-- de primeiro acesso dos moradores (um convite, um email; aceitar
-- define a senha e desbloqueia todos os imóveis atribuídos). A 0013
-- foi escrita quando o técnico NÃO era convidável ("o pessoal
-- operacional é registado pelo dono noutro fluxo") — esse outro fluxo
-- é a página de técnicos, e o convite tem de aceitar o papel.
-- Ver `docs/architecture/admin-panel.md` (secção passo 4).
--
-- O que instala:
--   1. `user_invitations_role_check` — CHECK alargado para incluir
--      'technician'. O 'doorman' continua FORA: o porteiro não é
--      convidável (decisão de produto mantida).
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0019.
--   - NÃO cria dados nem altera dados existentes: os convites já
--     guardados continuam válidos (a nova lista contém a antiga).
--   - NÃO decide QUEM pode convidar um técnico: isso é regra da
--     aplicação (`OWNER_INVITABLE_ROLES` — só o dono global concede o
--     papel; org_admin/síndico/técnico não convidam técnicos). O
--     banco só passa a aceitar o papel no convite.
--   - NÃO toca no CHECK de unidade (`chk_user_invitations_resident_
--     requires_unit`): o técnico, tal como org_admin/síndico, não
--     tem unidade — `unit_id` NULL continua válido.
--   - NÃO toca em auth (JWT/WebRTC), notificações ou Firebase. O
--     CHECK de papel dos vínculos (`organization_memberships`, 0001)
--     já aceita 'technician' desde o início.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (DROP CONSTRAINT IF EXISTS + ADD CONSTRAINT).
--   - A tabela já tem RLS (ENABLE + FORCE) da 0013; nenhuma política
--     nova é precisa.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0020 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Alargar o CHECK de papel dos convites para incluir 'technician'
-- ============================================================================
ALTER TABLE moravoz_core.user_invitations
  DROP CONSTRAINT IF EXISTS user_invitations_role_check;

ALTER TABLE moravoz_core.user_invitations
  ADD CONSTRAINT user_invitations_role_check CHECK (
    role IN (
      'org_admin',
      'syndic',
      'technician',
      'resident_owner',
      'resident',
      'dependent'
    )
  );

COMMENT ON COLUMN moravoz_core.user_invitations.role IS
  'Papel que o convite concede no imóvel: org_admin, syndic, technician (só o dono global convida técnicos — regra da aplicação, passo 4), resident_owner, resident, dependent. Doorman NÃO é convidável.';

-- ============================================================================
-- 2. Verificação estrutural (fail-fast: sem ela, COMMIT não acontece)
-- ============================================================================
DO $$
DECLARE
  role_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO role_def
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.user_invitations'::regclass
     AND conname = 'user_invitations_role_check';
  IF role_def IS NULL THEN
    RAISE EXCEPTION 'Migration 0020: falta o CHECK user_invitations_role_check em moravoz_core.user_invitations.';
  END IF;
  IF role_def NOT LIKE '%''technician''%' THEN
    RAISE EXCEPTION 'Migration 0020: CHECK de papel sem ''technician'' (def: %).', role_def;
  END IF;
  IF role_def LIKE '%''doorman''%' THEN
    RAISE EXCEPTION 'Migration 0020: CHECK de papel passou a aceitar ''doorman'', que não é convidável (def: %).', role_def;
  END IF;
END;
$$;

COMMIT;
