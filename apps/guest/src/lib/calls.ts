// ===========================================================================
// MoraVoz 2.0 — Cliente de sinalização WebRTC + WebRTC (apps/guest)
// ===========================================================================
// Sinalização via Socket.IO no namespace `/calls` do backend
// (mesma origem da API, em NEXT_PUBLIC_API_URL). A mídia é direta
// (P2P) entre visitante e morador, com STUN público do Google para
// atravessar NATs; antes de criar a ligação, a página busca
// credenciais TURN efémeras em GET /guest/turn-credentials (com o
// token do convite) e passa os iceServers devolvidos ao
// RTCPeerConnection (STUN primeiro, TURN a seguir) — o relay só
// entra quando o P2P direto não passa. Se a busca falhar, a ligação
// usa só o STUN: a chamada nunca morre por causa do TURN — ver
// `resolveIceServers` abaixo.
//
// O servidor só entrega a sinalização (oferta/resposta SDP e ICE) ao
// outro participante da sala; nunca interpreta nem guarda o conteúdo.
// ===========================================================================

import { io, type Socket } from 'socket.io-client';
import {
  API_BASE_URL,
  getGuestTurnCredentials,
  type TurnCredentialsResponse,
} from './api';

/** Servidores STUN públicos usados para descobrir o endereço da mídia. */
export const ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/**
 * Tempo máximo à espera das credenciais TURN antes de cair para o
 * STUN estático. O backend gratuito pode demorar ~60 s a acordar
 * depois de dormir — a chamada não pode esperar por isso.
 */
const TURN_FETCH_TIMEOUT_MS = 3000;

/**
 * Resolve a `null` se a promessa não terminar em `ms`. A promessa
 * original continua em segundo plano; só o resultado é ignorado.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

/**
 * Valida e normaliza os iceServers da resposta de credenciais.
 * Qualquer entrada malformada rejeita a resposta inteira: um
 * servidor TURN inválido podia quebrar a recolha de ICE, e cair
 * para o STUN estático é sempre seguro. Devolve `null` quando a
 * resposta não traz uma lista utilizável.
 */
function normalizeIceServers(body: unknown): RTCIceServer[] | null {
  if (!Array.isArray(body) || body.length === 0) {
    return null;
  }
  const servers: RTCIceServer[] = [];
  for (const entry of body) {
    if (typeof entry !== 'object' || entry === null) {
      return null;
    }
    const urls = (entry as { urls?: unknown }).urls;
    const normalizedUrls =
      typeof urls === 'string' && urls.length > 0
        ? urls
        : Array.isArray(urls) &&
            urls.length > 0 &&
            urls.every((url) => typeof url === 'string' && url.length > 0)
          ? [...urls]
          : null;
    if (normalizedUrls === null) {
      return null;
    }
    const username = (entry as { username?: unknown }).username;
    const credential = (entry as { credential?: unknown }).credential;
    servers.push({
      urls: normalizedUrls,
      ...(typeof username === 'string' ? { username } : {}),
      ...(typeof credential === 'string' ? { credential } : {}),
    });
  }
  return servers;
}

/**
 * Busca os iceServers do backend (STUN + TURN quando configurado).
 * Qualquer falha — rede, 404/503 (endpoint ainda não publicado),
 * timeout de 3 s, resposta malformada — devolve o STUN estático:
 * a chamada NUNCA morre por causa do TURN.
 */
async function resolveIceServers(
  fetchCredentials: () => Promise<TurnCredentialsResponse>,
): Promise<RTCIceServer[]> {
  try {
    const credentials = await withTimeout(
      fetchCredentials(),
      TURN_FETCH_TIMEOUT_MS,
    );
    const servers = credentials
      ? normalizeIceServers(credentials.iceServers)
      : null;
    return servers ?? [...ICE_SERVERS];
  } catch {
    return [...ICE_SERVERS];
  }
}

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

/** Mídia local capturada para a chamada. */
export interface LocalMediaCapture {
  readonly stream: MediaStream;
  /**
   * `false` quando a chamada é só por voz (câmera negada ou
   * indisponível): a stream não tem track de vídeo e a página
   * mostra a prévia como "Sem câmera — só voz".
   */
  readonly hasCamera: boolean;
}

/**
 * Captura o microfone e, se der, a câmera do visitante. Tenta
 * vídeo+áudio primeiro; se falhar (câmera negada, ocupada ou
 * ausente), cai para só áudio — negar a câmera nunca bloqueia a
 * chamada. Só falha de vez quando nem o microfone se consegue
 * capturar, e é aí que quem chama mostra o erro. Sem track de
 * áudio a stream não serve (chamada muda), por isso uma captura
 * só de vídeo também cai para a tentativa só de áudio.
 */
