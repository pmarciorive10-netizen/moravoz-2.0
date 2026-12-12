// Passo 5 — chamada para a unidade: toca em todos os moradores da
// unidade que podem atender (resident_owner/resident ativos), quem
// atender primeiro fica com ela e os outros param de tocar.
// Dependentes, moradores de outras unidades e gestão não tocam nem
// atendem. Recusar com vários a tocar só pára o toque de quem
// recusou; a chamada só termina recusada quando todos recusaram.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';

import { CallService } from '../dist/core/calls/call.service.js';
import { CallsGateway } from '../dist/core/calls/calls.gateway.js';
import { GuestService } from '../dist/core/guest/guest.service.js';
import { PushService } from '../dist/core/push/push.service.js';
import {
  buildCallResolvedData,
  CALL_RESOLVED_MESSAGE_TYPE,
} from '../dist/core/push/firebase-messaging.service.js';

const TENANT = 'c996e1a7-1475-4eda-a8af-435059bacad9';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_UNIT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RESIDENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RESIDENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CALL_ID = '3f8a2c1e-9b4d-4e6f-8a2c-1e9b4d4e6f8a';
const ROOM_ID = 'call-abcdefabcdefabcdefabcdef';

function fakeExecutor(handler) {
  return { query: async (text, params) => handler(text, params) };
}

const INVITATION = {
  invitationId: 'inv-1',
  tenantId: TENANT,
  unitId: UNIT,
  organizationName: 'Residência Teste',
  unitCode: 'UNICA',
};

function guestStubWithCandidates(candidates) {
  return {
    resolveInvitationUnit: async () => ({ ...INVITATION }),
    listRingCandidateUserIds: async (tenantId, unitId) => {
      assert.equal(tenantId, TENANT);
      assert.equal(unitId, UNIT);
      return candidates;
    },
    isUnitResident: async () => true,
  };
}

