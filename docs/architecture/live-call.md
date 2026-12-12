# Chamada ao vivo e abertura do portão — MoraVoz 2.0 (teste)

> **Estado:** primeira versão de teste. O visitante chama a partir da
> página guest (navegador) e o **morador recebe a chamada no aplicativo
> móvel** (React Native, `apps/mobile`), não no painel web. O painel web
> continua a mostrar a sessão e as visitas pendentes, com um botão
> "Abrir portão" para o síndico/porteiro testar no desktop.

## Visão geral

```
Visitante (navegador, apps/guest)                Morador (celular, apps/mobile)
  convite válido                                     login (email + senha, JWT)
  "Chamar o morador" ──┐
                       ▼
        Backend (NestJS, Socket.IO, namespace /calls)
          - cria call_sessions (ringing)
          - anuncia incoming-call na sala do condomínio
          - retransmite oferta/resposta SDP e ICE
          - regista transições (answered/ended, end_reason)
                       │
                       ▼
        WebRTC direto (P2P) visitante ↔ morador
          STUN público do Google (stun:stun.l.google.com:19302)
                       │
        Morador toca em "Abrir portão"
                       ▼
        POST /gate/open → gate_access_logs (command_dispatch)
          Sem dispositivo ligado: resultado device_offline
          (o comando fica registado; o portão NÃO abre)
```

## Sinalização (backend)

- **Gateway:** `backend/src/core/calls/calls.gateway.ts`, namespace
  `/calls` do Socket.IO, no mesmo serviço/porta do backend HTTP.
  CORS do WebSocket vem de `CORS_ALLOWED_ORIGINS`
  (`core/calls/calls-ws.adapter.ts`).
- **Autenticação:**
  - Morador: handshake com `{ token }` (JWT existente); verificação
    local Ed25519 + sessão validada na base
    (`AuthSessionService.withNeonValidatedSession`); entra na sala
    `tenant:<tenantId>`. Para esta versão de teste, **qualquer membro
    logado do condomínio** recebe o toque.
  - Visitante: handshake com `{ guestSessionToken, callId }`; o token
    efémero é comparado pelo hash SHA-256 guardado em
    `call_sessions.guest_session_token_hash`; entra na sala
    `call:<webrtc_room_id>`.
- **Eventos do cliente:** `call-accept`, `call-decline`, `call-hangup`,
  `call-signal` (`offer` | `answer` | `ice-candidate`, máx. 16 000
  caracteres de JSON). **Eventos do servidor:** `incoming-call`,
  `incoming-call-resolved`, `call-answered`, `call-signal`,
  `call-ended`.
- **Ciclo de vida** (`moravoz_core.call_sessions`): `ringing` →
  `answered` → `ended` (com `end_reason`: `caller_hangup`,
  `callee_hangup`, `rejected`, `timeout`, `network_error`,
  `system_canceled`), ou `ringing` → `canceled`/`missed`. Toque com
  **timeout de 60 segundos** (`RING_TIMEOUT_MS`): sem resposta, a
  chamada passa a `missed`/`timeout`.
- **Criação:** `POST /guest/calls` (público, com rate limit) — parte de
  um convite válido (`GuestService.lookupUsableInvitation`) e de um
  `qr_call_points` ativo (preferência por `unit_direct` da unidade do
  convite; em alternativa, `condominium_entrance`). Devolve o token
  efémero **uma única vez** na resposta. Sem ponto QR ativo: 409.
- **Persistência:** `core/calls/call.service.ts` + helpers puros em
  `core/calls/call-token.ts`. Transições de sistema (timeout,
  desligamento por desconexão) usam o pool global-admin
  (`withCallSystemOperation`).

## Abertura do portão (backend)

- **Endpoint:** `POST /gate/open`, autenticado (JWT), papéis
  `resident_owner`, `resident`, `syndic`, `doorman` (outros: 403).
  Corpo: `{ callSessionId?, gateDeviceId? }`.
- **Endpoint:** `GET /gate/devices`, autenticado (JWT), só leitura —
  qualquer membro autenticado do condomínio pode ver o estado dos
  módulos (ver o estado não exige os papéis de abertura). Devolve
  `[{id, name, deviceCode, status, online, lastSeenAt}]`, ordenados
  pelo mais antigo; módulos revogados não aparecem. `online` usa a
  MESMA regra do painel do dono: `status = 'active'` E `last_seen_at`
  nos últimos 5 minutos.
