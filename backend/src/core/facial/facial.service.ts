import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type {
  VerifiedAuthSession,
  VerifiedOwnerSession,
} from '../auth/auth.types';
import type { QueryExecutor } from '../database/database.types';
import { GateService } from '../gate/gate.service';
import {
  FACIAL_MANAGE_ROLES,
  FACIAL_OPEN_COOLDOWN_MS,
  FACIAL_RECOGNITION_THRESHOLD,
  FACIAL_SYNC_TTL_MS,
  isUuid,
  validateCreateFacialEnrollmentInput,
  validateFacialTerminalEventInput,
  validateFacialTerminalOpenInput,
  type CreateFacialEnrollmentInput,
  type FacialEnrollmentStatus,
  type FacialEnrollmentView,
  type FacialTerminalOpenResult,
  type FacialTerminalSyncView,
} from './facial.types';

/**
 * Chave de cifra dos templates faciais: 32 bytes em base64, só por
 * variável de ambiente do backend (nunca no banco, nunca no repo).
 * Sem chave válida, cadastro e sincronização respondem 503
 * (fail-closed) — template em claro nunca é guardado.
 */
export const FACIAL_TEMPLATE_KEY_ENV = 'MORAVOZ_FACIAL_TEMPLATE_KEY';

const TEMPLATE_CIPHERTEXT_VERSION = 'v1';

/** Lê e valida a chave da env; `null` quando ausente/inválida. */
export function parseFacialTemplateKey(
  rawValue: string | undefined,
): Buffer | null {
  if (!rawValue || rawValue.trim().length === 0) {
    return null;
  }
  let key: Buffer;
  try {
    key = Buffer.from(rawValue.trim(), 'base64');
  } catch {
    return null;
  }
  return key.length === 32 ? key : null;
}

/**
 * Cifra o template com AES-256-GCM. O AAD liga o ciphertext ao
 * (tenant, usuário): um ciphertext copiado para outra linha não
 * decifra. Formato: `v1.<iv>.<tag>.<ciphertext>` em base64url.
 */
export function encryptFacialTemplate(
  template: readonly number[],
  key: Buffer,
  tenantId: string,
  userId: string,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${tenantId}:${userId}`, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(template), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    TEMPLATE_CIPHERTEXT_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/** Decifra um template; lança se o ciphertext/chave/AAD não baterem. */
export function decryptFacialTemplate(
  stored: string,
  key: Buffer,
  tenantId: string,
  userId: string,
): number[] {
  const parts = stored.split('.');
  if (parts.length !== 4 || parts[0] !== TEMPLATE_CIPHERTEXT_VERSION) {
    throw new Error('Formato de template facial desconhecido.');
  }
  const iv = Buffer.from(parts[1] as string, 'base64url');
  const tag = Buffer.from(parts[2] as string, 'base64url');
  const ciphertext = Buffer.from(parts[3] as string, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${tenantId}:${userId}`, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
  const parsed: unknown = JSON.parse(plaintext);
  if (
    !Array.isArray(parsed) ||
    parsed.some((value) => typeof value !== 'number' || !Number.isFinite(value))
  ) {
    throw new Error('Template facial decifrado inválido.');
  }
  return parsed as number[];
}

interface EnrollmentRow {
  readonly id: string;
  readonly user_id: string;
  readonly display_name: string;
  readonly email: string;
  readonly status: string;
  readonly model_version: string;
  readonly valid_from: Date | string | null;
  readonly valid_until: Date | string | null;
  readonly consented_at: Date | string;
  readonly created_at: Date | string;
}

interface SyncEnrollmentRow extends EnrollmentRow {
  readonly template_ciphertext: string;
}

interface OrganizationRow {
  readonly name: string;
  readonly organization_type: string;
}

