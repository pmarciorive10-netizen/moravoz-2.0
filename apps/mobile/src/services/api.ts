// ===========================================================================
// MoraVoz 2.0 — Cliente HTTP do backend (apps/mobile)
// ===========================================================================
// Base da API: URL pública do backend de TESTE. Não é segredo — é o
// endereço público do backend. Em produção, esta constante passa a
// apontar para a URL de produção (o app ainda não lê variáveis de
// ambiente de build; ver docs/architecture/live-call.md).
// ===========================================================================

export const API_BASE_URL = 'https://moravoz-backend.onrender.com';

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

export interface PendingVisit {
  readonly id: string;
  readonly visitorName: string;
  readonly status: 'pending';
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly createdAt: string;
}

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
  if (typeof body !== 'object' || body === null) {
    return false;
  }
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

/**
 * POST /mobile/push-token. Regista o token FCM do aparelho para o
 * backend enviar a notificação de chamada recebida com o app fechado
 * ou em segundo plano. O token nunca é guardado localmente: o
 * Firebase gera-o e renova-o, e o app volta a enviá-lo quando muda.
 */
export async function registerPushToken(
  token: string,
  pushToken: string,
  platform: 'android' | 'ios',
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/mobile/push-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ token: pushToken, platform }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Registo do token push falhou (HTTP ${res.status}).`,
    );
  }
}

/**
 * DELETE /mobile/push-token. Apaga o token push do morador (logout):
 * sem `pushToken`, apaga todos os tokens do utilizador; com ele,
 * apaga só esse aparelho. Best-effort: o logout nunca falha por isto.
 */
export async function unregisterPushToken(
  token: string,
  pushToken?: string,
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/mobile/push-token`, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(
      pushToken === undefined ? {} : { token: pushToken },
    ),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Remoção do token push falhou (HTTP ${res.status}).`,
    );
  }
}

/**
 * POST /mobile/calls/:callId/decline. Recusa uma chamada a tocar a
 * partir do botão "Recusar" da notificação, sem precisar de abrir o
 * app nem de ligar o socket. Devolve se a chamada foi recusada
 * (`declined: false` quando já tinha terminado).
 */
export async function declineCall(
  token: string,
  callId: string,
): Promise<{ declined: boolean }> {
  const res = await fetch(
    `${API_BASE_URL}/mobile/calls/${encodeURIComponent(callId)}/decline`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Recusa da chamada falhou (HTTP ${res.status}).`,
    );
  }
  return body as { declined: boolean };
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
