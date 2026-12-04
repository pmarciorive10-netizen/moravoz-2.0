import { Module } from '@nestjs/common';
import { GuestRateLimiter } from '../guest/guest-rate-limiter';
import { CrashReportController } from './crash-report.controller';
import { CrashReportService } from './crash-report.service';

/**
 * Relatórios de crash do app móvel (fluxo crash-reports).
 *
 * O `GuestRateLimiter` é registado aqui como provider próprio (é
 * `@Injectable` sem dependências): reutiliza o limite em memória dos
 * endpoints públicos sem importar o `GuestModule` inteiro. O
 * `DatabaseModule` é `@Global` e já disponibiliza o
 * `DatabaseAccessService`.
 */
@Module({
  controllers: [CrashReportController],
  providers: [CrashReportService, GuestRateLimiter],
})
export class CrashReportModule {}
