// ============================================================================
// MoraVoz 2.0 — Cliente HTTP do backend (apps/guest)
// ============================================================================
// Base da API em NEXT_PUBLIC_API_URL (injetada no build no Render).
// Em desenvolvimento local, o backend corre em http://localhost:3001.
// Nenhum segredo vive aqui: só a URL pública do backend.
// ============================================================================

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
).replace(/\/$/, '');

/** Tipo de imóvel do convite (GET /guest/invitations/:token). */
export type OrganizationType =
  | 'condominium'
  | 'residence'
  | 'seasonal_house';

/** Visão pública de um convite válido (GET /guest/invitations/:token). */
export interface InvitationView {
  readonly organizationName: string;
  readonly organizationSlug: string;
  readonly organizationType: OrganizationType;
  /**
   * Unidade do convite — `null` no QR ao nível do imóvel (o
   * visitante escolhe a unidade na página; ver `requiresUnitChoice`).
   */
  readonly unitId: string | null;
  readonly unitCode: string | null;
  readonly unitBlock: string | null;
  /** `true` quando o convite é do imóvel todo e o visitante tem de escolher a unidade. */
  readonly requiresUnitChoice: boolean;
  readonly status: 'approved';
  readonly expiresAt: string;
}

/** Unidade de um convite ao nível do imóvel (GET /guest/invitations/:token/units). */
export interface InvitationUnit {
  readonly id: string;
  readonly code: string;
  readonly block: string | null;
}

/** Rótulo de uma unidade: "101 — Bloco A", ou só "101" sem bloco. */
export function invitationUnitLabel(unit: InvitationUnit): string {
  return unit.block ? `${unit.code} — Bloco ${unit.block}` : unit.code;
}

/** Pedido de visita criado (POST /guest/visits). */
export interface VisitRequestCreated {
  readonly visitRequestId: string;
  readonly status: 'pending';
  readonly visitorName: string;
  readonly organizationName: string;
  readonly unitCode: string;
  readonly createdAt: string;
}

/** Resultado de POST /guest/access-code/open: mesma forma de POST /gate/open, mais `opened`. */
export interface AccessCodeOpenResult {
  readonly commandId: string;
  readonly gateDeviceId: string;
  readonly deviceCode: string;
  readonly status: 'device_offline' | 'dispatched';
  readonly result: 'device_offline' | 'dispatched';
  readonly resultCode: 'device_offline_no_mqtt' | null;
  readonly callSessionId: string | null;
  readonly message: string;
  readonly opened: boolean;
}

/** Chamada criada (POST /guest/calls). */
export interface CallCreated {
  readonly callId: string;
  readonly roomId: string;
  /** Token efémero de sessão — devolvido UMA só vez; nunca o guardes. */
  readonly guestSessionToken: string;
  readonly tenantId: string;
  readonly visitorName: string;
  readonly organizationName: string;
  readonly unitCode: string;
  readonly status: 'ringing';
  readonly createdAt: string;
  readonly ringTimeoutSeconds: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// ---------------------------------------------------------------------------
// Servidor a acordar (plano gratuito dorme após ~15 min sem uso)
// ---------------------------------------------------------------------------
//
// A primeira chamada depois do sono demora ~1 min a responder. Sem
// feedback, a página do visitante parecia travada. Duas peças:
// `warmUpBackend()` acorda o servidor logo que a página abre, e as
// chamadas de abertura/confirmação têm timeout generoso com erro
// próprio (`ApiTimeoutError`), nunca confundido com convite inválido.

/** Espera a partir da qual a UI avisa que o servidor está a acordar. */
export const SERVER_WAKING_AFTER_MS = 5_000;

/** Timeout das chamadas de abertura: cobre o acordar (~1 min) com margem. */
export const SERVER_REQUEST_TIMEOUT_MS = 90_000;

/**
 * O servidor não respondeu dentro do timeout. É um erro de ligação,
 * NÃO de credenciais: quem chama mostra "tente novamente", nunca
 * "convite inválido" (isso é só o 404 real do servidor).
 */
export class ApiTimeoutError extends Error {
  constructor() {
    super('O servidor demorou demais para responder.');
    this.name = 'ApiTimeoutError';
  }
}

let lastWarmUpAt = 0;

/**
 * GET /health sem credenciais, fire-and-forget: começa a acordar o
 * backend enquanto o visitante lê a página. No máximo uma
 * vez por minuto (montagens repetidas não fazem spam) e qualquer
 * falha é ignorada — a chamada a seguir trata do erro a sério.
 */
export function warmUpBackend(): void {
  const now = Date.now();
  if (now - lastWarmUpAt < 60_000) {
    return;
  }
  lastWarmUpAt = now;
  try {
    void fetch(`${API_BASE_URL}/health`, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
    }).catch(() => undefined);
  } catch {
    // Ambiente sem fetch (SSR/testes): acordar é só uma otimização.
  }
}

