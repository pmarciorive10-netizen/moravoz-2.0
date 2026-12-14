import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuestModule } from '../guest/guest.module';
import { CallService } from './call.service';
import { VisitorPhotoRetentionService } from './visitor-photo-retention.service';
import { RecordRetentionService } from './record-retention.service';
import { CallsController } from './calls.controller';
import { CallsGateway } from './calls.gateway';
import { MobileCallsController } from './mobile-calls.controller';
import { PushModule } from '../push/push.module';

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
 *
 * Importa também o `PushModule`: o controlador envia o push FCM ao
 * morador-alvo a seguir a criar a chamada (fail-safe — sem FCM, a
 * chamada continua só por Socket.IO).
 */
@Module({
  imports: [AuthModule, GuestModule, PushModule],
  controllers: [CallsController, MobileCallsController],
  providers: [
    CallService,
    CallsGateway,
    VisitorPhotoRetentionService,
    RecordRetentionService,
  ],
  exports: [CallService, CallsGateway],
})
export class CallModule {}
