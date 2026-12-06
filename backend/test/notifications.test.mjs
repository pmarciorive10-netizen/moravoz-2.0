import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { NotificationsController } from '../dist/core/notifications/notifications.controller.js';
import { NotificationsService } from '../dist/core/notifications/notifications.service.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';
import { PushService } from '../dist/core/push/push.service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOTIFICATION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TOKEN = 'dK8x2pQvR4tY:APA91bFictitiousFcmTokenForTests0123456789abcdef';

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

function fakeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {} };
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
    createdAt: new Date('2026-12-05T19:30:00.000Z').toISOString(),
    ...overrides,
  };
}

test('NotificationsService.listNotifications: mapeia o resultado a partir do estado da chamada (inclui a tocar) + unreadCount', async () => {
  const seenQueries = [];
  const rows = [
    {
      id: 'notif-ringing',
      call_id: 'call-ringing',
      visitor_name: 'Lucas',
      unit_code: '101',
      organization_name: 'Condomínio Teste',
      call_status: 'ringing',
      delivered_at: new Date('2026-12-05T16:00:00.000Z'),
      read_at: null,
      unread_count: '3',
    },
    {
      id: 'notif-answered',
      call_id: 'call-answered',
      visitor_name: 'Ana',
      unit_code: '101',
      organization_name: 'Condomínio Teste',
      call_status: 'answered',
      delivered_at: new Date('2026-12-05T15:30:00.000Z'),
      read_at: new Date('2026-12-05T15:31:00.000Z'),
      unread_count: '3',
    },
    {
      id: 'notif-ended',
      call_id: 'call-ended',
      visitor_name: 'Rui',
      unit_code: '101',
      organization_name: 'Condomínio Teste',
      call_status: 'ended',
      delivered_at: '2026-12-05T15:00:00.000Z',
      read_at: null,
      unread_count: '3',
    },
    {
      id: 'notif-missed',
      call_id: 'call-missed',
      visitor_name: null,
      unit_code: '101',
      organization_name: 'Condomínio Teste',
      call_status: 'missed',
      delivered_at: '2026-12-05T14:30:00.000Z',
      read_at: null,
      unread_count: '3',
    },
    {
      id: 'notif-canceled',
      call_id: 'call-canceled',
      visitor_name: 'Marta',
      unit_code: '101',
      organization_name: 'Condomínio Teste',
      call_status: 'canceled',
      delivered_at: '2026-12-05T14:00:00.000Z',
      read_at: '2026-12-05T14:05:00.000Z',
      unread_count: '3',
    },
  ];
  const authStub = tenantAuthStub(async (text, params) => {
    seenQueries.push({ text, params });
    if (text.includes('FROM moravoz_core.mobile_notifications')) {
      return { rows };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new NotificationsService(authStub);
  const result = await service.listNotifications('jwt-de-teste', 50);

  assert.equal(seenQueries.length, 1);
  const { text, params } = seenQueries[0];
  // Escopo: tenant da sessão + SÓ o morador (user_id da sessão) +
  // mais recentes primeiro. O resultado deriva-se do estado da
  // chamada (JOIN a call_sessions) — nunca é guardado.
  assert.deepEqual(params, [TENANT, USER, 50]);
  assert.match(text, /n\.tenant_id = \$1/);
  assert.match(text, /n\.user_id = \$2/);
  assert.match(
    text,
    /JOIN moravoz_core\.call_sessions c\s+ON c\.tenant_id = n\.tenant_id AND c\.id = n\.call_id/,
  );
  assert.match(text, /ORDER BY n\.delivered_at DESC/);
  assert.match(text, /LIMIT \$3/);
  // A contagem de por ler vem na mesma query (janela sobre read_at).
  assert.match(
    text,
    /COUNT\(\*\) FILTER \(WHERE n\.read_at IS NULL\) OVER \(\) AS unread_count/,
  );

  assert.deepEqual(result, {
    notifications: [
      {
        id: 'notif-ringing',
        callId: 'call-ringing',
        visitorName: 'Lucas',
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'ringing',
        deliveredAt: '2026-12-05T16:00:00.000Z',
        readAt: null,
      },
      {
        id: 'notif-answered',
        callId: 'call-answered',
        visitorName: 'Ana',
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'answered',
        deliveredAt: '2026-12-05T15:30:00.000Z',
        readAt: '2026-12-05T15:31:00.000Z',
      },
      {
        id: 'notif-ended',
        callId: 'call-ended',
        visitorName: 'Rui',
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'answered',
        deliveredAt: '2026-12-05T15:00:00.000Z',
        readAt: null,
      },
      {
        id: 'notif-missed',
        callId: 'call-missed',
        visitorName: null,
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'missed',
        deliveredAt: '2026-12-05T14:30:00.000Z',
        readAt: null,
      },
      {
        id: 'notif-canceled',
        callId: 'call-canceled',
        visitorName: 'Marta',
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'canceled',
        deliveredAt: '2026-12-05T14:00:00.000Z',
        readAt: '2026-12-05T14:05:00.000Z',
      },
    ],
    unreadCount: 3,
  });
});

test('NotificationsService.listNotifications: sem notificações devolve lista vazia e zero por ler', async () => {
  const authStub = tenantAuthStub(async (text) => {
    if (text.includes('FROM moravoz_core.mobile_notifications')) {
      return { rows: [] };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const service = new NotificationsService(authStub);
  assert.deepEqual(await service.listNotifications('jwt-de-teste', 50), {
    notifications: [],
    unreadCount: 0,
  });
});

test('NotificationsService.listNotifications: o filtro por morador usa o userId da sessão (não o de outro morador)', async () => {
  const seenParams = [];
  const authStub = tenantAuthStub(async (text, params) => {
    if (text.includes('FROM moravoz_core.mobile_notifications')) {
      seenParams.push(params);
      return { rows: [] };
    }
    throw new Error(`SQL inesperado: ${text}`);
  }, OTHER_USER);
  const service = new NotificationsService(authStub);
  assert.deepEqual(await service.listNotifications('jwt-outro', 25), {
    notifications: [],
    unreadCount: 0,
  });
  assert.deepEqual(seenParams, [[TENANT, OTHER_USER, 25]]);
});

test('NotificationsService.listNotifications: token do dono é rejeitado (só sessão de tenant)', async () => {
  const authStub = {
    withNeonValidatedSession: async () => {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    },
  };
  const service = new NotificationsService(authStub);
  await assert.rejects(
    () => service.listNotifications('jwt-do-dono', 50),
    InvalidAuthTokenError,
  );
});

test('NotificationsService.markRead: marca como lida e devolve {read: true}', async () => {
  const seen = [];
  const authStub = tenantAuthStub(async (text, params) => {
    seen.push({ text, params });
    return { rowCount: 1 };
  });
  const service = new NotificationsService(authStub);
  assert.deepEqual(
    await service.markRead('jwt-de-teste', NOTIFICATION_ID),
    { read: true },
  );
  assert.equal(seen.length, 1);
  assert.match(
    seen[0].text,
    /UPDATE moravoz_core\.mobile_notifications/,
  );
  // Idempotente: COALESCE(read_at, now()) — a segunda marcação conta
  // a linha na mesma e não falha.
  assert.match(seen[0].text, /SET read_at = COALESCE\(read_at, now\(\)\)/);
  assert.match(seen[0].text, /AND user_id = \$2/);
  assert.match(seen[0].text, /AND id = \$3/);
  assert.deepEqual(seen[0].params, [TENANT, USER, NOTIFICATION_ID]);
});

test('NotificationsService.markRead: 404 quando a notificação não é do morador (ou não existe)', async () => {
  const authStub = tenantAuthStub(async () => ({ rowCount: 0 }));
  const service = new NotificationsService(authStub);
  await assert.rejects(
    () => service.markRead('jwt-de-teste', NOTIFICATION_ID),
    (error) => error instanceof NotFoundException,
  );
});

test('NotificationsService.markRead: id inválido responde 404 sem tocar no banco', async () => {
  let calls = 0;
  const authStub = {
    withNeonValidatedSession: async () => {
      calls += 1;
      throw new Error('não devia validar a sessão com id inválido');
    },
  };
  const service = new NotificationsService(authStub);
  for (const bad of ['não-uuid', '123', '', 'x'.repeat(40)]) {
    await assert.rejects(
      () => service.markRead('jwt-de-teste', bad),
      (error) => error instanceof NotFoundException,
    );
  }
  assert.equal(calls, 0);
});

test('NotificationsService.markAllRead: marca só as por ler e devolve quantas eram', async () => {
  const seen = [];
  const authStub = tenantAuthStub(async (text, params) => {
    seen.push({ text, params });
    return { rowCount: 2 };
  });
  const service = new NotificationsService(authStub);
  assert.deepEqual(await service.markAllRead('jwt-de-teste'), { read: 2 });
  assert.equal(seen.length, 1);
  assert.match(
    seen[0].text,
    /UPDATE moravoz_core\.mobile_notifications/,
  );
  assert.match(seen[0].text, /SET read_at = now\(\)/);
  assert.match(seen[0].text, /AND read_at IS NULL/);
  assert.deepEqual(seen[0].params, [TENANT, USER]);
});

test('NotificationsService.markAllRead: tudo já lido devolve {read: 0}', async () => {
  const authStub = tenantAuthStub(async () => ({ rowCount: 0 }));
  const service = new NotificationsService(authStub);
  assert.deepEqual(await service.markAllRead('jwt-de-teste'), { read: 0 });
});

test('NotificationsController.list: sem token responde 401; com token delega e devolve {notifications, unreadCount}', async () => {
  const expected = {
    notifications: [
      {
        id: 'notif-1',
        callId: 'call-1',
        visitorName: 'Lucas',
        unitCode: '101',
        organizationName: 'Condomínio Teste',
        outcome: 'ringing',
        deliveredAt: '2026-12-05T16:00:00.000Z',
        readAt: null,
      },
    ],
    unreadCount: 1,
  };
  const seen = [];
  const serviceStub = {
    listNotifications: async (rawToken, limit) => {
      seen.push({ rawToken, limit });
      return expected;
    },
  };
  const controller = new NotificationsController(serviceStub);

  await assert.rejects(
    () => controller.list({ authToken: undefined }, undefined),
    (error) => error instanceof UnauthorizedException,
  );
  // Sem ?limit=, o limite por omissão é 50.
  assert.deepEqual(
    await controller.list({ authToken: 'jwt-de-teste' }, undefined),
    expected,
  );
  assert.deepEqual(
    await controller.list({ authToken: 'jwt-de-teste' }, '25'),
    expected,
  );
  assert.deepEqual(seen, [
    { rawToken: 'jwt-de-teste', limit: 50 },
    { rawToken: 'jwt-de-teste', limit: 25 },
  ]);
});

test('NotificationsController.list: limite inválido responde 400', async () => {
  const serviceStub = {
    listNotifications: async () => {
      throw new Error('o serviço não devia ser chamado com limite inválido');
    },
  };
  const controller = new NotificationsController(serviceStub);
  for (const bad of ['0', '-1', '101', 'abc', '1.5']) {
    await assert.rejects(
      () => controller.list({ authToken: 'jwt-de-teste' }, bad),
      (error) => error instanceof BadRequestException,
    );
  }
});

test('NotificationsController.markRead: sem token 401; com token delega e devolve {read: true}', async () => {
  const seen = [];
  const serviceStub = {
    markRead: async (rawToken, id) => {
      seen.push({ rawToken, id });
      return { read: true };
    },
  };
  const controller = new NotificationsController(serviceStub);
  await assert.rejects(
    () => controller.markRead({ authToken: undefined }, NOTIFICATION_ID),
    (error) => error instanceof UnauthorizedException,
  );
  assert.deepEqual(
    await controller.markRead({ authToken: 'jwt-de-teste' }, NOTIFICATION_ID),
    { read: true },
  );
  assert.deepEqual(seen, [
    { rawToken: 'jwt-de-teste', id: NOTIFICATION_ID },
  ]);
});

test('NotificationsController.readAll: sem token 401; com token delega e devolve {read: n}', async () => {
  const seen = [];
  const serviceStub = {
    markAllRead: async (rawToken) => {
      seen.push(rawToken);
      return { read: 3 };
    },
  };
  const controller = new NotificationsController(serviceStub);
  await assert.rejects(
    () => controller.readAll({ authToken: undefined }),
    (error) => error instanceof UnauthorizedException,
  );
  assert.deepEqual(
    await controller.readAll({ authToken: 'jwt-de-teste' }),
    { read: 3 },
  );
  assert.deepEqual(seen, ['jwt-de-teste']);
});

test('PushService.sendIncomingCall: regista a notificação mesmo sem tokens FCM (o registo não depende do push)', async () => {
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
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        },
      }),
  };
  let sent = 0;
  const countingFirebase = {
    sendIncomingCallMessage: async () => {
      sent += 1;
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    },
  };
  const service = new PushService(fakeDb, {}, countingFirebase, fakeLogger());
  assert.deepEqual(await service.sendIncomingCall(fakeCall()), {
    tokensFound: 0,
    sent: 0,
    failed: 0,
    invalidTokensRemoved: 0,
  });
  assert.equal(sent, 0);
  // O registo aconteceu mesmo sem tokens — e antes da leitura deles.
  const inserts = seen.filter((query) =>
    query.text.includes('INSERT INTO moravoz_core.mobile_notifications'),
  );
  assert.equal(inserts.length, 1);
  const { text, params } = inserts[0];
  // `ON CONFLICT` SEM lista de colunas: a inferência
  // (`ON CONFLICT (colunas)`) exige SELECT na tabela, privilégio que
  // o pool `moravoz_global_admin` não tem (migração 0015: INSERT-only).
  // Com a lista, o registo falhava em produção com `permission denied`
  // e nenhuma notificação era criada. Sem a lista, o `DO NOTHING` usa
  // o único índice único da tabela como árbitro — a idempotência
  // mantém-se. A suite corre contra um executor mockado, por isso não
  // consegue detetar o erro de privilégios: a forma do SQL é afirmada
  // aqui como guarda de regressão.
  assert.match(text, /ON CONFLICT DO NOTHING/);
  assert.doesNotMatch(text, /ON CONFLICT\s*\(/);
  assert.match(text, /FROM moravoz_core\.organization_memberships m/);
  assert.match(text, /m\.status = 'active'/);
  assert.deepEqual(params, [
    TENANT,
    USER,
    UNIT,
    'call-1',
    'Visitante',
    '101',
    'Condomínio Teste',
  ]);
});

test('PushService.sendIncomingCall: chamada para a unidade regista cada membro ativo (targetUserId null)', async () => {
  const seen = [];
  const fakeDb = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async (text, params) => {
          seen.push({ text, params });
          if (text.includes('INSERT INTO moravoz_core.mobile_notifications')) {
            return { rowCount: 2 };
          }
          if (text.includes('FROM moravoz_core.push_tokens p')) {
            return { rows: [{ token: TOKEN }] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        },
      }),
  };
  const fakeFirebase = {
    sendIncomingCallMessage: async () => ({
      successCount: 1,
      failureCount: 0,
      invalidTokens: [],
    }),
  };
  const service = new PushService(fakeDb, {}, fakeFirebase, fakeLogger());
  const report = await service.sendIncomingCall(
    fakeCall({ targetUserId: null }),
  );
  assert.equal(report.sent, 1);
  const inserts = seen.filter((query) =>
    query.text.includes('INSERT INTO moravoz_core.mobile_notifications'),
  );
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].params, [
    TENANT,
    null,
    UNIT,
    'call-1',
    'Visitante',
    '101',
    'Condomínio Teste',
  ]);
});

test('PushService.sendIncomingCall: falha no registo da notificação não impede o push', async () => {
  const fakeDb = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async (text) => {
          if (text.includes('INSERT INTO moravoz_core.mobile_notifications')) {
            throw new Error('banco em baixo');
          }
          if (text.includes('FROM moravoz_core.push_tokens p')) {
            return { rows: [{ token: TOKEN }] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        },
      }),
  };
  let sent = 0;
  const fakeFirebase = {
    sendIncomingCallMessage: async () => {
      sent += 1;
      return { successCount: 1, failureCount: 0, invalidTokens: [] };
    },
  };
  const service = new PushService(fakeDb, {}, fakeFirebase, fakeLogger());
  const report = await service.sendIncomingCall(fakeCall());
  assert.equal(sent, 1);
  assert.equal(report.sent, 1);
});
