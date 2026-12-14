// ===========================================================================
// MoraVoz 2.0 — Cliente HTTP do backend (apps/mobile)
// ===========================================================================
// Base da API: URL pública do backend de TESTE. Não é segredo — é o
// endereço público do backend. Em produção, esta constante passa a
// apontar para a URL de produção (o app ainda não lê variáveis de
// ambiente de build; ver docs/architecture/live-call.md).
//
// Sessão longa (refresh token): o access token expira ao fim de 15
// min, mas a sessão NÃO acaba — `refreshStoredSession()` troca o
// refresh token guardado por um access token novo (e um refresh token
// novo, por rotação). As chamadas autenticadas (`getSession`,
// `listPendingVisits`, `listCallHistory`, `listNotifications`,
// `markNotificationRead`, `markAllNotificationsRead`,
// `registerPushToken`, `declineCall`, `openGate`)
// repetem o pedido original uma vez depois de um 401, com o token
// renovado — tal como as chamadas de conta (`updateMyName`,
// `changeMyPassword`, `logoutAllFromServer`), com a exceção do 401
// de senha atual errada, que nunca se repete. O refresh corre em
// single-flight (uma só tentativa de cada vez): dois refreshes
// concorrentes com o mesmo token fariam o
// segundo cair na deteção de reutilização do backend e revogar a
// família. Quando o refresh falha com 401, a sessão guardada é
// apagada e o app volta ao login.
// ===========================================================================

import {
  clearSession as clearStoredSession,
  readRefreshToken,
  saveRefreshToken as saveStoredRefreshToken,
  saveSession as saveStoredSession,
} from './auth-storage';

export const API_BASE_URL = 'https://moravoz-backend-prod.onrender.com';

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
  /**
   * Nome do imóvel para a escolha no login (campos aditivos do
   * contrato; ausentes/`null` em backends antigos — a tela mostra
   * "Imóvel" e nunca o UUID).
   */
  readonly organizationName?: string | null;
  /**
   * Tipo do imóvel (`condominium` | `residence` | `seasonal_house`)
   * para o seletor mostrar "Residência · Morador" etc.; ausente/
   * `null` em backends antigos.
   */
  readonly organizationType?: string | null;
  /** Código da unidade (ex.: "101"); `null` sem unidade. */
  readonly unitCode?: string | null;
  /** Rótulo do bloco (ex.: "Bloco A"); `null` sem bloco. */
  readonly unitBlockLabel?: string | null;
}

export interface TenantSelectionBody {
  readonly message: string;
  readonly memberships: readonly LoginMembershipChoice[];
}

/**
 * Um vínculo ativo do utilizador (seletor de imóvel): vem em
 * `memberships` no GET /auth/me. Ausente em backends antigos — sem
 * a lista, a aba "Mais" simplesmente não mostra a troca.
 */
export interface SessionMembership {
  readonly tenantId: string;
  readonly organizationName: string | null;
  readonly organizationType: string | null;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  /** Código da unidade (ex.: "101"/"UNICA"); `null` sem unidade. */
  readonly unitName: string | null;
  readonly unitBlockLabel: string | null;
}

export interface SessionView {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  /** Nome completo do utilizador (acrescentado ao contrato). */
  readonly fullName: string | null;
  /**
   * Logótipo do imóvel (`organizations.logo_url`); `null` sem imagem.
   * Uma data URL `data:image/…` renderiza no componente Image do
   * React Native — o futuro redesenho do visual do app lê-a daqui.
   */
  readonly organizationLogoUrl: string | null;
  /** Fotografia da entrada do imóvel (`organizations.entrance_photo_url`); `null` sem imagem. */
  readonly organizationEntrancePhotoUrl: string | null;
  /** Nome do imóvel da sessão (aditivo; ausente em backends antigos). */
  readonly organizationName?: string | null;
  /**
   * Tipo do imóvel da sessão (`organizations.organization_type`:
   * `condominium` | `residence` | `seasonal_house`). Campo aditivo
   * pedido ao backend (Pacote 3): enquanto o `GET /auth/me` não o
   * enviar, vem ausente/`null` e a tela inicial decide só pelo
   * papel (ver `canManageAccessCodes` no HomeScreen). Quando vier,
   * a seção de códigos de acesso só aparece em `seasonal_house`.
   */
  readonly organizationType?: string | null;
  /**
   * E-mail da conta (aditivo; ausente/`null` em backends antigos).
   * A tela de conta mostra-o só quando vem na resposta — nunca é
   * inventado no cliente.
   */
  readonly email?: string | null;
  /**
   * Todos os vínculos ativos do utilizador (seletor de imóvel).
   * Campo aditivo; ausente em backends antigos.
   */
  readonly memberships?: readonly SessionMembership[];
}

