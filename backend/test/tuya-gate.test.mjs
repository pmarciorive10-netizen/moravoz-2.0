import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';

import {
  EnvironmentValidationError,
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import {
  EMPTY_BODY_SHA256,
  TuyaClientService,
  buildStringToSign,
  computeTuyaSign,
  sha256Hex,
} from '../dist/core/gate/tuya-client.service.js';
import { TuyaGateCommandService } from '../dist/core/gate/tuya-gate-command.service.js';
import { GateService } from '../dist/core/gate/gate.service.js';
import {
  assertGateDeviceTuyaCoherence,
  validateCreateGateDeviceInput,
  validateUpdateGateDeviceInput,
} from '../dist/core/admin/admin.types.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TUYA_DEVICE_ID = 'ews222testdevice01';
const loggerStub = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Vetores conhecidos da assinatura Tuya, calculados à mão com
 * `node:crypto` (não com o código sob teste — senão o teste seria
 * circular): client_id `test-client-id`, `t = 1700000000000`,
 * secret `test-secret`.
 */
const TOKEN_STRING_TO_SIGN = `GET\n${EMPTY_BODY_SHA256}\n\n/v1.0/token?grant_type=1`;
const TOKEN_SIGN = 'F8A2B6F13C3BC12203638C60201C31899206C6E94F3F1A7BD79142B651A78227';
const COMMAND_BODY = JSON.stringify({
  commands: [{ code: 'switch_1', value: true }],
});
const COMMAND_STRING_TO_SIGN = `POST\n00c2368c059275b6f529e038fc079d641a933173858053bf72070d768d072f0e\n\n/v1.0/iot-03/devices/abc123/commands`;
const COMMAND_SIGN = '73E9506538A3C6B14C43252E76088D4DD8BC9E15A8133DFDCC9B61A76D2CE132';

// ===========================================================================
// Assinatura (funções puras)
// ===========================================================================

test('tuya: sha256Hex do corpo vazio é a constante do padrão', () => {
  assert.equal(sha256Hex(''), EMPTY_BODY_SHA256);
  assert.equal(
    EMPTY_BODY_SHA256,
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('tuya: buildStringToSign (token e comando)', () => {
  assert.equal(
    buildStringToSign('GET', '/v1.0/token?grant_type=1', ''),
    TOKEN_STRING_TO_SIGN,
  );
  assert.equal(
    buildStringToSign(
      'POST',
      '/v1.0/iot-03/devices/abc123/commands',
      COMMAND_BODY,
    ),
    COMMAND_STRING_TO_SIGN,
  );
});

test('tuya: computeTuyaSign (token sem access_token; negócio com access_token)', () => {
  assert.equal(
    computeTuyaSign({
      clientId: 'test-client-id',
      t: '1700000000000',
      nonce: '',
      stringToSign: TOKEN_STRING_TO_SIGN,
      secret: 'test-secret',
    }),
    TOKEN_SIGN,
  );
  assert.equal(
    computeTuyaSign({
      clientId: 'test-client-id',
      accessToken: 'tok-abc',
      t: '1700000000000',
      nonce: 'nonce-1',
      stringToSign: COMMAND_STRING_TO_SIGN,
      secret: 'test-secret',
    }),
    COMMAND_SIGN,
  );
});

// ===========================================================================
// Validação de env vars (TUYA_*)
// ===========================================================================

function baseEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '5432',
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'x'.repeat(16),
    DATABASE_SSL_MODE: 'disable',
    ...overrides,
  };
}

test('validateBackendEnv: sem TUYA_* a integração fica desativada (fail-safe)', () => {
  const config = validateBackendEnv(baseEnv());
  assert.equal(config.tuya.enabled, false);
  assert.equal(config.tuya.accessId, null);
  assert.equal(config.tuya.accessSecret, null);
  assert.equal(config.tuya.endpoint, 'https://openapi.tuyaus.com');
  assert.equal(config.tuya.requestTimeoutMs, 5000);
});

test('validateBackendEnv: TUYA_* em par ativa a integração', () => {
  const config = validateBackendEnv(
    baseEnv({
      TUYA_ACCESS_ID: 'testaccessid1',
      TUYA_ACCESS_SECRET: 'testsecret',
    }),
  );
  assert.equal(config.tuya.enabled, true);
  assert.equal(config.tuya.accessId, 'testaccessid1');
});

test('validateBackendEnv: recusa Access ID sem Secret, endpoint http e host fora da Tuya', () => {
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({ TUYA_ACCESS_ID: 'testaccessid1' }),
      ),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({
          TUYA_ACCESS_ID: 'testaccessid1',
          TUYA_ACCESS_SECRET: 'testsecret',
          TUYA_ENDPOINT: 'http://openapi.tuyaus.com',
        }),
      ),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({
          TUYA_ACCESS_ID: 'testaccessid1',
          TUYA_ACCESS_SECRET: 'testsecret',
          TUYA_ENDPOINT: 'https://api.exemplo.com',
        }),
      ),
    EnvironmentValidationError,
  );
});

