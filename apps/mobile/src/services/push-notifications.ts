// ===========================================================================
// MoraVoz 2.0 — Notificações push (FCM) das chamadas recebidas (apps/mobile)
// ===========================================================================
// O problema que isto resolve: com o app fechado ou em segundo plano,
// a chamada chegava só pelo Socket.IO — e o socket morre com o app —
// por isso o morador ouvia o toque (quando o sistema mantinha o app)
// mas não via notificação nenhuma nem abria a tela da chamada.
//
// O caminho novo (ver docs/architecture/push-notifications.md):
//   1. O app regista o token FCM do aparelho no backend
//      (`POST /mobile/push-token`, autenticado) e volta a registá-lo
//      quando o Firebase o renova (`onTokenRefresh`).
//   2. Quando o visitante cria uma chamada, o backend envia uma
//      mensagem FCM só com `data` ao morador-alvo (além do toque por
//      Socket.IO, que continua a ser o caminho com o app aberto).
//   3. App em segundo plano/fechado: `setBackgroundMessageHandler`
//      (registado em `index.js`, ver push-background.ts) mostra a
//      notificação de chamada com o Notifee — alta prioridade, som em
//      repetição, vibração e full-screen intent — e tocar nela abre o
//      app na tela de chamada recebida.
//   4. App aberto: `onMessage` entrega a mensagem ao App (que a
//      ignora se o socket já mostrou o mesmo toque — dedupe por
//      `callId`), e o socket continua a mandar como antes.
//
// As funções nunca lançam: o push é um complemento — se falhar, a
// chamada continua por Socket.IO (com o app aberto) ou fica só sem
// notificação (com o app fechado).
// ===========================================================================

import { Platform } from 'react-native';
import messaging, {
  type FirebaseMessagingTypes,
} from '@react-native-firebase/messaging';
import notifee, {
  AndroidImportance,
  AndroidVisibility,
  EventType,
  type Notification,
} from '@notifee/react-native';
import { registerPushToken, unregisterPushToken } from './api';
import type { IncomingCallEvent } from './calls';

/** Canal Android da notificação de chamada recebida. */
export const PUSH_CALL_CHANNEL_ID = 'moravoz-incoming-calls';

/** Tipo da mensagem FCM de chamada recebida (ver o backend). */
export const INCOMING_CALL_MESSAGE_TYPE = 'incoming-call';

/** Ouvinte de chamadas recebidas vindas do push. */
export type PushIncomingCallListener = (call: IncomingCallEvent) => void;

let tokenRefreshUnsubscribe: (() => void) | null = null;
let foregroundUnsubscribe: (() => void) | null = null;
let currentJwt: string | null = null;
let currentPushToken: string | null = null;

/**
 * Converte o `data` de uma mensagem FCM numa chamada recebida, ou
 * `null` quando não é uma mensagem de chamada (outro `type`, campos
 * em falta ou com tipo errado). Os valores do `data` chegam como
 * strings; `targetUserId` vazio significa chamada para a unidade.
 */
export function parseIncomingCallMessage(
  data: FirebaseMessagingTypes.RemoteMessage['data'],
): IncomingCallEvent | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (record['type'] !== INCOMING_CALL_MESSAGE_TYPE) {
    return null;
  }
  const callId = record['callId'];
  const roomId = record['roomId'];
  const visitorName = record['visitorName'];
  const unitCode = record['unitCode'];
  const organizationName = record['organizationName'];
  const targetUserId = record['targetUserId'];
  const createdAt = record['createdAt'];
  if (
    typeof callId !== 'string' ||
    !callId ||
    typeof roomId !== 'string' ||
    !roomId ||
    typeof visitorName !== 'string' ||
    !visitorName ||
    typeof unitCode !== 'string' ||
    !unitCode ||
    typeof organizationName !== 'string' ||
    !organizationName ||
    typeof createdAt !== 'string' ||
    !createdAt ||
    (typeof targetUserId !== 'string' && targetUserId !== undefined)
  ) {
    return null;
  }
  return {
    callId,
    roomId,
    visitorName,
    unitCode,
    organizationName,
    targetUserId:
      typeof targetUserId === 'string' && targetUserId.length > 0
        ? targetUserId
        : null,
    createdAt,
  };
}