const ENROLLMENT_SELECT = `
  SELECT fe.id AS id,
         fe.user_id AS user_id,
         u.full_name AS display_name,
         u.email AS email,
         fe.status AS status,
         fe.model_version AS model_version,
         fe.valid_from AS valid_from,
         fe.valid_until AS valid_until,
         fe.consented_at AS consented_at,
         fe.created_at AS created_at
    FROM moravoz_core.facial_enrollments fe
    JOIN moravoz_core.users u ON u.id = fe.user_id`;

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapEnrollmentRow(row: EnrollmentRow): FacialEnrollmentView {
  return {
    id: row.id,
    userId: row.user_id,
    displayName: row.display_name,
    email: row.email,
    status: row.status as FacialEnrollmentStatus,
    modelVersion: row.model_version,
    validFrom: toIsoOrNull(row.valid_from),
    validUntil: toIsoOrNull(row.valid_until),
    consentedAt: toIso(row.consented_at),
    createdAt: toIso(row.created_at),
  };
}

function canManageFacial(session: VerifiedAuthSession): boolean {
  return (FACIAL_MANAGE_ROLES as readonly string[]).includes(session.role);
}

/**
 * MoraVoz Facial (backend).
 *
 * - Sessão de tenant gere o próprio imóvel; a sessão do proprietário
 *   gere qualquer imóvel pelo perfil dele (`/facial/organizations/:id/*`,
 *   escopo global validado no banco), para a opção aparecer em todos
 *   os perfis (condomínio, residência e casa de temporada).
 * - Cadastro: a própria pessoa ou `org_admin`/`syndic`/
 *   `resident_owner` do imóvel, sempre com consentimento explícito
 *   e vínculo ativo do alvo no tenant da sessão. Recadastro revoga
 *   o ativo anterior (apagando o template dele) na mesma transação.
 * - Terminal: loga como um morador designado (qualquer vínculo
 *   ativo), sincroniza os cadastros ativos e dentro da validade
 *   (templates decifrados só nessa resposta), regista eventos sem
 *   imagem e, ao reconhecer (score ≥ limiar), manda abrir pelo
 *   módulo do imóvel reutilizando o `GateService` — a autorização
 *   é o reconhecimento + cadastro ativo, não o papel do login do
 *   terminal. A auditoria do portão regista origem
 *   `facial_terminal` com ator = pessoa reconhecida.
 */
@Injectable()
export class FacialService {
  /** Última abertura por `tenantId:enrollmentId:terminalUserId`. */
  private readonly lastOpenAtByKey = new Map<string, number>();

  constructor(
    private readonly authSessionService: AuthSessionService,
    private readonly gateService: GateService,
  ) {}

  private requireTemplateKey(): Buffer {
    const key = parseFacialTemplateKey(process.env[FACIAL_TEMPLATE_KEY_ENV]);
    if (!key) {
      throw new ServiceUnavailableException(
        'O cadastro facial não está configurado neste servidor (chave de cifra ausente).',
      );
    }
    return key;
  }

