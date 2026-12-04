// ============================================================================
// MoraVoz 2.0 — Cliente HTTP do backend (apps/web)
// ============================================================================
// Base da API em NEXT_PUBLIC_API_URL (injetada no build no Render).
// Em desenvolvimento local, o backend corre em http://localhost:3001.
// Nenhum segredo vive aqui: só a URL pública do backend.
// ============================================================================

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
).replace(/\/$/, '');

export type MembershipRole =
  | 'org_admin'
  | 'syndic'
  | 'doorman'
  | 'technician'
  | 'resident_owner'
  | 'resident'
  | 'dependent';

export interface LoginUser {
  readonly id: string;
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
}

export interface LoginSuccessBody {
  readonly token: string;
  readonly tokenType: string;
  readonly expiresInSeconds: number;
  readonly user: LoginUser;
}

export interface LoginMembershipChoice {
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
}

export interface TenantSelectionBody {
  readonly message: string;
  readonly memberships: readonly LoginMembershipChoice[];
}

export interface SessionView {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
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

function isTenantSelectionBody(body: unknown): body is TenantSelectionBody {
  if (typeof body !== 'object' || body === null) return false;
  const memberships = (body as { memberships?: unknown }).memberships;
  return Array.isArray(memberships);
}

/** POST /auth/login. Sem tenantId quando o utilizador tem um só vínculo. */
export async function login(
  email: string,
  password: string,
  tenantId?: string,
): Promise<LoginSuccessBody | TenantSelectionBody> {
  const res = await fetch(`${API_BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, tenantId: tenantId ?? undefined }),
  });
  const body = await readJsonSafe(res);
  if (res.status === 409 && isTenantSelectionBody(body)) {
    return body;
  }
  if (!res.ok) {
    throw new ApiError(res.status, body, `Login falhou (HTTP ${res.status}).`);
  }
  return body as LoginSuccessBody;
}

/** GET /auth/me. Devolve os dados da sessão validada no banco. */
export async function getSession(token: string): Promise<SessionView> {
  const res = await fetch(`${API_BASE_URL}/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Sessão inválida (HTTP ${res.status}).`);
  }
  return body as SessionView;
}

/** Pedido de visita pendente (GET /guest/visits). */
export interface PendingVisit {
  readonly id: string;
  readonly visitorName: string;
  readonly status: 'pending';
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly createdAt: string;
}

/** Resultado de POST /gate/open. */
export interface GateOpenResult {
  readonly commandId: string;
  readonly gateDeviceId: string;
  readonly deviceCode: string;
  readonly status: 'device_offline' | 'dispatched';
  readonly result: 'device_offline' | 'dispatched';
  readonly resultCode: 'device_offline_no_mqtt' | null;
  readonly callSessionId: string | null;
  readonly message: string;
}

/**
 * POST /gate/open. Regista o comando de abertura do portão na
 * auditoria. Sem dispositivo ligado, o resultado é `device_offline`
 * — o comando fica registado, mas o portão não abre.
 */
export async function openGate(
  token: string,
  body: { callSessionId?: string; gateDeviceId?: string },
): Promise<GateOpenResult> {
  const res = await fetch(`${API_BASE_URL}/gate/open`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const responseBody = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      responseBody,
      `Abertura do portão falhou (HTTP ${res.status}).`,
    );
  }
  return responseBody as GateOpenResult;
}

/** GET /guest/visits. Lista os pedidos pendentes do condomínio. */
export async function listPendingVisits(
  token: string,
): Promise<readonly PendingVisit[]> {
  const res = await fetch(`${API_BASE_URL}/guest/visits`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Visitas pendentes indisponíveis (HTTP ${res.status}).`,
    );
  }
  return (body as { visits: readonly PendingVisit[] }).visits;
}
