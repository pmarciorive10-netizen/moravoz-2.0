// ============================================================================
// MoraVoz 2.0 — Cliente HTTP do backend (apps/web)
// ============================================================================
// Base da API em NEXT_PUBLIC_API_URL (injetada no build no Render).
// Em desenvolvimento local, o backend corre em http://localhost:3001.
// Nenhum segredo vive aqui: só a URL pública do backend.
//
// Sessão longa (refresh token): o access token expira ao fim de 15
// min, mas a sessão NÃO acaba — `refreshStoredSession()` troca o
// refresh token guardado por um access token novo (e um refresh token
// novo, por rotação). As chamadas autenticadas (`getSession`,
// `listPendingVisits`, `openGate`) repetem o pedido original uma vez
// depois de um 401, com o token renovado. O refresh corre em
// single-flight (uma só tentativa de cada vez): dois refreshes
// concorrentes com o mesmo token fariam o segundo cair na deteção de
// reutilização do backend e revogar a família. Quando o refresh falha
// com 401, a sessão guardada é apagada e o painel volta ao login.
// ============================================================================

import {
  clearSession as clearStoredSession,
  readRefreshToken,
  saveSession as saveStoredSession,
} from './auth';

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
  /** Refresh token opaco (ausente quando o registo na base falhou). */
  readonly refreshToken?: string;
  readonly tokenType: string;
  readonly expiresInSeconds: number;
  readonly user: LoginUser;
}

export interface RefreshSuccessBody {
  readonly token: string;
  readonly refreshToken: string;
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

// ---------------------------------------------------------------------------
// Refresh da sessão (single-flight)
// ---------------------------------------------------------------------------

type AccessTokenListener = (token: string) => void;

const accessTokenListeners = new Set<AccessTokenListener>();
let inFlightRefresh: Promise<string> | null = null;

/**
 * Regista um ouvinte chamado sempre que o access token é renovado
 * (novo token como argumento). O painel usa-o para atualizar a hora
 * de validade da sessão. Devolve a função para cancelar a subscrição.
 */
export function onAccessTokenRefreshed(
  listener: AccessTokenListener,
): () => void {
  accessTokenListeners.add(listener);
  return () => {
    accessTokenListeners.delete(listener);
  };
}

/** POST /auth/refresh. Troca um refresh token por tokens novos. */
export async function refreshSession(
  refreshToken: string,
): Promise<RefreshSuccessBody> {
  const res = await fetch(`${API_BASE_URL}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Renovação da sessão falhou (HTTP ${res.status}).`);
  }
  return body as RefreshSuccessBody;
}

/**
 * Renova a sessão com o refresh token guardado (single-flight: as
 * chamadas concorrentes esperam pela mesma tentativa) e guarda os
 * tokens novos. Devolve o access token novo. Com 401, a sessão
 * guardada é apagada (o refresh token morreu — logout, reutilização
 * ou suspensão) e o erro propaga-se; com erro de rede, a sessão fica
 * como está e o chamador decide.
 */
export async function refreshStoredSession(): Promise<string> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }
  const attempt = (async (): Promise<string> => {
    const storedRefresh = readRefreshToken();
    if (!storedRefresh) {
      throw new ApiError(401, null, 'Sessão expirada.');
    }
    let body: RefreshSuccessBody;
    try {
      body = await refreshSession(storedRefresh);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearStoredSession();
      }
      throw err;
    }
    saveStoredSession(body.token, body.expiresInSeconds, body.refreshToken);
    for (const listener of accessTokenListeners) {
      listener(body.token);
    }
    return body.token;
  })();
  inFlightRefresh = attempt;
  try {
    return await attempt;
  } finally {
    inFlightRefresh = null;
  }
}

/**
 * Executa um pedido autenticado; perante 401, renova a sessão uma
 * vez e repete o pedido com o token novo. Se a renovação falhar, o
 * 401 da renovação é o erro que sai (sessão morta -> login).
 */
async function withAuthRetry<T>(
  token: string,
  fn: (activeToken: string) => Promise<T>,
): Promise<T> {
  try {
    return await fn(token);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      const fresh = await refreshStoredSession();
      return fn(fresh);
    }
    throw err;
  }
}

/**
 * POST /auth/logout. Revoga a sessão de refresh no servidor — só a
 * família do token indicado, ou todas as sessões do utilizador neste
 * condomínio quando não se indica token. Best-effort no cliente: o
 * logout local nunca falha por isto (mas se responder 503, o refresh
 * token continua válido no servidor — ver docs).
 */
export async function logoutFromServer(
  token: string,
  refreshToken?: string,
): Promise<void> {
  const res = await fetch(`${API_BASE_URL}/auth/logout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(
      refreshToken === undefined ? {} : { refreshToken },
    ),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Logout falhou (HTTP ${res.status}).`);
  }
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
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Sessão inválida (HTTP ${res.status}).`);
    }
    return body as SessionView;
  });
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
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/gate/open`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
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
  });
}

/** GET /guest/visits. Lista os pedidos pendentes do condomínio. */
export async function listPendingVisits(
  token: string,
): Promise<readonly PendingVisit[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/guest/visits`, {
      headers: { Authorization: `Bearer ${activeToken}` },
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
  });
}
