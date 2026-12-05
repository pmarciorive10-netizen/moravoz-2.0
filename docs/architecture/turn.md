# TURN server — relay das chamadas (Cloudflare Realtime)

## Porquê

O STUN público (`stun:stun.l.google.com:19302`) chega para descobrir o
endereço da mídia quando os dois lados conseguem falar diretamente
(P2P). Em NATs restritivos ou simétricos o P2P não passa — um dos
primeiros testes reais ficou sem áudio. O TURN é o relay que entra
nesses casos: a mídia passa pelo servidor da Cloudflare e a chamada
funciona na mesma.

## Fornecedor: Cloudflare Realtime TURN

Escolhido em 2026-12-05 por ser o único hosted com free tier com
folga real:

- **1.000 GB/mês grátis de egress** (só o egress é medido), depois
  US$ 0,05/GB.
- `turns:turn.cloudflare.com:443` (TLS na porta 443 — ideal para
  redes restritivas; há também 3478, 5349, 80).
- Credenciais de curta duração geradas server-side; a chave nunca sai
  do servidor.

Descartados: Metered e Xirsys (só 500 MB/mês grátis — ~6 chamadas
relayadas por mês); Twilio (sem free tier); coturn auto-hospedado
(precisa de VPS, não é grátis).

## Como funciona

1. O Marcio cria **uma TURN key** no dashboard Cloudflare
   (Realtime > TURN Server) ou via API/CLI. Guarda o `uid` (key ID)
   e o `secret` (mostrado uma só vez).
2. O backend usa os dois para pedir credenciais efémeras à API da
   Cloudflare:
   `POST https://rtc.live.cloudflare.com/v1/turn/keys/{keyId}/credentials/generate-ice-servers`
   com `Authorization: Bearer {secret}` e corpo `{"ttl": <segundos>}`.
   A resposta é `{ iceServers: [...] }` (STUN + TURN da Cloudflare).
3. O app e a guest page pedem esses servidores ao backend antes de
   criar a ligação e passam-nos ao `RTCPeerConnection`.

## Endpoints do backend

- `GET /calls/turn-credentials` (autenticado, guard JWT): para o app
  do morador. Responde `{ iceServers, ttlSeconds }`.
- `GET /guest/turn-credentials?token=<convite>` (público, preso ao
  token do convite): para a guest page. Convite inexistente,
  não-aprovado ou expirado → 404 com a mensagem genérica de convite
  inválido. Rate-limit por IP (o mesmo dos outros endpoints públicos
  de convidados).

Em ambos, o primeiro `iceServer` é sempre o STUN do Google
(`stun:stun.l.google.com:19302`); os TURN vêm a seguir quando
configurados; sem TURN configurado, a resposta traz só o STUN.

## Fail-safe (a chamada nunca morre por causa do TURN)

- **Sem TURN configurado** (`CLOUDFLARE_TURN_KEY_ID` /
  `CLOUDFLARE_API_TOKEN` ausentes): o backend devolve só o STUN e o
  arranque nunca falha.
- **Falha na Cloudflare** (rede, timeout, HTTP não-2xx, resposta
  malformada): o backend devolve só o STUN e regista um aviso sem
  valores sensíveis.
- **Cliente** (`resolveIceServers`, app e guest): timeout de 3 s e
  validação estrita da resposta — qualquer falha devolve o STUN
  estático. Ver `docs/architecture/live-call.md`.

O segredo da chave, o username e a credential nunca vão para logs.

## Configuração (env vars)

| Var | Omissão | Notas |
| --- | --- | --- |
| `CLOUDFLARE_TURN_KEY_ID` | — | `uid` da TURN key. Em par com o segredo. |
| `CLOUDFLARE_API_TOKEN` | — | **O segredo da TURN key** (não é um API token geral da Cloudflare). |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | 60–86400. Tem de cobrir a chamada mais longa. |
| `TURN_REQUEST_TIMEOUT_MS` | `5000` | 1000–30000. |
| `TURN_API_BASE_URL` | `https://rtc.live.cloudflare.com` | Para testes. |

Sem cache no backend: cada pedido gera credenciais novas (os
setups de chamada são raros). As credenciais não são por utilizador
— a Cloudflare não as vincula a ninguém a menos que se use o
endpoint `generate` com identificador (não usado aqui).

## Módulo

`backend/src/core/turn/` — `TurnService` (chamada à Cloudflare +
fail-safe), `TurnController` (`/calls`) + `GuestTurnController`
(`/guest`), `TurnModule` (importa `AuthModule` + `GuestModule`).
Testes em `backend/test/turn-credentials.test.mjs` (10 testes: env,
validação da resposta, serviço com/sem TURN, falhas, controladores,
rate-limit).

## Trocar de fornecedor

Só `TurnService.getIceServers()` fala com a Cloudflare. Para outro
fornecedor (ex.: Twilio), basta trocar essa chamada — o contrato com
os clientes (`{ iceServers, ttlSeconds }`, STUN primeiro) fica igual.

## O que falta

- **O Marcio ainda tem de criar** a conta Cloudflare (grátis) + a
  TURN key → as duas env vars no Render (teste e produção). Sem
  isso, o TURN não entra e tudo continua só com STUN.
- **Relay ao vivo por confirmar**: com a chave configurada, testar
  com dois telefones em redes restritivas (ex.: um em 4G com NAT
  simétrico) e confirmar que a chamada passa pelo relay.
