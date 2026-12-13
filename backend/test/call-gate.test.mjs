import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

import {
  endTransitionFor,
  generateGuestSessionToken,
  generateWebrtcRoomId,
  hashGuestSessionToken,
  isValidGuestSessionTokenFormat,
  isValidSignalPayload,
  isValidWebrtcRoomId,
  RING_TIMEOUT_MS,
} from '../dist/core/calls/call-token.js';
import { CallService } from '../dist/core/calls/call.service.js';
import {
  canOpenGate,
  GateService,
} from '../dist/core/gate/gate.service.js';
import { DisabledGateCommandPublisher } from '../dist/core/gate/gate-command-publisher.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

test('generateGuestSessionToken: 43 caracteres base64url, único em cada chamada', () => {
  const first = generateGuestSessionToken();
  const second = generateGuestSessionToken();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  assert.equal(isValidGuestSessionTokenFormat(first), true);
});

test('hashGuestSessionToken: SHA-256 em hexadecimal (64 caracteres), determinístico', () => {
  const token = generateGuestSessionToken();
  const hash = hashGuestSessionToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, createHash('sha256').update(token, 'utf8').digest('hex'));
  assert.equal(hashGuestSessionToken(token), hash);
  assert.equal(isValidGuestSessionTokenFormat('curto'), false);
  assert.equal(isValidGuestSessionTokenFormat(''), false);
  assert.equal(isValidGuestSessionTokenFormat(null), false);
});

test('generateWebrtcRoomId: prefixo call- dentro do formato da tabela', () => {
  const roomId = generateWebrtcRoomId();
  assert.match(roomId, /^call-[0-9a-f]{24}$/);
  assert.equal(isValidWebrtcRoomId(roomId), true);
  assert.equal(isValidWebrtcRoomId('call-'), false);
  assert.equal(isValidWebrtcRoomId('sala com espaços'), false);
  assert.equal(isValidWebrtcRoomId(null), false);
});

test('RING_TIMEOUT_MS: o toque expira ao fim de 60 segundos', () => {
  assert.equal(RING_TIMEOUT_MS, 60_000);
});

test('isValidSignalPayload: aceita oferta/resposta/ICE e recusa o resto', () => {
  assert.equal(
    isValidSignalPayload({ type: 'offer', data: { type: 'offer', sdp: 'v=0' } }),
    true,
  );
  assert.equal(
    isValidSignalPayload({ type: 'ice-candidate', data: { candidate: 'a' } }),
    true,
  );
  assert.equal(isValidSignalPayload({ type: 'video', data: {} }), false);
  assert.equal(isValidSignalPayload({ type: 'offer' }), false);
  assert.equal(isValidSignalPayload({ data: {} }), false);
  assert.equal(isValidSignalPayload(null), false);
  assert.equal(isValidSignalPayload('offer'), false);
  assert.equal(
    isValidSignalPayload({ type: 'offer', data: { sdp: 'x'.repeat(20_000) } }),
    false,
  );
});

test('endTransitionFor: matriz de encerramento (ringing/answered x visitante/morador)', () => {
  assert.deepEqual(endTransitionFor('ringing', 'guest'), {
    status: 'canceled',
    endReason: 'caller_hangup',
  });
  assert.deepEqual(endTransitionFor('ringing', 'resident'), {
    status: 'canceled',
    endReason: 'rejected',
  });
  assert.deepEqual(endTransitionFor('answered', 'guest'), {
    status: 'ended',
    endReason: 'caller_hangup',
  });
  assert.deepEqual(endTransitionFor('answered', 'resident'), {
    status: 'ended',
    endReason: 'callee_hangup',
  });
  assert.equal(endTransitionFor('ended', 'guest'), null);
  assert.equal(endTransitionFor('canceled', 'resident'), null);
  assert.equal(endTransitionFor('missed', 'guest'), null);
});

