import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type { VerifiedAuthSession } from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import {
  GENERIC_INVITATION_FAILURE_MESSAGE,
  GuestService,
} from '../guest/guest.service';
import { isValidVisitorName } from '../guest/guest-token';
import {
  endTransitionFor,
  generateGuestSessionToken,
  generateWebrtcRoomId,
  hashGuestSessionToken,
  isValidGuestSessionTokenFormat,
  RING_TIMEOUT_MS,
  type CallEndReason,
} from './call-token';

/** Chamada criada (o que `POST /guest/calls` devolve). */
export interface CallCreated {
  readonly callId: string;
  readonly roomId: string;
  /** Token efémero de sessão do visitante — devolvido UMA só vez. */
  readonly guestSessionToken: string;
  readonly tenantId: string;
  readonly visitorName: string;
  readonly organizationName: string;
  readonly unitCode: string;
  /** Unidade chamada (o push usa-a quando a chamada não é dirigida). */
  readonly targetUnitId: string;
  /** Morador escolhido pelo visitante (nulo = chamada para a unidade). */
  readonly targetUserId: string | null;
  readonly status: 'ringing';
  readonly createdAt: string;
  readonly ringTimeoutSeconds: number;
}

/** Chamada encontrada pelo token de sessão do visitante (autenticação do gateway). */
export interface GuestCallLookup {
  readonly callId: string;
  readonly roomId: string;
  readonly tenantId: string;
  readonly status: string;
  readonly visitorName: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly targetUnitId: string | null;
  readonly qrCallPointId: string;
}

/** Chamada atendida (o que o gateway devolve ao morador que atendeu). */
export interface AnsweredCall {
  readonly callId: string;
  readonly roomId: string;
  readonly tenantId: string;
  readonly visitorName: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly status: 'answered';
}

/** Chamada encerrada (o que o gateway devolve a quem desligou). */
export interface EndedCall {
  readonly callId: string;
  readonly roomId: string;
  readonly tenantId: string;
  readonly status: 'canceled' | 'ended' | 'missed';
  readonly endReason: CallEndReason;
}

/** Resultado de uma chamada terminada, no histórico do morador. */
export type CallHistoryOutcome = 'answered' | 'missed' | 'canceled';

/**
 * Entrada do histórico de chamadas do morador (`GET
 * /mobile/calls/history`).
 *
 * - `outcome`: `answered` quando a chamada foi atendida (`status:
 *   'ended'`), `missed` quando ninguém atendeu e o toque expirou,
 *   `canceled` quando o visitante desligou antes do atendimento ou o
 *   morador recusou.
 * - `durationSeconds`: tempo de conversa, em segundos — `ended_at -
 *   answered_at`, calculado no banco. É `null` quando a chamada
 *   nunca foi atendida (perdida ou cancelada): não há duração a
 *   inventar.
 * - `visitorName`: nome digitado pelo visitante (`null` quando o
 *   registo antigo não o tem — o app mostra "Visitante").
 */
export interface CallHistoryEntry {
  readonly callId: string;
  readonly visitorName: string | null;
  readonly outcome: CallHistoryOutcome;
  readonly endReason: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly startedAt: string;
  readonly durationSeconds: number | null;
}

/** Linha de `call_sessions` lida do banco (só os campos necessários). */
interface CallSessionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly qr_call_point_id: string;
  readonly target_unit_id: string | null;
  readonly status: string;
  readonly visitor_display_name: string | null;
  readonly webrtc_room_id: string;
  readonly unit_code: string | null;
  readonly unit_block: string | null;
}

const CALL_BY_ID_SQL = `
  SELECT c.id AS id,
         c.tenant_id AS tenant_id,
         c.qr_call_point_id AS qr_call_point_id,
         c.target_unit_id AS target_unit_id,
         c.status AS status,
         c.visitor_display_name AS visitor_display_name,
         c.webrtc_room_id AS webrtc_room_id,
         u.code AS unit_code,
         u.block_label AS unit_block
    FROM moravoz_core.call_sessions c
    LEFT JOIN moravoz_core.units u
      ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
   WHERE c.tenant_id = $1
     AND c.id = $2
`;

