import {
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Post,
  Req,
} from '@nestjs/common';
import { GuestRateLimiter } from '../guest/guest-rate-limiter';
import { GENERIC_INVITATION_FAILURE_MESSAGE } from '../guest/guest.service';
import { CallsGateway } from './calls.gateway';
import { CallService, type CallCreated } from './call.service';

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
 * Criação de chamadas ao vivo (fluxo guest).
 *
 * `POST /guest/calls` (público): cria uma chamada em `ringing` a partir
 * de um convite válido (`{token, visitorName, residentUserId?}`) e devolve o token
 * efémero de sessão do visitante UMA só vez, com o id e a sala da
 * chamada. O visitante entra a seguir no gateway de sinalização com
 * esse token; os moradores do condomínio recebem o toque na sala do
 * tenant (`incoming-call`). Com `residentUserId`, a chamada é dirigida
 * a esse morador da unidade (só ele a vê e só ele atende); sem ele, a
 * chamada vai para a unidade, como antes. O token puro nunca é armazenado nem
 * devolvido depois — só o hash SHA-256 fica em `call_sessions`.
 *
 * A sinalização (oferta/resposta SDP, ICE, aceitar, recusar, desligar)
 * corre no gateway WebSocket (`/calls`), não aqui. O toque expira ao
 * fim de 60 s sem atendimento (`ringing` -> `missed`).
 */
@Controller('guest')
export class CallsController {
  constructor(
    private readonly callService: CallService,
    private readonly callsGateway: CallsGateway,
    private readonly guestRateLimiter: GuestRateLimiter,
  ) {}

  @Post('calls')
  @HttpCode(201)
  async createCall(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<CallCreated> {
    this.guestRateLimiter.check(clientIp(request));
    const { token, visitorName, residentUserId } = body as {
      token?: unknown;
      visitorName?: unknown;
      residentUserId?: unknown;
    };
    if (typeof token !== 'string') {
      // Sem token válido, a resposta é a mesma de convite inválido.
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const created = await this.callService.createCall(
      token,
      visitorName,
      residentUserId,
    );
    this.callsGateway.notifyIncomingCall(created);
    return created;
  }
}
