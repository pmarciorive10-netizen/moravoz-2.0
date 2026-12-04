import { Injectable } from '@nestjs/common';
import type { TenantScopedContext } from '../tenancy/tenant-context.interface';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { AuthContextService } from './auth-context.service';
import { InvalidAuthTokenError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import {
  toAuthSessionView,
  type AuthSessionView,
  type VerifiedAuthSession,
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
    return this.withAuthenticatedOperation(rawToken, async (_executor, _context, session) =>
      toAuthSessionView(session),
    );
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
   */
  async validateSessionInDbNeon(rawToken: string): Promise<AuthSessionView> {
    return this.withNeonValidatedSession(rawToken, async (_executor, session) =>
      toAuthSessionView(session),
    );
  }

  /**
   * Executa `operation` depois da validação da sessão no banco pelo
   * caminho compatível com o Neon (ver `validateSessionInDbNeon`).
   * Dentro da operação, a sessão verificada e o contexto de tenant
   * estão disponíveis — é o caminho que `GET /guest/visits` usa para
   * listar os pedidos do condomínio do utilizador autenticado.
   */
  async withNeonValidatedSession<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedAuthSession,
    ) => Promise<T>,
  ): Promise<T> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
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