// ===========================================================================
// TuyaClientService com fetch falso
// ===========================================================================

function configStub(overrides = {}) {
  const config = validateBackendEnv(
    baseEnv({
      TUYA_ACCESS_ID: 'testaccessid1',
      TUYA_ACCESS_SECRET: 'testsecret',
      ...overrides,
    }),
  );
  return new AppConfigService(config);
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function tokenEnvelope(accessToken = 'tok-1') {
  return {
    success: true,
    code: 0,
    msg: null,
    t: 1700000000000,
    result: {
      access_token: accessToken,
      refresh_token: 'ref-1',
      // A API real devolve `expire_time` (não `expire`): foi este o
      // campo que partiu a integração ao vivo a 2026-12-08 — o token
      // vinha, mas isTokenResult rejeitava-o e o cliente devolvia
      // tuya_auth_failed. `expire` continua aceite como alternativa.
      expire_time: 7200,
      uid: 'uid-1',
    },
  };
}

test('TuyaClientService: token com expire_time (formato real da API) é aceite e guardado', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope('tok-real'));
    }
    return jsonResponse({ success: true, result: { online: true }, t: 1 });
  });
  const device = await client.getDevice(TUYA_DEVICE_ID);
  assert.equal(device.ok, true);
  assert.equal(device.data.online, true);
});

test('TuyaClientService: token com expire (formato antigo dos exemplos) continua aceite', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      const envelope = tokenEnvelope('tok-legacy');
      envelope.result = {
        access_token: 'tok-legacy',
        refresh_token: 'ref-1',
        expire: 7200,
        uid: 'uid-1',
      };
      return jsonResponse(envelope);
    }
    return jsonResponse({ success: true, result: { online: true }, t: 1 });
  });
  const device = await client.getDevice(TUYA_DEVICE_ID);
  assert.equal(device.ok, true);
  assert.equal(device.data.online, true);
});

test('TuyaClientService: sem credenciais não chama a rede (tuya_not_configured)', async () => {
  const config = validateBackendEnv(baseEnv());
  const client = new TuyaClientService(
    new AppConfigService(config),
    loggerStub,
  );
  let calls = 0;
  client.setFetchForTests(async () => {
    calls += 1;
    return jsonResponse({});
  });
  assert.equal(client.isEnabled(), false);
  const device = await client.getDevice(TUYA_DEVICE_ID);
  assert.equal(device.ok, false);
  assert.equal(device.reason, 'tuya_not_configured');
  const sent = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, 'tuya_not_configured');
  assert.equal(calls, 0);
});

