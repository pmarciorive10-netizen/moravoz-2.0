// ===========================================================================
// MoraVoz 2.0 — Handler de mensagens FCM em segundo plano (apps/mobile)
// ===========================================================================
// Registado em `index.js`, fora de qualquer componente: o
// `setBackgroundMessageHandler` do Firebase tem de ser registado no
// arranque do app (não dentro do React), para correr quando o app está
// em segundo plano ou fechado.
//
// Quando chega uma mensagem `data` de chamada recebida com o app
// fechado/em segundo plano, mostra a notificação de chamada com o
// Notifee (som em repetição, vibração, full-screen intent) — ver
// `push-notifications.ts`. O handler corre num contexto headless: não
// toca no estado do React nem no socket; tocar na notificação lança o
// app e o App lê a chamada em `getInitialPushCall()`.
//
// O botão "Recusar" da notificação também chega aqui (evento
// ACTION_PRESS do Notifee, sem abrir o app): recusa a chamada por
// REST (`POST /mobile/calls/:callId/decline`, com o JWT guardado) e
// apaga a notificação — ver `declineCallFromNotification`.
// ===========================================================================

import messaging from '@react-native-firebase/messaging';
import notifee, { EventType } from '@notifee/react-native';
import {
  NOTIFICATION_ACTION_ANSWER,
  NOTIFICATION_ACTION_DECLINE,
  cancelIncomingCallNotification,
  declineCallFromNotification,
  displayIncomingCallNotification,
  parseCallResolvedMessage,
  parseIncomingCallMessage,
  parseNotifeeCallData,
  storePendingAutoAccept,
} from './push-notifications';

/** Regista o handler de mensagens FCM em segundo plano (uma só vez). */
export function registerPushBackgroundHandler(): void {
  messaging().setBackgroundMessageHandler(async (remoteMessage) => {
    // Chamada resolvida noutro morador (passo 5): apagar a
    // notificação que estava a tocar neste aparelho.
    const cancellation = parseCallResolvedMessage(remoteMessage.data);
    if (cancellation) {
      await cancelIncomingCallNotification(cancellation.callId);
      return;
    }
    const call = parseIncomingCallMessage(remoteMessage.data);
    if (call) {
      await displayIncomingCallNotification(call);
    }
  });
  // Ações da notificação com o app fechado/em segundo plano. A
  // recusa chega aqui e recusa por REST sem abrir o app. O
  // "Atender" também chega aqui quando o app está em segundo plano
  // (não fechado): o evento NÃO vai para o `onForegroundEvent` nem
  // fica como notificação inicial, por isso a correção anterior
  // (ler `getInitialPushCall` ao voltar ao primeiro plano) não o
  // via — o app abria na tela da chamada e o morador tinha de tocar
  // em Atender outra vez. Este handler corre num contexto headless
  // (sem estado do React nem socket), por isso não pode atender
  // aqui: guarda a intenção (`storePendingAutoAccept`) e o App lê-a
  // ao voltar ao primeiro plano e atende sozinho. O `launchActivity`
  // do botão continua a abrir o app.
  notifee.onBackgroundEvent(async ({ type, detail }) => {
    if (type !== EventType.ACTION_PRESS) {
      return;
    }
    const call = parseNotifeeCallData(detail.notification?.data);
    if (!call) {
      return;
    }
    if (detail.pressAction?.id === NOTIFICATION_ACTION_DECLINE) {
      await declineCallFromNotification(call);
    } else if (detail.pressAction?.id === NOTIFICATION_ACTION_ANSWER) {
      await storePendingAutoAccept(call);
    }
  });
}
