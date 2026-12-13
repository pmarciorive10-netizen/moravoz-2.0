import { BadRequestException } from '@nestjs/common';

/**
 * Senhas de acesso da casa de temporada (`moravoz_core.access_codes`).
 *
 * A senha em claro (6 dígitos numéricos) só existe na resposta de
 * criação — depois disso, só o hash scrypt fica guardado. Nenhuma
 * resposta de listagem devolve a senha nem o hash.
 */

/** Tipos de senha (`access_codes.kind`). */
export const ACCESS_CODE_KINDS = ['guest', 'visitor'] as const;

export type AccessCodeKind = (typeof ACCESS_CODE_KINDS)[number];

export const ACCESS_CODE_KIND_LABELS: Record<AccessCodeKind, string> = {
  guest: 'Hóspede',
  visitor: 'Visitante',
};

export function isAccessCodeKind(value: unknown): value is AccessCodeKind {
  return (
    typeof value === 'string' &&
    (ACCESS_CODE_KINDS as readonly string[]).includes(value)
  );
}

/** Estado de uma senha (`access_codes.status`). */
export const ACCESS_CODE_STATUSES = ['active', 'revoked'] as const;

export type AccessCodeStatus = (typeof ACCESS_CODE_STATUSES)[number];

/** Visão pública de uma senha (o que as listagens devolvem). */
export interface AccessCodeView {
  readonly id: string;
  readonly organizationId: string;
  readonly unitId: string;
  readonly unitCode: string;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly status: AccessCodeStatus;
  readonly validFrom: string;
  readonly validUntil: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly useCount: number;
}

/**
 * Senha criada (o que `POST .../access-codes` devolve, 201): a visão
 * mais a senha em claro, devolvida UMA ÚNICA VEZ. Quem a recebe tem
 * de a mostrar/guardar nessa altura — a API nunca a volta a devolver.
 */
export interface AccessCodeCreatedView extends AccessCodeView {
  readonly code: string;
}

/** Entrada validada para criar uma senha. */
export interface CreateAccessCodeInput {
  /** Unidade da senha; `null` quando omitida no pedido. */
  readonly unitId: string | null;
  readonly label: string;
  readonly kind: AccessCodeKind;
  readonly validFrom: Date;
  readonly validUntil: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAccessCodeDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(
      `O campo "${field}" precisa ser uma data ISO (ex.: 2026-12-12T15:00:00.000Z).`,
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`O campo "${field}" não é uma data válida.`);
  }
  return parsed;
}

/**
 * Valida o corpo de criação de uma senha (400 com mensagem legível;
 * nunca vaza SQL). A unidade é resolvida depois, pelo serviço
 * (omitida → unidade única do imóvel, ou unidade da sessão no app).
 */
export function validateCreateAccessCodeInput(
  body: unknown,
): CreateAccessCodeInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  let unitId: string | null = null;
  if (body.unitId !== undefined && body.unitId !== null) {
    if (typeof body.unitId !== 'string' || body.unitId.trim().length === 0) {
      throw new BadRequestException('O campo "unitId" precisa ser um UUID válido.');
    }
    unitId = body.unitId.trim();
  }
  if (typeof body.label !== 'string') {
    throw new BadRequestException('O campo "label" é obrigatório.');
  }
  const label = body.label.trim();
  if (label.length < 2 || label.length > 80) {
    throw new BadRequestException(
      'O campo "label" precisa ter entre 2 e 80 caracteres.',
    );
  }
  if (!isAccessCodeKind(body.kind)) {
    throw new BadRequestException(
      'O campo "kind" precisa ser "guest" ou "visitor".',
    );
  }
  const validFrom = parseAccessCodeDate(body.validFrom, 'validFrom');
  const validUntil = parseAccessCodeDate(body.validUntil, 'validUntil');
  if (validUntil.getTime() <= validFrom.getTime()) {
    throw new BadRequestException(
      'A data de fim da validade precisa ser posterior à data de início.',
    );
  }
  return { unitId, label, kind: body.kind, validFrom, validUntil };
}

