// ===========================================================================
// MoraVoz 2.0 — Cliente de sinalização WebRTC + WebRTC (apps/mobile)
// ===========================================================================
// Sinalização via Socket.IO no namespace `/calls` do backend
// (mesma origem da API), autenticada com o JWT do morador. A mídia é
// direta (P2P) entre morador e visitante, com STUN público do Google
// para atravessar NATs; antes de criar a ligação, o app busca
// credenciais TURN efémeras em GET /calls/turn-credentials e passa
// os iceServers devolvidos ao RTCPeerConnection (STUN primeiro,
// TURN a seguir) — o relay só entra quando o P2P direto não passa.
// Se a busca falhar, a ligação usa só o STUN: a chamada nunca morre
// por causa do TURN — ver `resolveIceServers` abaixo.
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
import { API_BASE_URL, getTurnCredentials, type TurnCredentialsResponse } from './api';

/** Servidores STUN públicos usados para descobrir o endereço da mídia. */
export const ICE_SERVERS: readonly { urls: string }[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

/**
 * Tempo máximo à espera das credenciais TURN antes de cair para o
 * STUN estático. O backend gratuito pode demorar ~60 s a acordar
 * depois de dormir — a chamada não pode esperar por isso.
 */
const TURN_FETCH_TIMEOUT_MS = 3000;

/** Um servidor ICE pronto a passar ao RTCPeerConnection. */
export interface ResolvedIceServer {
  readonly urls: string | string[];
  readonly username?: string;
  readonly credential?: string;
}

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
function normalizeIceServers(body: unknown): ResolvedIceServer[] | null {
  if (!Array.isArray(body) || body.length === 0) {
    return null;
  }
  const servers: ResolvedIceServer[] = [];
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
): Promise<ResolvedIceServer[]> {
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

/** Chamada a tocar, anunciada pelo gateway na sala do condomínio. */
export interface IncomingCallEvent {
  /**
   * Imóvel da chamada (seletor de imóvel): quando difere do tenant
   * da sessão, o app troca de sessão antes de atender/recusar.
   * Ausente em backends antigos (a chamada é do imóvel da sessão).
   */
  readonly tenantId?: string | null;
  readonly callId: string;
  readonly roomId: string;
  readonly visitorName: string;
  readonly unitCode: string;
  readonly organizationName: string;
  /** Morador-alvo da chamada dirigida legada (nulo = chamada para a unidade). */
  readonly targetUserId: string | null;
  /** Unidade chamada (só no evento do socket; o push não o traz). */
  readonly targetUnitId?: string | null;
  /**
   * Quem está a tocar (só no evento do socket): todos os moradores
   * da unidade que podem atender. O servidor já só emite para
   * eles; o app confirma antes de mostrar o toque.
   */
  readonly targetUserIds?: readonly string[];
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
  /**
   * `already-answered`: outro morador atendeu primeiro (passo 5) —
   * o app fecha a tela de toque com um aviso breve em vez de ficar
   * preso a ligar. `already-ended`: a chamada já terminou.
   */
  readonly code?: 'already-answered' | 'already-ended';
  /** Recusa registada; a chamada continua a tocar nos outros. */
  readonly stillRinging?: boolean;
}

/** Liga o morador ao gateway de sinalização com o JWT da sessão. */
export function connectResidentCallSocket(token: string): Socket {
  return io(`${API_BASE_URL}/calls`, {
    auth: { token },
    transports: ['websocket', 'polling'],
  });
}

/**
 * Pede as permissões da chamada no Android: o microfone é
 * obrigatório e a câmera é opcional. Os pedidos são separados e
 * por esta ordem — primeiro o microfone (negado, a chamada não
 * atende e nem vale pedir o resto), depois a câmera (negada, a
 * chamada atende só por voz; ver `captureLocalMedia`). Devolve
 * `true` quando o microfone está autorizado. No iOS as
 * permissões são pedidas pelo sistema na primeira chamada a
 * `getUserMedia` (os textos estão no Info.plist do projeto) e a
 * captura trata a câmera negada com o mesmo fallback só de voz.
 */
export async function requestCallPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }
  const microphone = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
  );
  if (microphone !== PermissionsAndroid.RESULTS.GRANTED) {
    return false;
  }
  // Câmera opcional: o resultado não entra na decisão — negada, a
  // chamada segue só por voz e a tela mostra a câmera como
  // indisponível, em vez de bloquear o atendimento.
  await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.CAMERA);
  // Android 13+: a notificação da chamada em curso (serviço em
  // primeiro plano) precisa de POST_NOTIFICATIONS. Se for negada, a
  // chamada continua na mesma — só a notificação não aparece e o
  // serviço para-se a si próprio; por isso o resultado desta
  // permissão também não entra na decisão.
  if (Number(Platform.Version) >= 33) {
    await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
    );
  }
  return true;
}

