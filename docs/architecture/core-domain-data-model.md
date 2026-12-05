# Modelo de Dados Principal — MoraVoz 2.0 (Etapa 4.1)

Este documento descreve o modelo relacional inicial do domínio principal da plataforma **MoraVoz 2.0**, implementado na migration [`infrastructure/postgres/migrations/0001_initial_core_domain.sql`](../../infrastructure/postgres/migrations/0001_initial_core_domain.sql).

> **Escopo da Etapa 4.1:** Apenas modelagem, documentação técnica e migration SQL. Controllers, services NestJS, autenticação e telas serão implementados nas subetapas seguintes após aprovação deste schema.

---

## 1. Visão Geral de Relacionamentos (ER)

```text
moravoz_core.organizations (id = tenant_id)
 ├── 1:N ──> moravoz_core.units (tenant_id, id)
 │            └── 1:N (opcional, FK composta tenant_id+unit_id) ──┐
 ├── 1:N ──> moravoz_core.organization_memberships <──────────────┤
 │            └── N:1 ──> moravoz_core.users (identidade global)  │
 └── 1:N ──> moravoz_core.gate_devices (ESP32 / relés / portões)
```

### Princípios Estruturais

1. **Propriedade exclusiva de `moravoz_migrator`:** a migration valida `current_user = 'moravoz_migrator'` no início da transação e cria todas as tabelas no schema `moravoz_core` (sem exigir superusuário).
2. **RLS obrigatório e forçado:** todas as 5 tabelas possuem `ENABLE ROW LEVEL SECURITY` e `FORCE ROW LEVEL SECURITY` utilizando as funções fail-closed da Etapa 3.2 (`moravoz_core.can_access_tenant`, `moravoz_core.is_global_admin_scope`).
3. **Chaves estrangeiras compostas anti-cross-tenant:** `units` expõe `UNIQUE (tenant_id, id)` e `organization_memberships` referencia `(tenant_id, unit_id)` via FK composta, tornando matematicamente impossível vincular um membro da Empresa A a uma unidade da Empresa B.
4. **Conta única multi-condomínio:** `users` mantém a identidade global da pessoa (e-mail único normalizado), enquanto `organization_memberships` permite que o mesmo usuário participe de múltiplas `organizations` e múltiplas `units` com papéis distintos (por exemplo: `resident_owner` na Unidade 101 do Condomínio A e `syndic` no Condomínio B).
5. **Escopo MQTT validado no banco:** `gate_devices.mqtt_topic_prefix` possui constraint `CHECK` exigindo exatamente `'moravoz/' || tenant_id::text || '/devices/' || device_code`, alinhado a `@moravoz/shared-types`.

---

## 2. Dicionário das Tabelas

### 2.1 `moravoz_core.organizations`
Representa cada condomínio ou empreendimento (entidade raiz do tenant; `id` corresponde ao `tenant_id` das tabelas filhas).

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK`, `DEFAULT gen_random_uuid()` | Identificador único da organização (`tenant_id`) |
| `name` | `TEXT` | `NOT NULL`, `2..160` chars | Nome oficial do condomínio/empreendimento |
| `slug` | `TEXT` | `NOT NULL`, `UNIQUE`, kebab-case `2..80` | Identificador amigável único para URLs/integrações |
| `document_number` | `TEXT` | `NULL`, `UNIQUE` parcial | CNPJ/documento fiscal opcional |
| `organization_type` | `TEXT` | `NOT NULL`, enum via `CHECK` | `condominium`, `residential_complex`, `commercial_building`, `enterprise` — a migration 0010 acrescenta `residence` e `seasonal_house` (tipos de imóvel do painel do proprietário; ver `docs/architecture/admin-panel.md`) |
| `status` | `TEXT` | `NOT NULL`, default `active` | `active`, `suspended`, `archived` |
| `timezone` | `TEXT` | `NOT NULL`, default `America/Sao_Paulo` | Fuso horário operacional do condomínio |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

### 2.2 `moravoz_core.units`
Representa casas, apartamentos, lotes ou salas vinculadas a uma `organization`.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK`, `DEFAULT gen_random_uuid()` | Identificador único da unidade |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Isolamento multiempresa obrigatório |
| `code` | `TEXT` | `NOT NULL`, `1..40` chars | Número/código da unidade (ex.: `101`, `Casa 12`) |
| `block_label` | `TEXT` | `NULL`, `1..40` chars | Torre, bloco ou quadra (opcional) |
| `floor_label` | `TEXT` | `NULL`, `1..20` chars | Andar (opcional) |
| `unit_type` | `TEXT` | `NOT NULL`, default `apartment` | `apartment`, `house`, `lot`, `commercial_room`, `common_area` |
| `status` | `TEXT` | `NOT NULL`, default `active` | `active`, `inactive`, `archived` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

- **Unicidade por tenant:** índice único case-insensitive em `(tenant_id, COALESCE(block_label, ''), code)`.
- **Chave composta:** `UNIQUE (tenant_id, id)` para referências seguras de tabelas filhas.