/**
 * Entrada validada para editar uma senha (`PATCH .../access-codes/:codeId`).
 * Todos os campos são opcionais, mas pelo menos um tem de vir; os
 * campos presentes seguem exatamente a validação da criação. A
 * janela final (depois de fundir com os valores guardados) é
 * validada pelo serviço. A senha em si (hash) nunca muda.
 */
export interface UpdateAccessCodeInput {
  readonly label?: string;
  readonly kind?: AccessCodeKind;
  readonly validFrom?: Date;
  readonly validUntil?: Date;
}

export function validateUpdateAccessCodeInput(
  body: unknown,
): UpdateAccessCodeInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const input: {
    label?: string;
    kind?: AccessCodeKind;
    validFrom?: Date;
    validUntil?: Date;
  } = {};
  if (body.label !== undefined) {
    if (typeof body.label !== 'string') {
      throw new BadRequestException('O campo "label" precisa ser texto.');
    }
    const label = body.label.trim();
    if (label.length < 2 || label.length > 80) {
      throw new BadRequestException(
        'O campo "label" precisa ter entre 2 e 80 caracteres.',
      );
    }
    input.label = label;
  }
  if (body.kind !== undefined) {
    if (!isAccessCodeKind(body.kind)) {
      throw new BadRequestException(
        'O campo "kind" precisa ser "guest" ou "visitor".',
      );
    }
    input.kind = body.kind;
  }
  if (body.validFrom !== undefined) {
    input.validFrom = parseAccessCodeDate(body.validFrom, 'validFrom');
  }
  if (body.validUntil !== undefined) {
    input.validUntil = parseAccessCodeDate(body.validUntil, 'validUntil');
  }
  if (Object.keys(input).length === 0) {
    throw new BadRequestException(
      'Indique pelo menos um campo para editar: "label", "kind", "validFrom" ou "validUntil".',
    );
  }
  return input;
}

/**
 * Origens de abertura registadas em `gate_access_logs.trigger_source`
 * (CHECK das migrations 0002/0011/0012), devolvidas tal como estão
 * guardadas — sem tradução nem invenção de origem.
 */
export const SEASONAL_ENTRY_SOURCES = [
  'resident_app',
  'web_admin',
  'call_session',
  'qr_assisted',
  'local_emergency',
  'system_test',
  'guest_access_code',
  'guest_link',
] as const;

export type SeasonalEntrySource = (typeof SEASONAL_ENTRY_SOURCES)[number];

/**
 * Uma entrada do histórico de aberturas do imóvel
 * (`GET /mobile/seasonal/entries`): uma linha `command_dispatch` de
 * `gate_access_logs` do tenant da sessão, mais recentes primeiro.
 *
 * Honestidade dos dados: `gate_access_logs` NÃO guarda qual senha
 * (nem qual link) abriu — só a origem (`guest_access_code`/
 * `guest_link`), sem `access_code_id`/rótulo. Por isso esta vista
 * não traz `accessCodeId`/`accessCodeLabel`: ligá-los exigiria uma
 * migration nova (coluna + preenchimento no despacho), fora do
 * âmbito aditivo sem migration. `result` é o resultado do despacho
 * (`dispatched` = comando aceite pelo meio de envio, NÃO confirma
 * abertura física; `device_offline`/`rejected`/`error` = não abriu).
 */
export interface SeasonalEntryView {
  readonly id: string;
  /** `gate_access_logs.executed_at` em ISO. */
  readonly occurredAt: string;
  readonly source: SeasonalEntrySource;
  readonly result: string;
  readonly resultCode: string | null;
  readonly gateDeviceId: string;
  readonly gateDeviceName: string | null;
  readonly gateDeviceCode: string | null;
  /** Quem abriu, quando há ator (morador/admin); `null` no hóspede anónimo. */
  readonly actorUserId: string | null;
  readonly actorName: string | null;
  readonly callSessionId: string | null;
}
