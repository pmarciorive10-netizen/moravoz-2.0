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
// o app na tela de chamada recebida. A tela de chamada recebida toca
// o toque padrão do sistema em repetição com vibração (ver
// services/ringtone.ts) até atender, recusar ou a chamada expirar.
//
// A mídia é WebRTC direta (P2P) com o navegador do visitante. O
// visitante é quem inicia a oferta SDP (depois de receber
// `call-answered`); o morador responde com a resposta SDP.
// ===========================================================================

import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import type { Socket } from 'socket.io-client';
import {
  RTCIceCandidate,
  RTCSessionDescription,
  type MediaStream,
  type RTCPeerConnection,
} from 'react-native-webrtc';
import { ApiError, getSession, openGate, type GateOpenResult } from '../services/api';
import {
  clearSession,
  readToken,
  readTokenExpiresAt,
} from '../services/auth-storage';
import {
  answerOffer,
  captureLocalMedia,
  connectResidentCallSocket,
  createPeerConnection,
  requestCallPermissions,
  setLocalCameraEnabled,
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
  registerCurrentPushToken,
  subscribeToPushCalls,
  unregisterCurrentPushToken,
} from '../services/push-notifications';
import {
  flushPendingCrashReport,
  setCrashContext,
} from '../services/crash-report';
import { LoginScreen } from '../features/auth/LoginScreen';
import { HomeScreen } from '../features/home/HomeScreen';
import { IncomingCallScreen } from '../features/calls/IncomingCallScreen';
import { CallScreen } from '../features/calls/CallScreen';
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
  const [callError, setCallError] = useState<string | null>(null);
  const [callEndMessage, setCallEndMessage] = useState<string | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // A câmara do morador começa desligada (ver services/calls.ts):
  // o visitante só vê o morador quando ele a ligar.
  const [localVideoEnabled, setLocalVideoEnabled] = useState(false);
  const [gateResult, setGateResult] = useState<GateOpenResult | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateLoading, setGateLoading] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const activeCallRef = useRef<IncomingCallEvent | null>(null);
  const tokenRef = useRef<string | null>(null);
  // Id do morador logado (de GET /auth/me): a chamada dirigida só
  // toca para o morador-alvo; enquanto a sessão ainda não chegou, o
  // toque mostra-se como antes (o banco bloqueia na mesma um
  // atendimento por outro morador).
  const userIdRef = useRef<string | null>(null);
  // Chamada recebida que lançou o app a partir da notificação push
  // (app fechado): fica pendente até o socket de sinalização ligar,
  // porque o toque por socket já passou quando o app estava fechado.
  const pendingPushCallRef = useRef<IncomingCallEvent | null>(null);
  // O morador tocou em "Atender" na notificação: quando a tela de
  // chamada recebida aparecer, o app atende sozinho (auto-accept).
  // Guarda o callId; é limpo antes de atender, para correr uma só vez.
  const pendingAutoAcceptRef = useRef<string | null>(null);

  const cleanupCallMedia = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    setLocalVideoEnabled(false);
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
      cleanupCallMedia();
      setScreen('home');
    },
    [cleanupCallMedia],
  );

  const handleLogout = useCallback(() => {
    const jwt = tokenRef.current;
    if (jwt) {
      // Apaga o token push no backend (best-effort): o aparelho
      // deixa de receber as chamadas deste morador.
      void unregisterCurrentPushToken(jwt);
    }
    stopCallKeepAlive();
    socketRef.current?.disconnect();
    socketRef.current = null;
    setSignalingConnected(false);
    cleanupCallMedia();
    activeCallRef.current = null;
    setActiveCall(null);
    setIncomingCall(null);
    pendingPushCallRef.current = null;
    pendingAutoAcceptRef.current = null;
    tokenRef.current = null;
    userIdRef.current = null;
    setToken(null);
    setScreen('login');
  }, [cleanupCallMedia]);

  /**
   * Mostra a tela de chamada recebida para um toque — do socket ou do
   * push (mesma regra nos dois caminhos). Chamada dirigida a outro
   * morador não toca aqui; um toque que já está no ecrã não duplica
   * (dedupe por `callId` — o push e o socket podem entregar a mesma
   * chamada com o app aberto). A notificação de chamada (se houver)
   * dá lugar à tela do app.
   */
  const showIncomingCall = useCallback((event: IncomingCallEvent) => {
    if (
      event.targetUserId &&
      userIdRef.current &&
      event.targetUserId !== userIdRef.current
    ) {
      return;
    }
    void cancelIncomingCallNotification(event.callId);
    setIncomingCall((current) => current ?? event);
    setScreen((current) =>
      current === 'home' || current === 'incoming' ? 'incoming' : current,
    );
  }, []);

  const connectCallSocket = useCallback(
    (jwt: string) => {
      if (socketRef.current) {
        return;
      }
      const socket = connectResidentCallSocket(jwt);
      socketRef.current = socket;
      socket.on('connect', () => {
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
      socket.on('disconnect', () => setSignalingConnected(false));
      socket.on('incoming-call', (event: IncomingCallEvent) => {
        showIncomingCall(event);
      });
      socket.on(
        'incoming-call-resolved',
        (event: IncomingCallResolvedEvent) => {
          void cancelIncomingCallNotification(event.callId);
          setIncomingCall((current) =>
            current && current.callId === event.callId ? null : current,
          );
          setScreen((current) => (current === 'incoming' ? 'home' : current));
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
              createPeerConnection(
                stream,
                (remote) => setRemoteStream(remote),
                (candidate) => {
                  socket.emit('call-signal', {
                    callId: call.callId,
                    type: 'ice-candidate',
                    data: candidate.toJSON(),
                  });
                },
              );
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
    [endCallLocally, showIncomingCall],
  );

  // Contexto enviado com o próximo relatório de crash (se houver).
  useEffect(() => {
    setCrashContext({ screen, inCall: activeCall !== null });
  }, [screen, activeCall]);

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
      if (saved && (!expiresAt || expiresAt > Date.now())) {
        tokenRef.current = saved;
        setToken(saved);
        // Id do morador logado, para filtrar as chamadas dirigidas.
        void getSession(saved)
          .then((session) => {
            userIdRef.current = session.userId;
          })
          .catch(() => {
            // Sem sessão, o toque mostra-se como antes.
          });
        connectCallSocket(saved);
        setScreen('home');
        // Push das chamadas recebidas (app fechado/em segundo plano):
        // regista o token FCM, subscreve as mensagens com o app aberto
        // e lê a chamada que lançou o app a partir da notificação.
        void registerCurrentPushToken(saved);
        subscribeToPushCalls((delivery) => {
          if (delivery.autoAccept) {
            pendingAutoAcceptRef.current = delivery.call.callId;
          }
          showIncomingCall(delivery.call);
        });
        void getInitialPushCall().then((delivery) => {
          if (cancelled || !delivery) {
            return;
          }
          const pending = delivery.call;
          if (delivery.autoAccept) {
            pendingAutoAcceptRef.current = pending.callId;
          }
          // O socket pode já estar ligado (arranque rápido): nesse
          // caso mostra-se já; senão fica pendente até o `connect`.
          if (socketRef.current?.connected) {
            showIncomingCall(pending);
          } else {
            pendingPushCallRef.current = pending;
          }
        });
      } else {
        await clearSession();
        setScreen('login');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectCallSocket, showIncomingCall]);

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
      })
      .catch(() => {
        // Sem sessão, o toque mostra-se como antes.
      });
    connectCallSocket(jwt);
    setScreen('home');
    // Push das chamadas recebidas (app fechado/em segundo plano).
    void registerCurrentPushToken(jwt);
    subscribeToPushCalls((delivery) => {
      if (delivery.autoAccept) {
        pendingAutoAcceptRef.current = delivery.call.callId;
      }
      showIncomingCall(delivery.call);
    });
  }

  async function acceptCall() {
    const call = incomingCall;
    const socket = socketRef.current;
    if (!call || !socket) {
      return;
    }
    setCallError(null);
    setCallEndMessage(null);
    setGateResult(null);
    setGateError(null);
    setAccepting(true);
    const permitted = await requestCallPermissions();
    if (!permitted) {
      setCallError(
        'A chamada precisa da permissão da câmara e do microfone. Ative nas definições do aparelho e tente de novo.',
      );
      setAccepting(false);
      return;
    }
    let stream: MediaStream;
    try {
      stream = await captureLocalMedia();
    } catch {
      setCallError(
        'Não foi possível usar a câmara e o microfone. Verifique as permissões e tente de novo.',
      );
      setAccepting(false);
      return;
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    // A câmara começa desligada (captureLocalMedia já desativa o
    // track); o estado só espelha isso para a tela da chamada.
    setLocalVideoEnabled(false);
    socket.emit(
      'call-accept',
      { callId: call.callId },
      (ack: CallAck) => {
        setAccepting(false);
        if (!ack.ok) {
          setCallError(ack.error ?? 'Não foi possível atender a chamada.');
          cleanupCallMedia();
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

  function declineCall() {
    const call = incomingCall;
    pendingAutoAcceptRef.current = null;
    if (call) {
      void cancelIncomingCallNotification(call.callId);
    }
    const socket = socketRef.current;
    if (call && socket) {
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

  // Liga/desliga a câmara do morador durante a chamada. Só muda
  // `enabled` no track de vídeo: não renegocia a ligação e o
  // visitante vê o vídeo aparecer/desaparecer.
  const toggleLocalCamera = useCallback(() => {
    const stream = localStreamRef.current;
    if (!stream) {
      return;
    }
    const next = !localVideoEnabled;
    setLocalCameraEnabled(stream, next);
    setLocalVideoEnabled(next);
  }, [localVideoEnabled]);

  async function openGateForCall() {
    const call = activeCallRef.current;
    const jwt = tokenRef.current;
    if (!call || !jwt) {
      return;
    }
    setGateError(null);
    setGateResult(null);
    setGateLoading(true);
    try {
      const result = await openGate(jwt, { callSessionId: call.callId });
      setGateResult(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError(
          'Não foi possível abrir o portão: verifique a chamada e o dispositivo.',
        );
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  if (screen === 'loading') {
    return (
      <View style={[styles.container, { justifyContent: 'center' }]}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  if (screen === 'login' || token === null) {
    return <LoginScreen onLoggedIn={onLoggedIn} />;
  }

  if (screen === 'incoming' && incomingCall) {
    return (
      <IncomingCallScreen
        call={incomingCall}
        accepting={accepting}
        error={callError}
        onAccept={() => void acceptCall()}
        onDecline={declineCall}
      />
    );
  }

  if (screen === 'call' && activeCall) {
    return (
      <CallScreen
        visitorName={activeCall.visitorName}
        unitCode={activeCall.unitCode}
        localStream={localStream}
        remoteStream={remoteStream}
        localVideoEnabled={localVideoEnabled}
        onToggleCamera={toggleLocalCamera}
        gateResult={gateResult}
        gateError={gateError}
        gateLoading={gateLoading}
        onOpenGate={() => void openGateForCall()}
        onHangup={hangupCall}
      />
    );
  }

  return (
    <HomeScreen
      token={token}
      signalingConnected={signalingConnected}
      onLogout={handleLogout}
    />
  );
}
