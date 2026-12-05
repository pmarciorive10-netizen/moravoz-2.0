import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type { VerifiedAuthSession } from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import type { OrganizationType } from '../admin/admin.types';
import {
  hashInvitationToken,
  isInvitationUsable,
  isValidInvitationTokenFormat,
  isValidUuidFormat,
  isValidVisitorName,
} from './guest-token';

/** Mensagem genérica para convite inválido, expirado ou inexistente. */
export const GENERIC_INVITATION_FAILURE_MESSAGE = 'Convite inválido ou expirado.';

/** Visão pública de um convite válido (o que `GET /guest/invitations/:token` devolve). */
export interface InvitationPublicView {
  readonly organizationName: string;
  readonly organizationSlug: string;
  /**
   * Tipo do imóvel do convite. A página do visitante usa-o para
   * decidir o fluxo: `seasonal_house` abre a página de senha da
   * estadia; os outros tipos abrem a página de chamada ao morador.
   */
  readonly organizationType: OrganizationType;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly status: 'approved';
  readonly expiresAt: string;
}

/** Pedido de visita criado (o que `POST /guest/visits` devolve). */
export interface VisitRequestCreated {
  readonly visitRequestId: string;
  readonly status: 'pending';
  readonly visitorName: string;
  readonly organizationName: string;
  readonly unitCode: string;
  readonly createdAt: string;
}

/**
 * Convite utilizável, já validado (o que o fluxo de chamada precisa para
 * criar uma `call_sessions` a partir do mesmo convite do pedido de
 * visita). O token puro nunca sai daqui: só o hash é usado na consulta.
 */
export interface UsableInvitation {
  readonly invitationId: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly organizationName: string;
  readonly unitCode: string;
}

/** Pedido de visita pendente (o que `GET /guest/visits` devolve). */
export interface PendingVisitView {
  readonly id: string;
  readonly visitorName: string;
  readonly status: 'pending';
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly createdAt: string;
}

/** Morador da unidade de um convite (o que o visitante escolhe). */
export interface UnitResident {
  readonly userId: string;
  readonly fullName: string;
  readonly role: string;
}

interface InvitationLookupRow {
  readonly invitation_id: string;
  readonly tenant_id: string;
  readonly unit_id: string;
  readonly status: string;
  readonly expires_at: Date | string;
  readonly organization_name: string;
  readonly organization_slug: string;
  readonly organization_type: string;
  readonly unit_code: string;
  readonly unit_block: string | null;
}

const INVITATION_LOOKUP_SQL = `
  SELECT i.id AS invitation_id,
         i.tenant_id AS tenant_id,
         i.unit_id AS unit_id,
         i.status AS status,
         i.expires_at AS expires_at,
         o.name AS organization_name,
         o.slug AS organization_slug,
         o.organization_type AS organization_type,
         u.code AS unit_code,
         u.block_label AS unit_block
    FROM moravoz_core.unit_invitations i
    JOIN moravoz_core.organizations o ON o.id = i.tenant_id
    JOIN moravoz_core.units u ON u.tenant_id = i.tenant_id AND u.id = i.unit_id
   WHERE i.activation_token_hash = $1
`;

/**
 * Quem pode atender uma chamada da unidade: vínculos ativos com a
 * unidade, com o utilizador ativo. Moradores primeiro (proprietário,
 * morador, dependente), depois gestão vinculada à unidade; dentro de
 * cada papel, por nome. O visitante só vê nome e papel.
 */
const UNIT_RESIDENTS_SQL = `
  SELECT m.user_id AS user_id,
         u.full_name AS full_name,
         m.role AS role
    FROM moravoz_core.organization_memberships m
    JOIN moravoz_core.users u ON u.id = m.user_id
   WHERE m.tenant_id = $1
     AND m.unit_id = $2
     AND m.status = 'active'
     AND u.status = 'active'
   ORDER BY CASE m.role
              WHEN 'resident_owner' THEN 0
              WHEN 'resident' THEN 1
              WHEN 'dependent' THEN 2
              WHEN 'syndic' THEN 3
              WHEN 'org_admin' THEN 4
              WHEN 'doorman' THEN 5
              ELSE 6
            END,
            u.full_name
`;

interface UnitResidentRow {
  readonly user_id: string;
  readonly full_name: string;
  readonly role: string;
}

/**
 * Convites e pedidos de visita de convidados (fluxo guest).
 *
 * - Os endpoints públicos correm sem tenant nem token, por isso usam o
 *   pool global dedicado (`withGuestPublicOperation`) com consultas
 *   parametrizadas pelo hash do token — ver `DatabaseAccessService`.
 * - A listagem de pedidos pendentes é autenticada e usa a validação de
 *   sessão compatível com o Neon (`AuthSessionService`), igual a
 *   `GET /auth/me`: só o condomínio do utilizador autenticado é visível.
 * - A chamada de voz/vídeo e a abertura do portão NÃO existem nesta
 *   etapa: o pedido fica `pending` até o próximo passo.
 */