const CALL_BY_GUEST_TOKEN_SQL = `
  SELECT c.id AS id,
         c.tenant_id AS tenant_id,
         c.qr_call_point_id AS qr_call_point_id,
         c.target_unit_id AS target_unit_id,
         c.status AS status,
         c.visitor_display_name AS visitor_display_name,
         c.webrtc_room_id AS webrtc_room_id,
         u.code AS unit_code,
         u.block_label AS unit_block
    FROM moravoz_core.call_sessions c
    LEFT JOIN moravoz_core.units u
      ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
   WHERE c.guest_session_token_hash = $1
`;

/**
 * Histórico de chamadas do morador: só as chamadas terminadas
 * (`ended`/`canceled`/`missed`) que lhe pertencem — dirigidas a ele
 * (`target_user_id`) ou atendidas por ele (`answered_by_user_id`).
 * As chamadas de outros moradores nunca aparecem, mesmo no mesmo
 * condomínio e unidade. A duração é o tempo de conversa
 * (`ended_at - answered_at`); chamadas nunca atendidas têm duração
 * nula. Só leitura; o RLS da tabela (`can_access_tenant`) limita
 * tudo ao tenant da sessão, e o filtro por utilizador limita ao
 * próprio morador.
 */
const CALL_HISTORY_SQL = `
  SELECT c.id AS id,
         c.visitor_display_name AS visitor_display_name,
         c.status AS status,
         c.end_reason AS end_reason,
         c.ring_started_at AS ring_started_at,
         c.answered_at AS answered_at,
         c.ended_at AS ended_at,
         CASE WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL
              THEN EXTRACT(EPOCH FROM (c.ended_at - c.answered_at))::int
              ELSE NULL END AS duration_seconds,
         u.code AS unit_code,
         u.block_label AS unit_block
    FROM moravoz_core.call_sessions c
    LEFT JOIN moravoz_core.units u
      ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
   WHERE c.tenant_id = $1
     AND (c.target_user_id = $2 OR c.answered_by_user_id = $2)
     AND c.status IN ('ended', 'canceled', 'missed')
   ORDER BY c.ring_started_at DESC
   LIMIT $3
`;

interface CallHistoryRow {
  readonly id: string;
  readonly visitor_display_name: string | null;
  readonly status: string;
  readonly end_reason: string | null;
  readonly ring_started_at: Date | string;
  readonly answered_at: Date | string | null;
  readonly ended_at: Date | string | null;
  readonly duration_seconds: number | null;
  readonly unit_code: string | null;
  readonly unit_block: string | null;
}

/** Ponto QR ativo preferido para a unidade (unit_direct antes de portaria geral). */
const QR_POINT_FOR_UNIT_SQL = `
  SELECT id AS id,
         default_gate_device_id AS default_gate_device_id
    FROM moravoz_core.qr_call_points
   WHERE tenant_id = $1
     AND status = 'active'
     AND ((point_scope = 'unit_direct' AND unit_id = $2)
          OR (point_scope = 'condominium_entrance' AND unit_id IS NULL))
   ORDER BY CASE WHEN point_scope = 'unit_direct' THEN 0 ELSE 1 END
   LIMIT 1
`;

/**
 * Chamadas WebRTC ao vivo (fluxo guest -> morador).
 *
 * - A criação é pública e parte de um convite válido (`GuestService`),
 *   como o pedido de visita: usa o pool global dedicado
 *   (`withGuestPublicOperation`) e guarda só o hash SHA-256 do token
 *   efémero de sessão do visitante.
 * - O atendimento e o encerramento pelo morador são autenticados e usam
 *   a validação de sessão compatível com o Neon
 *   (`AuthSessionService.withNeonValidatedSession`), igual a
 *   `GET /auth/me`: assinatura verificada localmente, vínculo ativo
 *   confirmado no banco e isolamento por RLS.
 * - As transições de estado são as da tabela `call_sessions`
 *   (triggers em `0002_invites_qr_calls_and_logs.sql`): `ringing` ->
 *   `answered` (com atendente) ou `ringing` -> `canceled` / `missed`,
 *   `answered` -> `ended`. O UPDATE é condicional ao estado atual, por
 *   isso dois moradores a atender ao mesmo tempo só conseguem um
 *   atendimento (o segundo recebe 409).
 * - O toque expira ao fim de 60 s (`markMissed`, chamado pelo gateway).
 */