test('canOpenGate: papéis base em qualquer imóvel; org_admin só em casa de temporada', () => {
  for (const role of ['resident_owner', 'resident', 'syndic', 'doorman']) {
    assert.equal(canOpenGate(role), true);
    assert.equal(canOpenGate(role, 'condominium'), true);
    assert.equal(canOpenGate(role, 'seasonal_house'), true);
  }
  // Decisão de Marcio (2026-12-13): o gestor da casa de temporada
  // ganha o botão Abrir Portão; o org_admin de condomínio/residência
  // continua sem permissão, e sem tipo provado também é negado.
  assert.equal(canOpenGate('org_admin', 'seasonal_house'), true);
  assert.equal(canOpenGate('org_admin', 'condominium'), false);
  assert.equal(canOpenGate('org_admin', 'residence'), false);
  assert.equal(canOpenGate('org_admin'), false);
  assert.equal(canOpenGate('org_admin', null), false);
  for (const role of ['technician', 'dependent']) {
    assert.equal(canOpenGate(role), false);
    assert.equal(canOpenGate(role, 'seasonal_house'), false);
  }
});

test('DisabledGateCommandPublisher: nunca publica e explica o motivo', async () => {
  const loggerStub = {
    warn: () => undefined,
    info: () => undefined,
    error: () => undefined,
  };
  const publisher = new DisabledGateCommandPublisher(loggerStub);
  const result = await publisher.publishGateCommand({
    commandId: 'cmd-1',
    tenantId: TENANT,
    deviceCode: 'portao-principal-teste',
    relayChannel: 1,
    pulseDurationMs: 1000,
  });
  assert.deepEqual(result, {
    published: false,
    reason: 'mqtt_not_configured',
  });
});

function fakeExecutor(handler) {
  return {
    query: async (text, params) => handler(text, params),
  };
}

const INVITATION = {
  invitationId: 'inv-1',
  tenantId: TENANT,
  unitId: UNIT,
  organizationName: 'Condomínio Teste',
  unitCode: '101',
};

test('CallService.createCall: cria a chamada em ringing e devolve o token uma só vez', async () => {
  const seenInserts = [];
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.qr_call_points')) {
            return { rows: [{ id: 'qr-1', default_gate_device_id: null }] };
          }
          if (text.includes('INSERT INTO moravoz_core.call_sessions')) {
            seenInserts.push(params);
            return {
              rows: [{ id: 'call-1', ring_started_at: new Date() }],
            };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
  const guestStub = {
    lookupUsableInvitation: async () => INVITATION,
    resolveInvitationUnit: async () => ({
      invitationId: INVITATION.invitationId,
      tenantId: INVITATION.tenantId,
      unitId: INVITATION.unitId,
      organizationName: INVITATION.organizationName,
      unitCode: INVITATION.unitCode,
    }),
    listRingCandidateUserIds: async () => [USER],
  };
  const service = new CallService(dbStub, {}, guestStub);
  const created = await service.createCall('convite-valido-123456', 'Maria Silva');
  assert.equal(created.callId, 'call-1');
  assert.match(created.roomId, /^call-[0-9a-f]{24}$/);
  assert.equal(created.status, 'ringing');
  assert.equal(created.ringTimeoutSeconds, 60);
  assert.equal(created.tenantId, TENANT);
  assert.equal(created.visitorName, 'Maria Silva');
  // O INSERT guardou o hash do token devolvido — nunca o token puro —
  // e nenhum morador-alvo (chamada para a unidade).
  assert.equal(seenInserts.length, 1);
  assert.equal(seenInserts[0][3], null);
  assert.equal(
    seenInserts[0][4],
    hashGuestSessionToken(created.guestSessionToken),
  );
});

test('CallService.createCall: nome inválido responde 400 e convite inválido responde 404', async () => {
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(fakeExecutor(async () => ({ rows: [] }))),
  };
  const noInvitation = {
    lookupUsableInvitation: async () => null,
    resolveInvitationUnit: async () => {
      throw new NotFoundException('Convite inválido ou expirado.');
    },
  };
  const service = new CallService(dbStub, {}, noInvitation);
  await assert.rejects(
    () => service.createCall('convite-valido-123456', 'A'),
    (error) => error instanceof BadRequestException,
  );
  await assert.rejects(
    () => service.createCall('convite-invalido', 'Maria Silva'),
    (error) => error instanceof NotFoundException,
  );
});

