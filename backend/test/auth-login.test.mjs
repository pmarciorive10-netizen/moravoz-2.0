import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import {
  EnvironmentValidationError,
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { GlobalHttpExceptionFilter } from '../dist/shared/filters/global-http-exception.filter.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthLoginService, validateLoginInput } from '../dist/core/auth/auth-login.service.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import { RefreshTokenService } from '../dist/core/auth/refresh-token.service.js';
import {
  hashPassword,
  isSupportedPasswordHashFormat,
  verifyPassword,
} from '../dist/core/auth/password-hash.js';
import { createBackendApp } from '../dist/app.bootstrap.js';
import { seedTestUser } from '../scripts/seed-test-user.mjs';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_C = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const UNIT_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EMAIL_A = 'teste@moravoz.local';
const EMAIL_B = 'outra@moravoz.local';
const EMAIL_C = 'admin-morador@moravoz.local';
const PASSWORD = 'Senha-Forte-123!';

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

/**
 * Utilizadores em memória para o login (com hash scrypt REAL gerado na
 * hora — os testes de login usam a mesma função de produção).
 */
async function makeUsers() {
  const hashA = await hashPassword(PASSWORD);
  const hashB = await hashPassword(PASSWORD);
  const hashC = await hashPassword(PASSWORD);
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
          organization_name: 'Condomínio A',
          unit_code: null,
          unit_block_label: null,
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
          organization_name: 'Condomínio A',
          unit_code: '101',
          unit_block_label: 'A',
          membership_status: 'active',
          organization_status: 'active',
        },
        {
          tenant_id: TENANT_B,
          role: 'syndic',
          unit_id: null,
          organization_name: 'Condomínio B',
          unit_code: null,
          unit_block_label: null,
          membership_status: 'active',
          organization_status: 'active',
        },
      ],
    },
    {
      // Mesmo e-mail, dois papéis no MESMO imóvel: administrador da
      // residência (vínculo mais antigo) + morador da unidade 101.
      // Sem papel pedido, o login escolhe o vínculo mais antigo
      // (org_admin); com papel pedido, escolhe o papel pedido.
      id: USER_C,
      email: EMAIL_C,
      password_hash: hashC,
      status: 'active',
      last_login_at: null,
      memberships: [
        {
          tenant_id: TENANT_A,
          role: 'org_admin',
          unit_id: null,
          organization_name: 'Condomínio A',
          unit_code: null,
          unit_block_label: null,
          membership_status: 'active',
          organization_status: 'active',
        },
        {
          tenant_id: TENANT_A,
          role: 'resident',
          unit_id: UNIT_A,
          organization_name: 'Condomínio A',
          unit_code: '101',
          unit_block_label: 'A',
          membership_status: 'active',
          organization_status: 'active',
        },
      ],
    },
  ];
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`:
 * - só vê `users`/`memberships` com `app.current_access_scope =
 *   'global_admin'` (simulação do RLS: sem esse escopo, nada é visível
 *   e o UPDATE é recusado);
 * - `SELECT ... WHERE email = $1` devolve o usuário; a consulta de
 *   vínculos devolve só os vínculos ativos (membership + organização).
 */
function createFakeGlobalAdminPool(users) {
  let connectCount = 0;
  let releaseCount = 0;
  const executedQueries = [];

  function makeClient() {
    const state = { scope: '' };
    let txSnapshot = null;

    return {
      isBroken: () => false,
      async query(text, params = []) {
        executedQueries.push(text);
        if (text === 'BEGIN') {
          txSnapshot = { scope: state.scope };
          return { rows: [], rowCount: 0 };
        }
        if (text === 'COMMIT' || text === 'ROLLBACK') {
          if (text === 'ROLLBACK' && txSnapshot) {
            Object.assign(state, txSnapshot);
          }
          txSnapshot = null;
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
              organization_name: m.organization_name ?? null,
              organization_type: m.organization_type ?? null,
              unit_code: m.unit_code ?? null,
              unit_block_label: m.unit_block_label ?? null,
            }));
          return { rows, rowCount: rows.length };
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
        return { rows: [], rowCount: 0 };
      },
      release() {
        releaseCount += 1;
      },
    };
  }

  return {
    executedQueries,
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

/** Pool comum que NUNCA deve ser tocado pelo login (falha se for usado). */
function createForbiddenAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('o login nunca deve usar o pool comum moravoz_app');
    },
  };
}

async function makeLoginStack(users, envOverrides = {}, limiterOverrides = {}) {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair, envOverrides));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const appPool = createForbiddenAppPool();
  const globalAdminPool = createFakeGlobalAdminPool(users);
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
  return {
    keyPair,
    config,
    configService,
    tokenService,
    tenantContext,
    dbAccess,
    limiter,
    loginService,
    refreshTokenService,
    globalAdminPool,
  };
}

test('1. Hash de senha scrypt: formato, round-trip e rejeição de adulteração', async () => {
  const hash = await hashPassword(PASSWORD);
  assert.ok(hash.startsWith('scrypt$v=1$N=16384$r=8$p=1$'));
  assert.ok(hash.length >= 20, 'o hash tem de respeitar o CHECK da tabela users');
  assert.ok(isSupportedPasswordHashFormat(hash));
  assert.equal(await verifyPassword(PASSWORD, hash), true);
  assert.equal(await verifyPassword('Senha-Errada-123!', hash), false);
  assert.equal(await verifyPassword(PASSWORD, null), false);
  assert.equal(await verifyPassword(PASSWORD, 'bcrypt$2b$10$qualquer-coisa'), false);
  assert.equal(await verifyPassword(PASSWORD, ''), false);
  // Salt aleatório: dois hashes da mesma senha são diferentes e ambos verificam
  const hash2 = await hashPassword(PASSWORD);
  assert.notEqual(hash, hash2);
  assert.equal(await verifyPassword(PASSWORD, hash2), true);
  // Hash adulterado (um caractere do meio trocado) é rejeitado.
  // Nota: trocar o ÚLTIMO caractere era flaky — o último char base64url
  // da chave derivada (64 bytes) carrega bits de padding, por isso a
  // troca nem sempre alterava os bytes decodificados e a verificação
  // por vezes continuava a aceitar. Um char do meio é sempre
  // significativo e a adulteração é determinística.
  const mid = Math.floor(hash.length / 2);
  const tampered = `${hash.slice(0, mid)}${hash[mid] === 'A' ? 'B' : 'A'}${hash.slice(mid + 1)}`;
  assert.equal(await verifyPassword(PASSWORD, tampered), false);
});

test('2. Login: caminho feliz emite token válido e atualiza last_login_at', async () => {
  const users = await makeUsers();
  const { loginService, tokenService } = await makeLoginStack(users);

  const result = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.equal(result.userId, USER_A);
  assert.equal(result.tenantId, TENANT_A);
  assert.equal(result.role, 'syndic');
  assert.equal(result.unitId, null);
  assert.equal(result.expiresInSeconds, 900);

  // O token emitido verifica-se localmente e corresponde à sessão
  const session = tokenService.verifyAuthToken(result.token);
  assert.equal(session.userId, USER_A);
  assert.equal(session.tenantId, TENANT_A);
  assert.equal(session.role, 'syndic');

  // last_login_at foi atualizado no sucesso
  assert.ok(users[0].last_login_at !== null);
});

test('3. Login: e-mail normalizado e tenantId explícito; morador com unidade', async () => {
  const users = await makeUsers();
  const { loginService, tokenService } = await makeLoginStack(users);

  // E-mail com maiúsculas/espaços normaliza para o guardado
  const result = await loginService.login(
    { email: '  TESTE@Moravoz.Local ', password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in result));
  assert.equal(result.userId, USER_A);

  // Utilizador com 2 vínculos: tenantId explícito escolhe o vínculo
  const resident = await loginService.login(
    { email: EMAIL_B, password: PASSWORD, tenantId: TENANT_A },
    '5.6.7.8',
  );
  assert.ok(!('requiresTenantSelection' in resident));
  assert.equal(resident.tenantId, TENANT_A);
  assert.equal(resident.role, 'resident');
  assert.equal(resident.unitId, UNIT_A);
  const session = tokenService.verifyAuthToken(resident.token);
  assert.equal(session.unitId, UNIT_A);
});

test('4. Login: senha errada, e-mail inexistente, conta suspensa e sem vínculo dão o MESMO 401', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);

  const cases = [
    {
      name: 'senha errada',
      input: { email: EMAIL_A, password: 'Senha-Errada-123!', tenantId: null },
    },
    {
      name: 'e-mail inexistente',
      input: { email: 'nao-existe@moravoz.local', password: PASSWORD, tenantId: null },
    },
    {
      name: 'conta suspensa',
      input: { email: EMAIL_A, password: PASSWORD, tenantId: null },
      mutate: () => {
        users[0].status = 'suspended';
      },
      restore: () => {
        users[0].status = 'active';
      },
    },
    {
      name: 'utilizador sem vínculo ativo',
      input: { email: EMAIL_A, password: PASSWORD, tenantId: null },
      mutate: () => {
        users[0].memberships[0].membership_status = 'suspended';
      },
      restore: () => {
        users[0].memberships[0].membership_status = 'active';
      },
    },
    {
      name: 'tenantId pedido não é vínculo ativo',
      input: { email: EMAIL_A, password: PASSWORD, tenantId: TENANT_B },
    },
  ];

  for (const testCase of cases) {
    testCase.mutate?.();
    try {
      await assert.rejects(
        () => loginService.login(testCase.input, `9.9.9.${cases.indexOf(testCase)}`),
        (error) => {
          assert.ok(error instanceof UnauthorizedException, testCase.name);
          assert.equal(error.message, 'Credenciais inválidas.', testCase.name);
          return true;
        },
        testCase.name,
      );
    } finally {
      testCase.restore?.();
    }
  }

  // Nenhum destes casos atualizou last_login_at
  assert.equal(users[0].last_login_at, null);
});

test('5. Login: vários vínculos sem tenantId devolvem 409 (lista com nomes, sem token)', async () => {
  const users = await makeUsers();
  const { loginService, globalAdminPool } = await makeLoginStack(users);

  const result = await loginService.login(
    { email: EMAIL_B, password: PASSWORD, tenantId: null },
    '1.2.3.4',
  );
  assert.ok('requiresTenantSelection' in result);
  assert.equal(result.requiresTenantSelection, true);
  // Nome do imóvel em todos; código/bloco só no vínculo com unidade
  // (síndico sem unidade -> unitCode/unitBlockLabel null).
  assert.deepEqual(result.memberships, [
    {
      tenantId: TENANT_A,
      role: 'resident',
      unitId: UNIT_A,
      organizationName: 'Condomínio A',
      organizationType: null,
      unitCode: '101',
      unitBlockLabel: 'A',
    },
    {
      tenantId: TENANT_B,
      role: 'syndic',
      unitId: null,
      organizationName: 'Condomínio B',
      organizationType: null,
      unitCode: null,
      unitBlockLabel: null,
    },
  ]);
  assert.ok(!('token' in result));

  // A consulta de vínculos traz o nome do imóvel e a unidade por
  // LEFT JOIN casado também pelo tenant (nunca unidade de outro imóvel).
  const membershipQuery = globalAdminPool.executedQueries.find((text) =>
    text.includes('FROM moravoz_core.organization_memberships'),
  );
  assert.ok(membershipQuery.includes('o.name AS organization_name'));
  assert.ok(membershipQuery.includes('LEFT JOIN moravoz_core.units u'));
  assert.ok(membershipQuery.includes('u.tenant_id = m.tenant_id'));
  assert.ok(membershipQuery.includes('u.code AS unit_code'));
  assert.ok(membershipQuery.includes('u.block_label AS unit_block_label'));
});

test('6. Login: validação do corpo devolve 400 (sem tocar na base)', () => {
  assert.throws(() => validateLoginInput(null), /Corpo da requisição inválido/);
  assert.throws(() => validateLoginInput({}), /E-mail é obrigatório/);
  assert.throws(
    () => validateLoginInput({ email: 'sem-arroba', password: PASSWORD }),
    /E-mail inválido/,
  );
  assert.throws(
    () => validateLoginInput({ email: EMAIL_A, password: '' }),
    /Senha é obrigatória/,
  );
  assert.throws(
    () =>
      validateLoginInput({
        email: EMAIL_A,
        password: PASSWORD,
        tenantId: 'nao-uuid',
      }),
    /tenantId/,
  );
  assert.throws(
    () =>
      validateLoginInput({
        email: EMAIL_A,
        password: PASSWORD,
        role: 'global_admin',
      }),
    /Papel/,
  );
  assert.throws(
    () =>
      validateLoginInput({
        email: EMAIL_A,
        password: PASSWORD,
        role: 'superuser',
      }),
    /Papel/,
  );
  assert.deepEqual(
    validateLoginInput({ email: '  Teste@Moravoz.Local ', password: PASSWORD }),
    { email: EMAIL_A, password: PASSWORD, tenantId: null, role: null },
  );
  assert.deepEqual(
    validateLoginInput({
      email: EMAIL_A,
      password: PASSWORD,
      tenantId: TENANT_A,
      role: 'resident',
    }),
    { email: EMAIL_A, password: PASSWORD, tenantId: TENANT_A, role: 'resident' },
  );
});

test('7. Login: rate-limit por e-mail+IP bloqueia após 5 falhas (429) e limpa no sucesso', async () => {
  const users = await makeUsers();
  const { loginService, limiter } = await makeLoginStack(users);

  const key = '1.2.3.4';
  // 5 senhas erradas DIFERENTES (a mesma repetida em sucessão rápida
  // conta uma só vez — ver teste 17): cada uma conta.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Senha-Errada-${attempt}!`, tenantId: null },
          key,
        ),
      UnauthorizedException,
      `tentativa ${attempt} deve ser 401`,
    );
  }
  // 6.ª tentativa (mesmo e-mail + mesmo IP) -> 429, com o tempo de
  // espera no corpo e os minutos na mensagem
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: 'Senha-Errada-123!', tenantId: null },
        key,
      ),
    (error) => {
      assert.ok(error instanceof HttpException);
      assert.equal(error.getStatus(), 429);
      const body = error.getResponse();
      assert.equal(body.statusCode, 429);
      assert.ok(body.retryAfterSeconds > 0, 'retryAfterSeconds positivo');
      assert.ok(body.retryAfterSeconds <= 15 * 60);
      assert.match(body.message, /Aguarde 15 minutos/);
      return true;
    },
  );
  // Outro IP não está bloqueado (mesmo e-mail): continua 401, não 429
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: 'Senha-Errada-123!', tenantId: null },
        '9.9.9.9',
      ),
    UnauthorizedException,
  );
  // Sucesso limpa o contador: simula-se a expiração da janela e o login
  // com a senha certa volta a funcionar; uma falha nova volta a ser 401.
  limiter.resetAll();
  const ok = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    key,
  );
  assert.ok(!('requiresTenantSelection' in ok));
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: 'Senha-Errada-123!', tenantId: null },
        key,
      ),
    UnauthorizedException,
  );
});