@Injectable()
export class GuestService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
  ) {}

  /**
   * Devolve o convite utilizável pelo token, ou `null` quando o convite
   * não existe, não está aprovado ou expirou. É a mesma decisão de
   * `findInvitationByToken`, sem a visão pública: o fluxo de chamada
   * precisa do `tenant_id`, da unidade e do `invitation_id` para criar
   * a `call_sessions` no tenant certo.
   */
  async lookupUsableInvitation(token: string): Promise<UsableInvitation | null> {
    const row = await this.lookupInvitation(token);
    if (
      !row ||
      !isInvitationUsable({ status: row.status, expiresAt: row.expires_at })
    ) {
      return null;
    }
    return {
      invitationId: row.invitation_id,
      tenantId: row.tenant_id,
      unitId: row.unit_id,
      organizationName: row.organization_name,
      unitCode: row.unit_code,
    };
  }

  /** Valida um convite pelo token e devolve a visão pública. */
  async findInvitationByToken(token: string): Promise<InvitationPublicView> {
    const row = await this.lookupInvitation(token);
    if (
      !row ||
      !isInvitationUsable({ status: row.status, expiresAt: row.expires_at })
    ) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    return toInvitationPublicView(row);
  }

  /**
   * Lista quem pode atender uma chamada da unidade do convite — os
   * moradores vinculados à unidade (qualquer papel vinculado à
   * unidade: morador, proprietário, dependente, síndico). Só o nome
   * e o papel: nada de e-mail, telefone ou dados de outros vínculos.
   * O visitante escolhe um deles e a chamada toca só para ele.
   */
  async listUnitResidents(
    token: string,
  ): Promise<{ residents: readonly UnitResident[] }> {
    const row = await this.lookupInvitation(token);
    if (
      !row ||
      !isInvitationUsable({ status: row.status, expiresAt: row.expires_at })
    ) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const residents =
      await this.databaseAccessService.withGuestPublicOperation(
        async (executor: QueryExecutor) => {
          const result = await executor.query(UNIT_RESIDENTS_SQL, [
            row.tenant_id,
            row.unit_id,
          ]);
          return (result.rows as unknown as readonly UnitResidentRow[]).map((resident) => ({
            userId: resident.user_id,
            fullName: resident.full_name,
            role: resident.role,
          }));
        },
      );
    return { residents };
  }

  /**
   * Confirma que um utilizador pode ser o alvo de uma chamada dirigida
   * da unidade: vínculo ativo com a unidade, no mesmo condomínio.
   */
  async isUnitResident(
    tenantId: string,
    unitId: string,
    userId: unknown,
  ): Promise<boolean> {
    if (!isValidUuidFormat(userId)) {
      return false;
    }
    return this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(
          `SELECT 1
             FROM moravoz_core.organization_memberships m
            WHERE m.tenant_id = $1
              AND m.user_id = $2
              AND m.unit_id = $3
              AND m.status = 'active'`,
          [tenantId, userId, unitId],
        );
        return result.rows.length > 0;
      },
    );
  }

  /** Regista um pedido de visita a partir de um convite válido. */
  async createVisitRequest(
    token: string,
    visitorName: unknown,
  ): Promise<VisitRequestCreated> {
    if (!isValidVisitorName(visitorName)) {
      throw new BadRequestException(
        'Informe o seu nome (2 a 80 caracteres).',
      );
    }
    const name = (visitorName as string).trim();
    const row = await this.lookupInvitation(token);
    if (
      !row ||
      !isInvitationUsable({ status: row.status, expiresAt: row.expires_at })
    ) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const created = await this.databaseAccessService.withGuestPublicOperation(
      async (executor) => {
        const result = await executor.query(
          `INSERT INTO moravoz_core.guest_visit_requests
             (tenant_id, invitation_id, visitor_name)
           VALUES ($1, $2, $3)
           RETURNING id, created_at`,
          [row.tenant_id, row.invitation_id, name],
        );
        return result.rows[0] as { id: string; created_at: Date | string };
      },
    );
    return {
      visitRequestId: created.id,
      status: 'pending',
      visitorName: name,
      organizationName: row.organization_name,
      unitCode: row.unit_code,
      createdAt: toIsoString(created.created_at),
    };
  }

  /** Lista os pedidos pendentes do condomínio do utilizador autenticado. */
  async listPendingVisits(rawToken: string): Promise<readonly PendingVisitView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(
          `SELECT v.id AS id,
                  v.visitor_name AS visitor_name,
                  v.status AS status,
                  v.created_at AS created_at,
                  u.code AS unit_code,
                  u.block_label AS unit_block
             FROM moravoz_core.guest_visit_requests v
             JOIN moravoz_core.unit_invitations i
               ON i.tenant_id = v.tenant_id AND i.id = v.invitation_id
             JOIN moravoz_core.units u
               ON u.tenant_id = v.tenant_id AND u.id = i.unit_id
            WHERE v.tenant_id = $1
              AND v.status = 'pending'
            ORDER BY v.created_at DESC`,
          [session.tenantId],
        );
        return (result.rows as unknown as readonly PendingVisitRow[]).map((visit) => ({
          id: visit.id,
          visitorName: visit.visitor_name,
          status: 'pending' as const,
          unitCode: visit.unit_code,
          unitBlock: visit.unit_block,
          createdAt: toIsoString(visit.created_at),
        }));
      },
    );
  }

  private async lookupInvitation(
    token: string,
  ): Promise<InvitationLookupRow | null> {
    if (!isValidInvitationTokenFormat(token)) {
      return null;
    }
    const tokenHash = hashInvitationToken(token);
    return this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(
          INVITATION_LOOKUP_SQL,
          [tokenHash],
        );
        return (result.rows[0] as InvitationLookupRow | undefined) ?? null;
      },
    );
  }
}

interface PendingVisitRow {
  readonly id: string;
  readonly visitor_name: string;
  readonly status: string;
  readonly created_at: Date | string;
  readonly unit_code: string;
  readonly unit_block: string | null;
}

function toInvitationPublicView(row: InvitationLookupRow): InvitationPublicView {
  return {
    organizationName: row.organization_name,
    organizationSlug: row.organization_slug,
    organizationType: row.organization_type as OrganizationType,
    unitCode: row.unit_code,
    unitBlock: row.unit_block,
    status: 'approved',
    expiresAt: toIsoString(row.expires_at),
  };
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
