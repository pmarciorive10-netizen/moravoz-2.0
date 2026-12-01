# Modelo de Convites, QR Calls, Chamadas WebRTC e Auditoria de Portões — MoraVoz 2.0 (Etapas 4.2 e 4.2.1)

Este documento descreve a segunda camada do modelo relacional da plataforma **MoraVoz 2.0**, implementada em [`infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`](../../infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql), complementar à migration [`0001_initial_core_domain.sql`](../../infrastructure/postgres/migrations/0001_initial_core_domain.sql) (preservada intacta).

> **Escopo das Etapas 4.2 / 4.2.1:** Modelagem, hardening estrutural e de segurança em PostgreSQL 16, documentação técnica e validação real com roles segregadas. Módulos NestJS, sinalização WebRTC, MQTT e telas serão implementados somente nas etapas seguintes.

---

## 1. Visão Geral de Relacionamentos (ER)

```text
moravoz_core.organizations (tenant_id)
 ├── moravoz_core.organization_memberships (tenant_id, id, user_id)  [UNIQUE 3 colunas]
 │    ├── 1:N ──> unit_invitations (invited_by / reviewed_by / revoked_by / accepted)
 │    ├── 1:N ──> qr_call_points (revoked_by)
 │    ├── 1:N ──> call_sessions (answered_by)
 │    └── 1:N ──> gate_access_logs (triggered_by)
 ├── moravoz_core.units (tenant_id, id)
 │    ├── 1:N ──> moravoz_core.unit_invitations (convites + aprovação + uso único)
 │    ├── 1:N (opcional) ──> moravoz_core.qr_call_points (QR portaria geral ou unidade)
 │    └── 1:N (opcional) ──> moravoz_core.call_sessions (chamada WebRTC direcionada)
 ├── moravoz_core.qr_call_points (tenant_id, id)
 │    ├── N:1 (opcional) ──> moravoz_core.gate_devices (portão padrão associado)
 │    └── 1:N ──> moravoz_core.call_sessions (chamadas iniciadas via QR ativo)
 ├── moravoz_core.call_sessions (tenant_id, id)
 │    └── 1:N (opcional) ──> moravoz_core.gate_access_logs (abertura via chamada atendida)
 └── moravoz_core.gate_access_logs (APPEND-ONLY em 3 estágios por command_id)
      ├── N:1 ──> moravoz_core.gate_devices (tenant_id, gate_device_id)
      ├── N:1 (opcional) ──> moravoz_core.organization_memberships (tenant_id, id, user_id)
      ├── N:1 (opcional) ──> moravoz_core.call_sessions (tenant_id, call_session_id)
      └── N:1 (opcional) ──> moravoz_core.qr_call_points (tenant_id, qr_call_point_id)
```

### Garantias de Segurança Estruturais

1. **Execução exclusiva por `moravoz_migrator`:** trava no início da transação impede execução como superusuário (`POSTGRES_USER`) ou `moravoz_app`.
2. **Integridade `tenant_id` + `membership_id` + `user_id`:** a `0002` adiciona de forma idempotente `uq_memberships_tenant_id_user_id UNIQUE (tenant_id, id, user_id)` em `organization_memberships` (sem alterar a `0001`). Todas as referências a atores nas 4 tabelas usam FKs compostas de 3 colunas combinadas com `CHECK` de pareamento estrito (*ambos `NULL` ou ambos `NOT NULL`*), eliminando a brecha de `MATCH SIMPLE` em colunas parcialmente nulas.
3. **RLS obrigatório e forçado + sem `DELETE` para `moravoz_app`:** todas as 4 tabelas aplicam `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` sobre `moravoz_core.can_access_tenant(tenant_id)`. Nas tabelas operacionais (`unit_invitations`, `qr_call_points`, `call_sessions`), `moravoz_app` recebe apenas `SELECT, INSERT, UPDATE` e a política `FOR DELETE` é restrita a `moravoz_core.is_global_admin_scope()`. Cancelamentos e revogações acontecem sempre por transição de estado, preservando o histórico.
4. **Triggers `SECURITY INVOKER` com `search_path` fixo:** todas as validações de máquina de estados, RBAC e coerência executam sob as permissões e políticas RLS reais da role invocadora (`moravoz_app` ou `moravoz_global_admin`), filtrando explicitamente por `tenant_id = NEW.tenant_id`, sem depender de superuser, owner ou `BYPASSRLS`.
5. **Tokens sensíveis armazenados como hash:** `unit_invitations.activation_token_hash` e `call_sessions.guest_session_token_hash` armazenam exclusivamente SHA-256 (64 hex) com unicidade (`UNIQUE`). `qr_call_points.public_token` exige no mínimo 32 caracteres base64url (~192+ bits de entropia).