function createCallDb(seenInserts) {
  return {
    withGuestPublicOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.qr_call_points')) {
            return { rows: [{ id: 'qr-1', default_gate_device_id: null }] };
          }
          if (text.includes('INSERT INTO moravoz_core.call_sessions')) {
            seenInserts.push(params);
            return { rows: [{ id: CALL_ID, ring_started_at: new Date() }] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
}

test('createCall para a unidade: candidatos são todos os moradores que podem atender', async () => {
  const seenInserts = [];
  const service = new CallService(
    createCallDb(seenInserts),
    {},
    guestStubWithCandidates([RESIDENT_A, RESIDENT_B]),
  );
  const created = await service.createCall('convite-valido-123456', 'Visitante');
  assert.equal(created.targetUserId, null);
  assert.deepEqual(created.candidateUserIds, [RESIDENT_A, RESIDENT_B]);
  assert.equal(seenInserts.length, 1);
  // target_user_id nulo no INSERT: a chamada é da unidade.
  assert.equal(seenInserts[0][3], null);
  assert.equal(seenInserts[0][2], UNIT);
});

test('createCall com um só morador: comporta-se como antes (um candidato)', async () => {
  const seenInserts = [];
  const service = new CallService(
    createCallDb(seenInserts),
    {},
    guestStubWithCandidates([RESIDENT_A]),
  );
  const created = await service.createCall('convite-valido-123456', 'Visitante');
  assert.deepEqual(created.candidateUserIds, [RESIDENT_A]);
  assert.equal(created.status, 'ringing');
});

test('createCall sem moradores disponíveis: 409 legível e nenhuma chamada nasce', async () => {
  const seenInserts = [];
  const service = new CallService(
    createCallDb(seenInserts),
    {},
    guestStubWithCandidates([]),
  );
  await assert.rejects(
    () => service.createCall('convite-valido-123456', 'Visitante'),
    (error) =>
      error instanceof ConflictException &&
      /moradores disponíveis/.test(error.message),
  );
  assert.equal(seenInserts.length, 0);
});

// ---------------------------------------------------------------------------
// Atendimento: corrida e autorização
// ---------------------------------------------------------------------------

function callRow(overrides = {}) {
  return {
    id: CALL_ID,
    tenant_id: TENANT,
    qr_call_point_id: 'qr-1',
    target_unit_id: UNIT,
    target_user_id: null,
    answered_by_user_id: null,
    status: 'ringing',
    visitor_display_name: 'Visitante',
    webrtc_room_id: ROOM_ID,
    unit_code: 'UNICA',
    unit_block: null,
    ...overrides,
  };
}

function sessionFor(userId, role = 'resident', unitId = UNIT) {
  return { tenantId: TENANT, userId, role, unitId };
}

/**
 * Banco falso com estado da chamada: o UPDATE condicional a
 * `ringing` só ganha uma vez, como no banco real.
 */
function statefulCallDb(initialRow, memberships) {
  const state = { row: { ...initialRow }, transitions: [] };
  const sessions = new Map();
  const executorFor = (session) =>
    fakeExecutor(async (text, params) => {
      if (text.includes('FROM moravoz_core.organization_memberships')) {
        const membership = memberships[session.userId];
        return {
          rows: membership
            ? [{ id: `mem-${session.userId}`, role: membership.role, unit_id: membership.unitId }]
            : [],
        };
      }
      if (text.includes("SET status = 'answered'")) {
        if (state.row.status !== 'ringing') {
          return { rows: [] };
        }
        state.row = {
          ...state.row,
          status: 'answered',
          answered_by_user_id: params[2],
        };
        state.transitions.push('answered');
        return {
          rows: [
            {
              id: CALL_ID,
              webrtc_room_id: ROOM_ID,
              visitor_display_name: 'Visitante',
            },
          ],
        };
      }
      if (text.includes('UPDATE moravoz_core.call_sessions')) {
        // Transição de encerramento (transitionToEnded).
        if (state.row.status !== params[4]) {
          return { rows: [] };
        }
        state.row = { ...state.row, status: params[2] };
        state.transitions.push(params[2]);
        return { rows: [{ id: CALL_ID, webrtc_room_id: ROOM_ID }] };
      }
      if (text.includes('FROM moravoz_core.call_sessions')) {
        return { rows: [{ ...state.row }] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    });
  // O token de teste é o userId: o stub resolve a sessão por ele,
  // para a corrida de atendimento correr com duas sessões reais.
  const authStub = {
    registerSession(session) {
      sessions.set(session.userId, session);
    },
    withNeonValidatedSession: async (token, operation) => {
      const session = sessions.get(token);
      assert.ok(session, `sessão de teste em falta para ${token}`);
      return operation(executorFor(session), session);
    },
  };
  return { state, authStub };
}

function serviceWithSession(authStub, guestStub) {
  const service = new CallService({}, authStub, guestStub);
  return {
    answer: (session) => {
      authStub.registerSession(session);
      return service.answerCall(session.userId, CALL_ID);
    },
    decline: (session) => {
      authStub.registerSession(session);
      return service.declineCall(session.userId, CALL_ID);
    },
  };
}

test('answerCall: dois moradores ao mesmo tempo — exatamente um ganha', async () => {
  const memberships = {
    [RESIDENT_A]: { role: 'resident_owner', unitId: UNIT },
    [RESIDENT_B]: { role: 'resident', unitId: UNIT },
  };
  const { state, authStub } = statefulCallDb(callRow(), memberships);
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A, RESIDENT_B]),
  );

  const [first, second] = await Promise.allSettled([
    service.answer(sessionFor(RESIDENT_A, 'resident_owner')),
    service.answer(sessionFor(RESIDENT_B)),
  ]);
  const outcomes = [first, second];
  assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
  const loser = outcomes.find((o) => o.status === 'rejected');
  assert.ok(loser.reason instanceof ConflictException);
  assert.match(loser.reason.message, /já foi atendida/);
  assert.equal(state.row.status, 'answered');
  assert.deepEqual(state.transitions, ['answered']);
});

test('answerCall: dependente, outra unidade e gestão não atendem a chamada da unidade', async () => {
  const memberships = {
    [RESIDENT_A]: { role: 'dependent', unitId: UNIT },
    [RESIDENT_B]: { role: 'resident', unitId: OTHER_UNIT },
  };
  const { authStub } = statefulCallDb(callRow(), memberships);
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A, RESIDENT_B]),
  );
  await assert.rejects(
    () => service.answer(sessionFor(RESIDENT_A, 'dependent')),
    (error) => error instanceof ForbiddenException,
    'dependente não atende',
  );
  await assert.rejects(
    () => service.answer(sessionFor(RESIDENT_B, 'resident', OTHER_UNIT)),
    (error) => error instanceof ForbiddenException,
    'morador de outra unidade não atende',
  );

  const syndicDb = statefulCallDb(callRow(), {
    [RESIDENT_A]: { role: 'syndic', unitId: null },
  });
  const syndicService = serviceWithSession(
    syndicDb.authStub,
    guestStubWithCandidates([RESIDENT_A]),
  );
  await assert.rejects(
    () => syndicService.answer(sessionFor(RESIDENT_A, 'syndic', null)),
    (error) => error instanceof ForbiddenException,
    'síndico não atende a chamada da unidade',
  );
});

