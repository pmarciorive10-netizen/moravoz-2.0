-- ============================================================================
-- MoraVoz 2.0 — Migration 0016: Dispositivos de portão via Tuya Cloud
-- (Intelbras EWS 222)
-- ============================================================================
-- Executada EXCLUSIVAMENTE pela role `moravoz_migrator` (NOSUPERUSER, NOBYPASSRLS).
-- Pré-requisitos:
--   - `infrastructure/postgres/migrations/0001_initial_core_domain.sql`
--     (tabela `moravoz_core.gate_devices`).
--
-- Modelo de produto (decisão do Marcio, 08/12/2026): o portão pode ser
-- acionado por um Intelbras EWS 222 (minicontrolador smart Wi-Fi de 2
-- canais, plataforma Tuya, app Izy/Mibo Smart) em vez do módulo ESP32
-- com MQTT. O EWS 222 NÃO fala MQTT nem roda o nosso firmware: o
-- backend comanda-o pela Tuya Cloud API (IoT Platform). Ver
-- `docs/architecture/gate-tuya.md`.
--
-- O que instala:
--   1. `gate_devices.provider` — `'mqtt'` (omissão, comportamento
--      atual, ESP32) ou `'tuya'` (EWS 222 via Tuya Cloud).
--   2. `gate_devices.tuya_device_id` — o device id da Tuya (o que o
--      projeto cloud mostra em Devices > All Devices).
--   3. `gate_devices.tuya_switch_code` — o código do canal no
--      protocolo Tuya (`switch_1` ou `switch_2` no EWS 222).
--   4. `gate_devices.device_type` passa a aceitar `'tuya_switch'`
--      (o CHECK da 0001 só aceitava hardware ESP32/controlador de
--      acesso).
--   5. CHECK de coerência: um dispositivo `tuya` tem SEMPRE
--      `tuya_device_id` + `tuya_switch_code`; um dispositivo `mqtt`
--      NUNCA tem campos Tuya.
--
-- O que NÃO faz (por desenho):
--   - NÃO altera as migrations 0001–0015.
--   - NÃO cria dados: nenhum dispositivo é semeado.
--   - NÃO toca em auth/Firebase/WebRTC/fluxo de chamadas nem no
--     caminho MQTT existente (o `provider = 'mqtt'` é a omissão e o
--     comportamento antigo fica intacto).
--   - NÃO guarda segredos: as credenciais Tuya (Access ID/Secret)
--     vivem SÓ nas env vars do backend (`TUYA_ACCESS_ID`,
--     `TUYA_ACCESS_SECRET`), nunca no banco nem no repo.
--
-- Garantias estruturais (mesmo padrão das migrations anteriores):
--   - Execução idempotente (`IF NOT EXISTS` / `DROP ... IF EXISTS`).
--   - A tabela já tem RLS (ENABLE + FORCE) da 0001; nenhuma política
--     nova é precisa — as colunas novas herdam as políticas existentes.
-- ============================================================================

BEGIN;

-- 0. Garante execução exclusiva pela role dedicada moravoz_migrator
DO $$
BEGIN
  IF current_user <> 'moravoz_migrator' THEN
    RAISE EXCEPTION
      'Migration 0016 deve ser executada exclusivamente pela role "moravoz_migrator" (usuário atual: "%").',
      current_user;
  END IF;
END;
$$;

-- ============================================================================
-- 1. Colunas do provedor Tuya em gate_devices
-- ============================================================================

ALTER TABLE moravoz_core.gate_devices
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'mqtt'
    CHECK (provider IN ('mqtt', 'tuya')),
  ADD COLUMN IF NOT EXISTS tuya_device_id TEXT NULL
    CHECK (
      tuya_device_id IS NULL
      OR tuya_device_id ~ '^[A-Za-z0-9]{6,64}$'
    ),
  ADD COLUMN IF NOT EXISTS tuya_switch_code TEXT NULL
    CHECK (
      tuya_switch_code IS NULL
      OR tuya_switch_code ~ '^switch_[1-9][0-9]?$'
    );

-- Coerência provedor <-> campos Tuya (um dispositivo `tuya` tem sempre
-- device id + canal; um dispositivo `mqtt` nunca tem campos Tuya).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'moravoz_core.gate_devices'::regclass
       AND conname = 'chk_gate_devices_tuya_fields'
  ) THEN
    ALTER TABLE moravoz_core.gate_devices
      ADD CONSTRAINT chk_gate_devices_tuya_fields CHECK (
        (provider = 'tuya'
          AND tuya_device_id IS NOT NULL
          AND tuya_switch_code IS NOT NULL)
        OR
        (provider = 'mqtt'
          AND tuya_device_id IS NULL
          AND tuya_switch_code IS NULL)
      );
  END IF;
END;
$$;

-- ============================================================================
-- 2. device_type passa a aceitar 'tuya_switch'
-- ============================================================================
-- O CHECK inline da 0001 chama-se `gate_devices_device_type_check`
-- (nome automático do PostgreSQL). Substitui-se pelo mesmo CHECK com o
-- valor novo; os valores antigos ficam todos válidos.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'moravoz_core.gate_devices'::regclass
       AND conname = 'gate_devices_device_type_check'
  ) THEN
    ALTER TABLE moravoz_core.gate_devices
      DROP CONSTRAINT gate_devices_device_type_check;
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'moravoz_core.gate_devices'::regclass
       AND conname = 'gate_devices_device_type_check'
  ) THEN
    ALTER TABLE moravoz_core.gate_devices
      ADD CONSTRAINT gate_devices_device_type_check CHECK (
        device_type IN (
          'esp32_relay',
          'esp32_intercom_bridge',
          'access_controller',
          'tuya_switch'
        )
      );
  END IF;
END;
$$;

-- ============================================================================
-- 3. Verificação final (falha a migration se algo não ficou instalado)
-- ============================================================================

DO $$
DECLARE
  missing_cols INTEGER;
BEGIN
  SELECT count(*) INTO missing_cols
    FROM (VALUES ('provider'), ('tuya_device_id'), ('tuya_switch_code')) AS expected(col)
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'moravoz_core'
        AND table_name = 'gate_devices'
        AND column_name = expected.col
   );
  IF missing_cols <> 0 THEN
    RAISE EXCEPTION 'Migration 0016: faltam % coluna(s) em moravoz_core.gate_devices.', missing_cols;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'moravoz_core.gate_devices'::regclass
       AND conname = 'chk_gate_devices_tuya_fields'
  ) THEN
    RAISE EXCEPTION 'Migration 0016: o CHECK chk_gate_devices_tuya_fields não ficou criado.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'moravoz_core.gate_devices'::regclass
       AND conname = 'gate_devices_device_type_check'
       AND pg_get_constraintdef(oid) LIKE '%tuya_switch%'
  ) THEN
    RAISE EXCEPTION 'Migration 0016: o CHECK de device_type não inclui ''tuya_switch''.';
  END IF;
END;
$$;

COMMIT;
