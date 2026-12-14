import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { HttpException } from '@nestjs/common';

import { validateBackendEnv } from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import {
  AuthSwitchService,
  validateSwitchInput,
} from '../dist/core/auth/auth-switch.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import { RefreshTokenService } from '../dist/core/auth/refresh-token.service.js';
import { PushService } from '../dist/core/push/push.service.js';
import { AuthLoginService } from '../dist/core/auth/auth-login.service.js';
import { hashPassword } from '../dist/core/auth/password-hash.js';
import { CallsGateway } from '../dist/core/calls/calls.gateway.js';
import { buildIncomingCallData } from '../dist/core/push/firebase-messaging.service.js';

// Seletor de imóvel: o mesmo e-mail é morador da residência e
// administrador da casa de temporada. Estes testes exercitam os
// serviços reais contra um banco em memória que interpreta as
// consultas parametrizadas (o SQL em si é conferido por texto onde
// a regra é estrutural, ex.: tokens push sem filtro de tenant).

const RESIDENCE = '11111111-1111-4111-8111-111111111111';
const SEASONAL = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '33333333-3333-4333-8333-333333333333';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_USER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeStore() {
  return {
    users: [
      {
        id: USER,
        status: 'active',
        is_global_admin: false,
        full_name: 'Cliente Dual',
        email: 'dual-teste@moravoz.local',
      },
      {
        id: OTHER_USER,
        status: 'active',
        is_global_admin: false,
        full_name: 'Outra Pessoa',
        email: 'outra@moravoz.local',
      },
      {
        id: OWNER,
        status: 'active',
        is_global_admin: true,
        full_name: 'Dono MoraVoz',
        email: 'dono@moravoz.local',
      },
    ],
    memberships: [
      {
        tenant_id: RESIDENCE,
        user_id: USER,
        role: 'resident',
        unit_id: UNIT,
        status: 'active',
        organization_name: 'Residencia Dual Teste',
        organization_type: 'residence',
        organization_status: 'active',
        unit_code: 'UNICA',
        unit_block_label: null,
      },
      {
        tenant_id: SEASONAL,
        user_id: USER,
        role: 'org_admin',
        unit_id: null,
        status: 'active',
        organization_name: 'Temporada Dual Teste',
        organization_type: 'seasonal_house',
        organization_status: 'active',
        unit_code: null,
        unit_block_label: null,
      },
      {
        // Vínculo de OUTRA pessoa: nunca pode ser destino da troca.
        tenant_id: FOREIGN,
        user_id: OTHER_USER,
        role: 'resident',
        unit_id: UNIT,
        status: 'active',
        organization_name: 'Casa de Outra Pessoa',
        organization_type: 'residence',
        organization_status: 'active',
        unit_code: '101',
        unit_block_label: null,
      },
    ],
    refreshTokens: [],
    pushTokens: [
      // Token registado com a sessão na casa de temporada: a
      // chamada da residência tem de tocar na mesma.
      { tenant_id: SEASONAL, user_id: USER, token: 'fcm-dual' },
      { tenant_id: FOREIGN, user_id: OTHER_USER, token: 'fcm-outra' },
    ],
    queries: [],
  };
}

function activeMembership(store, tenantId, userId, role) {
  return store.memberships.find(
    (m) =>
      m.tenant_id === tenantId &&
      m.user_id === userId &&
      m.role === role &&
      m.status === 'active' &&
      m.organization_status === 'active',
  );
}

