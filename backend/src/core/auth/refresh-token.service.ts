import {
  BadRequestException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { TenantId } from '@moravoz/shared-types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { AppConfigService } from '../../config/config.service';
import { DatabaseAccessService } from '../database/database-access.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import { AuthConfigurationError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import { LoginRateLimiter } from './login-rate-limiter';
import {
  GLOBAL_ADMIN_ROLE,
  isMembershipRole,
  type AuthRole,
  type MembershipRole,
} from './auth.types';

/**
 * Refresh token emitido (valor em claro + hash + família).
 *
 * O valor em claro (`token`) só existe em memória e só é devolvido
 * UMA vez ao cliente (no login ou no refresh). Na base fica SÓ o
 * `tokenHash` (SHA-256 hexadecimal) — quem ler a tabela não consegue
 * usar nenhum token.
 */
export interface RefreshTokenIssued {
  readonly token: string;
  readonly tokenHash: string;
  readonly familyId: string;
}

export interface RefreshSuccess {
  readonly token: string;
  readonly refreshToken: string;
  readonly userId: string;
  /** `null` só para o proprietário (sem vínculo, âmbito global). */
  readonly tenantId: TenantId | null;
  readonly role: AuthRole;
  readonly unitId: string | null;
  readonly expiresInSeconds: number;
}

const GENERIC_REFRESH_FAILURE_MESSAGE = 'Sessão expirada. Faça login novamente.';
const REFRESH_TOKEN_BYTE_LENGTH = 32;
const MAX_REFRESH_TOKEN_LENGTH = 256;

/**
 * Valida o corpo de `POST /auth/refresh`. Erros de formato são 400
 * (não revelam se o token existe); token inválido/expirado/revogado
 * é sempre 401 com a mesma mensagem genérica.
 */
export function validateRefreshInput(body: unknown): { refreshToken: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { refreshToken } = body as Record<string, unknown>;
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    throw new BadRequestException('Token de atualização é obrigatório.');
  }
  if (refreshToken.length > MAX_REFRESH_TOKEN_LENGTH) {
    throw new BadRequestException('Token de atualização inválido.');
  }
  return { refreshToken };
}

