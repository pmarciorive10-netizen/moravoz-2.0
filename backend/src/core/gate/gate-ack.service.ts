import { Injectable } from '@nestjs/common';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import type { GateCommandAck } from './gate-command-publisher';

/**
 * Linha de `command_dispatch` que um ack tem de acompanhar (o trigger
 * `validate_gate_access_log_insert` exige coerência total entre o
 * `device_ack` e o `command_dispatch` do mesmo comando).
 */
interface DispatchRow {
  readonly gate_device_id: string;
  readonly trigger_source: string;
  readonly triggered_by_user_id: string | null;
  readonly triggered_by_membership_id: string | null;
  readonly call_session_id: string | null;
  readonly qr_call_point_id: string | null;
  readonly relay_channel: number;
  readonly pulse_duration_ms: number;
  readonly result: string;
}

/**
 * Regista os acks dos módulos do portão (`<prefix>/ack`) como estágio
 * `device_ack` da auditoria append-only.
 *
 * Sem migration nova: o estágio `device_ack` e a coluna
 * `gate_devices.last_seen_at` já existem (migrations 0001/0002).
 *
 * Regras de aceitação (qualquer desvio ignora o ack, sem escrever):
 * 1. tem de existir um `command_dispatch` com `result = 'dispatched'`
 *    para o mesmo `(tenant_id, command_id)` — um ack sem comando
 *    enviado, ou de outro tenant, não escreve nada (o trigger do
 *    banco também o recusaria);
 * 2. `relay_channel`/`pulse_ms` do ack, quando presentes, têm de
 *    coincidir com o despacho;
 * 3. acks duplicados são ignorados (UNIQUE por
 *    `(tenant_id, command_id, event_stage)`).
 *
 * Efeitos de um ack aceite: INSERT do `device_ack` com o resultado do
 * relé (`relay_triggered` = o relé fez o pulso — NÃO é "portão
 * aberto", só o sensor físico confirma isso — ou `rejected`) e
 * `last_seen_at = now()` no módulo (é o que põe o módulo "online" em
 * `GET /gate/devices`). Nunca lança: um ack que falha fica só no log.
 */
@Injectable()
export class GateAckService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  async recordAck(ack: GateCommandAck): Promise<boolean> {
    try {
      return await this.databaseAccessService.withSystemTenantOperation(
        ack.tenantId,
        async (executor) => this.insertAck(executor, ack),
      );
    } catch (error) {
      this.logger.warn(
        'GateAckService',
        'Falha ao registrar o ack do portão (ack ignorado).',
        { commandId: ack.commandId, tenantId: ack.tenantId },
      );
      return false;
    }
  }

  private async insertAck(
    executor: QueryExecutor,
    ack: GateCommandAck,
  ): Promise<boolean> {
    const dispatchResult = await executor.query(
      `-- gate:find-dispatch-for-ack
       SELECT gate_device_id, trigger_source, triggered_by_user_id,
              triggered_by_membership_id, call_session_id, qr_call_point_id,
              relay_channel, pulse_duration_ms, result
         FROM moravoz_core.gate_access_logs
        WHERE tenant_id = $1
          AND command_id = $2
          AND event_stage = 'command_dispatch'`,
      [ack.tenantId, ack.commandId],
    );
    const dispatch = dispatchResult.rows[0] as DispatchRow | undefined;
    if (!dispatch || dispatch.result !== 'dispatched') {
      this.logger.warn(
        'GateAckService',
        'Ack sem command_dispatch enviado para o mesmo comando (ignorado).',
        { commandId: ack.commandId, tenantId: ack.tenantId },
      );
      return false;
    }
    if (
      (ack.relayChannel !== null && ack.relayChannel !== dispatch.relay_channel) ||
      (ack.pulseMs !== null && ack.pulseMs !== dispatch.pulse_duration_ms)
    ) {
      this.logger.warn(
        'GateAckService',
        'Ack com canal/pulso divergente do comando enviado (ignorado).',
        { commandId: ack.commandId, tenantId: ack.tenantId },
      );
      return false;
    }
    const result =
      ack.status === 'relay_triggered' ? 'relay_triggered' : 'rejected';
    try {
      await executor.query(
        `-- gate:insert-device-ack
         INSERT INTO moravoz_core.gate_access_logs
           (tenant_id, command_id, event_stage, gate_device_id,
            trigger_source, triggered_by_user_id, triggered_by_membership_id,
            call_session_id, qr_call_point_id,
            relay_channel, pulse_duration_ms, result, result_code)
         VALUES ($1, $2, 'device_ack', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          ack.tenantId,
          ack.commandId,
          dispatch.gate_device_id,
          dispatch.trigger_source,
          dispatch.triggered_by_user_id,
          dispatch.triggered_by_membership_id,
          dispatch.call_session_id,
          dispatch.qr_call_point_id,
          dispatch.relay_channel,
          dispatch.pulse_duration_ms,
          result,
          result === 'rejected' ? 'ack_rejected' : null,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Ack duplicado (o módulo reenviou): já está registado.
        this.logger.info(
          'GateAckService',
          'Ack duplicado do portão (já registrado, ignorado).',
          { commandId: ack.commandId, tenantId: ack.tenantId },
        );
        return false;
      }
      throw error;
    }
    await executor.query(
      `-- gate:mark-device-seen-on-ack
       UPDATE moravoz_core.gate_devices
          SET last_seen_at = pg_catalog.now()
        WHERE tenant_id = $1
          AND id = $2`,
      [ack.tenantId, dispatch.gate_device_id],
    );
    this.logger.info(
      'GateAckService',
      'Ack do portão registrado (device_ack).',
      {
        commandId: ack.commandId,
        tenantId: ack.tenantId,
        deviceCode: ack.deviceCode,
        result,
      },
    );
    return true;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}