/** `fetch` com timeout: ao expirar, lança `ApiTimeoutError`. */
async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new ApiTimeoutError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** GET /guest/invitations/:token. Convite inválido/expirado responde 404. */
export async function getInvitation(token: string): Promise<InvitationView> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}`,
    {},
    SERVER_REQUEST_TIMEOUT_MS,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Convite inválido (HTTP ${res.status}).`);
  }
  return body as InvitationView;
}

/**
 * GET /guest/invitations/:token/units. Unidades do convite ao nível
 * do imóvel — só para convites com `requiresUnitChoice`; os outros
 * respondem com a lista vazia ou 404. Ordenadas pelo servidor.
 */
export async function getInvitationUnits(
  token: string,
): Promise<readonly InvitationUnit[]> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}/units`,
    {},
    SERVER_REQUEST_TIMEOUT_MS,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Unidades indisponíveis (HTTP ${res.status}).`,
    );
  }
  return (body as { units: readonly InvitationUnit[] }).units;
}

/** Disponibilidade da unidade para receber uma chamada (sem nomes). */
export interface UnitCallAvailability {
  readonly available: boolean;
}

/**
 * GET /guest/invitations/:token/availability?unitId=. A unidade tem
 * algum morador que pode atender? Desde o passo 5 o visitante não
 * escolhe morador nem vê nomes: a chamada toca em todos os
 * moradores da unidade. Convite ao nível do imóvel exige `unitId`.
 */
export async function getUnitAvailability(
  token: string,
  unitId?: string,
): Promise<UnitCallAvailability> {
  const query = unitId ? `?unitId=${encodeURIComponent(unitId)}` : '';
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}/availability${query}`,
    {},
    SERVER_REQUEST_TIMEOUT_MS,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Disponibilidade indisponível (HTTP ${res.status}).`,
    );
  }
  return body as UnitCallAvailability;
}

/**
 * POST /guest/access-code/open. Abre a porta de uma casa de temporada
 * com a senha da estadia. Senha errada/expirada/revogada responde 401;
 * demasiadas tentativas respondem 429. Sem módulo ligado, o resultado
 * é `device_offline` — o comando fica registado, mas a porta não abre.
 */
export async function openWithAccessCode(
  invitationToken: string,
  code: string,
): Promise<AccessCodeOpenResult> {
  const res = await fetch(`${API_BASE_URL}/guest/access-code/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invitationToken, code }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Abertura com a senha falhou (HTTP ${res.status}).`,
    );
  }
  return body as AccessCodeOpenResult;
}

/** Visão pública de um link de visitante válido (GET /guest/links/:token). */
export interface GuestLinkView {
  readonly organizationName: string;
  readonly unitCode: string;
  readonly visitorName: string;
  readonly validUntil: string;
}

/**
 * Resultado de POST /guest/links/:token/open: mesma forma de
 * POST /gate/open, mais `opened`.
 */
export interface GuestLinkOpenResult {
  readonly opened: boolean;
  readonly result: 'dispatched' | 'device_offline';
  readonly status: string;
}

/**
 * GET /guest/links/:token. Link inválido, expirado ou revogado
 * responde 404 (genérico, sem distinguir o motivo).
 */
