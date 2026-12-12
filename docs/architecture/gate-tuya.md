# Portão por Tuya Cloud — Intelbras EWS 222 (backend)

Como o botão "Abrir Portão" chega a um Intelbras EWS 222 pela Tuya
Cloud API, em vez do módulo ESP32 por MQTT. Implementação em
`backend/src/core/gate/` (`tuya-client.service.ts`,
`tuya-gate-command.service.ts`, `gate.service.ts`); tabela em
`infrastructure/postgres/migrations/0016_gate_devices_tuya.sql`.

## O que é (e o que não é)

O EWS 222 é um minicontrolador smart Wi-Fi de 2 canais (app Izy/Mibo
Smart, plataforma Tuya). **Não fala MQTT e não roda o nosso
firmware**: o backend comanda-o pela **Tuya Cloud OpenAPI (IoT
Platform)** — o pedido vai do backend na Render para a nuvem da Tuya
(`https://openapi.tuyaus.com`, região América), e a nuvem entrega o
comando ao módulo por Wi-Fi.

**O EWS 222 NÃO tem saída de contato seco**: as saídas L1/L2 ligam e
desligam 127/220 V (é feito para lâmpadas). Ligar L1/L2 direto na
entrada de botão do portão manda tensão de rede na placa do portão e
pode queimá-la. É preciso um **relé intermediário** (ver "Fiação").

## Fluxo completo

```text
POST /gate/open (ou senha de temporada, ou link de convidado)
  -> GateService.dispatchCommand (provider = 'tuya')
  -> TuyaGateCommandService.pulseGateCommand
  -> GET  /v1.0/iot-03/devices/{device_id}            (online?)
  -> POST /v1.0/iot-03/devices/{device_id}/commands   {"commands":[{"code":"switch_1","value":true}]}
  -> espera pulse_duration_ms (~1 s)
  -> POST /v1.0/iot-03/devices/{device_id}/commands   {"commands":[{"code":"switch_1","value":false}]}
  -> GET  /v1.0/iot-03/devices/{device_id}/status     (canal voltou a desligado? best-effort)
  -> gate_access_logs: command_dispatch / dispatched (ou device_offline)
```

O dispositivo de portão tem `provider = 'tuya'` e guarda o
`device_id` da Tuya + o código do canal (`switch_1` ou `switch_2`).
O canal Tuya corresponde sempre ao canal do relé

> **Armadilha real (2026-12-08):** a resposta do token da Tuya
> devolve o tempo de validade como `expire_time` (segundos
> restantes), e não `expire` como mostram exemplos/docs. O cliente
> original só aceitava `expire`, por isso rejeitava o token válido
> e `POST /gate/open` devolvia `tuya_auth_failed` — apesar de as
> credenciais estarem certas e o deploy estar no ar. O cliente
> aceita agora `expire_time` (preferido) e `expire` (legado), e há
> testes para os dois formatos. Nunca confiar no nome do campo dos
> exemplos: validar contra a resposta real.
(`switch_1` ↔ canal 1) — a validação do painel do dono e o CHECK
`chk_gate_devices_tuya_fields` impõem isto.

## Semântica honesta — ler isto antes de testar

- **`dispatched` no caminho Tuya significa SÓ que a nuvem Tuya
  aceitou ligar e desligar o canal.** Não é confirmação de que o
  relé atuou — a API da Tuya não confirma execução. A resposta de
  `POST /gate/open` diz isto por escrito, e o campo `deviceOnline`
  diz se o módulo estava online na nuvem no momento do comando.
- **Não há `device_ack` para Tuya.** O estágio `device_ack` só
  existe no caminho MQTT. O estado online de exibição
  (`GET /gate/devices`, painel do dono) vem da nuvem:
  `TuyaPresenceService` lê `result.online` de
  `GET /v1.0/iot-03/devices/{id}` com cache de 20 s (falha da API =
  estado `unknown`/"Sem sinal" com cache de 30 s, nunca um falso
  offline; um `last_seen_at` recente ainda prova vida). Quando a
  nuvem confirma o módulo vivo — na listagem ou num comando aceite —
  o backend regista `last_seen_at`, o equivalente Tuya do ack, para
  as contagens dos painéis também o verem online. (Antes disto o
  módulo Tuya aparecia sempre "Offline" no cartão Portão mesmo a
  abrir o portão.)
- **`switchOffAfterPulse`** (só na resposta, não na auditoria):
  leitura do estado do canal depois do pulso — `true` = confirmado
  desligado; `false` = o canal ficou ligado; `null` = não foi
  possível ler.
