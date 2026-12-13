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
import type { CallHistoryEntry } from './call.service';
import { CallService } from './call.service';
import { CallsGateway } from './calls.gateway';

/** Limite por omissão do histórico de chamadas. */
const DEFAULT_HISTORY_LIMIT = 50;
/** Limite máximo aceite no histórico de chamadas. */
const MAX_HISTORY_LIMIT = 100;

/**
 * Valida o `?limit=` do histórico: inteiro entre 1 e 100; por
 * omissão 50. Qualquer outro valor é 400 (não se devolve a lista
 * inteira por acidente nem se aceita limite negativo).
 */
function parseHistoryLimit(limitRaw: string | undefined): number {
  if (limitRaw === undefined || limitRaw === '') {
    return DEFAULT_HISTORY_LIMIT;
  }
  const parsed = Number(limitRaw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_HISTORY_LIMIT) {
    throw new BadRequestException(
      'O limite do histórico precisa ser um número inteiro entre 1 e 100.',
    );
  }
  return parsed;
}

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
 *
 * `GET /mobile/calls/history` (autenticado, guard JWT): histórico de
 * chamadas terminadas do morador — só as dirigidas a ele ou
 * atendidas por ele, mais recentes primeiro (`?limit=`, por omissão
 * 50, máx. 100). Cada entrada traz o visitante, a unidade, a
 * data/hora do início do toque, a duração da conversa em segundos
 * (`null` quando nunca foi atendida) e o resultado (`answered` |
 * `missed` | `canceled`). Chamadas ainda a tocar não aparecem; as
 * chamadas de outros moradores nunca aparecem.
 */
@Controller('mobile/calls')
export class MobileCallsController {
  constructor(
    private readonly callService: CallService,
    private readonly callsGateway: CallsGateway,
  ) {}

  @Get('history')
  @UseGuards(JwtAuthGuard)
  async listHistory(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limitRaw?: string,
  ): Promise<{ calls: CallHistoryEntry[] }> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    const limit = parseHistoryLimit(limitRaw);
    const calls = await this.callService.listCallHistory(rawToken, limit);
    return { calls };
  }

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
    const outcome = await this.callsGateway.declineCallAsResident(
      rawToken,
      callId,
    );
    // `declined: true` também quando a chamada continua a tocar nos
    // outros moradores da unidade (passo 5): a recusa deste morador
    // foi registada. `false` só quando já tinha resolvido.
    return { declined: outcome.ended !== null || outcome.stillRinging };
  }
}
