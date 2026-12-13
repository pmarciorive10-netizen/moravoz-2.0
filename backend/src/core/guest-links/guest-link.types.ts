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
 *
 * `emailSent` é `true` só quando o email do link saiu de facto para
 * o `visitorEmail` indicado; sem email configurado (ou sem
 * `visitorEmail`) é `false` e a URL vem na mesma para partilha
 * manual — nunca se diz que o email saiu quando não saiu.
 */
export interface GuestLinkCreatedView extends GuestLinkView {
  readonly url: string;
  readonly emailSent: boolean;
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
  /**
   * Email do visitante (opcional): quando indicado, o link é enviado
   * automaticamente por email. `null` = sem envio automático (o
   * morador partilha o link manualmente). É TRANSIENTE: só serve
   * para o envio e NÃO é guardado na tabela `guest_links` (como o
   * número de WhatsApp, que também não é guardado).
   */
  readonly visitorEmail: string | null;
}

/** Mesma regra de email dos convites (`invitation.types.ts`). */
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseGuestLinkDate(value: unknown, field: string): Date {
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
 * Valida o corpo de criação de um link (400 com mensagem legível;
 * nunca vaza SQL). A unidade é resolvida depois, pelo serviço
 * (omitida → unidade da sessão no app).
 *
 * Nota: o número de WhatsApp do visitante NÃO faz parte do corpo —
 * é só o destino da partilha no app do morador e não é guardado no
 * servidor. O mesmo vale para o email do visitante (`visitorEmail`):
 * é só o destino do envio automático e não é guardado — depois do
 * envio, nada fica na tabela.
 */
export function validateCreateGuestLinkInput(
  body: unknown,
): CreateGuestLinkInput {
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
  if (typeof body.visitorName !== 'string') {
    throw new BadRequestException('O campo "visitorName" é obrigatório.');
  }
  const visitorName = body.visitorName.trim();
  if (visitorName.length < 2 || visitorName.length > 80) {
    throw new BadRequestException(
      'O campo "visitorName" precisa ter entre 2 e 80 caracteres.',
    );
  }
  const validFrom = parseGuestLinkDate(body.validFrom, 'validFrom');
  const validUntil = parseGuestLinkDate(body.validUntil, 'validUntil');
  if (validUntil.getTime() <= validFrom.getTime()) {
    throw new BadRequestException(
      'A data de fim da validade precisa ser posterior à data de início.',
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
        'O campo "maxUses" precisa ser um número inteiro maior ou igual a 1.',
      );
    }
    maxUses = body.maxUses;
  }
  let visitorEmail: string | null = null;
  if (body.visitorEmail !== undefined && body.visitorEmail !== null) {
    if (typeof body.visitorEmail !== 'string') {
      throw new BadRequestException(
        'O campo "visitorEmail" precisa ser um email válido.',
      );
    }
    const normalized = body.visitorEmail.trim().toLowerCase();
    if (
      normalized.length < 5 ||
      normalized.length > 254 ||
      !EMAIL_REGEX.test(normalized)
    ) {
      throw new BadRequestException(
        'O campo "visitorEmail" precisa ser um email válido.',
      );
    }
    visitorEmail = normalized;
  }
  return { unitId, visitorName, validFrom, validUntil, maxUses, visitorEmail };
}
