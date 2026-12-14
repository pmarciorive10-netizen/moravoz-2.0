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
//      notificação de chamada com o Notifee — estilo WhatsApp: grande,
//      com o nome do condomínio, a unidade e os botões Recusar e
//      Atender diretamente na notificação. Tocar no corpo (ou o
//      full-screen intent) abre o app na tela de chamada recebida;
//      "Atender" abre o app e atende assim que o socket ligar
//      (auto-accept); "Recusar" recusa sem abrir o app, por
//      `POST /mobile/calls/:callId/decline` (ver
//      declineCallFromNotification).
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
  AndroidCategory,
  AndroidImportance,
  AndroidStyle,
  AndroidVisibility,
  EventType,
  type Notification,
} from '@notifee/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  declineCall,
  getSession,
  registerPushToken,
  switchProperty,
  unregisterPushToken,
} from './api';
import { readToken } from './auth-storage';
import type { IncomingCallEvent } from './calls';

/** Canal Android da notificação de chamada recebida. */
export const PUSH_CALL_CHANNEL_ID = 'moravoz-incoming-calls';

/** Tipo da mensagem FCM de chamada recebida (ver o backend). */
export const INCOMING_CALL_MESSAGE_TYPE = 'incoming-call';

/**
 * Tipo da mensagem FCM que apaga o toque quando a chamada resolve
 * noutro morador (passo 5): um atendeu, o visitante cancelou ou o
 * toque expirou. O app apaga a notificação da chamada e fecha a
 * tela de toque se estiver aberta.
 */
export const CALL_RESOLVED_MESSAGE_TYPE = 'incoming-call-canceled';

/** Chamada resolvida entregue ao App a partir do push. */
export interface PushCallCancellation {
  readonly callId: string;
  /** `answered`, `canceled` ou `missed`. */
  readonly status: string;
}

/**
 * Converte o `data` de uma mensagem FCM numa chamada resolvida, ou
 * `null` quando não é uma mensagem de cancelamento.
 */
export function parseCallResolvedMessage(
  data: FirebaseMessagingTypes.RemoteMessage['data'],
): PushCallCancellation | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (record['type'] !== CALL_RESOLVED_MESSAGE_TYPE) {
    return null;
  }
  const callId = record['callId'];
  const status = record['status'];
  if (typeof callId !== 'string' || !callId) {
    return null;
  }
  return {
    callId,
    status: typeof status === 'string' && status ? status : 'canceled',
  };
}

/**
 * Ações da notificação de chamada (estilo WhatsApp): "Atender" abre
 * o app e atende assim que o socket ligar; "Recusar" recusa sem
 * abrir o app. Os ids viajam no `pressAction` dos eventos do
 * Notifee e no `getInitialNotification`.
 */
export const NOTIFICATION_ACTION_ANSWER = 'answer-call';
export const NOTIFICATION_ACTION_DECLINE = 'decline-call';

/** Chamada recebida entregue ao App a partir do push. */
export interface PushCallDelivery {
  readonly call: IncomingCallEvent;
  /**
   * O morador tocou em "Atender" na notificação: o App mostra a
   * tela de chamada recebida e atende sozinho assim que o socket de
   * sinalização ligar (auto-accept). Sem isto, a tela espera pelo
   * toque manual em Atender.
   */
  readonly autoAccept: boolean;
}

/** Ouvinte de chamadas recebidas vindas do push. */
export type PushIncomingCallListener = (delivery: PushCallDelivery) => void;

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
  const tenantId = record['tenantId'];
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
    tenantId:
      typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null,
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
 * Mostra a notificação de chamada recebida (Notifee), estilo
 * WhatsApp: grande, com o nome do condomínio em destaque, a unidade
 * e os botões Recusar e Atender diretamente na notificação — alta
 * prioridade, som do sistema em repetição + vibração, visível no
 * ecrã bloqueado e com full-screen intent.
 *
 * - Tocar no corpo (ou o full-screen) abre o app na tela de chamada
 *   recebida (o morador atende com o botão Atender da tela).
 * - "Atender" abre o app e atende assim que o socket ligar
 *   (auto-accept — ver `PushCallDelivery`).
 * - "Recusar" recusa sem abrir o app (ver
 *   `declineCallFromNotification`).
 *
 * O id da notificação é o `callId`, por isso um segundo push da
 * mesma chamada substitui o primeiro em vez de duplicar. Nunca
 * lança: se o ícone grande falhar num aparelho, tenta de novo sem
 * ele — a notificação tem de aparecer sempre.
 */
