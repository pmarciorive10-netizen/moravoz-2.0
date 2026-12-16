// ===========================================================================
// MoraVoz 2.0 — Aplicativo do morador (apps/mobile)
// ===========================================================================
// Telas: login → principal → (chamada a tocar) → chamada ao vivo.
// Navegação simples por estado (sem biblioteca de navegação nesta
// primeira versão de teste).
//
// A chamada toca por Socket.IO com o app aberto (primeiro plano):
// quando o morador está logado, o app liga-se ao gateway de
// sinalização (`/calls`) com o JWT e aguarda o evento `incoming-call`.
// Com o app fechado ou em segundo plano, a chamada chega por push FCM
// (ver services/push-notifications.ts): a notificação de chamada abre
// o app na tela de chamada recebida. A subscrição do push e a leitura
// da chamada que lançou o app acontecem logo no arranque, antes da
// sessão — senão um toque na notificação durante a renovação da
// sessão (o backend gratuito demora ~60 s a acordar) perdia-se e o
// app abria na tela inicial. A tela de chamada recebida aparece mal
// a chamada é conhecida, mesmo antes do socket ligar; tocar em
// Atender antes disso põe o atendimento em fila até à ligação. A
// tela de chamada recebida toca o toque padrão do sistema em
// repetição com vibração (ver services/ringtone.ts) até atender,
// recusar ou a chamada expirar.
//
// A mídia é WebRTC direta (P2P) com o navegador do visitante. O
// visitante é quem inicia a oferta SDP (depois de receber
// `call-answered`); o morador responde com a resposta SDP.
// ===========================================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import type { Socket } from 'socket.io-client';
import {
  RTCIceCandidate,
  RTCSessionDescription,
  type MediaStream,
  type RTCPeerConnection,
} from 'react-native-webrtc';
import {
  ApiError,
  declineCall as declineCallRest,
  getSession,
  listGateDevices,
  logoutFromServer,
  onAccessTokenRefreshed,
  openGate,
  refreshStoredSession,
  switchProperty,
  type GateDeviceView,
  type GateOpenResult,
  type SessionView,
} from '../services/api';
import {
  clearSession,
  readRefreshToken,
  readToken,
  readTokenExpiresAt,
} from '../services/auth-storage';
import {
  answerOffer,
  captureLocalMedia,
  connectResidentCallSocket,
  createPeerConnection,
  isLocalMicrophoneEnabled,
  requestCallPermissions,
  setLocalCameraEnabled,
  setLocalMicrophoneEnabled,
  type CallAck,
  type CallEndedEvent,
  type CallSignalEvent,
  type IncomingCallEvent,
  type IncomingCallResolvedEvent,
} from '../services/calls';
import {
  startCallKeepAlive,
  stopCallKeepAlive,
} from '../services/call-keep-alive';
import { startRingtone, stopRingtone } from '../services/ringtone';
import {
  cancelIncomingCallNotification,
  getInitialPushCall,
  readPendingAutoAccept,
  registerCurrentPushToken,
  subscribeToPushCallCancellations,
  subscribeToPushCalls,
  unregisterCurrentPushToken,
  type PushCallDelivery,
} from '../services/push-notifications';
import {
  flushPendingCrashReport,
  setCrashContext,
} from '../services/crash-report';
import { LoginScreen } from '../features/auth/LoginScreen';
import { HomeScreen } from '../features/home/HomeScreen';
import { IncomingCallScreen } from '../features/calls/IncomingCallScreen';
import { CallScreen } from '../features/calls/CallScreen';
import {
  activeGateDevices,
  GateDevicePicker,
  readLastGateDeviceId,
  saveLastGateDeviceId,
} from '../features/gate/GateDevicePicker';
import { styles } from './styles';

/**
 * Formatos de sinalização (a lib react-native-webrtc não exporta os
 * tipos `*Init` no índice público; estes tipos locais descrevem o
 * que o gateway envia e o que o construtor da lib aceita).
 */
interface SdpInit {
  readonly type: string;
  readonly sdp: string;
}

interface IceCandidateInit {
  readonly candidate?: string;
  readonly sdpMid?: string | null;
  readonly sdpMLineIndex?: number | null;
}

type Screen = 'loading' | 'login' | 'home' | 'incoming' | 'call';

function endReasonMessage(endReason: string): string {
  switch (endReason) {
    case 'rejected':
      return 'Chamada recusada.';
    case 'timeout':
      return 'A chamada não foi atendida a tempo.';
    case 'caller_hangup':
      return 'O visitante desligou a chamada.';
    case 'callee_hangup':
      return 'Chamada encerrada.';
    default:
      return 'Chamada encerrada.';
  }
}

