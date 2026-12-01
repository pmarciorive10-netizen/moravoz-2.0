import type { QueryResult, QueryResultRow } from 'pg';

export interface QueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<R>>;
}

export interface PooledDatabaseClient extends QueryExecutor {
  release(err?: Error | boolean): void;
  /**
   * Indica se o socket/sessão sofreu erro fatal enquanto estava ativo fora do pool,
   * exigindo descarte físico imediato da conexão.
   */
  isBroken?(): boolean;
}

export interface DatabasePoolConnector {
  connect(): Promise<PooledDatabaseClient>;
  checkHealth(): Promise<DatabaseHealthStatus>;
  isConfigured?(): boolean;
}

export interface DatabaseHealthStatus {
  readonly status: 'up' | 'down';
  readonly latencyMs: number;
  readonly errorCode?: string;
}
