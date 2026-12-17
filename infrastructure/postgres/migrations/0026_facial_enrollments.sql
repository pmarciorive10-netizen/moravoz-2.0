-- ============================================================================
-- MoraVoz — Migration 0026: MoraVoz Facial (cadastro facial + eventos)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos: migrations 0001–0025 (organizations/users/memberships da
-- 0001, gate_access_logs da 0002, trigger_source alargado nas 0011/0012).
--
-- Modelo (decisão do Marcio, 17/12/2026): terminal fixo na entrada
-- (tablet/celular com o app aberto, logado como morador designado)
-- reconhece o rosto de quem tem cadastro facial ativo no imóvel e
-- abre o portão pelo módulo já cadastrado da residência/condomínio/
-- casa de temporada. Visitante continua no QR + chamada; hóspede de
-- temporada pode ter cadastro facial só durante a estadia
-- (valid_from/valid_until, expira no checkout).
--
-- O que instala:
--   1. `moravoz_core.facial_enrollments` — um cadastro facial ativo
--      por (tenant, usuário). O template (embedding) NUNCA fica em
--      claro: só o ciphertext AES-256-GCM produzido pelo backend
--      (chave `MORAVOZ_FACIAL_TEMPLATE_KEY`, fora do banco). Sem
--      chave o backend recusa cadastrar/sincronizar (fail-closed).
--      Revogar apaga o ciphertext (status revoked + template NULL).
--      Consentimento registado (versão do termo + instante) é
--      obrigatório no cadastro — dado biométrico, LGPD.
--   2. `moravoz_core.facial_access_events` — registo append-only de
--      reconhecimentos/negações do terminal (sem imagem, sem
--      template; só resultado e score).
--   3. `gate_access_logs.trigger_source` passa a aceitar
--      `'facial_terminal'`: a abertura por reconhecimento facial
--      fica distinguível na auditoria do portão, com ator = pessoa
--      reconhecida (user + membership ativos exigidos pelo CHECK
--      de atribuição e pelo trigger de validação da 0002).
--
-- O que NÃO faz:
--   - NÃO altera as migrations 0001–0025 (só acrescenta tabelas e
--     alarga CHECKs existentes, como a 0011/0012 fizeram).
--   - NÃO cria dados: nenhum cadastro é semeado.
--   - NÃO guarda foto nem imagem em lado nenhum.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - ENABLE ROW LEVEL SECURITY + FORCE ROW LEVEL SECURITY, com
--     isolamento por tenant (`can_access_tenant`).
--   - Sem DELETE para `moravoz_app` (revogação é transição de
--     estado; eventos são append-only, sem UPDATE).
--   - Execução idempotente e sem dados fictícios.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0026 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. FACIAL_ENROLLMENTS (cadastro facial por imóvel + usuário)
-- ============================================================================
CREATE TABLE IF NOT EXISTS moravoz_core.facial_enrollments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  -- Ciphertext AES-256-GCM do template (formato do backend:
  -- `v1.<iv>.<tag>.<ciphertext>` em base64url). NULL só depois de
  -- revogado — o dado biométrico é apagado na revogação.
  template_ciphertext TEXT NULL CHECK (
    template_ciphertext IS NULL
    OR pg_catalog.length(template_ciphertext) BETWEEN 20 AND 65536
  ),
  -- Versão do modelo de embedding que gerou o template (o terminal
  -- só compara templates do mesmo modelo).
  model_version TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(model_version)) BETWEEN 1 AND 64
  ),
  -- Consentimento LGPD: versão do termo aceite + instante do aceite.
  consent_version TEXT NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(consent_version)) BETWEEN 1 AND 64
  ),
  consented_at TIMESTAMPTZ NOT NULL,
  -- Janela de validade (hóspede de temporada: só durante a estadia).
  -- NULL = sem limite naquele extremo (morador permanente).
  valid_from TIMESTAMPTZ NULL,
  valid_until TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'revoked')
  ),
  -- Quem cadastrou (a própria pessoa ou org_admin/syndic/
  -- resident_owner do imóvel — regra imposta pelo backend).
  created_by UUID NOT NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  revoked_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_facial_enrollments_tenant_id_id UNIQUE (tenant_id, id),
  CONSTRAINT chk_facial_enrollments_valid_window CHECK (
    valid_from IS NULL
    OR valid_until IS NULL
    OR valid_until > valid_from
  ),
  -- Ativo tem template e não foi revogado; revogado não guarda
  -- template nenhum (apagamento do dado biométrico na revogação).
  CONSTRAINT chk_facial_enrollments_status_template CHECK (
    (status = 'active' AND template_ciphertext IS NOT NULL AND revoked_at IS NULL)
    OR (status = 'revoked' AND template_ciphertext IS NULL AND revoked_at IS NOT NULL)
  )
);

