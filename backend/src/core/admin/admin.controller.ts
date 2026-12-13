import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { InvitationService } from '../invitations/invitation.service';
import type {
  InvitationCreatedView,
  InvitationView,
  UnitView,
} from '../invitations/invitation.types';
import { AdminService } from './admin.service';
import { TechnicianService } from './technician.service';
import type { RecentCallEntry } from '../calls/call.service';
import type { GateTestResult } from '../gate/gate.service';
import type {
  TechnicianAssignmentResult,
  TechnicianUnassignResult,
  TechnicianView,
} from './technician.types';
import type {
  AdminAuditLogEntry,
  AdminSummary,
  GateDeviceView,
  OrganizationMemberView,
  OrganizationView,
  QrInvitation,
  RemoveOrganizationMemberResult,
  QrInvitationStatus,
  SeasonalInvitation,
  SkippedRegistrationInvitation,
} from './admin.types';

/**
 * Painel do proprietário (`/admin/*`).
 *
 * Todas as rotas exigem o guard JWT e só aceitam a sessão do dono
 * (`role: 'global_admin'`) — o `AdminService` volta a validar a conta
 * no banco (`active` + `is_global_admin`) antes de cada operação.
 * Sem token responde 401; token de tenant (síndico, porteiro,
 * morador…) responde 401; corpo inválido responde 400; imóvel ou
 * módulo inexistente responde 404; conflito de identificador único
 * responde 409.
 *
 * - `GET /admin/organizations?type=condominium|residence|seasonal_house`
 * - `POST /admin/organizations` (201)
 * - `GET /admin/organizations/:id`
 * - `PATCH /admin/organizations/:id`
 * - `DELETE /admin/organizations/:id` — arquiva (não apaga; ver 0010)
 * - `POST /admin/organizations/:id/restore` — restaura um imóvel
 *   arquivado (`archived` → `active`, com auditoria); imóvel não
 *   arquivado responde 409, inexistente/malformado 404. Só o
 *   estado do imóvel muda: vínculos, módulos, QR e convites ficam
 *   exatamente como estavam
 * - `POST /admin/organizations/:id/seasonal-invitation` (201) — cria
 *   ou renova o convite fixo da unidade única de uma casa de
 *   temporada; devolve o token em claro uma vez
 * - `GET /admin/organizations/:id/devices`
 * - `POST /admin/organizations/:id/devices` (201)
 * - `PATCH /admin/organizations/:id/devices/:deviceId`
 * - `DELETE /admin/organizations/:id/devices/:deviceId` — revoga
 * - `POST /admin/organizations/:id/invitations` (201) — convida
 *   morador/síndico/org_admin do condomínio (cria o utilizador
 *   `invited` + o convite de 7 dias; devolve a URL de primeiro
 *   acesso uma só vez, com `emailSent`)
 * - `GET /admin/organizations/:id/invitations` — lista os convites
 *   do condomínio (nunca devolve a URL nem o token)
 * - `DELETE /admin/organizations/:id/invitations/:invitationId` —
 *   revoga o convite (idempotente)
 * - `POST /admin/organizations/:id/invitations/:invitationId/resend`
 *   — reenvia um convite pendente ou expirado (token roda, validade
 *   volta a 7 dias, email outra vez; resposta igual à da criação).
 *   Aceite/revogado 409; inexistente/de outro imóvel/malformado
 *   404; mais de 3 reenvios em 15 min 429. Na listagem, pendente
 *   fora da validade aparece como `expired`
 * - `POST /admin/organizations/:id/units` (201) — regista uma
 *   unidade do imóvel (`{code, block_label?, floor_label?,
 *   unit_type?}`); duplicado (bloco, código) responde 409
 * - `POST /admin/organizations/:id/qr-invitation` (201) — emite ou
 *   regenera o convite QR fixo do imóvel (`{unitId?}`; condomínio
 *   sem unidade = QR da portaria; residência sem unidade = a sua
 *   unidade única; casa de temporada responde 400 — usa o convite
 *   fixo próprio); devolve o token em claro uma vez
 * - `GET /admin/organizations/:id/qr-invitation` — estado do convite
 *   QR fixo (`{exists, expiresAt, qrImageDataUrl}`); nunca devolve o token
 * - `POST /admin/organizations/:id/qr-invitation/image` — guarda a imagem
 *   do QR fixo atual (`{qrImageDataUrl}`: PNG em data URL gerado no
 *   navegador); sem convite fixo aprovado responde 404
 * - `GET /admin/organizations/:id/units` — lista as unidades ATIVAS
 *   do condomínio (`{units: [{id, code, block}]}`, ordenadas por
 *   bloco e código) para o seletor de convites; organização
 *   inexistente/inativa responde 404
 * - `GET /admin/audit-log?category=add|edit|remove&limit=50`
 * - `GET /admin/summary`
 * - `GET /admin/technicians` — técnicos com os imóveis atribuídos
 *   (passo 4; só o dono regista/atribui técnicos)
 * - `POST /admin/technicians` (201) — regista um técnico
 *   (`{email, fullName?, organizationIds}`); conta existente ganha
 *   os vínculos ativos sem convite, email novo recebe UM convite
 *   de primeiro acesso
 * - `POST /admin/technicians/:userId/assignments` — atribui mais
 *   imóveis a um técnico (`{organizationIds}`)
 * - `DELETE /admin/technicians/:userId/assignments/:organizationId`
 *   — desatribui um imóvel (vínculo `revoked`, nunca apagado)
 * - `GET /admin/organizations/:id/members` — vínculos não revogados
 *   do imóvel (detalhe do dono)
 * - `DELETE /admin/organizations/:id/members/:membershipId` —
 *   remove um membro de qualquer papel (vínculo `revoked`, acesso
 *   cortado de imediato, histórico preservado, com auditoria;
 *   nunca o último `org_admin` ativo — 409)
 * - `GET /admin/organizations/:id/calls` — chamadas recentes do
 *   imóvel (terminadas, mais recentes primeiro), com quem atendeu
 *   e a foto do visitante quando existe
 */
