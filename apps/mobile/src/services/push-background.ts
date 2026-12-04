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
  NOTIFICATION_ACTION_DECLINE,
  declineCallFromNotification,
  displayIncomingCallNotification,
  parseIncomingCallMessage,
  parseNotifeeCallData,
} from './push-notifications';

/** Regista o handler de mensagens FCM em segundo plano (uma só vez). */
export function registerPushBackgroundHandler(): void {
  messaging().setBackgroundMessageHandler(async (remoteMessage) => {
    const call = parseIncomingCallMessage(remoteMessage.data);
    if (call) {
      await displayIncomingCallNotification(call);
    }
  });
  // Ações da notificação com o app fechado/em segundo plano: só a
  // recusa chega aqui (o "Atender" abre o app e o App trata dele).
  notifee.onBackgroundEvent(async ({ type, detail }) => {
    if (type !== EventType.ACTION_PRESS) {
      return;
    }
    if (detail.pressAction?.id !== NOTIFICATION_ACTION_DECLINE) {
      return;
    }
    const call = parseNotifeeCallData(detail.notification?.data);
    if (call) {
      await declineCallFromNotification(call);
    }
  });
}
