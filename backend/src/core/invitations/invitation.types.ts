import { BadRequestException } from '@nestjs/common';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import type { MembershipRole } from '../auth/auth.types';

/** Validade do convite de primeiro acesso (7 dias). */
export const INVITATION_VALIDITY_DAYS = 7;
/** Validade do token de recuperação de senha (1 hora). */
export const PASSWORD_RESET_VALIDITY_MINUTES = 60;
/** Senha mínima aceite no primeiro acesso e na recuperação. */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 256;

/** Origem do painel web (primeiro acesso / redefinição de senha). */
export const DEFAULT_WEB_APP_URL = 'https://moravoz-web.onrender.com';

/**
 * Papéis que o dono global pode conceder por convite. `technician`
 * entrou no passo 4 (página de técnicos do dono): só o dono regista
 * técnicos e atribui-lhes imóveis. `doorman` continua DE FORA por
 * decisão de produto (ver `docs/architecture/invites-and-recovery.md`).
 */
export const OWNER_INVITABLE_ROLES: readonly MembershipRole[] = [
  'org_admin',
  'syndic',
  'technician',
  'resident_owner',
  'resident',
  'dependent',
] as const;

/**
 * Papéis que um org_admin/síndico/técnico pode conceder dentro do
 * próprio condomínio. Um síndico NÃO cria outro síndico nem
 * org_admin, e ninguém do imóvel cria técnicos: os papéis de gestão
 * e o técnico são concedidos só pelo dono global.
 */
export const TENANT_INVITABLE_ROLES: readonly MembershipRole[] = [
  'resident',
  'resident_owner',
  'dependent',
] as const;

/**
 * Papéis de tenant que podem convidar moradores do condomínio.
 * O técnico entrou no passo 4: gere os imóveis que o dono lhe
 * atribuiu (painel por imóvel), incluindo convidar moradores —
 * mas continua sem poder conceder papéis de gestão nem técnico
 * (ver `TENANT_INVITABLE_ROLES`).
 */
export const TENANT_INVITER_ROLES: readonly MembershipRole[] = [
  'org_admin',
  'syndic',
  'technician',
] as const;

export interface CreateInvitationInput {
  readonly email: string;
  readonly fullName: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
}

/**
 * Aceitar um convite. A senha é OPCIONAL: quem já tem conta ativa
 * aceita o convite sem definir senha — o convite só vincula o novo
 * imóvel à conta que já existe (ver `InvitationService.acceptInvite`).
 * Quem ainda não tem conta tem de definir a senha (o serviço exige-a
 * nesse caso, com 400 quando falta).
 */
export interface AcceptInviteInput {
  readonly token: string;
  readonly password: string | null;
}

/**
 * O que a consulta de um convite devolve (`POST /auth/invite-lookup`):
 * só o que o detentor do token já sabe pelo email que recebeu, mais
 * `hasAccount` — se o email do convite já tem conta ativa (nesse
 * caso a página de primeiro acesso não pede senha nova, só vincula
 * o imóvel). O token em claro nunca é devolvido nem guardado.
 */
export interface InvitationLookupView {
  readonly email: string;
  readonly organizationName: string;
  readonly role: MembershipRole;
  readonly unitCode: string | null;
  readonly validUntil: string;
  readonly hasAccount: boolean;
}

export interface ForgotPasswordInput {
  readonly email: string;
}