- **Se o "desligar" falhar, o relé pode ficar ligado** (o botão do
  portão fica premido). O backend regista `device_offline` com
  `result_code: 'pulse_failed'`, escreve o erro no log e a resposta
  avisa: desliga o canal no app Izy/Mibo Smart.
- **Sem credenciais Tuya** (`TUYA_ACCESS_ID`/`TUYA_ACCESS_SECRET`),
  o comando fica registado como `device_offline`
  (`result_code: 'tuya_not_configured'`) e nenhum portão abre.

`result_code` possíveis no caminho Tuya (vão para
`gate_access_logs` e para a resposta):

| `result_code` | Significado |
|---|---|
| `tuya_not_configured` | Sem credenciais Tuya no backend. |
| `tuya_device_offline` | O módulo está offline na nuvem (o comando nem é enviado). |
| `tuya_device_not_found` | Device id sem correspondência no projeto cloud. |
| `tuya_request_failed` | Falha de rede/API ou comando não aceite pela nuvem. |
| `tuya_auth_failed` | Access ID/Secret inválidos ou token expirado. |
| `tuya_service_expired` | Assinatura IoT Core expirada — renovar o trial (ver abaixo). |
| `pulse_failed` | O pulso não se completou (o canal pode ter ficado ligado). |

## API da Tuya (o que foi confirmado na documentação oficial)

Fontes: Tuya Developer, "Sign Requests for Cloud Authorization"
(v20230905), "Authorization Management" e "Send commands" (Cloud
Services API Reference).

| Item | Valor confirmado |
|---|---|
| Região América (Brasil) | `https://openapi.tuyaus.com` |
| Obter token | `GET /v1.0/token?grant_type=1` → `access_token` (2 h), `refresh_token` (uso único), `expire` (s) |
| Renovar token | `GET /v1.0/token/{refresh_token}` |
| Enviar comando | `POST /v1.0/iot-03/devices/{device_id}/commands`, corpo `{"commands":[{"code":"switch_1","value":true}]}`, resposta `{success: true, result: true}` |
| Info do dispositivo | `GET /v1.0/iot-03/devices/{device_id}` → `result.online` |
| Estado atual | `GET /v1.0/iot-03/devices/{device_id}/status` → `[{code, value}]` |
| Especificação (códigos suportados) | `GET /v1.0/iot-03/devices/{device_id}/specification` |
| Assinatura (projetos novos) | `sign = HMAC-SHA256(str, secret).toUpperCase()`; token: `str = client_id + t + nonce + stringToSign`; negócio: `str = client_id + access_token + t + nonce + stringToSign`; `stringToSign = método + "\n" + SHA256(corpo) + "\n" + "" + "\n" + URL`; `t` = ms (13 dígitos); `nonce` = UUID por pedido (opcional) |
| Códigos de erro | `1010` token expirado, `1011` token inválido, `1004` assinatura inválida, `28841002` IoT Core expirado |

O cliente (`TuyaClientService`) guarda o token em cache até perto
da expiração, renova-o com o `refresh_token` (e, se o refresh
falhar, pede um token novo) e repete o pedido UMA vez quando a
resposta é `1010`/`1011`/`1012`. Nenhum método lança: erro de rede,
timeout ou resposta inválida devolve `{ok: false, reason}`.

**Pulso nativo ("inching"):** não confirmado para o EWS 222. Alguns
interruptores Tuya expõem `countdown_1`/`countdown_2` (desliga
sozinho após N segundos), mas não está confirmado para este modelo —
por isso o pulso é feito no backend (ligar → esperar → desligar).
Antes de um teste ao vivo, vale confirmar os códigos suportados com
`GET /v1.0/iot-03/devices/{device_id}/specification`; se
`countdown_1` existir, pode vir a ser uma otimização (o desligar
passaria a ser do próprio módulo).

**Trial gratuito:** o serviço **IoT Core** é um trial gratuito de
**1 mês** na primeira subscrição, renovável **de 6 em 6 meses sem
custo** ("Extend Trial Period" em Cloud → Cloud Services → IoT
Core). Quando expira, a Tuya recusa TODAS as chamadas da API (erro
`28841002`) e o portão deixa de abrir por Tuya — o backend devolve
`tuya_service_expired` e diz isso na resposta. A edição trial tem
ainda um limite de chamadas à API (a Tuya não publica o número
exato): o nosso uso é baixo (3 chamadas por abertura + token
ocasional), mas não serve para polling frequente. Pôr um lembrete
para renovar o trial a cada 6 meses.

