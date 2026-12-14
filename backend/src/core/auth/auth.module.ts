import { Module } from '@nestjs/common';
import { AuthAccountService } from './auth-account.service';
import { AuthContextService } from './auth-context.service';
import { AuthLoginService } from './auth-login.service';
import { AuthController } from './auth.controller';
import { JwtAuthGuard } from './auth.guard';
import { AuthSessionService } from './auth-session.service';
import { AuthSwitchService } from './auth-switch.service';
import { AuthTokenService } from './auth-token.service';
import { LoginRateLimiter } from './login-rate-limiter';
import { RefreshTokenService } from './refresh-token.service';

/**
 * Autenticação JWT Ed25519 (pg_session_jwt) — Etapa 4.3 (parcial).
 *
 * Os módulos `AppConfigModule`, `DatabaseModule` e `TenancyModule` são
 * `@Global`, por isso não precisam de ser importados aqui.
 * Não há ciclo de dependências: o `DatabaseAccessService` recebe o
 * verificador de token como parâmetro estrutural
 * (`AuthTokenVerifier`), nunca importando o `AuthTokenService`.
 */
@Module({
  controllers: [AuthController],
  providers: [
    AuthTokenService,
    AuthContextService,
    AuthSessionService,
    AuthLoginService,
    AuthSwitchService,
    AuthAccountService,
    RefreshTokenService,
    LoginRateLimiter,
    JwtAuthGuard,
  ],
  exports: [
    AuthTokenService,
    AuthContextService,
    AuthSessionService,
    AuthLoginService,
    AuthSwitchService,
    AuthAccountService,
    RefreshTokenService,
    JwtAuthGuard,
  ],
})
export class AuthModule {}
