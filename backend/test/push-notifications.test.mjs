import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';

import {
  MAX_PUSH_TOKEN_CHARS,
  MIN_PUSH_TOKEN_CHARS,
  validateOptionalPushToken,
  validatePushToken,
} from '../dist/core/push/push-token.js';
import {
  buildIncomingCallData,
  FirebaseMessagingService,
  INCOMING_CALL_MESSAGE_TYPE,
} from '../dist/core/push/firebase-messaging.service.js';
import { PushService } from '../dist/core/push/push.service.js';
import { PushController } from '../dist/core/push/push.controller.js';

const TENANT = 'c996e1a7-1475-4eda-a8af-435059bacad9';
const USER = 'dfc5cb89-36a5-4ea4-a439-74559a2efa8c';
const UNIT = '98825788-4a60-4354-82a3-448a7103d1e5';
const TOKEN = 'dK8x2pQvR4tY:APA91bFictitiousFcmTokenForTests0123456789abcdef';

const SESSION = { tenantId: TENANT, userId: USER, role: 'resident' };

function fakeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function fakeConfigService(firebase) {
  return {
    firebase: firebase ?? {
      serviceAccountJson: null,
      serviceAccountPath: null,
    },
  };
}

function fakeCall(overrides = {}) {
  return {
    callId: 'call-1',
    roomId: 'call-abcdefabcdefabcdefabcdef',
    tenantId: TENANT,
    visitorName: 'Visitante',
    organizationName: 'Condomínio Teste',
    unitCode: '101',
    targetUnitId: UNIT,
    targetUserId: USER,
    status: 'ringing',
    createdAt: new Date('2026-12-04T19:30:00.000Z').toISOString(),
    ...overrides,
  };
}

test('validatePushToken: aceita token android e ios', () => {
  assert.deepEqual(validatePushToken({ token: TOKEN, platform: 'android' }), {
    token: TOKEN,
    platform: 'android',
  });
  assert.deepEqual(
    validatePushToken({ token: `  ${TOKEN}  `, platform: 'ios' }),
    { token: TOKEN, platform: 'ios' },
  );
});

test('validatePushToken: rejeita corpo inválido, plataforma e token fora dos limites', () => {
  for (const body of [
    null,
    'texto',
    42,
    [],
    {},
    { token: TOKEN },
    { token: TOKEN, platform: 'web' },
    { token: TOKEN, platform: undefined },
    { token: '', platform: 'android' },
    { token: 'x'.repeat(MIN_PUSH_TOKEN_CHARS - 1), platform: 'android' },
    { token: 'x'.repeat(MAX_PUSH_TOKEN_CHARS + 1), platform: 'android' },
    { token: 'token com espaços', platform: 'android' },
    { token: 123, platform: 'android' },
  ]) {
    assert.throws(
      () => validatePushToken(body),
      (error) => error instanceof HttpException && error.getStatus() === 400,
    );
  }
});

test('validateOptionalPushToken: vazio devolve undefined, token válido passa, inválido é 400', () => {
  assert.equal(validateOptionalPushToken(undefined), undefined);
  assert.equal(validateOptionalPushToken(null), undefined);
  assert.equal(validateOptionalPushToken(''), undefined);
  assert.equal(validateOptionalPushToken({}), undefined);
  assert.equal(validateOptionalPushToken({ token: TOKEN }), TOKEN);
  assert.throws(
    () => validateOptionalPushToken({ token: 'curto' }),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );
  assert.throws(
    () => validateOptionalPushToken({ token: 123 }),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );
});

test('buildIncomingCallData: mensagem data com type e targetUserId vazio quando não dirigida', () => {
  const data = buildIncomingCallData(fakeCall());
  assert.equal(data.type, INCOMING_CALL_MESSAGE_TYPE);
  assert.equal(data.callId, 'call-1');
  assert.equal(data.roomId, 'call-abcdefabcdefabcdefabcdef');
  assert.equal(data.visitorName, 'Visitante');
  assert.equal(data.unitCode, '101');
  assert.equal(data.organizationName, 'Condomínio Teste');
  assert.equal(data.targetUserId, USER);

  const undirected = buildIncomingCallData(fakeCall({ targetUserId: null }));
  assert.equal(undirected.targetUserId, '');
  // O FCM só aceita strings no `data`.
  assert.ok(Object.values(data).every((value) => typeof value === 'string'));
});

