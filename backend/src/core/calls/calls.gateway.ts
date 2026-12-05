import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { AuthSessionService } from '../auth/auth-session.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { InvalidAuthTokenError } from '../auth/auth.errors';
import type { MembershipRole } from '../auth/auth.types';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import {
  isValidSignalPayload,
  RING_TIMEOUT_MS,
} from './call-token';
import {
  CallService,
  type AnsweredCall,
  type CallCreated,
  type EndedCall,
} from './call.service';

/** Sala Socket.IO dos moradores de um condomínio (recebem o toque). */
function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

/** Sala Socket.IO de uma chamada (visitante + morador que atendeu). */
function callRoom(roomId: string): string {
  return `call:${roomId}`;
}

interface ResidentSocketData {
  readonly kind: 'resident';
  readonly userId: string;
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly rawToken: string;
  /** Chamada que este socket atendeu (para encerrar ao desligar). */
  answeredCallId?: string;
  answeredRoomId?: string;
}

interface GuestSocketData {
  readonly kind: 'guest';
  readonly callId: string;
  readonly roomId: string;
  readonly tenantId: string;
}

type CallSocketData = ResidentSocketData | GuestSocketData;

interface SocketWithCallData extends Socket {
  data: CallSocketData;
}

/** Resposta de confirmação (ack) dos eventos do gateway. */
interface CallAck {
  readonly ok: boolean;
  readonly error?: string;
  readonly call?: AnsweredCall | EndedCall;
}

/**
 * Gateway de sinalização WebRTC das chamadas ao vivo (namespace `/calls`).
 *
 * Autenticação na ligação (handshake `auth`):
 * - morador: `{token: <JWT>}` — assinatura verificada localmente e
 *   vínculo ativo confirmado no banco; entra na sala do condomínio
 *   (`tenant:<tenantId>`) e recebe os toques das chamadas desse
 *   condomínio;
 * - visitante: `{guestSessionToken, callId}` — token efémero validado
 *   pelo hash guardado em `call_sessions`; entra só na sala da sua
 *   chamada (`call:<roomId>`).
 *
 * Eventos (do cliente para o servidor):
 * - `call-accept {callId, deviceLabel?}` (morador): atende a chamada;
 * - `call-decline {callId}` (morador): recusa a chamada;
 * - `call-hangup {callId}` (qualquer participante): desliga;
 * - `call-signal {callId, type, data}` (qualquer participante):
 *   oferta/resposta SDP ou candidato ICE, relayado só para a sala da
 *   chamada (o servidor nunca interpreta o conteúdo SDP/ICE).
 *
 * Eventos (do servidor para os clientes):
 * - `incoming-call {callId, roomId, visitorName, unitCode,
 *   organizationName, targetUserId, createdAt}` — para a sala do condomínio;
 *   com `targetUserId`, a chamada é dirigida a esse morador (só ele
 *   mostra o toque); nulo = chamada para a unidade, como antes;
 * - `incoming-call-resolved {callId, status}` — o toque deixou de
 *   estar pendente (atendido, recusado ou perdido);
 * - `call-answered {callId, roomId, answeredBy}` — para a sala da chamada;
 * - `call-signal {callId, type, data}` — sinalização relayada;
 * - `call-ended {callId, endReason}` — para a sala da chamada.
 *
 * O toque expira ao fim de 60 s sem atendimento (`ringing` -> `missed`,
 * `end_reason: 'timeout'`). O estado da chamada vive sempre no banco
 * (`call_sessions`); o gateway só orquestra eventos e temporizadores
 * em memória (instância única no plano free — ver o documento de
 * arquitetura da chamada).
 */
