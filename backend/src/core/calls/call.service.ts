import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
  RING_CANDIDATE_ROLES,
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
  /**
   * Morador-alvo de uma chamada dirigida (legado: páginas guest
   * antigas ainda podem dirigir a chamada a um morador). `null` =
   * chamada para a unidade: toca em todos os moradores da unidade
   * que podem atender (passo 5).
   */
  readonly targetUserId: string | null;
  /**
   * Quem recebe o toque (ids internos — o controlador retira este
   * campo da resposta ao visitante): o morador-alvo numa chamada
   * dirigida, ou todos os moradores da unidade com papel
   * `resident_owner`/`resident` numa chamada para a unidade.
   */
  readonly candidateUserIds: readonly string[];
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
  /** Morador-alvo (chamada dirigida legada); `null` = chamada para a unidade. */
  readonly targetUserId: string | null;
  /** Quem atendeu (só depois do atendimento); a sinalização do morador exige-o. */
  readonly answeredByUserId: string | null;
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
  /** Unidade chamada (para avisar quem estava a tocar). */
  readonly targetUnitId: string | null;
  /** Morador-alvo (chamada dirigida legada); `null` = chamada para a unidade. */
  readonly targetUserId: string | null;
}

/**
 * Resultado de uma recusa pelo morador (passo 5). Numa chamada para
 * a unidade com vários moradores a tocar, recusar só pára o toque
 * de quem recusou: a chamada continua a tocar nos outros
 * (`stillRinging: true`, `ended: null`) e só termina recusada
 * quando TODOS os que podiam atender recusaram — ou quando o
 * visitante cancela, alguém atende ou o toque expira. Com um só
 * morador (ou chamada dirigida), recusar termina logo a chamada,
 * como antes.
 */
export interface DeclineOutcome {
  /** A chamada encerrada, quando a recusa a terminou; `null` nos outros casos. */
  readonly ended: EndedCall | null;
  /** A recusa foi registada e a chamada continua a tocar nos outros moradores. */
  readonly stillRinging: boolean;
  /** Quem estava a tocar (para avisar os restantes quando termina). */
  readonly candidateUserIds: readonly string[];
  readonly tenantId: string;
  readonly roomId: string;
  readonly targetUnitId: string | null;
  readonly targetUserId: string | null;
}

/**
 * Resultado de guardar a foto do visitante
 * (`POST /guest/calls/:callId/photo`). `saved` quando esta foto
 * ficou gravada; `alreadySaved` quando a chamada já tinha foto
 * (repetir o envio é idempotente e nunca substitui a primeira).
 * Os dois a `false` quando a chamada nunca foi atendida — sem
 * atendimento não há foto, e o visitante nem fica a saber.
 */
export interface VisitorPhotoSaved {
  readonly saved: boolean;
  readonly alreadySaved: boolean;
}

/**
 * Tamanho máximo da foto do visitante (data URL JPEG): a página
 * guest captura com largura máxima de 480 px e qualidade ~0,72 —
 * dezenas de KB, um rosto reconhecível, não um cartaz. O CHECK do
 * banco (migration 0023) aceita até 300 000 caracteres, com folga
 * para o prefixo; aqui o limite é mais apertado de propósito.
 */
export const VISITOR_PHOTO_MAX_LENGTH = 200_000;

/**
 * Foto do visitante DESATIVADA por decisão do Marcio (2026-12-15):
 * "tirar a foto do visitante por enquanto, deixar para quando o
 * sistema estiver rodando". Com a flag desligada (padrão), nenhuma
 * foto nova é guardada e o histórico não expõe fotos existentes
 * (os dados antigos ficam no banco, sem apagar). Para reativar:
 * definir MORAVOZ_VISITOR_PHOTO_ENABLED=true no backend e voltar a
 * capturar na página guest / exibir no app.
 */
export const VISITOR_PHOTO_ENABLED =
  process.env.MORAVOZ_VISITOR_PHOTO_ENABLED === 'true';

