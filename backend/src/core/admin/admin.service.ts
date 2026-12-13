import { randomBytes, randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import { roleLabel, type VerifiedOwnerSession } from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { hashInvitationToken } from '../guest/guest-token';
import {
  InvitationService,
  buildInvitationUrl,
} from '../invitations/invitation.service';
import type {
  CreateInvitationInput,
  InvitationCreatedView,
  InvitationView,
  UnitView,
} from '../invitations/invitation.types';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import {
  resolveGateOnlineState,
  TUYA_PRESENCE_CACHE_TTL_MS,
  TuyaPresenceService,
} from '../gate/tuya-presence.service';
import { GateService, type GateTestResult } from '../gate/gate.service';
import {
  listRecentCallsForTenant,
  type RecentCallEntry,
} from '../calls/call.service';
import {
  ACTIVATION_TYPE_LABELS,
  DEVICE_STATUS_LABELS,
  GATE_DEVICE_PROVIDER_LABELS,
  ORGANIZATION_STATUS_LABELS,
  ORGANIZATION_TYPE_LABELS,
  PLAN_LABELS,
  assertGateDeviceTuyaCoherence,
  isAuditCategory,
  isOrganizationType,
  slugifyOrganizationName,
  validateCreateGateDeviceInput,
  validateCreateOrganizationInput,
  validateCreateUnitInput,
  validateUpdateGateDeviceInput,
  validateUpdateOrganizationInput,
  type AdminAuditLogEntry,
  type AdminSummary,
  type AuditCategory,
  type CreateGateDeviceInput,
  type CreateOrganizationInput,
  type CreateUnitInput,
  type GateDeviceProvider,
  type GateDeviceView,
  type OrganizationMemberView,
  type OrganizationType,
  type OrganizationView,
  type Plan,
  type QrInvitation,
  type QrInvitationStatus,
  type RegistrationContactInput,
  type RemoveOrganizationMemberResult,
  type ResidentRegistrationContactInput,
  type SeasonalInvitation,
  type SkippedRegistrationInvitation,
  type UpdateGateDeviceInput,
  type UpdateOrganizationInput,
} from './admin.types';

/** Validade do convite fixo da casa de temporada (5 anos). */
const SEASONAL_INVITATION_VALIDITY_MS = 5 * 365 * 24 * 60 * 60 * 1000;

/**
 * Um módulo é considerado online quando está `active` e foi visto nos
 * últimos 5 minutos. Sem hardware ligado, fica offline — a API nunca
 * inventa um módulo online.
 */
const ONLINE_WINDOW = '5 minutes';

const ONLINE_DEVICE_CONDITION = `status = 'active' AND last_seen_at > now() - interval '${ONLINE_WINDOW}'`;

interface OrganizationRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly organization_type: string;
  readonly status: string;
  readonly timezone: string;
  readonly logo_url: string | null;
  readonly address: string | null;
  readonly latitude: number | string | null;
  readonly longitude: number | string | null;
  readonly plan: string;
  readonly entrance_photo_url: string | null;
  readonly declared_unit_count: number | string | null;
  readonly unit_count: number | string;
  readonly resident_count: number | string;
  readonly device_count: number | string;
  readonly online_device_count: number | string;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
}

interface GateDeviceRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly name: string;
  readonly device_code: string;
  readonly hardware_uid: string;
  readonly device_type: string;
  readonly provider: string;
  readonly tuya_device_id: string | null;
  readonly tuya_switch_code: string | null;
  readonly activation_type: string;
  readonly relay_channel: number | string;
  readonly pulse_duration_ms: number | string;
  readonly wifi_ssid: string | null;
  readonly firmware_version: string | null;
  readonly status: string;
  readonly last_seen_at: string | Date | null;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
}

interface AuditLogRow {
  readonly id: string;
  readonly category: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string | null;
  readonly entity_name: string;
  readonly details: string | null;
  readonly actor_user_id: string;
  readonly actor_name: string;
  readonly actor_role: string;
  readonly tenant_id: string | null;
  readonly tenant_name: string | null;
  readonly created_at: string | Date;
}

interface OrganizationMemberRow {
  readonly membership_id: string;
  readonly user_id: string;
  readonly full_name: string;
  readonly email: string;
  readonly role: string;
  readonly unit_id: string | null;
  readonly unit_code: string | null;
  readonly status: string;
}

interface AuditInsert {
  readonly category: AuditCategory;
  readonly action: string;
  readonly entityType: 'organization' | 'gate_device' | 'access_code';
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
}

/**
 * Convite do cadastro criado mas ainda sem email enviado: o token
 * em claro só existe aqui, em memória, até o chamador enviar o
 * email depois do commit (ver `createRegistrationInvitations`).
 */
interface PendingRegistrationInvitation {
  readonly view: InvitationView;
  readonly token: string;
  /** true quando o email já tinha conta ativa (o email usa o texto de conta existente). */
  readonly existingAccount: boolean;
}

