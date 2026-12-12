import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthError } from './auth.errors';
import { AuthTokenService } from './auth-token.service';
import type { AnyVerifiedAuthSession } from './auth.types';
import { extractBearerToken } from './auth.utils';

/** Requisição HTTP após passagem pelo `JwtAuthGuard`. */
export interface AuthenticatedRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  /** IP do cliente (rate-limit); ausente em pedidos sintéticos. */
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  authSession?: AnyVerifiedAuthSession;
  authToken?: string;
}

/**
 * Guard de autenticação JWT Ed25519 (primeira camada).
 *
 * - Extrai o Bearer token, verifica assinatura + claims localmente
 *   (`AuthTokenService`) e anexa a sessão verificada à requisição.
 * - Qualquer falha responde 401 com mensagem genérica (sem revelar se foi
 *   assinatura, expiração ou claim).
 * - NÃO estabelece contexto de tenant: o tenant só se torna confiável
 *   depois da validação no banco, em `withAuthenticatedTenantTransaction`.
 *   Um handler que precise de ler dados DEVE passar por
 *   `AuthSessionService` (que valida no banco) — nunca confiar apenas em
 *   `req.authSession` para acesso a dados.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly authTokenService: AuthTokenService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawToken = extractBearerToken(request.headers['authorization']);

    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }

    try {
      const session = this.authTokenService.verifyAuthToken(rawToken);
      request.authSession = session;
      request.authToken = rawToken;
      return true;
    } catch (error) {
      if (error instanceof AuthError) {
        throw new UnauthorizedException('Token de autenticação inválido ou expirado.');
      }
      throw new UnauthorizedException('Token de autenticação inválido ou expirado.');
    }
  }
}
