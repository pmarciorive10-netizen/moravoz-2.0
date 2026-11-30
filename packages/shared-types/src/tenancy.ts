/**
 * Contratos estruturais de arquitetura multiempresa (multi-tenant).
 * Nenhuma regra de negócio ou autenticação é implementada nesta etapa.
 */

export type TenantId = string;

export const TENANT_CONTEXT_CONSTANTS = {
  /** Nome padronizado da configuração de sessão no PostgreSQL para RLS */
  postgresSessionSetting: 'app.current_tenant_id',
  /** Cabeçalho estrutural reservado para resolução futura de contexto */
  httpHeaderName: 'x-moravoz-tenant-id',
} as const;

export interface TenantContext {
  readonly tenantId: TenantId;
  readonly correlationId: string;
}

export interface AuditTimestamps {
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Toda entidade de domínio persistida em contexto multiempresa deve
 * carregar explicitamente seu `tenantId` para garantir isolamento estrito.
 */
export interface TenantScopedEntity extends AuditTimestamps {
  readonly id: string;
  readonly tenantId: TenantId;
}
