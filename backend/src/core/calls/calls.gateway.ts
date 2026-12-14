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
  type DeclineOutcome,
  type EndedCall,
} from './call.service';
import { PushService } from '../push/push.service';

/** Sala Socket.IO dos moradores de um condomínio. */
function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

/**
 * Sala Socket.IO de um morador (passo 5): o toque de uma chamada
 * para a unidade só é emitido para as salas dos moradores dessa
 * unidade que podem atender — nunca para o condomínio todo. Um
 * morador de outra unidade (ou de outro imóvel) não recebe o
 * toque, nem o nome do visitante.
 */
function userRoom(tenantId: string, userId: string): string {
  return `user:${tenantId}:${userId}`;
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
  /**
   * Código legível por máquina para o app tratar sem depender do
   * texto: `already-answered` quando outro morador atendeu
   * primeiro (passo 5), `already-ended` quando a chamada já
   * terminou. Apps antigos ignoram o campo.
   */
  readonly code?: 'already-answered' | 'already-ended';
  readonly call?: AnsweredCall | EndedCall;
  /** Recusa registada; a chamada continua a tocar nos outros moradores. */
  readonly stillRinging?: boolean;
}

/**
 * Gateway de sinalização WebRTC das chamadas ao vivo (namespace `/calls`).
 *
 * Autenticação na ligação (handshake `auth`):
 * - morador: `{token: <JWT>}` — assinatura verificada localmente e
 *   vínculo ativo confirmado no banco; entra na sala do condomínio
 *   (`tenant:<tenantId>`), na sua sala de utilizador desse imóvel e
 *   nas salas de utilizador de TODOS os imóveis onde é morador
 *   (`resident`/`resident_owner`) — seletor de imóvel: quem está no
 *   modo casa de temporada continua a receber o toque da residência.
 *   Só as salas de utilizador (nunca a sala `tenant:` dos outros
 *   imóveis): o toque só chega a quem é candidato da chamada, e o
 *   `incoming-call-resolved` de recurso para a sala do condomínio
 *   não vaza para moradores de outras unidades de outro imóvel.
 *   Atender/recusar/portão continuam presos ao tenant da sessão —
 *   o app troca de sessão (`POST /auth/switch`) antes de atender;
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
 *   organizationName, targetUserId, targetUnitId, targetUserIds,
 *   createdAt}` — só para as salas dos moradores que recebem o
 *   toque (passo 5: todos os moradores da unidade que podem
 *   atender; `targetUserId` preenchido = chamada dirigida legada a
 *   um morador). Moradores de outras unidades nunca recebem o
 *   evento;
 * - `incoming-call-resolved {callId, status}` — o toque deixou de
 *   estar pendente (atendido por um dos moradores, recusado por
 *   todos, cancelado ou perdido); emitido para as mesmas salas,
 *   acompanhado do push `incoming-call-canceled` para apagar a
 *   notificação de quem estava com o app fechado;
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
    {
      tenantId: string;
      roomId: string;
      candidateUserIds: readonly string[];
      targetUnitId: string;
      targetUserId: string | null;
    }
  >();

  constructor(
    private readonly callService: CallService,
    private readonly authTokenService: AuthTokenService,
    private readonly authSessionService: AuthSessionService,
    private readonly logger: SanitizedLoggerService,
    private readonly pushService: PushService,
  ) {}

  /**
   * Anuncia uma chamada nova a quem recebe o toque e arma o
   * temporizador. O evento vai só para as salas dos candidatos
   * (`candidateUserIds`): os moradores da unidade que podem
   * atender. Apps antigos (antes do passo 5) não entram na sala de
   * utilizador, por isso com o app aberto já não recebem o toque
   * por socket — o push continua a tocar-lhes com o app fechado ou
   * em segundo plano, com o mesmo payload de antes.
   */
  notifyIncomingCall(call: CallCreated): void {
    const rooms = call.candidateUserIds.map((userId) =>
      userRoom(call.tenantId, userId),
    );
    this.server.to(rooms).emit('incoming-call', {
      // Imóvel da chamada: o app troca de sessão sozinho quando o
      // morador está noutro imóvel (seletor de imóvel).
      tenantId: call.tenantId,
      callId: call.callId,
      roomId: call.roomId,
      visitorName: call.visitorName,
      unitCode: call.unitCode,
      organizationName: call.organizationName,
      // Chamada dirigida legada: só o morador-alvo. Nulo = chamada
      // para a unidade (toca em `targetUserIds`).
      targetUserId: call.targetUserId,
      targetUnitId: call.targetUnitId,
      targetUserIds: [...call.candidateUserIds],
      createdAt: call.createdAt,
    });
    this.ringCallInfo.set(call.callId, {
      tenantId: call.tenantId,
      roomId: call.roomId,
      candidateUserIds: call.candidateUserIds,
      targetUnitId: call.targetUnitId,
      targetUserId: call.targetUserId,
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
      // Avisar quem ainda estava a tocar ANTES de limpar o registo
      // do toque: os outros moradores param de tocar (socket) e a
      // notificação deles é apagada (push). Quem atendeu não recebe
      // o push de cancelamento.
      this.notifyResolved(answered.callId, answered.tenantId, 'answered', {
        excludeUserId: data.userId,
        sendPush: true,
      });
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
      return { ok: true, call: answered };
    } catch (error) {
      const message = toClientMessage(error);
      return {
        ok: false,
        error: message,
        ...(message.includes('já foi atendida')
          ? { code: 'already-answered' as const }
          : message.includes('já terminou')
            ? { code: 'already-ended' as const }
            : {}),
      };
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
      const outcome = await this.declineCallAsResident(
        data.rawToken,
        callId,
      );
      if (outcome.stillRinging) {
        // Recusa registada: a chamada continua a tocar nos outros
        // moradores da unidade.
        return { ok: true, stillRinging: true };
      }
      if (!outcome.ended) {
        return {
          ok: false,
          error: 'A chamada já terminou.',
          code: 'already-ended',
        };
      }
      return { ok: true, call: outcome.ended };
    } catch (error) {
      return { ok: false, error: toClientMessage(error) };
    }
  }

  /**
   * Recusa uma chamada pelo morador (passo 5). Partilhado pelo
   * socket (`call-decline`) e pelo REST
   * (`POST /mobile/calls/:callId/decline`, usado pelo botão Recusar
   * da notificação com o app fechado). Com vários moradores a
   * tocar, a recusa só pára o toque de quem recusou — a chamada
   * continua nos outros e nada é emitido; quando todos recusaram
   * (ou só havia um), a chamada termina recusada, o visitante é
   * avisado (`call-ended`), quem estava a tocar recebe
   * `incoming-call-resolved` e o push apaga as notificações.
   * Lança `NotFoundException` quando a chamada não existe no
   * condomínio do morador e `ForbiddenException` quando quem
   * recusa não estava a tocar.
   */
  async declineCallAsResident(
    rawToken: string,
    callId: string,
  ): Promise<DeclineOutcome> {
    const outcome = await this.callService.declineCall(rawToken, callId);
    if (!outcome.ended) {
      return outcome;
    }
    const ended = outcome.ended;
    this.notifyResolved(ended.callId, ended.tenantId, ended.status, {
      candidateUserIds: outcome.candidateUserIds,
      targetUnitId: ended.targetUnitId,
      targetUserId: ended.targetUserId,
      sendPush: true,
    });
    this.clearRingTimer(callId);
    this.server.to(callRoom(ended.roomId)).emit('call-ended', {
      callId: ended.callId,
      endReason: ended.endReason,
    });
    return outcome;
  }

  @SubscribeMessage('call-hangup')
  async onCallHangup(
    client: Socket,
    payload: unknown,
  ): Promise<CallAck> {
    const socket = client as SocketWithCallData;
    const data = socket.data as CallSocketData | undefined;
    if (!data) {
      return { ok: false, error: 'Conexão não autenticada.' };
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
        // Morador desligou a tocar com outros ainda a tocar, ou a
        // chamada já tinha terminado.
        return {
          ok: false,
          error: 'A chamada já terminou.',
          code: 'already-ended',
        };
      }
      this.notifyEnded(ended);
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
      return { ok: false, error: 'Conexão não autenticada.' };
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
    // Sala do próprio morador: é para ela que o toque da unidade é
    // emitido (passo 5).
    await socket.join(userRoom(session.tenantId, session.userId));
    // Seletor de imóvel: salas de utilizador de todos os imóveis
    // onde é morador, para o toque chegar mesmo com a sessão noutro
    // imóvel (ex.: modo casa de temporada). A lista vem dos vínculos
    // ativos do próprio utilizador; uma falha aqui não derruba a
    // ligação — fica só com as salas da sessão, como antes.
    try {
      const memberships =
        await this.authSessionService.listActiveMemberships(session.userId);
      for (const membership of memberships) {
        if (
          (membership.role === 'resident' ||
            membership.role === 'resident_owner') &&
          membership.tenantId !== session.tenantId
        ) {
          await socket.join(userRoom(membership.tenantId, session.userId));
        }
      }
    } catch {
      this.logger.warn(
        'CallsGateway',
        'Falha ao juntar salas dos outros imóveis do morador',
      );
    }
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
    // Só quem atendeu entra na sala de mídia: um morador que perdeu
    // a corrida do atendimento (ou de outra unidade) nunca junta a
    // ligação WebRTC, mesmo conhecendo o id da chamada.
    if (
      !call ||
      call.status !== 'answered' ||
      call.answeredByUserId !== data.userId
    ) {
      return null;
    }
    if (!socket.rooms.has(callRoom(call.roomId))) {
      await socket.join(callRoom(call.roomId));
    }
    return call.roomId;
  }

  private async expireRing(callId: string): Promise<void> {
    try {
      const missed = await this.callService.markMissed(callId);
      if (!missed) {
        this.clearRingTimer(callId);
        return;
      }
      this.notifyEnded(missed);
    } catch {
      this.clearRingTimer(callId);
      // O toque já foi resolvido por outro caminho; nada a fazer.
    }
  }

  /**
   * Avisa quem estava a tocar que a chamada resolveu: evento
   * `incoming-call-resolved` para as salas dos candidatos e,
   * quando pedido, o push que apaga a notificação de quem estava
   * com o app fechado. Sem candidatos conhecidos (reinício do
   * servidor a meio do toque), o evento cai para a sala do
   * condomínio como antes — o push continua a ser dirigido pelo
   * banco. Chamar ANTES de `clearRingTimer`, que apaga o registo
   * dos candidatos.
   */
  private notifyResolved(
    callId: string,
    tenantId: string,
    status: string,
    options: {
      candidateUserIds?: readonly string[];
      targetUnitId?: string | null;
      targetUserId?: string | null;
      excludeUserId?: string | null;
      sendPush?: boolean;
    } = {},
  ): void {
    const info = this.ringCallInfo.get(callId);
    const candidateUserIds =
      options.candidateUserIds ?? info?.candidateUserIds;
    const rooms =
      candidateUserIds && candidateUserIds.length > 0
        ? candidateUserIds.map((userId) => userRoom(tenantId, userId))
        : [tenantRoom(tenantId)];
    this.server.to(rooms).emit('incoming-call-resolved', {
      callId,
      status,
    });
    if (options.sendPush) {
      void this.pushService.sendCallResolved({
        callId,
        tenantId,
        targetUnitId: options.targetUnitId ?? info?.targetUnitId ?? null,
        targetUserId: options.targetUserId ?? info?.targetUserId ?? null,
        status,
        excludeUserId: options.excludeUserId ?? null,
      });
    }
  }

  /**
   * Chamada terminada (cancelada a tocar, perdida ou conversa
   * encerrada): avisa a sala da chamada, quem estava a tocar e
   * limpa o temporizador. O push que apaga notificações só vai
   * quando a chamada terminou ainda a tocar (`canceled`/`missed`)
   * — numa conversa encerrada, os outros moradores já foram
   * dispensados quando alguém atendeu.
   */
  private notifyEnded(ended: EndedCall): void {
    this.notifyResolved(ended.callId, ended.tenantId, ended.status, {
      targetUnitId: ended.targetUnitId,
      targetUserId: ended.targetUserId,
      sendPush: ended.status !== 'ended',
    });
    this.clearRingTimer(ended.callId);
    this.server.to(callRoom(ended.roomId)).emit('call-ended', {
      callId: ended.callId,
      endReason: ended.endReason,
    });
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
      this.notifyEnded(ended);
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
      this.notifyEnded(ended);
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