export async function displayIncomingCallNotification(
  call: IncomingCallEvent,
): Promise<void> {
  if (Platform.OS !== 'android') {
    return;
  }
  const body = `Chamada do portão — Visitante quer entrar na unidade ${call.unitCode}.`;
  const bigText =
    `${call.visitorName} quer entrar na unidade ${call.unitCode} ` +
    `(${call.organizationName}). Atenda para falar com o visitante e abrir o portão.`;
  const data = {
    type: INCOMING_CALL_MESSAGE_TYPE,
    tenantId: call.tenantId ?? '',
    callId: call.callId,
    roomId: call.roomId,
    visitorName: call.visitorName,
    unitCode: call.unitCode,
    organizationName: call.organizationName,
    targetUserId: call.targetUserId ?? '',
    createdAt: call.createdAt,
  };
  try {
    await ensurePushCallChannel();
    const notification: Notification = {
      id: call.callId,
      // Nome do condomínio em destaque, como o nome do contacto no
      // WhatsApp; a unidade vai no corpo.
      title: call.organizationName,
      body,
      data,
      android: {
        channelId: PUSH_CALL_CHANNEL_ID,
        // Categoria de chamada (como o WhatsApp): o sistema trata a
        // notificação como uma chamada — prioridade de toque, botões
        // visíveis no banner e ecrã inteiro com o aparelho bloqueado.
        category: AndroidCategory.CALL,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        // Ícone grande do MoraVoz à esquerda (como a foto do
        // contacto no WhatsApp); texto expandido ao abrir.
        largeIcon: 'ic_launcher',
        style: { type: AndroidStyle.BIGTEXT, text: bigText },
        // Tocar na notificação abre o app (atividade por omissão).
        pressAction: { id: 'default' },
        // Ecrã inteiro com o aparelho bloqueado (precisa da permissão
        // USE_FULL_SCREEN_INTENT, declarada no AndroidManifest).
        fullScreenAction: { id: 'open-call' },
        // Botões na notificação: "Recusar" não abre o app (o
        // evento chega ao handler em segundo plano);
        // "Atender" abre o app (atividade por omissão).
        actions: [
          {
            title: 'Recusar',
            pressAction: { id: NOTIFICATION_ACTION_DECLINE },
          },
          {
            title: 'Atender',
            pressAction: {
              id: NOTIFICATION_ACTION_ANSWER,
              launchActivity: 'default',
            },
          },
        ],
        ongoing: true,
        autoCancel: false,
        sound: 'default',
        loopSound: true,
        vibrationPattern: [300, 500, 300, 500],
        timestamp: Date.parse(call.createdAt),
        showTimestamp: true,
      },
    };
    try {
      await notifee.displayNotification(notification);
    } catch {
      // O ícone grande pode falhar nalguns aparelhos (o vetor do
      // ícone): tenta de novo sem ele, para a notificação aparecer
      // sempre.
      const androidWithoutIcon = { ...(notification.android ?? {}) };
      delete androidWithoutIcon.largeIcon;
      const fallback: Notification = {
        ...notification,
        android: androidWithoutIcon,
      };
      await notifee.displayNotification(fallback);
    }
  } catch {
    // A notificação nunca deve derrubar o app (nem o handler em
    // segundo plano).
  }
}

/**
 * Recusa uma chamada a partir da ação "Recusar" da notificação, sem
 * abrir o app: lê o JWT guardado e recusa por
 * `POST /mobile/calls/:callId/decline`. Corre no handler em segundo
 * plano do Notifee (app fechado) e no evento de primeiro plano (app
 * aberto em segundo plano). Apaga sempre a notificação local, mesmo
 * quando a recusa falha. O JWT expirado já não impede a recusa: o
 * pedido renova a sessão com o refresh token antes de repetir (ver
 * `services/api.ts`); só com o refresh inválido é que a chamada
 * expira sozinha ao fim dos 60 s de toque (`missed`) e o visitante
 * vê "O morador não atendeu". Nunca lança.
 */
