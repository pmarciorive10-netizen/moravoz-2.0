import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FirebaseMessagingService } from './firebase-messaging.service';
import { PushController } from './push.controller';
import { PushService } from './push.service';

/**
 * Notificações push (FCM) das chamadas recebidas.
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`). Não há ciclo: o módulo
 * de autenticação não importa este módulo. O `DatabaseModule` é
 * `@Global` e já disponibiliza o `DatabaseAccessService`.
 *
 * Exporta o `PushService` para o módulo de chamadas (`CallModule`),
 * que envia o push ao morador-alvo a seguir a criar a chamada
 * (`POST /guest/calls`). O envio é fail-safe: sem service account do
 * Firebase configurada, a chamada continua só por Socket.IO — ver
 * `FirebaseMessagingService`.
 */
@Module({
  imports: [AuthModule],
  controllers: [PushController],
  providers: [PushService, FirebaseMessagingService],
  exports: [PushService, FirebaseMessagingService],
})
export class PushModule {}
