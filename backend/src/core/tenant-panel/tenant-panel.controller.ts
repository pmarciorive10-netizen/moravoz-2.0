import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/auth.guard';
import { JwtAuthGuard } from '../auth/auth.guard';
import { TenantPanelService } from './tenant-panel.service';
import type {
  QrCallPointView,
  TenantMemberView,
  TenantOrganizationView,
} from './tenant-panel.types';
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
 */
@Controller('tenant')
@UseGuards(JwtAuthGuard)
export class TenantPanelController {
  constructor(private readonly tenantPanelService: TenantPanelService) {}

  @Get('organization')
  getOrganization(
    req: AuthenticatedRequest,
  ): Promise<TenantOrganizationView> {
    return this.tenantPanelService.getOrganization(req.authToken as string);
  }

  @Get('members')
  listMembers(req: AuthenticatedRequest): Promise<readonly TenantMemberView[]> {
    return this.tenantPanelService.listMembers(req.authToken as string);
  }

  @Get('qr-points')
  listQrCallPoints(
    req: AuthenticatedRequest,
  ): Promise<readonly QrCallPointView[]> {
    return this.tenantPanelService.listQrCallPoints(req.authToken as string);
  }

  @Patch('qr-points/:pointId/default-device')
  setQrCallPointDefaultDevice(
    req: AuthenticatedRequest,
    @Param('pointId') pointId: string,
    @Body() body: unknown,
  ): Promise<QrCallPointView> {
    return this.tenantPanelService.setQrCallPointDefaultDevice(
      req.authToken as string,
      pointId,
      body,
    );
  }

  @Get('qr-invitation')
  getQrInvitation(req: AuthenticatedRequest): Promise<QrInvitationStatus> {
    return this.tenantPanelService.getQrInvitation(req.authToken as string);
  }

  @Post('qr-invitation')
  @HttpCode(HttpStatus.CREATED)
  createQrInvitation(
    req: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<QrInvitation> {
    return this.tenantPanelService.createQrInvitation(
      req.authToken as string,
      body,
    );
  }

  @Post('qr-invitation/image')
  saveQrInvitationImage(
    req: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ saved: true }> {
    return this.tenantPanelService.saveQrInvitationImage(
      req.authToken as string,
      body,
    );
  }
}
