import { Injectable } from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type { VerifiedAuthSession } from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import type { CallCreated } from '../calls/call.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import {
  FirebaseMessagingService,
  type IncomingCallPush,
} from './firebase-messaging.service';
import type { PushTokenInput } from './push-token';

/** Resultado do envio push de uma chamada recebida. */
export interface IncomingCallPushReport {
  /** Tokens encontrados para o morador-alvo (ou da unidade). */
  readonly tokensFound: number;
  /** Envios aceites pelo Firebase. */
  readonly sent: number;
  /** Envios recusados pelo Firebase. */
  readonly failed: number;
  /** Tokens inválidos apagados da tabela. */
  readonly invalidTokensRemoved: number;
}

/**
 * Destinatários da notificação guardada: só o morador-alvo quando a
 * chamada é dirigida; quando não é (chamada para a unidade, sem
 * `targetUserId`), todos os moradores da unidade que recebem o
 * toque (passo 5: vínculo ativo, papel `resident_owner`/`resident`,
 * utilizador ativo — dependentes e gestão não tocam) — os mesmos
 * que recebem o push. O registo é idempotente:
 * o índice único `(tenant_id, call_id, user_id)` impede duplicar a
 * notificação de uma chamada reenviada. O `ON CONFLICT` é SEM lista
 * de colunas: a inferência (`ON CONFLICT (colunas)`) exige SELECT na
 * tabela, privilégio que o pool `moravoz_global_admin` NÃO tem por
 * desenho da migração 0015 (INSERT-only; SELECT+UPDATE são do
 * `moravoz_app`) — com a lista, cada chamada falhava o registo com
 * `permission denied for table mobile_notifications`. Sem a lista, o
 * `DO NOTHING` usa o único índice único da tabela como árbitro, por
 * isso a idempotência mantém-se.
 */
const RECORD_NOTIFICATION_SQL = `
  INSERT INTO moravoz_core.mobile_notifications
    (tenant_id, user_id, call_id, visitor_name, unit_code, organization_name)
  SELECT $1, r.user_id, $4, $5, $6, $7
    FROM (
      SELECT $2::uuid AS user_id
       WHERE $2::uuid IS NOT NULL
      UNION
      SELECT m.user_id
        FROM moravoz_core.organization_memberships m
        JOIN moravoz_core.users u ON u.id = m.user_id
       WHERE m.tenant_id = $1
         AND $2::uuid IS NULL
         AND m.unit_id = $3
         AND m.status = 'active'
         AND u.status = 'active'
         AND m.role IN ('resident_owner', 'resident')
    ) r
  ON CONFLICT DO NOTHING
`;

/**
 * Tokens FCM para os quais a chamada é dirigida: só o morador-alvo
 * quando a chamada é dirigida; quando não é (chamada para a unidade,
 * sem `targetUserId`), todos os moradores da unidade que recebem o
 * toque (passo 5) — os mesmos que recebem o `incoming-call` por
 * Socket.IO nas suas salas de utilizador. `$4` exclui um utilizador
 * (quem atendeu, no push que apaga o toque dos outros); `null` não
 * exclui ninguém.
 *
 * Seletor de imóvel: a linha do token guarda o tenant da sessão em
 * que o aparelho registou por último — quem está no modo casa de
 * temporada tem o token registado nesse tenant, e a chamada da
 * residência tem de tocar na mesma. Por isso a procura de tokens
 * NÃO filtra por `p.tenant_id`: filtra só pelos CANDIDATOS da
 * chamada, e a seleção de candidatos continua presa ao tenant da
 * chamada (`$1` no subquery de vínculos; na chamada dirigida, o
 * `targetUserId` foi validado como morador desse tenant na criação
 * da chamada). Nenhum token de quem não é candidato desta chamada
 * é lido — não há fuga entre imóveis, só o mesmo aparelho a tocar
 * para os imóveis do próprio morador.
 */
const TOKENS_FOR_CALL_SQL = `
  SELECT DISTINCT p.token AS token
    FROM moravoz_core.push_tokens p
   WHERE ($4::uuid IS NULL OR p.user_id <> $4)
     AND (
       ($2::uuid IS NOT NULL AND p.user_id = $2)
       OR ($2::uuid IS NULL AND p.user_id IN (
         SELECT m.user_id
           FROM moravoz_core.organization_memberships m
           JOIN moravoz_core.users u ON u.id = m.user_id
          WHERE m.tenant_id = $1
            AND m.unit_id = $3
            AND m.status = 'active'
            AND u.status = 'active'
            AND m.role IN ('resident_owner', 'resident')
       ))
     )
`;