test('8. Login: sem pool global dedicado, o login é 503 (não 401)', async () => {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const appPool = createForbiddenAppPool();
  // Sem 4.º argumento: pool global ausente -> withCredentialLookup recusa
  const dbAccess = new DatabaseAccessService(appPool, tenantContext, logger);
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

  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null },
        '1.2.3.4',
      ),
    ServiceUnavailableException,
  );
  assert.equal(appPool.isConfigured(), true);
});

test('9. Login: sem chave privada configurada, a emissão falha com 503', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users, {
    AUTH_JWT_PRIVATE_KEY_PEM: '',
  });

  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null },
        '1.2.3.4',
      ),
    ServiceUnavailableException,
  );
  // A credencial foi verificada mas não houve token: last_login_at fica por atualizar
  assert.equal(users[0].last_login_at, null);
});

test('10. Filtro global: 409 do login preserva a lista de empresas no corpo', () => {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const filter = new GlobalHttpExceptionFilter(configService, tenantContext, logger);

  let captured = null;
  const response = {
    status(code) {
      captured = { statusCode: code };
      return {
        json(body) {
          captured = { ...captured, body };
        },
      };
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ method: 'POST', url: '/auth/login' }),
    }),
  };

  filter.catch(
    new ConflictException({
      message: 'Escolha o imóvel para entrar.',
      memberships: [
        {
          tenantId: TENANT_A,
          role: 'syndic',
          unitId: null,
          organizationName: 'Condomínio A',
          unitCode: null,
          unitBlockLabel: null,
        },
      ],
    }),
    host,
  );

  assert.equal(captured.statusCode, 409);
  assert.equal(captured.body.code, 'HTTP_409');
  assert.equal(captured.body.message, 'Escolha o imóvel para entrar.');
  assert.deepEqual(captured.body.memberships, [
    {
      tenantId: TENANT_A,
      role: 'syndic',
      unitId: null,
      organizationName: 'Condomínio A',
      unitCode: null,
      unitBlockLabel: null,
    },
  ]);
});

