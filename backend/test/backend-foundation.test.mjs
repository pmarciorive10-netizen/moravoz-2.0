import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';

import {
  EnvironmentValidationError,
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { createBackendApp } from '../dist/app.bootstrap.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import {
  CrossTenantAccessViolationError,
  InvalidTenantIdError,
  MissingTenantContextError,
  UnauthorizedGlobalScopeError,
} from '../dist/core/tenancy/tenancy.errors.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { buildPgPoolConfig } from '../dist/core/database/postgres-pool.service.js';
import {
  SanitizedLoggerService,
  sanitizeLogValue,
} from '../dist/shared/logging/sanitized-logger.service.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function createBaseTestEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local,https://guest.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '1', // porta intencionalmente fechada para teste determinístico de fallback seguro
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'test-only-ephemeral-value',
    DATABASE_SSL_MODE: 'disable',
    DATABASE_POOL_MAX: '5',
    DATABASE_POOL_IDLE_TIMEOUT_MS: '5000',
    DATABASE_CONNECTION_TIMEOUT_MS: '500',
    ...overrides,
  };
}

/**
 * Conector em memória que reproduz o ciclo de vida do PostgreSQL 16 (BEGIN, set_config local,
 * COMMIT/ROLLBACK, DISCARD ALL no finally e predicado RLS vinculado à role efetiva).
 */
function createInMemoryRlsPool(roleName = 'moravoz_app') {
  const sharedSessionState = {
    'app.current_access_scope': '',
    'app.current_tenant_id': '',
  };
  const executedCommands = [];
  let connectCount = 0;
  let releaseCount = 0;
  let destroyedCount = 0;

  // Registros sintéticos exclusivamente em memória para validar o predicado RLS entre dois tenants
  const syntheticRlsRows = [
    { id: 'rec-a1', tenant_id: TENANT_A },
    { id: 'rec-b1', tenant_id: TENANT_B },
  ];

  function canAccessTenant(targetTenantId) {
    const scope = sharedSessionState['app.current_access_scope'] || 'none';
    const currentTenant = sharedSessionState['app.current_tenant_id'] || null;
    if (roleName === 'moravoz_global_admin' && scope === 'global_admin') {
      return true;
    }
    return (
      scope === 'tenant' &&
      targetTenantId !== null &&
      targetTenantId === currentTenant
    );
  }

  return {
    executedCommands,
    getSessionState: () => ({ ...sharedSessionState }),
    getStats: () => ({ connectCount, releaseCount, destroyedCount }),
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      connectCount += 1;
      let txLocalState = null;

      return {
        isBroken: () => false,
        async query(text, params = []) {
          executedCommands.push({ text, params: [...params] });

          if (text === 'BEGIN') {
            txLocalState = { ...sharedSessionState };
            return { rows: [], rowCount: 0 };
          }

          if (text.startsWith('SELECT set_config($1, $2, true)')) {
            const [k1, v1, k2, v2] = params;
            sharedSessionState[k1] = v1;
            sharedSessionState[k2] = v2;
            return { rows: [{ set_config: v1 }], rowCount: 1 };
          }

          if (text === 'DISCARD ALL') {
            sharedSessionState['app.current_access_scope'] = '';
            sharedSessionState['app.current_tenant_id'] = '';
            return { rows: [], rowCount: 0 };
          }

          if (text === 'COMMIT' || text === 'ROLLBACK') {
            if (txLocalState) {
              Object.assign(sharedSessionState, txLocalState);
              txLocalState = null;
            }
            return { rows: [], rowCount: 0 };
          }

          if (text === 'SELECT id, tenant_id FROM rls_probe') {
            const visible = syntheticRlsRows.filter((row) =>
              canAccessTenant(row.tenant_id),
            );
            return { rows: visible, rowCount: visible.length };
          }

          return { rows: [], rowCount: 0 };
        },
        release(err) {
          releaseCount += 1;
          if (err) {
            destroyedCount += 1;
          }
        },
      };
    },
  };
}

