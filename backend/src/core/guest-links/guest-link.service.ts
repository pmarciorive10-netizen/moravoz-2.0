import { createHash, randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { QueryResult } from 'pg';
import { AuthSessionService } from '../auth/auth-session.service';
import type {
  MembershipRole,
  VerifiedAuthSession,
} from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import { EmailService } from '../email/email.service';
import { GateService, type GateOpenResult } from '../gate/gate.service';
import { GuestLinkRateLimiter } from './guest-link-rate-limiter';
import {
  validateCreateGuestLinkInput,
  type GuestLinkCreatedView,
  type GuestLinkPageView,
  type GuestLinkView,
} from './guest-link.types';

/** Mensagem genérica para link inválido, expirado, revogado ou esgotado (sem enumeração). */
export const GENERIC_GUEST_LINK_FAILURE_MESSAGE =
  'Link de convidado inválido ou expirado.';

/** Origem da página do visitante quando `GUEST_APP_URL` não está definida. */
export const DEFAULT_GUEST_APP_URL = 'https://moravoz-guest.onrender.com';

/**
 * Papéis de tenant que podem gerir links de convidado no app.
 *
 * O porteiro (`doorman`) fica DE FORA por decisão de produto: o link
 * é o convite DO morador para O SEU visitante — é o morador (ou o
 * proprietário/síndico do imóvel) quem o cria e revoga. O porteiro
 * continua a abrir o portão (`POST /gate/open`) e a ver os pedidos
 * pendentes, mas não convida visitantes em nome de uma unidade.
 * `dependent` também não gere links (não é o titular da unidade).
 */
export const GUEST_LINK_MANAGE_ROLES: readonly MembershipRole[] = [
  'resident',
  'resident_owner',
  'org_admin',
  'syndic',
] as const;

/** Resposta de `POST /guest/links/:token/open` (abertura aceite). */
export interface GuestLinkOpenResult extends GateOpenResult {
  /**
   * `true` quando o link foi aceite e o comando de abertura foi
   * emitido/registado. A abertura FÍSICA só aconteceu quando
   * `result` é `dispatched` — sem hardware ligado, `result` é
   * `device_offline` e o portão NÃO abriu, apesar de `opened: true`.
   * O frontend tem de ler `result`/`status` para dizer ao visitante
   * se o portão abriu de facto.
   */
  readonly opened: true;
}

interface GuestLinkRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly unit_id: string;
  readonly unit_code: string;
  readonly visitor_name: string;
  readonly status: string;
  readonly valid_from: Date | string;
  readonly valid_until: Date | string;
  readonly max_uses: number | string | null;
  readonly use_count: number | string;
  readonly created_at: Date | string;
  readonly last_used_at: Date | string | null;
}

interface GuestLinkLookupRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly unit_id: string;
  readonly organization_name: string;
  readonly unit_code: string;
  readonly visitor_name: string;
  readonly status: string;
  readonly valid_from: Date | string;
  readonly valid_until: Date | string;
  readonly max_uses: number | string | null;
  readonly use_count: number | string;
}

interface OrganizationRow {
  readonly name: string;
  readonly timezone: string | null;
}

interface UnitRow {
  readonly id: string;
  readonly code: string;
}

const GUEST_LINK_SELECT = `
  SELECT gl.id AS id,
         gl.tenant_id AS tenant_id,
         gl.unit_id AS unit_id,
         u.code AS unit_code,
         gl.visitor_name AS visitor_name,
         gl.status AS status,
         gl.valid_from AS valid_from,
         gl.valid_until AS valid_until,
         gl.max_uses AS max_uses,
         gl.use_count AS use_count,
         gl.created_at AS created_at,
         gl.last_used_at AS last_used_at
    FROM moravoz_core.guest_links gl
    JOIN moravoz_core.units u
      ON u.tenant_id = gl.tenant_id AND u.id = gl.unit_id`;

