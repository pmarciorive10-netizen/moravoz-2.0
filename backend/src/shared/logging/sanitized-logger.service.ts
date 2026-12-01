import { Injectable, Logger } from '@nestjs/common';
import { TenantContextService } from '../../core/tenancy/tenant-context.service';

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|pwd|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|client[-_]?key|cert|connectionstring|dsn)/i;

const REDACTED_VALUE = '[REDACTED]';

export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 5) {
    return '[MAX_DEPTH]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = REDACTED_VALUE;
      } else {
        output[key] = sanitizeLogValue(entry, depth + 1);
      }
    }
    return output;
  }
  return value;
}

@Injectable()
export class SanitizedLoggerService {
  private readonly logger = new Logger('MoraVozBackend');

  constructor(private readonly tenantContextService: TenantContextService) {}

  private formatPayload(
    context: string,
    message: string,
    metadata?: Record<string, unknown>,
  ): string {
    const correlationId = this.tenantContextService.getCorrelationId();
    const execution = this.tenantContextService.getCurrentExecutionContext();

    const record: Record<string, unknown> = {
      context,
      message,
      correlationId: correlationId ?? null,
      accessScope: execution?.scope ?? 'none',
    };

    if (metadata && Object.keys(metadata).length > 0) {
      record['metadata'] = sanitizeLogValue(metadata);
    }

    return JSON.stringify(record);
  }

  info(context: string, message: string, metadata?: Record<string, unknown>): void {
    this.logger.log(this.formatPayload(context, message, metadata));
  }

  warn(context: string, message: string, metadata?: Record<string, unknown>): void {
    this.logger.warn(this.formatPayload(context, message, metadata));
  }

  error(context: string, message: string, metadata?: Record<string, unknown>): void {
    this.logger.error(this.formatPayload(context, message, metadata));
  }
}
