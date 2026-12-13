import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { DatabaseAccessService } from '../database/database-access.service';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from '../invitations/invitation.types';
import {
  AuthConfigurationError,
  AuthError,
  InvalidAuthTokenError,
} from './auth.errors';
import { AuthSessionService } from './auth-session.service';
import { AuthTokenService } from './auth-token.service';
import type { AuthSessionView } from './auth.types';
import { LoginRateLimiter } from './login-rate-limiter';
import { hashPassword, verifyPassword } from './password-hash';
import { RefreshTokenService } from './refresh-token.service';

/**
 * Código de erro (campo `code` do corpo de erro) da senha atual
 * errada em `POST /auth/change-password`. É DISTINTO dos códigos de
 * sessão (`INVALID_AUTH_TOKEN` / `AUTH_TOKEN_EXPIRED` / `HTTP_401`)
 * para o cliente mostrar "senha atual incorreta" sem tratar o 401
 * como sessão expirada (não fazer logout nem tentar refresh).
 */
export const INVALID_CURRENT_PASSWORD_CODE = 'invalid_current_password';

const INVALID_CURRENT_PASSWORD_MESSAGE = 'Senha atual incorreta.';
const ACCOUNT_UNAVAILABLE_MESSAGE =
  'Conta temporariamente indisponível. Tente novamente mais tarde.';

/** Nome de exibição: a mesma regra da coluna/invites (2–160 após trim). */
const MIN_NAME_LENGTH = 2;
const MAX_NAME_LENGTH = 160;
const MAX_REFRESH_TOKEN_LENGTH = 256;

/** Entrada validada de `POST /auth/change-password`. */
export interface ChangePasswordInput {
  readonly currentPassword: string;
  readonly newPassword: string;
  /**
   * Refresh token da sessão atual (opcional, recomendado): é a única
   * forma de identificar a família da sessão que está a fazer o
   * pedido — o access token não carrega a família. Com ele, essa
   * família sobrevive e todas as outras são revogadas. Sem ele (ou
   * com um token que já não está ativo), TODAS as famílias são
   * revogadas e a resposta traz um `refreshToken` novo para o
   * cliente guardar no lugar do antigo.
   */
  readonly refreshToken: string | null;
}

/** Entrada validada de `PATCH /auth/me`. */
export interface UpdateProfileInput {
  readonly name: string;
}

export interface ChangePasswordResult {
  readonly changed: true;
  /**
   * Presente só quando a família da sessão atual não pôde ser
   * mantida (ver `ChangePasswordInput.refreshToken`): o cliente
   * TEM de substituir o refresh token guardado por este, senão a
   * sessão morre no próximo refresh.
   */
  readonly refreshToken?: string;
}

/**
 * Valida o corpo de `POST /auth/change-password`. Erros de formato e
 * senha nova fora da política (a mesma do primeiro acesso e da
 * recuperação: 8–256 caracteres) são 400; a senha atual errada é
 * 401 com código próprio (ver `AuthAccountService.changePassword`).
 */
export function validateChangePasswordInput(
  body: unknown,
): ChangePasswordInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { currentPassword, newPassword, refreshToken } = body as Record<
    string,
    unknown
  >;

  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    throw new BadRequestException('Senha atual é obrigatória.');
  }
  if (currentPassword.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestException('Senha atual inválida.');
  }

  if (typeof newPassword !== 'string' || newPassword.length === 0) {
    throw new BadRequestException('Nova senha é obrigatória.');
  }
  if (
    newPassword.length < MIN_PASSWORD_LENGTH ||
    newPassword.length > MAX_PASSWORD_LENGTH
  ) {
    throw new BadRequestException(
      `A nova senha precisa ter entre ${MIN_PASSWORD_LENGTH} e ${MAX_PASSWORD_LENGTH} caracteres.`,
    );
  }

  let normalizedRefreshToken: string | null = null;
  if (refreshToken !== undefined && refreshToken !== null) {
    if (
      typeof refreshToken !== 'string' ||
      refreshToken.length === 0 ||
      refreshToken.length > MAX_REFRESH_TOKEN_LENGTH
    ) {
      throw new BadRequestException('Token de atualização inválido.');
    }
    normalizedRefreshToken = refreshToken;
  }

  return { currentPassword, newPassword, refreshToken: normalizedRefreshToken };
}

