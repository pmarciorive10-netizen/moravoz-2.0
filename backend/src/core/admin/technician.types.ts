import { BadRequestException } from '@nestjs/common';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import { deriveFullNameFromEmail } from './admin.types';

/**
 * Técnicos (passo 4): o dono regista técnicos e atribui-lhes
 * imóveis. Um técnico só vê os imóveis que o dono lhe atribuiu —
 * cada atribuição é um vínculo `technician` (sem unidade) no
 * tenant do imóvel, e o técnico usa o painel de gestão por imóvel
 * (passo 3) nesses imóveis.
 *
 * Desenho do registo/atribuição (sem migration nova):
 *
 * - Conta já existente e ativa: a atribuição cria/reativa o vínculo
 *   `technician` diretamente como `active`. Sem convite, sem email
 *   e sem tocar na senha nem nas sessões — a pessoa entra com a
 *   conta que já tem.
 * - Email novo (ou conta ainda `invited`, sem senha): UM só convite
 *   de primeiro acesso (fluxo existente, 7 dias), criado no
 *   primeiro imóvel da lista; os outros imóveis recebem o vínculo
 *   `technician` já como `active`. Enquanto a conta estiver
 *   `invited` não há login possível (a validação de sessão exige
 *   utilizador `active`), por isso esses vínculos não dão acesso
 *   nenhum antes da aceitação; quando o técnico aceita o convite e
 *   define a senha, todos os imóveis atribuídos ficam acessíveis
 *   de uma vez. Resultado: um técnico novo recebe exatamente UM
 *   email, tenha 1 ou 20 imóveis.
 * - Desatribuir: o vínculo passa a `revoked` (valor que o CHECK de
 *   `organization_memberships.status` da migration 0001 já aceita)
 *   — nunca se apaga a linha — e qualquer convite de técnico
 *   pendente desse imóvel é revogado. Reatribuir reativa a mesma
 *   linha.
 *
 * Só o dono global regista/atribui técnicos: as rotas vivem em
 * `/admin/technicians` sob `withOwnerValidatedSession`, e o papel
 * `technician` entrou em `OWNER_INVITABLE_ROLES` mas continua fora
 * de `TENANT_INVITABLE_ROLES` (org_admin/síndico/técnico convidam
 * só moradores).
 */

/** Máximo de imóveis por pedido de registo/atribuição. */
export const MAX_TECHNICIAN_ORGANIZATIONS = 50;

/** Um imóvel atribuído a um técnico (vista da página de técnicos). */
export interface TechnicianAssignmentView {
  readonly organizationId: string;
  readonly organizationName: string;
  /** `condominium` | `residence` | `seasonal_house` (ou herança da 0001). */
  readonly organizationType: string;
  /** Estado do imóvel (`active`, `suspended`, `archived`…). */
  readonly organizationStatus: string;
  /** Estado do vínculo: `active` | `invited` | `suspended`. */
  readonly membershipStatus: string;
}

/** Um técnico na lista do dono, com os imóveis atribuídos. */
export interface TechnicianView {
  readonly userId: string;
  readonly fullName: string;
  readonly email: string;
  /** Estado da conta: `active` | `invited` | `suspended` | `archived`. */
  readonly status: string;
  readonly assignments: readonly TechnicianAssignmentView[];
}

/**
 * Resposta do registo/atribuição. `invitationUrl` só vem quando foi
 * criado um convite novo (email novo) — uma só vez, para partilha
 * manual quando `emailSent` é `false`. Conta existente nunca gera
 * convite nem email: `existingAccount: true`, `invitationUrl: null`.
 */
export interface TechnicianAssignmentResult {
  readonly technician: TechnicianView;
  readonly existingAccount: boolean;
  readonly invitationUrl: string | null;
  readonly emailSent: boolean;
  /** Já havia um convite pendente para este email (não se enviou outro). */
  readonly invitationPending: boolean;
  /** Imóveis cuja atribuição foi criada/reativada neste pedido. */
  readonly assignedOrganizationIds: readonly string[];
  /** Imóveis onde o técnico já tinha acesso ativo (nada mudou). */
  readonly alreadyAssignedOrganizationIds: readonly string[];
}

/** Resposta da desatribuição de um imóvel. */
export interface TechnicianUnassignResult {
  readonly unassigned: true;
  /** `true` quando o vínculo já estava revogado (pedido repetido). */
  readonly alreadyRevoked: boolean;
  /**
   * `true` quando o técnico ainda não fez o primeiro acesso, ficou
   * sem convite pendente e continua com outros imóveis atribuídos:
   * precisa de um convite novo (atribuir um imóvel gera-o) para
   * conseguir definir a senha.
   */
  readonly needsNewInvitation: boolean;
}

export interface RegisterTechnicianInput {
  readonly email: string;
  readonly fullName: string;
  readonly organizationIds: readonly string[];
}

export interface AssignTechnicianInput {
  readonly organizationIds: readonly string[];
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readBodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  return body as Record<string, unknown>;
}

function readOrganizationIds(body: Record<string, unknown>): string[] {
  const raw = body['organizationIds'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BadRequestException(
      'Indique pelo menos um imóvel para atribuir ao técnico.',
    );
  }
  if (raw.length > MAX_TECHNICIAN_ORGANIZATIONS) {
    throw new BadRequestException(
      `No máximo ${MAX_TECHNICIAN_ORGANIZATIONS} imóveis por pedido.`,
    );
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !STANDARD_UUID_REGEX.test(item.trim())) {
      throw new BadRequestException(
        'A lista de imóveis tem um identificador inválido.',
      );
    }
    const id = item.trim().toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Corpo do registo de técnico: `{email, fullName?, organizationIds}`.
 * O nome é opcional — sem ele deriva-se do email, como nos convites
 * do cadastro de imóvel (passo 2).
 */
export function validateRegisterTechnicianInput(
  body: unknown,
): RegisterTechnicianInput {
  const record = readBodyObject(body);
  if (typeof record['email'] !== 'string') {
    throw new BadRequestException('E-mail é obrigatório.');
  }
  const email = record['email'].trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new BadRequestException('E-mail inválido.');
  }
  let fullName: string | null = null;
  if (record['fullName'] !== undefined && record['fullName'] !== null) {
    if (typeof record['fullName'] !== 'string') {
      throw new BadRequestException('O nome do técnico tem de ser texto.');
    }
    fullName = record['fullName'].trim();
    if (fullName.length === 0) fullName = null;
    if (fullName !== null && fullName.length < 2) {
      throw new BadRequestException('O nome do técnico é demasiado curto.');
    }
    if (fullName !== null && fullName.length > 160) {
      throw new BadRequestException(
        'O nome do técnico é demasiado longo (máx. 160).',
      );
    }
  }
  return {
    email,
    fullName: fullName ?? deriveFullNameFromEmail(email),
    organizationIds: readOrganizationIds(record),
  };
}

/** Corpo da atribuição de imóveis: `{organizationIds}`. */
export function validateAssignTechnicianInput(
  body: unknown,
): AssignTechnicianInput {
  return { organizationIds: readOrganizationIds(readBodyObject(body)) };
}

/** Identificador UUID de um parâmetro de rota (`:userId`, `:organizationId`). */
export function requireTechnicianPathId(value: string, label: string): string {
  if (typeof value !== 'string' || !STANDARD_UUID_REGEX.test(value.trim())) {
    throw new BadRequestException(`${label} inválido.`);
  }
  return value.trim().toLowerCase();
}
