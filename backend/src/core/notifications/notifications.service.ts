import { Injectable, NotFoundException } from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type { VerifiedAuthSession } from '../auth/auth.types';

/** Resultado da chamada recebida, como o app o mostra na lista. */
export type MobileNotificationOutcome =
  | 'ringing'
  | 'answered'
  | 'missed'
  | 'canceled';

/**
 * Entrada da lista de notificações guardadas do morador (`GET
 * /mobile/notifications`).
 *
 * - `outcome`: deriva-se em leitura do `status` de `call_sessions`
 *   (`ringing` -> `ringing`, `answered`/`ended` -> `answered`,
 *   `missed` -> `missed`, `canceled` -> `canceled`) — nunca é
 *   guardado, por isso está sempre atualizado sem escrita dupla: uma
 *   chamada ainda a tocar aparece como `ringing` e passa a
 *   `answered`/`missed`/`canceled` quando resolve.
 * - `visitorName`/`unitCode`/`organizationName`: cópia dos dados da
 *   chamada no momento do toque (o que o app mostra na lista).
 * - `readAt`: `null` enquanto a notificação está por ler.
 */
export interface MobileNotificationEntry {
  readonly id: string;
  readonly callId: string;
  readonly visitorName: string | null;
  readonly unitCode: string | null;
  readonly organizationName: string | null;
  readonly outcome: MobileNotificationOutcome;
  readonly deliveredAt: string;
  readonly readAt: string | null;
}

interface MobileNotificationRow {
  readonly id: string;
  readonly call_id: string;
  readonly visitor_name: string | null;
  readonly unit_code: string | null;
  readonly organization_name: string | null;
  readonly call_status: string;
  readonly delivered_at: Date | string;
  readonly read_at: Date | string | null;
  readonly unread_count: string | number;
}

/**
 * Lista de notificações guardadas do morador: só as chamadas
 * recebidas POR ELE — dirigidas a ele ou à sua unidade (o registo é
 * feito por morador em `PushService.sendIncomingCall`, na tabela
 * `moravoz_core.mobile_notifications`). As notificações de outros
 * moradores nunca aparecem, mesmo no mesmo condomínio e unidade. A
 * contagem de por ler (`unreadCount`) vem na mesma query. Só leitura;
 * o RLS da tabela (`can_access_tenant`) limita tudo ao tenant da
 * sessão, e o filtro por utilizador limita ao próprio morador.
 */
const LIST_NOTIFICATIONS_SQL = `
  SELECT n.id AS id,
         n.call_id AS call_id,
         n.visitor_name AS visitor_name,
         n.unit_code AS unit_code,
         n.organization_name AS organization_name,
         c.status AS call_status,
         n.delivered_at AS delivered_at,
         n.read_at AS read_at,
         COUNT(*) FILTER (WHERE n.read_at IS NULL) OVER () AS unread_count
    FROM moravoz_core.mobile_notifications n
    JOIN moravoz_core.call_sessions c
      ON c.tenant_id = n.tenant_id AND c.id = n.call_id
   WHERE n.tenant_id = $1
     AND n.user_id = $2
   ORDER BY n.delivered_at DESC
   LIMIT $3
`;

/**
 * Notificações guardadas da chamada recebida (lista "Notificações" do
 * app do morador).
 *
 * - A lista (`GET /mobile/notifications`) mostra as chamadas
 *   recebidas pelo morador, mais recentes primeiro, com o resultado
 *   derivado em leitura de `call_sessions` e a contagem de por ler.
 * - Marcar como lida (`POST /mobile/notifications/:id/read`) é
 *   idempotente: marcar duas vezes devolve sempre `{read: true}` e
 *   nunca falha por a notificação já estar lida; 404 quando a
 *   notificação não existe no condomínio do morador (ou não é dele —
 *   a resposta é a mesma, para não revelar notificações alheias).
 * - Marcar todas como lidas (`POST /mobile/notifications/read-all`)
 *   devolve quantas estavam por ler (`{read: <count>}`).
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly authSessionService: AuthSessionService,
  ) {}

  /** Lista as notificações do morador + contagem de por ler. */
  async listNotifications(
    rawToken: string,
    limit: number,
  ): Promise<{
    notifications: MobileNotificationEntry[];
    unreadCount: number;
  }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(LIST_NOTIFICATIONS_SQL, [
          session.tenantId,
          session.userId,
          limit,
        ]);
        const rows = result.rows as MobileNotificationRow[];
        const firstRow = rows[0];
        return {
          notifications: rows.map((row) => ({
            id: row.id,
            callId: row.call_id,
            visitorName: row.visitor_name,
            unitCode: row.unit_code,
            organizationName: row.organization_name,
            outcome: notificationOutcome(row.call_status),
            deliveredAt: toIsoString(row.delivered_at),
            readAt:
              row.read_at === null ? null : toIsoString(row.read_at),
          })),
          unreadCount:
            firstRow === undefined ? 0 : Number(firstRow.unread_count),
        };
      },
    );
  }

  /**
   * Marca uma notificação como lida. Idempotente: `read_at` só é
   * preenchido na primeira marcação (`COALESCE`) e o UPDATE conta a
   * linha mesmo já lida — por isso uma segunda marcação devolve
   * `{read: true}` em vez de 404.
   */
  async markRead(
    rawToken: string,
    notificationId: string,
  ): Promise<{ read: true }> {
    if (!isValidUuid(notificationId)) {
      throw new NotFoundException('Notificação não encontrada.');
    }
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(
          `UPDATE moravoz_core.mobile_notifications
              SET read_at = COALESCE(read_at, now())
            WHERE tenant_id = $1
              AND user_id = $2
              AND id = $3`,
          [session.tenantId, session.userId, notificationId],
        );
        if ((result.rowCount ?? 0) === 0) {
          throw new NotFoundException('Notificação não encontrada.');
        }
        return { read: true as const };
      },
    );
  }

  /**
   * Marca TODAS as notificações por ler do morador como lidas.
   * Devolve quantas estavam por ler (0 quando já estava tudo lido).
   */
  async markAllRead(
    rawToken: string,
  ): Promise<{ read: number }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(
          `UPDATE moravoz_core.mobile_notifications
              SET read_at = now()
            WHERE tenant_id = $1
              AND user_id = $2
              AND read_at IS NULL`,
          [session.tenantId, session.userId],
        );
        return { read: result.rowCount ?? 0 };
      },
    );
  }
}

/**
 * Resultado da chamada a partir do `status` de `call_sessions`
 * (CHECK em `0002_invites_qr_calls_and_logs.sql`: `ringing` |
 * `answered` | `canceled` | `missed` | `ended`). `ended` é uma
 * chamada atendida que terminou — tal como no histórico
 * (`CallService.listCallHistory`). Um estado desconhecido (nunca
 * acontece com o CHECK) mostra-se como `canceled` em vez de
 * rebentar a lista.
 */
function notificationOutcome(
  status: string,
): MobileNotificationOutcome {
  switch (status) {
    case 'ringing':
      return 'ringing';
    case 'answered':
    case 'ended':
      return 'answered';
    case 'missed':
      return 'missed';
    case 'canceled':
      return 'canceled';
    default:
      return 'canceled';
  }
}

function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
