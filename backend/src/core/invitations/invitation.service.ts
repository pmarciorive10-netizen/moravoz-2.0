import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { QueryResult } from 'pg';
import { AuthSessionService } from '../auth/auth-session.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { InvalidAuthTokenError } from '../auth/auth.errors';
import { roleLabel, type MembershipRole } from '../auth/auth.types';
import { hashPassword } from '../auth/password-hash';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { EmailService } from '../email/email.service';
import {
  insertTenantAudit,
  type TenantAuditActorRole,
} from '../audit/audit-log';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import { PublicAuthRateLimiter } from './invitation-rate-limiter';
import {
  INVITATION_VALIDITY_DAYS,
  OWNER_INVITABLE_ROLES,
  PASSWORD_RESET_VALIDITY_MINUTES,
  TENANT_INVITABLE_ROLES,
  TENANT_INVITER_ROLES,
  validateAcceptInviteInput,
  validateCreateInvitationInput,
  validateForgotPasswordInput,
  validateInviteLookupInput,
  validateResetPasswordInput,
  webAppBaseUrl,
  type CreateInvitationInput,
  type InvitationCreatedView,
  type InvitationLookupView,
  type InvitationStatus,
  type InvitationView,
  type UnitView,
} from './invitation.types';

/** Mensagem genérica para convite inválido, expirado ou revogado (sem enumeração). */
export const GENERIC_INVITATION_FAILURE_MESSAGE =
  'Convite inválido ou expirado.';
/** Mensagem genérica para reset inválido, expirado ou já usado (sem enumeração). */
export const GENERIC_RESET_FAILURE_MESSAGE =
  'Link de recuperação inválido ou expirado.';

const INVITATION_VALIDITY_MS =
  INVITATION_VALIDITY_DAYS * 24 * 60 * 60 * 1000;
const PASSWORD_RESET_VALIDITY_MS =
  PASSWORD_RESET_VALIDITY_MINUTES * 60 * 1000;

/** Reenvios do mesmo convite permitidos dentro da janela (429 depois). */
const INVITATION_RESEND_MAX = 3;
/** Janela do limite de reenvio de convite (15 minutos). */
const INVITATION_RESEND_WINDOW_MS = 15 * 60 * 1000;

/** Hash SHA-256 em hexadecimal (64 caracteres) de um token de convite/reset. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** URL de primeiro acesso de um convite (o token em claro só existe aqui). */
export function buildInvitationUrl(token: string): string {
  return `${webAppBaseUrl()}/primeiro-acesso?token=${token}`;
}

interface OrganizationRow {
  readonly id: string;
  readonly name: string;
  readonly organization_type: string;
  readonly status: string;
}

interface UnitRow {
  readonly id: string;
  readonly code: string;
}

interface UnitListRow {
  readonly id: string;
  readonly code: string;
  readonly block_label: string | null;
}

interface UserRow {
  readonly id: string;
  readonly full_name: string | null;
  readonly status: string;
  /** Hash scrypt da senha; NULL quando a conta ainda não tem senha. */
  readonly password_hash: string | null;
}

interface MembershipRow {
  readonly id: string;
  readonly status: string;
}

interface InviterRow {
  readonly role: string;
  readonly full_name: string | null;
}

interface InvitationRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly organization_name: string;
  readonly unit_id: string | null;
  readonly unit_code: string | null;
  readonly user_id: string | null;
  readonly email: string;
  readonly full_name: string;
  readonly role: string;
  readonly status: string;
  readonly valid_until: Date | string;
  readonly created_at: Date | string;
  readonly accepted_at: Date | string | null;
}

interface InvitationLookupRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly unit_id: string | null;
  readonly user_id: string | null;
  readonly email: string;
  readonly role: string;
  readonly status: string;
  readonly valid_until: Date | string;
}

interface ResetTokenRow {
  readonly id: string;
  readonly user_id: string;
  readonly status: string;
  readonly valid_until: Date | string;
  readonly user_status: string;
}

interface CreatedInvitation {
  readonly view: InvitationView;
  readonly token: string;
  readonly organizationName: string;
  /**
   * true quando o email do convite já tinha conta ATIVA com senha
   * (o convite reutilizou a conta): o email de convite usa o texto
   * de conta existente e aceitar o convite não pede senha nova.
   */
  readonly existingAccount: boolean;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapInvitationRow(row: InvitationRow): InvitationView {
  // Um convite `pending` fora da validade já expirou na prática —
  // a base só o marca `expired` quando o token é apresentado
  // (`loadValidInvitation`). A vista diz a verdade sem escrever na
  // base: `pending` + `valid_until` no passado devolve `expired`
  // (e é esse convite que o reenvio volta a pôr pendente).
  const status: InvitationStatus =
    row.status === 'pending' &&
    new Date(row.valid_until).getTime() <= Date.now()
      ? 'expired'
      : (row.status as InvitationStatus);
  return {
    id: row.id,
    organizationId: row.tenant_id,
    organizationName: row.organization_name,
    email: row.email,
    fullName: row.full_name,
    role: row.role as MembershipRole,
    unitId: row.unit_id,
    unitCode: row.unit_code,
    status,
    validUntil: toIsoString(row.valid_until),
    createdAt: toIsoString(row.created_at),
    acceptedAt: row.accepted_at === null ? null : toIsoString(row.accepted_at),
  };
}

function isResidentRole(role: MembershipRole): boolean {
  return role === 'resident_owner' || role === 'resident' || role === 'dependent';
}

/**
 * Convites de moradores/síndicos + recuperação de senha.
 *
 * - `POST /admin/organizations/:id/invitations` (dono global):
 *   cria o utilizador em estado `invited` (sem senha) + o vínculo
 *   (`invited`) + o convite (7 dias). Papéis: `org_admin`,
 *   `syndic`, `technician` (passo 4 — só o dono concede técnico),
 *   `resident_owner`, `resident`, `dependent`.
 * - `POST /mobile/invitations` (org_admin/síndico/técnico do
 *   condomínio): o mesmo, só para o próprio condomínio e só para
 *   `resident`, `resident_owner`, `dependent` — ninguém do imóvel
 *   convida técnicos nem papéis de gestão.
 * - `POST /admin/organizations/:id/invitations/:invitationId/resend`
 *   (dono global) e `POST /mobile/invitations/:id/resend`
 *   (org_admin/síndico/técnico, só papéis que o tenant pode
 *   conceder): reenvia um convite pendente ou expirado — o token
 *   roda (o link antigo morre), a validade volta a 7 dias e o
 *   email sai outra vez. Aceite/revogado é 409; inexistente, de
 *   outro imóvel ou id malformado é 404; mais de 3 reenvios do
 *   mesmo convite em 15 min é 429.
 * - `GET /admin/organizations/:id/units` (dono global) e
 *   `GET /mobile/units` (org_admin/síndico/técnico): unidades ATIVAS da
 *   organização, ordenadas por bloco e código, para o seletor de
 *   convites (`{units: [{id, code, block}]}`). Organização
 *   inexistente/inativa responde 404; cada chamador só vê as
 *   unidades da sua organização.
 * - `POST /auth/accept-invite` (público, rate-limited): conta nova
 *   define a senha (scrypt), ativa a conta e o vínculo, marca o
 *   convite como aceite. Conta que JÁ EXISTE e está ativa: o convite
 *   só vincula o novo imóvel à conta — NÃO muda a senha nem revoga
 *   as sessões (a senha é da conta, não do vínculo). Sem auto-login:
 *   o utilizador faz login normal a seguir. Inválido/expirado/
 *   revogado responde sempre o mesmo 401 genérico.
 * - `POST /auth/invite-lookup` (público, rate-limited): `{token}` →
 *   200 com o imóvel, o papel, a unidade e `hasAccount` (se o email
 *   do convite já tem conta ativa), para a página de primeiro acesso
 *   saber se pede senha ou só vincula. Só quem tem o token — que
 *   só chegou à caixa de entrada desse email — consegue consultar;
 *   token inválido responde o mesmo 401 genérico.
 * - `POST /auth/forgot-password` (público, rate-limited): responde
 *   SEMPRE 200 `{requested: true}` — nunca revela se o email
 *   existe. Só cria o token (1 hora) quando o utilizador existe e
 *   está ativo; tokens pendentes anteriores são revogados.
 * - `POST /auth/reset-password` (público, rate-limited): define a
 *   nova senha, marca o token como usado e revoga TODAS as sessões
 *   de refresh do utilizador (na mesma transação). Reutilizar o
 *   token responde 401 genérico.
 *
 * Segurança: o token em claro (32 bytes aleatórios, base64url) só
 * existe na resposta de criação (dentro da URL, uma vez) e no email;
 * na base fica SÓ o hash SHA-256. O token nunca é registado em logs.
 * A escrita em `users` (criar conta / definir senha) corre sempre
 * pelo pool global dedicado (`withInvitationOperation`) porque o RLS
 * só deixa `moravoz_app` escrever em `users` com escopo
 * `global_admin` — ver `DatabaseAccessService`.
 *
 * Email: sem `EMAIL_API_KEY` + `EMAIL_FROM`, o convite/reset é
 * criado na mesma e a URL é devolvida com `emailSent: false` para
 * partilha manual — nunca se diz que o email saiu quando não saiu.
 */
@Injectable()
export class InvitationService {
  /**
   * Instantes dos reenvios recentes por convite (limite 3/15 min).
   * Em memória, como o `PublicAuthRateLimiter`: perde-se a cada
   * reinício e NÃO é partilhado entre réplicas — com várias
   * instâncias o limite efetivo multiplica-se pelo número delas.
   * Chega para travar o clique repetido e o abuso casual de quem
   * já está autenticado; um limite distribuído (Redis) fica para
   * quando houver mais do que uma instância.
   */
  private readonly resendTimestampsByInvitation = new Map<string, number[]>();

  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly authTokenService: AuthTokenService,
    private readonly emailService: EmailService,
    private readonly rateLimiter: PublicAuthRateLimiter,
  ) {}

