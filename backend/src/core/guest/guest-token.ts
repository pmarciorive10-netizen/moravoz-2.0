import { createHash } from 'node:crypto';

/**
 * Regras do token de convite do visitante (fluxo guest).
 *
 * O token que o visitante recebe (no QR ou digitado à mão) é validado
 * pelo hash SHA-256 em hexadecimal (64 caracteres) guardado em
 * `moravoz_core.unit_invitations.activation_token_hash` — exatamente o
 * mesmo formato já usado para convites de moradores. O token puro nunca
 * é armazenado nem devolvido pela API.
 *
 * Formato aceite para o token: 16 a 128 caracteres base64url
 * (`[A-Za-z0-9_-]`). Tokens fora deste formato são recusados com a mesma
 * resposta genérica de "convite inválido" (sem revelar o motivo).
 */

/** Hash SHA-256 em hexadecimal (64 caracteres) do token de convite. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Formato aceite para um token de convite. */
export function isValidInvitationTokenFormat(token: unknown): token is string {
  return (
    typeof token === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(token)
  );
}

/** Nome do visitante: 2 a 80 caracteres depois de remover espaços. */
export function isValidVisitorName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.trim().length >= 2 &&
    name.trim().length <= 80
  );
}

/** UUID (v1-v5) em minúsculas ou maiúsculas, com hífens. */
export function isValidUuidFormat(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      value,
    )
  );
}

/** Linha de convite lida do banco (só os campos necessários à decisão). */
export interface InvitationRow {
  readonly status: string;
  readonly expiresAt: Date | string;
}

/**
 * Decide se um convite pode originar um pedido de visita: tem de estar
 * `approved` e dentro da validade. Qualquer outro caso é "inválido ou
 * expirado" — a API responde sempre com a mesma mensagem genérica.
 */
export function isInvitationUsable(
  row: InvitationRow | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!row) {
    return false;
  }
  if (row.status !== 'approved') {
    return false;
  }
  const expiresAt =
    row.expiresAt instanceof Date ? row.expiresAt : new Date(row.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) {
    return false;
  }
  return expiresAt.getTime() > now.getTime();
}