export interface PendingVisit {
  readonly id: string;
  readonly visitorName: string;
  readonly status: 'pending';
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly createdAt: string;
}

export type CallHistoryOutcome = 'answered' | 'missed' | 'canceled';

/**
 * Entrada do histórico de chamadas (`GET /mobile/calls/history`):
 * só as chamadas terminadas dirigidas ao morador ou atendidas por
 * ele. `durationSeconds` é o tempo de conversa em segundos — `null`
 * quando a chamada nunca foi atendida (perdida ou cancelada).
 */
export interface CallHistoryEntry {
  readonly callId: string;
  readonly visitorName: string | null;
  readonly outcome: CallHistoryOutcome;
  readonly endReason: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly startedAt: string;
  readonly durationSeconds: number | null;
  /**
   * Foto do visitante capturada na chamada (data URL JPEG) ou
   * `null` sem foto. Ausente em backends antigos — tratar como
   * `null`.
   */
  readonly visitorPhotoDataUrl?: string | null;
}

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

export type AccessCodeKind = 'guest' | 'visitor';
export type AccessCodeStatus = 'active' | 'revoked';

export interface AccessCodeView {
  readonly id: string;
  readonly organizationId: string;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly status: AccessCodeStatus;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly useCount: number;
}

export interface CreateAccessCodeBody {
  readonly unitId?: string | null;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly validFrom: string;
  readonly validUntil: string;
}

