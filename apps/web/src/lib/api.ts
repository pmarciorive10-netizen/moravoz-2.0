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
  saveRefreshToken,
  saveSession as saveStoredSession,
} from './auth';

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001'
).replace(/\/$/, '');

/**
 * Origem pública da página do visitante (QR / convite), em
 * NEXT_PUBLIC_GUEST_URL (injetada no build no Render). Em teste é
 * https://moravoz-guest.onrender.com; em produção tem de ser a
 * origem do guest-prod, definida no dashboard do Render (o fallback
 * aqui é o de teste).
 */
export const GUEST_BASE_URL = (
  process.env.NEXT_PUBLIC_GUEST_URL ?? 'https://moravoz-guest.onrender.com'
).replace(/\/$/, '');

export type MembershipRole =
  | 'org_admin'
  | 'syndic'
  | 'doorman'
  | 'technician'
  | 'resident_owner'
  | 'resident'
  | 'dependent';

/** Papel do proprietário (sem vínculo, âmbito global). */
export type GlobalAdminRole = 'global_admin';

export type AnyRole = MembershipRole | GlobalAdminRole;

export interface LoginUser {
  readonly id: string;
  /** `null` só para o proprietário (sem vínculo, âmbito global). */
  readonly tenantId: string | null;
  readonly role: AnyRole;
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
  /**
   * Nome do imóvel para a escolha no login (campos aditivos do
   * backend). Opcionais: um backend antigo não os manda e a página
   * mostra "Imóvel" — nunca o UUID do tenant/unidade.
   */
  readonly organizationName?: string | null;
  readonly unitCode?: string | null;
  readonly unitBlockLabel?: string | null;
}

export interface TenantSelectionBody {
  readonly message: string;
  readonly memberships: readonly LoginMembershipChoice[];
}

export interface SessionView {
  readonly userId: string;
  /** `null` só para o proprietário (sem vínculo, âmbito global). */
  readonly tenantId: string | null;
  readonly role: AnyRole;
  readonly unitId: string | null;
  /**
   * Perfil para exibição (campos aditivos de GET/PATCH /auth/me,
   * Pacote 2). Opcionais: um backend antigo não os manda e a UI
   * mostra genéricos ("Sua conta", "Imóvel") — nunca UUIDs.
   */
  readonly name?: string | null;
  readonly email?: string | null;
  readonly organizationName?: string | null;
  readonly unitCode?: string | null;
  readonly unitBlockLabel?: string | null;
}

/**
 * Normaliza o corpo de GET/PATCH /auth/me para `SessionView`,
 * aceitando os nomes alternativos que o backend possa usar para o
 * perfil (`fullName`, `organization.name`/`tenantName`). Os campos
 * de sessão originais passam intactos.
 */
function normalizeSessionView(body: unknown): SessionView {
  const raw = (typeof body === 'object' && body !== null ? body : {}) as Record<
    string,
    unknown
  >;
  const str = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() !== '' ? value : null;
  const organization =
    typeof raw.organization === 'object' && raw.organization !== null
      ? (raw.organization as Record<string, unknown>)
      : null;
  return {
    ...(raw as unknown as SessionView),
    name: str(raw.name) ?? str(raw.fullName),
    email: str(raw.email),
    organizationName:
      str(raw.organizationName) ??
      str(raw.tenantName) ??
      (organization ? str(organization.name) : null),
    unitCode: str(raw.unitCode),
    unitBlockLabel: str(raw.unitBlockLabel) ?? str(raw.unitBlock),
  };
}

/**
 * Código de erro estável do corpo de um `ApiError` (ex.:
 * `invalid_current_password`), venha ele em `error`, `code` ou
 * `message`. `null` quando o corpo não traz código reconhecível.
 */
export function apiErrorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body;
  if (typeof body === 'string') return body;
  if (typeof body !== 'object' || body === null) return null;
  const raw = body as Record<string, unknown>;
  for (const key of ['error', 'code', 'message']) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'object' && value !== null) {
      const nested = (value as Record<string, unknown>).code;
      if (typeof nested === 'string' && nested.trim() !== '') return nested;
    }
  }
  return null;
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
// feedback, o login parecia travado — e parecia senha errada. Duas
// peças: `warmUpBackend()` acorda o servidor logo que a página abre
// (enquanto a pessoa escreve), e o login tem timeout generoso com
// erro próprio (`ApiTimeoutError`), nunca confundido com 401.

/** Espera a partir da qual a UI avisa que o servidor está a acordar. */
export const SERVER_WAKING_AFTER_MS = 5_000;

/** Timeout do login: cobre o acordar (~1 min) com margem. */
export const LOGIN_TIMEOUT_MS = 90_000;

/**
 * Timeout das cargas principais dos painéis (sessão, listas do dono
 * e da gestão): o mesmo cobre-acordar do login. Sem ele, um backend
 * a dormir deixava o painel a "Carregando…" para sempre, sem erro
 * nem forma de tentar de novo. Só leituras (GET) e o refresh da
 * sessão levam timeout — mutações não são abortadas a meio.
 */
export const PANEL_TIMEOUT_MS = 90_000;

/**
 * O servidor não respondeu dentro do timeout. É um erro de ligação,
 * NÃO de credenciais: quem chama mostra "tente novamente", nunca
 * "email ou senha inválidos" (isso é só o 401 real do servidor).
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
 * backend enquanto a pessoa escreve o email/senha. No máximo uma
 * vez por minuto (montagens repetidas não fazem spam) e qualquer
 * falha é ignorada — o login a seguir trata do erro a sério.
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
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/refresh`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    },
    PANEL_TIMEOUT_MS,
  );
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

/**
 * POST /auth/login. Sem tenantId quando o utilizador tem um só vínculo.
 * `role`, quando indicado, pede a sessão nesse papel: o servidor só
 * aceita o vínculo se o utilizador tiver esse papel nele (409 com a
 * lista já filtrada por esse papel quando há vários vínculos).
 */
export async function login(
  email: string,
  password: string,
  tenantId?: string,
  role?: MembershipRole,
): Promise<LoginSuccessBody | TenantSelectionBody> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password,
        tenantId: tenantId ?? undefined,
        role: role ?? undefined,
      }),
    },
    LOGIN_TIMEOUT_MS,
  );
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
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/me`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Sessão inválida (HTTP ${res.status}).`);
    }
    return normalizeSessionView(body);
  });
}

/**
 * PATCH /auth/me {name}. Atualiza o nome de exibição da conta e
 * devolve o perfil (mesmo formato de GET /auth/me). 400 = nome
 * inválido.
 */
export async function updateProfileName(
  token: string,
  name: string,
): Promise<SessionView> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/me`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({ name }),
      },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Atualização do nome falhou (HTTP ${res.status}).`);
    }
    return normalizeSessionView(body);
  });
}

/**
 * POST /auth/change-password. Em sucesso, as outras sessões são
 * revogadas e esta continua ativa. Senha atual errada = 401 com
 * código `invalid_current_password` — esse 401 NÃO é sessão
 * expirada, por isso não passa pelo `withAuthRetry` genérico (que
 * tentaria refresh e repetiria o pedido, queimando o limite de
 * tentativas): só um 401 sem esse código (access token expirado)
 * renova a sessão e repete uma vez.
 */
export async function changePassword(
  token: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const attempt = async (activeToken: string): Promise<void> => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/change-password`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        // O refresh token identifica a família desta sessão para o
        // servidor a manter viva e revogar as outras. Se ele não a
        // reconhecer, revoga todas e devolve um refresh token novo
        // no corpo — guardá-lo é obrigatório para esta sessão não
        // morrer na próxima renovação.
        body: JSON.stringify({
          currentPassword,
          newPassword,
          refreshToken: readRefreshToken() ?? undefined,
        }),
      },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Troca de senha falhou (HTTP ${res.status}).`);
    }
    const replacement = (body as { refreshToken?: unknown } | null)
      ?.refreshToken;
    if (typeof replacement === 'string' && replacement !== '') {
      saveRefreshToken(replacement);
    }
  };
  try {
    await attempt(token);
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.status === 401 &&
      apiErrorCode(err) !== 'invalid_current_password'
    ) {
      const fresh = await refreshStoredSession();
      await attempt(fresh);
      return;
    }
    throw err;
  }
}

