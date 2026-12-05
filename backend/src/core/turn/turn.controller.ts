import {
  Controller,
  Get,
  NotFoundException,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/auth.guard';
import { GuestRateLimiter } from '../guest/guest-rate-limiter';
import {
  GENERIC_INVITATION_FAILURE_MESSAGE,
  GuestService,
} from '../guest/guest.service';
import { TurnService } from './turn.service';
import type { TurnCredentialsResponse } from './turn.types';

interface GuestRequestLike {
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  readonly headers?: Record<string, string | string[] | undefined>;
}

function clientIp(request: GuestRequestLike): string {
  const forwarded = request.headers?.['x-forwarded-for'];
  const firstForwarded = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(',')[0]?.trim();
  return (
    firstForwarded ||
    request.ip ||
    request.socket?.remoteAddress ||
    'unknown'
  );
}

/**
 * Credenciais TURN para o morador autenticado.
 *
 * `GET /calls/turn-credentials` (autenticado, guard JWT): devolve o
 * STUN do Google primeiro + os TURN da Cloudflare quando configurados;
 * sem TURN configurado, só o STUN. O guard verifica o JWT localmente
 * (15 min) — chega para emitir credenciais efémeras, que não leem
 * dados de tenant nem tocam no banco.
 */
@Controller('calls')
export class TurnController {
  constructor(private readonly turnService: TurnService) {}

  @Get('turn-credentials')
  @UseGuards(JwtAuthGuard)
  async getCallTurnCredentials(): Promise<TurnCredentialsResponse> {
    return this.turnService.getIceServers();
  }
}

/**
 * Credenciais TURN para o visitante (guest page).
 *
 * `GET /guest/turn-credentials?token=<convite>` (público, preso ao
 * token do convite): o convite tem de existir, estar aprovado e não
 * ter expirado — caso contrário 404 com a mensagem genérica de
 * convite inválido, sem revelar se o token existe. Rate-limit por IP
 * (o mesmo dos outros endpoints públicos de convidados). Sem TURN
 * configurado, devolve só o STUN — a chamada continua como antes.
 */
@Controller('guest')
export class GuestTurnController {
  constructor(
    private readonly turnService: TurnService,
    private readonly guestService: GuestService,
    private readonly guestRateLimiter: GuestRateLimiter,
  ) {}

  @Get('turn-credentials')
  async getGuestTurnCredentials(
    @Req() request: GuestRequestLike,
    @Query('token') token: unknown,
  ): Promise<TurnCredentialsResponse> {
    this.guestRateLimiter.check(clientIp(request));
    if (typeof token !== 'string' || !token) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const invitation = await this.guestService.lookupUsableInvitation(token);
    if (!invitation) {
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    return this.turnService.getIceServers();
  }
}
