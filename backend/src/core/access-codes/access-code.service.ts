import { randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type {
  MembershipRole,
  VerifiedAuthSession,
  VerifiedOwnerSession,
} from '../auth/auth.types';
import { hashPassword, verifyPassword } from '../auth/password-hash';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { GateService, type GateOpenResult } from '../gate/gate.service';
import {
  GENERIC_INVITATION_FAILURE_MESSAGE,
  GuestService,
} from '../guest/guest.service';
import { AccessCodeRateLimiter } from './access-code-rate-limiter';
import {
  insertTenantAudit,
  type TenantAuditActorRole,
} from '../audit/audit-log';
import {
  validateCreateAccessCodeInput,
  validateUpdateAccessCodeInput,
  type AccessCodeCreatedView,
  type AccessCodeKind,
  type AccessCodeView,
  type SeasonalEntrySource,
  type SeasonalEntryView,
  type UpdateAccessCodeInput,
} from './access-code.types';

/** Mensagem genérica para senha errada, expirada ou revogada (sem enumeração). */
export const GENERIC_ACCESS_CODE_FAILURE_MESSAGE = 'Código inválido ou expirado.';

/**
 * Papéis de tenant que podem gerir senhas de acesso no app do morador.
 * O técnico entrou no passo 4 (gere os imóveis atribuídos pelo dono,
 * incluindo as senhas da casa de temporada) — a mesma superfície do
 * org_admin no painel por imóvel.
 */
export const ACCESS_CODE_MANAGE_ROLES: readonly MembershipRole[] = [
  'resident_owner',
  'org_admin',
  'syndic',
  'technician',
] as const;

/** Resposta de `POST /guest/access-code/open` (abertura aceite). */
export interface GuestAccessCodeOpenResult extends GateOpenResult {
  /**
   * `true` quando a senha foi aceite e o comando de abertura foi
   * emitido/registado. A abertura FÍSICA só aconteceu quando
   * `result` é `dispatched` — sem hardware ligado, `result` é
   * `device_offline` e o portão NÃO abriu, apesar de `opened: true`.
   * O frontend tem de ler `result`/`status` para dizer ao hóspede
   * se o portão abriu de facto.
   */
  readonly opened: true;
}

interface AccessCodeRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly unit_id: string;
  readonly unit_code: string;
  readonly label: string;
  readonly kind: string;
  readonly status: string;
  readonly valid_from: Date | string;
  readonly valid_until: Date | string;
  readonly created_at: Date | string;
  readonly last_used_at: Date | string | null;
  readonly use_count: number | string;
}

interface AccessCodeHashRow {
  readonly id: string;
  readonly code_hash: string;
}

interface UnitRow {
  readonly id: string;
  readonly code: string;
}