test('FirebaseMessagingService: sem credencial, o envio é no-op e nunca lança', async () => {
  const service = new FirebaseMessagingService(
    fakeConfigService(),
    fakeLogger(),
  );
  assert.equal(service.isEnabled(), false);
  const result = await service.sendIncomingCallMessage([TOKEN], fakeCall());
  assert.deepEqual(result, {
    successCount: 0,
    failureCount: 0,
    invalidTokens: [],
  });
});

test('FirebaseMessagingService: JSON de service account inválido desliga o envio sem lançar', async () => {
  const service = new FirebaseMessagingService(
    fakeConfigService({
      serviceAccountJson: '{não-json',
      serviceAccountPath: null,
    }),
    fakeLogger(),
  );
  assert.equal(service.isEnabled(), false);
  const result = await service.sendIncomingCallMessage([TOKEN], fakeCall());
  assert.equal(result.successCount, 0);
});

test('FirebaseMessagingService: cliente injetado envia e devolve os tokens inválidos', async () => {
  const service = new FirebaseMessagingService(
    fakeConfigService(),
    fakeLogger(),
  );
  const seen = [];
  service.setMessagingClientForTests({
    sendEachForMulticast: async (message) => {
      seen.push(message);
      return {
        successCount: 1,
        failureCount: 1,
        responses: [
          { success: true },
          {
            success: false,
            error: { code: 'messaging/registration-token-not-registered' },
          },
        ],
      };
    },
  });
  assert.equal(service.isEnabled(), true);
  const result = await service.sendIncomingCallMessage(
    [TOKEN, 'token-morto-1234567890'],
    fakeCall(),
  );
  assert.equal(result.successCount, 1);
  assert.equal(result.failureCount, 1);
  assert.deepEqual(result.invalidTokens, ['token-morto-1234567890']);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].android.priority, 'high');
  assert.equal(seen[0].android.ttl, 60_000);
  assert.equal(seen[0].data.type, INCOMING_CALL_MESSAGE_TYPE);
  assert.equal(seen[0].data.callId, 'call-1');
});

test('FirebaseMessagingService: falha do Firebase devolve zero envios sem lançar', async () => {
  const service = new FirebaseMessagingService(
    fakeConfigService(),
    fakeLogger(),
  );
  service.setMessagingClientForTests({
    sendEachForMulticast: async () => {
      throw new Error('Firebase em baixo');
    },
  });
  const result = await service.sendIncomingCallMessage([TOKEN], fakeCall());
  assert.deepEqual(result, {
    successCount: 0,
    failureCount: 0,
    invalidTokens: [],
  });
});

test('PushService.registerToken: upsert com ON CONFLICT (token) e user_id da sessão', async () => {
  const seen = [];
  const fakeExecutor = {
    query: async (text, params) => {
      seen.push({ text, params });
      return { rows: [] };
    },
  };
  const fakeAuthSession = {
    withNeonValidatedSession: async (_rawToken, operation) =>
      operation(fakeExecutor, SESSION),
  };
  const service = new PushService(
    {},
    fakeAuthSession,
    {},
    fakeLogger(),
  );
  const result = await service.registerToken('jwt', {
    token: TOKEN,
    platform: 'android',
  });
  assert.deepEqual(result, { registered: true });
  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /INSERT INTO moravoz_core\.push_tokens/);
  assert.match(seen[0].text, /ON CONFLICT \(token\) DO UPDATE/);
  assert.deepEqual(seen[0].params, [TENANT, USER, TOKEN, 'android']);
});

test('PushService.unregisterToken: com token apaga só o aparelho, sem token apaga todos', async () => {
  const seen = [];
  const fakeExecutor = {
    query: async (text, params) => {
      seen.push({ text, params });
      return { rowCount: 1 };
    },
  };
  const fakeAuthSession = {
    withNeonValidatedSession: async (_rawToken, operation) =>
      operation(fakeExecutor, SESSION),
  };
  const service = new PushService(
    {},
    fakeAuthSession,
    {},
    fakeLogger(),
  );
  assert.deepEqual(await service.unregisterToken('jwt', TOKEN), {
    removed: true,
  });
  assert.match(seen[0].text, /DELETE FROM moravoz_core\.push_tokens/);
  // Sem filtro de tenant (seletor de imóvel): a linha pode estar
  // registada no tenant de outra sessão do mesmo utilizador; o
  // âmbito é o user_id da sessão validada.
  assert.match(seen[0].text, /WHERE user_id = \$1/);
  assert.match(seen[0].text, /AND token = \$2/);
  assert.ok(!seen[0].text.includes('tenant_id'));
  assert.deepEqual(seen[0].params, [USER, TOKEN]);

  assert.deepEqual(await service.unregisterToken('jwt'), { removed: true });
  assert.ok(!seen[1].text.includes('AND token'));
  assert.deepEqual(seen[1].params, [USER]);
});

