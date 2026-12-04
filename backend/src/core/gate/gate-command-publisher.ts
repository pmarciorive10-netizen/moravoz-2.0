import { Injectable } from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';

/**
 * Ponto de publicação do comando de abertura do portão no broker MQTT.
 *
 * Quando existir um broker configurado, a implementação real
 * (`MqttGateCommandPublisher`, a criar nessa altura) publica em
 * `moravoz/<tenantId>/commands/<deviceCode>` (ver
 * `docs/architecture/mqtt-tls-architecture.md` e
 * `packages/shared-types/src/mqtt.ts`) com QoS 1 e o payload
 * `{commandId, relayChannel, pulseDurationMs, issuedAt}` — usando o
 * pacote `mqtt`, que já é dependência do backend. O resultado da
 * publicação decide o `result` do estágio `command_dispatch` em
 * `gate_access_logs`: `dispatched` quando o broker aceita o comando,
 * `device_offline` quando o dispositivo não está ligado.
 *
 * HOJE não há broker MQTT no ambiente de testes nem nenhum dispositivo
 * ESP32 ligado: a única implementação é a `DisabledGateCommandPublisher`
 * abaixo, que nunca tenta ligar-se a lado nenhum e devolve sempre
 * `published: false`. O `GateService` regista por isso o comando como
 * `device_offline` na auditoria — o comando fica registado, mas nenhum
 * portão abre. Nunca se finge que um portão abriu.
 */
export interface GateCommand {
  readonly commandId: string;
  readonly tenantId: string;
  readonly deviceCode: string;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
}

export interface GatePublishResult {
  readonly published: boolean;
  readonly reason: 'mqtt_not_configured' | 'dispatched' | 'publish_failed';
}

export const GATE_COMMAND_PUBLISHER_TOKEN = Symbol(
  'MORAVOZ_GATE_COMMAND_PUBLISHER',
);

export interface GateCommandPublisher {
  publishGateCommand(command: GateCommand): Promise<GatePublishResult>;
}

/** Implementação sem broker: nunca publica, só regista a ausência. */
@Injectable()
export class DisabledGateCommandPublisher implements GateCommandPublisher {
  constructor(private readonly logger: SanitizedLoggerService) {}

  async publishGateCommand(command: GateCommand): Promise<GatePublishResult> {
    this.logger.warn(
      'GateCommandPublisher',
      'MQTT não configurado: comando de abertura do portão registado apenas na auditoria, sem envio ao dispositivo.',
      {
        commandId: command.commandId,
        tenantId: command.tenantId,
        deviceCode: command.deviceCode,
      },
    );
    return { published: false, reason: 'mqtt_not_configured' };
  }
}