const VISITOR_PHOTO_PATTERN =
  /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Valida a foto do visitante enviada pela página guest: só JPEG
 * embutido (o formato da captura), base64 bem formado e bytes que
 * começam mesmo por um cabeçalho JPEG (FF D8). Qualquer outra
 * coisa — PNG, URL http, texto arbitrário, foto grande demais —
 * responde 400 e nada é gravado.
 */
export function validateVisitorPhotoDataUrl(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestException('A foto do visitante precisa ser texto.');
  }
  const trimmed = value.trim();
  if (trimmed.length > VISITOR_PHOTO_MAX_LENGTH) {
    throw new BadRequestException(
      `A foto do visitante é grande demais (máx. ${VISITOR_PHOTO_MAX_LENGTH}).`,
    );
  }
  const match = VISITOR_PHOTO_PATTERN.exec(trimmed);
  if (!match) {
    throw new BadRequestException(
      'A foto do visitante precisa ser um JPEG embutido (data:image/jpeg;base64,…).',
    );
  }
  const base64 = match[1] as string;
  if (base64.length < 1000 || base64.length % 4 !== 0) {
    throw new BadRequestException('A foto do visitante está incompleta.');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 500 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new BadRequestException(
      'A foto do visitante não é um JPEG válido.',
    );
  }
  return trimmed;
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
 * - `visitorPhotoDataUrl`: foto do visitante capturada na página
 *   guest quando a chamada foi atendida (migration 0023), embutida
 *   como data URL JPEG. `null` sem foto (câmara negada, chamada
 *   nunca atendida ou registo anterior à foto). Só viaja neste
 *   payload autenticado — nunca num URL público.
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
  /** Foto do visitante (data URL JPEG) ou `null` sem foto. */
  readonly visitorPhotoDataUrl: string | null;
  /**
   * A chamada tocou na unidade toda (passo 5), em vez de dirigida a
   * um morador. Quem atendeu fica registado em
   * `answered_by_user_id` na tabela; no histórico do próprio
   * morador, uma chamada da unidade só aparece quando foi ele que
   * atendeu (os outros moradores veem o evento na lista de
   * notificações, não no histórico).
   */
  readonly rangUnit: boolean;
}

/** Linha de `call_sessions` lida do banco (só os campos necessários). */
interface CallSessionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly qr_call_point_id: string;
  readonly target_unit_id: string | null;
  readonly target_user_id: string | null;
  readonly answered_by_user_id: string | null;
  readonly status: string;
  readonly visitor_display_name: string | null;
  readonly webrtc_room_id: string;
  readonly unit_code: string | null;
  readonly unit_block: string | null;
}

/** Vínculo ativo da sessão (o que fica registado como atendente). */
interface ActiveMembership {
  readonly id: string;
  readonly role: string;
  readonly unitId: string | null;
}