- **Regras:** com `callSessionId`, a chamada tem de existir no
  condomínio, estar `answered`/`ended` e ter sido atendida por quem
  pede (senão: 409); o dispositivo é o `default_gate_device_id` do
  ponto QR da chamada, ou o primeiro dispositivo do condomínio. Sem
  chamada, a origem é `web_admin`.
- **Auditoria:** regista `command_dispatch` em
  `moravoz_core.gate_access_logs` com `command_id`, ligação à
  `call_session` quando existe, e resultado **`device_offline`**
  (`result_code: device_offline_no_mqtt`) enquanto não houver broker
  MQTT nem dispositivo ligado. O comando fica registado; o portão não
  abre — nunca se finge o contrário.
- **MQTT:** `core/gate/gate-command-publisher.ts` define a interface
  `GateCommandPublisher` e o publicador real
  `MqttGateCommandPublisher` (pacote `mqtt`): com `MQTT_BROKER_URL`
  configurado publica em
  `moravoz/<tenantId>/devices/<deviceCode>/commands`, QoS 1, com o
  payload `{ command_id, action: 'open_gate', relay_channel, pulse_ms,
  tenant_id, device_code, issued_at }`; sem broker fica desativado e
  o resultado é `device_offline` (ver
  [`gate-hardware.md`](./gate-hardware.md)).

## Página do visitante (`apps/guest`)

Depois de validar o convite, o visitante escolhe o morador da unidade
(`GET /guest/invitations/:token/residents`) e confirma: o pedido de
visita é registado com o nome genérico "Visitante" e a chamada começa
logo, dirigida a esse morador (`POST /guest/calls` com
`residentUserId`). A chamada pede câmara/microfone, entra na sala de
sinalização e abre uma **tela de espera dedicada** — avatar com as
iniciais do morador, "A chamar {nome}", condomínio e unidade, estado
e temporizador (`m:ss`), com botão **Cancelar**. Quando o morador
atende (`call-answered`), transita para a tela de vídeo ao vivo
(vídeo remoto + vídeo local silenciado e botão de desligar); se
recusar ou não atender, a tela diz isso e oferece "Ligar de novo" e
"Escolher outro morador". Razões de fim traduzidas para pt-BR. Nada é
fingido: sem resposta, a tela diz que ninguém atendeu. A câmara do
morador começa desligada e a página mostra o aviso "O morador está
com a câmera desligada" enquanto estiver desligada. A chamada é
dirigida (migration 0006, `call_sessions.target_user_id`): o trigger
só deixa o morador escolhido atender, e o app dos outros moradores
nem mostra o toque.

## Aplicativo do morador (`apps/mobile`)

React Native 0.78.2, TypeScript, dependências novas:
`socket.io-client@4.8.1`, `react-native-webrtc@124.0.8` (compatível
com RN ≥ 0.60) e `@react-native-async-storage/async-storage@2.2.0`.

- **Login** (`src/features/auth/LoginScreen.tsx`): email + senha;
  409 com vários vínculos → escolha do condomínio. Token guardado no
  aparelho (AsyncStorage) até expirar (TTL do backend: 15 min).
- **Principal** (`src/features/home/HomeScreen.tsx`): sessão, visitas
  pendentes, histórico de chamadas, estado da ligação de chamadas e
  botão "Abrir portão".
- **Chamada a tocar** (`src/features/calls/IncomingCallScreen.tsx`),
  estilo WhatsApp: ecrã escuro com o nome do condomínio em grande,
  "Chamada do portão", visitante e unidade, e dois botões redondos
  lado a lado — Recusar (vermelho) e Atender (verde). Numa chamada
  dirigida (`incoming-call` com `targetUserId`), só o morador-alvo vê
  o toque — o app filtra pelo id da sessão (`GET /auth/me`); os
  outros moradores da unidade nem são interrompidos.
- **Chamada ao vivo** (`src/features/calls/CallScreen.tsx`): `RTCView`
  do visitante e do morador, "Abrir portão" (com `callSessionId`) e
  "Desligar".
- **App** (`src/app/App.tsx`): navegação por estado
  (login → principal → toque → chamada) e ligação ao gateway `/calls`
  com o JWT quando o morador está logado.
- **Projetos nativos:** `android/` e `ios/` gerados do template RN
  0.78.2 (pacote `com.moravoz`, app `MoraVozMobile`), com permissões
  de câmara e microfone declaradas. O workflow
  `.github/workflows/android.yml` gera o **APK Debug** instalável em
  cada push para a main que toque no app (artefacto
  `moravoz-debug-apk`). Não há APK de release assinado nem publicação
  nas lojas nesta versão.

