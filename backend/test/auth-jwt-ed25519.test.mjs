import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';

import {
  EnvironmentValidationError,
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { CrossTenantAccessViolationError } from '../dist/core/tenancy/tenancy.errors.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { buildPgPoolConfig } from '../dist/core/database/postgres-pool.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { JwtAuthGuard } from '../dist/core/auth/auth.guard.js';
import {
  AuthConfigurationError,
  AuthExtensionError,
  ExpiredAuthTokenError,
  InvalidAuthTokenError,
} from '../dist/core/auth/auth.errors.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UNIT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function base64UrlEncode(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

/** Par Ed25519 gerado na hora, exclusivamente para os testes. */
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

function validPayload(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: USER_A,
    tenant_id: TENANT_A,
    role: 'syndic',
    iss: 'moravoz',
    aud: 'moravoz',
    iat: now,
    nbf: now,
    exp: now + 900,
    jti: now,
    ...overrides,
  };
}

function defaultMemberships() {
  return [
    {
      tenant_id: TENANT_A,
      user_id: USER_A,
      role: 'syndic',
      unit_id: null,
      membership_status: 'active',
      organization_status: 'active',
      user_status: 'active',
    },
  ];
}

/**
 * Pool em memória que simula o PostgreSQL + pg_session_jwt:
 * - `auth.init()` falha se a extensão não estiver instalada ou se a JWK
 *   não tiver sido entregue no startup da conexão;
 * - `auth.jwt_session_init($1)` verifica MESMO a assinatura Ed25519 com
 *   a JWK pública de teste, a expiração e o `jti` crescente por sessão;
 * - `auth.session()` devolve os claims da sessão JWT (ou os claims
 *   adulterados de `tamperSession`, para o teste de divergência);
 * - a consulta de memberships respeita o tenant definido via set_config
 *   (simulação do RLS) e os status ativos.
 */