export async function captureLocalMedia(): Promise<LocalMediaCapture> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: true,
      audio: true,
    });
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Captura sem microfone.');
    }
    return { stream, hasCamera: stream.getVideoTracks().length > 0 };
  } catch {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: true,
    });
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Captura sem microfone.');
    }
    return { stream, hasCamera: false };
  }
}

/**
 * Cria a ligação WebRTC (P2P direto, com TURN como fallback). Antes
 * de criar a ligação, busca as credenciais TURN efémeras do backend
 * com o token do convite e passa os iceServers devolvidos ao
 * RTCPeerConnection (STUN primeiro, TURN a seguir). Sem token, ou
 * quando a busca falha (ver `resolveIceServers`), usa só o STUN
 * estático. Os eventos de sinalização (oferta/resposta e ICE) são
 * entregues pelo chamador através do socket; esta função só gere a
 * mídia local e remota.
 */
export async function createPeerConnection(
  localStream: MediaStream,
  onRemoteStream: (stream: MediaStream) => void,
  onIceCandidate: (candidate: RTCIceCandidate) => void,
  invitationToken?: string | null,
): Promise<RTCPeerConnection> {
  const iceServers = invitationToken
    ? await resolveIceServers(() =>
        getGuestTurnCredentials(invitationToken),
      )
    : [...ICE_SERVERS];
  const pc = new RTCPeerConnection({ iceServers });
  // Áudio primeiro, vídeo depois (voz é o canal principal).
  for (const track of [
    ...localStream.getAudioTracks(),
    ...localStream.getVideoTracks(),
  ]) {
    pc.addTrack(track, localStream);
  }
  if (localStream.getVideoTracks().length === 0) {
    // Visitante só por voz (sem câmera): a oferta tem de trazer
    // mesmo assim uma linha de vídeo, só para receber. Sem ela, a
    // resposta do morador não tinha onde pôr o vídeo dele e o
    // visitante nunca o via, mesmo com a câmera do morador ligada.
    pc.addTransceiver('video', { direction: 'recvonly' });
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

// ---------------------------------------------------------------------------
// Foto do visitante (migration 0023): quando a chamada é atendida,
// a página captura UM fotograma da própria câmara do visitante e
// guarda-o no registo da chamada, para o histórico do imóvel. A
// captura é local (canvas), comprimida no navegador e enviada à
// parte da mídia WebRTC — nunca atrasa o toque nem o atendimento,
// e qualquer falha (sem câmara, só áudio, canvas recusado) devolve
// `null` e a chamada segue sem foto.
// ---------------------------------------------------------------------------

/** Largura máxima da foto guardada: um rosto reconhecível, não um cartaz. */
const VISITOR_PHOTO_MAX_WIDTH = 480;

/** Qualidade JPEG da foto: dezenas de KB por chamada. */
const VISITOR_PHOTO_JPEG_QUALITY = 0.72;

/** Tempo máximo à espera de um fotograma utilizável da câmara. */
const VISITOR_PHOTO_FRAME_TIMEOUT_MS = 3000;

/**
 * Captura um fotograma do stream local como data URL JPEG
 * (largura máxima 480 px, qualidade 0,72). Devolve `null` quando
 * não há track de vídeo ativo (câmara negada ou só áudio), quando
 * nenhum fotograma chega a tempo ou quando o canvas falha — quem
 * chama trata `null` como "sem foto" e segue a chamada.
 */
export async function captureVisitorPhotoDataUrl(
  localStream: MediaStream,
): Promise<string | null> {
  const videoTrack = localStream.getVideoTracks()[0];
  if (!videoTrack || videoTrack.readyState !== 'live' || !videoTrack.enabled) {
    return null;
  }
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = localStream;
  try {
    await withTimeout(video.play(), VISITOR_PHOTO_FRAME_TIMEOUT_MS);
    // Espera um fotograma com dimensões reais (a câmara já está a
    // correr desde o toque, por isso normalmente é imediato).
    const deadline = Date.now() + VISITOR_PHOTO_FRAME_TIMEOUT_MS;
    while (
      (video.videoWidth === 0 || video.videoHeight === 0) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const scale = Math.min(1, VISITOR_PHOTO_MAX_WIDTH / video.videoWidth);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      return null;
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL(
      'image/jpeg',
      VISITOR_PHOTO_JPEG_QUALITY,
    );
    return dataUrl.startsWith('data:image/jpeg;base64,') ? dataUrl : null;
  } catch {
    return null;
  } finally {
    video.srcObject = null;
  }
}
