import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { UnauthorizedException } from '@nestjs/common';

import { GateController } from '../dist/core/gate/gate.controller.js';
import { GateService } from '../dist/core/gate/gate.service.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fakeExecutor(handler) {
  return {
    query: async (text, params) => handler(text, params),
  };
}

function tenantAuthStub(handler) {
  return {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(handler),
        {
          tenantId: TENANT,
          userId: USER,
          role: 'resident',
          unitId: UNIT,
        },
      ),
  };
}

test('GateService.listDevices: devolve os módulos do tenant com online calculado', async () => {
  const now = Date.now();
  const seenParams = [];
  const rows = [
    {
      id: 'dev-1',
      name: 'Portão principal',
      device_code: 'portao-principal',
      status: 'active',
      // Visto há 1 minuto: online.
      last_seen_at: new Date(now - 60_000),
    },
    {
      id: 'dev-2',
      name: 'Portão da garagem',
      device_code: 'portao-garagem',
      status: 'active',
      // Visto há 10 minutos: fora da janela de 5 minutos, offline.
      last_seen_at: new Date(now - 10 * 60_000).toISOString(),
    },
    {
      id: 'dev-3',
      name: 'Portão social',
      device_code: 'portao-social',
      status: 'provisioning',
      // Visto agora, mas ainda em provisioning: offline.
      last_seen_at: new Date(now).toISOString(),
    },
    {
      id: 'dev-4',
      name: 'Portão desativado',
      device_code: 'portao-desativado',
      status: 'disabled',
      // Nunca visto: offline.
      last_seen_at: null,
    },
  ];
  const authStub = tenantAuthStub(async (text, params) => {
    if (text.includes('FROM moravoz_core.gate_devices')) {
      seenParams.push(params);
      return { rows };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new GateService({}, authStub, {});
  const devices = await service.listDevices('jwt-de-teste');

  // A listagem é escopada ao tenant da sessão.
  assert.deepEqual(seenParams, [[TENANT]]);
  assert.deepEqual(devices, [
    {
      id: 'dev-1',
      name: 'Portão principal',
      deviceCode: 'portao-principal',
      provider: 'mqtt',
      status: 'active',
      online: true,
      onlineState: 'online',
      lastSeenAt: new Date(now - 60_000).toISOString(),
      tuyaSwitchCode: null,
      activationType: null,
      relayChannel: null,
      pulseDurationMs: null,
      wifiSsid: null,
    },
    {
      id: 'dev-2',
      name: 'Portão da garagem',
      deviceCode: 'portao-garagem',
      provider: 'mqtt',
      status: 'active',
      online: false,
      onlineState: 'offline',
      lastSeenAt: new Date(now - 10 * 60_000).toISOString(),
      tuyaSwitchCode: null,
      activationType: null,
      relayChannel: null,
      pulseDurationMs: null,
      wifiSsid: null,
    },
    {
      id: 'dev-3',
      name: 'Portão social',
      deviceCode: 'portao-social',
      provider: 'mqtt',
      status: 'provisioning',
      online: false,
      onlineState: 'offline',
      lastSeenAt: new Date(now).toISOString(),
      tuyaSwitchCode: null,
      activationType: null,
      relayChannel: null,
      pulseDurationMs: null,
      wifiSsid: null,
    },
    {
      id: 'dev-4',
      name: 'Portão desativado',
      deviceCode: 'portao-desativado',
      provider: 'mqtt',
      status: 'disabled',
      online: false,
      onlineState: 'offline',
      lastSeenAt: null,
      tuyaSwitchCode: null,
      activationType: null,
      relayChannel: null,
      pulseDurationMs: null,
      wifiSsid: null,
    },
  ]);
});

test('GateService.listDevices: condomínio sem módulos devolve lista vazia', async () => {
  const authStub = tenantAuthStub(async (text) => {
    if (text.includes('FROM moravoz_core.gate_devices')) {
      return { rows: [] };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new GateService({}, authStub, {});
  assert.deepEqual(await service.listDevices('jwt-de-teste'), []);
});

test('GateService.listDevices: token do dono é rejeitado (só sessão de tenant)', async () => {
  const authStub = {
    withNeonValidatedSession: async () => {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    },
  };
  const service = new GateService({}, authStub, {});
  await assert.rejects(
    () => service.listDevices('jwt-do-dono'),
    InvalidAuthTokenError,
  );
});

test('GateController.listDevices: sem token responde 401; com token delega ao serviço', async () => {
  const expected = [
    {
      id: 'dev-1',
      name: 'Portão principal',
      deviceCode: 'portao-principal',
      status: 'active',
      online: true,
      lastSeenAt: new Date().toISOString(),
    },
  ];
  const seenTokens = [];
  const serviceStub = {
    listDevices: async (rawToken) => {
      seenTokens.push(rawToken);
      return expected;
    },
  };
  const controller = new GateController(serviceStub);

  await assert.rejects(
    () => controller.listDevices({ authToken: undefined }),
    (error) => error instanceof UnauthorizedException,
  );
  assert.deepEqual(await controller.listDevices({ authToken: 'jwt-de-teste' }), expected);
  assert.deepEqual(seenTokens, ['jwt-de-teste']);
});

// ===========================================================================
// GateService.listDevices: presença Tuya (o cartão Portão mostrava sempre
// Offline para o EWS 222 porque last_seen_at só é atualizado pelo ack MQTT)
// ===========================================================================

function tuyaListService(rows, presenceOnline) {
  const seenMarks = [];
  const presenceCalls = [];
  const authStub = tenantAuthStub(async (text, params) => {
    if (text.includes('mark-tuya-device-seen')) {
      seenMarks.push({ text, params });
      return { rows: [] };
    }
    if (text.includes('FROM moravoz_core.gate_devices')) {
      return { rows };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const presenceStub = {
    getOnlineState: async (deviceId) => {
      presenceCalls.push(deviceId);
      return presenceOnline;
    },
    noteObserved: () => {},
  };
  const service = new GateService({}, authStub, {}, {}, presenceStub);
  return { service, seenMarks, presenceCalls };
}

function tuyaRow(overrides = {}) {
  return {
    id: 'dev-tuya-1',
    name: 'Portão Casa LL',
    device_code: 'portao-casa-ll',
    provider: 'tuya',
    tuya_device_id: 'ews222testdevice01',
    status: 'active',
    // Nunca visto: sem ack MQTT, last_seen_at fica null para sempre.
    last_seen_at: null,
    ...overrides,
  };
}

test('listDevices Tuya: nuvem diz online -> Online mesmo sem last_seen_at, e regista last_seen_at', async () => {
  const { service, seenMarks, presenceCalls } = tuyaListService(
    [tuyaRow()],
    true,
  );
  const devices = await service.listDevices('jwt-de-teste');
  assert.equal(devices.length, 1);
  assert.equal(devices[0].provider, 'tuya');
  assert.equal(devices[0].online, true);
  assert.equal(devices[0].onlineState, 'online');
  assert.deepEqual(presenceCalls, ['ews222testdevice01']);
  // Write-through para os painéis web (que leem last_seen_at).
  assert.equal(seenMarks.length, 1);
  assert.deepEqual(seenMarks[0].params, [TENANT, 'dev-tuya-1']);
  assert.notEqual(devices[0].lastSeenAt, null);
});

test('listDevices Tuya: nuvem diz offline -> Offline de verdade, sem marcar last_seen_at', async () => {
  const { service, seenMarks } = tuyaListService([tuyaRow()], false);
  const devices = await service.listDevices('jwt-de-teste');
  assert.equal(devices[0].online, false);
  assert.equal(devices[0].onlineState, 'offline');
  assert.equal(seenMarks.length, 0);
});

test('listDevices Tuya: nuvem não responde -> unknown (Sem sinal), nunca falso Offline', async () => {
  const { service, seenMarks } = tuyaListService([tuyaRow()], null);
  const devices = await service.listDevices('jwt-de-teste');
  assert.equal(devices[0].online, false);
  assert.equal(devices[0].onlineState, 'unknown');
  assert.equal(seenMarks.length, 0);
});

test('listDevices Tuya: nuvem não responde mas comando recente provou vida -> Online', async () => {
  const recent = new Date(Date.now() - 60_000).toISOString();
  const { service } = tuyaListService(
    [tuyaRow({ last_seen_at: recent })],
    null,
  );
  const devices = await service.listDevices('jwt-de-teste');
  assert.equal(devices[0].online, true);
  assert.equal(devices[0].onlineState, 'online');
});

test('listDevices Tuya: módulo não ativo não consulta a nuvem', async () => {
  const { service, presenceCalls } = tuyaListService(
    [tuyaRow({ status: 'disabled' })],
    true,
  );
  const devices = await service.listDevices('jwt-de-teste');
  assert.equal(devices[0].onlineState, 'offline');
  assert.deepEqual(presenceCalls, []);
});