test('CallService.createCall: sem ponto QR configurado responde 409', async () => {
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(
        fakeExecutor(async (text) => {
          if (text.includes('FROM moravoz_core.qr_call_points')) {
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
  const guestStub = {
    lookupUsableInvitation: async () => INVITATION,
    resolveInvitationUnit: async () => ({
      invitationId: INVITATION.invitationId,
      tenantId: INVITATION.tenantId,
      unitId: INVITATION.unitId,
      organizationName: INVITATION.organizationName,
      unitCode: INVITATION.unitCode,
    }),
    listRingCandidateUserIds: async () => [USER],
  };
  const service = new CallService(dbStub, {}, guestStub);
  await assert.rejects(
    () => service.createCall('convite-valido-123456', 'Maria Silva'),
    (error) => error instanceof ConflictException,
  );
});

test('CallService.createCall: com morador válido, grava o alvo e devolve-o', async () => {
  const seenInserts = [];
  const residentId = '11111111-2222-3333-4444-555555555555';
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.qr_call_points')) {
            return { rows: [{ id: 'qr-1', default_gate_device_id: null }] };
          }
          if (text.includes('INSERT INTO moravoz_core.call_sessions')) {
            seenInserts.push(params);
            return {
              rows: [{ id: 'call-1', ring_started_at: new Date() }],
            };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
  const guestStub = {
    lookupUsableInvitation: async () => INVITATION,
    resolveInvitationUnit: async () => ({
      invitationId: INVITATION.invitationId,
      tenantId: INVITATION.tenantId,
      unitId: INVITATION.unitId,
      organizationName: INVITATION.organizationName,
      unitCode: INVITATION.unitCode,
    }),
    isUnitResident: async () => true,
  };
  const service = new CallService(dbStub, {}, guestStub);
  const created = await service.createCall(
    'convite-valido-123456',
    'Visitante',
    residentId,
  );
  assert.equal(created.targetUserId, residentId);
  assert.equal(seenInserts.length, 1);
  assert.equal(seenInserts[0][3], residentId);
});

test('CallService.createCall: morador de outra unidade responde 400', async () => {
  const dbStub = {
    withGuestPublicOperation: async (operation) =>
      operation(fakeExecutor(async () => ({ rows: [] }))),
  };
  const guestStub = {
    lookupUsableInvitation: async () => INVITATION,
    resolveInvitationUnit: async () => ({
      invitationId: INVITATION.invitationId,
      tenantId: INVITATION.tenantId,
      unitId: INVITATION.unitId,
      organizationName: INVITATION.organizationName,
      unitCode: INVITATION.unitCode,
    }),
    isUnitResident: async () => false,
  };
  const service = new CallService(dbStub, {}, guestStub);
  await assert.rejects(
    () =>
      service.createCall(
        'convite-valido-123456',
        'Visitante',
        '99999999-8888-7777-6666-555555555555',
      ),
    (error) => error instanceof BadRequestException,
  );
});

test('CallService.answerCall: segundo atendimento recebe 409 (atendimento único)', async () => {
  const session = {
    tenantId: TENANT,
    userId: USER,
    role: 'resident',
    unitId: UNIT,
  };
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1', role: 'resident', unit_id: UNIT }] };
          }
          if (text.includes("SET status = 'answered'")) {
            return { rows: [] };
          }
          if (text.includes('FROM moravoz_core.call_sessions')) {
            return {
              rows: [
                {
                  id: 'call-1',
                  tenant_id: TENANT,
                  qr_call_point_id: 'qr-1',
                  target_unit_id: UNIT,
                  target_user_id: null,
                  answered_by_user_id: 'outro-morador',
                  status: 'answered',
                  visitor_display_name: 'Maria Silva',
                  webrtc_room_id: 'call-abcdefabcdefabcdefabcdef',
                  unit_code: '101',
                  unit_block: 'A',
                },
              ],
            };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        session,
      ),
  };
  const service = new CallService({}, authStub, {});
  await assert.rejects(
    () => service.answerCall('jwt-de-teste', 'call-1'),
    (error) =>
      error instanceof ConflictException &&
      /já foi atendida/.test(error.message),
  );
});

test('CallService.markMissed: marca ringing como missed e devolve null quando já mudou', async () => {
  let calls = 0;
  const dbStub = {
    withCallSystemOperation: async (operation) =>
      operation(
        fakeExecutor(async () => {
          calls += 1;
          return calls === 1
            ? {
                rows: [
                  {
                    id: 'call-1',
                    tenant_id: TENANT,
                    webrtc_room_id: 'call-abcdefabcdefabcdefabcdef',
                    target_unit_id: UNIT,
                    target_user_id: null,
                  },
                ],
              }
            : { rows: [] };
        }),
      ),
  };
  const service = new CallService(dbStub, {}, {});
  const missed = await service.markMissed('call-1');
  assert.deepEqual(missed, {
    callId: 'call-1',
    roomId: 'call-abcdefabcdefabcdefabcdef',
    tenantId: TENANT,
    status: 'missed',
    endReason: 'timeout',
    targetUnitId: UNIT,
    targetUserId: null,
  });
  assert.equal(await service.markMissed('call-1'), null);
});

test('GateService.openGate: papel sem permissão recebe 403', async () => {
  const session = {
    tenantId: TENANT,
    userId: USER,
    role: 'dependent',
    unitId: UNIT,
  };
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(fakeExecutor(async () => ({ rows: [] })), session),
  };
  const service = new GateService({}, authStub, {});
  await assert.rejects(
    () => service.openGate('jwt-de-teste', {}),
    (error) => error instanceof ForbiddenException,
  );
});

test('GateService.openGate: regista device_offline e devolve o comando auditado', async () => {
  const session = {
    tenantId: TENANT,
    userId: USER,
    role: 'syndic',
    unitId: null,
  };
  const inserts = [];
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1', role: 'syndic', unit_id: UNIT }] };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            return {
              rows: [
                {
                  id: 'dev-1',
                  device_code: 'portao-principal-teste',
                  relay_channel: 1,
                  pulse_duration_ms: 1000,
                  status: 'provisioning',
                },
              ],
            };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            inserts.push(params);
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        session,
      ),
  };
  const publisherStub = {
    publishGateCommand: async () => ({
      published: false,
      reason: 'mqtt_not_configured',
    }),
  };
  const service = new GateService({}, authStub, publisherStub);
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(result.result, 'device_offline');
  assert.equal(result.resultCode, 'device_offline_no_mqtt');
  assert.equal(result.gateDeviceId, 'dev-1');
  assert.equal(result.deviceCode, 'portao-principal-teste');
  assert.match(
    result.commandId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
  assert.match(result.message, /não abriu/);
  assert.equal(inserts.length, 1);
  // O registo de auditoria guarda o mesmo commandId e o resultado honesto.
  assert.equal(inserts[0][1], result.commandId);
  assert.equal(inserts[0][10], 'device_offline');
  // Síndico sem chamada: origem web_admin (papel administrativo).
  assert.equal(inserts[0][3], 'web_admin');
});

