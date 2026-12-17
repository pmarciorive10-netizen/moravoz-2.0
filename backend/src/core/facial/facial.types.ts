import { BadRequestException } from '@nestjs/common';

/**
 * MoraVoz Facial — cadastro facial por imóvel (condomínio,
 * residência ou casa de temporada) e terminal fixo na entrada.
 *
 * O template (embedding do rosto) é dado biométrico: no banco só
 * fica o ciphertext AES-256-GCM (ver `facial.service.ts`); em claro
 * ele só aparece em dois sítios — no pedido de cadastro e na
 * resposta autenticada de sincronização do terminal
 * (`GET /facial/terminal/sync`). Listagens nunca devolvem template.
 */

/** Papéis que gerem cadastros faciais de outras pessoas no imóvel. */
export const FACIAL_MANAGE_ROLES = [
  'org_admin',
  'syndic',
  'resident_owner',
] as const;

/** Estado de um cadastro (`facial_enrollments.status`). */
export const FACIAL_ENROLLMENT_STATUSES = ['active', 'revoked'] as const;

export type FacialEnrollmentStatus =
  (typeof FACIAL_ENROLLMENT_STATUSES)[number];

/** Resultado de um evento do terminal (`facial_access_events.result`). */
export const FACIAL_EVENT_RESULTS = ['recognized', 'denied'] as const;

export type FacialEventResult = (typeof FACIAL_EVENT_RESULTS)[number];

/**
 * Limiar mínimo de similaridade para o terminal abrir o portão
 * (decisão do protótipo de bancada, 17/12/2026 — a calibrar no
 * teste do Galaxy A17). Abaixo disto, `POST /facial/terminal/open`
 * regista `denied` e responde 403, sem tocar no portão.
 */
export const FACIAL_RECOGNITION_THRESHOLD = 0.6;

/** Cooldown de abertura por cadastro + login do terminal. */
export const FACIAL_OPEN_COOLDOWN_MS = 10_000;

/** Validade do pacote de sincronização do terminal (72 h). */
export const FACIAL_SYNC_TTL_MS = 72 * 60 * 60 * 1000;

export const FACIAL_TEMPLATE_MIN_LENGTH = 64;
export const FACIAL_TEMPLATE_MAX_LENGTH = 1024;

/** Visão pública de um cadastro (sem template, sempre). */
export interface FacialEnrollmentView {
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly email: string;
  readonly status: FacialEnrollmentStatus;
  readonly modelVersion: string;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
  readonly consentedAt: string;
  readonly createdAt: string;
}

/** Um cadastro no pacote do terminal (template em claro, só aqui). */
export interface FacialTerminalEnrollment {
  readonly id: string;
  readonly userId: string;
  readonly displayName: string;
  readonly template: readonly number[];
  readonly modelVersion: string;
  readonly validFrom: string | null;
  readonly validUntil: string | null;
}

/** Resposta de `GET /facial/terminal/sync`. */
export interface FacialTerminalSyncView {
  readonly tenantId: string;
  readonly organizationName: string;
  readonly organizationType: string;
  readonly syncedAt: string;
  /** `syncedAt + 72h`: depois disto o terminal tem de ressincronizar. */
  readonly expiresAt: string;
  readonly enrollments: readonly FacialTerminalEnrollment[];
}

/** Resposta de `POST /facial/terminal/open`. */
export interface FacialTerminalOpenResult {
  /**
   * `true` só quando o comando foi aceite pelo meio de envio
   * (`result: 'dispatched'`) — como no resto do MoraVoz, não
   * confirma abertura física do relé.
   */
  readonly opened: boolean;
  readonly result: 'dispatched' | 'device_offline';
  readonly gateDeviceId: string;
  readonly commandId: string;
  readonly message: string;
}

/** Entrada validada de `POST /facial/enrollments`. */
export interface CreateFacialEnrollmentInput {
  readonly userId: string;
  readonly template: readonly number[];
  readonly modelVersion: string;
  readonly consentVersion: string;
  readonly validFrom: Date | null;
  readonly validUntil: Date | null;
}

/** Entrada validada de `POST /facial/terminal/events`. */
export interface FacialTerminalEventInput {
  readonly userId: string | null;
  readonly result: FacialEventResult;
  readonly score: number | null;
}

