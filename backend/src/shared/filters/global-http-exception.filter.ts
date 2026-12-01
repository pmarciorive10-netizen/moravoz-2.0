import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import {
  CrossTenantAccessViolationError,
  InvalidTenantIdError,
  MissingTenantContextError,
  TenancyError,
  UnauthorizedGlobalScopeError,
} from '../../core/tenancy/tenancy.errors';
import { TenantContextService } from '../../core/tenancy/tenant-context.service';
import type {
  HttpRequestLike,
  HttpResponseLike,
} from '../http/http-types';
import { SanitizedLoggerService } from '../logging/sanitized-logger.service';

interface ErrorResponseBody {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly correlationId: string | null;
  readonly timestamp: string;
}

@Catch()
@Injectable()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  constructor(
    private readonly configService: AppConfigService,
    private readonly tenantContextService: TenantContextService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<HttpResponseLike>();
    const request = http.getRequest<HttpRequestLike>();
    const correlationId = this.tenantContextService.getCorrelationId() ?? null;

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'Erro interno no servidor.';

    if (exception instanceof InvalidTenantIdError) {
      statusCode = HttpStatus.BAD_REQUEST;
      code = exception.code;
      message = exception.message;
    } else if (
      exception instanceof MissingTenantContextError ||
      exception instanceof CrossTenantAccessViolationError ||
      exception instanceof UnauthorizedGlobalScopeError
    ) {
      statusCode = HttpStatus.FORBIDDEN;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof TenancyError) {
      statusCode = HttpStatus.FORBIDDEN;
      code = exception.code;
      message = exception.message;
    } else if (exception instanceof HttpException) {
      statusCode = exception.getStatus();
      code = `HTTP_${statusCode}`;
      const rawResponse = exception.getResponse();
      if (typeof rawResponse === 'string') {
        message = rawResponse;
      } else if (
        typeof rawResponse === 'object' &&
        rawResponse !== null &&
        'message' in rawResponse
      ) {
        const extracted = (rawResponse as { message: unknown }).message;
        message = Array.isArray(extracted)
          ? extracted.map(String).join('; ')
          : String(extracted);
      } else {
        message = exception.message;
      }
    } else if (exception instanceof Error && !this.configService.isProduction) {
      message = exception.message;
    }

    const logMeta: Record<string, unknown> = {
      method: request?.method,
      path: request?.url,
      statusCode,
      code,
      errorName: exception instanceof Error ? exception.name : 'UnknownError',
    };

    if (statusCode >= 500) {
      this.logger.error('GlobalHttpExceptionFilter', 'Erro não tratado na requisição', logMeta);
    } else {
      this.logger.warn('GlobalHttpExceptionFilter', 'Requisição rejeitada', logMeta);
    }

    const body: ErrorResponseBody = {
      statusCode,
      code,
      message,
      correlationId,
      timestamp: new Date().toISOString(),
    };

    response.status(statusCode).json(body);
  }
}
