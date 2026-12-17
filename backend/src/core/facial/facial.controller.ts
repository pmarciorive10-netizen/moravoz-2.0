import {
  Body,
  Controller,
  Delete,
  Get,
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
 * MoraVoz Facial — só sessão de tenant (o token do proprietário
 * responde 401 nestas rotas, como nas outras rotas de imóvel).
 *
 * - `POST /facial/enrollments` (201): cadastra/recadastra o rosto
 *   de uma pessoa do imóvel (a própria ou gestão), com
 *   consentimento explícito. Resposta sem template.
 * - `GET /facial/enrollments`: estado dos cadastros (gestão vê
 *   todos do imóvel; os outros só o próprio). Sem template.
 * - `DELETE /facial/enrollments/:id`: revoga e apaga o template.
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

  @Get('terminal/sync')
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
