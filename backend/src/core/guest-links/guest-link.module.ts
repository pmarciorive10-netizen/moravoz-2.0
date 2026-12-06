import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { EmailService } from '../email/email.service';
import { GateModule } from '../gate/gate.module';
import { GuestLinkRateLimiter } from './guest-link-rate-limiter';
import { GuestLinkController } from './guest-link.controller';
import { GuestLinkService } from './guest-link.service';

/**
 * Links de convidado para visitantes (`GET /guest/links/:token`,
 * `POST /guest/links/:token/open`, `/mobile/guest-links`).
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`) e o `GateModule` para
 * despachar a abertura pelo mesmo caminho de `POST /gate/open`
 * (`GateService`). O `EmailService` é o mesmo dos convites
 * (Resend via `EMAIL_API_KEY` + `EMAIL_FROM`; sem chave, o envio é
 * um no-op honesto e o link é criado com `emailSent: false`).
 * Não há ciclo: nenhum desses módulos importa este.
 */
@Module({
  imports: [AuthModule, GateModule],
  controllers: [GuestLinkController],
  providers: [GuestLinkService, GuestLinkRateLimiter, EmailService],
  exports: [GuestLinkService],
})
export class GuestLinkModule {}