test('GateService.openGate: morador sem chamada regista resident_app (não web_admin)', async () => {
  // Regressão 2026-12-09 (Casa LL, produção): o morador abria o portão
  // pelo botão da home e recebia 500 sempre que o pulso tinha sucesso —
  // a auditoria era inserida com trigger_source 'web_admin', que o trigger
  // validate_gate_access_log_insert rejeita para papel de morador.
  const session = {
    tenantId: TENANT,
    userId: USER,
    role: 'resident',
    unitId: UNIT,
  };
  const inserts = [];
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1', role: 'resident', unit_id: UNIT }] };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            return {
              rows: [
                {
                  id: 'dev-1',
                  device_code: 'portao-principal-teste',
                  relay_channel: 1,
                  pulse_duration_ms: 1000,
                  status: 'provisioning',
                },
              ],
            };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            inserts.push(params);
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        session,
      ),
  };
  const publisherStub = {
    publishGateCommand: async () => ({
      published: false,
      reason: 'mqtt_not_configured',
    }),
  };
  const service = new GateService({}, authStub, publisherStub);
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][3], 'resident_app');
});

// --- Gestor da casa de temporada (decisão de Marcio, 2026-12-13) ---

function seasonalManagerService({ organizationType, membershipRows, deviceRows }) {
  const session = {
    tenantId: TENANT,
    userId: USER,
    role: 'org_admin',
    unitId: null,
  };
  const inserts = [];
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organizations')) {
            return { rows: [{ organization_type: organizationType }] };
          }
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: membershipRows };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            return { rows: deviceRows };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            inserts.push(params);
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        session,
      ),
  };
  const publisherStub = {
    publishGateCommand: async () => ({
      published: false,
      reason: 'mqtt_not_configured',
    }),
  };
  return {
    service: new GateService({}, authStub, publisherStub),
    inserts,
  };
}

