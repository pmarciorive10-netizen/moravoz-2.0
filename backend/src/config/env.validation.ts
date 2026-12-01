import type {
  AppConfig,
  DatabaseConfig,
  DatabaseSslMode,
  NodeEnvironment,
} from './app-config.interface';

const VALID_NODE_ENVS: readonly NodeEnvironment[] = ['development', 'test', 'production'];
const VALID_SSL_MODES: readonly DatabaseSslMode[] = [
  'disable',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
];

const FORBIDDEN_APP_RUNTIME_ROLES = new Set(['moravoz_migrator', 'moravoz_global_admin']);
const FORBIDDEN_GLOBAL_ADMIN_ROLES = new Set(['moravoz_app', 'moravoz_migrator']);

export class EnvironmentValidationError extends Error {
  public readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `Falha na validação das variáveis de ambiente do backend: ${issues.join('; ')}`,
    );
    this.name = 'EnvironmentValidationError';
    this.issues = issues;
  }
}

function readRequiredString(
  env: NodeJS.ProcessEnv,
  key: string,
  issues: string[],
): string {
  const value = env[key]?.trim();
  if (!value) {
    issues.push(`${key} é obrigatória e não foi definida`);
    return '';
  }
  return value;
}

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
  issues: string[],
): number {
  const raw = env[key]?.trim();
  if (!raw) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    issues.push(`${key} deve ser um número inteiro válido`);
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < min || parsed > max) {
    issues.push(`${key} deve estar entre ${min} e ${max}`);
    return defaultValue;
  }
  return parsed;
}

function parseCorsAllowedOrigins(
  raw: string | undefined,
  issues: string[],
): readonly string[] {
  if (!raw || !raw.trim()) {
    return [];
  }

  const origins = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const validated: string[] = [];
  for (const origin of origins) {
    if (origin === '*') {
      issues.push('CORS_ALLOWED_ORIGINS não permite wildcard "*"');
      continue;
    }
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push('CORS_ALLOWED_ORIGINS aceita apenas origens http ou https');
        continue;
      }
      validated.push(parsed.origin);
    } catch {
      issues.push('CORS_ALLOWED_ORIGINS contém uma URL de origem inválida');
    }
  }

  return validated;
}

/**
 * Valida todas as variáveis de ambiente obrigatórias do backend.
 * Nunca inclui valores sensíveis (como DATABASE_PASSWORD ou GLOBAL_ADMIN_DATABASE_PASSWORD)
 * em mensagens de erro.
 */
export function validateBackendEnv(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const issues: string[] = [];

  const rawNodeEnv = (env['NODE_ENV']?.trim() || 'development') as NodeEnvironment;
  if (!VALID_NODE_ENVS.includes(rawNodeEnv)) {
    issues.push(`NODE_ENV deve ser um de: ${VALID_NODE_ENVS.join(', ')}`);
  }

  const port = readPositiveInt(env, 'PORT', 3001, 1, 65535, issues);

  const dbHost = readRequiredString(env, 'DATABASE_HOST', issues);
  const dbPort = readPositiveInt(env, 'DATABASE_PORT', 5432, 1, 65535, issues);
  const dbName = readRequiredString(env, 'DATABASE_NAME', issues);
  const dbUser = readRequiredString(env, 'DATABASE_USER', issues);
  const dbPassword = readRequiredString(env, 'DATABASE_PASSWORD', issues);

  if (dbUser) {
    const normalizedDbUser = dbUser.toLowerCase();
    if (FORBIDDEN_APP_RUNTIME_ROLES.has(normalizedDbUser)) {
      issues.push(
        'DATABASE_USER não pode usar role privilegiada ou administrativa (utilize moravoz_app)',
      );
    }
    if (rawNodeEnv === 'production' && normalizedDbUser === 'postgres') {
      issues.push(
        'DATABASE_USER não pode utilizar superusuário "postgres" em ambiente de produção',
      );
    }
  }

  const rawSslMode = (env['DATABASE_SSL_MODE']?.trim() || 'verify-full') as DatabaseSslMode;
  if (!VALID_SSL_MODES.includes(rawSslMode)) {
    issues.push(`DATABASE_SSL_MODE deve ser um de: ${VALID_SSL_MODES.join(', ')}`);
  } else if (
    rawNodeEnv === 'production' &&
    (rawSslMode === 'disable' || rawSslMode === 'prefer')
  ) {
    issues.push(
      'DATABASE_SSL_MODE não pode ser "disable" nem "prefer" em ambiente de produção (utilize verify-full ou verify-ca)',
    );
  }

  const poolMax = readPositiveInt(env, 'DATABASE_POOL_MAX', 10, 1, 100, issues);
  const idleTimeoutMs = readPositiveInt(
    env,
    'DATABASE_POOL_IDLE_TIMEOUT_MS',
    30000,
    1000,
    300000,
    issues,
  );
  const connectionTimeoutMs = readPositiveInt(
    env,
    'DATABASE_CONNECTION_TIMEOUT_MS',
    5000,
    500,
    60000,
    issues,
  );

  // Pool administrativo global dedicado (opcional; jamais compartilha credencial com DATABASE_USER)
  const globalAdminUser = env['GLOBAL_ADMIN_DATABASE_USER']?.trim() || '';
  const globalAdminPassword = env['GLOBAL_ADMIN_DATABASE_PASSWORD']?.trim() || '';
  const globalAdminPoolMax = readPositiveInt(
    env,
    'GLOBAL_ADMIN_DATABASE_POOL_MAX',
    2,
    1,
    20,
    issues,
  );

  let globalAdminDatabase: DatabaseConfig | null = null;
  if (globalAdminUser || globalAdminPassword) {
    if (!globalAdminUser || !globalAdminPassword) {
      issues.push(
        'GLOBAL_ADMIN_DATABASE_USER e GLOBAL_ADMIN_DATABASE_PASSWORD devem ser definidos em par',
      );
    } else {
      const normalizedGlobalUser = globalAdminUser.toLowerCase();
      if (dbUser && normalizedGlobalUser === dbUser.toLowerCase()) {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER não pode ser igual a DATABASE_USER; credenciais devem ser separadas',
        );
      }
      if (FORBIDDEN_GLOBAL_ADMIN_ROLES.has(normalizedGlobalUser)) {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER deve apontar para a role dedicada moravoz_global_admin',
        );
      }
      if (rawNodeEnv === 'production' && normalizedGlobalUser === 'postgres') {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER não pode utilizar superusuário "postgres" em ambiente de produção',
        );
      }

      globalAdminDatabase = Object.freeze({
        host: dbHost,
        port: dbPort,
        database: dbName,
        user: globalAdminUser,
        password: globalAdminPassword,
        sslMode: rawSslMode,
        poolMax: globalAdminPoolMax,
        idleTimeoutMs,
        connectionTimeoutMs,
      });
    }
  }

  const allowedOrigins = parseCorsAllowedOrigins(env['CORS_ALLOWED_ORIGINS'], issues);

  if (issues.length > 0) {
    throw new EnvironmentValidationError(issues);
  }

  return Object.freeze({
    nodeEnv: rawNodeEnv,
    isProduction: rawNodeEnv === 'production',
    isDevelopment: rawNodeEnv === 'development',
    port,
    database: Object.freeze({
      host: dbHost,
      port: dbPort,
      database: dbName,
      user: dbUser,
      password: dbPassword,
      sslMode: rawSslMode,
      poolMax,
      idleTimeoutMs,
      connectionTimeoutMs,
    }),
    globalAdminDatabase,
    cors: Object.freeze({
      allowedOrigins: Object.freeze([...allowedOrigins]),
    }),
  });
}