export interface ResetPasswordInput {
  readonly token: string;
  readonly password: string;
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

export interface InvitationView {
  readonly id: string;
  readonly organizationId: string;
  readonly organizationName: string;
  readonly email: string;
  readonly fullName: string;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly unitCode: string | null;
  readonly status: InvitationStatus;
  readonly validUntil: string;
  readonly createdAt: string;
  readonly acceptedAt: string | null;
}

/**
 * O que a criação devolve (201): a visão do convite + a URL completa
 * de primeiro acesso (com o token, UMA só vez) + se o email saiu.
 * Sem chave de email configurada, `emailSent` é `false` e a URL vem
 * na mesma, para partilha manual — nunca se diz que o email saiu
 * quando não saiu. A listagem nunca devolve a URL nem o token.
 */
export interface InvitationCreatedView extends InvitationView {
  readonly invitationUrl: string;
  readonly emailSent: boolean;
}

/**
 * Unidade ativa para o seletor de convites (`GET .../units`): só o
 * essencial para escolher a unidade — `block` é o `block_label`
 * (null quando a unidade não tem bloco).
 */
export interface UnitView {
  readonly id: string;
  readonly code: string;
  readonly block: string | null;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readBodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  return body as Record<string, unknown>;
}

function readEmail(body: Record<string, unknown>): string {
  if (typeof body['email'] !== 'string') {
    throw new BadRequestException('E-mail é obrigatório.');
  }
  const email = body['email'].trim().toLowerCase();
  if (email.length < 5 || email.length > 254 || !EMAIL_REGEX.test(email)) {
    throw new BadRequestException('E-mail inválido.');
  }
  return email;
}

function readPassword(body: Record<string, unknown>): string {
  if (typeof body['password'] !== 'string' || body['password'].length === 0) {
    throw new BadRequestException('Senha é obrigatória.');
  }
  if (
    body['password'].length < MIN_PASSWORD_LENGTH ||
    body['password'].length > MAX_PASSWORD_LENGTH
  ) {
    throw new BadRequestException(
      `A senha precisa ter entre ${MIN_PASSWORD_LENGTH} e ${MAX_PASSWORD_LENGTH} caracteres.`,
    );
  }
  return body['password'];
}

/**
 * Senha opcional (só o aceitar convite): ausente ou null é `null`;
 * presente é validada como a senha normal (8–256). O serviço decide
 * se a senha é precisa — conta existente não precisa dela.
 */
function readOptionalPassword(body: Record<string, unknown>): string | null {
  if (body['password'] === undefined || body['password'] === null) {
    return null;
  }
  return readPassword(body);
}

function readToken(body: Record<string, unknown>): string {
  if (typeof body['token'] !== 'string' || body['token'].trim().length === 0) {
    throw new BadRequestException('Token é obrigatório.');
  }
  if (body['token'].length > 256) {
    throw new BadRequestException('Token inválido.');
  }
  return body['token'].trim();
}

/**
 * Valida o corpo de criação de convite. O papel ainda NÃO é validado
 * aqui contra a lista de quem convida (dono vs. tenant) — isso é
 * feito no serviço, que conhece o chamador. Papéis fora do enum de
 * vínculos (`organization_memberships.role`) são 400.
 */
export function validateCreateInvitationInput(body: unknown): CreateInvitationInput {
  const raw = readBodyObject(body);
  const email = readEmail(raw);

  if (typeof raw['fullName'] !== 'string') {
    throw new BadRequestException('Nome completo é obrigatório.');
  }
  const fullName = raw['fullName'].trim();
  if (fullName.length < 2 || fullName.length > 160) {
    throw new BadRequestException(
      'Nome completo precisa ter entre 2 e 160 caracteres.',
    );
  }

  const role = raw['role'];
  if (
    typeof role !== 'string' ||
    !(
      [
        'org_admin',
        'syndic',
        'doorman',
        'technician',
        'resident_owner',
        'resident',
        'dependent',
      ] as readonly string[]
    ).includes(role)
  ) {
    throw new BadRequestException('Papel inválido.');
  }

  let unitId: string | null = null;
  if (raw['unitId'] !== undefined && raw['unitId'] !== null) {
    if (
      typeof raw['unitId'] !== 'string' ||
      !STANDARD_UUID_REGEX.test(raw['unitId'].trim())
    ) {
      throw new BadRequestException('Identificador de unidade (unitId) inválido.');
    }
    unitId = raw['unitId'].trim().toLowerCase();
  }

  return { email, fullName, role: role as MembershipRole, unitId };
}

export function validateAcceptInviteInput(body: unknown): AcceptInviteInput {
  const raw = readBodyObject(body);
  return { token: readToken(raw), password: readOptionalPassword(raw) };
}

/** Corpo de `POST /auth/invite-lookup`: só o token do convite. */
export function validateInviteLookupInput(body: unknown): { token: string } {
  const raw = readBodyObject(body);
  return { token: readToken(raw) };
}

export function validateForgotPasswordInput(body: unknown): ForgotPasswordInput {
  return { email: readEmail(readBodyObject(body)) };
}

export function validateResetPasswordInput(body: unknown): ResetPasswordInput {
  const raw = readBodyObject(body);
  return { token: readToken(raw), password: readPassword(raw) };
}

/** Origem do painel web (`WEB_APP_URL`, sem barra final). */
export function webAppBaseUrl(): string {
  const configured = process.env['WEB_APP_URL']?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  return DEFAULT_WEB_APP_URL;
}
