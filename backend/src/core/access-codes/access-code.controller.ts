import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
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
  SeasonalEntryView,
} from './access-code.types';

/** Limite por omissão do histórico de entradas. */
const DEFAULT_ENTRIES_LIMIT = 30;
/** Limite máximo aceite no histórico de entradas. */
const MAX_ENTRIES_LIMIT = 100;

/**
 * Valida o `?limit=` das entradas: inteiro entre 1 e 100; por
 * omissão 30 (mesmo padrão do histórico de chamadas/notificações).
 */
function parseEntriesLimit(limitRaw: string | undefined): number {
  if (limitRaw === undefined || limitRaw === '') {
    return DEFAULT_ENTRIES_LIMIT;
  }
  const parsed = Number(limitRaw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ENTRIES_LIMIT) {
    throw new BadRequestException(
      'O limite do histórico precisa ser um número inteiro entre 1 e 100.',
    );
  }
  return parsed;
}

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
 * `GET|POST /admin/organizations/:id/access-codes`,
 * `PATCH|DELETE /admin/organizations/:id/access-codes/:codeId` (dono
 * global, guard JWT + sessão do dono): gerir as senhas de um imóvel.
 * A senha em claro só é devolvida na criação (201).
 *
 * `GET|POST /mobile/access-codes`,
 * `PATCH|DELETE /mobile/access-codes/:codeId` e
 * `GET /mobile/seasonal/entries?limit=` (sessão de tenant, papéis
 * `resident_owner`, `org_admin`, `syndic`, `technician`): gerir as
 * senhas do próprio imóvel no app e ver as aberturas recentes do
 * portão (só do próprio tenant; a senha concreta não está guardada
 * no log de aberturas — ver `SeasonalEntryView`).
 *
 * O `PATCH` edita `{label?, kind?, validFrom?, validUntil?}` (pelo
 * menos um campo) e devolve a `AccessCodeView` atualizada, sem a
 * senha em claro; senha revogada é 409, de outro tenant é 404,
 * janela final inválida é 400.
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

  @Patch('admin/organizations/:id/access-codes/:codeId')
  @UseGuards(JwtAuthGuard)
  async updateAccessCodeForOwner(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('codeId') codeId: string,
    @Body() body: unknown,
  ): Promise<AccessCodeView> {
    return this.accessCodeService.updateAccessCodeForOwner(
      requireToken(request),
      id,
      codeId,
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

  @Patch('mobile/access-codes/:codeId')
  @UseGuards(JwtAuthGuard)
  async updateAccessCodeForMobile(
    @Req() request: AuthenticatedRequest,
    @Param('codeId') codeId: string,
    @Body() body: unknown,
  ): Promise<AccessCodeView> {
    return this.accessCodeService.updateAccessCodeForMobile(
      requireToken(request),
      codeId,
      body,
    );
  }

  @Get('mobile/seasonal/entries')
  @UseGuards(JwtAuthGuard)
  async listSeasonalEntriesForMobile(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limitRaw?: string,
  ): Promise<{ entries: readonly SeasonalEntryView[] }> {
    const rawToken = requireToken(request);
    const limit = parseEntriesLimit(limitRaw);
    const entries = await this.accessCodeService.listSeasonalEntriesForMobile(
      rawToken,
      limit,
    );
    return { entries };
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