export async function getGuestLink(token: string): Promise<GuestLinkView> {
  const res = await fetch(
    `${API_BASE_URL}/guest/links/${encodeURIComponent(token)}`,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Link inválido (HTTP ${res.status}).`);
  }
  return body as GuestLinkView;
}

/**
 * POST /guest/links/:token/open. Abre o portão com um link de
 * visitante. Link inválido, expirado, revogado ou esgotado responde
 * 401; demasiadas tentativas respondem 429. Sem módulo ligado, o
 * resultado é `device_offline` — o comando fica registado, mas a
 * porta não abre.
 */
export async function openGuestLink(
  token: string,
): Promise<GuestLinkOpenResult> {
  const res = await fetch(
    `${API_BASE_URL}/guest/links/${encodeURIComponent(token)}/open`,
    { method: 'POST' },
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Abertura com o link falhou (HTTP ${res.status}).`,
    );
  }
  return body as GuestLinkOpenResult;
}

/** POST /guest/calls. Cria uma chamada em ringing a partir de um convite válido. */
export async function createCall(
  token: string,
  visitorName: string,
  unitId?: string,
): Promise<CallCreated> {
  const res = await fetch(`${API_BASE_URL}/guest/calls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      visitorName,
      // Obrigatório no convite ao nível do imóvel; tem de coincidir
      // com a unidade do convite ao nível da unidade.
      unitId: unitId ?? undefined,
    }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Criação da chamada falhou (HTTP ${res.status}).`,
    );
  }
  return body as CallCreated;
}

/** POST /guest/visits. Regista o pedido de visita do convidado. */
export async function createVisitRequest(
  token: string,
  visitorName: string,
  unitId?: string,
): Promise<VisitRequestCreated> {
  const res = await fetch(`${API_BASE_URL}/guest/visits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      visitorName,
      // Obrigatório no convite ao nível do imóvel; tem de coincidir
      // com a unidade do convite ao nível da unidade.
      unitId: unitId ?? undefined,
    }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Pedido de visita falhou (HTTP ${res.status}).`,
    );
  }
  return body as VisitRequestCreated;
}

// ---------------------------------------------------------------------------
// Credenciais TURN (GET /guest/turn-credentials). Credenciais efémeras
// (HMAC, com TTL) para a ligação WebRTC usar o relay quando o P2P
// direto não passa. Endpoint público, preso ao token do convite —
// sem ele, o backend não devolve credenciais. O primeiro iceServer é
// sempre o STUN do Google; os TURN vêm a seguir quando configurados;
// sem TURN configurado, a resposta traz só o STUN.
// ---------------------------------------------------------------------------

/** Um servidor ICE devolvido por GET /guest/turn-credentials. */
export interface TurnIceServer {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/** Resposta de GET /guest/turn-credentials. */
export interface TurnCredentialsResponse {
  readonly iceServers: readonly TurnIceServer[];
  readonly ttlSeconds: number;
}

/** GET /guest/turn-credentials?token=… Credenciais TURN efémeras + STUN. */
export async function getGuestTurnCredentials(
  invitationToken: string,
): Promise<TurnCredentialsResponse> {
  const res = await fetch(
    `${API_BASE_URL}/guest/turn-credentials?token=${encodeURIComponent(invitationToken)}`,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Credenciais TURN indisponíveis (HTTP ${res.status}).`,
    );
  }
  return body as TurnCredentialsResponse;
}

/** Resultado de POST /guest/calls/:callId/photo. */
export interface VisitorPhotoSaved {
  readonly saved: boolean;
  readonly alreadySaved: boolean;
}

/**
 * POST /guest/calls/:callId/photo. Guarda a foto do visitante
 * capturada quando a chamada foi atendida, ligada ao registo da
 * chamada. Autentica com o token efémero da sessão da chamada (o
 * mesmo da sinalização). Quem chama ignora falhas: a foto nunca
 * pode afetar a chamada.
 */
export async function uploadVisitorPhoto(
  callId: string,
  guestSessionToken: string,
  photoDataUrl: string,
): Promise<VisitorPhotoSaved> {
  const res = await fetch(
    `${API_BASE_URL}/guest/calls/${encodeURIComponent(callId)}/photo`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestSessionToken, photoDataUrl }),
    },
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Foto do visitante recusada (HTTP ${res.status}).`,
    );
  }
  return body as VisitorPhotoSaved;
}
