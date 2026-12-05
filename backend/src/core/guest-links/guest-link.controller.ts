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
import {
  GENERIC_GUEST_LINK_FAILURE_MESSAGE,
  GuestLinkService,
  type GuestLinkOpenResult,
} from './guest-link.service';
import type {
  GuestLinkCreatedView,
  GuestLinkPageView,
  GuestLinkView,
} from './guest-link.types';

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
 * Links de convidado para visitantes.
 *
 * `GET /guest/links/:token` (público): a página do visitante — só
 * `organizationName`, `unitCode`, `visitorName` e `validUntil`. Link
 * inválido, expirado ou revogado responde 404 genérico, sem revelar
 * se o token existe.
 *
 * `POST /guest/links/:token/open` (público, rate-limited 5 tentativas
 * / 15 min por IP e por link): abre o portão pelo mesmo caminho de
 * `POST /gate/open` (origem `guest_link`). Inválido, expirado,
 * revogado ou esgotado responde 401 genérico. O sucesso devolve a
 * mesma forma de `POST /gate/open` mais `opened: true` — mas `opened`
 * significa «link aceite e comando emitido»; a abertura física só
 * aconteceu quando `result` é `dispatched` (sem hardware, é
 * `device_offline` e o portão não abriu).
 *
 * `GET|POST /mobile/guest-links` e `DELETE /mobile/guest-links/:id`
 * (sessão de tenant, papéis `resident`, `resident_owner`,
 * `org_admin`, `syndic` — o porteiro NÃO gere links): gerir os links
 * do próprio condomínio no app. A URL completa só é devolvida na
 * criação (201); a listagem nunca a devolve. A revogação é
 * idempotente (200 `{revoked: true}` mesmo que o link já esteja
 * revogado).
 *
 * Sem token, as rotas guardadas respondem 401; token do dono numa
 * rota de tenant (ou vice-versa) responde 401.
 */
@Controller()
export class GuestLinkController {
  constructor(private readonly guestLinkService: GuestLinkService) {}

  @Get('guest/links/:token')
  async findGuestLinkPage(
    @Param('token') token: string,
  ): Promise<GuestLinkPageView> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new NotFoundException(GENERIC_GUEST_LINK_FAILURE_MESSAGE);
    }
    return this.guestLinkService.findGuestLinkPage(token);
  }

  @Post('guest/links/:token/open')
  @HttpCode(200)
  async openWithGuestLink(
    @Req() request: GuestRequestLike,
    @Param('token') token: string,
  ): Promise<GuestLinkOpenResult> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      // Sem token válido, a resposta é a mesma de link inválido.
      throw new UnauthorizedException(GENERIC_GUEST_LINK_FAILURE_MESSAGE);
    }
    return this.guestLinkService.openWithGuestLink(token, clientIp(request));
  }

  @Get('mobile/guest-links')
  @UseGuards(JwtAuthGuard)
  async listGuestLinksForMobile(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ links: readonly GuestLinkView[] }> {
    const links = await this.guestLinkService.listGuestLinksForMobile(
      requireToken(request),
    );
    return { links };
  }

  @Post('mobile/guest-links')
  @HttpCode(201)
  @UseGuards(JwtAuthGuard)
  async createGuestLinkForMobile(
    @Req() request: AuthenticatedRequest,
    @Body() body: unknown,
  ): Promise<GuestLinkCreatedView> {
    return this.guestLinkService.createGuestLinkForMobile(
      requireToken(request),
      body,
    );
  }

  @Delete('mobile/guest-links/:id')
  @UseGuards(JwtAuthGuard)
  async revokeGuestLinkForMobile(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
  ): Promise<{ revoked: true }> {
    return this.guestLinkService.revokeGuestLinkForMobile(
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
