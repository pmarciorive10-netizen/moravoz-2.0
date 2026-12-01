/**
 * Constantes técnicas da camada de isolamento multiempresa.
 * Alinhadas com @moravoz/shared-types e infrastructure/postgres/init/00-multi-tenant-foundation.sql.
 */
export const TENANCY_CONSTANTS = {
  postgresTenantSetting: 'app.current_tenant_id',
  postgresAccessScopeSetting: 'app.current_access_scope',
  correlationIdHeader: 'x-correlation-id',
  /**
   * Cabeçalho reservado — NUNCA confiável isoladamente como prova de autorização.
   * O tenant efetivo só poderá ser estabelecido após validação no servidor.
   */
  untrustedClientTenantHeader: 'x-moravoz-tenant-id',
} as const;

export const TENANT_CONTEXT_PROVIDER_TOKEN = Symbol('MORAVOZ_TENANT_CONTEXT_PROVIDER');

export const STANDARD_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
