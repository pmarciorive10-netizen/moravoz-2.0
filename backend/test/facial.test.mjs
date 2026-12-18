import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConflictException, HttpException } from '@nestjs/common';

import {
  FacialService,
  decryptFacialTemplate,
  encryptFacialTemplate,
  parseFacialTemplateKey,
} from '../dist/core/facial/facial.service.js';
import {
  validateCreateFacialEnrollmentInput,
  validateFacialTerminalEventInput,
  validateFacialTerminalOpenInput,
} from '../dist/core/facial/facial.types.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03';
const RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const RESIDENT_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07';
const TERMINAL_USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05';
const OUTSIDER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09';
const DEVICE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const USERS = {
  [ADMIN]: { displayName: 'Ana Administradora', email: 'ana@moravoz.local' },
  [RESIDENT]: { displayName: 'Maria Moradora', email: 'maria@moravoz.local' },
  [RESIDENT_2]: { displayName: 'Pedro Morador', email: 'pedro@moravoz.local' },
  [TERMINAL_USER]: { displayName: 'Terminal Entrada', email: 'terminal@moravoz.local' },
  [OUTSIDER]: { displayName: 'Sem Vínculo', email: 'fora@moravoz.local' },
};

function template(seed = 0.1) {
  return Array.from({ length: 128 }, (_, i) => seed + i / 10000);
}

function makeStore() {
  return {
    memberships: [
      { id: randomUUID(), tenantId: TENANT, userId: ADMIN, role: 'org_admin', status: 'active' },
      { id: randomUUID(), tenantId: TENANT, userId: RESIDENT, role: 'resident', status: 'active' },
      { id: randomUUID(), tenantId: TENANT, userId: RESIDENT_2, role: 'resident', status: 'active' },
      { id: randomUUID(), tenantId: TENANT, userId: TERMINAL_USER, role: 'dependent', status: 'active' },
    ],
    enrollments: [],
    events: [],
  };
}

function makeExecutor(store) {
  return {
    async query(sql, params = []) {
      if (sql.includes('facial:active-member')) {
        const [tenantId, userId] = params;
        const membership = store.memberships.find(
          (m) => m.tenantId === tenantId && m.userId === userId && m.status === 'active',
        );
        if (!membership) return { rows: [] };
        return {
          rows: [{
            membership_id: membership.id,
            display_name: USERS[userId].displayName,
            email: USERS[userId].email,
          }],
        };
      }
      if (sql.includes('facial:revoke-previous-active')) {
        const [tenantId, userId] = params;
        for (const row of store.enrollments) {
          if (row.tenant_id === tenantId && row.user_id === userId && row.status === 'active') {
            row.status = 'revoked';
            row.template_ciphertext = null;
            row.revoked_at = new Date();
          }
        }
        return { rows: [] };
      }
      if (sql.includes('facial:insert-enrollment')) {
        const [tenantId, userId, ciphertext, modelVersion, consentVersion,
          validFrom, validUntil, createdBy] = params;
        const row = {
          id: randomUUID(),
          tenant_id: tenantId,
          user_id: userId,
          template_ciphertext: ciphertext,
          model_version: modelVersion,
          consent_version: consentVersion,
          consented_at: new Date(),
          valid_from: validFrom,
          valid_until: validUntil,
          status: 'active',
          created_by: createdBy,
          created_at: new Date(),
          revoked_at: null,
        };
        store.enrollments.push(row);
        return { rows: [{ ...row }] };
      }
      if (sql.includes('facial:list-enrollments')) {
        const [tenantId, seeAll, userId] = params;
        const rows = store.enrollments
          .filter((row) => row.tenant_id === tenantId && (seeAll || row.user_id === userId))
          .map((row) => ({
            ...row,
            display_name: USERS[row.user_id].displayName,
            email: USERS[row.user_id].email,
          }));
        return { rows };
      }
      if (sql.includes('facial:find-enrollment')) {
        const [tenantId, id] = params;
        const row = store.enrollments.find(
          (r) => r.tenant_id === tenantId && r.id === id,
        );
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.includes('facial:revoke-enrollment')) {
        const [tenantId, id] = params;
        const row = store.enrollments.find(
          (r) => r.tenant_id === tenantId && r.id === id && r.status === 'active',
        );
        if (row) {
          row.status = 'revoked';
          row.template_ciphertext = null;
          row.revoked_at = new Date();
        }
        return { rows: [] };
      }
      if (sql.includes('facial:owner-organization')) {
        return { rows: params[0] === TENANT ? [{ id: TENANT }] : [] };
      }
      if (sql.includes('facial:organization')) {
        return { rows: [{ name: 'Casa Teste', organization_type: 'residence' }] };
      }
      if (sql.includes('facial:terminal-sync')) {
        const [tenantId] = params;
        const now = Date.now();
        const rows = store.enrollments
          .filter((row) => row.tenant_id === tenantId
            && row.status === 'active'
            && (row.valid_from === null || new Date(row.valid_from).getTime() <= now)
            && (row.valid_until === null || new Date(row.valid_until).getTime() > now))
          .map((row) => ({
            ...row,
            display_name: USERS[row.user_id].displayName,
            email: USERS[row.user_id].email,
          }));
        return { rows };
      }
      if (sql.includes('facial:insert-event')) {
        const [tenantId, userId, result, score] = params;
        store.events.push({ tenantId, userId, result, score });
        return { rows: [] };
      }
      throw new Error(`SQL inesperado no mock: ${sql.slice(0, 80)}`);
    },
  };
}