// ---------------------------------------------------------------------------
// Recusa com vários a tocar
// ---------------------------------------------------------------------------

test('declineCall: um recusa e continua a tocar; todos recusam e termina recusada', async () => {
  const memberships = {
    [RESIDENT_A]: { role: 'resident_owner', unitId: UNIT },
    [RESIDENT_B]: { role: 'resident', unitId: UNIT },
  };
  const { state, authStub } = statefulCallDb(callRow(), memberships);
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A, RESIDENT_B]),
  );

  const first = await service.decline(sessionFor(RESIDENT_A, 'resident_owner'));
  assert.equal(first.ended, null);
  assert.equal(first.stillRinging, true);
  assert.equal(state.row.status, 'ringing');
  assert.deepEqual(state.transitions, []);

  const second = await service.decline(sessionFor(RESIDENT_B));
  assert.equal(second.stillRinging, false);
  assert.equal(second.ended.status, 'canceled');
  assert.equal(second.ended.endReason, 'rejected');
  assert.equal(state.row.status, 'canceled');
});

test('declineCall: um só morador recusa e termina logo, como antes', async () => {
  const memberships = {
    [RESIDENT_A]: { role: 'resident', unitId: UNIT },
  };
  const { state, authStub } = statefulCallDb(callRow(), memberships);
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A]),
  );
  const outcome = await service.decline(sessionFor(RESIDENT_A));
  assert.equal(outcome.stillRinging, false);
  assert.equal(outcome.ended.status, 'canceled');
  assert.equal(state.row.status, 'canceled');
});

test('declineCall: depois de outro atender, recusar é idempotente e não derruba a conversa', async () => {
  const memberships = {
    [RESIDENT_B]: { role: 'resident', unitId: UNIT },
  };
  const { state, authStub } = statefulCallDb(
    callRow({ status: 'answered', answered_by_user_id: RESIDENT_A }),
    memberships,
  );
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A, RESIDENT_B]),
  );
  const outcome = await service.decline(sessionFor(RESIDENT_B));
  assert.equal(outcome.ended, null);
  assert.equal(outcome.stillRinging, false);
  assert.equal(state.row.status, 'answered');
  assert.deepEqual(state.transitions, []);
});

test('declineCall: morador de outra unidade não recusa a chamada dos outros', async () => {
  const memberships = {
    [RESIDENT_B]: { role: 'resident', unitId: OTHER_UNIT },
  };
  const { state, authStub } = statefulCallDb(callRow(), memberships);
  const service = serviceWithSession(
    authStub,
    guestStubWithCandidates([RESIDENT_A]),
  );
  await assert.rejects(
    () => service.decline(sessionFor(RESIDENT_B, 'resident', OTHER_UNIT)),
    (error) => error instanceof ForbiddenException,
  );
  assert.equal(state.row.status, 'ringing');
});

// ---------------------------------------------------------------------------
// Gateway: toque só para quem está a tocar; resolved + push ao atender
// ---------------------------------------------------------------------------

function fakeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

