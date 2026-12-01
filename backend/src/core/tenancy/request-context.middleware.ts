import { randomUUID } from 'node:crypto';
import { Injectable, type NestMiddleware } from '@nestjs/common';
import type {
  HttpNextFunction,
  HttpRequestLike,
  HttpResponseLike,
} from '../../shared/http/http-types';
import { TENANCY_CONSTANTS } from './tenancy.constants';
import { TenantContextService } from './tenant-context.service';

const SAFE_CORRELATION_ID_REGEX = /^[a-zA-Z0-9._-]{8,64}$/;

/**
 * Middleware técnico de contexto de requisição.
 *
 * Regras de segurança:
 * 1. Isola cada requisição em um AsyncLocalStorage próprio.
 * 2. Propaga ou gera `x-correlation-id` sanitizado para rastreabilidade.
 * 3. NUNCA promove cabeçalhos enviados pelo cliente (como `x-moravoz-tenant-id`)
 *    em contexto multiempresa confiável; o tenant só será estabelecido em etapas
 *    futuras após validação pela camada de autenticação/autorização no servidor.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  constructor(private readonly tenantContextService: TenantContextService) {}

  use(req: HttpRequestLike, res: HttpResponseLike, next: HttpNextFunction): void {
    const rawHeader = req.headers[TENANCY_CONSTANTS.correlationIdHeader];
    const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const correlationId =
      typeof candidate === 'string' && SAFE_CORRELATION_ID_REGEX.test(candidate.trim())
        ? candidate.trim()
        : randomUUID();

    res.setHeader(TENANCY_CONSTANTS.correlationIdHeader, correlationId);

    this.tenantContextService.runWithRequestContext(correlationId, () => {
      next();
    });
  }
}