### Notificação push (FCM) — chamada com o app fechado/em segundo plano

A chamada chega por **push FCM** quando o app não está aberto (ver
`docs/architecture/push-notifications.md`): o app regista o token FCM
no backend (`POST /mobile/push-token`), e o `POST /guest/calls`
envia uma mensagem `data` ao morador-alvo a seguir ao toque por
Socket.IO. Com o app fechado ou em segundo plano, o handler em
segundo plano mostra a notificação de chamada estilo WhatsApp
(Notifee: nome do condomínio em destaque, unidade, ícone grande,
texto expandido, botões Recusar e Atender, alta prioridade, som em
repetição, vibração, full-screen intent). Tocar no corpo abre o app
na tela de chamada recebida; "Atender" abre o app e atende sozinho
assim que o socket ligar (auto-accept); "Recusar" recusa por
`POST /mobile/calls/:callId/decline` sem abrir o app. Com o app
aberto, o socket continua a ser o caminho do toque (dedupe por
`callId`).

O envio FCM está ativo em teste (service account configurada no
Render; ver o documento de push).

### Histórico de chamadas (`GET /mobile/calls/history`)

A aba **Histórico** do app mostra as chamadas terminadas do morador
(`backend/src/core/calls/call.service.ts`, `listCallHistory`;
`GET /mobile/calls/history`, guard JWT, `?limit=` por omissão 50,
máx. 100). Cada entrada traz o visitante, a unidade, a data/hora do
início do toque, a duração da conversa em segundos e o resultado:

- `outcome: 'answered'` — chamada atendida (`status: 'ended'`);
- `outcome: 'missed'` — ninguém atendeu e o toque expirou (60 s);
- `outcome: 'canceled'` — o visitante desligou antes do atendimento
  ou o morador recusou.

**Privacidade (regra do endpoint):** o morador vê SÓ as suas
chamadas — as dirigidas a ele (`call_sessions.target_user_id`) e as
que ele próprio atendeu (`answered_by_user_id`). As chamadas de
outros moradores nunca aparecem, mesmo no mesmo condomínio e
unidade. O RLS (`can_access_tenant`) limita tudo ao condomínio da
sessão; o token do dono é rejeitado (só sessão de tenant).

**Duração honesta:** `durationSeconds` é o tempo de conversa,
`ended_at - answered_at`, calculado no banco. Chamadas nunca
atendidas (perdidas ou canceladas) têm duração `null` — não há
duração a inventar. Chamadas ainda a tocar (`ringing`/`answered`)
não aparecem no histórico. Não há migração nova: tudo se calcula a
partir das colunas que já existem em `call_sessions` (0002 + 0006).

## Painel web (`apps/web`)

O painel **não recebe chamadas**. Mantém a sessão, as visitas
pendentes e um botão **"Abrir portão"** (origem `web_admin`, sem
chamada) para o síndico/porteiro testar no desktop. Os papéis sem
permissão veem a mensagem correspondente em vez do botão.

## Dados de teste (branch `moravoz-auth-ed25519-test`)

- `gate_device` `portao-principal-teste`
  (`8b271429-8431-4ada-85ff-f489861ce0ae`): ESP32/relé, estado
  `provisioning`, sem hardware — serve apenas para as chaves
  estrangeiras e para o registo de auditoria.
- `qr_call_point` `7f7ab102-29bc-488c-9471-e502ba58b34a`:
  `unit_direct`, unidade 101, `default_gate_device_id` = dispositivo
  de teste acima, estado `active`. O `public_token` está na base de
  dados (é o token público do QR; a versão atual da chamada parte do
  convite, não do QR).
- Conta de teste: `teste@moravoz.local`, papel `syndic`, condomínio
  `condominio-teste`, unidade 101.

## Limitações conhecidas (versão de teste)

1. **TURN como fallback (ainda sem relay ao vivo):** antes de criar
   a ligação, o app (`GET /calls/turn-credentials`, JWT) e a página
   de guest (`GET /guest/turn-credentials?token=…`, token do convite)
   buscam credenciais TURN efémeras e passam os iceServers devolvidos
   ao RTCPeerConnection (STUN primeiro, TURN a seguir). Se a busca
   falhar, a ligação usa só o STUN do Google — a chamada nunca morre
   por causa do TURN. O endpoint do backend existe; o relay ao vivo
   ainda depende da TURN key da Cloudflare configurada no backend
   (ver `docs/architecture/turn.md`) e de um teste com dois telefones
   em redes restritivas.
