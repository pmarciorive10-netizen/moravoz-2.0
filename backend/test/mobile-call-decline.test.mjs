import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { HttpException, NotFoundException } from '@nestjs/common';

import { CallsGateway } from '../dist/core/calls/calls.gateway.js';
import { MobileCallsController } from '../dist/core/calls/mobile-calls.controller.js';

const CALL_ID = '3f8a2c1e-9b4d-4e6f-8a2c-1e9b4d4e6f8a';
const ROOM_ID = 'call-abcdefabcdefabcdefabcdef';
const TENANT = 'c996e1a7-1475-4eda-a8af-435059bacad9';

const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const ENDED = {
  callId: CALL_ID,
  roomId: ROOM_ID,
  tenantId: TENANT,
  status: 'canceled',
  endReason: 'rejected',
  targetUnitId: UNIT,
  targetUserId: null,
};

const OUTCOME_ENDED = {
  ended: ENDED,
  stillRinging: false,
  candidateUserIds: [RESIDENT],
  tenantId: TENANT,
  roomId: ROOM_ID,
  targetUnitId: UNIT,
  targetUserId: null,
};

const OUTCOME_RESOLVED = {
  ended: null,
  stillRinging: false,
  candidateUserIds: [],
  tenantId: TENANT,
  roomId: ROOM_ID,
  targetUnitId: UNIT,
  targetUserId: null,
};

function fakeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

test('MobileCallsController.decline: recusa e devolve declined true', async () => {
  const seen = [];
  const fakeGateway = {
    declineCallAsResident: async (rawToken, callId) => {
      seen.push({ rawToken, callId });
      return OUTCOME_ENDED;
    },
  };
  const controller = new MobileCallsController({}, fakeGateway);
  assert.deepEqual(
    await controller.decline({ authToken: 'jwt', headers: {} }, CALL_ID),
    { declined: true },
  );
  assert.deepEqual(seen, [{ rawToken: 'jwt', callId: CALL_ID }]);
});

test('MobileCallsController.decline: chamada já resolvida devolve declined false (idempotente)', async () => {
  const fakeGateway = {
    declineCallAsResident: async () => OUTCOME_RESOLVED,
  };
  const controller = new MobileCallsController({}, fakeGateway);
  assert.deepEqual(
    await controller.decline({ authToken: 'jwt', headers: {} }, CALL_ID),
    { declined: false },
  );
});

test('MobileCallsController.decline: 401 sem token, 400 com callId inválido, 404 propaga', async () => {
  const fakeGateway = {
    declineCallAsResident: async () => {
      throw new NotFoundException('Chamada não encontrada.');
    },
  };
  const controller = new MobileCallsController({}, fakeGateway);

  await assert.rejects(
    () => controller.decline({ headers: {} }, CALL_ID),
    (error) => error instanceof HttpException && error.getStatus() === 401,
  );

  const okGateway = {
    declineCallAsResident: async () => OUTCOME_ENDED,
  };
  const okController = new MobileCallsController({}, okGateway);
  for (const badCallId of ['', 'x'.repeat(129)]) {
    await assert.rejects(
      () => okController.decline({ authToken: 'jwt', headers: {} }, badCallId),
      (error) => error instanceof HttpException && error.getStatus() === 400,
    );
  }

  await assert.rejects(
    () => controller.decline({ authToken: 'jwt', headers: {} }, CALL_ID),
    (error) => error instanceof HttpException && error.getStatus() === 404,
  );
});

test('CallsGateway.declineCallAsResident: encerra, limpa o toque e avisa visitante e quem tocava', async () => {
  const emissions = [];
  const fakeServer = {
    to: (room) => ({
      emit: (event, payload) => {
        emissions.push({ room, event, payload });
      },
    }),
  };
  const fakeCallService = {
    declineCall: async (rawToken, callId) => {
      assert.equal(rawToken, 'jwt');
      assert.equal(callId, CALL_ID);
      return OUTCOME_ENDED;
    },
  };
  const resolvedPushes = [];
  const fakePushService = {
    sendCallResolved: async (resolved) => {
      resolvedPushes.push(resolved);
    },
  };
  const gateway = new CallsGateway(
    fakeCallService,
    {},
    {},
    fakeLogger(),
    fakePushService,
  );
  gateway.server = fakeServer;
  // Toque a correr (como o notifyIncomingCall arma): tem de ser limpo.
  const timer = setTimeout(() => {}, 60_000);
  timer.unref?.();
  gateway.ringTimers.set(CALL_ID, timer);
  gateway.ringCallInfo.set(CALL_ID, {
    tenantId: TENANT,
    roomId: ROOM_ID,
    candidateUserIds: [RESIDENT],
    targetUnitId: UNIT,
    targetUserId: null,
  });

  assert.deepEqual(
    await gateway.declineCallAsResident('jwt', CALL_ID),
    OUTCOME_ENDED,
  );
  assert.equal(gateway.ringTimers.has(CALL_ID), false);
  assert.equal(gateway.ringCallInfo.has(CALL_ID), false);
  // Resolved só para a sala de quem estava a tocar (não para o
  // condomínio todo) + push que apaga a notificação.
  assert.deepEqual(emissions, [
    {
      room: [`user:${TENANT}:${RESIDENT}`],
      event: 'incoming-call-resolved',
      payload: { callId: CALL_ID, status: 'canceled' },
    },
    {
      room: `call:${ROOM_ID}`,
      event: 'call-ended',
      payload: { callId: CALL_ID, endReason: 'rejected' },
    },
  ]);
  assert.deepEqual(resolvedPushes, [
    {
      callId: CALL_ID,
      tenantId: TENANT,
      targetUnitId: UNIT,
      targetUserId: null,
      status: 'canceled',
      excludeUserId: null,
    },
  ]);
});

test('CallsGateway.declineCallAsResident: chamada já resolvida não emite nada', async () => {
  const emissions = [];
  const fakeServer = {
    to: () => ({
      emit: (event, payload) => {
        emissions.push({ event, payload });
      },
    }),
  };
  const fakeCallService = {
    declineCall: async () => OUTCOME_RESOLVED,
  };
  const gateway = new CallsGateway(
    fakeCallService,
    {},
    {},
    fakeLogger(),
    { sendCallResolved: async () => undefined },
  );
  gateway.server = fakeServer;
  assert.deepEqual(
    await gateway.declineCallAsResident('jwt', CALL_ID),
    OUTCOME_RESOLVED,
  );
  assert.deepEqual(emissions, []);
});
