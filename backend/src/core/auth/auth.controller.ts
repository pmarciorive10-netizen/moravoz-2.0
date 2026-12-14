import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from './auth.guard';
import {
  AuthAccountService,
  validateChangePasswordInput,
  validateDeleteAccountInput,
  validateUpdateProfileInput,
  type ChangePasswordResult,
} from './auth-account.service';
import { AuthLoginService, validateLoginInput } from './auth-login.service';
import { AuthSessionService } from './auth-session.service';
import {
  AuthSwitchService,
  validateSwitchInput,
} from './auth-switch.service';
import {
  RefreshTokenService,
  validateLogoutInput,
  validateRefreshInput,
} from './refresh-token.service';
import type { AuthSessionView } from './auth.types';

interface LoginRequestLike {
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  readonly headers?: Record<string, string | string[] | undefined>;
}

interface LoginResponseBody {
  readonly token: string;
  /** Refresh token opaco (ausente quando o registo na base falhou). */
  readonly refreshToken?: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: {
    readonly id: string;
    /** `null` só para o proprietário (sem vínculo, âmbito global). */
    readonly tenantId: string | null;
    readonly role: string;
    readonly unitId: string | null;
  };
}

interface RefreshResponseBody {
  readonly token: string;
  readonly refreshToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly user: {
    readonly id: string;
    /** `null` só para o proprietário (sem vínculo, âmbito global). */
    readonly tenantId: string | null;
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
 * cliente escolher (a senha já foi verificada nesse caso). O
 * proprietário (`users.is_global_admin`) entra sem vínculo: o token
 * tem `role: 'global_admin'` e `user.tenantId: null`.
 *
 * `POST /auth/refresh` (público, sem guard): troca um refresh token
 * válido por um access token novo + um refresh token novo (rotação).
 * O refresh token NÃO expira por tempo — a sessão só termina no
 * logout, na reutilização ou na suspensão (ver `RefreshTokenService`).
 * Falhas respondem sempre 401 com a mesma mensagem genérica.
 *
 * `POST /auth/logout` (guard): revoga a sessão de refresh — só a
 * família do token enviado no corpo, ou todas as sessões do
 * utilizador/condomínio quando o corpo não traz token. O access token
 * continua válido até expirar (15 min) — não é revogável.
 *
 * `POST /auth/change-password`, `PATCH /auth/me` e
 * `POST /auth/logout-all` (guard): conta do próprio utilizador —
 * ver `AuthAccountService` (sessão validada no banco antes de
 * qualquer escrita; senha atual errada é 401 com
 * `code: 'invalid_current_password'`).
 *
 * `POST /auth/switch` (guard): troca a sessão para outro vínculo
 * ativo do próprio utilizador (seletor de imóvel) e devolve a sessão
 * nova no mesmo formato do login. Vínculo inexistente/inativo/de
 * outra pessoa — e o proprietário, que não tem vínculo — respondem
 * o mesmo 404 genérico. Ver `AuthSwitchService`.
 *
 * `GET /auth/me` é a prova end-to-end da integração: o guard verifica
 * o token localmente e o serviço volta a validá-lo no banco (vínculo
 * ativo + RLS) antes de responder. No Neon usa o caminho compatível
 * (`validateSessionInDbNeon`), porque o schema `auth` do pg_session_jwt
 * pertence a `cloud_admin` e não pode ser concedido às roles de runtime
 * — ver `AuthSessionService`. Devolve apenas a visão pública da sessão
 * — nunca o token nem dados sensíveis. Para o proprietário, valida a
 * conta (`active` + `is_global_admin`) pelo pool global e devolve
 * `{tenantId: null, role: 'global_admin', unitId: null}`.
 */
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authSessionService: AuthSessionService,
    private readonly authLoginService: AuthLoginService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly authAccountService: AuthAccountService,
    private readonly authSwitchService: AuthSwitchService,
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
        message: 'Escolha o imóvel para entrar.',
        memberships: result.memberships,
      });
    }
    return {
      token: result.token,
      ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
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

  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Req() request: LoginRequestLike,
    @Body() body: unknown,
  ): Promise<RefreshResponseBody> {
    const input = validateRefreshInput(body);
    const result = await this.refreshTokenService.refresh(
      input.refreshToken,
      clientIp(request),
    );
    return {
      token: result.token,
      refreshToken: result.refreshToken,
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
  @Post('switch')
  @HttpCode(200)
  async switchProperty(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<LoginResponseBody> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validateSwitchInput(body);
    const result = await this.authSwitchService.switchProperty(rawToken, input);
    return {
      token: result.token,
      refreshToken: result.refreshToken,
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
  @Post('logout')
  @HttpCode(200)
  async logout(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ loggedOut: boolean }> {
    const session = request.authSession;
    if (!session) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validateLogoutInput(body);
    if (input.refreshToken) {
      await this.refreshTokenService.revokeRefreshToken(
        input.refreshToken,
        session.userId,
        session.tenantId,
      );
    } else {
      await this.refreshTokenService.revokeAllForUser(
        session.userId,
        session.tenantId,
      );
    }
    return { loggedOut: true };
  }

  @UseGuards(JwtAuthGuard)
  @Post('change-password')
  @HttpCode(200)
  async changePassword(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<ChangePasswordResult> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validateChangePasswordInput(body);
    return this.authAccountService.changePassword(
      rawToken,
      input,
      clientIp(request),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  async updateMe(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<AuthSessionView> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validateUpdateProfileInput(body);
    return this.authAccountService.updateProfileName(rawToken, input);
  }

  @UseGuards(JwtAuthGuard)
  @Post('logout-all')
  @HttpCode(200)
  async logoutAll(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ revoked: true }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.authAccountService.logoutAll(rawToken);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me/export')
  async exportMe(
    @Req() request: AuthenticatedRequest,
  ): Promise<Record<string, unknown>> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.authAccountService.exportMyData(rawToken);
  }

  @UseGuards(JwtAuthGuard)
  @Post('delete-account')
  @HttpCode(200)
  async deleteAccount(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ deleted: true }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validateDeleteAccountInput(body);
    return this.authAccountService.deleteAccount(
      rawToken,
      input,
      clientIp(request),
    );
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
