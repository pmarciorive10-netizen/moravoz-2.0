import {
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { TenantScopedContext } from '../tenancy/tenant-context.interface';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { AuthContextService } from './auth-context.service';
import { InvalidAuthTokenError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import {
  isMembershipRole,
  toAuthSessionView,
  type AuthMembershipView,
  type AuthOrganizationType,
  type AuthSessionView,
  type OrganizationPresentation,
  type VerifiedAuthSession,
  type VerifiedOwnerSession,
} from './auth.types';

/**
 * Orquestra a validação completa de uma sessão autenticada:
 * verificação local (AuthTokenService) + verificação no banco
 * (pg_session_jwt + vínculo ativo), através de
 * `DatabaseAccessService.withAuthenticatedTenantTransaction`.
 *
 * A operação do chamador corre DENTRO do contexto de autenticação
 * verificado (`AuthContextService`) e do contexto de tenant verificado
 * (estabelecido pela camada de acesso a dados) — fora dessa transação,
 * `requireAuthSession()` falha (fail-closed).
 */
@Injectable()
export class AuthSessionService {
  constructor(
    private readonly authTokenService: AuthTokenService,
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authContextService: AuthContextService,
    private readonly tenantContextService: TenantContextService,
  ) {}

  /**
   * Valida o token no banco e devolve a visão pública da sessão.
   * Usado por `GET /auth/me` como prova end-to-end da integração.
   */
  async validateSessionInDb(rawToken: string): Promise<AuthSessionView> {
    const view = await this.withAuthenticatedOperation(
      rawToken,
      async (executor, _context, session) => {
        const profile = await this.loadProfile(executor, session.userId);
        return toAuthSessionView(
          session,
          profile.fullName,
          await this.loadOrganizationPresentation(executor, session.tenantId),
          profile.email,
        );
      },
    );
    return {
      ...view,
      memberships: await this.listActiveMemberships(view.userId),
    };
  }

  /**
   * Todos os vínculos ativos do utilizador (membership + organização
   * `active`), mais antigos primeiro — a lista do seletor de imóvel
   * em `GET /auth/me` e as salas de morador do gateway de chamadas.
   *
   * Corre no pool global dedicado (`withCredentialLookup`, o mesmo
   * do login): a transação do tenant da sessão não vê vínculos de
   * outros imóveis por RLS, e é exatamente esses que o seletor
   * precisa de listar. A consulta é parametrizada só pelo id do
   * PRÓPRIO utilizador da sessão validada — nunca devolve vínculos
   * de outra pessoa. Fail-soft: uma falha aqui devolve lista vazia
   * (o seletor não aparece; a sessão continua válida) em vez de
   * deitar abaixo o `GET /auth/me` ou a ligação do socket. Quem
   * autoriza de verdade é o `POST /auth/switch`, que volta a
   * validar o vínculo pedido e falha fechado.
   */
  async listActiveMemberships(
    userId: string,
  ): Promise<readonly AuthMembershipView[]> {
    try {
      return await this.databaseAccessService.withCredentialLookup(
        async (executor) => {
          const result = await executor.query<{
            tenant_id?: unknown;
            role?: unknown;
            unit_id?: unknown;
            organization_name?: unknown;
            organization_type?: unknown;
            unit_code?: unknown;
            unit_block_label?: unknown;
          }>(
            `SELECT m.tenant_id AS tenant_id, m.role AS role,
                    m.unit_id AS unit_id,
                    o.name AS organization_name,
                    o.organization_type AS organization_type,
                    u.code AS unit_code, u.block_label AS unit_block_label
               FROM moravoz_core.organization_memberships m
               JOIN moravoz_core.organizations o ON o.id = m.tenant_id
               LEFT JOIN moravoz_core.units u
                 ON u.tenant_id = m.tenant_id AND u.id = m.unit_id
              WHERE m.user_id = $1
                AND m.status = 'active'
                AND o.status = 'active'
              ORDER BY m.created_at ASC`,
            [userId],
          );
          const memberships: AuthMembershipView[] = [];
          for (const row of result.rows) {
            if (
              typeof row.tenant_id !== 'string' ||
              !STANDARD_UUID_REGEX.test(row.tenant_id) ||
              !isMembershipRole(row.role) ||
              !(
                row.unit_id === null ||
                (typeof row.unit_id === 'string' &&
                  STANDARD_UUID_REGEX.test(row.unit_id))
              )
            ) {
              continue;
            }
            memberships.push({
              tenantId: row.tenant_id.toLowerCase(),
              organizationName:
                typeof row.organization_name === 'string' &&
                row.organization_name.trim().length > 0
                  ? row.organization_name
                  : null,
              organizationType:
                row.organization_type === 'condominium' ||
                row.organization_type === 'residence' ||
                row.organization_type === 'seasonal_house'
                  ? (row.organization_type as AuthOrganizationType)
                  : null,
              role: row.role,
              unitId:
                typeof row.unit_id === 'string'
                  ? row.unit_id.toLowerCase()
                  : null,
              unitName:
                typeof row.unit_code === 'string' &&
                row.unit_code.trim().length > 0
                  ? row.unit_code
                  : null,
              unitBlockLabel:
                typeof row.unit_block_label === 'string' &&
                row.unit_block_label.trim().length > 0
                  ? row.unit_block_label
                  : null,
            });
          }
          return memberships;
        },
      );
    } catch {
      return [];
    }
  }

  /**
   * Nome, tipo e imagens do imóvel do tenant (`organizations.name` /
   * `organization_type` / `logo_url` / `entrance_photo_url`) para
   * `GET /auth/me` — os clientes mostram o nome do imóvel a partir
   * da sessão, o app móvel lê as imagens para o visual e o tipo
   * para mostrar só o que faz sentido em cada imóvel (ex.: senhas
   * de acesso só na casa de temporada). Só apresentação: uma linha
   * em falta ou valores vazios/desconhecidos dão `null` e nunca
   * invalidam a sessão. O proprietário não tem tenant: `null` em
   * todos os campos.
   */
  private async loadOrganizationPresentation(
    executor: QueryExecutor,
    tenantId: string | null,
  ): Promise<OrganizationPresentation> {
    const empty: OrganizationPresentation = {
      name: null,
      type: null,
      logoUrl: null,
      entrancePhotoUrl: null,
    };
    if (tenantId === null) {
      return empty;
    }
    const result = await executor.query<{
      name?: unknown;
      organization_type?: unknown;
      logo_url?: unknown;
      entrance_photo_url?: unknown;
    }>(
      `SELECT name, organization_type, logo_url, entrance_photo_url
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [tenantId],
    );
    const row = result.rows[0];
    if (!row) {
      return empty;
    }
    return {
      name:
        typeof row.name === 'string' && row.name.trim().length > 0
          ? row.name
          : null,
      type:
        row.organization_type === 'condominium' ||
        row.organization_type === 'residence' ||
        row.organization_type === 'seasonal_house'
          ? (row.organization_type as AuthOrganizationType)
          : null,
      logoUrl:
        typeof row.logo_url === 'string' && row.logo_url.trim().length > 0
          ? row.logo_url
          : null,
      entrancePhotoUrl:
        typeof row.entrance_photo_url === 'string' &&
        row.entrance_photo_url.trim().length > 0
          ? row.entrance_photo_url
          : null,
    };
  }

  /**
   * Nome completo do utilizador da sessão (`users.full_name`), ou
   * `null` sem nome. A leitura é só para apresentação (`"Olá, <nome>!"`)
   * — nunca decide acesso: uma linha em falta ou um nome vazio não
   * invalida a sessão.
   */
  private async loadProfile(
    executor: QueryExecutor,
    userId: string,
  ): Promise<{ fullName: string | null; email: string | null }> {
    const result = await executor.query<{
      full_name?: unknown;
      email?: unknown;
    }>(`SELECT full_name, email FROM moravoz_core.users WHERE id = $1`, [
      userId,
    ]);
    const row = result.rows[0];
    const fullName = row?.full_name;
    const email = row?.email;
    return {
      fullName:
        typeof fullName === 'string' && fullName.trim().length > 0
          ? fullName.trim()
          : null,
      email:
        typeof email === 'string' && email.trim().length > 0
          ? email.trim()
          : null,
    };
  }

  /**
   * Validação compatível com o Neon (usada por `GET /auth/me`).
   *
   * Motivo: no Neon, o schema `auth` da extensão pg_session_jwt pertence
   * a `cloud_admin` e `GRANT USAGE ON SCHEMA auth` a `moravoz_app` /
   * `moravoz_global_admin` é silenciosamente ignorado (o PostgreSQL
   * responde "Statement executed successfully" com aviso "No privileges
   * were granted", porque só o dono do schema pode conceder). Wrappers
   * `SECURITY DEFINER` também não servem: dentro deles `auth.init()`
   * falha com "Missing runtime parameter: pg_session_jwt.jwk", embora
   * `current_setting('pg_session_jwt.jwk')` esteja presente. Ou seja,
   * no Neon a revalidação da assinatura *dentro* do banco só é possível
   * com as roles que já têm USAGE em `auth` (dono / migrator) — nunca
   * com as roles de runtime da API. Verificado em 04/12/2026 na branch
   * de testes.
   *
   * Este caminho mantém as garantias que importam em runtime: assinatura
   * Ed25519 verificada localmente com a JWK pública (iss/aud/exp/nbf/
   * sub/tenant_id/role/jti), vínculo ativo confirmado no banco
   * (membership + organização + usuário, todos `active`, `unit_id`
   * coerente) e isolamento por RLS via `withTenantTransaction`
   * (`app.current_tenant_id` / `app.current_access_scope`).
   * `withAuthenticatedOperation` continua disponível para Postgres
   * auto-hospedado, onde o GRANT sobre `auth` é possível.
   *
   * Proprietário (`role: 'global_admin'`, sem tenant): não há vínculo
   * para confirmar — valida-se a conta no banco pelo pool global
   * dedicado (`users` tem de estar `active` e continuar com
   * `is_global_admin = TRUE`); a sessão fica sob o escopo
   * `global_admin`, nunca sob um tenant.
   */
  async validateSessionInDbNeon(rawToken: string): Promise<AuthSessionView> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    if (session.role === 'global_admin') {
      return this.tenantContextService.runWithVerifiedGlobalAdmin(
        'validação da sessão do proprietário em GET /auth/me',
        () =>
          this.authContextService.runWithVerifiedAuthSession(session, () =>
            this.databaseAccessService.withCredentialLookup(async (executor) => {
              const result = await executor.query<{
                is_global_admin?: unknown;
                status?: unknown;
                full_name?: unknown;
                email?: unknown;
              }>(
                `SELECT is_global_admin, status, full_name, email
                   FROM moravoz_core.users
                  WHERE id = $1`,
                [session.userId],
              );
              const row = result.rows[0];
              if (!row || row.is_global_admin !== true || row.status !== 'active') {
                throw new InvalidAuthTokenError();
              }
              return toAuthSessionView(
                session,
                typeof row.full_name === 'string' && row.full_name.trim().length > 0
                  ? row.full_name.trim()
                  : null,
                null,
                typeof row.email === 'string' && row.email.trim().length > 0
                  ? row.email.trim()
                  : null,
              );
            }),
          ),
      );
    }
    const view = await this.withNeonValidatedSession(
      rawToken,
      async (executor, tenantSession) => {
        const profile = await this.loadProfile(executor, tenantSession.userId);
        return toAuthSessionView(
          tenantSession,
          profile.fullName,
          await this.loadOrganizationPresentation(
            executor,
            tenantSession.tenantId,
          ),
          profile.email,
        );
      },
    );
    // Seletor de imóvel: todos os vínculos ativos do utilizador,
    // lidos depois da transação do tenant (pool global — ver
    // `listActiveMemberships`). O proprietário, acima, fica com a
    // lista vazia: a sessão dele é global, sem vínculo.
    return {
      ...view,
      memberships: await this.listActiveMemberships(view.userId),
    };
  }

  /**
   * Executa `operation` depois da validação da sessão no banco pelo
   * caminho compatível com o Neon (ver `validateSessionInDbNeon`).
   * Dentro da operação, a sessão verificada e o contexto de tenant
   * estão disponíveis — é o caminho que `GET /guest/visits` usa para
   * listar os pedidos do condomínio do utilizador autenticado.
   *
   * Só aceita sessões de tenant: o token do proprietário
   * (`global_admin`, sem tenant) é rejeitado aqui — dados de tenant
   * nunca são lidos com ele. O dono usa `GET /auth/me` e o painel,
   * por endpoints próprios sob escopo global (`/admin/*`,
   * `AuthSessionService.withOwnerValidatedSession`).
   */
  async withNeonValidatedSession<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedAuthSession,
    ) => Promise<T>,
  ): Promise<T> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    if (session.role === 'global_admin' || session.tenantId === null) {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    }
    return this.tenantContextService.runWithVerifiedTenant(session.tenantId, () =>
      this.authContextService.runWithVerifiedAuthSession(session, () =>
        this.databaseAccessService.withTenantTransaction(async (executor) => {
          const result = await executor.query(
            `SELECT m.unit_id
               FROM moravoz_core.organization_memberships m
               JOIN moravoz_core.organizations o ON o.id = m.tenant_id
               JOIN moravoz_core.users u ON u.id = m.user_id
              WHERE m.tenant_id = $1
                AND m.user_id = $2
                AND m.role = $3
                AND m.status = 'active'
                AND o.status = 'active'
                AND u.status = 'active'
                AND (m.unit_id = $4 OR ($4::uuid IS NULL AND m.unit_id IS NULL))`,
            [session.tenantId, session.userId, session.role, session.unitId],
          );
          const membership = result.rows[0] as { unit_id?: string | null } | undefined;
          const membershipUnitId = membership?.unit_id ?? null;
          if (!membership || membershipUnitId !== session.unitId) {
            throw new InvalidAuthTokenError();
          }
          return operation(executor, session);
        }),
      ),
    );
  }

  /**
   * Validação da sessão do administrador do imóvel (passo 3: painel
   * de gestão por imóvel; passo 4: o técnico entra também).
   *
   * - Só aceita sessões de tenant com papel `org_admin`, `syndic`
   *   ou `technician` (token do proprietário → 401, como em
   *   `withNeonValidatedSession`; outro papel de tenant → 403, como
   *   em `requireTenantInviter` / `requireManageRole`);
   * - o técnico só gere os imóveis que o dono lhe atribuiu: a
   *   sessão dele nasce do login num vínculo `technician` ativo
   *   daquele tenant, e o vínculo ativo é confirmado no banco a
   *   cada pedido — desatribuir (vínculo `revoked`) corta o acesso
   *   de imediato, mesmo com um access token ainda válido;
   * - o vínculo ativo é confirmado no banco e a operação corre na
   *   transação do tenant (`withNeonValidatedSession`), por isso o
   *   RLS restringe tudo ao tenant da sessão;
   * - o tenant NUNCA vem da URL, do corpo nem da query: vem da
   *   sessão validada. Um administrador do imóvel A não consegue
   *   pedir dados do imóvel B — não há parâmetro nenhum para o
   *   fazer, e a transação do tenant nem sequer vê as linhas de B.
   */
  async withTenantAdminSession<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedAuthSession,
    ) => Promise<T>,
  ): Promise<T> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    if (session.role === 'global_admin' || session.tenantId === null) {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso ao painel do imóvel.',
      );
    }
    if (
      session.role !== 'org_admin' &&
      session.role !== 'syndic' &&
      session.role !== 'technician'
    ) {
      throw new ForbiddenException(
        'O seu papel não permite gerenciar este imóvel.',
      );
    }
    return this.withNeonValidatedSession(rawToken, operation);
  }

  /**
   * Executa `operation` depois da validação da sessão do proprietário
   * no banco, sob o escopo `global_admin` (o caminho que o painel do
   * dono usa — `AdminService`).
   *
   * - Só aceita sessões `global_admin` (token de tenant é rejeitado
   *   aqui, tal como o token do dono é rejeitado em
   *   `withNeonValidatedSession`);
   * - valida a conta no banco pelo pool global dedicado (`users` tem
   *   de estar `active` e continuar com `is_global_admin = TRUE`);
   * - corre a operação dentro de `withGlobalAdminTransaction` (pool
   *   dedicado `moravoz_global_admin`, `app.current_access_scope =
   *   'global_admin'`), por isso o RLS vê todas as organizações e
   *   a tabela de auditoria — e nunca dados de tenant pelo pool comum.
   */
  async withOwnerValidatedSession<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedOwnerSession,
    ) => Promise<T>,
  ): Promise<T> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    if (session.role !== 'global_admin' || session.tenantId !== null) {
      throw new InvalidAuthTokenError(
        'Só a sessão do proprietário dá acesso ao painel do dono.',
      );
    }
    return this.tenantContextService.runWithVerifiedGlobalAdmin(
      'operação do painel do proprietário',
      () =>
        this.authContextService.runWithVerifiedAuthSession(session, () =>
          this.databaseAccessService.withGlobalAdminTransaction(
            async (executor) => {
              const result = await executor.query<{
                is_global_admin?: unknown;
                status?: unknown;
              }>(
                `SELECT is_global_admin, status
                   FROM moravoz_core.users
                  WHERE id = $1`,
                [session.userId],
              );
              const row = result.rows[0];
              if (
                !row ||
                row.is_global_admin !== true ||
                row.status !== 'active'
              ) {
                throw new InvalidAuthTokenError();
              }
              return operation(executor, session);
            },
          ),
        ),
    );
  }

  /**
   * Executa `operation` numa transação autenticada e validada no banco.
   * Dentro da operação, `AuthContextService.requireAuthSession()` e
   * `TenantContextService.requireTenantContext()` estão disponíveis.
   */
  async withAuthenticatedOperation<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      context: TenantScopedContext,
      authSession: VerifiedAuthSession,
    ) => Promise<T>,
  ): Promise<T> {
    return this.databaseAccessService.withAuthenticatedTenantTransaction(
      rawToken,
      (executor, tenantContext, authSession) =>
        this.authContextService.runWithVerifiedAuthSession(authSession, () =>
          this.tenantContextService.runWithVerifiedTenant(
            tenantContext.tenantId,
            () => operation(executor, tenantContext, authSession),
          ),
        ),
      this.authTokenService,
    );
  }
}