/**
 * Valida o corpo de `PATCH /auth/me` (`{name}`). Só o nome de
 * exibição muda — qualquer outro campo (`email`, `id`, …) é
 * ignorado: o utilizador alterado é sempre o da sessão.
 */
export function validateUpdateProfileInput(body: unknown): UpdateProfileInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { name } = body as Record<string, unknown>;
  if (typeof name !== 'string') {
    throw new BadRequestException('Nome é obrigatório.');
  }
  const trimmed = name.trim();
  if (trimmed.length < MIN_NAME_LENGTH || trimmed.length > MAX_NAME_LENGTH) {
    throw new BadRequestException(
      `O nome precisa ter entre ${MIN_NAME_LENGTH} e ${MAX_NAME_LENGTH} caracteres.`,
    );
  }
  return { name: trimmed };
}


/** Entrada validada de `POST /auth/delete-account`. */
export interface DeleteAccountInput {
  readonly password: string;
}

/**
 * Valida o corpo de `POST /auth/delete-account` (`{password}`): a
 * exclusão exige a senha atual, como a troca de senha.
 */
export function validateDeleteAccountInput(
  body: unknown,
): DeleteAccountInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { password } = body as Record<string, unknown>;
  if (typeof password !== 'string' || password.length === 0) {
    throw new BadRequestException('Senha é obrigatória.');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestException('Senha inválida.');
  }
  return { password };
}

export const OWNER_CANNOT_DELETE_CODE = 'owner_cannot_delete_account';
export const LAST_ORG_ADMIN_CODE = 'last_org_admin';

/** Teto de linhas por lista na exportação (com flag de truncamento). */
const EXPORT_LIST_LIMIT = 1000;

/**
 * Conta do próprio utilizador (Pacote 2 da auditoria): trocar a
 * senha, editar o nome de exibição e sair de todos os aparelhos.
 *
 * Garantias comuns:
 * - a sessão é validada NO BANCO antes de qualquer escrita
 *   (`AuthSessionService.validateSessionInDbNeon` — vínculo ativo
 *   para sessões de tenant, conta ativa + `is_global_admin` para o
 *   proprietário), nunca só pela assinatura local do guard;
 * - o utilizador alterado é sempre o da sessão — nenhum id vem do
 *   corpo, da query ou da URL;
 * - as escritas em `users` / `refresh_tokens` / `push_tokens`
 *   correm no pool global dedicado (`withCredentialLookup`), como
 *   o login e a recuperação de senha: a policy de escrita de
 *   `users` é global-only e `refresh_tokens` só é acessível a essa
 *   role (migrations 0001/0008);
 * - sem registo no `admin_audit_log`: esse registo cobre ações de
 *   gestão de tenant/proprietário (categorias e ações fechadas por
 *   CHECK, migration 0021) e não ações da própria conta — forçá-lo
 *   exigiria migration nova.
 */
