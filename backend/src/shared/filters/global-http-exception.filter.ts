import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { AuthError } from '../../core/auth/auth.errors';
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
  /**
   * Carga estruturada opcional de um erro HTTP — hoje só usada pelo
   * 409 de `POST /auth/login` (lista de vínculos para o cliente
   * escolher a empresa). O filtro nunca inventa este campo: só o
   * copia quando a exceção já o traz.
   */
  readonly memberships?: readonly unknown[];
  /**
   * Segundos até poder tentar de novo, num 429 do rate-limit de
   * login/troca de senha. Como `memberships`, só é copiado quando a
   * exceção já o traz (e bem-formado).
   */
  readonly retryAfterSeconds?: number;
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
    const bodyExtra: {
      memberships?: readonly unknown[];
      retryAfterSeconds?: number;
    } = {};

    if (exception instanceof AuthError) {
      // Erros de autenticação: 401 com mensagem genérica (nunca revelar
      // se falhou assinatura, expiração ou claim).
      statusCode = HttpStatus.UNAUTHORIZED;
      code = exception.code;
      message = 'Token de autenticação inválido ou expirado.';
    } else if (exception instanceof InvalidTenantIdError) {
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
        // Código de erro próprio da exceção (ex.:
        // `invalid_current_password` da troca de senha), quando
        // presente e bem-formado; sem ele, vale `HTTP_<status>`.
        const explicitCode = (rawResponse as { code?: unknown }).code;
        if (
          typeof explicitCode === 'string' &&
          /^[a-z][a-z0-9_]{2,63}$/.test(explicitCode)
        ) {
          code = explicitCode;
        }
        // Preserva carga estruturada da exceção (ex.: `memberships` do
        // 409 de seleção de empresa no login); nada mais é copiado.
        const extra = rawResponse as {
          memberships?: unknown;
          retryAfterSeconds?: unknown;
        };
        if (Array.isArray(extra.memberships)) {
          bodyExtra.memberships = extra.memberships;
        }
        if (
          typeof extra.retryAfterSeconds === 'number' &&
          Number.isFinite(extra.retryAfterSeconds) &&
          extra.retryAfterSeconds > 0
        ) {
          bodyExtra.retryAfterSeconds = Math.ceil(extra.retryAfterSeconds);
        }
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
      ...bodyExtra,
    };

    response.status(statusCode).json(body);
  }
}