interface SeasonalEntryRow {
  readonly id: string;
  readonly executed_at: Date | string;
  readonly trigger_source: string;
  readonly result: string;
  readonly result_code: string | null;
  readonly gate_device_id: string;
  readonly gate_device_name: string | null;
  readonly gate_device_code: string | null;
  readonly triggered_by_user_id: string | null;
  readonly actor_name: string | null;
  readonly call_session_id: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Detalhe de auditoria de uma edição de senha. Sem migration nova o
 * CHECK de `admin_audit_log.action` (0021) não aceita
 * `access_code_updated`, por isso a edição regista-se na categoria
 * `edit` reutilizando `access_code_created`, com os detalhes a
 * dizerem «Senha editada: …» — o mesmo padrão de dobrar o evento
 * no vocabulário existente que o teste de portão usa
 * (`gate_device_updated` + «Teste de portão: …»). A correção
 * definitiva é uma migration que adicione `access_code_updated`
 * (e o rótulo no Relatório web); até lá, categoria+detalhes são a
 * verdade e o rótulo da ação fica imperfeito.
 */
function describeAccessCodeEdit(
  orgName: string,
  before: AccessCodeView,
  after: AccessCodeView,
): string {
  const changes: string[] = [];
  if (before.label !== after.label) {
    changes.push(`rótulo «${before.label}» → «${after.label}»`);
  }
  if (before.kind !== after.kind) {
    changes.push(
      `tipo ${before.kind === 'guest' ? 'Hóspede' : 'Visitante'} → ` +
        `${after.kind === 'guest' ? 'Hóspede' : 'Visitante'}`,
    );
  }
  if (before.validFrom !== after.validFrom) {
    changes.push(`início ${before.validFrom} → ${after.validFrom}`);
  }
  if (before.validUntil !== after.validUntil) {
    changes.push(`fim ${before.validUntil} → ${after.validUntil}`);
  }
  return (
    `Senha editada: ${orgName} · ${after.unitCode} · ${after.label}` +
    (changes.length > 0 ? ` · ${changes.join('; ')}` : ' · sem alterações')
  );
}

interface AuditInsert {
  readonly category: 'add' | 'edit' | 'remove';
  readonly action: 'access_code_created' | 'access_code_revoked';
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
}

const ACCESS_CODE_SELECT = `
  SELECT ac.id AS id,
         ac.tenant_id AS tenant_id,
         ac.unit_id AS unit_id,
         u.code AS unit_code,
         ac.label AS label,
         ac.kind AS kind,
         ac.status AS status,
         ac.valid_from AS valid_from,
         ac.valid_until AS valid_until,
         ac.created_at AS created_at,
         ac.last_used_at AS last_used_at,
         ac.use_count AS use_count
    FROM moravoz_core.access_codes ac
    JOIN moravoz_core.units u
      ON u.tenant_id = ac.tenant_id AND u.id = ac.unit_id`;

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toCount(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapAccessCodeRow(row: AccessCodeRow): AccessCodeView {
  return {
    id: row.id,
    organizationId: row.tenant_id,
    unitId: row.unit_id,
    unitCode: row.unit_code,
    label: row.label,
    kind: row.kind as AccessCodeKind,
    status: row.status as AccessCodeView['status'],
    validFrom: toIsoString(row.valid_from),
    validUntil: toIsoString(row.valid_until),
    createdAt: toIsoString(row.created_at),
    lastUsedAt:
      row.last_used_at === null ? null : toIsoString(row.last_used_at),
    useCount: toCount(row.use_count),
  };
}

/**
 * Senhas de acesso da casa de temporada.
 *
 * - `POST /guest/access-code/open` (público, rate-limited): o hóspede
 *   resolve o convite fixo da casa e digita a senha da estadia. A
 *   senha é verificada em Node com scrypt (nunca em SQL) contra os
 *   códigos ativos da unidade dentro da janela de validade; a abertura
 *   é despachada pelo MESMO caminho de `POST /gate/open`
 *   (`GateService.dispatchGuestAccessCodeCommand`, origem
 *   `guest_access_code`) e fica registada em `gate_access_logs`.
 *   Sem hardware, a resposta honesta é `device_offline`.
 * - `/admin/organizations/:id/access-codes` (dono global): gerir as
 *   senhas de um imóvel, com auditoria no Relatório.
 * - `/mobile/access-codes` (sessão de tenant, papéis de gestão):
 *   gerir as senhas do próprio condomínio/casa no app.
 *
 * Segurança: a senha em claro só existe na resposta de criação; o
 * hash scrypt nunca sai do banco; senha errada/expirada/revogada
 * responde sempre o mesmo 401 genérico, e cada tentativa falhada
 * gasta o mesmo custo de scrypt (sem distinguir por tempo se a
 * unidade tem senhas ou não).
 */
@Injectable()
export class AccessCodeService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly guestService: GuestService,
    private readonly gateService: GateService,
    private readonly accessCodeRateLimiter: AccessCodeRateLimiter,
  ) {}

  // -------------------------------------------------------------------------
  // Abertura pública por senha (hóspede)
  // -------------------------------------------------------------------------