/**
 * POST /auth/logout-all. Encerra TODAS as sessões da conta,
 * incluindo esta: quem chama limpa a sessão local e volta ao login
 * em sucesso. Ao contrário do logout simples, aqui uma falha é
 * mostrada (a pessoa pediu para encerrar tudo e precisa saber se
 * não aconteceu).
 */
export async function logoutAllSessions(token: string): Promise<void> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/logout-all`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Sair de todos os aparelhos falhou (HTTP ${res.status}).`);
    }
  });
}

/**
 * GET /auth/me/export. Exporta os dados pessoais do próprio
 * utilizador (LGPD) em JSON. A foto do visitante vai só
 * referenciada, não embutida.
 */
export async function exportMyData(
  token: string,
): Promise<Record<string, unknown>> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/me/export`,
      { method: 'GET', headers: { Authorization: `Bearer ${activeToken}` } },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Exportação de dados falhou (HTTP ${res.status}).`);
    }
    return body as Record<string, unknown>;
  });
}

/**
 * POST /auth/delete-account. Exclui a própria conta com confirmação
 * por senha. Senha errada = 401 `invalid_current_password` (sem
 * refresh/retry, como na troca de senha); proprietário ou último
 * administrador = 409 com código próprio.
 */
export async function deleteMyAccount(
  token: string,
  password: string,
): Promise<void> {
  const attempt = async (activeToken: string): Promise<void> => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/delete-account`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({ password }),
      },
      PANEL_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Exclusão de conta falhou (HTTP ${res.status}).`);
    }
  };
  try {
    await attempt(token);
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.status === 401 &&
      apiErrorCode(err) !== 'invalid_current_password'
    ) {
      const fresh = await refreshStoredSession();
      await attempt(fresh);
      return;
    }
    throw err;
  }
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
  /** Nome do módulo que recebeu o comando (ausente em backends antigos). */
  readonly deviceName?: string;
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
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/guest/visits`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      PANEL_TIMEOUT_MS,
    );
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

// ---------------------------------------------------------------------------
// Painel do proprietário (`/admin/*`) — só com sessão `global_admin`
// ---------------------------------------------------------------------------

export type OrganizationType = 'condominium' | 'residence' | 'seasonal_house';
export type Plan = 'basic' | 'professional' | 'business';
export type ActivationType = 'dry_contact_pulse' | 'active_pulse' | 'ppa_motor';
export type AuditCategory = 'add' | 'edit' | 'remove';

export const ORGANIZATION_TYPE_LABELS: Record<OrganizationType, string> = {
  condominium: 'Condomínio',
  residence: 'Residência',
  seasonal_house: 'Casa de temporada',
};

export const PLAN_LABELS: Record<Plan, string> = {
  basic: 'Básico',
  professional: 'Profissional',
  business: 'Empresarial',
};

export const ACTIVATION_TYPE_LABELS: Record<ActivationType, string> = {
  dry_contact_pulse: 'Pulso contato seco',
  active_pulse: 'Pulso ativo · eletroímã',
  ppa_motor: 'Motor PPA',
};

/** Tipo do código de acesso (casa de temporada e outros imóveis). */
export type AccessCodeKind = 'guest' | 'visitor';

export const ACCESS_CODE_KIND_LABELS: Record<AccessCodeKind, string> = {
  guest: 'Hóspede',
  visitor: 'Visitante',
};

/** Rótulos conhecidos do estado do código; estados novos mostram-se tal como vêm. */
export const ACCESS_CODE_STATUS_LABELS: Record<string, string> = {
  active: 'Ativo',
  revoked: 'Revogado',
  expired: 'Expirado',
};

export function accessCodeStatusLabel(status: string): string {
  return ACCESS_CODE_STATUS_LABELS[status] ?? status;
}

/** Convite fixo da casa de temporada (token em claro só na criação/geração). */
export interface SeasonalInvitation {
  readonly token: string;
  /** Path `/?convite=<token>` — o frontend prefixa a origem do guest. */
  readonly url: string;
}

/** Resposta de POST /admin/organizations: o imóvel + convite (só `seasonal_house`) + convites do cadastro (passo 2). */
export type CreateOrganizationResult = Organization & {
  readonly seasonalInvitation: SeasonalInvitation | null;
  /** Convites criados no cadastro (admin + moradores). */
  readonly invitationsCreated: readonly CreatedInvitation[];
  /** Emails ignorados na criação (já membro ativo do imóvel). */
  readonly invitationsSkipped: readonly SkippedRegistrationInvitation[];
};

/** Resposta de PATCH /admin/organizations/:id: o imóvel + convites novos (passo 2). */
export type UpdateOrganizationResult = Organization & {
  /** Convites criados nesta edição (só emails novos). */
  readonly invitationsCreated: readonly CreatedInvitation[];
  /** Emails ignorados (já convidados ou já membros). */
  readonly invitationsSkipped: readonly SkippedRegistrationInvitation[];
};

/**
 * Pessoa a convidar no cadastro do imóvel (passo 2): email + nome
 * opcional (o servidor deriva-o do email quando falta).
 */
export interface RegistrationContact {
  readonly email: string;
  readonly fullName?: string;
}

export interface ResidentRegistrationContact extends RegistrationContact {
  /** Código da unidade (condomínio); ignorado nos outros tipos. */
  readonly unitCode?: string | null;
}

/** Email ignorado na edição: já tinha convite pendente ou já era membro. */
export interface SkippedRegistrationInvitation {
  readonly email: string;
  readonly reason: 'pending_invite' | 'active_member';
}

/** Código de acesso visto no painel (nunca traz a senha em claro). */
export interface AccessCodeView {
  readonly id: string;
  readonly organizationId: string;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly status: string;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly useCount: number;
}

/** Resposta de POST /admin/organizations/:id/access-codes: a senha vem SÓ aqui. */
export interface CreatedAccessCode extends AccessCodeView {
  readonly code: string;
}

export interface CreateAccessCodeBody {
  readonly unitId?: string | null;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly validFrom: string;
  readonly validUntil: string;
}

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly type: OrganizationType;
  readonly status: string;
  readonly timezone: string;
  readonly logoUrl: string | null;
  readonly address: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly plan: Plan;
  readonly entrancePhotoUrl: string | null;
  readonly declaredUnitCount: number | null;
  readonly unitCount: number;
  readonly residentCount: number;
  readonly deviceCount: number;
  readonly onlineDeviceCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateOrganizationBody {
  readonly name: string;
  readonly type: OrganizationType;
  readonly plan?: Plan;
  readonly logoUrl?: string | null;
  readonly address?: string | null;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly entrancePhotoUrl?: string | null;
  readonly declaredUnitCount?: number | null;
  readonly documentNumber?: string | null;
  /** Administrador do imóvel (passo 2): gere só este imóvel. Opcional. */
  readonly adminContact?: RegistrationContact | null;
  /** Moradores a convidar na criação (passo 2). Opcional. */
  readonly residentContacts?: readonly ResidentRegistrationContact[];
}

export interface UpdateOrganizationBody {
  readonly name?: string;
  readonly plan?: Plan;
  readonly logoUrl?: string | null;
  readonly address?: string | null;
  readonly latitude?: number | null;
  readonly longitude?: number | null;
  readonly entrancePhotoUrl?: string | null;
  readonly declaredUnitCount?: number | null;
  readonly status?: 'active' | 'suspended';
  /** Administrador novo a convidar na edição (passo 2). */
  readonly newAdminContact?: RegistrationContact | null;
  /** Moradores novos a convidar na edição (passo 2). */
  readonly newResidentContacts?: readonly ResidentRegistrationContact[];
}

