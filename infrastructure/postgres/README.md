# PostgreSQL — Fundação Multiempresa e Separação de Roles (MoraVoz 2.0)

Banco de dados relacional oficial da plataforma (**PostgreSQL 16**).

## Separação Obrigatória de Roles

| Role | Atributos | Uso permitido |
|---|---|---|
| `moravoz_migrator` | `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE` | Migrações, DDL e propriedade dos schemas/tabelas. **Nunca** usada pela API em runtime. |
| `moravoz_app` | `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE` | Pool comum da API (operações de empresas/tenants). Não possui propriedade sobre tabelas e **não pode** assumir `global_admin`. |
| `moravoz_global_admin` | `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE` | Pool dedicado e separado reservado exclusivamente às futuras operações administrativas globais do proprietário MoraVoz. |

> **Regra obrigatória:** `POSTGRES_USER` é utilizado exclusivamente para o bootstrap inicial do container e **nunca** deve ser configurado em `DATABASE_USER` da API.

## Princípios Estruturais de Isolamento (RLS)

1. **Isolamento por `tenant_id`:** todas as tabelas de domínio de negócio futuras deverão ser criadas por `moravoz_migrator` com coluna obrigatória `tenant_id UUID NOT NULL`.
2. **Row-Level Security forçado:** toda tabela multiempresa deverá habilitar **ambos** `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` e `ALTER TABLE ... FORCE ROW LEVEL SECURITY`, utilizando `moravoz_core.can_access_tenant(tenant_id)` em `USING` e `WITH CHECK`.
3. **Proteção de `global_admin`:** `moravoz_core.is_global_admin_scope()` exige cumulativamente `current_user = 'moravoz_global_admin'` e `app.current_access_scope = 'global_admin'`. A role `moravoz_app` não consegue ativar escopo global via `set_config()`.
4. **Sem dados fictícios nem credenciais fixas:** `00-multi-tenant-foundation.sql` cria as roles em modo `NOLOGIN`, o schema `moravoz_core` e as funções fail-closed com `search_path` fixo. As senhas são ativadas via variáveis de ambiente em `01-configure-role-credentials.sh`.

## Migrations Estruturais (`migrations/`)

As migrations SQL versionadas ficam em `infrastructure/postgres/migrations/` e devem ser executadas **exclusivamente** pela role `moravoz_migrator` (nunca por `POSTGRES_USER` ou `moravoz_app`):

- `0001_initial_core_domain.sql` — Tabelas centrais `organizations`, `units`, `users`, `organization_memberships` e `gate_devices` com `FORCE ROW LEVEL SECURITY` e FKs compostas anti-cross-tenant (documentação completa em `docs/architecture/core-domain-data-model.md`).
- `0002_invites_qr_calls_and_logs.sql` — Tabelas operacionais `unit_invitations`, `qr_call_points`, `call_sessions` e auditoria imutável `gate_access_logs` com `FORCE ROW LEVEL SECURITY` e FKs compostas (documentação completa em `docs/architecture/invites-qr-calls-data-model.md`).
