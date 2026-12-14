import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { TenantId } from '@moravoz/shared-types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { DatabaseAccessService } from '../database/database-access.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import { AppConfigService } from '../../config/config.service';
import { AuthConfigurationError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import { LoginRateLimiter } from './login-rate-limiter';
import { RefreshTokenService } from './refresh-token.service';
import { verifyPassword } from './password-hash';
import {
  GLOBAL_ADMIN_ROLE,
  isMembershipRole,
  type AuthRole,
  type MembershipRole,
} from './auth.types';

/** Entrada validada de `POST /auth/login` (ver `validateLoginInput`). */
export interface LoginInput {
  readonly email: string;
  readonly password: string;
  readonly tenantId: TenantId | null;
  /**
   * Papel pedido (opcional): o mesmo e-mail pode ser morador no app e
   * administrador na página web. Sem ele, vale a regra antiga (vínculo
   * mais antigo do tenant; vários vínculos sem `tenantId` -> 409).
   * `'global_admin'` não é um papel de membership: pedi-lo é 400.
   */
  readonly role: MembershipRole | null;
}

export interface LoginMembershipChoice {
  readonly tenantId: TenantId;
  readonly role: MembershipRole;
  readonly unitId: string | null;
  /**
   * Nome do imóvel (`organizations.name`) para o cliente mostrar na
   * escolha de tenant em vez do UUID; `null` se ausente/não-texto.
   */
  readonly organizationName: string | null;
  /**
   * Tipo do imóvel (`organizations.organization_type`) para o
   * seletor mostrar "Residência"/"Casa de temporada"/"Condomínio";
   * `null` sem tipo reconhecido.
   */
  readonly organizationType: 'condominium' | 'residence' | 'seasonal_house' | null;
  /** Código da unidade (`units.code`); `null` sem unidade. */
  readonly unitCode: string | null;
  /** Bloco da unidade (`units.block_label`); `null` sem bloco/unidade. */
  readonly unitBlockLabel: string | null;
}

export interface LoginSuccess {
  readonly token: string;
  /** Refresh token opaco (ausente quando o registo na base falhou — ver abaixo). */
  readonly refreshToken?: string;
  readonly userId: string;
  /** `null` só para o proprietário (sem vínculo, âmbito global). */
  readonly tenantId: TenantId | null;
  readonly role: AuthRole;
  readonly unitId: string | null;
  readonly expiresInSeconds: number;
}

export interface LoginTenantSelection {
  readonly requiresTenantSelection: true;
  readonly memberships: readonly LoginMembershipChoice[];
}

export type LoginResult = LoginSuccess | LoginTenantSelection;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PASSWORD_LENGTH = 256;

const GENERIC_LOGIN_FAILURE_MESSAGE = 'Credenciais inválidas.';

/**
 * Valida o corpo de `POST /auth/login`. Erros de formato são 400 (não
 * revelam se o usuário existe); falhas de credencial/vínculo são sempre
 * 401 com a mesma mensagem genérica (ver `AuthLoginService`).
 */
export function validateLoginInput(body: unknown): LoginInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Corpo da requisição inválido.');
  }
  const { email, password, tenantId, role } = body as Record<string, unknown>;

  if (typeof email !== 'string') {
    throw new BadRequestException('E-mail é obrigatório.');
  }
  const normalizedEmail = email.trim().toLowerCase();
  if (
    normalizedEmail.length < 5 ||
    normalizedEmail.length > 254 ||
    !EMAIL_REGEX.test(normalizedEmail)
  ) {
    throw new BadRequestException('E-mail inválido.');
  }

  if (typeof password !== 'string' || password.length === 0) {
    throw new BadRequestException('Senha é obrigatória.');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestException('Senha inválida.');
  }

  let normalizedTenantId: TenantId | null = null;
  if (tenantId !== undefined && tenantId !== null) {
    if (typeof tenantId !== 'string' || !STANDARD_UUID_REGEX.test(tenantId.trim())) {
      throw new BadRequestException('Identificador de imóvel (tenantId) inválido.');
    }
    normalizedTenantId = tenantId.trim().toLowerCase();
  }

  // Papel pedido (opcional): tem de ser um papel de membership válido.
  // `'global_admin'` não vale aqui — o dono entra sem vínculo, pelo
  // `is_global_admin`, e qualquer `tenantId`/`role` no corpo é ignorado.
  let normalizedRole: MembershipRole | null = null;
  if (role !== undefined && role !== null) {
    if (typeof role !== 'string' || !isMembershipRole(role)) {
      throw new BadRequestException('Papel (role) inválido.');
    }
    normalizedRole = role;
  }

  return { email: normalizedEmail, password, tenantId: normalizedTenantId, role: normalizedRole };
}

