import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { GuestRateLimiter } from '../guest/guest-rate-limiter';
import { validateCrashReport } from './crash-report';
import { CrashReportService } from './crash-report.service';

interface CrashReportRequestLike {
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  readonly headers?: Record<string, string | string[] | undefined>;
}

function clientIp(request: CrashReportRequestLike): string {
  const forwarded = request.headers?.['x-forwarded-for'];
  const firstForwarded = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(',')[0]?.trim();
  return (
    firstForwarded ||
    request.ip ||
    request.socket?.remoteAddress ||
    'unknown'
  );
}

/**
 * Relatórios de crash do app móvel (fluxo crash-reports).
 *
 * `POST /mobile/crash-reports` (público, sem autenticação): recebe o
 * relatório que o app guardou num ficheiro interno quando crashou e
 * envia no arranque seguinte. Responde sempre 202 quando o relatório
 * é válido e fica registado; 400 quando o corpo é inválido; 429
 * quando o IP excede o limite.
 *
 * Rate-limit: reutiliza o `GuestRateLimiter` (60 pedidos / 15 min por
 * IP, em memória) — um app que crashou envia no máximo um relatório
 * por arranque, por isso o limite é folgado e só trava abuso. Não é
 * proteção de produção (ver o comentário no próprio limitador).
 */
@Controller('mobile/crash-reports')
export class CrashReportController {
  constructor(
    private readonly crashReportService: CrashReportService,
    private readonly rateLimiter: GuestRateLimiter,
  ) {}

  @Post()
  @HttpCode(202)
  async report(
    @Req() request: CrashReportRequestLike,
    @Body() body: unknown,
  ): Promise<{ received: boolean }> {
    this.rateLimiter.check(clientIp(request));
    const report = validateCrashReport(body);
    await this.crashReportService.record(report);
    return { received: true };
  }
}
