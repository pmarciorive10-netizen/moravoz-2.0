import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  BadRequestException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';

import { validateBackendEnv } from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { GlobalHttpExceptionFilter } from '../dist/shared/filters/global-http-exception.filter.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthLoginService } from '../dist/core/auth/auth-login.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { AuthAccountService } from '../dist/core/auth/auth-account.service.js';
import { AuthController } from '../dist/core/auth/auth.controller.js';
import { JwtAuthGuard } from '../dist/core/auth/auth.guard.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import { RefreshTokenService } from '../dist/core/auth/refresh-token.service.js';
import { hashPassword } from '../dist/core/auth/password-hash.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UNIT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EMAIL_A = 'teste@moravoz.local';
const EMAIL_B = 'outra@moravoz.local';
const EMAIL_OWNER = 'dono@moravoz.local';
const PASSWORD = 'Senha-Forte-123!';
const NEW_PASSWORD = 'Nova-Senha-456!';

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeTestKeyPair(kid = 'test-kid-1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid };
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { publicJwk, privatePem };
}

function createBaseTestEnv(keyPair) {
  return {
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
    AUTH_JWT_PUBLIC_JWK: JSON.stringify(keyPair.publicJwk),
    AUTH_JWT_PRIVATE_KEY_PEM: keyPair.privatePem,
  };
}