test('gateway: incoming-call só para as salas dos moradores da unidade', () => {
  const emissions = [];
  const gateway = new CallsGateway(
    {},
    {},
    {},
    fakeLogger(),
    { sendCallResolved: async () => undefined },
  );
  gateway.server = {
    to: (room) => ({
      emit: (event, payload) => emissions.push({ room, event, payload }),
    }),
  };
  gateway.notifyIncomingCall({
    callId: CALL_ID,
    roomId: ROOM_ID,
    guestSessionToken: 'token',
    tenantId: TENANT,
    visitorName: 'Visitante',
    organizationName: 'Residência Teste',
    unitCode: 'UNICA',
    targetUnitId: UNIT,
    targetUserId: null,
    candidateUserIds: [RESIDENT_A, RESIDENT_B],
    status: 'ringing',
    createdAt: new Date().toISOString(),
    ringTimeoutSeconds: 60,
  });
  assert.equal(emissions.length, 1);
  assert.deepEqual(emissions[0].room, [
    `user:${TENANT}:${RESIDENT_A}`,
    `user:${TENANT}:${RESIDENT_B}`,
  ]);
  assert.equal(emissions[0].event, 'incoming-call');
  assert.deepEqual(emissions[0].payload.targetUserIds, [
    RESIDENT_A,
    RESIDENT_B,
  ]);
  assert.equal(emissions[0].payload.targetUnitId, UNIT);
  gateway.clearRingTimer(CALL_ID);
});

test('gateway: atender avisa os outros (resolved + push sem quem atendeu)', async () => {
  const emissions = [];
  const resolvedPushes = [];
  const fakeCallService = {
    answerCall: async () => ({
      callId: CALL_ID,
      roomId: ROOM_ID,
      tenantId: TENANT,
      visitorName: 'Visitante',
      unitCode: 'UNICA',
      unitBlock: null,
      status: 'answered',
    }),
  };
  const gateway = new CallsGateway(fakeCallService, {}, {}, fakeLogger(), {
    sendCallResolved: async (resolved) => {
      resolvedPushes.push(resolved);
    },
  });
  gateway.server = {
    to: (room) => ({
      emit: (event, payload) => emissions.push({ room, event, payload }),
    }),
  };
  gateway.ringCallInfo.set(CALL_ID, {
    tenantId: TENANT,
    roomId: ROOM_ID,
    candidateUserIds: [RESIDENT_A, RESIDENT_B],
    targetUnitId: UNIT,
    targetUserId: null,
  });
  const socket = {
    data: {
      kind: 'resident',
      userId: RESIDENT_A,
      tenantId: TENANT,
      role: 'resident',
      rawToken: 'jwt',
    },
    join: async () => undefined,
  };
  const ack = await gateway.onCallAccept(socket, { callId: CALL_ID });
  assert.equal(ack.ok, true);
  const resolved = emissions.find(
    (e) => e.event === 'incoming-call-resolved',
  );
  assert.deepEqual(resolved.room, [
    `user:${TENANT}:${RESIDENT_A}`,
    `user:${TENANT}:${RESIDENT_B}`,
  ]);
  assert.deepEqual(resolved.payload, { callId: CALL_ID, status: 'answered' });
  assert.deepEqual(resolvedPushes, [
    {
      callId: CALL_ID,
      tenantId: TENANT,
      targetUnitId: UNIT,
      targetUserId: null,
      status: 'answered',
      excludeUserId: RESIDENT_A,
    },
  ]);
});

test('gateway: perder a corrida do atendimento devolve code already-answered', async () => {
  const fakeCallService = {
    answerCall: async () => {
      throw new ConflictException('A chamada já foi atendida.');
    },
  };
  const gateway = new CallsGateway(fakeCallService, {}, {}, fakeLogger(), {
    sendCallResolved: async () => undefined,
  });
  gateway.server = { to: () => ({ emit: () => undefined }) };
  const socket = {
    data: {
      kind: 'resident',
      userId: RESIDENT_B,
      tenantId: TENANT,
      role: 'resident',
      rawToken: 'jwt',
    },
    join: async () => undefined,
  };
  const ack = await gateway.onCallAccept(socket, { callId: CALL_ID });
  assert.equal(ack.ok, false);
  assert.equal(ack.code, 'already-answered');
});