function makeHarness({ gateBehavior } = {}) {
  const store = makeStore();
  const executor = makeExecutor(store);
  const sessions = {
    'token-admin': { userId: ADMIN, tenantId: TENANT, role: 'org_admin', unitId: null },
    'token-resident': { userId: RESIDENT, tenantId: TENANT, role: 'resident', unitId: null },
    'token-resident-2': { userId: RESIDENT_2, tenantId: TENANT, role: 'resident', unitId: null },
    'token-terminal': { userId: TERMINAL_USER, tenantId: TENANT, role: 'dependent', unitId: null },
  };
  const authSessionService = {
    async withNeonValidatedSession(rawToken, operation) {
      const session = sessions[rawToken];
      if (!session) {
        throw new HttpException('Sessão inválida.', 401);
      }
      return operation(executor, session);
    },
    async withOwnerValidatedSession(rawToken, operation) {
      if (rawToken !== 'token-owner') {
        throw new HttpException('Sessão inválida.', 401);
      }
      return operation(executor, {
        userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa99',
        tenantId: null,
        role: 'global_admin',
        unitId: null,
      });
    },
  };
  const gateCalls = [];
  const gateService = {
    async dispatchFacialTerminalCommand(_executor, input) {
      gateCalls.push(input);
      if (gateBehavior === 'no-module') {
        throw new ConflictException(
          'Nenhum dispositivo de portão configurado para este condomínio.',
        );
      }
      const result = gateBehavior === 'offline' ? 'device_offline' : 'dispatched';
      return {
        commandId: randomUUID(),
        gateDeviceId: input.gateDeviceId ?? DEVICE,
        result,
        status: result,
        message: result === 'dispatched' ? 'Comando enviado.' : 'Módulo offline.',
      };
    },
  };
  const service = new FacialService(authSessionService, gateService);
  return { store, service, gateCalls };
}

function withKey(fn) {
  return async () => {
    process.env.MORAVOZ_FACIAL_TEMPLATE_KEY = randomBytes(32).toString('base64');
    try {
      await fn();
    } finally {
      delete process.env.MORAVOZ_FACIAL_TEMPLATE_KEY;
    }
  };
}

function enrollmentBody(userId, overrides = {}) {
  return {
    userId,
    template: template(),
    modelVersion: 'mobilefacenet-v1',
    consentAccepted: true,
    consentVersion: 'facial-v1',
    ...overrides,
  };
}

async function assertHttpStatus(promise, status) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status, error.message);
    return true;
  });
}

test('cripto: roundtrip AES-256-GCM e AAD liga tenant+usuário', () => {
  const key = randomBytes(32);
  const stored = encryptFacialTemplate(template(), key, TENANT, RESIDENT);
  assert.ok(!stored.includes('0.1'));
  assert.deepEqual(decryptFacialTemplate(stored, key, TENANT, RESIDENT), template());
  assert.throws(() => decryptFacialTemplate(stored, key, TENANT, RESIDENT_2));
  assert.throws(() => decryptFacialTemplate(stored, randomBytes(32), TENANT, RESIDENT));
  assert.equal(parseFacialTemplateKey(undefined), null);
  assert.equal(parseFacialTemplateKey('curta'), null);
  assert.equal(parseFacialTemplateKey(key.toString('base64')).length, 32);
});

test('validação: consentimento, template e score', () => {
  assert.throws(
    () => validateCreateFacialEnrollmentInput(enrollmentBody(RESIDENT, { consentAccepted: false })),
    /consentimento/,
  );
  assert.throws(
    () => validateCreateFacialEnrollmentInput(enrollmentBody(RESIDENT, { template: [0.1, 0.2] })),
    /template/,
  );
  assert.throws(
    () => validateCreateFacialEnrollmentInput(
      enrollmentBody(RESIDENT, { template: Array(128).fill(Number.NaN) }),
    ),
    /template/,
  );
  assert.throws(
    () => validateFacialTerminalEventInput({ result: 'maybe' }),
    /result/,
  );
  assert.throws(
    () => validateFacialTerminalOpenInput({
      enrollmentId: randomUUID(), userId: RESIDENT, score: 1.5,
    }),
    /score/,
  );
});