test('1. Validação de ambiente: rejeita variáveis obrigatórias ausentes sem expor segredos', () => {
  const secretSentinel = 'SUPER_SECRET_NEVER_LOG_ME_999';
  assert.throws(
    () =>
      validateBackendEnv({
        NODE_ENV: 'production',
        DATABASE_PASSWORD: secretSentinel,
        DATABASE_SSL_MODE: 'disable',
      }),
    (error) => {
      assert.ok(error instanceof EnvironmentValidationError);
      assert.match(error.message, /DATABASE_HOST/);
      assert.match(error.message, /DATABASE_NAME/);
      assert.match(error.message, /DATABASE_USER/);
      assert.match(error.message, /DATABASE_SSL_MODE não pode ser "disable"/);
      assert.ok(
        !error.message.includes(secretSentinel),
        'Mensagem de erro não pode expor DATABASE_PASSWORD',
      );
      return true;
    },
  );
});

test('2. Validação de ambiente: rejeita CORS wildcard "*" e origens inválidas', () => {
  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv({ CORS_ALLOWED_ORIGINS: '*' }),
      ),
    EnvironmentValidationError,
  );

  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv({ CORS_ALLOWED_ORIGINS: 'ftp://invalido.local' }),
      ),
    EnvironmentValidationError,
  );
});

test('3. Validação de ambiente: resumo seguro omite senha e sanitizador mascara chaves sensíveis', () => {
  const config = validateBackendEnv(createBaseTestEnv());
  const service = new AppConfigService(config);
  const summary = service.getSafeSummary();

  assert.equal(summary.nodeEnv, 'test');
  assert.equal(summary.database.host, '127.0.0.1');
  assert.equal('password' in summary.database, false);
  assert.equal(summary.globalAdminDatabaseConfigured, false);
  assert.equal(summary.corsAllowedOriginsCount, 2);

  const sanitized = sanitizeLogValue({
    database_password: 'abc',
    nested: { token: 'xyz', safe: 'ok' },
  });
  assert.deepEqual(sanitized, {
    database_password: '[REDACTED]',
    nested: { token: '[REDACTED]', safe: 'ok' },
  });
});