export interface CreatedAccessCode extends AccessCodeView {
  /** A senha de 6 dígitos — só vem nesta resposta, nunca mais. */
  readonly code: string;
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
// peças: `warmUpBackend()` acorda o servidor logo que a tela abre
// (enquanto a pessoa escreve), e o login tem timeout generoso com
// erro próprio (`ApiTimeoutError`), nunca confundido com 401.

/** Espera a partir da qual a UI avisa que o servidor está a acordar. */
export const SERVER_WAKING_AFTER_MS = 5_000;

/** Timeout do login: cobre o acordar (~1 min) com margem. */
export const LOGIN_TIMEOUT_MS = 90_000;

/**
 * Timeout dos carregamentos principais da tela inicial/sessão
 * (`getSession`, visitas, módulos do portão, histórico e
 * notificações). Sem ele, um servidor adormecido ou uma ligação
 * morta deixava a tela em "Carregando…" sem fim nem saída; com ele,
 * a falha aparece em 30 s e a tela oferece "Tentar novamente" (na
 * segunda tentativa o servidor já acordou). Não passa do ciclo de
 * 30 s do polling do cartão Portão, e a guarda de pedidos
 * sobrepostos da tela impede acumulação.
 */
export const HOME_FETCH_TIMEOUT_MS = 30_000;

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
  if (typeof body !== 'object' || body === null) {
    return false;
  }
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
 * (novo token como argumento). `App.tsx` usa-o para atualizar o
 * token em memória e ligar o socket de novo. Devolve a função para
 * cancelar a subscrição.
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
  // Timeout de 10 s: sem ele, um backend gratuito adormecido deixava
  // o arranque bloqueado ~60 s à espera do refresh — e a janela de
  // toque da chamada (60 s) expirava antes de a tela aparecer.
  // O abort é um erro de rede (não 401): a sessão guardada fica
  // como está e o chamador decide (ver refreshStoredSession).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${API_BASE_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      signal: controller.signal,
    });
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Renovação da sessão falhou (HTTP ${res.status}).`);
    }
    return body as RefreshSuccessBody;
  } finally {
    clearTimeout(timeout);
  }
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
    const storedRefresh = await readRefreshToken();
    if (!storedRefresh) {
      throw new ApiError(401, null, 'Sessão expirada.');
    }
    let body: RefreshSuccessBody;
    try {
      body = await refreshSession(storedRefresh);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await clearStoredSession();
      }
      throw err;
    }
    await saveStoredSession(body.token, body.expiresInSeconds, body.refreshToken);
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
 *
 * `shouldRetryOn401` permite excluir 401 que NÃO são sessão expirada
 * (ex.: senha atual errada na troca de senha, código
 * `invalid_current_password`): repetir esses pedidos só gastaria
 * outra tentativa contra o rate-limit, sem mudar o resultado.
 */
async function withAuthRetry<T>(
  token: string,
  fn: (activeToken: string) => Promise<T>,
  shouldRetryOn401: (err: ApiError) => boolean = () => true,
): Promise<T> {
  try {
    return await fn(token);
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.status === 401 &&
      shouldRetryOn401(err)
    ) {
      const fresh = await refreshStoredSession();
      return fn(fresh);
    }
    throw err;
  }
}

/**
 * Código de erro distinto do corpo de um `ApiError`, quando o
 * backend o envia (`code`, `errorCode` ou `error`). Devolve `null`
 * sem código reconhecível — quem chama cai para o estado HTTP.
 */
export function apiErrorCode(err: unknown): string | null {
  if (!(err instanceof ApiError)) {
    return null;
  }
  if (typeof err.body !== 'object' || err.body === null) {
    return null;
  }
  const body = err.body as {
    code?: unknown;
    errorCode?: unknown;
    error?: unknown;
    message?: unknown;
  };
  for (const value of [body.code, body.errorCode, body.error]) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  // Alguns erros trazem o código na própria `message` (snake_case,
  // sem espaços). Uma mensagem humana nunca casa com este formato.
  if (
    typeof body.message === 'string' &&
    /^[a-z][a-z0-9_]*$/.test(body.message.trim())
  ) {
    return body.message.trim();
  }
  return null;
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
  // Timeout curto: o logout local (limpar a sessão guardada) espera
  // por este pedido — sem limite, um servidor adormecido atrasava a
  // limpeza da sessão no aparelho.
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/logout`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(
        refreshToken === undefined ? {} : { refreshToken },
      ),
    },
    10_000,
  );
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

/**
 * POST /auth/switch. Troca a sessão para outro vínculo ativo do
 * próprio utilizador (seletor de imóvel) e guarda a sessão nova,
 * como o refresh. O refresh token guardado vai no corpo para o
 * servidor o rodar na mesma família (o antigo morre na troca);
 * é lido dentro de cada tentativa porque um 401 pode ter renovado
 * a sessão entretanto. Vínculo inexistente/inativo/de outra
 * pessoa responde 404 genérico. Devolve o corpo da sessão nova
 * (mesmo formato do login) para quem chama atualizar o token e
 * religar o socket.
 */
export async function switchProperty(
  token: string,
  tenantId: string,
  role: MembershipRole,
): Promise<LoginSuccessBody> {
  return withAuthRetry(token, async (activeToken) => {
    const storedRefresh = await readRefreshToken();
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/switch`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({
          tenantId,
          role,
          ...(storedRefresh ? { refreshToken: storedRefresh } : {}),
        }),
      },
      LOGIN_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Troca de imóvel falhou (HTTP ${res.status}).`,
      );
    }
    const result = body as LoginSuccessBody;
    await saveStoredSession(
      result.token,
      result.expiresInSeconds,
      result.refreshToken ?? null,
    );
    return result;
  });
}

