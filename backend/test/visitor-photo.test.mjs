// Foto do visitante (migration 0023): a página guest captura um
// fotograma da própria câmara quando a chamada é atendida e
// guarda-o no registo da chamada, autenticado pelo token efémero
// da sessão. Só a primeira foto fica, chamada nunca atendida não
// guarda foto, e a foto só aparece no histórico de quem pertence
// ao imóvel (morador no app, painel de gestão, detalhe do dono).
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';

import {
  CallService,
  listRecentCallsForTenant,
  validateVisitorPhotoDataUrl,
  VISITOR_PHOTO_MAX_LENGTH,
} from '../dist/core/calls/call.service.js';
import {
  generateGuestSessionToken,
  hashGuestSessionToken,
} from '../dist/core/calls/call-token.js';
import { TenantPanelService } from '../dist/core/tenant-panel/tenant-panel.service.js';
import { AdminService } from '../dist/core/admin/admin.service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const CALL_ID = '3f8a2c1e-9b4d-4e6f-8a2c-1e9b4d4e6f8a';

/** JPEG mínimo válido para os testes (cabeçalho FF D8 + corpo). */
function jpegDataUrl(bodyBytes = 2000) {
  const bytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(bodyBytes, 0x11),
    Buffer.from([0xff, 0xd9]),
  ]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

const PHOTO = jpegDataUrl();

function fakeExecutor(handler) {
  return { query: async (text, params) => handler(text, params) };
}

function guestDb(handler) {
  return {
    withGuestPublicOperation: async (operation) =>
      operation(fakeExecutor(handler)),
  };
}

// ---------------------------------------------------------------------------
// Validação da foto
// ---------------------------------------------------------------------------

test('validateVisitorPhotoDataUrl: JPEG embutido válido passa', () => {
  assert.equal(validateVisitorPhotoDataUrl(PHOTO), PHOTO);
  assert.equal(validateVisitorPhotoDataUrl(`  ${PHOTO}  `), PHOTO);
});

test('validateVisitorPhotoDataUrl: formatos e conteúdos inválidos respondem 400', () => {
  const png = `data:image/png;base64,${Buffer.alloc(2000, 0x11).toString('base64')}`;
  const notJpegBytes = `data:image/jpeg;base64,${Buffer.alloc(2000, 0x11).toString('base64')}`;
  const tiny = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
  const badBase64 = 'data:image/jpeg;base64,@@@não-é-base64@@@';
  for (const bad of [
    png,
    notJpegBytes,
    tiny,
    badBase64,
    'https://exemplo.com/foto.jpg',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    '',
    null,
    undefined,
    42,
    { photo: PHOTO },
  ]) {
    assert.throws(
      () => validateVisitorPhotoDataUrl(bad),
      (error) => error instanceof BadRequestException,
      `devia recusar: ${String(bad).slice(0, 60)}`,
    );
  }
});

test('validateVisitorPhotoDataUrl: foto grande demais responde 400', () => {
  const huge = jpegDataUrl(VISITOR_PHOTO_MAX_LENGTH);
  assert.ok(huge.length > VISITOR_PHOTO_MAX_LENGTH);
  assert.throws(
    () => validateVisitorPhotoDataUrl(huge),
    (error) => error instanceof BadRequestException,
  );
});

// ---------------------------------------------------------------------------
// Guardar a foto (ligada à chamada pelo token da sessão)
// ---------------------------------------------------------------------------