  async openWithAccessCode(
    invitationToken: string,
    code: string,
    clientIp: string,
  ): Promise<GuestAccessCodeOpenResult> {
    // O rate-limit conta ANTES de qualquer validação: nem o convite
    // nem a senha podem ser enumerados por força bruta.
    this.accessCodeRateLimiter.check(clientIp, invitationToken);
    const invitation =
      await this.guestService.lookupUsableInvitation(invitationToken);
    if (!invitation) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const gateResult =
      await this.databaseAccessService.withGuestPublicOperation(
        async (executor) => {
          const candidates = await executor.query<AccessCodeHashRow>(
            `-- access-code:list-active-for-unit
             SELECT id, code_hash
               FROM moravoz_core.access_codes
              WHERE tenant_id = $1
                AND unit_id = $2
                AND status = 'active'
                AND valid_from <= now()
                AND valid_until >= now()
              ORDER BY created_at DESC, id DESC`,
            [invitation.tenantId, invitation.unitId],
          );
          let matchedId: string | null = null;
          for (const row of candidates.rows) {
            if (await verifyPassword(code, row.code_hash)) {
              matchedId = row.id;
              break;
            }
          }
          if (!matchedId) {
            // Sem código válido, gasta-se o mesmo custo de scrypt com
            // um hash ausente: não se distingue por tempo se a unidade
            // tem senhas, se a senha está errada ou se expirou.
            await verifyPassword(code, null);
            throw new UnauthorizedException(
              GENERIC_ACCESS_CODE_FAILURE_MESSAGE,
            );
          }
          const dispatched =
            await this.gateService.dispatchGuestAccessCodeCommand(
              executor,
              invitation.tenantId,
            );
          await executor.query(
            `-- access-code:mark-used
             UPDATE moravoz_core.access_codes
                SET last_used_at = now(), use_count = use_count + 1
              WHERE tenant_id = $1 AND id = $2`,
            [invitation.tenantId, matchedId],
          );
          return dispatched;
        },
      );
    return { ...gateResult, opened: true as const };
  }

  // -------------------------------------------------------------------------
  // Gestão pelo dono (painel do proprietário)
  // -------------------------------------------------------------------------

