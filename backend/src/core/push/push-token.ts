import { BadRequestException } from '@nestjs/common';

/**
 * Regras do token push do app móvel (fluxo push-notifications).
 *
 * O app regista o token FCM do aparelho em `POST /mobile/push-token`
 * (autenticado) para o backend enviar a notificação de chamada recebida
 * quando o app está fechado ou em segundo plano — ver
 * `docs/architecture/push-notifications.md`. O token é um segredo de
 * entrega (quem o tiver recebe as chamadas do morador): nunca sai em
 * respostas nem em logs.
 *
 * Limites (iguais aos CHECKs da migration 0007):
 * - `token`: 10 a 2048 caracteres, sem espaços (um token FCM tem
 *   ~150 caracteres; a folga é para rotação futura);
 * - `platform`: 'android' | 'ios'.
 */

/** Plataforma do aparelho que registou o token. */
export type PushPlatform = 'android' | 'ios';

/** Token push já validado e normalizado. */
export interface PushTokenInput {
  readonly token: string;
  readonly platform: PushPlatform;
}

/** Tamanho máximo do token FCM (igual ao CHECK da migration 0007). */
export const MAX_PUSH_TOKEN_CHARS = 2048;
/** Tamanho mínimo do token FCM (igual ao CHECK da migration 0007). */
export const MIN_PUSH_TOKEN_CHARS = 10;

/**
 * Valida e normaliza o corpo de `POST /mobile/push-token`.
 * Lança `BadRequestException` com mensagem genérica em qualquer campo
 * em falta, com tipo errado ou acima do limite.
 */
export function validatePushToken(body: unknown): PushTokenInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Token push inválido.');
  }
  const raw = body as Record<string, unknown>;

  const platform = raw['platform'];
  if (platform !== 'android' && platform !== 'ios') {
    throw new BadRequestException('Token push inválido: "platform".');
  }

  const token = raw['token'];
  if (typeof token !== 'string') {
    throw new BadRequestException('Token push inválido: "token".');
  }
  const trimmed = token.trim();
  if (
    trimmed.length < MIN_PUSH_TOKEN_CHARS ||
    trimmed.length > MAX_PUSH_TOKEN_CHARS ||
    /\s/.test(trimmed)
  ) {
    throw new BadRequestException('Token push inválido: "token".');
  }

  return { token: trimmed, platform };
}

/**
 * Extrai o token opcional do corpo de `DELETE /mobile/push-token`.
 * Sem token, o logout apaga TODOS os tokens do utilizador; com token,
 * apaga só esse aparelho. Um corpo vazio ou sem `token` devolve
 * `undefined` (apagar tudo); um `token` presente mas inválido é 400.
 */
export function validateOptionalPushToken(body: unknown): string | undefined {
  if (body === undefined || body === null || body === '') {
    return undefined;
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Token push inválido.');
  }
  const token = (body as Record<string, unknown>)['token'];
  if (token === undefined || token === null) {
    return undefined;
  }
  if (typeof token !== 'string') {
    throw new BadRequestException('Token push inválido: "token".');
  }
  const trimmed = token.trim();
  if (
    trimmed.length < MIN_PUSH_TOKEN_CHARS ||
    trimmed.length > MAX_PUSH_TOKEN_CHARS ||
    /\s/.test(trimmed)
  ) {
    throw new BadRequestException('Token push inválido: "token".');
  }
  return trimmed;
}
