# Protocolo MQTT do módulo de portão — MoraVoz 2.0

Contrato exato entre o backend (publicador) e o firmware ESP32
(`firmware/esp32-gate/`). Versão do protocolo: **1.0** (2026-12-05).

## 1. Base: prefixo por módulo

O prefixo é o campo `gate_devices.mqtt_topic_prefix`, imposto por CHECK
na migration 0001 — não é uma convenção livre:

```text
moravoz/<tenant_id>/devices/<device_code>
```

- `tenant_id`: UUID do condomínio/residência (`organizations.id`).
- `device_code`: código do módulo (`gate_devices.device_code`, 3..64 chars).
- Client ID MQTT (gerado pelo painel do dono, único global):

```text
mv.<8 primeiros caracteres do tenant_id>.<device_code>
```

Exemplo (tenant `11111111-2222-3333-4444-555555555555`, módulo `MV-ESP32-0001`):

```text
prefixo:   moravoz/11111111-2222-3333-4444-555555555555/devices/MV-ESP32-0001
client id: mv.11111111.MV-ESP32-0001
```

## 2. Tópicos

| Direção | Tópico | QoS | Retido | Fim |
|---|---|---|---|---|
| Backend → módulo | `<prefix>/commands` | 1 | não | Comando de abertura |
| Módulo → backend | `<prefix>/ack` | 1 | não | Ack / rejeição |
| Módulo → backend | `<prefix>/status` | 1 | **sim** | Heartbeat + LWT |

O módulo subscreve **apenas** `<prefix>/commands`. O backend publica
comandos **apenas** nesse tópico — nunca em tópicos de outros tenants
(isolamento multi-tenant ao nível do tópico; a ACL do broker deve
reforçar isto, ver §6).

## 3. Comando de abertura (backend → módulo)

Tópico: `<prefix>/commands`, QoS 1, payload JSON (formato canónico,
o que o publicador do backend envia — fonte única do contrato em
`packages/shared-types/src/mqtt.ts`, `GateCommandPayload`):

```json
{
  "command_id": "550e8400-e29b-41d4-a716-446655440000",
  "action": "open_gate",
  "relay_channel": 1,
  "pulse_ms": 1000,
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "device_code": "MV-ESP32-0001",
  "issued_at": "2026-12-05T12:00:00-03:00"
}
```

| Campo | Tipo | Obrigatório | Regras |
|---|---|---|---|
| `command_id` | string (UUID) | sim | Identificador único do comando. O módulo ignora reentregas do mesmo `command_id` durante 60 s (QoS 1 pode duplicar). |
| `action` | string | sim | `open_gate` (aceita-se o alias `open`). Outra ação → ack `rejected` (`unknown_action`). |
| `relay_channel` | int | não (omissão: canal configurado) | Tem de ser igual ao `relay_channel` do módulo; outro valor → `rejected` (`wrong_relay_channel`). |
| `pulse_ms` | int | não (omissão: valor configurado) | 100..15000 ms (CHECK da 0001). Fora do intervalo → usa-se o valor configurado no firmware. |
| `tenant_id` | string (UUID) | sim | Tenant do comando; o módulo só aceita comandos do seu próprio prefixo (só subscreve o seu tópico). |
| `device_code` | string | sim | Código do módulo; só para registo. |
| `issued_at` | string ISO 8601 | não | Só para registo; o módulo não rejeita comandos "velhos" (não há relógio fiável garantido). |

**Compatibilidade de chaves:** o firmware aceita também as chaves
camelCase equivalentes (`commandId`, `relayChannel`, `pulseMs`,
`issuedAt`). O formato canónico é o snake_case acima — é o que o
publicador do backend envia
(`backend/src/core/gate/gate-command-publisher.ts`,
`buildGateCommandPayload`).

**Semântica:** ao receber um comando válido, o módulo energiza o relé
pelo tempo do pulso e desliga. Se já houver um pulso em curso, o novo
comando é rejeitado (`pulse_in_progress`) — nunca se enfileiram pulsos.

## 4. Ack (módulo → backend)

Tópico: `<prefix>/ack`, QoS 1, não retido. Publicado **após** o
pulso terminar (o relé já deu o pulso), ou de imediato em caso de
rejeição. Formato do contrato do backend
(`packages/shared-types/src/mqtt.ts`, `GateCommandAckPayload`); o
backend ignora acks que não cumpram este formato.

Sucesso (`status: "relay_triggered"` — o relé fez o pulso; NÃO
significa "portão aberto", só o sensor físico confirma isso):

```json
{
  "command_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "relay_triggered",
  "relay_channel": 1,
  "pulse_ms": 1000,
  "executed_at": "2026-12-05T12:00:01-03:00"
}
```

Rejeição (mesmo formato, `status: "rejected"`, mais `"reason"`):

| `reason` | Quando |
|---|---|
| `unknown_action` | `action` diferente de `open_gate`/`open` |
| `wrong_relay_channel` | `relay_channel` diferente do canal do módulo |
| `pulse_in_progress` | Já há um pulso em curso |

```json
{
  "command_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "rejected",
  "relay_channel": 1,
  "pulse_ms": 1000,
  "reason": "pulse_in_progress",
  "executed_at": "2026-12-05T12:00:01-03:00"
}
```

Regras do ack:

- `relay_channel`/`pulse_ms` são o **eco dos valores do comando tal
  como recebidos**: o backend só regista o ack (`device_ack`) quando
  coincidem com o despacho — se o pulso executado diferir do pedido
  (ex.: `pulse_ms` fora do intervalo e substituído pelo configurado),
  o ack continua a ecoar o pedido para não ser ignorado.
