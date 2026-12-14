import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';

import {
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthLoginService } from '../dist/core/auth/auth-login.service.js';
import { AuthController } from '../dist/core/auth/auth.controller.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import { RefreshTokenService } from '../dist/core/auth/refresh-token.service.js';
import { hashPassword } from '../dist/core/auth/password-hash.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const NO_LINK_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_EMAIL = 'dono@moravoz.local';
const NO_LINK_EMAIL = 'sem-vinculo@moravoz.local';
const EMAIL_A = 'teste@moravoz.local';
const PASSWORD = 'Senha-Forte-123!';

function base64UrlEncode(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function base64UrlDecode(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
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

/** Assina um payload arbitrário com a chave de teste (para casos negativos). */
function craftToken(keyPair, payload) {
  const header = base64UrlEncode(
    JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: keyPair.publicJwk.kid }),
  );
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signature = cryptoSign(null, Buffer.from(signingInput, 'utf8'), keyPair.privateKey);
  return `${signingInput}.${signature.toString('base64url')}`;
}

function ownerPayload(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: OWNER_ID,
    role: 'global_admin',
    iss: 'moravoz',
    aud: 'moravoz',
    iat: now,
    nbf: now,
    exp: now + 900,
    jti: now,
    ...overrides,
  };
}

async function makeUsers() {
  const hash = await hashPassword(PASSWORD);
  const hashA = await hashPassword(PASSWORD);
  const hashNoLink = await hashPassword(PASSWORD);
  return [
    {
      id: OWNER_ID,
      email: OWNER_EMAIL,
      password_hash: hash,
      full_name: 'Dono MoraVoz',
      status: 'active',
      is_global_admin: true,
      last_login_at: null,
      memberships: [],
    },
    {
      id: NO_LINK_ID,
      email: NO_LINK_EMAIL,
      password_hash: hashNoLink,
      full_name: 'Sem Vínculo',
      status: 'active',
      is_global_admin: false,
      last_login_at: null,
      memberships: [],
    },
    {
      id: USER_A,
      email: EMAIL_A,
      password_hash: hashA,
      full_name: 'Morador Teste',
      status: 'active',
      is_global_admin: false,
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
  ];
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`
 * (mesmo padrão de `auth-login.test.mjs` / `auth-refresh.test.mjs`,
 * estendido com `users.is_global_admin` e com `refresh_tokens`
 * de `tenant_id` NULL — a sessão do proprietário).
 */
function createFakeGlobalAdminPool(users, store) {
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
                is_global_admin: user.is_global_admin,
              },
            ],
            rowCount: 1,
          };
        }
        // /auth/me do dono e verificação de dono no refresh: por id.
        if (text.includes('FROM moravoz_core.users')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) {
            return { rows: [], rowCount: 0 };
          }
          if (text.includes("AND u.status = 'active'") && user.status !== 'active') {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                is_global_admin: user.is_global_admin,
                status: user.status,
                full_name: user.full_name,
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes('FROM moravoz_core.organization_memberships')) {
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
          const row = store.refreshTokens.find((r) => r.token_hash === tokenHash);
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
        }
        if (text.includes('INSERT INTO moravoz_core.refresh_tokens')) {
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
        // Rotação: revoga por id (com sucessor).
        if (text.includes('WHERE id = $1 AND revoked_at IS NULL')) {
          const [id, replacedBy] = params;
          const row = store.refreshTokens.find((r) => r.id === id && !r.revoked_at);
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
        // Logout de uma sessão: revoga pelo hash + utilizador + tenant
        // (tenant NULL no caso do dono: compara com IS NULL).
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
        // Revogação da família inteira (reutilização de token rodado).
        if (text.includes('WHERE family_id = $1')) {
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
        // Logout de todas as sessões do utilizador/tenant (NULL = dono).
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
      release() {},
    };
  }

  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      return makeClient();
    },
  };
}

function createForbiddenAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('o login do dono nunca deve usar o pool comum moravoz_app');
    },
  };
}

async function makeOwnerStack(users, store) {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const appPool = createForbiddenAppPool();
  const globalAdminPool = createFakeGlobalAdminPool(users, store);
  const dbAccess = new DatabaseAccessService(
    appPool,
    tenantContext,
    logger,
    globalAdminPool,
  );
  const limiter = LoginRateLimiter.withLimits(5, 15 * 60 * 1000, 0);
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
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const controller = new AuthController(
    authSessionService,
    loginService,
    refreshTokenService,
  );
  return {
    keyPair,
    tokenService,
    loginService,
    refreshTokenService,
    authSessionService,
    controller,
    users,
    store,
  };
}

test('1. Token do dono: emite sem tenant_id, verifica com role global_admin e tenantId null', async () => {
  const users = await makeUsers();
  const { tokenService } = await makeOwnerStack(users, { refreshTokens: [] });

  const token = tokenService.signAuthToken({
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
  });
  const payload = JSON.parse(base64UrlDecode(token.split('.')[1]));
  assert.ok(!('tenant_id' in payload), 'o token do dono não carrega tenant_id');
  assert.ok(!('unit_id' in payload), 'o token do dono não carrega unit_id');

  const session = tokenService.verifyAuthToken(token);
  assert.equal(session.userId, OWNER_ID);
  assert.equal(session.tenantId, null);
  assert.equal(session.role, 'global_admin');
  assert.equal(session.unitId, null);
});

test('2. Token: emissão e verificação rejeitam misturas dono/tenant', async () => {
  const users = await makeUsers();
  const { keyPair, tokenService } = await makeOwnerStack(users, {
    refreshTokens: [],
  });

  // Assinar dono com tenant ou com unidade é rejeitado na emissão.
  assert.throws(
    () =>
      tokenService.signAuthToken({
        userId: OWNER_ID,
        tenantId: TENANT_A,
        role: 'global_admin',
      }),
    InvalidAuthTokenError,
  );
  assert.throws(
    () =>
      tokenService.signAuthToken({
        userId: OWNER_ID,
        tenantId: null,
        role: 'global_admin',
        unitId: TENANT_A,
      }),
    InvalidAuthTokenError,
  );
  // Assinar morador sem tenant é rejeitado na emissão.
  assert.throws(
    () =>
      tokenService.signAuthToken({
        userId: USER_A,
        tenantId: null,
        role: 'syndic',
      }),
    InvalidAuthTokenError,
  );

  // Tokens artesanais (assinados com a mesma chave) com misturas são
  // rejeitados na verificação.
  assert.throws(
    () =>
      tokenService.verifyAuthToken(
        craftToken(keyPair, ownerPayload({ tenant_id: TENANT_A })),
      ),
    InvalidAuthTokenError,
    'dono com tenant_id',
  );
  assert.throws(
    () =>
      tokenService.verifyAuthToken(
        craftToken(keyPair, ownerPayload({ unit_id: TENANT_A })),
      ),
    InvalidAuthTokenError,
    'dono com unit_id',
  );
  assert.throws(
    () =>
      tokenService.verifyAuthToken(
        craftToken(keyPair, {
          sub: USER_A,
          role: 'syndic',
          iss: 'moravoz',
          aud: 'moravoz',
          iat: Math.floor(Date.now() / 1000),
          nbf: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 900,
          jti: Math.floor(Date.now() / 1000),
        }),
      ),
    InvalidAuthTokenError,
    'morador sem tenant_id',
  );
});

test('3. Login do dono sem vínculo: 200 + token válido + refresh com tenant_id NULL', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, tokenService } = await makeOwnerStack(users, store);

  const result = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.equal(result.userId, OWNER_ID);
  assert.equal(result.tenantId, null);
  assert.equal(result.role, 'global_admin');
  assert.equal(result.unitId, null);
  assert.equal(result.expiresInSeconds, 900);
  assert.ok(result.refreshToken, 'o dono recebe refresh token');

  const session = tokenService.verifyAuthToken(result.token);
  assert.equal(session.role, 'global_admin');
  assert.equal(session.tenantId, null);

  // Refresh token guardado sem tenant; last_login_at atualizado.
  assert.equal(store.refreshTokens.length, 1);
  assert.equal(store.refreshTokens[0].tenant_id, null);
  assert.equal(store.refreshTokens[0].user_id, OWNER_ID);
  assert.ok(users[0].last_login_at !== null);
});

test('4. Login do dono: senha errada e conta suspensa dão o MESMO 401 genérico', async () => {
  const users = await makeUsers();
  const { loginService } = await makeOwnerStack(users, { refreshTokens: [] });

  await assert.rejects(
    () =>
      loginService.login(
        { email: OWNER_EMAIL, password: 'Senha-Errada-123!', tenantId: null },
        '1.2.3.4',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Credenciais inválidas.');
      return true;
    },
  );

  users[0].status = 'suspended';
  await assert.rejects(
    () =>
      loginService.login(
        { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
        '1.2.3.5',
      ),
    UnauthorizedException,
    'dono suspenso continua 401',
  );
  users[0].status = 'active';
  assert.equal(users[0].last_login_at, null);
});

test('5. Utilizador normal sem vínculo continua 401; com vínculo continua igual', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, tokenService } = await makeOwnerStack(users, store);

  // Sem vínculo e sem marca de dono: 401 (o comportamento antigo).
  await assert.rejects(
    () =>
      loginService.login(
        { email: NO_LINK_EMAIL, password: PASSWORD, tenantId: null },
        '1.2.3.4',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Credenciais inválidas.');
      return true;
    },
  );

  // Com vínculo: login de tenant exatamente como antes.
  const result = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    '5.6.7.8',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.equal(result.tenantId, TENANT_A);
  assert.equal(result.role, 'syndic');
  const session = tokenService.verifyAuthToken(result.token);
  assert.equal(session.tenantId, TENANT_A);
  assert.equal(store.refreshTokens.length, 1);
  assert.equal(store.refreshTokens[0].tenant_id, TENANT_A);
});

test('6. GET /auth/me do dono: 200 com tenantId null; sem a marca ou suspenso é 401', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, authSessionService } = await makeOwnerStack(users, store);

  const login = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in login));

  const view = await authSessionService.validateSessionInDbNeon(login.token);
  assert.deepEqual(view, {
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
    unitId: null,
    fullName: 'Dono MoraVoz',
    email: null,
    organizationName: null,
    organizationType: null,
    organizationLogoUrl: null,
    organizationEntrancePhotoUrl: null,
    memberships: [],
  });

  // Marca retirada depois do login: /auth/me passa a recusar.
  users[0].is_global_admin = false;
  await assert.rejects(
    () => authSessionService.validateSessionInDbNeon(login.token),
    InvalidAuthTokenError,
  );
  users[0].is_global_admin = true;

  // Conta suspensa depois do login: /auth/me passa a recusar.
  users[0].status = 'suspended';
  await assert.rejects(
    () => authSessionService.validateSessionInDbNeon(login.token),
    InvalidAuthTokenError,
  );
  users[0].status = 'active';

  // A marca continua válida: /auth/me volta a aceitar.
  const viewAgain = await authSessionService.validateSessionInDbNeon(login.token);
  assert.equal(viewAgain.role, 'global_admin');
});

test('7. Token do dono NÃO abre dados de tenant (withNeonValidatedSession rejeita)', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, authSessionService } = await makeOwnerStack(users, store);

  const login = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in login));

  await assert.rejects(
    () =>
      authSessionService.withNeonValidatedSession(login.token, async () => 'nunca'),
    InvalidAuthTokenError,
  );
});

test('8. Refresh do dono: roda o token e mantém o âmbito global; reutilização revoga a família', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, refreshTokenService, tokenService } = await makeOwnerStack(
    users,
    store,
  );

  const login = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in login));
  const firstRefresh = login.refreshToken;
  assert.ok(firstRefresh);

  const refreshed = await refreshTokenService.refresh(firstRefresh, '1.2.3.4');
  assert.equal(refreshed.userId, OWNER_ID);
  assert.equal(refreshed.tenantId, null);
  assert.equal(refreshed.role, 'global_admin');
  assert.equal(refreshed.unitId, null);
  const session = tokenService.verifyAuthToken(refreshed.token);
  assert.equal(session.role, 'global_admin');
  assert.equal(session.tenantId, null);
  // O token rodado fica com tenant_id NULL como o original.
  assert.equal(store.refreshTokens.length, 2);
  assert.ok(store.refreshTokens.every((r) => r.tenant_id === null));
  assert.ok(store.refreshTokens[0].revoked_at !== null);
  assert.equal(store.refreshTokens[1].revoked_at, null);

  // Reutilizar o refresh token já rodado: 401 e a família morre —
  // o token atual deixa de renovar.
  await assert.rejects(
    () => refreshTokenService.refresh(firstRefresh, '1.2.3.4'),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Sessão expirada. Faça login novamente.');
      return true;
    },
  );
  await assert.rejects(
    () => refreshTokenService.refresh(refreshed.refreshToken, '1.2.3.4'),
    UnauthorizedException,
    'a família revogada não renova',
  );
});

test('9. Refresh do dono sem a marca: 401 e token revogado', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, refreshTokenService } = await makeOwnerStack(users, store);

  const login = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in login));
  const presented = login.refreshToken;
  assert.ok(presented);

  users[0].is_global_admin = false;
  await assert.rejects(
    () => refreshTokenService.refresh(presented, '1.2.3.4'),
    UnauthorizedException,
  );
  assert.ok(store.refreshTokens[0].revoked_at !== null);
});

test('10. Logout do dono: revoga só a sessão (tenant NULL) e depois todas', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { loginService, refreshTokenService } = await makeOwnerStack(users, store);

  const loginA = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  const loginB = await loginService.login(
    { email: OWNER_EMAIL, password: PASSWORD, tenantId: null },
    '5.6.7.8',
  );
  assert.ok(!('requiresTenantSelection' in loginA));
  assert.ok(!('requiresTenantSelection' in loginB));
  assert.equal(store.refreshTokens.length, 2);

  // Revoga só a primeira sessão (o predicado com tenant NULL tem de
  // encontrar a linha do dono — `tenant_id = NULL` nunca encontraria).
  assert.equal(
    await refreshTokenService.revokeRefreshToken(
      loginA.refreshToken,
      OWNER_ID,
      null,
    ),
    true,
  );
  assert.equal(
    await refreshTokenService.revokeRefreshToken(
      loginA.refreshToken,
      OWNER_ID,
      null,
    ),
    false,
  );
  assert.ok(store.refreshTokens[0].revoked_at !== null);
  assert.equal(store.refreshTokens[1].revoked_at, null);

  // Logout de todas as sessões do dono revoga a restante.
  assert.equal(await refreshTokenService.revokeAllForUser(OWNER_ID, null), 1);
  assert.ok(store.refreshTokens[1].revoked_at !== null);
});

test('11. HTTP (controller): login do dono devolve user.tenantId null e /auth/me confirma', async () => {
  const users = await makeUsers();
  const store = { refreshTokens: [] };
  const { controller } = await makeOwnerStack(users, store);

  const body = await controller.login(
    { ip: '1.2.3.4', socket: {}, headers: {} },
    { email: OWNER_EMAIL, password: PASSWORD },
  );
  assert.equal(body.tokenType, 'Bearer');
  assert.equal(body.expiresInSeconds, 900);
  assert.deepEqual(body.user, {
    id: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
    unitId: null,
  });
  assert.ok(body.refreshToken);

  const me = await controller.me({
    headers: {},
    authSession: undefined,
    authToken: body.token,
  });
  assert.deepEqual(me, {
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
    unitId: null,
    fullName: 'Dono MoraVoz',
    email: null,
    organizationName: null,
    organizationType: null,
    organizationLogoUrl: null,
    organizationEntrancePhotoUrl: null,
    memberships: [],
  });
});
