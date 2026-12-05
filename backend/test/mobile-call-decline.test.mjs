import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { HttpException, NotFoundException } from '@nestjs/common';

import { CallsGateway } from '../dist/core/calls/calls.gateway.js';
import { MobileCallsController } from '../dist/core/calls/mobile-calls.controller.js';

const CALL_ID = '3f8a2c1e-9b4d-4e6f-8a2c-1e9b4d4e6f8a';
const ROOM_ID = 'call-abcdefabcdefabcdefabcdef';
const TENANT = 'c996e1a7-1475-4eda-a8af-435059bacad9';

const ENDED = {
  callId: CALL_ID,
  roomId: ROOM_ID,
  tenantId: TENANT,
  status: 'canceled',
  endReason: 'rejected',
};

function fakeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

test('MobileCallsController.decline: recusa e devolve declined true', async () => {
  const seen = [];
  const fakeGateway = {
    declineCallAsResident: async (rawToken, callId) => {
      seen.push({ rawToken, callId });
      return ENDED;
    },
  };
  const controller = new MobileCallsController({}, fakeGateway);
  assert.deepEqual(
    await controller.decline({ authToken: 'jwt', headers: {} }, CALL_ID),
    { declined: true },
  );
  assert.deepEqual(seen, [{ rawToken: 'jwt', callId: CALL_ID }]);
});

test('MobileCallsController.decline: chamada já terminada devolve declined false (idempotente)', async () => {
  const fakeGateway = {
    declineCallAsResident: async () => null,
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
    declineCallAsResident: async () => ENDED,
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

test('CallsGateway.declineCallAsResident: encerra, limpa o toque e avisa visitante e condomínio', async () => {
  const emissions = [];
  const fakeServer = {
    to: (room) => ({
      emit: (event, payload) => {
        emissions.push({ room, event, payload });
      },
    }),
  };
  const fakeCallService = {
    endCallAsResident: async (rawToken, callId) => {
      assert.equal(rawToken, 'jwt');
      assert.equal(callId, CALL_ID);
      return ENDED;
    },
  };
  const gateway = new CallsGateway(
    fakeCallService,
    {},
    {},
    fakeLogger(),
  );
  gateway.server = fakeServer;
  // Toque a correr (como o notifyIncomingCall arma): tem de ser limpo.
  const timer = setTimeout(() => {}, 60_000);
  timer.unref?.();
  gateway.ringTimers.set(CALL_ID, timer);
  gateway.ringCallInfo.set(CALL_ID, { tenantId: TENANT, roomId: ROOM_ID });

  assert.deepEqual(
    await gateway.declineCallAsResident('jwt', CALL_ID),
    ENDED,
  );
  assert.equal(gateway.ringTimers.has(CALL_ID), false);
  assert.equal(gateway.ringCallInfo.has(CALL_ID), false);
  assert.deepEqual(emissions, [
    {
      room: `call:${ROOM_ID}`,
      event: 'call-ended',
      payload: { callId: CALL_ID, endReason: 'rejected' },
    },
    {
      room: `tenant:${TENANT}`,
      event: 'incoming-call-resolved',
      payload: { callId: CALL_ID, status: 'canceled' },
    },
  ]);
});

test('CallsGateway.declineCallAsResident: chamada já terminada devolve null sem emitir', async () => {
  const emissions = [];
  const fakeServer = {
    to: () => ({
      emit: (event, payload) => {
        emissions.push({ event, payload });
      },
    }),
  };
  const fakeCallService = {
    endCallAsResident: async () => null,
  };
  const gateway = new CallsGateway(
    fakeCallService,
    {},
    {},
    fakeLogger(),
  );
  gateway.server = fakeServer;
  assert.equal(await gateway.declineCallAsResident('jwt', CALL_ID), null);
  assert.deepEqual(emissions, []);
});