@WebSocketGateway({ namespace: 'calls' })
export class CallsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private readonly server!: Server;

  private readonly ringTimers = new Map<string, NodeJS.Timeout>();
  private readonly ringCallInfo = new Map<
    string,
    { tenantId: string; roomId: string }
  >();

  constructor(
    private readonly callService: CallService,
    private readonly authTokenService: AuthTokenService,
    private readonly authSessionService: AuthSessionService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Anuncia uma chamada nova aos moradores do condomínio e arma o toque. */
  notifyIncomingCall(call: CallCreated): void {
    this.server
      .to(tenantRoom(call.tenantId))
      .emit('incoming-call', {
        callId: call.callId,
        roomId: call.roomId,
        visitorName: call.visitorName,
        unitCode: call.unitCode,
        organizationName: call.organizationName,
        // Chamada dirigida: só o morador-alvo mostra o toque
        // (o app filtra por este id; nulo = chamada para a unidade).
        targetUserId: call.targetUserId,
        createdAt: call.createdAt,
      });
    this.ringCallInfo.set(call.callId, {
      tenantId: call.tenantId,
      roomId: call.roomId,
    });
    const timer = setTimeout(() => {
      void this.expireRing(call.callId);
    }, RING_TIMEOUT_MS);
    timer.unref?.();
    this.ringTimers.set(call.callId, timer);
  }

  async handleConnection(client: Socket): Promise<void> {
    const socket = client as SocketWithCallData;
    try {
      const auth = (client.handshake.auth ?? {}) as Record<string, unknown>;
      if (typeof auth['token'] === 'string' && auth['token'].length > 0) {
        await this.authenticateResident(socket, auth['token']);
        return;
      }
      if (
        typeof auth['guestSessionToken'] === 'string' &&
        typeof auth['callId'] === 'string'
      ) {
        await this.authenticateGuest(
          socket,
          auth['guestSessionToken'],
          auth['callId'],
        );
        return;
      }
      client.disconnect(true);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data) {
      return;
    }
    if (data.kind === 'guest') {
      void this.endCallForGuestOnDisconnect(data);
      return;
    }
    if (data.answeredCallId && data.answeredRoomId) {
      void this.endCallForResidentOnDisconnect(data);
    }
  }

  @SubscribeMessage('call-accept')
  async onCallAccept(
    client: Socket,
    payload: unknown,
  ): Promise<CallAck> {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data || data.kind !== 'resident') {
      return { ok: false, error: 'Só um morador autenticado pode atender.' };
    }
    const { callId, deviceLabel } = (payload ?? {}) as {
      callId?: unknown;
      deviceLabel?: unknown;
    };
    if (typeof callId !== 'string' || !callId) {
      return { ok: false, error: 'Chamada inválida.' };
    }
    try {
      const answered = await this.callService.answerCall(
        data.rawToken,
        callId,
        deviceLabel,
      );
      this.clearRingTimer(callId);
      await socket.join(callRoom(answered.roomId));
      socket.data = {
        ...data,
        answeredCallId: answered.callId,
        answeredRoomId: answered.roomId,
      };
      this.server.to(callRoom(answered.roomId)).emit('call-answered', {
        callId: answered.callId,
        roomId: answered.roomId,
        answeredBy: { userId: data.userId, role: data.role },
      });
      this.server
        .to(tenantRoom(answered.tenantId))
        .emit('incoming-call-resolved', {
          callId: answered.callId,
          status: 'answered',
        });
      return { ok: true, call: answered };
    } catch (error) {
      return { ok: false, error: toClientMessage(error) };
    }
  }

  @SubscribeMessage('call-decline')
  async onCallDecline(
    client: Socket,
    payload: unknown,
  ): Promise<CallAck> {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data || data.kind !== 'resident') {
      return { ok: false, error: 'Só um morador autenticado pode recusar.' };
    }
    const { callId } = (payload ?? {}) as { callId?: unknown };
    if (typeof callId !== 'string' || !callId) {
      return { ok: false, error: 'Chamada inválida.' };
    }
    try {
      const ended = await this.declineCallAsResident(data.rawToken, callId);
      if (!ended) {
        return { ok: false, error: 'A chamada já terminou.' };
      }
      return { ok: true, call: ended };
    } catch (error) {
      return { ok: false, error: toClientMessage(error) };
    }
  }

  /**
   * Recusa uma chamada pelo morador (`ringing` -> `canceled`,
   * `end_reason: 'rejected'`; se já estiver atendida, desliga-a).
   * Partilhado pelo socket (`call-decline`) e pelo REST
   * (`POST /mobile/calls/:callId/decline`, usado pelo botão Recusar
   * da notificação com o app fechado): encerra no banco, limpa o
   * temporizador de toque e avisa o visitante (`call-ended`) e os
   * moradores do condomínio (`incoming-call-resolved`). Devolve a
   * chamada encerrada, ou `null` quando já estava num estado
   * terminal. Lança `NotFoundException` quando a chamada não existe
   * no condomínio do morador.
   */
  async declineCallAsResident(
    rawToken: string,
    callId: string,
  ): Promise<EndedCall | null> {
    const ended = await this.callService.endCallAsResident(rawToken, callId);
    if (!ended) {
      return null;
    }
    this.clearRingTimer(callId);
    this.server.to(callRoom(ended.roomId)).emit('call-ended', {
      callId: ended.callId,
      endReason: ended.endReason,
    });
    this.server
      .to(tenantRoom(ended.tenantId))
      .emit('incoming-call-resolved', {
        callId: ended.callId,
        status: ended.status,
      });
    return ended;
  }

  @SubscribeMessage('call-hangup')
  async onCallHangup(
    client: Socket,
    payload: unknown,
  ): Promise<CallAck> {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data) {
      return { ok: false, error: 'Ligação não autenticada.' };
    }
    const { callId } = (payload ?? {}) as { callId?: unknown };
    if (typeof callId !== 'string' || !callId) {
      return { ok: false, error: 'Chamada inválida.' };
    }
    try {
      // O socket do visitante não guarda o token puro: o desligamento
      // usa a transição de sistema pelo id da chamada (o socket já foi
      // autenticado como o visitante dessa chamada na ligação).
      const ended =
        data.kind === 'guest'
          ? await this.callService.endCallById(callId, 'guest')
          : await this.callService.endCallAsResident(data.rawToken, callId);
      if (!ended) {
        return { ok: false, error: 'A chamada já terminou.' };
      }
      this.clearRingTimer(callId);
      this.server.to(callRoom(ended.roomId)).emit('call-ended', {
        callId: ended.callId,
        endReason: ended.endReason,
      });
      this.server
        .to(tenantRoom(ended.tenantId))
        .emit('incoming-call-resolved', {
          callId: ended.callId,
          status: ended.status,
        });
      return { ok: true, call: ended };
    } catch (error) {
      return { ok: false, error: toClientMessage(error) };
    }
  }

  @SubscribeMessage('call-signal')
  async onCallSignal(
    client: Socket,
    payload: unknown,
  ): Promise<CallAck> {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data) {
      return { ok: false, error: 'Ligação não autenticada.' };
    }
    const { callId, type, data: signalData } = (payload ?? {}) as {
      callId?: unknown;
      type?: unknown;
      data?: unknown;
    };
    if (
      typeof callId !== 'string' ||
      !callId ||
      !isValidSignalPayload({ type, data: signalData })
    ) {
      return { ok: false, error: 'Sinalização inválida.' };
    }
    try {
      const roomId = await this.resolveRoomForSignal(socket, data, callId);
      if (!roomId) {
        return { ok: false, error: 'Chamada inválida.' };
      }
      socket.to(callRoom(roomId)).emit('call-signal', {
        callId,
        type,
        data: signalData,
      });
      return { ok: true };
    } catch {
      return { ok: false, error: 'Chamada inválida.' };
    }
  }

  private async authenticateResident(
    socket: SocketWithCallData,
    rawToken: string,
  ): Promise<void> {
    const session = this.authTokenService.verifyAuthToken(rawToken);
    await this.authSessionService.withNeonValidatedSession(
      rawToken,
      async () => true,
    );
    // `withNeonValidatedSession` já rejeitou o token do proprietário;
    // este teste é o estreitamento de tipo (e defesa em profundidade):
    // a partir daqui a sessão é de tenant, com `tenantId` UUID.
    if (session.tenantId === null) {
      throw new InvalidAuthTokenError(
        'Sessão do proprietário não dá acesso a dados de tenant.',
      );
    }
    socket.data = {
      kind: 'resident',
      userId: session.userId,
      tenantId: session.tenantId,
      role: session.role,
      rawToken,
    };
    await socket.join(tenantRoom(session.tenantId));
    this.logger.info('CallsGateway', 'Morador ligado à sinalização', {
      tenantId: session.tenantId,
      role: session.role,
    });
  }

  private async authenticateGuest(
    socket: SocketWithCallData,
    guestSessionToken: string,
    callId: string,
  ): Promise<void> {
    const call = await this.callService.findCallByGuestToken(guestSessionToken);
    if (!call || call.callId !== callId) {
      throw new Error('Chamada de visitante inválida.');
    }
    if (call.status !== 'ringing' && call.status !== 'answered') {
      throw new Error('Chamada de visitante terminada.');
    }
    socket.data = {
      kind: 'guest',
      callId: call.callId,
      roomId: call.roomId,
      tenantId: call.tenantId,
    };
    await socket.join(callRoom(call.roomId));
  }

  private async resolveRoomForSignal(
    socket: SocketWithCallData,
    data: CallSocketData,
    callId: string,
  ): Promise<string | null> {
    if (data.kind === 'guest') {
      if (data.callId !== callId) {
        return null;
      }
      return data.roomId;
    }
    const call = await this.callService.findCallForResident(
      data.rawToken,
      callId,
    );
    if (!call || (call.status !== 'ringing' && call.status !== 'answered')) {
      return null;
    }
    if (!socket.rooms.has(callRoom(call.roomId))) {
      await socket.join(callRoom(call.roomId));
    }
    return call.roomId;
  }

  private async expireRing(callId: string): Promise<void> {
    this.clearRingTimer(callId);
    try {
      const missed = await this.callService.markMissed(callId);
      if (!missed) {
        return;
      }
      this.server.to(callRoom(missed.roomId)).emit('call-ended', {
        callId: missed.callId,
        endReason: 'timeout',
      });
      this.server
        .to(tenantRoom(missed.tenantId))
        .emit('incoming-call-resolved', {
          callId: missed.callId,
          status: 'missed',
        });
    } catch {
      // O toque já foi resolvido por outro caminho; nada a fazer.
    }
  }

  private clearRingTimer(callId: string): void {
    const timer = this.ringTimers.get(callId);
    if (timer) {
      clearTimeout(timer);
      this.ringTimers.delete(callId);
    }
    this.ringCallInfo.delete(callId);
  }

  private async endCallForGuestOnDisconnect(data: GuestSocketData): Promise<void> {
    try {
      // O socket do visitante não guarda o token puro (só o id e a sala):
      // o encerramento por desligamento usa a transição de sistema pelo
      // id da chamada, com as mesmas regras da tabela.
      const ended = await this.callService.endCallById(data.callId, 'guest');
      if (!ended) {
        return;
      }
      this.clearRingTimer(data.callId);
      this.server.to(callRoom(ended.roomId)).emit('call-ended', {
        callId: ended.callId,
        endReason: ended.endReason,
      });
      this.server
        .to(tenantRoom(ended.tenantId))
        .emit('incoming-call-resolved', {
          callId: ended.callId,
          status: ended.status,
        });
    } catch {
      // Desligamento sem rede: a chamada expira pelo temporizador de toque
      // ou fica para o outro participante desligar.
    }
  }

  private async endCallForResidentOnDisconnect(
    data: ResidentSocketData,
  ): Promise<void> {
    if (!data.answeredCallId || !data.answeredRoomId) {
      return;
    }
    try {
      const ended = await this.callService.endCallAsResident(
        data.rawToken,
        data.answeredCallId,
      );
      if (!ended) {
        return;
      }
      this.clearRingTimer(data.answeredCallId);
      this.server.to(callRoom(ended.roomId)).emit('call-ended', {
        callId: ended.callId,
        endReason: ended.endReason,
      });
      this.server
        .to(tenantRoom(ended.tenantId))
        .emit('incoming-call-resolved', {
          callId: ended.callId,
          status: ended.status,
        });
    } catch {
      // A chamada já tinha terminado por outro caminho.
    }
  }

}

function toClientMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return 'Não foi possível completar a operação.';
}
