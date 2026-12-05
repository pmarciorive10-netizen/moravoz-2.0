import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateModule } from '../gate/gate.module';
import { GuestModule } from '../guest/guest.module';
import { AccessCodeRateLimiter } from './access-code-rate-limiter';
import { AccessCodeController } from './access-code.controller';
import { AccessCodeService } from './access-code.service';

/**
 * Senhas de acesso da casa de temporada (`POST /guest/access-code/open`,
 * `/admin/organizations/:id/access-codes`, `/mobile/access-codes`).
 *
 * Importa o `AuthModule` para o guard JWT (`JwtAuthGuard`) e a
 * validação de sessão (`AuthSessionService`), o `GuestModule` para
 * reutilizar a resolução de convites (`GuestService`) e o `GateModule`
 * para despachar a abertura pelo mesmo caminho de `POST /gate/open`
 * (`GateService`). Não há ciclo: nenhum desses módulos importa este.
 */
@Module({
  imports: [AuthModule, GuestModule, GateModule],
  controllers: [AccessCodeController],
  providers: [AccessCodeService, AccessCodeRateLimiter],
  exports: [AccessCodeService],
})
export class AccessCodeModule {}
