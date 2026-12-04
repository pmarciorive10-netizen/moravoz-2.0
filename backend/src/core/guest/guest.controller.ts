import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { GuestRateLimiter } from './guest-rate-limiter';
import {
  GENERIC_INVITATION_FAILURE_MESSAGE,
  GuestService,
  type InvitationPublicView,
  type PendingVisitView,
  type UnitResident,
  type VisitRequestCreated,
} from './guest.service';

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
 * Rotas de convidados (fluxo guest).
 *
 * `GET /guest/invitations/:token` (público): valida o convite pelo token
 * e devolve só o necessário para a página do visitante (condomínio,
 * unidade, validade). Convite inexistente, não aprovado ou expirado
 * responde sempre 404 com a mesma mensagem genérica — sem revelar o
 * motivo nem o hash do token.
 *
 * `GET /guest/invitations/:token/residents` (público): lista quem pode
 * atender uma chamada da unidade do convite (só nome e papel), para o
 * visitante escolher o morador. Mesmo 404 genérico quando o convite
 * não serve.
 *
 * `POST /guest/visits` (público): regista um pedido de visita
 * (`{token, visitorName}`) a partir de um convite válido. O pedido
 * fica `pending`: a chamada de voz/vídeo ao morador e a abertura do
 * portão são o próximo passo e NÃO são simuladas aqui.
 *
 * `GET /guest/visits` (autenticado, guard JWT): lista os pedidos
 * pendentes do condomínio do utilizador autenticado, para a secção
 * "Visitas pendentes" do painel web.
 *
 * Os dois endpoints públicos têm rate-limit simples por IP
 * (`GuestRateLimiter`); sem token, a listagem responde 401.
 */
@Controller('guest')
export class GuestController {
  constructor(
    private readonly guestService: GuestService,
    private readonly guestRateLimiter: GuestRateLimiter,
  ) {}

  @Get('invitations/:token')
  async getInvitation(
    @Req() request: GuestRequestLike,
    @Param('token') token: string,
  ): Promise<InvitationPublicView> {
    this.guestRateLimiter.check(clientIp(request));
    return this.guestService.findInvitationByToken(token);
  }

  @Get('invitations/:token/residents')
  async listUnitResidents(
    @Req() request: GuestRequestLike,
    @Param('token') token: string,
  ): Promise<{ residents: readonly UnitResident[] }> {
    this.guestRateLimiter.check(clientIp(request));
    return this.guestService.listUnitResidents(token);
  }

  @Post('visits')
  @HttpCode(201)
  async createVisit(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<VisitRequestCreated> {
    this.guestRateLimiter.check(clientIp(request));
    const { token, visitorName } = body as {
      token?: unknown;
      visitorName?: unknown;
    };
    if (typeof token !== 'string') {
      // Sem token válido, a resposta é a mesma de convite inválido.
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    return this.guestService.createVisitRequest(token, visitorName);
  }

  @Get('visits')
  @UseGuards(JwtAuthGuard)
  async listVisits(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ visits: readonly PendingVisitView[] }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const visits = await this.guestService.listPendingVisits(rawToken);
    return { visits };
  }
}
