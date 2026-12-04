import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from './auth.guard';
import { AuthLoginService, validateLoginInput } from './auth-login.service';
import { AuthSessionService } from './auth-session.service';
import type { AuthSessionView } from './auth.types';

interface LoginRequestLike {
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  readonly headers?: Record<string, string | string[] | undefined>;
}

interface LoginResponseBody {
  readonly token: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: {
    readonly id: string;
    readonly tenantId: string;
    readonly role: string;
    readonly unitId: string | null;
  };
}

/**
 * Rotas de autenticação.
 *
 * `POST /auth/login` (público, sem guard): verifica e-mail/senha e
 * emite o JWT Ed25519 SÓ depois dessa verificação. Falhas de credencial
 * respondem sempre 401 com a mesma mensagem genérica; vários vínculos
 * ativos sem `tenantId` respondem 409 com a lista de empresas para o
 * cliente escolher (a senha já foi verificada nesse caso).
 *
 * `GET /auth/me` é a prova end-to-end da integração: o guard verifica
 * o token localmente e o serviço volta a validá-lo no banco (vínculo
 * ativo + RLS) antes de responder. No Neon usa o caminho compatível
 * (`validateSessionInDbNeon`), porque o schema `auth` do pg_session_jwt
 * pertence a `cloud_admin` e não pode ser concedido às roles de runtime
 * — ver `AuthSessionService`. Devolve apenas a visão pública da sessão
 * — nunca o token nem dados sensíveis.
 */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authSessionService: AuthSessionService,
    private readonly authLoginService: AuthLoginService,
  ) {}

  @Post('login')
  @HttpCode(200)
  async login(
    @Req() request: LoginRequestLike,
    @Body() body: unknown,
  ): Promise<LoginResponseBody> {
    const input = validateLoginInput(body);
    const result = await this.authLoginService.login(input, clientIp(request));
    if ('requiresTenantSelection' in result) {
      throw new ConflictException({
        message: 'Escolha a empresa para entrar.',
        memberships: result.memberships,
      });
    }
    return {
      token: result.token,
      tokenType: 'Bearer',
      expiresInSeconds: result.expiresInSeconds,
      user: {
        id: result.userId,
        tenantId: result.tenantId,
        role: result.role,
        unitId: result.unitId,
      },
    };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async me(@Req() request: AuthenticatedRequest): Promise<AuthSessionView> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.authSessionService.validateSessionInDbNeon(rawToken);
  }
}

/**
 * IP do cliente para a chave do rate-limit (e-mail+IP). Usa o primeiro
 * `X-Forwarded-For` quando houver proxy à frente, senão o IP do socket.
 * O valor serve só para limitar tentativas — nunca vai para logs.
 */
function clientIp(request: LoginRequestLike): string {
  const forwarded = request.headers?.['x-forwarded-for'];
  const firstForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const candidate = (firstForwarded ?? '').split(',')[0]?.trim();
  if (candidate) {
    return candidate;
  }
  return request.ip ?? request.socket?.remoteAddress ?? 'unknown';
}
