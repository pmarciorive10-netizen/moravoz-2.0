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
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly status: 'approved';
  readonly expiresAt: string;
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

/** POST /guest/calls. Cria uma chamada em ringing a partir de um convite válido. */
export async function createCall(
  token: string,
  visitorName: string,
  residentUserId?: string,
): Promise<CallCreated> {
  const res = await fetch(`${API_BASE_URL}/guest/calls`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token,
      visitorName,
      residentUserId: residentUserId ?? undefined,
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
): Promise<VisitRequestCreated> {
  const res = await fetch(`${API_BASE_URL}/guest/visits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, visitorName }),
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