/** Converte o `data` de uma notificação Notifee numa chamada recebida. */
export function parseNotifeeCallData(
  data: Notification['data'],
): IncomingCallEvent | null {
  if (!data) {
    return null;
  }
  const record: Record<string, unknown> = { ...data };
  return parseIncomingCallMessage(
    record as FirebaseMessagingTypes.RemoteMessage['data'],
  );
}

/** Cria (se ainda não existir) o canal Android das chamadas. */
export async function ensurePushCallChannel(): Promise<void> {
  if (Platform.OS !== 'android') {
    return;
  }
  try {
    await notifee.createChannel({
      id: PUSH_CALL_CHANNEL_ID,
      name: 'Chamadas MoraVoz',
      description: 'Toque das chamadas de visitantes no portão.',
      importance: AndroidImportance.HIGH,
      sound: 'default',
      vibration: true,
      vibrationPattern: [300, 500, 300, 500],
      lights: true,
    });
  } catch {
    // Sem canal, a notificação usa o canal por omissão.
  }
}

/**
 * Mostra a notificação de chamada recebida (Notifee): alta
 * prioridade, som do sistema em repetição + vibração, visível no
 * ecrã bloqueado e com full-screen intent — tocar nela (ou o
 * full-screen) abre o app na tela de chamada recebida. O id da
 * notificação é o `callId`, por isso um segundo push da mesma chamada
 * substitui o primeiro em vez de duplicar. Nunca lança.
 */
export async function displayIncomingCallNotification(
  call: IncomingCallEvent,
): Promise<void> {
  if (Platform.OS !== 'android') {
    return;
  }
  try {
    await ensurePushCallChannel();
    await notifee.displayNotification({
      id: call.callId,
      title: 'Chamada do portão',
      body: `${call.visitorName} quer entrar na unidade ${call.unitCode} (${call.organizationName}).`,
      data: {
        type: INCOMING_CALL_MESSAGE_TYPE,
        callId: call.callId,
        roomId: call.roomId,
        visitorName: call.visitorName,
        unitCode: call.unitCode,
        organizationName: call.organizationName,
        targetUserId: call.targetUserId ?? '',
        createdAt: call.createdAt,
      },
      android: {
        channelId: PUSH_CALL_CHANNEL_ID,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        // Tocar na notificação abre o app (atividade por omissão).
        pressAction: { id: 'default' },
        // Ecrã inteiro com o aparelho bloqueado (precisa da permissão
        // USE_FULL_SCREEN_INTENT, declarada no AndroidManifest).
        fullScreenAction: { id: 'open-call' },
        ongoing: true,
        autoCancel: false,
        sound: 'default',
        loopSound: true,
        vibrationPattern: [300, 500, 300, 500],
        timestamp: Date.parse(call.createdAt),
        showTimestamp: true,
      },
    });
  } catch {
    // A notificação nunca deve derrubar o app (nem o handler em
    // segundo plano).
  }
}

/** Apaga a notificação de uma chamada (quando resolve/termina). */
export async function cancelIncomingCallNotification(
  callId: string,
): Promise<void> {
  try {
    await notifee.cancelNotification(callId);
  } catch {
    // Apagar a notificação nunca deve falhar nada.
  }
}

/**
 * Pede a permissão de notificações. No Android 13+ isto pede o
 * `POST_NOTIFICATIONS` (que o fluxo de chamada já pede com a câmara
 * e o microfone); sem a permissão, o token até existe, mas o sistema
 * não mostra a notificação. Devolve `true` quando autorizado.
 */
export async function requestPushPermission(): Promise<boolean> {
  try {
    const status = await messaging().requestPermission();
    return (
      status ===
        messaging.AuthorizationStatus.AUTHORIZED ||
      status === messaging.AuthorizationStatus.PROVISIONAL
    );
  } catch {
    return false;
  }
}

/**
 * Regista o token FCM do aparelho no backend (autenticado) e arma a
 * renovação automática: quando o Firebase trocar o token,
 * `onTokenRefresh` volta a registá-lo com a sessão atual. Chamado
 * depois do login e no arranque com sessão guardada. Devolve `false`
 * quando não foi possível registar (sem permissão, sem rede ou erro
 * do backend) — o app continua na mesma, só sem push.
 */
