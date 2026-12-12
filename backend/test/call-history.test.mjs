import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';

import { MobileCallsController } from '../dist/core/calls/mobile-calls.controller.js';
import { CallService } from '../dist/core/calls/call.service.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function fakeExecutor(handler) {
  return {
    query: async (text, params) => handler(text, params),
  };
}

function tenantAuthStub(handler, userId = USER) {
  return {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(handler),
        {
          tenantId: TENANT,
          userId,
          role: 'resident',
          unitId: UNIT,
        },
      ),
  };
}

test('CallService.listCallHistory: mapeia resultado, duração e ordem (só terminadas, só do morador)', async () => {
  const seenQueries = [];
  const rows = [
    {
      id: 'call-answered',
      visitor_display_name: 'Lucas',
      visitor_photo_data_url: 'data:image/jpeg;base64,/9j/foto-do-lucas',
      status: 'ended',
      end_reason: 'callee_hangup',
      ring_started_at: new Date('2026-12-05T16:00:00.000Z'),
      answered_at: new Date('2026-12-05T16:00:10.000Z'),
      ended_at: new Date('2026-12-05T16:02:15.000Z'),
      // 125 s de conversa (o banco calcula; o stub devolve o valor).
      duration_seconds: 125,
      target_user_id: null,
      unit_code: '101',
      unit_block: 'A',
    },
    {
      id: 'call-missed',
      visitor_display_name: 'Ana',
      visitor_photo_data_url: null,
      status: 'missed',
      end_reason: 'timeout',
      ring_started_at: new Date('2026-12-05T15:30:00.000Z'),
      answered_at: null,
      ended_at: new Date('2026-12-05T15:31:00.000Z'),
      duration_seconds: null,
      target_user_id: USER,
      unit_code: '101',
      unit_block: 'A',
    },
    {
      id: 'call-canceled',
      visitor_display_name: null,
      visitor_photo_data_url: null,
      status: 'canceled',
      end_reason: 'rejected',
      ring_started_at: '2026-12-05T15:00:00.000Z',
      answered_at: null,
      ended_at: '2026-12-05T15:00:20.000Z',
      duration_seconds: null,
      target_user_id: null,
      unit_code: '101',
      unit_block: null,
    },
  ];
  const authStub = tenantAuthStub(async (text, params) => {
    seenQueries.push({ text, params });
    if (text.includes('FROM moravoz_core.call_sessions')) {
      return { rows };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new CallService({}, authStub, {});
  const calls = await service.listCallHistory('jwt-de-teste', 50);

  assert.equal(seenQueries.length, 1);
  const { text, params } = seenQueries[0];
  // Escopo: tenant da sessão + morador (dirigida a ele OU atendida
  // por ele) + só estados terminais + mais recentes primeiro.
  assert.deepEqual(params, [TENANT, USER, 50]);
  assert.match(text, /c\.tenant_id = \$1/);
  assert.match(
    text,
    /\(c\.target_user_id = \$2 OR c\.answered_by_user_id = \$2\)/,
  );
  assert.match(text, /c\.status IN \('ended', 'canceled', 'missed'\)/);
  assert.match(text, /ORDER BY c\.ring_started_at DESC/);
  assert.match(text, /LIMIT \$3/);
  // A duração vem do banco (ended_at - answered_at); nunca é
  // inventada para chamadas não atendidas.
  assert.match(text, /EXTRACT\(EPOCH FROM \(c\.ended_at - c\.answered_at\)\)/);
  // A foto do visitante viaja no payload autenticado do histórico.
  assert.match(text, /c\.visitor_photo_data_url AS visitor_photo_data_url/);

  assert.deepEqual(calls, [
    {
      callId: 'call-answered',
      visitorName: 'Lucas',
      outcome: 'answered',
      endReason: 'callee_hangup',
      unitCode: '101',
      unitBlock: 'A',
      startedAt: '2026-12-05T16:00:00.000Z',
      durationSeconds: 125,
      visitorPhotoDataUrl: 'data:image/jpeg;base64,/9j/foto-do-lucas',
      rangUnit: true,
    },
    {
      callId: 'call-missed',
      visitorName: 'Ana',
      outcome: 'missed',
      endReason: 'timeout',
      unitCode: '101',
      unitBlock: 'A',
      startedAt: '2026-12-05T15:30:00.000Z',
      durationSeconds: null,
      visitorPhotoDataUrl: null,
      rangUnit: false,
    },
    {
      callId: 'call-canceled',
      visitorName: null,
      outcome: 'canceled',
      endReason: 'rejected',
      unitCode: '101',
      unitBlock: null,
      startedAt: '2026-12-05T15:00:00.000Z',
      durationSeconds: null,
      visitorPhotoDataUrl: null,
      rangUnit: true,
    },
  ]);
});

test('CallService.listCallHistory: o filtro por morador usa o userId da sessão (não o de outro morador)', async () => {
  const seenParams = [];
  const authStub = tenantAuthStub(async (text, params) => {
    if (text.includes('FROM moravoz_core.call_sessions')) {
      seenParams.push(params);
      return { rows: [] };
    }
    throw new Error(`SQL inesperado: ${text}`);
  }, OTHER_USER);
  const service = new CallService({}, authStub, {});
  assert.deepEqual(await service.listCallHistory('jwt-outro', 25), []);
  assert.deepEqual(seenParams, [[TENANT, OTHER_USER, 25]]);
});

test('CallService.listCallHistory: sem chamadas devolve lista vazia', async () => {
  const authStub = tenantAuthStub(async (text) => {
    if (text.includes('FROM moravoz_core.call_sessions')) {
      return { rows: [] };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new CallService({}, authStub, {});
  assert.deepEqual(await service.listCallHistory('jwt-de-teste', 50), []);
});

test('CallService.listCallHistory: token do dono é rejeitado (só sessão de tenant)', async () => {
  const authStub = {
    withNeonValidatedSession: async () => {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    },
  };
  const service = new CallService({}, authStub, {});
  await assert.rejects(
    () => service.listCallHistory('jwt-do-dono', 50),
    InvalidAuthTokenError,
  );
});

test('MobileCallsController.listHistory: sem token responde 401; com token delega e devolve { calls }', async () => {
  const expected = [
    {
      callId: 'call-1',
      visitorName: 'Lucas',
      outcome: 'answered',
      endReason: 'caller_hangup',
      unitCode: '101',
      unitBlock: 'A',
      startedAt: '2026-12-05T16:00:00.000Z',
      durationSeconds: 43,
    },
  ];
  const seen = [];
  const serviceStub = {
    listCallHistory: async (rawToken, limit) => {
      seen.push({ rawToken, limit });
      return expected;
    },
  };
  const controller = new MobileCallsController(serviceStub, {});

  await assert.rejects(
    () => controller.listHistory({ authToken: undefined }, undefined),
    (error) => error instanceof UnauthorizedException,
  );
  // Sem ?limit=, o limite por omissão é 50.
  assert.deepEqual(
    await controller.listHistory({ authToken: 'jwt-de-teste' }, undefined),
    { calls: expected },
  );
  assert.deepEqual(
    await controller.listHistory({ authToken: 'jwt-de-teste' }, '25'),
    { calls: expected },
  );
  assert.deepEqual(seen, [
    { rawToken: 'jwt-de-teste', limit: 50 },
    { rawToken: 'jwt-de-teste', limit: 25 },
  ]);
});

test('MobileCallsController.listHistory: limite inválido responde 400', async () => {
  const serviceStub = {
    listCallHistory: async () => {
      throw new Error('o serviço não devia ser chamado com limite inválido');
    },
  };
  const controller = new MobileCallsController(serviceStub, {});
  for (const bad of ['0', '-1', '101', 'abc', '1.5']) {
    await assert.rejects(
      () => controller.listHistory({ authToken: 'jwt-de-teste' }, bad),
      (error) => error instanceof BadRequestException,
    );
  }
});