  // -------------------------------------------------------------------------
  // Convites do dono global (painel /admin/*)
  // -------------------------------------------------------------------------

  async createInvitationForOwner(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<InvitationCreatedView> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const input = validateCreateInvitationInput(body);
        if (!(OWNER_INVITABLE_ROLES as readonly string[]).includes(input.role)) {
          throw new ForbiddenException(
            'Este papel não pode ser concedido por convite.',
          );
        }
        const tenantId = requireOrganizationId(organizationId);
        const created = await this.createInvitationInTransaction(executor, {
          tenantId,
          input,
          invitedBy: session.userId,
        });
        const inviterName =
          (await this.loadUserFullName(executor, session.userId)) ?? 'MoraVoz';
        const emailResult = await this.sendInvitationEmail({
          toEmail: input.email,
          toFullName: input.fullName,
          organizationName: created.organizationName,
          invitedByName: inviterName,
          role: input.role,
          token: created.token,
          existingAccount: created.existingAccount,
        });
        return {
          ...created.view,
          invitationUrl: buildInvitationUrl(created.token),
          emailSent: emailResult.sent,
        };
      },
    );
  }

  async listInvitationsForOwner(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly InvitationView[]> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor) => {
        const tenantId = requireOrganizationId(organizationId);
        return this.listInvitations(executor, tenantId);
      },
    );
  }

  async revokeInvitationForOwner(
    rawToken: string,
    organizationId: string,
    invitationId: string,
  ): Promise<{ revoked: true }> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor) => {
        const tenantId = requireOrganizationId(organizationId);
        await this.revokeInvitationTx(executor, tenantId, invitationId);
        return { revoked: true as const };
      },
    );
  }

  /**
   * Reenvio de convite pelo dono global: roda o token (o link
   * antigo morre), renova a validade por 7 dias e reenvia o email.
   * Id de imóvel ou de convite malformado, convite inexistente ou
   * de outro imóvel responde 404; convite aceite/revogado (ou
   * vínculo já ativo) responde 409. A resposta tem a mesma forma
   * da criação (vista + URL uma vez + `emailSent`).
   *
   * Auditoria: a criação/revogação de convite pelo dono ainda NÃO
   * regista auditoria (lacuna anterior a este pacote); o reenvio
   * regista `member_invited` com "reenvio" nos detalhes — a ação
   * já é aceite pelo CHECK da migration 0021, sem migration nova.
   */
  async resendInvitationForOwner(
    rawToken: string,
    organizationId: string,
    invitationId: string,
  ): Promise<InvitationCreatedView> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const tenantId = requireResendOrganizationId(organizationId);
        const resent = await this.resendInvitationTx(executor, {
          tenantId,
          invitationId,
          resentBy: session.userId,
          allowedRoles: OWNER_INVITABLE_ROLES,
        });
        const inviterName =
          (await this.loadUserFullName(executor, session.userId)) ??
          'MoraVoz';
        await this.insertOwnerResendAudit(executor, {
          actorUserId: session.userId,
          actorName: inviterName,
          resent,
        });
        const emailResult = await this.sendInvitationEmail({
          toEmail: resent.view.email,
          toFullName: resent.view.fullName,
          organizationName: resent.organizationName,
          invitedByName: inviterName,
          role: resent.view.role,
          token: resent.token,
          existingAccount: resent.existingAccount,
        });
        return {
          ...resent.view,
          invitationUrl: buildInvitationUrl(resent.token),
          emailSent: emailResult.sent,
        };
      },
    );
  }

  /**
   * Unidades ativas da organização para o seletor de convites do
   * dono. Organização inexistente ou inativa responde 404 — ao
   * contrário da listagem de convites, que devolve `[]` (lacuna
   * conhecida, ver docs).
   */
  async listUnitsForOwner(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly UnitView[]> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor) => {
        const tenantId = requireOrganizationId(organizationId);
        await this.requireActiveOrganization(executor, tenantId);
        return this.listUnits(executor, tenantId);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Convites do condomínio (org_admin / síndico / técnico no app e na web)
  // -------------------------------------------------------------------------

  async createInvitationForTenant(
    rawToken: string,
    body: unknown,
  ): Promise<InvitationCreatedView> {
    const session = this.requireTenantSession(rawToken);
    const input = validateCreateInvitationInput(body);
    if (!(TENANT_INVITABLE_ROLES as readonly string[]).includes(input.role)) {
      throw new ForbiddenException(
        'Este papel só pode ser concedido pelo dono do MoraVoz.',
      );
    }
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        const inviter = await this.requireTenantInviter(
          executor,
          session.tenantId,
          session.userId,
        );
        const created = await this.createInvitationInTransaction(executor, {
          tenantId: session.tenantId,
          input,
          invitedBy: session.userId,
        });
        await insertTenantAudit(executor, {
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: inviter.role as TenantAuditActorRole,
          category: 'add',
          action: 'member_invited',
          entityType: 'invitation',
          entityId: created.view.id,
          entityName: created.view.fullName,
          details:
            `${created.organizationName} · ${created.view.fullName} ` +
            `(${created.view.email}) — ${roleLabel(created.view.role)}` +
            (created.view.unitCode
              ? ` · unidade ${created.view.unitCode}`
              : ''),
        });
        const emailResult = await this.sendInvitationEmail({
          toEmail: input.email,
          toFullName: input.fullName,
          organizationName: created.organizationName,
          invitedByName: inviter.full_name ?? 'MoraVoz',
          role: input.role,
          token: created.token,
          existingAccount: created.existingAccount,
        });
        return {
          ...created.view,
          invitationUrl: buildInvitationUrl(created.token),
          emailSent: emailResult.sent,
        };
      },
    );
  }

  async listInvitationsForTenant(
    rawToken: string,
  ): Promise<readonly InvitationView[]> {
    const session = this.requireTenantSession(rawToken);
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        await this.requireTenantInviter(
          executor,
          session.tenantId,
          session.userId,
        );
        return this.listInvitations(executor, session.tenantId);
      },
    );
  }

  async revokeInvitationForTenant(
    rawToken: string,
    invitationId: string,
  ): Promise<{ revoked: true }> {
    const session = this.requireTenantSession(rawToken);
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        const inviter = await this.requireTenantInviter(
          executor,
          session.tenantId,
          session.userId,
        );
        const revoked = await this.revokeInvitationTx(
          executor,
          session.tenantId,
          invitationId,
        );
        if (revoked.revokedNow) {
          await insertTenantAudit(executor, {
            tenantId: session.tenantId,
            actorUserId: session.userId,
            actorRole: inviter.role as TenantAuditActorRole,
            category: 'remove',
            action: 'member_invite_revoked',
            entityType: 'invitation',
            entityId: revoked.id,
            entityName: revoked.fullName,
            details:
              `${revoked.organizationName} · ${revoked.fullName} ` +
              `(${revoked.email}) — ${roleLabel(revoked.role)}` +
              (revoked.unitCode ? ` · unidade ${revoked.unitCode}` : ''),
          });
        }
        return { revoked: true as const };
      },
    );
  }

  /**
   * Reenvio de convite pelo administrador do imóvel
   * (org_admin/síndico/técnico): o tenant vem SÓ da sessão — um
   * convite de outro imóvel responde 404, como inexistente. Só se
   * reenviam convites dos papéis que o tenant pode conceder
   * (`TENANT_INVITABLE_ROLES`): reenviar o convite de um
   * org_admin/síndico/técnico devolveria a URL de primeiro acesso
   * desse papel a quem reenvia, por isso esses papéis são 403
   * aqui, igual à criação. O reenvio fica na auditoria do imóvel
   * (`member_invited`, com "reenvio" nos detalhes).
   */
  async resendInvitationForTenant(
    rawToken: string,
    invitationId: string,
  ): Promise<InvitationCreatedView> {
    const session = this.requireTenantSession(rawToken);
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        const inviter = await this.requireTenantInviter(
          executor,
          session.tenantId,
          session.userId,
        );
        const resent = await this.resendInvitationTx(executor, {
          tenantId: session.tenantId,
          invitationId,
          resentBy: session.userId,
          allowedRoles: TENANT_INVITABLE_ROLES,
        });
        await insertTenantAudit(executor, {
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: inviter.role as TenantAuditActorRole,
          category: 'add',
          action: 'member_invited',
          entityType: 'invitation',
          entityId: resent.view.id,
          entityName: resent.view.fullName,
          details:
            `${resent.organizationName} · ${resent.view.fullName} ` +
            `(${resent.view.email}) — ${roleLabel(resent.view.role)}` +
            (resent.view.unitCode
              ? ` · unidade ${resent.view.unitCode}`
              : '') +
            ' · reenvio do convite',
        });
        const emailResult = await this.sendInvitationEmail({
          toEmail: resent.view.email,
          toFullName: resent.view.fullName,
          organizationName: resent.organizationName,
          invitedByName: inviter.full_name ?? 'MoraVoz',
          role: resent.view.role,
          token: resent.token,
          existingAccount: resent.existingAccount,
        });
        return {
          ...resent.view,
          invitationUrl: buildInvitationUrl(resent.token),
          emailSent: emailResult.sent,
        };
      },
    );
  }

  /**
   * Unidades ativas do próprio condomínio para o seletor de
   * convites do app (org_admin/síndico/técnico). O tenant vem da sessão
   * verificada — nunca do corpo — por isso outro condomínio não
   * aparece aqui. Morador/porteiro (sem vínculo de gestão) é 403
   * via `requireTenantInviter`.
   */
  async listUnitsForTenant(rawToken: string): Promise<readonly UnitView[]> {
    const session = this.requireTenantSession(rawToken);
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        await this.requireTenantInviter(
          executor,
          session.tenantId,
          session.userId,
        );
        return this.listUnits(executor, session.tenantId);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Primeiro acesso (público)
  // -------------------------------------------------------------------------

  /**
   * Aceitar um convite (público, rate-limited).
   *
   * Dois casos, decididos pelo estado da conta do convite:
   *
   * 1. CONTA NOVA (`invited`, sem senha): o corpo tem de trazer a
   *    senha (400 quando falta). A senha é definida (scrypt), a
   *    conta e o vínculo passam a `active`, o email fica verificado
   *    e os refresh tokens órfãos são revogados — comportamento
   *    de sempre.
   *
   * 2. CONTA JÁ EXISTENTE E ATIVA (com senha): o convite SÓ vincula
   *    o novo imóvel à conta. A senha NÃO é tocada (`password_hash`
   *    não muda) e as sessões NÃO são revogadas — a pessoa continua
   *    a entrar em todos os imóveis com a senha que já tem. A
   *    senha, quando vem no corpo, é ignorada (nunca é guardada).
   *    O token prova a posse da caixa de entrada desse email, por
   *    isso marcar o email como verificado aqui é seguro. O login
   *    do dono global ignora vínculos (devolve sempre `global_admin`
   *    sem tenant), por isso convidar o email do dono como morador
   *    e aceitar é inofensivo: o vínculo é criado, mas o login do
   *    dono não muda.
   *
   * Conta suspensa/arquivada: 401 genérico, como antes (nada é
   * alterado — a transação faz rollback). Conta ativa sem senha
   * (estado degenerado, não deve existir): trata-se como conta
   * nova — exige senha e define-a.
   *
   * A resposta diz qual dos dois casos aconteceu
   * (`existingAccount`), para a página confirmar o que fez.
   */
  async acceptInvite(
    body: unknown,
    clientIp: string,
  ): Promise<{ accepted: true; email: string; existingAccount: boolean }> {
    this.rateLimiter.check('accept-invite', clientIp);
    const input = validateAcceptInviteInput(body);
    const result =
      await this.databaseAccessService.withInvitationOperation(
        async (executor) => {
          const invitation = await this.loadValidInvitation(
            executor,
            input.token,
          );

          const userResult = await executor.query<UserRow>(
            `-- invite:user-by-id
             SELECT id, status, password_hash
               FROM moravoz_core.users
              WHERE id = $1`,
            [invitation.user_id],
          );
          const user = userResult.rows[0];
          if (!user) {
            throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
          }
          if (user.status === 'suspended' || user.status === 'archived') {
            throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
          }
          const existingAccount =
            user.status === 'active' && user.password_hash !== null;

          if (existingAccount) {
            // Só vincula: o email fica verificado (o token prova a
            // posse da caixa de entrada) — a senha e as sessões
            // ficam exatamente como estavam.
            await executor.query(
              `-- invite:verify-email
               UPDATE moravoz_core.users
                  SET email_verified_at = COALESCE(email_verified_at, now())
                WHERE id = $1`,
              [invitation.user_id],
            );
          } else {
            if (input.password === null) {
              throw new BadRequestException('Senha é obrigatória.');
            }
            const passwordHash = await hashPassword(input.password);
            // Ativa a conta (só sai de `invited` para `active`; uma
            // conta já ativa sem senha fica ativa) e prova o email:
            // o link só chegou a quem tem acesso à caixa de entrada.
            const updated = await executor.query<{ status?: unknown }>(
              `-- invite:set-password
               UPDATE moravoz_core.users
                  SET password_hash = $2,
                      status = CASE WHEN status = 'invited' THEN 'active' ELSE status END,
                      email_verified_at = COALESCE(email_verified_at, now())
                WHERE id = $1
                RETURNING status`,
              [invitation.user_id, passwordHash],
            );
            if (
              updated.rows.length !== 1 ||
              updated.rows[0]?.status !== 'active'
            ) {
              // Conta inexistente ou suspensa/arquivada: a transação
              // faz rollback (a senha não fica definida) e a
              // resposta é o mesmo 401 genérico.
              throw new UnauthorizedException(
                GENERIC_INVITATION_FAILURE_MESSAGE,
              );
            }

            // Não havia sessão antes do primeiro acesso — mas
            // revoga-se na mesma qualquer refresh token órfão do
            // utilizador. (Só no caminho de conta nova: aceitar um
            // convite numa conta existente NÃO revoga sessões.)
            await executor.query(
              `-- invite:revoke-refresh-tokens
               UPDATE moravoz_core.refresh_tokens
                  SET revoked_at = now(), updated_at = now()
                WHERE user_id = $1 AND revoked_at IS NULL`,
              [invitation.user_id],
            );
          }

          // Ativa o vínculo do convite (de `invited` para `active`).
          // Um vínculo `revoked`/`suspended` do mesmo papel/unidade
          // (morador removido e convidado outra vez) também reativa
          // aqui: o convite válido e pendente é a autorização para
          // o acesso, e sem isto o INSERT abaixo colidia com a
          // linha revogada (`ON CONFLICT DO NOTHING`) e a aceitação
          // marcava o convite aceite sem dar acesso nenhum.
          const activated = await executor.query(
            `-- invite:activate-membership
             UPDATE moravoz_core.organization_memberships
                SET status = 'active', updated_at = now()
              WHERE tenant_id = $1
                AND user_id = $2
                AND role = $3
                AND (unit_id = $4 OR ($4::uuid IS NULL AND unit_id IS NULL))
                AND status IN ('invited', 'revoked', 'suspended')
              RETURNING id`,
            [
              invitation.tenant_id,
              invitation.user_id,
              invitation.role,
              invitation.unit_id,
            ],
          );
          if (activated.rows.length === 0) {
            await executor.query(
              `-- invite:insert-membership-active
               INSERT INTO moravoz_core.organization_memberships
                 (tenant_id, user_id, unit_id, role, status)
               VALUES ($1, $2, $3, $4, 'active')
               ON CONFLICT DO NOTHING`,
              [
                invitation.tenant_id,
                invitation.user_id,
                invitation.unit_id,
                invitation.role,
              ],
            );
          }

          // O UPDATE condicional é a rede de segurança contra uma
          // corrida (dois pedidos ao mesmo tempo com o mesmo token):
          // só um marca o convite como aceite.
          const marked = await executor.query(
            `-- invite:mark-accepted
             UPDATE moravoz_core.user_invitations
                SET status = 'accepted', accepted_at = now()
              WHERE id = $1 AND status = 'pending'
              RETURNING id`,
            [invitation.id],
          );
          if (marked.rows.length !== 1) {
            throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
          }

          return { email: invitation.email, existingAccount };
        },
      );
    return { accepted: true as const, ...result };
  }

  /**
   * Consulta de um convite pelo token (público, rate-limited).
   *
   * Devolve só o que o detentor do token já sabe pelo email que
   * recebeu (imóvel, papel, unidade, email, validade) mais
   * `hasAccount` — se o email do convite já tem conta ativa com
   * senha. O token só chegou à caixa de entrada desse email, por
   * isso revelar `hasAccount` a quem o apresenta não vaza nada a
   * mais: sem o token, a resposta é sempre o mesmo 401 genérico
   * (não se distingue token inexistente de expirado ou revogado).
   * A página de primeiro acesso usa isto para saber se pede senha
   * nova ou só vincula o imóvel à conta que já existe.
   */
  async lookupInvite(
    body: unknown,
    clientIp: string,
  ): Promise<InvitationLookupView> {
    this.rateLimiter.check('invite-lookup', clientIp);
    const input = validateInviteLookupInput(body);
    return this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        const invitation = await this.loadValidInvitation(
          executor,
          input.token,
        );
        const orgResult = await executor.query<{ name?: unknown }>(
          `-- invite:org-name-by-id
           SELECT name FROM moravoz_core.organizations WHERE id = $1`,
          [invitation.tenant_id],
        );
        const organizationName =
          typeof orgResult.rows[0]?.name === 'string'
            ? (orgResult.rows[0].name as string)
            : '';
        const units = await this.listUnits(executor, invitation.tenant_id);
        const unit = units.find((u) => u.id === invitation.unit_id);
        const userResult = await executor.query<UserRow>(
          `-- invite:user-by-id
           SELECT id, status, password_hash
             FROM moravoz_core.users
            WHERE id = $1`,
          [invitation.user_id],
        );
        const user = userResult.rows[0];
        if (!user) {
          throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
        }
        return {
          email: invitation.email,
          organizationName,
          role: invitation.role as MembershipRole,
          unitCode: unit ? unit.code : null,
          validUntil: toIsoString(invitation.valid_until),
          hasAccount:
            user.status === 'active' && user.password_hash !== null,
        };
      },
    );
  }

  /**
   * Convite pendente e dentro da validade, pelo hash do token.
   * Partilhado por `acceptInvite` e `lookupInvite`: token
   * inexistente, revogado, aceite ou expirado responde sempre o
   * mesmo 401 genérico. Convite pendente fora de validade é
   * marcado como `expired` na base.
   */
  private async loadValidInvitation(
    executor: QueryExecutor,
    token: string,
  ): Promise<InvitationLookupRow> {
    const found = await executor.query<InvitationLookupRow>(
      `-- invite:lookup-by-hash
       SELECT i.id AS id,
              i.tenant_id AS tenant_id,
              i.unit_id AS unit_id,
              i.user_id AS user_id,
              i.email AS email,
              i.role AS role,
              i.status AS status,
              i.valid_until AS valid_until
         FROM moravoz_core.user_invitations i
        WHERE i.token_hash = $1`,
      [hashInvitationToken(token)],
    );
    const invitation = found.rows[0];
    if (!invitation) {
      throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    if (invitation.status === 'revoked' || invitation.status === 'accepted') {
      throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    if (
      invitation.status === 'expired' ||
      new Date(invitation.valid_until).getTime() <= Date.now()
    ) {
      if (invitation.status === 'pending') {
        await executor.query(
          `-- invite:mark-expired
           UPDATE moravoz_core.user_invitations
              SET status = 'expired'
            WHERE id = $1 AND status = 'pending'`,
          [invitation.id],
        );
      }
      throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    if (typeof invitation.user_id !== 'string') {
      throw new UnauthorizedException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    return invitation;
  }

  // -------------------------------------------------------------------------
  // Recuperação de senha (público)
  // -------------------------------------------------------------------------

  async forgotPassword(
    body: unknown,
    clientIp: string,
  ): Promise<{ requested: true }> {
    this.rateLimiter.check('forgot-password', clientIp);
    const input = validateForgotPasswordInput(body);
    const pending =
      await this.databaseAccessService.withInvitationOperation(
        async (executor) => {
          const found = await executor.query<UserRow>(
            `-- invite:user-by-email
             SELECT id, full_name, status
               FROM moravoz_core.users
              WHERE email = $1`,
            [input.email],
          );
          const user = found.rows[0];
          // Email inexistente ou conta não ativa: NÃO se cria token
          // nem se envia email — mas a resposta lá fora é igual.
          if (!user || user.status !== 'active') {
            return null;
          }
          // Um pedido novo invalida os tokens pendentes anteriores.
          await executor.query(
            `-- invite:revoke-prior-reset-tokens
             UPDATE moravoz_core.password_reset_tokens
                SET status = 'revoked'
              WHERE user_id = $1 AND status = 'pending'`,
            [user.id],
          );
          const token = randomBytes(32).toString('base64url');
          const validUntil = new Date(Date.now() + PASSWORD_RESET_VALIDITY_MS);
          try {
            await executor.query(
              `-- invite:insert-reset-token
               INSERT INTO moravoz_core.password_reset_tokens
                 (user_id, token_hash, valid_until)
               VALUES ($1, $2, $3)`,
              [user.id, hashInvitationToken(token), validUntil.toISOString()],
            );
          } catch (error) {
            // Colisão do hash (constraint única) — o pedido é
            // respondido na mesma como recebido; o utilizador tenta
            // de novo.
            if (
              error instanceof Error &&
              'code' in error &&
              (error as { code?: unknown }).code === '23505'
            ) {
              return null;
            }
            throw error;
          }
          return {
            email: input.email,
            fullName: user.full_name ?? input.email,
            token,
          };
        },
      );
    if (pending) {
      // O envio é best-effort e nunca muda a resposta (sempre 200):
      // sem email configurado, o pedido fica só registado.
      await this.emailService.sendPasswordReset({
        toEmail: pending.email,
        toFullName: pending.fullName,
        resetUrl: `${webAppBaseUrl()}/recuperar-senha?token=${pending.token}`,
        validMinutes: PASSWORD_RESET_VALIDITY_MINUTES,
      });
    }
    return { requested: true as const };
  }

  async resetPassword(
    body: unknown,
    clientIp: string,
  ): Promise<{ reset: true }> {
    this.rateLimiter.check('reset-password', clientIp);
    const input = validateResetPasswordInput(body);
    await this.databaseAccessService.withInvitationOperation(
      async (executor) => {
        const found = await executor.query<ResetTokenRow>(
          `-- invite:lookup-reset-by-hash
           SELECT t.id AS id,
                  t.user_id AS user_id,
                  t.status AS status,
                  t.valid_until AS valid_until,
                  u.status AS user_status
             FROM moravoz_core.password_reset_tokens t
             JOIN moravoz_core.users u ON u.id = t.user_id
            WHERE t.token_hash = $1`,
          [hashInvitationToken(input.token)],
        );
        const reset = found.rows[0];
        if (!reset) {
          throw new UnauthorizedException(GENERIC_RESET_FAILURE_MESSAGE);
        }
        if (reset.status === 'used' || reset.status === 'revoked') {
          throw new UnauthorizedException(GENERIC_RESET_FAILURE_MESSAGE);
        }
        if (
          reset.status === 'expired' ||
          new Date(reset.valid_until).getTime() <= Date.now()
        ) {
          if (reset.status === 'pending') {
            await executor.query(
              `-- invite:mark-reset-expired
               UPDATE moravoz_core.password_reset_tokens
                  SET status = 'expired'
                WHERE id = $1 AND status = 'pending'`,
              [reset.id],
            );
          }
          throw new UnauthorizedException(GENERIC_RESET_FAILURE_MESSAGE);
        }
        if (reset.user_status !== 'active') {
          throw new UnauthorizedException(GENERIC_RESET_FAILURE_MESSAGE);
        }

        const passwordHash = await hashPassword(input.password);
        await executor.query(
          `-- invite:set-password
           UPDATE moravoz_core.users
              SET password_hash = $2
            WHERE id = $1`,
          [reset.user_id, passwordHash],
        );

        // O UPDATE condicional é a rede de segurança contra uma
        // corrida (dois pedidos ao mesmo tempo com o mesmo token):
        // só um marca o token como usado.
        const marked = await executor.query(
          `-- invite:mark-reset-used
           UPDATE moravoz_core.password_reset_tokens
              SET status = 'used', used_at = now()
            WHERE id = $1 AND status = 'pending'
            RETURNING id`,
          [reset.id],
        );
        if (marked.rows.length !== 1) {
          throw new UnauthorizedException(GENERIC_RESET_FAILURE_MESSAGE);
        }

        // A senha mudou: TODAS as sessões (todos os aparelhos e
        // condomínios) têm de fazer login de novo. É atómico com a
        // troca da senha — se isto falhar, a senha também não muda.
        await executor.query(
          `-- invite:revoke-refresh-tokens
           UPDATE moravoz_core.refresh_tokens
              SET revoked_at = now(), updated_at = now()
            WHERE user_id = $1 AND revoked_at IS NULL`,
          [reset.user_id],
        );
      },
    );
    return { reset: true as const };
  }

  // -------------------------------------------------------------------------
  // Apoio interno
  // -------------------------------------------------------------------------

  /**
   * Sessão de tenant verificada localmente (assinatura + claims).
   * O vínculo ativo é confirmado no banco DENTRO da transação
   * (`requireTenantInviter`) — a verificação local, sozinha, nunca
   * autoriza a escrita.
   */
  private requireTenantSession(rawToken: string): {
    userId: string;
    tenantId: string;
  } {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    if (session.role === 'global_admin' || session.tenantId === null) {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    }
    return { userId: session.userId, tenantId: session.tenantId };
  }

  /**
   * Confirma em SQL que quem convida tem vínculo ativo no condomínio
   * com papel `org_admin` ou `syndic` — e devolve o nome para o email.
   * Sem vínculo (ou com papel de morador/porteiro), é 403.
   */
  private async requireTenantInviter(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
  ): Promise<InviterRow> {
    const found = await executor.query<InviterRow>(
      `-- invite:inviter-membership
       SELECT m.role AS role, u.full_name AS full_name
         FROM moravoz_core.organization_memberships m
         JOIN moravoz_core.organizations o ON o.id = m.tenant_id
         JOIN moravoz_core.users u ON u.id = m.user_id
        WHERE m.tenant_id = $1
          AND m.user_id = $2
          AND m.role IN ('org_admin', 'syndic', 'technician')
          AND m.status = 'active'
          AND o.status = 'active'
          AND u.status = 'active'`,
      [tenantId, userId],
    );
    const row = found.rows[0];
    if (!row) {
      throw new ForbiddenException(
        'O seu papel não permite convidar moradores.',
      );
    }
    return row;
  }

  private async loadUserFullName(
    executor: QueryExecutor,
    userId: string,
  ): Promise<string | null> {
    const result = await executor.query<{ full_name?: unknown }>(
      `-- invite:user-full-name
       SELECT full_name FROM moravoz_core.users WHERE id = $1`,
      [userId],
    );
    const fullName = result.rows[0]?.full_name;
    return typeof fullName === 'string' && fullName.trim().length > 0
      ? fullName.trim()
      : null;
  }

  /**
   * Envia o email de convite de um convite já criado (o token em
   * claro vem do retorno de `createInvitationInTransaction` — nunca
   * da base). O envio nunca lança: falha de envio devolve
   * `{sent: false}` e o chamador mostra o link para partilha
   * manual. Público para o `AdminService` enviar os convites do
   * cadastro de imóvel (passo 2) depois do commit da transação.
   */
  async sendInvitationEmail(input: {
    toEmail: string;
    toFullName: string;
    organizationName: string;
    invitedByName: string;
    role: MembershipRole;
    token: string;
    /**
     * true quando o email já tem conta ativa: o email usa o texto
     * de conta existente ("a sua senha continua a mesma").
     */
    existingAccount: boolean;
  }): Promise<{ sent: boolean }> {
    return this.emailService.sendInvitation({
      toEmail: input.toEmail,
      toFullName: input.toFullName,
      organizationName: input.organizationName,
      invitedByName: input.invitedByName,
      role: input.role,
      invitationUrl: buildInvitationUrl(input.token),
      validDays: INVITATION_VALIDITY_DAYS,
      existingAccount: input.existingAccount,
    });
  }

  /**
   * Verifica se já existe acesso para `{email, role, unitId}` no
   * condomínio — convite pendente válido ou vínculo ativo. Usado
   * pela edição de imóvel (passo 2) para não re-convidar quem já
   * foi convidado ou já é membro: esses emails são ignorados, sem
   * erro e sem novo convite.
   *
   * - Convite pendente: só por `{email, role}` no condomínio
   *   (sem unidade), igual ao `createInvitationInTransaction` —
   *   um convite pendente de morador bloqueia outro convite de
   *   morador do mesmo email, seja qual for a unidade.
   * - Vínculo ativo: por `{email, role, unitId}` — o mesmo email
   *   pode ser morador de duas unidades diferentes.
   */
  async checkExistingAccess(
    executor: QueryExecutor,
    tenantId: string,
    input: { email: string; role: MembershipRole; unitId: string | null },
  ): Promise<'pending_invite' | 'active_member' | null> {
    const pending = await executor.query<{ id: string }>(
      `SELECT id FROM moravoz_core.user_invitations
        WHERE tenant_id = $1 AND email = $2 AND role = $3
          AND status = 'pending' AND valid_until > now()
        -- admin:invite-check-pending
        LIMIT 1`,
      [tenantId, input.email, input.role],
    );
    if (pending.rows.length > 0) return 'pending_invite';
    const member = await executor.query<{ id: string }>(
      `SELECT id FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1 AND role = $2
          AND unit_id IS NOT DISTINCT FROM $3
          AND status = 'active'
          AND user_id IN (
            SELECT id FROM moravoz_core.users WHERE email = $4
          )
        -- admin:invite-check-member
        LIMIT 1`,
      [tenantId, input.role, input.unitId, input.email],
    );
    return member.rows.length > 0 ? 'active_member' : null;
  }

  /**
   * Cria utilizador (se novo) + vínculo (`invited`) + convite, numa
   * só transação do chamador. O token em claro só é devolvido no
   * retorno (uma vez); na base fica só o hash.
   *
   * Público para o `AdminService` criar os convites do cadastro
   * de imóvel (passo 2) dentro da mesma transação da criação/
   * edição do imóvel — ou o imóvel nasce com os convites, ou não
   * nasce. O email é enviado depois, pelo chamador, com
   * `sendInvitationEmail` (só convites confirmados recebem email).
   */
  public async createInvitationInTransaction(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      input: CreateInvitationInput;
      invitedBy: string;
    },
  ): Promise<CreatedInvitation> {
    const { tenantId, input: createInput, invitedBy } = input;

    const org = await this.requireActiveOrganization(executor, tenantId);

    // A unidade do convite: papéis de moradia exigem-na. Na
    // residência, a unidade é única por desenho e cria-se sozinha
    // quando ainda não existe (residência criada antes desta regra)
    // — o convite segue sem o dono ter de registar unidade à mão.
    let unit: UnitRow | null = null;
    let effectiveUnitId: string | null = createInput.unitId;
    if (isResidentRole(createInput.role) && effectiveUnitId === null) {
      if (org.organization_type === 'residence') {
        effectiveUnitId = await this.ensureSingleResidenceUnit(
          executor,
          tenantId,
        );
      } else {
        throw new BadRequestException(
          'Indique a unidade do convidado (o papel exige unidade).',
        );
      }
    }
    if (effectiveUnitId !== null) {
      const unitResult = await executor.query<UnitRow>(
        `-- invite:unit-by-id
         SELECT id, code
           FROM moravoz_core.units
          WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
        [tenantId, effectiveUnitId],
      );
      unit = unitResult.rows[0] ?? null;
      if (!unit) {
        throw new NotFoundException('Unidade não encontrada.');
      }
    }

    const pending = await executor.query(
      `-- invite:pending-invitation
       SELECT id
         FROM moravoz_core.user_invitations
        WHERE tenant_id = $1
          AND email = $2
          AND role = $3
          AND status = 'pending'
          AND valid_until > now()`,
      [tenantId, createInput.email, createInput.role],
    );
    if (pending.rows.length > 0) {
      throw new ConflictException(
        'Já existe um convite pendente para este e-mail e papel.',
      );
    }

    const userResult = await executor.query<UserRow>(
      `-- invite:user-by-email
       SELECT id, full_name, status, password_hash
         FROM moravoz_core.users
        WHERE email = $1`,
      [createInput.email],
    );
    let user = userResult.rows[0] ?? null;
    if (user && (user.status === 'suspended' || user.status === 'archived')) {
      throw new ConflictException('Não é possível convidar este e-mail.');
    }
    // Conta existente e ativa (com senha): o convite reutiliza-a —
    // aceitar o convite NÃO troca a senha (ver `acceptInvite`).
    // Conta `invited` (ainda sem senha) ou conta nova: o convite
    // pede senha nova no primeiro acesso.
    const existingAccount =
      user !== null &&
      user.status === 'active' &&
      user.password_hash !== null;
    if (!user) {
      const inserted = await executor.query<UserRow>(
        `-- invite:insert-user
         INSERT INTO moravoz_core.users (full_name, email, status)
         VALUES ($1, $2, 'invited')
         RETURNING id, full_name, status`,
        [createInput.fullName, createInput.email],
      );
      user = inserted.rows[0] ?? null;
      if (!user) {
        throw new NotFoundException('Não foi possível criar o usuário.');
      }
    }

    const membershipResult = await executor.query<MembershipRow>(
      `-- invite:membership-by-user-role-unit
       SELECT id, status
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND (unit_id = $4 OR ($4::uuid IS NULL AND unit_id IS NULL))`,
      [tenantId, user.id, createInput.role, effectiveUnitId],
    );
    const membership = membershipResult.rows[0] ?? null;
    if (membership && membership.status === 'active') {
      throw new ConflictException(
        'Esta pessoa já tem acesso a este condomínio com este papel.',
      );
    }
    if (membership && membership.status !== 'invited') {
      // Vínculo suspenso/revogado: o novo convite volta a deixá-lo
      // pendente — a aceitação é que o reativa.
      await executor.query(
        `-- invite:update-membership-invited
         UPDATE moravoz_core.organization_memberships
            SET status = 'invited'
          WHERE id = $1`,
        [membership.id],
      );
    }
    if (!membership) {
      await executor.query(
        `-- invite:insert-membership
         INSERT INTO moravoz_core.organization_memberships
           (tenant_id, user_id, unit_id, role, status)
         VALUES ($1, $2, $3, $4, 'invited')`,
        [tenantId, user.id, effectiveUnitId, createInput.role],
      );
    }

    const token = randomBytes(32).toString('base64url');
    const validUntil = new Date(Date.now() + INVITATION_VALIDITY_MS);
    let insertedInvitation: QueryResult<InvitationRow>;
    try {
      insertedInvitation = await executor.query<InvitationRow>(
        `-- invite:insert-invitation
         INSERT INTO moravoz_core.user_invitations
           (tenant_id, unit_id, user_id, email, full_name, role,
            invited_by, token_hash, valid_until)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, tenant_id, unit_id, user_id, email, full_name,
           role, status, valid_until, created_at, accepted_at`,
        [
          tenantId,
          effectiveUnitId,
          user.id,
          createInput.email,
          createInput.fullName,
          createInput.role,
          invitedBy,
          hashInvitationToken(token),
          validUntil.toISOString(),
        ],
      );
    } catch (error) {
      // Colisão do hash ou do convite pendente (constraint única) —
      // quem convida tenta de novo.
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === '23505'
      ) {
        throw new ConflictException(
          'Não foi possível gerar o convite. Tente novamente.',
        );
      }
      throw error;
    }
    const row = insertedInvitation.rows[0];
    if (!row) {
      throw new NotFoundException('Não foi possível criar o convite.');
    }
    return {
      view: mapInvitationRow({
        ...row,
        organization_name: org.name,
        unit_code: unit ? unit.code : null,
      }),
      token,
      organizationName: org.name,
      existingAccount,
    };
  }

  /**
   * Organização ativa pelo id, ou 404 (inexistente, inativa ou
   * arquivada). A mesma consulta que `createInvitationTx` já usava.
   */
  private async requireActiveOrganization(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<OrganizationRow> {
    const orgResult = await executor.query<OrganizationRow>(
      `-- invite:org-by-id
       SELECT id, name, organization_type, status
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [tenantId],
    );
    const org = orgResult.rows[0];
    if (!org || org.status !== 'active') {
      throw new NotFoundException('Organização não encontrada.');
    }
    return org;
  }

  /**
   * Unidade única da residência (code `UNICA`, tipo `house`).
   * Igual à do serviço de admin: a residência é um só imóvel e a
   * unidade existe desde a criação — quando o convite chega sem
   * unidade (residência criada antes desta regra), cria-se aqui em
   * vez de recusar. Com mais de uma unidade ativa, recusa — a
   * residência é de unidade única por desenho.
   */
  private async ensureSingleResidenceUnit(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<string> {
    const existing = await this.listUnits(executor, organizationId);
    if (existing.length === 1) {
      return (existing[0] as { id: string }).id;
    }
    if (existing.length > 1) {
      throw new ConflictException(
        'A residência tem mais de uma unidade: a residência é de unidade única.',
      );
    }
    const created = await executor.query<{ id: string }>(
      `-- invite:insert-residence-unit
       INSERT INTO moravoz_core.units (tenant_id, code, unit_type, status)
       VALUES ($1, 'UNICA', 'house', 'active')
       RETURNING id`,
      [organizationId],
    );
    const row = created.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new ConflictException(
        'Não foi possível criar a unidade da residência.',
      );
    }
    return row.id;
  }

  /**
   * Só unidades `active` do tenant, ordenadas por bloco e código
   * (sem bloco por último). `block` é o `block_label`, null quando
   * a unidade não tem bloco. Sem migration nova: a tabela
   * `moravoz_core.units` já existe desde a 0001.
   */
  private async listUnits(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<readonly UnitView[]> {
    const result = await executor.query<UnitListRow>(
      `-- invite:list-units
       SELECT id, code, block_label
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND status = 'active'
        ORDER BY block_label ASC NULLS LAST, code ASC, id ASC`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      code: row.code,
      block: row.block_label ?? null,
    }));
  }

  private async listInvitations(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<readonly InvitationView[]> {
    const result = await executor.query<InvitationRow>(
      `-- invite:list
       SELECT i.id AS id,
              i.tenant_id AS tenant_id,
              o.name AS organization_name,
              i.unit_id AS unit_id,
              u.code AS unit_code,
              i.user_id AS user_id,
              i.email AS email,
              i.full_name AS full_name,
              i.role AS role,
              i.status AS status,
              i.valid_until AS valid_until,
              i.created_at AS created_at,
              i.accepted_at AS accepted_at
         FROM moravoz_core.user_invitations i
         JOIN moravoz_core.organizations o ON o.id = i.tenant_id
         LEFT JOIN moravoz_core.units u
           ON u.tenant_id = i.tenant_id AND u.id = i.unit_id
        WHERE i.tenant_id = $1
        ORDER BY i.created_at DESC, i.id DESC`,
      [tenantId],
    );
    return result.rows.map(mapInvitationRow);
  }

  /**
   * Núcleo do reenvio, partilhado pelo dono e pelo tenant (a
   * autorização de quem chama já foi verificada; aqui verifica-se
   * o papel do convite contra `allowedRoles`).
   *
   * - Só convite `pending` (dentro ou fora da validade — fora da
   *   validade é o "expirado" da vista) ou já marcado `expired`
   *   pode ser reenviado: o token roda (o hash antigo é
   *   substituído, o link anterior morre), `valid_until` volta a
   *   agora + 7 dias, o estado fica `pending` e `invited_by`
   *   passa a ser quem reenviou. Aceite/revogado é 409 honesto;
   *   inexistente, de outro imóvel ou id malformado é 404.
   * - Imóvel arquivado/inativo é 404, como nos outros fluxos de
   *   convite (`requireActiveOrganization`) — restaurar o imóvel
   *   primeiro, reenviar depois.
   * - Vínculo: se entretanto foi revogado/suspenso, volta a
   *   `invited` (igual à criação; a aceitação é que o reativa);
   *   se já está `active`, a pessoa já tem acesso e o reenvio é
   *   409; se não existe (removido à mão), cria-se `invited`.
   * - Conta suspensa/arquivada é 409, como na criação.
   * - Limite: 3 reenvios do mesmo convite em 15 min (429). Só
   *   contam reenvios que aconteceram — 404/409 não consomem.
   * - Se um convite `expired` for reenviado depois de já existir
   *   um convite pendente novo para o mesmo email/papel, o índice
   *   único de pendentes recusa e a resposta é 409.
   */
  private async resendInvitationTx(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      invitationId: string;
      resentBy: string;
      allowedRoles: readonly MembershipRole[];
    },
  ): Promise<CreatedInvitation> {
    const { tenantId, invitationId, resentBy, allowedRoles } = input;
    if (!STANDARD_UUID_REGEX.test(invitationId)) {
      throw new NotFoundException('Convite não encontrado.');
    }
    const org = await this.requireActiveOrganization(executor, tenantId);

    const found = await executor.query<InvitationRow>(
      `-- invite:resend-load
       SELECT i.id AS id,
              i.tenant_id AS tenant_id,
              o.name AS organization_name,
              i.unit_id AS unit_id,
              u.code AS unit_code,
              i.user_id AS user_id,
              i.email AS email,
              i.full_name AS full_name,
              i.role AS role,
              i.status AS status,
              i.valid_until AS valid_until,
              i.created_at AS created_at,
              i.accepted_at AS accepted_at
         FROM moravoz_core.user_invitations i
         JOIN moravoz_core.organizations o ON o.id = i.tenant_id
         LEFT JOIN moravoz_core.units u
           ON u.tenant_id = i.tenant_id AND u.id = i.unit_id
        WHERE i.tenant_id = $1 AND i.id = $2`,
      [tenantId, invitationId.toLowerCase()],
    );
    const invitation = found.rows[0];
    if (!invitation) {
      throw new NotFoundException('Convite não encontrado.');
    }
    if (!(allowedRoles as readonly string[]).includes(invitation.role)) {
      throw new ForbiddenException(
        'Este papel só pode ser concedido pelo dono do MoraVoz.',
      );
    }
    if (invitation.status === 'accepted') {
      throw new ConflictException(
        'Este convite já foi aceito — a pessoa já tem acesso.',
      );
    }
    if (invitation.status === 'revoked') {
      throw new ConflictException(
        'Este convite foi revogado. Crie um novo convite.',
      );
    }
    if (invitation.status !== 'pending' && invitation.status !== 'expired') {
      throw new ConflictException(
        'Este convite já não pode ser reenviado. Crie um novo convite.',
      );
    }
    if (typeof invitation.user_id !== 'string') {
      throw new ConflictException(
        'Este convite está incompleto. Crie um novo convite.',
      );
    }

    this.assertResendRateLimit(invitation.id);

    const userResult = await executor.query<UserRow>(
      `-- invite:user-by-id
       SELECT id, status, password_hash
         FROM moravoz_core.users
        WHERE id = $1`,
      [invitation.user_id],
    );
    const user = userResult.rows[0];
    if (!user) {
      throw new ConflictException(
        'Este convite está incompleto. Crie um novo convite.',
      );
    }
    if (user.status === 'suspended' || user.status === 'archived') {
      throw new ConflictException('Não é possível convidar este e-mail.');
    }
    const existingAccount =
      user.status === 'active' && user.password_hash !== null;

    const membershipResult = await executor.query<MembershipRow>(
      `-- invite:membership-by-user-role-unit
       SELECT id, status
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND (unit_id = $4 OR ($4::uuid IS NULL AND unit_id IS NULL))`,
      [tenantId, user.id, invitation.role, invitation.unit_id],
    );
    const membership = membershipResult.rows[0] ?? null;
    if (membership && membership.status === 'active') {
      throw new ConflictException(
        'Esta pessoa já tem acesso a este condomínio com este papel.',
      );
    }
    if (membership && membership.status !== 'invited') {
      await executor.query(
        `-- invite:update-membership-invited
         UPDATE moravoz_core.organization_memberships
            SET status = 'invited'
          WHERE id = $1`,
        [membership.id],
      );
    }
    if (!membership) {
      await executor.query(
        `-- invite:insert-membership
         INSERT INTO moravoz_core.organization_memberships
           (tenant_id, user_id, unit_id, role, status)
         VALUES ($1, $2, $3, $4, 'invited')`,
        [tenantId, user.id, invitation.unit_id, invitation.role],
      );
    }

    const token = randomBytes(32).toString('base64url');
    const validUntil = new Date(Date.now() + INVITATION_VALIDITY_MS);
    let updated: QueryResult<InvitationRow>;
    try {
      updated = await executor.query<InvitationRow>(
        `-- invite:resend-invitation
         UPDATE moravoz_core.user_invitations
            SET token_hash = $3,
                valid_until = $4,
                status = 'pending',
                invited_by = $5
          WHERE tenant_id = $1 AND id = $2
            AND status IN ('pending', 'expired')
          RETURNING id, tenant_id, unit_id, user_id, email, full_name,
            role, status, valid_until, created_at, accepted_at`,
        [
          tenantId,
          invitation.id,
          hashInvitationToken(token),
          validUntil.toISOString(),
          resentBy,
        ],
      );
    } catch (error) {
      // Índice único de pendentes: já há um convite pendente novo
      // para este email/papel (este estava `expired`). Colisão de
      // hash cai aqui também — a resposta honesta é a mesma.
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === '23505'
      ) {
        throw new ConflictException(
          'Já existe um convite pendente para este e-mail e papel.',
        );
      }
      throw error;
    }
    const row = updated.rows[0];
    if (!row) {
      // Corrida: o convite foi aceite/revogado entre a leitura e a
      // escrita.
      throw new ConflictException(
        'Este convite já não pode ser reenviado. Crie um novo convite.',
      );
    }
    this.recordResend(invitation.id);
    return {
      view: mapInvitationRow({
        ...row,
        organization_name: org.name,
        unit_code: invitation.unit_code,
      }),
      token,
      organizationName: org.name,
      existingAccount,
    };
  }

  /** 429 quando o convite já foi reenviado 3 vezes em 15 min. */
  private assertResendRateLimit(invitationId: string): void {
    const now = Date.now();
    const recent = (
      this.resendTimestampsByInvitation.get(invitationId) ?? []
    ).filter((timestamp) => timestamp > now - INVITATION_RESEND_WINDOW_MS);
    if (recent.length >= INVITATION_RESEND_MAX) {
      throw new HttpException(
        'Este convite já foi reenviado várias vezes. Aguarde alguns minutos e tente novamente.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.resendTimestampsByInvitation.set(invitationId, recent);
  }

  private recordResend(invitationId: string): void {
    const now = Date.now();
    const recent = (
      this.resendTimestampsByInvitation.get(invitationId) ?? []
    ).filter((timestamp) => timestamp > now - INVITATION_RESEND_WINDOW_MS);
    recent.push(now);
    this.resendTimestampsByInvitation.set(invitationId, recent);
  }

  /**
   * Auditoria do reenvio pelo dono: mesma tabela do Relatório
   * (`admin_audit_log`, `tenant_id` NULL nas linhas do dono),
   * ação `member_invited` — já aceite pelo CHECK da 0021, sem
   * migration. O `AdminService.insertAudit` é privado e o seu
   * `entityType` não inclui `invitation`, por isso a inserção
   * vive aqui, na mesma transação do reenvio.
   */
  private async insertOwnerResendAudit(
    executor: QueryExecutor,
    input: {
      actorUserId: string;
      actorName: string;
      resent: CreatedInvitation;
    },
  ): Promise<void> {
    const { resent } = input;
    await executor.query(
      `-- invite:insert-owner-audit-log
       INSERT INTO moravoz_core.admin_audit_log
         (actor_user_id, actor_name, actor_role, category, action,
          entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, 'global_admin', 'add', 'member_invited',
               'invitation', $3, $4, $5)`,
      [
        input.actorUserId,
        input.actorName,
        resent.view.id,
        resent.view.fullName,
        `${resent.organizationName} · ${resent.view.fullName} ` +
          `(${resent.view.email}) — ${roleLabel(resent.view.role)}` +
          (resent.view.unitCode
            ? ` · unidade ${resent.view.unitCode}`
            : '') +
          ' · reenvio do convite',
      ],
    );
  }

  /**
   * Revogação lógica (`pending` -> `revoked`), IDEMPOTENTE: revogar
   * um convite já revogado/aceite/expirado responde 200
   * `{revoked: true}` outra vez. Convite inexistente (ou de outro
   * condomínio) responde 404.
   */
  private async revokeInvitationTx(
    executor: QueryExecutor,
    tenantId: string,
    invitationId: string,
  ): Promise<{
    id: string;
    revokedNow: boolean;
    fullName: string;
    email: string;
    role: string;
    unitCode: string | null;
    organizationName: string;
  }> {
    if (!STANDARD_UUID_REGEX.test(invitationId)) {
      throw new NotFoundException('Convite não encontrado.');
    }
    const found = await executor.query<{
      id: string;
      status: string;
      full_name: string;
      email: string;
      role: string;
      unit_code: string | null;
      organization_name: string;
    }>(
      `-- invite:invitation-by-id
       SELECT i.id, i.status, i.full_name, i.email, i.role,
              u.code AS unit_code, o.name AS organization_name
         FROM moravoz_core.user_invitations i
         JOIN moravoz_core.organizations o ON o.id = i.tenant_id
         LEFT JOIN moravoz_core.units u
           ON u.tenant_id = i.tenant_id AND u.id = i.unit_id
        WHERE i.tenant_id = $1 AND i.id = $2`,
      [tenantId, invitationId],
    );
    const row = found.rows[0];
    if (!row) {
      throw new NotFoundException('Convite não encontrado.');
    }
    const updated = await executor.query(
      `-- invite:revoke-invitation
       UPDATE moravoz_core.user_invitations
          SET status = 'revoked'
        WHERE tenant_id = $1 AND id = $2 AND status = 'pending'
        RETURNING id`,
      [tenantId, invitationId],
    );
    return {
      id: row.id,
      revokedNow: updated.rows.length === 1,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      unitCode: row.unit_code,
      organizationName: row.organization_name,
    };
  }
}

function requireOrganizationId(organizationId: string): string {
  if (!STANDARD_UUID_REGEX.test(organizationId)) {
    throw new BadRequestException('Identificador de imóvel inválido.');
  }
  return organizationId.toLowerCase();
}

/**
 * Id de imóvel do reenvio do dono: malformado responde 404, como
 * inexistente (regra do reenvio — um id não-UUID nunca chega à
 * coluna UUID). As outras rotas do dono mantêm o 400 histórico de
 * `requireOrganizationId`.
 */
function requireResendOrganizationId(organizationId: string): string {
  if (!STANDARD_UUID_REGEX.test(organizationId)) {
    throw new NotFoundException('Organização não encontrada.');
  }
  return organizationId.toLowerCase();
}