test('TuyaClientService: token em cache (um só GET /v1.0/token para dois pedidos) e comando com cabeçalhos assinados', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  const seen = [];
  client.setFetchForTests(async (url, init) => {
    seen.push({ url, init });
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope());
    }
    if (url.includes('/commands')) {
      return jsonResponse({ success: true, result: true, t: 1 });
    }
    return jsonResponse({ success: true, result: { online: true }, t: 1 });
  });
  const first = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(first.ok, true);
  assert.equal(first.data.accepted, true);
  const device = await client.getDevice(TUYA_DEVICE_ID);
  assert.equal(device.ok, true);
  assert.equal(device.data.online, true);

  const tokenCalls = seen.filter((call) => call.url.includes('/v1.0/token'));
  assert.equal(tokenCalls.length, 1);
  const commandCall = seen.find((call) => call.url.includes('/commands'));
  assert.ok(commandCall);
  assert.equal(
    commandCall.url,
    `https://openapi.tuyaus.com/v1.0/iot-03/devices/${TUYA_DEVICE_ID}/commands`,
  );
  assert.equal(commandCall.init.method, 'POST');
  assert.equal(
    commandCall.init.body,
    JSON.stringify({ commands: [{ code: 'switch_1', value: true }] }),
  );
  const headers = commandCall.init.headers;
  assert.equal(headers.client_id, 'testaccessid1');
  assert.equal(headers.sign_method, 'HMAC-SHA256');
  assert.equal(headers.access_token, 'tok-1');
  assert.equal(headers.sign, headers.sign.toUpperCase());
  assert.equal(headers.sign.length, 64);
  assert.equal(typeof headers.t, 'string');
  assert.equal(headers.t.length, 13);
});

test('TuyaClientService: token expirado (1010) renova e repete UMA vez', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  let tokenCalls = 0;
  let commandCalls = 0;
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      tokenCalls += 1;
      return jsonResponse(tokenEnvelope(`tok-${tokenCalls}`));
    }
    commandCalls += 1;
    if (commandCalls === 1) {
      return jsonResponse({ success: false, code: 1010, msg: 'token is expired' });
    }
    return jsonResponse({ success: true, result: true, t: 1 });
  });
  const sent = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(sent.ok, true);
  assert.equal(sent.data.accepted, true);
  assert.equal(commandCalls, 2);
  assert.equal(tokenCalls, 2);
});

test('TuyaClientService: IoT Core expirado (28841002) devolve tuya_service_expired', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope());
    }
    return jsonResponse({
      success: false,
      code: 28841002,
      msg: 'IoT Core service subscription has expired',
    });
  });
  const sent = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(sent.ok, false);
  assert.equal(sent.reason, 'tuya_service_expired');
});

test('TuyaClientService: falha de rede e resposta inválida devolvem tuya_request_failed sem lançar', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope());
    }
    throw new Error('socket hang up');
  });
  const network = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(network.ok, false);
  assert.equal(network.reason, 'tuya_request_failed');

  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope());
    }
    return { ok: true, status: 200, json: async () => 'não-json' };
  });
  client.clearTokenForTests();
  const invalid = await client.sendCommand(TUYA_DEVICE_ID, 'switch_1', true);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'tuya_request_failed');
});

test('TuyaClientService: getDeviceStatus lê os pontos do dispositivo', async () => {
  const client = new TuyaClientService(configStub(), loggerStub);
  client.setFetchForTests(async (url) => {
    if (url.includes('/v1.0/token')) {
      return jsonResponse(tokenEnvelope());
    }
    return jsonResponse({
      success: true,
      result: [
        { code: 'switch_1', value: false },
        { code: 'switch_2', value: true },
      ],
      t: 1,
    });
  });
  const status = await client.getDeviceStatus(TUYA_DEVICE_ID);
  assert.equal(status.ok, true);
  assert.deepEqual(status.data, [
    { code: 'switch_1', value: false },
    { code: 'switch_2', value: true },
  ]);
});

// ===========================================================================
// TuyaGateCommandService (pulso) com cliente falso
// ===========================================================================

function fakeTuyaClient(behavior) {
  return {
    isEnabled: () => behavior.enabled !== false,
    getDevice: async () => behavior.device ?? { ok: true, data: { online: true } },
    getDeviceStatus: async () =>
      behavior.status ?? {
        ok: true,
        data: [{ code: 'switch_1', value: false }],
      },
    sendCommand: async (deviceId, code, value) => {
      behavior.sent.push({ deviceId, code, value });
      if (behavior.failOn === value) {
        return { ok: false, reason: 'tuya_request_failed' };
      }
      if (behavior.accept === false) {
        return { ok: true, data: { accepted: false } };
      }
      return { ok: true, data: { accepted: true } };
    },
  };
}