/** Entrada validada de `POST /facial/terminal/open`. */
export interface FacialTerminalOpenInput {
  readonly enrollmentId: string;
  readonly userId: string;
  readonly score: number;
  readonly gateDeviceId: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireUuidField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (!isUuid(value)) {
    throw new BadRequestException(
      `O campo "${field}" precisa ser um UUID válido.`,
    );
  }
  return value.toLowerCase();
}

function optionalUuidField(
  body: Record<string, unknown>,
  field: string,
): string | null {
  const value = body[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (!isUuid(value)) {
    throw new BadRequestException(
      `O campo "${field}" precisa ser um UUID válido.`,
    );
  }
  return value.toLowerCase();
}

function requireShortTextField(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(`O campo "${field}" é obrigatório.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 64) {
    throw new BadRequestException(
      `O campo "${field}" precisa ter no máximo 64 caracteres.`,
    );
  }
  return trimmed;
}

function optionalDateField(
  body: Record<string, unknown>,
  field: string,
): Date | null {
  const value = body[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(
      `O campo "${field}" precisa ser uma data ISO (ex.: 2026-12-20T12:00:00.000Z).`,
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`O campo "${field}" não é uma data válida.`);
  }
  return parsed;
}

function requireScoreField(
  body: Record<string, unknown>,
  field: string,
): number {
  const value = body[field];
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < -1 ||
    value > 1
  ) {
    throw new BadRequestException(
      `O campo "${field}" precisa ser um número entre -1 e 1.`,
    );
  }
  return value;
}

function optionalScoreField(
  body: Record<string, unknown>,
  field: string,
): number | null {
  if (body[field] === undefined || body[field] === null) {
    return null;
  }
  return requireScoreField(body, field);
}

/**
 * Valida o corpo de cadastro facial (400 com mensagem legível).
 * Consentimento é obrigatório e explícito (`consentAccepted: true`)
 * — sem ele não há cadastro, seja quem for a cadastrar.
 */
export function validateCreateFacialEnrollmentInput(
  body: unknown,
): CreateFacialEnrollmentInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const userId = requireUuidField(body, 'userId');
  if (body.consentAccepted !== true) {
    throw new BadRequestException(
      'O cadastro facial exige o consentimento da pessoa ("consentAccepted": true).',
    );
  }
  const template = body.template;
  if (
    !Array.isArray(template) ||
    template.length < FACIAL_TEMPLATE_MIN_LENGTH ||
    template.length > FACIAL_TEMPLATE_MAX_LENGTH ||
    template.some(
      (value) => typeof value !== 'number' || !Number.isFinite(value),
    )
  ) {
    throw new BadRequestException(
      `O campo "template" precisa ser uma lista de ${FACIAL_TEMPLATE_MIN_LENGTH} a ${FACIAL_TEMPLATE_MAX_LENGTH} números finitos.`,
    );
  }
  const modelVersion = requireShortTextField(body, 'modelVersion');
  const consentVersion = requireShortTextField(body, 'consentVersion');
  const validFrom = optionalDateField(body, 'validFrom');
  const validUntil = optionalDateField(body, 'validUntil');
  if (
    validFrom !== null &&
    validUntil !== null &&
    validUntil.getTime() <= validFrom.getTime()
  ) {
    throw new BadRequestException(
      'A data de fim da validade precisa ser posterior à data de início.',
    );
  }
  return {
    userId,
    template: [...(template as number[])],
    modelVersion,
    consentVersion,
    validFrom,
    validUntil,
  };
}

/** Valida o corpo de `POST /facial/terminal/events` (sem imagem). */
export function validateFacialTerminalEventInput(
  body: unknown,
): FacialTerminalEventInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const result = body.result;
  if (result !== 'recognized' && result !== 'denied') {
    throw new BadRequestException(
      'O campo "result" precisa ser "recognized" ou "denied".',
    );
  }
  return {
    userId: optionalUuidField(body, 'userId'),
    result,
    score: optionalScoreField(body, 'score'),
  };
}

/** Valida o corpo de `POST /facial/terminal/open`. */
export function validateFacialTerminalOpenInput(
  body: unknown,
): FacialTerminalOpenInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  return {
    enrollmentId: requireUuidField(body, 'enrollmentId'),
    userId: requireUuidField(body, 'userId'),
    score: requireScoreField(body, 'score'),
    gateDeviceId: optionalUuidField(body, 'gateDeviceId'),
  };
}
