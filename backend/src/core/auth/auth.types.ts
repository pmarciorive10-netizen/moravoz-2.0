import type { TenantId } from '@moravoz/shared-types';

/**
 * Papéis válidos de `moravoz_core.organization_memberships.role`.
 * Um token JWT só é aceite se o `role` da claim pertencer a esta lista;
 * a existência do vínculo ativo é confirmada depois no banco.
 */
export const MEMBERSHIP_ROLES = [
  'org_admin',
  'syndic',
  'doorman',
  'technician',
  'resident_owner',
  'resident',
  'dependent',
] as const;

export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export function isMembershipRole(value: unknown): value is MembershipRole {
  return (
    typeof value === 'string' &&
    (MEMBERSHIP_ROLES as readonly string[]).includes(value)
  );
}

/**
 * Sessão de autenticação verificada (assinatura + claims) de um token JWT
 * Ed25519. É o contrato entre a verificação local (AuthTokenService), a
 * verificação no banco (pg_session_jwt) e o contexto da requisição.
 *
 * - `userId`    <- claim `sub` (UUID do usuário em `moravoz_core.users.id`)
 * - `tenantId`  <- claim `tenant_id` (UUID da organização)
 * - `role`      <- claim `role` (papel do vínculo ativo)
 * - `unitId`    <- claim `unit_id` (opcional; obrigatório para papéis de moradia)
 * - `jti`       <- inteiro crescente exigido por `auth.jwt_session_init()`
 */
export interface VerifiedAuthSession {
  readonly userId: string;
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly issuer: string;
  readonly audience: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly jti: number;
  readonly kid: string;
}

/** Visão pública e segura de uma sessão (o que `GET /auth/me` devolve). */
export interface AuthSessionView {
  readonly userId: string;
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  readonly unitId: string | null;
}

export function toAuthSessionView(session: VerifiedAuthSession): AuthSessionView {
  return {
    userId: session.userId,
    tenantId: session.tenantId,
    role: session.role,
    unitId: session.unitId,
  };
}

/**
 * Contrato mínimo de verificação local de token, usado por
 * `DatabaseAccessService.withAuthenticatedTenantTransaction`. O
 * `AuthTokenService` implementa-o; isto evita um ciclo de dependência
 * entre o módulo de base de dados e o módulo de autenticação (o serviço
 * de acesso a dados nunca importa o serviço de tokens, apenas este
 * contrato estrutural).
 */
export interface AuthTokenVerifier {
  verifyAuthToken(rawToken: string): VerifiedAuthSession;
}

export interface SignAuthTokenInput {
  readonly userId: string;
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  readonly unitId?: string | null;
}

/** Substituições determinísticas para testes (nunca usar em produção). */
export interface SignAuthTokenOverrides {
  readonly issuedAtSeconds?: number;
  readonly ttlSeconds?: number;
  readonly jti?: number;
}
