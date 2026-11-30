# @moravoz/shared-types

Contratos TypeScript fundamentais compartilhados entre `backend`, `apps/web`, `apps/mobile` e `apps/guest`.

Nesta etapa inicial, contém exclusivamente contratos estruturais para:

- Isolamento multiempresa (`TenantId`, `TenantContext`, `TenantScopedEntity`).
- Convenção de namespace de tópicos MQTT com isolamento por empresa (*tenant*).