export interface GateDevice {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly hardwareUid: string;
  readonly deviceType: string;
  /** Provedor de comando (`mqtt` = ESP32; `tuya` = EWS 222). */
  readonly provider?: 'mqtt' | 'tuya';
  /** Device id da Tuya (só leitura na UI: identidade não se edita). */
  readonly tuyaDeviceId?: string | null;
  /** Canal Tuya (`switch_1`/`switch_2`; `null` quando `mqtt`). */
  readonly tuyaSwitchCode?: string | null;
  readonly activationType: ActivationType;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
  readonly wifiSsid: string | null;
  readonly firmwareVersion: string | null;
  readonly status: string;
  readonly online: boolean;
  /** `unknown` = backend não conseguiu confirmar (ex.: nuvem Tuya). */
  readonly onlineState?: 'online' | 'offline' | 'unknown';
  readonly lastSeenAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateGateDeviceBody {
  readonly name: string;
  readonly deviceCode?: string | null;
  readonly hardwareUid: string;
  readonly activationType: ActivationType;
  readonly deviceType?: string;
  readonly relayChannel?: number;
  readonly pulseDurationMs?: number;
  readonly wifiSsid?: string | null;
  readonly firmwareVersion?: string | null;
}

export interface UpdateGateDeviceBody {
  readonly name?: string;
  readonly activationType?: ActivationType;
  readonly relayChannel?: number;
  /** Canal Tuya (`switch_1`/`switch_2`), coerente com o canal do relé. */
  readonly tuyaSwitchCode?: string | null;
  readonly pulseDurationMs?: number;
  readonly wifiSsid?: string | null;
  readonly firmwareVersion?: string | null;
  readonly status?: 'provisioning' | 'active' | 'maintenance' | 'disabled';
}

/**
 * Resultado do teste de portão (item 4): o mesmo comando da
 * abertura, com origem `system_test` na auditoria. `dispatched`
 * significa que o meio de envio aceitou (broker MQTT/Tuya Cloud),
 * não que o portão abriu de facto.
 */
export interface GateTestResult extends GateOpenResult {
  readonly test: true;
  readonly provider?: 'mqtt' | 'tuya';
}

export interface AuditLogEvent {
  readonly id: string;
  readonly category: AuditCategory;
  readonly action: string;
  readonly entityType:
    | 'organization'
    | 'gate_device'
    | 'access_code'
    | 'member'
    | 'invitation'
    | 'qr_call_point';
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
  readonly actorUserId: string;
  readonly actorName: string;
  /** 'global_admin' (dono) ou papel de tenant (migration 0021). */
  readonly actorRole: string;
  /** Imóvel da ação de tenant; `null` nas ações do dono. */
  readonly tenantId: string | null;
  readonly tenantName: string | null;
  readonly createdAt: string;
}

/** Rótulos das ações de auditoria (Relatório do dono e atividade do imóvel). */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  organization_created: 'Imóvel adicionado',
  organization_updated: 'Imóvel alterado',
  organization_removed: 'Imóvel removido',
  gate_device_created: 'Módulo adicionado',
  gate_device_updated: 'Módulo alterado',
  gate_device_removed: 'Módulo removido',
  access_code_created: 'Código de acesso criado',
  access_code_revoked: 'Código de acesso revogado',
  unit_created: 'Unidade adicionada',
  qr_invitation_created: 'QR fixo gerado',
  member_invited: 'Morador convidado',
  member_invite_revoked: 'Convite revogado',
  member_removed: 'Morador removido',
  qr_point_default_device_changed: 'Módulo padrão alterado',
};

/** Rótulo do papel de quem fez a ação de auditoria. */
export function auditActorRoleLabel(role: string): string {
  switch (role) {
    case 'global_admin':
      return 'Administrador global';
    case 'org_admin':
      return 'Administrador da organização';
    case 'syndic':
      return 'Síndico';
    case 'technician':
      return 'Técnico';
    case 'resident_owner':
      return 'Morador proprietário';
    case 'resident':
      return 'Morador';
    case 'doorman':
      return 'Porteiro';
    case 'dependent':
      return 'Dependente';
    default:
      return role;
  }
}

export interface AdminSummary {
  readonly condominiums: number;
  readonly residences: number;
  readonly seasonalHouses: number;
  readonly totalOrganizations: number;
  readonly devicesOnline: number;
  readonly devicesOffline: number;
  readonly devicesTotal: number;
  readonly auditEventsToday: number;
}

async function adminRequest<T>(
  token: string,
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
): Promise<T> {
  return withAuthRetry(token, async (activeToken) => {
    const init: RequestInit = {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${activeToken}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    // Leituras com timeout (backend a dormir não trava a lista para
    // sempre); mutações sem abort a meio.
    const res =
      method === 'GET'
        ? await fetchWithTimeout(`${API_BASE_URL}${path}`, init, PANEL_TIMEOUT_MS)
        : await fetch(`${API_BASE_URL}${path}`, init);
    const responseBody = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        responseBody,
        `Pedido ao painel do proprietário falhou (HTTP ${res.status}).`,
      );
    }
    return responseBody as T;
  });
}

/** GET /admin/summary. Totais do painel do dono. */
export async function getAdminSummary(token: string): Promise<AdminSummary> {
  return adminRequest<AdminSummary>(token, '/admin/summary', 'GET');
}

/** GET /admin/organizations?type=…&includeArchived=…. */
export async function listOrganizations(
  token: string,
  type?: OrganizationType,
  includeArchived?: boolean,
): Promise<readonly Organization[]> {
  const query = new URLSearchParams();
  if (type) query.set('type', type);
  if (includeArchived) query.set('includeArchived', 'true');
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const body = await adminRequest<{ organizations: readonly Organization[] }>(
    token,
    `/admin/organizations${suffix}`,
    'GET',
  );
  return body.organizations;
}

/** POST /admin/organizations. */
export async function createOrganization(
  token: string,
  body: CreateOrganizationBody,
): Promise<CreateOrganizationResult> {
  return adminRequest<CreateOrganizationResult>(
    token,
    '/admin/organizations',
    'POST',
    body,
  );
}

/** GET /admin/organizations/:id. */
export async function getOrganization(
  token: string,
  id: string,
): Promise<Organization> {
  return adminRequest<Organization>(
    token,
    `/admin/organizations/${encodeURIComponent(id)}`,
    'GET',
  );
}

/** PATCH /admin/organizations/:id. */
export async function updateOrganization(
  token: string,
  id: string,
  body: UpdateOrganizationBody,
): Promise<UpdateOrganizationResult> {
  return adminRequest<UpdateOrganizationResult>(
    token,
    `/admin/organizations/${encodeURIComponent(id)}`,
    'PATCH',
    body,
  );
}

/** DELETE /admin/organizations/:id (arquiva; não apaga). */
export async function deleteOrganization(
  token: string,
  id: string,
): Promise<Organization> {
  return adminRequest<Organization>(
    token,
    `/admin/organizations/${encodeURIComponent(id)}`,
    'DELETE',
  );
}

/** POST /admin/organizations/:id/restore (desarquiva; 409 se não estiver arquivado). */
export async function restoreOrganization(
  token: string,
  id: string,
): Promise<Organization> {
  return adminRequest<Organization>(
    token,
    `/admin/organizations/${encodeURIComponent(id)}/restore`,
    'POST',
    {},
  );
}