/** Valida o corpo opcional de `POST /auth/logout` (`{refreshToken?}`). */
export function validateLogoutInput(body: unknown): { refreshToken: string | null } {
  if (body === undefined || body === null || body === '') {
    return { refreshToken: null };
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { refreshToken } = body as Record<string, unknown>;
  if (refreshToken === undefined || refreshToken === null) {
    return { refreshToken: null };
  }
  if (
    typeof refreshToken !== 'string' ||
    refreshToken.length === 0 ||
    refreshToken.length > MAX_REFRESH_TOKEN_LENGTH
  ) {
    throw new BadRequestException('Token de atualização inválido.');
  }
  return { refreshToken };
}

interface RefreshTokenRow {
  readonly id: unknown;
  readonly user_id: unknown;
  readonly tenant_id: unknown;
  readonly family_id: unknown;
  readonly revoked_at: unknown;
  readonly replaced_by_token_hash: unknown;
}

interface MembershipRow {
  readonly role: unknown;
  readonly unit_id: unknown;
}

interface OwnerRow {
  readonly is_global_admin: unknown;
}

/**
 * Refresh token opaco e rotativo (sessão longa).
 *
 * Decisão do Marcio (04/12/2026): o morador faz login UMA vez e só
 * sai quando ele quiser (tocar em Sair). Por isso o refresh token
 * NÃO tem expiração por tempo — a tabela `moravoz_core.refresh_tokens`
 * nem sequer tem `expires_at`. Uma sessão só termina por:
 *   1. logout (revoga a família da sessão, ou todas as famílias do
 *      utilizador/condomínio quando o logout não indica token);
 *   2. reutilização de um token já rodado — sinal de roubo: revoga-se
 *      a FAMÍLIA inteira (o token novo, entretanto emitido, morre
 *      também; o utilizador legítimo tem de fazer login de novo);
 *   3. suspensão do usuário, do vínculo ou da organização — verificada
 *      a cada refresh; o token é revogado e o refresh responde 401.
 *
 * O access token (JWT Ed25519, 15 min) continua a expirar e continua
 * a NÃO ser revogável antes do `exp` — o logout revoga o refresh
 * token, e o access token que ainda estiver por aí morre sozinho ao
 * fim de 15 minutos.
 *
 * Ordem das operações no refresh (qualquer falha responde 401 com a
 * MESMA mensagem genérica — sem revelar se o token existe, se foi
 * revogado ou se o vínculo foi suspenso):
 *   1. Rate-limit por IP (`LoginRateLimiter`); esgotado -> 429.
 *   2. Procura do hash do token apresentado. Ausente -> 401.
 *   3. Token revogado: com sucessor (`replaced_by_token_hash`) é
 *      reutilização -> revoga a família toda + 401; sem sucessor
 *      (logout) -> só 401.
 *   4. Vínculo ativo (usuário + membership + organização `active`)
 *      para o condomínio do token; sem ele, revoga-se o token e é 401.
 *      Sessão do proprietário (`tenant_id` NULL): verifica-se só a
 *      conta — `active` e `is_global_admin = TRUE` — e o novo access
 *      token volta a ser de proprietário (sem tenant).
 *   5. Assina-se o novo access token com as claims ATUAIS do vínculo
 *      (papel/unidade de hoje, não as do login).
 *   6. Rotação atómica: o token apresentado é revogado (com o hash
 *      do sucessor) e o novo token é inserido na mesma família, na
 *      mesma transação. Se a rotação falhar porque o token já foi
 *      rodado entretanto (refresh concorrente), é 401.
 *
 * Os clientes TÊM de fazer o refresh em single-flight (uma só
 * tentativa de cada vez por sessão): dois refreshes concorrentes com
 * o mesmo token fariam o segundo cair na deteção de reutilização e
 * revogar a família. `apps/mobile` e `apps/web` já o fazem.
 */
@Injectable()
export class RefreshTokenService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authTokenService: AuthTokenService,
    private readonly rateLimiter: LoginRateLimiter,
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Gera um refresh token novo (valor em claro + hash + família). */
  createRefreshToken(): RefreshTokenIssued {
    const token = randomBytes(REFRESH_TOKEN_BYTE_LENGTH).toString('base64url');
    return {
      token,
      tokenHash: hashRefreshToken(token),
      familyId: randomUUID(),
    };
  }

  /** Hash SHA-256 hexadecimal de um refresh token (o que fica na base). */
  static hashRefreshToken(token: string): string {
    return hashRefreshToken(token);
  }

  /**
   * Guarda um refresh token emitido (login). Falha de escrita não
   * invalida o login: o chamador regista e devolve o login sem
   * refresh token (o cliente fica só com o access token de 15 min,
   * como antes deste recurso).
   */
  async storeRefreshToken(
    userId: string,
    tenantId: TenantId | null,
    issued: RefreshTokenIssued,
  ): Promise<void> {
    await this.databaseAccessService.withRefreshTokenOperation(
      async (executor) => {
        await executor.query(
          `INSERT INTO moravoz_core.refresh_tokens
             (tenant_id, user_id, token_hash, family_id)
           VALUES ($1, $2, $3, $4)`,
          [tenantId, userId, issued.tokenHash, issued.familyId],
        );
      },
    );
  }

  async refresh(
    presentedToken: string,
    clientKey = 'unknown',
  ): Promise<RefreshSuccess> {
    const rateLimitKey = `refresh-token|${clientKey}`;
    // O limitador lança 429 com mensagem genérica quando esgotado.
    this.rateLimiter.checkAllowed(rateLimitKey);

    try {
      const tokenHash = hashRefreshToken(presentedToken);

      // 2-4. Leitura do token + vínculo (sem escritas ainda).
      const lookup =
        await this.databaseAccessService.withRefreshTokenOperation(
          async (executor) => {
            const found = await executor.query<RefreshTokenRow>(
              `SELECT id, user_id, tenant_id, family_id, revoked_at,
                      replaced_by_token_hash
                 FROM moravoz_core.refresh_tokens
                WHERE token_hash = $1`,
              [tokenHash],
            );
            const row = found.rows[0];
            if (!row) {
              return { status: 'not_found' as const };
            }
            if (typeof row.revoked_at === 'string' && row.revoked_at) {
              // Token já revogado: com sucessor é reutilização (roubo).
              return {
                status: 'revoked' as const,
                reused:
                  typeof row.replaced_by_token_hash === 'string' &&
                  row.replaced_by_token_hash.length > 0,
                familyId:
                  typeof row.family_id === 'string' ? row.family_id : null,
                userId: typeof row.user_id === 'string' ? row.user_id : null,
                tenantId:
                  typeof row.tenant_id === 'string' ? row.tenant_id : null,
              };
            }
            if (
              typeof row.user_id !== 'string' ||
              (typeof row.tenant_id !== 'string' && row.tenant_id !== null) ||
              typeof row.family_id !== 'string'
            ) {
              return { status: 'not_found' as const };
            }
            if (row.tenant_id === null) {
              // Sessão do proprietário (migration 0009): sem tenant —
              // o refresh só vale enquanto a conta estiver `active` e
              // continuar marcada como dona. Sem vínculo a verificar.
              const owner = await executor.query<OwnerRow>(
                `SELECT u.is_global_admin AS is_global_admin
                   FROM moravoz_core.users u
                  WHERE u.id = $1
                    AND u.status = 'active'`,
                [row.user_id],
              );
              if (owner.rows[0]?.is_global_admin !== true) {
                return {
                  status: 'no_membership' as const,
                  tokenId: typeof row.id === 'string' ? row.id : null,
                };
              }
              return {
                status: 'ok' as const,
                tokenId: typeof row.id === 'string' ? row.id : null,
                userId: row.user_id,
                tenantId: null,
                familyId: row.family_id,
                role: GLOBAL_ADMIN_ROLE,
                unitId: null,
              };
            }
            const membership = await executor.query<MembershipRow>(
              `SELECT m.role AS role, m.unit_id AS unit_id
                 FROM moravoz_core.organization_memberships m
                 JOIN moravoz_core.organizations o ON o.id = m.tenant_id
                 JOIN moravoz_core.users u ON u.id = m.user_id
                WHERE m.tenant_id = $1
                  AND m.user_id = $2
                  AND m.status = 'active'
                  AND o.status = 'active'
                  AND u.status = 'active'`,
              [row.tenant_id, row.user_id],
            );
            const membershipRow = membership.rows[0];
            if (
              !membershipRow ||
              !isMembershipRole(membershipRow.role) ||
              !(
                membershipRow.unit_id === null ||
                (typeof membershipRow.unit_id === 'string' &&
                  STANDARD_UUID_REGEX.test(membershipRow.unit_id))
              )
            ) {
              return {
                status: 'no_membership' as const,
                tokenId: typeof row.id === 'string' ? row.id : null,
              };
            }
            return {
              status: 'ok' as const,
              tokenId: typeof row.id === 'string' ? row.id : null,
              userId: row.user_id,
              tenantId: row.tenant_id,
              familyId: row.family_id,
              role: membershipRow.role,
              unitId:
                typeof membershipRow.unit_id === 'string'
                  ? membershipRow.unit_id.toLowerCase()
                  : null,
            };
          },
        );

      if (lookup.status === 'not_found') {
        await this.registerFailure(rateLimitKey);
        throw new UnauthorizedException(GENERIC_REFRESH_FAILURE_MESSAGE);
      }
      if (lookup.status === 'revoked') {
        if (lookup.reused && lookup.familyId) {
          // Reutilização de token rodado: revoga a família toda.
          await this.revokeFamily(lookup.familyId);
          this.logger.warn(
            'RefreshTokenService',
            'Reutilização de refresh token rodado: família revogada',
          );
        }
        await this.registerFailure(rateLimitKey);
        throw new UnauthorizedException(GENERIC_REFRESH_FAILURE_MESSAGE);
      }
      if (lookup.status === 'no_membership') {
        // Vínculo suspenso: revoga o token para não voltar a ser usado.
        if (lookup.tokenId) {
          await this.revokeTokenById(lookup.tokenId);
        }
        await this.registerFailure(rateLimitKey);
        throw new UnauthorizedException(GENERIC_REFRESH_FAILURE_MESSAGE);
      }

      // 5. Assina o novo access token com as claims atuais do vínculo
      // (antes de escrever: se a assinatura falhar, nada foi rodado).
      // Sessão do dono: novo token de proprietário (sem tenant).
      let accessToken: string;
      try {
        accessToken =
          lookup.tenantId === null
            ? this.authTokenService.signAuthToken({
                userId: lookup.userId,
                tenantId: null,
                role: GLOBAL_ADMIN_ROLE,
              })
            : this.authTokenService.signAuthToken({
                userId: lookup.userId,
                tenantId: lookup.tenantId,
                role: lookup.role as MembershipRole,
                unitId: lookup.unitId,
              });
      } catch (error) {
        if (error instanceof AuthConfigurationError) {
          throw new ServiceUnavailableException(
            'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
          );
        }
        throw error;
      }

      // 6. Rotação atómica: revoga o apresentado (com sucessor) e
      // insere o novo token na mesma família.
      const next = this.createRefreshToken();
      const rotated =
        await this.databaseAccessService.withRefreshTokenOperation(
          async (executor) => {
            const revoked = await executor.query(
              `UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(),
                      replaced_by_token_hash = $2,
                      last_used_at = now(),
                      updated_at = now()
                WHERE id = $1 AND revoked_at IS NULL`,
              [lookup.tokenId, next.tokenHash],
            );
            if (revoked.rowCount !== 1) {
              return false;
            }
            await executor.query(
              `INSERT INTO moravoz_core.refresh_tokens
                 (tenant_id, user_id, token_hash, family_id)
               VALUES ($1, $2, $3, $4)`,
              [lookup.tenantId, lookup.userId, next.tokenHash, lookup.familyId],
            );
            return true;
          },
        );
      if (!rotated) {
        // O token foi rodado/revogado entre a leitura e a rotação.
        await this.registerFailure(rateLimitKey);
        throw new UnauthorizedException(GENERIC_REFRESH_FAILURE_MESSAGE);
      }

      this.rateLimiter.registerSuccess(rateLimitKey);
      return {
        token: accessToken,
        refreshToken: next.token,
        userId: lookup.userId,
        tenantId: lookup.tenantId,
        role: lookup.role,
        unitId: lookup.unitId,
        expiresInSeconds: this.configService.authJwt.ttlSeconds,
      };
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (error instanceof AuthConfigurationError) {
        throw new ServiceUnavailableException(
          'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      // HttpException do rate-limit (429) passa direto; o resto é infra.
      if (error instanceof BadRequestException || error instanceof HttpException) {
        throw error;
      }
      this.logger.warn('RefreshTokenService', 'Falha inesperada no refresh de token');
      throw new ServiceUnavailableException(
        'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
      );
    }
  }

  /**
   * Logout de UMA sessão: revoga o refresh token apresentado, se
   * pertencer ao utilizador/condomínio da sessão. Token inexistente
   * ou de outro utilizador responde na mesma `false` (sem revelar).
   */
  async revokeRefreshToken(
    presentedToken: string,
    userId: string,
    tenantId: TenantId | null,
  ): Promise<boolean> {
    try {
      const tokenHash = hashRefreshToken(presentedToken);
      const revoked =
        await this.databaseAccessService.withRefreshTokenOperation(
          async (executor) => {
            const result = await executor.query(
              `UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(), updated_at = now()
                WHERE token_hash = $1
                  AND user_id = $2
                  AND (tenant_id = $3 OR ($3::uuid IS NULL AND tenant_id IS NULL))
                  AND revoked_at IS NULL`,
              [tokenHash, userId, tenantId],
            );
            return result.rowCount === 1;
          },
        );
      return revoked;
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        throw new ServiceUnavailableException(
          'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      this.logger.warn('RefreshTokenService', 'Falha inesperada na revogação de token');
      throw new ServiceUnavailableException(
        'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
      );
    }
  }

  /**
   * Logout de TODAS as sessões do utilizador neste condomínio
   * (todos os aparelhos): revoga todos os tokens ativos. Devolve
   * quantos foram revogados.
   */
  async revokeAllForUser(userId: string, tenantId: TenantId | null): Promise<number> {
    try {
      const revoked =
        await this.databaseAccessService.withRefreshTokenOperation(
          async (executor) => {
            const result = await executor.query(
              `UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(), updated_at = now()
                WHERE user_id = $1
                  AND (tenant_id = $2 OR ($2::uuid IS NULL AND tenant_id IS NULL))
                  AND revoked_at IS NULL`,
              [userId, tenantId],
            );
            return result.rowCount ?? 0;
          },
        );
      return revoked;
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        throw new ServiceUnavailableException(
          'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      this.logger.warn(
        'RefreshTokenService',
        'Falha inesperada na revogação de todos os tokens',
      );
      throw new ServiceUnavailableException(
        'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
      );
    }
  }

  private async revokeFamily(familyId: string): Promise<void> {
    try {
      await this.databaseAccessService.withRefreshTokenOperation(
        async (executor) => {
          await executor.query(
            `UPDATE moravoz_core.refresh_tokens
                SET revoked_at = now(), updated_at = now()
              WHERE family_id = $1 AND revoked_at IS NULL`,
            [familyId],
          );
        },
      );
    } catch {
      // A revogação da família é defesa em profundidade: se falhar,
      // o 401 já vai sair na mesma e o token apresentado continua
      // revogado (foi rodado) — regista-se e segue-se.
      this.logger.warn(
        'RefreshTokenService',
        'Falha ao revogar família de refresh token após reutilização',
      );
    }
  }

  private async revokeTokenById(tokenId: string): Promise<void> {
    try {
      await this.databaseAccessService.withRefreshTokenOperation(
        async (executor) => {
          await executor.query(
            `UPDATE moravoz_core.refresh_tokens
                SET revoked_at = now(), updated_at = now()
              WHERE id = $1 AND revoked_at IS NULL`,
            [tokenId],
          );
        },
      );
    } catch {
      this.logger.warn(
        'RefreshTokenService',
        'Falha ao revogar refresh token sem vínculo ativo',
      );
    }
  }

  private async registerFailure(rateLimitKey: string): Promise<void> {
    try {
      await this.rateLimiter.registerFailure(rateLimitKey);
    } catch {
      // O atraso do limitador nunca pode transformar o 401 noutro erro.
    }
    this.logger.warn('RefreshTokenService', 'Tentativa de refresh falhou');
  }
}

function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