## Configuração (só env vars — nunca segredos no repo)

| Var | Obrigatória | Omisso | Notas |
|---|---|---|---|
| `TUYA_ACCESS_ID` | não | — (desativado) | Access ID do projeto cloud. Em par com o Secret. |
| `TUYA_ACCESS_SECRET` | não | — (desativado) | Access Secret. Nunca vai para logs nem respostas. |
| `TUYA_ENDPOINT` | não | `https://openapi.tuyaus.com` | Tem de ser `https://` e um host oficial da Tuya. |
| `TUYA_REQUEST_TIMEOUT_MS` | não | `5000` | 1000–30000. Timeout de cada chamada à API. |

Exemplo (teste, no Render `moravoz-backend`):

```bash
TUYA_ACCESS_ID=<access id do projeto cloud>
TUYA_ACCESS_SECRET=<access secret do projeto cloud>
TUYA_ENDPOINT=https://openapi.tuyaus.com
```

Depois de mudar env vars no Render é preciso **redeploy manual**
(as mudanças não disparam deploy sozinho).

## Fiação — EWS 222 → relé → botão do portão

```text
EWS 222                        Relé 220 V (contato seco)        Portão
F  ─── fase (127/220 V)         ┌─ bobina (A1)
N  ─── neutro                   │  L1 do EWS 222 ─── bobina (A2)
L1 ─── bobina do relé ──────────┘
                               COM ───┐
                               NA  ───┴── bornes do botão do portão
S1/S2: interruptor físico opcional (não usado no teste)
```

- O relé tem de ter a **bobina na tensão da saída** (220 V ou
  127 V, conforme a rede) e **contato seco NA/COM** para o botão do
  portão. O segundo canal (L2) com um segundo relé comanda um
  segundo portão (ex.: pedestre).
- **Segurança: instalar com a energia desligada.** O manual da
  Intelbras diz que o produto deve ser configurado por um técnico
  qualificado; se não estiver confiante, chamar um eletricista.
  Nunca ligar L1/L2 direto nos bornes do botão do portão.
- O módulo precisa de Wi-Fi **2,4 GHz com internet** a 15–20 m do
  roteador (sem obstáculos), e de ficar em ambiente interno, sem
  humidade.

## Passos do Marcio (lado dele, por ordem)

O Marcio já emparelhou o EWS 222 no app (08/12/2026) e confirmou
que responde a ligar/desligar pelo app — a parte elétrica do
módulo está provada. Falta:

1. **Criar a conta na Tuya IoT Platform** (`iot.tuya.com`) —
   conta de programador (individual/pessoal), com o mesmo e-mail
   do app se quiser (não é obrigatório ser o mesmo).
2. **Criar o projeto cloud**: Cloud → Development → Create Cloud
   Project. Nome à escolha (ex.: `MoraVoz`); Development Method:
   **Smart Home**; **Data Center: América** (o data center tem de
   ser o da conta do app — Brasil = América; se a lista de
   dispositivos vier vazia depois de ligar, é quase sempre o data
   center errado).
3. **Autorizar as APIs**: no projeto, Service API → Go to
   Authorize, e subscrever **IoT Core** e **Authorization** (trial
   gratuito — ver o aviso do trial acima). Sem isto, todas as
   chamadas falham.
4. **Ligar a conta do app ao projeto**: Devices → Link App Account
   → Add App Account → aparece um QR code. **Tentar primeiro com
   o app Izy/Mibo Smart** (Me → scan, no canto superior direito):
   se aceitar, o EWS 222 aparece em Devices → All Devices. **Se o
   Izy não aceitar o QR** (o Izy é um app OEM da Intelbras e a
   ligação de conta OEM nem sempre funciona num projeto próprio):
   emparelhar o EWS 222 no app genérico **Tuya Smart** (o módulo é
   Tuya por dentro — o emparelhamento é o mesmo: pôr o módulo em
   modo de emparelhamento e adicionar o dispositivo no app) e
   escanear o QR com o Tuya Smart. Depois confirmar em Devices →
   All Devices que o módulo aparece **Online**.
5. **Copiar o Access ID e o Access Secret** do Overview do projeto
   e pôr nas env vars `TUYA_ACCESS_ID` / `TUYA_ACCESS_SECRET` do
   `moravoz-backend` (teste) no Render — **nunca no chat, nunca no
   repo**. Fazer redeploy manual do serviço.
