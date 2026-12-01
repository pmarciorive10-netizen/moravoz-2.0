# Modelo de Convites, QR Calls, Chamadas WebRTC e Auditoria de Portões — MoraVoz 2.0 (Etapa 4.2)

Este documento descreve a segunda camada do modelo relacional da plataforma **MoraVoz 2.0**, implementada em [`infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql`](../../infrastructure/postgres/migrations/0002_invites_qr_calls_and_logs.sql), complementar à migration [`0001_initial_core_domain.sql`](../../infrastructure/postgres/migrations/0001_initial_core_domain.sql).

> **Escopo da Etapa 4.2:** Apenas modelagem, documentação técnica, migration SQL e validação real no PostgreSQL 16. Módulos NestJS, sinalização WebRTC, MQTT e telas serão implementados após aprovação deste schema.

---

## 1. Visão Geral de Relacionamentos (ER)

```text
moravoz_core.organizations (tenant_id)
 ├── moravoz_core.units (tenant_id, id)
 │    ├── 1:N ──> moravoz_core.unit_invitations (convites + aprovação + token hash)
 │    ├── 1:N (opcional) ──> moravoz_core.qr_call_points (QR portaria geral ou unidade)
 │    └── 1:N (opcional) ──> moravoz_core.call_sessions (chamada WebRTC direcionada)
 ├── moravoz_core.qr_call_points (tenant_id, id)
 │    ├── N:1 (opcional) ──> moravoz_core.gate_devices (portão padrão associado)
 │    └── 1:N ──> moravoz_core.call_sessions (chamadas iniciadas via QR)
 ├── moravoz_core.call_sessions (tenant_id, id)
 │    └── N:1 (opcional) ──> moravoz_core.organization_memberships (quem atendeu)
 └── moravoz_core.gate_access_logs (IMUTÁVEL / append-only)
      ├── N:1 ──> moravoz_core.gate_devices (tenant_id, gate_device_id)
      ├── N:1 (opcional) ──> moravoz_core.organization_memberships
      ├── N:1 (opcional) ──> moravoz_core.call_sessions
      └── N:1 (opcional) ──> moravoz_core.qr_call_points
```

### Garantias de Segurança Estruturais

1. **Execução exclusiva por `moravoz_migrator`:** trava no início da transação impede execução como superusuário ou `moravoz_app`.
2. **RLS obrigatório e forçado:** todas as 4 tabelas aplicam `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` sobre `moravoz_core.can_access_tenant(tenant_id)`.
3. **FKs compostas anti-cross-tenant:** todas as referências internas entre tabelas multiempresa usam `(tenant_id, <fk_id>)`, tornando impossível no banco associar convites, pontos QR, chamadas ou logs a unidades, dispositivos ou memberships de outro condomínio.
4. **Tokens sensíveis armazenados como hash:** `unit_invitations.activation_token_hash` e `call_sessions.guest_session_token_hash` armazenam exclusivamente SHA-256 (64 caracteres hexadecimais), nunca o token puro.
5. **Auditoria imutável em 3 camadas (`gate_access_logs`):**
   - **Grants:** apenas `SELECT, INSERT` para `moravoz_app` e `moravoz_global_admin` (sem `UPDATE`, `DELETE` ou `TRUNCATE`).
   - **RLS:** políticas exclusivamente `FOR SELECT` e `FOR INSERT`.
   - **Trigger `BEFORE UPDATE OR DELETE`:** `moravoz_core.prevent_audit_log_mutation()` bloqueia qualquer mutação com `SQLSTATE 42501`, inclusive para `moravoz_migrator`.

---

## 2. Dicionário das Tabelas