### 2.3 `moravoz_core.users`
Identidade global de conta (morador, síndico, porteiro, técnico ou administrador). Não possui `tenant_id` fixo para permitir participação em múltiplos condomínios.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK`, `DEFAULT gen_random_uuid()` | Identificador global do usuário |
| `full_name` | `TEXT` | `NOT NULL`, `2..160` chars | Nome completo |
| `email` | `TEXT` | `NOT NULL`, `UNIQUE`, normalizado lowercase | E-mail principal de login futuro |
| `phone_e164` | `TEXT` | `NULL`, `UNIQUE` parcial, formato E.164 | Telefone opcional (`+55...`) |
| `password_hash` | `TEXT` | `NULL`, mínimo `20` chars quando presente | Reservado para hash de senha na etapa de autenticação |
| `status` | `TEXT` | `NOT NULL`, default `active` | `invited`, `active`, `suspended`, `archived` |
| `email_verified_at` | `TIMESTAMPTZ` | `NULL` | Data de confirmação de e-mail |
| `last_login_at` | `TIMESTAMPTZ` | `NULL` | Registro do último acesso autenticado |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

### 2.4 `moravoz_core.organization_memberships`
Associa um usuário (`user_id`) a uma organização (`tenant_id`), opcionalmente a uma unidade (`unit_id`), com um papel específico (`role`).

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK`, `DEFAULT gen_random_uuid()` | Identificador do vínculo |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio do vínculo |
| `user_id` | `UUID` | `NOT NULL`, `FK -> users(id)` | Conta global vinculada |
| `unit_id` | `UUID` | `NULL`, `FK composta (tenant_id, unit_id) -> units(tenant_id, id)` | Unidade vinculada (obrigatória para papéis de moradia) |
| `role` | `TEXT` | `NOT NULL`, `CHECK` | `org_admin`, `syndic`, `doorman`, `technician`, `resident_owner`, `resident`, `dependent` |
| `status` | `TEXT` | `NOT NULL`, default `active` | `invited`, `active`, `suspended`, `revoked` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

- **Invariante de unidade:** `resident_owner`, `resident` e `dependent` exigem `unit_id IS NOT NULL`. Papéis de gestão/operação (`org_admin`, `syndic`, `doorman`, `technician`) aceitam `unit_id IS NULL`.
- **Unicidade:** impede vínculos duplicados tanto para papéis sem unidade `(tenant_id, user_id, role)` quanto com unidade `(tenant_id, user_id, unit_id, role)`.

### 2.5 `moravoz_core.gate_devices`
Representa módulos de hardware ESP32 / relés / controladores de portão vinculados exclusivamente a uma `organization`.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK`, `DEFAULT gen_random_uuid()` | Identificador do dispositivo |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio proprietário do equipamento |
| `name` | `TEXT` | `NOT NULL`, `2..120` chars | Nome operacional (ex.: `Portão Principal`) |
| `device_code` | `TEXT` | `NOT NULL`, `UNIQUE (tenant_id, device_code)` | Código técnico do dispositivo no condomínio |
| `hardware_uid` | `TEXT` | `NOT NULL`, `UNIQUE` global | Identificador único de hardware (ex.: MAC/chip ID) |
| `device_type` | `TEXT` | `NOT NULL`, default `esp32_relay` | `esp32_relay`, `esp32_intercom_bridge`, `access_controller` |
| `relay_channel` | `SMALLINT` | `NOT NULL`, `1..16` | Canal do relé acionado |
| `pulse_duration_ms` | `INTEGER` | `NOT NULL`, `100..15000` (default `1000`) | Duração do pulso de acionamento (ms) |
| `mqtt_client_id` | `TEXT` | `NOT NULL`, `UNIQUE` global | Client ID dedicado no broker MQTT TLS |
| `mqtt_topic_prefix` | `TEXT` | `NOT NULL`, `CHECK` vinculado a `tenant_id` e `device_code` | Prefixo obrigatório `moravoz/<tenant_id>/devices/<device_code>` |
| `firmware_version` | `TEXT` | `NULL`, `1..40` chars | Versão de firmware reportada |
| `status` | `TEXT` | `NOT NULL`, default `provisioning` | `provisioning`, `active`, `maintenance`, `disabled`, `revoked` |
| `last_seen_at` | `TIMESTAMPTZ` | `NULL` | Último sinal de telemetria/heartbeat |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

---

## 3. Matriz de RLS e Privilégios por Role

| Tabela | `moravoz_app` (Grants) | `moravoz_global_admin` (Grants) | Política RLS (`ENABLE` + `FORCE`) |
|---|---|---|---|
| `organizations` | `SELECT, UPDATE` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT/UPDATE`: `can_access_tenant(id)`; `INSERT/DELETE`: somente `is_global_admin_scope()` |
| `units` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` |
| `users` | `SELECT` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`: `is_global_admin_scope()` ou `EXISTS` membership no tenant ativo; escrita direta somente `is_global_admin_scope()` (impede takeover cross-tenant) |
| `organization_memberships` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` |
| `gate_devices` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` |

> **Nota para a etapa futura de autenticação:** a criação de novas contas de usuário, login por e-mail antes da seleção de condomínio e troca de senha própria serão tratados por um fluxo dedicado e auditado na etapa de autenticação, mantendo a proteção contra alteração de contas compartilhadas por administradores de outros condomínios.

---

## 4. Plano das Próximas Subetapas da Etapa 4 (após aprovação do schema)

- **Etapa 4.2:** Camada de repositórios/serviços e rotas CRUD iniciais para `organizations`, `units` e `gate_devices` (respeitando `DatabaseAccessService` e RLS).
- **Etapa 4.3:** Fluxo de identidade, autenticação (hash seguro + tokens/sessão) e gestão de `users` + `organization_memberships` com resolução de contexto multiempresa verificada no servidor.
