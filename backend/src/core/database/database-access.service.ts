import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { TenantId } from '@moravoz/shared-types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import {
  AuthConfigurationError,
  AuthExtensionError,
  ExpiredAuthTokenError,
  InvalidAuthTokenError,
} from '../auth/auth.errors';
import type {
  AuthTokenVerifier,
  VerifiedAuthSession,
} from '../auth/auth.types';
import { TENANCY_CONSTANTS } from '../tenancy/tenancy.constants';
import {
  CrossTenantAccessViolationError,
  UnauthorizedGlobalScopeError,
} from '../tenancy/tenancy.errors';
import type {
  GlobalAdminContext,
  TenantScopedContext,
} from '../tenancy/tenant-context.interface';
import {
  assertValidTenantId,
  TenantContextService,
} from '../tenancy/tenant-context.service';
import type {
  DatabaseHealthStatus,
  DatabasePoolConnector,
  PooledDatabaseClient,
  QueryExecutor,
} from './database.types';

export const DATABASE_POOL_CONNECTOR_TOKEN = Symbol('MORAVOZ_DATABASE_POOL_CONNECTOR');
export const GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN = Symbol(
  'MORAVOZ_GLOBAL_ADMIN_POOL_CONNECTOR',
);

const FORBIDDEN_GLOBAL_SCOPE_SQL_PATTERN =
  /app\.current_access_scope|\b(set|reset)\s+(local\s+|session\s+)?(role|session\s+authorization)\b/i;

const FORBIDDEN_TENANT_GUC_SQL_PATTERN = /app\.current_tenant_id/i;

function assertSafeScopedQueryText(text: string): void {
  if (FORBIDDEN_GLOBAL_SCOPE_SQL_PATTERN.test(text)) {
    throw new UnauthorizedGlobalScopeError(
      'Alteração manual de escopo global ou role PostgreSQL dentro de transação é proibida.',
    );
  }
  if (FORBIDDEN_TENANT_GUC_SQL_PATTERN.test(text)) {
    throw new CrossTenantAccessViolationError(
      'Alteração manual de app.current_tenant_id dentro de transação é proibida.',
    );
  }
}

/**
 * Camada central de acesso a dados com isolamento multiempresa obrigatório.
 *
 * Garantias de segurança:
 * 1. Bloqueia qualquer transação multiempresa sem contexto verificado (fail-closed).
 * 2. Separa fisicamente o pool comum (`moravoz_app`) do pool administrativo global dedicado
 *    (`moravoz_global_admin`); operações globais NUNCA reutilizam o pool comum.
 * 3. Aplica `set_config(..., ..., true)` (escopo estritamente transacional / SET LOCAL)
 *    compatível com políticas PostgreSQL Row-Level Security (RLS).
 * 4. Bloqueia na camada de execução qualquer tentativa de sobrescrever GUCs de tenancy ou role.
 * 5. Executa `DISCARD ALL` no bloco `finally` antes de devolver a conexão ao pool (limpando
 *    GUCs, variáveis de sessão como `statement_timeout`, tabelas temporárias, cursores e planos),
 *    ou descarta fisicamente a conexão (`client.release(true)`) se quebrada ou se o reset falhar.
 */
@Injectable()
export class DatabaseAccessService {
  constructor(
    @Inject(DATABASE_POOL_CONNECTOR_TOKEN)
    private readonly poolConnector: DatabasePoolConnector,
    private readonly tenantContextService: TenantContextService,
    private readonly logger: SanitizedLoggerService,
    @Optional()
    @Inject(GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN)
    private readonly globalAdminPoolConnector?: DatabasePoolConnector,
  ) {}

  /**
   * Executa uma transação PostgreSQL isolada para a empresa ativa no contexto atual,
   * utilizando exclusivamente o pool comum de menor privilégio (`moravoz_app`).
   */
  async withTenantTransaction<T>(
    operation: (executor: QueryExecutor, context: TenantScopedContext) => Promise<T>,
  ): Promise<T> {
    const context = this.tenantContextService.requireTenantContext();
    return this.executeScopedTransaction(
      this.poolConnector,
      'tenant',
      context.tenantId,
      (executor) => operation(executor, context),
    );
  }

  /**
   * Variante com validação explícita de `targetTenantId` antes da abertura da transação
   * (defesa em profundidade: bloqueio na camada de aplicação + RLS no PostgreSQL).
   */
  async withValidatedTenantTarget<T>(
    targetTenantId: TenantId,
    operation: (executor: QueryExecutor, context: TenantScopedContext) => Promise<T>,
  ): Promise<T> {
    this.tenantContextService.assertTenantAccess(targetTenantId);
    const context = this.tenantContextService.requireTenantContext();
    return this.executeScopedTransaction(
      this.poolConnector,
      'tenant',
      context.tenantId,
      (executor) => operation(executor, context),
    );
  }

