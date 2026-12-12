// Sessão do navegador: o token JWT vive só no localStorage do utilizador.
// Nunca é enviado para outro destino além do backend MoraVoz.
//
// O access token expira ao fim do TTL (15 minutos por omissão), mas a
// sessão NÃO acaba aí: o refresh token (opaco, sem expiração por tempo
// — ver `backend/src/core/auth/`) renova o access token quando ele
// expira. A sessão só termina no logout (tocar em Sair), na
// reutilização detetada ou na suspensão da conta — ver `lib/api.ts`
// (`refreshStoredSession`).

const TOKEN_KEY = 'moravoz_token';
const EXPIRES_AT_KEY = 'moravoz_token_expires_at';
const REFRESH_TOKEN_KEY = 'moravoz_refresh_token';

/**
 * Guarda a sessão: access token + expiração + refresh token (quando o
 * login o devolve). Sem refresh token (login degradado — a base não o
 * registou), apaga-se qualquer refresh token antigo guardado, para
 * não renovar a sessão com o token de outro login.
 */
export function saveSession(
  token: string,
  expiresInSeconds: number,
  refreshToken?: string | null,
): void {
  window.localStorage.setItem(TOKEN_KEY, token);
  window.localStorage.setItem(
    EXPIRES_AT_KEY,
    String(Date.now() + expiresInSeconds * 1000),
  );
  if (refreshToken) {
    window.localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
  } else {
    window.localStorage.removeItem(REFRESH_TOKEN_KEY);
  }
}

export function readToken(): string | null {
  return window.localStorage.getItem(TOKEN_KEY);
}

export function readRefreshToken(): string | null {
  return window.localStorage.getItem(REFRESH_TOKEN_KEY);
}

/**
 * Substitui só o refresh token guardado (troca de senha devolve um
 * novo quando não reconhece a família atual — ver `changePassword`
 * em `lib/api.ts`).
 */
export function saveRefreshToken(refreshToken: string): void {
  window.localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
}

export function readTokenExpiresAt(): number | null {
  const raw = window.localStorage.getItem(EXPIRES_AT_KEY);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function clearSession(): void {
  window.localStorage.removeItem(TOKEN_KEY);
  window.localStorage.removeItem(EXPIRES_AT_KEY);
  window.localStorage.removeItem(REFRESH_TOKEN_KEY);
}
