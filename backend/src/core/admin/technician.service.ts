import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type { VerifiedOwnerSession } from '../auth/auth.types';
import type { QueryExecutor } from '../database/database.types';
import {
  InvitationService,
  buildInvitationUrl,
} from '../invitations/invitation.service';
import type { AuditCategory } from './admin.types';
import {
  requireTechnicianPathId,
  validateAssignTechnicianInput,
  validateRegisterTechnicianInput,
  type TechnicianAssignmentResult,
  type TechnicianAssignmentView,
  type TechnicianUnassignResult,
  type TechnicianView,
} from './technician.types';

/**
 * Técnicos do MoraVoz (passo 4) — página do dono em
 * `/painel/proprietario/tecnicos`, rotas em `/admin/technicians`.
 *
 * O técnico só vê os imóveis que o dono lhe atribuiu: cada
 * atribuição é um vínculo `technician` sem unidade no tenant do
 * imóvel, e o acesso dele é o painel de gestão por imóvel (passo
 * 3, `withTenantAdminSession` passou a aceitar `technician`) mais
 * os convites de moradores e as senhas de acesso desse imóvel —
 * a mesma superfície do `org_admin`, que não tem operações de
 * excluir imóvel/morador/histórico e por isso respeita o modelo
 * da especificação (técnico adiciona moradores/módulos, não apaga
 * condomínios, moradores nem histórico de chamadas). Registar
 * módulos continua a ser do dono (exige identificadores de
 * hardware), como no passo 3. Abrir o portão continua vedado ao
 * técnico (`canOpenGate` não mudou).
 *
 * Só o dono global regista/atribui/desatribui: tudo corre sob
 * `withOwnerValidatedSession`. Um org_admin/síndico/técnico não
 * consegue convidar técnicos — `technician` está em
 * `OWNER_INVITABLE_ROLES` mas fora de `TENANT_INVITABLE_ROLES`.
 *
 * Registo/atribuição (ver `technician.types.ts` para o desenho
 * completo): conta ativa existente ganha o vínculo `active`
 * diretamente, sem convite/email e sem tocar na senha; email novo
 * recebe UM convite de primeiro acesso (no primeiro imóvel da
 * lista) e os restantes imóveis ficam com o vínculo `active` à
 * espera da aceitação — sem conta ativa não há login, por isso
 * nada fica acessível antes de o técnico definir a senha.
 *
 * Desatribuir passa o vínculo a `revoked` (CHECK da migration
 * 0001 já o aceita — sem migration nova), nunca apaga a linha, e
 * revoga convites de técnico pendentes desse imóvel. O acesso cai
 * de imediato: login e validação de sessão exigem vínculo
 * `active` (um access token já emitido continua válido até
 * expirar, como em todo o sistema — a validação no banco de cada
 * pedido do painel rejeita-o na mesma, porque o vínculo já não
 * está `active`).
 *
 * Migration pendente: o CHECK `user_invitations_role_check`
 * (migration 0013) ainda não aceita `technician`, por isso o
 * convite de email novo falha com 409 até a migration 0020 ser
 * aprovada e aplicada (ver `createTechnicianInvitation`). Todo o
 * resto — conta existente, atribuir, desatribuir, painel — já
 * funciona sem migration.
 *
 * Auditoria: cada atribuição/desatribuição escreve no
 * `admin_audit_log` na mesma transação, como ação do dono. Não há
 * ação `technician_*` no CHECK da migration 0010/0014, por isso —
 * como os convites do passo 2 — regista-se `organization_updated`
 * sobre o imóvel, com o detalhe a dizer o que aconteceu
 * (categoria `add` ao atribuir, `remove` ao desatribuir). As ações
 * do próprio técnico dentro do painel têm a lacuna conhecida das
 * ações de admin de tenant: o CHECK de `actor_role` só aceita
 * `global_admin`, por isso não são registadas (exigiria migration
 * nova — decisão futura do Marcio).
 */

interface TechnicianRow {
  user_id: string;
  full_name: string;
  email: string;
  user_status: string;
  tenant_id: string;
  membership_status: string;
  organization_name: string;
  organization_type: string;
  organization_status: string;
}

