import {
  BadRequestException,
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
