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
 * Rótulos pt-BR dos papéis para texto visível ao usuário (email de
 * convite, detalhes do Relatório). O valor guardado continua sendo o
 * código (`resident`, `org_admin`, …) — só a exibição muda.
 */
export const ROLE_LABELS: Record<string, string> = {
  global_admin: 'Administrador global',
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

/**
 * Papel do proprietário (administrador global MoraVoz). NÃO é um papel
 * de `organization_memberships`: o dono não tem vínculo com nenhuma
 * organização. Um token com este papel tem `tenant_id` ausente e
 * `unit_id` ausente, e só serve para `POST /auth/login`,
 * `POST /auth/refresh`, `POST /auth/logout` e `GET /auth/me` — nenhum
 * endpoint de dados de tenant o aceita (ver `AuthSessionService`).
 */
export const GLOBAL_ADMIN_ROLE = 'global_admin' as const;

export type GlobalAdminRole = typeof GLOBAL_ADMIN_ROLE;

/** Qualquer papel que um token JWT pode carregar. */
export type AuthRole = MembershipRole | GlobalAdminRole;

export function isAuthRole(value: unknown): value is AuthRole {
  return isMembershipRole(value) || value === GLOBAL_ADMIN_ROLE;
}

export function isGlobalAdminRole(value: unknown): value is GlobalAdminRole {
  return value === GLOBAL_ADMIN_ROLE;
}

/**
 * Sessão de autenticação verificada (assinatura + claims) de um token JWT
 * Ed25519 de um utilizador COM vínculo. É o contrato entre a verificação
 * local (AuthTokenService), a verificação no banco (pg_session_jwt) e o
 * contexto da requisição.
 *
 * - `userId`    <- claim `sub` (UUID do usuário em `moravoz_core.users.id`)
 * - `tenantId`  <- claim `tenant_id` (UUID da organização)
 * - `role`      <- claim `role` (papel do vínculo ativo)
 * - `unitId`    <- claim `unit_id` (opcional; obrigatório para papéis de moradia)
 * - `jti`       <- inteiro crescente exigido por `auth.jwt_session_init()`
 *
 * A sessão do proprietário é `VerifiedOwnerSession` (abaixo): nunca tem
 * `tenantId` nem `unitId`, e nunca entra num contexto de tenant.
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

/**
 * Sessão verificada do proprietário (`role: 'global_admin'`,
 * `users.is_global_admin = TRUE`). Sem vínculo e sem tenant: `tenantId`
 * e `unitId` são sempre `null`, e o token NÃO carrega a claim
 * `tenant_id`. Só é aceite em `GET /auth/me` (validação no banco pelo
 * pool global), `POST /auth/refresh`, `POST /auth/logout` e nos
 * endpoints do painel do dono (`/admin/*`, validados por
 * `AuthSessionService.withOwnerValidatedSession`) — qualquer operação
 * de dados de tenant rejeita-a (fail-closed).
 */
export interface VerifiedOwnerSession {
  readonly userId: string;
  readonly tenantId: null;
  readonly role: GlobalAdminRole;
  readonly unitId: null;
  readonly issuer: string;
  readonly audience: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly jti: number;
  readonly kid: string;
}

/** Qualquer sessão verificada (tenant ou proprietário). */
export type AnyVerifiedAuthSession = VerifiedAuthSession | VerifiedOwnerSession;

export function isOwnerSession(
  session: AnyVerifiedAuthSession,
): session is VerifiedOwnerSession {
  return session.role === GLOBAL_ADMIN_ROLE;
}

/**
 * Tipo do imóvel do tenant (`organizations.organization_type`).
 * União própria (sem importar o `admin.types`, que importa daqui)
 * com os mesmos três valores da base.
 */
export type AuthOrganizationType =
  | 'condominium'
  | 'residence'
  | 'seasonal_house';

/**
 * Um vínculo ativo do utilizador, para o seletor de imóvel
 * (`GET /auth/me` -> `memberships`; o cliente mostra nome/tipo/papel
 * e troca de sessão com `POST /auth/switch`). Só vínculos ativos em
 * organizações ativas — os mesmos que o login aceita. Apresentação e
 * escolha apenas: a troca volta a validar o vínculo no banco.
 */
export interface AuthMembershipView {
  readonly tenantId: TenantId;
  readonly organizationName: string | null;
  readonly organizationType: AuthOrganizationType | null;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  /** Código da unidade (`units.code`, ex.: "101"/"UNICA"); `null` sem unidade. */
  readonly unitName: string | null;
  /** Bloco da unidade (`units.block_label`); `null` sem bloco/unidade. */
  readonly unitBlockLabel: string | null;
}

/** Visão pública e segura de uma sessão (o que `GET /auth/me` devolve). */
export interface AuthSessionView {
  readonly userId: string;
  readonly tenantId: TenantId | null;
  readonly role: AuthRole;
  readonly unitId: string | null;
  /** Nome completo (`moravoz_core.users.full_name`); `null` sem nome. */
  readonly fullName: string | null;
  /** Email da conta (`moravoz_core.users.email`); `null` se indisponível. Só apresentação — o email é a identidade e não muda por aqui. */
  readonly email: string | null;
  /**
   * Nome do imóvel do tenant (`organizations.name`); `null` sem
   * tenant (proprietário) ou sem nome registado.
   */
  readonly organizationName: string | null;
  /**
   * Tipo do imóvel do tenant (`organizations.organization_type`:
   * `condominium`, `residence` ou `seasonal_house`); `null` sem
   * tenant (proprietário) ou sem tipo reconhecido. Os clientes
   * usam-no para mostrar só o que faz sentido em cada tipo de
   * imóvel (ex.: senhas de acesso só na casa de temporada) — é
   * apresentação, nunca autorização: o servidor volta a validar.
   */
  readonly organizationType: AuthOrganizationType | null;
  /**
   * Logótipo do imóvel do tenant (`organizations.logo_url`); `null`
   * sem imagem ou sem tenant (proprietário). O app móvel lê-o da
   * sessão para o futuro redesenho do visual — uma data URL
   * `data:image/…` renderiza no componente Image do React Native.
   */
  readonly organizationLogoUrl: string | null;
  /**
   * Fotografia da entrada do imóvel do tenant
   * (`organizations.entrance_photo_url`); `null` sem imagem ou sem
   * tenant (proprietário).
   */
  readonly organizationEntrancePhotoUrl: string | null;
  /**
   * Todos os vínculos ativos do utilizador (seletor de imóvel),
   * mais antigos primeiro. Campo aditivo: clientes antigos ignoram.
   * Proprietário (sem vínculo): lista vazia. Se a leitura dos
   * vínculos falhar, vem vazia em vez de invalidar a sessão — o
   * seletor simplesmente não aparece.
   */
  readonly memberships: readonly AuthMembershipView[];
}

/** Nome, tipo e imagens do imóvel do tenant, para a visão da sessão. */
export interface OrganizationPresentation {
  readonly name: string | null;
  readonly type: AuthOrganizationType | null;
  readonly logoUrl: string | null;
  readonly entrancePhotoUrl: string | null;
}

export function toAuthSessionView(
  session: AnyVerifiedAuthSession,
  fullName: string | null,
  organizationPresentation: OrganizationPresentation | null = null,
  email: string | null = null,
  memberships: readonly AuthMembershipView[] = [],
): AuthSessionView {
  return {
    userId: session.userId,
    tenantId: session.tenantId,
    role: session.role,
    unitId: session.unitId,
    fullName,
    email,
    organizationName: organizationPresentation?.name ?? null,
    organizationType: organizationPresentation?.type ?? null,
    organizationLogoUrl: organizationPresentation?.logoUrl ?? null,
    organizationEntrancePhotoUrl:
      organizationPresentation?.entrancePhotoUrl ?? null,
    memberships,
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
  verifyAuthToken(rawToken: string): AnyVerifiedAuthSession;
}

/**
 * Entrada de emissão de token. Dois casos, sem meio-termo:
 * - vínculo de tenant: `tenantId` UUID + papel de membership;
 * - proprietário: `tenantId: null` + `role: 'global_admin'` (+ `unitId`
 *   ausente/`null`). Qualquer outra combinação é rejeitada na emissão
 *   e na verificação.
 */
export type SignAuthTokenInput =
  | {
      readonly userId: string;
      readonly tenantId: TenantId;
      readonly role: MembershipRole;
      readonly unitId?: string | null;
    }
  | {
      readonly userId: string;
      readonly tenantId: null;
      readonly role: GlobalAdminRole;
      readonly unitId?: null;
    };

/** Substituições determinísticas para testes (nunca usar em produção). */
export interface SignAuthTokenOverrides {
  readonly issuedAtSeconds?: number;
  readonly ttlSeconds?: number;
  readonly jti?: number;
}