// ---------------------------------------------------------------------------
// Push: destinatários e cancelamento
// ---------------------------------------------------------------------------

test('push: tokens e notificação da unidade só para resident_owner/resident', async () => {
  const seenQueries = [];
  const dbStub = {
    withCallSystemOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          seenQueries.push({ text, params });
          if (text.includes('INSERT INTO moravoz_core.mobile_notifications')) {
            return { rows: [], rowCount: 2 };
          }
          if (text.includes('FROM moravoz_core.push_tokens')) {
            return { rows: [{ token: 'token-a' }, { token: 'token-b' }] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
  const sent = [];
  const firebaseStub = {
    sendIncomingCallMessage: async (tokens, call) => {
      sent.push({ tokens, call });
      return { successCount: tokens.length, failureCount: 0, invalidTokens: [] };
    },
  };
  const push = new PushService(dbStub, {}, firebaseStub, fakeLogger());
  const report = await push.sendIncomingCall({
    callId: CALL_ID,
    roomId: ROOM_ID,
    tenantId: TENANT,
    visitorName: 'Visitante',
    organizationName: 'Residência Teste',
    unitCode: 'UNICA',
    targetUnitId: UNIT,
    targetUserId: null,
    candidateUserIds: [RESIDENT_A, RESIDENT_B],
    status: 'ringing',
    createdAt: new Date().toISOString(),
    ringTimeoutSeconds: 60,
    guestSessionToken: 'token',
  });
  assert.equal(report.sent, 2);
  for (const { text } of seenQueries) {
    assert.match(text, /m\.role IN \('resident_owner', 'resident'\)/);
    assert.doesNotMatch(text, /dependent/);
  }
  // Payload igual ao de antes (apps antigos continuam a tocar).
  assert.equal(sent[0].call.targetUserId, null);
});

test('push: sendCallResolved exclui quem atendeu e usa o tipo de cancelamento', async () => {
  const seenQueries = [];
  const dbStub = {
    withCallSystemOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          seenQueries.push({ text, params });
          return { rows: [{ token: 'token-b' }] };
        }),
      ),
  };
  const sent = [];
  const firebaseStub = {
    sendCallResolvedMessage: async (tokens, resolved) => {
      sent.push({ tokens, resolved });
      return { successCount: 1, failureCount: 0, invalidTokens: [] };
    },
  };
  const push = new PushService(dbStub, {}, firebaseStub, fakeLogger());
  const report = await push.sendCallResolved({
    callId: CALL_ID,
    tenantId: TENANT,
    targetUnitId: UNIT,
    targetUserId: null,
    status: 'answered',
    excludeUserId: RESIDENT_A,
  });
  assert.equal(report.sent, 1);
  assert.deepEqual(seenQueries[0].params, [TENANT, null, UNIT, RESIDENT_A]);
  assert.match(seenQueries[0].text, /p\.user_id <> \$4/);
  assert.deepEqual(sent[0].resolved, { callId: CALL_ID, status: 'answered' });
  assert.deepEqual(buildCallResolvedData(sent[0].resolved), {
    type: CALL_RESOLVED_MESSAGE_TYPE,
    callId: CALL_ID,
    status: 'answered',
  });
});

// ---------------------------------------------------------------------------
// GuestService: candidatos e disponibilidade
// ---------------------------------------------------------------------------

test('guest: candidatos ao toque filtram papel, unidade e utilizador ativo', async () => {
  const seenQueries = [];
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          seenQueries.push({ text, params });
          return { rows: [{ user_id: RESIDENT_A }, { user_id: RESIDENT_B }] };
        }),
      ),
  };
  const guest = new GuestService(dbStub, {});
  const candidates = await guest.listRingCandidateUserIds(TENANT, UNIT);
  assert.deepEqual(candidates, [RESIDENT_A, RESIDENT_B]);
  const { text, params } = seenQueries[0];
  assert.deepEqual(params, [TENANT, UNIT]);
  assert.match(text, /m\.role IN \('resident_owner', 'resident'\)/);
  assert.match(text, /m\.status = 'active'/);
  assert.match(text, /u\.status = 'active'/);
  assert.doesNotMatch(text, /full_name/);
});