/** GET /admin/organizations/:id/devices. */
export async function listGateDevices(
  token: string,
  organizationId: string,
): Promise<readonly GateDevice[]> {
  const body = await adminRequest<{ devices: readonly GateDevice[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/devices`,
    'GET',
  );
  return body.devices;
}

/** POST /admin/organizations/:id/devices. */
export async function createGateDevice(
  token: string,
  organizationId: string,
  body: CreateGateDeviceBody,
): Promise<GateDevice> {
  return adminRequest<GateDevice>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/devices`,
    'POST',
    body,
  );
}

/** PATCH /admin/organizations/:id/devices/:deviceId. */
export async function updateGateDevice(
  token: string,
  organizationId: string,
  deviceId: string,
  body: UpdateGateDeviceBody,
): Promise<GateDevice> {
  return adminRequest<GateDevice>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/devices/${encodeURIComponent(deviceId)}`,
    'PATCH',
    body,
  );
}

/** DELETE /admin/organizations/:id/devices/:deviceId (revoga; não apaga). */
export async function deleteGateDevice(
  token: string,
  organizationId: string,
  deviceId: string,
): Promise<GateDevice> {
  return adminRequest<GateDevice>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/devices/${encodeURIComponent(deviceId)}`,
    'DELETE',
  );
}

/** POST /admin/organizations/:id/devices/:deviceId/test (teste de portão do dono). */
export async function testGateDevice(
  token: string,
  organizationId: string,
  deviceId: string,
): Promise<GateTestResult> {
  return adminRequest<GateTestResult>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/devices/${encodeURIComponent(deviceId)}/test`,
    'POST',
    {},
  );
}

/** GET /admin/audit-log?category=…&limit=…. */
export async function listAuditLog(
  token: string,
  category?: AuditCategory,
  limit?: number,
): Promise<readonly AuditLogEvent[]> {
  const query = new URLSearchParams();
  if (category) query.set('category', category);
  if (limit !== undefined) query.set('limit', String(limit));
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const body = await adminRequest<{ events: readonly AuditLogEvent[] }>(
    token,
    `/admin/audit-log${suffix}`,
    'GET',
  );
  return body.events;
}

// ---------------------------------------------------------------------------
// Técnicos (`/admin/technicians`, passo 4 — só o dono)
// ---------------------------------------------------------------------------

/** Um imóvel atribuído a um técnico. */
export interface TechnicianAssignment {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly organizationType: string;
  readonly organizationStatus: string;
  /** Estado do vínculo: `active` | `invited` | `suspended`. */
  readonly membershipStatus: string;
}

/** Um técnico com os imóveis que o dono lhe atribuiu. */
export interface Technician {
  readonly userId: string;
  readonly fullName: string;
  readonly email: string;
  /** Estado da conta: `active` | `invited` | `suspended` | `archived`. */
  readonly status: string;
  readonly assignments: readonly TechnicianAssignment[];
}

/**
 * Resposta do registo/atribuição de técnico. Conta existente ganha
 * os vínculos sem convite (`existingAccount: true`, sem email);
 * email novo recebe UM convite de primeiro acesso — o link vem só
 * aqui, para partilha manual quando `emailSent` é `false`.
 */
export interface TechnicianAssignmentResult {
  readonly technician: Technician;
  readonly existingAccount: boolean;
  readonly invitationUrl: string | null;
  readonly emailSent: boolean;
  readonly invitationPending: boolean;
  readonly assignedOrganizationIds: readonly string[];
  readonly alreadyAssignedOrganizationIds: readonly string[];
}

export interface TechnicianUnassignResult {
  readonly unassigned: true;
  readonly alreadyRevoked: boolean;
  readonly needsNewInvitation: boolean;
}

export interface RegisterTechnicianBody {
  readonly email: string;
  readonly fullName?: string;
  readonly organizationIds: readonly string[];
}

/** GET /admin/technicians. */
export async function listTechnicians(
  token: string,
): Promise<readonly Technician[]> {
  const body = await adminRequest<{ technicians: readonly Technician[] }>(
    token,
    '/admin/technicians',
    'GET',
  );
  return body.technicians;
}

/** POST /admin/technicians (201). */
export async function registerTechnician(
  token: string,
  body: RegisterTechnicianBody,
): Promise<TechnicianAssignmentResult> {
  return adminRequest<TechnicianAssignmentResult>(
    token,
    '/admin/technicians',
    'POST',
    body,
  );
}

/** POST /admin/technicians/:userId/assignments. */
export async function assignTechnicianProperties(
  token: string,
  userId: string,
  organizationIds: readonly string[],
): Promise<TechnicianAssignmentResult> {
  return adminRequest<TechnicianAssignmentResult>(
    token,
    `/admin/technicians/${encodeURIComponent(userId)}/assignments`,
    'POST',
    { organizationIds },
  );
}

/** DELETE /admin/technicians/:userId/assignments/:organizationId. */
export async function unassignTechnicianProperty(
  token: string,
  userId: string,
  organizationId: string,
): Promise<TechnicianUnassignResult> {
  return adminRequest<TechnicianUnassignResult>(
    token,
    `/admin/technicians/${encodeURIComponent(userId)}/assignments/${encodeURIComponent(organizationId)}`,
    'DELETE',
  );
}

// ---------------------------------------------------------------------------
// Códigos de acesso e convite da casa de temporada (`/admin/*`)
// ---------------------------------------------------------------------------

/** GET /admin/organizations/:id/access-codes. */
export async function listAccessCodes(
  token: string,
  organizationId: string,
): Promise<readonly AccessCodeView[]> {
  const body = await adminRequest<{ codes: readonly AccessCodeView[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/access-codes`,
    'GET',
  );
  return body.codes;
}

/**
 * POST /admin/organizations/:id/access-codes. A senha de 6 dígitos
 * vem SÓ nesta resposta — quem chama tem de a mostrar uma vez.
 */
export async function createAccessCode(
  token: string,
  organizationId: string,
  body: CreateAccessCodeBody,
): Promise<CreatedAccessCode> {
  return adminRequest<CreatedAccessCode>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/access-codes`,
    'POST',
    body,
  );
}

/** DELETE /admin/organizations/:id/access-codes/:codeId (revogação lógica). */
export async function revokeAccessCode(
  token: string,
  organizationId: string,
  codeId: string,
): Promise<{ revoked: boolean }> {
  return adminRequest<{ revoked: boolean }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/access-codes/${encodeURIComponent(codeId)}`,
    'DELETE',
  );
}

/**
 * POST /admin/organizations/:id/seasonal-invitation. Cria/renova o
 * convite fixo da unidade única da casa de temporada; o token em
 * claro vem SÓ nesta resposta e o link antigo deixa de funcionar.
 */
export async function generateSeasonalInvitation(
  token: string,
  organizationId: string,
): Promise<SeasonalInvitation> {
  return adminRequest<SeasonalInvitation>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/seasonal-invitation`,
    'POST',
    {},
  );
}

/** Link público completo do QR da casa de temporada. */
export function seasonalInvitationLink(invitation: SeasonalInvitation): string {
  const path = invitation.url.startsWith('/')
    ? invitation.url
    : `/${invitation.url}`;
  return `${GUEST_BASE_URL}${path}`;
}

/**
 * Convite do QR de chamada (token em claro só na criação/geração).
 * A mesma forma do convite da casa de temporada — só muda a rota
 * que o cria: este vale para o fluxo de chamada do visitante
 * (`/?convite=<token>`), não para a senha da estadia.
 */
export interface QrInvitation {
  readonly token: string;
  /** Path `/?convite=<token>` — o frontend prefixa a origem do guest. */
  readonly url: string;
}

/** Estado do QR de chamada, sem nunca revelar o token. */
export interface QrInvitationStatus {
  readonly exists: boolean;
  readonly expiresAt: string | null;
  /**
   * Imagem do QR fixo (PNG em data URL) guardada na geração, ou `null`
   * quando ainda não foi guardada (QR gerado antes dessa opção).
   */
  readonly qrImageDataUrl: string | null;
}

/**
 * POST /admin/organizations/:id/qr-invitation. Cria/renova o QR de
 * chamada do imóvel; o token em claro vem SÓ nesta resposta e o
 * link antigo deixa de funcionar. Sem `unitId`: condomínio recebe
 * um QR ao nível do imóvel (o visitante escolhe a unidade na
 * página); residência resolve para a sua unidade única. Com
 * `unitId`, o QR vale só para essa unidade. Casa de temporada
 * responde 400 — usa o convite da casa de temporada.
 */
export async function generateQrInvitation(
  token: string,
  organizationId: string,
  body?: { unitId?: string },
): Promise<QrInvitation> {
  return adminRequest<QrInvitation>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/qr-invitation`,
    'POST',
    body?.unitId ? { unitId: body.unitId } : {},
  );
}

/** GET /admin/organizations/:id/qr-invitation. Só diz se há QR, até quando vale e a imagem guardada. */
export async function getQrInvitation(
  token: string,
  organizationId: string,
): Promise<QrInvitationStatus> {
  return adminRequest<QrInvitationStatus>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/qr-invitation`,
    'GET',
  );
}

