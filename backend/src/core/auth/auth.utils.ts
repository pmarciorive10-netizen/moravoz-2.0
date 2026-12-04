/**
 * Extrai o token de um cabeçalho `Authorization: Bearer <token>`.
 * Devolve `null` quando ausente ou malformado (o guard trata como 401).
 */
export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | null {
  const header = Array.isArray(authorizationHeader)
    ? authorizationHeader[0]
    : authorizationHeader;
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*)$/.exec(
    header.trim(),
  );
  return match?.[1] ?? null;
}

export function base64UrlEncode(input: Buffer | string): string {
  return Buffer.isBuffer(input)
    ? input.toString('base64url')
    : Buffer.from(input, 'utf8').toString('base64url');
}

export function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}
