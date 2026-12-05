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
import { InvitationService } from './invitation.service';
import type {
  InvitationCreatedView,
  InvitationView,
  UnitView,
} from './invitation.types';

interface GuestRequestLike {
  readonly ip?: string;
  readonly socket?: { remoteAddress?: string };
  readonly headers?: Record<string, string | string[] | undefined>;
}

/**
 * IP do cliente (mesma regra do `GuestController`): o primeiro
 * `X-Forwarded-For` quando há proxy, senão o IP da ligação.
 */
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
 * Convites de moradores e recuperação de senha.
 *
 * `POST /mobile/invitations` e `GET /mobile/invitations` e
 * `DELETE /mobile/invitations/:id` (sessão de tenant, papéis
 * `org_admin` e `syndic` — o morador NÃO convida moradores, o
 * porteiro também não): gerir os convites do próprio condomínio no
 * app. Só se convidam `resident`, `resident_owner` e `dependent`.
 * A URL completa de primeiro acesso só é devolvida na criação (201,
 * com `emailSent`); a listagem nunca a devolve. A revogação é
 * idempotente (200 `{revoked: true}` mesmo que o convite já esteja
 * revogado).
 *
 * `GET /mobile/units` (mesmos papéis): unidades ATIVAS do próprio
 * condomínio (`{units: [{id, code, block}]}`, ordenadas por bloco e
 * código) para o seletor de convites — o tenant vem da sessão, por
 * isso outro condomínio nunca aparece aqui.
 *
 * `POST /auth/accept-invite` (público, rate-limited 5/15 min por IP):
 * `{token, password}` — define a senha, ativa a conta e o vínculo,
 * marca o convite como aceite. Devolve 200 `{accepted: true,
 * email}` SEM auto-login: o utilizador faz login normal a seguir.
 * Token inválido, expirado ou revogado responde sempre o mesmo 401
 * genérico.
 *
 * `POST /auth/forgot-password` (público, rate-limited 5/15 min por
 * IP): `{email}` — responde SEMPRE 200 `{requested: true}`, exista
 * o email ou não. Só cria o token (1 hora) quando o utilizador
 * existe e está ativo.
 *
 * `POST /auth/reset-password` (público, rate-limited 5/15 min por
 * IP): `{token, password}` — define a nova senha, marca o token como
 * usado e revoga TODAS as sessões de refresh do utilizador. Token
 * inválido, expirado ou já usado responde sempre o mesmo 401
 * genérico.
 *
 * Sem token, as rotas guardadas respondem 401; token do dono numa
 * rota de tenant (ou vice-versa) responde 401. Os convites do dono
 * vivem no `AdminController` (`/admin/organizations/:id/invitations`).
 */
@Controller()
export class InvitationController {
  constructor(private readonly invitationService: InvitationService) {}

  @Post('auth/accept-invite')
  @HttpCode(200)
  async acceptInvite(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<{ accepted: true; email: string }> {
    return this.invitationService.acceptInvite(body, clientIp(request));
  }

  @Post('auth/forgot-password')
  @HttpCode(200)
  async forgotPassword(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<{ requested: true }> {
    return this.invitationService.forgotPassword(body, clientIp(request));
  }

  @Post('auth/reset-password')
  @HttpCode(200)
  async resetPassword(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<{ reset: true }> {
    return this.invitationService.resetPassword(body, clientIp(request));
  }

  @Get('mobile/invitations')
  @UseGuards(JwtAuthGuard)
  async listInvitationsForMobile(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ invitations: readonly InvitationView[] }> {
    const invitations =
      await this.invitationService.listInvitationsForTenant(
        requireToken(request),
      );
    return { invitations };
  }

  @Get('mobile/units')
  @UseGuards(JwtAuthGuard)
  async listUnitsForMobile(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ units: readonly UnitView[] }> {
    const units = await this.invitationService.listUnitsForTenant(
      requireToken(request),
    );
    return { units };
  }

  @Post('mobile/invitations')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  async createInvitationForMobile(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<InvitationCreatedView> {
    return this.invitationService.createInvitationForTenant(
      requireToken(request),
      body,
    );
  }

  @Delete('mobile/invitations/:id')
  @UseGuards(JwtAuthGuard)
  async revokeInvitationForMobile(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ revoked: true }> {
    return this.invitationService.revokeInvitationForTenant(
      requireToken(request),
      id,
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
