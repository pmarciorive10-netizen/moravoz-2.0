import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Query,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/auth.guard';
import { JwtAuthGuard } from '../auth/auth.guard';
import { TenantPanelService } from './tenant-panel.service';
import type { TenantAuditLogEntry } from '../audit/audit-log';
import type { RecentCallEntry } from '../calls/call.service';
import type {
  QrCallPointView,
  RemoveMemberResult,
  TenantGateDeviceView,
  TenantMemberView,
  TenantOrganizationView,
} from './tenant-panel.types';
import type { GateTestResult } from '../gate/gate.service';
import type {
  QrInvitation,
  QrInvitationStatus,
} from '../admin/admin.types';

/**
 * Painel de gestão por imóvel do administrador do imóvel (passo 3).
 *
 * `JwtAuthGuard` é só a primeira camada (assinatura do token):
 * cada método passa pelo `TenantPanelService`, que valida a
 * sessão de administrador do imóvel
 * (`withTenantAdminSession`) e tira o tenant da sessão — nenhum
 * endpoint recebe o imóvel na URL, no corpo nem na query.
 *
 * O dono continua pelo caminho do dono (`/admin/*`): um token de
 * `global_admin` aqui responde 401, como em
 * `withNeonValidatedSession`.
 *
 * Nota: o pedido chega pelo `@Req()` — sem o decorador, o Nest
 * passa `undefined` e `request.authToken` rebenta com TypeError
 * (500) em todos os endpoints.
 */
@Controller('tenant')
@UseGuards(JwtAuthGuard)
export class TenantPanelController {
  constructor(private readonly tenantPanelService: TenantPanelService) {}

  @Get('organization')
  getOrganization(
    @Req() request: AuthenticatedRequest,
  ): Promise<TenantOrganizationView> {
    return this.tenantPanelService.getOrganization(
      request.authToken as string,
    );
  }

  /**
   * Edita nome, endereço (estruturado) e foto da entrada do imóvel
   * da sessão. Qualquer outro campo (tipo, plano, estado…)
   * responde 400 — o resto continua a ser do dono.
   */
  @Patch('organization')
  updateOrganization(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<TenantOrganizationView> {
    return this.tenantPanelService.updateOrganization(
      request.authToken as string,
      body,
    );
  }

  @Get('members')
  listMembers(
    @Req() request: AuthenticatedRequest,
  ): Promise<readonly TenantMemberView[]> {
    return this.tenantPanelService.listMembers(request.authToken as string);
  }

  /**
   * Remove um morador (vínculo -> `revoked`, acesso cortado de
   * imediato, histórico preservado). Só papéis de morador; gestão
   * e técnico só o dono remove. Idempotente.
   */
  @Delete('members/:membershipId')
  removeMember(
    @Req() request: AuthenticatedRequest,
    @Param('membershipId') membershipId: string,
  ): Promise<RemoveMemberResult> {
    return this.tenantPanelService.removeMember(
      request.authToken as string,
      membershipId,
    );
  }

  /**
   * Atividade recente do imóvel (auditoria das ações de gestão
   * deste tenant — migration 0021). Isolada pelo RLS ao imóvel
   * da sessão.
   */
  @Get('audit-log')
  listAuditLog(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limit?: string,
  ): Promise<readonly TenantAuditLogEntry[]> {
    return this.tenantPanelService.listAuditLog(
      request.authToken as string,
      limit,
    );
  }

  /**
   * Chamadas recentes do imóvel da sessão, com a foto do visitante
   * quando existe. Isoladas pelo tenant da sessão — outro imóvel
   * nunca aparece aqui.
   */
  @Get('calls')
  listRecentCalls(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limit?: string,
  ): Promise<readonly RecentCallEntry[]> {
    return this.tenantPanelService.listRecentCalls(
      request.authToken as string,
      limit,
    );
  }

  @Get('qr-points')
  listQrCallPoints(
    @Req() request: AuthenticatedRequest,
  ): Promise<readonly QrCallPointView[]> {
    return this.tenantPanelService.listQrCallPoints(
      request.authToken as string,
    );
  }

  /**
   * Regista um módulo do portão no imóvel da sessão (técnico/
   * instalador no local; a mesma validação do caminho do dono).
   * Nasce em `provisioning`; ativar/desativar/remover continua a
   * ser só do dono. Credenciais nunca vão no corpo.
   */
  @Post('gate-devices')
  @HttpCode(HttpStatus.CREATED)
  createGateDevice(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<TenantGateDeviceView> {
    return this.tenantPanelService.createGateDevice(
      request.authToken as string,
      body,
    );
  }

  /**
   * Edita um módulo do imóvel da sessão (nome, canal,
   * acionamento, pulso, Wi-Fi). Identidade do hardware e estado
   * não se editam aqui (400); outro imóvel responde 404.
   */
  @Patch('gate-devices/:deviceId')
  updateGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('deviceId') deviceId: string,
    @Body() body: unknown,
  ): Promise<TenantGateDeviceView> {
    return this.tenantPanelService.updateGateDevice(
      request.authToken as string,
      deviceId,
      body,
    );
  }

  /**
   * Teste de portão: pulsa o módulo indicado (confirmação na UI).
   * Só quem gere módulos; origem `system_test` + auditoria de
   * gestão; cooldown por módulo (429).
   */
  @Post('gate-devices/:deviceId/test')
  testGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('deviceId') deviceId: string,
  ): Promise<GateTestResult> {
    return this.tenantPanelService.testGateDevice(
      request.authToken as string,
      deviceId,
    );
  }

  @Patch('qr-points/:pointId/default-device')
  setQrCallPointDefaultDevice(
    @Req() request: AuthenticatedRequest,
    @Param('pointId') pointId: string,
    @Body() body: unknown,
  ): Promise<QrCallPointView> {
    return this.tenantPanelService.setQrCallPointDefaultDevice(
      request.authToken as string,
      pointId,
      body,
    );
  }

  @Get('qr-invitation')
  getQrInvitation(
    @Req() request: AuthenticatedRequest,
  ): Promise<QrInvitationStatus> {
    return this.tenantPanelService.getQrInvitation(
      request.authToken as string,
    );
  }

  @Post('qr-invitation')
  @HttpCode(HttpStatus.CREATED)
  createQrInvitation(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<QrInvitation> {
    return this.tenantPanelService.createQrInvitation(
      request.authToken as string,
      body,
    );
  }

  @Post('qr-invitation/image')
  saveQrInvitationImage(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ saved: true }> {
    return this.tenantPanelService.saveQrInvitationImage(
      request.authToken as string,
      body,
    );
  }
}