/**
 * POST /auth/forgot-password. Pede o link de redefinição de senha
 * por email (o link abre a página web de redefinição, como hoje).
 * O backend responde sempre de forma genérica (200 exista ou não o
 * email, para não revelar cadastros); 429 quando há pedidos demais.
 * Mesmo timeout do login: cobre o servidor a acordar.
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
  const body = await readJsonSafe(res);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      body,
      `Pedido de redefinição de senha falhou (HTTP ${res.status}).`,
    );
  }
}

/** GET /auth/me. Devolve os dados da sessão validada no banco. */
export async function getSession(token: string): Promise<SessionView> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/me`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(res.status, body, `Sessão inválida (HTTP ${res.status}).`);
    }
    return body as SessionView;
  });
}

// ---------------------------------------------------------------------------
// Conta do morador (aba "Mais"): editar nome, trocar senha e sair de
// todos os aparelhos. As três usam o timeout generoso do login (90 s)
// para cobrir o servidor a acordar do plano gratuito; a tela avisa
// "servidor acordando" depois de SERVER_WAKING_AFTER_MS, como no
// login — uma espera longa nunca parece erro de senha.
// ---------------------------------------------------------------------------

/**
 * PATCH /auth/me. Atualiza o nome do utilizador e devolve o perfil
 * no mesmo formato do GET /auth/me (incl. `organizationName`), para
 * a saudação e o perfil refletirem o nome novo sem novo login.
 * Nome inválido -> 400.
 */
export async function updateMyName(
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
      LOGIN_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Atualização do nome falhou (HTTP ${res.status}).`,
      );
    }
    return body as SessionView;
  });
}

/**
 * POST /auth/change-password. Troca a senha da conta: as outras
 * sessões são revogadas no servidor e a sessão atual continua
 * válida (nenhum token novo é devolvido nem necessário).
 *
 * Senha atual errada -> 401 com o código distinto
 * `invalid_current_password` (ver `apiErrorCode`); esse 401 NÃO
 * passa pelo refresh/retry — repetir o pedido só gastaria outra
 * tentativa. Validação da nova senha -> 400; pedidos demais -> 429.
 */
export async function changeMyPassword(
  token: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  return withAuthRetry(
    token,
    async (activeToken) => {
      const res = await fetchWithTimeout(
        `${API_BASE_URL}/auth/change-password`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeToken}`,
          },
          // O refresh token identifica a família desta sessão para
          // o servidor a manter viva e revogar as outras. Se ele
          // não a reconhecer, revoga todas e devolve um refresh
          // token novo no corpo — guardá-lo é obrigatório para esta
          // sessão não morrer na próxima renovação.
          body: JSON.stringify({
            currentPassword,
            newPassword,
            refreshToken: (await readRefreshToken()) ?? undefined,
          }),
        },
        LOGIN_TIMEOUT_MS,
      );
      const body = await readJsonSafe(res);
      if (!res.ok) {
        throw new ApiError(
          res.status,
          body,
          `Troca de senha falhou (HTTP ${res.status}).`,
        );
      }
      const replacement = (body as { refreshToken?: unknown } | null)
        ?.refreshToken;
      if (typeof replacement === 'string' && replacement !== '') {
        await saveStoredRefreshToken(replacement);
      }
    },
    (err) => apiErrorCode(err) !== 'invalid_current_password',
  );
}

/**
 * POST /auth/logout-all. Encerra TODAS as sessões da conta no
 * servidor, incluindo a deste aparelho. Quem chama limpa a sessão
 * local e volta ao login só depois do 200 — se o pedido falhar, as
 * sessões continuam vivas e a tela diz isso, sem fingir que saiu.
 * (Um 401 aqui, depois da tentativa de refresh, significa que a
 * sessão já estava morta: o chamador trata-o como saída feita.)
 */
export async function logoutAllFromServer(token: string): Promise<void> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/logout-all`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({}),
      },
      LOGIN_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Sair de todos os aparelhos falhou (HTTP ${res.status}).`,
      );
    }
  });
}

/**
 * GET /auth/me/export. Exporta os dados pessoais do próprio
 * utilizador (LGPD) em JSON: perfil, vínculos, chamadas atendidas,
 * comandos de portão, ações de gestão, convites, links/códigos
 * criados e notificações. A foto do visitante vai só referenciada.
 */
export async function exportMyData(
  token: string,
): Promise<Record<string, unknown>> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/auth/me/export`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
      LOGIN_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Exportação de dados falhou (HTTP ${res.status}).`,
      );
    }
    return body as Record<string, unknown>;
  });
}

/**
 * POST /auth/delete-account. Exclui a própria conta com confirmação
 * por senha: vínculos e sessões revogados, dados pessoais
 * anonimizados; registros de segurança do imóvel são retidos (ver
 * política de privacidade). Senha errada -> 401 com código
 * `invalid_current_password` (sem refresh/retry, como na troca de
 * senha); proprietário/último administrador -> 409 com código.
 */
export async function deleteMyAccount(
  token: string,
  password: string,
): Promise<void> {
  return withAuthRetry(
    token,
    async (activeToken) => {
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
        LOGIN_TIMEOUT_MS,
      );
      const body = await readJsonSafe(res);
      if (!res.ok) {
        throw new ApiError(
          res.status,
          body,
          `Exclusão de conta falhou (HTTP ${res.status}).`,
        );
      }
    },
    (err) => apiErrorCode(err) !== 'invalid_current_password',
  );
}

/** GET /guest/visits. Lista os pedidos pendentes do condomínio. */
export async function listPendingVisits(
  token: string,
): Promise<readonly PendingVisit[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/guest/visits`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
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

/**
 * GET /mobile/calls/history. Lista as chamadas terminadas do
 * morador — só as dirigidas a ele ou atendidas por ele, mais
 * recentes primeiro (limite do servidor: 50). As chamadas de outros
 * moradores nunca vêm nesta resposta.
 */
export async function listCallHistory(
  token: string,
): Promise<readonly CallHistoryEntry[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/calls/history`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Histórico de chamadas indisponível (HTTP ${res.status}).`,
      );
    }
    return (body as { calls: readonly CallHistoryEntry[] }).calls;
  });
}