  /**
   * Executa uma transação sob escopo administrativo global autorizado
   * (reservado futuramente ao proprietário MoraVoz).
   * - Exige contexto `global_admin` verificado (bloqueia qualquer contexto de tenant).
   * - Utiliza EXCLUSIVAMENTE o pool dedicado `moravoz_global_admin` (nunca o pool comum).
   */
  async withGlobalAdminTransaction<T>(
    operation: (executor: QueryExecutor, context: GlobalAdminContext) => Promise<T>,
  ): Promise<T> {
    const context = this.tenantContextService.requireGlobalAdminContext();

    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new UnauthorizedGlobalScopeError(
        'Pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info('DatabaseAccessService', 'Transação administrativa global iniciada', {
      reason: context.reason,
    });

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      (executor) => operation(executor, context),
    );
  }

  /**
   * Executa uma transação autenticada por JWT Ed25519 (pg_session_jwt).
   *
   * Defesa em profundidade, por ordem (qualquer falha faz ROLLBACK e a
   * conexão é limpa com DISCARD ALL antes de voltar ao pool):
   * 1. Verificação local do token (assinatura + claims) pelo `verifier`
   *    — sem ele, a transação é recusada (fail-closed);
   * 2. `SELECT auth.init()` e `SELECT auth.jwt_session_init($1)` no banco:
   *    o PostgreSQL volta a verificar assinatura e expiração com a JWK
   *    pública entregue no startup da conexão;
   * 3. Comparação de `auth.session()` com as claims verificadas localmente
   *    (`sub`, `tenant_id`, `role`, `iss`, `aud`, `jti` têm de coincidir);
   * 4. Confirmação do vínculo ATIVO em `moravoz_core.organization_memberships`
   *    (membership `active` + organização `active` + usuário `active` +
   *    `unit_id` coerente com o vínculo), já sob RLS do tenant;
   * 5. Só então `set_config` transacional de `app.current_tenant_id` /
   *    `app.current_access_scope` e execução da operação dentro do
   *    contexto de tenant verificado.
   *
   * A assinatura válida, sozinha, NÃO autoriza nada: um token de um
   * usuário sem vínculo, com vínculo suspenso ou de outra empresa é
   * rejeitado no passo 4 (e o RLS continuaria a bloquear mesmo que
   * chegasse ao passo 5).
   */
  async withAuthenticatedTenantTransaction<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      context: TenantScopedContext,
      authSession: VerifiedAuthSession,
    ) => Promise<T>,
    verifier?: AuthTokenVerifier,
  ): Promise<T> {
    if (!verifier) {
      throw new AuthConfigurationError(
        'Transação autenticada indisponível: verificador de token não configurado.',
      );
    }
    const verified = verifier.verifyAuthToken(rawToken);
    if (verified.role === 'global_admin' || verified.tenantId === null) {
      // Sessão do proprietário: sem tenant, não há transação de tenant
      // possível — e o token do dono nunca pode ler dados de tenants.
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    }
    return this.executeAuthenticatedTransaction(this.poolConnector, verified, rawToken, operation);
  }

  /**
   * Executa uma consulta de credencial de login no pool administrativo
   * global dedicado (`moravoz_global_admin`), SEM contexto de tenant e
   * SEM token — o login acontece antes de haver qualquer um dos dois.
   *
   * Por que não usar o pool comum (`moravoz_app`):
   * - a política RLS de `moravoz_core.users` só deixa `moravoz_app` ver
   *   usuários com vínculo no tenant ativo; sem tenant definido, a
   *   consulta por e-mail devolveria sempre 0 linhas;
   * - `UPDATE users.last_login_at` também é restrito a `global_admin`
   *   no acesso direto à tabela.
   * Por isso a credencial é verificada aqui, com o pool dedicado, e só
   * com consultas parametrizadas por e-mail: o chamador (`AuthLoginService`)
   * lê o usuário e os seus vínculos, verifica a senha em Node (nunca em
   * SQL) e só depois emite o token. A operação nunca devolve dados de
   * outros tenants — apenas o usuário do e-mail pedido e os SEUS vínculos.
   * Sem o pool global configurado, o login fica indisponível (fail-closed).
   */
  async withCredentialLookup<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Login indisponível: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Consulta de credencial de login iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação de refresh token no pool administrativo
   * global dedicado (`moravoz_global_admin`), SEM contexto de tenant e
   * SEM token — o refresh acontece quando o access token já expirou
   * e o logout revoga sem precisar de sessão válida.
   *
   * Mesmo padrão de `withCredentialLookup`: só o `RefreshTokenService`
   * usa este método, apenas com consultas parametrizadas (hash SHA-256
   * do token, família, utilizador/condomínio). O valor em claro do
   * refresh token nunca chega ao banco — só o seu hash.
   * Sem o pool global configurado, o refresh/logout ficam
   * indisponíveis (fail-closed) e o cliente volta ao login.
   */
  async withRefreshTokenOperation<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Refresh indisponível: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Operação de refresh token iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação pública de convidados no pool administrativo
   * global dedicado (`moravoz_global_admin`), SEM contexto de tenant e
   * SEM token — o visitante ainda não tem nenhum dos dois.
   *
   * Por que não usar o pool comum (`moravoz_app`): sem tenant definido,
   * as políticas RLS de `moravoz_core.unit_invitations` e
   * `moravoz_core.guest_visit_requests` devolveriam sempre 0 linhas.
   *
   * Limites de segurança (mesmo padrão de `withCredentialLookup`):
   * - só o `GuestService` usa este método, apenas com consultas
   *   parametrizadas pelo hash do token de convite (único por convite);
   * - a leitura devolve só o convite daquele hash (condomínio, unidade,
   *   estado, validade) e nunca o hash nem dados de outros tenants;
   * - a escrita insere um único pedido de visita vinculado ao tenant
   *   daquele convite, com o nome digitado pelo visitante.
   * Sem o pool global configurado, os endpoints de convidados ficam
   * indisponíveis (fail-closed).
   */
  async withGuestPublicOperation<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Convites indisponíveis: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Operação pública de convidados iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação de convites / recuperação de senha no pool
   * administrativo global dedicado (`moravoz_global_admin`), SEM
   * contexto de tenant e SEM token.
   *
   * Por que o pool global (e não o pool comum `moravoz_app`):
   * - a política RLS de `moravoz_core.users` só deixa `moravoz_app`
   *   escrever com escopo `global_admin` — criar um utilizador
   *   (convite) ou definir-lhe a senha (aceitação / reset) pelo pool
   *   comum seria sempre recusado;
   * - `moravoz_core.password_reset_tokens` nem sequer tem GRANTs para
   *   `moravoz_app` (migration 0013);
   * - os endpoints públicos (`/auth/accept-invite`,
   *   `/auth/forgot-password`, `/auth/reset-password`) não têm
   *   sessão nem tenant quando chegam.
   *
   * Limites de segurança (mesmo padrão de `withCredentialLookup`):
   * - só o `InvitationService` usa este método;
   * - convites de tenant: o vínculo ativo de quem convida
   *   (utilizador + condomínio + papel `org_admin`/`syndic`) é
   *   confirmado em SQL DENTRO da transação, antes de qualquer
   *   escrita — o `tenantId` nunca vem só do token, e as consultas
   *   são sempre parametrizadas por tenant/utilizador/email/hash;
   * - operações públicas: só pelo hash SHA-256 do token apresentado
   *   (o token em claro nunca chega ao banco) e nunca devolvem dados
   *   de outros tenants — apenas o convite/reset daquele hash.
   * Sem o pool global configurado, convites e recuperação ficam
   * indisponíveis (fail-closed).
   */
  async withInvitationOperation<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Convites indisponíveis: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Operação de convites / recuperação de senha iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação anónima de sistema no pool administrativo
   * global dedicado (`moravoz_global_admin`), SEM contexto de tenant e
   * SEM token — o app pode estar sem sessão válida quando a usa.
   *
   * Mesmo padrão de `withGuestPublicOperation`: só o
   * `CrashReportService` usa este método, apenas com um INSERT
   * parametrizado em `moravoz_core.mobile_crash_reports` (tabela sem
   * RLS nem tenant, por decisão deliberada — ver migration 0005).
   * Sem o pool global configurado, os relatórios de crash ficam
   * indisponíveis (fail-closed).
   */
  async withAnonymousSystemOperation<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Relatórios de crash indisponíveis: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Operação anónima de sistema iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação de sistema do ciclo de vida das chamadas no pool
   * administrativo global dedicado (`moravoz_global_admin`), SEM contexto
   * de tenant e SEM token — é o gateway de sinalização que a usa quando
   * o toque expira (`ringing` -> `missed`) ou quando um participante
   * desliga sem passar por um pedido HTTP autenticado.
   *
   * Mesmo padrão de `withGuestPublicOperation`: só o `CallService` usa
   * este método, apenas com consultas parametrizadas pelo `id` da chamada
   * e transições de estado validadas pelos triggers de `call_sessions`.
   * Sem o pool global configurado, estas transições ficam indisponíveis
   * (fail-closed).
   */
  async withCallSystemOperation<T>(
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (
      !this.globalAdminPoolConnector ||
      (this.globalAdminPoolConnector.isConfigured &&
        !this.globalAdminPoolConnector.isConfigured())
    ) {
      throw new AuthConfigurationError(
        'Ciclo de vida das chamadas indisponível: pool administrativo global dedicado não configurado neste ambiente.',
      );
    }

    this.logger.info(
      'DatabaseAccessService',
      'Operação de sistema do ciclo de vida das chamadas iniciada (pool global dedicado)',
    );

    return this.executeScopedTransaction(
      this.globalAdminPoolConnector,
      'global_admin',
      '',
      operation,
    );
  }

  /**
   * Executa uma operação de sistema de um tenant no pool comum
   * (`moravoz_app`), SEM contexto de pedido nem token — para eventos
   * de fundo que o servidor já validou (acks MQTT do portão).
   *
   * Segurança (mesmo padrão de `withCallSystemOperation`):
   * - só o `GateAckService` usa este método;
   * - o `tenantId` vem do tópico MQTT validado E do `command_dispatch`
   *   existente para esse `(tenant_id, command_id)` — nunca de input
   *   do utilizador;
   * - o escopo é `tenant` (não `global_admin`): o RLS restringe a
   *   operação a esse tenant, e as consultas são parametrizadas;
   * - a operação nunca devolve dados de outros tenants.
   * Sem pool comum, a operação falha (fail-closed) e o ack perde-se.
   */
  async withSystemTenantOperation<T>(
    tenantId: string,
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    const normalizedTenantId = assertValidTenantId(tenantId);
    this.logger.info(
      'DatabaseAccessService',
      'Operação de sistema de tenant iniciada (evento de fundo validado pelo servidor).',
      { tenantId: normalizedTenantId },
    );
    return this.executeScopedTransaction(
      this.poolConnector,
      'tenant',
      normalizedTenantId,
      operation,
    );
  }

  async checkHealth(): Promise<DatabaseHealthStatus> {
    return this.poolConnector.checkHealth();
  }

  private async executeScopedTransaction<T>(
    connector: DatabasePoolConnector,
    scope: 'tenant' | 'global_admin',
    tenantIdValue: string,
    operation: (executor: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    const client = await connector.connect();
    let releaseWithError = false;

    try {
      await client.query('BEGIN');

      // Configuração transacional (is_local = true): revertida automaticamente em COMMIT/ROLLBACK
      await client.query(
        'SELECT set_config($1, $2, true), set_config($3, $4, true)',
        [
          TENANCY_CONSTANTS.postgresAccessScopeSetting,
          scope,
          TENANCY_CONSTANTS.postgresTenantSetting,
          tenantIdValue,
        ],
      );

      const safeExecutor: QueryExecutor = {
        query: (text, params) => {
          assertSafeScopedQueryText(text);
          return client.query(text, params);
        },
      };

      const result = await operation(safeExecutor);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (client.isBroken?.()) {
        releaseWithError = true;
      } else {
        try {
          await client.query('ROLLBACK');
        } catch {
          releaseWithError = true;
        }
      }
      throw error;
    } finally {
      await this.resetAndReleaseClient(client, releaseWithError);
    }
  }

  private async executeAuthenticatedTransaction<T>(
    connector: DatabasePoolConnector,
    verified: VerifiedAuthSession,
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      context: TenantScopedContext,
      authSession: VerifiedAuthSession,
    ) => Promise<T>,
  ): Promise<T> {
    const client = await connector.connect();
    let releaseWithError = false;

    try {
      await client.query('BEGIN');

      // 2. Verificação no banco (pg_session_jwt) com a JWK do startup.
      try {
        await client.query('SELECT auth.init()');
        await client.query('SELECT auth.jwt_session_init($1)', [rawToken]);
      } catch (error) {
        throw mapPgSessionJwtError(error);
      }

      // 3. A sessão que o banco derivou do token tem de coincidir
      // exatamente com as claims verificadas localmente.
      const sessionResult = await client.query(
        'SELECT auth.user_id() AS user_id, auth.session() AS session',
      );
      const dbSessionRow = sessionResult.rows[0] as
        | { user_id?: unknown; session?: unknown }
        | undefined;
      const dbSession = parseDbSession(dbSessionRow?.session);
      const dbUserId =
        typeof dbSessionRow?.user_id === 'string' ? dbSessionRow.user_id : null;
      if (
        !dbSession ||
        dbUserId !== verified.userId ||
        dbSession['sub'] !== verified.userId ||
        dbSession['tenant_id'] !== verified.tenantId ||
        dbSession['role'] !== verified.role ||
        dbSession['iss'] !== verified.issuer ||
        dbSession['aud'] !== verified.audience ||
        dbSession['jti'] !== verified.jti
      ) {
        throw new InvalidAuthTokenError(
          'Sessão do banco divergente das claims do token.',
        );
      }

      // GUCs transacionais (SET LOCAL) — a partir daqui o RLS do tenant
      // passa a aplicar-se às consultas desta transação.
      await client.query(
        'SELECT set_config($1, $2, true), set_config($3, $4, true)',
        [
          TENANCY_CONSTANTS.postgresAccessScopeSetting,
          'tenant',
          TENANCY_CONSTANTS.postgresTenantSetting,
          verified.tenantId,
        ],
      );

      const safeExecutor: QueryExecutor = {
        query: (text, params) => {
          assertSafeScopedQueryText(text);
          return client.query(text, params);
        },
      };

      // 4. Vínculo ativo: membership + organização + usuário têm de estar
      // `active`, e o `unit_id` do token tem de ser o do vínculo
      // (papéis de gestão/operação usam vínculo sem unidade).
      const membership = await safeExecutor.query(
        `SELECT m.role AS role, m.unit_id AS unit_id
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
        [verified.tenantId, verified.userId, verified.role, verified.unitId],
      );
      if (membership.rowCount !== 1) {
        throw new CrossTenantAccessViolationError(
          'Vínculo ativo com a empresa não encontrado para este token.',
        );
      }

      // 5. Operação dentro do contexto de tenant verificado.
      const context: TenantScopedContext = Object.freeze({
        scope: 'tenant',
        tenantId: verified.tenantId,
        correlationId: this.tenantContextService.getCorrelationId() ?? randomUUID(),
        verifiedByServer: true,
      });
      const result = await this.tenantContextService.runWithVerifiedTenant(
        verified.tenantId,
        () => operation(safeExecutor, context, verified),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (client.isBroken?.()) {
        releaseWithError = true;
      } else {
        try {
          await client.query('ROLLBACK');
        } catch {
          releaseWithError = true;
        }
      }
      throw error;
    } finally {
      await this.resetAndReleaseClient(client, releaseWithError);
    }
  }

  private async resetAndReleaseClient(
    client: PooledDatabaseClient,
    alreadyBroken: boolean,
  ): Promise<void> {
    if (alreadyBroken || client.isBroken?.()) {
      client.release(true);
      return;
    }

    try {
      // DISCARD ALL limpa integralmente o estado da sessão fora da transação:
      // GUCs de tenancy, parâmetros de sessão (ex.: statement_timeout, search_path),
      // tabelas temporárias, cursores, locks consultivos e prepared statements.
      // O application_name definido no startup packet do pool é preservado pelo PostgreSQL.
      await client.query('DISCARD ALL');
      client.release();
    } catch {
      // Se a limpeza falhar (ex.: conexão perdida ou transação aberta), descarta fisicamente
      client.release(true);
    }
  }
}

/**
 * Traduz erros do `pg_session_jwt`/`auth.*` para erros da camada de
 * autenticação, sem vazar detalhes internos do PostgreSQL ao cliente.
 * O código SQL e a mensagem original ficam apenas nos logs (o chamador
 * regista o `errorCode` quando adequado).
 */
function mapPgSessionJwtError(error: unknown): Error {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';
  const message = error instanceof Error ? error.message : '';

  // 42883 = undefined_function: extensão não instalada no banco.
  if (code === '42883' || /does not exist/i.test(message)) {
    return new AuthExtensionError();
  }
  if (/Missing runtime parameter:\s*pg_session_jwt\.jwk/i.test(message)) {
    return new AuthConfigurationError(
      'JWK pública não entregue no startup da conexão PostgreSQL (verifique o pool: conexão direta, sem pooling).',
    );
  }
  if (/expired/i.test(message)) {
    return new ExpiredAuthTokenError();
  }
  if (/invalid (JWT )?signature/i.test(message)) {
    return new InvalidAuthTokenError('Assinatura do token inválida.');
  }
  if (/jti/i.test(message)) {
    return new InvalidAuthTokenError('Identificador (jti) do token inválido.');
  }
  return new InvalidAuthTokenError();
}

/**
 * `auth.session()` devolve `jsonb`: o driver `pg` já o entrega como
 * objeto, mas aceita-se também string (outros drivers/mocks).
 */
function parseDbSession(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}