2. **Sem hardware de portão e sem broker MQTT:** `POST /gate/open`
   regista o comando com `device_offline`; nada abre fisicamente.
3. **Sem APNs (iOS):** o push FCM está feito para Android; o iOS
   precisa do certificado APNs no Firebase e do código iOS no app
   (ainda não feito — ver `docs/architecture/push-notifications.md`).
4. **Um só servidor:** o gateway guarda as salas em memória; com
   várias instâncias do backend seria preciso um adaptador (ex.: Redis).
5. **Sessão curta:** o JWT expira ao fim de 15 minutos; o app volta
   ao login (sem renovação automática nesta versão).
6. **APK Debug apenas:** o workflow gera APK Debug; release assinada
   e iOS (TestFlight) ficam para depois. O primeiro build do workflow
   ainda não foi validado de ponta a ponta (não há Android SDK neste
   ambiente) — ver o relatório da tarefa.
7. **Vídeo/áudio reais não testados por agente:** a sinalização e o
   portão foram testados por scripts contra as URLs públicas; a mídia
   real (câmara/microfone) só se testa com dois aparelhos — ver
   "Teste real" abaixo.

## Teste real da chamada (dois aparelhos, para o utilizador)

1. No **celular Android**: instale o APK Debug (`moravoz-debug-apk`
   do workflow) e abra o app; entre com a conta de teste e deixe o
   app aberto na tela principal ("Aguardando chamadas").
2. No **computador ou noutro celular**: abra a página guest com um
   convite válido, escreva o nome do visitante e envie o pedido;
   toque em **"Chamar o morador"** e autorize câmara/microfone.
3. No **app do morador**: a tela "Chamada a tocar" aparece com o
   nome do visitante e a unidade; toque em **Atender** e autorize
   câmara/microfone.
4. Verifique o **vídeo e o áudio nos dois lados** (fale e veja se o
   outro lado ouve/vê).
5. No app, toque em **"Abrir portão"**: a resposta deve dizer que
   não há dispositivo ligado (é o comportamento correto em teste).
6. Toque em **Desligar** nos dois lados e confirme que a chamada
   termina.

## Passo 5 — chamada para a unidade (toca em todos os moradores)

Desde o passo 5, o visitante **não escolhe morador nem vê nomes**:
escolhe a unidade (só no QR do condomínio), confirma, e a chamada
toca em **todos os moradores da unidade que podem atender** —
vínculo ativo na unidade com papel `resident_owner` ou `resident`
e utilizador ativo (`RING_CANDIDATE_ROLES` em
`backend/src/core/guest/guest.service.ts`). Dependentes não tocam
(não abrem o portão); síndico, porteiro e administrador também não.
Unidade sem nenhum morador disponível: a página guest mostra
"Não há moradores disponíveis nesta unidade no momento"
(`GET /guest/invitations/:token/availability?unitId=`, só o
booleano) e `POST /guest/calls` responde 409 com a mesma mensagem
— nunca toca para ninguém. Os endpoints que listavam moradores ao
visitante foram removidos.

Decisões técnicas:

- **Sem migration.** A chamada para a unidade já existia no modelo
  (`target_user_id` nulo, migration 0006): uma `call_sessions` por
  chamada, `target_unit_id` preenchido, `answered_by_user_id` regista
  quem atendeu. O histórico do morador marca `rangUnit: true`
  quando a chamada tocou na unidade toda.
- **Quem atende primeiro ganha, atomicamente.** O atendimento é o
  UPDATE condicional a `status = 'ringing'` de sempre: dois
  moradores a tocar em Atender ao mesmo tempo, exatamente um ganha
  e o outro recebe ack `{ok: false, code: 'already-answered'}` — a
  reivindicação acontece no banco, antes de qualquer negociação de
  mídia. Só quem estava a tocar pode atender (403 para dependente,
  outra unidade ou gestão); a sinalização do morador exige ser o
  `answered_by_user_id`, por isso quem perdeu nunca entra na sala
  WebRTC.
- **Os outros param de tocar.** Ao atender, cancelar ou expirar, o
  gateway emite `incoming-call-resolved` só para as salas dos
  candidatos (`user:<tenantId>:<userId>` — o toque também só vai
  para essas salas, nunca para o condomínio todo) e envia o push
  FCM `incoming-call-canceled` (`{type, callId, status}`) para
  apagar a notificação de quem estava com o app fechado, sem
  enviar a quem atendeu.