async function makeStore() {
  const [hashA, hashB, hashOwner] = await Promise.all([
    hashPassword(PASSWORD),
    hashPassword(PASSWORD),
    hashPassword(PASSWORD),
  ]);
  return {
    users: [
      {
        id: USER_A,
        email: EMAIL_A,
        password_hash: hashA,
        full_name: 'Ana Teste',
        status: 'active',
        is_global_admin: false,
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
        full_name: 'Bruno Teste',
        status: 'active',
        is_global_admin: false,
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
      {
        id: OWNER,
        email: EMAIL_OWNER,
        password_hash: hashOwner,
        full_name: 'Dono Teste',
        status: 'active',
        is_global_admin: true,
        memberships: [],
      },
    ],
    organizations: [
      { id: TENANT_A, name: 'Condomínio A', logo_url: null, entrance_photo_url: null },
      { id: TENANT_B, name: 'Condomínio B', logo_url: null, entrance_photo_url: null },
    ],
    refreshTokens: [],
    pushTokens: [],
    calls: [],
    gateLogs: [],
    auditActions: [],
    invitations: [],
    guestLinks: [],
    accessCodes: [],
    notifications: [],
    resetTokens: [],
  };
}

function applySetConfig(state, params) {
  const [k1, v1, k2, v2] = params;
  if (k1 === 'app.current_access_scope') state.scope = v1;
  if (k1 === 'app.current_tenant_id') state.tenantId = v1;
  if (k2 === 'app.current_access_scope') state.scope = v2;
  if (k2 === 'app.current_tenant_id') state.tenantId = v2;
}

/**
 * Pool global em memória (login/refresh/conta): só vê dados com
 * escopo `global_admin`, como nos testes de login/refresh. As
 * consultas da conta são reconhecidas pelos marcadores `-- account:`.
 */
function createFakeGlobalAdminPool(store) {
  let idCounter = 0;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };

  function insertRefresh(tenant_id, user_id, token_hash, family_id) {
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

  function makeClient() {
    const state = { scope: '', tenantId: '' };
    return {
      isBroken: () => false,
      async query(text, params = []) {
        if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
          return { rows: [], rowCount: 0 };
        }
        if (text === 'DISCARD ALL') {
          state.scope = '';
          state.tenantId = '';
          return { rows: [], rowCount: 0 };
        }
        if (text.startsWith('SELECT set_config($1, $2, true)')) {
          applySetConfig(state, params);
          return { rows: [{ set_config: params[1] }], rowCount: 1 };
        }
        if (state.scope !== 'global_admin') {
          return { rows: [], rowCount: 0 };
        }

        // --- Conta (marcadores `-- account:`) ---
        if (text.includes('-- account:lookup-password-hash')) {
          const user = store.users.find((u) => u.id === params[0]);
          return {
            rows: user
              ? [{ password_hash: user.password_hash, status: user.status }]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('-- account:set-password')) {
          const [userId, newHash, oldHash] = params;
          const user = store.users.find(
            (u) =>
              u.id === userId &&
              u.password_hash === oldHash &&
              u.status === 'active',
          );
          if (!user) return { rows: [], rowCount: 0 };
          user.password_hash = newHash;
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('-- account:current-refresh-family')) {
          const [tokenHash, userId, tenantId] = params;
          const row = store.refreshTokens.find(
            (r) =>
              r.token_hash === tokenHash &&
              r.user_id === userId &&
              r.tenant_id === tenantId &&
              !r.revoked_at,
          );
          return {
            rows: row ? [{ family_id: row.family_id }] : [],
            rowCount: row ? 1 : 0,
          };
        }
        if (text.includes('-- account:revoke-other-refresh-families')) {
          const [userId, keepFamilyId] = params;
          let count = 0;
          for (const row of store.refreshTokens) {
            if (
              row.user_id === userId &&
              !row.revoked_at &&
              (keepFamilyId === null || row.family_id !== keepFamilyId)
            ) {
              row.revoked_at = new Date().toISOString();
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:revoke-all-refresh-families')) {
          let count = 0;
          for (const row of store.refreshTokens) {
            if (row.user_id === params[0] && !row.revoked_at) {
              row.revoked_at = new Date().toISOString();
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-push-tokens')) {
          const before = store.pushTokens.length;
          store.pushTokens = store.pushTokens.filter(
            (p) => p.user_id !== params[0],
          );
          return { rows: [], rowCount: before - store.pushTokens.length };
        }
        if (text.includes('-- account:set-full-name')) {
          const [userId, name] = params;
          const user = store.users.find(
            (u) => u.id === userId && u.status === 'active',
          );
          if (!user) return { rows: [], rowCount: 0 };
          user.full_name = name;
          return { rows: [], rowCount: 1 };
        }

        // --- Exportar / excluir conta (marcadores `-- account:`) ---
        if (text.includes('-- account:export-profile')) {
          const user = store.users.find((u) => u.id === params[0]);
          return {
            rows: user
              ? [{
                  id: user.id,
                  full_name: user.full_name,
                  email: user.email,
                  phone_e164: user.phone_e164 ?? null,
                  status: user.status,
                  email_verified_at: null,
                  last_login_at: null,
                  created_at: '2026-12-01T00:00:00.000Z',
                }]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('-- account:export-memberships')) {
          const user = store.users.find((u) => u.id === params[0]);
          const rows = (user?.memberships ?? []).map((m) => ({
            tenant_id: m.tenant_id,
            organization_name:
              store.organizations.find((o) => o.id === m.tenant_id)?.name ?? null,
            role: m.role,
            status: m.membership_status,
            unit_code: null,
            unit_block_label: null,
            created_at: '2026-12-01T00:00:00.000Z',
          }));
          return { rows, rowCount: rows.length };
        }
        const exportLists = [
          ['-- account:export-calls', store.calls, 'answered_by_user_id'],
          ['-- account:export-gate-commands', store.gateLogs, 'triggered_by_user_id'],
          ['-- account:export-audit-actions', store.auditActions, 'actor_user_id'],
          ['-- account:export-invitations-received', store.invitations, 'user_id'],
          ['-- account:export-invitations-sent', store.invitations, 'invited_by'],
          ['-- account:export-guest-links', store.guestLinks, 'created_by'],
          ['-- account:export-access-codes', store.accessCodes, 'created_by'],
          ['-- account:export-notifications', store.notifications, 'user_id'],
        ];
        for (const [marker, rows, key] of exportLists) {
          if (text.includes(marker)) {
            const mine = rows.filter((r) => r[key] === params[0]);
            return { rows: mine, rowCount: mine.length };
          }
        }
        if (text.includes('-- account:delete-lookup')) {
          const user = store.users.find((u) => u.id === params[0]);
          return {
            rows: user
              ? [{
                  password_hash: user.password_hash,
                  status: user.status,
                  is_global_admin: user.is_global_admin,
                  email: user.email,
                }]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('-- account:delete-last-org-admin')) {
          const rows = [];
          const me = store.users.find((u) => u.id === params[0]);
          for (const m of me?.memberships ?? []) {
            if (m.role !== 'org_admin' || m.membership_status !== 'active') continue;
            const others = store.users.some(
              (u) =>
                u.id !== params[0] &&
                u.memberships.some(
                  (om) =>
                    om.tenant_id === m.tenant_id &&
                    om.role === 'org_admin' &&
                    om.membership_status === 'active',
                ),
            );
            if (!others) {
              rows.push({
                organization_name:
                  store.organizations.find((o) => o.id === m.tenant_id)?.name ?? null,
              });
            }
          }
          return { rows, rowCount: rows.length };
        }
        if (text.includes('-- account:delete-revoke-memberships')) {
          const user = store.users.find((u) => u.id === params[0]);
          let count = 0;
          for (const m of user?.memberships ?? []) {
            if (m.membership_status !== 'revoked') {
              m.membership_status = 'revoked';
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-notifications')) {
          const before = store.notifications.length;
          store.notifications = store.notifications.filter(
            (n) => n.user_id !== params[0],
          );
          return { rows: [], rowCount: before - store.notifications.length };
        }
        if (text.includes('-- account:delete-revoke-reset-tokens')) {
          let count = 0;
          for (const t of store.resetTokens) {
            if (t.user_id === params[0] && t.status === 'pending') {
              t.status = 'revoked';
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-anonymize-invitations')) {
          let count = 0;
          for (const inv of store.invitations) {
            if (inv.user_id === params[0]) {
              if (inv.status === 'pending') inv.status = 'revoked';
              inv.full_name = 'Conta excluída';
              inv.email = `deleted+${inv.id}@deleted.moravoz.local`;
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-revoke-guest-links')) {
          let count = 0;
          for (const gl of store.guestLinks) {
            if (gl.created_by === params[0] && gl.status === 'active') {
              gl.status = 'revoked';
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-revoke-access-codes')) {
          let count = 0;
          for (const ac of store.accessCodes) {
            if (ac.created_by === params[0] && ac.status === 'active') {
              ac.status = 'revoked';
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }
        if (text.includes('-- account:delete-anonymize-user')) {
          const [userId, oldHash] = params;
          const user = store.users.find(
            (u) => u.id === userId && u.status === 'active' && u.password_hash === oldHash,
          );
          if (!user) return { rows: [], rowCount: 0 };
          user.full_name = 'Conta excluída';
          user.email = `deleted+${user.id}@deleted.moravoz.local`;
          user.phone_e164 = null;
          user.password_hash = null;
          user.status = 'archived';
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('INSERT INTO moravoz_core.refresh_tokens')) {
          return insertRefresh(params[0], params[1], params[2], params[3]);
        }

        // --- Login / sessão do dono / refresh (padrões existentes) ---
        if (text.includes('FROM moravoz_core.users WHERE email')) {
          const user = store.users.find((u) => u.email === params[0]);
          return {
            rows: user
              ? [
                  {
                    id: user.id,
                    email: user.email,
                    password_hash: user.password_hash,
                    status: user.status,
                    is_global_admin: user.is_global_admin,
                  },
                ]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('is_global_admin, status, full_name')) {
          const user = store.users.find((u) => u.id === params[0]);
          return {
            rows: user
              ? [
                  {
                    is_global_admin: user.is_global_admin,
                    status: user.status,
                    full_name: user.full_name,
                  },
                ]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('SELECT u.is_global_admin')) {
          const user = store.users.find(
            (u) => u.id === params[0] && u.status === 'active',
          );
          return {
            rows: user ? [{ is_global_admin: user.is_global_admin }] : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('FROM moravoz_core.organization_memberships')) {
          if (params.length === 1) {
            const user = store.users.find((u) => u.id === params[0]);
            if (!user) return { rows: [], rowCount: 0 };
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
                organization_name:
                  store.organizations.find((o) => o.id === m.tenant_id)
                    ?.name ?? null,
                unit_code: null,
                unit_block_label: null,
              }));
            return { rows, rowCount: rows.length };
          }
          const [tenantId, userId] = params;
          const user = store.users.find((u) => u.id === userId);
          if (!user || user.status !== 'active') {
            return { rows: [], rowCount: 0 };
          }
          const found = user.memberships.find(
            (m) =>
              m.tenant_id === tenantId &&
              m.membership_status === 'active' &&
              m.organization_status === 'active',
          );
          return {
            rows: found ? [{ role: found.role, unit_id: found.unit_id }] : [],
            rowCount: found ? 1 : 0,
          };
        }
        if (text.startsWith('UPDATE moravoz_core.users SET last_login_at')) {
          return { rows: [], rowCount: 1 };
        }
        if (
          text.includes('FROM moravoz_core.refresh_tokens') &&
          text.includes('WHERE token_hash = $1')
        ) {
          const row = store.refreshTokens.find(
            (r) => r.token_hash === params[0],
          );
          return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
        }
        if (text.includes('WHERE id = $1 AND revoked_at IS NULL')) {
          const [id, replacedBy] = params;
          const row = store.refreshTokens.find(
            (r) => r.id === id && !r.revoked_at,
          );
          if (!row) return { rows: [], rowCount: 0 };
          row.revoked_at = new Date().toISOString();
          if (replacedBy !== undefined) {
            row.replaced_by_token_hash = replacedBy;
          }
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('WHERE family_id = $1 AND revoked_at IS NULL')) {
          let count = 0;
          for (const row of store.refreshTokens) {
            if (row.family_id === params[0] && !row.revoked_at) {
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

/** Pool comum (tenant): validação de sessão de `GET /auth/me`. */
function createFakeAppPool(store) {
  function makeClient() {
    const state = { scope: '', tenantId: '' };
    return {
      isBroken: () => false,
      async query(text, params = []) {
        if (
          text === 'BEGIN' ||
          text === 'COMMIT' ||
          text === 'ROLLBACK' ||
          text === 'DISCARD ALL'
        ) {
          if (text === 'DISCARD ALL') {
            state.scope = '';
            state.tenantId = '';
          }
          return { rows: [], rowCount: 0 };
        }
        if (text.startsWith('SELECT set_config($1, $2, true)')) {
          applySetConfig(state, params);
          return { rows: [{ set_config: params[1] }], rowCount: 1 };
        }
        if (text.includes('FROM moravoz_core.organization_memberships')) {
          const [tenantId, userId, role, unitId] = params;
          if (state.scope !== 'tenant' || state.tenantId !== tenantId) {
            return { rows: [], rowCount: 0 };
          }
          const user = store.users.find((u) => u.id === userId);
          const found = user?.memberships.find(
            (m) =>
              m.tenant_id === tenantId &&
              m.role === role &&
              m.membership_status === 'active' &&
              m.organization_status === 'active' &&
              user.status === 'active' &&
              (unitId === null ? m.unit_id === null : m.unit_id === unitId),
          );
          return {
            rows: found ? [{ unit_id: found.unit_id }] : [],
            rowCount: found ? 1 : 0,
          };
        }
        if (text.includes('FROM moravoz_core.users')) {
          const user = store.users.find((u) => u.id === params[0]);
          return {
            rows: user ? [{ full_name: user.full_name }] : [],
            rowCount: user ? 1 : 0,
          };
        }
        if (text.includes('FROM moravoz_core.organizations')) {
          const org = store.organizations.find((o) => o.id === params[0]);
          return {
            rows: org
              ? [
                  {
                    name: org.name,
                    logo_url: org.logo_url,
                    entrance_photo_url: org.entrance_photo_url,
                  },
                ]
              : [],
            rowCount: org ? 1 : 0,
          };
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

async function makeStack() {
  const store = await makeStore();
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const dbAccess = new DatabaseAccessService(
    createFakeAppPool(store),
    tenantContext,
    logger,
    createFakeGlobalAdminPool(store),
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
  const authSession = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const accountService = new AuthAccountService(
    dbAccess,
    tokenService,
    authSession,
    refreshTokenService,
    limiter,
    logger,
  );
  const controller = new AuthController(
    authSession,
    loginService,
    refreshTokenService,
    accountService,
  );
  const guard = new JwtAuthGuard(tokenService);
  const filter = new GlobalHttpExceptionFilter(
    configService,
    tenantContext,
    logger,
  );
  return {
    store,
    configService,
    tokenService,
    tenantContext,
    logger,
    loginService,
    refreshTokenService,
    authSession,
    accountService,
    controller,
    guard,
    filter,
  };
}

async function loginAs(stack, email, password = PASSWORD, tenantId = null) {
  const result = await stack.loginService.login(
    { email, password, tenantId, role: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.ok(result.refreshToken, 'o login tem de emitir refresh token');
  return result;
}

function authedRequest(login, ip = '1.2.3.4') {
  return { headers: {}, ip, authToken: login.token };
}

test('1. Senha atual errada: 401 com código próprio, sem mudar nada', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_A);

  await assert.rejects(
    () =>
      stack.controller.changePassword(authedRequest(login), {
        currentPassword: 'Senha-Errada-123!',
        newPassword: NEW_PASSWORD,
        refreshToken: login.refreshToken,
      }),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.getStatus(), 401);
      assert.equal(error.getResponse().code, 'invalid_current_password');
      assert.equal(error.getResponse().message, 'Senha atual incorreta.');
      return true;
    },
  );

  // Senha antiga continua a entrar e a sessão não foi revogada.
  await loginAs(stack, EMAIL_A);
  const refreshed = await stack.refreshTokenService.refresh(
    login.refreshToken,
    '5.6.7.8',
  );
  assert.ok(refreshed.refreshToken);
});

test('2. Troca com refreshToken: outras sessões morrem, a atual continua, senha antiga deixa de entrar', async () => {
  const stack = await makeStack();
  const current = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  const otherDevice = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  const otherTenant = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_B);

  const result = await stack.controller.changePassword(
    authedRequest(current),
    {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      refreshToken: current.refreshToken,
    },
  );
  assert.deepEqual(result, { changed: true });

  // Outro aparelho (mesmo condomínio) e outro condomínio: revogados.
  await assert.rejects(
    () =>
      stack.refreshTokenService.refresh(otherDevice.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  await assert.rejects(
    () =>
      stack.refreshTokenService.refresh(otherTenant.refreshToken, '5.6.7.9'),
    UnauthorizedException,
  );
  // Sessão atual: o refresh continua a funcionar (rotação normal).
  const refreshed = await stack.refreshTokenService.refresh(
    current.refreshToken,
    '5.6.7.10',
  );
  assert.equal(refreshed.userId, USER_B);

  // Senha antiga já não entra; a nova entra.
  await assert.rejects(
    () => loginAs(stack, EMAIL_B, PASSWORD, TENANT_A),
    UnauthorizedException,
  );
  const relogin = await loginAs(stack, EMAIL_B, NEW_PASSWORD, TENANT_A);
  assert.equal(relogin.userId, USER_B);
});

test('3. Troca sem refreshToken: revoga tudo e devolve refresh token novo para a sessão atual', async () => {
  const stack = await makeStack();
  const current = await loginAs(stack, EMAIL_A);

  const result = await stack.controller.changePassword(
    authedRequest(current),
    { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
  );
  assert.equal(result.changed, true);
  assert.equal(typeof result.refreshToken, 'string');
  assert.notEqual(result.refreshToken, current.refreshToken);

  await assert.rejects(
    () => stack.refreshTokenService.refresh(current.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  const refreshed = await stack.refreshTokenService.refresh(
    result.refreshToken,
    '5.6.7.9',
  );
  assert.equal(refreshed.userId, USER_A);
  assert.equal(refreshed.tenantId, TENANT_A);
});

test('4. Senha nova fora da política (8–256) e campos em falta: 400', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_A);

  for (const body of [
    { currentPassword: PASSWORD, newPassword: 'curta12' },
    { currentPassword: PASSWORD, newPassword: '' },
    { currentPassword: PASSWORD },
    { newPassword: NEW_PASSWORD },
    { currentPassword: '', newPassword: NEW_PASSWORD },
    { currentPassword: PASSWORD, newPassword: 'x'.repeat(257) },
    null,
    'texto',
  ]) {
    await assert.rejects(
      () => stack.controller.changePassword(authedRequest(login), body),
      (error) => error instanceof BadRequestException && error.getStatus() === 400,
    );
  }

  // Nada mudou: a senha antiga continua a entrar.
  await loginAs(stack, EMAIL_A);
});

test('5. Rate-limit: 5 senhas atuais erradas bloqueiam a 6.ª tentativa (429), mesmo certa', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_A);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      () =>
        stack.controller.changePassword(authedRequest(login), {
          currentPassword: 'Senha-Errada-123!',
          newPassword: NEW_PASSWORD,
        }),
      UnauthorizedException,
    );
  }
  await assert.rejects(
    () =>
      stack.controller.changePassword(authedRequest(login), {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
});

test('6. PATCH /auth/me atualiza só o nome do próprio utilizador e devolve a visão de GET /auth/me', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);

  const view = await stack.controller.updateMe(authedRequest(login), {
    name: '  Bruno Novo Nome  ',
    // Campos extra são ignorados: não muda email nem outro utilizador.
    email: 'hacker@moravoz.local',
    id: USER_A,
    userId: USER_A,
  });
  assert.equal(view.userId, USER_B);
  assert.equal(view.tenantId, TENANT_A);
  assert.equal(view.role, 'resident');
  assert.equal(view.unitId, UNIT_A);
  assert.equal(view.fullName, 'Bruno Novo Nome');
  assert.equal(view.organizationName, 'Condomínio A');

  const me = await stack.controller.me(authedRequest(login));
  assert.equal(me.fullName, 'Bruno Novo Nome');

  const other = stack.store.users.find((u) => u.id === USER_A);
  assert.equal(other.full_name, 'Ana Teste');
  const self = stack.store.users.find((u) => u.id === USER_B);
  assert.equal(self.email, EMAIL_B);
});

test('7. PATCH /auth/me rejeita nome vazio/curto/longo (400)', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_A);

  for (const body of [
    { name: '' },
    { name: '   ' },
    { name: 'A' },
    { name: 'x'.repeat(161) },
    { name: 42 },
    {},
    null,
  ]) {
    await assert.rejects(
      () => stack.controller.updateMe(authedRequest(login), body),
      (error) => error instanceof BadRequestException && error.getStatus() === 400,
    );
  }
  assert.equal(
    stack.store.users.find((u) => u.id === USER_A).full_name,
    'Ana Teste',
  );
});

test('8. Logout-all revoga todas as famílias (incl. atual e outro condomínio) e apaga os push tokens do utilizador', async () => {
  const stack = await makeStack();
  const current = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  const otherTenant = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_B);
  stack.store.pushTokens.push(
    { tenant_id: TENANT_A, user_id: USER_B, token: 'push-b-a' },
    { tenant_id: TENANT_B, user_id: USER_B, token: 'push-b-b' },
    { tenant_id: TENANT_A, user_id: USER_A, token: 'push-a' },
  );

  const result = await stack.controller.logoutAll(authedRequest(current));
  assert.deepEqual(result, { revoked: true });

  await assert.rejects(
    () => stack.refreshTokenService.refresh(current.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  await assert.rejects(
    () =>
      stack.refreshTokenService.refresh(otherTenant.refreshToken, '5.6.7.9'),
    UnauthorizedException,
  );
  assert.deepEqual(stack.store.pushTokens, [
    { tenant_id: TENANT_A, user_id: USER_A, token: 'push-a' },
  ]);
});

test('9. Sem autenticação: guard e endpoints respondem 401', async () => {
  const stack = await makeStack();

  const context = {
    switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
  };
  assert.throws(
    () => stack.guard.canActivate(context),
    (error) => error instanceof UnauthorizedException && error.getStatus() === 401,
  );

  const anonymous = { headers: {} };
  await assert.rejects(
    () =>
      stack.controller.changePassword(anonymous, {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    UnauthorizedException,
  );
  await assert.rejects(
    () => stack.controller.updateMe(anonymous, { name: 'Nome Novo' }),
    UnauthorizedException,
  );
  await assert.rejects(
    () => stack.controller.logoutAll(anonymous),
    UnauthorizedException,
  );
  // Token lixo também é 401 (nunca 503) no serviço.
  await assert.rejects(
    () =>
      stack.accountService.changePassword('token-lixo', {
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        refreshToken: null,
      }),
    (error) => error.code === 'INVALID_AUTH_TOKEN',
  );
});

test('10. Proprietário (sem tenant): troca senha mantendo a sessão, edita nome e logout-all', async () => {
  const stack = await makeStack();
  const current = await loginAs(stack, EMAIL_OWNER);
  const other = await loginAs(stack, EMAIL_OWNER);
  assert.equal(current.tenantId, null);

  const changed = await stack.controller.changePassword(
    authedRequest(current),
    {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      refreshToken: current.refreshToken,
    },
  );
  assert.deepEqual(changed, { changed: true });
  await assert.rejects(
    () => stack.refreshTokenService.refresh(other.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  const refreshed = await stack.refreshTokenService.refresh(
    current.refreshToken,
    '5.6.7.9',
  );
  assert.equal(refreshed.tenantId, null);
  assert.equal(refreshed.role, 'global_admin');

  const view = await stack.controller.updateMe(authedRequest(current), {
    name: 'Dono Novo Nome',
  });
  assert.equal(view.fullName, 'Dono Novo Nome');
  assert.equal(view.tenantId, null);
  assert.equal(view.organizationName, null);

  const revoked = await stack.controller.logoutAll(authedRequest(current));
  assert.deepEqual(revoked, { revoked: true });
  await assert.rejects(
    () => stack.refreshTokenService.refresh(refreshed.refreshToken, '5.6.7.10'),
    UnauthorizedException,
  );
});

test('11. Filtro global: código próprio preservado; 401 genérico continua HTTP_401', async () => {
  const stack = await makeStack();

  function runFilter(exception) {
    let statusCode = null;
    let body = null;
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({
          status(code) {
            statusCode = code;
            return {
              json(payload) {
                body = payload;
              },
            };
          },
        }),
        getRequest: () => ({ url: '/auth/change-password', method: 'POST' }),
      }),
    };
    stack.filter.catch(exception, host);
    return { statusCode, body };
  }

  const distinct = runFilter(
    new UnauthorizedException({
      code: 'invalid_current_password',
      message: 'Senha atual incorreta.',
    }),
  );
  assert.equal(distinct.statusCode, 401);
  assert.equal(distinct.body.statusCode, 401);
  assert.equal(distinct.body.code, 'invalid_current_password');
  assert.equal(distinct.body.message, 'Senha atual incorreta.');

  const generic = runFilter(new UnauthorizedException('Credenciais inválidas.'));
  assert.equal(generic.statusCode, 401);
  assert.equal(generic.body.code, 'HTTP_401');
  assert.equal(generic.body.message, 'Credenciais inválidas.');

  // Hash guardado nunca é o valor em claro da senha nova.
  const login = await loginAs(stack, EMAIL_A);
  await stack.controller.changePassword(authedRequest(login), {
    currentPassword: PASSWORD,
    newPassword: NEW_PASSWORD,
    refreshToken: login.refreshToken,
  });
  const stored = stack.store.users.find((u) => u.id === USER_A);
  assert.ok(!stored.password_hash.includes(NEW_PASSWORD));
  assert.ok(
    stack.store.refreshTokens.every(
      (row) => row.token_hash !== login.refreshToken,
    ),
  );
  assert.equal(sha256Hex(login.refreshToken).length, 64);
});

test('exportar: só dados do próprio utilizador, foto só referenciada', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  stack.store.calls.push(
    { id: 'call-b', answered_by_user_id: USER_B, has_visitor_photo: true, visitor_photo_captured_at: '2026-12-10T00:00:00.000Z' },
    { id: 'call-a', answered_by_user_id: USER_A, has_visitor_photo: false },
  );
  stack.store.gateLogs.push(
    { id: 'gate-b', triggered_by_user_id: USER_B },
    { id: 'gate-a', triggered_by_user_id: USER_A },
  );
  stack.store.invitations.push(
    { id: 'inv-1', user_id: USER_B, invited_by: USER_A, status: 'accepted' },
    { id: 'inv-2', user_id: USER_A, invited_by: USER_B, status: 'pending' },
  );

  const data = await stack.controller.exportMe(authedRequest(login));
  assert.equal(data.profile.email, EMAIL_B);
  assert.equal(data.memberships.items.length, 2);
  assert.deepEqual(data.answeredCalls.items.map((c) => c.id), ['call-b']);
  assert.equal(data.answeredCalls.items[0].has_visitor_photo, true);
  assert.ok(!JSON.stringify(data).includes('visitor_photo_data_url'));
  assert.deepEqual(data.gateCommands.items.map((g) => g.id), ['gate-b']);
  assert.deepEqual(data.invitationsReceived.items.map((i) => i.id), ['inv-1']);
  assert.deepEqual(data.invitationsSent.items.map((i) => i.id), ['inv-2']);
  assert.equal(data.answeredCalls.truncated, false);
});

test('excluir: senha errada 401 com código, nada muda', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  await assert.rejects(
    () =>
      stack.controller.deleteAccount(authedRequest(login), {
        password: 'Senha-Errada-123!',
      }),
    (error) =>
      error instanceof UnauthorizedException &&
      error.getResponse().code === 'invalid_current_password',
  );
  const user = stack.store.users.find((u) => u.id === USER_B);
  assert.equal(user.status, 'active');
  assert.equal(user.email, EMAIL_B);
  await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
});

test('excluir: anonimiza, revoga vínculos/sessões, retém logs, email libertado', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_A);
  const other = await loginAs(stack, EMAIL_B, PASSWORD, TENANT_B);
  stack.store.pushTokens.push({ user_id: USER_B }, { user_id: USER_A });
  stack.store.notifications.push({ id: 'n1', user_id: USER_B });
  stack.store.resetTokens.push({ user_id: USER_B, status: 'pending' });
  stack.store.invitations.push({
    id: 'inv-1', user_id: USER_B, invited_by: USER_A,
    status: 'pending', full_name: 'Bruno Teste', email: EMAIL_B,
  });
  stack.store.guestLinks.push({ id: 'gl1', created_by: USER_B, status: 'active' });
  stack.store.accessCodes.push({ id: 'ac1', created_by: USER_B, status: 'active' });
  stack.store.calls.push({ id: 'call-b', answered_by_user_id: USER_B });
  stack.store.auditActions.push({ id: 'audit-b', actor_user_id: USER_B, actor_name: 'Bruno Teste' });

  const result = await stack.controller.deleteAccount(authedRequest(login), {
    password: PASSWORD,
  });
  assert.deepEqual(result, { deleted: true });

  const user = stack.store.users.find((u) => u.id === USER_B);
  assert.equal(user.status, 'archived');
  assert.equal(user.full_name, 'Conta excluída');
  assert.equal(user.email, `deleted+${USER_B}@deleted.moravoz.local`);
  assert.equal(user.password_hash, null);
  assert.ok(user.memberships.every((m) => m.membership_status === 'revoked'));
  assert.equal(stack.store.pushTokens.length, 1);
  assert.equal(stack.store.notifications.length, 0);
  assert.equal(stack.store.resetTokens[0].status, 'revoked');
  assert.equal(stack.store.invitations[0].status, 'revoked');
  assert.equal(stack.store.invitations[0].full_name, 'Conta excluída');
  assert.equal(stack.store.guestLinks[0].status, 'revoked');
  assert.equal(stack.store.accessCodes[0].status, 'revoked');
  // Logs de segurança retidos (append-only), ligados ao id anonimizado.
  assert.equal(stack.store.calls.length, 1);
  assert.equal(stack.store.auditActions.length, 1);
  // Sessões mortas e login com email/senha antigos recusado.
  await assert.rejects(
    () => stack.refreshTokenService.refresh(other.refreshToken, '5.6.7.8'),
    UnauthorizedException,
  );
  await assert.rejects(
    () => loginAs(stack, EMAIL_B, PASSWORD, TENANT_A),
    UnauthorizedException,
  );
});

test('excluir: proprietário bloqueado (409)', async () => {
  const stack = await makeStack();
  const login = await loginAs(stack, EMAIL_OWNER);
  await assert.rejects(
    () =>
      stack.controller.deleteAccount(authedRequest(login), {
        password: PASSWORD,
      }),
    (error) =>
      error instanceof HttpException &&
      error.getStatus() === 409 &&
      error.getResponse().code === 'owner_cannot_delete_account',
  );
  assert.equal(
    stack.store.users.find((u) => u.id === OWNER).status,
    'active',
  );
});

test('excluir: único org_admin bloqueado até haver outro (409)', async () => {
  const stack = await makeStack();
  // USER_A vira org_admin único do TENANT_A.
  const userA = stack.store.users.find((u) => u.id === USER_A);
  userA.memberships[0].role = 'org_admin';
  const login = await loginAs(stack, EMAIL_A);
  await assert.rejects(
    () =>
      stack.controller.deleteAccount(authedRequest(login), {
        password: PASSWORD,
      }),
    (error) =>
      error instanceof HttpException &&
      error.getStatus() === 409 &&
      error.getResponse().code === 'last_org_admin' &&
      error.getResponse().organizations.includes('Condomínio A'),
  );
  assert.equal(userA.status, 'active');

  // Com outro org_admin ativo no imóvel, a exclusão passa.
  stack.store.users
    .find((u) => u.id === USER_B)
    .memberships.push({
      tenant_id: TENANT_A,
      role: 'org_admin',
      unit_id: null,
      membership_status: 'active',
      organization_status: 'active',
    });
  const result = await stack.controller.deleteAccount(authedRequest(login), {
    password: PASSWORD,
  });
  assert.deepEqual(result, { deleted: true });
});