/**
 * POST /admin/organizations/:id/qr-invitation/image. Guarda a imagem do QR
 * fixo gerada no navegador, para o painel a mostrar e enviar depois sem
 * gerar um QR novo. Sem convite fixo aprovado responde 404.
 */
export async function saveQrInvitationImage(
  token: string,
  organizationId: string,
  qrImageDataUrl: string,
): Promise<{ saved: boolean }> {
  return adminRequest<{ saved: boolean }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/qr-invitation/image`,
    'POST',
    { qrImageDataUrl },
  );
}

/** Link público completo do QR de chamada. */
export function qrInvitationLink(invitation: QrInvitation): string {
  const path = invitation.url.startsWith('/')
    ? invitation.url
    : `/${invitation.url}`;
  return `${GUEST_BASE_URL}${path}`;
}

// ---------------------------------------------------------------------------
// Convites de moradores/síndicos + recuperação de senha (item 2)
// ---------------------------------------------------------------------------

/**
 * Papéis que os formulários de convite oferecem. O técnico NÃO está
 * aqui de propósito (passo 4): regista-se e atribui-se só na página
 * de técnicos do dono (`/painel/proprietario/tecnicos`), para haver
 * uma só porta. O síndico/técnico (via /mobile/invitations) só
 * convida morador, morador proprietário e dependente — o backend
 * impõe o limite.
 */
export type InvitationRole =
  | 'org_admin'
  | 'syndic'
  | 'resident_owner'
  | 'resident'
  | 'dependent';

export const INVITATION_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendente',
  accepted: 'Aceito',
  revoked: 'Revogado',
  expired: 'Expirado',
};

export function invitationStatusLabel(status: string): string {
  return INVITATION_STATUS_LABELS[status] ?? status;
}

/**
 * Estado efetivo de um convite: o servidor já devolve `expired`
 * para pendentes fora do prazo, mas a UI também o calcula de forma
 * defensiva (`pending` com `validUntil` no passado conta como
 * expirado, mesmo sem recarregar a lista).
 */
export function effectiveInvitationStatus(invitation: {
  readonly status: string;
  readonly validUntil: string;
}): string {
  if (invitation.status !== 'pending') return invitation.status;
  const validUntil = new Date(invitation.validUntil).getTime();
  return !Number.isNaN(validUntil) && validUntil < Date.now()
    ? 'expired'
    : 'pending';
}

/** Convite visto nas listas (nunca traz o token nem o link). */
export interface InvitationView {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
  /** Pode ser `technician` (convite da página de técnicos do dono). */
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly status: string;
  readonly validUntil: string;
  readonly createdAt?: string;
  readonly emailSent?: boolean;
}

/**
 * Resposta da criação do convite: o link vem SÓ aqui — o backend não
 * o devolve na lista. Quando `emailSent` é `false`, não há serviço de
 * email configurado e quem convidou tem de partilhar o link à mão.
 *
 * Nota: o campo chama-se `invitationUrl` (o nome que o backend
 * devolve em `InvitationCreatedView`).
 */
export interface CreatedInvitation extends InvitationView {
  readonly invitationUrl: string;
  readonly emailSent: boolean;
}

export interface CreateInvitationBody {
  readonly email: string;
  readonly fullName: string;
  readonly role: InvitationRole;
  readonly unitId?: string | null;
}

// ---------------------------------------------------------------------------
// Unidades de um imóvel (listagem para os formulários de convite)
// ---------------------------------------------------------------------------

/** Unidade de um imóvel, vista nas listas (só identificação). */
export interface UnitView {
  readonly id: string;
  readonly code: string;
  readonly block: string | null;
}

/** Rótulo de uma unidade: "101 — Bloco A", ou só "101" sem bloco. */
export function unitLabel(unit: UnitView): string {
  return unit.block ? `${unit.code} — Bloco ${unit.block}` : unit.code;
}

/**
 * Papéis de moradia: exigem `unitId` no convite — sem unidade o
 * backend responde 400. Os outros papéis de convite não pertencem a
 * nenhuma unidade.
 */
export const UNIT_REQUIRED_ROLES: readonly InvitationRole[] = [
  'resident_owner',
  'resident',
  'dependent',
];

export function invitationRoleRequiresUnit(role: InvitationRole): boolean {
  return UNIT_REQUIRED_ROLES.includes(role);
}

/** GET /admin/organizations/:id/units (só o dono global). */
export async function listOrganizationUnits(
  token: string,
  organizationId: string,
): Promise<readonly UnitView[]> {
  const body = await adminRequest<{ units: readonly UnitView[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/units`,
    'GET',
  );
  return body.units;
}

/** Corpo de POST /admin/organizations/:id/units. Só `code` é obrigatório. */
export interface CreateUnitBody {
  readonly code: string;
  readonly block_label?: string;
  readonly floor_label?: string;
  readonly unit_type?: string;
}

/**
 * POST /admin/organizations/:id/units (só o dono global). Cria uma
 * unidade do imóvel; código duplicado no mesmo imóvel responde 409.
 * Aceita a unidade direta ou embrulhada em `{unit}` — o contrato
 * diz `{unit}`, mas o backend devolve a unidade direta.
 */
export async function createOrganizationUnit(
  token: string,
  organizationId: string,
  body: CreateUnitBody,
): Promise<UnitView> {
  const created = await adminRequest<UnitView | { unit: UnitView }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/units`,
    'POST',
    body,
  );
  return 'unit' in created ? created.unit : created;
}

/** POST /admin/organizations/:id/invitations (só o dono global). */
export async function createAdminInvitation(
  token: string,
  organizationId: string,
  body: CreateInvitationBody,
): Promise<CreatedInvitation> {
  return adminRequest<CreatedInvitation>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/invitations`,
    'POST',
    body,
  );
}