/** Hash SHA-256 em hexadecimal (64 caracteres) do token do link. */
export function hashGuestLinkToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Origem da página do visitante (`GUEST_APP_URL`, sem barra final).
 * Lida a cada criação para os testes poderem definir a variável.
 */
function guestAppBaseUrl(): string {
  const configured = process.env.GUEST_APP_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  return DEFAULT_GUEST_APP_URL;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toCount(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function toMaxUses(value: number | string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapGuestLinkRow(row: GuestLinkRow): GuestLinkView {
  return {
    id: row.id,
    organizationId: row.tenant_id,
    unitId: row.unit_id,
    unitCode: row.unit_code,
    visitorName: row.visitor_name,
    status: row.status as GuestLinkView['status'],
    validFrom: toIsoString(row.valid_from),
    validUntil: toIsoString(row.valid_until),
    maxUses: toMaxUses(row.max_uses),
    useCount: toCount(row.use_count),
    createdAt: toIsoString(row.created_at),
    lastUsedAt:
      row.last_used_at === null ? null : toIsoString(row.last_used_at),
  };
}

function isLinkUsableNow(
  row: GuestLinkLookupRow,
  now: Date,
): boolean {
  if (row.status !== 'active') {
    return false;
  }
  const validFrom =
    row.valid_from instanceof Date ? row.valid_from : new Date(row.valid_from);
  const validUntil =
    row.valid_until instanceof Date ? row.valid_until : new Date(row.valid_until);
  if (
    Number.isNaN(validFrom.getTime()) ||
    Number.isNaN(validUntil.getTime())
  ) {
    return false;
  }
  if (now.getTime() < validFrom.getTime() || now.getTime() > validUntil.getTime()) {
    return false;
  }
  const maxUses = toMaxUses(row.max_uses);
  if (maxUses !== null && toCount(row.use_count) >= maxUses) {
    return false;
  }
  return true;
}

/**
 * Links de convidado para visitantes.
 *
 * - `POST /guest/links/:token/open` (público, rate-limited): o
 *   visitante abre o link partilhado pelo morador e toca em "Abrir
 *   Portão". O token é resolvido pelo hash SHA-256 guardado; link
 *   inválido, expirado, revogado ou esgotado responde sempre o mesmo
 *   401 genérico. A abertura é despachada pelo MESMO caminho de
 *   `POST /gate/open` (`GateService.dispatchGuestLinkCommand`, origem
 *   `guest_link`) e fica registada em `gate_access_logs`. Sem
 *   hardware, a resposta honesta é `device_offline`.
 * - `GET /guest/links/:token` (público): a página do visitante —
 *   só o mínimo (condomínio, unidade, nome do visitante, fim da
 *   validade). Link inválido, expirado ou revogado responde 404
 *   genérico, sem revelar se o token existe.
 * - `/mobile/guest-links` (sessão de tenant, papéis de gestão):
 *   criar, listar e revogar os links do próprio condomínio no app.
 *   Na criação, `visitorEmail` (opcional) dispara o envio
 *   automático do link por email (`EmailService.sendGuestLink`) —
 *   sem email configurado, o link é criado na mesma com
 *   `emailSent: false` e a URL para partilha manual, como nos
 *   convites. O email do visitante é TRANSIENTE: não é guardado.
 *
 * Segurança: o token em claro só existe na resposta de criação
 * (dentro da URL, uma vez); o hash SHA-256 nunca sai do banco; o
 * token nunca é registado em logs.
 *
 * Multi-uso: um link pode abrir o portão várias vezes dentro da
 * janela de validade (`max_uses` NULL = ilimitado; com `max_uses`,
 * o contador trava no limite). A expiração é o que limita o risco
 * de um link partilhado — um link de um dia só serve nesse dia, e a
 * revogação corta o acesso de imediato.
 */
@Injectable()
export class GuestLinkService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly gateService: GateService,
    private readonly guestLinkRateLimiter: GuestLinkRateLimiter,
    private readonly emailService: EmailService,
  ) {}

  // -------------------------------------------------------------------------
  // Página pública do visitante
  // -------------------------------------------------------------------------

  async findGuestLinkPage(token: string): Promise<GuestLinkPageView> {
    const link =
      await this.databaseAccessService.withGuestPublicOperation(
        async (executor) => this.lookupLinkByToken(executor, token),
      );
    if (!link) {
      throw new NotFoundException(GENERIC_GUEST_LINK_FAILURE_MESSAGE);
    }
    const now = new Date();
    if (link.status !== 'active') {
      throw new NotFoundException(GENERIC_GUEST_LINK_FAILURE_MESSAGE);
    }
    const validFrom =
      link.valid_from instanceof Date
        ? link.valid_from
        : new Date(link.valid_from);
    const validUntil =
      link.valid_until instanceof Date
        ? link.valid_until
        : new Date(link.valid_until);
    if (
      Number.isNaN(validFrom.getTime()) ||
      Number.isNaN(validUntil.getTime()) ||
      now.getTime() < validFrom.getTime() ||
      now.getTime() > validUntil.getTime()
    ) {
      throw new NotFoundException(GENERIC_GUEST_LINK_FAILURE_MESSAGE);
    }
    // O esgotamento (`max_uses` atingido) NÃO esconde a página: só
    // bloqueia a abertura. A página mostra o link e o botão responde
    // 401 quando o visitante tenta abrir.
    return {
      organizationName: link.organization_name,
      unitCode: link.unit_code,
      visitorName: link.visitor_name,
      validUntil: toIsoString(link.valid_until),
    };
  }

  // -------------------------------------------------------------------------
  // Abertura pública por link (visitante)
  // -------------------------------------------------------------------------

  async openWithGuestLink(
    token: string,
    clientIp: string,
  ): Promise<GuestLinkOpenResult> {
    // O rate-limit conta ANTES de qualquer validação: o token não
    // pode ser enumerado por força bruta.
    this.guestLinkRateLimiter.check(clientIp, token);
    const gateResult =
      await this.databaseAccessService.withGuestPublicOperation(
        async (executor) => {
          const link = await this.lookupLinkByToken(executor, token);
          if (!link || !isLinkUsableNow(link, new Date())) {
            throw new UnauthorizedException(
              GENERIC_GUEST_LINK_FAILURE_MESSAGE,
            );
          }
          const dispatched =
            await this.gateService.dispatchGuestLinkCommand(
              executor,
              link.tenant_id,
            );
          // O UPDATE condicional é a rede de segurança contra uma
          // corrida (dois toques ao mesmo tempo com `max_uses: 1`):
          // se o link deixou de ser usável entre a leitura e a
          // escrita, nenhuma linha volta e a abertura é recusada — a
          // transação desfaz também o registo do comando.
          const marked = await executor.query(
            `-- guest-link:mark-used
             UPDATE moravoz_core.guest_links
                SET last_used_at = now(), use_count = use_count + 1
              WHERE tenant_id = $1 AND id = $2 AND status = 'active'
                AND valid_from <= now() AND valid_until >= now()
                AND (max_uses IS NULL OR use_count < max_uses)
              RETURNING id`,
            [link.tenant_id, link.id],
          );
          if (marked.rows.length === 0) {
            throw new UnauthorizedException(
              GENERIC_GUEST_LINK_FAILURE_MESSAGE,
            );
          }
          return dispatched;
        },
      );
    return { ...gateResult, opened: true as const };
  }

  // -------------------------------------------------------------------------
  // Gestão no app (morador, proprietário, org_admin, síndico)
  // -------------------------------------------------------------------------

  async listGuestLinksForMobile(
    rawToken: string,
  ): Promise<readonly GuestLinkView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        return this.listGuestLinks(executor, session);
      },
    );
  }

  async createGuestLinkForMobile(
    rawToken: string,
    body: unknown,
  ): Promise<GuestLinkCreatedView> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        // O corpo só é validado DEPOIS da sessão (401/403 primeiro).
        const input = validateCreateGuestLinkInput(body);
        const unit = await this.resolveUnitForMobile(
          executor,
          session,
          input.unitId,
        );
        const created = await this.insertGuestLink(executor, {
          tenantId: session.tenantId,
          unit,
          visitorName: input.visitorName,
          validFrom: input.validFrom,
          validUntil: input.validUntil,
          maxUses: input.maxUses,
          createdBy: session.userId,
        });
        // Envio automático por email (opcional): só quando o morador
        // indicou o email do visitante. Sem email configurado, o
        // `EmailService` devolve `sent: false` e o link é devolvido
        // na mesma com a URL para partilha manual — nunca se diz que
        // o email saiu quando não saiu. O email do visitante não é
        // guardado: só existe neste envio (transiente).
        let emailSent = false;
        if (input.visitorEmail !== null) {
          const organization = await this.loadOrganizationForEmail(
            executor,
            session.tenantId,
          );
          const emailResult = await this.emailService.sendGuestLink({
            toEmail: input.visitorEmail,
            visitorName: input.visitorName,
            organizationName: organization.name,
            unitCode: unit.code,
            guestLinkUrl: created.url,
            validFrom: input.validFrom,
            validUntil: input.validUntil,
            timeZone: organization.timezone ?? undefined,
          });
          emailSent = emailResult.sent;
        }
        return { ...created, emailSent };
      },
    );
  }

  async revokeGuestLinkForMobile(
    rawToken: string,
    linkId: string,
  ): Promise<{ revoked: true }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        this.requireManageRole(session);
        await this.revokeGuestLink(executor, session, linkId);
        return { revoked: true as const };
      },
    );
  }

  // -------------------------------------------------------------------------
  // Apoio interno
  // -------------------------------------------------------------------------

  private requireManageRole(session: VerifiedAuthSession): void {
    if (
      !(GUEST_LINK_MANAGE_ROLES as readonly string[]).includes(session.role)
    ) {
      throw new ForbiddenException(
        'O seu papel não permite gerenciar links de convidado.',
      );
    }
  }

  private async lookupLinkByToken(
    executor: QueryExecutor,
    token: string,
  ): Promise<GuestLinkLookupRow | null> {
    const result = await executor.query<GuestLinkLookupRow>(
      `-- guest-link:lookup-by-hash
       SELECT gl.id AS id,
              gl.tenant_id AS tenant_id,
              gl.unit_id AS unit_id,
              o.name AS organization_name,
              u.code AS unit_code,
              gl.visitor_name AS visitor_name,
              gl.status AS status,
              gl.valid_from AS valid_from,
              gl.valid_until AS valid_until,
              gl.max_uses AS max_uses,
              gl.use_count AS use_count
         FROM moravoz_core.guest_links gl
         JOIN moravoz_core.organizations o
           ON o.id = gl.tenant_id
         JOIN moravoz_core.units u
           ON u.tenant_id = gl.tenant_id AND u.id = gl.unit_id
        WHERE gl.token_hash = $1`,
      [hashGuestLinkToken(token)],
    );
    return result.rows[0] ?? null;
  }

  private async listGuestLinks(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<readonly GuestLinkView[]> {
    // Com unidade na sessão, o morador só vê os links da SUA unidade;
    // sem unidade (org_admin/síndico), vê os links do condomínio todo.
    const result = await executor.query<GuestLinkRow>(
      `-- guest-link:list
       ${GUEST_LINK_SELECT}
        WHERE gl.tenant_id = $1
          AND ($2::uuid IS NULL OR gl.unit_id = $2)
        ORDER BY gl.created_at DESC, gl.id DESC`,
      [session.tenantId, session.unitId],
    );
    return result.rows.map(mapGuestLinkRow);
  }

  private async resolveUnitForMobile(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
    unitId: string | null,
  ): Promise<UnitRow> {
    const requested = unitId ?? session.unitId;
    if (requested === null) {
      throw new BadRequestException(
        'Indique a unidade do link (a sua sessão não tem unidade).',
      );
    }
    const found = await executor.query<UnitRow>(
      `-- guest-link:get-unit
       SELECT id, code
         FROM moravoz_core.units
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'`,
      [session.tenantId, requested],
    );
    const row = found.rows[0];
    if (!row) {
      throw new NotFoundException('Unidade não encontrada.');
    }
    return row;
  }

  /**
   * Gera o token no servidor (32 bytes aleatórios, base64url), guarda
   * só o hash SHA-256 e devolve a URL completa UMA vez. A unicidade
   * do hash é garantida pela constraint da tabela; uma colisão (quase
   * impossível com 256 bits) responde 409 e o morador tenta de novo.
   */
  private async insertGuestLink(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      unit: UnitRow;
      visitorName: string;
      validFrom: Date;
      validUntil: Date;
      maxUses: number | null;
      createdBy: string;
    },
  ): Promise<Omit<GuestLinkCreatedView, 'emailSent'>> {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashGuestLinkToken(token);
    let inserted: QueryResult<GuestLinkRow>;
    try {
      inserted = await executor.query<GuestLinkRow>(
        `-- guest-link:insert
         INSERT INTO moravoz_core.guest_links
           (tenant_id, unit_id, token_hash, visitor_name,
            valid_from, valid_until, max_uses, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, tenant_id, unit_id, visitor_name, status,
           valid_from, valid_until, max_uses, use_count,
           created_at, last_used_at`,
        [
          input.tenantId,
          input.unit.id,
          tokenHash,
          input.visitorName,
          input.validFrom.toISOString(),
          input.validUntil.toISOString(),
          input.maxUses,
          input.createdBy,
        ],
      );
    } catch (error) {
      // Colisão do hash (constraint única) — o morador gera outro link.
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === '23505'
      ) {
        throw new ConflictException(
          'Não foi possível gerar o link. Tente novamente.',
        );
      }
      throw error;
    }
    const row = inserted.rows[0] as GuestLinkRow | undefined;
    if (!row) {
      throw new NotFoundException('Não foi possível criar o link de convidado.');
    }
    return {
      ...mapGuestLinkRow({ ...row, unit_code: input.unit.code }),
      url: `${guestAppBaseUrl()}/convidado?token=${token}`,
    };
  }

  /**
   * Nome e fuso horário do condomínio, para o email do link (o nome
   * vai no assunto/corpo e o fuso formata a janela de validade).
   * A sessão de tenant já provou que o condomínio existe e está
   * ativo, por isso a ausência aqui é um erro interno, não 404.
   */
  private async loadOrganizationForEmail(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<OrganizationRow> {
    const found = await executor.query<OrganizationRow>(
      `-- guest-link:org-for-email
       SELECT name, timezone
         FROM moravoz_core.organizations
        WHERE id = $1`,
      [tenantId],
    );
    const row = found.rows[0];
    if (!row) {
      throw new NotFoundException('Condomínio não encontrado.');
    }
    return row;
  }

  /**
   * Revogação lógica (`active` -> `revoked`), IDEMPOTENTE: revogar um
   * link já revogado responde 200 `{revoked: true}` outra vez (ao
   * contrário das senhas de acesso, que respondem 404 na segunda
   * revogação — o app pode repetir o pedido sem tratar o erro).
   * Link inexistente (ou de outro tenant/unidade) responde 404.
   */
  private async revokeGuestLink(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
    linkId: string,
  ): Promise<void> {
    const found = await executor.query<GuestLinkRow>(
      `-- guest-link:get-for-revoke
       ${GUEST_LINK_SELECT}
        WHERE gl.tenant_id = $1
          AND gl.id = $2
          AND ($3::uuid IS NULL OR gl.unit_id = $3)`,
      [session.tenantId, linkId, session.unitId],
    );
    if (!found.rows[0]) {
      throw new NotFoundException('Link de convidado não encontrado.');
    }
    await executor.query(
      `-- guest-link:revoke
       UPDATE moravoz_core.guest_links
          SET status = 'revoked'
        WHERE tenant_id = $1 AND id = $2`,
      [session.tenantId, linkId],
    );
  }
}