---

## 2. Dicionário das Tabelas e Máquinas de Estados

### 2.1 `moravoz_core.unit_invitations`
Gerencia convites de novos moradores vinculados a uma `organization` e `unit`, com fluxo de aprovação, uso único de token e rastreabilidade completa de emissão, revisão, revogação e aceitação.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador do convite |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio do convite |
| `unit_id` | `UUID` | `NOT NULL`, FK composta `(tenant_id, unit_id) -> units` | Unidade de destino |
| `invited_email` | `TEXT` | `NOT NULL`, lowercase validado, imutável | E-mail do convidado |
| `invited_full_name` / `invited_phone_e164` | `TEXT` | `NULL` | Dados opcionais do convidado |
| `target_role` | `TEXT` | `NOT NULL`, imutável (`resident_owner`, `resident`, `dependent`) | Papel de destino na unidade |
| `status` | `TEXT` | `NOT NULL`, máquina de estados validada por trigger | `pending_approval`, `approved`, `rejected`, `accepted`, `expired`, `revoked` |
| `requires_approval` | `BOOLEAN` | `NOT NULL`, imutável | Se `TRUE`, obriga início em `pending_approval` |
| `activation_token_hash` | `TEXT` | `NOT NULL`, `UNIQUE`, SHA-256 (64 hex), imutável | Hash do token de ativação de uso único |
| `invited_by_user_id` / `invited_by_membership_id` | `UUID` | `NOT NULL`, FK 3 colunas -> `organization_memberships` | Emissor ativo (`org_admin`, `syndic` ou `resident_owner` da própria unidade) |
| `reviewed_by_user_id` / `reviewed_by_membership_id` / `reviewed_at` / `review_note` | `UUID` / `TIMESTAMPTZ` / `TEXT` | Pareados (`CHECK`), FK 3 colunas | Revisor ativo (`org_admin` ou `syndic`) em `approved`/`rejected` |
| `revoked_by_user_id` / `revoked_by_membership_id` / `revoked_at` / `revocation_reason` | `UUID` / `TIMESTAMPTZ` / `TEXT` | Pareados (`CHECK`), FK 3 colunas | Revogador ativo (`org_admin`, `syndic` ou `resident_owner` da unidade) |
| `accepted_by_user_id` / `accepted_membership_id` / `accepted_at` | `UUID` / `TIMESTAMPTZ` | Pareados (`CHECK`), FK 3 colunas | Usuário ativo (e-mail verificado e igual a `invited_email`) e membership ativado |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL`, `> created_at`, imutável | Data/hora limite de validade |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, `created_at` imutável | Auditoria temporal |

- **Índice único parcial:** `uq_unit_invitations_active_email_per_unit` impede dois convites abertos (`pending_approval` ou `approved`) para o mesmo `(tenant_id, unit_id, invited_email)`, permitindo reemissão após rejeição, revogação ou expiração sem `DELETE`.
- **Transições permitidas:**
  - `INSERT`: somente `pending_approval` (obrigatório quando `requires_approval = TRUE`) ou `approved` (quando `requires_approval = FALSE`).
  - `pending_approval -> approved` (revisor ativo `org_admin`/`syndic` e `now() <= expires_at`).
  - `pending_approval -> rejected` (revisor ativo `org_admin`/`syndic`).
  - `pending_approval | approved -> revoked` (ator ativo `org_admin`, `syndic` ou `resident_owner` da mesma unidade).
  - `pending_approval | approved -> expired` (somente quando `now() >= expires_at`).
  - `approved -> accepted` (somente quando `now() <= expires_at`, com membership ativo na mesma unidade e `target_role`, usuário `active`, `email_verified_at IS NOT NULL` e `users.email = invited_email`).
  - **Estados terminais imutáveis:** `rejected`, `accepted`, `expired`, `revoked`.
- **Fluxo transacional de aceitação sob `moravoz_app` (respeitando `users_select_policy`):**
  1. A conta do convidado já existe em `moravoz_core.users` com e-mail verificado (`email_verified_at IS NOT NULL`) e `status = 'active'`.
  2. Dentro da **mesma transação** sob `moravoz_app` (escopo `tenant`):
     - `SELECT ... FOR UPDATE` no convite;
     - `INSERT INTO moravoz_core.organization_memberships` (ou reativação de membership prévio da mesma `(tenant_id, unit_id, target_role)`) -> torna o usuário imediatamente visível em `moravoz_core.users` via `users_select_policy` dentro da própria transação;
     - `UPDATE moravoz_core.unit_invitations SET status = 'accepted', accepted_by_user_id = ..., accepted_membership_id = ..., accepted_at = now() ...`.
  3. Caso qualquer validação falhe (e-mail divergente, não verificado, convite expirado, papel/unidade inconsistente), a trigger aborta a transação e desfaz atomicamente a criação do membership.

### 2.2 `moravoz_core.qr_call_points`
Pontos de chamada acionados por leitura de QR Code pelo visitante na entrada do condomínio ou na porta da residência.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador do ponto QR |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio proprietário |
| `unit_id` | `UUID` | `NULL`, FK composta `(tenant_id, unit_id) -> units`, imutável | `NULL` para portaria geral; preenchido para unidade específica |
| `default_gate_device_id` | `UUID` | `NULL`, FK composta `(tenant_id, default_gate_device_id)` | Portão padrão opcional associado |
| `point_scope` | `TEXT` | `NOT NULL`, imutável (`condominium_entrance` ou `unit_direct`) | Escopo estrutural do QR |
| `label` / `location_description` | `TEXT` | `label NOT NULL` (`2..120`) | Identificação física do ponto |
| `public_token` | `TEXT` | `NOT NULL`, `UNIQUE`, `[A-Za-z0-9_-]{32,128}`, imutável | Token público opaco de alta entropia impresso no QR |
| `status` | `TEXT` | `NOT NULL`, default `active` (`active`, `disabled`, `revoked`) | Ciclo de vida (`revoked` é terminal) |
| `revoked_by_user_id` / `revoked_by_membership_id` / `revoked_at` / `revocation_reason` | `UUID` / `TIMESTAMPTZ` / `TEXT` | Pareados (`CHECK`), FK 3 colunas | Auditoria obrigatória de revogação (`org_admin`, `syndic` ou `resident_owner` em `unit_direct`) |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL` | Auditoria temporal |

