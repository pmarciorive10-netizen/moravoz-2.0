# Notificações push (FCM) das chamadas recebidas

> Estado: implementado em 2026-12-04 (Android). **O envio ainda não
> funciona em teste nem em produção: falta a service account do
> Firebase no backend** (ver "O que falta" abaixo). Sem ela, o envio é
> fail-safe e as chamadas continuam só por Socket.IO.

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
     chamada com o Notifee — canal `moravoz-incoming-calls` (alta
     prioridade), som do sistema em repetição (`loopSound`), vibração,
     visível no ecrã bloqueado e **full-screen intent** (permissão
     `USE_FULL_SCREEN_INTENT` no `AndroidManifest.xml`). Tocar na
     notificação lança o app; o App lê a chamada em
     `getInitialPushCall()` e mostra-a quando o socket de sinalização
     ligar (o toque por socket já passou quando o app estava fechado).
   - A notificação é cancelada quando a chamada resolve, é recusada
     ou termina; o toque da tela (ringtone existente) começa quando a
     tela de chamada recebida aparece.
4. **Mensagem FCM (`data`, só strings):** `type: 'incoming-call'`,
   `callId`, `roomId`, `visitorName`, `unitCode`, `organizationName`,
   `targetUserId` (vazio = chamada para a unidade), `createdAt`.

## Ficheiros

- Mobile: `apps/mobile/android/app/google-services.json` (projeto
  `moravoz-app`, cliente `com.moravoz` — configuração do cliente,
  pode ir ao repo), `apps/mobile/src/services/push-notifications.ts`,
  `apps/mobile/src/services/push-background.ts`, `index.js` (registo
  do handler), `apps/mobile/src/app/App.tsx` (registo do token,
  subscrição, chamada pendente do push), `apps/mobile/src/services/api.ts`
  (`registerPushToken`/`unregisterPushToken`), `android/build.gradle`
  (classpath `google-services:4.4.3`), `android/app/build.gradle`
  (plugin `com.google.gms.google-services`), `AndroidManifest.xml`
  (`USE_FULL_SCREEN_INTENT`).
  Dependências: `@react-native-firebase/app@22.4.0`,
  `@react-native-firebase/messaging@22.4.0`,
  `@notifee/react-native@9.1.8` (compatíveis com RN 0.78.2 / React 19;
  o Firebase Android BoM é o 33.16.0, minSdk 21 — o app usa minSdk 24).
- Backend: `backend/src/core/push/` (`push.module.ts`,
  `push.controller.ts`, `push.service.ts`,
  `firebase-messaging.service.ts`, `push-token.ts`),
  `backend/src/core/calls/` (o `POST /guest/calls` dispara o push;
  `CallCreated` ganhou `targetUnitId`), `backend/src/config/`
  (env vars opcionais `FIREBASE_SERVICE_ACCOUNT_JSON` /
  `FIREBASE_SERVICE_ACCOUNT_PATH`).
- Base de dados: `infrastructure/postgres/migrations/0007_push_tokens.sql`
  (tabela `moravoz_core.push_tokens`: `tenant_id`, `user_id`, `token`
  único, `platform`, RLS por `can_access_tenant`; o serviço vincula
  sempre `user_id` ao utilizador da sessão). Script de aplicação na
  branch de testes: `~/workspace/moravoz-auth-test/apply-migration-0007.mjs`
  (**não aplicado ainda** — ver "O que falta").
- Testes: `backend/test/push-notifications.test.mjs` (13 testes).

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

1. **Service account do Firebase (do Marcio).** No Firebase Console:
   Project settings > Service accounts > Generate new private key
   (projeto `moravoz-app`). Enviar o JSON gerado (ficheiro, nunca por
   chat em texto) para o Iki colocar como env var no Render — ver o
   ponto 3. Sem isto, o envio fica desligado e o backend regista o
   aviso `FCM não configurado` no arranque (a chamada continua por
   Socket.IO).
2. **Aplicar a migration 0007 na branch de testes** (depois do
   deploy): `node apply-migration-0007.mjs` com o `DATABASE_URL` da
   branch de testes (o script recusa qualquer outro host). Sem a
   tabela, o registo do token responde 500.
3. **Configurar o Render (`moravoz-backend`).** Env var
   `FIREBASE_SERVICE_ACCOUNT_JSON` com o conteúdo do JSON da service
   account (uma só linha), ou `FIREBASE_SERVICE_ACCOUNT_PATH` com o
   caminho de um ficheiro no disco. Depois disto, o redeploy ativa o
   envio (o log mostra `FCM configurado`).
4. **Testar com dois aparelhos (APK novo):** morador com o app
   fechado recebe a notificação de chamada, toca nela, abre a tela de
   chamada recebida e atende; morador com o app aberto continua a
   receber o toque pelo socket (sem notificação duplicada).
5. **iOS (depois):** APNs no Firebase + código iOS no app. O backend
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
- Um morador com vários condomínios regista o token no condomínio da
  sessão atual; o envio usa o condomínio da chamada.