test('11. HTTP: POST /auth/login com corpo inválido é 400; sem pool global é 503', async () => {
  const keyPair = makeTestKeyPair();
  const previousEnv = { ...process.env };
  Object.assign(process.env, createBaseTestEnv(keyPair));

  let app;
  try {
    app = await createBackendApp({ silentNestLogger: true });
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();

    const badBody = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nao-e-email' }),
    });
    assert.equal(badBody.status, 400);

    const noPool = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: EMAIL_A,
        password: PASSWORD,
        tenantId: TENANT_A,
      }),
    });
    // Pool global não configurado neste env de teste -> 503
    assert.equal(noPool.status, 503);
  } finally {
    if (app) {
      await app.close();
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in previousEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, previousEnv);
  }
});

test('12. Seed de teste: cria organização, utilizador e vínculo (idempotente)', async () => {
  // Fake pool mínimo que simula as tabelas para o seed (sem RLS real):
  // regista as escritas e devolve ids; o ON CONFLICT é simulado por
  // "já existe -> devolve o id existente sem criar de novo".
  const store = { orgs: [], users: [], memberships: [] };
  let idCounter = 0;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };

  const pool = {
    async connect() {
      return {
        async query(text, params = []) {
          if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
            return { rows: [], rowCount: 0 };
          }
          if (text.startsWith('SELECT current_user')) {
            return { rows: [{ role: 'moravoz_global_admin' }], rowCount: 1 };
          }
          if (text.startsWith('SELECT set_config')) {
            return { rows: [{ set_config: '' }], rowCount: 1 };
          }
          if (text.includes('INSERT INTO moravoz_core.organizations')) {
            const [, slug] = params;
            const existing = store.orgs.find((o) => o.slug === slug);
            if (existing) {
              return { rows: [], rowCount: 0 };
            }
            const id = nextId();
            store.orgs.push({ id, slug });
            return { rows: [{ id }], rowCount: 1 };
          }
          if (text.includes('SELECT id FROM moravoz_core.organizations')) {
            const [slug] = params;
            const found = store.orgs.find((o) => o.slug === slug);
            return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
          }
          if (text.includes('INSERT INTO moravoz_core.users')) {
            const [, email, passwordHash] = params;
            const existing = store.users.find((u) => u.email === email);
            if (existing) {
              existing.password_hash = passwordHash;
              return { rows: [{ id: existing.id }], rowCount: 1 };
            }
            const id = nextId();
            store.users.push({ id, email, password_hash: passwordHash });
            return { rows: [{ id }], rowCount: 1 };
          }
          if (text.includes('INSERT INTO moravoz_core.organization_memberships')) {
            const [tenantId, userId, role] = params;
            const existing = store.memberships.find(
              (m) => m.tenant_id === tenantId && m.user_id === userId && m.role === role,
            );
            if (existing) {
              return { rows: [], rowCount: 0 };
            }
            const id = nextId();
            store.memberships.push({ id, tenant_id: tenantId, user_id: userId, role, status: 'active' });
            return { rows: [{ id }], rowCount: 1 };
          }
          if (text.includes('FROM moravoz_core.organization_memberships m')) {
            const [tenantId, userId, role] = params;
            const rows = store.memberships.filter(
              (m) => m.tenant_id === tenantId && m.user_id === userId && m.role === role,
            );
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
    async end() {},
  };

  const first = await seedTestUser(pool, { password: 'Senha-Seed-123!' });
  assert.equal(first.email, 'teste@moravoz.local');
  assert.equal(first.role, 'syndic');
  assert.equal(first.password, 'Senha-Seed-123!');
  assert.equal(first.orgCreated, true);
  assert.equal(first.membershipCreated, true);
  assert.equal(store.orgs.length, 1);
  assert.equal(store.users.length, 1);
  assert.equal(store.memberships.length, 1);
  // O hash guardado verifica-se com a senha do seed
  assert.equal(
    await verifyPassword('Senha-Seed-123!', store.users[0].password_hash),
    true,
  );

  // Segunda corrida: reutiliza tudo (idempotente), sem duplicar
  const second = await seedTestUser(pool, { password: 'Senha-Seed-123!' });
  assert.equal(second.tenantId, first.tenantId);
  assert.equal(second.userId, first.userId);
  assert.equal(second.orgCreated, false);
  assert.equal(second.membershipCreated, false);
  assert.equal(store.orgs.length, 1);
  assert.equal(store.users.length, 1);
  assert.equal(store.memberships.length, 1);

  // O formato do hash do seed é o formato scrypt documentado
  assert.ok(isSupportedPasswordHashFormat(store.users[0].password_hash));
});

test('13. Login com papel pedido: mesmo e-mail, morador no app e administrador na página', async () => {
  const users = await makeUsers();
  const { loginService, tokenService } = await makeLoginStack(users);

  // Sem papel pedido: o vínculo mais antigo do imóvel ganha (org_admin)
  const semPapel = await loginService.login(
    { email: EMAIL_C, password: PASSWORD, tenantId: TENANT_A, role: null },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in semPapel));
  assert.equal(semPapel.role, 'org_admin');
  assert.equal(semPapel.unitId, null);

  // App pede morador: entra como morador, com a unidade
  const morador = await loginService.login(
    { email: EMAIL_C, password: PASSWORD, tenantId: TENANT_A, role: 'resident' },
    '5.6.7.8',
  );
  assert.ok(!('requiresTenantSelection' in morador));
  assert.equal(morador.userId, USER_C);
  assert.equal(morador.tenantId, TENANT_A);
  assert.equal(morador.role, 'resident');
  assert.equal(morador.unitId, UNIT_A);
  const sessionMorador = tokenService.verifyAuthToken(morador.token);
  assert.equal(sessionMorador.role, 'resident');
  assert.equal(sessionMorador.unitId, UNIT_A);

  // Página pede administrador: entra como org_admin, sem unidade
  const admin = await loginService.login(
    { email: EMAIL_C, password: PASSWORD, tenantId: TENANT_A, role: 'org_admin' },
    '9.10.11.12',
  );
  assert.ok(!('requiresTenantSelection' in admin));
  assert.equal(admin.role, 'org_admin');
  assert.equal(admin.unitId, null);
  const sessionAdmin = tokenService.verifyAuthToken(admin.token);
  assert.equal(sessionAdmin.role, 'org_admin');
});

test('14. Login com papel pedido que o usuário não tem dá o MESMO 401 genérico', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);

  // Técnico não é vínculo deste e-mail, no imóvel nem noutro
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_C, password: PASSWORD, tenantId: TENANT_A, role: 'technician' },
        '1.2.3.4',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Credenciais inválidas.');
      return true;
    },
  );

  // Papel que o usuário tem noutro imóvel mas não neste
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_B, password: PASSWORD, tenantId: TENANT_A, role: 'syndic' },
        '5.6.7.8',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Credenciais inválidas.');
      return true;
    },
  );

  // Papel pedido sem tenantId e sem nenhum vínculo com esse papel
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null, role: 'resident' },
        '9.10.11.12',
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.message, 'Credenciais inválidas.');
      return true;
    },
  );
});