### 2.3 `moravoz_core.call_sessions`
Registra cada chamada WebRTC iniciada por um visitante e garante **atendimento atômico e único** sob concorrência entre múltiplos dispositivos da unidade.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador da sessão de chamada |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio da chamada |
| `qr_call_point_id` | `UUID` | `NOT NULL`, FK composta, imutável; QR deve estar `active` no `INSERT` | Ponto QR de origem |
| `target_unit_id` | `UUID` | `NULL`, FK composta, imutável; obrigatório = `qr.unit_id` em `unit_direct` | Unidade chamada (`NULL` se portaria geral) |
| `status` | `TEXT` | `NOT NULL`, inicia sempre em `ringing` | `ringing`, `answered`, `canceled`, `missed`, `ended` |
| `answered_by_user_id` / `answered_by_membership_id` / `answered_at` | `UUID` / `TIMESTAMPTZ` | Pareados (`CHECK`), FK 3 colunas; congelados após `answered` | Atendente único (ativo na unidade alvo ou `doorman`/`syndic`/`org_admin`) |
| `answered_device_label` / `visitor_display_name` | `TEXT` | `NULL`, `1..80` chars | Rótulo do aparelho atendente / nome do visitante |
| `guest_session_token_hash` | `TEXT` | `NOT NULL`, `UNIQUE`, SHA-256 (64 hex), imutável | Hash único do token efêmero de sinalização do visitante |
| `webrtc_room_id` | `TEXT` | `NOT NULL`, `UNIQUE`, imutável | Sala de sinalização WebRTC |
| `ring_started_at` / `ended_at` / `end_reason` | `TIMESTAMPTZ` / `TEXT` | `CHECK` cronológico | Linha do tempo e motivo de encerramento |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL` | Auditoria temporal |

- **Máquina de estados e concorrência atômica:**
  - `INSERT`: somente `ringing` em ponto QR `active`.
  - `ringing -> answered`: bloqueia linha no PostgreSQL; valida membership ativo e elegível para a unidade/portaria.
  - `ringing -> canceled` (`caller_hangup`, `rejected`, `system_canceled`, `network_error`) ou `ringing -> missed` (`timeout`).
  - `answered -> ended` (`caller_hangup`, `callee_hangup`, `network_error`, `system_canceled`), congelando os dados do atendente.
  - `answered -> answered`, `ringing -> ended`, regressões e qualquer `UPDATE` em estados terminais (`canceled`, `missed`, `ended`) são **bloqueados por trigger**.
  - Na captura concorrente por dois dispositivos independentes (`UPDATE ... WHERE id = $id AND tenant_id = $t AND status = 'ringing' RETURNING ...`), a primeira transação adquire lock de linha e conclui com 1 linha atualizada; a segunda aguarda o `COMMIT`, reavalia a tupla via *EvalPlanQual* e retorna 0 linhas (e mesmo sem `WHERE status = 'ringing'`, a trigger rejeita `answered -> answered`).

### 2.4 `moravoz_core.gate_access_logs`
Trilha de auditoria **estritamente append-only** separando de forma inequívoca **envio de comando**, **confirmação eletrônica do relé** e **confirmação física por sensor de abertura**.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador único do evento |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio do evento |
| `command_id` | `UUID` | `NOT NULL`, `UNIQUE (tenant_id, command_id, event_stage)` | Agrupa os até 3 estágios append-only do mesmo comando |
| `event_stage` | `TEXT` | `NOT NULL` | `command_dispatch`, `device_ack`, `physical_confirmation` |
| `gate_device_id` | `UUID` | `NOT NULL`, FK composta `(tenant_id, gate_device_id)` | Dispositivo ESP32/relé acionado |
| `trigger_source` | `TEXT` | `NOT NULL` | `resident_app`, `web_admin`, `call_session`, `qr_assisted`, `local_emergency`, `system_test` |
| `triggered_by_user_id` / `triggered_by_membership_id` | `UUID` | Pareados (`CHECK`), FK 3 colunas; obrigatórios em `resident_app`, `web_admin` e `call_session` | Autor autenticado e vínculo no tenant |
| `call_session_id` | `UUID` | `NULL`, FK composta; obrigatório em `call_session` (chamada deve estar atendida em `dispatched`) | Chamada WebRTC associada |
| `qr_call_point_id` | `UUID` | `NULL`, FK composta; obrigatório em `qr_assisted` e coerente com `call_session.qr_call_point_id` | Ponto QR associado |
| `relay_channel` / `pulse_duration_ms` | `SMALLINT` / `INTEGER` | `1..16` / `100..15000` | Snapshot dos parâmetros elétricos do pulso |
| `result` | `TEXT` | `NOT NULL`, vocabulário restrito por `event_stage` | Ver tabela de estágios abaixo |
| `result_code` | `TEXT` | `NULL`, `1..64` chars | Código técnico MQTT/ESP32/sensor |
| `physical_sensor_type` | `TEXT` | Obrigatório em `physical_confirmation`, `NULL` nos demais | `reed_switch`, `limit_switch`, `optical_sensor`, `hall_sensor`, `gate_controller_contact` |
| `physical_sensor_id` | `TEXT` | Obrigatório em `physical_confirmation`, `NULL` nos demais | Identificador físico do sensor instalado no portão |
| `correlation_id` | `TEXT` | `NULL`, `8..64` chars | Correlação com `x-correlation-id` HTTP |
| `executed_at` | `TIMESTAMPTZ` | `NOT NULL`, `>= dispatch.executed_at` nos estágios posteriores | Instante imutável do evento |

#### Separação Semântica dos 3 Estágios (Nunca Confundir Relé com Abertura Física)

| `event_stage` | Significado exato | Valores válidos de `result` | Sensor físico | Pré-requisitos validados por trigger |
|---|---|---|---|---|
| `command_dispatch` | Decisão/envio do backend ao broker MQTT (ou recusa/dispositivo offline). **Não** confirma acionamento do relé nem abertura. | `dispatched`, `rejected`, `device_offline`, `error` | **Proibido (`NULL`)** | Em `dispatched`: membership ativo com papel compatível com `trigger_source`; se houver `call_session_id`, chamada precisa ter sido atendida. |
| `device_ack` | Confirmação exclusiva do controlador ESP32/relé. **`relay_triggered` confirma somente o pulso elétrico no relé — nunca abertura física do portão.** | `relay_triggered`, `timeout`, `rejected`, `error` | **Proibido (`NULL`)** | Exige `command_dispatch = 'dispatched'` prévio no mesmo `(tenant_id, command_id)`, coerência integral de dispositivo/canal/pulso/origem/atores e `executed_at >= dispatch.executed_at`. |
| `physical_confirmation` | Confirmação exclusivamente recebida de um **sensor físico** de abertura/fechamento. | `gate_opened`, `gate_not_opened`, `sensor_timeout`, `sensor_error` | **Obrigatório (`physical_sensor_type` + `physical_sensor_id`)** | **Modo resiliente:** exige `command_dispatch = 'dispatched'` prévio, coerência integral do contexto, `executed_at >= dispatch.executed_at` e ausência de `device_ack = 'rejected'`. A perda do pacote `device_ack` não impede o registro de uma leitura legítima do sensor físico. |

---

## 3. Modelo de Ameaça e Limites de Imutabilidade de `gate_access_logs`

A tabela `moravoz_core.gate_access_logs` possui proteção em **4 camadas** contra qualquer operação destrutiva em runtime:
1. **Privilégios mínimos (`GRANT`):** `moravoz_app` e `moravoz_global_admin` possuem exclusivamente `SELECT, INSERT` (sem `UPDATE`, `DELETE` ou `TRUNCATE`).
2. **Row-Level Security (`ENABLE` + `FORCE`):** políticas somente `FOR SELECT` e `FOR INSERT` com `can_access_tenant(tenant_id)`.
3. **Trigger `BEFORE UPDATE OR DELETE FOR EACH ROW`:** levanta `SQLSTATE 42501`.
4. **Trigger `BEFORE TRUNCATE FOR EACH STATEMENT`:** levanta `SQLSTATE 42501`.

**Limite operacional explicitamente documentado (sem falsa promessa de imutabilidade absoluta contra DBA):**
- Superusuários (`POSTGRES_USER`) e administradores com poder de DDL / proprietários da tabela (`moravoz_migrator`) têm capacidade técnica no PostgreSQL de executar `ALTER TABLE ... DISABLE TRIGGER`, `DROP TRIGGER`, `DROP TABLE` ou, no caso de superusuário, `SET session_replication_role = 'replica'`.
- Por esse motivo, **a aplicação jamais pode conectar-se com `POSTGRES_USER` ou `moravoz_migrator` em runtime**, e credenciais de migração devem ser restritas a pipelines auditados. Em produção, para evidência forense resistente até a comprometimento de DBA, recomenda-se replicação assíncrona dos logs para armazenamento externo imutável (WORM) em etapa operacional futura.

---

## 4. Matriz de RLS e Privilégios por Role

| Tabela | `moravoz_app` (Grants) | `moravoz_global_admin` (Grants) | Políticas RLS (`ENABLE` + `FORCE`) | Exclusão / Imutabilidade |
|---|---|---|---|---|
| `unit_invitations` | **`SELECT, INSERT, UPDATE`** *(sem `DELETE`)* | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`/`INSERT`/`UPDATE`: `can_access_tenant(tenant_id)`; `DELETE`: `is_global_admin_scope()` | Cancelamento/revogação via estado (`revoked`) |
| `qr_call_points` | **`SELECT, INSERT, UPDATE`** *(sem `DELETE`)* | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`/`INSERT`/`UPDATE`: `can_access_tenant(tenant_id)`; `DELETE`: `is_global_admin_scope()` | Desativação (`disabled`) / revogação terminal (`revoked`) |
| `call_sessions` | **`SELECT, INSERT, UPDATE`** *(sem `DELETE`)* | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`/`INSERT`/`UPDATE`: `can_access_tenant(tenant_id)`; `DELETE`: `is_global_admin_scope()` | Encerramento via estado (`canceled`/`missed`/`ended`) |
| `gate_access_logs` | **`SELECT, INSERT` apenas** | **`SELECT, INSERT` apenas** | **`FOR SELECT` + `FOR INSERT`** via `can_access_tenant(tenant_id)` | **Append-only (Grants + RLS + Triggers `UPDATE`/`DELETE`/`TRUNCATE` `42501`)** |