const CALL_BY_ID_SQL = `
  SELECT c.id AS id,
         c.tenant_id AS tenant_id,
         c.qr_call_point_id AS qr_call_point_id,
         c.target_unit_id AS target_unit_id,
         c.target_user_id AS target_user_id,
         c.answered_by_user_id AS answered_by_user_id,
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
         c.target_user_id AS target_user_id,
         c.answered_by_user_id AS answered_by_user_id,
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
         c.visitor_photo_data_url AS visitor_photo_data_url,
         c.status AS status,
         c.end_reason AS end_reason,
         c.target_user_id AS target_user_id,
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
  readonly visitor_photo_data_url: string | null;
  readonly status: string;
  readonly end_reason: string | null;
  readonly target_user_id: string | null;
  readonly ring_started_at: Date | string;
  readonly answered_at: Date | string | null;
  readonly ended_at: Date | string | null;
  readonly duration_seconds: number | null;
  readonly unit_code: string | null;
  readonly unit_block: string | null;
}

/**
 * Chamada recente do imóvel, para o painel de gestão
 * (`GET /tenant/calls`) e o detalhe do imóvel do dono
 * (`GET /admin/organizations/:id/calls`): as chamadas terminadas
 * do imóvel, mais recentes primeiro, com quem atendeu e a foto do
 * visitante quando existe. É a mesma leitura nos dois painéis —
 * muda só quem a pede (administrador/síndico/técnico do imóvel, ou
 * o dono); o isolamento vem da sessão de quem chama e do filtro
 * por tenant aqui.
 */
export interface RecentCallEntry {
  readonly callId: string;
  readonly visitorName: string | null;
  readonly outcome: CallHistoryOutcome;
  readonly endReason: string | null;
  readonly unitCode: string;
  readonly unitBlock: string | null;
  readonly startedAt: string;
  readonly durationSeconds: number | null;
  /** Nome de quem atendeu; `null` quando ninguém atendeu. */
  readonly answeredByName: string | null;
  /** Foto do visitante (data URL JPEG) ou `null` sem foto. */
  readonly visitorPhotoDataUrl: string | null;
}

const RECENT_CALLS_SQL = `
  SELECT c.id AS id,
         c.visitor_display_name AS visitor_display_name,
         c.visitor_photo_data_url AS visitor_photo_data_url,
         c.status AS status,
         c.end_reason AS end_reason,
         c.ring_started_at AS ring_started_at,
         c.answered_at AS answered_at,
         c.ended_at AS ended_at,
         CASE WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL
              THEN EXTRACT(EPOCH FROM (c.ended_at - c.answered_at))::int
              ELSE NULL END AS duration_seconds,
         u.code AS unit_code,
         u.block_label AS unit_block,
         au.full_name AS answered_by_name
    FROM moravoz_core.call_sessions c
    LEFT JOIN moravoz_core.units u
      ON u.tenant_id = c.tenant_id AND u.id = c.target_unit_id
    LEFT JOIN moravoz_core.users au
      ON au.id = c.answered_by_user_id
   WHERE c.tenant_id = $1
     AND c.status IN ('ended', 'canceled', 'missed')
   ORDER BY c.ring_started_at DESC
   LIMIT $2