test('15. Login com papel pedido sem tenantId filtra os vínculos (1 resultado entra direto)', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);

  // EMAIL_B é morador no imóvel A e síndico no imóvel B: pedir morador
  // resolve direto para o imóvel A, sem 409
  const morador = await loginService.login(
    { email: EMAIL_B, password: PASSWORD, tenantId: null, role: 'resident' },
    '1.2.3.4',
  );
  assert.ok(!('requiresTenantSelection' in morador));
  assert.equal(morador.tenantId, TENANT_A);
  assert.equal(morador.role, 'resident');

  // Pedir síndico resolve direto para o imóvel B
  const sindico = await loginService.login(
    { email: EMAIL_B, password: PASSWORD, tenantId: null, role: 'syndic' },
    '5.6.7.8',
  );
  assert.ok(!('requiresTenantSelection' in sindico));
  assert.equal(sindico.tenantId, TENANT_B);
  assert.equal(sindico.role, 'syndic');
});

test('16. Login com papel pedido e vários vínculos desse papel devolve 409 com a lista filtrada', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);

  // EMAIL_C tem org_admin no imóvel A e morador no imóvel A: pedir
  // morador sem tenantId só tem 1 vínculo desse papel -> entra direto.
  // Para o 409 filtrado, usa-se EMAIL_B com papel resident em A e
  // syndic em B: pedir resident dá 1; para forçar 2 do mesmo papel,
  // adiciona-se um segundo vínculo de morador a EMAIL_B no imóvel B.
  users[1].memberships.push({
    tenant_id: TENANT_B,
    role: 'resident',
    unit_id: null,
    organization_name: 'Condomínio B',
    unit_code: null,
    unit_block_label: null,
    membership_status: 'active',
    organization_status: 'active',
  });

  const result = await loginService.login(
    { email: EMAIL_B, password: PASSWORD, tenantId: null, role: 'resident' },
    '1.2.3.4',
  );
  assert.ok('requiresTenantSelection' in result);
  assert.equal(result.requiresTenantSelection, true);
  // Só os vínculos de morador; o de síndico não aparece na lista
  assert.deepEqual(result.memberships, [
    {
      tenantId: TENANT_A,
      role: 'resident',
      unitId: UNIT_A,
      organizationName: 'Condomínio A',
      organizationType: null,
      unitCode: '101',
      unitBlockLabel: 'A',
    },
    {
      tenantId: TENANT_B,
      role: 'resident',
      unitId: null,
      organizationName: 'Condomínio B',
      organizationType: null,
      unitCode: null,
      unitBlockLabel: null,
    },
  ]);
  assert.ok(!('token' in result));
});

