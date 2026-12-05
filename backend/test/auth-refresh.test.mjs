import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  BadRequestException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';

import {
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthLoginService } from '../dist/core/auth/auth-login.service.js';
import { AuthController } from '../dist/core/auth/auth.controller.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import {
  RefreshTokenService,
  validateLogoutInput,
  validateRefreshInput,
} from '../dist/core/auth/refresh-token.service.js';
import { hashPassword } from '../dist/core/auth/password-hash.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UNIT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EMAIL_A = 'teste@moravoz.local';
const EMAIL_B = 'outra@moravoz.local';
const PASSWORD = 'Senha-Forte-123!';

const GENERIC_REFRESH_FAILURE = 'Sessão expirada. Faça login novamente.';

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeTestKeyPair(kid = 'test-kid-1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid };
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { publicKey, privateKey, publicJwk, privatePem };
}

function createBaseTestEnv(keyPair, overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '1',
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'test-only-ephemeral-value',
    DATABASE_SSL_MODE: 'disable',
    DATABASE_POOL_MAX: '5',
    AUTH_JWT_ISSUER: 'moravoz',
    AUTH_JWT_AUDIENCE: 'moravoz',
    AUTH_JWT_TTL_SECONDS: '900',
    AUTH_JWT_PUBLIC_JWK: JSON.stringify(keyPair.publicJwk),
    AUTH_JWT_PRIVATE_KEY_PEM: keyPair.privatePem,
    ...overrides,
  };
}

