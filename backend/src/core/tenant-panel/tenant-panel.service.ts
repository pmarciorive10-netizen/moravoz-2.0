import { randomBytes, randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import { roleLabel, type VerifiedAuthSession } from '../auth/auth.types';
import type { QueryExecutor } from '../database/database.types';
import { hashInvitationToken } from '../guest/guest-token';
import {
  insertTenantAudit,
  type TenantAuditActorRole,
  type TenantAuditLogEntry,
} from '../audit/audit-log';
import {
  ACTIVATION_TYPE_LABELS,
  assertGateDeviceTuyaCoherence,
  type ActivationType,
  type DeviceType,
  type OrganizationType,
  type OrganizationView,
  type Plan,
  type QrInvitation,
  type QrInvitationStatus,
  type SeasonalInvitation,
} from '../admin/admin.types';
import { resolveGateOnlineState } from '../gate/tuya-presence.service';
import { GateService, type GateTestResult } from '../gate/gate.service';
import {
  listRecentCallsForTenant,
  type RecentCallEntry,
} from '../calls/call.service';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import {
  isRemovableMemberRole,
  requireMemberPathId,
  validateCreateTenantGateDeviceInput,
  validateUpdateTenantGateDeviceInput,
  validateSaveQrImageInput,
  validateSetQrPointDefaultDeviceInput,
  validateUpdateTenantOrganizationInput,
  type QrCallPointView,
  type RemoveMemberResult,
  type TenantGateDeviceView,
  type TenantMemberView,
  type TenantOrganizationView,
} from './tenant-panel.types';

/**
 * Painel de gestão por imóvel do administrador do imóvel (passo 3;
 * passo 4: o técnico atribuído pelo dono usa o mesmo painel).
 *
 * Todas as operações passam por
 * `AuthSessionService.withTenantAdminSession`: só entram sessões de
 * tenant com papel `org_admin`, `syndic` ou `technician`, com o
 * vínculo ativo confirmado no banco, e tudo corre na transação do
 * tenant — o RLS restringe tudo ao imóvel da sessão. O tenant
 * NUNCA vem da URL, do corpo nem da query: vem da sessão validada.
 * Não há parâmetro nenhum que permita a um administrador (ou a um
 * técnico) pedir dados de outro imóvel; um id de outro imóvel
 * (ponto, módulo, unidade) responde 404, como se não existisse.
 * O técnico só tem sessão nos imóveis que o dono lhe atribuiu —
 * sem vínculo ativo naquele tenant, nem login consegue fazer
 * para ele.
 *
 * Remover morador (mecanismo provado na desatribuição de técnico
 * do passo 4): o vínculo passa a `revoked` (CHECK da migration
 * 0001 já o aceita — sem migration nova), nunca é apagado, e os
 * convites pendentes desse papel são revogados na mesma
 * transação. O acesso cai de imediato: login e validação de
 * sessão exigem vínculo `active`, e o toque/push da chamada para
 * a unidade só vai para vínculos ativos — o histórico (chamadas,
 * portão, visitas) fica intacto a referenciar a conta. Convidar
 * o mesmo email outra vez reativa o vínculo na aceitação, sem
 * tocar na senha. Regras: só papéis de morador
 * (`resident_owner`/`resident`/`dependent`) saem por aqui —
 * administrador/síndico/porteiro/técnico só o dono remove, por
 * isso o imóvel nunca fica sem `org_admin` por este caminho — e
 * ninguém remove o próprio acesso.
 *
 * Editar dados do imóvel: o administrador/síndico e o técnico
 * atribuído editam nome, endereço (estruturado, composto na mesma
 * string do painel do dono) e foto da entrada — só isso. Tipo,
 * plano, estado, slug e unidades continuam do dono: campos fora
 * da lista aceite respondem 400 sem tocar no imóvel. Mudar o nome
 * não muda o slug (como na edição do dono). A escrita corre na
 * transação do tenant e a política RLS de UPDATE de
 * `organizations` (migration 0001) só deixa tocar na linha do
 * próprio imóvel — editar outro imóvel é impossível por
 * construção, porque o tenant vem da sessão e não há parâmetro
 * nenhum para o indicar.
 *
 * Registar módulo do portão: o técnico/instalador (e o
 * administrador/síndico, a mesma superfície) regista um módulo
 * diretamente no imóvel que atende, com a mesma validação do
 * caminho do dono (partilhada) — o passo 3 deixou isto de fora
 * porque o formulário não tinha os campos de hardware/Tuya. O
 * módulo nasce `active` — já nasce funcionando (decisão do
 * Marcio, 12/12/2026; difere do registo pelo dono, que continua
 * em `provisioning`); a desativação e a remoção continuam a ser só do dono
 * (a especificação: o instalador adiciona dispositivos, não apaga
 * organizações/moradores/histórico). Credenciais nunca vão no
 * formulário: as da Tuya são da plataforma (ambiente do backend).
 * Um identificador de hardware já registado — neste ou noutro
 * imóvel — responde o mesmo 409 genérico, sem revelar onde está
 * registado (a unicidade global de `hardware_uid` impõe-no mesmo
 * quando o RLS esconde a linha do outro imóvel).
 *
 * Auditoria (migration 0021, decisão do Marcio 12/12/2026): as
 * escritas deste painel (gerar QR, mudar o módulo padrão, remover
 * morador, editar dados do imóvel) vão para
 * `moravoz_core.admin_audit_log` com tenant, ator e papel, na
 * mesma transação da ação — e a atividade recente do imóvel lê-se
 * em `listAuditLog`, isolada pelo RLS ao tenant da sessão.
 *
 * Os convites de moradores e os códigos de acesso NÃO têm
 * endpoints novos aqui: o painel web reutiliza os endpoints de
 * tenant que já existem (`/mobile/invitations` e
 * `/mobile/access-codes`), que já são isolados por tenant.
 *
 * Os ajudantes privados espelham os do `AdminService`
 * (`issueFixedQrInvitation`, `issueFixedSeasonalInvitation`,
 * `ensureQrCallPoint`, `ensureSingleResidenceUnit`,
 * `listActiveUnitIds`, `requireActiveUnit`,
 * `ORGANIZATION_SELECT`, `mapOrganizationRow`) com o administrador
 * do imóvel como emissor, em vez do dono — o mesmo padrão de
 * duplicação que o `InvitationService` já usa para a unidade única
 * da residência.
 */

const SEASONAL_INVITATION_VALIDITY_MS = 5 * 365 * 24 * 60 * 60 * 1000;
const ONLINE_WINDOW = '5 minutes';
const ONLINE_DEVICE_CONDITION = `status = 'active' AND last_seen_at > now() - interval '${ONLINE_WINDOW}'`;

interface TenantGateDeviceRow {
  readonly id: string;
  readonly name: string;
  readonly device_code: string;
  readonly device_type: string;
  readonly provider: string;
  readonly tuya_device_id: string | null;
  readonly tuya_switch_code: string | null;
  readonly activation_type: ActivationType;
  readonly relay_channel: number | string;
  readonly pulse_duration_ms: number | string;
  readonly wifi_ssid: string | null;
  readonly status: string;
  readonly last_seen_at: string | Date | null;
}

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

interface MemberRow {
  readonly membership_id: string;
  readonly user_id: string;
  readonly full_name: string;
  readonly email: string;
  readonly role: string;
  readonly unit_id: string | null;
  readonly unit_code: string | null;
  readonly status: string;
}

interface QrCallPointRow {
  readonly id: string;
  readonly label: string;
  readonly point_scope: string;
  readonly unit_id: string | null;
  readonly unit_code: string | null;
  readonly default_gate_device_id: string | null;
  readonly default_gate_device_name: string | null;
  readonly status: string;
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

/** Violação de unicidade do Postgres (`23505`), como no painel do dono. */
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

@Injectable()
export class TenantPanelService {
  constructor(
    private readonly authSessionService: AuthSessionService,
    // Teste de portão (item 4): o mesmo caminho de comando do
    // `POST /gate/open`, com origem `system_test`. Opcional no
    // construtor para os testes unitários injetarem um stub; no
    // Nest vem do `GateModule`.
    private readonly gateService?: GateService,
  ) {}

  // ------------------------------------------------------------------------
  // Resumo do imóvel
  // ------------------------------------------------------------------------

  async getOrganization(rawToken: string): Promise<TenantOrganizationView> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const org = await this.requireActiveOrganization(
          executor,
          session.tenantId as string,
        );
        return mapOrganizationRow(org);
      },
    );
  }

  /**
   * Edita nome, endereço e foto da entrada do imóvel da sessão —
   * só isso (ver `validateUpdateTenantOrganizationInput`: qualquer
   * outro campo responde 400). Quem edita: `org_admin`/`syndic` do
   * imóvel e o técnico atribuído (a mesma superfície de gestão dos
   * passos 4–5 — o Marcio pode restringir depois); morador recebe
   * 403 e o dono 401 neste painel, pela sessão. Devolve o resumo
   * atualizado, na mesma forma de `getOrganization`. A edição
   * fica registada na auditoria (só quando algo muda de facto).
   */
  async updateOrganization(
    rawToken: string,
    body: unknown,
  ): Promise<TenantOrganizationView> {
    const patch = validateUpdateTenantOrganizationInput(body);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const current = await this.requireActiveOrganization(
          executor,
          tenantId,
        );
        const updated = await executor.query<{ id: string }>(
          `-- tenant-panel:update-organization
           UPDATE moravoz_core.organizations
              SET name = $2, address = $3, entrance_photo_url = $4
            WHERE id = $1 AND status = 'active'
            RETURNING id`,
          [
            tenantId,
            patch.name ?? current.name,
            patch.address !== undefined ? patch.address : current.address,
            patch.entrancePhotoUrl !== undefined
              ? patch.entrancePhotoUrl
              : current.entrance_photo_url,
          ],
        );
        if (!updated.rows[0]) {
          throw new NotFoundException('Imóvel não encontrado.');
        }
        const org = await this.requireActiveOrganization(executor, tenantId);
        const changes: string[] = [];
        if (org.name !== current.name) {
          changes.push(`Nome: ${current.name} → ${org.name}`);
        }
        if (org.address !== current.address) {
          changes.push(
            org.address ? `Endereço: ${org.address}` : 'Endereço removido',
          );
        }
        if (org.entrance_photo_url !== current.entrance_photo_url) {
          changes.push(
            org.entrance_photo_url
              ? 'Foto da entrada alterada'
              : 'Foto da entrada removida',
          );
        }
        if (changes.length > 0) {
          await insertTenantAudit(executor, {
            tenantId,
            actorUserId: session.userId,
            actorRole: session.role as TenantAuditActorRole,
            category: 'edit',
            action: 'organization_updated',
            entityType: 'organization',
            entityId: tenantId,
            entityName: org.name,
            details: changes.join('; '),
          });
        }
        return mapOrganizationRow(org);
      },
    );
  }

  // ------------------------------------------------------------------------
  // Moradores (vínculos do imóvel)
  // ------------------------------------------------------------------------

  async listMembers(rawToken: string): Promise<readonly TenantMemberView[]> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const result = await executor.query<MemberRow>(
          `-- tenant-panel:list-members
           SELECT m.id AS membership_id, m.user_id, m.role, m.status,
                  m.unit_id, u.code AS unit_code, us.full_name, us.email
             FROM moravoz_core.organization_memberships m
             JOIN moravoz_core.users us ON us.id = m.user_id
             LEFT JOIN moravoz_core.units u ON u.id = m.unit_id
            WHERE m.tenant_id = $1 AND m.status <> 'revoked'
            ORDER BY m.status ASC, us.full_name ASC, us.email ASC`,
          [tenantId],
        );
        return result.rows.map((row) => ({
          membershipId: row.membership_id,
          userId: row.user_id,
          fullName: row.full_name,
          email: row.email,
          role: row.role as TenantMemberView['role'],
          unitId: row.unit_id,
          unitCode: row.unit_code,
          status: row.status,
        }));
      },
    );
  }

  /**
   * Remove um morador do imóvel: o vínculo passa a `revoked`
   * (nunca apagado) e os convites pendentes desse papel para a
   * mesma conta são revogados, na mesma transação — aceitar um
   * convite antigo não recria o acesso retirado. Repetir o pedido
   * é idempotente. Vínculo de outro imóvel, inexistente ou com id
   * malformado responde 404 sem revelar qual dos três.
   *
   * Quem remove: `org_admin`/`syndic` do imóvel e o técnico
   * atribuído (a mesma superfície de gestão do passo 4 — o Marcio
   * pode restringir depois). Quem sai: só
   * `resident_owner`/`resident`/`dependent`; gestão e técnico só
   * o dono remove. Ninguém remove o próprio acesso. O histórico
   * (chamadas, aberturas, visitas) não é tocado, e os outros
   * vínculos da mesma conta (outro papel ou outro imóvel) ficam
   * como estão.
   */
  async removeMember(
    rawToken: string,
    membershipId: string,
  ): Promise<RemoveMemberResult> {
    const targetMembershipId = requireMemberPathId(membershipId);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const result = await executor.query<MemberRow>(
          `-- tenant-panel:read-member
           SELECT m.id AS membership_id, m.user_id, m.role, m.status,
                  m.unit_id, u.code AS unit_code, us.full_name, us.email
             FROM moravoz_core.organization_memberships m
             JOIN moravoz_core.users us ON us.id = m.user_id
             LEFT JOIN moravoz_core.units u ON u.id = m.unit_id
            WHERE m.tenant_id = $1 AND m.id = $2`,
          [tenantId, targetMembershipId],
        );
        const member = result.rows[0];
        if (!member) {
          throw new NotFoundException('Morador não encontrado.');
        }
        if (member.user_id === session.userId) {
          throw new ForbiddenException(
            'Não pode remover o seu próprio acesso a este imóvel.',
          );
        }
        if (!isRemovableMemberRole(member.role)) {
          throw new ForbiddenException(
            'Administrador, síndico, porteiro e técnico só podem ser removidos pelo dono do MoraVoz.',
          );
        }
        const view: RemoveMemberResult = {
          removed: true as const,
          alreadyRemoved: member.status === 'revoked',
          membershipId: member.membership_id,
          userId: member.user_id,
          fullName: member.full_name,
          role: member.role as RemoveMemberResult['role'],
        };
        if (member.status === 'revoked') {
          return view;
        }
        await executor.query(
          `-- tenant-panel:revoke-member-membership
           UPDATE moravoz_core.organization_memberships
              SET status = 'revoked', updated_at = now()
            WHERE tenant_id = $1 AND id = $2`,
          [tenantId, member.membership_id],
        );
        await executor.query(
          `-- tenant-panel:revoke-member-invitations
           UPDATE moravoz_core.user_invitations
              SET status = 'revoked'
            WHERE tenant_id = $1
              AND user_id = $2
              AND role = $3
              AND status = 'pending'
            RETURNING id`,
          [tenantId, member.user_id, member.role],
        );
        const org = await this.requireActiveOrganization(executor, tenantId);
        await insertTenantAudit(executor, {
          tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
          category: 'remove',
          action: 'member_removed',
          entityType: 'member',
          entityId: member.membership_id,
          entityName: member.full_name,
          details:
            `${org.name} · ${member.full_name} (${member.email}) — ` +
            `${roleLabel(member.role)}${member.unit_code ? ` · unidade ${member.unit_code}` : ''}`,
        });
        return view;
      },
    );
  }

  // ------------------------------------------------------------------------
  // Pontos de chamada QR (módulo padrão de cada ponto)
  // ------------------------------------------------------------------------

  async listQrCallPoints(rawToken: string): Promise<readonly QrCallPointView[]> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        return this.listQrCallPointsTx(executor, session.tenantId as string);
      },
    );
  }

  async setQrCallPointDefaultDevice(
    rawToken: string,
    pointId: string,
    body: unknown,
  ): Promise<QrCallPointView> {
    const { deviceId } = validateSetQrPointDefaultDeviceInput(body);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const point = await this.readQrCallPoint(executor, tenantId, pointId);
        if (deviceId !== null) {
          const device = await executor.query<{ id: string; status: string }>(
            `-- tenant-panel:read-gate-device
             SELECT id, status
               FROM moravoz_core.gate_devices
              WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'`,
            [tenantId, deviceId],
          );
          const row = device.rows[0];
          if (!row) {
            // O módulo é de outro imóvel, foi revogado, ou não
            // existe: responde 404 sem revelar qual dos três.
            throw new NotFoundException('Módulo não encontrado.');
          }
          if (row.status !== 'active' && row.status !== 'active') {
            throw new BadRequestException(
              'O módulo precisa estar ativo para ser o padrão do ponto.',
            );
          }
        }
        const updated = await executor.query<{ id: string }>(
          `-- tenant-panel:set-qr-point-default-device
           UPDATE moravoz_core.qr_call_points
              SET default_gate_device_id = $3, updated_at = now()
            WHERE tenant_id = $1 AND id = $2 AND status = 'active'
            RETURNING id`,
          [tenantId, point.id, deviceId],
        );
        if (!updated.rows[0]) {
          throw new NotFoundException('Ponto de chamada não encontrado.');
        }
        const after = await this.readQrCallPoint(executor, tenantId, point.id);
        if (point.defaultGateDeviceId !== deviceId) {
          const org = await this.requireActiveOrganization(
            executor,
            tenantId,
          );
          await insertTenantAudit(executor, {
            tenantId,
            actorUserId: session.userId,
            actorRole: session.role as TenantAuditActorRole,
            category: 'edit',
            action: 'qr_point_default_device_changed',
            entityType: 'qr_call_point',
            entityId: point.id,
            entityName: point.label,
            details:
              `${org.name} · ${point.label} · módulo padrão: ` +
              `${point.defaultGateDeviceName ?? 'mais antigo'} → ` +
              `${after.defaultGateDeviceName ?? 'mais antigo'}`,
          });
        }
        return after;
      },
    );
  }

  // ------------------------------------------------------------------------
  // Módulos do portão (registar pelo painel do imóvel)
  // ------------------------------------------------------------------------

  /**
   * Regista um módulo do portão no imóvel da sessão — o
   * técnico/instalador no local, sem depender do dono. Quem regista:
   * `org_admin`/`syndic` do imóvel e o técnico atribuído (a mesma
   * superfície de gestão dos passos 4–5 — o Marcio pode restringir
   * depois); morador recebe 403 e o dono 401 neste painel, pela
   * sessão. O tenant vem sempre da sessão validada: nenhum campo do
   * corpo pode indicar outro imóvel (lista branca em
   * `validateCreateTenantGateDeviceInput`, que também recusa
   * credenciais — as da Tuya são da plataforma, nunca do formulário).
   *
   * A validação e o ciclo de vida são os do caminho do dono: mesma
   * validação partilhada, código do módulo gerado quando não vem,
   * `mqtt_client_id`/`mqtt_topic_prefix` derivados do imóvel, e o
   * módulo nasce `active` (já nasce funcionando — decisão do
   * Marcio; o registo pelo dono continua em `provisioning`) —
   * aparece na lista do imóvel com o estado online, pode ser o
   * módulo padrão de um ponto QR e abrir de imediato.
   * Remover/desativar não existe
   * aqui: continua a ser só do dono.
   *
   * Identificador duplicado: a procura dentro do imóvel apanha o
   * duplicado local; um identificador já registado noutro imóvel
   * está escondido pelo RLS e só a unicidade global de
   * `hardware_uid` o apanha, no INSERT. Os dois casos respondem o
   * MESMO 409 genérico — nunca se revela em que imóvel o módulo
   * está registado. Num módulo Tuya sem `hardwareUid` explícito, o
   * identificador é o device id da Tuya, por isso o mesmo aparelho
   * não pode ser registado em dois imóveis.
   *
   * A criação fica registada na auditoria na mesma transação,
   * reutilizando a ação do dono (`gate_device_created`, que o CHECK
   * da 0021 já aceita) com ator de tenant — sem migration nova.
   */
  async createGateDevice(
    rawToken: string,
    body: unknown,
  ): Promise<TenantGateDeviceView> {
    const input = validateCreateTenantGateDeviceInput(body);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const org = await this.requireActiveOrganization(executor, tenantId);
        const existingUid = await executor.query(
          `-- tenant-panel:check-device-hardware-uid
           SELECT 1 FROM moravoz_core.gate_devices
            WHERE tenant_id = $1 AND hardware_uid = $2`,
          [tenantId, input.hardwareUid],
        );
        if (existingUid.rowCount !== 0) {
          throw new ConflictException(
            'Já existe um módulo com este identificador de hardware.',
          );
        }
        const deviceCode = await this.reserveUniqueDeviceCode(
          executor,
          tenantId,
          input.deviceCode,
          input.provider,
        );
        const mqttClientId = `mv.${tenantId.slice(0, 8)}.${deviceCode}`;
        const mqttTopicPrefix = `moravoz/${tenantId}/devices/${deviceCode}`;
        let inserted: {
          id: string;
          name: string;
          device_code: string;
          provider: string;
          status: string;
          last_seen_at: string | Date | null;
        };
        try {
          const result = await executor.query<{
            id: string;
            name: string;
            device_code: string;
            provider: string;
            status: string;
            last_seen_at: string | Date | null;
          }>(
            `-- tenant-panel:insert-gate-device
             INSERT INTO moravoz_core.gate_devices
               (tenant_id, name, device_code, hardware_uid, device_type,
                provider, tuya_device_id, tuya_switch_code,
                activation_type, relay_channel, pulse_duration_ms,
                mqtt_client_id, mqtt_topic_prefix, firmware_version,
                wifi_ssid, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'active')
             RETURNING id, name, device_code, provider, status, last_seen_at`,
            [
              tenantId,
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
          inserted = result.rows[0] as typeof inserted;
        } catch (error) {
          if (isUniqueViolation(error)) {
            // Unicidade global de hardware_uid (outro imóvel, escondido
            // pelo RLS), código do módulo ou mqtt_client_id: a mesma
            // resposta genérica do duplicado local, sem revelar onde
            // o identificador já está registado.
            throw new ConflictException(
              'Já existe um módulo com este identificador de hardware.',
            );
          }
          throw error;
        }
        await insertTenantAudit(executor, {
          tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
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
        const lastSeenAt =
          inserted.last_seen_at === null ? null : toIso(inserted.last_seen_at);
        const onlineState = resolveGateOnlineState({
          status: inserted.status,
          provider: input.provider,
          lastSeenAt,
          tuyaOnline: null,
        });
        return {
          id: inserted.id,
          name: inserted.name,
          deviceCode: inserted.device_code,
          provider: input.provider,
          status: inserted.status,
          online: onlineState === 'online',
          onlineState,
          lastSeenAt,
          tuyaSwitchCode: input.tuyaSwitchCode,
          activationType: input.activationType,
          relayChannel: input.relayChannel,
          pulseDurationMs: input.pulseDurationMs,
          wifiSsid: input.wifiSsid,
        };
      },
    );
  }

  /**
   * Edita um módulo do imóvel da sessão (item 4): nome, canal
   * (Tuya ou relé), acionamento, pulso e rede Wi-Fi — a mesma
   * superfície de gestão do registo (`org_admin`/`syndic`/técnico
   * atribuído; morador/porteiro 403 e dono 401, pela sessão).
   * Identidade do hardware, provedor e estado não se editam aqui
   * (lista branca em `validateUpdateTenantGateDeviceInput`;
   * ativar/desativar/remover continua só do dono, trocar de
   * aparelho é registar um módulo novo).
   *
   * Isolamento: o módulo é procurado dentro do tenant da sessão —
   * id de outro imóvel, malformado ou revogado responde 404, como
   * se não existisse. A coerência canal↔relé/provedor confirma-se
   * sobre a linha fundida (a mesma regra do dono). A edição fica
   * na auditoria (`gate_device_updated`, que o CHECK da 0021 já
   * aceita) na mesma transação, só quando algo muda de facto.
   */
  async updateGateDevice(
    rawToken: string,
    deviceId: string,
    body: unknown,
  ): Promise<TenantGateDeviceView> {
    const patch = validateUpdateTenantGateDeviceInput(body);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const org = await this.requireActiveOrganization(executor, tenantId);
        const current = await this.readGateDevice(executor, tenantId, deviceId);
        const merged = {
          name: patch.name ?? current.name,
          tuyaSwitchCode:
            patch.tuyaSwitchCode !== undefined
              ? patch.tuyaSwitchCode
              : current.tuya_switch_code,
          activationType: patch.activationType ?? current.activation_type,
          relayChannel: patch.relayChannel ?? Number(current.relay_channel),
          pulseDurationMs:
            patch.pulseDurationMs ?? Number(current.pulse_duration_ms),
          wifiSsid:
            patch.wifiSsid !== undefined ? patch.wifiSsid : current.wifi_ssid,
        };
        assertGateDeviceTuyaCoherence({
          provider: current.provider === 'tuya' ? 'tuya' : 'mqtt',
          deviceType: current.device_type as DeviceType,
          relayChannel: merged.relayChannel,
          tuyaDeviceId: current.tuya_device_id,
          tuyaSwitchCode: merged.tuyaSwitchCode,
        });
        await executor.query(
          `-- tenant-panel:update-gate-device
           UPDATE moravoz_core.gate_devices
              SET name = $3, tuya_switch_code = $4,
                  activation_type = $5, relay_channel = $6,
                  pulse_duration_ms = $7, wifi_ssid = $8
            WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'`,
          [
            tenantId,
            deviceId,
            merged.name,
            merged.tuyaSwitchCode,
            merged.activationType,
            merged.relayChannel,
            merged.pulseDurationMs,
            merged.wifiSsid,
          ],
        );
        const changes: string[] = [];
        if (merged.name !== current.name) {
          changes.push(`Nome: ${current.name} → ${merged.name}`);
        }
        if (merged.tuyaSwitchCode !== current.tuya_switch_code) {
          changes.push(
            `Canal Tuya: ${current.tuya_switch_code ?? '—'} → ${merged.tuyaSwitchCode ?? '—'}`,
          );
        }
        if (merged.relayChannel !== Number(current.relay_channel)) {
          changes.push(
            `Canal do relé: ${Number(current.relay_channel)} → ${merged.relayChannel}`,
          );
        }
        if (merged.activationType !== current.activation_type) {
          changes.push(
            `Acionamento: ${ACTIVATION_TYPE_LABELS[current.activation_type]} → ${ACTIVATION_TYPE_LABELS[merged.activationType]}`,
          );
        }
        if (merged.pulseDurationMs !== Number(current.pulse_duration_ms)) {
          changes.push(
            `Pulso: ${Number(current.pulse_duration_ms)} ms → ${merged.pulseDurationMs} ms`,
          );
        }
        if (merged.wifiSsid !== current.wifi_ssid) {
          changes.push(
            `Wi-Fi: ${current.wifi_ssid ?? '—'} → ${merged.wifiSsid ?? '—'}`,
          );
        }
        if (changes.length > 0) {
          await insertTenantAudit(executor, {
            tenantId,
            actorUserId: session.userId,
            actorRole: session.role as TenantAuditActorRole,
            category: 'edit',
            action: 'gate_device_updated',
            entityType: 'gate_device',
            entityId: deviceId,
            entityName: merged.name,
            details: `${org.name} · ${changes.join('; ')}`,
          });
        }
        const updated = await this.readGateDevice(executor, tenantId, deviceId);
        return this.mapGateDeviceView(updated);
      },
    );
  }

  /**
   * Teste de portão pelo painel do imóvel (item 4): pulsa o módulo
   * indicado para confirmar a instalação. Só quem gere módulos
   * (`org_admin`/`syndic`/técnico atribuído, pela sessão de
   * gestão) — morador/porteiro recebem 403 e o dono 401 aqui (o
   * dono testa pelo painel dele). O comando vai pelo caminho
   * normal com origem `system_test` e o vínculo do ator, sem
   * chamada; o resultado honesto (`dispatched`/`device_offline`)
   * volta na resposta e fica na auditoria de gestão com o marcador
   * «Teste de portão: …», na mesma transação. Cooldown por módulo
   * no `GateService` (429 dentro da janela, sem pulsar).
   */
  async testGateDevice(
    rawToken: string,
    deviceId: string,
  ): Promise<GateTestResult> {
    if (!this.gateService) {
      throw new ConflictException('Teste de portão indisponível.');
    }
    const gateService = this.gateService;
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const org = await this.requireActiveOrganization(executor, tenantId);
        const membershipId = await this.readAdminMembershipId(
          executor,
          session,
        );
        const result = await gateService.dispatchTestCommand(executor, {
          tenantId,
          gateDeviceId: deviceId,
          triggeredByUserId: session.userId,
          triggeredByMembershipId: membershipId,
        });
        await insertTenantAudit(executor, {
          tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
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
      },
    );
  }

  /** Linha de módulo do imóvel da sessão (404 fora dele/revogado). */
  private async readGateDevice(
    executor: QueryExecutor,
    tenantId: string,
    deviceId: string,
  ): Promise<TenantGateDeviceRow> {
    if (!STANDARD_UUID_REGEX.test(deviceId)) {
      throw new NotFoundException('Módulo não encontrado.');
    }
    const result = await executor.query<TenantGateDeviceRow>(
      `-- tenant-panel:get-gate-device
       SELECT id, name, device_code, device_type, provider,
              tuya_device_id, tuya_switch_code, activation_type,
              relay_channel, pulse_duration_ms, wifi_ssid, status,
              last_seen_at
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1 AND id = $2 AND status <> 'revoked'`,
      [tenantId, deviceId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Módulo não encontrado.');
    }
    return row;
  }

  private mapGateDeviceView(row: TenantGateDeviceRow): TenantGateDeviceView {
    const provider = row.provider === 'tuya' ? 'tuya' : 'mqtt';
    const lastSeenAt =
      row.last_seen_at === null ? null : toIso(row.last_seen_at);
    const onlineState = resolveGateOnlineState({
      status: row.status,
      provider,
      lastSeenAt,
      tuyaOnline: null,
    });
    return {
      id: row.id,
      name: row.name,
      deviceCode: row.device_code,
      provider,
      status: row.status,
      online: onlineState === 'online',
      onlineState,
      lastSeenAt,
      tuyaSwitchCode: row.tuya_switch_code ?? null,
      activationType: row.activation_type,
      relayChannel: Number(row.relay_channel),
      pulseDurationMs: Number(row.pulse_duration_ms),
      wifiSsid: row.wifi_ssid,
    };
  }

  /**
   * Código do módulo único dentro do imóvel: o pedido no formulário
   * (recusado se já existir neste imóvel) ou gerado
   * (`MV-ESP32-XXXX` / `MV-TUYA-XXXX`), como no caminho do dono.
   */
  private async reserveUniqueDeviceCode(
    executor: QueryExecutor,
    tenantId: string,
    requested: string | null,
    provider: 'mqtt' | 'tuya',
  ): Promise<string> {
    if (requested !== null) {
      const existing = await executor.query(
        `-- tenant-panel:check-device-code
         SELECT 1 FROM moravoz_core.gate_devices
          WHERE tenant_id = $1 AND device_code = $2`,
        [tenantId, requested],
      );
      if (existing.rowCount !== 0) {
        throw new ConflictException(
          'Já existe um módulo com este código neste imóvel.',
        );
      }
      return requested;
    }
    const prefix = provider === 'tuya' ? 'MV-TUYA' : 'MV-ESP32';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `${prefix}-${String(randomInt(1000, 10000))}`;
      const existing = await executor.query(
        `-- tenant-panel:check-device-code
         SELECT 1 FROM moravoz_core.gate_devices
          WHERE tenant_id = $1 AND device_code = $2`,
        [tenantId, candidate],
      );
      if (existing.rowCount === 0) {
        return candidate;
      }
    }
    throw new ConflictException(
      'Não foi possível gerar um código único para este módulo.',
    );
  }

  // ------------------------------------------------------------------------
  // QR fixo do imóvel
  // ------------------------------------------------------------------------

  async getQrInvitation(rawToken: string): Promise<QrInvitationStatus> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const org = await this.requireActiveOrganization(executor, tenantId);
        const fixedFlag =
          org.organization_type === 'seasonal_house'
            ? 'is_fixed_seasonal_invitation'
            : 'is_fixed_qr_invitation';
        const result = await executor.query<{
          expires_at: string | Date;
          qr_image_data_url: string | null;
        }>(
          `-- tenant-panel:get-qr-invitation
           SELECT expires_at, qr_image_data_url
             FROM moravoz_core.unit_invitations
            WHERE tenant_id = $1
              AND ${fixedFlag} = TRUE
              AND status = 'approved'
            ORDER BY created_at DESC, id DESC
            LIMIT 1`,
          [tenantId],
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
      },
    );
  }

  /**
   * Gera (ou regenera) o QR fixo do imóvel — revoga o anterior, que
   * deixa de funcionar. Na casa de temporada emite o convite fixo
   * próprio (senha da estadia); nos outros tipos, o convite QR fixo
   * (portaria do condomínio, ou unidade única da residência).
   * O token em claro só sai daqui, uma vez.
   */
  async createQrInvitation(
    rawToken: string,
    body: unknown,
  ): Promise<QrInvitation> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const requestedUnitId = parseOptionalUnitId(body);
        const org = await this.requireActiveOrganization(executor, tenantId);
        const membershipId = await this.readAdminMembershipId(
          executor,
          session,
        );
        if (org.organization_type === 'seasonal_house') {
          const unitId = await this.ensureSingleUnit(executor, tenantId);
          const seasonal = await this.issueFixedSeasonalInvitation(
            executor,
            tenantId,
            unitId,
            session.userId,
            membershipId,
          );
          await insertTenantAudit(executor, {
            tenantId,
            actorUserId: session.userId,
            actorRole: session.role as TenantAuditActorRole,
            category: 'add',
            action: 'qr_invitation_created',
            entityType: 'organization',
            entityId: tenantId,
            entityName: org.name,
            details: `QR fixo da casa de temporada gerado (${org.name}); o anterior deixou de funcionar`,
          });
          return seasonal;
        }
        let unitId: string | null;
        let unitCode: string | null = null;
        if (requestedUnitId !== null) {
          const unit = await this.requireActiveUnit(
            executor,
            tenantId,
            requestedUnitId,
          );
          unitId = unit.id;
          unitCode = unit.code;
        } else if (org.organization_type === 'condominium') {
          unitId = null;
        } else {
          // Residência: a unidade única ativa; sem nenhuma, cria-se
          // a unidade única (a residência é um só imóvel); com mais
          // de uma, o administrador indica a unidade do QR.
          let active = await this.listActiveUnitIds(executor, tenantId);
          if (active.length === 0) {
            await this.ensureSingleUnit(executor, tenantId);
            active = await this.listActiveUnitIds(executor, tenantId);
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
        const invitation = await this.issueFixedQrInvitation(
          executor,
          tenantId,
          unitId,
          session.userId,
          membershipId,
        );
        await this.ensureQrCallPoint(
          executor,
          tenantId,
          unitId,
          org.name,
          unitCode,
        );
        await insertTenantAudit(executor, {
          tenantId,
          actorUserId: session.userId,
          actorRole: session.role as TenantAuditActorRole,
          category: 'add',
          action: 'qr_invitation_created',
          entityType: 'organization',
          entityId: tenantId,
          entityName: org.name,
          details:
            unitId === null
              ? `Convite QR da portaria gerado (${org.name}); o anterior deixou de funcionar`
              : `Convite QR da unidade ${unitCode ?? ''} gerado (${org.name}); o anterior deixou de funcionar`,
        });
        return invitation;
      },
    );
  }

  /**
   * Guarda a imagem do QR fixo no servidor, para o painel a
   * mostrar e enviar depois de recarregar. Atualiza só o convite
   * fixo aprovado mais recente do imóvel (QR ou de temporada).
   */
  async saveQrInvitationImage(
    rawToken: string,
    body: unknown,
  ): Promise<{ saved: true }> {
    const dataUrl = validateSaveQrImageInput(body);
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const updated = await executor.query<{ id: string }>(
          `-- tenant-panel:save-qr-image
           UPDATE moravoz_core.unit_invitations
              SET qr_image_data_url = $2
            WHERE id = (
              SELECT id
                FROM moravoz_core.unit_invitations
               WHERE tenant_id = $1
                 AND (is_fixed_qr_invitation = TRUE
                      OR is_fixed_seasonal_invitation = TRUE)
                 AND status = 'approved'
               ORDER BY created_at DESC, id DESC
               LIMIT 1
            )
            RETURNING id`,
          [tenantId, dataUrl],
        );
        if (!updated.rows[0]) {
          throw new NotFoundException(
            'Ainda não há QR fixo neste imóvel: gere o QR primeiro.',
          );
        }
        return { saved: true as const };
      },
    );
  }

  /**
   * Atividade recente do imóvel: as linhas de auditoria DESTE
   * tenant (ações do administrador/síndico/técnico e senhas do
   * morador-proprietário), mais recentes primeiro. O tenant vem
   * da sessão e o RLS (migration 0021) só deixa ver linhas do
   * tenant da transação — outro imóvel nunca aparece aqui, e as
   * linhas do dono (tenant_id NULL) também não.
   */
  async listAuditLog(
    rawToken: string,
    limit: unknown,
  ): Promise<readonly TenantAuditLogEntry[]> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const tenantId = session.tenantId as string;
        const parsed =
          limit === undefined || limit === null || limit === ''
            ? 50
            : Number(limit);
        const safeLimit =
          Number.isInteger(parsed) && parsed >= 1
            ? Math.min(parsed, 200)
            : 50;
        const result = await executor.query<{
          id: string;
          category: string;
          action: string;
          entity_type: string;
          entity_id: string | null;
          entity_name: string;
          details: string | null;
          actor_user_id: string;
          actor_name: string;
          actor_role: string;
          created_at: string | Date;
        }>(
          `-- tenant-panel:list-audit-log
           SELECT id, category, action, entity_type, entity_id,
                  entity_name, details, actor_user_id, actor_name,
                  actor_role, created_at
             FROM moravoz_core.admin_audit_log
            WHERE tenant_id = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2`,
          [tenantId, safeLimit],
        );
        return result.rows.map((row) => ({
          id: row.id,
          category: row.category as TenantAuditLogEntry['category'],
          action: row.action,
          entityType: row.entity_type,
          entityId: row.entity_id,
          entityName: row.entity_name,
          details: row.details,
          actorUserId: row.actor_user_id,
          actorName: row.actor_name,
          actorRole: row.actor_role,
          createdAt: toIso(row.created_at),
        }));
      },
    );
  }

  /**
   * Chamadas recentes do imóvel: as chamadas terminadas DESTE
   * tenant, mais recentes primeiro, com quem atendeu e a foto do
   * visitante quando existe (migration 0023). O tenant vem da
   * sessão e o RLS só deixa ver chamadas do imóvel da sessão —
   * outro imóvel nunca aparece aqui, e a foto só viaja neste
   * payload autenticado.
   */
  async listRecentCalls(
    rawToken: string,
    limit: unknown,
  ): Promise<readonly RecentCallEntry[]> {
    return this.authSessionService.withTenantAdminSession(
      rawToken,
      async (executor, session) => {
        const parsed =
          limit === undefined || limit === null || limit === ''
            ? 30
            : Number(limit);
        const safeLimit =
          Number.isInteger(parsed) && parsed >= 1
            ? Math.min(parsed, 100)
            : 30;
        return listRecentCallsForTenant(
          executor,
          session.tenantId as string,
          safeLimit,
        );
      },
    );
  }

  // ------------------------------------------------------------------------
  // Leituras privadas (sempre com o tenant da sessão)
  // ------------------------------------------------------------------------

  private async requireActiveOrganization(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<OrganizationRow> {
    const result = await executor.query<OrganizationRow>(
      `-- tenant-panel:get-organization
       ${ORGANIZATION_SELECT}
        WHERE o.id = $1 AND o.status = 'active'`,
      [tenantId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Imóvel não encontrado.');
    }
    return row;
  }

  /**
   * O vínculo ativo do administrador que chama — a sessão já foi
   * validada contra este vínculo, por isso a leitura só devolve o id.
   */
  private async readAdminMembershipId(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<string> {
    const result = await executor.query<{ id: string }>(
      `-- tenant-panel:admin-membership
       SELECT id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1 AND user_id = $2 AND role = $3
          AND status = 'active'
        LIMIT 1`,
      [session.tenantId as string, session.userId, session.role],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Vínculo de administrador não encontrado.');
    }
    return row.id;
  }

  private async listQrCallPointsTx(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<readonly QrCallPointView[]> {
    const result = await executor.query<QrCallPointRow>(
      `-- tenant-panel:list-qr-points
       SELECT q.id, q.label, q.point_scope, q.unit_id,
              u.code AS unit_code, q.default_gate_device_id,
              d.name AS default_gate_device_name, q.status
         FROM moravoz_core.qr_call_points q
         LEFT JOIN moravoz_core.units u ON u.id = q.unit_id
         LEFT JOIN moravoz_core.gate_devices d
           ON d.id = q.default_gate_device_id
        WHERE q.tenant_id = $1 AND q.status = 'active'
        ORDER BY q.created_at ASC, q.id ASC`,
      [tenantId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      label: row.label,
      pointScope: row.point_scope as QrCallPointView['pointScope'],
      unitId: row.unit_id,
      unitCode: row.unit_code,
      defaultGateDeviceId: row.default_gate_device_id,
      defaultGateDeviceName: row.default_gate_device_name,
      status: row.status,
    }));
  }

  private async readQrCallPoint(
    executor: QueryExecutor,
    tenantId: string,
    pointId: string,
  ): Promise<QrCallPointView> {
    const result = await executor.query<QrCallPointRow>(
      `-- tenant-panel:read-qr-point
       SELECT q.id, q.label, q.point_scope, q.unit_id,
              u.code AS unit_code, q.default_gate_device_id,
              d.name AS default_gate_device_name, q.status
         FROM moravoz_core.qr_call_points q
         LEFT JOIN moravoz_core.units u ON u.id = q.unit_id
         LEFT JOIN moravoz_core.gate_devices d
           ON d.id = q.default_gate_device_id
        WHERE q.tenant_id = $1 AND q.id = $2 AND q.status = 'active'`,
      [tenantId, pointId],
    );
    const row = result.rows[0];
    if (!row) {
      // O ponto é de outro imóvel ou não existe: responde 404 sem
      // revelar qual dos dois.
      throw new NotFoundException('Ponto de chamada não encontrado.');
    }
    return {
      id: row.id,
      label: row.label,
      pointScope: row.point_scope as QrCallPointView['pointScope'],
      unitId: row.unit_id,
      unitCode: row.unit_code,
      defaultGateDeviceId: row.default_gate_device_id,
      defaultGateDeviceName: row.default_gate_device_name,
      status: row.status,
    };
  }

  private async listActiveUnitIds(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<readonly { id: string; code: string }[]> {
    const result = await executor.query<{ id: string; code: string }>(
      `-- tenant-panel:list-org-units-with-code
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND status = 'active'
        ORDER BY created_at ASC, id ASC`,
      [tenantId],
    );
    return result.rows as readonly { id: string; code: string }[];
  }

  private async requireActiveUnit(
    executor: QueryExecutor,
    tenantId: string,
    unitId: string,
  ): Promise<{ id: string; code: string }> {
    const result = await executor.query<{ id: string; code: string }>(
      `-- tenant-panel:get-active-unit
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
      [tenantId, unitId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Unidade não encontrada.');
    }
    return { id: row.id, code: row.code };
  }

  /**
   * Unidade única da residência/casa de temporada: devolve a única
   * unidade ativa, ou cria a UNICA quando ainda não existe
   * (imóvel criado antes desta regra). Com mais de uma unidade
   * ativa, recusa — a unidade única é uma regra do produto.
   */
  private async ensureSingleUnit(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<string> {
    const existing = await this.listActiveUnitIds(executor, tenantId);
    if (existing.length === 1) {
      return (existing[0] as { id: string }).id;
    }
    if (existing.length > 1) {
      throw new ConflictException(
        'O imóvel tem mais de uma unidade: o convite fixo exige unidade única.',
      );
    }
    const created = await executor.query<{ id: string }>(
      `-- tenant-panel:insert-single-unit
       INSERT INTO moravoz_core.units (tenant_id, code, unit_type, status)
       VALUES ($1, 'UNICA', 'house', 'active')
       RETURNING id`,
      [tenantId],
    );
    const row = created.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new ConflictException('Não foi possível criar a unidade do imóvel.');
    }
    return row.id;
  }

  /**
   * Emite o convite QR fixo: revoga o anterior (se existir) e
   * insere outro com token novo e validade de 5 anos. O convite é
   * emitido para o próprio administrador (e-mail e nome da conta),
   * como `resident_owner` da unidade — o convite fixo representa o
   * imóvel, não um morador convidado, e nunca é aceite (fica sempre
   * `approved`). O token em claro só sai daqui, uma vez.
   */
  private async issueFixedQrInvitation(
    executor: QueryExecutor,
    tenantId: string,
    unitId: string | null,
    issuerUserId: string,
    membershipId: string,
  ): Promise<QrInvitation> {
    const issuer = await executor.query<{
      full_name?: unknown;
      email?: unknown;
    }>(
      `-- tenant-panel:issuer-contact
       SELECT full_name, email FROM moravoz_core.users WHERE id = $1`,
      [issuerUserId],
    );
    const issuerRow = issuer.rows[0];
    const issuerEmail =
      typeof issuerRow?.email === 'string' ? issuerRow.email : null;
    const issuerName =
      typeof issuerRow?.full_name === 'string' &&
      issuerRow.full_name.trim().length > 0
        ? issuerRow.full_name.trim()
        : null;
    if (!issuerEmail) {
      throw new NotFoundException('Usuário não encontrado.');
    }
    await executor.query(
      `-- tenant-panel:revoke-fixed-qr-invitation
       UPDATE moravoz_core.unit_invitations
          SET status = 'revoked',
              revoked_by_user_id = $2,
              revoked_by_membership_id = $3,
              revoked_at = now()
        WHERE tenant_id = $1
          AND is_fixed_qr_invitation = TRUE
          AND status = 'approved'`,
      [tenantId, issuerUserId, membershipId],
    );
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SEASONAL_INVITATION_VALIDITY_MS);
    await executor.query(
      `-- tenant-panel:insert-fixed-qr-invitation
       INSERT INTO moravoz_core.unit_invitations
         (tenant_id, unit_id, invited_email, invited_full_name,
          target_role, status, activation_token_hash,
          invited_by_user_id, invited_by_membership_id,
          expires_at, is_fixed_qr_invitation)
       VALUES ($1, $2, $3, $4, 'resident_owner', 'approved', $5, $6, $7, $8, TRUE)`,
      [
        tenantId,
        unitId,
        issuerEmail,
        issuerName,
        hashInvitationToken(token),
        issuerUserId,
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
   * quando não há nenhum.
   */
  private async ensureQrCallPoint(
    executor: QueryExecutor,
    tenantId: string,
    unitId: string | null,
    organizationName: string,
    unitCode: string | null,
  ): Promise<void> {
    const pointScope =
      unitId === null ? 'condominium_entrance' : 'unit_direct';
    const existing = await executor.query<{ id: string }>(
      `-- tenant-panel:check-qr-point
       SELECT id
         FROM moravoz_core.qr_call_points
        WHERE tenant_id = $1
          AND point_scope = $2
          AND status = 'active'
          AND (unit_id = $3 OR ($3::uuid IS NULL AND unit_id IS NULL))
        LIMIT 1`,
      [tenantId, pointScope, unitId],
    );
    if (existing.rows[0]) {
      return;
    }
    const label =
      unitId === null
        ? `Portaria — ${organizationName}`.slice(0, 120)
        : `Portaria — Unidade ${unitCode ?? ''}`.slice(0, 120);
    await executor.query(
      `-- tenant-panel:insert-qr-point
       INSERT INTO moravoz_core.qr_call_points
         (tenant_id, unit_id, point_scope, label, public_token, status)
       VALUES ($1, $2, $3, $4, $5, 'active')`,
      [
        tenantId,
        unitId,
        pointScope,
        label,
        randomBytes(32).toString('base64url'),
      ],
    );
  }

  /**
   * Emite o convite fixo da unidade única (casa de temporada):
   * revoga o anterior (se existir) e insere outro com token novo e
   * validade de 5 anos. Como no QR fixo, o convite é emitido para o
   * próprio administrador e nunca é aceite.
   */
  private async issueFixedSeasonalInvitation(
    executor: QueryExecutor,
    tenantId: string,
    unitId: string,
    issuerUserId: string,
    membershipId: string,
  ): Promise<SeasonalInvitation> {
    const issuer = await executor.query<{
      full_name?: unknown;
      email?: unknown;
    }>(
      `-- tenant-panel:issuer-contact
       SELECT full_name, email FROM moravoz_core.users WHERE id = $1`,
      [issuerUserId],
    );
    const issuerRow = issuer.rows[0];
    const issuerEmail =
      typeof issuerRow?.email === 'string' ? issuerRow.email : null;
    const issuerName =
      typeof issuerRow?.full_name === 'string' &&
      issuerRow.full_name.trim().length > 0
        ? issuerRow.full_name.trim()
        : null;
    if (!issuerEmail) {
      throw new NotFoundException('Usuário não encontrado.');
    }
    await executor.query(
      `-- tenant-panel:revoke-fixed-invitation
       UPDATE moravoz_core.unit_invitations
          SET status = 'revoked',
              revoked_by_user_id = $3,
              revoked_by_membership_id = $4,
              revoked_at = now()
        WHERE tenant_id = $1
          AND unit_id = $2
          AND is_fixed_seasonal_invitation = TRUE
          AND status = 'approved'`,
      [tenantId, unitId, issuerUserId, membershipId],
    );
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SEASONAL_INVITATION_VALIDITY_MS);
    await executor.query(
      `-- tenant-panel:insert-fixed-invitation
       INSERT INTO moravoz_core.unit_invitations
         (tenant_id, unit_id, invited_email, invited_full_name,
          target_role, status, activation_token_hash,
          invited_by_user_id, invited_by_membership_id,
          expires_at, is_fixed_seasonal_invitation)
       VALUES ($1, $2, $3, $4, 'resident_owner', 'approved', $5, $6, $7, $8, TRUE)`,
      [
        tenantId,
        unitId,
        issuerEmail,
        issuerName,
        hashInvitationToken(token),
        issuerUserId,
        membershipId,
        expiresAt.toISOString(),
      ],
    );
    return { token, url: `/?convite=${token}` };
  }
}