/**
 * Tokens push (FCM) dos moradores e envio da chamada recebida.
 *
 * - O registo (`POST /mobile/push-token`) e a remoção (logout) correm
 *   sob a sessão validada do morador (`withNeonValidatedSession`, pool
 *   `moravoz_app` com RLS do tenant): o `user_id` guardado é sempre o
 *   da sessão, nunca o do corpo. Um token que muda de conta muda de
 *   dono no upsert (`ON CONFLICT (token) DO UPDATE`).
 * - O envio corre no `POST /guest/calls`, a seguir à criação da
 *   chamada e ao toque por Socket.IO: lê os tokens do morador-alvo
 *   pelo pool administrativo global (`withCallSystemOperation`) e
 *   envia a mensagem `data` pelo Firebase. Nunca lança nem atrasa a
 *   resposta da criação da chamada — sem FCM configurado, sem tokens
 *   ou com o Firebase em baixo, a chamada continua só por Socket.IO.
 * - Os tokens que o Firebase diz que já não existem são apagados,
 *   para o envio seguinte não tentar outra vez.
 */
@Injectable()
export class PushService {
  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    private readonly firebaseMessagingService: FirebaseMessagingService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Regista (ou atualiza) o token FCM do aparelho do morador. */
  async registerToken(
    rawToken: string,
    input: PushTokenInput,
  ): Promise<{ registered: true }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        await executor.query(
          `INSERT INTO moravoz_core.push_tokens
             (tenant_id, user_id, token, platform)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (token) DO UPDATE SET
             tenant_id = EXCLUDED.tenant_id,
             user_id = EXCLUDED.user_id,
             platform = EXCLUDED.platform,
             updated_at = now()`,
          [session.tenantId, session.userId, input.token, input.platform],
        );
        return { registered: true as const };
      },
    );
  }

  /**
   * Apaga o token push do morador. Com `token`, apaga só esse aparelho;
   * sem ele (logout), apaga TODOS os tokens do utilizador. Sem filtro
   * de tenant (seletor de imóvel): a linha pode estar registada no
   * tenant de outra sessão do mesmo utilizador, e o logout tem de a
   * apagar na mesma — o âmbito é o `user_id` da sessão validada,
   * nunca o de outra pessoa.
   */
  async unregisterToken(
    rawToken: string,
    token?: string,
  ): Promise<{ removed: boolean }> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result =
          token === undefined
            ? await executor.query(
                `DELETE FROM moravoz_core.push_tokens
                  WHERE user_id = $1`,
                [session.userId],
              )
            : await executor.query(
                `DELETE FROM moravoz_core.push_tokens
                  WHERE user_id = $1
                    AND token = $2`,
                [session.userId, token],
              );
        return { removed: (result.rowCount ?? 0) > 0 };
      },
    );
  }

  /**
   * Envia o push da chamada recebida ao morador-alvo (ou à unidade).
   * Fail-safe: nunca lança — qualquer falha (sem FCM, sem tokens,
   * Firebase em baixo) devolve um relatório com zero envios e a
   * chamada continua por Socket.IO.
   *
   * Antes do envio, regista a notificação guardada da chamada
   * (`recordIncomingCall`): uma linha por morador que recebeu o
   * toque, mesmo sem token FCM — a notificação é o evento da chamada
   * recebida, não só o push. O registo é fail-safe como o envio: uma
   * falha aqui nunca impede o push nem a chamada.
   */
  async sendIncomingCall(
    call: CallCreated,
  ): Promise<IncomingCallPushReport> {
    const empty: IncomingCallPushReport = {
      tokensFound: 0,
      sent: 0,
      failed: 0,
      invalidTokensRemoved: 0,
    };
    try {
      const notificationsRecorded = await this.recordIncomingCall(call);
      const tokens = await this.findTokensForCall(
        call.tenantId,
        call.targetUserId,
        call.targetUnitId,
      );
      if (tokens.length === 0) {
        return empty;
      }
      const push: IncomingCallPush = {
        tenantId: call.tenantId,
        callId: call.callId,
        roomId: call.roomId,
        visitorName: call.visitorName,
        unitCode: call.unitCode,
        organizationName: call.organizationName,
        targetUserId: call.targetUserId,
        createdAt: call.createdAt,
      };
      const result =
        await this.firebaseMessagingService.sendIncomingCallMessage(
          tokens,
          push,
        );
      let invalidTokensRemoved = 0;
      if (result.invalidTokens.length > 0) {
        invalidTokensRemoved = await this.removeTokens(
          result.invalidTokens,
        );
      }
      this.logger.info('PushService', 'Push da chamada recebida enviado', {
        callId: call.callId,
        tokensFound: tokens.length,
        sent: result.successCount,
        failed: result.failureCount,
        invalidTokensRemoved,
        notificationsRecorded,
      });
      return {
        tokensFound: tokens.length,
        sent: result.successCount,
        failed: result.failureCount,
        invalidTokensRemoved,
      };
    } catch {
      this.logger.warn(
        'PushService',
        'Falha ao enviar o push da chamada (a chamada continua por Socket.IO).',
        { callId: call.callId },
      );
      return empty;
    }
  }

  /**
   * Regista a notificação guardada da chamada recebida: uma linha em
   * `moravoz_core.mobile_notifications` por morador que recebeu o
   * toque — o morador-alvo quando a chamada é dirigida, ou cada
   * membro ativo da unidade quando não é. O registo NÃO depende de
   * haver token FCM: o morador sem aparelho registado também vê a
   * chamada na lista de notificações. Fail-safe: nunca lança — uma
   * falha aqui (banco em baixo, tabela por aplicar) só perde o
   * registo; o push e a chamada continuam. Devolve quantas linhas
   * foram inseridas (0 quando a chamada já tinha sido registada —
   * o `ON CONFLICT DO NOTHING` impede duplicar).
   */
  private async recordIncomingCall(call: CallCreated): Promise<number> {
    try {
      const recorded =
        await this.databaseAccessService.withCallSystemOperation(
          async (executor: QueryExecutor) => {
            const result = await executor.query(RECORD_NOTIFICATION_SQL, [
              call.tenantId,
              call.targetUserId,
              call.targetUnitId,
              call.callId,
              call.visitorName,
              call.unitCode,
              call.organizationName,
            ]);
            return result.rowCount ?? 0;
          },
        );
      return recorded;
    } catch {
      this.logger.warn(
        'PushService',
        'Falha ao registrar a notificação guardada da chamada (o push continua).',
        { callId: call.callId },
      );
      return 0;
    }
  }

  /**
   * Apaga o toque nos moradores que ainda estavam a tocar quando a
   * chamada resolveu (passo 5): um atendeu (`answered`, sem enviar
   * a quem atendeu), o visitante cancelou (`canceled`) ou o toque
   * expirou (`missed`). Envia a mensagem `incoming-call-canceled`
   * aos mesmos destinatários do toque, menos `excludeUserId`.
   * Fail-safe como o envio da chamada: nunca lança.
   */
  async sendCallResolved(resolved: {
    readonly callId: string;
    readonly tenantId: string;
    readonly targetUnitId: string | null;
    readonly targetUserId: string | null;
    readonly status: string;
    readonly excludeUserId?: string | null;
  }): Promise<IncomingCallPushReport> {
    const empty: IncomingCallPushReport = {
      tokensFound: 0,
      sent: 0,
      failed: 0,
      invalidTokensRemoved: 0,
    };
    try {
      if (resolved.targetUserId === null && resolved.targetUnitId === null) {
        return empty;
      }
      const tokens = await this.findTokensForCall(
        resolved.tenantId,
        resolved.targetUserId,
        resolved.targetUnitId ?? '',
        resolved.excludeUserId ?? null,
      );
      if (tokens.length === 0) {
        return empty;
      }
      const result =
        await this.firebaseMessagingService.sendCallResolvedMessage(tokens, {
          callId: resolved.callId,
          status: resolved.status,
        });
      let invalidTokensRemoved = 0;
      if (result.invalidTokens.length > 0) {
        invalidTokensRemoved = await this.removeTokens(
          result.invalidTokens,
        );
      }
      this.logger.info('PushService', 'Push de chamada resolvida enviado', {
        callId: resolved.callId,
        status: resolved.status,
        tokensFound: tokens.length,
        sent: result.successCount,
        failed: result.failureCount,
        invalidTokensRemoved,
      });
      return {
        tokensFound: tokens.length,
        sent: result.successCount,
        failed: result.failureCount,
        invalidTokensRemoved,
      };
    } catch {
      this.logger.warn(
        'PushService',
        'Falha ao enviar o push de chamada resolvida (o toque expira sozinho).',
        { callId: resolved.callId },
      );
      return empty;
    }
  }

  /** Tokens FCM do morador-alvo (ou da unidade) para esta chamada. */
  async findTokensForCall(
    tenantId: string,
    targetUserId: string | null,
    targetUnitId: string,
    excludeUserId: string | null = null,
  ): Promise<readonly string[]> {
    return this.databaseAccessService.withCallSystemOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(TOKENS_FOR_CALL_SQL, [
          tenantId,
          targetUserId,
          targetUnitId,
          excludeUserId,
        ]);
        return (result.rows as unknown as readonly { token: string }[]).map(
          (row) => row.token,
        );
      },
    );
  }

  /** Apaga os tokens que o Firebase diz que já não existem. */
  private async removeTokens(tokens: readonly string[]): Promise<number> {
    if (tokens.length === 0) {
      return 0;
    }
    return this.databaseAccessService.withCallSystemOperation(
      async (executor: QueryExecutor) => {
        const result = await executor.query(
          `DELETE FROM moravoz_core.push_tokens
            WHERE token = ANY($1::text[])`,
          [tokens],
        );
        return result.rowCount ?? 0;
      },
    );
  }
}