@Injectable()
export class AuthAccountService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authTokenService: AuthTokenService,
    private readonly authSessionService: AuthSessionService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly rateLimiter: LoginRateLimiter,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /**
   * `POST /auth/change-password`: verifica a senha atual, grava o
   * hash da nova e revoga TODAS as outras famílias de refresh do
   * utilizador (todos os aparelhos e condomínios), mantendo viva a
   * família da sessão atual quando ela é identificada pelo
   * `refreshToken` do corpo (ver `ChangePasswordInput`).
   *
   * - Senha atual errada: 401 com `code: 'invalid_current_password'`
   *   (distinto de sessão expirada) e conta para o rate-limit
   *   (mesmo limitador do login, chave própria por utilizador+IP:
   *   5 falhas / 15 min -> 429). Sucesso limpa o contador.
   * - Tokens push: não são tocados, como na recuperação de senha —
   *   estão ligados a utilizador+condomínio, sem ligação a uma
   *   sessão/aparelho específico que permitisse apagar só os dos
   *   outros aparelhos; o aparelho atual continua a receber push.
   * - A troca do hash e a revogação são atómicas (mesma transação):
   *   ou a senha muda e as outras sessões morrem, ou nada muda. O
   *   UPDATE é condicional ao hash verificado — uma troca
   *   concorrente entretanto faz este pedido falhar como senha
   *   atual incorreta, sem gravar por cima.
   */
  async changePassword(
    rawToken: string,
    input: ChangePasswordInput,
    clientIp = 'unknown',
  ): Promise<ChangePasswordResult> {
    // Verificação local primeiro (o guard já a fez; aqui serve para
    // a chave do rate-limit e para rejeitar token inválido antes de
    // qualquer ida ao banco).
    const session = this.authTokenService.verifyAuthToken(rawToken);
    const rateLimitKey = `change-password|${session.userId}|${clientIp}`;
    this.rateLimiter.checkAllowed(
      rateLimitKey,
      'Muitas tentativas de troca de senha. Aguarde alguns minutos e tente novamente.',
    );

    try {
      // Sessão válida no banco (vínculo/conta ativos) antes de mexer
      // na conta: um access token de vínculo entretanto revogado
      // não troca a senha.
      await this.authSessionService.validateSessionInDbNeon(rawToken);

      const stored = await this.databaseAccessService.withCredentialLookup(
        async (executor) => {
          const result = await executor.query<{
            password_hash?: unknown;
            status?: unknown;
          }>(
            `-- account:lookup-password-hash
             SELECT password_hash, status
               FROM moravoz_core.users
              WHERE id = $1`,
            [session.userId],
          );
          return result.rows[0] ?? null;
        },
      );

      const storedHash =
        stored && typeof stored.password_hash === 'string'
          ? stored.password_hash
          : null;
      const currentOk =
        stored?.status === 'active' &&
        (await verifyPassword(input.currentPassword, storedHash));
      if (!currentOk || storedHash === null) {
        await this.registerFailure(rateLimitKey);
        throw invalidCurrentPassword();
      }

      const newHash = await hashPassword(input.newPassword);
      const issued = this.refreshTokenService.createRefreshToken();

      const keptCurrentFamily =
        await this.databaseAccessService.withCredentialLookup(
          async (executor) => {
            const updated = await executor.query(
              `-- account:set-password
               UPDATE moravoz_core.users
                  SET password_hash = $2
                WHERE id = $1
                  AND password_hash = $3
                  AND status = 'active'`,
              [session.userId, newHash, storedHash],
            );
            if (updated.rowCount !== 1) {
              return 'password_changed_concurrently' as const;
            }

            // Família da sessão atual: só a do refresh token
            // apresentado, se pertencer a este utilizador, a este
            // âmbito (tenant da sessão, ou NULL para o proprietário)
            // e ainda estiver ativa.
            let keepFamilyId: string | null = null;
            if (input.refreshToken) {
              const family = await executor.query<{ family_id?: unknown }>(
                `-- account:current-refresh-family
                 SELECT family_id
                   FROM moravoz_core.refresh_tokens
                  WHERE token_hash = $1
                    AND user_id = $2
                    AND (tenant_id = $3 OR ($3::uuid IS NULL AND tenant_id IS NULL))
                    AND revoked_at IS NULL`,
                [
                  RefreshTokenService.hashRefreshToken(input.refreshToken),
                  session.userId,
                  session.tenantId,
                ],
              );
              const familyId = family.rows[0]?.family_id;
              keepFamilyId = typeof familyId === 'string' ? familyId : null;
            }

            await executor.query(
              `-- account:revoke-other-refresh-families
               UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(), updated_at = now()
                WHERE user_id = $1
                  AND revoked_at IS NULL
                  AND ($2::uuid IS NULL OR family_id <> $2)`,
              [session.userId, keepFamilyId],
            );

            if (keepFamilyId === null) {
              // Sem família identificada para manter: a sessão atual
              // continua com um refresh token NOVO (família nova, no
              // âmbito da sessão), devolvido na resposta.
              await executor.query(
                `-- account:insert-refresh-token
                 INSERT INTO moravoz_core.refresh_tokens
                   (tenant_id, user_id, token_hash, family_id)
                 VALUES ($1, $2, $3, $4)`,
                [
                  session.tenantId,
                  session.userId,
                  issued.tokenHash,
                  issued.familyId,
                ],
              );
            }
            return keepFamilyId !== null;
          },
        );

      if (keptCurrentFamily === 'password_changed_concurrently') {
        await this.registerFailure(rateLimitKey);
        throw invalidCurrentPassword();
      }

      this.rateLimiter.registerSuccess(rateLimitKey);
      return keptCurrentFamily
        ? { changed: true as const }
        : { changed: true as const, refreshToken: issued.token };
    } catch (error) {
      throw this.mapError(error, 'troca de senha');
    }
  }

  /**
   * `PATCH /auth/me`: atualiza só o nome de exibição do utilizador
   * da sessão e devolve a mesma visão de `GET /auth/me` (já com o
   * nome novo e o `organizationName`).
   */
  async updateProfileName(
    rawToken: string,
    input: UpdateProfileInput,
  ): Promise<AuthSessionView> {
    try {
      const view =
        await this.authSessionService.validateSessionInDbNeon(rawToken);

      const updated = await this.databaseAccessService.withCredentialLookup(
        async (executor) =>
          executor.query(
            `-- account:set-full-name
             UPDATE moravoz_core.users
                SET full_name = $2
              WHERE id = $1
                AND status = 'active'`,
            [view.userId, input.name],
          ),
      );
      if (updated.rowCount !== 1) {
        throw new InvalidAuthTokenError();
      }

      return this.authSessionService.validateSessionInDbNeon(rawToken);
    } catch (error) {
      throw this.mapError(error, 'atualização do nome');
    }
  }

  /**
   * `POST /auth/logout-all`: revoga TODAS as famílias de refresh do
   * utilizador (todos os aparelhos e condomínios, incluindo a
   * sessão atual) e apaga todos os tokens push dele, atomicamente.
   * O `revokeAllForUser` existente é limitado ao condomínio da
   * sessão, por isso não serve aqui. Os access tokens já emitidos
   * continuam válidos até expirar (15 min), como no logout normal.
   */
  async logoutAll(rawToken: string): Promise<{ revoked: true }> {
    try {
      const view =
        await this.authSessionService.validateSessionInDbNeon(rawToken);

      await this.databaseAccessService.withCredentialLookup(
        async (executor) => {
          await executor.query(
            `-- account:revoke-all-refresh-families
             UPDATE moravoz_core.refresh_tokens
                SET revoked_at = now(), updated_at = now()
              WHERE user_id = $1
                AND revoked_at IS NULL`,
            [view.userId],
          );
          await executor.query(
            `-- account:delete-push-tokens
             DELETE FROM moravoz_core.push_tokens
              WHERE user_id = $1`,
            [view.userId],
          );
        },
      );

      return { revoked: true as const };
    } catch (error) {
      throw this.mapError(error, 'logout de todos os aparelhos');
    }
  }


  /**
   * `GET /auth/me/export`: exporta os dados pessoais do próprio
   * utilizador (LGPD) em JSON. Âmbito, só dados dele:
   * perfil, vínculos (todos os estados), chamadas que atendeu,
   * comandos de portão que disparou, ações de gestão que fez
   * (auditoria), convites recebidos/enviados, links de visitante e
   * códigos de acesso que criou (sem tokens/códigos em claro nem
   * hashes) e notificações. A foto do visitante NÃO vai embutida
   * (é imagem de terceiro, até ~200 KB por chamada): vai a
   * referência (`visitorPhotoCapturedAt` + `hasVisitorPhoto`), e a
   * foto em si está no histórico do imóvel até apagar aos 25 dias.
   * Listas têm teto de 1000 linhas com `truncated` por lista.
   * Sessão validada no banco antes; consultas parametrizadas só
   * pelo id da sessão, no pool global (o utilizador pode ter
   * vínculos em vários imóveis).
   */
  async exportMyData(rawToken: string): Promise<Record<string, unknown>> {
    try {
      const view =
        await this.authSessionService.validateSessionInDbNeon(rawToken);
      const userId = view.userId;
      const limit = EXPORT_LIST_LIMIT + 1;

      return await this.databaseAccessService.withCredentialLookup(
        async (executor) => {
          const profile = await executor.query(
            `-- account:export-profile
             SELECT id, full_name, email, phone_e164, status,
                    email_verified_at, last_login_at, created_at
               FROM moravoz_core.users
              WHERE id = $1`,
            [userId],
          );
          const memberships = await executor.query(
            `-- account:export-memberships
             SELECT m.tenant_id, o.name AS organization_name, m.role,
                    m.status, u.code AS unit_code,
                    u.block_label AS unit_block_label, m.created_at
               FROM moravoz_core.organization_memberships m
               JOIN moravoz_core.organizations o ON o.id = m.tenant_id
               LEFT JOIN moravoz_core.units u
                 ON u.tenant_id = m.tenant_id AND u.id = m.unit_id
              WHERE m.user_id = $1
              ORDER BY m.created_at ASC
              LIMIT $2`,
            [userId, limit],
          );
          const calls = await executor.query(
            `-- account:export-calls
             SELECT c.id, o.name AS organization_name, u.code AS unit_code,
                    c.status, c.visitor_display_name, c.ring_started_at,
                    c.answered_at, c.ended_at, c.end_reason,
                    c.visitor_photo_captured_at,
                    (c.visitor_photo_data_url IS NOT NULL) AS has_visitor_photo
               FROM moravoz_core.call_sessions c
               JOIN moravoz_core.organizations o ON o.id = c.tenant_id
               LEFT JOIN moravoz_core.units u
                 ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
              WHERE c.answered_by_user_id = $1
              ORDER BY c.ring_started_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const gateCommands = await executor.query(
            `-- account:export-gate-commands
             SELECT g.id, o.name AS organization_name, d.name AS device_name,
                    g.trigger_source, g.event_stage, g.result,
                    g.result_code, g.created_at
               FROM moravoz_core.gate_access_logs g
               JOIN moravoz_core.organizations o ON o.id = g.tenant_id
               LEFT JOIN moravoz_core.gate_devices d
                 ON d.tenant_id = g.tenant_id AND d.id = g.gate_device_id
              WHERE g.triggered_by_user_id = $1
              ORDER BY g.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const auditActions = await executor.query(
            `-- account:export-audit-actions
             SELECT a.id, o.name AS organization_name, a.actor_role,
                    a.action, a.entity_type, a.entity_name, a.details,
                    a.created_at
               FROM moravoz_core.admin_audit_log a
               LEFT JOIN moravoz_core.organizations o ON o.id = a.tenant_id
              WHERE a.actor_user_id = $1
              ORDER BY a.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const invitationsReceived = await executor.query(
            `-- account:export-invitations-received
             SELECT i.id, o.name AS organization_name, i.role, i.status,
                    i.created_at, i.valid_until AS expires_at
               FROM moravoz_core.user_invitations i
               JOIN moravoz_core.organizations o ON o.id = i.tenant_id
              WHERE i.user_id = $1
              ORDER BY i.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const invitationsSent = await executor.query(
            `-- account:export-invitations-sent
             SELECT i.id, o.name AS organization_name, i.email, i.role,
                    i.status, i.created_at, i.valid_until AS expires_at
               FROM moravoz_core.user_invitations i
               JOIN moravoz_core.organizations o ON o.id = i.tenant_id
              WHERE i.invited_by = $1
              ORDER BY i.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const guestLinks = await executor.query(
            `-- account:export-guest-links
             SELECT gl.id, o.name AS organization_name, gl.visitor_name,
                    gl.valid_from, gl.valid_until, gl.max_uses,
                    gl.use_count, gl.status, gl.created_at, gl.last_used_at
               FROM moravoz_core.guest_links gl
               JOIN moravoz_core.organizations o ON o.id = gl.tenant_id
              WHERE gl.created_by = $1
              ORDER BY gl.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const accessCodes = await executor.query(
            `-- account:export-access-codes
             SELECT ac.id, o.name AS organization_name, ac.label, ac.kind,
                    ac.valid_from, ac.valid_until, ac.status,
                    ac.use_count, ac.created_at, ac.last_used_at
               FROM moravoz_core.access_codes ac
               JOIN moravoz_core.organizations o ON o.id = ac.tenant_id
              WHERE ac.created_by = $1
              ORDER BY ac.created_at DESC
              LIMIT $2`,
            [userId, limit],
          );
          const notifications = await executor.query(
            `-- account:export-notifications
             SELECT n.id, n.organization_name, n.unit_code,
                    n.visitor_name, n.delivered_at, n.read_at
               FROM moravoz_core.mobile_notifications n
              WHERE n.user_id = $1
              ORDER BY n.delivered_at DESC
              LIMIT $2`,
            [userId, limit],
          );

          const list = (rows: readonly Record<string, unknown>[]) => ({
            items: rows.slice(0, EXPORT_LIST_LIMIT),
            truncated: rows.length > EXPORT_LIST_LIMIT,
          });
          return {
            exportedAt: new Date().toISOString(),
            profile: profile.rows[0] ?? null,
            memberships: list(memberships.rows),
            answeredCalls: list(calls.rows),
            gateCommands: list(gateCommands.rows),
            managementActions: list(auditActions.rows),
            invitationsReceived: list(invitationsReceived.rows),
            invitationsSent: list(invitationsSent.rows),
            guestLinksCreated: list(guestLinks.rows),
            accessCodesCreated: list(accessCodes.rows),
            notifications: list(notifications.rows),
            notes:
              'A foto do visitante não vai embutida nesta exportação: ' +
              'cada chamada atendida traz hasVisitorPhoto e ' +
              'visitorPhotoCapturedAt; a imagem está no histórico do ' +
              'imóvel e é apagada automaticamente após 25 dias.',
          };
        },
      );
    } catch (error) {
      throw this.mapError(error, 'exportação de dados');
    }
  }

  /**
   * `POST /auth/delete-account`: exclui a própria conta (LGPD),
   * com confirmação por senha e rate-limit (mesmo limitador,
   * chave própria). Semântica exata, numa só transação:
   *
   * - Proprietário da plataforma (`is_global_admin`): BLOQUEADO
   *   (409 `owner_cannot_delete_account`) — a conta dona não se
   *   autoexclui.
   * - Único `org_admin` ativo de algum imóvel: BLOQUEADO (409
   *   `last_org_admin`, com os nomes dos imóveis) até outro
   *   administrador ser convidado — mesma regra da remoção de
   *   morador. Vale também para casa de temporada.
   * - Vínculos: todos revogados. Sessões: todas as famílias de
   *   refresh revogadas. Tokens push e notificações: apagados.
   *   Tokens de recuperação pendentes: revogados. Convites
   *   pendentes para ele: revogados e anonimizados (nome/email).
   *   Links de visitante e códigos de acesso ativos criados por
   *   ele: revogados (são credenciais de abertura do portão).
   * - Conta anonimizada (não há DELETE: FKs e auditoria apontam
   *   para `users.id`): nome "Conta excluída", email
   *   `deleted+<id>@deleted.moravoz.local`, telefone e hash de
   *   senha removidos, estado `archived`. O email original fica
   *   livre para um cadastro futuro.
   * - RETIDO, por desenho append-only/segurança do imóvel:
   *   registros de chamadas, aberturas de portão e auditoria de
   *   gestão — incluindo o nome do ator gravado na auditoria
   *   (`actor_name`, sem política de UPDATE) e a foto do
   *   visitante até o prazo de 25 dias. A política de
   *   privacidade declara isto.
   */
  async deleteAccount(
    rawToken: string,
    input: DeleteAccountInput,
    clientIp = 'unknown',
  ): Promise<{ deleted: true }> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    const rateLimitKey = `delete-account|${session.userId}|${clientIp}`;
    this.rateLimiter.checkAllowed(
      rateLimitKey,
      'Muitas tentativas de exclusão de conta. Aguarde alguns minutos e tente novamente.',
    );

    try {
      const view =
        await this.authSessionService.validateSessionInDbNeon(rawToken);

      const outcome =
        await this.databaseAccessService.withCredentialLookup(
          async (executor) => {
            const stored = await executor.query<{
              password_hash?: unknown;
              status?: unknown;
              is_global_admin?: unknown;
              email?: unknown;
            }>(
              `-- account:delete-lookup
               SELECT password_hash, status, is_global_admin, email
                 FROM moravoz_core.users
                WHERE id = $1
                FOR UPDATE`,
              [view.userId],
            );
            const row = stored.rows[0];
            const storedHash =
              row && typeof row.password_hash === 'string'
                ? row.password_hash
                : null;
            const passwordOk =
              row?.status === 'active' &&
              (await verifyPassword(input.password, storedHash));
            if (!passwordOk || storedHash === null) {
              return 'invalid_password' as const;
            }
            if (row.is_global_admin === true) {
              return 'owner' as const;
            }

            // Último administrador: imóveis onde ele é o único
            // org_admin ativo bloqueiam a exclusão.
            const lastAdmin = await executor.query<{
              organization_name?: unknown;
            }>(
              `-- account:delete-last-org-admin
               SELECT o.name AS organization_name
                 FROM moravoz_core.organization_memberships m
                 JOIN moravoz_core.organizations o ON o.id = m.tenant_id
                WHERE m.user_id = $1
                  AND m.role = 'org_admin'
                  AND m.status = 'active'
                  AND NOT EXISTS (
                    SELECT 1
                      FROM moravoz_core.organization_memberships other
                     WHERE other.tenant_id = m.tenant_id
                       AND other.role = 'org_admin'
                       AND other.status = 'active'
                       AND other.user_id <> $1
                  )`,
              [view.userId],
            );
            if (lastAdmin.rows.length > 0) {
              return {
                kind: 'last_org_admin' as const,
                organizations: lastAdmin.rows
                  .map((r) => r.organization_name)
                  .filter((n): n is string => typeof n === 'string'),
              };
            }

            await executor.query(
              `-- account:delete-revoke-memberships
               UPDATE moravoz_core.organization_memberships
                  SET status = 'revoked', updated_at = now()
                WHERE user_id = $1
                  AND status <> 'revoked'`,
              [view.userId],
            );
            await executor.query(
              `-- account:revoke-all-refresh-families
               UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(), updated_at = now()
                WHERE user_id = $1
                  AND revoked_at IS NULL`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-push-tokens
               DELETE FROM moravoz_core.push_tokens
                WHERE user_id = $1`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-notifications
               DELETE FROM moravoz_core.mobile_notifications
                WHERE user_id = $1`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-revoke-reset-tokens
               UPDATE moravoz_core.password_reset_tokens
                  SET status = 'revoked', updated_at = now()
                WHERE user_id = $1
                  AND status = 'pending'`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-anonymize-invitations
               UPDATE moravoz_core.user_invitations
                  SET status = CASE WHEN status = 'pending'
                                    THEN 'revoked' ELSE status END,
                      full_name = 'Conta excluída',
                      email = 'deleted+' || id::text || '@deleted.moravoz.local',
                      updated_at = now()
                WHERE user_id = $1`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-revoke-guest-links
               UPDATE moravoz_core.guest_links
                  SET status = 'revoked', updated_at = now()
                WHERE created_by = $1
                  AND status = 'active'`,
              [view.userId],
            );
            await executor.query(
              `-- account:delete-revoke-access-codes
               UPDATE moravoz_core.access_codes
                  SET status = 'revoked', updated_at = now()
                WHERE created_by = $1
                  AND status = 'active'`,
              [view.userId],
            );
            const anonymized = await executor.query(
              `-- account:delete-anonymize-user
               UPDATE moravoz_core.users
                  SET full_name = 'Conta excluída',
                      email = 'deleted+' || id::text || '@deleted.moravoz.local',
                      phone_e164 = NULL,
                      password_hash = NULL,
                      email_verified_at = NULL,
                      last_login_at = NULL,
                      status = 'archived'
                WHERE id = $1
                  AND status = 'active'
                  AND password_hash = $2`,
              [view.userId, storedHash],
            );
            if (anonymized.rowCount !== 1) {
              // Mudou entretanto (ex.: senha trocada noutra sessão):
              // nada desta transação pode ficar gravado.
              throw new Error('account_changed_concurrently');
            }
            return 'deleted' as const;
          },
        );

      if (outcome === 'invalid_password') {
        await this.registerFailure(rateLimitKey);
        throw invalidCurrentPassword();
      }
      if (outcome === 'owner') {
        throw new ConflictException({
          code: OWNER_CANNOT_DELETE_CODE,
          message:
            'A conta proprietária da plataforma não pode ser excluída por aqui.',
        });
      }
      if (typeof outcome === 'object' && outcome.kind === 'last_org_admin') {
        throw new ConflictException({
          code: LAST_ORG_ADMIN_CODE,
          message:
            'Você é o único administrador de ' +
            outcome.organizations.join(', ') +
            '. Convide outro administrador antes de excluir a conta.',
          organizations: outcome.organizations,
        });
      }

      this.rateLimiter.registerSuccess(rateLimitKey);
      return { deleted: true as const };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'account_changed_concurrently'
      ) {
        await this.registerFailure(rateLimitKey);
        throw invalidCurrentPassword();
      }
      throw this.mapError(error, 'exclusão de conta');
    }
  }

  private async registerFailure(rateLimitKey: string): Promise<void> {
    try {
      await this.rateLimiter.registerFailure(rateLimitKey);
    } catch {
      // O atraso do limitador nunca pode transformar o 401 noutro erro.
    }
    this.logger.warn(
      'AuthAccountService',
      'Tentativa de troca de senha com senha atual incorreta',
    );
  }

  /**
   * Erros esperados (401/400/429, sessão inválida) passam como
   * estão; configuração/infraestrutura vira 503 genérico, como no
   * login e no refresh — sem revelar detalhes ao cliente.
   */
  private mapError(error: unknown, operation: string): unknown {
    if (error instanceof HttpException) {
      return error;
    }
    if (error instanceof AuthError && !(error instanceof AuthConfigurationError)) {
      // Sessão inválida/expirada: o filtro responde 401 genérico.
      return error;
    }
    if (error instanceof AuthConfigurationError) {
      return new ServiceUnavailableException(ACCOUNT_UNAVAILABLE_MESSAGE);
    }
    this.logger.warn(
      'AuthAccountService',
      `Falha inesperada na ${operation}`,
    );
    return new ServiceUnavailableException(ACCOUNT_UNAVAILABLE_MESSAGE);
  }
}

function invalidCurrentPassword(): UnauthorizedException {
  return new UnauthorizedException({
    code: INVALID_CURRENT_PASSWORD_CODE,
    message: INVALID_CURRENT_PASSWORD_MESSAGE,
  });
}