test('17. Rate-limit: a mesma senha errada x5 em sucessão rápida (cadeia de papéis) conta UMA vez', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);
  const key = '1.2.3.4';

  // Um toque em "Entrar" no app com a senha errada: a cadeia tenta
  // os 5 papéis com a MESMA senha. Todos 401, nenhum 429.
  for (const role of ['resident', 'resident_owner', 'syndic', 'doorman', 'org_admin']) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: 'Senha-Errada-123!', tenantId: null, role },
          key,
        ),
      (error) => {
        assert.ok(error instanceof UnauthorizedException);
        assert.equal(error.message, 'Credenciais inválidas.');
        return true;
      },
      `papel ${role} deve ser 401 genérico`,
    );
  }
  // Contou exatamente 1: mais 3 senhas diferentes (total 4) ainda
  // são 401, e a senha certa a seguir entra (sem bloqueio).
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Outra-Errada-${attempt}!`, tenantId: null },
          key,
        ),
      UnauthorizedException,
    );
  }
  const ok = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    key,
  );
  assert.ok(!('requiresTenantSelection' in ok));
});

test('18. Rate-limit: 5 senhas erradas diferentes bloqueiam (429 com retryAfterSeconds, preservado pelo filtro)', async () => {
  const users = await makeUsers();
  const { loginService, configService, tenantContext } = await makeLoginStack(users);
  const key = '1.2.3.4';

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Adivinha-${attempt}!`, tenantId: null },
          key,
        ),
      UnauthorizedException,
      `senha diferente ${attempt} deve ser 401 e contar`,
    );
  }
  // A 6.ª — mesmo com a senha CERTA — é 429 com tempo de espera.
  let captured429 = null;
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null },
        key,
      ),
    (error) => {
      assert.ok(error instanceof HttpException);
      assert.equal(error.getStatus(), 429);
      const body = error.getResponse();
      assert.equal(body.statusCode, 429);
      assert.ok(body.retryAfterSeconds > 0);
      assert.ok(body.retryAfterSeconds <= 15 * 60);
      assert.match(body.message, /Aguarde \d+ minutos/);
      captured429 = error;
      return true;
    },
  );

  // O filtro global preserva retryAfterSeconds no corpo HTTP (é dele
  // que o app/web leem o "Aguarde cerca de X min").
  const logger = new SanitizedLoggerService(tenantContext);
  const filter = new GlobalHttpExceptionFilter(configService, tenantContext, logger);
  let captured = null;
  const response = {
    status(code) {
      captured = { statusCode: code };
      return {
        json(body) {
          captured = { ...captured, body };
        },
      };
    },
  };
  filter.catch(captured429, {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ method: 'POST', url: '/auth/login' }),
    }),
  });
  assert.equal(captured.statusCode, 429);
  assert.ok(captured.body.retryAfterSeconds > 0);
  assert.match(captured.body.message, /Aguarde \d+ minutos/);
});

