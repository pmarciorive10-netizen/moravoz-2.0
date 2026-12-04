import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { PushService } from './push.service';
import {
  validateOptionalPushToken,
  validatePushToken,
} from './push-token';

/**
 * Tokens push do app móvel (fluxo push-notifications).
 *
 * `POST /mobile/push-token` (autenticado, guard JWT): regista o token
 * FCM do aparelho do morador (`{token, platform}`), para o backend
 * enviar a notificação de chamada recebida quando o app está fechado
 * ou em segundo plano. O token fica vinculado ao utilizador da sessão
 * — nunca ao corpo — e um token que muda de conta muda de dono.
 * Responde 201 `{registered: true}`; 400 com corpo inválido; 401 sem
 * sessão válida. O token nunca sai na resposta.
 *
 * `DELETE /mobile/push-token` (autenticado): apaga o token push do
 * morador — chamado no logout do app. Com `{token}` no corpo apaga só
 * esse aparelho; sem corpo apaga TODOS os tokens do utilizador.
 * Responde 200 `{removed: boolean}`.
 */
@Controller('mobile/push-token')
export class PushController {
  constructor(private readonly pushService: PushService) {}

  @Post()
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  async register(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ registered: true }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const input = validatePushToken(body);
    return this.pushService.registerToken(rawToken, input);
  }

  @Delete()
  @UseGuards(JwtAuthGuard)
  async unregister(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ removed: boolean }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const token = validateOptionalPushToken(body);
    return this.pushService.unregisterToken(rawToken, token);
  }
}