// ---------------------------------------------------------------------------
// Notificações guardadas (GET /mobile/notifications). Uma entrada por
// chamada dirigida ao morador — criada quando a chamada começa a
// tocar, com o desfecho atualizado quando termina. A lista vem mais
// recente primeiro (limite do servidor: 50 por omissão, máx. 100).
// ---------------------------------------------------------------------------

/** Desfecho de uma notificação guardada. */
export type NotificationOutcome =
  | 'ringing'
  | 'answered'
  | 'missed'
  | 'canceled';

/**
 * Notificação guardada (`GET /mobile/notifications`): `readAt` é
 * nulo enquanto não lida; `organizationName` é o condomínio da
 * chamada.
 */
export interface MobileNotification {
  readonly id: string;
  readonly callId: string;
  readonly visitorName: string;
  readonly unitCode: string;
  readonly organizationName: string;
  readonly outcome: NotificationOutcome;
  readonly deliveredAt: string;
  readonly readAt: string | null;
}

export interface NotificationsListResult {
  readonly notifications: readonly MobileNotification[];
  readonly unreadCount: number;
}

/**
 * GET /mobile/notifications?limit=. Lista as notificações do
 * morador, mais recentes primeiro, com o nº de não lidas.
 */
export async function listNotifications(
  token: string,
  limit = 50,
): Promise<NotificationsListResult> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/notifications?limit=${limit}`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Notificações indisponíveis (HTTP ${res.status}).`,
      );
    }
    return body as NotificationsListResult;
  });
}

/**
 * POST /mobile/notifications/:id/read. Marca uma notificação como
 * lida.
 */
export async function markNotificationRead(
  token: string,
  notificationId: string,
): Promise<{ read: boolean }> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(
      `${API_BASE_URL}/mobile/notifications/${encodeURIComponent(notificationId)}/read`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Marcar notificação como lida falhou (HTTP ${res.status}).`,
      );
    }
    return body as { read: boolean };
  });
}

/**
 * POST /mobile/notifications/read-all. Marca todas as notificações
 * como lidas; devolve quantas foram marcadas.
 */
export async function markAllNotificationsRead(
  token: string,
): Promise<{ read: number }> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(
      `${API_BASE_URL}/mobile/notifications/read-all`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Marcar notificações como lidas falhou (HTTP ${res.status}).`,
      );
    }
    return body as { read: number };
  });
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
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/mobile/push-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
      },
      body: JSON.stringify({ token: pushToken, platform }),
    });
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Registro do token push falhou (HTTP ${res.status}).`,
      );
    }
  });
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
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/mobile/push-token`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeToken}`,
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
  });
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
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(
      `${API_BASE_URL}/mobile/calls/${encodeURIComponent(callId)}/decline`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${activeToken}` },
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
  });
}