test('4. Inicialização da API NestJS, rota GET /health, CORS, correlation-id e shutdown seguro', async () => {
  const previousEnv = { ...process.env };
  Object.assign(process.env, createBaseTestEnv());

  let app;
  try {
    app = await createBackendApp({ silentNestLogger: true });
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();

    // Verifica que o cabeçalho untrusted x-moravoz-tenant-id não é confiado
    const res = await fetch(`${url}/health`, {
      headers: {
        Origin: 'https://admin.moravoz.local',
        'x-correlation-id': 'corr-test-123456',
        'x-moravoz-tenant-id': TENANT_A,
      },
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-correlation-id'), 'corr-test-123456');
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      'https://admin.moravoz.local',
    );

    const payload = await res.json();
    assert.equal(payload.service, 'moravoz-2.0-backend');
    assert.equal(payload.environment, 'test');
    assert.equal(payload.checks.api, 'up');
    assert.ok(['up', 'down'].includes(payload.checks.database.status));
    assert.equal(typeof payload.checks.database.latencyMs, 'number');

    // Origem não autorizada não deve receber cabeçalho CORS permissivo
    const blockedCors = await fetch(`${url}/health`, {
      headers: { Origin: 'https://origem-nao-autorizada.example' },
    });
    assert.equal(blockedCors.headers.get('access-control-allow-origin'), null);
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

test('5. Isolamento multiempresa: bloqueia consultas sem contexto e impede acesso cruzado entre Tenant A e Tenant B', async () => {
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const appRlsPool = createInMemoryRlsPool('moravoz_app');
  const globalAdminPool = createInMemoryRlsPool('moravoz_global_admin');
  const dbAccess = new DatabaseAccessService(
    appRlsPool,
    tenantContext,
    logger,
    globalAdminPool,
  );

  // 5.1 Sem contexto -> fail-closed ANTES mesmo de adquirir conexão no pool
  await assert.rejects(
    () => dbAccess.withTenantTransaction(async () => 'never'),
    MissingTenantContextError,
  );
  assert.equal(appRlsPool.getStats().connectCount, 0);

  // 5.2 Tenant ID inválido -> rejeitado
  assert.throws(
    () => tenantContext.runWithVerifiedTenant('tenant-invalido', () => {}),
    InvalidTenantIdError,
  );

  // 5.3 Tenant A enxerga exclusivamente registros do Tenant A via set_config RLS
  const rowsA = await tenantContext.runWithVerifiedTenant(TENANT_A, () =>
    dbAccess.withTenantTransaction(async (executor, ctx) => {
      assert.equal(ctx.tenantId, TENANT_A);
      const res = await executor.query('SELECT id, tenant_id FROM rls_probe');
      return res.rows;
    }),
  );
  assert.deepEqual(rowsA, [{ id: 'rec-a1', tenant_id: TENANT_A }]);

  // 5.4 Tenant B enxerga exclusivamente registros do Tenant B
  const rowsB = await tenantContext.runWithVerifiedTenant(TENANT_B, () =>
    dbAccess.withTenantTransaction(async (executor, ctx) => {
      assert.equal(ctx.tenantId, TENANT_B);
      const res = await executor.query('SELECT id, tenant_id FROM rls_probe');
      return res.rows;
    }),
  );
  assert.deepEqual(rowsB, [{ id: 'rec-b1', tenant_id: TENANT_B }]);

  // 5.5 Tentativa de acesso cruzado do Tenant A sobre alvo do Tenant B -> BLOQUEADA
  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withValidatedTenantTarget(TENANT_B, async () => 'forbidden'),
      ),
    CrossTenantAccessViolationError,
  );

  // 5.6 Tentativa de trocar silenciosamente de Tenant A para Tenant B -> BLOQUEADA
  assert.throws(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        tenantContext.runWithVerifiedTenant(TENANT_B, () => 'forbidden'),
      ),
    CrossTenantAccessViolationError,
  );

  // 5.7 Tentativa de escalonar contexto de empresa para escopo global -> BLOQUEADA
  assert.throws(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        tenantContext.runWithVerifiedGlobalAdmin('tentativa-indevida', () => 'forbidden'),
      ),
    UnauthorizedGlobalScopeError,
  );

  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withGlobalAdminTransaction(async () => 'forbidden'),
      ),
    UnauthorizedGlobalScopeError,
  );
  assert.equal(globalAdminPool.getStats().connectCount, 0);

  // 5.8 Escopo administrativo global autorizado usa EXCLUSIVAMENTE o pool dedicado moravoz_global_admin
  const appConnectsBeforeGlobal = appRlsPool.getStats().connectCount;
  const globalRows = await tenantContext.runWithVerifiedGlobalAdmin(
    'auditoria-administrativa-autorizada',
    () =>
      dbAccess.withGlobalAdminTransaction(async (executor, ctx) => {
        assert.equal(ctx.scope, 'global_admin');
        assert.equal(ctx.tenantId, null);
        const res = await executor.query('SELECT id, tenant_id FROM rls_probe');
        return res.rows;
      }),
  );
  assert.equal(globalRows.length, 2);
  assert.equal(appRlsPool.getStats().connectCount, appConnectsBeforeGlobal);
  assert.equal(globalAdminPool.getStats().connectCount, 1);

  // 5.9 Rollback e limpeza garantidos em caso de erro dentro da transação
  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withTenantTransaction(async () => {
          throw new Error('falha-simulada');
        }),
      ),
    /falha-simulada/,
  );

  assert.deepEqual(appRlsPool.getSessionState(), {
    'app.current_access_scope': '',
    'app.current_tenant_id': '',
  });
  assert.equal(appRlsPool.getStats().connectCount, appRlsPool.getStats().releaseCount);
  assert.equal(globalAdminPool.getStats().connectCount, globalAdminPool.getStats().releaseCount);
});

test('6. Limpeza do contexto entre requisições e isolamento sob concorrência assíncrona', async () => {
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const rlsPool = createInMemoryRlsPool('moravoz_app');
  const dbAccess = new DatabaseAccessService(rlsPool, tenantContext, logger);

  const [resultA, resultB] = await Promise.all([
    tenantContext.runWithRequestContext('req-a-0001', async () => {
      assert.equal(tenantContext.getCurrentTenantContext(), undefined);
      return tenantContext.runWithVerifiedTenant(TENANT_A, async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(tenantContext.getCurrentTenantContext()?.tenantId, TENANT_A);
        return dbAccess.withTenantTransaction(async (_exec, ctx) => ctx.tenantId);
      });
    }),
    tenantContext.runWithRequestContext('req-b-0002', async () => {
      assert.equal(tenantContext.getCurrentTenantContext(), undefined);
      return tenantContext.runWithVerifiedTenant(TENANT_B, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(tenantContext.getCurrentTenantContext()?.tenantId, TENANT_B);
        return dbAccess.withTenantTransaction(async (_exec, ctx) => ctx.tenantId);
      });
    }),
  ]);

  assert.equal(resultA, TENANT_A);
  assert.equal(resultB, TENANT_B);

  // Após término das requisições, nenhum contexto residual permanece ativo
  assert.equal(tenantContext.getCurrentTenantContext(), undefined);
  assert.equal(tenantContext.getCurrentExecutionContext(), undefined);
  assert.equal(tenantContext.getCorrelationId(), undefined);

  // Sessão do pool PostgreSQL completamente limpa
  assert.deepEqual(rlsPool.getSessionState(), {
    'app.current_access_scope': '',
    'app.current_tenant_id': '',
  });
});

