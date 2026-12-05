import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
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
 * (`GateService`). Não há ciclo: nenhum desses módulos importa este.
 */
@Module({
  imports: [AuthModule, GateModule],
  controllers: [GuestLinkController],
  providers: [GuestLinkService, GuestLinkRateLimiter],
  exports: [GuestLinkService],
})
export class GuestLinkModule {}