function createFakeJwtPool(keyPair, options = {}) {
  const {
    memberships = defaultMemberships(),
    users = [{ id: USER_A, full_name: 'Ana Síndica' }],
    organizations = [],
    extensionInstalled = true,
    jwkDelivered = true,
    tamperSession = null,
  } = options;
  const publicKey = createPublicKey({ key: keyPair.publicJwk, format: 'jwk' });
  const executedCommands = [];
  let connectCount = 0;
  let releaseCount = 0;

  function makeClient() {
    const state = {
      scope: '',
      tenantId: '',
      jwtSession: null,
      lastJti: null,
    };
    let txSnapshot = null;

    return {
      isBroken: () => false,
      async query(text, params = []) {
        executedCommands.push({ text, params: [...params] });

        if (text === 'BEGIN') {
          txSnapshot = { ...state };
          return { rows: [], rowCount: 0 };
        }

        if (text === 'SELECT auth.init()') {
          if (!extensionInstalled) {
            const error = new Error('function auth.init() does not exist');
            error.code = '42883';
            throw error;
          }
          if (!jwkDelivered) {
            throw new Error('Missing runtime parameter: pg_session_jwt.jwk');
          }
          return { rows: [{ init: '' }], rowCount: 1 };
        }

        if (text === 'SELECT auth.jwt_session_init($1)') {
          const rawToken = params[0];
          const parts = String(rawToken).split('.');
          if (parts.length !== 3) {
            throw new Error('invalid JWT format');
          }
          const payload = JSON.parse(
            Buffer.from(parts[1], 'base64url').toString('utf8'),
          );
          const signatureValid = cryptoVerify(
            null,
            Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
            publicKey,
            Buffer.from(parts[2], 'base64url'),
          );
          if (!signatureValid) {
            throw new Error('invalid JWT signature');
          }
          const now = Math.floor(Date.now() / 1000);
          if (typeof payload.exp === 'number' && payload.exp <= now) {
            const error = new Error('Token used after it has expired');
            error.detail = `exp=${payload.exp}`;
            throw error;
          }
          if (
            typeof payload.jti === 'number' &&
            state.lastJti !== null &&
            payload.jti <= state.lastJti
          ) {
            throw new Error('jti must be strictly greater than previous jti');
          }
          state.jwtSession = payload;
          state.lastJti = payload.jti ?? null;
          return { rows: [{ jwt_session_init: '' }], rowCount: 1 };
        }

        if (text === 'SELECT auth.user_id() AS user_id, auth.session() AS session') {
          if (!state.jwtSession) {
            throw new Error('no JWT session initialized');
          }
          const session = tamperSession
            ? { ...state.jwtSession, ...tamperSession }
            : state.jwtSession;
          return {
            rows: [{ user_id: session.sub, session }],
            rowCount: 1,
          };
        }

        if (text.startsWith('SELECT set_config($1, $2, true)')) {
          const [k1, v1, k2, v2] = params;
          if (k1 === 'app.current_access_scope') state.scope = v1;
          if (k1 === 'app.current_tenant_id') state.tenantId = v1;
          if (k2 === 'app.current_access_scope') state.scope = v2;
          if (k2 === 'app.current_tenant_id') state.tenantId = v2;
          return { rows: [{ set_config: v1 }], rowCount: 1 };
        }

        if (text.includes('FROM moravoz_core.organization_memberships')) {
          const [tenantId, userId, role, unitId] = params;
          // Simulação do RLS: sem tenant definido, nada é visível.
          if (state.scope !== 'tenant' || state.tenantId !== tenantId) {
            return { rows: [], rowCount: 0 };
          }
          const rows = memberships
            .filter(
              (m) =>
                m.tenant_id === tenantId &&
                m.user_id === userId &&
                m.role === role &&
                m.membership_status === 'active' &&
                m.organization_status === 'active' &&
                m.user_status === 'active' &&
                (unitId === null ? m.unit_id === null : m.unit_id === unitId),
            )
            .map((m) => ({ role: m.role, unit_id: m.unit_id }));
          return { rows, rowCount: rows.length };
        }

        // Nome do utilizador da sessão (GET /auth/me): o RLS deixa ver
        // o próprio utilizador com vínculo no tenant ativo.
        if (text.includes('FROM moravoz_core.users')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          return {
            rows: user ? [{ full_name: user.full_name }] : [],
            rowCount: user ? 1 : 0,
          };
        }

        // Nome e imagens do imóvel do tenant (GET /auth/me): o RLS
        // deixa ver o próprio imóvel com vínculo ativo.
        if (text.includes('FROM moravoz_core.organizations')) {
          const [tenantId] = params;
          const org = organizations.find((o) => o.id === tenantId);
          return {
            rows: org
              ? [
                  {
                    name: org.name ?? null,
                    organization_type: org.organization_type ?? null,
                    logo_url: org.logo_url ?? null,
                    entrance_photo_url: org.entrance_photo_url ?? null,
                  },
                ]
              : [],
            rowCount: org ? 1 : 0,
          };
        }

        if (text === 'DISCARD ALL') {
          state.scope = '';
          state.tenantId = '';
          state.jwtSession = null;
          state.lastJti = null;
          return { rows: [], rowCount: 0 };
        }

        if (text === 'COMMIT' || text === 'ROLLBACK') {
          if (text === 'ROLLBACK' && txSnapshot) {
            Object.assign(state, txSnapshot);
          }
          txSnapshot = null;
          return { rows: [], rowCount: 0 };
        }

        return { rows: [], rowCount: 0 };
      },
      release() {
        releaseCount += 1;
      },
    };
  }

  return {
    executedCommands,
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

function makeAuthStack(keyPair, pool, envOverrides = {}) {
  const config = validateBackendEnv(createBaseTestEnv(keyPair, envOverrides));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const dbAccess = new DatabaseAccessService(pool, tenantContext, logger);
  const authSession = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  return { config, configService, tokenService, tenantContext, authContext, dbAccess, authSession };
}

test('1. Assinatura e verificação local: round-trip, jti crescente e TTL', () => {
  const keyPair = makeTestKeyPair();
  const { tokenService } = makeAuthStack(keyPair, createFakeJwtPool(keyPair));

  const tokenA = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });
  const tokenB = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  const sessionA = tokenService.verifyAuthToken(tokenA);
  const sessionB = tokenService.verifyAuthToken(tokenB);

  assert.equal(sessionA.userId, USER_A);
  assert.equal(sessionA.tenantId, TENANT_A);
  assert.equal(sessionA.role, 'syndic');
  assert.equal(sessionA.unitId, null);
  assert.equal(sessionA.issuer, 'moravoz');
  assert.equal(sessionA.audience, 'moravoz');
  assert.equal(sessionA.expiresAt - sessionA.issuedAt, 900);
  assert.equal(sessionA.kid, 'test-kid-1');
  assert.ok(Number.isSafeInteger(sessionA.jti));
  assert.ok(sessionB.jti > sessionA.jti, 'jti tem de crescer entre emissões');
});