@Controller('admin')
@UseGuards(JwtAuthGuard)
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly invitationService: InvitationService,
    private readonly technicianService: TechnicianService,
  ) {}

  @Get('organizations')
  async listOrganizations(
    @Req() request: AuthenticatedRequest,
    @Query('type') type?: string,
    @Query('includeArchived') includeArchived?: string,
  ): Promise<{ organizations: readonly OrganizationView[] }> {
    const organizations = await this.adminService.listOrganizations(
      requireToken(request),
      type,
      includeArchived === 'true',
    );
    return { organizations };
  }

  @Post('organizations')
  @HttpCode(201)
  async createOrganization(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<
    OrganizationView & {
      seasonalInvitation: SeasonalInvitation | null;
      invitationsCreated: readonly InvitationCreatedView[];
      invitationsSkipped: readonly SkippedRegistrationInvitation[];
    }
  > {
    return this.adminService.createOrganization(requireToken(request), body);
  }

  @Post('organizations/:id/seasonal-invitation')
  @HttpCode(201)
  async createSeasonalInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<SeasonalInvitation> {
    return this.adminService.createSeasonalInvitation(
      requireToken(request),
      id,
    );
  }

  @Post('organizations/:id/invitations')
  @HttpCode(201)
  async createInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<InvitationCreatedView> {
    return this.invitationService.createInvitationForOwner(
      requireToken(request),
      id,
      body,
    );
  }

  @Get('organizations/:id/invitations')
  async listInvitations(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ invitations: readonly InvitationView[] }> {
    const invitations =
      await this.invitationService.listInvitationsForOwner(
        requireToken(request),
        id,
      );
    return { invitations };
  }

  @Post('organizations/:id/invitations/:invitationId/resend')
  @HttpCode(200)
  async resendInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('invitationId') invitationId: string,
  ): Promise<InvitationCreatedView> {
    return this.invitationService.resendInvitationForOwner(
      requireToken(request),
      id,
      invitationId,
    );
  }

  @Delete('organizations/:id/invitations/:invitationId')
  async revokeInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('invitationId') invitationId: string,
  ): Promise<{ revoked: true }> {
    return this.invitationService.revokeInvitationForOwner(
      requireToken(request),
      id,
      invitationId,
    );
  }

  @Post('organizations/:id/units')
  @HttpCode(201)
  async createUnit(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<UnitView> {
    return this.adminService.createUnit(requireToken(request), id, body);
  }

  @Post('organizations/:id/qr-invitation')
  @HttpCode(201)
  async createQrInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<QrInvitation> {
    return this.adminService.createQrInvitation(
      requireToken(request),
      id,
      body,
    );
  }

  @Get('organizations/:id/qr-invitation')
  async getQrInvitation(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<QrInvitationStatus> {
    return this.adminService.getQrInvitation(requireToken(request), id);
  }

  @Post('organizations/:id/qr-invitation/image')
  @HttpCode(200)
  async saveQrInvitationImage(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ saved: boolean }> {
    return this.adminService.saveQrInvitationImage(
      requireToken(request),
      id,
      body,
    );
  }

  @Get('organizations/:id/units')
  async listUnits(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ units: readonly UnitView[] }> {
    const units = await this.invitationService.listUnitsForOwner(
      requireToken(request),
      id,
    );
    return { units };
  }

  @Get('organizations/:id')
  async getOrganization(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<OrganizationView> {
    return this.adminService.getOrganization(requireToken(request), id);
  }

  @Patch('organizations/:id')
  async updateOrganization(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<
    OrganizationView & {
      invitationsCreated: readonly InvitationCreatedView[];
      invitationsSkipped: readonly SkippedRegistrationInvitation[];
    }
  > {
    return this.adminService.updateOrganization(
      requireToken(request),
      id,
      body,
    );
  }

  @Delete('organizations/:id')
  async removeOrganization(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<OrganizationView> {
    return this.adminService.removeOrganization(requireToken(request), id);
  }

  @Post('organizations/:id/restore')
  @HttpCode(200)
  async restoreOrganization(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<OrganizationView> {
    return this.adminService.restoreOrganization(requireToken(request), id);
  }

  @Get('organizations/:id/members')
  async listOrganizationMembers(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ members: readonly OrganizationMemberView[] }> {
    const members = await this.adminService.listOrganizationMembers(
      requireToken(request),
      id,
    );
    return { members };
  }

  @Get('organizations/:id/calls')
  async listOrganizationRecentCalls(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ): Promise<{ calls: readonly RecentCallEntry[] }> {
    const calls = await this.adminService.listOrganizationRecentCalls(
      requireToken(request),
      id,
      limit,
    );
    return { calls };
  }

  @Delete('organizations/:id/members/:membershipId')
  async removeOrganizationMember(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('membershipId') membershipId: string,
  ): Promise<RemoveOrganizationMemberResult> {
    return this.adminService.removeOrganizationMember(
      requireToken(request),
      id,
      membershipId,
    );
  }

  @Get('organizations/:id/devices')
  async listGateDevices(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ devices: readonly GateDeviceView[] }> {
    const devices = await this.adminService.listGateDevices(
      requireToken(request),
      id,
    );
    return { devices };
  }

  @Post('organizations/:id/devices')
  @HttpCode(201)
  async createGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<GateDeviceView> {
    return this.adminService.createGateDevice(requireToken(request), id, body);
  }

  @Patch('organizations/:id/devices/:deviceId')
  async updateGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Body() body: unknown,
  ): Promise<GateDeviceView> {
    return this.adminService.updateGateDevice(
      requireToken(request),
      id,
      deviceId,
      body,
    );
  }

  /**
   * Teste de portão do dono: pulsa o módulo indicado (confirmação
   * na UI). Origem `system_test` na auditoria de comandos +
   * «Teste de portão» no Relatório; cooldown por módulo (429).
   */
  @Post('organizations/:id/devices/:deviceId/test')
  async testGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
  ): Promise<GateTestResult> {
    return this.adminService.testGateDevice(
      requireToken(request),
      id,
      deviceId,
    );
  }

  @Delete('organizations/:id/devices/:deviceId')
  async removeGateDevice(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
  ): Promise<GateDeviceView> {
    return this.adminService.removeGateDevice(
      requireToken(request),
      id,
      deviceId,
    );
  }

  @Get('audit-log')
  async listAuditLog(
    @Req() request: AuthenticatedRequest,
    @Query('category') category?: string,
    @Query('limit') limit?: string,
  ): Promise<{ events: readonly AdminAuditLogEntry[] }> {
    const events = await this.adminService.listAuditLog(
      requireToken(request),
      category,
      limit,
    );
    return { events };
  }

  @Get('summary')
  async getSummary(
    @Req() request: AuthenticatedRequest,
  ): Promise<AdminSummary> {
    return this.adminService.getSummary(requireToken(request));
  }

  @Get('technicians')
  async listTechnicians(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ technicians: readonly TechnicianView[] }> {
    const technicians = await this.technicianService.listTechnicians(
      requireToken(request),
    );
    return { technicians };
  }

  @Post('technicians')
  @HttpCode(201)
  async registerTechnician(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<TechnicianAssignmentResult> {
    return this.technicianService.registerTechnician(
      requireToken(request),
      body,
    );
  }

  @Post('technicians/:userId/assignments')
  @HttpCode(200)
  async assignTechnicianProperties(
    @Req() request: AuthenticatedRequest,
    @Param('userId') userId: string,
    @Body() body: unknown,
  ): Promise<TechnicianAssignmentResult> {
    return this.technicianService.assignProperties(
      requireToken(request),
      userId,
      body,
    );
  }

  @Delete('technicians/:userId/assignments/:organizationId')
  async unassignTechnicianProperty(
    @Req() request: AuthenticatedRequest,
    @Param('userId') userId: string,
    @Param('organizationId') organizationId: string,
  ): Promise<TechnicianUnassignResult> {
    return this.technicianService.unassignProperty(
      requireToken(request),
      userId,
      organizationId,
    );
  }
}

function requireToken(request: AuthenticatedRequest): string {
  const rawToken = request.authToken;
  if (!rawToken) {
    throw new UnauthorizedException('Token de autenticação ausente.');
  }
  return rawToken;
}
