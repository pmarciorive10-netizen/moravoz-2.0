// ===========================================================================
// MoraVoz 2.0 — Sessão do morador no app (apps/mobile)
// ===========================================================================
// O token JWT vive no armazenamento persistente do aparelho
// (AsyncStorage) e só é enviado ao backend MoraVoz. O access token
// expira ao fim do TTL (15 minutos por omissão no backend de testes),
// mas a sessão NÃO acaba aí: o refresh token (opaco, sem expiração
// por tempo — ver `backend/src/core/auth/`) renova o access token
// quando ele expira. A sessão só termina no logout (tocar em Sair),
// na reutilização detetada ou na suspensão da conta — ver
// `services/api.ts` (`refreshStoredSession`).
// ===========================================================================

import AsyncStorage from '@react-native-async-storage/async-storage';

const TOKEN_KEY = 'moravoz_token';
const EXPIRES_AT_KEY = 'moravoz_token_expires_at';
const REFRESH_TOKEN_KEY = 'moravoz_refresh_token';

/**
 * Guarda a sessão: access token + expiração + refresh token (quando
 * o login o devolve). Sem refresh token (login degradado — a base
 * não o registou), apaga-se qualquer refresh token antigo guardado,
 * para não renovar a sessão com o token de outro login.
 */
export async function saveSession(
  token: string,
  expiresInSeconds: number,
  refreshToken?: string | null,
): Promise<void> {
  await AsyncStorage.setItem(TOKEN_KEY, token);
  await AsyncStorage.setItem(
    EXPIRES_AT_KEY,
    String(Date.now() + expiresInSeconds * 1000),
  );
  if (refreshToken) {
    await AsyncStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
  } else {
    await AsyncStorage.removeItem(REFRESH_TOKEN_KEY);
  }
}

export async function readToken(): Promise<string | null> {
  return AsyncStorage.getItem(TOKEN_KEY);
}

export async function readRefreshToken(): Promise<string | null> {
  return AsyncStorage.getItem(REFRESH_TOKEN_KEY);
}

/**
 * Substitui só o refresh token guardado (troca de senha devolve um
 * novo quando não reconhece a família atual — ver
 * `changeMyPassword` em `services/api.ts`).
 */
export async function saveRefreshToken(refreshToken: string): Promise<void> {
  await AsyncStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
}

export async function readTokenExpiresAt(): Promise<number | null> {
  const raw = await AsyncStorage.getItem(EXPIRES_AT_KEY);
  if (!raw) {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export async function clearSession(): Promise<void> {
  await AsyncStorage.removeItem(TOKEN_KEY);
  await AsyncStorage.removeItem(EXPIRES_AT_KEY);
  await AsyncStorage.removeItem(REFRESH_TOKEN_KEY);
}
