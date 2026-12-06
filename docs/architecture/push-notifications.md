# Notificações push (FCM) das chamadas recebidas

> Estado: implementado em 2026-12-04 (Android) e **a funcionar em
> teste**: service account do Firebase configurada no Render
> (`moravoz-backend`, env var `FIREBASE_SERVICE_ACCOUNT_JSON`) e
> migration 0007 aplicada na branch de testes. Confirmado pelo
> Marcio em teste real em 2026-12-04 20:20 -03: com o app fechado, a
> notificação chegou ("Chamada do portão — Visitante quer entrar na
> uni…") e tocar nela abriu a tela de chamada recebida. A
> notificação tem agora o estilo WhatsApp (nome do condomínio,
> unidade, botões Atender/Recusar) — ver "Receção (app)" abaixo.

## O problema

Com o app fechado ou em segundo plano, a chamada chegava só pelo
Socket.IO — e o socket morre com o app. O morador ouvia o toque
(quando o sistema mantinha o app em segundo plano) mas não via
notificação nenhuma nem abria a tela da chamada.

## Fluxo

1. **Registo do token (app).** Depois do login e no arranque com
   sessão guardada, o app pede a permissão de notificações, obtém o
   token FCM (`@react-native-firebase/messaging`) e regista-o no
   backend em `POST /mobile/push-token` (`{token, platform}`),
   autenticado com o JWT. Quando o Firebase renova o token,
   `onTokenRefresh` volta a registá-lo. No logout, o app apaga o
   token em `DELETE /mobile/push-token` (sem corpo = todos os tokens
   do utilizador; com `{token}` = só esse aparelho).
2. **Envio (backend).** O `POST /guest/calls`, a seguir a criar a
   chamada e a anunciar o toque por Socket.IO, dispara
   `PushService.sendIncomingCall` (sem esperar pela resposta): lê os
   tokens do morador-alvo em `moravoz_core.push_tokens` (ou, numa
   chamada sem alvo, os tokens dos utilizadores com vínculo ativo na
   unidade) e envia uma mensagem FCM **só com `data`** (sem
   `notification`), prioridade alta, TTL 60 s (igual ao tempo de
   toque). Os tokens que o Firebase diz que já não existem são
   apagados.
3. **Receção (app).**
   - App aberto: `messaging().onMessage` entrega a mensagem ao App,
     que mostra a tela de chamada recebida (dedupe por `callId` com o
     toque do socket, que continua a ser o caminho principal).
   - App em segundo plano/fechado: `setBackgroundMessageHandler`
     (registado em `index.js`, fora do React) mostra a notificação de
     chamada com o Notifee, **estilo WhatsApp**: título com o nome do
     condomínio, corpo com a unidade ("Chamada do portão — Visitante
     quer entrar na unidade 101."), ícone grande do MoraVoz, texto
     expandido (BigText), botões **Recusar** e **Atender** na própria
     notificação — canal `moravoz-incoming-calls` (alta prioridade),
     som do sistema em repetição (`loopSound`), vibração, visível no
     ecrã bloqueado e **full-screen intent** (permissão
     `USE_FULL_SCREEN_INTENT` no `AndroidManifest.xml`). Se o ícone
     grande falhar num aparelho, a notificação é mostrada de novo sem
     ele (a notificação nunca se perde por causa do ícone).
   - Tocar no corpo da notificação lança o app; o App lê a chamada
     em `getInitialPushCall()` e mostra-a logo — mesmo antes do
     socket ligar. A subscrição dos eventos do push e esta leitura
     acontecem no arranque, antes de qualquer trabalho de sessão ou
     de rede: antes, só aconteciam depois de `refreshStoredSession()`
     (um pedido sem timeout ao backend gratuito, que dorme e demora
     ~60 s a acordar), e um toque na notificação nesse intervalo
     perdia-se — o app abria na tela inicial e só um segundo toque
     abria a tela da chamada. A tela também se mostra durante o
     carregamento (`loading`); tocar em Atender antes do socket
     ligar põe o atendimento em fila até à ligação.
   - **Permissão de ecrã inteiro (Android 14+):** sem ela, a
     notificação não abre o app em ecrã inteiro com o aparelho
     bloqueado e é mostrada contraída na cortina, sem os botões
     Atender/Recusar visíveis. O app deteta-a em nativo (ver
     `services/full-screen-intent.ts` e `CallKeepAliveModule.kt`) e
     mostra um aviso na tela inicial com o caminho para as
     Definições — o Notifee 9.1.8 não expõe este estado.
   - **"Atender" na notificação:** lança o app com `autoAccept`
     (`pressAction.id === 'answer-call'` no `getInitialNotification`
     ou no evento `ACTION_PRESS` em primeiro plano); o App mostra a
     tela de chamada recebida e atende sozinho assim que o socket
     ligar — o morador não precisa de tocar em Atender outra vez.
     O atendimento em si continua pelo socket (`call-accept`); o
     auto-accept só dispara o fluxo normal de atendimento.
   - **"Recusar" na notificação:** recusa **sem abrir o app**. A
     ação não tem `launchActivity`, por isso o evento `ACTION_PRESS`
     chega ao handler em segundo plano do Notifee (app fechado) ou ao
     evento de primeiro plano (app aberto em segundo plano), que
     chama `POST /mobile/calls/:callId/decline` com o JWT guardado
     no aparelho — o mesmo caminho do `call-decline` do gateway
     (encerra no banco, avisa o visitante com `call-ended` e os
     moradores com `incoming-call-resolved`). A notificação local é
     sempre apagada, mesmo que a recusa falhe.
   - A notificação é cancelada quando a chamada resolve, é recusada
     ou termina; o toque da tela (ringtone existente) começa quando a
     tela de chamada recebida aparece.
4. **Mensagem FCM (`data`, só strings):** `type: 'incoming-call'`,
   `callId`, `roomId`, `visitorName`, `unitCode`, `organizationName`,
   `targetUserId` (vazio = chamada para a unidade), `createdAt`.

## Notificações guardadas (lista "Notificações" do app)

> Estado: implementado em 2026-12-05 (backend; app em curso). O
> push continua a ser o caminho que acorda o app fechado; a lista
> guardada é o que o morador vê depois de o toque passar.

O push FCM é efémero: se o morador não viu a notificação do
sistema, a chamada recebida perdia-se. Por isso o backend regista
**uma linha por morador que recebeu o toque** em
`moravoz_core.mobile_notifications` (migration 0015) e o app lê-a
em `GET /mobile/notifications`.

- **Registo.** No mesmo fluxo do push
  (`PushService.sendIncomingCall`, a seguir a `POST /guest/calls`),
  antes de ler os tokens FCM: a chamada dirigida regista só o
  morador-alvo; a chamada para a unidade regista cada membro ativo
  da unidade. O registo **não depende de haver token FCM** — o
  morador sem aparelho registado também vê a chamada na lista — e é
  fail-safe como o push: uma falha aqui nunca impede o envio nem a
  chamada. O índice único `(tenant_id, call_id, user_id)` impõe
  uma linha por (chamada, morador): um segundo envio do push da
  mesma chamada não duplica (`ON CONFLICT DO NOTHING`).
- **Resultado derivado em leitura.** O `outcome` não é guardado:
  deriva-se do `status` de `call_sessions` no JOIN da lista
  (`ringing` -> `ringing`, `answered`/`ended` -> `answered`,
  `missed` -> `missed`, `canceled` -> `canceled`). Assim uma
  chamada ainda a tocar aparece como `ringing` e passa ao resultado
  final quando resolve, sem escrita dupla. A notificação morre com
  a chamada (FK `ON DELETE CASCADE`).
- **Endpoints (autenticados, guard JWT):**
  - `GET /mobile/notifications?limit=` (por omissão 50, máx. 100;
    outro valor é 400) devolve
    `{notifications: [{id, callId, visitorName, unitCode, organizationName, outcome, deliveredAt, readAt}], unreadCount}` —
    mais recentes primeiro.
  - `POST /mobile/notifications/:id/read` devolve `{read: true}`;
    idempotente (marcar duas vezes devolve sempre `{read: true}`);
    404 quando a notificação não existe no condomínio do morador
    ou não é dele.
  - `POST /mobile/notifications/read-all` devolve `{read: <count>}`
    com quantas estavam por ler.
- **Privacidade.** Um morador vê SÓ as suas notificações
  (`user_id` = utilizador da sessão validada no banco): as de
  outros moradores nunca aparecem, mesmo no mesmo condomínio e
  unidade. O token do dono (sessão sem tenant) é rejeitado, como no
  histórico de chamadas. O RLS da tabela (`can_access_tenant`) é a
  cerca do condomínio; o filtro por utilizador é a cerca do
  morador. Privilégios mínimos: `moravoz_app` só lê e marca como
  lida (SELECT, UPDATE); `moravoz_global_admin` só insere (INSERT);
  ninguém apaga notificações avulsas.

## Ficheiros

- Mobile: `apps/mobile/android/app/google-services.json` (projeto
  `moravoz-app`, cliente `com.moravoz` — configuração do cliente,
  pode ir ao repo), `apps/mobile/src/services/push-notifications.ts`
  (notificação estilo WhatsApp, ações Atender/Recusar, auto-accept,
  `declineCallFromNotification`),
  `apps/mobile/src/services/push-background.ts` (handler FCM +
  evento de segundo plano da recusa), `index.js` (registo do
  handler), `apps/mobile/src/app/App.tsx` (registo do token,
  subscrição, chamada pendente do push, auto-accept),
  `apps/mobile/src/services/api.ts`
  (`registerPushToken`/`unregisterPushToken`/`declineCall`),
  `apps/mobile/src/features/calls/IncomingCallScreen.tsx` (tela de
  chamada estilo WhatsApp) e `apps/mobile/src/app/styles.ts`,
  `android/build.gradle` (classpath `google-services:4.4.3`),
  `android/app/build.gradle` (plugin `com.google.gms.google-services`),
  `AndroidManifest.xml` (`USE_FULL_SCREEN_INTENT`).
  Dependências: `@react-native-firebase/app@22.4.0`,
  `@react-native-firebase/messaging@22.4.0`,
  `@notifee/react-native@9.1.8` (compatíveis com RN 0.78.2 / React 19;
  o Firebase Android BoM é o 33.16.0, minSdk 21 — o app usa minSdk 24).
- Backend: `backend/src/core/push/` (`push.module.ts`,
  `push.controller.ts`, `push.service.ts`,
  `firebase-messaging.service.ts`, `push-token.ts`),
  `backend/src/core/calls/` (o `POST /guest/calls` dispara o push;
  `CallCreated` ganhou `targetUnitId`; `calls.gateway.ts` expõe
  `declineCallAsResident`, partilhado pelo socket e pelo REST;
  `mobile-calls.controller.ts` com
  `POST /mobile/calls/:callId/decline`), `backend/src/config/`
  (env vars opcionais `FIREBASE_SERVICE_ACCOUNT_JSON` /
  `FIREBASE_SERVICE_ACCOUNT_PATH`).
- Notificações guardadas: `backend/src/core/notifications/`
  (`notifications.module.ts`, `notifications.controller.ts`,
  `notifications.service.ts` — os três endpoints acima, registado
  em `backend/src/core/core.module.ts`), o registo em
  `PushService.sendIncomingCall`/`recordIncomingCall`
  (`backend/src/core/push/push.service.ts`).
- Base de dados: `infrastructure/postgres/migrations/0007_push_tokens.sql`
  (tabela `moravoz_core.push_tokens`: `tenant_id`, `user_id`, `token`
  único, `platform`, RLS por `can_access_tenant`; o serviço vincula
  sempre `user_id` ao utilizador da sessão). Script de aplicação na
  branch de testes: `~/workspace/moravoz-auth-test/apply-migration-0007.mjs`
  (**aplicada em 2026-12-04**).
- Base de dados (notificações guardadas):
  `infrastructure/postgres/migrations/0015_mobile_notifications.sql`
  (tabela `moravoz_core.mobile_notifications`: `tenant_id`,
  `user_id`, `call_id` com FK composta para `call_sessions`
  `ON DELETE CASCADE`, `visitor_name`, `unit_code`,
  `organization_name`, `delivered_at`, `read_at`; índice único por
  (chamada, morador); RLS por `can_access_tenant`; `moravoz_app`
  com SELECT + UPDATE, `moravoz_global_admin` só com INSERT).
  Scripts de aplicação:
  `~/workspace/moravoz-auth-test/apply-migration-0015.mjs` (testes)
  e `~/workspace/moravoz-auth-test/apply-migration-0015-prod.mjs`
  (produção) — **aplicada nas duas em 2026-12-05**.
- Testes: `backend/test/push-notifications.test.mjs` (13 testes),
  `backend/test/mobile-call-decline.test.mjs` (5 testes: controlador
  REST + método do gateway), `backend/test/notifications.test.mjs`
  (16 testes: serviço + controlador das notificações guardadas e
  registo no `PushService`).

## Segurança

- O token FCM é um segredo de entrega: nunca sai em respostas nem em
  logs; o endpoint só devolve `{registered: true}` / `{removed: ...}`.
- O registo vincula sempre `user_id` ao utilizador da sessão validada
  no banco; um token que muda de conta muda de dono no upsert
  (`ON CONFLICT (token) DO UPDATE`).
- A service account do Firebase (chave privada de servidor) **nunca**
  vai para o repo nem para o chat: vai só como env var no Render.
- O `google-services.json` é configuração do cliente (chave de API
  pública do projeto Firebase) e **não** serve para enviar pushes.

## O que falta

1. **Testar com dois aparelhos (APK novo):** morador com o app
   fechado recebe a notificação estilo WhatsApp (condomínio,
   unidade, botões Atender/Recusar); "Atender" abre o app e atende
   sozinho; "Recusar" recusa sem abrir o app (o visitante vê "O
   morador recusou a chamada."); tocar no corpo abre a tela de
   chamada recebida; morador com o app aberto continua a receber o
   toque pelo socket (sem notificação duplicada). Visitante vê a
   tela de espera dedicada (avatar, nome, condomínio/unidade,
   temporizador, Cancelar) e o vídeo ao atender.
2. **iOS (depois):** APNs no Firebase + código iOS no app. O backend
   e a tabela já aceitam `platform: 'ios'`.

## Limitações conhecidas

- Mensagens `data` em aparelhos com otimização agressiva de bateria
  (alguns Android chineses) podem atrasar ou não chegar com o app
  fechado — o toque por socket continua a ser o caminho com o app
  aberto, e o toque expira aos 60 s (`missed`).
- O full-screen intent no Android 14+ precisa que o utilizador
  conceda a permissão nas definições (o sistema pede-a na primeira
  notificação de chamada); sem ela, a notificação aparece na barra,
  sem ecrã inteiro.
- A recusa a partir da notificação usa o JWT guardado no aparelho,
  que expira ao fim de 15 min: com a sessão expirada, a recusa
  responde 401 e a chamada expira sozinha ao fim dos 60 s de toque
  (`missed`) — a notificação local é sempre apagada. O mesmo limite
  vale para o atendimento por socket com o app fechado há muito
  tempo (o app volta ao login).
- Os botões da notificação são os botões de ação normais do Android
  (sem as cores vermelho/verde do WhatsApp — o sistema desenha-os no
  seu estilo); as cores verde/vermelho estão na tela de chamada
  recebida do app.
- Um morador com vários condomínios regista o token no condomínio da
  sessão atual; o envio usa o condomínio da chamada.
