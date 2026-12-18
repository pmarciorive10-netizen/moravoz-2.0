import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { FacialService } from './facial.service';
import type {
  FacialEnrollmentView,
  FacialTerminalOpenResult,
  FacialTerminalSyncView,
} from './facial.types';

/**
 * MoraVoz Facial — sessão de tenant no próprio imóvel e sessão do
 * proprietário em qualquer imóvel pelo perfil dele.
 *
 * - `POST /facial/enrollments` (201): cadastra/recadastra o rosto
 *   de uma pessoa do imóvel (a própria ou gestão), com
 *   consentimento explícito. Resposta sem template.
 * - `GET /facial/enrollments`: estado dos cadastros (gestão vê
 *   todos do imóvel; os outros só o próprio). Sem template.
 * - `DELETE /facial/enrollments/:id`: revoga e apaga o template.
 * - `/facial/organizations/:organizationId/enrollments` (POST/GET/DELETE):
 *   os mesmos cadastros pela vista do proprietário, por imóvel.
 * - `GET /facial/terminal/sync`: pacote do terminal da entrada
 *   (cadastros ativos/válidos, templates decifrados só aqui).
 * - `POST /facial/terminal/events`: regista recognized/denied,
 *   sem imagem.
 * - `POST /facial/terminal/open`: reconhecimento confirmado abre
 *   o portão pelo módulo do imóvel; sem módulo, 409 honesto.
 */
@Controller('facial')
@UseGuards(JwtAuthGuard)
export class FacialController {
  constructor(private readonly facialService: FacialService) {}

  @Post('enrollments')
  @HttpCode(201)
  async createEnrollment(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<FacialEnrollmentView> {
    return this.facialService.createEnrollment(requireToken(request), body);
  }

  @Get('enrollments')
  async listEnrollments(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ enrollments: readonly FacialEnrollmentView[] }> {
    const enrollments = await this.facialService.listEnrollments(
      requireToken(request),
    );
    return { enrollments };
  }

  @Delete('enrollments/:id')
  async revokeEnrollment(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ revoked: true }> {
    return this.facialService.revokeEnrollment(requireToken(request), id);
  }

  @Post('organizations/:organizationId/enrollments')
  @HttpCode(201)
  async createOwnerEnrollment(
    @Req() request: AuthenticatedRequest,
    @Param('organizationId') organizationId: string,
    @Body() body: unknown,
  ): Promise<FacialEnrollmentView> {
    return this.facialService.createOwnerEnrollment(
      requireToken(request),
      organizationId,
      body,
    );
  }

  @Get('organizations/:organizationId/enrollments')
  async listOwnerEnrollments(
    @Req() request: AuthenticatedRequest,
    @Param('organizationId') organizationId: string,
  ): Promise<{ enrollments: readonly FacialEnrollmentView[] }> {
    const enrollments = await this.facialService.listOwnerEnrollments(
      requireToken(request),
      organizationId,
    );
    return { enrollments };
  }

  @Delete('organizations/:organizationId/enrollments/:id')
  async revokeOwnerEnrollment(
    @Req() request: AuthenticatedRequest,
    @Param('organizationId') organizationId: string,
    @Param('id') id: string,
  ): Promise<{ revoked: true }> {
    return this.facialService.revokeOwnerEnrollment(
      requireToken(request),
      organizationId,
      id,
    );
  }

  // Templates decifrados e estado de revogação: nunca cachear — um
  // pacote velho faria o terminal recusar quem acabou de recadastrar
  // (ou aceitar quem foi revogado).
  @Get('terminal/sync')
  @Header('Cache-Control', 'no-store')
  async terminalSync(
    @Req() request: AuthenticatedRequest,
  ): Promise<FacialTerminalSyncView> {
    return this.facialService.terminalSync(requireToken(request));
  }

  @Post('terminal/events')
  @HttpCode(201)
  async recordTerminalEvent(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<{ recorded: true }> {
    return this.facialService.recordTerminalEvent(requireToken(request), body);
  }

  @Post('terminal/open')
  @HttpCode(200)
  async terminalOpen(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<FacialTerminalOpenResult> {
    return this.facialService.terminalOpen(requireToken(request), body);
  }
}

function requireToken(request: AuthenticatedRequest): string {
  const rawToken = request.authToken;
  if (!rawToken) {
    throw new UnauthorizedException('Token de autenticação ausente.');
  }
  return rawToken;
}
