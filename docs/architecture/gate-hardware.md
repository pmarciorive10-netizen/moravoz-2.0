# Hardware do portão — broker MQTT, tópicos e payloads (backend)

Como o botão "Abrir Portão" chega ao módulo físico (ESP32/relé) e como
o módulo confirma de volta. Contrato de tipos em
`packages/shared-types/src/mqtt.ts`; implementação em
`backend/src/core/gate/` (`gate-command-publisher.ts`,
`gate-ack.service.ts`, `gate.service.ts`).

## Broker

| Ambiente | Broker | URL | Auth |
|---|---|---|---|
| Teste | EMQX público (partilhado) | `mqtts://broker.emqx.io:8883` | sem user/password |
| Produção | EMQX Cloud, plano **Serverless** (região US East, spend limit 0) | `mqtts://<deployment>.emqx.cloud:8883` | user `moravoz-backend` (a criar no console EMQX) |

- **Produção ainda não existe:** a conta EMQX Cloud do Marcio ainda
  não foi criada. O backend **não assume** que as credenciais existem:
  sem `MQTT_BROKER_URL` o publicador fica desativado (fail-safe, ver
  abaixo).
- O broker público de teste é **partilhado**: qualquer pessoa pode
  subscrever os tópicos e ler as mensagens. Usar só com o tenant de
  teste e dados falsos; **nunca ligar um relé real ao ambiente de
  teste**.
- Descartados: HiveMQ Cloud Serverless (fim de vida 31 dez 2026) e
  Mosquitto no Render (dorme após 15 min e não expõe TCP cru).
- Transporte: MQTT 3.1.1 (`protocolVersion: 4` — a versão que as
  bibliotecas de firmware ESP32/ESP8266 falam), TLS 1.2+ com
  verificação de CA/hostname (`rejectUnauthorized: true`, por omissão
  do `mqtt.js`; o Serverless exige SNI, que o cliente envia a partir
  do host do URL). `mqtt://` sem TLS só para o broker local de testes
  (aedes, nos testes).
- Client id do backend: `<MQTT_CLIENT_ID_PREFIX>-<8 hex aleatórios>`,
  único por processo (teste: `moravoz-test-`; produção:
  `moravoz-prod-`). Sessão limpa (`clean: true`), keepalive 30 s,
  reconexão automática de 1 s.

## Portão por Tuya Cloud (Intelbras EWS 222)

O EWS 222 **não** usa este caminho MQTT: é comandado pela Tuya
Cloud API (ver `docs/architecture/gate-tuya.md`). O dispositivo de
portão tem `provider = 'tuya'` (migration 0016) e o
`GateService.dispatchCommand` desvia para o
`TuyaGateCommandService` (ligar → esperar o pulso → desligar), em
vez de publicar no broker. O caminho MQTT desta página fica intacto
para os módulos ESP32 (`provider = 'mqtt'`).

## Configuração (só env vars — nunca segredos no repo)

| Var | Obrigatória | Omisso | Notas |
|---|---|---|---|
| `MQTT_BROKER_URL` | não | — (desativado) | `mqtt://`, `mqtts://`, `ws://` ou `wss://`. **Sem credenciais no URL** (a validação recusa `mqtt://user:pass@...`). |
| `MQTT_USERNAME` | não | — | Utilizador do broker. |
| `MQTT_PASSWORD` | não | — | Exige `MQTT_USERNAME`. Nunca vai para logs nem respostas. |
| `MQTT_CLIENT_ID_PREFIX` | não | `moravoz-backend` | 1–64 caracteres `[A-Za-z0-9._-]`. |
| `MQTT_CONNECT_TIMEOUT_MS` | não | `5000` | 1000–30000. Timeout da ligação e do PUBACK de cada publicação. |

Exemplo (teste):

```bash
MQTT_BROKER_URL=mqtts://broker.emqx.io:8883
MQTT_CLIENT_ID_PREFIX=moravoz-test-
```

Exemplo (produção, depois de criar a conta EMQX Cloud):

```bash
MQTT_BROKER_URL=mqtts://<deployment>.emqx.cloud:8883
MQTT_USERNAME=moravoz-backend
MQTT_PASSWORD=<segredo>
MQTT_CLIENT_ID_PREFIX=moravoz-prod-
```

## Tópicos

Base por módulo — `gate_devices.mqtt_topic_prefix`, com CHECK no
banco a impor exatamente `moravoz/<tenant_id>/devices/<device_code>`
(criado pelo painel do dono como
`moravoz/<organizationId>/devices/<deviceCode>`):

```text
moravoz/<tenant_id>/devices/<device_code>/commands   backend -> módulo
moravoz/<tenant_id>/devices/<device_code>/ack        módulo  -> backend
```

- O backend subscreve **uma vez** `moravoz/+/devices/+/ack` (QoS 1)
  para ouvir os acks de todos os módulos. O `tenant_id` e o
  `device_code` vêm do tópico e são validados antes de qualquer
  escrita (ver "Acks").
