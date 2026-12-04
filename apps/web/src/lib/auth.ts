// Sessão do navegador: o token JWT vive só no localStorage do utilizador.
// Nunca é enviado para outro destino além do backend MoraVoz.

const TOKEN_KEY = 'moravoz_token';
const EXPIRES_AT_KEY = 'moravoz_token_expires_at';

export function saveSession(token: string, expiresInSeconds: number): void {
  window.localStorage.setItem(TOKEN_KEY, token);
  window.localStorage.setItem(
    EXPIRES_AT_KEY,
    String(Date.now() + expiresInSeconds * 1000),
  );
}

export function readToken(): string | null {
  return window.localStorage.getItem(TOKEN_KEY);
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
}