-- Um único cadastro ATIVO por pessoa em cada imóvel (o recadastro
-- revoga o anterior e insere outro, na mesma transação).
CREATE UNIQUE INDEX IF NOT EXISTS uq_facial_enrollments_active_tenant_user
  ON moravoz_core.facial_enrollments (tenant_id, user_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_facial_enrollments_tenant_status_created
  ON moravoz_core.facial_enrollments (tenant_id, status, created_at DESC, id DESC);

DROP TRIGGER IF EXISTS trg_facial_enrollments_set_updated_at
  ON moravoz_core.facial_enrollments;
CREATE TRIGGER trg_facial_enrollments_set_updated_at
  BEFORE UPDATE ON moravoz_core.facial_enrollments
  FOR EACH ROW
  EXECUTE FUNCTION moravoz_core.set_updated_at();

ALTER TABLE moravoz_core.facial_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.facial_enrollments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS facial_enrollments_select_policy
  ON moravoz_core.facial_enrollments;
CREATE POLICY facial_enrollments_select_policy
  ON moravoz_core.facial_enrollments
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS facial_enrollments_insert_policy
  ON moravoz_core.facial_enrollments;
CREATE POLICY facial_enrollments_insert_policy
  ON moravoz_core.facial_enrollments
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS facial_enrollments_update_policy
  ON moravoz_core.facial_enrollments;
CREATE POLICY facial_enrollments_update_policy
  ON moravoz_core.facial_enrollments
  FOR UPDATE
  USING (moravoz_core.can_access_tenant(tenant_id))
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS facial_enrollments_delete_global_only_policy
  ON moravoz_core.facial_enrollments;
CREATE POLICY facial_enrollments_delete_global_only_policy
  ON moravoz_core.facial_enrollments
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 2. FACIAL_ACCESS_EVENTS (reconhecimentos/negações do terminal)
-- ============================================================================
-- Append-only: sem imagem, sem template — só quem (quando
-- reconhecido), o resultado e o score de similaridade.
CREATE TABLE IF NOT EXISTS moravoz_core.facial_access_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES moravoz_core.organizations (id) ON DELETE RESTRICT,
  user_id UUID NULL REFERENCES moravoz_core.users (id) ON DELETE RESTRICT,
  result TEXT NOT NULL CHECK (result IN ('recognized', 'denied')),
  score REAL NULL CHECK (score IS NULL OR (score >= -1 AND score <= 1)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uq_facial_access_events_tenant_id_id UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_facial_access_events_tenant_created_desc
  ON moravoz_core.facial_access_events (tenant_id, created_at DESC, id DESC);

ALTER TABLE moravoz_core.facial_access_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE moravoz_core.facial_access_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS facial_access_events_select_policy
  ON moravoz_core.facial_access_events;
CREATE POLICY facial_access_events_select_policy
  ON moravoz_core.facial_access_events
  FOR SELECT
  USING (moravoz_core.can_access_tenant(tenant_id));

DROP POLICY IF EXISTS facial_access_events_insert_policy
  ON moravoz_core.facial_access_events;
CREATE POLICY facial_access_events_insert_policy
  ON moravoz_core.facial_access_events
  FOR INSERT
  WITH CHECK (moravoz_core.can_access_tenant(tenant_id));

-- Sem política de UPDATE: evento registado não se edita.
DROP POLICY IF EXISTS facial_access_events_delete_global_only_policy
  ON moravoz_core.facial_access_events;
CREATE POLICY facial_access_events_delete_global_only_policy
  ON moravoz_core.facial_access_events
  FOR DELETE
  USING (moravoz_core.is_global_admin_scope());

-- ============================================================================
-- 3. GATE_ACCESS_LOGS — origem `facial_terminal`
-- ============================================================================
-- A abertura por reconhecimento facial entra na mesma auditoria
-- append-only do portão, distinguível das outras origens. O ator é
-- a pessoa RECONHECIDA (não o login do terminal): o CHECK de
-- atribuição passa a exigir user+membership para esta origem, e o
-- trigger da 0002 já exige membership ativo num `dispatched` —
-- sem papel específico (a autorização é o cadastro facial ativo +
-- reconhecimento, não o papel do login do terminal).
ALTER TABLE moravoz_core.gate_access_logs
  DROP CONSTRAINT IF EXISTS gate_access_logs_trigger_source_check;
ALTER TABLE moravoz_core.gate_access_logs
  ADD CONSTRAINT gate_access_logs_trigger_source_check CHECK (
    trigger_source IN (
      'resident_app',
      'web_admin',
      'call_session',
      'qr_assisted',
      'local_emergency',
      'system_test',
      'guest_access_code',
      'guest_link',
      'facial_terminal'
    )
  );

ALTER TABLE moravoz_core.gate_access_logs
  DROP CONSTRAINT IF EXISTS chk_gate_access_logs_source_attribution;
ALTER TABLE moravoz_core.gate_access_logs
  ADD CONSTRAINT chk_gate_access_logs_source_attribution CHECK (
    (
      trigger_source NOT IN (
        'resident_app', 'web_admin', 'call_session', 'facial_terminal'
      )
      OR (triggered_by_user_id IS NOT NULL AND triggered_by_membership_id IS NOT NULL)
    )
    AND (trigger_source <> 'call_session' OR call_session_id IS NOT NULL)
    AND (trigger_source <> 'qr_assisted' OR qr_call_point_id IS NOT NULL)
  );

COMMENT ON COLUMN moravoz_core.gate_access_logs.trigger_source IS
  'Origem do comando de abertura. guest_access_code: senha da estadia (hóspede anónimo). guest_link: link de convidado. facial_terminal: reconhecimento facial no terminal da entrada (ator = pessoa reconhecida).';

-- ============================================================================
-- 4. Privilégios nas tabelas novas
-- ============================================================================
REVOKE ALL ON TABLE
  moravoz_core.facial_enrollments,
  moravoz_core.facial_access_events
FROM PUBLIC, moravoz_app, moravoz_global_admin;

-- moravoz_app (pool comum multi-tenant): sem DELETE; eventos sem
-- UPDATE (append-only também por privilégio).
GRANT SELECT, INSERT, UPDATE ON TABLE moravoz_core.facial_enrollments
TO moravoz_app;
GRANT SELECT, INSERT ON TABLE moravoz_core.facial_access_events
TO moravoz_app;

-- moravoz_global_admin (pool dedicado do proprietário): gestão e
-- eventual limpeza/retenção futura.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE moravoz_core.facial_enrollments
TO moravoz_global_admin;
GRANT SELECT, INSERT, DELETE ON TABLE moravoz_core.facial_access_events
TO moravoz_global_admin;

-- ============================================================================
-- 5. Verificação fail-fast
-- ============================================================================
DO $$
DECLARE
  enrollments_ok BOOLEAN;
  events_ok BOOLEAN;
  rls_ok BOOLEAN;
  unique_active_ok BOOLEAN;
  trigger_source_ok BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'facial_enrollments'
      AND column_name IN (
        'id', 'tenant_id', 'user_id', 'template_ciphertext',
        'model_version', 'consent_version', 'consented_at',
        'valid_from', 'valid_until', 'status', 'created_by',
        'created_at', 'updated_at', 'revoked_at'
      )
    HAVING count(*) = 14
  ) INTO enrollments_ok;
  IF enrollments_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0026: moravoz_core.facial_enrollments não ficou criada com as 14 colunas.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'moravoz_core'
      AND table_name = 'facial_access_events'
      AND column_name IN (
        'id', 'tenant_id', 'user_id', 'result', 'score', 'created_at'
      )
    HAVING count(*) = 6
  ) INTO events_ok;
  IF events_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0026: moravoz_core.facial_access_events não ficou criada com as 6 colunas.';
  END IF;

  SELECT count(*) = 2
    INTO rls_ok
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'moravoz_core'
     AND c.relname IN ('facial_enrollments', 'facial_access_events')
     AND c.relrowsecurity AND c.relforcerowsecurity;
  IF rls_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0026: as tabelas faciais não ficaram com RLS forçado.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'moravoz_core'
      AND tablename = 'facial_enrollments'
      AND indexname = 'uq_facial_enrollments_active_tenant_user'
      AND indexdef LIKE '%WHERE%status%active%'
  ) INTO unique_active_ok;
  IF unique_active_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0026: falta o índice único parcial de cadastro ativo por tenant+usuário.';
  END IF;

  SELECT pg_get_constraintdef(oid) LIKE '%facial_terminal%'
    INTO trigger_source_ok
    FROM pg_constraint
   WHERE conrelid = 'moravoz_core.gate_access_logs'::regclass
     AND conname = 'gate_access_logs_trigger_source_check';
  IF trigger_source_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'Migration 0026: o CHECK de trigger_source não aceita facial_terminal.';
  END IF;

  IF has_table_privilege('moravoz_app',
       'moravoz_core.facial_enrollments', 'DELETE')
     OR has_table_privilege('moravoz_app',
       'moravoz_core.facial_access_events', 'UPDATE')
     OR has_table_privilege('moravoz_app',
       'moravoz_core.facial_access_events', 'DELETE') THEN
    RAISE EXCEPTION 'Migration 0026: moravoz_app tem privilégio a mais nas tabelas faciais.';
  END IF;
END;
$$;

COMMIT;