- `reason` é um campo extra, fora do contrato do backend, só para
  diagnóstico; o backend ignora campos desconhecidos.
- `executed_at` é omitido se o NTP ainda não sincronizou.

## 5. Heartbeat / estado (módulo → backend)

Tópico: `<prefix>/status`, QoS 1, **retido**, a cada 60 s
(`HEARTBEAT_INTERVAL_S`) e logo após ligar ao broker:

```json
{
  "device_code": "MV-ESP32-0001",
  "status": "online",
  "firmware_version": "1.0.0",
  "uptime_s": 3600,
  "rssi_dbm": -55,
  "ip": "192.168.0.10",
  "relay_channel": 1,
  "activation_type": "dry_contact_pulse",
  "pulse_ms": 1000,
  "at": "2026-12-05T12:00:00-03:00"
}
```

**LWT (Last Will):** ao ligar, o módulo regista no broker um testamento
no mesmo tópico `<prefix>/status`, retido, com payload mínimo:

```json
{"status": "offline"}
```

Se o módulo cair (Wi-Fi, energia, crash), o broker publica o LWT e o
painel deixa de o ver online. O backend atualiza
`gate_devices.last_seen_at` quando regista um ack (`device_ack`,
ver `GateAckService`) — **não há ainda subscritor do heartbeat/status
no backend**, por isso o `last_seen_at` só muda quando há acks; o
painel considera o módulo **online** quando `status = 'active'` E
`last_seen_at` < 5 minutos (regra já implementada em
`GateService.listDevices` / `AdminService.mapGateDeviceRow`).

## 6. Segurança do broker (o que o firmware assume)

- Transporte **MQTT sobre TLS, porta 8883**, TLS 1.2+ (arquitetura em
  `docs/architecture/mqtt-tls-architecture.md`). `MQTT_USE_TLS = 1` por
  omissão; `0` só para testes locais sem TLS.
- Sem acesso anónimo; cada módulo autentica-se com o seu
  `mqtt_client_id` + utilizador/senha do broker (mTLS é o objetivo
  futuro da arquitetura; nesta fase, utilizador/senha por módulo).
- O firmware valida o certificado do broker quando `MQTT_CA_CERT_PEM`
  está preenchido. Com o campo vazio, liga com TLS **sem validar** o
  certificado (`setInsecure`) — aceitável só em teste, nunca em produção.
- A ACL do broker deve limitar cada client id aos seus próprios
  tópicos (`moravoz/<tenant_id>/devices/<device_code>/#`); o modelo
  está em `infrastructure/mqtt/acl.example`.

## 7. Assunções e divergências — estado da integração

- **A1 — Subtópicos sob o prefixo. RESOLVIDO (2026-12-05).** O CHECK
  da migration 0001 fixa o prefixo `moravoz/<tenant>/devices/<code>` e
  os subtópicos são `/commands`, `/ack` e `/status` sob ele — o
  publicador do backend publica em `<prefix>/commands` e subscreve
  `moravoz/+/devices/+/ack`. A forma antiga documentada em
  `docs/architecture/mqtt-tls-architecture.md` nunca foi implementada
  e está marcada como tal nesse documento.
- **A2 — Nomes dos campos do comando. RESOLVIDO (2026-12-05).** O
  formato canónico é snake_case, fonte única em
  `packages/shared-types/src/mqtt.ts` (`GateCommandPayload`):
  `{command_id, action, relay_channel, pulse_ms, tenant_id,
  device_code, issued_at}`. O firmware aceita camelCase como
  tolerância. O ack antigo (`<prefix>/events`,
  `{event: "gate_opened"|"command_rejected", result: ...}`) foi
  substituído pelo contrato do backend (`<prefix>/ack`,
  `{command_id, status: "relay_triggered"|"rejected", relay_channel,
  pulse_ms, executed_at}`) — ver §4.
- **A3 — `last_seen_at`. RESOLVIDO em parte (2026-12-05).** O
  `GateAckService` atualiza `last_seen_at` a cada ack registado
  (`device_ack`). Continua sem subscritor do heartbeat/status no
  backend: sem acks, o `last_seen_at` não muda (ver §5).
- **A4 — Sem confirmação de entrega ao portão.** O ack
  `relay_triggered` confirma que o relé deu o pulso, não que o portão
  se moveu. Não há sensor de fim-de-curso nesta fase.
- **A5 — Sem autenticação do comando.** Qualquer publicador com acesso
  ao tópico pode mandar abrir o portão. A proteção é a ACL do broker
  por client id + credenciais por módulo (§6). Assinatura de comandos
  fica para uma fase posterior, se necessário.
- **A6 — Tipos de acionamento.** `dry_contact_pulse`, `active_pulse` e
  `ppa_motor` são todos um pulso temporizado no firmware; a diferença
  é a ligação elétrica (nível do relé / contacto NO-NC / placa do
  motor). `ppa_motor` precisa de validação no hardware PPA específico
  antes de se declarar suportado.
- **A7 — Sem OTA.** Atualizações de firmware são por USB. O campo
  `firmware_version` já é reportado para o painel o poder mostrar.
- **A8 — Relógio.** Os timestamps dependem de NTP (melhor esforço).
  Sem NTP, o heartbeat/ack sai sem o campo `at`; nada depende do
  relógio do módulo para funcionar.
