import {
  Body,
  Controller,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { GuestRateLimiter } from '../guest/guest-rate-limiter';
import { GENERIC_INVITATION_FAILURE_MESSAGE } from '../guest/guest.service';
import { CallsGateway } from './calls.gateway';
import {
  CallService,
  type CallCreated,
  type VisitorPhotoSaved,
} from './call.service';
import { PushService } from '../push/push.service';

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
 * de um convite válido (`{token, visitorName, residentUserId?, unitId?}`) e devolve o token
 * efémero de sessão do visitante UMA só vez, com o id e a sala da
 * chamada. O visitante entra a seguir no gateway de sinalização com
 * esse token; os moradores do condomínio recebem o toque na sala do
 * tenant (`incoming-call`). Com `residentUserId`, a chamada é dirigida
 * a esse morador da unidade (só ele a vê e só ele atende); sem ele, a
 * chamada vai para a unidade, como antes. Com `unitId`, resolve-se a
 * unidade do convite da portaria (obrigatória aí); num convite de
 * unidade, `unitId` divergente responde 400. O token puro nunca é armazenado nem
 * devolvido depois — só o hash SHA-256 fica em `call_sessions`.
 *
 * A sinalização (oferta/resposta SDP, ICE, aceitar, recusar, desligar)
 * corre no gateway WebSocket (`/calls`), não aqui. O toque expira ao
 * fim de 60 s sem atendimento (`ringing` -> `missed`).
 *
 * A seguir ao toque por Socket.IO, o controlador dispara também o push
 * FCM ao morador-alvo (`PushService.sendIncomingCall`, sem esperar pela
 * resposta): é o push que acorda o app fechado ou em segundo plano. O
 * envio é fail-safe — sem FCM configurado, a chamada continua só por
 * Socket.IO e este pedido nunca falha por causa do push.
 *
 * `POST /guest/calls/:callId/photo` (público, com o token efémero da
 * sessão da chamada no corpo): guarda a foto do visitante capturada
 * pela página guest quando a chamada é atendida, ligada ao registo
 * da chamada (migration 0023). Só a primeira foto fica; chamada
 * nunca atendida não guarda foto; token/chamada que não batem
 * respondem 404 genérico. A foto só aparece depois no histórico de
 * quem pertence ao imóvel — nunca num URL público.
 */
@Controller('guest')
export class CallsController {
  constructor(
    private readonly callService: CallService,
    private readonly callsGateway: CallsGateway,
    private readonly guestRateLimiter: GuestRateLimiter,
    private readonly pushService: PushService,
  ) {}

  @Post('calls')
  @HttpCode(201)
  async createCall(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<Omit<CallCreated, 'candidateUserIds'>> {
    this.guestRateLimiter.check(clientIp(request));
    const { token, visitorName, residentUserId, unitId } = body as {
      token?: unknown;
      visitorName?: unknown;
      residentUserId?: unknown;
      unitId?: unknown;
    };
    if (typeof token !== 'string') {
      // Sem token válido, a resposta é a mesma de convite inválido.
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    const created = await this.callService.createCall(
      token,
      visitorName,
      residentUserId,
      unitId,
    );
    this.callsGateway.notifyIncomingCall(created);
    // Push FCM a quem recebe o toque (acorda o app fechado/em
    // segundo plano). Sem esperar: o envio nunca atrasa nem falha
    // esta resposta.
    void this.pushService.sendIncomingCall(created);
    // Os ids de quem está a tocar são internos: nunca vão para o
    // visitante.
    const { candidateUserIds: _candidateUserIds, ...publicCall } = created;
    return publicCall;
  }

  @Post('calls/:callId/photo')
  @HttpCode(200)
  async saveVisitorPhoto(
    @Req() request: GuestRequestLike,
    @Param('callId') callId: string,
    @Body() body: unknown,
  ): Promise<VisitorPhotoSaved> {
    this.guestRateLimiter.check(clientIp(request));
    const { guestSessionToken, photoDataUrl } = body as {
      guestSessionToken?: unknown;
      photoDataUrl?: unknown;
    };
    return this.callService.saveVisitorPhoto(
      guestSessionToken,
      callId,
      photoDataUrl,
    );
  }
}