  async listAccessCodesForOwner(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly AccessCodeView[]> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor) => {
        await this.requireActiveOrganization(executor, organizationId);
        return this.listAccessCodes(executor, organizationId);
      },
    );
  }

  async createAccessCodeForOwner(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<AccessCodeCreatedView> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        // O corpo só é validado DEPOIS da sessão do dono (401 primeiro).
        const input = validateCreateAccessCodeInput(body);
        const org = await this.requireActiveOrganization(
          executor,
          organizationId,
        );
        const unit = await this.resolveUnitForOwner(
          executor,
          organizationId,
          input.unitId,
        );
        const created = await this.insertAccessCode(executor, {
          tenantId: organizationId,
          unit,
          label: input.label,
          kind: input.kind,
          validFrom: input.validFrom,
          validUntil: input.validUntil,
          createdBy: session.userId,
        });
        await this.insertOwnerAudit(executor, session, {
          category: 'add',
          action: 'access_code_created',
          entityId: created.id,
          entityName: created.label,
          details:
            `${org.name} · ${unit.code} · ` +
            `${created.kind === 'guest' ? 'Hóspede' : 'Visitante'} · ` +
            `válida de ${created.validFrom} a ${created.validUntil}`,
        });
        return created;
      },
    );
  }

  async revokeAccessCodeForOwner(
    rawToken: string,
    organizationId: string,
    codeId: string,
  ): Promise<{ revoked: true }> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const org = await this.requireActiveOrganization(
          executor,
          organizationId,
        );
        const revoked = await this.revokeAccessCode(
          executor,
          organizationId,
          codeId,
        );
        await this.insertOwnerAudit(executor, session, {
          category: 'remove',
          action: 'access_code_revoked',
          entityId: revoked.id,
          entityName: revoked.label,
          details: `${org.name} · ${revoked.unitCode} · ${revoked.label}`,
        });
        return { revoked: true as const };
      },
    );
  }

  async updateAccessCodeForOwner(
    rawToken: string,
    organizationId: string,
    codeId: string,
    body: unknown,
  ): Promise<AccessCodeView> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const input = validateUpdateAccessCodeInput(body);
        const org = await this.requireActiveOrganization(
          executor,
          organizationId,
        );
        const { before, after } = await this.updateAccessCode(
          executor,
          organizationId,
          codeId,
          input,
        );
        await this.insertOwnerAudit(executor, session, {
          category: 'edit',
          action: 'access_code_created',
          entityId: after.id,
          entityName: after.label,
          details: describeAccessCodeEdit(org.name, before, after),
        });
        return after;
      },
    );
  }

  // -------------------------------------------------------------------------
  // Gestão no app (morador-proprietário, org_admin, síndico)
  // -------------------------------------------------------------------------

  async listAccessCodesForMobile(
    rawToken: string,
  ): Promise<readonly AccessCodeView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        return this.listAccessCodes(executor, session.tenantId);
      },
    );
  }

  async createAccessCodeForMobile(
    rawToken: string,
    body: unknown,
  ): Promise<AccessCodeCreatedView> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        // O corpo só é validado DEPOIS da sessão (401/403 primeiro).
        const input = validateCreateAccessCodeInput(body);
        const unit = await this.resolveUnitForMobile(
          executor,
          session,
          input.unitId,
        );
        const created = await this.insertAccessCode(executor, {
          tenantId: session.tenantId,
          unit,
          label: input.label,
          kind: input.kind,
          validFrom: input.validFrom,
          validUntil: input.validUntil,
          createdBy: session.userId,
        });
        const org = await this.requireActiveOrganization(
          executor,
          session.tenantId,
        );
        await insertTenantAudit(executor, {
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
          category: 'add',
          action: 'access_code_created',
          entityType: 'access_code',
          entityId: created.id,
          entityName: created.label,
          details:
            `${org.name} · ${unit.code} · ` +
            `${created.kind === 'guest' ? 'Hóspede' : 'Visitante'} · ` +
            `válida de ${created.validFrom} a ${created.validUntil}`,
        });
        return created;
      },
    );
  }

  async revokeAccessCodeForMobile(
    rawToken: string,
    codeId: string,
  ): Promise<{ revoked: true }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        const revoked = await this.revokeAccessCode(
          executor,
          session.tenantId,
          codeId,
        );
        const org = await this.requireActiveOrganization(
          executor,
          session.tenantId,
        );
        await insertTenantAudit(executor, {
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
          category: 'remove',
          action: 'access_code_revoked',
          entityType: 'access_code',
          entityId: revoked.id,
          entityName: revoked.label,
          details: `${org.name} · ${revoked.unitCode} · ${revoked.label}`,
        });
        return { revoked: true as const };
      },
    );
  }

  async updateAccessCodeForMobile(
    rawToken: string,
    codeId: string,
    body: unknown,
  ): Promise<AccessCodeView> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        // O corpo só é validado DEPOIS da sessão (401/403 primeiro).
        const input = validateUpdateAccessCodeInput(body);
        const { before, after } = await this.updateAccessCode(
          executor,
          session.tenantId,
          codeId,
          input,
        );
        const org = await this.requireActiveOrganization(
          executor,
          session.tenantId,
        );
        await insertTenantAudit(executor, {
          tenantId: session.tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
          category: 'edit',
          action: 'access_code_created',
          entityType: 'access_code',
          entityId: after.id,
          entityName: after.label,
          details: describeAccessCodeEdit(org.name, before, after),
        });
        return after;
      },
    );
  }

  /**
   * Histórico de entradas do imóvel (`GET /mobile/seasonal/entries`):
   * aberturas recentes do tenant da sessão em `gate_access_logs`,
   * mais recentes primeiro. Só o estágio `command_dispatch` (uma
   * linha por tentativa de abertura; `device_ack`/
   * `physical_confirmation` do mesmo comando não duplicam a
   * entrada). Isolamento: filtro por `tenant_id` da sessão + RLS da
   * tabela (`can_access_tenant`); dados de outro imóvel nunca saem.
   * A senha/link concreto não está guardado no log — ver
   * `SeasonalEntryView`.
   */
  async listSeasonalEntriesForMobile(
    rawToken: string,
    limit: number,
  ): Promise<readonly SeasonalEntryView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        const result = await executor.query<SeasonalEntryRow>(
          `-- access-code:list-seasonal-entries
           SELECT g.id AS id,
                  g.executed_at AS executed_at,
                  g.trigger_source AS trigger_source,
                  g.result AS result,
                  g.result_code AS result_code,
                  g.gate_device_id AS gate_device_id,
                  d.name AS gate_device_name,
                  d.device_code AS gate_device_code,
                  g.triggered_by_user_id AS triggered_by_user_id,
                  au.full_name AS actor_name,
                  g.call_session_id AS call_session_id
             FROM moravoz_core.gate_access_logs g
             LEFT JOIN moravoz_core.gate_devices d
               ON d.tenant_id = g.tenant_id AND d.id = g.gate_device_id
             LEFT JOIN moravoz_core.users au
               ON au.id = g.triggered_by_user_id
            WHERE g.tenant_id = $1
              AND g.event_stage = 'command_dispatch'
            ORDER BY g.executed_at DESC, g.id DESC
            LIMIT $2`,
          [session.tenantId, limit],
        );
        return result.rows.map((row) => ({
          id: row.id,
          occurredAt: toIsoString(row.executed_at),
          source: row.trigger_source as SeasonalEntrySource,
          result: row.result,
          resultCode: row.result_code,
          gateDeviceId: row.gate_device_id,
          gateDeviceName: row.gate_device_name,
          gateDeviceCode: row.gate_device_code,
          actorUserId: row.triggered_by_user_id,
          actorName: row.actor_name,
          callSessionId: row.call_session_id,
        }));
      },
    );
  }

  // -------------------------------------------------------------------------
  // Apoio interno
  // -------------------------------------------------------------------------

  private requireManageRole(session: VerifiedAuthSession): void {
    if (
      !(ACCESS_CODE_MANAGE_ROLES as readonly string[]).includes(session.role)
    ) {
      throw new ForbiddenException(
        'O seu papel não permite gerenciar senhas de acesso.',
      );
    }
  }

  private async requireActiveOrganization(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<{ id: string; name: string }> {
    const result = await executor.query<{ id: string; name: string; status: string }>(
      `-- access-code:require-active-organization
       SELECT id, name, status
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [organizationId],
    );
    const row = result.rows[0];
    if (!row || row.status === 'archived') {
      throw new NotFoundException('Imóvel não encontrado.');
    }
    return { id: row.id, name: row.name };
  }

  private async listAccessCodes(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<readonly AccessCodeView[]> {
    const result = await executor.query<AccessCodeRow>(
      `-- access-code:list
       ${ACCESS_CODE_SELECT}
        WHERE ac.tenant_id = $1
        ORDER BY ac.created_at DESC, ac.id DESC`,
      [tenantId],
    );
    return result.rows.map(mapAccessCodeRow);
  }

  private async resolveUnitForOwner(
    executor: QueryExecutor,
    organizationId: string,
    unitId: string | null,
  ): Promise<UnitRow> {
    if (unitId !== null) {
      const found = await executor.query<UnitRow>(
        `-- access-code:get-unit
         SELECT id, code
           FROM moravoz_core.units
          WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
        [organizationId, unitId],
      );
      const row = found.rows[0];
      if (!row) {
        throw new NotFoundException('Unidade não encontrada.');
      }
      return row;
    }
    const units = await executor.query<UnitRow>(
      `-- access-code:list-org-units
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [organizationId],
    );
    if (units.rows.length === 1) {
      return units.rows[0] as UnitRow;
    }
    if (units.rows.length === 0) {
      throw new BadRequestException(
        'Este imóvel não tem unidades: indique a unidade da senha.',
      );
    }
    throw new BadRequestException(
      'Este imóvel tem várias unidades: indique a unidade da senha.',
    );
  }

  private async resolveUnitForMobile(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
    unitId: string | null,
  ): Promise<UnitRow> {
    const requested = unitId ?? session.unitId;
    if (requested === null) {
      throw new BadRequestException(
        'Indique a unidade da senha (a sua sessão não tem unidade).',
      );
    }
    const found = await executor.query<UnitRow>(
      `-- access-code:get-unit
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
      [session.tenantId, requested],
    );
    const row = found.rows[0];
    if (!row) {
      throw new NotFoundException('Unidade não encontrada.');
    }
    return row;
  }

  /**
   * Gera a senha de 6 dígitos no servidor, guarda só o hash scrypt e
   * devolve a senha em claro UMA vez. A senha gerada nunca coincide
   * com outra senha ativa da mesma unidade (evita ambiguidade na
   * verificação).
   */
  private async insertAccessCode(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      unit: UnitRow;
      label: string;
      kind: AccessCodeKind;
      validFrom: Date;
      validUntil: Date;
      createdBy: string;
    },
  ): Promise<AccessCodeCreatedView> {
    let code: string | null = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = String(randomInt(0, 1000000)).padStart(6, '0');
      const actives = await executor.query<AccessCodeHashRow>(
        `-- access-code:list-active-hashes-for-unit
         SELECT id, code_hash
           FROM moravoz_core.access_codes
          WHERE tenant_id = $1 AND unit_id = $2 AND status = 'active'`,
        [input.tenantId, input.unit.id],
      );
      let collides = false;
      for (const row of actives.rows) {
        if (await verifyPassword(candidate, row.code_hash)) {
          collides = true;
          break;
        }
      }
      if (!collides) {
        code = candidate;
        break;
      }
    }
    if (code === null) {
      throw new ConflictException(
        'Não foi possível gerar uma senha única para esta unidade.',
      );
    }
    const codeHash = await hashPassword(code);
    const inserted = await executor.query<AccessCodeRow>(
      `-- access-code:insert
       INSERT INTO moravoz_core.access_codes
         (tenant_id, unit_id, code_hash, label, kind,
          valid_from, valid_until, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, tenant_id, unit_id, label, kind, status,
         valid_from, valid_until, created_at, last_used_at, use_count`,
      [
        input.tenantId,
        input.unit.id,
        codeHash,
        input.label,
        input.kind,
        input.validFrom.toISOString(),
        input.validUntil.toISOString(),
        input.createdBy,
      ],
    );
    const row = inserted.rows[0] as AccessCodeRow | undefined;
    if (!row) {
      throw new ConflictException('Não foi possível criar a senha de acesso.');
    }
    return {
      ...mapAccessCodeRow({ ...row, unit_code: input.unit.code }),
      code,
    };
  }

  /**
   * Edição de uma senha ativa (rótulo/tipo/janela; a senha em si e o
   * hash nunca mudam). Senha de outro tenant ou inexistente: 404
   * (nunca revela existência). Senha revogada: 409. Janela final
   * inválida depois da fusão com os valores guardados: 400.
   */
  private async updateAccessCode(
    executor: QueryExecutor,
    tenantId: string,
    codeId: string,
    input: UpdateAccessCodeInput,
  ): Promise<{ before: AccessCodeView; after: AccessCodeView }> {
    if (!UUID_RE.test(codeId)) {
      throw new NotFoundException('Senha de acesso não encontrada.');
    }
    const current = await executor.query<AccessCodeRow>(
      `-- access-code:get-for-update
       ${ACCESS_CODE_SELECT}
        WHERE ac.tenant_id = $1 AND ac.id = $2`,
      [tenantId, codeId],
    );
    const currentRow = current.rows[0] as AccessCodeRow | undefined;
    if (!currentRow) {
      throw new NotFoundException('Senha de acesso não encontrada.');
    }
    const before = mapAccessCodeRow(currentRow);
    if (before.status !== 'active') {
      throw new ConflictException(
        'Senha de acesso revogada não pode ser editada.',
      );
    }
    const label = input.label ?? before.label;
    const kind = input.kind ?? before.kind;
    const validFrom = input.validFrom ?? new Date(before.validFrom);
    const validUntil = input.validUntil ?? new Date(before.validUntil);
    if (validUntil.getTime() <= validFrom.getTime()) {
      throw new BadRequestException(
        'A data de fim da validade precisa ser posterior à data de início.',
      );
    }
    const updated = await executor.query<AccessCodeRow>(
      `-- access-code:update
       UPDATE moravoz_core.access_codes
          SET label = $3, kind = $4, valid_from = $5, valid_until = $6
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'
        RETURNING id, tenant_id, unit_id, label, kind, status,
          valid_from, valid_until, created_at, last_used_at, use_count`,
      [
        tenantId,
        codeId,
        label,
        kind,
        validFrom.toISOString(),
        validUntil.toISOString(),
      ],
    );
    const row = updated.rows[0] as AccessCodeRow | undefined;
    if (!row) {
      // Revogada entre a leitura e a escrita (mesma transação, na
      // prática só por concorrência): conflito, não 404 — a senha
      // existe neste tenant.
      throw new ConflictException(
        'Senha de acesso revogada não pode ser editada.',
      );
    }
    return {
      before,
      after: mapAccessCodeRow({ ...row, unit_code: before.unitCode }),
    };
  }

  /**
   * Revogação lógica (`active` -> `revoked`). Senha já revogada ou
   * inexistente responde 404, igual à remoção de um módulo.
   */
  private async revokeAccessCode(
    executor: QueryExecutor,
    tenantId: string,
    codeId: string,
  ): Promise<AccessCodeView> {
    const revoked = await executor.query<AccessCodeRow>(
      `-- access-code:revoke
       UPDATE moravoz_core.access_codes
          SET status = 'revoked'
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'
        RETURNING id, tenant_id, unit_id, label, kind, status,
          valid_from, valid_until, created_at, last_used_at, use_count`,
      [tenantId, codeId],
    );
    const row = revoked.rows[0] as AccessCodeRow | undefined;
    if (!row) {
      throw new NotFoundException('Senha de acesso não encontrada.');
    }
    const unit = await executor.query<UnitRow>(
      `-- access-code:get-unit
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, row.unit_id],
    );
    const unitCode = unit.rows[0]?.code ?? '';
    return mapAccessCodeRow({ ...row, unit_code: unitCode });
  }

  /**
   * Regista a ação no Relatório, na mesma transação da escrita que a
   * causou (mesmo padrão de `AdminService.insertAudit`, só para as
   * ações de senhas do dono). As senhas geridas no app registam-se
   * pelo ajudante de tenant (`insertTenantAudit`, migration 0021).
   */
  private async insertOwnerAudit(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    entry: AuditInsert,
  ): Promise<void> {
    const actor = await executor.query<{ full_name?: unknown }>(
      `-- access-code:actor-name
       SELECT full_name FROM moravoz_core.users WHERE id = $1`,
      [session.userId],
    );
    const actorName =
      typeof actor.rows[0]?.full_name === 'string' &&
      actor.rows[0].full_name.trim().length > 0
        ? actor.rows[0].full_name.trim()
        : 'Administrador global';
    await executor.query(
      `-- access-code:insert-audit-log
       INSERT INTO moravoz_core.admin_audit_log
         (actor_user_id, actor_name, actor_role, category, action,
          entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, 'global_admin', $3, $4, 'access_code', $5, $6, $7)`,
      [
        session.userId,
        actorName,
        entry.category,
        entry.action,
        entry.entityId,
        entry.entityName,
        entry.details,
      ],
    );
  }
}