function makeExecutor(store) {
  return {
    async query(text, params = []) {
      store.queries.push({ text, params });
      if (text.includes('FROM moravoz_core.users WHERE email')) {
        const user = store.users.find((u) => u.email === params[0]);
        return {
          rows: user
            ? [
                {
                  id: user.id,
                  email: user.email,
                  password_hash: user.password_hash ?? null,
                  status: user.status,
                  is_global_admin: user.is_global_admin,
                },
              ]
            : [],
          rowCount: user ? 1 : 0,
        };
      }
      if (text.includes('FROM moravoz_core.users') && text.includes('WHERE id')) {
        const user = store.users.find((u) => u.id === params[0]);
        return {
          rows: user
            ? [
                {
                  status: user.status,
                  is_global_admin: user.is_global_admin,
                  full_name: user.full_name,
                  email: user.email,
                },
              ]
            : [],
          rowCount: user ? 1 : 0,
        };
      }
      if (text.includes('AS organization_name')) {
        const rows = store.memberships
          .filter(
            (m) =>
              m.user_id === params[0] &&
              m.status === 'active' &&
              m.organization_status === 'active',
          )
          .map((m) => ({ ...m }));
        return { rows, rowCount: rows.length };
      }
      if (text.includes('FROM moravoz_core.push_tokens')) {
        const [tenantId, targetUserId, targetUnitId, excludeUserId] = params;
        const candidates =
          targetUserId !== null
            ? [targetUserId]
            : store.memberships
                .filter(
                  (m) =>
                    m.tenant_id === tenantId &&
                    m.unit_id === targetUnitId &&
                    m.status === 'active' &&
                    (m.role === 'resident' || m.role === 'resident_owner'),
                )
                .map((m) => m.user_id);
        const rows = store.pushTokens
          .filter(
            (p) =>
              candidates.includes(p.user_id) && p.user_id !== excludeUserId,
          )
          .map((p) => ({ token: p.token }));
        return { rows, rowCount: rows.length };
      }
      if (text.includes('FROM moravoz_core.organization_memberships')) {
        // Sessão atual (4 params, com unidade) ou destino (3 params).
        const [tenantId, userId, role, unitId] = params;
        const membership = activeMembership(store, tenantId, userId, role);
        const ok =
          membership &&
          (params.length < 4 || (membership.unit_id ?? null) === (unitId ?? null));
        return {
          rows: ok ? [{ unit_id: membership.unit_id }] : [],
          rowCount: ok ? 1 : 0,
        };
      }
      if (text.includes('SELECT name, organization_type')) {
        const membership = store.memberships.find(
          (m) => m.tenant_id === params[0],
        );
        return {
          rows: membership
            ? [
                {
                  name: membership.organization_name,
                  organization_type: membership.organization_type,
                  logo_url: null,
                  entrance_photo_url: null,
                },
              ]
            : [],
          rowCount: membership ? 1 : 0,
        };
      }
      if (text.startsWith('UPDATE moravoz_core.refresh_tokens')) {
        const [tokenHash, userId, replacedBy] = params;
        const row = store.refreshTokens.find(
          (r) =>
            r.token_hash === tokenHash &&
            r.user_id === userId &&
            r.revoked_at === null,
        );
        if (!row) {
          return { rows: [], rowCount: 0 };
        }
        row.revoked_at = new Date().toISOString();
        row.replaced_by_token_hash = replacedBy;
        return { rows: [{ family_id: row.family_id }], rowCount: 1 };
      }
      if (text.includes('INSERT INTO moravoz_core.refresh_tokens')) {
        const [tenant_id, user_id, token_hash, family_id] = params;
        store.refreshTokens.push({
          tenant_id,
          user_id,
          token_hash,
          family_id,
          revoked_at: null,
          replaced_by_token_hash: null,
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function makeStack(store) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const config = validateBackendEnv({
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '1',
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'test-password',
    DATABASE_SSL_MODE: 'disable',
    DATABASE_POOL_MAX: '5',
    AUTH_JWT_ISSUER: 'moravoz',
    AUTH_JWT_AUDIENCE: 'moravoz',
    AUTH_JWT_TTL_SECONDS: '900',
    AUTH_JWT_PUBLIC_JWK: JSON.stringify({
      ...publicKey.export({ format: 'jwk' }),
      kid: 'test-kid-selector',
    }),
    AUTH_JWT_PRIVATE_KEY_PEM: privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
  });
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const executor = makeExecutor(store);
  const databaseAccess = {
    withCredentialLookup: async (operation) => operation(executor),
    withCallSystemOperation: async (operation) => operation(executor),
    withTenantTransaction: async (operation) => operation(executor),
  };
  const refreshTokenService = new RefreshTokenService(
    databaseAccess,
    tokenService,
    LoginRateLimiter.withLimits(5, 15 * 60 * 1000, 0),
    configService,
    logger,
  );
  const switchService = new AuthSwitchService(
    databaseAccess,
    tokenService,
    refreshTokenService,
    configService,
    logger,
    LoginRateLimiter.withLimits(5, 15 * 60 * 1000, 0),
  );
  const sessionService = new AuthSessionService(
    tokenService,
    databaseAccess,
    new AuthContextService(),
    tenantContext,
  );
  const pushService = new PushService(
    databaseAccess,
    sessionService,
    { sendIncomingCallMessage: async () => ({}) },
    logger,
  );
  const loginService = new AuthLoginService(
    databaseAccess,
    tokenService,
    LoginRateLimiter.withLimits(5, 15 * 60 * 1000, 0),
    configService,
    logger,
    refreshTokenService,
  );
  return {
    tokenService,
    switchService,
    sessionService,
    pushService,
    refreshTokenService,
    loginService,
    logger,
  };
}

function residentToken(tokenService) {
  return tokenService.signAuthToken({
    userId: USER,
    tenantId: RESIDENCE,
    role: 'resident',
    unitId: UNIT,
  });
}

test('validateSwitchInput: aceita tenant+papel e rejeita formato inválido com 400', () => {
  assert.deepEqual(
    validateSwitchInput({ tenantId: SEASONAL.toUpperCase(), role: 'org_admin' }),
    { tenantId: SEASONAL, role: 'org_admin', refreshToken: null },
  );
  for (const body of [
    null,
    {},
    { tenantId: 'não-uuid', role: 'resident' },
    { tenantId: SEASONAL, role: 'global_admin' },
    { tenantId: SEASONAL, role: 'papel-inventado' },
    { tenantId: SEASONAL },
    { role: 'resident' },
  ]) {
    assert.throws(
      () => validateSwitchInput(body),
      (error) => error instanceof HttpException && error.getStatus() === 400,
    );
  }
});

test('switch: vínculo próprio ativo emite sessão do imóvel de destino e roda o refresh na mesma família', async () => {
  const store = makeStore();
  const { tokenService, switchService, refreshTokenService } = makeStack(store);

  // Refresh da sessão atual (residência), como o login o guardaria.
  const current = refreshTokenService.createRefreshToken();
  store.refreshTokens.push({
    tenant_id: RESIDENCE,
    user_id: USER,
    token_hash: current.tokenHash,
    family_id: current.familyId,
    revoked_at: null,
    replaced_by_token_hash: null,
  });

  const result = await switchService.switchProperty(
    residentToken(tokenService),
    { tenantId: SEASONAL, role: 'org_admin', refreshToken: current.token },
  );
  assert.equal(result.tenantId, SEASONAL);
  assert.equal(result.role, 'org_admin');
  assert.equal(result.unitId, null);
  assert.ok(result.refreshToken);

  const session = tokenService.verifyAuthToken(result.token);
  assert.equal(session.userId, USER);
  assert.equal(session.tenantId, SEASONAL);
  assert.equal(session.role, 'org_admin');

  // O refresh antigo morreu (revogado com sucessor) e o novo ficou
  // na mesma família, já no tenant de destino.
  const oldRow = store.refreshTokens.find(
    (r) => r.token_hash === current.tokenHash,
  );
  assert.ok(oldRow.revoked_at !== null);
  assert.ok(oldRow.replaced_by_token_hash);
  const newRow = store.refreshTokens.find(
    (r) =>
      r.token_hash === RefreshTokenService.hashRefreshToken(result.refreshToken),
  );
  assert.equal(newRow.family_id, current.familyId);
  assert.equal(newRow.tenant_id, SEASONAL);
  assert.equal(newRow.revoked_at, null);

  // E volta: da casa de temporada para a residência como morador.
  const back = await switchService.switchProperty(result.token, {
    tenantId: RESIDENCE,
    role: 'resident',
    refreshToken: result.refreshToken,
  });
  assert.equal(back.tenantId, RESIDENCE);
  assert.equal(back.role, 'resident');
  assert.equal(back.unitId, UNIT);
});

test('switch: vínculo de outra pessoa, papel que não tem e imóvel inexistente dão o mesmo 404 genérico', async () => {
  const store = makeStore();
  const { tokenService, switchService } = makeStack(store);
  const token = residentToken(tokenService);

  for (const input of [
    // Imóvel onde só outra pessoa é moradora.
    { tenantId: FOREIGN, role: 'resident', refreshToken: null },
    // Papel que o utilizador não tem nesse imóvel.
    { tenantId: SEASONAL, role: 'resident', refreshToken: null },
    { tenantId: RESIDENCE, role: 'org_admin', refreshToken: null },
    // Imóvel que não existe.
    {
      tenantId: '99999999-9999-4999-8999-999999999999',
      role: 'resident',
      refreshToken: null,
    },
  ]) {
    await assert.rejects(
      () => switchService.switchProperty(token, input),
      (error) =>
        error instanceof HttpException &&
        error.getStatus() === 404 &&
        error.message === 'Imóvel não encontrado.',
    );
  }
  // Nada foi emitido nas recusas.
  assert.equal(store.refreshTokens.length, 0);
});

test('switch: vínculo de destino inativo ou organização arquivada dão 404', async () => {
  const store = makeStore();
  const { tokenService, switchService } = makeStack(store);
  const token = residentToken(tokenService);

  store.memberships[1].status = 'revoked';
  await assert.rejects(
    () =>
      switchService.switchProperty(token, {
        tenantId: SEASONAL,
        role: 'org_admin',
        refreshToken: null,
      }),
    (error) => error instanceof HttpException && error.getStatus() === 404,
  );

  store.memberships[1].status = 'active';
  store.memberships[1].organization_status = 'archived';
  await assert.rejects(
    () =>
      switchService.switchProperty(token, {
        tenantId: SEASONAL,
        role: 'org_admin',
        refreshToken: null,
      }),
    (error) => error instanceof HttpException && error.getStatus() === 404,
  );
});

test('switch: proprietário (global_admin) recebe 404 genérico; marca retirada é 401', async () => {
  const store = makeStore();
  const { tokenService, switchService } = makeStack(store);
  const ownerToken = tokenService.signAuthToken({
    userId: OWNER,
    tenantId: null,
    role: 'global_admin',
  });

  await assert.rejects(
    () =>
      switchService.switchProperty(ownerToken, {
        tenantId: RESIDENCE,
        role: 'resident',
        refreshToken: null,
      }),
    (error) => error instanceof HttpException && error.getStatus() === 404,
  );

  store.users.find((u) => u.id === OWNER).is_global_admin = false;
  await assert.rejects(
    () =>
      switchService.switchProperty(ownerToken, {
        tenantId: RESIDENCE,
        role: 'resident',
        refreshToken: null,
      }),
    (error) => error.code === 'INVALID_AUTH_TOKEN',
  );
});

test('switch: sessão atual com vínculo revogado é 401 (não troca a partir de sessão morta)', async () => {
  const store = makeStore();
  const { tokenService, switchService } = makeStack(store);
  const token = residentToken(tokenService);
  store.memberships[0].status = 'revoked';

  await assert.rejects(
    () =>
      switchService.switchProperty(token, {
        tenantId: SEASONAL,
        role: 'org_admin',
        refreshToken: null,
      }),
    (error) => error.code === 'INVALID_AUTH_TOKEN',
  );
});

test('GET /auth/me (validateSessionInDbNeon) traz memberships com nome, tipo e papel de todos os vínculos ativos', async () => {
  const store = makeStore();
  const { tokenService, sessionService } = makeStack(store);

  const view = await sessionService.validateSessionInDbNeon(
    residentToken(tokenService),
  );
  assert.equal(view.tenantId, RESIDENCE);
  assert.equal(view.role, 'resident');
  assert.equal(view.organizationName, 'Residencia Dual Teste');
  assert.deepEqual(view.memberships, [
    {
      tenantId: RESIDENCE,
      organizationName: 'Residencia Dual Teste',
      organizationType: 'residence',
      role: 'resident',
      unitId: UNIT,
      unitName: 'UNICA',
      unitBlockLabel: null,
    },
    {
      tenantId: SEASONAL,
      organizationName: 'Temporada Dual Teste',
      organizationType: 'seasonal_house',
      role: 'org_admin',
      unitId: null,
      unitName: null,
      unitBlockLabel: null,
    },
  ]);

  // Vínculo revogado sai da lista (o seletor não o mostra).
  store.memberships[1].status = 'revoked';
  const after = await sessionService.validateSessionInDbNeon(
    residentToken(tokenService),
  );
  assert.equal(after.memberships.length, 1);
});

test('push: token registado noutro imóvel do mesmo morador é encontrado; candidatos continuam presos ao tenant da chamada', async () => {
  const store = makeStore();
  const { pushService } = makeStack(store);

  // Chamada para a unidade da residência, sem alvo dirigido: o
  // token está registado no tenant da casa de temporada (sessão
  // atual do aparelho) e tem de ser encontrado na mesma.
  const tokens = await pushService.findTokensForCall(RESIDENCE, null, UNIT);
  assert.deepEqual(tokens, ['fcm-dual']);

  // O SQL não filtra tokens por tenant, mas a seleção de
  // candidatos continua filtrada pelo tenant da chamada.
  const sql = store.queries.at(-1).text;
  assert.ok(!sql.includes('p.tenant_id'), 'tokens não filtram por tenant');
  assert.ok(sql.includes('m.tenant_id = $1'), 'candidatos presos ao tenant');

  // Chamada de outro imóvel onde o dual não é candidato: nenhum
  // token dele (nem o da outra pessoa sem ser candidata da unidade).
  const foreignTokens = await pushService.findTokensForCall(
    FOREIGN,
    null,
    'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  );
  assert.deepEqual(foreignTokens, []);

  // Quem atendeu é excluído do push que apaga o toque.
  const excluded = await pushService.findTokensForCall(
    RESIDENCE,
    null,
    UNIT,
    USER,
  );
  assert.deepEqual(excluded, []);
});

test('push: data da chamada traz o tenantId para o app trocar de sessão', () => {
  const data = buildIncomingCallData({
    tenantId: RESIDENCE,
    callId: 'call-1',
    roomId: 'call-abcdef',
    visitorName: 'Visitante',
    unitCode: 'UNICA',
    organizationName: 'Residencia Dual Teste',
    targetUserId: null,
    createdAt: '2026-12-14T15:00:00.000Z',
  });
  assert.equal(data.tenantId, RESIDENCE);
  assert.ok(Object.values(data).every((value) => typeof value === 'string'));
});

test('login sem papel com dois vínculos devolve seleção com nome, tipo e papel (409) sem contar como falha', async () => {
  const store = makeStore();
  store.users[0].password_hash = await hashPassword('Senha-Forte-123!');
  const { loginService } = makeStack(store);

  const result = await loginService.login(
    {
      email: 'dual-teste@moravoz.local',
      password: 'Senha-Forte-123!',
      tenantId: null,
      role: null,
    },
    '1.2.3.4',
  );
  assert.equal(result.requiresTenantSelection, true);
  assert.deepEqual(
    result.memberships.map((m) => [
      m.organizationName,
      m.organizationType,
      m.role,
    ]),
    [
      ['Residencia Dual Teste', 'residence', 'resident'],
      ['Temporada Dual Teste', 'seasonal_house', 'org_admin'],
    ],
  );

  // Repetir a escolha (senha certa + 409) não queima o rate-limit:
  // várias seleções seguidas continuam a responder seleção, nunca 429.
  for (let i = 0; i < 6; i += 1) {
    const again = await loginService.login(
      {
        email: 'dual-teste@moravoz.local',
        password: 'Senha-Forte-123!',
        tenantId: null,
        role: null,
      },
      '1.2.3.4',
    );
    assert.equal(again.requiresTenantSelection, true);
  }

  // E com o imóvel escolhido entra direto nesse papel.
  const chosen = await loginService.login(
    {
      email: 'dual-teste@moravoz.local',
      password: 'Senha-Forte-123!',
      tenantId: SEASONAL,
      role: 'org_admin',
    },
    '1.2.3.4',
  );
  assert.equal(chosen.tenantId, SEASONAL);
  assert.equal(chosen.role, 'org_admin');
});

test('gateway: socket no modo casa de temporada junta a sala de morador da residência', async () => {
  const store = makeStore();
  const { tokenService, sessionService, logger } = makeStack(store);
  const gateway = new CallsGateway(
    {},
    tokenService,
    sessionService,
    logger,
    {},
  );
  const joined = [];
  const socket = {
    data: undefined,
    rooms: new Set(),
    join: async (room) => {
      joined.push(room);
      socket.rooms.add(room);
    },
  };
  const seasonalToken = tokenService.signAuthToken({
    userId: USER,
    tenantId: SEASONAL,
    role: 'org_admin',
  });
  await gateway.handleConnection({
    handshake: { auth: { token: seasonalToken } },
    data: undefined,
    rooms: socket.rooms,
    join: socket.join,
    disconnect: () => {
      throw new Error('socket não devia ser desligado');
    },
  });
  assert.ok(joined.includes(`tenant:${SEASONAL}`));
  assert.ok(joined.includes(`user:${SEASONAL}:${USER}`));
  // O toque da residência chega a esta sala mesmo em modo seasonal.
  assert.ok(joined.includes(`user:${RESIDENCE}:${USER}`));
  // Sem a sala tenant: da residência (resolved de recurso não vaza).
  assert.ok(!joined.includes(`tenant:${RESIDENCE}`));
});