export async function declineCallFromNotification(
  call: IncomingCallEvent,
): Promise<void> {
  try {
    const jwt = await readToken();
    if (jwt) {
      try {
        // Seletor de imóvel: a chamada pode ser de outro imóvel
        // (ex.: residência) com a sessão na casa de temporada. A
        // recusa é presa ao tenant da sessão, por isso troca-se de
        // sessão primeiro — a sessão guardada fica no imóvel da
        // chamada. Sem vínculo de morador nesse imóvel, a recusa
        // segue com a sessão atual e expira sozinha se falhar.
        let activeJwt = jwt;
        if (call.tenantId) {
          const session = await getSession(jwt).catch(() => null);
          if (session && session.tenantId !== call.tenantId) {
            const membership = (session.memberships ?? []).find(
              (candidate) =>
                candidate.tenantId === call.tenantId &&
                (candidate.role === 'resident' ||
                  candidate.role === 'resident_owner'),
            );
            if (membership) {
              const switched = await switchProperty(
                jwt,
                membership.tenantId,
                membership.role,
              );
              activeJwt = switched.token;
            }
          }
        }
        await declineCall(activeJwt, call.callId);
      } catch {
        // A recusa falhou (rede, sessão): a chamada expira sozinha.
      }
    }
  } catch {
    // Ler a sessão nunca pode falhar a recusa local.
  } finally {
    await cancelIncomingCallNotification(call.callId);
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
 * Verifica (sem pedir) se a permissão de notificações está
 * concedida: `hasPermission` não mostra diálogo nenhum — no Android
 * 13+ reflete o `POST_NOTIFICATIONS` e, nas versões anteriores, se
 * as notificações do app estão ligadas nas definições. A tela
 * inicial usa isto para avisar quando as chamadas não vão tocar
 * com o app fechado. Nunca lança: se a verificação falhar,
 * devolve `true` para não incomodar o morador sem motivo (mesmo
 * critério do aviso de ecrã inteiro).
 */
export async function isNotificationPermissionGranted(): Promise<boolean> {
  try {
    const status = await messaging().hasPermission();
    return (
      status === messaging.AuthorizationStatus.AUTHORIZED ||
      status === messaging.AuthorizationStatus.PROVISIONAL ||
      status === messaging.AuthorizationStatus.EPHEMERAL
    );
  } catch {
    return true;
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

function emitPushCall(delivery: PushCallDelivery): void {
  for (const listener of pushCallListeners) {
    listener(delivery);
  }
}

/** Ouvinte de chamadas resolvidas vindas do push (app aberto). */
export type PushCallCancellationListener = (
  cancellation: PushCallCancellation,
) => void;

const pushCancellationListeners = new Set<PushCallCancellationListener>();

function emitPushCancellation(cancellation: PushCallCancellation): void {
  for (const listener of pushCancellationListeners) {
    listener(cancellation);
  }
}

/**
 * Subscreve as chamadas resolvidas vindas do push com o app aberto
 * (outro morador atendeu, o visitante cancelou ou o toque
 * expirou): o App fecha a tela de toque dessa chamada. Com o app
 * fechado/em segundo plano, o handler em segundo plano apaga só a
 * notificação (ver push-background.ts). A subscrição nativa é a
 * mesma de `subscribeToPushCalls` — subscrever as duas.
 */
export function subscribeToPushCallCancellations(
  listener: PushCallCancellationListener,
): () => void {
  pushCancellationListeners.add(listener);
  return () => {
    pushCancellationListeners.delete(listener);
  };
}

/**
 * Subscreve as chamadas recebidas vindas do push com o app aberto ou
 * em segundo plano (não fechado — esse caso é o
 * `getInitialPushCall` abaixo):
 * - `onMessage`: mensagem FCM com o app em primeiro plano (o socket
 *   também entrega o toque — o App faz dedupe por `callId`);
 * - toque na notificação com o app em segundo plano: o evento PRESS
 *   do Notifee entrega a chamada que lançou o app;
 * - ação "Atender" da notificação: o evento ACTION_PRESS entrega a
 *   chamada com `autoAccept: true` (o App atende sozinho quando o
 *   socket ligar);
 * - ação "Recusar" da notificação: recusa por REST sem abrir o app
 *   (o evento chega aqui quando o app já está aberto; com o app
 *   fechado chega ao handler em segundo plano — ver
 *   push-background.ts).
 * As subscrições nativas são registadas uma só vez; cada chamada
 * devolve o cancelamento do seu próprio ouvinte.
 */
export function subscribeToPushCalls(
  listener: PushIncomingCallListener,
): () => void {
  pushCallListeners.add(listener);
  if (!foregroundUnsubscribe) {
    const unsubscribeMessage = messaging().onMessage((remoteMessage) => {
      const cancellation = parseCallResolvedMessage(remoteMessage.data);
      if (cancellation) {
        void cancelIncomingCallNotification(cancellation.callId);
        emitPushCancellation(cancellation);
        return;
      }
      const call = parseIncomingCallMessage(remoteMessage.data);
      if (call) {
        emitPushCall({ call, autoAccept: false });
      }
    });
    const unsubscribeNotifee = notifee.onForegroundEvent(
      ({ type, detail }) => {
        if (type === EventType.PRESS) {
          const call = parseNotifeeCallData(detail.notification?.data);
          if (call) {
            void cancelIncomingCallNotification(call.callId);
            emitPushCall({ call, autoAccept: false });
          }
        } else if (type === EventType.ACTION_PRESS) {
          const call = parseNotifeeCallData(detail.notification?.data);
          if (!call) {
            return;
          }
          const actionId = detail.pressAction?.id;
          if (actionId === NOTIFICATION_ACTION_ANSWER) {
            void cancelIncomingCallNotification(call.callId);
            emitPushCall({ call, autoAccept: true });
          } else if (actionId === NOTIFICATION_ACTION_DECLINE) {
            void declineCallFromNotification(call);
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
 * Intenção de "Atender" guardada pelo handler em segundo plano (ver
 * `push-background.ts`): com o app em segundo plano, o toque em
 * "Atender" chega ao `onBackgroundEvent` do Notifee — não ao
 * `onForegroundEvent` nem ao `getInitialNotification` (que só cobre
 * o arranque a frio). O handler headless não pode atender sozinho
 * (sem estado do React nem socket), por isso guarda a intenção aqui
 * e o App lê-a ao voltar ao primeiro plano. Consumo único e com
 * prazo (120 s): uma intenção velha nunca atende uma chamada que
 * já acabou.
 */
const PENDING_AUTO_ACCEPT_KEY = '@moravoz/pending-auto-accept';
const PENDING_AUTO_ACCEPT_MAX_AGE_MS = 120_000;

export async function storePendingAutoAccept(
  call: IncomingCallEvent,
): Promise<void> {
  try {
    await AsyncStorage.setItem(
      PENDING_AUTO_ACCEPT_KEY,
      JSON.stringify({ call, at: Date.now() }),
    );
  } catch {
    // Sem a intenção guardada, o App abre na tela da chamada e o
    // morador atende com o botão — o comportamento anterior.
  }
}

export async function readPendingAutoAccept(): Promise<PushCallDelivery | null> {
  try {
    const raw = await AsyncStorage.getItem(PENDING_AUTO_ACCEPT_KEY);
    if (!raw) {
      return null;
    }
    await AsyncStorage.removeItem(PENDING_AUTO_ACCEPT_KEY);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const record = parsed as { call?: unknown; at?: unknown };
    if (typeof record.at !== 'number' || Date.now() - record.at > PENDING_AUTO_ACCEPT_MAX_AGE_MS) {
      return null;
    }
    if (!record.call || typeof record.call !== 'object') {
      return null;
    }
    // Revalida a chamada guardada com o mesmo parser das mensagens
    // FCM — uma intenção corrompida nunca vira auto-accept.
    const stored = record.call as Record<string, unknown>;
    const call = parseIncomingCallMessage({
      type: INCOMING_CALL_MESSAGE_TYPE,
      callId: stored['callId'],
      roomId: stored['roomId'],
      visitorName: stored['visitorName'],
      unitCode: stored['unitCode'],
      organizationName: stored['organizationName'],
      targetUserId: stored['targetUserId'],
      createdAt: stored['createdAt'],
    } as FirebaseMessagingTypes.RemoteMessage['data']);
    return call ? { call, autoAccept: true } : null;
  } catch {
    return null;
  }
}

/**
 * Chamada recebida que lançou o app a partir da notificação (app
 * fechado): a notificação do Notifee que o utilizador tocou, ou a
 * mensagem FCM inicial. Devolve `null` quando o app não foi lançado
 * por uma chamada. O App guarda-a como pendente e mostra-a quando o
 * socket de sinalização ligar (o toque por socket já passou quando o
 * app estava fechado). Quando o lançamento veio do botão "Atender"
 * da notificação, `autoAccept` vem `true` (o App atende sozinho).
 * Com o app em segundo plano (não fechado), nenhuma das duas
 * leituras acima devolve nada — ver o comentário do AppState em
 * `App.tsx` — por isso lê-se por fim a intenção guardada pelo
 * handler em segundo plano (`readPendingAutoAccept`).
 */
export async function getInitialPushCall(): Promise<PushCallDelivery | null> {
  try {
    const initial = await notifee.getInitialNotification();
    const fromNotifee = parseNotifeeCallData(initial?.notification?.data);
    if (fromNotifee) {
      await cancelIncomingCallNotification(fromNotifee.callId);
      return {
        call: fromNotifee,
        autoAccept:
          initial?.pressAction?.id === NOTIFICATION_ACTION_ANSWER,
      };
    }
  } catch {
    // Continua para a mensagem FCM inicial.
  }
  try {
    const initialMessage = await messaging().getInitialNotification();
    const call = parseIncomingCallMessage(initialMessage?.data);
    if (call) {
      return { call, autoAccept: false };
    }
  } catch {
    // Continua para a intenção guardada em segundo plano.
  }
  return readPendingAutoAccept();
}