async function makeUsers() {
  const hashA = await hashPassword(PASSWORD);
  const hashB = await hashPassword(PASSWORD);
  return [
    {
      id: USER_A,
      email: EMAIL_A,
      password_hash: hashA,
      status: 'active',
      last_login_at: null,
      memberships: [
        {
          tenant_id: TENANT_A,
          role: 'syndic',
          unit_id: null,
          membership_status: 'active',
          organization_status: 'active',
        },
      ],
    },
    {
      id: USER_B,
      email: EMAIL_B,
      password_hash: hashB,
      status: 'active',
      last_login_at: null,
      memberships: [
        {
          tenant_id: TENANT_A,
          role: 'resident',
          unit_id: UNIT_A,
          membership_status: 'active',
          organization_status: 'active',
        },
        {
          tenant_id: TENANT_B,
          role: 'syndic',
          unit_id: null,
          membership_status: 'active',
          organization_status: 'active',
        },
      ],
    },
  ];
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`
 * (mesmo padrão de `auth-login.test.mjs`, estendido com a tabela
 * `moravoz_core.refresh_tokens`): só vê dados com
 * `app.current_access_scope = 'global_admin'` e simula as escritas
 * de rotação/revogação com semântica de `rowCount`.
 */
function createFakeGlobalAdminPool(users, store, options = {}) {
  let connectCount = 0;
  let releaseCount = 0;
  let idCounter = 0;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };

  function makeClient() {
    const state = { scope: '' };

    return {
      isBroken: () => false,
      async query(text, params = []) {
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
          return { rows: [], rowCount: 0 };
        }
        if (text === 'DISCARD ALL') {
          state.scope = '';
          return { rows: [], rowCount: 0 };
        }
        if (text.startsWith('SELECT set_config($1, $2, true)')) {
          const [k1, v1, k2, v2] = params;
          if (k1 === 'app.current_access_scope') state.scope = v1;
          if (k2 === 'app.current_access_scope') state.scope = v2;
          return { rows: [{ set_config: v1 }], rowCount: 1 };
        }
        if (state.scope !== 'global_admin') {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes('FROM moravoz_core.users WHERE email')) {
          const [email] = params;
          const user = users.find((u) => u.email === email);
          if (!user) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                id: user.id,
                email: user.email,
                password_hash: user.password_hash,
                status: user.status,
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes('FROM moravoz_core.organization_memberships')) {
          // Login: 1 parâmetro (userId) -> lista de vínculos ativos.
          // Refresh: 2 parâmetros (tenantId, userId) -> vínculo desse condomínio.
          if (params.length === 1) {
            const [userId] = params;
            const user = users.find((u) => u.id === userId);
            if (!user) {
              return { rows: [], rowCount: 0 };
            }
            const rows = user.memberships
              .filter(
                (m) =>
                  m.membership_status === 'active' &&
                  m.organization_status === 'active',
              )
              .map((m) => ({
                tenant_id: m.tenant_id,
                role: m.role,
                unit_id: m.unit_id,
              }));
            return { rows, rowCount: rows.length };
          }
          const [tenantId, userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user || user.status !== 'active') {
            return { rows: [], rowCount: 0 };
          }
          const found = user.memberships.find(
            (m) =>
              m.tenant_id === tenantId &&
              m.membership_status === 'active' &&
              m.organization_status === 'active',
          );
          if (!found) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [{ role: found.role, unit_id: found.unit_id }],
            rowCount: 1,
          };
        }
        if (text.startsWith('UPDATE moravoz_core.users SET last_login_at')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) {
            return { rows: [], rowCount: 0 };
          }
          user.last_login_at = new Date().toISOString();
          return { rows: [], rowCount: 1 };
        }
        if (
          text.includes('FROM moravoz_core.refresh_tokens') &&
          text.includes('WHERE token_hash = $1')
        ) {
          const [tokenHash] = params;
          const row = store.refreshTokens.find(
            (r) => r.token_hash === tokenHash,
          );
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
        }
        if (text.includes('INSERT INTO moravoz_core.refresh_tokens')) {
          if (options.failRefreshInsert) {
            throw new Error('falha simulada no INSERT de refresh token');
          }
          const [tenant_id, user_id, token_hash, family_id] = params;
          const now = new Date().toISOString();
          store.refreshTokens.push({
            id: nextId(),
            tenant_id,
            user_id,
            token_hash,
            family_id,
            revoked_at: null,
            replaced_by_token_hash: null,
            created_at: now,
            last_used_at: now,
            updated_at: now,
          });
          return { rows: [], rowCount: 1 };
        }
        // Revogação por id: rotação (2 params, com sucessor) ou
        // revogação simples por id (1 param).
        if (text.includes('WHERE id = $1 AND revoked_at IS NULL')) {
          const [id, replacedBy] = params;
          const row = store.refreshTokens.find(
            (r) => r.id === id && !r.revoked_at,
          );
          if (!row) {
            return { rows: [], rowCount: 0 };
          }
          row.revoked_at = new Date().toISOString();
          if (replacedBy !== undefined) {
            row.replaced_by_token_hash = replacedBy;
          }
          row.last_used_at = new Date().toISOString();
          return { rows: [], rowCount: 1 };
        }
        // Logout de uma sessão: revoga pelo hash + utilizador + condomínio.
        if (text.includes('WHERE token_hash = $1')) {
          const [token_hash, user_id, tenant_id] = params;
          const row = store.refreshTokens.find(
            (r) =>
              r.token_hash === token_hash &&
              r.user_id === user_id &&
              r.tenant_id === tenant_id &&
              !r.revoked_at,
          );
          if (!row) {
            return { rows: [], rowCount: 0 };
          }
          row.revoked_at = new Date().toISOString();
          return { rows: [], rowCount: 1 };
        }
        // Reutilização detetada: revoga a família toda.
        if (text.includes('WHERE family_id = $1 AND revoked_at IS NULL')) {
          const [family_id] = params;
          let count = 0;
          for (const row of store.refreshTokens) {
            if (row.family_id === family_id && !row.revoked_at) {
              row.revoked_at = new Date().toISOString();
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        // Logout de todas as sessões: revoga por utilizador + condomínio.
        if (text.includes('WHERE user_id = $1')) {
          const [user_id, tenant_id] = params;
          let count = 0;
          for (const row of store.refreshTokens) {
            if (
              row.user_id === user_id &&
              row.tenant_id === tenant_id &&
              !row.revoked_at
            ) {
              row.revoked_at = new Date().toISOString();
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {
        releaseCount += 1;
      },
    };
  }

  return {
    getStats: () => ({ connectCount, releaseCount }),
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      connectCount += 1;
      return makeClient();
    },
  };
}

/** Pool comum que NUNCA deve ser tocado pelo login/refresh (falha se for usado). */
function createForbiddenAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('login/refresh nunca devem usar o pool comum moravoz_app');
    },
  };
}

async function makeRefreshStack(
  users,
  envOverrides = {},
  limiterOverrides = {},
  poolOptions = {},
) {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair, envOverrides));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const store = { refreshTokens: [] };
  const appPool = createForbiddenAppPool();
  const globalAdminPool = createFakeGlobalAdminPool(users, store, poolOptions);
  const dbAccess = new DatabaseAccessService(
    appPool,
    tenantContext,
    logger,
    globalAdminPool,
  );
  const limiter = LoginRateLimiter.withLimits(
    limiterOverrides.maxAttempts ?? 5,
    limiterOverrides.windowMs ?? 15 * 60 * 1000,
    limiterOverrides.delayMs ?? 0,
  );
  const refreshTokenService = new RefreshTokenService(
    dbAccess,
    tokenService,
    limiter,
    configService,
    logger,
  );
  const loginService = new AuthLoginService(
    dbAccess,
    tokenService,
    limiter,
    configService,
    logger,
    refreshTokenService,
  );
  const controller = new AuthController({}, loginService, refreshTokenService);
  return {
    keyPair,
    config,
    configService,
    tokenService,
    tenantContext,
    dbAccess,
    limiter,
    refreshTokenService,
    loginService,
    controller,
    store,
    globalAdminPool,
  };
}

async function loginAs(stack, email, password, tenantId = null) {
  const result = await stack.loginService.login(
    { email, password, tenantId },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.ok(result.refreshToken, 'o login tem de emitir refresh token');
  return result;
}

function rowByHash(store, refreshToken) {
  return store.refreshTokens.find(
    (r) => r.token_hash === sha256Hex(refreshToken),
  );
}

test('1. Login emite refresh token e guarda SÓ o hash (nunca o valor em claro)', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const result = await loginAs(stack, EMAIL_A, PASSWORD);
  assert.equal(result.userId, USER_A);
  assert.equal(result.expiresInSeconds, 900);
  assert.equal(typeof result.refreshToken, 'string');
  assert.equal(result.refreshToken.length, 43, '32 bytes em base64url');

  assert.equal(stack.store.refreshTokens.length, 1);
  const row = stack.store.refreshTokens[0];
  assert.equal(row.user_id, USER_A);
  assert.equal(row.tenant_id, TENANT_A);
  assert.equal(row.token_hash, sha256Hex(result.refreshToken));
  assert.equal(row.token_hash.length, 64);
  assert.equal(row.revoked_at, null);
  assert.equal(row.replaced_by_token_hash, null);
  assert.ok(row.family_id);
  // O valor em claro não está em lado nenhum da linha guardada.
  assert.ok(!JSON.stringify(row).includes(result.refreshToken));
});

test('2. Refresh válido roda o token e emite access token novo com as claims atuais', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const login = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  const refreshed = await stack.refreshTokenService.refresh(
    login.refreshToken,
    '1.2.3.4',
  );
  assert.equal(refreshed.userId, USER_B);
  assert.equal(refreshed.tenantId, TENANT_A);
  assert.equal(refreshed.role, 'resident');
  assert.equal(refreshed.unitId, UNIT_A);
  assert.equal(refreshed.expiresInSeconds, 900);
  assert.notEqual(refreshed.refreshToken, login.refreshToken);
  assert.notEqual(refreshed.token, login.token);

  // O access token novo verifica-se localmente e tem as claims certas.
  const session = stack.tokenService.verifyAuthToken(refreshed.token);
  assert.equal(session.userId, USER_B);
  assert.equal(session.tenantId, TENANT_A);
  assert.equal(session.role, 'resident');
  assert.equal(session.unitId, UNIT_A);

  // Rotação: o token antigo está revogado COM sucessor; o novo está
  // ativo, na mesma família.
  const oldRow = rowByHash(stack.store, login.refreshToken);
  assert.ok(oldRow.revoked_at !== null);
  assert.equal(oldRow.replaced_by_token_hash, sha256Hex(refreshed.refreshToken));
  const newRow = rowByHash(stack.store, refreshed.refreshToken);
  assert.ok(newRow);
  assert.equal(newRow.revoked_at, null);
  assert.equal(newRow.family_id, oldRow.family_id);
  assert.equal(stack.store.refreshTokens.length, 2);
});

test('3. Reutilização do token rodado dá 401 e revoga a FAMÍLIA toda', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const login = await loginAs(stack, EMAIL_A, PASSWORD);
  const refreshed = await stack.refreshTokenService.refresh(
    login.refreshToken,
    '1.2.3.4',
  );

  // O token antigo já foi rodado: reutilizá-lo é 401 genérico...
  await assert.rejects(
    () => stack.refreshTokenService.refresh(login.refreshToken, '1.2.3.4'),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, GENERIC_REFRESH_FAILURE);
      return true;
    },
  );
  // ...e a família toda morreu: o token NOVO também já não funciona.
  await assert.rejects(
    () => stack.refreshTokenService.refresh(refreshed.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  assert.ok(
    stack.store.refreshTokens.every((r) => r.revoked_at !== null),
    'todas as linhas da família têm de estar revogadas',
  );
});

test('4. Refresh com token desconhecido dá 401 genérico, sem efeitos', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const login = await loginAs(stack, EMAIL_A, PASSWORD);
  await assert.rejects(
    () =>
      stack.refreshTokenService.refresh(
        'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        '1.2.3.4',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, GENERIC_REFRESH_FAILURE);
      return true;
    },
  );
  // O token legítimo continua válido.
  const refreshed = await stack.refreshTokenService.refresh(
    login.refreshToken,
    '1.2.3.4',
  );
  assert.ok(refreshed.token);
});

test('5. Logout com token revoga SÓ essa sessão (outra família continua)', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const first = await loginAs(stack, EMAIL_A, PASSWORD);
  const second = await loginAs(stack, EMAIL_A, PASSWORD);
  assert.notEqual(first.refreshToken, second.refreshToken);

  const revoked = await stack.refreshTokenService.revokeRefreshToken(
    first.refreshToken,
    USER_A,
    TENANT_A,
  );
  assert.equal(revoked, true);

  await assert.rejects(
    () => stack.refreshTokenService.refresh(first.refreshToken, '1.2.3.4'),
    UnauthorizedException,
  );
  // A segunda sessão (outro aparelho) continua a refrescar.
  const refreshed = await stack.refreshTokenService.refresh(
    second.refreshToken,
    '1.2.3.4',
  );
  assert.ok(refreshed.token);
});

test('6. Logout sem token revoga TODAS as sessões do utilizador/condomínio', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const first = await loginAs(stack, EMAIL_A, PASSWORD);
  const second = await loginAs(stack, EMAIL_A, PASSWORD);
  const count = await stack.refreshTokenService.revokeAllForUser(
    USER_A,
    TENANT_A,
  );
  assert.equal(count, 2);

  await assert.rejects(
    () => stack.refreshTokenService.refresh(first.refreshToken, '1.2.3.4'),
    UnauthorizedException,
  );
  await assert.rejects(
    () => stack.refreshTokenService.refresh(second.refreshToken, '1.2.3.4'),
    UnauthorizedException,
  );
});

test('7. Suspensão do vínculo: refresh dá 401 e o token fica revogado', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const login = await loginAs(stack, EMAIL_A, PASSWORD);
  users[0].memberships[0].membership_status = 'suspended';

  await assert.rejects(
    () => stack.refreshTokenService.refresh(login.refreshToken, '1.2.3.4'),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, GENERIC_REFRESH_FAILURE);
      return true;
    },
  );
  const row = rowByHash(stack.store, login.refreshToken);
  assert.ok(row.revoked_at !== null, 'o token sem vínculo fica revogado');
});

test('8. Sem expiração por tempo: token com 400 dias continua a refrescar', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);

  const login = await loginAs(stack, EMAIL_A, PASSWORD);
  // Envelhece a linha 400 dias (a tabela nem tem expires_at).
  const row = rowByHash(stack.store, login.refreshToken);
  const old = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();
  row.created_at = old;
  row.last_used_at = old;

  const refreshed = await stack.refreshTokenService.refresh(
    login.refreshToken,
    '1.2.3.4',
  );
  assert.ok(refreshed.token);
  assert.equal(refreshed.userId, USER_A);
});

test('9. Login sem registo do refresh token continua válido (só sem refresh)', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users, {}, {}, { failRefreshInsert: true });

  const result = await stack.loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.equal(result.refreshToken, undefined);
  assert.equal(stack.store.refreshTokens.length, 0);
  // O access token emitido continua válido.
  const session = stack.tokenService.verifyAuthToken(result.token);
  assert.equal(session.userId, USER_A);
});

test('10. Refresh: rate-limit por IP bloqueia após 5 falhas (429)', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);
  await loginAs(stack, EMAIL_A, PASSWORD);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        stack.refreshTokenService.refresh(
          'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          '9.9.9.9',
        ),
      UnauthorizedException,
      `tentativa ${attempt} deve ser 401`,
    );
  }
  await assert.rejects(
    () =>
      stack.refreshTokenService.refresh(
        'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        '9.9.9.9',
      ),
    (error) => {
      assert.ok(error instanceof HttpException);
      assert.equal(error.getStatus(), 429);
      return true;
    },
  );
});

test('11. Validação dos corpos de refresh/logout devolve 400', () => {
  assert.throws(() => validateRefreshInput(null), /Corpo da requisição inválido/);
  assert.throws(() => validateRefreshInput({}), /Token de atualização é obrigatório/);
  assert.throws(
    () => validateRefreshInput({ refreshToken: '' }),
    /Token de atualização é obrigatório/,
  );
  assert.throws(
    () => validateRefreshInput({ refreshToken: 'x'.repeat(257) }),
    /Token de atualização inválido/,
  );
  assert.deepEqual(validateRefreshInput({ refreshToken: 'abc' }), {
    refreshToken: 'abc',
  });

  assert.deepEqual(validateLogoutInput(undefined), { refreshToken: null });
  assert.deepEqual(validateLogoutInput(null), { refreshToken: null });
  assert.deepEqual(validateLogoutInput({}), { refreshToken: null });
  assert.deepEqual(validateLogoutInput({ refreshToken: 'abc' }), {
    refreshToken: 'abc',
  });
  assert.throws(
    () => validateLogoutInput({ refreshToken: 123 }),
    /Token de atualização inválido/,
  );
});

test('12. Controlador: login -> refresh -> logout -> refresh falha (401)', async () => {
  const users = await makeUsers();
  const stack = await makeRefreshStack(users);
  const request = { ip: '1.2.3.4', headers: {} };

  const loginBody = await stack.controller.login(request, {
    email: EMAIL_A,
    password: PASSWORD,
  });
  assert.ok(loginBody.refreshToken);
  assert.equal(loginBody.tokenType, 'Bearer');
  assert.equal(loginBody.user.id, USER_A);

  const refreshBody = await stack.controller.refresh(request, {
    refreshToken: loginBody.refreshToken,
  });
  assert.ok(refreshBody.token);
  assert.ok(refreshBody.refreshToken);
  assert.notEqual(refreshBody.refreshToken, loginBody.refreshToken);
  assert.equal(refreshBody.user.id, USER_A);

  // Logout com o token novo revoga só essa sessão.
  const logoutBody = await stack.controller.logout(
    {
      authSession: {
        userId: USER_A,
        tenantId: TENANT_A,
        role: 'syndic',
        unitId: null,
      },
    },
    { refreshToken: refreshBody.refreshToken },
  );
  assert.deepEqual(logoutBody, { loggedOut: true });

  await assert.rejects(
    () =>
      stack.controller.refresh(request, {
        refreshToken: refreshBody.refreshToken,
      }),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, GENERIC_REFRESH_FAILURE);
      return true;
    },
  );

  // Logout sem token (todas as sessões) também responde 200.
  const logoutAllBody = await stack.controller.logout(
    {
      authSession: {
        userId: USER_A,
        tenantId: TENANT_A,
        role: 'syndic',
        unitId: null,
      },
    },
    {},
  );
  assert.deepEqual(logoutAllBody, { loggedOut: true });
});