- Isto **substitui** a forma antiga documentada em
  `mqtt-tls-architecture.md` (`moravoz/<tenantId>/commands/<deviceId>`),
  que nunca foi implementada: o prefixo é a base por módulo e os
  canais penduram dele (`/commands`, `/ack`).

## Payloads

### Comando (backend -> módulo, QoS 1, sem retained)

```json
{
  "command_id": "b89f5067-6119-4371-9835-df0431c1a35f",
  "action": "open_gate",
  "relay_channel": 1,
  "pulse_ms": 1000,
  "tenant_id": "11111111-1111-4111-8111-111111111111",
  "device_code": "portao-principal",
  "issued_at": "2026-12-05T12:00:00.000Z"
}
```

| Campo | Tipo | Notas |
|---|---|---|
| `command_id` | UUID | O mesmo UUID de `gate_access_logs.command_id`; correlação do ack. |
| `action` | string | `open_gate` (única ação da v1). Outra ação deve ser recusada pelo módulo (`status: rejected`). |
| `relay_channel` | int 1–16 | Canal do relé (`gate_devices.relay_channel`). |
| `pulse_ms` | int 100–15000 | Duração do pulso (`gate_devices.pulse_duration_ms`). |
| `tenant_id`, `device_code` | string | Escopo redundante: o módulo deve confirmar que é o destinatário. |
| `issued_at` | ISO 8601 UTC | Instante da publicação. |

`snake_case` em todo o payload (igual às colunas de
`gate_access_logs`). O módulo deve **ignorar comandos duplicados**
com o mesmo `command_id` (QoS 1 pode entregar duas vezes).

### Ack (módulo -> backend, QoS 1, sem retained)

```json
{
  "command_id": "b89f5067-6119-4371-9835-df0431c1a35f",
  "status": "relay_triggered",
  "relay_channel": 1,
  "pulse_ms": 1000,
  "executed_at": "2026-12-05T12:00:00.100Z"
}
```

| Campo | Notas |
|---|---|
| `command_id` | UUID do comando a que responde. |
| `status` | `relay_triggered` (o relé fez o pulso) ou `rejected` (módulo recusou o comando). |
| `relay_channel`, `pulse_ms` | Opcionais; quando presentes, têm de coincidir com o comando enviado, senão o ack é ignorado. |
| `executed_at` | Opcional, ISO 8601 UTC. |

**`relay_triggered` NÃO significa "portão aberto"** — significa só
que o relé fez o pulso. A abertura física só é confirmada pelo sensor
(estágio `physical_confirmation`, que ainda não existe).

## Comportamento do backend

### Publicação (`MqttGateCommandPublisher`)

- Um único cliente partilhado, criado **à primeira publicação** — o
  arranque nunca bloqueia nem falha por causa do broker.
- **Sem broker configurado:** devolve
  `{published: false, reason: 'mqtt_not_configured'}`. O `GateService`
  regista o comando como `device_offline`
  (`result_code: 'device_offline_no_mqtt'`) e o `POST /gate/open`
  responde `device_offline`. Comportamento igual ao de antes desta
  mudança.
- **Com broker:** publica e espera o PUBACK (QoS 1) até
  `MQTT_CONNECT_TIMEOUT_MS`. Sucesso → `{published: true, reason:
  'dispatched'}` e o `GateService` regista `dispatched`
  (`result_code: null`). Sem ligação, sem PUBACK ou com erro →
  `{published: false, reason: 'publish_failed'}`, registo
  `device_offline` com `result_code: 'mqtt_publish_failed'` e resposta
  `device_offline` com mensagem própria. **Publicar nunca lança** —
  o pedido HTTP responde sempre com o estado real.
- A subscrição aos acks é feita **antes** da primeira publicação (e
  refeita a cada religação), para o ack não se perder.
- Erros de socket do cliente MQTT são absorvidos e registados (sem
  eles, um `'error'` sem listener derrubava o processo Node).
- Encerramento: `onModuleDestroy` fecha o cliente (`end(true)`).

### Acks (`GateAckService` — sem migration nova)

O estágio `device_ack` e a coluna `gate_devices.last_seen_at` já
existiam (migrations 0001/0002), por isso **não foi preciso criar a
migration 0013**. Um ack aceite:

1. procura o `command_dispatch` com `result = 'dispatched'` para o
   mesmo `(tenant_id, command_id)` — sem ele, o ack é ignorado (um
   ack de outro tenant, ou sem comando enviado, nunca escreve; o
   trigger `validate_gate_access_log_insert` também o recusaria);
2. valida `relay_channel`/`pulse_ms` contra o despacho;
3. insere o `device_ack` em `gate_access_logs` com os mesmos
   dispositivo, origem, atores, canal e pulso do despacho, resultado
   `relay_triggered` (ou `rejected`, com
   `result_code: 'ack_rejected'`). Acks duplicados são ignorados
   (UNIQUE por `(tenant_id, command_id, event_stage)`);
4. atualiza `gate_devices.last_seen_at = now()` — é o que põe o
   módulo "online" em `GET /gate/devices` (regra dos 5 minutos).

