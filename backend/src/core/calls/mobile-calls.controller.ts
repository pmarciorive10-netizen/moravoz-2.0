import {
  BadRequestException,
  Controller,
  HttpCode,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { CallsGateway } from './calls.gateway';

/**
 * Recusa de chamada pelo morador sem socket (fluxo push-notifications).
 *
 * `POST /mobile/calls/:callId/decline` (autenticado, guard JWT):
 * recusa a chamada a tocar a partir do botão "Recusar" da
 * notificação, com o app fechado ou em segundo plano — o app não
 * precisa de abrir nem de ligar o socket: o controlador usa o mesmo
 * caminho do `call-decline` do gateway (encerra no banco, avisa o
 * visitante com `call-ended` e os moradores com
 * `incoming-call-resolved`). Responde 200 `{declined: true}`; quando
 * a chamada já estava num estado terminal responde 200
 * `{declined: false}` (idempotente — o botão pode ser tocado depois
 * do tempo de toque, por exemplo); 400 com `callId` inválido; 401
 * sem sessão válida; 404 quando a chamada não existe no condomínio
 * do morador. O JWT guardado no aparelho expira ao fim de 15 min —
 * nesse caso a recusa responde 401 e a chamada expira sozinha ao fim
 * dos 60 s de toque (`missed`).
 */
@Controller('mobile/calls')
export class MobileCallsController {
  constructor(private readonly callsGateway: CallsGateway) {}

  @Post(':callId/decline')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async decline(
    @Req() request: AuthenticatedRequest,
    @Param('callId') callId: string,
  ): Promise<{ declined: boolean }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    if (
      typeof callId !== 'string' ||
      !callId ||
      callId.length > 128
    ) {
      throw new BadRequestException('Chamada inválida.');
    }
    const ended = await this.callsGateway.declineCallAsResident(
      rawToken,
      callId,
    );
    return { declined: ended !== null };
  }
}
