import { createHash, randomBytes } from 'node:crypto';

/**
 * Regras do token efémero de sessão do visitante e da sala WebRTC
 * (fluxo de chamada ao vivo).
 *
 * - O token que o visitante recebe ao criar a chamada é um valor
 *   aleatório base64url (32 bytes ≈ 256 bits) devolvido UMA só vez na
 *   resposta de `POST /guest/calls`. Só o hash SHA-256 em hexadecimal
 *   (64 caracteres) fica guardado em
 *   `moravoz_core.call_sessions.guest_session_token_hash` — exatamente
 *   o mesmo formato já usado para os convites. O token puro nunca é
 *   armazenado nem devolvido depois.
 * - A sala WebRTC (`webrtc_room_id`) é `call-` + 24 caracteres
 *   hexadecimais aleatórios, dentro do formato aceite pela tabela
 *   (`^[a-zA-Z0-9._-]{12,128}$`).
 * - O toque expira ao fim de 60 segundos sem atendimento
 *   (`ringing` -> `missed`, `end_reason: 'timeout'`).
 */

/** Tempo máximo de toque sem atendimento (60 segundos). */
export const RING_TIMEOUT_MS = 60_000;

/** Gera um token efémero de sessão do visitante (32 bytes base64url). */
export function generateGuestSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Hash SHA-256 em hexadecimal (64 caracteres) do token de sessão. */
export function hashGuestSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Formato aceite para um token de sessão do visitante. */
export function isValidGuestSessionTokenFormat(token: unknown): token is string {
  return (
    typeof token === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(token)
  );
}

/** Gera um identificador de sala WebRTC (`call-` + 24 hex). */
export function generateWebrtcRoomId(): string {
  return `call-${randomBytes(12).toString('hex')}`;
}

/** Formato aceite pela tabela para `webrtc_room_id`. */
export function isValidWebrtcRoomId(roomId: unknown): roomId is string {
  return (
    typeof roomId === 'string' && /^[a-zA-Z0-9._-]{12,128}$/.test(roomId)
  );
}

/** Tipos de sinalização WebRTC relayados pelo gateway. */
export const SIGNAL_TYPES = ['offer', 'answer', 'ice-candidate'] as const;

export type SignalType = (typeof SIGNAL_TYPES)[number];

export function isSignalType(value: unknown): value is SignalType {
  return (
    typeof value === 'string' &&
    (SIGNAL_TYPES as readonly string[]).includes(value)
  );
}

/** Tamanho máximo aceite para um payload de sinalização (SDP/candidato). */
export const MAX_SIGNAL_PAYLOAD_CHARS = 16_000;

/**
 * Valida um payload de sinalização: tem de ser um objeto com `type`
 * (`offer`, `answer` ou `ice-candidate`) e `data` serializável em JSON
 * com menos de 16 000 caracteres. SDP e candidatos ICE passam como
 * dados opacos — o servidor nunca os interpreta, só os entrega ao
 * outro participante da mesma sala.
 */
export function isValidSignalPayload(payload: unknown): payload is {
  readonly type: SignalType;
  readonly data: unknown;
} {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const { type, data } = payload as { type?: unknown; data?: unknown };
  if (!isSignalType(type) || data === undefined) {
    return false;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(data) ?? '';
  } catch {
    return false;
  }
  return serialized.length > 0 && serialized.length <= MAX_SIGNAL_PAYLOAD_CHARS;
}

/** Motivos de encerramento aceites pela tabela `call_sessions`. */
export const CALL_END_REASONS = [
  'caller_hangup',
  'callee_hangup',
  'timeout',
  'rejected',
  'network_error',
  'system_canceled',
] as const;

export type CallEndReason = (typeof CALL_END_REASONS)[number];

export function isCallEndReason(value: unknown): value is CallEndReason {
  return (
    typeof value === 'string' &&
    (CALL_END_REASONS as readonly string[]).includes(value)
  );
}

/** Estado final de uma chamada a partir do estado atual e de quem desligou. */
export function endTransitionFor(
  currentStatus: string,
  hungUpBy: 'guest' | 'resident',
): { status: 'canceled' | 'ended'; endReason: CallEndReason } | null {
  if (currentStatus === 'ringing') {
    return {
      status: 'canceled',
      endReason: hungUpBy === 'guest' ? 'caller_hangup' : 'rejected',
    };
  }
  if (currentStatus === 'answered') {
    return {
      status: 'ended',
      endReason: hungUpBy === 'guest' ? 'caller_hangup' : 'callee_hangup',
    };
  }
  return null;
}