@Injectable()
export class CallService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly guestService: GuestService,
  ) {}

  /**
   * Cria uma chamada em `ringing` a partir de um convite válido.
   * Com `residentUserId`, a chamada é dirigida a esse morador da
   * unidade (só ele atende — ver o trigger de `call_sessions`); sem
   * ele, a chamada vai para a unidade, como antes.
   * Com `unitId`, resolve-se a unidade do convite da portaria
   * (obrigatória aí; proibida divergir da unidade do convite de
   * unidade — ver `GuestService.resolveInvitationUnit`).
   */
  async createCall(
    token: string,
    visitorName: unknown,
    residentUserId?: unknown,
    unitId?: unknown,
  ): Promise<CallCreated> {
    if (!isValidVisitorName(visitorName)) {
      throw new BadRequestException(
        'Informe o seu nome (2 a 80 caracteres).',
      );
    }
    const name = (visitorName as string).trim();
    const invitation = await this.guestService.resolveInvitationUnit(
      token,
      unitId,
    );
    const targetUserId =
      residentUserId === undefined || residentUserId === null
        ? null
        : (residentUserId as string);
    if (
      targetUserId !== null &&
      !(await this.guestService.isUnitResident(
        invitation.tenantId,
        invitation.unitId,
        targetUserId,
      ))
    ) {
      throw new BadRequestException(
        'Morador inválido para esta unidade.',
      );
    }
    const guestSessionToken = generateGuestSessionToken();
    const roomId = generateWebrtcRoomId();
    const created = await this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const qrPoint = await executor.query(QR_POINT_FOR_UNIT_SQL, [
          invitation.tenantId,
          invitation.unitId,
        ]);
        const point = qrPoint.rows[0] as
          | { id: string; default_gate_device_id: string | null }
          | undefined;
        if (!point) {
          throw new ConflictException(
            'Não há ponto de chamada configurado para esta unidade.',
          );
        }
        const result = await executor.query(
          `INSERT INTO moravoz_core.call_sessions
             (tenant_id, qr_call_point_id, target_unit_id, target_user_id,
              guest_session_token_hash, webrtc_room_id, visitor_display_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, ring_started_at`,
          [
            invitation.tenantId,
            point.id,
            invitation.unitId,
            targetUserId,
            hashGuestSessionToken(guestSessionToken),
            roomId,
            name,
          ],
        );
        return result.rows[0] as { id: string; ring_started_at: Date | string };
      },
    );
    return {
      callId: created.id,
      roomId,
      guestSessionToken,
      tenantId: invitation.tenantId,
      visitorName: name,
      organizationName: invitation.organizationName,
      unitCode: invitation.unitCode,
      targetUnitId: invitation.unitId,
      targetUserId,
      status: 'ringing',
      createdAt: toIsoString(created.ring_started_at),
      ringTimeoutSeconds: Math.round(RING_TIMEOUT_MS / 1000),
    };
  }

  /** Encontra uma chamada pelo token efémero de sessão do visitante. */
  async findCallByGuestToken(guestToken: string): Promise<GuestCallLookup | null> {
    if (!isValidGuestSessionTokenFormat(guestToken)) {
      return null;
    }
    const tokenHash = hashGuestSessionToken(guestToken);
    const row = await this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(CALL_BY_GUEST_TOKEN_SQL, [tokenHash]);
        return (result.rows[0] as CallSessionRow | undefined) ?? null;
      },
    );
    if (!row) {
      return null;
    }
    return {
      callId: row.id,
      roomId: row.webrtc_room_id,
      tenantId: row.tenant_id,
      status: row.status,
      visitorName: row.visitor_display_name,
      unitCode: row.unit_code ?? '',
      unitBlock: row.unit_block,
      targetUnitId: row.target_unit_id,
      qrCallPointId: row.qr_call_point_id,
    };
  }

  /** Encontra uma chamada pelo id dentro do condomínio do morador. */
  async findCallForResident(
    rawToken: string,
    callId: string,
  ): Promise<GuestCallLookup | null> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(CALL_BY_ID_SQL, [
          session.tenantId,
          callId,
        ]);
        const row = result.rows[0] as CallSessionRow | undefined;
        if (!row) {
          return null;
        }
        return {
          callId: row.id,
          roomId: row.webrtc_room_id,
          tenantId: row.tenant_id,
          status: row.status,
          visitorName: row.visitor_display_name,
          unitCode: row.unit_code ?? '',
          unitBlock: row.unit_block,
          targetUnitId: row.target_unit_id,
          qrCallPointId: row.qr_call_point_id,
        };
      },
    );
  }

  /**
   * Histórico de chamadas do morador (`GET /mobile/calls/history`):
   * as chamadas terminadas que lhe pertencem — dirigidas a ele ou
   * atendidas por ele — mais recentes primeiro, até `limit`. Só
   * estados terminais: uma chamada ainda a tocar não é histórico.
   */
  async listCallHistory(
    rawToken: string,
    limit: number,
  ): Promise<CallHistoryEntry[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(CALL_HISTORY_SQL, [
          session.tenantId,
          session.userId,
          limit,
        ]);
        return (result.rows as CallHistoryRow[]).map((row) => ({
          callId: row.id,
          visitorName: row.visitor_display_name,
          outcome:
            row.status === 'ended'
              ? ('answered' as const)
              : row.status === 'missed'
                ? ('missed' as const)
                : ('canceled' as const),
          endReason: row.end_reason,
          unitCode: row.unit_code ?? '',
          unitBlock: row.unit_block,
          startedAt: toIsoString(row.ring_started_at),
          durationSeconds: row.duration_seconds,
        }));
      },
    );
  }

  /**
   * Atende uma chamada (`ringing` -> `answered`). A validação do papel
   * e da unidade do atendente é feita pelo trigger da tabela; a
   * concorrência é resolvida pelo UPDATE condicional ao estado
   * `ringing` (o segundo atendimento recebe 409).
   */
  async answerCall(
    rawToken: string,
    callId: string,
    deviceLabel?: unknown,
  ): Promise<AnsweredCall> {
    const label =
      typeof deviceLabel === 'string' && deviceLabel.trim().length >= 1
        ? deviceLabel.trim().slice(0, 80)
        : null;
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const membershipId = await this.findActiveMembershipId(
          executor,
          session,
        );
        const updated = await executor.query(
          `UPDATE moravoz_core.call_sessions
              SET status = 'answered',
                  answered_by_user_id = $3,
                  answered_by_membership_id = $4,
                  answered_at = now(),
                  answered_device_label = $5
            WHERE tenant_id = $1
              AND id = $2
              AND status = 'ringing'
            RETURNING id, webrtc_room_id, visitor_display_name`,
          [
            session.tenantId,
            callId,
            session.userId,
            membershipId,
            label,
          ],
        );
        const row = updated.rows[0] as
          | {
              id: string;
              webrtc_room_id: string;
              visitor_display_name: string | null;
            }
          | undefined;
        if (row) {
          const call = await this.readCallRow(executor, session.tenantId, callId);
          return {
            callId: row.id,
            roomId: row.webrtc_room_id,
            tenantId: session.tenantId,
            visitorName: row.visitor_display_name,
            unitCode: call?.unit_code ?? '',
            unitBlock: call?.unit_block ?? null,
            status: 'answered' as const,
          };
        }
        const current = await this.readCallRow(executor, session.tenantId, callId);
        if (!current) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        if (current.status === 'answered') {
          throw new ConflictException('A chamada já foi atendida.');
        }
        throw new ConflictException('A chamada já terminou.');
      },
    );
  }

  /** Encerra uma chamada pelo morador (`ringing` -> `canceled`, `answered` -> `ended`). */
  async endCallAsResident(
    rawToken: string,
    callId: string,
  ): Promise<EndedCall | null> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const current = await this.readCallRow(executor, session.tenantId, callId);
        if (!current) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        return this.transitionToEnded(executor, current, 'resident');
      },
    );
  }

  /** Encerra uma chamada pelo visitante (`ringing` -> `canceled`, `answered` -> `ended`). */
  async endCallAsGuest(
    guestToken: string,
    callId: string,
  ): Promise<EndedCall | null> {
    const call = await this.findCallByGuestToken(guestToken);
    if (!call || call.callId !== callId) {
      return null;
    }
    return this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const current = await this.readCallRow(executor, call.tenantId, callId);
        if (!current) {
          return null;
        }
        return this.transitionToEnded(executor, current, 'guest');
      },
    );
  }

  /**
   * Encerra uma chamada pelo id, sem token (operação de sistema).
   * Usado pelo gateway quando um participante desliga a ligação
   * WebSocket sem enviar `call-hangup`: a transição é a mesma de um
   * desligamento normal (`ringing` -> `canceled`, `answered` ->
   * `ended`), validada pelos triggers da tabela. Devolve a chamada
   * encerrada, ou `null` quando já estava num estado terminal.
   */
  async endCallById(
    callId: string,
    hungUpBy: 'guest' | 'resident',
  ): Promise<EndedCall | null> {
    return this.databaseAccessService.withCallSystemOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(
          `SELECT c.id AS id,
                  c.tenant_id AS tenant_id,
                  c.qr_call_point_id AS qr_call_point_id,
                  c.target_unit_id AS target_unit_id,
                  c.status AS status,
                  c.visitor_display_name AS visitor_display_name,
                  c.webrtc_room_id AS webrtc_room_id,
                  u.code AS unit_code,
                  u.block_label AS unit_block
             FROM moravoz_core.call_sessions c
             LEFT JOIN moravoz_core.units u
               ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
            WHERE c.id = $1`,
          [callId],
        );
        const current = result.rows[0] as CallSessionRow | undefined;
        if (!current) {
          return null;
        }
        return this.transitionToEnded(executor, current, hungUpBy);
      },
    );
  }

  /**
   * Marca uma chamada por atender como perdida (`ringing` -> `missed`,
   * `end_reason: 'timeout'`). Chamado pelo gateway quando o toque
   * expira. Devolve a chamada marcada, ou `null` quando já tinha
   * mudado de estado.
   */
  async markMissed(callId: string): Promise<EndedCall | null> {
    return this.databaseAccessService.withCallSystemOperation(
      async (executor: QueryExecutor) => {
        const updated = await executor.query(
          `UPDATE moravoz_core.call_sessions
              SET status = 'missed',
                  ended_at = now(),
                  end_reason = 'timeout'
            WHERE id = $1
              AND status = 'ringing'
            RETURNING id, tenant_id, webrtc_room_id`,
          [callId],
        );
        const row = updated.rows[0] as
          | { id: string; tenant_id: string; webrtc_room_id: string }
          | undefined;
        if (!row) {
          return null;
        }
        return {
          callId: row.id,
          roomId: row.webrtc_room_id,
          tenantId: row.tenant_id,
          status: 'missed' as const,
          endReason: 'timeout' as const,
        };
      },
    );
  }

  private async readCallRow(
    executor: QueryExecutor,
    tenantId: string,
    callId: string,
  ): Promise<CallSessionRow | null> {
    const result = await executor.query(CALL_BY_ID_SQL, [tenantId, callId]);
    return (result.rows[0] as CallSessionRow | undefined) ?? null;
  }

  private async findActiveMembershipId(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<string> {
    const result = await executor.query(
      `SELECT id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND status = 'active'`,
      [session.tenantId, session.userId, session.role],
    );
    const row = result.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new NotFoundException('Chamada não encontrada.');
    }
    return row.id;
  }

  private async transitionToEnded(
    executor: QueryExecutor,
    current: CallSessionRow,
    hungUpBy: 'guest' | 'resident',
  ): Promise<EndedCall | null> {
    const transition = endTransitionFor(current.status, hungUpBy);
    if (!transition) {
      return null;
    }
    const updated = await executor.query(
      `UPDATE moravoz_core.call_sessions
          SET status = $3,
              ended_at = now(),
              end_reason = $4
        WHERE tenant_id = $1
          AND id = $2
          AND status = $5
        RETURNING id, webrtc_room_id`,
      [
        current.tenant_id,
        current.id,
        transition.status,
        transition.endReason,
        current.status,
      ],
    );
    const row = updated.rows[0] as
      | { id: string; webrtc_room_id: string }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      callId: row.id,
      roomId: row.webrtc_room_id,
      tenantId: current.tenant_id,
      status: transition.status,
      endReason: transition.endReason,
    };
  }
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