/**
 * Resultado da verificação de credenciais, distinguindo o que conta
 * para o rate-limit do que não conta:
 * - `credential_failure`: e-mail inexistente, senha errada ou conta
 *   suspensa (mesmo com a senha certa — mais seguro contar) -> conta;
 * - `no_access`: senha CERTA e conta ativa, mas sem nenhum vínculo
 *   ativo -> 401 genérico SEM contar (não é tentativa de adivinhar
 *   senha; contar bloquearia quem só está sem acesso);
 * - `ok`: senha certa com vínculo(s) (ou proprietário).
 * Para o cliente, as duas falhas são o mesmo 401 genérico.
 */
type CredentialVerification =
  | { readonly kind: 'ok'; readonly lookup: CredentialLookup }
  | { readonly kind: 'credential_failure' }
  | { readonly kind: 'no_access' };

interface CredentialLookup {
  readonly userId: string;
  /** TRUE só para o proprietário (`users.is_global_admin`). */
  readonly isGlobalAdmin: boolean;
  readonly memberships: readonly LoginMembershipChoice[];
}

interface UserRow {
  readonly id: unknown;
  readonly password_hash: unknown;
  readonly status: unknown;
  readonly is_global_admin: unknown;
}

interface MembershipRow {
  readonly tenant_id: unknown;
  readonly role: unknown;
  readonly unit_id: unknown;
  readonly organization_name: unknown;
  readonly organization_type: unknown;
  readonly unit_code: unknown;
  readonly unit_block_label: unknown;
}

/**
 * Login por e-mail e senha (Etapa 4.3).
 *
 * Ordem das operações (qualquer falha de credencial/vínculo responde
 * 401 com a MESMA mensagem genérica — sem revelar se o e-mail existe,
 * se a senha estava errada ou se o vínculo está inativo):
 *
 * 1. Rate-limit por e-mail+IP (`LoginRateLimiter`); esgotado -> 429
 *    com `retryAfterSeconds`. Só contam falhas de credencial
 *    (e-mail inexistente, senha errada, conta suspensa), e a mesma
 *    senha errada repetida em sucessão rápida — a cadeia de papéis
 *    do app num só toque — conta uma vez (impressão SHA-256 da
 *    senha, nunca a senha). Senha certa sem o papel/tenant pedido,
 *    ou sem nenhum vínculo ativo, é o mesmo 401 genérico mas NÃO
 *    conta: não é tentativa de adivinhar a senha.
 * 2. Consulta de credencial em `DatabaseAccessService.withCredentialLookup`
 *    (pool dedicado `moravoz_global_admin` — ver o comentário nesse
 *    método: o pool comum não consegue ler `users` sem tenant ativo por
 *    causa do RLS). A consulta é parametrizada por e-mail; a senha é
 *    verificada em Node (`verifyPassword`, scrypt), nunca em SQL.
 * 3. O usuário tem de estar `active` e ter pelo menos um vínculo ativo
 *    (membership `active` + organização `active`) — EXCETO o
 *    proprietário (`users.is_global_admin = TRUE`), que entra SEM
 *    vínculo: o token emitido tem `role: 'global_admin'`, sem
 *    `tenant_id` nem `unit_id`, e o refresh token fica guardado com
 *    `tenant_id` NULL. Um `tenantId` no corpo é ignorado no login do
 *    dono (ele não pertence a nenhum condomínio). A precedência é do
 *    dono: uma conta marcada como proprietária entra sempre como
 *    proprietária, mesmo que venha a ter vínculos.
 * 4. Seleção do vínculo (só para utilizadores com vínculo): `tenantId`
 *    e `role` no corpo filtram os vínculos ativos do usuário — o
 *    `tenantId` tem de ser um vínculo ativo; o `role`, quando pedido,
 *    tem de ser um papel que o usuário tenha nesse vínculo (um e-mail
 *    pode ser morador no app e administrador na página: o app pede
 *    `resident`, a página pede `org_admin`/`syndic`). Sem `tenantId`,
 *    1 vínculo (após o filtro de papel, se houver) -> usado; vários
 *    vínculos -> 409 com a lista de vínculos (`{tenantId, role,
 *    unitId, organizationName, organizationType, unitCode,
 *    unitBlockLabel}`, sem token)
 *    para o cliente escolher pelo nome do imóvel/unidade; 0 vínculos
 *    -> 401 genérico. Sem `role` pedido, vale a regra antiga: o
 *    vínculo mais antigo do
 *    tenant (a consulta ordena por `created_at`).
 * 5. Só depois da verificação, o token é assinado (`AuthTokenService`,
 *    TTL 900 s), emite-se um refresh token opaco (`RefreshTokenService`,
 *    sem expiração por tempo — a sessão só termina no logout, na
 *    reutilização ou na suspensão) e `users.last_login_at` é atualizado
 *    numa operação separada (o token não depende dessa escrita: se ela
 *    falhar, o login já emitido continua válido — sem refresh token —
 *    e a validação no primeiro uso volta a confirmar o vínculo no
 *    banco).
 *
 * O token emitido aqui é depois validado no banco em cada uso
 * (`withAuthenticatedTenantTransaction`): um vínculo revogado entre o
 * login e o primeiro uso continua a ser bloqueado.
 */