function pulseService(behavior) {
  const service = new TuyaGateCommandService(
    fakeTuyaClient(behavior),
    loggerStub,
  );
  const sleeps = [];
  service.setSleepForTests(async (ms) => {
    sleeps.push(ms);
  });
  return { service, sleeps };
}

test('TuyaGateCommandService: pulso liga, espera, desliga e confirma o canal desligado', async () => {
  const behavior = { sent: [] };
  const { service, sleeps } = pulseService(behavior);
  const result = await service.pulseGateCommand({
    deviceId: TUYA_DEVICE_ID,
    switchCode: 'switch_1',
    pulseDurationMs: 1000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'dispatched');
  assert.equal(result.deviceOnline, true);
  assert.equal(result.switchOffAfterPulse, true);
  assert.deepEqual(behavior.sent, [
    { deviceId: TUYA_DEVICE_ID, code: 'switch_1', value: true },
    { deviceId: TUYA_DEVICE_ID, code: 'switch_1', value: false },
  ]);
  assert.deepEqual(sleeps, [1000]);
});

test('TuyaGateCommandService: módulo offline não envia comando (tuya_device_offline)', async () => {
  const behavior = {
    sent: [],
    device: { ok: true, data: { online: false } },
  };
  const { service } = pulseService(behavior);
  const result = await service.pulseGateCommand({
    deviceId: TUYA_DEVICE_ID,
    switchCode: 'switch_1',
    pulseDurationMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'tuya_device_offline');
  assert.equal(result.deviceOnline, false);
  assert.deepEqual(behavior.sent, []);
});

test('TuyaGateCommandService: sem credenciais não envia nada (tuya_not_configured)', async () => {
  const behavior = { sent: [], enabled: false };
  const { service } = pulseService(behavior);
  const result = await service.pulseGateCommand({
    deviceId: TUYA_DEVICE_ID,
    switchCode: 'switch_2',
    pulseDurationMs: 1500,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'tuya_not_configured');
  assert.deepEqual(behavior.sent, []);
});

test('TuyaGateCommandService: falha no "ligar" não tenta desligar (pulse_failed)', async () => {
  const behavior = { sent: [], failOn: true };
  const { service } = pulseService(behavior);
  const result = await service.pulseGateCommand({
    deviceId: TUYA_DEVICE_ID,
    switchCode: 'switch_1',
    pulseDurationMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'tuya_request_failed');
  assert.deepEqual(behavior.sent, [
    { deviceId: TUYA_DEVICE_ID, code: 'switch_1', value: true },
  ]);
});

test('TuyaGateCommandService: falha no "desligar" é pulse_failed (relé pode ficar ligado)', async () => {
  const behavior = { sent: [], failOn: false };
  const { service, sleeps } = pulseService(behavior);
  const result = await service.pulseGateCommand({
    deviceId: TUYA_DEVICE_ID,
    switchCode: 'switch_1',
    pulseDurationMs: 1000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'tuya_request_failed');
  assert.equal(result.switchOffAfterPulse, null);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(behavior.sent.length, 2);
});

// ===========================================================================
// Validação do painel do dono (dispositivo Tuya)
// ===========================================================================

test('admin: criar módulo Tuya exige device id + canal coerente com o relé', () => {
  const created = validateCreateGateDeviceInput({
    name: 'Portão Tuya',
    hardwareUid: TUYA_DEVICE_ID,
    provider: 'tuya',
    tuyaDeviceId: TUYA_DEVICE_ID,
    tuyaSwitchCode: 'switch_1',
    activationType: 'dry_contact_pulse',
    relayChannel: 1,
    pulseDurationMs: 1000,
  });
  assert.equal(created.provider, 'tuya');
  assert.equal(created.deviceType, 'tuya_switch');
  assert.equal(created.tuyaDeviceId, TUYA_DEVICE_ID);
  assert.equal(created.tuyaSwitchCode, 'switch_1');

  assert.throws(
    () =>
      validateCreateGateDeviceInput({
        name: 'Portão Tuya',
        hardwareUid: TUYA_DEVICE_ID,
        provider: 'tuya',
        activationType: 'dry_contact_pulse',
      }),
    /device id/,
  );
  assert.throws(
    () =>
      validateCreateGateDeviceInput({
        name: 'Portão Tuya',
        hardwareUid: TUYA_DEVICE_ID,
        provider: 'tuya',
        tuyaDeviceId: TUYA_DEVICE_ID,
        tuyaSwitchCode: 'switch_2',
        activationType: 'dry_contact_pulse',
        relayChannel: 1,
      }),
    /corresponder ao canal do relé/,
  );
  assert.throws(
    () =>
      validateCreateGateDeviceInput({
        name: 'Portão MQTT',
        hardwareUid: 'esp32-abcdef',
        provider: 'mqtt',
        tuyaDeviceId: TUYA_DEVICE_ID,
        activationType: 'dry_contact_pulse',
      }),
    /só podem ser informados com o provedor "tuya"/,
  );
  assert.throws(
    () =>
      validateCreateGateDeviceInput({
        name: 'Portão Tuya',
        hardwareUid: TUYA_DEVICE_ID,
        provider: 'tuya',
        tuyaDeviceId: TUYA_DEVICE_ID,
        tuyaSwitchCode: 'switch_1',
        deviceType: 'esp32_relay',
        activationType: 'dry_contact_pulse',
      }),
    /tuya_switch/,
  );
});

test('admin: coerência Tuya na atualização (patch de provedor)', () => {
  const patch = validateUpdateGateDeviceInput({
    provider: 'tuya',
    tuyaDeviceId: TUYA_DEVICE_ID,
    tuyaSwitchCode: 'switch_2',
  });
  assert.equal(patch.provider, 'tuya');
  assert.equal(patch.tuyaSwitchCode, 'switch_2');
  assert.throws(
    () =>
      assertGateDeviceTuyaCoherence({
        provider: 'tuya',
        deviceType: 'tuya_switch',
        relayChannel: 1,
        tuyaDeviceId: TUYA_DEVICE_ID,
        tuyaSwitchCode: 'switch_2',
      }),
    /corresponder ao canal do relé/,
  );
});

// ===========================================================================
// GateService: POST /gate/open num dispositivo Tuya
// ===========================================================================

function fakeExecutor(handler) {
  return { query: async (text, params) => handler(text, params) };
}

function gateServiceWithTuya(deviceRow, tuyaPulse) {
  const audits = [];
  const seenMarks = [];
  const presenceNotes = [];
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1' }] };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            return { rows: [deviceRow] };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            audits.push({ text, params });
            return { rows: [] };
          }
          if (text.includes('mark-tuya-device-seen')) {
            seenMarks.push({ text, params });
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { tenantId: TENANT, userId: USER, role: 'resident', unitId: null },
      ),
  };
  const tuyaStub = {
    isEnabled: () => true,
    pulseGateCommand: async () => tuyaPulse,
  };
  const presenceStub = {
    getOnlineState: async () => null,
    noteObserved: (deviceId, online) => {
      presenceNotes.push({ deviceId, online });
    },
  };
  const service = new GateService({}, authStub, null, tuyaStub, presenceStub);
  return { service, audits, seenMarks, presenceNotes };
}

function tuyaDeviceRow(overrides = {}) {
  return {
    id: 'dev-tuya-1',
    device_code: 'portao-tuya',
    relay_channel: 1,
    pulse_duration_ms: 1000,
    mqtt_topic_prefix: `moravoz/${TENANT}/devices/portao-tuya`,
    provider: 'tuya',
    tuya_device_id: TUYA_DEVICE_ID,
    tuya_switch_code: 'switch_1',
    status: 'active',
    ...overrides,
  };
}

test('GateService.openGate Tuya: dispatched com provider tuya e deviceOnline, auditoria registada', async () => {
  const { service, audits, seenMarks, presenceNotes } = gateServiceWithTuya(
    tuyaDeviceRow(),
    {
      ok: true,
      reason: 'dispatched',
      deviceOnline: true,
      switchOffAfterPulse: true,
    },
  );
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'dispatched');
  assert.equal(result.result, 'dispatched');
  assert.equal(result.resultCode, null);
  assert.equal(result.provider, 'tuya');
  assert.equal(result.deviceOnline, true);
  assert.equal(result.deviceCode, 'portao-tuya');
  assert.match(result.message, /nuvem Tuya/);
  assert.match(result.message, /NÃO confirma/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].params[10], 'dispatched');
  assert.equal(audits[0].params[11], null);
  // Presença: comando aceite marca last_seen_at (equivalente Tuya do
  // ack) e alimenta o cache do cartão Portão.
  assert.equal(seenMarks.length, 1);
  assert.deepEqual(seenMarks[0].params, [TENANT, 'dev-tuya-1']);
  assert.deepEqual(presenceNotes, [
    { deviceId: TUYA_DEVICE_ID, online: true },
  ]);
});

test('GateService.openGate Tuya: device_offline + tuya_not_configured quando a integração não existe', async () => {
  const { service, audits } = gateServiceWithTuya(tuyaDeviceRow(), {
    ok: false,
    reason: 'tuya_not_configured',
    deviceOnline: null,
    switchOffAfterPulse: null,
  });
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(result.result, 'device_offline');
  assert.equal(result.resultCode, 'tuya_not_configured');
  assert.equal(result.provider, 'tuya');
  assert.equal(result.deviceOnline, null);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].params[10], 'device_offline');
  assert.equal(audits[0].params[11], 'tuya_not_configured');
});

