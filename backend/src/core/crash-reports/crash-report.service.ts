import { Injectable } from '@nestjs/common';
import { DatabaseAccessService } from '../database/database-access.service';
import type { CrashReportInput } from './crash-report';

/**
 * Registo de relatórios de crash do app móvel.
 *
 * Escreve em `moravoz_core.mobile_crash_reports` através da operação
 * anónima de sistema (`withAnonymousSystemOperation`, pool
 * administrativo global, sem tenant nem token): o relatório é anónimo
 * e o app pode estar sem sessão válida quando reabre depois do crash.
 * A tabela não tem RLS por decisão deliberada (ver migration 0005) e
 * só aceita INSERT das roles de runtime.
 */
@Injectable()
export class CrashReportService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
  ) {}

  /** Regista um relatório já validado. Não devolve nada (202). */
  async record(report: CrashReportInput): Promise<void> {
    await this.databaseAccessService.withAnonymousSystemOperation(
      async (executor) => {
        await executor.query(
          `INSERT INTO moravoz_core.mobile_crash_reports
             (app_version, platform, os_version, device_model,
              report_type, stack_trace, context)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            report.appVersion,
            report.platform,
            report.osVersion,
            report.deviceModel,
            report.reportType,
            report.stackTrace,
            JSON.stringify(report.context),
          ],
        );
      },
    );
  }
}