test('cadastro: próprio usuário, ciphertext no banco, resposta sem template', withKey(async () => {
  const { store, service } = makeHarness();
  const view = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  assert.equal(view.userId, RESIDENT);
  assert.equal(view.displayName, 'Maria Moradora');
  assert.equal(view.status, 'active');
  assert.equal('template' in view, false);
  assert.equal(store.enrollments.length, 1);
  assert.ok(store.enrollments[0].template_ciphertext.startsWith('v1.'));
  assert.ok(!store.enrollments[0].template_ciphertext.includes(JSON.stringify(template())));
}));

test('cadastro: recadastro revoga o anterior e apaga o template dele', withKey(async () => {
  const { store, service } = makeHarness();
  const first = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  const second = await service.createEnrollment(
    'token-resident',
    enrollmentBody(RESIDENT, { template: template(0.2) }),
  );
  assert.notEqual(first.id, second.id);
  const actives = store.enrollments.filter((row) => row.status === 'active');
  assert.equal(actives.length, 1);
  assert.equal(actives[0].id, second.id);
  const revoked = store.enrollments.find((row) => row.id === first.id);
  assert.equal(revoked.template_ciphertext, null);
  assert.ok(revoked.revoked_at instanceof Date);
}));

test('cadastro: morador não cadastra outro; gestão cadastra; sem vínculo 404', withKey(async () => {
  const { service } = makeHarness();
  await assertHttpStatus(
    service.createEnrollment('token-resident', enrollmentBody(RESIDENT_2)),
    403,
  );
  const byAdmin = await service.createEnrollment('token-admin', enrollmentBody(RESIDENT_2));
  assert.equal(byAdmin.userId, RESIDENT_2);
  await assertHttpStatus(
    service.createEnrollment('token-admin', enrollmentBody(OUTSIDER)),
    404,
  );
}));

test('sem chave: cadastro e sync respondem 503 (fail-closed)', async () => {
  delete process.env.MORAVOZ_FACIAL_TEMPLATE_KEY;
  const { store, service } = makeHarness();
  await assertHttpStatus(
    service.createEnrollment('token-resident', enrollmentBody(RESIDENT)),
    503,
  );
  await assertHttpStatus(service.terminalSync('token-terminal'), 503);
  assert.equal(store.enrollments.length, 0);
});

test('listagem: gestão vê todos, morador só o próprio, sem template', withKey(async () => {
  const { service } = makeHarness();
  await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await service.createEnrollment('token-admin', enrollmentBody(RESIDENT_2));
  const adminList = await service.listEnrollments('token-admin');
  assert.equal(adminList.length, 2);
  const residentList = await service.listEnrollments('token-resident');
  assert.equal(residentList.length, 1);
  assert.equal(residentList[0].userId, RESIDENT);
  assert.ok(adminList.every((row) => !('template' in row)));
}));

test('revogar: outro morador 403, próprio apaga template, idempotente, 404', withKey(async () => {
  const { store, service } = makeHarness();
  const view = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await assertHttpStatus(service.revokeEnrollment('token-resident-2', view.id), 403);
  assert.deepEqual(await service.revokeEnrollment('token-resident', view.id), { revoked: true });
  assert.equal(store.enrollments[0].status, 'revoked');
  assert.equal(store.enrollments[0].template_ciphertext, null);
  assert.deepEqual(await service.revokeEnrollment('token-admin', view.id), { revoked: true });
  await assertHttpStatus(service.revokeEnrollment('token-admin', randomUUID()), 404);
}));

test('sync: só ativos dentro da validade, template decifrado, expira em 72h', withKey(async () => {
  const { service } = makeHarness();
  await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await service.createEnrollment('token-admin', enrollmentBody(RESIDENT_2, {
    validFrom: new Date(Date.now() - 3600_000).toISOString(),
    validUntil: new Date(Date.now() - 60_000).toISOString(),
  }));
  const sync = await service.terminalSync('token-terminal');
  assert.equal(sync.tenantId, TENANT);
  assert.equal(sync.organizationName, 'Casa Teste');
  assert.equal(sync.organizationType, 'residence');
  assert.equal(sync.enrollments.length, 1);
  assert.deepEqual(sync.enrollments[0].template, template());
  const ttlMs = new Date(sync.expiresAt).getTime() - new Date(sync.syncedAt).getTime();
  assert.equal(ttlMs, 72 * 3600_000);
}));

test('eventos do terminal: regista denied sem usuário', withKey(async () => {
  const { store, service } = makeHarness();
  assert.deepEqual(
    await service.recordTerminalEvent('token-terminal', { result: 'denied', score: 0.3 }),
    { recorded: true },
  );
  assert.deepEqual(store.events, [
    { tenantId: TENANT, userId: null, result: 'denied', score: 0.3 },
  ]);
}));

