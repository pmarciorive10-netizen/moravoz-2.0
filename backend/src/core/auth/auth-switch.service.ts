import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { TenantId } from '@moravoz/shared-types';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { DatabaseAccessService } from '../database/database-access.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import { AuthConfigurationError, InvalidAuthTokenError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import {
  isMembershipRole,
  type MembershipRole,
} from './auth.types';
import { LoginRateLimiter } from './login-rate-limiter';
import { RefreshTokenService } from './refresh-token.service';

/** Entrada validada de `POST /auth/switch` (ver `validateSwitchInput`). */
export interface SwitchInput {
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  /**
   * Refresh token da sessão atual (opcional): quando válido e do
   * próprio utilizador, a troca RODA esse token — o antigo é
   * revogado (com sucessor) e o novo fica na mesma família, já no
   * imóvel de destino. Sem ele (ou inválido/já rodado), nasce uma
   * família nova e a antiga fica como está.
   */
  readonly refreshToken: string | null;
}

export interface SwitchSuccess {
  readonly token: string;
  readonly refreshToken: string;
  readonly userId: string;
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  readonly expiresInSeconds: number;
}

const MAX_REFRESH_TOKEN_LENGTH = 256;
const GENERIC_SWITCH_FAILURE_MESSAGE = 'Imóvel não encontrado.';

/**
 * Valida o corpo de `POST /auth/switch`. Erros de formato são 400
 * (não revelam nada); vínculo inexistente/inativo/de outra pessoa é
 * sempre o mesmo 404 genérico (ver `AuthSwitchService`).
 * `'global_admin'` não é papel de membership: pedi-lo é 400, como
 * no login.
 */
export function validateSwitchInput(body: unknown): SwitchInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { tenantId, role, refreshToken } = body as Record<string, unknown>;

  if (
    typeof tenantId !== 'string' ||
    !STANDARD_UUID_REGEX.test(tenantId.trim())
  ) {
    throw new BadRequestException(
      'Identificador de imóvel (tenantId) inválido.',
    );
  }
  if (typeof role !== 'string' || !isMembershipRole(role)) {
    throw new BadRequestException('Papel (role) inválido.');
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

  return {
    tenantId: tenantId.trim().toLowerCase(),
    role,
    refreshToken: normalizedRefreshToken,
  };
}

/**
 * Troca de imóvel da sessão (`POST /auth/switch`, seletor de imóvel).
 *
 * O mesmo e-mail pode ser morador da residência e administrador da
 * casa de temporada: a sessão continua a ser de UM tenant/papel de
 * cada vez (nada de token multi-tenant), e esta rota emite uma
 * sessão nova para outro vínculo DO PRÓPRIO utilizador, sem pedir a
 * senha outra vez — quem prova a identidade é o access token atual,
 * revalidado no banco.
 *
 * Regras (falha fechado, sem vazar existência):
 * 1. O token atual tem de ser uma sessão de tenant válida no banco
 *    (assinatura local + vínculo atual ativo: membership +
 *    organização + utilizador `active`, `unit_id` coerente — os
 *    mesmos critérios de `withNeonValidatedSession`). Sessão
 *    inválida/expirada -> 401 genérico (o cliente renova e repete).
 * 2. O vínculo de destino tem de ser do próprio utilizador, com o
 *    papel pedido, `active`, em organização `active`. Vínculo de
 *    outra pessoa, papel que o utilizador não tem nesse imóvel,
 *    vínculo suspenso ou imóvel arquivado -> o MESMO 404 genérico
 *    ("Imóvel não encontrado."), sem distinguir os casos.
 * 3. Proprietário (`global_admin`, sem vínculo): 404 genérico. A
 *    sessão dele é global e nunca entra num tenant (regra de
 *    sempre); ele gere os imóveis pelo painel do dono. Um token de
 *    proprietário cuja conta já não é dona (marca retirada) é 401,
 *    como em `GET /auth/me`.
 * 4. Refresh: o token apresentado (quando válido e do utilizador)
 *    é revogado com sucessor e o novo refresh fica na MESMA família,
 *    já com o `tenant_id` de destino — a sessão antiga morre na
 *    troca e a deteção de reutilização continua a valer para a
 *    família inteira. Sem refresh válido, nasce uma família nova
 *    (a antiga continua válida até logout/expiração do uso — é do
 *    próprio utilizador, não é fuga entre contas).
 *
 * Tudo numa só transação no pool global dedicado
 * (`withCredentialLookup`, o mesmo do login): validar a sessão
 * atual, validar o destino e rodar o refresh são atómicos — um
 * vínculo revogado a meio não deixa sessão emitida para trás. O
 * access token novo só é devolvido depois do COMMIT; se a escrita
 * falhar, nada foi emitido (ao contrário do login, aqui não há
 * "segue sem refresh": a troca ou acontece inteira ou não
 * acontece, e o cliente mantém a sessão anterior).
 *
 * Rate-limit por utilizador (o mesmo limitador do login): só as
 * recusas 404 contam — sondar imóveis de outras pessoas esgota o
 * limite e passa a 429; trocas com sucesso limpam o contador.
 */