test('GateService.openGate Tuya: módulo offline na nuvem responde device_offline + tuya_device_offline', async () => {
  const { service } = gateServiceWithTuya(tuyaDeviceRow(), {
    ok: false,
    reason: 'tuya_device_offline',
    deviceOnline: false,
    switchOffAfterPulse: null,
  });
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(result.resultCode, 'tuya_device_offline');
  assert.equal(result.deviceOnline, false);
});

test('GateService.openGate Tuya: sem device id configurado não chama a Tuya', async () => {
  const { service } = gateServiceWithTuya(
    tuyaDeviceRow({ tuya_device_id: null }),
    {
      ok: true,
      reason: 'dispatched',
      deviceOnline: true,
      switchOffAfterPulse: true,
    },
  );
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(result.resultCode, 'tuya_request_failed');
});

test('GateService.openGate Tuya: predefinido revogado no ponto QR cai para o módulo Tuya', async () => {
  // Regressão 2026-12-08: o ponto QR de teste apontava para um módulo
  // MQTT revogado; o botão da chamada ia sempre para ele (dispatched
  // sem hardware) enquanto o botão da home já usava o EWS 222.
  // Um predefinido revogado tem de ser ignorado e cair para o primeiro
  // dispositivo do condomínio.
  const audits = [];
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1' }] };
          }
          if (text.includes('FROM moravoz_core.call_sessions')) {
            return {
              rows: [
                {
                  qr_call_point_id: 'qr-1',
                  default_gate_device_id: 'dev-revoked',
                  status: 'answered',
                  answered_by_user_id: USER,
                },
              ],
            };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            // findDeviceById do predefinido revogado -> nada;
            // resolveFirstDevice -> o módulo Tuya.
            if (params && params[1] === 'dev-revoked') {
              return { rows: [] };
            }
            return { rows: [tuyaDeviceRow()] };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            audits.push({ text, params });
            return { rows: [] };
          }
          if (text.includes('mark-tuya-device-seen')) {
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { tenantId: TENANT, userId: USER, role: 'resident', unitId: null },
      ),
  };
  const tuyaStub = {
    isEnabled: () => true,
    pulseGateCommand: async () => ({
      ok: true,
      reason: 'dispatched',
      deviceOnline: true,
      switchOffAfterPulse: true,
    }),
  };
  const service = new GateService({}, authStub, null, tuyaStub);
  const result = await service.openGate('jwt-de-teste', {
    callSessionId: 'call-1',
  });
  assert.equal(result.status, 'dispatched');
  assert.equal(result.result, 'dispatched');
  assert.equal(result.provider, 'tuya');
  assert.equal(result.deviceOnline, true);
  assert.equal(result.deviceCode, 'portao-tuya');
  assert.equal(result.callSessionId, 'call-1');
  assert.equal(audits.length, 1);
});