`;

interface RecentCallRow {
  readonly id: string;
  readonly visitor_display_name: string | null;
  readonly visitor_photo_data_url: string | null;
  readonly status: string;
  readonly end_reason: string | null;
  readonly ring_started_at: Date | string;
  readonly answered_at: Date | string | null;
  readonly ended_at: Date | string | null;
  readonly duration_seconds: number | null;
  readonly unit_code: string | null;
  readonly unit_block: string | null;
  readonly answered_by_name: string | null;
}

/**
 * Lê as chamadas recentes de UM imóvel dentro da transação de quem
 * chama (sessão do painel de gestão ou do dono — o tenant nunca vem
 * do pedido no caminho do painel; no caminho do dono vem do URL e
 * é validado lá). Só estados terminais: chamada a tocar ou em
 * curso não é histórico.
 */
export async function listRecentCallsForTenant(
  executor: QueryExecutor,
  tenantId: string,
  limit: number,
): Promise<RecentCallEntry[]> {
  const result = await executor.query(RECENT_CALLS_SQL, [tenantId, limit]);
  return (result.rows as RecentCallRow[]).map((row) => ({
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
    answeredByName: row.answered_by_name,
    visitorPhotoDataUrl: VISITOR_PHOTO_ENABLED ? row.visitor_photo_data_url : null,
  }));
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
  /**
   * Recusas registadas por chamada a tocar na unidade (passo 5):
   * quem já recusou, para a chamada só terminar recusada quando
   * todos os que podiam atender recusarem. Em memória, como os
   * temporizadores de toque do gateway (instância única): um
   * reinício perde as recusas registadas e a chamada expira pelo
   * timeout de toque — nunca fica a tocar para sempre.
   */
  private readonly declinesByCallId = new Map<string, Set<string>>();

  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly guestService: GuestService,
  ) {}

  /**
   * Cria uma chamada em `ringing` a partir de um convite válido.
   * Sem `residentUserId` (o fluxo atual, passo 5), a chamada é para
   * a UNIDADE: toca em todos os moradores da unidade que podem
   * atender (`resident_owner`/`resident` ativos) e quem atender
   * primeiro fica com ela. Unidade sem nenhum morador disponível
   * responde 409 legível em vez de tocar para ninguém. Com
   * `residentUserId` (páginas guest antigas), a chamada continua
   * dirigida a esse morador da unidade, como antes.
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
    // Quem recebe o toque: o alvo, numa chamada dirigida legada; ou
    // todos os moradores da unidade que podem atender, numa chamada
    // para a unidade. Sem ninguém disponível, a chamada nem nasce —
    // o visitante vê o estado claro em vez de esperar por ninguém.
    const candidateUserIds =
      targetUserId !== null
        ? [targetUserId]
        : await this.guestService.listRingCandidateUserIds(
            invitation.tenantId,
            invitation.unitId,
          );
    if (candidateUserIds.length === 0) {
      throw new ConflictException(
        'Não há moradores disponíveis nesta unidade no momento.',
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
      candidateUserIds,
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
      targetUserId: row.target_user_id,
      answeredByUserId: row.answered_by_user_id,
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
          targetUserId: row.target_user_id,
          answeredByUserId: row.answered_by_user_id,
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
          visitorPhotoDataUrl: VISITOR_PHOTO_ENABLED ? row.visitor_photo_data_url : null,
          rangUnit: row.target_user_id === null,
        }));
      },
    );
  }

  /**
   * Atende uma chamada (`ringing` -> `answered`). Numa chamada para
   * a unidade (passo 5), só atende quem estava a tocar: vínculo
   * ativo na unidade chamada com papel `resident_owner`/`resident`
   * — dependente, morador de outra unidade e gestão não atendem
   * (403). Numa chamada dirigida legada, só o morador-alvo (o
   * trigger da tabela também o impõe). A concorrência entre dois
   * moradores a atender ao mesmo tempo é resolvida pelo UPDATE
   * condicional ao estado `ringing`: exatamente um ganha e o outro
   * recebe 409 "já foi atendida" — a reivindicação é atómica no
   * banco, antes de qualquer negociação de mídia.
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
        const current = await this.readCallRow(
          executor,
          session.tenantId,
          callId,
        );
        if (!current) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        const membership = await this.findActiveMembership(
          executor,
          session,
        );
        this.assertCanAnswer(current, session, membership);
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
            membership.id,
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
          this.declinesByCallId.delete(callId);
          return {
            callId: row.id,
            roomId: row.webrtc_room_id,
            tenantId: session.tenantId,
            visitorName: row.visitor_display_name,
            unitCode: current.unit_code ?? '',
            unitBlock: current.unit_block ?? null,
            status: 'answered' as const,
          };
        }
        const after = await this.readCallRow(executor, session.tenantId, callId);
        if (!after) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        if (after.status === 'answered') {
          throw new ConflictException('A chamada já foi atendida.');
        }
        throw new ConflictException('A chamada já terminou.');
      },
    );
  }

  /**
   * Quem pode atender: chamada dirigida legada, só o alvo; chamada
   * para a unidade, só quem estava a tocar (vínculo da sessão na
   * unidade chamada, papel de morador que abre o portão). O vínculo
   * da sessão é o que fica registado como atendente, por isso é ele
   * que tem de pertencer à unidade — o app entra como morador
   * (passo 1), por isso o vínculo certo é o da sessão.
   */
  private assertCanAnswer(
    call: CallSessionRow,
    session: VerifiedAuthSession,
    membership: ActiveMembership,
  ): void {
    if (call.target_user_id !== null) {
      if (call.target_user_id !== session.userId) {
        throw new ForbiddenException(
          'Esta chamada é para outro morador.',
        );
      }
      return;
    }
    if (
      membership.unitId !== call.target_unit_id ||
      !(RING_CANDIDATE_ROLES as readonly string[]).includes(membership.role)
    ) {
      throw new ForbiddenException(
        'Esta chamada é para os moradores da unidade.',
      );
    }
  }

  /**
   * Recusa uma chamada a tocar (passo 5). Quem pode recusar é quem
   * estava a tocar: o alvo, numa chamada dirigida legada; um
   * morador da unidade com papel de atendimento, numa chamada para
   * a unidade. Morador de outra unidade responde 403 — recusar a
   * chamada dos outros nunca a termina.
   *
   * Com vários moradores a tocar, a recusa só pára o toque de quem
   * recusou (`stillRinging`); a chamada termina recusada quando
   * todos recusaram. Com um só, termina logo, como antes. Se outro
   * morador já atendeu, recusar é idempotente (`ended: null`,
   * `stillRinging: false`) — o botão Recusar da notificação pode
   * chegar depois do atendimento e nunca derruba a conversa.
   */
  async declineCall(
    rawToken: string,
    callId: string,
  ): Promise<DeclineOutcome> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) =>
        this.declineWithin(executor, session, callId),
    );
  }

  /**
   * Desliga uma chamada pelo morador: a tocar, equivale a recusar
   * (com vários a tocar, só pára o toque de quem desligou);
   * atendida, só quem atendeu desliga (`answered` -> `ended`).
   * Devolve a chamada encerrada, ou `null` quando continua a tocar
   * nos outros ou já tinha terminado.
   */
  async endCallAsResident(
    rawToken: string,
    callId: string,
  ): Promise<EndedCall | null> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const current = await this.readCallRow(
          executor,
          session.tenantId,
          callId,
        );
        if (!current) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        if (current.status === 'ringing') {
          const outcome = await this.declineWithin(
            executor,
            session,
            callId,
            current,
          );
          return outcome.ended;
        }
        if (
          current.status === 'answered' &&
          current.answered_by_user_id !== session.userId
        ) {
          throw new ForbiddenException(
            'Só quem atendeu pode encerrar a chamada.',
          );
        }
        return this.transitionToEnded(executor, current, 'resident');
      },
    );
  }

  private async declineWithin(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
    callId: string,
    knownCurrent?: CallSessionRow,
  ): Promise<DeclineOutcome> {
    const current =
      knownCurrent ??
      (await this.readCallRow(executor, session.tenantId, callId));
    if (!current) {
      throw new NotFoundException('Chamada não encontrada.');
    }
    const base = {
      tenantId: current.tenant_id,
      roomId: current.webrtc_room_id,
      targetUnitId: current.target_unit_id,
      targetUserId: current.target_user_id,
    };
    if (current.status !== 'ringing') {
      // Já atendida por outro morador ou terminada: recusar não faz
      // nada (idempotente) e nunca derruba a conversa.
      return { ended: null, stillRinging: false, candidateUserIds: [], ...base };
    }
    const membership = await this.findActiveMembership(executor, session);
    this.assertCanAnswer(current, session, membership);
    const candidateUserIds =
      current.target_user_id !== null
        ? [current.target_user_id]
        : current.target_unit_id !== null
          ? await this.guestService.listRingCandidateUserIds(
              current.tenant_id,
              current.target_unit_id,
            )
          : [session.userId];
    const declined = this.declinesByCallId.get(callId) ?? new Set<string>();
    declined.add(session.userId);
    this.declinesByCallId.set(callId, declined);
    const everyoneDeclined = candidateUserIds.every((userId) =>
      declined.has(userId),
    );
    if (!everyoneDeclined) {
      return {
        ended: null,
        stillRinging: true,
        candidateUserIds,
        ...base,
      };
    }
    const ended = await this.transitionToEnded(executor, current, 'resident');
    return {
      ended,
      stillRinging: false,
      candidateUserIds,
      ...base,
    };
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
   * Guarda a foto do visitante na chamada
   * (`POST /guest/calls/:callId/photo`): a página guest captura um
   * fotograma da própria câmara quando a chamada é atendida e
   * envia-o com o token efémero da sessão — o mesmo que autentica
   * a sinalização. A foto fica ligada ao registo da chamada
   * (migration 0023) e só aparece no histórico de quem pertence ao
   * imóvel.
   *
   * Guardas, todas no mesmo UPDATE condicional:
   * - o token tem de ser o da chamada (hash SHA-256 guardado);
   * - a chamada tem de ter sido atendida (`answered_at` preenchido)
   *   — sem atendimento não há foto, mesmo que o envio chegue
   *   depois de desligar;
   * - só a primeira foto fica (`visitor_photo_data_url IS NULL`):
   *   repetir o envio é idempotente e nunca substitui a guardada
   *   (o trigger da tabela também o impõe).
   * Token/chamada que não batem respondem 404 genérico, sem
   * revelar se a chamada existe. Foto inválida responde 400 antes
   * de tocar no banco. Uma falha aqui nunca afeta a chamada — a
   * página guest ignora o resultado.
   */
  async saveVisitorPhoto(
    guestToken: unknown,
    callId: string,
    photoDataUrl: unknown,
  ): Promise<VisitorPhotoSaved> {
    if (!VISITOR_PHOTO_ENABLED) {
      return { saved: false, alreadySaved: false };
    }
    const photo = validateVisitorPhotoDataUrl(photoDataUrl);
    if (
      typeof guestToken !== 'string' ||
      !isValidGuestSessionTokenFormat(guestToken)
    ) {
      throw new NotFoundException('Chamada não encontrada.');
    }
    const tokenHash = hashGuestSessionToken(guestToken);
    return this.databaseAccessService.withGuestPublicOperation(
      async (executor: QueryExecutor) => {
        const updated = await executor.query(
          `UPDATE moravoz_core.call_sessions
              SET visitor_photo_data_url = $3,
                  visitor_photo_captured_at = now()
            WHERE id = $1
              AND guest_session_token_hash = $2
              AND answered_at IS NOT NULL
              AND visitor_photo_data_url IS NULL
            RETURNING id`,
          [callId, tokenHash, photo],
        );
        if (updated.rows[0]) {
          return { saved: true, alreadySaved: false };
        }
        const current = await executor.query(
          `SELECT answered_at, visitor_photo_data_url
             FROM moravoz_core.call_sessions
            WHERE id = $1
              AND guest_session_token_hash = $2`,
          [callId, tokenHash],
        );
        const row = current.rows[0] as
          | {
              answered_at: Date | string | null;
              visitor_photo_data_url: string | null;
            }
          | undefined;
        if (!row) {
          throw new NotFoundException('Chamada não encontrada.');
        }
        return {
          saved: false,
          alreadySaved: row.visitor_photo_data_url !== null,
        };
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
                  c.target_user_id AS target_user_id,
                  c.answered_by_user_id AS answered_by_user_id,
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
            RETURNING id, tenant_id, webrtc_room_id, target_unit_id, target_user_id`,
          [callId],
        );
        const row = updated.rows[0] as
          | {
              id: string;
              tenant_id: string;
              webrtc_room_id: string;
              target_unit_id: string | null;
              target_user_id: string | null;
            }
          | undefined;
        if (!row) {
          return null;
        }
        this.declinesByCallId.delete(callId);
        return {
          callId: row.id,
          roomId: row.webrtc_room_id,
          tenantId: row.tenant_id,
          status: 'missed' as const,
          endReason: 'timeout' as const,
          targetUnitId: row.target_unit_id,
          targetUserId: row.target_user_id,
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

  private async findActiveMembership(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<ActiveMembership> {
    const result = await executor.query(
      `SELECT id, role, unit_id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND status = 'active'`,
      [session.tenantId, session.userId, session.role],
    );
    const row = result.rows[0] as
      | { id: string; role: string; unit_id: string | null }
      | undefined;
    if (!row) {
      throw new NotFoundException('Chamada não encontrada.');
    }
    return { id: row.id, role: row.role, unitId: row.unit_id };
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
    this.declinesByCallId.delete(current.id);
    return {
      callId: row.id,
      roomId: row.webrtc_room_id,
      tenantId: current.tenant_id,
      status: transition.status,
      endReason: transition.endReason,
      targetUnitId: current.target_unit_id,
      targetUserId: current.target_user_id,
    };
  }
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