const SEASONAL_DEVICE = {
  id: 'dev-1',
  name: 'Portão da casa',
  device_code: 'portao-casa-temporada',
  relay_channel: 1,
  pulse_duration_ms: 1000,
  status: 'active',
};

test('GateService.openGate: gestor de casa de temporada abre o próprio portão', async () => {
  const { service, inserts } = seasonalManagerService({
    organizationType: 'seasonal_house',
    membershipRows: [{ id: 'mem-gestor' }],
    deviceRows: [SEASONAL_DEVICE],
  });
  const result = await service.openGate('jwt-de-teste', {});
  // Sem broker, o resultado continua honesto: device_offline.
  assert.equal(result.status, 'device_offline');
  assert.equal(result.gateDeviceId, 'dev-1');
  assert.equal(inserts.length, 1);
  // Origem do aplicativo e ator identificado pelo vínculo do gestor.
  assert.equal(inserts[0][3], 'resident_app');
  assert.equal(inserts[0][4], USER);
  assert.equal(inserts[0][5], 'mem-gestor');
});

test('GateService.openGate: org_admin de condomínio ou residência continua 403', async () => {
  for (const organizationType of ['condominium', 'residence']) {
    const { service, inserts } = seasonalManagerService({
      organizationType,
      membershipRows: [{ id: 'mem-admin' }],
      deviceRows: [SEASONAL_DEVICE],
    });
    await assert.rejects(
      () => service.openGate('jwt-de-teste', {}),
      (error) => error instanceof ForbiddenException,
    );
    assert.equal(inserts.length, 0);
  }
});

test('GateService.openGate: gestor seasonal não abre módulo de outro imóvel (404)', async () => {
  // A procura do módulo explícito é dentro do tenant da sessão: um
  // id de outro imóvel não devolve linha e responde 404, sem revelar.
  const { service, inserts } = seasonalManagerService({
    organizationType: 'seasonal_house',
    membershipRows: [{ id: 'mem-gestor' }],
    deviceRows: [],
  });
  await assert.rejects(
    () =>
      service.openGate('jwt-de-teste', {
        gateDeviceId: '99999999-8888-4777-8666-555555555555',
      }),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(inserts.length, 0);
});

test('GateService.openGate: gestor seasonal revogado é negado (sem vínculo ativo)', async () => {
  const { service, inserts } = seasonalManagerService({
    organizationType: 'seasonal_house',
    membershipRows: [],
    deviceRows: [SEASONAL_DEVICE],
  });
  await assert.rejects(
    () => service.openGate('jwt-de-teste', {}),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(inserts.length, 0);
});
