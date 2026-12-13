import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import type { MobileNotificationEntry } from './notifications.service';
import { NotificationsService } from './notifications.service';

/** Limite por omissão da lista de notificações. */
const DEFAULT_NOTIFICATIONS_LIMIT = 50;
/** Limite máximo aceite na lista de notificações. */
const MAX_NOTIFICATIONS_LIMIT = 100;

/**
 * Valida o `?limit=` das notificações: inteiro entre 1 e 100; por
 * omissão 50. Qualquer outro valor é 400 (não se devolve a lista
 * inteira por acidente nem se aceita limite negativo).
 */
function parseNotificationsLimit(limitRaw: string | undefined): number {
  if (limitRaw === undefined || limitRaw === '') {
    return DEFAULT_NOTIFICATIONS_LIMIT;
  }
  const parsed = Number(limitRaw);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_NOTIFICATIONS_LIMIT
  ) {
    throw new BadRequestException(
      'O limite das notificações precisa ser um número inteiro entre 1 e 100.',
    );
  }
  return parsed;
}

/**
 * Notificações guardadas da chamada recebida (lista "Notificações"
 * do app do morador).
 *
 * `GET /mobile/notifications` (autenticado, guard JWT): as chamadas
 * recebidas pelo morador, mais recentes primeiro (`?limit=`, por
 * omissão 50, máx. 100), com o visitante, a unidade, o condomínio, o
 * resultado (`ringing` | `answered` | `missed` | `canceled` —
 * derivado em leitura do estado da chamada, por isso uma chamada
 * ainda a tocar aparece como `ringing`) e a data de leitura
 * (`readAt`, `null` = por ler), mais a contagem de por ler
 * (`unreadCount`). Só as notificações do próprio morador — as de
 * outros moradores nunca aparecem, mesmo no mesmo condomínio.
 *
 * `POST /mobile/notifications/:id/read` (autenticado): marca uma
 * notificação como lida. Responde 200 `{read: true}`; idempotente —
 * marcar duas vezes devolve sempre `{read: true}`; 404 quando a
 * notificação não existe no condomínio do morador ou não é dele.
 *
 * `POST /mobile/notifications/read-all` (autenticado): marca TODAS
 * as notificações por ler do morador como lidas. Responde 200
 * `{read: <count>}` com quantas estavam por ler.
 */
@Controller('mobile/notifications')
export class NotificationsController {
  constructor(
    private readonly notificationsService: NotificationsService,
  ) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  async list(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limitRaw?: string,
  ): Promise<{
    notifications: MobileNotificationEntry[];
    unreadCount: number;
  }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const limit = parseNotificationsLimit(limitRaw);
    return this.notificationsService.listNotifications(rawToken, limit);
  }

  @Post('read-all')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async readAll(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ read: number }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.notificationsService.markAllRead(rawToken);
  }

  @Post(':id/read')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async markRead(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ read: true }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.notificationsService.markRead(rawToken, id);
  }
}