test('19. Rate-limit: senha certa com papel/tenant não detido (x5) e sem vínculo ativo NÃO conta', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);
  const key = '1.2.3.4';

  // EMAIL_A só é síndico: pedir morador 5 vezes com a senha CERTA
  // dá sempre o mesmo 401 genérico, sem bloquear.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: PASSWORD, tenantId: null, role: 'resident' },
          key,
        ),
      (error) => {
        assert.ok(error instanceof UnauthorizedException);
        assert.equal(error.message, 'Credenciais inválidas.');
        return true;
      },
    );
  }
  // Tenant pedido que não é vínculo: idem, sem contar.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: PASSWORD, tenantId: TENANT_B, role: null },
          key,
        ),
      UnauthorizedException,
    );
  }
  // Sem nenhum vínculo ativo, senha certa: 401 genérico sem contar.
  users[0].memberships[0].membership_status = 'suspended';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: PASSWORD, tenantId: null, role: null },
          key,
        ),
      (error) => {
        assert.ok(error instanceof UnauthorizedException);
        assert.equal(error.message, 'Credenciais inválidas.');
        return true;
      },
    );
  }
  users[0].memberships[0].membership_status = 'active';
  // Nada disto bloqueou: o login certo entra de imediato.
  const ok = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null, role: 'syndic' },
    key,
  );
  assert.ok(!('requiresTenantSelection' in ok));
  assert.equal(ok.role, 'syndic');
});

