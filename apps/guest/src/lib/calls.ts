// ===========================================================================
// MoraVoz 2.0 — Cliente de sinalização WebRTC + WebRTC (apps/guest)
// ===========================================================================
// Sinalização via Socket.IO no namespace `/calls` do backend
// (mesma origem da API, em NEXT_PUBLIC_API_URL). A mídia é direta
// (P2P) entre visitante e morador, com STUN público do Google para
// atravessar NATs; em redes móveis restritivas pode ser preciso TURN
// no futuro — ver docs/architecture/live-call.md.
//
// O servidor só entrega a sinalização (oferta/resposta SDP e ICE) ao
// outro participante da sala; nunca interpreta nem guarda o conteúdo.
// ===========================================================================

import { io, type Socket } from 'socket.io-client';
import { API_BASE_URL } from './api';

/** Servidores STUN públicos usados para descobrir o endereço da mídia. */
export const ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/** Eventos que o visitante recebe do gateway de sinalização. */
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

/** Liga o visitante ao gateway de sinalização com o token efémero. */
export function connectGuestCallSocket(
  guestSessionToken: string,
  callId: string,
): Socket {
  return io(`${API_BASE_URL}/calls`, {
    auth: { guestSessionToken, callId },
    transports: ['websocket', 'polling'],
  });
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
  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (remoteStream) {
      onRemoteStream(remoteStream);
    }
  };
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      onIceCandidate(event.candidate);
    }
  };
  return pc;
}