export function App() {
  const [screen, setScreen] = useState<Screen>('loading');
  const [token, setToken] = useState<string | null>(null);
  const [signalingConnected, setSignalingConnected] = useState(false);
  const [incomingCall, setIncomingCall] = useState<IncomingCallEvent | null>(null);
  const [activeCall, setActiveCall] = useState<IncomingCallEvent | null>(null);
  const [accepting, setAccepting] = useState(false);
  // Atender tocado antes do socket ligar (arranque a frio): fica em
  // fila e corre sozinho quando a sinalização ligar (ver acceptCall
  // e o efeito de auto-accept).
  const [acceptQueued, setAcceptQueued] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);
  // Aviso breve na tela inicial (outro morador atendeu primeiro).
  const [callNotice, setCallNotice] = useState<string | null>(null);
  const [callEndMessage, setCallEndMessage] = useState<string | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // A câmera do morador começa desligada (ver services/calls.ts):
  // o visitante só vê o morador quando ele a ligar. Sem câmera
  // (permissão negada ou indisponível) a chamada é só por voz e
  // `localCameraAvailable` fica falso para a tela mostrar o
  // controle como indisponível em vez de fingir que liga.
  const [localVideoEnabled, setLocalVideoEnabled] = useState(false);
  const [localCameraAvailable, setLocalCameraAvailable] = useState(false);
  const [gateResult, setGateResult] = useState<GateOpenResult | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateLoading, setGateLoading] = useState(false);
  // Seletor multi-portão durante a chamada: módulos ativos do imóvel
  // (carregados quando a chamada fica ativa) e o último escolhido.
  const [gateDevices, setGateDevices] = useState<
    readonly GateDeviceView[] | null
  >(null);
  const [gatePickerVisible, setGatePickerVisible] = useState(false);
  const [gateTenantId, setGateTenantId] = useState<string | null>(null);
  const [lastGateDeviceId, setLastGateDeviceId] = useState<string | null>(
    null,
  );
  const [chosenGateName, setChosenGateName] = useState<string | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const activeCallRef = useRef<IncomingCallEvent | null>(null);
  // Espelhos para os eventos fora do render (resolved/cancelamento):
  // saber se a chamada resolvida é a que está a tocar neste aparelho
  // e se este morador está a tentar atender (corrida do passo 5).
  const incomingCallRef = useRef<IncomingCallEvent | null>(null);
  const acceptingRef = useRef(false);
  const tokenRef = useRef<string | null>(null);
  // Espelho da tela atual, para as entregas do push (que chegam fora
  // do render) saberem se já podem mostrar a chamada recebida.
  const screenRef = useRef<Screen>('loading');
  // Id do morador logado (de GET /auth/me): a chamada dirigida só
  // toca para o morador-alvo; enquanto a sessão ainda não chegou, o
  // toque mostra-se como antes (o banco bloqueia na mesma um
  // atendimento por outro morador).
  const userIdRef = useRef<string | null>(null);
  // Sessão atual (GET /auth/me, incl. `memberships`): o seletor de
  // imóvel usa-a para saber se uma chamada é de outro imóvel e
  // para que vínculo trocar antes de atender/recusar.
  const sessionRef = useRef<SessionView | null>(null);
  // Troca automática de imóvel em curso (atender/recusar chamada de
  // outro imóvel): guarda contra duas trocas em simultâneo.
  const switchingForCallRef = useRef(false);
  // Chamada recebida que lançou o app a partir da notificação push
  // (app fechado): fica pendente até o socket de sinalização ligar,
  // porque o toque por socket já passou quando o app estava fechado.
  const pendingPushCallRef = useRef<IncomingCallEvent | null>(null);
  // O morador tocou em "Atender" na notificação: quando a tela de
  // chamada recebida aparecer, o app atende sozinho (auto-accept).
  // Guarda o callId; é limpo antes de atender, para correr uma só vez.
  const pendingAutoAcceptRef = useRef<string | null>(null);
  // Chamadas que lançaram o app a partir da notificação e já foram
  // entregues: o `getInitialNotification` do Notifee pode devolver a
  // mesma notificação em leituras repetidas (o App relê-a ao voltar
  // ao primeiro plano), por isso cada callId só é tratado uma vez.
  const handledInitialCallIdsRef = useRef<Set<string>>(new Set());
  // Chamadas já resolvidas (atendidas, recusadas ou expiradas): uma
  // leitura tardia da intenção guardada ("Atender" com o app em
  // segundo plano) nunca as mostra de novo.
  const resolvedCallIdsRef = useRef<Set<string>>(new Set());
  // O socket foi desligado pelo servidor e já se tentou renovar a
  // sessão para ligar de novo (uma só tentativa por desligamento:
  // sem isto, um token recusado entraria em ciclo de renovação).
  const socketRefreshAttemptedRef = useRef(false);

  const cleanupCallMedia = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    setLocalVideoEnabled(false);
    setLocalCameraAvailable(false);
  }, []);

  const endCallLocally = useCallback(
    (message: string) => {
      stopCallKeepAlive();
      const endedCall = activeCallRef.current;
      if (endedCall) {
        void cancelIncomingCallNotification(endedCall.callId);
      }
      setCallEndMessage(message);
      activeCallRef.current = null;
      setActiveCall(null);
      setIncomingCall(null);
      setAcceptQueued(false);
      cleanupCallMedia();
      setScreen('home');
    },
    [cleanupCallMedia],
  );

  const handleLogout = useCallback(() => {
    const jwt = tokenRef.current;
    // O logout no servidor revoga a sessão de refresh (só este
    // aparelho — o refresh token guardado vai no corpo). Best-effort:
    // a sessão local é limpa na mesma, mesmo sem rede ou com 503.
    // O token push é apagado no backend para o aparelho deixar de
    // receber as chamadas deste morador.
    void (async () => {
      if (jwt) {
        try {
          const storedRefresh = await readRefreshToken();
          await logoutFromServer(jwt, storedRefresh ?? undefined);
        } catch {
          // O logout local nunca falha por isto.
        }
        void unregisterCurrentPushToken(jwt);
      }
      await clearSession();
    })();
    stopCallKeepAlive();
    socketRef.current?.disconnect();
    socketRef.current = null;
    setSignalingConnected(false);
    cleanupCallMedia();
    activeCallRef.current = null;
    setActiveCall(null);
    setIncomingCall(null);
    setAcceptQueued(false);
    pendingPushCallRef.current = null;
    pendingAutoAcceptRef.current = null;
    socketRefreshAttemptedRef.current = false;
    tokenRef.current = null;
    userIdRef.current = null;
    sessionRef.current = null;
    setToken(null);
    setScreen('login');
  }, [cleanupCallMedia]);

  /**
   * Mostra a tela de chamada recebida para um toque — do socket ou do
   * push (mesma regra nos dois caminhos). Chamada dirigida a outro
   * morador não toca aqui; um toque que já está no ecrã não duplica
   * (dedupe por `callId` — o push e o socket podem entregar a mesma
   * chamada com o app aberto). A notificação de chamada (se houver)
   * dá lugar à tela do app. A tela mostra-se também durante o
   * carregamento (`loading`): a chamada a frio tem de aparecer mal o
   * app abre, sem esperar pela sessão ou pelo socket — antes, um
   * toque entregue nessa altura guardava a chamada mas não mudava a
   * tela, e o `setScreen('home')` do arranque deixava-a perdida.
   * Sem sessão (tela de login) ou já em chamada, fica pendente para
   * mostrar quando o morador entrar / o socket ligar.
   */
  const showIncomingCall = useCallback((event: IncomingCallEvent) => {
    if (
      event.targetUserId &&
      userIdRef.current &&
      event.targetUserId !== userIdRef.current
    ) {
      return;
    }
    // Chamada para a unidade: o servidor só emite para quem está a
    // tocar, mas confirmar aqui também — um toque que não é para
    // este morador nunca mostra a tela.
    if (
      event.targetUserIds &&
      event.targetUserIds.length > 0 &&
      userIdRef.current &&
      !event.targetUserIds.includes(userIdRef.current)
    ) {
      return;
    }
    void cancelIncomingCallNotification(event.callId);
    setIncomingCall((current) => current ?? event);
    const currentScreen = screenRef.current;
    if (
      currentScreen === 'home' ||
      currentScreen === 'incoming' ||
      currentScreen === 'loading'
    ) {
      pendingPushCallRef.current = null;
      setScreen('incoming');
    } else if (!pendingPushCallRef.current) {
      pendingPushCallRef.current = event;
    }
  }, []);

  /**
   * Entrega no App de uma chamada que lançou o app a partir da
   * notificação (`getInitialPushCall`): mostra a tela de chamada
   * recebida e, quando o lançamento veio do botão "Atender", marca
   * o auto-accept. Cada chamada só é tratada uma vez (o Notifee
   * pode devolver a mesma notificação inicial em leituras
   * repetidas) e uma chamada já ativa nunca é reposta.
   */
  const handlePushDelivery = useCallback(
    (delivery: PushCallDelivery) => {
      const callId = delivery.call.callId;
      // A chamada já terminou (recusada, atendida noutro lado ou
      // expirada): uma leitura tardia da intenção guardada nunca a
      // mostra de novo.
      if (
        resolvedCallIdsRef.current.has(callId) ||
        activeCallRef.current?.callId === callId
      ) {
        return;
      }
      const alreadyHandled = handledInitialCallIdsRef.current.has(callId);
      handledInitialCallIdsRef.current.add(callId);
      if (delivery.autoAccept) {
        pendingAutoAcceptRef.current = callId;
        // A tela pode já estar a mostrar esta chamada (veio pelo
        // socket, ou uma leitura anterior entregou-a sem
        // auto-accept): nesse caso `showIncomingCall` não muda
        // nenhum estado e o efeito de auto-accept, que só corre
        // após um render, nunca dispara. Forçar um render com o
        // mesmo conteúdo para o efeito correr e atender sozinho.
        setIncomingCall((current) =>
          current && current.callId === callId ? { ...current } : current,
        );
      }
      if (!alreadyHandled) {
        showIncomingCall(delivery.call);
      }
    },
    [showIncomingCall],
  );

  /**
   * A chamada que estava a tocar neste aparelho resolveu noutro
   * lado (outro morador atendeu, o visitante cancelou ou expirou):
   * fechar a tela de toque e, quando foi outro morador que
   * atendeu, mostrar um aviso breve. Se este morador está a tentar
   * atender (corrida), quem avisa é a resposta do atendimento —
   * aqui não se mostra nada para não duplicar.
   */
  const dismissIncomingCall = useCallback(
    (callId: string, status: string) => {
      void cancelIncomingCallNotification(callId);
      resolvedCallIdsRef.current.add(callId);
      const wasRingingHere = incomingCallRef.current?.callId === callId;
      setIncomingCall((current) =>
        current && current.callId === callId ? null : current,
      );
      setAcceptQueued(false);
      if (pendingAutoAcceptRef.current === callId) {
        pendingAutoAcceptRef.current = null;
      }
      if (wasRingingHere) {
        setScreen((current) =>
          current === 'incoming' ? 'home' : current,
        );
        if (status === 'answered' && !acceptingRef.current) {
          setCallNotice('A chamada foi atendida por outro morador.');
        }
      }
    },
    [],
  );

  const connectCallSocket = useCallback(
    (jwt: string) => {
      if (socketRef.current) {
        return;
      }
      const socket = connectResidentCallSocket(jwt);
      socketRef.current = socket;
      socket.on('connect', () => {
        socketRefreshAttemptedRef.current = false;
        setSignalingConnected(true);
        // O app foi lançado por uma notificação push (app fechado):
        // o toque por socket já passou, por isso mostra-se a chamada
        // pendente agora que há socket para atender.
        const pending = pendingPushCallRef.current;
        if (pending) {
          pendingPushCallRef.current = null;
          showIncomingCall(pending);
        }
      });
      socket.on('disconnect', (reason: string) => {
        setSignalingConnected(false);
        // O servidor desliga o socket sem erro quando o token do
        // handshake é inválido ou expirou (`io server disconnect`) —
        // uma quebra de rede é outro motivo e o socket volta a ligar
        // sozinho com o mesmo token. Só no primeiro caso vale a pena
        // renovar a sessão (uma só tentativa) e ligar de novo com o
        // token novo; se a renovação falhar, o próximo 401 de API
        // leva ao login.
        if (
          reason === 'io server disconnect' &&
          !socketRefreshAttemptedRef.current
        ) {
          socketRefreshAttemptedRef.current = true;
          void refreshStoredSession()
            .then((freshToken) => {
              socket.auth = { token: freshToken };
              socket.connect();
            })
            .catch(() => {
              // Sessão morta: fica desligado até ao login.
            });
        }
      });
      socket.on('incoming-call', (event: IncomingCallEvent) => {
        showIncomingCall(event);
      });
      socket.on(
        'incoming-call-resolved',
        (event: IncomingCallResolvedEvent) => {
          dismissIncomingCall(event.callId, event.status);
        },
      );
      socket.on('call-signal', async (event: CallSignalEvent) => {
        const call = activeCallRef.current;
        const stream = localStreamRef.current;
        const currentPc = pcRef.current;
        if (!call || !stream || event.callId !== call.callId) {
          return;
        }
        try {
          if (event.type === 'offer') {
            const pc =
              currentPc ??
              (await createPeerConnection(
                stream,
                (remote) => setRemoteStream(remote),
                (candidate) => {
                  socket.emit('call-signal', {
                    callId: call.callId,
                    type: 'ice-candidate',
                    data: candidate.toJSON(),
                  });
                },
                tokenRef.current,
              ));
            pcRef.current = pc;
            const answer = await answerOffer(
              pc,
              new RTCSessionDescription(event.data as SdpInit),
            );
            socket.emit('call-signal', {
              callId: call.callId,
              type: 'answer',
              data: answer,
            });
          } else if (event.type === 'ice-candidate' && currentPc) {
            const candidate = event.data as IceCandidateInit | null;
            if (candidate) {
              await currentPc.addIceCandidate(new RTCIceCandidate(candidate));
            }
          }
        } catch {
          // Candidato tardio ou descrição fora de ordem: ignorado.
        }
      });
      socket.on('call-ended', (event: CallEndedEvent) => {
        const call = activeCallRef.current;
        if (!call || event.callId !== call.callId) {
          return;
        }
        endCallLocally(endReasonMessage(event.endReason));
      });
      socket.on('connect_error', () => setSignalingConnected(false));
    },
    [endCallLocally, showIncomingCall, dismissIncomingCall],
  );

  // Espelhos da chamada a tocar e do atendimento em curso, para os
  // eventos de resolução fora do render.
  useEffect(() => {
    incomingCallRef.current = incomingCall;
  }, [incomingCall]);
  useEffect(() => {
    acceptingRef.current = accepting;
  }, [accepting]);

  // O aviso breve desaparece sozinho ao fim de alguns segundos.
  useEffect(() => {
    if (!callNotice) {
      return undefined;
    }
    const timer = setTimeout(() => setCallNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [callNotice]);

  // Espelho da tela atual para as entregas do push, que chegam fora
  // do render (ver showIncomingCall).
  useEffect(() => {
    screenRef.current = screen;
  }, [screen]);

  // Contexto enviado com o próximo relatório de crash (se houver).
  useEffect(() => {
    setCrashContext({ screen, inCall: activeCall !== null });
  }, [screen, activeCall]);

  // Quando o access token é renovado (por um 401 de API ou pelo
  // arranque), o token em memória atualiza-se e o socket — se estiver
  // desligado — liga-se de novo com o token novo.
  useEffect(
    () =>
      onAccessTokenRefreshed((freshToken) => {
        tokenRef.current = freshToken;
        setToken(freshToken);
        const socket = socketRef.current;
        if (socket && !socket.connected) {
          socket.auth = { token: freshToken };
          socket.connect();
        }
      }),
    [],
  );

  // Chamadas push a frio: subscrever os eventos da notificação e ler
  // a chamada que lançou o app ANTES de qualquer trabalho de sessão
  // ou de rede. Antes, isto só acontecia depois de
  // `refreshStoredSession()` — um pedido sem timeout ao backend
  // gratuito, que dorme e demora ~60 s a acordar. Nesse intervalo,
  // tocar na notificação não fazia nada (a subscrição ainda não
  // existia) e o app abria na tela inicial; só o segundo toque, já
  // com a subscrição ativa, abria a tela da chamada.
  useEffect(() => {
    // Todas as entregas do push passam por `handlePushDelivery` (o
    // mesmo caminho da leitura inicial): dedupe, guarda de chamadas
    // resolvidas e o render que dispara o auto-accept.
    const unsubscribe = subscribeToPushCalls((delivery) => {
      handlePushDelivery(delivery);
    });
    // Chamada resolvida noutro morador com o app aberto: fechar a
    // tela de toque (o socket também avisa; os dois caminhos são
    // idempotentes).
    const unsubscribeCancellations = subscribeToPushCallCancellations(
      (cancellation) => {
        dismissIncomingCall(cancellation.callId, cancellation.status);
      },
    );
    void getInitialPushCall().then((delivery) => {
      if (delivery) {
        handlePushDelivery(delivery);
      }
    });
    return () => {
      unsubscribe();
      unsubscribeCancellations();
    };
  }, [showIncomingCall, handlePushDelivery, dismissIncomingCall]);

  // O app voltou ao primeiro plano depois de o morador tocar em
  // "Atender" na notificação com o app em segundo plano: nesse
  // estado, o evento ACTION_PRESS vai para o handler em segundo
  // plano do Notifee e o App nunca o vê pelo `onForegroundEvent`.
  // A primeira versão desta correção assumia que o toque ficava
  // como notificação inicial (`getInitialNotification`) — mas isso
  // só vale no arranque a frio; em segundo plano não há notificação
  // inicial, e o app abria na tela da chamada sem atender. Agora
  // o handler em segundo plano guarda a intenção no AsyncStorage
  // (`storePendingAutoAccept`) e `getInitialPushCall` lê-a aqui
  // como último recurso, para o auto-accept não se perder.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        return;
      }
      void getInitialPushCall().then((delivery) => {
        if (delivery) {
          handlePushDelivery(delivery);
        }
      });
      // A escrita da intenção pelo handler em segundo plano
      // (`storePendingAutoAccept`) corre em paralelo com o regresso
      // ao primeiro plano: a leitura imediata acima chega quase
      // sempre primeiro e devolve `null`, e a intenção guardada
      // ficava por ler — o "Atender" abria a tela da chamada sem
      // atender. Voltar a ler só a intenção guardada com atraso (a
      // escrita headless aterra nessa janela); `handlePushDelivery`
      // aceita a atualização para auto-accept mesmo que a chamada
      // já tenha sido mostrada. A leitura é de consumo único, por
      // isso uma leitura que não encontra nada não estraga a
      // seguinte. Corre sempre, mesmo quando a leitura imediata
      // devolveu alguma coisa: ela pode ter vindo do
      // `getInitialNotification` sem auto-accept, com a intenção
      // guardada ainda por ler.
      for (const delay of [500, 1500]) {
        setTimeout(() => {
          void readPendingAutoAccept().then((delivery) => {
            if (delivery) {
              handlePushDelivery(delivery);
            }
          });
        }, delay);
      }
    });
    return () => subscription.remove();
  }, [handlePushDelivery]);

  useEffect(() => {
    let cancelled = false;
    // Relatório de crash do arranque anterior (se o app fechou com
    // uma exceção não tratada): envia sem precisar de sessão.
    void flushPendingCrashReport();
    void (async () => {
      const saved = await readToken();
      const expiresAt = await readTokenExpiresAt();
      if (cancelled) {
        return;
      }
      // Access token expirado não é fim de sessão: o refresh token
      // guardado renova-o (e guarda os tokens novos) antes de se
      // decidir ir para o login.
      let activeToken: string | null = null;
      if (saved && (!expiresAt || expiresAt > Date.now())) {
        activeToken = saved;
      } else if (saved) {
        try {
          activeToken = await refreshStoredSession();
        } catch {
          activeToken = null;
        }
        if (cancelled) {
          return;
        }
      }
      if (activeToken) {
        tokenRef.current = activeToken;
        setToken(activeToken);
        // Id do morador logado, para filtrar as chamadas dirigidas.
        void getSession(activeToken)
          .then((session) => {
            userIdRef.current = session.userId;
            sessionRef.current = session;
          })
          .catch(() => {
            // Sem sessão, o toque mostra-se como antes.
          });
        connectCallSocket(activeToken);
        // Uma chamada a frio já pode estar na tela (ver o efeito de
        // push acima): não a tapar com a tela inicial.
        setScreen((current) => (current === 'incoming' ? 'incoming' : 'home'));
        // Regista o token FCM do aparelho (a subscrição das chamadas
        // push e a leitura da chamada inicial já foram feitas no
        // efeito de push a frio, antes da sessão).
        void registerCurrentPushToken(activeToken);
      } else {
        await clearSession();
        // Uma chamada a frio já pode estar na tela: mantê-la e
        // mostrá-la depois do login (ver onLoggedIn).
        setScreen((current) => (current === 'incoming' ? 'incoming' : 'login'));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectCallSocket]);

  useEffect(
    () => () => {
      stopCallKeepAlive();
      socketRef.current?.disconnect();
      socketRef.current = null;
      cleanupCallMedia();
    },
    [cleanupCallMedia],
  );

  // Auto-accept: o morador tocou em "Atender" na notificação — o app
  // atende sozinho assim que a tela de chamada recebida aparece (o
  // socket já está ligado nessa altura). Corre uma só vez por
  // chamada: a ref é limpa antes de atender.
  useEffect(() => {
    if (
      incomingCall &&
      screen === 'incoming' &&
      pendingAutoAcceptRef.current === incomingCall.callId &&
      !accepting
    ) {
      pendingAutoAcceptRef.current = null;
      void acceptCall();
    }
  });

  // A chamada recebida toca (toque do sistema + vibração) enquanto
  // a tela de chamada está visível. A limpeza pára o toque ao
  // atender (incomingCall fica nulo), recusar, resolver a chamada
  // (incoming-call-resolved), terminar, sair ou desmontar — por
  // isso o toque nunca continua depois de atender nem toca duas
  // vezes (o nativo ignora um segundo arranque).
  useEffect(() => {
    if (incomingCall && screen === 'incoming') {
      startRingtone();
      return () => stopRingtone();
    }
    return undefined;
  }, [incomingCall, screen]);

  function onLoggedIn(jwt: string) {
    tokenRef.current = jwt;
    setToken(jwt);
    // Id do morador logado, para filtrar as chamadas dirigidas.
    void getSession(jwt)
      .then((session) => {
        userIdRef.current = session.userId;
        sessionRef.current = session;
      })
      .catch(() => {
        // Sem sessão, o toque mostra-se como antes.
      });
    connectCallSocket(jwt);
    // Uma chamada a frio já pode estar na tela: não a tapar.
    setScreen((current) => (current === 'incoming' ? 'incoming' : 'home'));
    // Push das chamadas recebidas (registo do token FCM). A
    // subscrição e a leitura da chamada inicial já foram feitas no
    // efeito de push a frio, antes da sessão — mas o app pode ter
    // sido lançado pela notificação e o morador ter entrado só agora:
    // reler a chamada inicial para a mostrar com o socket ligado.
    void registerCurrentPushToken(jwt);
    void getInitialPushCall().then((delivery) => {
      if (delivery) {
        handlePushDelivery(delivery);
      }
    });
  }

  /**
   * Aplica uma sessão nova depois da troca de imóvel (aba Mais ou
   * chamada de outro imóvel): token em memória, socket religado
   * com a sessão nova (as salas e o tenant do socket são os do
   * handshake), push registado no imóvel novo e sessão relida.
   */
  function applySwitchedSession(jwt: string) {
    tokenRef.current = jwt;
    setToken(jwt);
    socketRef.current?.disconnect();
    socketRef.current = null;
    setSignalingConnected(false);
    connectCallSocket(jwt);
    void registerCurrentPushToken(jwt);
    void getSession(jwt)
      .then((session) => {
        userIdRef.current = session.userId;
        sessionRef.current = session;
      })
      .catch(() => {
        // A sessão relê-se no próximo arranque; o token já vale.
      });
  }

  /**
   * Garante que a sessão atual é a do imóvel da chamada (seletor
   * de imóvel): chamada da residência com a sessão na casa de
   * temporada troca de sessão primeiro (POST /auth/switch para o
   * vínculo de morador desse imóvel), porque atender/recusar/
   * portão são presos ao tenant da sessão. Devolve `false` com
   * erro honesto na tela quando não há vínculo de morador nesse
   * imóvel ou a troca falha — nunca atende com a sessão errada.
   * Chamada sem `tenantId` (backend antigo) segue como antes.
   */
  async function ensureSessionForCall(
    call: IncomingCallEvent,
  ): Promise<boolean> {
    if (!call.tenantId) {
      return true;
    }
    if (sessionRef.current?.tenantId === call.tenantId) {
      return true;
    }
    const jwt = tokenRef.current;
    if (!jwt) {
      return true;
    }
    if (switchingForCallRef.current) {
      return false;
    }
    switchingForCallRef.current = true;
    try {
      // Sessão fresca: a lista de vínculos pode ter mudado desde o
      // arranque (e no arranque a frio pode nem ter chegado).
      const session = await getSession(jwt);
      userIdRef.current = session.userId;
      sessionRef.current = session;
      if (session.tenantId === call.tenantId) {
        return true;
      }
      const membership = (session.memberships ?? []).find(
        (candidate) =>
          candidate.tenantId === call.tenantId &&
          (candidate.role === 'resident' ||
            candidate.role === 'resident_owner'),
      );
      if (!membership) {
        setCallError(
          'Esta chamada é de outro imóvel e a sua conta já não tem acesso de morador a ele.',
        );
        return false;
      }
      const switched = await switchProperty(
        jwt,
        membership.tenantId,
        membership.role,
      );
      // Espelho otimista: o atendimento em fila não pode trocar
      // outra vez enquanto o GET /auth/me da sessão nova não chega.
      sessionRef.current = {
        ...session,
        tenantId: membership.tenantId,
        role: membership.role,
      };
      applySwitchedSession(switched.token);
      return true;
    } catch {
      setCallError(
        'Não foi possível trocar para o imóvel desta chamada. Verifique a conexão e tente novamente.',
      );
      return false;
    } finally {
      switchingForCallRef.current = false;
    }
  }

  async function acceptCall() {
    const call = incomingCall;
    if (!call) {
      return;
    }
    // Chamada de outro imóvel: trocar de sessão primeiro. Depois
    // da troca o socket religa com a sessão nova e o atendimento
    // fica em fila até ele ligar (mecanismo de sempre, abaixo).
    if (!(await ensureSessionForCall(call))) {
      return;
    }
    const socket = socketRef.current;
    // Sem socket ainda (arranque a frio, antes de a sessão
    // restaurar): pôr o atendimento em fila em vez de o perder — o
    // efeito de auto-accept dispara-o quando a sinalização ligar.
    // Antes, isto saía em silêncio e o auto-accept morria aqui: o
    // efeito já tinha limpo a ref e nada voltava a tentar.
    if (!socket) {
      pendingAutoAcceptRef.current = call.callId;
      setAcceptQueued(true);
      return;
    }
    // Socket ainda a ligar (arranque a frio): pôr o atendimento em
    // fila para correr sozinho quando a sinalização ligar (o efeito
    // de auto-accept dispara-o mal o socket ligue). Antes, o toque
    // em Atender antes do socket ligar falhava em silêncio.
    if (!socket.connected) {
      pendingAutoAcceptRef.current = call.callId;
      setAcceptQueued(true);
      return;
    }
    setAcceptQueued(false);
    setCallError(null);
    setCallEndMessage(null);
    setCallNotice(null);
    setGateResult(null);
    setGateError(null);
    setAccepting(true);
    acceptingRef.current = true;
    // Só o microfone é obrigatório: sem ele não há chamada; a
    // câmera negada atende só por voz (ver services/calls.ts).
    const permitted = await requestCallPermissions();
    if (!permitted) {
      setCallError(
        'A chamada precisa da permissão do microfone. A câmera é opcional: sem ela, a chamada é só por voz. Ative o microfone nas configurações do aparelho e tente novamente.',
      );
      setAccepting(false);
      acceptingRef.current = false;
      return;
    }
    let stream: MediaStream;
    let hasCamera: boolean;
    try {
      ({ stream, hasCamera } = await captureLocalMedia());
    } catch {
      setCallError(
        'Não foi possível usar o microfone. Verifique a permissão do microfone e tente novamente. A câmera é opcional: sem ela, a chamada é só por voz.',
      );
      setAccepting(false);
      acceptingRef.current = false;
      return;
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    // A câmera começa desligada (captureLocalMedia já desativa o
    // track); o estado só espelha isso para a tela da chamada.
    // Sem câmera, a tela mostra o controle como indisponível.
    setLocalVideoEnabled(false);
    setLocalCameraAvailable(hasCamera);
    socket.emit(
      'call-accept',
      { callId: call.callId },
      (ack: CallAck) => {
        setAccepting(false);
        acceptingRef.current = false;
        if (!ack.ok) {
          cleanupCallMedia();
          if (ack.code === 'already-answered') {
            // Outro morador atendeu primeiro: fechar a tela de
            // toque com um aviso breve, sem ficar preso a ligar.
            resolvedCallIdsRef.current.add(call.callId);
            void cancelIncomingCallNotification(call.callId);
            setIncomingCall(null);
            setCallNotice('A chamada foi atendida por outro morador.');
            setScreen('home');
            return;
          }
          if (ack.code === 'already-ended') {
            resolvedCallIdsRef.current.add(call.callId);
            void cancelIncomingCallNotification(call.callId);
            setIncomingCall(null);
            setScreen('home');
            return;
          }
          setCallError(ack.error ?? 'Não foi possível atender a chamada.');
          return;
        }
        activeCallRef.current = call;
        setActiveCall(call);
        setIncomingCall(null);
        setScreen('call');
        // A chamada foi aceite: manter o app vivo (ecrã aceso +
        // serviço em primeiro plano) até a chamada terminar.
        startCallKeepAlive();
      },
    );
  }

  async function declineCall() {
    const call = incomingCall;
    pendingAutoAcceptRef.current = null;
    setAcceptQueued(false);
    if (!call) {
      setIncomingCall(null);
      setScreen('home');
      return;
    }
    // Chamada de outro imóvel: trocar de sessão primeiro e recusar
    // por REST (o socket está a religar com a sessão nova). Se a
    // troca ou a recusa falhar, a tela fica com o erro honesto
    // para tentar outra vez — nunca finge que recusou.
    if (call.tenantId && sessionRef.current?.tenantId !== call.tenantId) {
      if (!(await ensureSessionForCall(call))) {
        return;
      }
      const jwt = tokenRef.current;
      if (jwt) {
        try {
          await declineCallRest(jwt, call.callId);
        } catch {
          setCallError(
            'Não foi possível recusar a chamada. Verifique a conexão e tente novamente.',
          );
          return;
        }
      }
      resolvedCallIdsRef.current.add(call.callId);
      void cancelIncomingCallNotification(call.callId);
      setIncomingCall(null);
      setScreen('home');
      return;
    }
    // Recusa local: uma leitura tardia da intenção guardada não
    // pode voltar a mostrar esta chamada.
    resolvedCallIdsRef.current.add(call.callId);
    void cancelIncomingCallNotification(call.callId);
    const socket = socketRef.current;
    if (socket) {
      socket.emit('call-decline', { callId: call.callId });
    }
    setIncomingCall(null);
    setScreen('home');
  }

  function hangupCall() {
    const call = activeCallRef.current;
    const socket = socketRef.current;
    if (call && socket) {
      socket.emit('call-hangup', { callId: call.callId });
    }
    endCallLocally('Chamada encerrada.');
  }

  // Liga/desliga a câmera do morador durante a chamada. Só muda
  // `enabled` no track de vídeo: não renegocia a ligação e o
  // visitante vê o vídeo aparecer/desaparecer. Chamada só por voz
  // (sem track de vídeo) não tem o que ligar: o controle já vem
  // desativado da tela e aqui nada muda.
  const toggleLocalCamera = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream || stream.getVideoTracks().length === 0) {
      return;
    }
    const next = !localVideoEnabled;
    // Preservar o estado do microfone ao mexer na câmera: ligar/
    // desligar vídeo nunca pode silenciar (nem reativar) a voz.
    const microphoneWasEnabled = isLocalMicrophoneEnabled(stream);
    setLocalCameraEnabled(stream, next);
    if (microphoneWasEnabled !== null) {
      setLocalMicrophoneEnabled(stream, microphoneWasEnabled);
    }
    setLocalVideoEnabled(next);
  }, [localVideoEnabled]);

  // Módulos do portão para o seletor durante a chamada: carregam
  // quando a chamada fica ativa, para o botão responder sem espera.
  // Falhar aqui não bloqueia nada — sem lista, o botão abre como
  // sempre (predefinido do ponto QR / módulo mais antigo).
  useEffect(() => {
    if (!activeCall || !token) {
      return;
    }
    let cancelled = false;
    void Promise.allSettled([listGateDevices(token), getSession(token)]).then(
      ([devicesOutcome, sessionOutcome]) => {
        if (cancelled) {
          return;
        }
        if (devicesOutcome.status === 'fulfilled') {
          setGateDevices(devicesOutcome.value);
        }
        if (sessionOutcome.status === 'fulfilled') {
          setGateTenantId(sessionOutcome.value.tenantId);
          void readLastGateDeviceId(sessionOutcome.value.tenantId).then(
            setLastGateDeviceId,
          );
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [activeCall, token]);

  async function openGateForCall(device?: GateDeviceView) {
    const call = activeCallRef.current;
    const jwt = tokenRef.current;
    if (!call || !jwt) {
      return;
    }
    setGateError(null);
    setGateResult(null);
    setChosenGateName(device?.name ?? null);
    setGateLoading(true);
    try {
      const result = await openGate(jwt, {
        callSessionId: call.callId,
        ...(device ? { gateDeviceId: device.id } : {}),
      });
      setGateResult(result);
      if (device && gateTenantId) {
        setLastGateDeviceId(device.id);
        void saveLastGateDeviceId(gateTenantId, device.id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError(
          device
            ? `Não foi possível abrir ${device.name}: verifique a chamada e o módulo.`
            : 'Não foi possível abrir o portão: verifique a chamada e o dispositivo.',
        );
      } else if (err instanceof ApiError && err.status === 404 && device) {
        setGateError(
          `Não foi possível abrir ${device.name}: o módulo já não existe neste imóvel.`,
        );
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  // Botão durante a chamada: 2+ módulos ativos mostram o seletor
  // (cancelar volta à chamada sem abrir nada); caso contrário abre
  // como sempre.
  function onOpenGateForCallPress() {
    if (activeGateDevices(gateDevices).length >= 2) {
      setGatePickerVisible(true);
      return;
    }
    void openGateForCall();
  }

  if (screen === 'loading') {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#00C9E8" />
      </View>
    );
  }

  // A chamada recebida passa à frente do login: a frio, a chamada
  // chega pelo push antes de a sessão estar restaurada (token null)
  // e o ramo do login escondia-a atrás da tela de login — tocar na
  // notificação abria o login em vez da chamada.
  if (screen === 'incoming' && incomingCall) {
    return (
      <IncomingCallScreen
        call={incomingCall}
        accepting={accepting}
        error={callError}
        status={
          acceptQueued ? 'Conectando ao servidor de chamadas…' : null
        }
        onAccept={() => void acceptCall()}
        onDecline={() => void declineCall()}
      />
    );
  }

  if (screen === 'call' && activeCall) {
    return (
      <>
      <CallScreen
        visitorName={activeCall.visitorName}
        unitCode={activeCall.unitCode}
        localStream={localStream}
        remoteStream={remoteStream}
        localVideoEnabled={localVideoEnabled}
        cameraAvailable={localCameraAvailable}
        onToggleCamera={toggleLocalCamera}
        gateResult={gateResult}
        chosenGateName={chosenGateName}
        gateError={gateError}
        gateLoading={gateLoading}
        onOpenGate={onOpenGateForCallPress}
        onHangup={hangupCall}
      />
      <GateDevicePicker
        visible={gatePickerVisible}
        devices={activeGateDevices(gateDevices)}
        lastDeviceId={lastGateDeviceId}
        onSelect={(device) => {
          setGatePickerVisible(false);
          void openGateForCall(device);
        }}
        onCancel={() => setGatePickerVisible(false)}
      />
      </>
    );
  }

  if (screen === 'login' || token === null) {
    return <LoginScreen onLoggedIn={onLoggedIn} />;
  }

  return (
    <View style={styles.homeRoot}>
      <HomeScreen
        token={token}
        signalingConnected={signalingConnected}
        onLogout={handleLogout}
        onSessionSwitched={applySwitchedSession}
      />
      {callNotice ? (
        <View style={styles.callNotice} pointerEvents="none">
          <Text style={styles.callNoticeText}>{callNotice}</Text>
        </View>
      ) : null}
    </View>
  );
}