@Injectable()
export class AuthSwitchService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authTokenService: AuthTokenService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
    private readonly rateLimiter: LoginRateLimiter,
  ) {}

  async switchProperty(
    rawToken: string,
    input: SwitchInput,
  ): Promise<SwitchSuccess> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    const rateLimitKey = `switch-property|${session.userId}`;
    this.rateLimiter.checkAllowed(
      rateLimitKey,
      'Muitas tentativas de troca de imóvel. Aguarde alguns minutos e tente novamente.',
    );
    const issuedRefresh = this.refreshTokenService.createRefreshToken();

    try {
      const target =
        await this.databaseAccessService.withCredentialLookup(
          async (executor) => {
            // Conta do chamador: tem de existir e estar ativa. Para
            // o proprietário confirma-se também a marca de dono.
            const userResult = await executor.query<{
              status?: unknown;
              is_global_admin?: unknown;
            }>(
              `SELECT status, is_global_admin
                 FROM moravoz_core.users
                WHERE id = $1`,
              [session.userId],
            );
            const userRow = userResult.rows[0];
            if (!userRow || userRow.status !== 'active') {
              throw new InvalidAuthTokenError();
            }
            if (session.role === 'global_admin') {
              if (userRow.is_global_admin !== true) {
                throw new InvalidAuthTokenError();
              }
              // Proprietário: sessão global, sem vínculo — não há
              // imóvel para onde trocar (404 genérico, sem vazar).
              throw new NotFoundException(GENERIC_SWITCH_FAILURE_MESSAGE);
            }

            // Sessão atual revalidada no banco (vínculo ativo +
            // unidade coerente), como em withNeonValidatedSession.
            const currentResult = await executor.query(
              `SELECT m.unit_id
                 FROM moravoz_core.organization_memberships m
                 JOIN moravoz_core.organizations o ON o.id = m.tenant_id
                WHERE m.tenant_id = $1
                  AND m.user_id = $2
                  AND m.role = $3
                  AND m.status = 'active'
                  AND o.status = 'active'
                  AND (m.unit_id = $4 OR ($4::uuid IS NULL AND m.unit_id IS NULL))`,
              [session.tenantId, session.userId, session.role, session.unitId],
            );
            if (!currentResult.rows[0]) {
              throw new InvalidAuthTokenError();
            }

            // Vínculo de destino: só do próprio utilizador, papel
            // pedido, ativo, organização ativa. Qualquer outra
            // coisa é o mesmo 404 genérico.
            const targetResult = await executor.query<{
              unit_id?: unknown;
            }>(
              `SELECT m.unit_id AS unit_id
                 FROM moravoz_core.organization_memberships m
                 JOIN moravoz_core.organizations o ON o.id = m.tenant_id
                WHERE m.tenant_id = $1
                  AND m.user_id = $2
                  AND m.role = $3
                  AND m.status = 'active'
                  AND o.status = 'active'`,
              [input.tenantId, session.userId, input.role],
            );
            const targetRow = targetResult.rows[0];
            if (
              !targetRow ||
              !(
                targetRow.unit_id === null ||
                (typeof targetRow.unit_id === 'string' &&
                  STANDARD_UUID_REGEX.test(targetRow.unit_id))
              )
            ) {
              throw new NotFoundException(GENERIC_SWITCH_FAILURE_MESSAGE);
            }
            const unitId =
              typeof targetRow.unit_id === 'string'
                ? targetRow.unit_id.toLowerCase()
                : null;

            // Refresh: roda o apresentado (se válido e do próprio)
            // na mesma família; senão, família nova.
            let familyId = issuedRefresh.familyId;
            if (input.refreshToken) {
              const presentedHash =
                RefreshTokenService.hashRefreshToken(input.refreshToken);
              const rotated = await executor.query<{
                family_id?: unknown;
              }>(
                `UPDATE moravoz_core.refresh_tokens
                    SET revoked_at = now(),
                        replaced_by_token_hash = $3,
                        last_used_at = now(),
                        updated_at = now()
                  WHERE token_hash = $1
                    AND user_id = $2
                    AND revoked_at IS NULL
                  RETURNING family_id`,
                [presentedHash, session.userId, issuedRefresh.tokenHash],
              );
              const familyRow = rotated.rows[0];
              if (familyRow && typeof familyRow.family_id === 'string') {
                familyId = familyRow.family_id;
              }
            }
            await executor.query(
              `INSERT INTO moravoz_core.refresh_tokens
                 (tenant_id, user_id, token_hash, family_id)
               VALUES ($1, $2, $3, $4)`,
              [input.tenantId, session.userId, issuedRefresh.tokenHash, familyId],
            );

            return { unitId };
          },
        );

      let token: string;
      try {
        token = this.authTokenService.signAuthToken({
          userId: session.userId,
          tenantId: input.tenantId,
          role: input.role,
          unitId: target.unitId,
        });
      } catch (error) {
        if (error instanceof AuthConfigurationError) {
          throw new ServiceUnavailableException(
            'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
          );
        }
        throw error;
      }

      this.rateLimiter.registerSuccess(rateLimitKey);
      return {
        token,
        refreshToken: issuedRefresh.token,
        userId: session.userId,
        tenantId: input.tenantId,
        role: input.role,
        unitId: target.unitId,
        expiresInSeconds: this.configService.authJwt.ttlSeconds,
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        // Recusa genérica conta para o rate-limit (sondagem de
        // imóveis alheios); o atraso do limitador nunca muda o 404.
        try {
          await this.rateLimiter.registerFailure(rateLimitKey);
        } catch {
          // Segue o 404.
        }
        throw error;
      }
      if (
        error instanceof InvalidAuthTokenError ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (error instanceof AuthConfigurationError) {
        throw new ServiceUnavailableException(
          'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      this.logger.warn(
        'AuthSwitchService',
        'Falha inesperada na troca de imóvel',
      );
      throw new ServiceUnavailableException(
        'Autenticação temporariamente indisponível. Tente novamente mais tarde.',
      );
    }
  }
}
