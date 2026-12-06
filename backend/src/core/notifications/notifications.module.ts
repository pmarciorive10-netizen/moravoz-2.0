import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * Notificações guardadas da chamada recebida (lista "Notificações"
 * do app do morador).
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`). Não há ciclo: o módulo
 * de autenticação não importa este módulo. O `DatabaseModule` é
 * `@Global` e já disponibiliza o `DatabaseAccessService` (não usado
 * aqui — as leituras e marcações correm sob a sessão validada do
 * morador; o registo corre em `PushService`, pelo pool global de
 * sistema).
 *
 * Exporta o `NotificationsService` para reutilização futura (o
 * registo da notificação vive em `PushService.sendIncomingCall`,
 * não aqui — ver `backend/src/core/push/push.service.ts`).
 */
@Module({
  imports: [AuthModule],
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
