import { Body, Controller, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { GateService, type GateOpenResult } from './gate.service';

/**
 * Abertura do portão.
 *
 * `POST /gate/open` (autenticado, guard JWT): regista o comando de
 * abertura na auditoria append-only (`gate_access_logs`, estágio
 * `command_dispatch`). Corpo opcional: `{gateDeviceId?, callSessionId?}`.
 * Com `callSessionId`, a origem é `call_session` e a chamada tem de
 * estar atendida por quem pede; sem ela, a origem é `web_admin`.
 *
 * Hoje não há broker MQTT nem hardware ligado: o resultado é sempre
 * `device_offline` — o comando fica registado, mas nenhum portão abre.
 * A resposta diz isso com clareza. Sem token responde 401; papel sem
 * permissão responde 403.
 */
@Controller('gate')
export class GateController {
  constructor(private readonly gateService: GateService) {}

  @Post('open')
  @UseGuards(JwtAuthGuard)
  async openGate(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<GateOpenResult> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.gateService.openGate(rawToken, body);
  }
}