interface UserRow {
  id: string;
  full_name: string;
  email?: string;
  status: string;
  password_hash: string | null;
}

interface OrganizationRow {
  id: string;
  name: string;
  status: string;
}

interface PendingInvitationEmail {
  readonly toEmail: string;
  readonly toFullName: string;
  readonly organizationName: string;
  readonly invitedByName: string;
  readonly token: string;
}

interface EnsureAssignmentsOutcome {
  readonly userId: string;
  readonly existingAccount: boolean;
  readonly invitationPending: boolean;
  readonly assignedOrganizationIds: string[];
  readonly alreadyAssignedOrganizationIds: string[];
  readonly pendingEmail: PendingInvitationEmail | null;
  readonly invitationUrl: string | null;
}

@Injectable()
export class TechnicianService {
  constructor(
    private readonly authSessionService: AuthSessionService,
    private readonly invitationService: InvitationService,
  ) {}

  /**
   * Técnicos com pelo menos um vínculo não revogado, com os
   * imóveis atribuídos. Quem ficou sem nenhum imóvel (tudo
   * desatribuído) sai da lista — o histórico fica no Relatório e
   * registar o mesmo email outra vez reativa os vínculos.
   */
  async listTechnicians(
    rawToken: string,
  ): Promise<readonly TechnicianView[]> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor) => this.readTechnicians(executor, null),
    );
  }

  /**
   * Regista um técnico (email + nome + imóveis). Se o email já for
   * de um técnico, equivale a atribuir-lhe mais imóveis.
   */
  async registerTechnician(
    rawToken: string,
    body: unknown,
  ): Promise<TechnicianAssignmentResult> {
    const input = validateRegisterTechnicianInput(body);
    const outcome = await this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const ensured = await this.ensureAssignments(executor, session, {
          email: input.email,
          fullName: input.fullName,
          organizationIds: input.organizationIds,
        });
        const technician = await this.readTechnician(executor, ensured.userId);
        return { ensured, technician };
      },
    );
    return this.finishAssignment(outcome.ensured, outcome.technician);
  }

  /** Atribui imóveis adicionais a um técnico já registado. */
  async assignProperties(
    rawToken: string,
    userId: string,
    body: unknown,
  ): Promise<TechnicianAssignmentResult> {
    const technicianId = requireTechnicianPathId(userId, 'Técnico');
    const input = validateAssignTechnicianInput(body);
    const outcome = await this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const user = await this.requireTechnicianUser(executor, technicianId);
        const ensured = await this.ensureAssignments(executor, session, {
          email: user.email ?? '',
          fullName: user.full_name,
          organizationIds: input.organizationIds,
        });
        const technician = await this.readTechnician(executor, ensured.userId);
        return { ensured, technician };
      },
    );
    return this.finishAssignment(outcome.ensured, outcome.technician);
  }

  /**
   * Desatribui um imóvel: vínculo `revoked` (nunca apagado) +
   * convites de técnico pendentes desse imóvel revogados, com
   * auditoria. Repetir o pedido é idempotente.
   */
  async unassignProperty(
    rawToken: string,
    userId: string,
    organizationId: string,
  ): Promise<TechnicianUnassignResult> {
    const technicianId = requireTechnicianPathId(userId, 'Técnico');
    const tenantId = requireTechnicianPathId(organizationId, 'Imóvel');
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const user = await this.requireTechnicianUser(executor, technicianId);
        const org = await this.readOrganization(executor, tenantId);
        if (!org) {
          throw new NotFoundException('Imóvel não encontrado.');
        }
        const membership = await this.readMembership(
          executor,
          tenantId,
          technicianId,
        );
        if (!membership) {
          throw new NotFoundException(
            'Este técnico não está atribuído a este imóvel.',
          );
        }
        if (membership.status === 'revoked') {
          return {
            unassigned: true as const,
            alreadyRevoked: true,
            needsNewInvitation: false,
          };
        }
        await executor.query(
          `-- admin:update-technician-membership-status
           UPDATE moravoz_core.organization_memberships
              SET status = $2
            WHERE id = $1`,
          [membership.id, 'revoked'],
        );
        // Um convite de técnico ainda pendente deste imóvel deixaria
        // de fazer sentido: aceitar recriaria o acesso que o dono
        // acabou de retirar (`acceptInvite` recria o vínculo ativo
        // quando ele já não está `invited`).
        await executor.query(
          `-- admin:revoke-technician-invitations
           UPDATE moravoz_core.user_invitations
              SET status = 'revoked'
            WHERE tenant_id = $1
              AND user_id = $2
              AND role = 'technician'
              AND status = 'pending'
            RETURNING id`,
          [tenantId, technicianId],
        );
        await this.insertAudit(executor, session, {
          category: 'remove',
          organizationId: tenantId,
          organizationName: org.name,
          details:
            `Técnico ${user.full_name} (${user.email ?? ''}) removido do imóvel` +
            ' — acesso revogado.',
        });
        // Técnico que ainda não fez o primeiro acesso e ficou sem
        // convite pendente, mas com outros imóveis: sem um convite
        // novo nunca define a senha. A página avisa o dono (atribuir
        // um imóvel gera o convite outra vez).
        let needsNewInvitation = false;
        if (user.status !== 'active' || user.password_hash === null) {
          const remaining = await this.readTechnicians(executor, technicianId);
          const hasAssignments = remaining.some(
            (technician) => technician.assignments.length > 0,
          );
          if (hasAssignments) {
            needsNewInvitation = !(await this.hasPendingInvitation(
              executor,
              technicianId,
            ));
          }
        }
        return {
          unassigned: true as const,
          alreadyRevoked: false,
          needsNewInvitation,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // Registo/atribuição (núcleo partilhado)
  // -------------------------------------------------------------------------

  private async ensureAssignments(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    input: {
      email: string;
      fullName: string;
      organizationIds: readonly string[];
    },
  ): Promise<EnsureAssignmentsOutcome> {
    const organizations: OrganizationRow[] = [];
    for (const organizationId of input.organizationIds) {
      const org = await this.readOrganization(executor, organizationId);
      if (!org || org.status !== 'active') {
        throw new NotFoundException('Imóvel não encontrado ou inativo.');
      }
      organizations.push(org);
    }

    let user = await this.readUserByEmail(executor, input.email);
    if (user && (user.status === 'suspended' || user.status === 'archived')) {
      throw new ConflictException(
        'Não é possível cadastrar este e-mail como técnico.',
      );
    }
    const existingAccount =
      user !== null && user.status === 'active' && user.password_hash !== null;

    const assigned: string[] = [];
    const alreadyAssigned: string[] = [];
    let invitationPending = false;
    let pendingEmail: PendingInvitationEmail | null = null;
    let invitationUrl: string | null = null;
    let inviteOrganizationId: string | null = null;

    if (existingAccount && user) {
      // Conta ativa: vínculo direto, sem convite, sem email, sem
      // tocar na senha nem nas sessões.
      for (const org of organizations) {
        const changed = await this.upsertActiveMembership(
          executor,
          org.id,
          user.id,
        );
        (changed ? assigned : alreadyAssigned).push(org.id);
      }
    } else if (user && (await this.hasPendingInvitation(executor, user.id))) {
      // Já há um convite de primeiro acesso a caminho (de técnico ou
      // de morador): aceitar esse convite define a senha e desbloqueia
      // todos os vínculos. Não se envia um segundo email.
      invitationPending = true;
      for (const org of organizations) {
        const changed = await this.upsertActiveMembership(
          executor,
          org.id,
          user.id,
        );
        (changed ? assigned : alreadyAssigned).push(org.id);
      }
    } else {
      // Email novo (ou conta `invited` sem convite pendente — ex.:
      // o convite expirou ou o imóvel do convite foi desatribuído):
      // UM convite, no primeiro imóvel da lista; os restantes ficam
      // com o vínculo `active` à espera da aceitação.
      const inviteOrg = organizations[0] as OrganizationRow;
      inviteOrganizationId = inviteOrg.id;
      if (user) {
        // `createInvitationInTransaction` recusa vínculo já `active`
        // (409). Esse estado só existe quando o dono desatribuiu o
        // imóvel do convite antes da aceitação e volta a atribuir:
        // o vínculo volta a `invited` e o convite novo reativa-o.
        const membership = await this.readMembership(
          executor,
          inviteOrg.id,
          user.id,
        );
        if (membership && membership.status === 'active') {
          await executor.query(
            `-- admin:update-technician-membership-status
             UPDATE moravoz_core.organization_memberships
                SET status = $2
              WHERE id = $1`,
            [membership.id, 'invited'],
          );
        }
      }
      const created = await this.createTechnicianInvitation(executor, {
        tenantId: inviteOrg.id,
        email: input.email,
        fullName: input.fullName,
        invitedBy: session.userId,
      });
      invitationUrl = buildInvitationUrl(created.token);
      const extraCount = organizations.length - 1;
      pendingEmail = {
        toEmail: input.email,
        toFullName: input.fullName,
        organizationName:
          extraCount > 0
            ? `${inviteOrg.name} e mais ${extraCount} ${extraCount === 1 ? 'imóvel' : 'imóveis'}`
            : inviteOrg.name,
        invitedByName: await this.readActorName(executor, session),
        token: created.token,
      };
      assigned.push(inviteOrg.id);
      // O utilizador pode ter sido criado agora pelo convite.
      user = await this.readUserByEmail(executor, input.email);
      if (!user) {
        throw new NotFoundException('Não foi possível cadastrar o técnico.');
      }
      for (const org of organizations.slice(1)) {
        const changed = await this.upsertActiveMembership(
          executor,
          org.id,
          user.id,
        );
        (changed ? assigned : alreadyAssigned).push(org.id);
      }
    }

    if (!user) {
      throw new NotFoundException('Não foi possível cadastrar o técnico.');
    }

    for (const org of organizations) {
      if (!assigned.includes(org.id)) continue;
      const detail =
        org.id === inviteOrganizationId
          ? ' — convite de primeiro acesso criado.'
          : existingAccount
            ? '.'
            : ' — acesso após o primeiro acesso.';
      await this.insertAudit(executor, session, {
        category: 'add',
        organizationId: org.id,
        organizationName: org.name,
        details:
          `Técnico ${input.fullName} (${input.email}) atribuído ao imóvel` +
          detail,
      });
    }

    return {
      userId: user.id,
      existingAccount,
      invitationPending,
      assignedOrganizationIds: assigned,
      alreadyAssignedOrganizationIds: alreadyAssigned,
      pendingEmail,
      invitationUrl,
    };
  }

  /**
   * Convite de primeiro acesso do técnico, pelo fluxo existente.
   *
   * NOTA (2026-12-11): o CHECK `user_invitations_role_check` da
   * migration 0013 ainda não aceita o papel `technician` — foi
   * escrito quando o técnico não era convidável. Alargar o CHECK
   * exige uma migration nova (0020), que aguarda aprovação do
   * Marcio; até lá, registar um técnico com email NOVO falha aqui
   * com 409 legível (a transação faz rollback — nada fica criado),
   * em vez de um 500 opaco. Conta existente não passa por aqui e
   * funciona já. Depois da migration, este catch fica inofensivo.
   */
  private async createTechnicianInvitation(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      email: string;
      fullName: string;
      invitedBy: string;
    },
  ) {
    try {
      return await this.invitationService.createInvitationInTransaction(
        executor,
        {
          tenantId: input.tenantId,
          input: {
            email: input.email,
            fullName: input.fullName,
            role: 'technician',
            unitId: null,
          },
          invitedBy: input.invitedBy,
        },
      );
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === '23514'
      ) {
        throw new ConflictException(
          'O banco de dados ainda não aceita convites de técnico ' +
            '(migração pendente de aprovação). Cadastre o técnico ' +
            'com um email que já tenha conta MoraVoz, ou aguarde a ' +
            'migração.',
        );
      }
      throw error;
    }
  }

  /**
   * Envia o email do convite DEPOIS do commit (como os convites do
   * cadastro de imóvel, passo 2) e monta a resposta. Sem convite
   * novo, `emailSent` é `false` e `invitationUrl` é `null` — nunca
   * se diz que um email saiu quando não saiu.
   */
  private async finishAssignment(
    ensured: EnsureAssignmentsOutcome,
    technician: TechnicianView,
  ): Promise<TechnicianAssignmentResult> {
    let emailSent = false;
    if (ensured.pendingEmail) {
      const result = await this.invitationService.sendInvitationEmail({
        toEmail: ensured.pendingEmail.toEmail,
        toFullName: ensured.pendingEmail.toFullName,
        organizationName: ensured.pendingEmail.organizationName,
        invitedByName: ensured.pendingEmail.invitedByName,
        role: 'technician',
        token: ensured.pendingEmail.token,
        existingAccount: false,
      });
      emailSent = result.sent;
    }
    return {
      technician,
      existingAccount: ensured.existingAccount,
      invitationUrl: ensured.invitationUrl,
      emailSent,
      invitationPending: ensured.invitationPending,
      assignedOrganizationIds: ensured.assignedOrganizationIds,
      alreadyAssignedOrganizationIds: ensured.alreadyAssignedOrganizationIds,
    };
  }

  // -------------------------------------------------------------------------
  // Leituras e escritas pequenas
  // -------------------------------------------------------------------------

  private async readTechnicians(
    executor: QueryExecutor,
    userId: string | null,
  ): Promise<TechnicianView[]> {
    const result = await executor.query<TechnicianRow>(
      `-- admin:list-technicians
       SELECT u.id AS user_id,
              u.full_name AS full_name,
              u.email AS email,
              u.status AS user_status,
              m.tenant_id AS tenant_id,
              m.status AS membership_status,
              o.name AS organization_name,
              o.organization_type AS organization_type,
              o.status AS organization_status
         FROM moravoz_core.organization_memberships m
         JOIN moravoz_core.users u ON u.id = m.user_id
         JOIN moravoz_core.organizations o ON o.id = m.tenant_id
        WHERE m.role = 'technician'
          AND m.unit_id IS NULL
          AND m.status <> 'revoked'
          AND ($1::uuid IS NULL OR u.id = $1)
        ORDER BY u.full_name, u.email, o.name`,
      [userId],
    );
    const byUser = new Map<string, TechnicianView>();
    for (const row of result.rows) {
      let technician = byUser.get(row.user_id);
      if (!technician) {
        technician = {
          userId: row.user_id,
          fullName: row.full_name,
          email: row.email,
          status: row.user_status,
          assignments: [],
        };
        byUser.set(row.user_id, technician);
      }
      (technician.assignments as TechnicianAssignmentView[]).push({
        organizationId: row.tenant_id,
        organizationName: row.organization_name,
        organizationType: row.organization_type,
        organizationStatus: row.organization_status,
        membershipStatus: row.membership_status,
      });
    }
    return [...byUser.values()];
  }

  private async readTechnician(
    executor: QueryExecutor,
    userId: string,
  ): Promise<TechnicianView> {
    const technicians = await this.readTechnicians(executor, userId);
    const technician = technicians[0];
    if (!technician) {
      throw new NotFoundException('Técnico não encontrado.');
    }
    return technician;
  }

  /**
   * Utilizador que já é (ou já foi) técnico. Atribuir/desatribuir
   * por id não serve para dar o papel a quem nunca foi registado —
   * isso faz-se pelo registo (email + imóveis).
   */
  private async requireTechnicianUser(
    executor: QueryExecutor,
    userId: string,
  ): Promise<UserRow> {
    const result = await executor.query<UserRow>(
      `-- admin:technician-user
       SELECT id, full_name, email, status, password_hash
         FROM moravoz_core.users
        WHERE id = $1`,
      [userId],
    );
    const user = result.rows[0];
    if (!user) {
      throw new NotFoundException('Técnico não encontrado.');
    }
    const membership = await executor.query<{ id: string }>(
      `-- admin:technician-has-membership
       SELECT id
         FROM moravoz_core.organization_memberships
        WHERE user_id = $1
          AND role = 'technician'
          AND unit_id IS NULL
        LIMIT 1`,
      [userId],
    );
    if (membership.rows.length === 0) {
      throw new NotFoundException('Técnico não encontrado.');
    }
    return user;
  }

  private async readUserByEmail(
    executor: QueryExecutor,
    email: string,
  ): Promise<UserRow | null> {
    const result = await executor.query<UserRow>(
      `-- invite:user-by-email
       SELECT id, full_name, status, password_hash
         FROM moravoz_core.users
        WHERE email = $1`,
      [email],
    );
    return result.rows[0] ?? null;
  }

  private async readOrganization(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<OrganizationRow | null> {
    const result = await executor.query<OrganizationRow>(
      `-- admin:technician-organization
       SELECT id, name, status
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [organizationId],
    );
    return result.rows[0] ?? null;
  }

  private async readMembership(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
  ): Promise<{ id: string; status: string } | null> {
    const result = await executor.query<{ id: string; status: string }>(
      `-- admin:technician-membership
       SELECT id, status
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = 'technician'
          AND unit_id IS NULL`,
      [tenantId, userId],
    );
    return result.rows[0] ?? null;
  }

  private async hasPendingInvitation(
    executor: QueryExecutor,
    userId: string,
  ): Promise<boolean> {
    const result = await executor.query<{ id: string }>(
      `-- admin:technician-pending-invitation
       SELECT id
         FROM moravoz_core.user_invitations
        WHERE user_id = $1
          AND status = 'pending'
          AND valid_until > now()
        LIMIT 1`,
      [userId],
    );
    return result.rows.length > 0;
  }

  /**
   * Vínculo `technician` ativo no imóvel: cria, ou reativa a linha
   * existente (`invited`/`suspended`/`revoked` → `active`).
   * Devolve `false` quando já estava ativo (nada mudou).
   */
  private async upsertActiveMembership(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
  ): Promise<boolean> {
    const membership = await this.readMembership(executor, tenantId, userId);
    if (membership) {
      if (membership.status === 'active') return false;
      await executor.query(
        `-- admin:update-technician-membership-status
         UPDATE moravoz_core.organization_memberships
            SET status = $2
          WHERE id = $1`,
        [membership.id, 'active'],
      );
      return true;
    }
    try {
      await executor.query(
        `-- admin:insert-technician-membership
         INSERT INTO moravoz_core.organization_memberships
           (tenant_id, user_id, unit_id, role, status)
         VALUES ($1, $2, NULL, 'technician', 'active')
         RETURNING id`,
        [tenantId, userId],
      );
      return true;
    } catch (error) {
      // Corrida com outro pedido do dono: a linha nasceu entretanto
      // (índice único parcial) — relê e reativa se preciso.
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === '23505'
      ) {
        const raced = await this.readMembership(executor, tenantId, userId);
        if (raced && raced.status !== 'active') {
          await executor.query(
            `-- admin:update-technician-membership-status
             UPDATE moravoz_core.organization_memberships
                SET status = $2
              WHERE id = $1`,
            [raced.id, 'active'],
          );
          return true;
        }
        return false;
      }
      throw error;
    }
  }

  /** Nome do dono para o email de convite e para a auditoria. */
  private async readActorName(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
  ): Promise<string> {
    const actor = await executor.query<{ full_name?: unknown }>(
      `-- admin:actor-name
       SELECT full_name FROM moravoz_core.users WHERE id = $1`,
      [session.userId],
    );
    return typeof actor.rows[0]?.full_name === 'string' &&
      actor.rows[0].full_name.trim().length > 0
      ? actor.rows[0].full_name.trim()
      : 'Administrador global';
  }

  /**
   * Auditoria da ação do dono, na mesma transação (mesmo padrão do
   * `AdminService.insertAudit`). Sem ação `technician_*` no CHECK
   * da migration 0010/0014: `organization_updated` sobre o imóvel,
   * com o detalhe a explicar — como os convites do passo 2.
   */
  private async insertAudit(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    entry: {
      category: AuditCategory;
      organizationId: string;
      organizationName: string;
      details: string;
    },
  ): Promise<void> {
    const actorName = await this.readActorName(executor, session);
    await executor.query(
      `-- admin:insert-audit-log
       INSERT INTO moravoz_core.admin_audit_log
         (actor_user_id, actor_name, actor_role, category, action,
          entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, 'global_admin', $3, 'organization_updated',
               'organization', $4, $5, $6)`,
      [
        session.userId,
        actorName,
        entry.category,
        entry.organizationId,
        entry.organizationName.slice(0, 160),
        entry.details.slice(0, 1000),
      ],
    );
  }
}
