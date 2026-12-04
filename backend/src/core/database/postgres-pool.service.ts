import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import type { DatabaseConfig } from '../../config/app-config.interface';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import type {
  DatabaseHealthStatus,
  DatabasePoolConnector,
  PooledDatabaseClient,
} from './database.types';

const noopClientErrorHandler = (): void => {
  // Absorve eventos 'error' tardios em sockets já marcados para descarte físico
};

export interface PgPoolBuildOptions {
  readonly applicationName?: string;
  readonly disableSslAfterPreferFallback?: boolean;
  /**
   * JWK pública Ed25519 compacta (JSON sem espaços) a entregar ao
   * PostgreSQL no startup de cada conexão:
   * `options: '-c pg_session_jwt.jwk=<JWK>'`.
   *
   * ATENÇÃO — Neon: o parâmetro de startup só é aceite na conexão
   * DIRETA (host sem `-pooler`). O endpoint com pooling (PgBouncer)
   * rejeita o parâmetro e a extensão fica sem chave (`Missing runtime
   * parameter: pg_session_jwt.jwk`). Sem JWK, a extensão não verifica
   * tokens e `withAuthenticatedTenantTransaction` falha (fail-closed).
   * A JWK é pública (sem o campo `d`); nunca colocar aqui segredos.
   */
  readonly authJwtPublicJwkCompact?: string;
}

/**
 * Mapeia `DATABASE_SSL_MODE` para `pg.PoolConfig['ssl']` respeitando os níveis reais de verificação:
 * - `disable`     : `false` (TCP sem TLS).
 * - `prefer`      : tenta TLS (`rejectUnauthorized: false`) e só faz fallback para `false` se o servidor
 *                   rejeitar explicitamente SSL ("The server does not support SSL connections").
 * - `require`     : exige TLS criptografado SEM validação de CA/hostname (`rejectUnauthorized: false`);
 *                   NÃO equivale a `verify-ca` nem a `verify-full`.
 * - `verify-ca`   : exige TLS com validação de cadeia da CA (`rejectUnauthorized: true`), sem validar hostname.
 * - `verify-full` : exige TLS com validação completa de CA + hostname (`rejectUnauthorized: true`).
 */
export function buildPgPoolConfig(
  dbConfig: DatabaseConfig,
  options: PgPoolBuildOptions = {},
): PoolConfig {
  let ssl: PoolConfig['ssl'] = false;

  if (dbConfig.sslMode === 'verify-full') {
    ssl = { rejectUnauthorized: true };
  } else if (dbConfig.sslMode === 'verify-ca') {
    ssl = {
      rejectUnauthorized: true,
      checkServerIdentity: () => undefined,
    };
  } else if (dbConfig.sslMode === 'require') {
    ssl = { rejectUnauthorized: false };
  } else if (dbConfig.sslMode === 'prefer') {
    ssl = options.disableSslAfterPreferFallback ? false : { rejectUnauthorized: false };
  }

  const poolConfig: PoolConfig = {
    host: dbConfig.host,
    port: dbConfig.port,
    database: dbConfig.database,
    user: dbConfig.user,
    password: dbConfig.password,
    ssl,
    max: dbConfig.poolMax,
    idleTimeoutMillis: dbConfig.idleTimeoutMs,
    connectionTimeoutMillis: dbConfig.connectionTimeoutMs,
    application_name: options.applicationName ?? 'moravoz-2.0-backend-app',
  };

  if (options.authJwtPublicJwkCompact) {
    poolConfig.options = `-c pg_session_jwt.jwk=${options.authJwtPublicJwkCompact}`;
  }

  return poolConfig;
}

function extractSafeErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) {
      return code;
    }
  }
  return 'DB_CONNECTION_ERROR';
}

export function isServerSslUnsupportedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /the server does not support ssl connections/i.test(error.message);
}