/** GET /admin/organizations/:id/invitations. */
export async function listAdminInvitations(
  token: string,
  organizationId: string,
): Promise<readonly InvitationView[]> {
  const body = await adminRequest<{ invitations: readonly InvitationView[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/invitations`,
    'GET',
  );
  return body.invitations;
}

/** DELETE /admin/organizations/:id/invitations/:invitationId (revogação lógica). */
export async function revokeAdminInvitation(
  token: string,
  organizationId: string,
  invitationId: string,
): Promise<{ revoked: boolean }> {
  return adminRequest<{ revoked: boolean }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}`,
    'DELETE',
  );
}

/** POST /admin/organizations/:id/invitations/:invitationId/resend (link novo; o antigo deixa de funcionar). */
export async function resendAdminInvitation(
  token: string,
  organizationId: string,
  invitationId: string,
): Promise<CreatedInvitation> {
  return adminRequest<CreatedInvitation>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}/resend`,
    'POST',
    {},
  );
}

/**
 * Pedido autenticado com o token da sessão de tenant (síndico /
 * org_admin), com o mesmo retry de 401 + refresh do `adminRequest`.
 */
async function tenantRequest<T>(
  token: string,
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
): Promise<T> {
  return withAuthRetry(token, async (activeToken) => {
    const init: RequestInit = {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${activeToken}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    // Leituras com timeout (backend a dormir não trava a gestão para
    // sempre); mutações sem abort a meio.
    const res =
      method === 'GET'
        ? await fetchWithTimeout(`${API_BASE_URL}${path}`, init, PANEL_TIMEOUT_MS)
        : await fetch(`${API_BASE_URL}${path}`, init);
    const responseBody = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        responseBody,
        `Pedido ao painel do condomínio falhou (HTTP ${res.status}).`,
      );
    }
    return responseBody as T;
  });
}

/** POST /mobile/invitations (org_admin / syndic; só papéis de morador). */
export async function createMobileInvitation(
  token: string,
  body: CreateInvitationBody,
): Promise<CreatedInvitation> {
  return tenantRequest<CreatedInvitation>(token, '/mobile/invitations', 'POST', body);
}

/** GET /mobile/invitations (convites do tenant da sessão). */
export async function listMobileInvitations(
  token: string,
): Promise<readonly InvitationView[]> {
  const body = await tenantRequest<{ invitations: readonly InvitationView[] }>(
    token,
    '/mobile/invitations',
    'GET',
  );
  return body.invitations;
}

/** GET /mobile/units (unidades do tenant da sessão). */
export async function listTenantUnits(
  token: string,
): Promise<readonly UnitView[]> {
  const body = await tenantRequest<{ units: readonly UnitView[] }>(
    token,
    '/mobile/units',
    'GET',
  );
  return body.units;
}

/** DELETE /mobile/invitations/:invitationId (revogação lógica). */
export async function revokeMobileInvitation(
  token: string,
  invitationId: string,
): Promise<{ revoked: boolean }> {
  return tenantRequest<{ revoked: boolean }>(
    token,
    `/mobile/invitations/${encodeURIComponent(invitationId)}`,
    'DELETE',
  );
}

/** POST /mobile/invitations/:invitationId/resend (link novo; o antigo deixa de funcionar). */
export async function resendMobileInvitation(
  token: string,
  invitationId: string,
): Promise<CreatedInvitation> {
  return tenantRequest<CreatedInvitation>(
    token,
    `/mobile/invitations/${encodeURIComponent(invitationId)}/resend`,
    'POST',
    {},
  );
}

// ---------------------------------------------------------------------------
// Painel de gestão por imóvel (passo 3, /tenant/*)
// ---------------------------------------------------------------------------
//
// O painel é sempre do imóvel da sessão (org_admin/síndico): nenhum
// pedido leva o imóvel na URL — o backend tira o tenant do token.
// Os convites de moradores e os códigos de acesso reutilizam os
// endpoints de tenant que já existem (/mobile/invitations e
// /mobile/access-codes); só o resumo, os membros, os pontos de
// chamada QR e o QR fixo têm endpoints novos (/tenant/*).

/** Um vínculo do imóvel (morador, síndico, porteiro, convidado). */
export interface TenantMember {
  /** Id do vínculo — remover atua sobre ele, não sobre a conta. */
  readonly membershipId: string;
  readonly userId: string;
  readonly fullName: string;
  readonly email: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  /** `active` (membro) ou `invited` (convite pendente). */
  readonly status: string;
}

/** Um ponto de chamada QR com o módulo padrão atual, se houver. */
export interface TenantQrCallPoint {
  readonly id: string;
  readonly label: string;
  readonly pointScope: 'condominium_entrance' | 'unit_direct';
  readonly unitId: string | null;
  readonly unitCode: string | null;
  readonly defaultGateDeviceId: string | null;
  readonly defaultGateDeviceName: string | null;
  readonly status: string;
}

/** Um módulo do portão com estado online (GET /gate/devices). */
export interface TenantGateDevice {
  readonly id: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly provider: 'mqtt' | 'tuya';
  readonly status: string;
  readonly online: boolean;
  /** `unknown` = backend não conseguiu confirmar (ex.: nuvem Tuya). */
  readonly onlineState?: 'online' | 'offline' | 'unknown';
  readonly lastSeenAt: string | null;
  /** Campos editáveis (item 4); ausentes em backends antigos. */
  readonly tuyaSwitchCode?: string | null;
  readonly activationType?: ActivationType | null;
  readonly relayChannel?: number | null;
  readonly pulseDurationMs?: number | null;
  readonly wifiSsid?: string | null;
}

/** GET /tenant/organization (resumo do imóvel da sessão). */
/**
 * Edição do imóvel pelo administrador do imóvel: só nome, endereço
 * (estruturado — o backend compõe a string gravada) e foto da
 * entrada. Tipo, plano, estado e unidades são do dono; o backend
 * responde 400 a qualquer outro campo.
 */
export interface UpdateTenantOrganizationBody {
  readonly name?: string;
  readonly addressParts?: {
    readonly street?: string;
    readonly number?: string;
    readonly neighborhood?: string;
    readonly city?: string;
    readonly state?: string;
  } | null;
  readonly entrancePhotoUrl?: string | null;
}

/** PATCH /tenant/organization (edita nome, endereço e foto do imóvel da sessão). */
export async function updateTenantOrganization(
  token: string,
  body: UpdateTenantOrganizationBody,
): Promise<Organization> {
  return tenantRequest<Organization>(token, '/tenant/organization', 'PATCH', body);
}

export async function getTenantOrganization(
  token: string,
): Promise<Organization> {
  return tenantRequest<Organization>(token, '/tenant/organization', 'GET');
}

/** GET /tenant/members (vínculos do imóvel da sessão). */
export interface TenantAuditLogEvent {
  readonly id: string;
  readonly category: AuditCategory;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
  readonly actorUserId: string;
  readonly actorName: string;
  readonly actorRole: string;
  readonly createdAt: string;
}

/** GET /tenant/audit-log (atividade recente do imóvel da sessão). */
export async function listTenantAuditLog(
  token: string,
  limit = 50,
): Promise<readonly TenantAuditLogEvent[]> {
  return tenantRequest<readonly TenantAuditLogEvent[]>(
    token,
    `/tenant/audit-log?limit=${limit}`,
    'GET',
  );
}

/**
 * Chamada recente do imóvel (GET /tenant/calls e
 * GET /admin/organizations/:id/calls): chamadas terminadas, mais
 * recentes primeiro, com quem atendeu e a foto do visitante
 * quando existe (capturada na chamada atendida; `null` sem foto).
 * A foto só viaja nestes payloads autenticados — nunca num URL
 * público.
 */
export interface RecentCall {
  readonly callId: string;
  readonly visitorName: string | null;
  readonly outcome: 'answered' | 'missed' | 'canceled';
  readonly endReason: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly startedAt: string;
  readonly durationSeconds: number | null;
  readonly answeredByName: string | null;
  readonly visitorPhotoDataUrl: string | null;
}

/** GET /tenant/calls (chamadas recentes do imóvel da sessão). */
export async function listTenantRecentCalls(
  token: string,
  limit = 30,
): Promise<readonly RecentCall[]> {
  return tenantRequest<readonly RecentCall[]>(
    token,
    `/tenant/calls?limit=${limit}`,
    'GET',
  );
}

/** GET /admin/organizations/:id/calls (chamadas recentes, vista do dono). */
export async function listOrganizationRecentCalls(
  token: string,
  organizationId: string,
  limit = 30,
): Promise<readonly RecentCall[]> {
  const body = await adminRequest<{ calls: readonly RecentCall[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/calls?limit=${limit}`,
    'GET',
  );
  return body.calls;
}

