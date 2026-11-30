# Arquitetura Multiempresa (Multi-Tenancy) — MoraVoz 2.0

A plataforma **MoraVoz 2.0** é concebida desde a Etapa 1 para operar em modelo **multiempresa**, garantindo isolamento lógico e de dados entre empresas (*tenants*).

## Pilares de Isolamento

### 1. Contratos Compartilhados (`packages/shared-types`)
- Toda entidade de domínio futura deverá estender `TenantScopedEntity`, exigindo o campo explícito `tenantId`.
- O contexto de execução é representado por `TenantContext`, propagando `tenantId` e `correlationId`.

### 2. Banco de Dados (`PostgreSQL 16` + RLS)
- Todas as tabelas de domínio vinculadas a clientes deverão incluir `tenant_id UUID NOT NULL` com índices compostos iniciando por `tenant_id`.
- A defesa em profundidade é feita por **Row-Level Security (RLS)** utilizando a função estrutural `moravoz_core.current_tenant_id()`, que lê a configuração de sessão `app.current_tenant_id`.
- Consultas sem contexto de tenant definido não devem retornar registros de domínio.

### 3. API Backend (`backend` — NestJS)
- A camada `backend/src/core/tenancy/` define o contrato `TenantContextProvider`.
- Em etapas futuras (após implementação de autenticação), o `tenantId` será derivado exclusivamente de identidade verificada no servidor, nunca confiando isoladamente em cabeçalhos arbitrários enviados pelo cliente.

### 4. Mensageria de Módulos (`MQTT com TLS`)
- Todos os tópicos seguem o prefixo obrigatório `moravoz/<tenantId>/<canal>/...`.
- Regras de ACL e autenticação mútua (mTLS) impedirão que módulos de uma empresa publiquem ou assinem tópicos de outra empresa.
