import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type {
  MembershipRole,
  VerifiedAuthSession,
} from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import {
  GATE_COMMAND_PUBLISHER_TOKEN,
  type GateCommandPublisher,
} from './gate-command-publisher';

/** Papéis que podem pedir a abertura do portão. */
export const GATE_OPEN_ROLES: readonly MembershipRole[] = [
  'resident_owner',
  'resident',
  'syndic',
  'doorman',
] as const;

export function canOpenGate(role: MembershipRole): boolean {
  return (GATE_OPEN_ROLES as readonly string[]).includes(role);
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Resultado de `POST /gate/open` (o que a API devolve). */
export interface GateOpenResult {
  readonly commandId: string;
  readonly gateDeviceId: string;
  readonly deviceCode: string;
  /**
   * `dispatched` quando o broker MQTT confirma a receção do comando
   * (PUBACK, QoS 1); `device_offline` nos outros casos — sem broker
   * configurado (`result_code: 'device_offline_no_mqtt'`) ou com
   * falha de publicação (`result_code: 'mqtt_publish_failed'`). Em
   * nenhum dos casos se finge que o portão abriu.
   */
  readonly status: 'device_offline' | 'dispatched';
  readonly result: 'device_offline' | 'dispatched';
  readonly resultCode: 'device_offline_no_mqtt' | 'mqtt_publish_failed' | null;
  readonly callSessionId: string | null;
  readonly message: string;
}

interface GateDeviceRow {
  readonly id: string;
  readonly device_code: string;
  readonly relay_channel: number;
  readonly pulse_duration_ms: number;
  readonly mqtt_topic_prefix: string;
  readonly status: string;
}

/** Linha de `gate_devices` para `GET /gate/devices`. */
interface GateDeviceListRow {
  readonly id: string;
  readonly name: string;
  readonly device_code: string;
  readonly status: string;
  readonly last_seen_at: string | Date | null;
}

/**
 * Módulo do portão com estado online (o que `GET /gate/devices`
 * devolve). `online` usa a MESMA regra do painel do dono
 * (`AdminService.mapGateDeviceRow`): `status = 'active'` E visto nos
 * últimos 5 minutos. Sem hardware ligado, os módulos ficam offline —
 * a API nunca inventa um módulo online.
 */
export interface GateDeviceView {
  readonly id: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly status: string;
  readonly online: boolean;
  readonly lastSeenAt: string | null;
}

/** Janela de "visto recentemente" para um módulo contar como online. */
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

interface CallGateRow {
  readonly qr_call_point_id: string;
  readonly default_gate_device_id: string | null;
  readonly status: string;
  readonly answered_by_user_id: string | null;
}

/**
 * Abertura do portão (estágio `command_dispatch` da auditoria).
 *
 * - Só papéis com permissão (`resident_owner`, `resident`, `syndic`,
 *   `doorman`) e com vínculo ativo no condomínio; os outros recebem
 *   403. A sessão é validada no banco pelo caminho compatível com o
 *   Neon (`AuthSessionService.withNeonValidatedSession`).
 * - Quando o pedido vem de uma chamada (`callSessionId`), a chamada
 *   tem de existir no condomínio, estar `answered` ou `ended` e ter
 *   sido atendida por quem pede — a mesma regra que o trigger de
 *   `gate_access_logs` exige para um `dispatched`. O dispositivo
 *   usado é o predefinido do ponto QR dessa chamada, ou o primeiro
 *   dispositivo do condomínio quando o ponto não tem nenhum.
 * - Sem chamada, a origem é `web_admin` e usa-se o dispositivo
 *   indicado (`gateDeviceId`) ou o primeiro do condomínio.
 * - O comando é publicado pelo `GateCommandPublisher` (MQTT real
 *   quando há broker configurado; sem broker, a implementação
 *   desativada). Sem broker, o comando fica registado na auditoria
 *   append-only como `device_offline` (`result_code:
 *   'device_offline_no_mqtt'`) e NENHUM portão abre; com broker mas
 *   falha de publicação, o `result_code` é `'mqtt_publish_failed'`.
 *   A resposta diz isso com clareza — nunca se devolve `dispatched`
 *   sem um broker confirmar o envio.
 */
@Injectable()
export class GateService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    @Inject(GATE_COMMAND_PUBLISHER_TOKEN)
    private readonly gateCommandPublisher: GateCommandPublisher,
  ) {}

  async openGate(
    rawToken: string,
    body: unknown,
  ): Promise<GateOpenResult> {
    const { gateDeviceId, callSessionId } = (body ?? {}) as {
      gateDeviceId?: unknown;
      callSessionId?: unknown;
    };
    if (
      (gateDeviceId !== undefined && typeof gateDeviceId !== 'string') ||
      (callSessionId !== undefined && typeof callSessionId !== 'string')
    ) {
      throw new ConflictException('Pedido de abertura do portão inválido.');
    }
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        if (!canOpenGate(session.role)) {
          throw new ForbiddenException(
            'O seu papel não permite abrir o portão.',
          );
        }
        const membershipId = await this.findActiveMembershipId(
          executor,
          session,
        );
        const device = await this.resolveDevice(
          executor,
          session.tenantId,
          session.userId,
          gateDeviceId,
          callSessionId,
        );
        const triggerSource = callSessionId ? 'call_session' : 'web_admin';
        return this.dispatchCommand(executor, {
          tenantId: session.tenantId,
          device: device.row,
          triggerSource,
          triggeredByUserId: session.userId,
          triggeredByMembershipId: membershipId,
          callSessionId: callSessionId ?? null,
          qrCallPointId: device.qrCallPointId,
        });
      },
    );
  }

  /**
   * Lista os módulos do portão do condomínio, só leitura, com o estado
   * online de cada um (`GET /gate/devices`).
   *
   * Só exige sessão de tenant válida (qualquer membro autenticado pode
   * VER o estado); abrir o portão continua a exigir os papéis de
   * `openGate`. Módulos revogados (remoção suave) não aparecem — a
   * mesma regra da listagem do painel do dono.
   */
  async listDevices(rawToken: string): Promise<GateDeviceView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(
          `-- gate:list-devices
           SELECT id, name, device_code, status, last_seen_at
             FROM moravoz_core.gate_devices
            WHERE tenant_id = $1
              AND status <> 'revoked'
            ORDER BY created_at ASC`,
          [session.tenantId],
        );
        return (result.rows as GateDeviceListRow[]).map((row) => {
          const lastSeenAt =
            row.last_seen_at === null ? null : toIso(row.last_seen_at);
          const online =
            row.status === 'active' &&
            lastSeenAt !== null &&
            Date.now() - new Date(lastSeenAt).getTime() < ONLINE_WINDOW_MS;
          return {
            id: row.id,
            name: row.name,
            deviceCode: row.device_code,
            status: row.status,
            online,
            lastSeenAt,
          };
        });
      },
    );
  }

  /**
   * Despacha um comando de abertura por senha da casa de temporada
   * (`POST /guest/access-code/open`, origem `guest_access_code`).
   *
   * É o MESMO caminho de `openGate` — primeiro dispositivo do
   * condomínio, publicação pelo `GateCommandPublisher` e registo em
   * `gate_access_logs` — mas sem sessão nem ator: o hóspede é anónimo
   * e a senha já foi validada pelo chamador (`AccessCodeService`).
   * Sem dispositivo configurado, responde 409 como `openGate`; sem
   * hardware ligado, o resultado honesto é `device_offline`.
   */
  async dispatchGuestAccessCodeCommand(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateOpenResult> {
    const device = await this.resolveFirstDevice(executor, tenantId);
    return this.dispatchCommand(executor, {
      tenantId,
      device,
      triggerSource: 'guest_access_code',
      triggeredByUserId: null,
      triggeredByMembershipId: null,
      callSessionId: null,
      qrCallPointId: null,
    });
  }

  /**
   * Despacha um comando de abertura por link de convidado
   * (`POST /guest/links/:token/open`, origem `guest_link`).
   *
   * É o MESMO caminho de `openGate` — primeiro dispositivo do
   * condomínio, publicação pelo `GateCommandPublisher` e registo em
   * `gate_access_logs` — mas sem sessão nem ator: o visitante é
   * anónimo e o link já foi validado pelo chamador
   * (`GuestLinkService`). Sem dispositivo configurado, responde 409
   * como `openGate`; sem hardware ligado, o resultado honesto é
   * `device_offline`.
   */
  async dispatchGuestLinkCommand(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateOpenResult> {
    const device = await this.resolveFirstDevice(executor, tenantId);
    return this.dispatchCommand(executor, {
      tenantId,
      device,
      triggerSource: 'guest_link',
      triggeredByUserId: null,
      triggeredByMembershipId: null,
      callSessionId: null,
      qrCallPointId: null,
    });
  }

  /**
   * Publica o comando e regista o estágio `command_dispatch` na
   * auditoria append-only. Partilhado por `openGate`, pela abertura
   * por senha e pela abertura por link: a única diferença é a origem
   * e o ator.
   */
  private async dispatchCommand(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      device: GateDeviceRow;
      triggerSource: 'call_session' | 'web_admin' | 'guest_access_code' | 'guest_link';
      triggeredByUserId: string | null;
      triggeredByMembershipId: string | null;
      callSessionId: string | null;
      qrCallPointId: string | null;
    },
  ): Promise<GateOpenResult> {
    const commandId = randomUUID();
    const publish = await this.gateCommandPublisher.publishGateCommand({
      commandId,
      tenantId: input.tenantId,
      deviceCode: input.device.device_code,
      relayChannel: input.device.relay_channel,
      pulseDurationMs: input.device.pulse_duration_ms,
      topicPrefix: input.device.mqtt_topic_prefix,
    });
    // Sem broker, o resultado honesto é `device_offline`: o comando
    // fica auditado, mas nada foi enviado ao dispositivo. Com broker
    // mas falha de publicação, o motivo fica no `result_code`.
    const result = publish.published ? 'dispatched' : 'device_offline';
    const resultCode = publish.published
      ? undefined
      : publish.reason === 'publish_failed'
        ? 'mqtt_publish_failed'
        : 'device_offline_no_mqtt';
    await executor.query(
      `-- gate:insert-access-log
       INSERT INTO moravoz_core.gate_access_logs
         (tenant_id, command_id, event_stage, gate_device_id,
          trigger_source, triggered_by_user_id, triggered_by_membership_id,
          call_session_id, qr_call_point_id,
          relay_channel, pulse_duration_ms, result, result_code)
       VALUES ($1, $2, 'command_dispatch', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        input.tenantId,
        commandId,
        input.device.id,
        input.triggerSource,
        input.triggeredByUserId,
        input.triggeredByMembershipId,
        input.callSessionId,
        input.qrCallPointId,
        input.device.relay_channel,
        input.device.pulse_duration_ms,
        result,
        resultCode ?? null,
      ],
    );
    return {
      commandId,
      gateDeviceId: input.device.id,
      deviceCode: input.device.device_code,
      status: result,
      result,
      resultCode: resultCode ?? null,
      callSessionId: input.callSessionId,
      message: publish.published
        ? 'Comando enviado ao dispositivo do portão.'
        : publish.reason === 'publish_failed'
          ? 'Não foi possível enviar o comando ao dispositivo do portão: o comando foi registado na auditoria, mas o portão não abriu.'
          : 'Nenhum dispositivo de portão ligado: o comando foi registado na auditoria, mas o portão não abriu.',
    };
  }

  private async findActiveMembershipId(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<string> {
    const result = await executor.query(
      `SELECT id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND status = 'active'`,
      [session.tenantId, session.userId, session.role],
    );
    const row = result.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new NotFoundException('Vínculo ativo não encontrado.');
    }
    return row.id;
  }

  private async resolveDevice(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
    gateDeviceId: string | undefined,
    callSessionId: string | undefined,
  ): Promise<{ row: GateDeviceRow; qrCallPointId: string | null }> {
    let qrCallPointId: string | null = null;
    if (callSessionId) {
      const callResult = await executor.query(
        `SELECT c.qr_call_point_id AS qr_call_point_id,
                q.default_gate_device_id AS default_gate_device_id,
                c.status AS status,
                c.answered_by_user_id AS answered_by_user_id
           FROM moravoz_core.call_sessions c
           JOIN moravoz_core.qr_call_points q
             ON q.tenant_id = c.tenant_id AND q.id = c.qr_call_point_id
          WHERE c.tenant_id = $1
            AND c.id = $2`,
        [tenantId, callSessionId],
      );
      const call = callResult.rows[0] as CallGateRow | undefined;
      if (!call) {
        throw new NotFoundException('Chamada não encontrada.');
      }
      if (
        (call.status !== 'answered' && call.status !== 'ended') ||
        call.answered_by_user_id !== userId
      ) {
        throw new ConflictException(
          'A chamada tem de estar atendida por si para abrir o portão.',
        );
      }
      qrCallPointId = call.qr_call_point_id;
      if (call.default_gate_device_id) {
        const device = await this.findDeviceById(
          executor,
          tenantId,
          call.default_gate_device_id,
        );
        if (device) {
          return { row: device, qrCallPointId };
        }
      }
    }
    if (gateDeviceId) {
      const device = await this.findDeviceById(executor, tenantId, gateDeviceId);
      if (!device) {
        throw new NotFoundException('Dispositivo de portão não encontrado.');
      }
      return { row: device, qrCallPointId };
    }
    return { row: await this.resolveFirstDevice(executor, tenantId), qrCallPointId };
  }

  /**
   * Primeiro dispositivo do condomínio (`active` ou `provisioning`,
   * o mais antigo). Partilhado por `openGate` (quando não há
   * dispositivo indicado nem chamada) e pela abertura por senha.
   */
  private async resolveFirstDevice(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateDeviceRow> {
    const first = await executor.query(
      `-- gate:first-device
       SELECT id, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND status IN ('active', 'provisioning')
        ORDER BY created_at ASC
        LIMIT 1`,
      [tenantId],
    );
    const device = first.rows[0] as GateDeviceRow | undefined;
    if (!device) {
      throw new ConflictException(
        'Nenhum dispositivo de portão configurado para este condomínio.',
      );
    }
    return device;
  }

  private async findDeviceById(
    executor: QueryExecutor,
    tenantId: string,
    deviceId: string,
  ): Promise<GateDeviceRow | null> {
    const result = await executor.query(
      `SELECT id, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND id = $2`,
      [tenantId, deviceId],
    );
    return (result.rows[0] as GateDeviceRow | undefined) ?? null;
  }
}