/**
 * Núcleo reutilizável de gerenciamento seguro de `pg.Pool`:
 * - Trata erros em conexões ociosas (`pool.on('error')`) e em conexões ativas (`client.on('error')`),
 *   impedindo eventos 'error' não tratados que encerrariam o processo Node.js.
 * - Remove o listener ao devolver a conexão saudável ao pool (sem vazamento de listeners).
 * - Garante descarte físico (`client.release(true)`) se a conexão sofreu erro ativo.
 * - Implementa fallback real do modo `DATABASE_SSL_MODE=prefer` quando o servidor não suporta SSL.
 */
class ManagedPgPool implements DatabasePoolConnector {
  private pool: Pool;
  private isClosed = false;
  private preferDowngradedToPlaintext = false;

  constructor(
    private readonly dbConfig: DatabaseConfig,
    private readonly logger: SanitizedLoggerService,
    private readonly logContext: string,
    private readonly applicationName: string,
    private readonly authJwtPublicJwkCompact?: string | null,
  ) {
    this.pool = this.createPool(false);
  }

  isConfigured(): boolean {
    return true;
  }

  private createPool(disableSslAfterPreferFallback: boolean): Pool {
    const instance = new Pool(
      buildPgPoolConfig(this.dbConfig, {
        applicationName: this.applicationName,
        disableSslAfterPreferFallback,
        authJwtPublicJwkCompact: this.authJwtPublicJwkCompact ?? undefined,
      }),
    );

    instance.on('error', (error: Error) => {
      this.logger.error(
        this.logContext,
        'Erro inesperado em conexão ociosa do pool PostgreSQL',
        {
          errorCode: extractSafeErrorCode(error),
          errorName: error.name,
        },
      );
    });

    return instance;
  }

  private async fallbackPreferToPlaintextIfEligible(error: unknown): Promise<boolean> {
    if (
      this.dbConfig.sslMode !== 'prefer' ||
      this.preferDowngradedToPlaintext ||
      !isServerSslUnsupportedError(error)
    ) {
      return false;
    }

    this.preferDowngradedToPlaintext = true;
    const previousPool = this.pool;
    this.pool = this.createPool(true);

    this.logger.warn(
      this.logContext,
      'Servidor PostgreSQL não suporta TLS; aplicando fallback previsto de DATABASE_SSL_MODE=prefer para conexão sem SSL',
    );

    try {
      await previousPool.end();
    } catch {
      // Encerramento silencioso do pool TLS descartado
    }
    return true;
  }

  private wrapCheckedOutClient(client: PoolClient): PooledDatabaseClient {
    let clientBroken = false;
    let released = false;

    const onClientError = (error: Error): void => {
      clientBroken = true;
      this.logger.error(
        this.logContext,
        'Erro em conexão ativa do pool PostgreSQL; conexão marcada para descarte físico',
        {
          errorCode: extractSafeErrorCode(error),
          errorName: error.name,
        },
      );
    };

    client.on('error', onClientError);

    return {
      query: (text, params) =>
        client.query(text, params ? [...params] : undefined),
      isBroken: () => clientBroken,
      release: (err) => {
        if (released) {
          return;
        }
        released = true;

        const shouldDestroy = Boolean(err) || clientBroken;
        client.removeListener('error', onClientError);

        if (shouldDestroy) {
          client.on('error', noopClientErrorHandler);
          client.release(err instanceof Error ? err : true);
          return;
        }

        client.release();
      },
    };
  }

  async connect(): Promise<PooledDatabaseClient> {
    if (this.isClosed) {
      throw new Error(`Pool PostgreSQL (${this.logContext}) já encerrado.`);
    }

    try {
      const client = await this.pool.connect();
      return this.wrapCheckedOutClient(client);
    } catch (error) {
      if (await this.fallbackPreferToPlaintextIfEligible(error)) {
        const retryClient = await this.pool.connect();
        return this.wrapCheckedOutClient(retryClient);
      }
      throw error;
    }
  }

