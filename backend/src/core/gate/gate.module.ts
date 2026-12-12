import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateAckService } from './gate-ack.service';
import {
  GATE_COMMAND_ACK_HANDLER_TOKEN,
  GATE_COMMAND_PUBLISHER_TOKEN,
  MqttGateCommandPublisher,
} from './gate-command-publisher';
import { GateController } from './gate.controller';
import { GateService } from './gate.service';
import { TuyaClientService } from './tuya-client.service';
import { TuyaGateCommandService } from './tuya-gate-command.service';
import { TuyaPresenceService } from './tuya-presence.service';

/**
 * Abertura do portão (auditoria `gate_access_logs`).
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`). O publicador de comandos
 * é o MQTT real (`MqttGateCommandPublisher`, pacote `mqtt`): com
 * `MQTT_BROKER_URL` configurado publica o comando no tópico do
 * módulo e subscreve os acks; sem broker fica desativado em modo
 * fail-safe e os comandos ficam registados como `device_offline`.
 * Os acks chegam ao `GateAckService`, que regista o estágio
 * `device_ack` e atualiza `last_seen_at` do módulo (ver
 * `docs/architecture/gate-hardware.md`).
 *
 * Exporta o `GateService` para o módulo de senhas de acesso
 * (`AccessCodeModule`) e o de links de convidado (`GuestLinkModule`),
 * que despacham a abertura pelo mesmo caminho de `POST /gate/open`.
 *
 * O provedor Tuya (`TuyaClientService` + `TuyaGateCommandService`)
 * comanda o EWS 222 pela Tuya Cloud API quando o dispositivo tem
 * `provider = 'tuya'` (migration 0016; ver
 * `docs/architecture/gate-tuya.md`). Sem credenciais Tuya
 * configuradas o serviço fica desativado (fail-safe) e os comandos
 * Tuya ficam registados como `device_offline`. O
 * `TuyaPresenceService` lê o estado online real na nuvem (com cache)
 * para exibição — sem ele o módulo Tuya aparecia sempre "Offline"
 * porque nunca recebe ack nem atualiza `last_seen_at` — e é
 * exportado para o painel do dono (`AdminModule`) usar a mesma
 * regra.
 */
@Module({
  imports: [AuthModule],
  controllers: [GateController],
  providers: [
    GateService,
    GateAckService,
    MqttGateCommandPublisher,
    TuyaClientService,
    TuyaGateCommandService,
    TuyaPresenceService,
    {
      provide: GATE_COMMAND_PUBLISHER_TOKEN,
      useExisting: MqttGateCommandPublisher,
    },
    {
      provide: GATE_COMMAND_ACK_HANDLER_TOKEN,
      useFactory: (ackService: GateAckService) => (ack: Parameters<GateAckService['recordAck']>[0]) =>
        ackService.recordAck(ack),
      inject: [GateAckService],
    },
  ],
  exports: [GateService, TuyaPresenceService],
})
export class GateModule {}
