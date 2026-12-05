import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailService } from '../email/email.service';
import { InvitationController } from './invitation.controller';
import { InvitationService } from './invitation.service';
import { PublicAuthRateLimiter } from './invitation-rate-limiter';

/**
 * Convites de moradores/síndicos + recuperação de senha (item 2).
 *
 * Importa o `AuthModule` para a validação de sessão
 * (`AuthSessionService`, `AuthTokenService`). O `DatabaseModule` é
 * `@Global` e entrega o `DatabaseAccessService` com os dois pools
 * (o `withInvitationOperation` usa o pool dedicado
 * `moravoz_global_admin` — ver o comentário nesse método). Não há
 * ciclo: nenhum módulo de autenticação importa este.
 *
 * Exporta o `InvitationService` para o `AdminModule`, que expõe os
 * convites do dono (`POST /admin/organizations/:id/invitations`).
 */
@Module({
  imports: [AuthModule],
  controllers: [InvitationController],
  providers: [InvitationService, EmailService, PublicAuthRateLimiter],
  exports: [InvitationService],
})
export class InvitationsModule {}