export async function registerCurrentPushToken(
  jwt: string,
): Promise<boolean> {
  currentJwt = jwt;
  try {
    const permitted = await requestPushPermission();
    if (!permitted) {
      return false;
    }
    const pushToken = await messaging().getToken();
    if (!pushToken) {
      return false;
    }
    currentPushToken = pushToken;
    await registerPushToken(
      jwt,
      pushToken,
      Platform.OS === 'ios' ? 'ios' : 'android',
    );
    if (!tokenRefreshUnsubscribe) {
      tokenRefreshUnsubscribe = messaging().onTokenRefresh(
        (refreshedToken) => {
          currentPushToken = refreshedToken;
          const sessionJwt = currentJwt;
          if (sessionJwt) {
            void registerPushToken(
              sessionJwt,
              refreshedToken,
              Platform.OS === 'ios' ? 'ios' : 'android',
            ).catch(() => {
              // A renovação falha em silêncio; o token antigo
              // continua válido até o próximo arranque.
            });
          }
        },
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Apaga o token push no backend (logout) e esquece a sessão atual,
 * para a renovação não voltar a registar o token. Best-effort: o
 * logout nunca falha por isto.
 */
export async function unregisterCurrentPushToken(
  jwt: string,
): Promise<void> {
  currentJwt = null;
  const pushToken = currentPushToken;
  currentPushToken = null;
  try {
    await unregisterPushToken(jwt, pushToken ?? undefined);
  } catch {
    // Best-effort.
  }
}

const pushCallListeners = new Set<PushIncomingCallListener>();

function emitPushCall(call: IncomingCallEvent): void {
  for (const listener of pushCallListeners) {
    listener(call);
  }
}

/**
 * Subscreve as chamadas recebidas vindas do push com o app aberto ou
 * em segundo plano (não fechado — esse caso é o
 * `getInitialPushCall` abaixo):
 * - `onMessage`: mensagem FCM com o app em primeiro plano (o socket
 *   também entrega o toque — o App faz dedupe por `callId`);
 * - toque na notificação com o app em segundo plano: o evento PRESS
 *   do Notifee entrega a chamada que lançou o app.
 * As subscrições nativas são registadas uma só vez; cada chamada
 * devolve o cancelamento do seu próprio ouvinte.
 */
export function subscribeToPushCalls(
  listener: PushIncomingCallListener,
): () => void {
  pushCallListeners.add(listener);
  if (!foregroundUnsubscribe) {
    const unsubscribeMessage = messaging().onMessage((remoteMessage) => {
      const call = parseIncomingCallMessage(remoteMessage.data);
      if (call) {
        emitPushCall(call);
      }
    });
    const unsubscribeNotifee = notifee.onForegroundEvent(
      ({ type, detail }) => {
        if (type === EventType.PRESS) {
          const call = parseNotifeeCallData(detail.notification?.data);
          if (call) {
            void cancelIncomingCallNotification(call.callId);
            emitPushCall(call);
          }
        }
      },
    );
    foregroundUnsubscribe = () => {
      unsubscribeMessage();
      unsubscribeNotifee();
    };
  }
  return () => {
    pushCallListeners.delete(listener);
  };
}

/**
 * Chamada recebida que lançou o app a partir da notificação (app
 * fechado): a notificação do Notifee que o utilizador tocou, ou a
 * mensagem FCM inicial. Devolve `null` quando o app não foi lançado
 * por uma chamada. O App guarda-a como pendente e mostra-a quando o
 * socket de sinalização ligar (o toque por socket já passou quando o
 * app estava fechado).
 */
export async function getInitialPushCall(): Promise<IncomingCallEvent | null> {
  try {
    const initial = await notifee.getInitialNotification();
    const fromNotifee = parseNotifeeCallData(initial?.notification?.data);
    if (fromNotifee) {
      await cancelIncomingCallNotification(fromNotifee.callId);
      return fromNotifee;
    }
  } catch {
    // Continua para a mensagem FCM inicial.
  }
  try {
    const initialMessage = await messaging().getInitialNotification();
    return parseIncomingCallMessage(initialMessage?.data);
  } catch {
    return null;
  }
}
