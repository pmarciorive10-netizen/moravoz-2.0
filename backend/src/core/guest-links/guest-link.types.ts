import { BadRequestException } from '@nestjs/common';

/**
 * Links de convidado para visitantes (`moravoz_core.guest_links`).
 *
 * O token em claro (32 bytes aleatórios, base64url) só existe na
 * resposta de criação — dentro da URL completa do link, uma única
 * vez. Depois disso, só o hash SHA-256 fica guardado. Nenhuma
 * resposta de listagem devolve o token nem a URL.
 */

/** Estado de um link (`guest_links.status`). */
export const GUEST_LINK_STATUSES = ['active', 'revoked'] as const;

export type GuestLinkStatus = (typeof GUEST_LINK_STATUSES)[number];

/** Visão pública de um link (o que as listagens devolvem). */
export interface GuestLinkView {
  readonly id: string;
  readonly organizationId: string;
  readonly unitId: string;
  readonly unitCode: string;
  readonly visitorName: string;
  readonly status: GuestLinkStatus;
  readonly validFrom: string;
  readonly validUntil: string;
  /** Nº máximo de aberturas; `null` = ilimitado dentro da janela. */
  readonly maxUses: number | null;
  readonly useCount: number;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

/**
 * Link criado (o que `POST /mobile/guest-links` devolve, 201): a
 * visão mais a URL completa, devolvida UMA ÚNICA VEZ. Quem a recebe
 * tem de a partilhar nessa altura — a API nunca a volta a devolver.
 */
export interface GuestLinkCreatedView extends GuestLinkView {
  readonly url: string;
}

/**
 * Vista mínima da página do visitante (`GET /guest/links/:token`):
 * só o que a página precisa de mostrar antes de abrir o portão.
 * Nunca inclui o token, o hash, o `use_count` nem o `max_uses`.
 */
export interface GuestLinkPageView {
  readonly organizationName: string;
  readonly unitCode: string;
  readonly visitorName: string;
  readonly validUntil: string;
}

/** Entrada validada para criar um link de convidado. */
export interface CreateGuestLinkInput {
  /** Unidade do link; `null` quando omitida no pedido. */
  readonly unitId: string | null;
  readonly visitorName: string;
  readonly validFrom: Date;
  readonly validUntil: Date;
  /** Nº máximo de aberturas; `null` = ilimitado dentro da janela. */
  readonly maxUses: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseGuestLinkDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestException(
      `O campo "${field}" tem de ser uma data ISO (ex.: 2026-12-12T15:00:00.000Z).`,
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`O campo "${field}" não é uma data válida.`);
  }
  return parsed;
}

/**
 * Valida o corpo de criação de um link (400 com mensagem legível;
 * nunca vaza SQL). A unidade é resolvida depois, pelo serviço
 * (omitida → unidade da sessão no app).
 *
 * Nota: o número de WhatsApp do visitante NÃO faz parte do corpo —
 * é só o destino da partilha no app do morador e não é guardado no
 * servidor.
 */
export function validateCreateGuestLinkInput(
  body: unknown,
): CreateGuestLinkInput {
  if (!isRecord(body)) {
    throw new BadRequestException('O corpo do pedido tem de ser um objeto JSON.');
  }
  let unitId: string | null = null;
  if (body.unitId !== undefined && body.unitId !== null) {
    if (typeof body.unitId !== 'string' || body.unitId.trim().length === 0) {
      throw new BadRequestException('O campo "unitId" tem de ser um UUID válido.');
    }
    unitId = body.unitId.trim();
  }
  if (typeof body.visitorName !== 'string') {
    throw new BadRequestException('O campo "visitorName" é obrigatório.');
  }
  const visitorName = body.visitorName.trim();
  if (visitorName.length < 2 || visitorName.length > 80) {
    throw new BadRequestException(
      'O campo "visitorName" tem de ter entre 2 e 80 caracteres.',
    );
  }
  const validFrom = parseGuestLinkDate(body.validFrom, 'validFrom');
  const validUntil = parseGuestLinkDate(body.validUntil, 'validUntil');
  if (validUntil.getTime() <= validFrom.getTime()) {
    throw new BadRequestException(
      'A data de fim da validade tem de ser posterior à data de início.',
    );
  }
  let maxUses: number | null = null;
  if (body.maxUses !== undefined && body.maxUses !== null) {
    if (
      typeof body.maxUses !== 'number' ||
      !Number.isInteger(body.maxUses) ||
      body.maxUses < 1
    ) {
      throw new BadRequestException(
        'O campo "maxUses" tem de ser um número inteiro maior ou igual a 1.',
      );
    }
    maxUses = body.maxUses;
  }
  return { unitId, visitorName, validFrom, validUntil, maxUses };
}
