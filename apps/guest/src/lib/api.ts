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

/** Morador da unidade de um convite (GET /guest/invitations/:token/residents). */
export interface UnitResident {
  readonly userId: string;
  readonly fullName: string;
  readonly role: string;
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

async function readJsonSafe(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** GET /guest/invitations/:token. Convite inválido/expirado responde 404. */
export async function getInvitation(token: string): Promise<InvitationView> {
  const res = await fetch(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}`,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Convite inválido (HTTP ${res.status}).`);
  }
  return body as InvitationView;
}

/** GET /guest/invitations/:token/residents. Quem pode atender a chamada da unidade. */
export async function getUnitResidents(
  token: string,
): Promise<readonly UnitResident[]> {
  const res = await fetch(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}/residents`,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Moradores indisponíveis (HTTP ${res.status}).`,
    );
  }
  return (body as { residents: readonly UnitResident[] }).residents;
}

/**
 * GET /guest/invitations/:token/units. Unidades do convite ao nível
 * do imóvel — só para convites com `requiresUnitChoice`; os outros
 * respondem com a lista vazia ou 404. Ordenadas pelo servidor.
 */
export async function getInvitationUnits(
  token: string,
): Promise<readonly InvitationUnit[]> {
  const res = await fetch(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}/units`,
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

/**
 * GET /guest/invitations/:token/units/:unitId/residents. Quem pode
 * atender a chamada da unidade escolhida no convite ao nível do
 * imóvel — a mesma forma de GET .../residents.
 */
export async function getUnitResidentsForUnit(
  token: string,
  unitId: string,
): Promise<readonly UnitResident[]> {
  const res = await fetch(
    `${API_BASE_URL}/guest/invitations/${encodeURIComponent(token)}/units/${encodeURIComponent(unitId)}/residents`,
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Moradores indisponíveis (HTTP ${res.status}).`,
    );
  }
  return (body as { residents: readonly UnitResident[] }).residents;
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
  residentUserId?: string,
  unitId?: string,
): Promise<CallCreated> {
  const res = await fetch(`${API_BASE_URL}/guest/calls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      visitorName,
      residentUserId: residentUserId ?? undefined,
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