test('2. Verificação local rejeita assinatura adulterada, token expirado e claims inválidas', () => {
  const keyPair = makeTestKeyPair();
  const { tokenService } = makeAuthStack(keyPair, createFakeJwtPool(keyPair));

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  // Payload adulterado (role trocado) com a assinatura original
  const parts = token.split('.');
  const tamperedPayload = base64UrlEncode(
    JSON.stringify({ ...validPayload(), role: 'org_admin' }),
  );
  assert.throws(
    () => tokenService.verifyAuthToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`),
    InvalidAuthTokenError,
  );

  // Expirado (emitido há 1h, TTL 60s)
  const now = Math.floor(Date.now() / 1000);
  const expired = tokenService.signAuthToken(
    { userId: USER_A, tenantId: TENANT_A, role: 'syndic' },
    { issuedAtSeconds: now - 3600, ttlSeconds: 60 },
  );
  assert.throws(() => tokenService.verifyAuthToken(expired), ExpiredAuthTokenError);

  // iss / aud errados (assinados com a mesma chave, outro emissor)
  assert.throws(
    () => tokenService.verifyAuthToken(craftToken(keyPair, validPayload({ iss: 'outro' }))),
    InvalidAuthTokenError,
  );
  assert.throws(
    () => tokenService.verifyAuthToken(craftToken(keyPair, validPayload({ aud: 'outro' }))),
    InvalidAuthTokenError,
  );

  // Papel fora da allowlist, sub/tenant inválidos
  assert.throws(
    () => tokenService.verifyAuthToken(craftToken(keyPair, validPayload({ role: 'member' }))),
    InvalidAuthTokenError,
  );
  assert.throws(
    () => tokenService.verifyAuthToken(craftToken(keyPair, validPayload({ sub: 'nao-uuid' }))),
    InvalidAuthTokenError,
  );
  assert.throws(
    () =>
      tokenService.verifyAuthToken(
        craftToken(keyPair, validPayload({ tenant_id: 'nao-uuid' })),
      ),
    InvalidAuthTokenError,
  );

  // Assinar com role fora da allowlist também é rejeitado na emissão
  assert.throws(
    () =>
      tokenService.signAuthToken({
        userId: USER_A,
        tenantId: TENANT_A,
        role: 'member',
      }),
    InvalidAuthTokenError,
  );
});

test('3. Validação de ambiente: rejeita JWK com campo privado "d" e chave privada divergente', () => {
  const keyPair = makeTestKeyPair();
  const otherKeyPair = makeTestKeyPair('test-kid-2');

  // JWK pública com campo privado 'd' (nunca pode ir para o env)
  const jwkWithPrivate = { ...keyPair.publicJwk, d: 'campo-privado-proibido' };
  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv(keyPair, {
          AUTH_JWT_PUBLIC_JWK: JSON.stringify(jwkWithPrivate),
        }),
      ),
    EnvironmentValidationError,
  );

  // Chave privada de outro par (parte pública diverge do 'x' da JWK)
  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv(keyPair, {
          AUTH_JWT_PRIVATE_KEY_PEM: otherKeyPair.privatePem,
        }),
      ),
    EnvironmentValidationError,
  );

  // Par válido: resumo seguro expõe só booleanos, nunca o material da chave
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const service = new AppConfigService(config);
  const summary = service.getSafeSummary();
  assert.equal(summary.authJwt.publicJwkConfigured, true);
  assert.equal(summary.authJwt.signingEnabled, true);
  assert.equal(summary.authJwt.verificationEnabled, true);
  assert.equal(summary.authJwt.issuer, 'moravoz');
  assert.ok(!JSON.stringify(summary).includes(keyPair.privatePem.slice(0, 20)));
  assert.ok(!('privateKeyPem' in summary.authJwt));
  assert.ok(!('publicJwk' in summary.authJwt));

  // Sem JWK: verificação e emissão indisponíveis (fail-closed), resto ok
  const noJwtConfig = validateBackendEnv(
    createBaseTestEnv(keyPair, {
      AUTH_JWT_PUBLIC_JWK: '',
      AUTH_JWT_PRIVATE_KEY_PEM: '',
    }),
  );
  const noJwtService = new AppConfigService(noJwtConfig);
  assert.equal(noJwtService.getSafeSummary().authJwt.verificationEnabled, false);
  assert.equal(noJwtService.getSafeSummary().authJwt.signingEnabled, false);
});

test('4. Pool: JWK pública vai no startup da conexão; sem JWK, nada muda', () => {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const compact = config.authJwt.publicJwkCompact;

  const withJwk = buildPgPoolConfig(config.database, {
    authJwtPublicJwkCompact: compact,
  });
  assert.equal(withJwk.options, `-c pg_session_jwt.jwk=${compact}`);
  const jwkPart = withJwk.options.split('pg_session_jwt.jwk=')[1];
  assert.ok(
    jwkPart && !jwkPart.includes(' '),
    'a JWK compacta (após o parâmetro -c) não pode conter espaços',
  );

  const withoutJwk = buildPgPoolConfig(config.database);
  assert.equal('options' in withoutJwk, false);
});

test('5. Transação autenticada: caminho feliz valida no banco e isola o tenant', async () => {
  const keyPair = makeTestKeyPair();
  const pool = createFakeJwtPool(keyPair);
  const { tokenService, authSession, tenantContext, authContext } = makeAuthStack(
    keyPair,
    pool,
  );

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  const view = await authSession.validateSessionInDb(token);
  assert.deepEqual(view, {
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
    unitId: null,
    fullName: 'Ana Síndica',
    email: null,
    organizationName: null,
    organizationType: null,
    organizationLogoUrl: null,
    organizationEntrancePhotoUrl: null,
    memberships: [],
  });

  // auth.init + jwt_session_init + set_config foram executados nesta ordem
  const texts = pool.executedCommands.map((c) => c.text);
  assert.ok(texts.indexOf('SELECT auth.init()') > -1);
  assert.ok(texts.indexOf('SELECT auth.jwt_session_init($1)') > -1);
  assert.ok(texts.some((t) => t.startsWith('SELECT set_config($1, $2, true)')));
  assert.ok(
    texts.indexOf('SELECT auth.jwt_session_init($1)') <
      texts.findIndex((t) => t.startsWith('SELECT set_config($1, $2, true)')),
    'a sessão JWT tem de ser validada antes de definir o tenant',
  );

  // Dentro da operação, os contextos de tenant e de autenticação existem
  const seen = await authSession.withAuthenticatedOperation(
    tokenService.signAuthToken({
      userId: USER_A,
      tenantId: TENANT_A,
      role: 'syndic',
    }),
    async (_executor, ctx, session) => ({
      tenantId: tenantContext.requireTenantContext().tenantId,
      authUserId: authContext.requireAuthSession().userId,
      ctxTenantId: ctx.tenantId,
      role: session.role,
    }),
  );
  assert.deepEqual(seen, {
    tenantId: TENANT_A,
    authUserId: USER_A,
    ctxTenantId: TENANT_A,
    role: 'syndic',
  });

  // Fora da transação, nenhum contexto residual e conexão limpa
  assert.equal(tenantContext.getCurrentTenantContext(), undefined);
  assert.equal(authContext.getCurrentAuthSession(), undefined);
  assert.equal(pool.getStats().connectCount, pool.getStats().releaseCount);
});

test('6. Sessão do banco divergente das claims locais é rejeitada (rollback)', async () => {
  const keyPair = makeTestKeyPair();
  const pool = createFakeJwtPool(keyPair, { tamperSession: { tenant_id: TENANT_B } });
  const { tokenService, authSession } = makeAuthStack(keyPair, pool);

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  await assert.rejects(() => authSession.validateSessionInDb(token), InvalidAuthTokenError);
  assert.equal(pool.getStats().connectCount, pool.getStats().releaseCount);
});

test('7. Vínculo inativo, organização suspensa e acesso cruzado são rejeitados', async () => {
  const keyPair = makeTestKeyPair();

  const cases = [
    {
      name: 'membership suspensa',
      memberships: [
        { ...defaultMemberships()[0], membership_status: 'suspended' },
      ],
    },
    {
      name: 'organização suspensa',
      memberships: [
        { ...defaultMemberships()[0], organization_status: 'suspended' },
      ],
    },
    {
      name: 'usuário suspenso',
      memberships: [{ ...defaultMemberships()[0], user_status: 'suspended' }],
    },
    {
      name: 'token do tenant A sem vínculo no tenant A (só no B)',
      memberships: [
        {
          tenant_id: TENANT_B,
          user_id: USER_A,
          role: 'syndic',
          unit_id: null,
          membership_status: 'active',
          organization_status: 'active',
          user_status: 'active',
        },
      ],
    },
    {
      name: 'unit_id do token diverge do vínculo',
      memberships: defaultMemberships(),
      tokenUnitId: UNIT_A,
    },
  ];

  for (const testCase of cases) {
    const pool = createFakeJwtPool(keyPair, { memberships: testCase.memberships });
    const { tokenService, authSession } = makeAuthStack(keyPair, pool);
    const token = tokenService.signAuthToken({
      userId: USER_A,
      tenantId: TENANT_A,
      role: 'syndic',
      ...(testCase.tokenUnitId ? { unitId: testCase.tokenUnitId } : {}),
    });
    await assert.rejects(
      () => authSession.validateSessionInDb(token),
      CrossTenantAccessViolationError,
      testCase.name,
    );
    assert.equal(pool.getStats().connectCount, pool.getStats().releaseCount);
  }
});

test('8. Defesa em profundidade: o banco rejeita assinatura inválida e token expirado mesmo com verificador local permissivo', async () => {
  const keyPair = makeTestKeyPair();
  const pool = createFakeJwtPool(keyPair);
  const { tokenService, dbAccess } = makeAuthStack(keyPair, pool);

  // Verificador local permissivo (simula um bug/compromisso na camada local):
  // devolve as claims sem verificar a assinatura. O banco tem de barrar.
  const permissiveVerifier = {
    verifyAuthToken: () => ({
      userId: USER_A,
      tenantId: TENANT_A,
      role: 'syndic',
      unitId: null,
      issuer: 'moravoz',
      audience: 'moravoz',
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 900,
      jti: Math.floor(Date.now() / 1000),
      kid: 'test-kid-1',
    }),
  };

  const validToken = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });
  const parts = validToken.split('.');
  const tamperedPayload = base64UrlEncode(
    JSON.stringify({ ...validPayload(), role: 'org_admin' }),
  );
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

  await assert.rejects(
    () =>
      dbAccess.withAuthenticatedTenantTransaction(
        tamperedToken,
        async () => 'never',
        permissiveVerifier,
      ),
    InvalidAuthTokenError,
  );

  const now = Math.floor(Date.now() / 1000);
  const expiredToken = craftToken(
    keyPair,
    validPayload({ iat: now - 3600, nbf: now - 3600, exp: now - 3540 }),
  );
  await assert.rejects(
    () =>
      dbAccess.withAuthenticatedTenantTransaction(
        expiredToken,
        async () => 'never',
        permissiveVerifier,
      ),
    ExpiredAuthTokenError,
  );
});

test('9. Sem verificador, sem extensão ou sem JWK no startup: fail-closed antes de qualquer operação', async () => {
  const keyPair = makeTestKeyPair();
  const pool = createFakeJwtPool(keyPair);
  const { tokenService, dbAccess } = makeAuthStack(keyPair, pool);
  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  // Sem verificador: recusa sem sequer abrir conexão
  await assert.rejects(
    () => dbAccess.withAuthenticatedTenantTransaction(token, async () => 'never'),
    AuthConfigurationError,
  );
  assert.equal(pool.getStats().connectCount, 0);

  // Extensão não instalada no banco
  const noExtPool = createFakeJwtPool(keyPair, { extensionInstalled: false });
  const noExtStack = makeAuthStack(keyPair, noExtPool);
  await assert.rejects(
    () => noExtStack.authSession.validateSessionInDb(token),
    AuthExtensionError,
  );

  // JWK não entregue no startup da conexão
  const noJwkPool = createFakeJwtPool(keyPair, { jwkDelivered: false });
  const noJwkStack = makeAuthStack(keyPair, noJwkPool);
  await assert.rejects(
    () => noJwkStack.authSession.validateSessionInDb(token),
    AuthConfigurationError,
  );
});

test('10. Guard: aceita token válido e anexa a sessão; rejeita ausente ou inválido', () => {
  const keyPair = makeTestKeyPair();
  const { tokenService } = makeAuthStack(keyPair, createFakeJwtPool(keyPair));
  const guard = new JwtAuthGuard(tokenService);

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  const request = { headers: { authorization: `Bearer ${token}` } };
  const context = {
    switchToHttp: () => ({ getRequest: () => request }),
  };
  assert.equal(guard.canActivate(context), true);
  assert.equal(request.authSession?.userId, USER_A);
  assert.equal(request.authSession?.tenantId, TENANT_A);
  assert.equal(request.authToken, token);

  const noTokenRequest = { headers: {} };
  assert.throws(
    () =>
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => noTokenRequest }),
      }),
    UnauthorizedException,
  );

  const badRequest = { headers: { authorization: 'Bearer token.invalido.aqui' } };
  assert.throws(
    () =>
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => badRequest }),
      }),
    UnauthorizedException,
  );
});

test('11. AuthContextService: exige sessão, propaga-a e bloqueia troca de sessão', async () => {
  const keyPair = makeTestKeyPair();
  const { authContext, tokenService } = makeAuthStack(keyPair, createFakeJwtPool(keyPair));

  assert.equal(authContext.getCurrentAuthSession(), undefined);
  assert.throws(() => authContext.requireAuthSession(), InvalidAuthTokenError);

  const session = tokenService.verifyAuthToken(
    tokenService.signAuthToken({
      userId: USER_A,
      tenantId: TENANT_A,
      role: 'syndic',
    }),
  );

  const seen = await authContext.runWithVerifiedAuthSession(session, async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return authContext.requireAuthSession().userId;
  });
  assert.equal(seen, USER_A);
  assert.equal(authContext.getCurrentAuthSession(), undefined);

  // Troca de usuário dentro da mesma requisição -> bloqueada
  const otherSession = tokenService.verifyAuthToken(
    tokenService.signAuthToken({
      userId: USER_B,
      tenantId: TENANT_A,
      role: 'syndic',
    }),
  );
  assert.throws(
    () =>
      authContext.runWithVerifiedAuthSession(session, () =>
        authContext.runWithVerifiedAuthSession(otherSession, () => 'never'),
      ),
    InvalidAuthTokenError,
  );
});

test('12. Caminho compatível com Neon: valida sessão sem pg_session_jwt', async () => {
  const keyPair = makeTestKeyPair();
  // Mesmo sem extensão e sem JWK no startup, o caminho Neon funciona:
  // verificação local + vínculo ativo + RLS.
  const pool = createFakeJwtPool(keyPair, {
    extensionInstalled: false,
    jwkDelivered: false,
  });
  const { authSession, tokenService } = makeAuthStack(keyPair, pool);

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });
  const view = await authSession.validateSessionInDbNeon(token);
  assert.deepEqual(view, {
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
    unitId: null,
    fullName: 'Ana Síndica',
    email: null,
    organizationName: null,
    organizationType: null,
    organizationLogoUrl: null,
    organizationEntrancePhotoUrl: null,
    memberships: [],
  });
});

test('12b. GET /auth/me devolve o nome e as imagens do imóvel do tenant (data URL incluída)', async () => {
  const keyPair = makeTestKeyPair();
  const logoDataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const pool = createFakeJwtPool(keyPair, {
    organizations: [
      {
        id: TENANT_A,
        name: 'Condomínio A',
        organization_type: 'seasonal_house',
        logo_url: logoDataUrl,
        entrance_photo_url: 'https://exemplo.local/entrada.jpg',
      },
    ],
  });
  const { authSession, tokenService } = makeAuthStack(keyPair, pool);

  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });

  // Caminho Neon (o que corre em produção) e caminho com pg_session_jwt
  // devolvem o mesmo nome e as mesmas imagens — os clientes lêem-nos
  // da sessão.
  for (const validate of [
    () => authSession.validateSessionInDbNeon(token),
    () => authSession.validateSessionInDb(token),
  ]) {
    const view = await validate();
    assert.equal(view.organizationName, 'Condomínio A');
    assert.equal(view.organizationType, 'seasonal_house');
    assert.equal(view.organizationLogoUrl, logoDataUrl);
    assert.equal(
      view.organizationEntrancePhotoUrl,
      'https://exemplo.local/entrada.jpg',
    );
  }
});

test('13. Caminho compatível com Neon: vínculo suspenso ou unit_id divergente rejeitados', async () => {
  const keyPair = makeTestKeyPair();
  const { authSession, tokenService } = makeAuthStack(
    keyPair,
    createFakeJwtPool(keyPair, {
      memberships: [
        {
          tenant_id: TENANT_A,
          user_id: USER_A,
          role: 'syndic',
          unit_id: null,
          membership_status: 'suspended',
          organization_status: 'active',
          user_status: 'active',
        },
      ],
    }),
  );
  const token = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });
  await assert.rejects(
    () => authSession.validateSessionInDbNeon(token),
    InvalidAuthTokenError,
  );

  // unit_id do token divergente do vínculo (morador de outra unidade)
  const residentStack = makeAuthStack(keyPair, createFakeJwtPool(keyPair));
  const residentToken = residentStack.tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
    unitId: UNIT_A,
  });
  await assert.rejects(
    () => residentStack.authSession.validateSessionInDbNeon(residentToken),
    InvalidAuthTokenError,
  );
});
