import { Body, Controller, Get, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { GateService, type GateDeviceView, type GateOpenResult } from './gate.service';

/**
 * Abertura do portão.
 *
 * `POST /gate/open` (autenticado, guard JWT): regista o comando de
 * abertura na auditoria append-only (`gate_access_logs`, estágio
 * `command_dispatch`). Corpo opcional: `{gateDeviceId?, callSessionId?}`.
 * Com `callSessionId`, a origem é `call_session` e a chamada tem de
 * estar atendida por quem pede; sem ela, a origem é `web_admin`/
 * `resident_app`. `gateDeviceId` é a escolha do seletor multi-portão:
 * tem de ser um módulo ativo do condomínio da sessão (outro imóvel
 * ou id malformado: 404; não ativo: 409) e ganha do predefinido do
 * ponto QR. Sem ele, usa-se o predefinido da chamada ou o módulo
 * mais antigo, como sempre.
 *
 * Com broker MQTT configurado, o comando é publicado no tópico do
 * módulo e o resultado é `dispatched`; sem broker (ou com falha de
 * publicação), o resultado honesto é `device_offline` — o comando
 * fica registado, mas nenhum portão abre. A resposta diz isso com
 * clareza. Sem token responde 401; papel sem permissão responde 403.
 *
 * `GET /gate/devices` (autenticado, guard JWT): lista os módulos do
 * portão do condomínio com o estado online de cada um — só leitura,
 * qualquer membro autenticado pode ver.
 */
@Controller('gate')
export class GateController {
  constructor(private readonly gateService: GateService) {}

  @Get('devices')
  @UseGuards(JwtAuthGuard)
  async listDevices(@Req() request: AuthenticatedRequest): Promise<GateDeviceView[]> {
    const rawToken = request.authToken;
    if (!rawToken) {
      throw new UnauthorizedException('Token de autenticação ausente.');
    }
    return this.gateService.listDevices(rawToken);
  }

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
