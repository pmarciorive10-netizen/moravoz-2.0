import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuestModule } from '../guest/guest.module';
import { GuestTurnController, TurnController } from './turn.controller';
import { TurnService } from './turn.service';

/**
 * Credenciais TURN efémeras (Cloudflare Realtime TURN).
 *
 * Importa o `AuthModule` para o guard JWT do endpoint autenticado
 * (`GET /calls/turn-credentials`) e o `GuestModule` para a validação
 * de convites e o rate-limit do endpoint público
 * (`GET /guest/turn-credentials?token=...`). Não há ciclo: nenhum
 * desses módulos importa este módulo.
 */
@Module({
  imports: [AuthModule, GuestModule],
  controllers: [TurnController, GuestTurnController],
  providers: [TurnService],
  exports: [TurnService],
})
export class TurnModule {}
