import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GuestController } from './guest.controller';
import { GuestRateLimiter } from './guest-rate-limiter';
import { GuestService } from './guest.service';

/**
 * Convites e pedidos de visita de convidados (fluxo guest).
 *
 * Importa o `AuthModule` para reutilizar o guard JWT (`JwtAuthGuard`) e
 * a validação de sessão (`AuthSessionService`). Não há ciclo: o módulo
 * de autenticação não importa este módulo. O `DatabaseModule` é
 * `@Global` e já disponibiliza o `DatabaseAccessService`.
 *
 * Exporta `GuestService` e `GuestRateLimiter` para o módulo de chamadas
 * (`CallModule`), que reutiliza a validação de convites e o rate-limit
 * dos endpoints públicos de convidados.
 */
@Module({
  imports: [AuthModule],
  controllers: [GuestController],
  providers: [GuestService, GuestRateLimiter],
  exports: [GuestService, GuestRateLimiter],
})
export class GuestModule {}