export interface GateDeviceView {
  readonly id: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly status: string;
  readonly online: boolean;
  /**
   * Estado de exibição: `unknown` quando o backend não conseguiu
   * confirmar (ex.: nuvem Tuya inacessível) — não é offline.
   * Ausente em backends antigos; nesse caso usa-se `online`.
   */
  readonly onlineState?: 'online' | 'offline' | 'unknown';
  readonly lastSeenAt: string | null;
}

/**
 * GET /gate/devices. Lista os módulos de portão do condomínio.
 * Com 404 (endpoint ainda não publicado), devolve lista vazia —
 * nunca rebenta. Aceita `{ devices: [...] }` (convenção do
 * backend) ou um array direto.
 */
export async function listGateDevices(
  token: string,
): Promise<readonly GateDeviceView[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/gate/devices`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    if (res.status === 404) {
      return [];
    }
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Dispositivos do portão indisponíveis (HTTP ${res.status}).`,
      );
    }
    if (Array.isArray(body)) {
      return body as readonly GateDeviceView[];
    }
    return (body as { devices?: readonly GateDeviceView[] }).devices ?? [];
  });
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

// ---------------------------------------------------------------------------
// Códigos de acesso da casa de temporada (GET/POST/DELETE
// /mobile/access-codes). Papéis (ACCESS_CODE_MANAGE_ROLES no
// backend): resident_owner, org_admin, syndic, technician.
// A senha gerada só vem na resposta do POST — nunca é guardada
// localmente, vive só no estado do ecrã até o utilizador sair.
// ---------------------------------------------------------------------------

/**
 * GET /mobile/access-codes. Lista os códigos do condomínio/unidade.
 * Com 401/403 (papel sem acesso), o chamador esconde a secção.
 */
export async function listAccessCodes(
  token: string,
): Promise<readonly AccessCodeView[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/access-codes`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Códigos de acesso indisponíveis (HTTP ${res.status}).`,
      );
    }
    return (body as { codes: readonly AccessCodeView[] }).codes;
  });
}

/** POST /mobile/access-codes. Cria um código e devolve a senha uma vez. */
export async function createAccessCode(
  token: string,
  body: CreateAccessCodeBody,
): Promise<CreatedAccessCode> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/access-codes`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify(body),
      },
      HOME_FETCH_TIMEOUT_MS,
    );
    const responseBody = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        responseBody,
        `Criação do código falhou (HTTP ${res.status}).`,
      );
    }
    return responseBody as CreatedAccessCode;
  });
}

/** Corpo do PATCH /mobile/access-codes/:codeId (campos opcionais). */
export interface UpdateAccessCodeBody {
  readonly label?: string;
  readonly kind?: AccessCodeKind;
  readonly validFrom?: string;
  readonly validUntil?: string;
}

/**
 * PATCH /mobile/access-codes/:codeId. Edita/estende uma senha de
 * acesso (rótulo, tipo e validade) e devolve a visão atualizada —
 * a senha em si nunca volta (só veio na criação). Senha revogada
 * -> 409; senha de outro imóvel -> 404 (isolamento multi-tenant:
 * não se confirma a existência de senhas de outro tenant).
 */
export async function updateAccessCode(
  token: string,
  codeId: string,
  body: UpdateAccessCodeBody,
): Promise<AccessCodeView> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/access-codes/${encodeURIComponent(codeId)}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify(body),
      },
      HOME_FETCH_TIMEOUT_MS,
    );
    const responseBody = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        responseBody,
        `Edição do código falhou (HTTP ${res.status}).`,
      );
    }
    return responseBody as AccessCodeView;
  });
}

/** DELETE /mobile/access-codes/:codeId. Revoga um código. */
export async function revokeAccessCode(
  token: string,
  codeId: string,
): Promise<{ revoked: boolean }> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/access-codes/${encodeURIComponent(codeId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Revogação do código falhou (HTTP ${res.status}).`,
      );
    }
    return body as { revoked: boolean };
  });
}

