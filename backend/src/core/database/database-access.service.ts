import { Inject, Injectable, Optional } from '@nestjs/common';
import type { TenantId } from '@moravoz/shared-types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { TENANCY_CONSTANTS } from '../tenancy/tenancy.constants';
import {
  CrossTenantAccessViolationError,
  UnauthorizedGlobalScopeError,
} from '../tenancy/tenancy.errors';
import type {
  GlobalAdminContext,
  TenantScopedContext,
} from '../tenancy/tenant-context.interface';
import { TenantContextService } from '../tenancy/tenant-context.service';
import type {
  DatabaseHealthStatus,
  DatabasePoolConnector,
  PooledDatabaseClient,
  QueryExecutor,
} from './database.types';

export const DATABASE_POOL_CONNECTOR_TOKEN = Symbol('MORAVOZ_DATABASE_POOL_CONNECTOR');
export const GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN = Symbol(
  'MORAVOZ_GLOBAL_ADMIN_POOL_CONNECTOR',
);

const FORBIDDEN_GLOBAL_SCOPE_SQL_PATTERN =
  /app\.current_access_scope|\b(set|reset)\s+(local\s+|session\s+)?(role|session\s+authorization)\b/i;

const FORBIDDEN_TENANT_GUC_SQL_PATTERN = /app\.current_tenant_id/i;

function assertSafeScopedQueryText(text: string): void {
  if (FORBIDDEN_GLOBAL_SCOPE_SQL_PATTERN.test(text)) {
    throw new UnauthorizedGlobalScopeError(
      'Alteração manual de escopo global ou role PostgreSQL dentro de transação é proibida.',
    );
  }
  if (FORBIDDEN_TENANT_GUC_SQL_PATTERN.test(text)) {
    throw new CrossTenantAccessViolationError(
      'Alteração manual de app.current_tenant_id dentro de transação é proibida.',
    );
  }
}

/**
 * Camada central de acesso a dados com isolamento multiempresa obrigatório.
 *
 * Garantias de segurança:
 * 1. Bloqueia qualquer transação multiempresa sem contexto verificado (fail-closed).
 * 2. Separa fisicamente o pool comum (`moravoz_app`) do pool administrativo global dedicado
 *    (`moravoz_global_admin`); operações globais NUNCA reutilizam o pool comum.
 * 3. Aplica `set_config(..., ..., true)` (escopo estritamente transacional / SET LOCAL)
 *    compatível com políticas PostgreSQL Row-Level Security (RLS).
 * 4. Bloqueia na camada de execução qualquer tentativa de sobrescrever GUCs de tenancy ou role.
 * 5. Executa `DISCARD ALL` no bloco `finally` antes de devolver a conexão ao pool (limpando
 *    GUCs, variáveis de sessão como `statement_timeout`, tabelas temporárias, cursores e planos),
 *    ou descarta fisicamente a conexão (`client.release(true)`) se quebrada ou se o reset falhar.
 */
@Injectable()
export class DatabaseAccessService {
  constructor(
    @Inject(DATABASE_POOL_CONNECTOR_TOKEN)
    private readonly poolConnector: DatabasePoolConnector,
    private readonly tenantContextService: TenantContextService,
    private readonly logger: SanitizedLoggerService,
    @Optional()
    @Inject(GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN)
    private readonly globalAdminPoolConnector?: DatabasePoolConnector,
  ) {}

  /**
   * Executa uma transação PostgreSQL isolada para a empresa ativa no contexto atual,
   * utilizando exclusivamente o pool comum de menor privilégio (`moravoz_app`).
   */
  async withTenantTransaction<T>(
    operation: (executor: QueryExecutor, context: TenantScopedContext) => Promise<T>,
  ): Promise<T> {
    const context = this.tenantContextService.requireTenantContext();
    return this.executeScopedTransaction(
      this.poolConnector,
      'tenant',
      context.tenantId,
      (executor) => operation(executor, context),
    );
  }

  /**
   * Variante com validação explícita de `targetTenantId` antes da abertura da transação
   * (defesa em profundidade: bloqueio na camada de aplicação + RLS no PostgreSQL).
   */
  async withValidatedTenantTarget<T>(
    targetTenantId: TenantId,
    operation: (executor: QueryExecutor, context: TenantScopedContext) => Promise<T>,
  ): Promise<T> {
    this.tenantContextService.assertTenantAccess(targetTenantId);
    const context = this.tenantContextService.requireTenantContext();
    return this.executeScopedTransaction(
      this.poolConnector,
      'tenant',
      context.tenantId,
      (executor) => operation(executor, context),
    );
  }

  /**
   * Executa uma transação sob escopo administrativo global autorizado
   * (reservado futuramente ao proprietário MoraVoz).
   * - Exige contexto `global_admin` verificado (bloqueia qualquer contexto de tenant).
   * - Utiliza EXCLUSIVAMENTE o pool dedicado `moravoz_global_admin` (nunca o pool comum).
   */
  async withGlobalAdminTransaction<T>(
    operation: (executor: QueryExecutor, context: GlobalAdminContext) => Promise<T>,
  ): Promise<T> {
    const context = this.tenantContextService.requireGlobalAdminContext();

    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new UnauthorizedGlobalScopeError(
        'Pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info('DatabaseAccessService', 'Transação administrativa global iniciada', {
      reason: context.reason,
    });

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      (executor) => operation(executor, context),
    );
  }

  async checkHealth(): Promise<DatabaseHealthStatus> {
    return this.poolConnector.checkHealth();
  }

  private async executeScopedTransaction<T>(
    connector: DatabasePoolConnector,
    scope: 'tenant' | 'global_admin',
    tenantIdValue: string,
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    const client = await connector.connect();
    let releaseWithError = false;

    try {
      await client.query('BEGIN');

      // Configuração transacional (is_local = true): revertida automaticamente em COMMIT/ROLLBACK
      await client.query(
        'SELECT set_config($1, $2, true), set_config($3, $4, true)',
        [
          TENANCY_CONSTANTS.postgresAccessScopeSetting,
          scope,
          TENANCY_CONSTANTS.postgresTenantSetting,
          tenantIdValue,
        ],
      );

      const safeExecutor: QueryExecutor = {
        query: (text, params) => {
          assertSafeScopedQueryText(text);
          return client.query(text, params);
        },
      };

      const result = await operation(safeExecutor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (client.isBroken?.()) {
        releaseWithError = true;
      } else {
        try {
          await client.query('ROLLBACK');
        } catch {
          releaseWithError = true;
        }
      }
      throw error;
    } finally {
      await this.resetAndReleaseClient(client, releaseWithError);
    }
  }

  private async resetAndReleaseClient(
    client: PooledDatabaseClient,
    alreadyBroken: boolean,
  ): Promise<void> {
    if (alreadyBroken || client.isBroken?.()) {
      client.release(true);
      return;
    }

    try {
      // DISCARD ALL limpa integralmente o estado da sessão fora da transação:
      // GUCs de tenancy, parâmetros de sessão (ex.: statement_timeout, search_path),
      // tabelas temporárias, cursores, locks consultivos e prepared statements.
      // O application_name definido no startup packet do pool é preservado pelo PostgreSQL.
      await client.query('DISCARD ALL');
      client.release();
    } catch {
      // Se a limpeza falhar (ex.: conexão perdida ou transação aberta), descarta fisicamente
      client.release(true);
    }
  }
}