6. **Copiar o device id** do módulo (Devices → All Devices →
   clicar no dispositivo; é uma string alfanumérica com ~20
   caracteres) e **criar o dispositivo no painel do dono**
   (`POST /admin/organizations/:id/devices`) com:
   - `provider: "tuya"`, `deviceType: "tuya_switch"`
   - `hardwareUid`: o device id da Tuya (o painel exige um
     identificador único; para módulos Tuya usa-se o device id)
   - `tuyaDeviceId`: o device id da Tuya
   - `tuyaSwitchCode`: `"switch_1"` (canal 1) ou `"switch_2"`
     (canal 2) — tem de corresponder a `relayChannel`
   - `relayChannel`: 1 (ou 2), `pulseDurationMs`: 1000,
     `activationType: "dry_contact_pulse"`
   - O painel web ainda não tem campos Tuya no formulário — até
     lá, criar pela API ou por SQL direto no branch de teste.
7. **Ligar o relé** ao portão (ver "Fiação") e **testar**:
   `POST /gate/open` no backend de teste com o dispositivo Tuya.
   Esperado: `dispatched`, `provider: "tuya"`,
   `deviceOnline: true`, mensagem a dizer que a nuvem aceitou (e
   que isso não confirma a execução). Confirmar o portão a abrir
   fisicamente e o canal a voltar a desligado (a resposta diz se a
   leitura confirmou).

## Limitações conhecidas

- Sem `device_ack`: não há confirmação de execução. O estado
  online de exibição vem da nuvem Tuya com cache de 20 s (ver
  "Semântica honesta"). O app recarrega os módulos de 30 em 30 s
  com a tela inicial aberta e em primeiro plano (e ao voltar ao app
  ou puxar para atualizar), por isso, depois de a nuvem perceber a
  queda, o cartão muda em até ~50 s. A deteção da própria nuvem
  pode demorar ~1–3 minutos depois de desligar o módulo; sem
  resposta da nuvem mostra "Sem sinal" (`unknown`), não offline.
- Um módulo revogado nunca é usado como predefinido do ponto QR:
  se o `default_gate_device_id` apontar para um módulo revogado, o
  botão da chamada cai para o primeiro dispositivo do condomínio
  (2026-12-08: era este o motivo de o botão da chamada não fazer
  nada enquanto o botão da home já abria o EWS 222).
- Dependência da nuvem: sem internet no módulo ou na Tuya, nada
  abre; a latência é a da nuvem (o pulso de 1 s é medido no
  backend, entre os dois comandos).
- Trial do IoT Core expira (1 mês, renovável de 6 em 6 meses) e
  tem limite de chamadas — renovar a tempo (ver acima).
- O backend é uma só instância por projeto cloud: a Tuya só admite
  uma sessão ativa por conta — não correr dois backends com as
  mesmas credenciais.
- O EWS 222 é Wi-Fi 2,4 GHz apenas; sem hub.
- O caminho MQTT (ESP32) não muda: dispositivos `mqtt` continuam
  exatamente como antes; o `provider` é por dispositivo, por isso
  um condomínio pode ter módulos dos dois tipos.

## Testes

`backend/test/tuya-gate.test.mjs` (23 testes):

- assinatura (vetores conhecidos: SHA256 do corpo vazio, `stringToSign`
  do token e do comando, HMAC dos dois casos);
- validação das env vars `TUYA_*` (par obrigatório, endpoint https de
  host oficial);
- `TuyaClientService` com `fetch` falso: desativado sem credenciais,
  token em cache (um só `GET /v1.0/token` para dois pedidos), comando
  com cabeçalhos assinados, renovação do token em `1010` com repetição
  única, `28841002` → `tuya_service_expired`, falha de rede/resposta
  inválida sem lançar, leitura do estado;
- `TuyaGateCommandService` com cliente falso: pulso completo
  (ligar → esperar → desligar + confirmação), offline sem enviar,
  sem credenciais, falha no ligar (sem tentar desligar), falha no
  desligar (`pulse_failed`);
- validação do painel do dono (criar Tuya com coerência de canal);
- `GateService` com executor falso: `dispatched` com `provider:
  'tuya'` e `deviceOnline`, `tuya_not_configured`,
  `tuya_device_offline`, sem device id.

Suíte completa: `node --test test/*.test.mjs` (259 a passar + 1
skipped opt-in); typecheck: `tsc --noEmit` limpo.
