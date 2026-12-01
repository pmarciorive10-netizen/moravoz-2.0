import type { TenantContext, TenantId } from '@moravoz/shared-types';

/**
 * Escopo de execução multiempresa no backend:
 * - 'tenant': isolado estritamente a uma única empresa validada no servidor.
 * - 'global_admin': reservado futuramente ao acesso global autorizado do proprietário MoraVoz.
 */
export type TenantAccessScope = 'tenant' | 'global_admin';

export interface TenantScopedContext extends TenantContext {
  readonly scope: 'tenant';
  readonly tenantId: TenantId;
  readonly correlationId: string;
  readonly verifiedByServer: true;
}

export interface GlobalAdminContext {
  readonly scope: 'global_admin';
  readonly tenantId: null;
  readonly correlationId: string;
  readonly verifiedByServer: true;
  readonly reason: string;
}

export type ExecutionTenancyContext = TenantScopedContext | GlobalAdminContext;

export interface RequestContextSnapshot {
  readonly correlationId: string;
  readonly tenancy: ExecutionTenancyContext | null;
}

/**
 * Contrato estrutural para propagação de contexto multiempresa no backend.
 */
export interface TenantContextProvider {
  getCurrentTenantContext(): TenantContext | undefined;
  getCurrentExecutionContext(): ExecutionTenancyContext | undefined;
  getCorrelationId(): string | undefined;
}