/** Mídia local capturada para a chamada. */
export interface LocalMediaCapture {
  readonly stream: MediaStream;
  /**
   * `false` quando a chamada é só por voz (câmera negada ou
   * indisponível): a stream não tem track de vídeo e a tela tem
   * de mostrar o controle da câmera como indisponível.
   */
  readonly hasCamera: boolean;
}

/**
 * Captura o microfone e, se der, a câmera do aparelho. Tenta
 * vídeo+áudio primeiro; se falhar (câmera negada, ocupada ou
 * ausente), cai para só áudio — negar a câmera nunca bloqueia o
 * atendimento. Só falha de vez quando nem o microfone se consegue
 * capturar, e é aí que quem chama mostra o erro. Sem track de
 * áudio a stream não serve (chamada muda), por isso uma captura
 * só de vídeo também cai para a tentativa só de áudio.
 */
export async function captureLocalMedia(): Promise<LocalMediaCapture> {
  try {
    const stream = (await mediaDevices.getUserMedia({
      video: true,
      audio: true,
    })) as unknown as MediaStream;
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Captura sem microfone.');
    }
    // A câmera do morador começa DESLIGADA: o visitante só vê o
    // morador quando ele escolher ligar a câmera. O track existe
    // mas desativado, por isso ligar/desligar é só `enabled` e não
    // precisa de renegociar a ligação.
    setLocalCameraEnabled(stream, false);
    // Microfone independente da câmera: reafirmar o áudio ligado
    // depois de desligar o vídeo. Em alguns aparelhos o track de
    // áudio capturado junto com o vídeo fica mudo para o visitante
    // enquanto a câmera está desligada (bug confirmado em
    // 16/12/2026: só ouvia o morador ao abrir a câmera).
    setLocalMicrophoneEnabled(stream, true);
    return { stream, hasCamera: stream.getVideoTracks().length > 0 };
  } catch {
    const stream = (await mediaDevices.getUserMedia({
      video: false,
      audio: true,
    })) as unknown as MediaStream;
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Captura sem microfone.');
    }
    return { stream, hasCamera: false };
  }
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
 * Estado real do microfone local: `true` se todos os tracks de
 * áudio estão ativos, `false` se algum está silenciado e `null`
 * quando a stream não tem track de áudio (a tela mostra então o
 * controle como indisponível, em vez de fingir um estado).
 */
export function isLocalMicrophoneEnabled(
  stream: MediaStream,
): boolean | null {
  const tracks = stream.getAudioTracks();
  if (tracks.length === 0) {
    return null;
  }
  return tracks.every((track) => track.enabled);
}

/**
 * Silencia ou reativa o microfone do morador durante a chamada.
 * Só muda `enabled` nos tracks de áudio locais — como na câmara,
 * não renegocia a ligação nem toca na sinalização; do lado do
 * visitante o áudio fica mudo. Devolve o estado lido de volta dos
 * tracks (ver `isLocalMicrophoneEnabled`) para a tela refletir o
 * que ficou aplicado, e não apenas o que foi pedido.
 */
export function setLocalMicrophoneEnabled(
  stream: MediaStream,
  enabled: boolean,
): boolean | null {
  for (const track of stream.getAudioTracks()) {
    track.enabled = enabled;
  }
  return isLocalMicrophoneEnabled(stream);
}

/**
 * Cria a ligação WebRTC (P2P direto, com TURN como fallback). Antes
 * de criar a ligação, busca as credenciais TURN efémeras do backend
 * com o JWT da sessão e passa os iceServers devolvidos ao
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
  token?: string | null,
): Promise<RTCPeerConnection> {
  const iceServers = token
    ? await resolveIceServers(() => getTurnCredentials(token))
    : [...ICE_SERVERS];
  const pc = new RTCPeerConnection({ iceServers });
  // Áudio primeiro, vídeo depois: a voz é o canal principal da
  // chamada e nunca deve depender do track de vídeo (que começa
  // desligado) para ser negociada/enviada.
  for (const track of [
    ...localStream.getAudioTracks(),
    ...localStream.getVideoTracks(),
  ]) {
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