// ---------------------------------------------------------------------------
// Casa de temporada: entradas pelo portão (GET /mobile/seasonal/entries)
// e QR fixo do portão (GET /tenant/qr-invitation, só leitura).
// ---------------------------------------------------------------------------

/**
 * Uma entrada registada no portão da casa de temporada
 * (`GET /mobile/seasonal/entries`), mais recentes primeiro.
 * `source`: guest_access_code | guest_link | resident_app |
 * web_admin | call_session | qr_assisted | local_emergency |
 * system_test. `result`: dispatched (comando enviado — NÃO é
 * abertura física confirmada) | device_offline | rejected |
 * error (estes três: não abriu). O registo NÃO guarda o rótulo da
 * senha usada — a tela nunca inventa quem entrou; mostra a origem
 * traduzida, o módulo e o `actorName` quando existe.
 */
export interface SeasonalEntry {
  readonly id: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly result: string;
  readonly resultCode: string | null;
  readonly gateDeviceId: string | null;
  readonly gateDeviceName: string | null;
  readonly gateDeviceCode: string | null;
  readonly actorUserId: string | null;
  readonly actorName: string | null;
  readonly callSessionId: string | null;
}

/**
 * GET /mobile/seasonal/entries?limit=. Entradas do portão da casa
 * de temporada da sessão. 403 quando o imóvel não é casa de
 * temporada ou o papel não gere a casa.
 */
export async function listSeasonalEntries(
  token: string,
  limit = 30,
): Promise<readonly SeasonalEntry[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/seasonal/entries?limit=${limit}`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Entradas indisponíveis (HTTP ${res.status}).`,
      );
    }
    return (body as { entries: readonly SeasonalEntry[] }).entries;
  });
}

/**
 * Estado do QR fixo do portão (`GET /tenant/qr-invitation`): só a
 * existência, a validade e a imagem guardada do QR. O link/token
 * NÃO é recuperável por esta rota — e o app nunca chama o POST que
 * emite um QR novo, porque isso invalidaria o QR impresso no
 * portão. Sem imagem guardada (`qrImageDataUrl: null`), a geração
 * faz-se no painel web.
 */
export interface QrInvitationStatus {
  readonly exists: boolean;
  readonly expiresAt: string | null;
  readonly qrImageDataUrl: string | null;
}

