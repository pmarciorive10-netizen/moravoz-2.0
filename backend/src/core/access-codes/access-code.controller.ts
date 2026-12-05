import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard, type AuthenticatedRequest } from '../auth/auth.guard';
import { GENERIC_INVITATION_FAILURE_MESSAGE } from '../guest/guest.service';
import {
  AccessCodeService,
  GENERIC_ACCESS_CODE_FAILURE_MESSAGE,
  type GuestAccessCodeOpenResult,
} from './access-code.service';
import type {
  AccessCodeCreatedView,
  AccessCodeView,
} from './access-code.types';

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
 * Senhas de acesso da casa de temporada.
 *
 * `POST /guest/access-code/open` (público, rate-limited): o hóspede
 * envia `{invitationToken, code}`; convite inválido/expirado responde
 * 404 genérico, senha errada/expirada/revogada responde 401 genérico,
 * e demasiadas tentativas respondem 429. O sucesso devolve a mesma
 * forma de `POST /gate/open` mais `opened: true` — mas `opened`
 * significa «senha aceite e comando emitido»; a abertura física só
 * aconteceu quando `result` é `dispatched` (sem hardware, é
 * `device_offline` e o portão não abriu).
 *
 * `GET|POST /admin/organizations/:id/access-codes` e
 * `DELETE /admin/organizations/:id/access-codes/:codeId` (dono
 * global, guard JWT + sessão do dono): gerir as senhas de um imóvel.
 * A senha em claro só é devolvida na criação (201).
 *
 * `GET|POST /mobile/access-codes` e `DELETE /mobile/access-codes/:codeId`
 * (sessão de tenant, papéis `resident_owner`, `org_admin`, `syndic`):
 * gerir as senhas do próprio imóvel no app.
 *
 * Sem token, as rotas guardadas respondem 401; token do dono numa
 * rota de tenant (ou vice-versa) responde 401.
 */
@Controller()
export class AccessCodeController {
  constructor(private readonly accessCodeService: AccessCodeService) {}

  @Post('guest/access-code/open')
  @HttpCode(200)
  async openWithAccessCode(
    @Req() request: GuestRequestLike,
    @Body() body: unknown,
  ): Promise<GuestAccessCodeOpenResult> {
    const { invitationToken, code } = (body ?? {}) as {
      invitationToken?: unknown;
      code?: unknown;
    };
    if (typeof invitationToken !== 'string') {
      // Sem token válido, a resposta é a mesma de convite inválido.
      throw new NotFoundException(GENERIC_INVITATION_FAILURE_MESSAGE);
    }
    if (typeof code !== 'string') {
      throw new UnauthorizedException(GENERIC_ACCESS_CODE_FAILURE_MESSAGE);
    }
    return this.accessCodeService.openWithAccessCode(
      invitationToken,
      code,
      clientIp(request),
    );
  }

  @Get('admin/organizations/:id/access-codes')
  @UseGuards(JwtAuthGuard)
  async listAccessCodesForOwner(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ codes: readonly AccessCodeView[] }> {
    const codes = await this.accessCodeService.listAccessCodesForOwner(
      requireToken(request),
      id,
    );
    return { codes };
  }

  @Post('admin/organizations/:id/access-codes')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  async createAccessCodeForOwner(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<AccessCodeCreatedView> {
    return this.accessCodeService.createAccessCodeForOwner(
      requireToken(request),
      id,
      body,
    );
  }

  @Delete('admin/organizations/:id/access-codes/:codeId')
  @UseGuards(JwtAuthGuard)
  async revokeAccessCodeForOwner(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('codeId') codeId: string,
  ): Promise<{ revoked: true }> {
    return this.accessCodeService.revokeAccessCodeForOwner(
      requireToken(request),
      id,
      codeId,
    );
  }

  @Get('mobile/access-codes')
  @UseGuards(JwtAuthGuard)
  async listAccessCodesForMobile(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ codes: readonly AccessCodeView[] }> {
    const codes =
      await this.accessCodeService.listAccessCodesForMobile(
        requireToken(request),
      );
    return { codes };
  }

  @Post('mobile/access-codes')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  async createAccessCodeForMobile(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<AccessCodeCreatedView> {
    return this.accessCodeService.createAccessCodeForMobile(
      requireToken(request),
      body,
    );
  }

  @Delete('mobile/access-codes/:codeId')
  @UseGuards(JwtAuthGuard)
  async revokeAccessCodeForMobile(
    @Req() request: AuthenticatedRequest,
    @Param('codeId') codeId: string,
  ): Promise<{ revoked: true }> {
    return this.accessCodeService.revokeAccessCodeForMobile(
      requireToken(request),
      codeId,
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