export async function listTenantMembers(
  token: string,
): Promise<readonly TenantMember[]> {
  return tenantRequest<readonly TenantMember[]>(token, '/tenant/members', 'GET');
}

/** Resultado de remover um membro (idempotente). */
export interface RemoveMemberResult {
  readonly removed: true;
  readonly alreadyRemoved: boolean;
  readonly membershipId: string;
  readonly userId: string;
  readonly fullName: string;
  readonly role: MembershipRole;
}

/**
 * DELETE /tenant/members/:membershipId — remove um morador do
 * imóvel da sessão (acesso cortado de imediato, histórico
 * preservado). Só papéis de morador; gestão/técnico só o dono.
 */
export async function removeTenantMember(
  token: string,
  membershipId: string,
): Promise<RemoveMemberResult> {
  return tenantRequest<RemoveMemberResult>(
    token,
    `/tenant/members/${encodeURIComponent(membershipId)}`,
    'DELETE',
  );
}

/** GET /admin/organizations/:id/members (vínculos do imóvel, vista do dono). */
export async function listOrganizationMembers(
  token: string,
  organizationId: string,
): Promise<readonly TenantMember[]> {
  const body = await adminRequest<{ members: readonly TenantMember[] }>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/members`,
    'GET',
  );
  return body.members;
}

/**
 * DELETE /admin/organizations/:id/members/:membershipId — o dono
 * remove um membro de qualquer papel (nunca o último administrador
 * ativo: 409).
 */
export async function removeOrganizationMember(
  token: string,
  organizationId: string,
  membershipId: string,
): Promise<RemoveMemberResult> {
  return adminRequest<RemoveMemberResult>(
    token,
    `/admin/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(membershipId)}`,
    'DELETE',
  );
}

/** GET /tenant/qr-points (pontos de chamada QR do imóvel). */
export async function listTenantQrPoints(
  token: string,
): Promise<readonly TenantQrCallPoint[]> {
  return tenantRequest<readonly TenantQrCallPoint[]>(
    token,
    '/tenant/qr-points',
    'GET',
  );
}

/**
 * PATCH /tenant/qr-points/:pointId/default-device. `deviceId: null`
 * limpa o padrão do ponto (o portão passa a usar o módulo mais
 * antigo do imóvel).
 */
export async function setTenantQrPointDefaultDevice(
  token: string,
  pointId: string,
  deviceId: string | null,
): Promise<TenantQrCallPoint> {
  return tenantRequest<TenantQrCallPoint>(
    token,
    `/tenant/qr-points/${encodeURIComponent(pointId)}/default-device`,
    'PATCH',
    { deviceId },
  );
}

/** GET /tenant/qr-invitation (estado do QR fixo do imóvel). */
export async function getTenantQrInvitation(
  token: string,
): Promise<QrInvitationStatus> {
  return tenantRequest<QrInvitationStatus>(token, '/tenant/qr-invitation', 'GET');
}

/**
 * POST /tenant/qr-invitation (gera ou regenera o QR fixo do imóvel;
 * revoga o anterior). Na casa de temporada emite o convite fixo
 * próprio; nos outros tipos, o convite QR fixo.
 */
export async function generateTenantQrInvitation(
  token: string,
  body?: { unitId?: string },
): Promise<QrInvitation> {
  return tenantRequest<QrInvitation>(
    token,
    '/tenant/qr-invitation',
    'POST',
    body ?? {},
  );
}

/** POST /tenant/qr-invitation/image (guarda a imagem do QR fixo). */
export async function saveTenantQrInvitationImage(
  token: string,
  qrImageDataUrl: string,
): Promise<{ saved: boolean }> {
  return tenantRequest<{ saved: boolean }>(
    token,
    '/tenant/qr-invitation/image',
    'POST',
    { qrImageDataUrl },
  );
}

/** GET /gate/devices (módulos do imóvel da sessão, com estado online). */
export async function listTenantGateDevices(
  token: string,
): Promise<readonly TenantGateDevice[]> {
  return tenantRequest<readonly TenantGateDevice[]>(
    token,
    '/gate/devices',
    'GET',
  );
}

/**
 * Registo de módulo pelo painel do imóvel (técnico/instalador no
 * local). Credenciais nunca vão aqui — as da Tuya são da
 * plataforma. Num módulo Tuya sem `hardwareUid`, o servidor usa o
 * próprio device id como identificador de hardware.
 */
export interface CreateTenantGateDeviceBody {
  readonly name: string;
  readonly provider: 'mqtt' | 'tuya';
  /** Identificador de hardware do ESP32 (obrigatório em `mqtt`). */
  readonly hardwareUid?: string;
  /** Device id da Tuya (obrigatório em `tuya`). */
  readonly tuyaDeviceId?: string;
  /** Canal Tuya (`switch_1`/`switch_2`, obrigatório em `tuya`). */
  readonly tuyaSwitchCode?: string;
  readonly activationType: ActivationType;
  readonly pulseDurationMs?: number;
  readonly wifiSsid?: string | null;
}

/**
 * POST /tenant/gate-devices (regista um módulo no imóvel da
 * sessão; nasce em `provisioning`, como no registo pelo dono).
 */
export async function createTenantGateDevice(
  token: string,
  body: CreateTenantGateDeviceBody,
): Promise<TenantGateDevice> {
  return tenantRequest<TenantGateDevice>(
    token,
    '/tenant/gate-devices',
    'POST',
    body,
  );
}

/**
 * Edição de módulo pelo painel do imóvel: só nome, canal
 * (Tuya/relé), acionamento, pulso e Wi-Fi. Identidade do hardware
 * e estado não se editam aqui (o backend responde 400).
 */
export interface UpdateTenantGateDeviceBody {
  readonly name?: string;
  readonly tuyaSwitchCode?: string | null;
  readonly activationType?: ActivationType;
  readonly relayChannel?: number;
  readonly pulseDurationMs?: number;
  readonly wifiSsid?: string | null;
}

/** PATCH /tenant/gate-devices/:deviceId (edita um módulo do imóvel da sessão). */
export async function updateTenantGateDevice(
  token: string,
  deviceId: string,
  body: UpdateTenantGateDeviceBody,
): Promise<TenantGateDevice> {
  return tenantRequest<TenantGateDevice>(
    token,
    `/tenant/gate-devices/${encodeURIComponent(deviceId)}`,
    'PATCH',
    body,
  );
}

/** POST /tenant/gate-devices/:deviceId/test (teste de portão do painel do imóvel). */
export async function testTenantGateDevice(
  token: string,
  deviceId: string,
): Promise<GateTestResult> {
  return tenantRequest<GateTestResult>(
    token,
    `/tenant/gate-devices/${encodeURIComponent(deviceId)}/test`,
    'POST',
    {},
  );
}

/** GET /mobile/access-codes (códigos do imóvel da sessão). */
export async function listMobileAccessCodes(
  token: string,
): Promise<readonly AccessCodeView[]> {
  const body = await tenantRequest<{ codes: readonly AccessCodeView[] }>(
    token,
    '/mobile/access-codes',
    'GET',
  );
  return body.codes;
}

/** POST /mobile/access-codes (cria um código; devolve o código uma vez). */
export async function createMobileAccessCode(
  token: string,
  body: CreateAccessCodeBody,
): Promise<CreatedAccessCode> {
  return tenantRequest<CreatedAccessCode>(
    token,
    '/mobile/access-codes',
    'POST',
    body,
  );
}

/** DELETE /mobile/access-codes/:codeId (revoga o código). */
export async function revokeMobileAccessCode(
  token: string,
  codeId: string,
): Promise<{ revoked: boolean }> {
  return tenantRequest<{ revoked: boolean }>(
    token,
    `/mobile/access-codes/${encodeURIComponent(codeId)}`,
    'DELETE',
  );
}

// ---------------------------------------------------------------------------
// Endpoints públicos de convite e recuperação de senha (sem login)
// ---------------------------------------------------------------------------

export interface InvitationLookup {
  readonly email: string;
  readonly organizationName: string;
  readonly role: string;
  readonly unitCode: string | null;
  readonly validUntil: string;
  /** true quando o email do convite já tem conta ativa (não pede senha nova). */
  readonly hasAccount: boolean;
}

/**
 * POST /auth/invite-lookup. Consulta um convite pelo token (o token
 * vai no corpo, nunca na URL mostrada nem em localStorage) para a
 * página de primeiro acesso saber se pede senha nova ou só vincula
 * o imóvel à conta que já existe; o erro é sempre genérico.
 */
export async function lookupInvite(token: string): Promise<InvitationLookup> {
  const res = await fetch(`${API_BASE_URL}/auth/invite-lookup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Consulta do convite falhou (HTTP ${res.status}).`);
  }
  return body as InvitationLookup;
}

/**
 * POST /auth/accept-invite. O token vai no corpo, nunca na URL
 * mostrada nem em localStorage; o erro é sempre genérico. A senha é
 * opcional: quem já tem conta ativa aceita sem senha (o convite só
 * vincula o imóvel à conta); quem ainda não tem conta tem de a
 * definir.
 */
export async function acceptInvite(
  token: string,
  password?: string | null,
): Promise<{ accepted: boolean; existingAccount: boolean }> {
  const res = await fetch(`${API_BASE_URL}/auth/accept-invite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      password ? { token, password } : { token },
    ),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Aceitação do convite falhou (HTTP ${res.status}).`);
  }
  return body as { accepted: boolean; existingAccount: boolean };
}

/**
 * POST /auth/forgot-password. Em sucesso o backend responde 200
 * genérico (exista o email ou não — anti-enumeração). Mas um erro
 * HTTP (429 de tentativas a mais, 5xx) NÃO é sucesso: lança
 * `ApiError` como as funções irmãs, para a página não dizer "vais
 * receber as instruções" quando nenhum email saiu.
 */
export async function forgotPassword(email: string): Promise<void> {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/forgot-password`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    },
    LOGIN_TIMEOUT_MS,
  );
  if (!res.ok) {
    const body = await readJsonSafe(res);
    throw new ApiError(
      res.status,
      body,
      `Pedido de recuperação falhou (HTTP ${res.status}).`,
    );
  }
}