test('20. Rate-limit: sucesso limpa o contador; conta suspensa conta mesmo com a senha certa', async () => {
  const users = await makeUsers();
  const { loginService } = await makeLoginStack(users);
  const key = '1.2.3.4';

  // 4 senhas erradas diferentes, depois a certa: entra e limpa.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Errada-A-${attempt}!`, tenantId: null },
          key,
        ),
      UnauthorizedException,
    );
  }
  const ok = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    key,
  );
  assert.ok(!('requiresTenantSelection' in ok));
  // Outras 4 diferentes (novas, para a deduplicação não mascarar):
  // se o sucesso não tivesse limpado, já haveria bloqueio; a senha
  // certa continua a entrar.
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Errada-B-${attempt}!`, tenantId: null },
          key,
        ),
      UnauthorizedException,
    );
  }
  const okAgain = await loginService.login(
    { email: EMAIL_A, password: PASSWORD, tenantId: null },
    key,
  );
  assert.ok(!('requiresTenantSelection' in okAgain));

  // Conta suspensa: a senha certa CONTA como falha (não é oráculo
  // gratuito). 1 certa (suspensa) + 4 erradas diferentes = 5; ao
  // reativar, a senha certa cai em 429.
  const suspendedKey = '5.6.7.8';
  users[0].status = 'suspended';
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null },
        suspendedKey,
      ),
    UnauthorizedException,
  );
  users[0].status = 'active';
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await assert.rejects(
      () =>
        loginService.login(
          { email: EMAIL_A, password: `Errada-C-${attempt}!`, tenantId: null },
          suspendedKey,
        ),
      UnauthorizedException,
    );
  }
  await assert.rejects(
    () =>
      loginService.login(
        { email: EMAIL_A, password: PASSWORD, tenantId: null },
        suspendedKey,
      ),
    (error) => {
      assert.ok(error instanceof HttpException);
      assert.equal(error.getStatus(), 429);
      assert.ok(error.getResponse().retryAfterSeconds > 0);
      return true;
    },
  );
});