### 2.1 `moravoz_core.unit_invitations`
Gerencia convites de novos moradores vinculados a uma `organization` e `unit`, com suporte a fluxo de aprovação quando o limite configurado da unidade for excedido.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador do convite |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio do convite |
| `unit_id` | `UUID` | `NOT NULL`, FK composta `(tenant_id, unit_id) -> units` | Unidade de destino |
| `invited_email` | `TEXT` | `NOT NULL`, lowercase validado | E-mail do convidado |
| `invited_full_name` / `invited_phone_e164` | `TEXT` | `NULL` | Dados opcionais do convidado |
| `target_role` | `TEXT` | `NOT NULL`, default `resident` | `resident_owner`, `resident`, `dependent` |
| `status` | `TEXT` | `NOT NULL`, default `approved` | `pending_approval`, `approved`, `rejected`, `accepted`, `expired`, `revoked` |
| `requires_approval` | `BOOLEAN` | `NOT NULL`, default `false` | Marca convites que exigiram aprovação (ex.: excesso de moradores na unidade) |
| `activation_token_hash` | `TEXT` | `NOT NULL`, `UNIQUE`, SHA-256 hex (64 chars) | Hash do token de ativação enviado ao convidado |
| `invited_by_user_id` | `UUID` | `NOT NULL`, `FK -> users(id)` | Quem emitiu o convite |
| `reviewed_by_user_id` / `reviewed_at` / `review_note` | `UUID` / `TIMESTAMPTZ` / `TEXT` | `NULL` (obrigatórios em `rejected`) | Auditoria de aprovação/rejeição pelo síndico/admin |
| `accepted_by_user_id` / `accepted_at` | `UUID` / `TIMESTAMPTZ` | `NULL` (obrigatórios em `accepted`) | Conta que efetivamente ativou o convite |
| `expires_at` | `TIMESTAMPTZ` | `NOT NULL`, `> created_at` | Data/hora de expiração do convite |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

- **Índice único parcial:** impede dois convites abertos (`pending_approval` ou `approved`) para o mesmo `(tenant_id, unit_id, invited_email)`.

### 2.2 `moravoz_core.qr_call_points`
Pontos de chamada acionados por leitura de QR Code pelo visitante na entrada do condomínio ou da residência.

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador do ponto QR |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio proprietário |
| `unit_id` | `UUID` | `NULL`, FK composta `(tenant_id, unit_id) -> units` | `NULL` para portaria geral; preenchido para unidade específica |
| `default_gate_device_id` | `UUID` | `NULL`, FK composta `(tenant_id, default_gate_device_id) -> gate_devices` | Portão padrão opcional associado ao ponto QR |
| `point_scope` | `TEXT` | `NOT NULL`, `CHECK` | `condominium_entrance` (`unit_id IS NULL`) ou `unit_direct` (`unit_id IS NOT NULL`) |
| `label` / `location_description` | `TEXT` | `label NOT NULL` (`2..120`), desc opcional | Identificação física do QR (ex.: `Portaria Social`) |
| `public_token` | `TEXT` | `NOT NULL`, `UNIQUE`, `[A-Za-z0-9_-]{24,128}` | Token público opaco de alta entropia impresso no QR Code |
| `status` | `TEXT` | `NOT NULL`, default `active` | `active`, `disabled`, `revoked` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

### 2.3 `moravoz_core.call_sessions`
Registra cada chamada WebRTC iniciada pelo visitante e controla atomicamente qual usuário/dispositivo atendeu (permitindo cancelar o toque simultâneo nos demais aparelhos da unidade).

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador da sessão de chamada |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio da chamada |
| `qr_call_point_id` | `UUID` | `NOT NULL`, FK composta `(tenant_id, qr_call_point_id)` | Ponto QR de origem |
| `target_unit_id` | `UUID` | `NULL`, FK composta `(tenant_id, target_unit_id)` | Unidade chamada (`NULL` se portaria geral) |
| `status` | `TEXT` | `NOT NULL`, default `ringing` | `ringing`, `answered`, `canceled`, `missed`, `ended` |
| `answered_by_user_id` | `UUID` | `NULL`, `FK -> users(id)` | Usuário que atendeu a chamada |
| `answered_by_membership_id` | `UUID` | `NULL`, FK composta `(tenant_id, answered_by_membership_id)` | Vínculo no tenant de quem atendeu (garante pertencimento à org) |
| `answered_device_label` | `TEXT` | `NULL`, `1..80` chars | Identificador amigável do aparelho que assumiu a chamada |
| `visitor_display_name` | `TEXT` | `NULL`, `1..80` chars | Nome informado opcionalmente pelo visitante |
| `guest_session_token_hash` | `TEXT` | `NOT NULL`, SHA-256 hex (64 chars) | Hash do token efêmero de sinalização do visitante |
| `webrtc_room_id` | `TEXT` | `NOT NULL`, `UNIQUE` | Identificador único da sala de sinalização WebRTC |
| `ring_started_at` / `answered_at` / `ended_at` | `TIMESTAMPTZ` | `CHECK` cronológico | Linha do tempo consistente da chamada |
| `end_reason` | `TEXT` | `NULL`, `CHECK` | `caller_hangup`, `callee_hangup`, `timeout`, `rejected`, `network_error`, `system_canceled` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | `NOT NULL`, trigger `set_updated_at` | Auditoria temporal |

