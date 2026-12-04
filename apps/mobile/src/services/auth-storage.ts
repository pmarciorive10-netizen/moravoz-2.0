// ===========================================================================
// MoraVoz 2.0 — Sessão do morador no app (apps/mobile)
// ===========================================================================
// O token JWT vive no armazenamento persistente do aparelho
// (AsyncStorage) e só é enviado ao backend MoraVoz. A sessão expira
// ao fim do TTL do token (15 minutos por omissão no backend de testes);
// quando expira, o app volta ao login.
// ===========================================================================

import AsyncStorage from '@react-native-async-storage/async-storage';

const TOKEN_KEY = 'moravoz_token';
const EXPIRES_AT_KEY = 'moravoz_token_expires_at';

export async function saveSession(
  token: string,
  expiresInSeconds: number,
): Promise<void> {
  await AsyncStorage.setItem(TOKEN_KEY, token);
  await AsyncStorage.setItem(
    EXPIRES_AT_KEY,
    String(Date.now() + expiresInSeconds * 1000),
  );
}

export async function readToken(): Promise<string | null> {
  return AsyncStorage.getItem(TOKEN_KEY);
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
}
