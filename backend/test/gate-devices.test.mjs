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
      lastSeenAt: new Date(now - 60_000).toISOString(),
    },
    {
      id: 'dev-2',
      name: 'Portão da garagem',
      deviceCode: 'portao-garagem',
      provider: 'mqtt',
      status: 'active',
      online: false,
      lastSeenAt: new Date(now - 10 * 60_000).toISOString(),
    },
    {
      id: 'dev-3',
      name: 'Portão social',
      deviceCode: 'portao-social',
      provider: 'mqtt',
      status: 'provisioning',
      online: false,
      lastSeenAt: new Date(now).toISOString(),
    },
    {
      id: 'dev-4',
      name: 'Portão desativado',
      deviceCode: 'portao-desativado',
      provider: 'mqtt',
      status: 'disabled',
      online: false,
      lastSeenAt: null,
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