- **Recusar não cancela para os outros.** Com vários a tocar,
  recusar só pára o toque de quem recusou; a chamada termina
  recusada quando todos recusaram (recusas registadas em memória
  no `CallService`, como os temporizadores de toque — um reinício
  perde-as e a chamada expira pelo timeout). Com um só morador,
  recusar termina logo, como antes. Recusar depois de outro
  atender é idempotente e nunca derruba a conversa.
- **Push compatível com apps antigos.** O payload da chamada
  recebida não mudou (`targetUserId` vazio = chamada para a
  unidade): um app antigo continua a tocar pelo push e a atender
  normalmente. O que muda para ele: com o app aberto já não recebe
  o toque por socket (não entra na sala de utilizador) e ignora o
  push de cancelamento (tipo desconhecido) — a notificação fica até
  interagir, e atender/recusar nessa altura já responde "já foi
  atendida"/idempotente.
- **Chamada dirigida legada.** Páginas guest antigas ainda podem
  enviar `residentUserId` e a chamada continua dirigida a esse
  morador, com as regras de antes.
- **Pedido de visita.** Inalterado: um pedido `pending` por
  tentativa de chamada, ao nível da unidade, nome genérico
  "Visitante", para o painel do síndico/porteiro. A notificação
  guardada da chamada é registada para cada morador que tocou.

## Foto do visitante (migration 0023)

Quando a chamada é **atendida**, a página do visitante captura um
fotograma da própria câmara e guarda-o no registo da chamada
(`call_sessions.visitor_photo_data_url` +
`visitor_photo_captured_at`), para os moradores reconhecerem quem
esteve no portão. É a foto prevista na especificação original
("foto do visitante guardada automaticamente durante a chamada,
ligada ao registo, LGPD").

- **Captura local, sem atrasar a chamada.** No evento
  `call-answered`, a página guest desenha o stream local num
  canvas (largura máx. 480 px, JPEG qualidade 0,72 — dezenas de
  KB), em paralelo com o arranque do WebRTC. Sem câmara, câmara
  recusada ou só áudio: não há foto e a chamada segue igual.
  Qualquer falha de captura ou de upload é ignorada em silêncio —
  a foto nunca pode estragar uma chamada. A câmara do morador
  continua a começar desligada; isto é só a câmara do visitante.
  A casa de temporada (senha no portão, sem chamada) não captura
  foto.
- **Upload ligado à chamada.** `POST /guest/calls/:callId/photo`
  com `{ guestSessionToken, photoDataUrl }` (rate-limited como as
  outras ações guest). O servidor só aceita JPEG embutido
  (`data:image/jpeg;base64,…`, máx. 200 000 caracteres, bytes
  começados por `FF D8`) e só grava se o token for o daquela
  chamada **e** a chamada tiver sido atendida
  (`answered_at IS NOT NULL`). Só a primeira foto fica: reenviar é
  idempotente e nunca substitui. Token/chamada que não batem
  respondem 404 genérico; chamada nunca atendida responde 200 sem
  guardar nada. O trigger `validate_call_session_write` impõe as
  mesmas regras no banco (foto só de `NULL` para valor, uma vez,
  em chamada atendida; imutável depois).
- **Quem vê.** A foto viaja embutida nos payloads autenticados —
  não há URL público nem adivinhável. Vê-a: o morador no histórico
  do app (`GET /mobile/calls/history`, miniatura + tocar para
  ampliar; só as chamadas dirigidas a ele ou atendidas por ele);
  o administrador/síndico/técnico do imóvel em "Chamadas recentes"
  do painel de gestão (`GET /tenant/calls`, tenant sempre da
  sessão); e o proprietário no detalhe do imóvel
  (`GET /admin/organizations/:id/calls`). Chamadas recentes são as
  terminadas, mais recentes primeiro, com unidade, resultado, quem
  atendeu e duração.
- **LGPD/transparência.** O ecrã de confirmação do visitante avisa:
  "Durante a chamada, uma foto sua pode ser registada e guardada
  no histórico do imóvel, para segurança dos moradores."
  **Retenção:** a foto vive com o registo da chamada, sem expiração
  automática nesta fase (o histórico de chamadas também não
  expira); uma política de retenção/apagamento fica para quando o
  produto a definir.