A escrita usa `DatabaseAccessService.withSystemTenantOperation`
(pool comum `moravoz_app`, escopo `tenant` + GUC do tenant do ack):
o RLS restringe a operação a esse tenant, e as consultas são
parametrizadas. O `tenant_id` vem do tópico validado **e** do
despacho existente — nunca de input do utilizador. Uma falha da base
faz o ack perder-se (só fica no log); nunca derruba nada.

No broker público de teste chegam também acks de terceiros (o
wildcard apanha todos os tenants): são ignorados — ou o `tenant_id`
não é UUID, ou não há `command_dispatch` para aquele comando na
nossa base.

### Fluxo completo

```text
POST /gate/open (ou senha de temporada, ou link de convidado)
  -> GateService.dispatchCommand
  -> MqttGateCommandPublisher.publishGateCommand
  -> moravoz/<tenant>/devices/<code>/commands  {command_id, action, ...}  QoS 1
  -> gate_access_logs: command_dispatch / dispatched (ou device_offline)
  -> módulo faz o pulso
  -> moravoz/<tenant>/devices/<code>/ack  {command_id, status}
  -> GateAckService.recordAck
  -> gate_access_logs: device_ack / relay_triggered + last_seen_at = now()
```

## Testes

`backend/test/mqtt-publisher.test.mjs` (21 testes; 20 passam sempre, 1
só com opt-in):

- contrato (tópicos, payload, parsing do ack) e validação das env
  vars `MQTT_*` (incl. recusas);
- `MqttGateCommandPublisher` com cliente falso: desativado sem
  broker, publicação exata (tópico/payload/QoS/retain), subscrição
  dos acks antes de publicar, erro/timeout de publicação →
  `publish_failed`, espera pela ligação, acks válidos/inválidos;
- `GateService` com o publicador real: `dispatched` e
  `device_offline` + `mqtt_publish_failed`;
- `GateAckService` com base falsa: registo do `device_ack`,
  `rejected`, sem dispatch / pulso divergente / duplicado ignorados,
  falha da base sem lançar;
- integração contra broker local em processo (**aedes**, devDependency
  só de testes): comando chega ao módulo falso e o ack volta ao
  backend; broker fora do ar → `publish_failed`;
- integração opt-in contra o broker público EMQX
  (`MQTT_LIVE_BROKER_TEST=1 ...`): mesmo fluxo contra
  `mqtts://broker.emqx.io:8883`. **Não corre na sandbox deste
  ambiente** — o proxy de egresso bloqueia o MQTT/TLS direto
  (`openssl s_client` a `broker.emqx.io:8883` falha igual, sem código
  nosso). Corre-se numa rede normal ou no Render.

Suite completa: `node --test test/*.test.mjs` (259 a passar + 1
skipped opt-in); typecheck: `tsc --noEmit` limpo.

## O que falta alinhar com o firmware

- **Tópico de comandos é `<prefix>/commands`** (não o prefixo seco):
  o módulo subscreve `moravoz/<tenant>/devices/<code>/commands` e
  publica o ack em `moravoz/<tenant>/devices/<code>/ack`. Se o
  firmware assumir o comando no prefixo seco, os comandos não chegam.
- **Payload `snake_case`** (`command_id`, `relay_channel`,
  `pulse_ms`) — a forma antiga documentada era camelCase
  (`commandId`, `relayChannel`, `pulseDurationMs`); a forma em vigor
  é esta.
- **MQTT 3.1.1**, QoS 1, sem retained; ignorar `command_id`
  duplicados; recusar ações desconhecidas com `status: rejected`.
- **Ack obrigatório** após o pulso (`relay_triggered`); sem ack, o
  backend não sabe que o relé atuou e o módulo continua "offline"
  em `GET /gate/devices`.
- **Hardware físico:** o Marcio vai começar pelo ESP32 DevKit +
  relé (ainda não tem o ESP32 — precisa de comprar). Os Sonoff que
  ele já tem (Basic ESP8266 e MINIR4 ESP32-C3) ficam para depois
  (instalações de clientes): nenhum tem saída de contacto seco de
  fábrica — o botão do portão precisa de um relé de contacto seco
  intermédio entre o Sonoff e o portão. **Novo (08/12/2026): o Marcio
  tem um Intelbras EWS 222** (2 canais, Wi-Fi, app Izy/Mibo Smart) e
  já o emparelhou no app e confirmou que responde a ligar/desligar —
  ver `docs/architecture/gate-tuya.md`. Tal como os Sonoff, as saídas
  L1/L2 são com tensão de rede (não são contacto seco): precisa do
  relé intermediário e da integração Tuya no backend (feita; faltam
  os passos do Marcio — conta/projeto cloud, ligação da conta do
  app, device id e credenciais no Render).
- **Produção:** falta criar a conta EMQX Cloud Serverless e pôr
  `MQTT_BROKER_URL`/`MQTT_USERNAME`/`MQTT_PASSWORD` nas env vars do
  `moravoz-backend-prod` no Render (nunca no repo). Sem isso, a
  produção continua a responder `device_offline` — por desenho.
