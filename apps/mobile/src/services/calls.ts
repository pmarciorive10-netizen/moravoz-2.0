// ===========================================================================
// MoraVoz 2.0 — Cliente de sinalização WebRTC + WebRTC (apps/mobile)
// ===========================================================================
// Sinalização via Socket.IO no namespace `/calls` do backend
// (mesma origem da API), autenticada com o JWT do morador. A mídia é
// direta (P2P) entre morador e visitante, com STUN público do Google
// para atravessar NATs; em redes móveis restritivas pode ser preciso
// TURN no futuro — ver docs/architecture/live-call.md.
//
// O servidor só entrega a sinalização (oferta/resposta SDP e ICE) ao
// outro participante da sala; nunca interpreta nem guarda o conteúdo.
//
// A chamada só funciona com o app aberto (primeiro plano) —
// exceto pelo push: com o app fechado ou em segundo plano, a chamada
// chega por FCM (ver services/push-notifications.ts) e abre a tela
// de chamada recebida; com o app aberto, o socket entrega o toque.
// ===========================================================================

import { PermissionsAndroid, Platform } from 'react-native';
import { io, type Socket } from 'socket.io-client';
import {
  mediaDevices,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
  type MediaStream,
} from 'react-native-webrtc';
import { API_BASE_URL } from './api';

/** Servidores STUN públicos usados para descobrir o endereço da mídia. */
export const ICE_SERVERS: readonly { urls: string }[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/** Chamada a tocar, anunciada pelo gateway na sala do condomínio. */
export interface IncomingCallEvent {
  readonly callId: string;
  readonly roomId: string;
  readonly visitorName: string;
  readonly unitCode: string;
  readonly organizationName: string;
  /** Morador-alvo da chamada dirigida (nulo = chamada para a unidade). */
  readonly targetUserId: string | null;
  readonly createdAt: string;
}

export interface CallAnsweredEvent {
  readonly callId: string;
  readonly roomId: string;
  readonly answeredBy: { readonly userId: string; readonly role: string };
}

export interface CallSignalEvent {
  readonly callId: string;
  readonly type: 'offer' | 'answer' | 'ice-candidate';
  readonly data: unknown;
}

export interface CallEndedEvent {
  readonly callId: string;
  readonly endReason: string;
}

export interface IncomingCallResolvedEvent {
  readonly callId: string;
  readonly status: string;
}

export interface CallAck {
  readonly ok: boolean;
  readonly error?: string;
}

/** Liga o morador ao gateway de sinalização com o JWT da sessão. */
export function connectResidentCallSocket(token: string): Socket {
  return io(`${API_BASE_URL}/calls`, {
    auth: { token },
    transports: ['websocket', 'polling'],
  });
}

/**
 * Pede as permissões de câmara e microfone no Android. No iOS as
 * permissões são pedidas pelo sistema na primeira chamada a
 * `getUserMedia` (os textos estão no Info.plist do projeto).
 */
export async function requestCallPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }
  const permissions = [
    PermissionsAndroid.PERMISSIONS.CAMERA,
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
  ];
  // Android 13+: a notificação da chamada em curso (serviço em
  // primeiro plano) precisa de POST_NOTIFICATIONS. Se for negada, a
  // chamada continua na mesma — só a notificação não aparece e o
  // serviço para-se a si próprio; por isso o resultado desta
  // permissão não entra na decisão.
  if (Number(Platform.Version) >= 33) {
    permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
  }
  const results = await PermissionsAndroid.requestMultiple(permissions);
  return (
    results[PermissionsAndroid.PERMISSIONS.CAMERA] ===
      PermissionsAndroid.RESULTS.GRANTED &&
    results[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] ===
      PermissionsAndroid.RESULTS.GRANTED
  );
}

/** Captura a câmara e o microfone do aparelho. */
export async function captureLocalMedia(): Promise<MediaStream> {
  const stream = (await mediaDevices.getUserMedia({
    video: true,
    audio: true,
  })) as unknown as MediaStream;
  // A câmara do morador começa DESLIGADA: o visitante só vê o
  // morador quando ele escolher ligar a câmara. O track existe
  // mas desativado, por isso ligar/desligar é só `enabled` e não
  // precisa de renegociar a ligação.
  setLocalCameraEnabled(stream, false);
  return stream;
}

/**
 * Liga ou desliga o vídeo local (câmara do morador). Só muda
 * `enabled` nos tracks de vídeo: não renegocia nem recria a
 * ligação; do lado do visitante o track fica mudo e o vídeo pára.
 */
export function setLocalCameraEnabled(
  stream: MediaStream,
  enabled: boolean,
): void {
  for (const track of stream.getVideoTracks()) {
    track.enabled = enabled;
  }
}

/**
 * Cria a ligação WebRTC direta (P2P). Os eventos de sinalização
 * (oferta/resposta e ICE) são entregues pelo chamador através do
 * socket; esta função só gere a mídia local e remota.
 */
export function createPeerConnection(
  localStream: MediaStream,
  onRemoteStream: (stream: MediaStream) => void,
  onIceCandidate: (candidate: RTCIceCandidate) => void,
): RTCPeerConnection {
  const pc = new RTCPeerConnection({ iceServers: [...ICE_SERVERS] });
  for (const track of localStream.getTracks()) {
    pc.addTrack(track, localStream);
  }
  // Os setters de eventos da lib não têm tipos declarados; os
  // parâmetros são anotados com a forma que a lib realmente emite.
  pc.ontrack = (event: { streams: readonly MediaStream[] }) => {
    const [remoteStream] = event.streams;
    if (remoteStream) {
      onRemoteStream(remoteStream);
    }
  };
  pc.onicecandidate = (event: { candidate: RTCIceCandidate | null }) => {
    if (event.candidate) {
      onIceCandidate(event.candidate);
    }
  };
  return pc;
}

/** Resposta SDP a uma oferta recebida. */
export async function answerOffer(
  pc: RTCPeerConnection,
  offer: RTCSessionDescription,
): Promise<RTCSessionDescription> {
  await pc.setRemoteDescription(offer);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  return answer;
}

export { RTCIceCandidate, RTCSessionDescription };
export type { MediaStream };
