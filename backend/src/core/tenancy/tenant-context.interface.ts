import type { TenantContext } from '@moravoz/shared-types';

/**
 * Contrato estrutural para propagação de contexto multiempresa no backend.
 * A resolução efetiva de tenant e autenticação serão implementadas em etapas futuras.
 */
export interface TenantContextProvider {
  getCurrentTenantContext(): TenantContext | undefined;
}
