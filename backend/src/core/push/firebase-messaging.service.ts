import { readFileSync } from 'node:fs';
import { Injectable } from '@nestjs/common';
import {
  cert,
  getApps,
  initializeApp,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';

/**
 * Chamada recebida, na forma que o push precisa (o que `POST
 * /guest/calls` devolve, mais o `targetUserId` — ver `CallCreated`).
 */
export interface IncomingCallPush {
  /**
   * Imóvel da chamada: o app usa-o para trocar de sessão sozinho
   * (seletor de imóvel) quando o morador está noutro imóvel.
   */
  readonly tenantId: string;
  readonly callId: string;
  readonly roomId: string;
  readonly visitorName: string;
  readonly unitCode: string;
  readonly organizationName: string;
  /** Morador-alvo da chamada dirigida (nulo = chamada para a unidade). */
  readonly targetUserId: string | null;
  readonly createdAt: string;
}

/** Resultado de um envio multicast FCM. */
export interface MulticastSendResult {
  readonly successCount: number;
  readonly failureCount: number;
  /** Tokens que o Firebase diz que já não existem (para apagar). */
  readonly invalidTokens: readonly string[];
}

/**
 * Cliente mínimo de envio multicast, na forma que o Firebase Admin
 * expõe (`admin.messaging().sendEachForMulticast`). É uma interface
 * estrutural propositada: os testes injetam um cliente falso por
 * `setMessagingClientForTests` sem precisarem de credenciais.
 */
export interface MulticastMessageSender {
  sendEachForMulticast(message: {
    tokens: readonly string[];
    data: Record<string, string>;
    android?: { priority: 'high'; ttl: number };
  }): Promise<{
    successCount: number;
    failureCount: number;
    responses: readonly {
      success: boolean;
      error?: { code?: string };
    }[];
  }>;
}

/** Tipo da mensagem de chamada (`data` só aceita strings no FCM). */
export const INCOMING_CALL_MESSAGE_TYPE = 'incoming-call';

/**
 * Tipo da mensagem que apaga o toque nos outros moradores (passo
 * 5): quando um morador atende, o visitante cancela ou o toque
 * expira, os restantes recebem esta mensagem e o app apaga a
 * notificação da chamada. Apps antigos não conhecem o tipo e
 * ignoram-na sem falhar (o parser devolve `null`) — a notificação
 * antiga fica até o morador interagir, e atender/recusar nessa
 * altura já responde "já foi atendida"/idempotente.
 */
export const CALL_RESOLVED_MESSAGE_TYPE = 'incoming-call-canceled';

/** Chamada resolvida, na forma que o push de cancelamento precisa. */
export interface CallResolvedPush {
  readonly callId: string;
  /** Como a chamada resolveu: `answered`, `canceled` ou `missed`. */
  readonly status: string;
}

/** TTL do push (60 s, igual ao tempo de toque da chamada). */
export const INCOMING_CALL_PUSH_TTL_MS = 60_000;

/**
 * Monta o `data` da mensagem FCM de uma chamada recebida. Função pura
 * (testável sem credenciais): o app distingue-a pelo campo `type` e
 * abre a tela de chamada recebida com estes dados — ver
 * `apps/mobile/src/services/push-notifications.ts`.
 */
export function buildIncomingCallData(
  call: IncomingCallPush,
): Record<string, string> {
  return {
    type: INCOMING_CALL_MESSAGE_TYPE,
    tenantId: call.tenantId,
    callId: call.callId,
    roomId: call.roomId,
    visitorName: call.visitorName,
    unitCode: call.unitCode,
    organizationName: call.organizationName,
    targetUserId: call.targetUserId ?? '',
    createdAt: call.createdAt,
  };
}

/**
 * Monta o `data` da mensagem FCM que apaga o toque de uma chamada
 * resolvida nos outros moradores. Função pura: o app distingue-a
 * pelo `type` e apaga a notificação com id `callId` — ver
 * `apps/mobile/src/services/push-notifications.ts`.
 */
export function buildCallResolvedData(
  resolved: CallResolvedPush,
): Record<string, string> {
  return {
    type: CALL_RESOLVED_MESSAGE_TYPE,
    callId: resolved.callId,
    status: resolved.status,
  };
}

/**
 * Envio FCM (Firebase Cloud Messaging) das chamadas recebidas.
 *
 * A credencial é a service account do Firebase (Project settings >
 * Service accounts), lida de `FIREBASE_SERVICE_ACCOUNT_JSON` (JSON
 * inline) ou `FIREBASE_SERVICE_ACCOUNT_PATH` (caminho no disco) — ver
 * `docs/architecture/push-notifications.md`. O `google-services.json`
 * que o Marcio enviou é só a configuração do cliente (app Android) e
 * NÃO serve para enviar: sem a service account, o envio fica
 * desligado.
 *
 * Fail-safe por desenho: sem credencial configurada, com JSON
 * inválido ou com o ficheiro em falta, o serviço regista um aviso
 * UMA vez e `sendIncomingCallMessage` devolve zero envios — a chamada
 * continua sempre só por Socket.IO e o pedido `POST /guest/calls`
 * nunca falha por causa do FCM. A credencial nunca vai para logs.
 */
@Injectable()
export class FirebaseMessagingService {
  private messagingClient: MulticastMessageSender | null = null;
  private resolutionAttempted = false;

  constructor(
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Apenas para testes: injeta um cliente FCM falso (sem credenciais). */
  setMessagingClientForTests(
    client: MulticastMessageSender | null,
  ): void {
    this.messagingClient = client;
    this.resolutionAttempted = true;
  }

  /** Se o envio FCM está disponível (credencial válida). */
  isEnabled(): boolean {
    return this.resolveMessaging() !== null;
  }

  /**
   * Envia uma mensagem `data` de chamada recebida aos tokens dados.
   * Mensagem só com `data` (sem `notification`): é o app que mostra a
   * notificação de chamada (Notifee, com full-screen intent) quando
   * está em segundo plano ou fechado — ver
   * `apps/mobile/src/services/push-background.ts`. Sem tokens, não
   * envia nada. Nunca lança: qualquer falha do Firebase devolve zero
   * envios e fica registada.
   */
  async sendIncomingCallMessage(
    tokens: readonly string[],
    call: IncomingCallPush,
  ): Promise<MulticastSendResult> {
    return this.sendDataMessage(
      tokens,
      buildIncomingCallData(call),
      call.callId,
    );
  }

  /**
   * Envia a mensagem `data` que apaga o toque de uma chamada
   * resolvida nos moradores que ainda estavam a tocar (passo 5).
   * Mesma forma e fail-safe do envio da chamada recebida.
   */
  async sendCallResolvedMessage(
    tokens: readonly string[],
    resolved: CallResolvedPush,
  ): Promise<MulticastSendResult> {
    return this.sendDataMessage(
      tokens,
      buildCallResolvedData(resolved),
      resolved.callId,
    );
  }

  private async sendDataMessage(
    tokens: readonly string[],
    data: Record<string, string>,
    callId: string,
  ): Promise<MulticastSendResult> {
    const empty: MulticastSendResult = {
      successCount: 0,
      failureCount: 0,
      invalidTokens: [],
    };
    if (tokens.length === 0) {
      return empty;
    }
    const messaging = this.resolveMessaging();
    if (!messaging) {
      return empty;
    }
    try {
      const response = await messaging.sendEachForMulticast({
        tokens,
        data,
        android: { priority: 'high', ttl: INCOMING_CALL_PUSH_TTL_MS },
      });
      const invalidTokens = tokens.filter(
        (_token, index) =>
          !response.responses[index]?.success &&
          isInvalidTokenError(response.responses[index]?.error?.code),
      );
      return {
        successCount: response.successCount,
        failureCount: response.failureCount,
        invalidTokens,
      };
    } catch {
      this.logger.warn(
        'FirebaseMessaging',
        'Falha ao enviar o push da chamada (a chamada continua por Socket.IO).',
        { callId },
      );
      return empty;
    }
  }

  /**
   * Resolve (uma vez) o cliente do Firebase Admin a partir da service
   * account configurada. Sem credencial, com JSON inválido ou com o
   * ficheiro em falta, regista o aviso e devolve `null` (envio
   * desligado, sem quebrar o arranque nem as chamadas).
   */
  private resolveMessaging(): MulticastMessageSender | null {
    if (this.resolutionAttempted) {
      return this.messagingClient;
    }
    this.resolutionAttempted = true;
    const firebase = this.configService.firebase;
    if (!firebase.serviceAccountJson && !firebase.serviceAccountPath) {
      this.logger.warn(
        'FirebaseMessaging',
        'FCM não configurado (sem FIREBASE_SERVICE_ACCOUNT_JSON nem FIREBASE_SERVICE_ACCOUNT_PATH): as chamadas recebidas chegam só por Socket.IO, sem notificação com o app fechado.',
      );
      this.messagingClient = null;
      return null;
    }
    try {
      const serviceAccount = this.readServiceAccount(firebase);
      const existingApps = getApps();
      const app =
        existingApps.length > 0
          ? existingApps[0]
          : initializeApp({
              credential: cert(serviceAccount as ServiceAccount),
            });
      this.messagingClient =
        getMessaging(app) as unknown as MulticastMessageSender;
      this.logger.info(
        'FirebaseMessaging',
        'FCM configurado: o push das chamadas recebidas está ativo.',
      );
      return this.messagingClient;
    } catch {
      this.logger.warn(
        'FirebaseMessaging',
        'Não foi possível iniciar o Firebase Admin (service account inválida ou arquivo ausente): as chamadas recebidas chegam só por Socket.IO, sem notificação com o app fechado.',
      );
      this.messagingClient = null;
      return null;
    }
  }

  /** Lê a service account do JSON inline ou do ficheiro (sem a registar). */
  private readServiceAccount(firebase: {
    serviceAccountJson: string | null;
    serviceAccountPath: string | null;
  }): Record<string, unknown> {
    const raw = firebase.serviceAccountJson
      ? firebase.serviceAccountJson
      : readFileSync(firebase.serviceAccountPath as string, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Service account do Firebase inválida.');
    }
    return parsed as Record<string, unknown>;
  }
}

/** Erros do Firebase que dizem que o token já não existe (para apagar). */
function isInvalidTokenError(code: string | undefined): boolean {
  return (
    code === 'messaging/registration-token-not-registered' ||
    code === 'messaging/invalid-registration-token'
  );
}