  async checkHealth(): Promise<DatabaseHealthStatus> {
    const startedAt = Date.now();
    try {
      await this.pool.query('SELECT 1 AS ok');
      return {
        status: 'up',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (await this.fallbackPreferToPlaintextIfEligible(error)) {
        try {
          await this.pool.query('SELECT 1 AS ok');
          return {
            status: 'up',
            latencyMs: Date.now() - startedAt,
          };
        } catch (retryError) {
          const retryCode = extractSafeErrorCode(retryError);
          this.logger.warn(
            this.logContext,
            'Verificação de saúde do PostgreSQL indisponível após fallback prefer',
            { errorCode: retryCode },
          );
          return {
            status: 'down',
            latencyMs: Date.now() - startedAt,
            errorCode: retryCode,
          };
        }
      }

      const errorCode = extractSafeErrorCode(error);
      this.logger.warn(this.logContext, 'Verificação de saúde do PostgreSQL indisponível', {
        errorCode,
      });
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        errorCode,
      };
    }
  }

  async close(): Promise<void> {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    await this.pool.end();
    this.logger.info(this.logContext, 'Pool de conexões PostgreSQL encerrado com segurança');
  }
}

/**
 * Pool principal da API (role de runtime restrita `moravoz_app`, NOSUPERUSER / NOBYPASSRLS).
 * Utilizado exclusivamente para healthcheck e transações isoladas por empresa (tenant).
 * NUNCA utilizado para operações administrativas globais.
 */
@Injectable()
export class PostgresPoolService implements DatabasePoolConnector, OnModuleDestroy {
  private readonly managedPool: ManagedPgPool;

  constructor(
    configService: AppConfigService,
    logger: SanitizedLoggerService,
  ) {
    // A JWK pública Ed25519 vai no startup de cada conexão do pool comum,
    // para que `auth.jwt_session_init()` consiga verificar tokens.
    // O pool administrativo global NÃO a recebe (escopo global não usa JWT).
    this.managedPool = new ManagedPgPool(
      configService.database,
      logger,
      'PostgresPoolService',
      'moravoz-2.0-backend-app',
      configService.authJwt.publicJwkCompact,
    );
  }

  isConfigured(): boolean {
    return true;
  }

  connect(): Promise<PooledDatabaseClient> {
    return this.managedPool.connect();
  }

  checkHealth(): Promise<DatabaseHealthStatus> {
    return this.managedPool.checkHealth();
  }

  onModuleDestroy(): Promise<void> {
    return this.managedPool.close();
  }
}

/**
 * Pool dedicado e fisicamente separado para operações administrativas globais futuras
 * (role `moravoz_global_admin`). Não compartilha credencial nem conexões com `PostgresPoolService`.
 */
@Injectable()
export class GlobalAdminPostgresPoolService implements DatabasePoolConnector, OnModuleDestroy {
  private readonly managedPool: ManagedPgPool | null;

  constructor(
    configService: AppConfigService,
    logger: SanitizedLoggerService,
  ) {
    const globalConfig = configService.globalAdminDatabase;
    this.managedPool = globalConfig
      ? new ManagedPgPool(
          globalConfig,
          logger,
          'GlobalAdminPostgresPoolService',
          'moravoz-2.0-backend-global-admin',
        )
      : null;
  }

  isConfigured(): boolean {
    return this.managedPool !== null;
  }

  connect(): Promise<PooledDatabaseClient> {
    if (!this.managedPool) {
      return Promise.reject(
        new Error('Pool administrativo global dedicado não está configurado neste ambiente.'),
      );
    }
    return this.managedPool.connect();
  }

  checkHealth(): Promise<DatabaseHealthStatus> {
    if (!this.managedPool) {
      return Promise.resolve({
        status: 'down',
        latencyMs: 0,
        errorCode: 'GLOBAL_ADMIN_POOL_NOT_CONFIGURED',
      });
    }
    return this.managedPool.checkHealth();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.managedPool) {
      await this.managedPool.close();
    }
  }
}