/** GET /tenant/qr-invitation. Só leitura — nunca regenera o QR. */
export async function getQrInvitation(
  token: string,
): Promise<QrInvitationStatus> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/tenant/qr-invitation`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `QR do portão indisponível (HTTP ${res.status}).`,
      );
    }
    return body as QrInvitationStatus;
  });
}

export interface MobileUnitView {
  readonly id: string;
  readonly code: string;
  readonly block: string | null;
}

/**
 * GET /mobile/units. Unidades do imóvel da sessão (papéis
 * org_admin, syndic, technician — os mesmos que convidam). Serve
 * para a sessão sem unidade (o administrador da casa de temporada
 * é org_admin sem unidade) descobrir a unidade única "UNICA" ao
 * criar um código de acesso: o backend exige `unitId` no corpo
 * quando a sessão não tem unidade.
 */
export async function listMobileUnits(
  token: string,
): Promise<readonly MobileUnitView[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/mobile/units`,
      { headers: { Authorization: `Bearer ${activeToken}` } },
      HOME_FETCH_TIMEOUT_MS,
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Unidades indisponíveis (HTTP ${res.status}).`,
      );
    }
    return (body as { units: readonly MobileUnitView[] }).units;
  });
}

// ---------------------------------------------------------------------------
// Links de convidado (GET/POST/DELETE /mobile/guest-links). Papéis:
// resident, resident_owner, org_admin, syndic. A URL completa só vem
// na resposta do POST — nunca é guardada localmente, vive só no
// estado do ecrã até o utilizador sair (como as senhas dos
// access-codes).
// ---------------------------------------------------------------------------

export type GuestLinkStatus = 'active' | 'revoked' | 'expired';

export interface GuestLinkView {
  readonly id: string;
  readonly visitorName: string;
  readonly status: GuestLinkStatus;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly useCount: number;
  readonly createdAt: string;
}

export interface CreateGuestLinkBody {
  readonly visitorName: string;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly maxUses?: number;
  /**
   * Email do visitante (opcional). Quando presente, o backend tenta
   * enviar o link por email; email inválido → 400.
   */
  readonly visitorEmail?: string;
}

export interface CreatedGuestLink {
  readonly id: string;
  readonly organizationId: string;
  readonly unitId: string | null;
  readonly visitorName: string;
  readonly status: GuestLinkStatus;
  readonly validFrom: string;
  readonly validUntil: string;
  /** A URL completa do convidado — só vem nesta resposta, nunca mais. */
  readonly url: string;
  /**
   * true quando o link foi mesmo enviado por email; false quando foi
   * pedido email mas o serviço de email não está configurado (o link
   * tem então de ser partilhado manualmente). Ausente nas respostas
   * do backend anterior a esta opção — nesse caso nada se afirma
   * sobre o envio.
   */
  readonly emailSent?: boolean;
}

/**
 * GET /mobile/guest-links. Lista os links do morador (sem URL/token).
 * Com 404 (endpoint ainda não publicado), devolve lista vazia — o
 * mesmo precedente de `listGateDevices`. Com 401/403 (papel sem
 * acesso), o chamador esconde a secção.
 */
export async function listGuestLinks(
  token: string,
): Promise<readonly GuestLinkView[]> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/mobile/guest-links`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    if (res.status === 404) {
      return [];
    }
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Links de convidado indisponíveis (HTTP ${res.status}).`,
      );
    }
    return (body as { links: readonly GuestLinkView[] }).links;
  });
}

/** POST /mobile/guest-links. Cria um link e devolve a URL uma vez. */
export async function createGuestLink(
  token: string,
  body: CreateGuestLinkBody,
): Promise<CreatedGuestLink> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/mobile/guest-links`, {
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
        `Criação do link falhou (HTTP ${res.status}).`,
      );
    }
    return responseBody as CreatedGuestLink;
  });
}

/** DELETE /mobile/guest-links/:id. Revoga um link. */
export async function revokeGuestLink(
  token: string,
  linkId: string,
): Promise<{ revoked: boolean }> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(
      `${API_BASE_URL}/mobile/guest-links/${encodeURIComponent(linkId)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${activeToken}` },
      },
    );
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Revogação do link falhou (HTTP ${res.status}).`,
      );
    }
    return body as { revoked: boolean };
  });
}

// ---------------------------------------------------------------------------
// Credenciais TURN (GET /calls/turn-credentials). Credenciais efémeras
// (HMAC, com TTL) para a ligação WebRTC usar o relay quando o P2P
// direto não passa. O primeiro iceServer é sempre o STUN do Google;
// os TURN vêm a seguir quando configurados; sem TURN configurado, a
// resposta traz só o STUN.
// ---------------------------------------------------------------------------

/** Um servidor ICE devolvido por GET /calls/turn-credentials. */
export interface TurnIceServer {
  readonly urls: string | readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

/** Resposta de GET /calls/turn-credentials. */
export interface TurnCredentialsResponse {
  readonly iceServers: readonly TurnIceServer[];
  readonly ttlSeconds: number;
}

/** GET /calls/turn-credentials. Credenciais TURN efémeras + STUN. */
export async function getTurnCredentials(
  token: string,
): Promise<TurnCredentialsResponse> {
  return withAuthRetry(token, async (activeToken) => {
    const res = await fetch(`${API_BASE_URL}/calls/turn-credentials`, {
      headers: { Authorization: `Bearer ${activeToken}` },
    });
    const body = await readJsonSafe(res);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        body,
        `Credenciais TURN indisponíveis (HTTP ${res.status}).`,
      );
    }
    return body as TurnCredentialsResponse;
  });
}