### 2.4 `moravoz_core.gate_access_logs`
Trilha de auditoria **estritamente imutável (append-only)** para cada tentativa ou execução de acionamento de portão (`gate_devices`).

| Coluna | Tipo | Restrições | Finalidade |
|---|---|---|---|
| `id` | `UUID` | `PK` | Identificador único do evento |
| `tenant_id` | `UUID` | `NOT NULL`, `FK -> organizations(id)` | Condomínio do evento |
| `gate_device_id` | `UUID` | `NOT NULL`, FK composta `(tenant_id, gate_device_id)` | Dispositivo ESP32/relé acionado |
| `trigger_source` | `TEXT` | `NOT NULL`, `CHECK` | `resident_app`, `web_admin`, `call_session`, `qr_assisted`, `local_emergency`, `system_test` |
| `triggered_by_user_id` | `UUID` | `NULL`, `FK -> users(id)` | Usuário que solicitou a abertura (obrigatório em `resident_app` e `web_admin`) |
| `triggered_by_membership_id` | `UUID` | `NULL`, FK composta `(tenant_id, triggered_by_membership_id)` | Vínculo organizacional do autor |
| `call_session_id` | `UUID` | `NULL`, FK composta `(tenant_id, call_session_id)` | Chamada WebRTC associada (obrigatório em `call_session`) |
| `qr_call_point_id` | `UUID` | `NULL`, FK composta `(tenant_id, qr_call_point_id)` | Ponto QR associado (obrigatório em `qr_assisted`) |
| `relay_channel` | `SMALLINT` | `NOT NULL`, `1..16` | Canal do relé acionado (snapshot) |
| `pulse_duration_ms` | `INTEGER` | `NOT NULL`, `100..15000` | Duração exata do pulso aplicado em milissegundos |
| `result` | `TEXT` | `NOT NULL`, `CHECK` | `dispatched`, `acknowledged`, `timeout`, `rejected`, `device_offline`, `error` |
| `result_code` | `TEXT` | `NULL`, `1..64` chars | Código técnico de resposta/erro MQTT/ESP32 |
| `correlation_id` | `TEXT` | `NULL`, `8..64` chars | Correlação com `x-correlation-id` da requisição HTTP |
| `executed_at` | `TIMESTAMPTZ` | `NOT NULL`, default `now()` | Instante imutável do evento |

---

## 3. Matriz de RLS e Privilégios por Role

| Tabela | `moravoz_app` (Grants) | `moravoz_global_admin` (Grants) | Políticas RLS (`ENABLE` + `FORCE`) | Imutabilidade |
|---|---|---|---|---|
| `unit_invitations` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` | Mutável (fluxo de status) |
| `qr_call_points` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` | Mutável (ativar/revogar) |
| `call_sessions` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT, UPDATE, DELETE` | `FOR ALL`: `can_access_tenant(tenant_id)` | Mutável (ciclo da chamada) |
| `gate_access_logs` | **`SELECT, INSERT` apenas** | **`SELECT, INSERT` apenas** | **`FOR SELECT` + `FOR INSERT`** via `can_access_tenant(tenant_id)` | **Imutável (Grants + RLS + Trigger `42501`)** |
