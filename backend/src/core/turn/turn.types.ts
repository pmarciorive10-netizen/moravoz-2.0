/**
 * Credenciais TURN efémeras (Cloudflare Realtime TURN).
 *
 * Formato consumido pelo app móvel (`getTurnCredentials`) e pela guest
 * page (`getGuestTurnCredentials`): o primeiro `iceServer` é sempre o
 * STUN do Google; os TURN vêm a seguir quando configurados; sem TURN
 * configurado, a resposta traz só o STUN. `ttlSeconds` é o TTL pedido
 * à Cloudflare para as credenciais (sem TURN, é só informativo).
 */

/** STUN público usado para descobrir o endereço da mídia (sempre primeiro). */
export const GOOGLE_STUN_URL = 'stun:stun.l.google.com:19302';

/** Resposta STUN-only (sem TURN configurado ou com falha na Cloudflare). */
export const STUN_ONLY_ICE_SERVERS: readonly TurnIceServer[] = Object.freeze([
  { urls: GOOGLE_STUN_URL },
]);

/** Um servidor ICE devolvido por GET /calls/turn-credentials. */
export interface TurnIceServer {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/** Resposta de GET /calls/turn-credentials e GET /guest/turn-credentials. */
export interface TurnCredentialsResponse {
  readonly iceServers: readonly TurnIceServer[];
  readonly ttlSeconds: number;
}

const MAX_ICE_SERVERS = 8;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function normalizeUrls(value: unknown): string | readonly string[] | null {
  if (isNonEmptyString(value)) {
    return value;
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => isNonEmptyString(item))
  ) {
    return Object.freeze([...(value as string[])]);
  }
  return null;
}

/**
 * Valida e normaliza a resposta da API da Cloudflare
 * (`POST /v1/turn/keys/{keyId}/credentials/generate-ice-servers`).
 *
 * A resposta é `{ iceServers: [...] }`: a primeira entrada é STUN
 * (sem username/credential) e as seguintes são TURN (com username e
 * credential). Qualquer entrada malformada invalida a resposta toda —
 * o chamador cai para STUN-only em vez de entregar credenciais
 * duvidosas ao cliente. Nunca regista valores da resposta.
 */
export function parseCloudflareIceServers(
  body: unknown,
): readonly TurnIceServer[] | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const iceServers = (body as Record<string, unknown>)['iceServers'];
  if (!Array.isArray(iceServers) || iceServers.length === 0) {
    return null;
  }
  if (iceServers.length > MAX_ICE_SERVERS) {
    return null;
  }
  const normalized: TurnIceServer[] = [];
  for (const entry of iceServers) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return null;
    }
    const record = entry as Record<string, unknown>;
    const urls = normalizeUrls(record['urls']);
    if (urls === null) {
      return null;
    }
    const username = record['username'];
    const credential = record['credential'];
    if (username === undefined && credential === undefined) {
      normalized.push({ urls });
      continue;
    }
    if (!isNonEmptyString(username) || !isNonEmptyString(credential)) {
      return null;
    }
    normalized.push({ urls, username, credential });
  }
  return Object.freeze(normalized);
}