@Injectable()
export class AuthLoginService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authTokenService: AuthTokenService,
    private readonly rateLimiter: LoginRateLimiter,
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
    private readonly refreshTokenService: RefreshTokenService,
  ) {}

  async login(input: LoginInput, clientKey = 'unknown'): Promise<LoginResult> {
    // Normaliza aqui também (defesa em profundidade): o serviço nunca
    // confia que o chamador já normalizou o e-mail.
    const normalizedInput: LoginInput = {
      ...input,
      email: input.email.trim().toLowerCase(),
    };
    const rateLimitKey = `${normalizedInput.email}|${clientKey}`;
    this.rateLimiter.checkAllowed(rateLimitKey);

    try {
      const verification = await this.verifyCredentials(normalizedInput);
      if (verification.kind === 'credential_failure') {
        await this.registerFailure(rateLimitKey, normalizedInput.password);
        throw new UnauthorizedException(GENERIC_LOGIN_FAILURE_MESSAGE);
      }
      if (verification.kind === 'no_access') {
        // Senha certa, conta ativa, nenhum vínculo ativo: mesmo 401
        // genérico, mas sem contar para o rate-limit.
        this.logger.warn('AuthLoginService', 'Tentativa de login falhou');
        throw new UnauthorizedException(GENERIC_LOGIN_FAILURE_MESSAGE);
      }
      const lookup = verification.lookup;

      if (lookup.isGlobalAdmin) {
        // Proprietário: sem vínculo, sem seleção de tenant.
        return this.issueSession(
          lookup.userId,
          null,
          GLOBAL_ADMIN_ROLE,
          null,
          rateLimitKey,
        );
      }

      const chosen = this.selectMembership(lookup, input.tenantId, input.role);
      if (chosen === 'NOT_FOUND') {
        // tenantId/papel pedido não é um vínculo ativo do usuário. A
        // senha estava certa, por isso NÃO conta para o rate-limit
        // (a cadeia de papéis do app passa por aqui a cada papel que
        // o usuário não tem); o 401 continua o mesmo genérico.
        this.logger.warn('AuthLoginService', 'Tentativa de login falhou');
        throw new UnauthorizedException(GENERIC_LOGIN_FAILURE_MESSAGE);
      }
      if (!chosen) {
        // Vários vínculos ativos e nenhum tenantId pedido: o cliente
        // escolhe (a senha já foi verificada — isto não é falha). Com
        // papel pedido, a lista vem já filtrada por esse papel.
        this.rateLimiter.registerSuccess(rateLimitKey);
        const selectionList = input.role
          ? lookup.memberships.filter((m) => m.role === input.role)
          : lookup.memberships;
        return {
          requiresTenantSelection: true,
          memberships: selectionList,
        };
      }

      return this.issueSession(
        lookup.userId,
        chosen.tenantId,
        chosen.role,
        chosen.unitId,
        rateLimitKey,
      );
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (error instanceof AuthConfigurationError) {
        // Login indisponível por configuração (ex.: sem pool global
        // dedicado): 503, não 401 — as credenciais nem foram avaliadas.
        throw new ServiceUnavailableException(
          'Login temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      // Qualquer outro erro aqui é de infraestrutura (ex.: base de dados
      // inacessível): 503, sem contar para o rate-limit e sem revelar
      // detalhes ao cliente.
      this.logger.warn('AuthLoginService', 'Falha inesperada na verificação de login');
      throw new ServiceUnavailableException(
        'Login temporariamente indisponível. Tente novamente mais tarde.',
      );
    }
  }

  /**
   * Emite o access token + refresh token de uma sessão já verificada.
   * Duas sobrecargas, sem meio-termo: vínculo de tenant (tenantId UUID
   * + papel de membership) ou proprietário (tenantId `null` +
   * `'global_admin'`). O refresh token do dono fica guardado com
   * `tenant_id` NULL (migration 0009).
   *
   * `last_login_at` + registo do refresh token: escrita separada, após
   * a emissão (ver doc da classe). Uma falha aqui não invalida o login:
   * regista-se e segue-se — mas sem refresh token guardado, o cliente
   * fica só com o access token de 15 min (como antes deste recurso) e
   * volta ao login quando ele expirar.
   */
  private async issueSession(
    userId: string,
    tenantId: TenantId,
    role: MembershipRole,
    unitId: string | null,
    rateLimitKey: string,
  ): Promise<LoginSuccess>;
  private async issueSession(
    userId: string,
    tenantId: null,
    role: typeof GLOBAL_ADMIN_ROLE,
    unitId: null,
    rateLimitKey: string,
  ): Promise<LoginSuccess>;
  private async issueSession(
    userId: string,
    tenantId: TenantId | null,
    role: AuthRole,
    unitId: string | null,
    rateLimitKey: string,
  ): Promise<LoginSuccess> {
    let token: string;
    try {
      token =
        tenantId === null
          ? this.authTokenService.signAuthToken({
              userId,
              tenantId: null,
              role: GLOBAL_ADMIN_ROLE,
            })
          : this.authTokenService.signAuthToken({
              userId,
              tenantId,
              role: role as MembershipRole,
              unitId,
            });
    } catch (error) {
      if (error instanceof AuthConfigurationError) {
        throw new ServiceUnavailableException(
          'Login temporariamente indisponível. Tente novamente mais tarde.',
        );
      }
      throw error;
    }

    const issuedRefresh = this.refreshTokenService.createRefreshToken();
    let refreshStored = false;
    try {
      await this.databaseAccessService.withCredentialLookup(
        async (executor) => {
          await executor.query(
            'UPDATE moravoz_core.users SET last_login_at = now() WHERE id = $1',
            [userId],
          );
          await executor.query(
            `INSERT INTO moravoz_core.refresh_tokens
               (tenant_id, user_id, token_hash, family_id)
             VALUES ($1, $2, $3, $4)`,
            [tenantId, userId, issuedRefresh.tokenHash, issuedRefresh.familyId],
          );
          refreshStored = true;
        },
      );
    } catch {
      this.logger.warn(
        'AuthLoginService',
        'Falha ao atualizar last_login_at / registrar o refresh token após login com sucesso',
      );
    }

    this.rateLimiter.registerSuccess(rateLimitKey);
    return {
      token,
      ...(refreshStored ? { refreshToken: issuedRefresh.token } : {}),
      userId,
      tenantId,
      role,
      unitId,
      expiresInSeconds: this.configService.authJwt.ttlSeconds,
    };
  }

  /**
   * Verifica e-mail/senha/vínculos. Distingue falha de credencial
   * (conta para o rate-limit) de senha certa sem acesso (não conta)
   * — ver `CredentialVerification`. O chamador responde sempre com
   * o mesmo 401 genérico nas duas.
   */
  private async verifyCredentials(
    input: LoginInput,
  ): Promise<CredentialVerification> {
    return this.databaseAccessService.withCredentialLookup(async (executor) => {
      const userResult = await executor.query<UserRow>(
        'SELECT id, email, password_hash, status, is_global_admin FROM moravoz_core.users WHERE email = $1',
        [input.email],
      );
      const userRow = userResult.rows[0];
      if (!userRow || typeof userRow.id !== 'string') {
        // Conta inexistente: gasta o mesmo custo de verificação para não
        // revelar por tempo se o e-mail existe.
        await verifyPassword(input.password, null);
        return { kind: 'credential_failure' };
      }

      const passwordOk = await verifyPassword(
        input.password,
        typeof userRow.password_hash === 'string' ? userRow.password_hash : null,
      );
      if (!passwordOk) {
        return { kind: 'credential_failure' };
      }
      if (userRow.status !== 'active') {
        // Conta suspensa, mesmo com a senha certa: conta como falha
        // de credencial (mais seguro — não vira oráculo de senha
        // certa sem custo para quem a tenta adivinhar).
        return { kind: 'credential_failure' };
      }

      // Proprietário: entra sem vínculo (os vínculos, se existirem, não
      // são consultados — a conta entra sempre como proprietária).
      if (userRow.is_global_admin === true) {
        return {
          kind: 'ok',
          lookup: { userId: userRow.id, isGlobalAdmin: true, memberships: [] },
        };
      }

      // Nome do imóvel e código/bloco da unidade acompanham cada
      // vínculo para a escolha de tenant (409) mostrar nomes em vez de
      // UUIDs. LEFT JOIN: vínculo sem unidade (síndico, admin) continua
      // na lista, com unit_code/unit_block_label NULL. A unidade é
      // casada também pelo tenant — nunca a unidade de outro imóvel.
      const membershipResult = await executor.query<MembershipRow>(
        `SELECT m.tenant_id AS tenant_id, m.role AS role, m.unit_id AS unit_id,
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
        [userRow.id],
      );

      const memberships: LoginMembershipChoice[] = [];
      for (const row of membershipResult.rows) {
        if (
          typeof row.tenant_id === 'string' &&
          STANDARD_UUID_REGEX.test(row.tenant_id) &&
          isMembershipRole(row.role) &&
          (row.unit_id === null ||
            (typeof row.unit_id === 'string' && STANDARD_UUID_REGEX.test(row.unit_id)))
        ) {
          memberships.push({
            tenantId: row.tenant_id.toLowerCase(),
            role: row.role,
            unitId: typeof row.unit_id === 'string' ? row.unit_id.toLowerCase() : null,
            organizationName:
              typeof row.organization_name === 'string' ? row.organization_name : null,
            organizationType:
              row.organization_type === 'condominium' ||
              row.organization_type === 'residence' ||
              row.organization_type === 'seasonal_house'
                ? row.organization_type
                : null,
            unitCode: typeof row.unit_code === 'string' ? row.unit_code : null,
            unitBlockLabel:
              typeof row.unit_block_label === 'string' ? row.unit_block_label : null,
          });
        }
      }
      if (memberships.length === 0) {
        // Senha certa e conta ativa, mas nenhum vínculo ativo.
        return { kind: 'no_access' };
      }

      return {
        kind: 'ok',
        lookup: { userId: userRow.id, isGlobalAdmin: false, memberships },
      };
    });
  }

  /**
   * Escolhe o vínculo: `tenantId` pedido tem de estar na lista ativa
   * ('NOT_FOUND' quando não está); `role` pedido filtra a lista antes
   * da escolha (o mesmo e-mail pode ser morador e administrador no
   * mesmo imóvel — sem o filtro, o vínculo mais antigo ganhava sempre).
   * Sem pedido, só há escolha automática com exatamente 1 vínculo
   * (`null` = escolha cabe ao cliente, 409). Papel pedido sem nenhum
   * vínculo correspondente é 'NOT_FOUND' (401 genérico, não 409).
   */
  private selectMembership(
    lookup: CredentialLookup,
    requestedTenantId: TenantId | null,
    requestedRole: MembershipRole | null,
  ): LoginMembershipChoice | null | 'NOT_FOUND' {
    const pool = requestedRole
      ? lookup.memberships.filter((m) => m.role === requestedRole)
      : lookup.memberships;
    if (pool.length === 0) {
      return 'NOT_FOUND';
    }
    if (requestedTenantId) {
      const found = pool.find((m) => m.tenantId === requestedTenantId);
      return found ?? 'NOT_FOUND';
    }
    if (pool.length === 1) {
      return pool[0] as LoginMembershipChoice;
    }
    return null;
  }

  private async registerFailure(
    rateLimitKey: string,
    password: string,
  ): Promise<void> {
    try {
      // Só a impressão SHA-256 da senha sai daqui (para o limitador
      // reconhecer a repetição rápida da mesma senha errada na
      // cadeia de papéis do app); a senha nunca é guardada nem
      // registada.
      const fingerprint = createHash('sha256')
        .update(password, 'utf8')
        .digest('hex');
      await this.rateLimiter.registerFailure(rateLimitKey, fingerprint);
    } catch {
      // O atraso do limitador nunca pode transformar uma falha de login
      // noutro erro: o 401 genérico é o que sai.
    }
    this.logger.warn('AuthLoginService', 'Tentativa de login falhou');
  }
}
