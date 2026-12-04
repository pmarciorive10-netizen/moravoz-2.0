'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Socket } from 'socket.io-client';
import {
  ApiError,
  createCall,
  createVisitRequest,
  getInvitation,
  type CallCreated,
  type InvitationView,
  type VisitRequestCreated,
} from '@/lib/api';
import {
  connectGuestCallSocket,
  createPeerConnection,
  type CallAnsweredEvent,
  type CallEndedEvent,
  type CallSignalEvent,
} from '@/lib/calls';

type Stage = 'code' | 'loading' | 'form' | 'sent';

type CallStage = 'idle' | 'ringing' | 'in-call' | 'ended';

function endReasonMessage(endReason: string): string {
  switch (endReason) {
    case 'rejected':
      return 'O morador recusou a chamada.';
    case 'timeout':
      return 'O morador não atendeu. Tente de novo mais tarde.';
    case 'callee_hangup':
      return 'O morador desligou a chamada.';
    case 'caller_hangup':
      return 'Chamada encerrada.';
    default:
      return 'Chamada encerrada.';
  }
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function unitLabel(invitation: InvitationView): string {
  return invitation.unitBlock
    ? `Unidade ${invitation.unitCode} — Bloco ${invitation.unitBlock}`
    : `Unidade ${invitation.unitCode}`;
}

function GuestPageInner() {
  const searchParams = useSearchParams();
  const [stage, setStage] = useState<Stage>('code');
  const [code, setCode] = useState('');
  const [visitorName, setVisitorName] = useState('');
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [created, setCreated] = useState<VisitRequestCreated | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Chamada ao vivo com o morador (WebRTC direto, sinalização via backend).
  const [callStage, setCallStage] = useState<CallStage>('idle');
  const [callInfo, setCallInfo] = useState<CallCreated | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [callEndMessage, setCallEndMessage] = useState<string | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // A câmara do morador começa desligada: enquanto o track remoto
  // de vídeo está mudo, a página mostra o aviso em vez do vídeo.
  const [remoteVideoMuted, setRemoteVideoMuted] = useState(true);
  const socketRef = useRef<Socket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  const cleanupCall = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    socketRef.current?.disconnect();
    socketRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemoteStream(null);
    setRemoteVideoMuted(true);
  }, []);

  useEffect(() => cleanupCall, [cleanupCall]);

  // Quando chega o stream remoto do morador, observa o track de
  // vídeo: o track remoto começa mudo e dispara `unmute` quando
  // chegam as primeiras imagens; quando o morador desliga a
  // câmara, o track fica mudo e dispara `mute`. É assim que a
  // página sabe se o morador está com a câmara ligada, sem
  // sinalização extra nem renegociação.
  const handleRemoteStream = useCallback((remote: MediaStream) => {
    setRemoteStream(remote);
    const videoTrack = remote.getVideoTracks()[0];
    if (!videoTrack) {
      setRemoteVideoMuted(true);
      return;
    }
    setRemoteVideoMuted(videoTrack.muted);
    videoTrack.onmute = () => setRemoteVideoMuted(true);
    videoTrack.onunmute = () => setRemoteVideoMuted(false);
  }, []);

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
  }, [remoteStream]);

  async function startCall() {
    if (!token || callStage === 'ringing' || callStage === 'in-call') {
      return;
    }
    setCallError(null);
    setCallEndMessage(null);
    setCallStage('ringing');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: true,
      });
    } catch {
      setCallError(
        'Não foi possível usar a câmara e o microfone. Verifique a permissão do navegador e tente de novo.',
      );
      setCallStage('idle');
      return;
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    let call: CallCreated;
    try {
      call = await createCall(token, visitorName.trim());
    } catch (err) {
      cleanupCall();
      if (err instanceof ApiError && err.status === 404) {
        setCallError('Convite inválido ou expirado. Confira o código e tente de novo.');
      } else if (err instanceof ApiError && err.status === 409) {
        setCallError('Não há ponto de chamada configurado para esta unidade.');
      } else {
        setCallError('Não foi possível iniciar a chamada. Verifique a ligação e tente de novo.');
      }
      setCallStage('idle');
      return;
    }
    setCallInfo(call);
    const socket = connectGuestCallSocket(call.guestSessionToken, call.callId);
    socketRef.current = socket;
    socket.on('call-answered', async (_event: CallAnsweredEvent) => {
      const pc = createPeerConnection(
        stream,
        handleRemoteStream,
        (candidate) => {
          socket.emit('call-signal', {
            callId: call.callId,
            type: 'ice-candidate',
            data: candidate.toJSON(),
          });
        },
      );
      pcRef.current = pc;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        socket.emit('call-signal', {
          callId: call.callId,
          type: 'offer',
          data: offer,
        });
        setCallStage('in-call');
      } catch {
        setCallError('Não foi possível estabelecer a ligação de vídeo.');
        setCallStage('ended');
        cleanupCall();
      }
    });
    socket.on('call-signal', async (event: CallSignalEvent) => {
      const pc = pcRef.current;
      if (!pc || event.callId !== call.callId) {
        return;
      }
      try {
        if (event.type === 'answer') {
          await pc.setRemoteDescription(event.data as RTCSessionDescriptionInit);
        } else if (event.type === 'ice-candidate') {
          const candidate = event.data as RTCIceCandidateInit | null;
          if (candidate) {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          }
        }
      } catch {
        // Candidato tardio ou descrição fora de ordem: ignorado.
      }
    });
    socket.on('call-ended', (event: CallEndedEvent) => {
      if (event.callId !== call.callId) {
        return;
      }
      setCallEndMessage(endReasonMessage(event.endReason));
      setCallStage('ended');
      cleanupCall();
    });
    socket.on('connect_error', () => {
      setCallError('Não foi possível ligar ao servidor de chamadas. Tente de novo.');
      setCallStage('idle');
      cleanupCall();
    });
  }

  function hangupCall() {
    const call = callInfo;
    if (call && socketRef.current) {
      socketRef.current.emit('call-hangup', { callId: call.callId });
    }
    setCallEndMessage('Chamada encerrada.');
    setCallStage('ended');
    cleanupCall();
  }

  const validateToken = useCallback(async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError('Digite o código do convite.');
      return;
    }
    setError(null);
    setLoading(true);
    setStage('loading');
    try {
      const view = await getInvitation(trimmed);
      setInvitation(view);
      setToken(trimmed);
      setStage('form');
    } catch (err) {
      setInvitation(null);
      setToken(null);
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível verificar o convite. Verifique a ligação e tente de novo.');
      }
      setStage('code');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const convite = searchParams.get('convite');
    if (convite) {
      setCode(convite);
      void validateToken(convite);
    }
    // Só na abertura da página: o parâmetro `convite` vem do QR.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    await validateToken(code);
  }

  async function submitVisit(event: FormEvent) {
    event.preventDefault();
    if (!token) {
      setError('Convite inválido ou expirado.');
      setStage('code');
      return;
    }
    if (visitorName.trim().length < 2 || visitorName.trim().length > 80) {
      setError('Informe o seu nome (2 a 80 caracteres).');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const result = await createVisitRequest(token, visitorName.trim());
      setCreated(result);
      setStage('sent');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 400) {
        setError('Informe o seu nome (2 a 80 caracteres).');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível enviar o pedido. Verifique a ligação e tente de novo.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="container">
      <div className="card">
        <h1>Acesso de visitante</h1>
        <p className="subtitle">
          Você foi convidado para um condomínio MoraVoz. Confirme o convite e
          diga o seu nome para avisar o morador.
        </p>

        {stage === 'loading' ? <p>Verificando o convite…</p> : null}

        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {stage === 'code' ? (
          <form onSubmit={submitCode}>
            <div className="field">
              <label htmlFor="codigo-convite">Código do convite</label>
              <input
                id="codigo-convite"
                type="text"
                autoComplete="off"
                placeholder="Cole aqui o código do convite"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                disabled={loading}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              Verificar convite
            </button>
          </form>
        ) : null}

        {stage === 'form' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você foi convidado para o {invitation.organizationName},{' '}
              {unitLabel(invitation)}.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{invitation.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{unitLabel(invitation)}</span>
              </li>
              <li>
                <span className="label">Convite válido até</span>
                <span className="value">{formatDateTime(invitation.expiresAt)}</span>
              </li>
            </ul>
            <form onSubmit={submitVisit}>
              <div className="field">
                <label htmlFor="nome-visitante">Seu nome</label>
                <input
                  id="nome-visitante"
                  type="text"
                  autoComplete="name"
                  placeholder="Digite o seu nome completo"
                  value={visitorName}
                  onChange={(event) => setVisitorName(event.target.value)}
                  disabled={loading}
                />
              </div>
              <button type="submit" className="btn btn-primary" disabled={loading}>
                Enviar pedido de visita
              </button>
            </form>
          </>
        ) : null}

        {stage === 'sent' && created && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Pedido enviado — aguardando o morador.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Visitante</span>
                <span className="value">{created.visitorName}</span>
              </li>
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{created.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{unitLabel(invitation)}</span>
              </li>
            </ul>

            {callError ? (
              <div className="alert alert-error" role="alert">
                {callError}
              </div>
            ) : null}

            {callStage === 'idle' || callStage === 'ended' ? (
              <>
                {callEndMessage ? <p>{callEndMessage}</p> : null}
                <p>
                  Pode chamar o morador por voz e vídeo. O morador atende
                  no painel e depois abre o portão — esta página não abre
                  o portão.
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void startCall()}
                >
                  Chamar o morador
                </button>
              </>
            ) : null}

            {callStage === 'ringing' || callStage === 'in-call' ? (
              <>
                <p role="status">
                  {callStage === 'ringing'
                    ? 'A chamar o morador…'
                    : 'Ligação estabelecida.'}
                </p>
                <div className="video-area">
                  <video
                    ref={remoteVideoRef}
                    className="video-remote"
                    autoPlay
                    playsInline
                  />
                  {remoteStream && remoteVideoMuted ? (
                    <div className="video-remote-off" role="status">
                      O morador está com a câmera desligada
                    </div>
                  ) : null}
                  <video
                    ref={localVideoRef}
                    className="video-local"
                    autoPlay
                    playsInline
                    muted
                  />
                </div>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={hangupCall}
                  >
                    Desligar
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function GuestPage() {
  return (
    <Suspense fallback={<div className="container"><div className="card"><p>Carregando…</p></div></div>}>
      <GuestPageInner />
    </Suspense>
  );
}