/** POST /auth/reset-password. O erro é sempre genérico. */
export async function resetPassword(
  token: string,
  password: string,
): Promise<{ reset: boolean }> {
  const res = await fetch(`${API_BASE_URL}/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, password }),
  });
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(res.status, body, `Redefinição da senha falhou (HTTP ${res.status}).`);
  }
  return body as { reset: boolean };
}

// ---------------------------------------------------------------------------
// Acesso facial (`/facial/*`) — cadastro do rosto pelo site
// ---------------------------------------------------------------------------
//
// O cadastro é feito no perfil/gestão do imóvel (`/painel/facial`):
// o template (embedding) é gerado NO NAVEGADOR com o mesmo modelo do
// terminal (ver `lib/facial-embedding.ts`) e só o vetor de números
// viaja — nenhuma foto é enviada nem guardada. O terminal da entrada
// só reconhece; não cadastra.
//
// Papéis (o backend impõe): org_admin, syndic e resident_owner gerem
// os cadastros do imóvel; os outros papéis só cadastram/revogam o
// próprio rosto e só veem o próprio cadastro na lista. O proprietário
// gere qualquer imóvel pelas rotas /facial/organizations/:id/* (a opção
// aparece no perfil de cada imóvel). Recadastrar revoga o anterior
// (o template antigo é apagado no servidor).

/** Um cadastro facial visto nas listas (nunca traz o template). */
export interface FacialEnrollment {
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  /** `active` ou `revoked` (a validade é à parte: validFrom/validUntil). */
  readonly status: string;
  readonly modelVersion: string;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly consentedAt: string;
  readonly createdAt: string;
}

export interface CreateFacialEnrollmentBody {
  readonly userId: string;
  /** Embedding médio das amostras, L2-normalizado (só números). */
  readonly template: readonly number[];
  readonly modelVersion: string;
  /** Consentimento explícito da própria pessoa — obrigatório. */
  readonly consentAccepted: true;
  readonly consentVersion: string;
  /** Validade opcional (casa de temporada: início/fim da estadia). */
  readonly validFrom?: string;
  readonly validUntil?: string;
}

/** Rótulo do estado de um cadastro, já contando a validade. */
export function facialEnrollmentStatusLabel(
  enrollment: FacialEnrollment,
  now: Date = new Date(),
): string {
  if (enrollment.status === 'revoked') return 'Revogado';
  if (enrollment.status !== 'active') return enrollment.status;
  if (
    enrollment.validUntil &&
    new Date(enrollment.validUntil).getTime() <= now.getTime()
  ) {
    return 'Expirado';
  }
  if (
    enrollment.validFrom &&
    new Date(enrollment.validFrom).getTime() > now.getTime()
  ) {
    return 'Aguardando início da validade';
  }
  return 'Ativo';
}

/** GET /facial/enrollments (gestão vê todos do imóvel; os outros, o próprio). */
export async function listFacialEnrollments(
  token: string,
): Promise<readonly FacialEnrollment[]> {
  const body = await tenantRequest<{
    enrollments: readonly FacialEnrollment[];
  }>(token, '/facial/enrollments', 'GET');
  return body.enrollments;
}

/**
 * POST /facial/enrollments (201). Cadastra ou recadastra o rosto de
 * uma pessoa com vínculo ativo no imóvel da sessão; o recadastro
 * revoga o ativo anterior. A resposta não traz template.
 */
export async function createFacialEnrollment(
  token: string,
  body: CreateFacialEnrollmentBody,
): Promise<FacialEnrollment> {
  return tenantRequest<FacialEnrollment>(token, '/facial/enrollments', 'POST', body);
}

/** DELETE /facial/enrollments/:id (revoga e apaga o template no servidor). */
export async function revokeFacialEnrollment(
  token: string,
  enrollmentId: string,
): Promise<{ revoked: true }> {
  return tenantRequest<{ revoked: true }>(
    token,
    `/facial/enrollments/${encodeURIComponent(enrollmentId)}`,
    'DELETE',
  );
}


/** GET /facial/organizations/:id/enrollments (vista do proprietário). */
export async function listOwnerFacialEnrollments(
  token: string,
  organizationId: string,
): Promise<readonly FacialEnrollment[]> {
  const body = await adminRequest<{
    enrollments: readonly FacialEnrollment[];
  }>(
    token,
    `/facial/organizations/${encodeURIComponent(organizationId)}/enrollments`,
    'GET',
  );
  return body.enrollments;
}

/** POST /facial/organizations/:id/enrollments (proprietário, por imóvel). */
export async function createOwnerFacialEnrollment(
  token: string,
  organizationId: string,
  body: CreateFacialEnrollmentBody,
): Promise<FacialEnrollment> {
  return adminRequest<FacialEnrollment>(
    token,
    `/facial/organizations/${encodeURIComponent(organizationId)}/enrollments`,
    'POST',
    body,
  );
}

/** DELETE /facial/organizations/:id/enrollments/:enrollmentId. */
export async function revokeOwnerFacialEnrollment(
  token: string,
  organizationId: string,
  enrollmentId: string,
): Promise<{ revoked: true }> {
  return adminRequest<{ revoked: true }>(
    token,
    `/facial/organizations/${encodeURIComponent(organizationId)}/enrollments/${encodeURIComponent(enrollmentId)}`,
    'DELETE',
  );
}