test('terminal/open: reconhece, regista evento e abre pelo módulo', withKey(async () => {
  const { store, service, gateCalls } = makeHarness();
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  const result = await service.terminalOpen('token-terminal', {
    enrollmentId: enrollment.id,
    userId: RESIDENT,
    score: 0.9,
    gateDeviceId: DEVICE,
  });
  assert.equal(result.opened, true);
  assert.equal(result.result, 'dispatched');
  assert.equal(result.gateDeviceId, DEVICE);
  assert.equal(gateCalls.length, 1);
  assert.equal(gateCalls[0].triggeredByUserId, RESIDENT);
  assert.ok(gateCalls[0].triggeredByMembershipId);
  assert.deepEqual(store.events, [
    { tenantId: TENANT, userId: RESIDENT, result: 'recognized', score: 0.9 },
  ]);
}));

test('terminal/open: score abaixo do limiar regista denied e não abre', withKey(async () => {
  const { store, service, gateCalls } = makeHarness();
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await assertHttpStatus(
    service.terminalOpen('token-terminal', {
      enrollmentId: enrollment.id, userId: RESIDENT, score: 0.59,
    }),
    403,
  );
  assert.equal(gateCalls.length, 0);
  assert.equal(store.events[0].result, 'denied');
}));

test('terminal/open: userId divergente, revogado e expirado não abrem', withKey(async () => {
  const { store, service, gateCalls } = makeHarness();
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await assertHttpStatus(
    service.terminalOpen('token-terminal', {
      enrollmentId: enrollment.id, userId: RESIDENT_2, score: 0.95,
    }),
    403,
  );
  await service.revokeEnrollment('token-resident', enrollment.id);
  await assertHttpStatus(
    service.terminalOpen('token-terminal', {
      enrollmentId: enrollment.id, userId: RESIDENT, score: 0.95,
    }),
    403,
  );
  const expired = await service.createEnrollment('token-admin', enrollmentBody(RESIDENT_2, {
    validUntil: new Date(Date.now() - 60_000).toISOString(),
  }));
  await assertHttpStatus(
    service.terminalOpen('token-terminal', {
      enrollmentId: expired.id, userId: RESIDENT_2, score: 0.95,
    }),
    403,
  );
  assert.equal(gateCalls.length, 0);
  assert.ok(store.events.every((event) => event.result === 'denied'));
}));

test('terminal/open: cooldown de 10s por cadastro+terminal', withKey(async () => {
  const { service, gateCalls } = makeHarness();
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  const body = { enrollmentId: enrollment.id, userId: RESIDENT, score: 0.9 };
  await service.terminalOpen('token-terminal', body);
  await assertHttpStatus(service.terminalOpen('token-terminal', body), 429);
  assert.equal(gateCalls.length, 1);
}));

test('terminal/open: sem módulo responde 409 mas regista o reconhecimento', withKey(async () => {
  const { store, service } = makeHarness({ gateBehavior: 'no-module' });
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  await assertHttpStatus(
    service.terminalOpen('token-terminal', {
      enrollmentId: enrollment.id, userId: RESIDENT, score: 0.9,
    }),
    409,
  );
  assert.equal(store.events[0].result, 'recognized');
}));

test('terminal/open: módulo offline devolve opened=false honesto', withKey(async () => {
  const { service } = makeHarness({ gateBehavior: 'offline' });
  const enrollment = await service.createEnrollment('token-resident', enrollmentBody(RESIDENT));
  const result = await service.terminalOpen('token-terminal', {
    enrollmentId: enrollment.id, userId: RESIDENT, score: 0.9,
  });
  assert.equal(result.opened, false);
  assert.equal(result.result, 'device_offline');
}));


test('proprietário: cadastra/lista/revoga em qualquer imóvel pelo perfil', withKey(async () => {
  const { service } = makeHarness();
  const created = await service.createOwnerEnrollment(
    'token-owner', TENANT, enrollmentBody(RESIDENT),
  );
  assert.equal(created.userId, RESIDENT);
  assert.equal(created.status, 'active');
  const listed = await service.listOwnerEnrollments('token-owner', TENANT);
  assert.equal(listed.length, 1);
  await service.revokeOwnerEnrollment('token-owner', TENANT, created.id);
  const after = await service.listOwnerEnrollments('token-owner', TENANT);
  assert.equal(after[0].status, 'revoked');
  await assertHttpStatus(
    service.listOwnerEnrollments('token-owner', randomUUID()), 404,
  );
  await assertHttpStatus(
    service.listOwnerEnrollments('token-resident', TENANT), 401,
  );
}));