function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toCount(value: number | string): number {
  return toNumber(value) ?? 0;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

function mapOrganizationRow(row: OrganizationRow): OrganizationView {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    type: row.organization_type as OrganizationType,
    status: row.status,
    timezone: row.timezone,
    logoUrl: row.logo_url,
    address: row.address,
    latitude: toNumber(row.latitude),
    longitude: toNumber(row.longitude),
    plan: row.plan as Plan,
    entrancePhotoUrl: row.entrance_photo_url,
    declaredUnitCount: toNumber(row.declared_unit_count),
    unitCount: toCount(row.unit_count),
    residentCount: toCount(row.resident_count),
    deviceCount: toCount(row.device_count),
    onlineDeviceCount: toCount(row.online_device_count),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapGateDeviceRow(
  row: GateDeviceRow,
  tuyaOnline: boolean | null = null,
): GateDeviceView {
  const lastSeenAt = row.last_seen_at === null ? null : toIso(row.last_seen_at);
  const provider = (row.provider === 'tuya' ? 'tuya' : 'mqtt') as GateDeviceProvider;
  const onlineState = resolveGateOnlineState({
    status: row.status,
    provider,
    lastSeenAt,
    tuyaOnline,
  });
  return {
    id: row.id,
    organizationId: row.tenant_id,
    name: row.name,
    deviceCode: row.device_code,
    hardwareUid: row.hardware_uid,
    deviceType: row.device_type as GateDeviceView['deviceType'],
    provider,
    tuyaDeviceId: row.tuya_device_id ?? null,
    tuyaSwitchCode: row.tuya_switch_code ?? null,
    activationType: row.activation_type as GateDeviceView['activationType'],
    relayChannel: toNumber(row.relay_channel) ?? 1,
    pulseDurationMs: toNumber(row.pulse_duration_ms) ?? 1000,
    wifiSsid: row.wifi_ssid,
    firmwareVersion: row.firmware_version,
    status: row.status,
    online: onlineState === 'online',
    onlineState,
    lastSeenAt,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapAuditLogRow(row: AuditLogRow): AdminAuditLogEntry {
  return {
    id: row.id,
    category: row.category as AuditCategory,
    action: row.action,
    entityType: row.entity_type as AdminAuditLogEntry['entityType'],
    entityId: row.entity_id,
    entityName: row.entity_name,
    details: row.details,
    actorUserId: row.actor_user_id,
    actorName: row.actor_name,
    actorRole: row.actor_role,
    tenantId: row.tenant_id ?? null,
    tenantName: row.tenant_name ?? null,
    createdAt: toIso(row.created_at),
  };
}

function mapOrganizationMemberRow(
  row: OrganizationMemberRow,
): OrganizationMemberView {
  return {
    membershipId: row.membership_id,
    userId: row.user_id,
    fullName: row.full_name,
    email: row.email,
    role: row.role as OrganizationMemberView['role'],
    unitId: row.unit_id,
    unitCode: row.unit_code,
    status: row.status,
  };
}

/**
 * Id vindo do caminho (imóvel/vínculo): malformado responde 404,
 * como inexistente — um id não-UUID nunca chega à coluna UUID
 * (que responderia 500).
 */
function requireAdminPathId(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!STANDARD_UUID_REGEX.test(trimmed)) {
    throw new NotFoundException('Imóvel não encontrado.');
  }
  return trimmed.toLowerCase();
}

const ORGANIZATION_SELECT = `
  SELECT o.id, o.name, o.slug, o.organization_type, o.status, o.timezone,
         o.logo_url, o.address, o.latitude, o.longitude, o.plan,
         o.entrance_photo_url, o.declared_unit_count, o.created_at, o.updated_at,
         (SELECT count(*) FROM moravoz_core.units u
           WHERE u.tenant_id = o.id AND u.status = 'active') AS unit_count,
         (SELECT count(*) FROM moravoz_core.organization_memberships m
           WHERE m.tenant_id = o.id AND m.status = 'active'
             AND m.role IN ('resident_owner', 'resident', 'dependent')) AS resident_count,
         (SELECT count(*) FROM moravoz_core.gate_devices d
           WHERE d.tenant_id = o.id AND d.status <> 'revoked') AS device_count,
         (SELECT count(*) FROM moravoz_core.gate_devices d
           WHERE d.tenant_id = o.id AND d.${ONLINE_DEVICE_CONDITION}) AS online_device_count
    FROM moravoz_core.organizations o`;

const GATE_DEVICE_SELECT = `
  SELECT id, tenant_id, name, device_code, hardware_uid, device_type,
         provider, tuya_device_id, tuya_switch_code,
         activation_type, relay_channel, pulse_duration_ms, wifi_ssid,
         firmware_version, status, last_seen_at, created_at, updated_at
    FROM moravoz_core.gate_devices`;

/**
 * Painel do proprietário (`/admin/*`).
 *
 * Todas as operações passam por `AuthSessionService.withOwnerValidatedSession`:
 * só o token do dono (`role: 'global_admin'`, conta `active` +
 * `is_global_admin`) entra, e tudo corre no pool dedicado
 * `moravoz_global_admin` sob o escopo `global_admin` — o dono vê e gere
 * TODOS os imóveis, e o RLS de `organizations`/`gate_devices` deixa o
 * âmbito global passar em todos os tenants. Nenhum endpoint de tenant é
 * tocado aqui, e nenhum papel de condomínio ganha acesso a outro
 * condomínio.
 *
 * Cada escrita (criar/editar/remover imóvel ou módulo) regista uma
 * entrada em `moravoz_core.admin_audit_log` NA MESMA transação — ou as
 * duas coisas acontecem, ou nenhuma. A «remoção» é arquivamento
 * (`organizations.status = 'archived'`) ou revogação
 * (`gate_devices.status = 'revoked'`), porque as FKs `ON DELETE
 * RESTRICT` impedem o apagamento físico (ver migration 0010).
 */
@Injectable()
export class AdminService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly invitationService: InvitationService,
    private readonly tuyaPresenceService: TuyaPresenceService,
    // Teste de portão (item 4): mesmo caminho de comando do
    // `POST /gate/open`, origem `system_test`. Opcional para os
    // testes unitários injetarem um stub; no Nest vem do GateModule.
    private readonly gateService?: GateService,
  ) {}

  // -------------------------------------------------------------------------
  // Organizações (imóveis)
  // -------------------------------------------------------------------------

  async listOrganizations(
    rawToken: string,
    type: unknown,
    includeArchived: boolean,
  ): Promise<readonly OrganizationView[]> {
    return this.withOwner(rawToken, async (executor) => {
      // O filtro só é validado DEPOIS da sessão do dono: um token de
      // tenant (ou ausente) responde sempre 401, nunca 400.
      let typeFilter: OrganizationType | null = null;
      if (type !== undefined && type !== null && type !== '') {
        if (!isOrganizationType(type)) {
          throw new BadRequestException(
            'O filtro "tipo" precisa ser "condominium", "residence" ou "seasonal_house".',
          );
        }
        typeFilter = type;
      }
      const result = await executor.query<OrganizationRow>(
        `-- admin:list-organizations
         ${ORGANIZATION_SELECT}
          WHERE ($1::text IS NULL OR o.organization_type = $1)
            AND ($2::boolean OR o.status <> 'archived')
          ORDER BY o.created_at DESC, o.id DESC`,
        [typeFilter, includeArchived],
      );
      return result.rows.map(mapOrganizationRow);
    });
  }

  async createOrganization(
    rawToken: string,
    body: unknown,
  ): Promise<
    OrganizationView & {
      seasonalInvitation: SeasonalInvitation | null;
      invitationsCreated: readonly InvitationCreatedView[];
      invitationsSkipped: readonly SkippedRegistrationInvitation[];
    }
  > {
    const created = await this.withOwner(rawToken, async (executor, session) => {
      // O corpo só é validado DEPOIS da sessão do dono (401 primeiro).
      const input = validateCreateOrganizationInput(body);
      const slug = await this.reserveUniqueSlug(executor, input.name);
      let inserted: OrganizationRow;
      try {
        const result = await executor.query<OrganizationRow>(
          `-- admin:insert-organization
           INSERT INTO moravoz_core.organizations
             (name, slug, document_number, organization_type, status, timezone,
              logo_url, address, latitude, longitude, plan,
              entrance_photo_url, declared_unit_count)
           VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING id, name, slug, organization_type, status, timezone,
             logo_url, address, latitude, longitude, plan,
             entrance_photo_url, declared_unit_count, created_at, updated_at`,
          [
            input.name,
            slug,
            input.documentNumber,
            input.type,
            input.timezone,
            input.logoUrl,
            input.address,
            input.latitude,
            input.longitude,
            input.plan,
            input.entrancePhotoUrl,
            input.declaredUnitCount,
          ],
        );
        inserted = result.rows[0] as OrganizationRow;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'Já existe um imóvel com este identificador.',
          );
        }
        throw error;
      }
      // Casa de temporada: cria a unidade única e o convite FIXO de
      // longa validade (o QR impresso no portão) na mesma transação.
      // Nos outros tipos, não há convite fixo.
      let seasonalInvitation: SeasonalInvitation | null = null;
      if (input.type === 'seasonal_house') {
        const unitId = await this.ensureSingleSeasonalUnit(
          executor,
          inserted.id,
        );
        const membershipId = await this.ensureOwnerMembership(
          executor,
          inserted.id,
          session.userId,
        );
        seasonalInvitation = await this.issueFixedSeasonalInvitation(
          executor,
          inserted.id,
          unitId,
          session.userId,
          membershipId,
        );
      }
      // Residência: cria a unidade única na mesma transação — a
      // residência é um só imóvel, por isso a unidade não se regista
      // à mão no detalhe (o QR e os convites usam-na diretamente).
      if (input.type === 'residence') {
        await this.ensureSingleResidenceUnit(executor, inserted.id);
      }
      // Convites do cadastro (passo 2): administrador + moradores,
      // na mesma transação do imóvel — ou o imóvel nasce com os
      // convites, ou não nasce. Os emails saem DEPOIS do commit
      // (ver abaixo), para só convites confirmados receberem email.
      const { pending, skipped } = await this.createRegistrationInvitations(
        executor,
        session,
        inserted.id,
        input.type,
        input.adminContact,
        input.residentContacts,
      );
      // Auditoria: uma só entrada `organization_created` por criação,
      // com o nº de convites no detalhe. A ação `invitation_created`
      // NÃO existe: o CHECK de `admin_audit_log.action` (migration
      // 0010) só aceita as seis ações existentes — uma ação nova
      // exigiria alterar a migration.
      const details =
        pending.length > 0
          ? this.describeCreatedOrganization(input) +
            '; ' +
            this.describeRegistrationInvitations(pending)
          : this.describeCreatedOrganization(input);
      await this.insertAudit(executor, session, {
        category: 'add',
        action: 'organization_created',
        entityType: 'organization',
        entityId: inserted.id,
        entityName: inserted.name,
        details,
      });
      const invitedByName =
        pending.length > 0
          ? await this.loadOwnerFullName(executor, session.userId)
          : 'MoraVoz';
      const view = await this.readOrganizationById(executor, inserted.id);
      return { view, seasonalInvitation, pending, skipped, invitedByName };
    });
    // Emails DEPOIS do commit: a transação já confirmou o imóvel e
    // os convites. `emailSent: false` quando o email não está
    // configurado — a resposta traz o link para partilha manual.
    const invitationsCreated = await this.sendRegistrationInvitationEmails(
      created.pending,
      created.invitedByName,
    );
    return {
      ...created.view,
      seasonalInvitation: created.seasonalInvitation,
      invitationsCreated,
      invitationsSkipped: created.skipped,
    };
  }

  /**
   * Cria (ou renova) o convite fixo da unidade única de uma casa de
   * temporada. Renovar revoga o convite fixo anterior e emite outro
   * token — o QR antigo deixa de funcionar. O token em claro só é
   * devolvido aqui, uma vez; o dono tem de o usar para gerar o QR.
   */
  async createSeasonalInvitation(
    rawToken: string,
    organizationId: string,
  ): Promise<SeasonalInvitation> {
    return this.withOwner(rawToken, async (executor, session) => {
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      if (org.type !== 'seasonal_house') {
        throw new BadRequestException(
          'Só casas de temporada têm convite fixo.',
        );
      }
      const unitId = await this.ensureSingleSeasonalUnit(
        executor,
        organizationId,
      );
      const membershipId = await this.ensureOwnerMembership(
        executor,
        organizationId,
        session.userId,
      );
      return this.issueFixedSeasonalInvitation(
        executor,
        organizationId,
        unitId,
        session.userId,
        membershipId,
      );
    });
  }

  async getOrganization(
    rawToken: string,
    organizationId: string,
  ): Promise<OrganizationView> {
    return this.withOwner(rawToken, async (executor) =>
      this.readOrganizationById(executor, organizationId),
    );
  }

  // -------------------------------------------------------------------------
  // Unidades e convite QR fixo do imóvel
  // -------------------------------------------------------------------------

  /**
   * Regista uma unidade do imóvel (condomínio, residência ou casa de
   * temporada). O par (bloco, código) é único por condomínio — a
   * unicidade é imposta pelo índice `uq_units_tenant_block_code` da
   * 0001 (bloco vazio conta como ''), por isso a duplicação responde
   * 409. A escrita é auditada na mesma transação.
   */
  async createUnit(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<UnitView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const input = validateCreateUnitInput(body);
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      let inserted: { id: string; code: string; block_label: string | null };
      try {
        const result = await executor.query<{
          id: string;
          code: string;
          block_label: string | null;
        }>(
          `-- admin:insert-unit
           INSERT INTO moravoz_core.units
             (tenant_id, code, block_label, floor_label, unit_type, status)
           VALUES ($1, $2, $3, $4, $5, 'active')
           RETURNING id, code, block_label`,
          [
            organizationId,
            input.code,
            input.blockLabel,
            input.floorLabel,
            input.unitType,
          ],
        );
        inserted = result.rows[0] as {
          id: string;
          code: string;
          block_label: string | null;
        };
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'Já existe uma unidade com este código neste bloco.',
          );
        }
        throw error;
      }
      if (!inserted) {
        throw new ConflictException(
          'Não foi possível cadastrar a unidade.',
        );
      }
      await this.insertAudit(executor, session, {
        category: 'add',
        action: 'unit_created',
        entityType: 'organization',
        entityId: organizationId,
        entityName: org.name,
        details:
          `Unidade ${inserted.code}` +
          (inserted.block_label ? ` · Bloco ${inserted.block_label}` : ''),
      });
      return {
        id: inserted.id,
        code: inserted.code,
        block: inserted.block_label,
      };
    });
  }

  /**
   * Emite (ou regenera) o convite QR fixo do imóvel — o QR impresso
   * no portão. Regenerar revoga o convite fixo anterior e emite outro
   * token — o QR antigo deixa de funcionar. O token em claro só é
   * devolvido aqui, uma vez; o dono tem de o usar para gerar o QR.
   *
   * - condomínio sem `unitId`: convite da PORTARIA (`unit_id` NULL) —
   *   o visitante escolhe a unidade na página do convite;
   * - condomínio com `unitId`: convite da unidade indicada;
   * - residência sem `unitId`: convite da sua unidade única ativa
   *   (sem nenhuma, cria-se a unidade única; 2+ unidades ativas →
   *   400: escolher uma unidade);
   * - casa de temporada → 400 (usa o convite fixo próprio,
   *   `POST .../seasonal-invitation`).
   *
   * Na mesma transação garante o ponto de chamada QR
   * (`qr_call_points`): `unit_direct` para a unidade, ou
   * `condominium_entrance` para a portaria — sem ponto ativo, a
   * chamada do visitante responderia 409.
   */
  async createQrInvitation(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<QrInvitation> {
    return this.withOwner(rawToken, async (executor, session) => {
      const requestedUnitId = parseOptionalUnitId(body);
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      if (org.type === 'seasonal_house') {
        throw new BadRequestException(
          'A casa de temporada usa o convite fixo próprio (seasonal-invitation).',
        );
      }
      let unitId: string | null;
      let unitCode: string | null = null;
      if (requestedUnitId !== null) {
        const unit = await this.requireActiveUnit(
          executor,
          organizationId,
          requestedUnitId,
        );
        unitId = unit.id;
        unitCode = unit.code;
      } else if (org.type === 'condominium') {
        unitId = null;
      } else {
        // Residência: a unidade única ativa; sem nenhuma, cria-se a
        // unidade única (a residência é um só imóvel); com mais de
        // uma, o dono indica a unidade do QR.
        let active = await this.listActiveUnitIds(executor, organizationId);
        if (active.length === 0) {
          await this.ensureSingleResidenceUnit(executor, organizationId);
          active = await this.listActiveUnitIds(executor, organizationId);
        }
        if (active.length > 1) {
          throw new BadRequestException(
            'A residência tem mais de uma unidade ativa: indique a unidade do QR.',
          );
        }
        const single = active[0] as { id: string; code: string };
        unitId = single.id;
        unitCode = single.code;
      }
      const membershipId = await this.ensureOwnerMembership(
        executor,
        organizationId,
        session.userId,
      );
      const invitation = await this.issueFixedQrInvitation(
        executor,
        organizationId,
        unitId,
        session.userId,
        membershipId,
      );
      await this.ensureQrCallPoint(
        executor,
        organizationId,
        unitId,
        org.name,
        unitCode,
      );
      await this.insertAudit(executor, session, {
        category: 'add',
        action: 'qr_invitation_created',
        entityType: 'organization',
        entityId: organizationId,
        entityName: org.name,
        details:
          unitId === null
            ? `Convite QR da portaria (${org.name})`
            : `Convite QR da unidade ${unitCode ?? ''}`,
      });
      return invitation;
    });
  }

  /**
   * Estado do convite QR fixo do imóvel — só se existe, quando expira
   * e a imagem do QR guardada na geração (se houver). O token NUNCA é
   * devolvido aqui (só o hash fica guardado); para obter um token novo,
   * o dono regenera o convite.
   */
  async getQrInvitation(
    rawToken: string,
    organizationId: string,
  ): Promise<QrInvitationStatus> {
    return this.withOwner(rawToken, async (executor) => {
      await this.requireActiveOrganization(executor, organizationId);
      const result = await executor.query<{
        expires_at: string | Date;
        qr_image_data_url: string | null;
      }>(
        `-- admin:get-qr-invitation
         SELECT expires_at, qr_image_data_url
           FROM moravoz_core.unit_invitations
          WHERE tenant_id = $1
            AND is_fixed_qr_invitation = TRUE
            AND status = 'approved'
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [organizationId],
      );
      const row = result.rows[0];
      if (!row) {
        return { exists: false, expiresAt: null, qrImageDataUrl: null };
      }
      return {
        exists: true,
        expiresAt: toIso(row.expires_at),
        qrImageDataUrl: row.qr_image_data_url ?? null,
      };
    });
  }

  /**
   * Guarda a imagem do QR fixo (PNG em data URL, gerada no navegador
   * no momento da geração) no convite fixo atual do imóvel, para o
   * painel a mostrar e enviar depois sem gerar um QR novo. Sem convite
   * fixo aprovado, 404. A imagem codifica o mesmo token impresso na
   * entrada; o token em claro continua sem ficar guardado.
   */
  async saveQrInvitationImage(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<{ saved: boolean }> {
    return this.withOwner(rawToken, async (executor) => {
      const dataUrl = parseQrImageDataUrl(body);
      await this.requireActiveOrganization(executor, organizationId);
      const result = await executor.query(
        `-- admin:save-qr-invitation-image
         UPDATE moravoz_core.unit_invitations
            SET qr_image_data_url = $2
          WHERE tenant_id = $1
            AND is_fixed_qr_invitation = TRUE
            AND status = 'approved'`,
        [organizationId, dataUrl],
      );
      if (result.rowCount === 0) {
        throw new NotFoundException(
          'Ainda não há um QR gerado para este imóvel.',
        );
      }
      return { saved: true };
    });
  }

  async updateOrganization(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<
    OrganizationView & {
      invitationsCreated: readonly InvitationCreatedView[];
      invitationsSkipped: readonly SkippedRegistrationInvitation[];
    }
  > {
    const updated = await this.withOwner(rawToken, async (executor, session) => {
      const patch = validateUpdateOrganizationInput(body);
      const current = await this.readOrganizationById(executor, organizationId);
      if (current.status === 'archived') {
        throw new NotFoundException('Imóvel não encontrado.');
      }
      // Só se atualiza o imóvel quando o pedido traz campos do
      // imóvel — uma edição só com pessoas novas (passo 2) não
      // toca na linha do imóvel.
      const hasOrganizationFields =
        patch.name !== undefined ||
        patch.plan !== undefined ||
        patch.logoUrl !== undefined ||
        patch.address !== undefined ||
        patch.latitude !== undefined ||
        patch.longitude !== undefined ||
        patch.entrancePhotoUrl !== undefined ||
        patch.declaredUnitCount !== undefined ||
        patch.status !== undefined;
      let changes: string[] = [];
      if (hasOrganizationFields) {
        const merged: Omit<
          CreateOrganizationInput,
          'adminContact' | 'residentContacts'
        > & { status: string } = {
          name: patch.name ?? current.name,
          type: current.type,
          plan: patch.plan ?? current.plan,
          logoUrl: patch.logoUrl !== undefined ? patch.logoUrl : current.logoUrl,
          address: patch.address !== undefined ? patch.address : current.address,
          latitude: patch.latitude !== undefined ? patch.latitude : current.latitude,
          longitude:
            patch.longitude !== undefined ? patch.longitude : current.longitude,
          entrancePhotoUrl:
            patch.entrancePhotoUrl !== undefined
              ? patch.entrancePhotoUrl
              : current.entrancePhotoUrl,
          declaredUnitCount:
            patch.declaredUnitCount !== undefined
              ? patch.declaredUnitCount
              : current.declaredUnitCount,
          documentNumber: null,
          timezone: current.timezone,
          status: patch.status ?? current.status,
        };
        if ((merged.latitude === null) !== (merged.longitude === null)) {
          throw new BadRequestException(
            'A latitude e a longitude precisam ser informadas juntas.',
          );
        }
        await executor.query(
          `-- admin:update-organization
           UPDATE moravoz_core.organizations
              SET name = $2, plan = $3, logo_url = $4, address = $5,
                  latitude = $6, longitude = $7, entrance_photo_url = $8,
                  declared_unit_count = $9, status = $10
            WHERE id = $1`,
          [
            organizationId,
            merged.name,
            merged.plan,
            merged.logoUrl,
            merged.address,
            merged.latitude,
            merged.longitude,
            merged.entrancePhotoUrl,
            merged.declaredUnitCount,
            merged.status,
          ],
        );
        changes = this.describeOrganizationChanges(current, merged);
      }
      // Pessoas novas a convidar (passo 2): só emails novos disparam
      // convite — um email já convidado ou já membro é ignorado
      // (devolvido em `invitationsSkipped`), sem erro e sem novo
      // convite. Na mesma transação da edição.
      const { pending, skipped } = await this.createRegistrationInvitations(
        executor,
        session,
        organizationId,
        current.type,
        patch.newAdminContact ?? null,
        patch.newResidentContacts ?? [],
      );
      // Auditoria: uma só entrada `organization_updated` por edição,
      // com as alterações dos campos e o nº de convites no detalhe
      // (a ação `invitation_created` NÃO existe no CHECK de
      // `admin_audit_log.action` — ver o comentário na criação).
      if (pending.length > 0) {
        changes.push(this.describeRegistrationInvitations(pending));
      }
      if (changes.length > 0) {
        await this.insertAudit(executor, session, {
          category: 'edit',
          action: 'organization_updated',
          entityType: 'organization',
          entityId: organizationId,
          entityName: patch.name ?? current.name,
          details: changes.join('; '),
        });
      }
      const invitedByName =
        pending.length > 0
          ? await this.loadOwnerFullName(executor, session.userId)
          : 'MoraVoz';
      const view = await this.readOrganizationById(executor, organizationId);
      return { view, pending, skipped, invitedByName };
    });
    // Emails DEPOIS do commit (ver `createOrganization`).
    const invitationsCreated = await this.sendRegistrationInvitationEmails(
      updated.pending,
      updated.invitedByName,
    );
    return {
      ...updated.view,
      invitationsCreated,
      invitationsSkipped: updated.skipped,
    };
  }

  async removeOrganization(
    rawToken: string,
    organizationId: string,
  ): Promise<OrganizationView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const current = await this.readOrganizationById(executor, organizationId);
      const removed = await executor.query(
        `-- admin:archive-organization
         UPDATE moravoz_core.organizations
            SET status = 'archived'
          WHERE id = $1 AND status <> 'archived'
          RETURNING id`,
        [organizationId],
      );
      if (removed.rowCount !== 1) {
        throw new NotFoundException('Imóvel não encontrado.');
      }
      await this.insertAudit(executor, session, {
        category: 'remove',
        action: 'organization_removed',
        entityType: 'organization',
        entityId: organizationId,
        entityName: current.name,
        details:
          `${ORGANIZATION_TYPE_LABELS[current.type]} removido` +
          (current.unitCount > 0 || current.residentCount > 0
            ? ` com as suas ${current.unitCount} unidades e ${current.residentCount} moradores`
            : ''),
      });
      return this.readOrganizationById(executor, organizationId);
    });
  }

  /**
   * Restaura um imóvel arquivado (`archived` → `active`), só pelo
   * dono, com auditoria (`organization_updated`, "restaurado do
   * arquivo"). Imóvel inexistente ou id malformado responde 404;
   * imóvel que não está arquivado (ativo ou suspenso) responde
   * 409 — restaurar não é idempotente nem "des-suspende" nada.
   *
   * O que o restauro faz: só muda o estado do imóvel. Como arquivar
   * nunca apagou dados, unidades, vínculos, módulos, QR fixo,
   * senhas de acesso e histórico voltam a estar utilizáveis tal
   * como estavam. O que NÃO faz: não revive o que foi revogado
   * entretanto (vínculos/módulos/convites revogados ficam
   * revogados), não renova convites pendentes (mantêm a validade
   * que tinham — expirados continuam expirados até serem
   * reenviados) e não toca em sessões nem em contas.
   */
  async restoreOrganization(
    rawToken: string,
    organizationId: string,
  ): Promise<OrganizationView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const orgId = requireAdminPathId(organizationId);
      const current = await this.readOrganizationById(executor, orgId);
      if (current.status !== 'archived') {
        throw new ConflictException(
          current.status === 'active'
            ? 'Este imóvel já está ativo — só um imóvel arquivado pode ser restaurado.'
            : 'Este imóvel não está arquivado — só um imóvel arquivado pode ser restaurado.',
        );
      }
      const restored = await executor.query(
        `-- admin:restore-organization
         UPDATE moravoz_core.organizations
            SET status = 'active'
          WHERE id = $1 AND status = 'archived'
          RETURNING id`,
        [orgId],
      );
      if (restored.rowCount !== 1) {
        // Corrida: deixou de estar arquivado entre a leitura e a
        // escrita.
        throw new ConflictException(
          'Este imóvel já não está arquivado — só um imóvel arquivado pode ser restaurado.',
        );
      }
      await this.insertAudit(executor, session, {
        category: 'edit',
        action: 'organization_updated',
        entityType: 'organization',
        entityId: orgId,
        entityName: current.name,
        details:
          `${ORGANIZATION_TYPE_LABELS[current.type]} restaurado do arquivo` +
          ' — voltou a ficar ativo',
      });
      return this.readOrganizationById(executor, orgId);
    });
  }

  // -------------------------------------------------------------------------
  // Membros do imóvel (remover membro — vínculo `revoked`)
  // -------------------------------------------------------------------------

  /**
   * Vínculos não revogados do imóvel, para o detalhe no painel do
   * dono. É daqui que o dono remove quem o painel de gestão não
   * pode remover (administrador, síndico, porteiro, técnico).
   */
  async listOrganizationMembers(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly OrganizationMemberView[]> {
    return this.withOwner(rawToken, async (executor) => {
      const orgId = requireAdminPathId(organizationId);
      await this.requireActiveOrganization(executor, orgId);
      const result = await executor.query<OrganizationMemberRow>(
        `-- admin:list-organization-members
         SELECT m.id AS membership_id, m.user_id, m.role, m.status,
                m.unit_id, u.code AS unit_code, us.full_name, us.email
           FROM moravoz_core.organization_memberships m
           JOIN moravoz_core.users us ON us.id = m.user_id
           LEFT JOIN moravoz_core.units u ON u.id = m.unit_id
          WHERE m.tenant_id = $1 AND m.status <> 'revoked'
          ORDER BY m.status ASC, us.full_name ASC, us.email ASC`,
        [orgId],
      );
      return result.rows.map(mapOrganizationMemberRow);
    });
  }

  /**
   * Chamadas recentes do imóvel, para o detalhe no painel do dono:
   * as chamadas terminadas, mais recentes primeiro, com quem
   * atendeu e a foto do visitante quando existe (migration 0023).
   * A mesma leitura do painel de gestão (`GET /tenant/calls`) —
   * aqui quem pede é o dono, para o imóvel do URL.
   */
  async listOrganizationRecentCalls(
    rawToken: string,
    organizationId: string,
    limit: unknown,
  ): Promise<readonly RecentCallEntry[]> {
    return this.withOwner(rawToken, async (executor) => {
      const orgId = requireAdminPathId(organizationId);
      await this.requireActiveOrganization(executor, orgId);
      const parsed =
        limit === undefined || limit === null || limit === ''
          ? 30
          : Number(limit);
      const safeLimit =
        Number.isInteger(parsed) && parsed >= 1
          ? Math.min(parsed, 100)
          : 30;
      return listRecentCallsForTenant(executor, orgId, safeLimit);
    });
  }

  /**
   * Remove um membro do imóvel pelo dono: o vínculo passa a
   * `revoked` (nunca apagado), os convites pendentes desse papel
   * são revogados e a remoção vai para a auditoria, tudo na mesma
   * transação. O acesso cai de imediato (login/sessão/toque só
   * aceitam vínculo `active`); o histórico fica intacto e
   * convidar o mesmo email outra vez reativa o vínculo.
   *
   * O dono pode remover qualquer papel, com duas guardas: nunca o
   * próprio vínculo de dono, e nunca o ÚLTIMO `org_admin` ativo do
   * imóvel (409 — o imóvel não fica sem administrador; convide
   * outro administrador primeiro). Repetir o pedido é idempotente.
   * Imóvel/vínculo inexistente, de outro imóvel ou com id
   * malformado responde 404.
   */
  async removeOrganizationMember(
    rawToken: string,
    organizationId: string,
    membershipId: string,
  ): Promise<RemoveOrganizationMemberResult> {
    return this.withOwner(rawToken, async (executor, session) => {
      const orgId = requireAdminPathId(organizationId);
      const targetMembershipId = requireAdminPathId(membershipId);
      const org = await this.requireActiveOrganization(executor, orgId);
      const result = await executor.query<OrganizationMemberRow>(
        `-- admin:read-organization-member
         SELECT m.id AS membership_id, m.user_id, m.role, m.status,
                m.unit_id, u.code AS unit_code, us.full_name, us.email
           FROM moravoz_core.organization_memberships m
           JOIN moravoz_core.users us ON us.id = m.user_id
           LEFT JOIN moravoz_core.units u ON u.id = m.unit_id
          WHERE m.tenant_id = $1 AND m.id = $2`,
        [orgId, targetMembershipId],
      );
      const member = result.rows[0];
      if (!member) {
        throw new NotFoundException('Membro não encontrado.');
      }
      if (member.user_id === session.userId) {
        throw new ForbiddenException(
          'Não pode remover o seu próprio vínculo de dono.',
        );
      }
      const view: RemoveOrganizationMemberResult = {
        removed: true as const,
        alreadyRemoved: member.status === 'revoked',
        membershipId: member.membership_id,
        userId: member.user_id,
        fullName: member.full_name,
        role: member.role as RemoveOrganizationMemberResult['role'],
      };
      if (member.status === 'revoked') {
        return view;
      }
      if (member.role === 'org_admin' && member.status === 'active') {
        const admins = await executor.query<{ total: number | string }>(
          `-- admin:count-active-org-admins
           SELECT count(*) AS total
             FROM moravoz_core.organization_memberships
            WHERE tenant_id = $1
              AND role = 'org_admin'
              AND status = 'active'`,
          [orgId],
        );
        if (Number(admins.rows[0]?.total ?? 0) <= 1) {
          throw new ConflictException(
            'Este é o único administrador ativo do imóvel. Convide outro administrador antes de o remover.',
          );
        }
      }
      await executor.query(
        `-- admin:revoke-member-membership
         UPDATE moravoz_core.organization_memberships
            SET status = 'revoked', updated_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [orgId, member.membership_id],
      );
      await executor.query(
        `-- admin:revoke-member-invitations
         UPDATE moravoz_core.user_invitations
            SET status = 'revoked'
          WHERE tenant_id = $1
            AND user_id = $2
            AND role = $3
            AND status = 'pending'
          RETURNING id`,
        [orgId, member.user_id, member.role],
      );
      await this.insertAudit(executor, session, {
        category: 'remove',
        action: 'organization_updated',
        entityType: 'organization',
        entityId: orgId,
        entityName: org.name,
        details:
          `Membro ${member.full_name} (${member.email}) removido do imóvel` +
          ` — papel ${roleLabel(member.role)}, acesso revogado.`,
      });
      return view;
    });
  }

  // -------------------------------------------------------------------------
  // Módulos do portão
  // -------------------------------------------------------------------------

  async listGateDevices(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly GateDeviceView[]> {
    return this.withOwner(rawToken, async (executor) => {
      await this.requireActiveOrganization(executor, organizationId);
      const result = await executor.query<GateDeviceRow>(
        `-- admin:list-gate-devices
         ${GATE_DEVICE_SELECT}
          WHERE tenant_id = $1 AND status <> 'revoked'
          ORDER BY created_at DESC, id DESC`,
        [organizationId],
      );
      // Presença Tuya real (com cache de 20 s): sem isto um módulo
      // Tuya aparecia sempre offline no painel, porque nunca recebe
      // ack MQTT nem atualiza last_seen_at. Confirmado online na
      // nuvem, regista last_seen_at para as contagens SQL
      // (onlineDeviceCount) também o verem online.
      const views: GateDeviceView[] = [];
      for (const row of result.rows) {
        let tuyaOnline: boolean | null = null;
        let effectiveRow = row;
        if (
          row.provider === 'tuya' &&
          row.status === 'active' &&
          row.tuya_device_id !== null
        ) {
          tuyaOnline =
            (await this.tuyaPresenceService?.getOnlineState(
              row.tuya_device_id,
            )) ?? null;
          const lastSeenAt =
            row.last_seen_at === null ? null : toIso(row.last_seen_at);
          const stale =
            lastSeenAt === null ||
            Date.now() - new Date(lastSeenAt).getTime() >=
              TUYA_PRESENCE_CACHE_TTL_MS;
          if (tuyaOnline === true && stale) {
            await executor.query(
              `-- admin:mark-tuya-device-seen
               UPDATE moravoz_core.gate_devices
                  SET last_seen_at = pg_catalog.now()
                WHERE tenant_id = $1
                  AND id = $2`,
              [organizationId, row.id],
            );
            effectiveRow = { ...row, last_seen_at: new Date() };
          }
        }
        views.push(mapGateDeviceRow(effectiveRow, tuyaOnline));
      }
      return views;
    });
  }

  async createGateDevice(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<GateDeviceView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const input = validateCreateGateDeviceInput(body);
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      const existingUid = await executor.query(
        `-- admin:check-device-hardware-uid
         SELECT 1 FROM moravoz_core.gate_devices WHERE hardware_uid = $1`,
        [input.hardwareUid],
      );
      if (existingUid.rowCount !== 0) {
        throw new ConflictException(
          'Já existe um módulo com este identificador de hardware.',
        );
      }
      const deviceCode = await this.reserveUniqueDeviceCode(
        executor,
        organizationId,
        input.deviceCode,
      );
      const mqttClientId = `mv.${organizationId.slice(0, 8)}.${deviceCode}`;
      const mqttTopicPrefix = `moravoz/${organizationId}/devices/${deviceCode}`;
      let inserted: GateDeviceRow;
      try {
        const result = await executor.query<GateDeviceRow>(
          `-- admin:insert-gate-device
           INSERT INTO moravoz_core.gate_devices
             (tenant_id, name, device_code, hardware_uid, device_type,
              provider, tuya_device_id, tuya_switch_code,
              activation_type, relay_channel, pulse_duration_ms,
              mqtt_client_id, mqtt_topic_prefix, firmware_version,
              wifi_ssid, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'provisioning')
           RETURNING id, tenant_id, name, device_code, hardware_uid, device_type,
             provider, tuya_device_id, tuya_switch_code,
             activation_type, relay_channel, pulse_duration_ms, wifi_ssid,
             firmware_version, status, last_seen_at, created_at, updated_at`,
          [
            organizationId,
            input.name,
            deviceCode,
            input.hardwareUid,
            input.deviceType,
            input.provider,
            input.tuyaDeviceId,
            input.tuyaSwitchCode,
            input.activationType,
            input.relayChannel,
            input.pulseDurationMs,
            mqttClientId,
            mqttTopicPrefix,
            input.firmwareVersion,
            input.wifiSsid,
          ],
        );
        inserted = result.rows[0] as GateDeviceRow;
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            'Já existe um módulo com este código ou identificador neste imóvel.',
          );
        }
        throw error;
      }
      await this.insertAudit(executor, session, {
        category: 'add',
        action: 'gate_device_created',
        entityType: 'gate_device',
        entityId: inserted.id,
        entityName: inserted.name,
        details:
          `${org.name} · ${ACTIVATION_TYPE_LABELS[input.activationType]} · ` +
          `pulso ${input.pulseDurationMs} ms · ${deviceCode}` +
          (input.provider === 'tuya'
            ? ` · Tuya ${input.tuyaSwitchCode ?? ''}`
            : ''),
      });
      return mapGateDeviceRow(inserted);
    });
  }

  async updateGateDevice(
    rawToken: string,
    organizationId: string,
    deviceId: string,
    body: unknown,
  ): Promise<GateDeviceView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const patch = validateUpdateGateDeviceInput(body);
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      const current = await this.readGateDeviceById(
        executor,
        organizationId,
        deviceId,
      );
      const merged = {
        name: patch.name ?? current.name,
        provider: patch.provider ?? current.provider,
        tuyaDeviceId:
          patch.tuyaDeviceId !== undefined
            ? patch.tuyaDeviceId
            : current.tuyaDeviceId,
        tuyaSwitchCode:
          patch.tuyaSwitchCode !== undefined
            ? patch.tuyaSwitchCode
            : current.tuyaSwitchCode,
        deviceType: current.deviceType,
        activationType: patch.activationType ?? current.activationType,
        relayChannel: patch.relayChannel ?? current.relayChannel,
        pulseDurationMs: patch.pulseDurationMs ?? current.pulseDurationMs,
        wifiSsid: patch.wifiSsid !== undefined ? patch.wifiSsid : current.wifiSsid,
        firmwareVersion:
          patch.firmwareVersion !== undefined
            ? patch.firmwareVersion
            : current.firmwareVersion,
        status: patch.status ?? current.status,
      };
      // Mudar o provedor implica mudar o hardware: um módulo Tuya é
      // sempre `tuya_switch`; ao voltar a `mqtt`, volta a `esp32_relay`.
      if (merged.provider === 'tuya') {
        merged.deviceType = 'tuya_switch';
      } else if (merged.deviceType === 'tuya_switch') {
        merged.deviceType = 'esp32_relay';
      }
      assertGateDeviceTuyaCoherence({
        provider: merged.provider,
        deviceType: merged.deviceType,
        relayChannel: merged.relayChannel,
        tuyaDeviceId: merged.tuyaDeviceId,
        tuyaSwitchCode: merged.tuyaSwitchCode,
      });
      await executor.query(
        `-- admin:update-gate-device
         UPDATE moravoz_core.gate_devices
            SET name = $3, device_type = $4, provider = $5,
                tuya_device_id = $6, tuya_switch_code = $7,
                activation_type = $8, relay_channel = $9,
                pulse_duration_ms = $10, wifi_ssid = $11,
                firmware_version = $12, status = $13
          WHERE tenant_id = $1 AND id = $2`,
        [
          organizationId,
          deviceId,
          merged.name,
          merged.deviceType,
          merged.provider,
          merged.tuyaDeviceId,
          merged.tuyaSwitchCode,
          merged.activationType,
          merged.relayChannel,
          merged.pulseDurationMs,
          merged.wifiSsid,
          merged.firmwareVersion,
          merged.status,
        ],
      );
      const changes: string[] = [];
      if (merged.name !== current.name) {
        changes.push(`Nome: ${current.name} → ${merged.name}`);
      }
      if (merged.provider !== current.provider) {
        changes.push(
          `Provedor: ${GATE_DEVICE_PROVIDER_LABELS[current.provider]} → ${GATE_DEVICE_PROVIDER_LABELS[merged.provider]}`,
        );
      }
      if (merged.tuyaSwitchCode !== current.tuyaSwitchCode) {
        changes.push(
          `Canal Tuya: ${current.tuyaSwitchCode ?? '—'} → ${merged.tuyaSwitchCode ?? '—'}`,
        );
      }
      if (merged.activationType !== current.activationType) {
        changes.push(
          `Acionamento: ${ACTIVATION_TYPE_LABELS[current.activationType]} → ${ACTIVATION_TYPE_LABELS[merged.activationType]}`,
        );
      }
      if (merged.pulseDurationMs !== current.pulseDurationMs) {
        changes.push(
          `Pulso: ${current.pulseDurationMs} ms → ${merged.pulseDurationMs} ms`,
        );
      }
      if (merged.relayChannel !== current.relayChannel) {
        changes.push(
          `Canal do relé: ${current.relayChannel} → ${merged.relayChannel}`,
        );
      }
      if (merged.wifiSsid !== current.wifiSsid) {
        changes.push(
          `Wi-Fi: ${current.wifiSsid ?? '—'} → ${merged.wifiSsid ?? '—'}`,
        );
      }
      if (merged.status !== current.status) {
        changes.push(
          `Estado: ${DEVICE_STATUS_LABELS[merged.status] ?? merged.status}`,
        );
      }
      if (changes.length > 0) {
        await this.insertAudit(executor, session, {
          category: 'edit',
          action: 'gate_device_updated',
          entityType: 'gate_device',
          entityId: deviceId,
          entityName: merged.name,
          details: `${org.name} · ${changes.join('; ')}`,
        });
      }
      return this.readGateDeviceById(executor, organizationId, deviceId);
    });
  }

  async removeGateDevice(
    rawToken: string,
    organizationId: string,
    deviceId: string,
  ): Promise<GateDeviceView> {
    return this.withOwner(rawToken, async (executor, session) => {
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      const current = await this.readGateDeviceById(
        executor,
        organizationId,
        deviceId,
      );
      const removed = await executor.query(
        `-- admin:revoke-gate-device
         UPDATE moravoz_core.gate_devices
            SET status = 'revoked'
          WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'
          RETURNING id`,
        [organizationId, deviceId],
      );
      if (removed.rowCount !== 1) {
        throw new NotFoundException('Módulo não encontrado.');
      }
      await this.insertAudit(executor, session, {
        category: 'remove',
        action: 'gate_device_removed',
        entityType: 'gate_device',
        entityId: deviceId,
        entityName: current.name,
        details: `${org.name} · ${current.name} · ${current.deviceCode}`,
      });
      // O módulo revogado já não aparece nas listas; devolve-se a
      // última visão conhecida, com o estado revogado.
      return { ...current, status: 'revoked', online: false };
    });
  }

  /**
   * Teste de portão pelo painel do dono (item 4): pulsa o módulo
   * indicado do imóvel indicado, para confirmar a instalação. Só o
   * dono (sessão `global_admin`); o módulo tem de ser DESTE imóvel
   * (outro imóvel/malformado: 404; não testável: 409 — regras no
   * `GateService.dispatchTestCommand`, com cooldown por módulo).
   *
   * O dono não tem vínculo no imóvel, por isso o comando vai sem
   * ator em `gate_access_logs` (origem `system_test`, como os
   * comandos anónimos) e o ator fica na auditoria de gestão:
   * `gate_device_updated` com «Teste de portão: …» nos detalhes,
   * na mesma transação. Resultado honesto na resposta.
   */
  async testGateDevice(
    rawToken: string,
    organizationId: string,
    deviceId: string,
  ): Promise<GateTestResult> {
    if (!this.gateService) {
      throw new ConflictException('Teste de portão indisponível.');
    }
    const gateService = this.gateService;
    return this.withOwner(rawToken, async (executor, session) => {
      const org = await this.requireActiveOrganization(
        executor,
        organizationId,
      );
      const result = await gateService.dispatchTestCommand(executor, {
        tenantId: organizationId,
        gateDeviceId: deviceId,
        triggeredByUserId: null,
        triggeredByMembershipId: null,
      });
      await this.insertAudit(executor, session, {
        category: 'edit',
        action: 'gate_device_updated',
        entityType: 'gate_device',
        entityId: result.gateDeviceId,
        entityName: result.deviceName,
        details:
          `${org.name} · Teste de portão: ${result.status}` +
          (result.resultCode ? ` (${result.resultCode})` : '') +
          ` · comando ${result.commandId}`,
      });
      return result;
    });
  }

  // -------------------------------------------------------------------------
  // Relatório (auditoria) e resumo
  // -------------------------------------------------------------------------

  async listAuditLog(
    rawToken: string,
    category: unknown,
    limit: unknown,
  ): Promise<readonly AdminAuditLogEntry[]> {
    return this.withOwner(rawToken, async (executor) => {
      let categoryFilter: AuditCategory | null = null;
      if (category !== undefined && category !== null && category !== '') {
        if (!isAuditCategory(category)) {
          throw new BadRequestException(
            'O filtro "categoria" precisa ser "add", "edit" ou "remove".',
          );
        }
        categoryFilter = category;
      }
      const parsedLimit =
        limit === undefined || limit === null || limit === ''
          ? 50
          : Number(limit);
      const safeLimit =
        Number.isInteger(parsedLimit) && parsedLimit >= 1
          ? Math.min(parsedLimit, 200)
          : 50;
      const result = await executor.query<AuditLogRow>(
        `-- admin:list-audit-log
         SELECT a.id, a.category, a.action, a.entity_type, a.entity_id,
                a.entity_name, a.details, a.actor_user_id, a.actor_name,
                a.actor_role, a.tenant_id, o.name AS tenant_name,
                a.created_at
           FROM moravoz_core.admin_audit_log a
           LEFT JOIN moravoz_core.organizations o ON o.id = a.tenant_id
          WHERE ($1::text IS NULL OR a.category = $1)
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $2`,
        [categoryFilter, safeLimit],
      );
      return result.rows.map(mapAuditLogRow);
    });
  }

  async getSummary(rawToken: string): Promise<AdminSummary> {
    return this.withOwner(rawToken, async (executor) => {
      const result = await executor.query<{
        condominiums: number | string;
        residences: number | string;
        seasonal_houses: number | string;
        devices_online: number | string;
        devices_total: number | string;
        audit_events_today: number | string;
      }>(
        `-- admin:summary
         SELECT
           (SELECT count(*) FROM moravoz_core.organizations
             WHERE organization_type = 'condominium' AND status <> 'archived') AS condominiums,
           (SELECT count(*) FROM moravoz_core.organizations
             WHERE organization_type = 'residence' AND status <> 'archived') AS residences,
           (SELECT count(*) FROM moravoz_core.organizations
             WHERE organization_type = 'seasonal_house' AND status <> 'archived') AS seasonal_houses,
           (SELECT count(*) FROM moravoz_core.gate_devices
             WHERE ${ONLINE_DEVICE_CONDITION}) AS devices_online,
           (SELECT count(*) FROM moravoz_core.gate_devices
             WHERE status <> 'revoked') AS devices_total,
           (SELECT count(*) FROM moravoz_core.admin_audit_log
             WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo')
               AT TIME ZONE 'America/Sao_Paulo') AS audit_events_today`,
      );
      const row = result.rows[0] as {
        condominiums: number | string;
        residences: number | string;
        seasonal_houses: number | string;
        devices_online: number | string;
        devices_total: number | string;
        audit_events_today: number | string;
      };
      const condominiums = toCount(row.condominiums);
      const residences = toCount(row.residences);
      const seasonalHouses = toCount(row.seasonal_houses);
      const devicesOnline = toCount(row.devices_online);
      const devicesTotal = toCount(row.devices_total);
      return {
        condominiums,
        residences,
        seasonalHouses,
        totalOrganizations: condominiums + residences + seasonalHouses,
        devicesOnline,
        devicesOffline: Math.max(0, devicesTotal - devicesOnline),
        devicesTotal,
        auditEventsToday: toCount(row.audit_events_today),
      };
    });
  }

  // -------------------------------------------------------------------------
  // Apoio interno
  // -------------------------------------------------------------------------

  private async withOwner<T>(
    rawToken: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedOwnerSession,
    ) => Promise<T>,
  ): Promise<T> {
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      operation,
    );
  }

  private async readOrganizationById(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<OrganizationView> {
    const result = await executor.query<OrganizationRow>(
      `-- admin:get-organization
       ${ORGANIZATION_SELECT}
        WHERE o.id = $1`,
      [organizationId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Imóvel não encontrado.');
    }
    return mapOrganizationRow(row);
  }

  /**
   * O imóvel tem de existir e não estar arquivado para gerir módulos
   * ou ser editado. Devolve id/nome/slug/tipo para as mensagens de auditoria.
   */
  private async requireActiveOrganization(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<{ id: string; name: string; slug: string; type: OrganizationType }> {
    const result = await executor.query<{
      id: string;
      name: string;
      slug: string;
      organization_type: string;
      status: string;
    }>(
      `-- admin:require-active-organization
       SELECT id, name, slug, organization_type, status
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [organizationId],
    );
    const row = result.rows[0];
    if (!row || row.status === 'archived') {
      throw new NotFoundException('Imóvel não encontrado.');
    }
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      type: row.organization_type as OrganizationType,
    };
  }

  /**
   * Unidade única da casa de temporada (code `UNICA`, tipo `house`).
   * Cria-a quando o imóvel ainda não tem nenhuma; com mais de uma
   * unidade ativa, o convite fixo não sabe a qual pertence e recusa.
   */
  private async ensureSingleSeasonalUnit(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<string> {
    const existing = await executor.query<{ id: string }>(
      `-- admin:list-org-units
       SELECT id
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [organizationId],
    );
    if (existing.rows.length === 1) {
      return (existing.rows[0] as { id: string }).id;
    }
    if (existing.rows.length > 1) {
      throw new ConflictException(
        'A casa de temporada tem mais de uma unidade: o convite fixo exige unidade única.',
      );
    }
    const created = await executor.query<{ id: string }>(
      `-- admin:insert-seasonal-unit
       INSERT INTO moravoz_core.units (tenant_id, code, unit_type, status)
       VALUES ($1, 'UNICA', 'house', 'active')
       RETURNING id`,
      [organizationId],
    );
    const row = created.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new ConflictException(
        'Não foi possível criar a unidade da casa de temporada.',
      );
    }
    return row.id;
  }

  /**
   * Unidade única da residência (code `UNICA`, tipo `house`).
   * Igual à da casa de temporada: a residência é um só imóvel e a
   * unidade existe desde a criação, por isso o detalhe não mostra
   * gestão de unidades. Cria-a quando o imóvel ainda não tem nenhuma
   * (residência criada antes desta regra); com mais de uma unidade
   * ativa, recusa — a residência é de unidade única por desenho.
   */
  private async ensureSingleResidenceUnit(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<string> {
    const existing = await this.listActiveUnitIds(executor, organizationId);
    if (existing.length === 1) {
      return (existing[0] as { id: string }).id;
    }
    if (existing.length > 1) {
      throw new ConflictException(
        'A residência tem mais de uma unidade: a residência é de unidade única.',
      );
    }
    const created = await executor.query<{ id: string }>(
      `-- admin:insert-residence-unit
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
   * Vínculo `org_admin` do dono no imóvel (sem unidade). O trigger de
   * `unit_invitations` (0002) exige que o emissor do convite tenha um
   * vínculo ativo com papel `org_admin`, `syndic` ou `resident_owner`
   * — e o dono, por desenho, não tem vínculo nenhum. Para a casa de
   * temporada, o dono É o administrador do imóvel, por isso o vínculo
   * é criado aqui (uma única vez por imóvel) e serve só como emissor
   * do convite fixo: não conta como morador (o papel não é de
   * moradia), não tem unidade (não aparece na lista de moradores da
   * unidade) e não dá ao dono acesso de tenant (o token do dono
   * continua a ser `global_admin`, sem tenant).
   */
  private async ensureOwnerMembership(
    executor: QueryExecutor,
    organizationId: string,
    ownerUserId: string,
  ): Promise<string> {
    const found = await executor.query<{ id: string }>(
      `-- admin:check-owner-membership
       SELECT id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = 'org_admin'
          AND unit_id IS NULL
          AND status = 'active'`,
      [organizationId, ownerUserId],
    );
    const existing = found.rows[0] as { id: string } | undefined;
    if (existing) {
      return existing.id;
    }
    const created = await executor.query<{ id: string }>(
      `-- admin:insert-owner-membership
       INSERT INTO moravoz_core.organization_memberships
         (tenant_id, user_id, role, status)
       VALUES ($1, $2, 'org_admin', 'active')
       RETURNING id`,
      [organizationId, ownerUserId],
    );
    const row = created.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new ConflictException(
        'Não foi possível criar o vínculo do proprietário neste imóvel.',
      );
    }
    return row.id;
  }

  /**
   * Convites do cadastro do imóvel (passo 2), dentro da mesma
   * transação da criação/edição: administrador → `org_admin`;
   * moradores → `resident` (na unidade indicada, no condomínio;
   * na unidade única, na residência); gestores da casa de
   * temporada → `org_admin` (sem vínculo de morador — gerem a casa
   * e as senhas dos hóspedes e NÃO recebem chamadas).
   *
   * Um email já convidado (pendente) ou já membro ativo com esse
   * papel/unidade é ignorado — devolvido em `skipped`, sem erro e
   * sem novo convite. É o que permite reenviar o formulário de
   * edição sem re-convidar quem já foi convidado.
   *
   * Os emails saem DEPOIS do commit, pelo chamador, com
   * `sendRegistrationInvitationEmails` — um convite revertido
   * (rollback) nunca recebe email.
   */
  private async createRegistrationInvitations(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    organizationId: string,
    type: OrganizationType,
    adminContact: RegistrationContactInput | null,
    residentContacts: readonly ResidentRegistrationContactInput[],
  ): Promise<{
    pending: PendingRegistrationInvitation[];
    skipped: SkippedRegistrationInvitation[];
  }> {
    const specs: {
      contact: RegistrationContactInput;
      role: 'org_admin' | 'resident';
      unitCode: string | null;
    }[] = [];
    if (adminContact !== null) {
      specs.push({ contact: adminContact, role: 'org_admin', unitCode: null });
    }
    for (const contact of residentContacts) {
      if (type === 'seasonal_house') {
        specs.push({ contact, role: 'org_admin', unitCode: null });
      } else {
        specs.push({
          contact,
          role: 'resident',
          unitCode: type === 'condominium' ? contact.unitCode : null,
        });
      }
    }
    const pending: PendingRegistrationInvitation[] = [];
    const skipped: SkippedRegistrationInvitation[] = [];
    let singleUnitId: string | null = null;
    if (type === 'residence' && specs.some((s) => s.role === 'resident')) {
      singleUnitId = await this.ensureSingleResidenceUnit(
        executor,
        organizationId,
      );
    }
    for (const spec of specs) {
      let unitId: string | null = null;
      if (spec.role === 'resident') {
        if (type === 'condominium') {
          if (spec.unitCode === null) {
            throw new BadRequestException(
              'Cada morador do condomínio precisa da unidade.',
            );
          }
          unitId = await this.findOrCreateUnitByCode(
            executor,
            organizationId,
            spec.unitCode,
          );
        } else {
          unitId = singleUnitId;
        }
      }
      const existing =
        await this.invitationService.checkExistingAccess(executor, organizationId, {
          email: spec.contact.email,
          role: spec.role,
          unitId,
        });
      if (existing !== null) {
        skipped.push({ email: spec.contact.email, reason: existing });
        continue;
      }
      pending.push(
        await this.createRegistrationInvitation(executor, session, organizationId, {
          email: spec.contact.email,
          fullName: spec.contact.fullName,
          role: spec.role,
          unitId,
        }),
      );
    }
    return { pending, skipped };
  }

  private async createRegistrationInvitation(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    organizationId: string,
    input: CreateInvitationInput,
  ): Promise<PendingRegistrationInvitation> {
    const created =
      await this.invitationService.createInvitationInTransaction(executor, {
        tenantId: organizationId,
        input,
        invitedBy: session.userId,
      });
    return {
      view: created.view,
      token: created.token,
      existingAccount: created.existingAccount,
    };
  }

  /**
   * Envia os emails dos convites do cadastro, depois do commit.
   * Nunca lança por falha de envio: `emailSent: false` quando o
   * email não está configurado (a resposta traz o link para
   * partilha manual, igual ao convite avulso).
   */
  private async sendRegistrationInvitationEmails(
    pending: readonly PendingRegistrationInvitation[],
    invitedByName: string,
  ): Promise<readonly InvitationCreatedView[]> {
    const created: InvitationCreatedView[] = [];
    for (const item of pending) {
      const emailResult = await this.invitationService.sendInvitationEmail({
        toEmail: item.view.email,
        toFullName: item.view.fullName,
        organizationName: item.view.organizationName,
        invitedByName,
        role: item.view.role,
        token: item.token,
        existingAccount: item.existingAccount,
      });
      created.push({
        ...item.view,
        invitationUrl: buildInvitationUrl(item.token),
        emailSent: emailResult.sent,
      });
    }
    return created;
  }

  /**
   * Unidade do condomínio pelo código: reutiliza a unidade ativa
   * com esse código (a mais antiga, quando há mais de uma) ou
   * cria-a (tipo `apartment`, sem bloco) na mesma transação.
   * Coerente com a filosofia de auto-criação já existente (a
   * unidade única da residência/casa de temporada nasce sozinha):
   * o dono indica o código no cadastro e não precisa de registar
   * a unidade à mão primeiro.
   */
  private async findOrCreateUnitByCode(
    executor: QueryExecutor,
    organizationId: string,
    code: string,
  ): Promise<string> {
    const existing = await executor.query<{ id: string }>(
      `-- admin:unit-by-code
       SELECT id
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND code = $2 AND status = 'active'
        ORDER BY created_at ASC, id ASC
        LIMIT 1`,
      [organizationId, code],
    );
    const found = existing.rows[0];
    if (found) return found.id;
    try {
      const created = await executor.query<{ id: string }>(
        `-- admin:insert-unit-by-code
         INSERT INTO moravoz_core.units (tenant_id, code, unit_type, status)
         VALUES ($1, $2, 'apartment', 'active')
         RETURNING id`,
        [organizationId, code],
      );
      const row = created.rows[0];
      if (!row) {
        throw new ConflictException('Não foi possível criar a unidade.');
      }
      return row.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Corrida com outra criação da mesma unidade: reler.
        const retry = await executor.query<{ id: string }>(
          `-- admin:unit-by-code
           SELECT id
             FROM moravoz_core.units
            WHERE tenant_id = $1 AND code = $2 AND status = 'active'
            ORDER BY created_at ASC, id ASC
            LIMIT 1`,
          [organizationId, code],
        );
        const row = retry.rows[0];
        if (row) return row.id;
      }
      throw error;
    }
  }

  /** Nome do dono para o email de convite ("Convidado por …"). */
  private async loadOwnerFullName(
    executor: QueryExecutor,
    ownerUserId: string,
  ): Promise<string> {
    const result = await executor.query<{ full_name: string | null }>(
      `-- admin:owner-full-name
       SELECT full_name FROM moravoz_core.users WHERE id = $1`,
      [ownerUserId],
    );
    const row = result.rows[0];
    return row?.full_name ?? 'MoraVoz';
  }

  /**
   * Resumo dos convites para o detalhe da auditoria. O CHECK de
   * `admin_audit_log.details` (migration 0010) aceita no máximo
   * 1000 caracteres — listam-se no máximo 5 pessoas e corta-se a
   * 900, para caber junto à descrição do imóvel.
   */
  private describeRegistrationInvitations(
    pending: readonly PendingRegistrationInvitation[],
  ): string {
    const shown = pending.slice(0, 5).map(
      (p) =>
        `${p.view.fullName} (${p.view.email}) — ` +
        (p.view.role === 'org_admin' ? 'administrador' : 'morador'),
    );
    const suffix =
      pending.length > 5 ? ` e mais ${pending.length - 5}` : '';
    const summary =
      `${pending.length} ${pending.length === 1 ? 'convite criado' : 'convites criados'}: ` +
      shown.join('; ') +
      suffix;
    return summary.length > 900 ? summary.slice(0, 900) + '…' : summary;
  }

  /**
   * Unidade ativa do imóvel, ou 404 (inexistente, inativa ou de outro
   * condomínio — nunca se revela a qual dos casos).
   */
  private async requireActiveUnit(
    executor: QueryExecutor,
    organizationId: string,
    unitId: string,
  ): Promise<{ id: string; code: string }> {
    const result = await executor.query<{ id: string; code: string }>(
      `-- admin:get-active-unit
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
      [organizationId, unitId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Unidade não encontrada.');
    }
    return { id: row.id, code: row.code };
  }

  /** Unidades ativas do imóvel (id + código), por ordem de criação. */
  private async listActiveUnitIds(
    executor: QueryExecutor,
    organizationId: string,
  ): Promise<readonly { id: string; code: string }[]> {
    const result = await executor.query<{ id: string; code: string }>(
      `-- admin:list-org-units-with-code
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [organizationId],
    );
    return result.rows as readonly { id: string; code: string }[];
  }

  /**
   * Emite o convite QR fixo do imóvel: revoga o anterior (se existir)
   * e insere outro com token novo e validade de 5 anos. O convite é
   * emitido para o próprio dono (e-mail e nome da conta), como
   * `resident_owner` — o convite fixo representa o imóvel, não um
   * morador convidado, e nunca é aceite (fica sempre `approved`). O
   * token em claro só sai daqui, uma vez. A unicidade de um só QR
   * fixo aprovado por imóvel é imposta também no banco pelo índice
   * parcial `uq_unit_invitations_fixed_qr_per_tenant` (0014).
   */
  private async issueFixedQrInvitation(
    executor: QueryExecutor,
    organizationId: string,
    unitId: string | null,
    ownerUserId: string,
    membershipId: string,
  ): Promise<QrInvitation> {
    const owner = await executor.query<{
      full_name?: unknown;
      email?: unknown;
    }>(
      `-- admin:owner-contact
       SELECT full_name, email FROM moravoz_core.users WHERE id = $1`,
      [ownerUserId],
    );
    const ownerRow = owner.rows[0];
    const ownerEmail =
      typeof ownerRow?.email === 'string' ? ownerRow.email : null;
    const ownerName =
      typeof ownerRow?.full_name === 'string' &&
      ownerRow.full_name.trim().length > 0
        ? ownerRow.full_name.trim()
        : null;
    if (!ownerEmail) {
      throw new NotFoundException('Usuário proprietário não encontrado.');
    }
    await executor.query(
      `-- admin:revoke-fixed-qr-invitation
       UPDATE moravoz_core.unit_invitations
          SET status = 'revoked',
              revoked_by_user_id = $2,
              revoked_by_membership_id = $3,
              revoked_at = now()
        WHERE tenant_id = $1
          AND is_fixed_qr_invitation = TRUE
          AND status = 'approved'`,
      [organizationId, ownerUserId, membershipId],
    );
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SEASONAL_INVITATION_VALIDITY_MS);
    await executor.query(
      `-- admin:insert-fixed-qr-invitation
       INSERT INTO moravoz_core.unit_invitations
         (tenant_id, unit_id, invited_email, invited_full_name,
          target_role, status, activation_token_hash,
          invited_by_user_id, invited_by_membership_id,
          expires_at, is_fixed_qr_invitation)
       VALUES ($1, $2, $3, $4, 'resident_owner', 'approved', $5, $6, $7, $8, TRUE)`,
      [
        organizationId,
        unitId,
        ownerEmail,
        ownerName,
        hashInvitationToken(token),
        ownerUserId,
        membershipId,
        expiresAt.toISOString(),
      ],
    );
    return { token, url: `/?convite=${token}` };
  }

  /**
   * Garante o ponto de chamada QR ativo que a chamada do visitante
   * exige (`CallService` recusa 409 sem ponto): `unit_direct` para a
   * unidade do convite, ou `condominium_entrance` (sem unidade) para
   * o QR da portaria. Reutiliza o ponto ativo que já existir; só cria
   * quando não há nenhum. O `public_token` (32+ base64url, único) é
   * exigido pela 0002 mas nunca é lido por nenhum código — fica
   * guardado para o QR do ponto, se um dia for usado.
   */
  private async ensureQrCallPoint(
    executor: QueryExecutor,
    organizationId: string,
    unitId: string | null,
    organizationName: string,
    unitCode: string | null,
  ): Promise<void> {
    const pointScope =
      unitId === null ? 'condominium_entrance' : 'unit_direct';
    const existing = await executor.query<{ id: string }>(
      `-- admin:check-qr-point
       SELECT id
         FROM moravoz_core.qr_call_points
        WHERE tenant_id = $1
          AND point_scope = $2
          AND status = 'active'
          AND (unit_id = $3 OR ($3::uuid IS NULL AND unit_id IS NULL))
        LIMIT 1`,
      [organizationId, pointScope, unitId],
    );
    if (existing.rows[0]) {
      return;
    }
    const label =
      unitId === null
        ? `Portaria — ${organizationName}`.slice(0, 120)
        : `Portaria — Unidade ${unitCode ?? ''}`.slice(0, 120);
    await executor.query(
      `-- admin:insert-qr-point
       INSERT INTO moravoz_core.qr_call_points
         (tenant_id, unit_id, point_scope, label, public_token, status)
       VALUES ($1, $2, $3, $4, $5, 'active')`,
      [
        organizationId,
        unitId,
        pointScope,
        label,
        randomBytes(32).toString('base64url'),
      ],
    );
  }

  /**
   * Emite o convite fixo da unidade única: revoga o anterior (se
   * existir) e insere outro com token novo e validade de 5 anos. O
   * convite é emitido para o próprio dono (e-mail e nome da conta),
   * como `resident_owner` da unidade — o convite fixo representa a
   * casa, não um morador convidado, e nunca é aceite (fica sempre
   * `approved`). O token em claro só sai daqui, uma vez.
   */
  private async issueFixedSeasonalInvitation(
    executor: QueryExecutor,
    organizationId: string,
    unitId: string,
    ownerUserId: string,
    membershipId: string,
  ): Promise<SeasonalInvitation> {
    const owner = await executor.query<{
      full_name?: unknown;
      email?: unknown;
    }>(
      `-- admin:owner-contact
       SELECT full_name, email FROM moravoz_core.users WHERE id = $1`,
      [ownerUserId],
    );
    const ownerRow = owner.rows[0];
    const ownerEmail =
      typeof ownerRow?.email === 'string' ? ownerRow.email : null;
    const ownerName =
      typeof ownerRow?.full_name === 'string' &&
      ownerRow.full_name.trim().length > 0
        ? ownerRow.full_name.trim()
        : null;
    if (!ownerEmail) {
      throw new NotFoundException('Usuário proprietário não encontrado.');
    }
    await executor.query(
      `-- admin:revoke-fixed-invitation
       UPDATE moravoz_core.unit_invitations
          SET status = 'revoked',
              revoked_by_user_id = $3,
              revoked_by_membership_id = $4,
              revoked_at = now()
        WHERE tenant_id = $1
          AND unit_id = $2
          AND is_fixed_seasonal_invitation = TRUE
          AND status = 'approved'`,
      [organizationId, unitId, ownerUserId, membershipId],
    );
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SEASONAL_INVITATION_VALIDITY_MS);
    await executor.query(
      `-- admin:insert-fixed-invitation
       INSERT INTO moravoz_core.unit_invitations
         (tenant_id, unit_id, invited_email, invited_full_name,
          target_role, status, activation_token_hash,
          invited_by_user_id, invited_by_membership_id,
          expires_at, is_fixed_seasonal_invitation)
       VALUES ($1, $2, $3, $4, 'resident_owner', 'approved', $5, $6, $7, $8, TRUE)`,
      [
        organizationId,
        unitId,
        ownerEmail,
        ownerName,
        hashInvitationToken(token),
        ownerUserId,
        membershipId,
        expiresAt.toISOString(),
      ],
    );
    return { token, url: `/?convite=${token}` };
  }

  private async readGateDeviceById(
    executor: QueryExecutor,
    organizationId: string,
    deviceId: string,
  ): Promise<GateDeviceView> {
    const result = await executor.query<GateDeviceRow>(
      `-- admin:get-gate-device
       ${GATE_DEVICE_SELECT}
        WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'`,
      [organizationId, deviceId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Módulo não encontrado.');
    }
    return mapGateDeviceRow(row);
  }

  private async reserveUniqueSlug(
    executor: QueryExecutor,
    name: string,
  ): Promise<string> {
    const base = slugifyOrganizationName(name);
    let candidate = base;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const existing = await executor.query(
        `-- admin:check-organization-slug
         SELECT 1 FROM moravoz_core.organizations WHERE slug = $1`,
        [candidate],
      );
      if (existing.rowCount === 0) {
        return candidate;
      }
      candidate = `${base}-${attempt + 2}`;
    }
    throw new ConflictException(
      'Não foi possível gerar um identificador único para este imóvel.',
    );
  }

  private async reserveUniqueDeviceCode(
    executor: QueryExecutor,
    organizationId: string,
    requested: string | null,
  ): Promise<string> {
    if (requested !== null) {
      const existing = await executor.query(
        `-- admin:check-device-code
         SELECT 1 FROM moravoz_core.gate_devices
          WHERE tenant_id = $1 AND device_code = $2`,
        [organizationId, requested],
      );
      if (existing.rowCount !== 0) {
        throw new ConflictException(
          'Já existe um módulo com este código neste imóvel.',
        );
      }
      return requested;
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `MV-ESP32-${String(randomInt(1000, 10000))}`;
      const existing = await executor.query(
        `-- admin:check-device-code
         SELECT 1 FROM moravoz_core.gate_devices
          WHERE tenant_id = $1 AND device_code = $2`,
        [organizationId, candidate],
      );
      if (existing.rowCount === 0) {
        return candidate;
      }
    }
    throw new ConflictException(
      'Não foi possível gerar um código único para este módulo.',
    );
  }

  private describeCreatedOrganization(input: CreateOrganizationInput): string {
    const parts: string[] = [
      ORGANIZATION_TYPE_LABELS[input.type],
      `plano ${PLAN_LABELS[input.plan]}`,
    ];
    if (input.address) {
      parts.push(input.address);
    }
    if (input.declaredUnitCount !== null) {
      parts.push(
        `${input.declaredUnitCount} ${input.declaredUnitCount === 1 ? 'unidade' : 'unidades'}`,
      );
    }
    return parts.join(' · ');
  }

  private describeOrganizationChanges(
    current: OrganizationView,
    merged: {
      name: string;
      plan: Plan;
      logoUrl: string | null;
      address: string | null;
      latitude: number | null;
      longitude: number | null;
      entrancePhotoUrl: string | null;
      declaredUnitCount: number | null;
      status: string;
    },
  ): string[] {
    const changes: string[] = [];
    if (merged.name !== current.name) {
      changes.push(`Nome: ${current.name} → ${merged.name}`);
    }
    if (merged.plan !== current.plan) {
      changes.push(
        `Plano: ${PLAN_LABELS[current.plan]} → ${PLAN_LABELS[merged.plan]}`,
      );
    }
    if (merged.address !== current.address) {
      changes.push(
        merged.address
          ? `Endereço: ${merged.address}`
          : 'Endereço removido',
      );
    }
    if (
      merged.latitude !== current.latitude ||
      merged.longitude !== current.longitude
    ) {
      changes.push(
        merged.latitude !== null && merged.longitude !== null
          ? `GPS: ${merged.latitude}, ${merged.longitude}`
          : 'GPS removido',
      );
    }
    if (merged.declaredUnitCount !== current.declaredUnitCount) {
      changes.push(
        `Nº de unidades: ${current.declaredUnitCount ?? '—'} → ${merged.declaredUnitCount ?? '—'}`,
      );
    }
    if (merged.logoUrl !== current.logoUrl) {
      changes.push('Logotipo alterado');
    }
    if (merged.entrancePhotoUrl !== current.entrancePhotoUrl) {
      changes.push('Foto da entrada alterada');
    }
    if (merged.status !== current.status) {
      changes.push(
        `Estado: ${ORGANIZATION_STATUS_LABELS[merged.status] ?? merged.status}`,
      );
    }
    return changes;
  }

  /**
   * Regista a ação no Relatório, na mesma transação da escrita que a
   * causou. O nome do ator é lido da conta (snapshot para o relatório).
   */
  private async insertAudit(
    executor: QueryExecutor,
    session: VerifiedOwnerSession,
    entry: AuditInsert,
  ): Promise<void> {
    const actor = await executor.query<{ full_name?: unknown }>(
      `-- admin:actor-name
       SELECT full_name FROM moravoz_core.users WHERE id = $1`,
      [session.userId],
    );
    const actorName =
      typeof actor.rows[0]?.full_name === 'string' &&
      actor.rows[0].full_name.trim().length > 0
        ? actor.rows[0].full_name.trim()
        : 'Administrador global';
    await executor.query(
      `-- admin:insert-audit-log
       INSERT INTO moravoz_core.admin_audit_log
         (actor_user_id, actor_name, actor_role, category, action,
          entity_type, entity_id, entity_name, details)
       VALUES ($1, $2, 'global_admin', $3, $4, $5, $6, $7, $8)`,
      [
        session.userId,
        actorName,
        entry.category,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.entityName,
        entry.details,
      ],
    );
  }
}

/**
 * `unitId` opcional do corpo do QR fixo: ausente, nulo ou vazio =
 * sem unidade (convite da portaria / unidade única da residência);
 * presente tem de ser um UUID válido, senão 400.
 */
function parseOptionalUnitId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const unitId = (body as Record<string, unknown>).unitId;
  if (unitId === undefined || unitId === null) {
    return null;
  }
  if (typeof unitId !== 'string' || unitId.trim().length === 0) {
    if (typeof unitId === 'string') {
      return null;
    }
    throw new BadRequestException('O campo "unitId" precisa ser um identificador de unidade.');
  }
  const trimmed = unitId.trim();
  if (!STANDARD_UUID_REGEX.test(trimmed)) {
    throw new BadRequestException('O campo "unitId" precisa ser um identificador de unidade válido.');
  }
  return trimmed.toLowerCase();
}

/** Tamanho máximo aceite da imagem do QR fixo (data URL PNG). */
const QR_IMAGE_DATA_URL_MAX_LENGTH = 300_000;

/**
 * Imagem do QR fixo (`qrImageDataUrl`): tem de ser um data URL PNG em
 * base64, com payload base64 válido e dentro do tamanho máximo — senão 400.
 */
function parseQrImageDataUrl(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('O corpo do pedido precisa ser um objeto JSON.');
  }
  const dataUrl = (body as Record<string, unknown>).qrImageDataUrl;
  if (typeof dataUrl !== 'string' || dataUrl.length === 0) {
    throw new BadRequestException('O campo "qrImageDataUrl" é obrigatório.');
  }
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" precisa ser uma imagem PNG em data URL.',
    );
  }
  if (dataUrl.length > QR_IMAGE_DATA_URL_MAX_LENGTH) {
    throw new BadRequestException('A imagem do QR é grande demais para salvar.');
  }
  const payload = dataUrl.slice(prefix.length);
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)
  ) {
    throw new BadRequestException(
      'O campo "qrImageDataUrl" precisa ser uma imagem PNG em base64 válida.',
    );
  }
  return dataUrl;
}