test('7. Separação de roles e níveis de verificação SSL no ambiente', () => {
  // Proíbe moravoz_migrator e moravoz_global_admin como credencial de runtime
  assert.throws(
    () => validateBackendEnv(createBaseTestEnv({ DATABASE_USER: 'moravoz_migrator' })),
    EnvironmentValidationError,
  );
  assert.throws(
    () => validateBackendEnv(createBaseTestEnv({ DATABASE_USER: 'moravoz_global_admin' })),
    EnvironmentValidationError,
  );

  // Proíbe superusuário postgres e SSL prefer em produção
  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv({
          NODE_ENV: 'production',
          DATABASE_USER: 'postgres',
          DATABASE_SSL_MODE: 'prefer',
        }),
      ),
    (err) => {
      assert.ok(err instanceof EnvironmentValidationError);
      assert.match(err.message, /postgres/);
      assert.match(err.message, /prefer/);
      return true;
    },
  );

  // Proíbe reutilizar mesma credencial entre runtime e global_admin
  assert.throws(
    () =>
      validateBackendEnv(
        createBaseTestEnv({
          DATABASE_USER: 'moravoz_app',
          GLOBAL_ADMIN_DATABASE_USER: 'moravoz_app',
          GLOBAL_ADMIN_DATABASE_PASSWORD: 'ephemeral-global-pw',
        }),
      ),
    EnvironmentValidationError,
  );

  // Confirma níveis reais de verificação SSL em buildPgPoolConfig
  const baseDb = validateBackendEnv(createBaseTestEnv()).database;
  assert.equal(buildPgPoolConfig({ ...baseDb, sslMode: 'disable' }).ssl, false);
  assert.deepEqual(buildPgPoolConfig({ ...baseDb, sslMode: 'require' }).ssl, {
    rejectUnauthorized: false,
  });
  assert.deepEqual(
    buildPgPoolConfig({ ...baseDb, sslMode: 'prefer' }, { disableSslAfterPreferFallback: true })
      .ssl,
    false,
  );
  const verifyCaSsl = buildPgPoolConfig({ ...baseDb, sslMode: 'verify-ca' }).ssl;
  assert.equal(typeof verifyCaSsl, 'object');
  assert.equal(verifyCaSsl.rejectUnauthorized, true);
  assert.equal(typeof verifyCaSsl.checkServerIdentity, 'function');

  const verifyFullSsl = buildPgPoolConfig({ ...baseDb, sslMode: 'verify-full' }).ssl;
  assert.deepEqual(verifyFullSsl, { rejectUnauthorized: true });
});

test('8. Bloqueio de manipulação manual de GUC/role e proibição de fallback do escopo global para o pool comum', async () => {
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const appPool = createInMemoryRlsPool('moravoz_app');
  // Sem globalAdminPool configurado -> withGlobalAdminTransaction jamais reutiliza appPool
  const dbAccess = new DatabaseAccessService(appPool, tenantContext, logger);

  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedGlobalAdmin('auditoria-sem-pool-dedicado', () =>
        dbAccess.withGlobalAdminTransaction(async () => 'never'),
      ),
    UnauthorizedGlobalScopeError,
  );
  assert.equal(appPool.getStats().connectCount, 0);

  // Tentativa de alterar app.current_access_scope ou app.current_tenant_id ou SET ROLE via executor -> bloqueada
  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withTenantTransaction((exec) =>
          exec.query(`SELECT set_config('app.current_access_scope', 'global_admin', true)`),
        ),
      ),
    UnauthorizedGlobalScopeError,
  );

  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withTenantTransaction((exec) =>
          exec.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [TENANT_B]),
        ),
      ),
    CrossTenantAccessViolationError,
  );

  await assert.rejects(
    () =>
      tenantContext.runWithVerifiedTenant(TENANT_A, () =>
        dbAccess.withTenantTransaction((exec) => exec.query(`SET ROLE moravoz_global_admin`)),
      ),
    UnauthorizedGlobalScopeError,
  );
});
