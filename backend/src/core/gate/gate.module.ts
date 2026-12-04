import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import {
  DisabledGateCommandPublisher,
  GATE_COMMAND_PUBLISHER_TOKEN,
} from './gate-command-publisher';
import { GateController } from './gate.controller';
import { GateService } from './gate.service';

/**
 * Abertura do portão (auditoria `gate_access_logs`).
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`). O publicador de comandos
 * MQTT é a implementação desativada (`DisabledGateCommandPublisher`):
 * não há broker no ambiente de testes, por isso os comandos ficam
 * registados como `device_offline` e nenhum portão abre. Quando houver
 * um broker configurado, é aqui que entra o publicador MQTT real (ver
 * `gate-command-publisher.ts`).
 */
@Module({
  imports: [AuthModule],
  controllers: [GateController],
  providers: [
    GateService,
    DisabledGateCommandPublisher,
    {
      provide: GATE_COMMAND_PUBLISHER_TOKEN,
      useExisting: DisabledGateCommandPublisher,
    },
  ],
})
export class GateModule {}