  async createEnrollment(
    rawToken: string,
    body: unknown,
  ): Promise<FacialEnrollmentView> {
    const input = validateCreateFacialEnrollmentInput(body);
    const key = this.requireTemplateKey();
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      (executor, session) =>
        this.createEnrollmentForTenant(
          executor,
          session.tenantId,
          session.userId,
          canManageFacial(session),
          input,
          key,
        ),
    );
  }

  /** Proprietário: cadastra no imóvel aberto no perfil dele. */
  async createOwnerEnrollment(
    rawToken: string,
    organizationId: string,
    body: unknown,
  ): Promise<FacialEnrollmentView> {
    const input = validateCreateFacialEnrollmentInput(body);
    const key = this.requireTemplateKey();
    return this.withOwnerOrganization(
      rawToken,
      organizationId,
      (executor, session, tenantId) =>
        this.createEnrollmentForTenant(
          executor,
          tenantId,
          session.userId,
          true,
          input,
          key,
        ),
    );
  }

  private async createEnrollmentForTenant(
    executor: QueryExecutor,
    tenantId: string,
    actorUserId: string,
    canManage: boolean,
    input: CreateFacialEnrollmentInput,
    key: Buffer,
  ): Promise<FacialEnrollmentView> {
    if (input.userId !== actorUserId && !canManage) {
      throw new ForbiddenException(
        'Só a própria pessoa ou a gestão do imóvel pode cadastrar o rosto de alguém.',
      );
    }
    const target = await this.findActiveMember(executor, tenantId, input.userId);
    if (!target) {
      throw new NotFoundException('Pessoa sem vínculo ativo neste imóvel.');
    }
    const ciphertext = encryptFacialTemplate(
      input.template,
      key,
      tenantId,
      input.userId,
    );
    await executor.query(
      `-- facial:revoke-previous-active
       UPDATE moravoz_core.facial_enrollments
          SET status = 'revoked',
              template_ciphertext = NULL,
              revoked_at = pg_catalog.now()
        WHERE tenant_id = $1
          AND user_id = $2
          AND status = 'active'`,
      [tenantId, input.userId],
    );
    const inserted = await executor.query<EnrollmentRow>(
      `-- facial:insert-enrollment
       INSERT INTO moravoz_core.facial_enrollments
         (tenant_id, user_id, template_ciphertext, model_version,
          consent_version, consented_at, valid_from, valid_until,
          status, created_by)
       VALUES ($1, $2, $3, $4, $5, pg_catalog.now(), $6, $7,
               'active', $8)
       RETURNING id, user_id, status, model_version,
                 valid_from, valid_until, consented_at, created_at`,
      [
        tenantId,
        input.userId,
        ciphertext,
        input.modelVersion,
        input.consentVersion,
        input.validFrom,
        input.validUntil,
        actorUserId,
      ],
    );
    const row = inserted.rows[0] as EnrollmentRow;
    return mapEnrollmentRow({
      ...row,
      display_name: target.displayName,
      email: target.email,
    });
  }

  async listEnrollments(
    rawToken: string,
  ): Promise<readonly FacialEnrollmentView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      (executor, session) =>
        this.listEnrollmentsForTenant(
          executor,
          session.tenantId,
          canManageFacial(session),
          session.userId,
        ),
    );
  }

  async listOwnerEnrollments(
    rawToken: string,
    organizationId: string,
  ): Promise<readonly FacialEnrollmentView[]> {
    return this.withOwnerOrganization(
      rawToken,
      organizationId,
      (executor, session, tenantId) =>
        this.listEnrollmentsForTenant(executor, tenantId, true, session.userId),
    );
  }

  private async listEnrollmentsForTenant(
    executor: QueryExecutor,
    tenantId: string,
    seeAll: boolean,
    actorUserId: string,
  ): Promise<readonly FacialEnrollmentView[]> {
    const result = await executor.query<EnrollmentRow>(
      `-- facial:list-enrollments
       ${ENROLLMENT_SELECT}
        WHERE fe.tenant_id = $1
          AND ($2::boolean OR fe.user_id = $3)
        ORDER BY fe.created_at DESC, fe.id DESC`,
      [tenantId, seeAll, actorUserId],
    );
    return result.rows.map(mapEnrollmentRow);
  }

  async revokeEnrollment(
    rawToken: string,
    enrollmentId: string,
  ): Promise<{ revoked: true }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      (executor, session) =>
        this.revokeEnrollmentForTenant(
          executor,
          session.tenantId,
          session.userId,
          canManageFacial(session),
          enrollmentId,
        ),
    );
  }

  async revokeOwnerEnrollment(
    rawToken: string,
    organizationId: string,
    enrollmentId: string,
  ): Promise<{ revoked: true }> {
    return this.withOwnerOrganization(
      rawToken,
      organizationId,
      (executor, session, tenantId) =>
        this.revokeEnrollmentForTenant(
          executor,
          tenantId,
          session.userId,
          true,
          enrollmentId,
        ),
    );
  }

  private async revokeEnrollmentForTenant(
    executor: QueryExecutor,
    tenantId: string,
    actorUserId: string,
    canManage: boolean,
    enrollmentId: string,
  ): Promise<{ revoked: true }> {
    if (!isUuid(enrollmentId)) {
      throw new NotFoundException('Cadastro facial não encontrado.');
    }
    const result = await executor.query<{
      id: string;
      user_id: string;
      status: string;
    }>(
      `-- facial:find-enrollment
       SELECT id, user_id, status
         FROM moravoz_core.facial_enrollments
        WHERE tenant_id = $1
          AND id = $2`,
      [tenantId, enrollmentId.toLowerCase()],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundException('Cadastro facial não encontrado.');
    }
    if (row.user_id !== actorUserId && !canManage) {
      throw new ForbiddenException(
        'Só a própria pessoa ou a gestão do imóvel pode revogar este cadastro facial.',
      );
    }
    if (row.status === 'active') {
      await executor.query(
        `-- facial:revoke-enrollment
         UPDATE moravoz_core.facial_enrollments
            SET status = 'revoked',
                template_ciphertext = NULL,
                revoked_at = pg_catalog.now()
          WHERE tenant_id = $1
            AND id = $2
            AND status = 'active'`,
        [tenantId, row.id],
      );
    }
    return { revoked: true as const };
  }

  /** Sessão do dono + imóvel existente/ativo; tenant vem da URL só aqui. */
  private async withOwnerOrganization<T>(
    rawToken: string,
    organizationId: string,
    operation: (
      executor: QueryExecutor,
      session: VerifiedOwnerSession,
      tenantId: string,
    ) => Promise<T>,
  ): Promise<T> {
    if (!isUuid(organizationId)) {
      throw new NotFoundException('Imóvel não encontrado.');
    }
    const tenantId = organizationId.toLowerCase();
    return this.authSessionService.withOwnerValidatedSession(
      rawToken,
      async (executor, session) => {
        const result = await executor.query<{ id: string }>(
          `-- facial:owner-organization
           SELECT id FROM moravoz_core.organizations
            WHERE id = $1 AND status = 'active'`,
          [tenantId],
        );
        if (!result.rows[0]) {
          throw new NotFoundException('Imóvel não encontrado.');
        }
        return operation(executor, session, tenantId);
      },
    );
  }

  async terminalSync(rawToken: string): Promise<FacialTerminalSyncView> {
    const key = this.requireTemplateKey();
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        const orgResult = await executor.query<OrganizationRow>(
          `-- facial:organization
           SELECT name, organization_type
             FROM moravoz_core.organizations
            WHERE id = $1`,
          [session.tenantId],
        );
        const organization = orgResult.rows[0];
        if (!organization) {
          throw new NotFoundException('Imóvel não encontrado.');
        }
        const result = await executor.query<SyncEnrollmentRow>(
          `-- facial:terminal-sync
           SELECT fe.id AS id,
                  fe.user_id AS user_id,
                  u.full_name AS display_name,
                  u.email AS email,
                  fe.status AS status,
                  fe.model_version AS model_version,
                  fe.valid_from AS valid_from,
                  fe.valid_until AS valid_until,
                  fe.consented_at AS consented_at,
                  fe.created_at AS created_at,
                  fe.template_ciphertext AS template_ciphertext
             FROM moravoz_core.facial_enrollments fe
             JOIN moravoz_core.users u ON u.id = fe.user_id
            WHERE fe.tenant_id = $1
              AND fe.status = 'active'
              AND (fe.valid_from IS NULL OR fe.valid_from <= pg_catalog.now())
              AND (fe.valid_until IS NULL OR fe.valid_until > pg_catalog.now())
            ORDER BY u.full_name ASC, fe.id ASC`,
          [session.tenantId],
        );
        const syncedAt = new Date();
        const enrollments = result.rows.map((row) => {
          let template: number[];
          try {
            template = decryptFacialTemplate(
              row.template_ciphertext,
              key,
              session.tenantId,
              row.user_id,
            );
          } catch {
            // Chave trocada/ciphertext corrompido: fail-closed, sem
            // entregar pacote parcial que o terminal usaria errado.
            throw new ServiceUnavailableException(
              'Não foi possível preparar a sincronização facial deste imóvel.',
            );
          }
          return {
            id: row.id,
            userId: row.user_id,
            displayName: row.display_name,
            template,
            modelVersion: row.model_version,
            validFrom: toIsoOrNull(row.valid_from),
            validUntil: toIsoOrNull(row.valid_until),
          };
        });
        return {
          tenantId: session.tenantId,
          organizationName: organization.name,
          organizationType: organization.organization_type,
          syncedAt: syncedAt.toISOString(),
          expiresAt: new Date(syncedAt.getTime() + FACIAL_SYNC_TTL_MS).toISOString(),
          enrollments,
        };
      },
    );
  }

  async recordTerminalEvent(
    rawToken: string,
    body: unknown,
  ): Promise<{ recorded: true }> {
    const input = validateFacialTerminalEventInput(body);
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session) => {
        await this.insertEvent(executor, session.tenantId, input);
        return { recorded: true as const };
      },
    );
  }

  /**
   * Reconhecimento confirmado pelo terminal → abre o portão pelo
   * módulo cadastrado do imóvel (decisão do Marcio, 17/12/2026).
   *
   * Segurança: sessão de tenant válida (login do terminal), cadastro
   * ativo e dentro da validade NESTE tenant, `userId` confere com o
   * cadastro, pessoa reconhecida com vínculo ativo, score ≥ limiar
   * e cooldown por cadastro+terminal. O papel do login do terminal
   * NÃO autoriza nem bloqueia: quem autoriza é o reconhecimento.
   * Sem módulo cadastrado/ativo, a resposta é o 409 honesto do
   * `GateService` — mas o evento `recognized` fica registado mesmo
   * assim (a transação confirma antes de responder o erro).
   */
  async terminalOpen(
    rawToken: string,
    body: unknown,
  ): Promise<FacialTerminalOpenResult> {
    const input = validateFacialTerminalOpenInput(body);
    let pendingGateError: HttpException | null = null;
    const result = await this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session): Promise<FacialTerminalOpenResult | null> => {
        const enrollmentResult = await executor.query<{
          id: string;
          user_id: string;
          status: string;
          valid_from: Date | string | null;
          valid_until: Date | string | null;
        }>(
          `-- facial:find-enrollment-for-open
           SELECT id, user_id, status, valid_from, valid_until
             FROM moravoz_core.facial_enrollments
            WHERE tenant_id = $1
              AND id = $2`,
          [session.tenantId, input.enrollmentId],
        );
        const enrollment = enrollmentResult.rows[0];
        if (!enrollment) {
          throw new NotFoundException('Cadastro facial não encontrado.');
        }
        if (enrollment.user_id !== input.userId) {
          throw new ForbiddenException(
            'O cadastro facial não pertence à pessoa indicada.',
          );
        }
        const now = Date.now();
        const validFrom =
          enrollment.valid_from === null
            ? null
            : new Date(enrollment.valid_from).getTime();
        const validUntil =
          enrollment.valid_until === null
            ? null
            : new Date(enrollment.valid_until).getTime();
        // Negações também ficam registadas: o evento confirma na
        // transação e o 403 só sai depois (throw aqui dentro
        // faria rollback e apagaria o registo).
        const deny = async (message: string): Promise<null> => {
          await this.insertEvent(executor, session.tenantId, {
            userId: input.userId,
            result: 'denied',
            score: input.score,
          });
          pendingGateError = new ForbiddenException(message);
          return null;
        };
        if (
          enrollment.status !== 'active' ||
          (validFrom !== null && validFrom > now) ||
          (validUntil !== null && validUntil <= now)
        ) {
          return deny('Cadastro facial revogado ou fora da validade.');
        }
        if (input.score < FACIAL_RECOGNITION_THRESHOLD) {
          return deny(
            'Reconhecimento facial insuficiente para abrir o portão.',
          );
        }
        const member = await this.findActiveMember(
          executor,
          session.tenantId,
          input.userId,
        );
        if (!member) {
          return deny('Pessoa sem vínculo ativo neste imóvel.');
        }
        const cooldownKey =
          `${session.tenantId}:${enrollment.id}:${session.userId}`;
        const lastOpenAt = this.lastOpenAtByKey.get(cooldownKey);
        if (
          lastOpenAt !== undefined &&
          now - lastOpenAt < FACIAL_OPEN_COOLDOWN_MS
        ) {
          throw new HttpException(
            'Aguarde alguns segundos antes de abrir o portão outra vez.',
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        this.lastOpenAtByKey.set(cooldownKey, now);
        await this.insertEvent(executor, session.tenantId, {
          userId: input.userId,
          result: 'recognized',
          score: input.score,
        });
        try {
          const gate = await this.gateService.dispatchFacialTerminalCommand(
            executor,
            {
              tenantId: session.tenantId,
              gateDeviceId: input.gateDeviceId,
              triggeredByUserId: input.userId,
              triggeredByMembershipId: member.membershipId,
            },
          );
          return {
            opened: gate.result === 'dispatched',
            result: gate.result,
            gateDeviceId: gate.gateDeviceId,
            commandId: gate.commandId,
            message: gate.message,
          };
        } catch (error) {
          // Sem módulo (409) ou módulo indicado inexistente/inativo
          // (404/409): o reconhecimento aconteceu e o evento acima
          // tem de ficar registado — confirma a transação e só
          // depois responde o erro honesto do portão.
          if (
            error instanceof HttpException &&
            (error.getStatus() === HttpStatus.CONFLICT ||
              error.getStatus() === HttpStatus.NOT_FOUND)
          ) {
            pendingGateError = error;
            return null;
          }
          throw error;
        }
      },
    );
    if (pendingGateError) {
      throw pendingGateError;
    }
    return result as FacialTerminalOpenResult;
  }

  private async insertEvent(
    executor: QueryExecutor,
    tenantId: string,
    input: {
      readonly userId: string | null;
      readonly result: 'recognized' | 'denied';
      readonly score: number | null;
    },
  ): Promise<void> {
    await executor.query(
      `-- facial:insert-event
       INSERT INTO moravoz_core.facial_access_events
         (tenant_id, user_id, result, score)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, input.userId, input.result, input.score],
    );
  }

  /**
   * Vínculo ativo da pessoa no tenant (qualquer papel) + nome/email.
   * Devolve também um `membershipId` ativo (o mais antigo) para a
   * auditoria do portão atribuir a abertura à pessoa reconhecida.
   */
  private async findActiveMember(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
  ): Promise<{
    membershipId: string;
    displayName: string;
    email: string;
  } | null> {
    const result = await executor.query<{
      membership_id: string;
      display_name: string;
      email: string;
    }>(
      `-- facial:active-member
       SELECT m.id AS membership_id,
              u.full_name AS display_name,
              u.email AS email
         FROM moravoz_core.organization_memberships m
         JOIN moravoz_core.users u ON u.id = m.user_id
        WHERE m.tenant_id = $1
          AND m.user_id = $2
          AND m.status = 'active'
          AND u.status = 'active'
        ORDER BY m.created_at ASC
        LIMIT 1`,
      [tenantId, userId],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    return {
      membershipId: row.membership_id,
      displayName: row.display_name,
      email: row.email,
    };
  }
}
