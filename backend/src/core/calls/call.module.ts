import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuestModule } from '../guest/guest.module';
import { CallService } from './call.service';
import { CallsController } from './calls.controller';
import { CallsGateway } from './calls.gateway';

/**
 * Chamadas WebRTC ao vivo (fluxo guest -> morador).
 *
 * Importa o `AuthModule` para a verificação local do JWT
 * (`AuthTokenService`) e a validação de sessão
 * (`AuthSessionService`), e o `GuestModule` para reutilizar a
 * validação de convites (`GuestService`) e o rate-limit dos endpoints
 * públicos (`GuestRateLimiter`). Não há ciclo: nenhum desses módulos
 * importa este módulo. O `DatabaseModule` é `@Global`.
 *
 * Exporta o `CallsGateway` para o controlador REST de criação de
 * chamadas, que anuncia o toque aos moradores do condomínio.
 */
@Module({
  imports: [AuthModule, GuestModule],
  controllers: [CallsController],
  providers: [CallService, CallsGateway],
  exports: [CallService, CallsGateway],
})
export class CallModule {}