test('saveVisitorPhoto: guarda a foto na chamada atendida, ligada pelo hash do token', async () => {
  const token = generateGuestSessionToken();
  const seen = [];
  const service = new CallService(
    guestDb(async (text, params) => {
      seen.push({ text, params });
      if (text.includes('UPDATE moravoz_core.call_sessions')) {
        return { rows: [{ id: CALL_ID }] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    }),
    {},
    {},
  );
  const result = await service.saveVisitorPhoto(token, CALL_ID, PHOTO);
  assert.deepEqual(result, { saved: true, alreadySaved: false });
  assert.equal(seen.length, 1);
  const { text, params } = seen[0];
  assert.deepEqual(params, [CALL_ID, hashGuestSessionToken(token), PHOTO]);
  // Guardas no próprio UPDATE: token da chamada, chamada atendida
  // e só a primeira foto.
  assert.match(text, /guest_session_token_hash = \$2/);
  assert.match(text, /answered_at IS NOT NULL/);
  assert.match(text, /visitor_photo_data_url IS NULL/);
  assert.match(text, /visitor_photo_captured_at = now\(\)/);
});

test('saveVisitorPhoto: repetir o envio é idempotente e nunca substitui a foto guardada', async () => {
  const token = generateGuestSessionToken();
  const service = new CallService(
    guestDb(async (text) => {
      if (text.includes('UPDATE moravoz_core.call_sessions')) {
        return { rows: [] };
      }
      if (text.includes('SELECT answered_at, visitor_photo_data_url')) {
        return {
          rows: [
            {
              answered_at: new Date(),
              visitor_photo_data_url: PHOTO,
            },
          ],
        };
      }
      throw new Error(`SQL inesperado: ${text}`);
    }),
    {},
    {},
  );
  const result = await service.saveVisitorPhoto(
    token,
    CALL_ID,
    jpegDataUrl(3000),
  );
  assert.deepEqual(result, { saved: false, alreadySaved: true });
});

test('saveVisitorPhoto: chamada nunca atendida não guarda foto (sem erro para o visitante)', async () => {
  const token = generateGuestSessionToken();
  const service = new CallService(
    guestDb(async (text) => {
      if (text.includes('UPDATE moravoz_core.call_sessions')) {
        return { rows: [] };
      }
      if (text.includes('SELECT answered_at, visitor_photo_data_url')) {
        return {
          rows: [{ answered_at: null, visitor_photo_data_url: null }],
        };
      }
      throw new Error(`SQL inesperado: ${text}`);
    }),
    {},
    {},
  );
  const result = await service.saveVisitorPhoto(token, CALL_ID, PHOTO);
  assert.deepEqual(result, { saved: false, alreadySaved: false });
});

test('saveVisitorPhoto: token de outra chamada responde 404 genérico', async () => {
  const token = generateGuestSessionToken();
  const service = new CallService(
    guestDb(async (text) => {
      if (text.includes('UPDATE moravoz_core.call_sessions')) {
        return { rows: [] };
      }
      if (text.includes('SELECT answered_at, visitor_photo_data_url')) {
        // O hash não bate com esta chamada: nenhuma linha.
        return { rows: [] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    }),
    {},
    {},
  );
  await assert.rejects(
    () => service.saveVisitorPhoto(token, CALL_ID, PHOTO),
    (error) => error instanceof NotFoundException,
  );
});

test('saveVisitorPhoto: token malformado responde 404 sem tocar no banco', async () => {
  const service = new CallService(
    guestDb(async () => {
      throw new Error('o banco não devia ser tocado com token malformado');
    }),
    {},
    {},
  );
  for (const bad of ['curto', '', null, undefined, 42]) {
    await assert.rejects(
      () => service.saveVisitorPhoto(bad, CALL_ID, PHOTO),
      (error) => error instanceof NotFoundException,
    );
  }
});

test('saveVisitorPhoto: foto inválida responde 400 antes de tocar no banco', async () => {
  const token = generateGuestSessionToken();
  const service = new CallService(
    guestDb(async () => {
      throw new Error('o banco não devia ser tocado com foto inválida');
    }),
    {},
    {},
  );
  await assert.rejects(
    () => service.saveVisitorPhoto(token, CALL_ID, 'https://exemplo.com/x.jpg'),
    (error) => error instanceof BadRequestException,
  );
});

// ---------------------------------------------------------------------------
// Chamadas recentes do imóvel (painel de gestão + detalhe do dono)
// ---------------------------------------------------------------------------

function recentCallRows() {
  return [
    {
      id: 'call-answered',
      visitor_display_name: 'Visitante',
      visitor_photo_data_url: PHOTO,
      status: 'ended',
      end_reason: 'callee_hangup',
      ring_started_at: new Date('2026-12-12T11:00:00.000Z'),
      answered_at: new Date('2026-12-12T11:00:08.000Z'),
      ended_at: new Date('2026-12-12T11:01:08.000Z'),
      duration_seconds: 60,
      unit_code: 'UNICA',
      unit_block: null,
      answered_by_name: 'Marcio',
    },
    {
      id: 'call-missed',
      visitor_display_name: 'Visitante',
      visitor_photo_data_url: null,
      status: 'missed',
      end_reason: 'timeout',
      ring_started_at: new Date('2026-12-12T10:00:00.000Z'),
      answered_at: null,
      ended_at: new Date('2026-12-12T10:01:00.000Z'),
      duration_seconds: null,
      unit_code: '101',
      unit_block: 'A',
      answered_by_name: null,
    },
  ];
}

test('listRecentCallsForTenant: mapeia foto, quem atendeu e duração, só do tenant pedido', async () => {
  const seen = [];
  const executor = fakeExecutor(async (text, params) => {
    seen.push({ text, params });
    if (text.includes('FROM moravoz_core.call_sessions')) {
      return { rows: recentCallRows() };
    }
    throw new Error(`SQL inesperado: ${text}`);
  });
  const calls = await listRecentCallsForTenant(executor, TENANT, 30);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].params, [TENANT, 30]);
  assert.match(seen[0].text, /c\.tenant_id = \$1/);
  assert.match(seen[0].text, /c\.status IN \('ended', 'canceled', 'missed'\)/);
  assert.match(seen[0].text, /c\.visitor_photo_data_url/);
  assert.deepEqual(calls, [
    {
      callId: 'call-answered',
      visitorName: 'Visitante',
      outcome: 'answered',
      endReason: 'callee_hangup',
      unitCode: 'UNICA',
      unitBlock: null,
      startedAt: '2026-12-12T11:00:00.000Z',
      durationSeconds: 60,
      answeredByName: 'Marcio',
      visitorPhotoDataUrl: PHOTO,
    },
    {
      callId: 'call-missed',
      visitorName: 'Visitante',
      outcome: 'missed',
      endReason: 'timeout',
      unitCode: '101',
      unitBlock: 'A',
      startedAt: '2026-12-12T10:00:00.000Z',
      durationSeconds: null,
      answeredByName: null,
      visitorPhotoDataUrl: null,
    },
  ]);
});

test('TenantPanelService.listRecentCalls: o tenant vem da sessão, nunca do pedido', async () => {
  const seen = [];
  const authStub = {
    withTenantAdminSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          seen.push({ text, params });
          if (text.includes('FROM moravoz_core.call_sessions')) {
            return { rows: recentCallRows() };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { tenantId: TENANT, userId: 'admin-1', role: 'org_admin' },
      ),
  };
  const service = new TenantPanelService(authStub);
  const calls = await service.listRecentCalls('jwt-admin', undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].visitorPhotoDataUrl, PHOTO);
  // Limite por omissão 30; tenant é o da sessão.
  assert.deepEqual(seen[0].params, [TENANT, 30]);
  // Limite exagerado é travado em 100; inválido volta ao padrão.
  await service.listRecentCalls('jwt-admin', '5000');
  assert.deepEqual(seen[1].params, [TENANT, 100]);
  await service.listRecentCalls('jwt-admin', 'abc');
  assert.deepEqual(seen[2].params, [TENANT, 30]);
});

test('AdminService.listOrganizationRecentCalls: dono lê as chamadas do imóvel do URL', async () => {
  const seen = [];
  const authStub = {
    withOwnerValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          seen.push({ text, params });
          if (text.includes('admin:require-active-organization')) {
            return {
              rows: [
                {
                  id: OTHER_TENANT,
                  name: 'Casa LL',
                  slug: 'casa-ll',
                  organization_type: 'residence',
                  status: 'active',
                },
              ],
            };
          }
          if (text.includes('FROM moravoz_core.call_sessions')) {
            return { rows: recentCallRows() };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { userId: 'owner-1', role: 'global_admin' },
      ),
  };
  const service = new AdminService({}, authStub, {}, {});
  const calls = await service.listOrganizationRecentCalls(
    'jwt-dono',
    OTHER_TENANT,
    undefined,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].answeredByName, 'Marcio');
  assert.deepEqual(seen[1].params, [OTHER_TENANT, 30]);
});

test('AdminService.listOrganizationRecentCalls: imóvel inexistente responde 404', async () => {
  const authStub = {
    withOwnerValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text) => {
          if (text.includes('admin:require-active-organization')) {
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { userId: 'owner-1', role: 'global_admin' },
      ),
  };
  const service = new AdminService({}, authStub, {}, {});
  await assert.rejects(
    () =>
      service.listOrganizationRecentCalls('jwt-dono', OTHER_TENANT, undefined),
    (error) => error instanceof NotFoundException,
  );
});