test('PushService.sendIncomingCall: envia ao alvo e apaga o token inválido', async () => {
  const seen = [];
  const fakeDb = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async (text, params) => {
          seen.push({ text, params });
          if (text.includes('INSERT INTO moravoz_core.mobile_notifications')) {
            return { rowCount: 1 };
          }
          if (text.includes('FROM moravoz_core.push_tokens p')) {
            return { rows: [{ token: TOKEN }, { token: 'token-morto-1234567890' }] };
          }
          if (text.includes('DELETE FROM moravoz_core.push_tokens')) {
            return { rowCount: 1 };
          }
          throw new Error(`SQL inesperado: ${text}`);
        },
      }),
  };
  const fakeFirebase = {
    sendIncomingCallMessage: async (tokens, push) => {
      assert.deepEqual(tokens, [TOKEN, 'token-morto-1234567890']);
      assert.equal(push.callId, 'call-1');
      return {
        successCount: 1,
        failureCount: 1,
        invalidTokens: ['token-morto-1234567890'],
      };
    },
  };
  const service = new PushService(
    fakeDb,
    {},
    fakeFirebase,
    fakeLogger(),
  );
  const report = await service.sendIncomingCall(fakeCall());
  assert.deepEqual(report, {
    tokensFound: 2,
    sent: 1,
    failed: 1,
    invalidTokensRemoved: 1,
  });
  const deletes = seen.filter((query) =>
    query.text.includes('DELETE FROM moravoz_core.push_tokens'),
  );
  assert.equal(deletes.length, 1);
  assert.deepEqual(deletes[0].params, [['token-morto-1234567890']]);
});

test('PushService.sendIncomingCall: sem tokens não envia; com falha não lança', async () => {
  const noTokensDb = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async () => ({ rows: [] }),
      }),
  };
  let sent = 0;
  const countingFirebase = {
    sendIncomingCallMessage: async () => {
      sent += 1;
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    },
  };
  const service = new PushService(
    noTokensDb,
    {},
    countingFirebase,
    fakeLogger(),
  );
  assert.deepEqual(await service.sendIncomingCall(fakeCall()), {
    tokensFound: 0,
    sent: 0,
    failed: 0,
    invalidTokensRemoved: 0,
  });
  assert.equal(sent, 0);

  const failingFirebase = {
    sendIncomingCallMessage: async () => {
      throw new Error('Firebase em baixo');
    },
  };
  const tokensDb = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async () => ({ rows: [{ token: TOKEN }] }),
      }),
  };
  const failingService = new PushService(
    tokensDb,
    {},
    failingFirebase,
    fakeLogger(),
  );
  // Falha no envio: relatório vazio e nenhuma exceção (a chamada
  // continua por Socket.IO).
  assert.deepEqual(await failingService.sendIncomingCall(fakeCall()), {
    tokensFound: 0,
    sent: 0,
    failed: 0,
    invalidTokensRemoved: 0,
  });
});

test('PushController: regista com 201, 401 sem token, DELETE apaga', async () => {
  const registered = [];
  const removed = [];
  const fakeService = {
    registerToken: async (_rawToken, input) => {
      registered.push(input);
      return { registered: true };
    },
    unregisterToken: async (_rawToken, token) => {
      removed.push(token);
      return { removed: true };
    },
  };
  const controller = new PushController(fakeService);

  const created = await controller.register(
    { authToken: 'jwt', headers: {} },
    { token: TOKEN, platform: 'android' },
  );
  assert.deepEqual(created, { registered: true });
  assert.equal(registered.length, 1);

  await assert.rejects(
    () =>
      controller.register(
        { headers: {} },
        { token: TOKEN, platform: 'android' },
      ),
    (error) => error instanceof HttpException && error.getStatus() === 401,
  );

  await assert.rejects(
    () =>
      controller.register(
        { authToken: 'jwt', headers: {} },
        { token: 'curto', platform: 'android' },
      ),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );

  assert.deepEqual(
    await controller.unregister({ authToken: 'jwt', headers: {} }, {}),
    { removed: true },
  );
  assert.equal(removed[0], undefined);
  assert.deepEqual(
    await controller.unregister(
      { authToken: 'jwt', headers: {} },
      { token: TOKEN },
    ),
    { removed: true },
  );
  assert.equal(removed[1], TOKEN);
});
