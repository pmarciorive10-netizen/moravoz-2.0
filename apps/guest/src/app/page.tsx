'use client';

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import type { Socket } from 'socket.io-client';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  createCall,
  createVisitRequest,
  getInvitation,
  getInvitationUnits,
  getUnitAvailability,
  invitationUnitLabel,
  openWithAccessCode,
  warmUpBackend,
  type AccessCodeOpenResult,
  type CallCreated,
  type InvitationUnit,
  type InvitationView,
} from '@/lib/api';
import {
  captureLocalMedia,
  connectGuestCallSocket,
  createPeerConnection,
  type CallAnsweredEvent,
  type CallEndedEvent,
  type CallSignalEvent,
} from '@/lib/calls';

/**
 * Fluxo do visitante (sem nome): código do convite -> escolhe a
 * unidade (só no QR do condomínio) -> confirma e a chamada começa
 * logo, tocando em TODOS os moradores da unidade (passo 5: o
 * visitante não escolhe morador nem vê nomes). O pedido de visita
 * continua a ser registado para o painel do síndico/porteiro, com o
 * nome genérico "Visitante"; a chamada usa o mesmo nome.
 */
const VISITOR_DISPLAY_NAME = 'Visitante';

type Stage = 'code' | 'loading' | 'units' | 'confirm' | 'calling' | 'access-code';

type CallStage = 'idle' | 'ringing' | 'in-call' | 'ended';

function endReasonMessage(endReason: string): string {
  switch (endReason) {
    case 'rejected':
      return 'A chamada foi recusada.';
    case 'timeout':
      return 'Ninguém atendeu. Tente novamente mais tarde.';
    case 'callee_hangup':
      return 'O morador encerrou a chamada.';
    case 'caller_hangup':
      return 'Chamada encerrada.';
    default:
      return 'Chamada encerrada.';
  }
}

/** Iniciais do nome (primeira e última palavra) para o avatar da espera. */
function initials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.charAt(0) ?? '';
  const last =
    parts.length > 1 ? parts[parts.length - 1]?.charAt(0) ?? '' : '';
  return (first + last).toUpperCase() || 'M';
}

/** Segundos em `m:ss` para o temporizador da espera. */
function formatRingTime(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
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
  // Convite ao nível do imóvel: ainda não há unidade — o visitante
  // escolhe-a no passo das unidades; quem chama mostra a escolhida.
  if (!invitation.unitCode) return '—';
  return invitation.unitBlock
    ? `Unidade ${invitation.unitCode} — Bloco ${invitation.unitBlock}`
    : `Unidade ${invitation.unitCode}`;
}

function GuestPageInner() {
  const searchParams = useSearchParams();
  const [stage, setStage] = useState<Stage>('code');
  const [code, setCode] = useState('');
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [token, setToken] = useState<string | null>(null);
  // Convite ao nível do imóvel: a unidade escolhida no passo das
  // unidades; no convite ao nível da unidade, é a unidade do convite.
  const [units, setUnits] = useState<readonly InvitationUnit[]>([]);
  const [selectedUnit, setSelectedUnit] = useState<InvitationUnit | null>(
    null,
  );
  // A unidade tem algum morador que pode atender? `null` enquanto
  // não se sabe (ainda a verificar).
  const [unitAvailable, setUnitAvailable] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  // Espera longa (>5 s) na abertura: quase de certeza o backend
  // gratuito a acordar do sono. Avisa-se em vez de deixar a página
  // muda a parecer travada para quem acabou de ler o QR.
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Casa de temporada: a senha da estadia vive só no estado do
  // formulário durante a submissão; nunca é guardada noutro lugar.
  const [accessCode, setAccessCode] = useState('');
  const [accessCodeOutcome, setAccessCodeOutcome] =
    useState<AccessCodeOpenResult | null>(null);

  // Chamada ao vivo com o morador (WebRTC direto, sinalização via backend).
  const [callStage, setCallStage] = useState<CallStage>('idle');
  const [callInfo, setCallInfo] = useState<CallCreated | null>(null);
  const [callError, setCallError] = useState<string | null>(null);
  const [callEndMessage, setCallEndMessage] = useState<string | null>(null);
  // Tempo de espera desde que a chamada começou a tocar.
  const [ringSeconds, setRingSeconds] = useState(0);
  // Tempo de chamada conectada (só apresentação, no topo da tela
  // cheia da chamada).
  const [callSeconds, setCallSeconds] = useState(0);
  const ringStartedAtRef = useRef<number | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  // Sem câmera (permissão negada ou indisponível) a chamada é só
  // por voz: a prévia local mostra "Sem câmera — só voz" em vez de
  // um retângulo preto a fingir vídeo.
  const [localHasCamera, setLocalHasCamera] = useState(false);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // A câmara do morador começa desligada: enquanto o track remoto
  // de vídeo está mudo, a página mostra o aviso em vez do vídeo.
  const [remoteVideoMuted, setRemoteVideoMuted] = useState(true);
  const socketRef = useRef<Socket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const cleanupCall = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    socketRef.current?.disconnect();
    socketRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setLocalHasCamera(false);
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
    // Cópia nova a cada track: o ontrack dispara uma vez por
    // track sobre o MESMO objeto de stream; sem cópia, o React
    // não rerenderiza quando o segundo track (áudio ou vídeo)
    // chega e o elemento de mídia pode ficar sem ele.
    setRemoteStream(new MediaStream(remote.getTracks()));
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
    // A área de vídeo só monta quando a chamada é atendida (durante
    // a espera não há vídeo): voltar a ligar o stream quando a tela
    // muda garante que o vídeo aparece ao atender.
  }, [localStream, callStage]);

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
    // Áudio do morador num elemento <audio> PRÓPRIO, só com os
    // tracks de áudio — nunca preso ao <video>. Com a câmera do
    // morador desligada não chegam imagens e o navegador pode
    // não reproduzir o elemento de vídeo (nem o áudio dentro
    // dele): era o bug de 16/12/2026, em que o visitante só ouvia
    // o morador depois de ele abrir a câmera. O <video> remoto
    // vai mudo para não duplicar a voz.
    const audioElement = remoteAudioRef.current;
    if (audioElement) {
      const audioTracks = remoteStream?.getAudioTracks() ?? [];
      audioElement.srcObject =
        audioTracks.length > 0 ? new MediaStream(audioTracks) : null;
      if (audioTracks.length > 0) {
        void audioElement.play().catch(() => {
          // Autoplay recusado: o próximo track/unmute tenta de
          // novo; a chamada em si não morre por isto.
        });
      }
    }
  }, [remoteStream, callStage]);

  // Cronômetro da chamada conectada.
  useEffect(() => {
    if (callStage !== 'in-call') {
      return undefined;
    }
    const startedAt = Date.now();
    setCallSeconds(0);
    const timer = window.setInterval(() => {
      setCallSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callStage]);

  // Temporizador da espera: conta desde que a chamada começou a
  // tocar e pára quando atende, desliga ou termina.
  useEffect(() => {
    if (callStage !== 'ringing') {
      return undefined;
    }
    ringStartedAtRef.current = Date.now();
    setRingSeconds(0);
    const timer = window.setInterval(() => {
      const started = ringStartedAtRef.current;
      setRingSeconds(
        started ? Math.floor((Date.now() - started) / 1000) : 0,
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callStage]);

  async function startCall() {
    if (!token || callStage === 'ringing' || callStage === 'in-call') {
      return;
    }
    setCallError(null);
    setCallEndMessage(null);
    setCallStage('ringing');
    let stream: MediaStream;
    let hasCamera: boolean;
    try {
      // Só o microfone é obrigatório: a câmera negada cai para
      // chamada só por voz (ver lib/calls.ts).
      ({ stream, hasCamera } = await captureLocalMedia());
    } catch {
      setCallError(
        'Não foi possível usar o microfone. Verifique a permissão do navegador e tente novamente. A câmera é opcional: sem ela, a chamada é só por voz.',
      );
      setCallStage('idle');
      return;
    }
    localStreamRef.current = stream;
    setLocalStream(stream);
    setLocalHasCamera(hasCamera);
    let call: CallCreated;
    try {
      // A unidade viaja na chamada: obrigatória no convite ao nível
      // do imóvel e tem de coincidir com a unidade do convite ao
      // nível da unidade.
      call = await createCall(
        token,
        VISITOR_DISPLAY_NAME,
        selectedUnit?.id ?? invitation?.unitId ?? undefined,
      );
    } catch (err) {
      cleanupCall();
      if (err instanceof ApiError && err.status === 404) {
        setCallError('Convite inválido ou expirado. Confira o código e tente novamente.');
      } else if (err instanceof ApiError && err.status === 409) {
        // Sem moradores disponíveis ou sem ponto de chamada: a
        // mensagem do servidor distingue os dois casos.
        const serverMessage =
          err.body && typeof err.body === 'object'
            ? (err.body as { message?: unknown }).message
            : null;
        setCallError(
          typeof serverMessage === 'string' && serverMessage
            ? serverMessage
            : 'Não foi possível iniciar a chamada nesta unidade.',
        );
        if (
          typeof serverMessage === 'string' &&
          serverMessage.includes('moradores disponíveis')
        ) {
          setUnitAvailable(false);
        }
      } else {
        setCallError('Não foi possível iniciar a chamada. Verifique a conexão e tente novamente.');
      }
      setCallStage('idle');
      return;
    }
    setCallInfo(call);
    const socket = connectGuestCallSocket(call.guestSessionToken, call.callId);
    socketRef.current = socket;
    socket.on('call-answered', async (_event: CallAnsweredEvent) => {
      // Foto do visitante desativada (2026-12-15, decisão do Marcio).
      const pc = await createPeerConnection(
        stream,
        handleRemoteStream,
        (candidate) => {
          socket.emit('call-signal', {
            callId: call.callId,
            type: 'ice-candidate',
            data: candidate.toJSON(),
          });
        },
        token,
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
        setCallError('Não foi possível estabelecer a conexão de vídeo.');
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
      setCallError('Não foi possível conectar ao servidor de chamadas. Tente novamente.');
      setCallStage('idle');
      cleanupCall();
    });
  }

  function hangupCall(message = 'Chamada encerrada.') {
    const call = callInfo;
    if (call && socketRef.current) {
      socketRef.current.emit('call-hangup', { callId: call.callId });
    }
    setCallEndMessage(message);
    setCallStage('ended');
    cleanupCall();
  }

  /** Voltar à escolha da unidade (só no convite ao nível do imóvel). */
  function backToUnits() {
    cleanupCall();
    setCallStage('idle');
    setCallInfo(null);
    setCallEndMessage(null);
    setCallError(null);
    setSelectedUnit(null);
    setUnitAvailable(null);
    setStage('units');
  }

  /** Voltar à confirmação (depois de cancelar ou terminar). */
  function backToConfirm() {
    cleanupCall();
    setCallStage('idle');
    setCallInfo(null);
    setCallEndMessage(null);
    setCallError(null);
    setStage('confirm');
  }

  const validateToken = useCallback(async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError('Digite o código do convite.');
      return;
    }
    setError(null);
    setLoading(true);
    setWaking(false);
    setStage('loading');
    const wakingTimer = window.setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      const view = await getInvitation(trimmed);
      setInvitation(view);
      setToken(trimmed);
      if (view.organizationType === 'seasonal_house') {
        // Casa de temporada: não há chamada nem lista de moradores —
        // o hóspede abre a porta com a senha da estadia.
        setUnits([]);
        setSelectedUnit(null);
        setUnitAvailable(null);
        setAccessCode('');
        setAccessCodeOutcome(null);
        setStage('access-code');
        return;
      }
      if (view.requiresUnitChoice) {
        // QR ao nível do imóvel: primeiro a unidade, depois a
        // confirmação da chamada para essa unidade.
        const invitationUnits = await getInvitationUnits(trimmed);
        setUnits(invitationUnits);
        setSelectedUnit(null);
        setUnitAvailable(null);
        setStage('units');
        return;
      }
      // Convite ao nível da unidade: a unidade já é conhecida — só
      // falta confirmar a chamada (que toca em todos os moradores).
      setUnits([]);
      setSelectedUnit(
        view.unitId && view.unitCode
          ? { id: view.unitId, code: view.unitCode, block: view.unitBlock }
          : null,
      );
      const availability = await getUnitAvailability(trimmed);
      setUnitAvailable(availability.available);
      setStage('confirm');
    } catch (err) {
      setInvitation(null);
      setToken(null);
      setUnits([]);
      setSelectedUnit(null);
      setUnitAvailable(null);
      setAccessCode('');
      setAccessCodeOutcome(null);
      if (err instanceof ApiTimeoutError) {
        // Sem resposta em 90 s: ligação/servidor, nunca convite
        // inválido — o convite nem chegou a ser verificado.
        setError(
          'O servidor demorou demais para responder. Verifique a sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente novamente.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitas tentativas. Aguarde alguns minutos e tente novamente.');
      } else {
        setError('Não foi possível verificar o convite. Verifique a conexão e tente novamente.');
      }
      setStage('code');
    } finally {
      window.clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Acorda o backend já na abertura (quem digita o código à mão
    // ganha o tempo de escrita; quem vem do QR valida logo a seguir,
    // e o ping é no máximo um por minuto).
    warmUpBackend();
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

  /** Unidade escolhida no convite ao nível do imóvel: confirma a chamada para ela. */
  async function selectUnit(unit: InvitationUnit) {
    if (!token) {
      return;
    }
    setError(null);
    setLoading(true);
    setWaking(false);
    const wakingTimer = window.setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      const availability = await getUnitAvailability(token, unit.id);
      setSelectedUnit(unit);
      setUnitAvailable(availability.available);
      setStage('confirm');
    } catch (err) {
      if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder. Verifique a sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente novamente.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitas tentativas. Aguarde alguns minutos e tente novamente.');
      } else {
        setError('Não foi possível verificar esta unidade. Verifique a conexão e tente novamente.');
      }
    } finally {
      window.clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }

  /**
   * "Tentar novamente" nos becos sem saída (condomínio sem unidades,
   * unidade sem moradores disponíveis): repete só a verificação,
   * com o mesmo convite e sem recarregar a página — como o "Ligar
   * de novo" repete a chamada. Se continuar indisponível, volta ao
   * mesmo aviso, com o botão outra vez disponível; nunca repete
   * sozinho.
   */
  async function recheckAvailability(recheck: () => Promise<void>) {
    if (loading) {
      return;
    }
    setError(null);
    setLoading(true);
    setWaking(false);
    const wakingTimer = window.setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      await recheck();
    } catch (err) {
      if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder. Verifique a sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente novamente.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitas tentativas. Aguarde alguns minutos e tente novamente.');
      } else {
        setError('Não foi possível verificar novamente. Verifique a conexão e tente novamente.');
      }
    } finally {
      window.clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }

  /** Condomínio sem unidades: podem ter sido registadas entretanto. */
  function retryUnits() {
    const currentToken = token;
    if (!currentToken) {
      return;
    }
    void recheckAvailability(async () => {
      setUnits(await getInvitationUnits(currentToken));
    });
  }

  /** Unidade sem moradores disponíveis: podem ter ficado online. */
  function retryUnitAvailability() {
    const currentToken = token;
    if (!currentToken) {
      return;
    }
    void recheckAvailability(async () => {
      // A mesma verificação da primeira vez: com a unidade escolhida
      // no QR do condomínio, sem unidade no QR da própria unidade.
      const availability = await getUnitAvailability(
        currentToken,
        invitation?.requiresUnitChoice ? selectedUnit?.id : undefined,
      );
      setUnitAvailable(availability.available);
    });
  }

  /**
   * Casa de temporada: abre a porta com a senha da estadia. A senha
   * vive só no estado do formulário e é limpa logo após a submissão.
   */
  async function submitAccessCode(event: FormEvent) {
    event.preventDefault();
    if (!token) {
      setError('Convite inválido ou expirado. Confira o código e tente novamente.');
      setStage('code');
      return;
    }
    const pin = accessCode.trim();
    if (!/^\d{6}$/.test(pin)) {
      setError('Digite a senha da estadia (6 dígitos).');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const result = await openWithAccessCode(token, pin);
      setAccessCodeOutcome(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('Código inválido ou expirado.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitas tentativas. Tenta novamente mais tarde.');
      } else {
        setError(
          'Não foi possível abrir a porta. Verifique a conexão e tente novamente.',
        );
      }
    } finally {
      setAccessCode('');
      setLoading(false);
    }
  }

  /** Voltar ao formulário da senha (depois de abrir a porta). */
  function resetAccessCode() {
    setAccessCode('');
    setAccessCodeOutcome(null);
    setError(null);
  }

  /**
   * Confirmar a chamada: regista o pedido de visita (nome genérico
   * "Visitante", para o painel do síndico/porteiro — um pedido
   * pendente por tentativa de chamada, ao nível da unidade) e
   * começa logo a chamada, que toca em todos os moradores da
   * unidade.
   */
  async function confirmCall(event: FormEvent) {
    event.preventDefault();
    if (!token) {
      setError('Convite inválido ou expirado. Confira o código e tente novamente.');
      setStage('code');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      await createVisitRequest(
        token,
        VISITOR_DISPLAY_NAME,
        selectedUnit?.id ?? invitation?.unitId ?? undefined,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente novamente.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitas tentativas. Aguarde alguns minutos e tente novamente.');
      } else {
        setError('Não foi possível registrar a visita. Verifique a conexão e tente novamente.');
      }
      setLoading(false);
      return;
    }
    setLoading(false);
    setStage('calling');
    await startCall();
  }

  // Unidade a mostrar: a escolhida no convite ao nível do imóvel,
  // ou a unidade do convite ao nível da unidade.
  const displayUnitLabel = selectedUnit
    ? `Unidade ${invitationUnitLabel(selectedUnit)}`
    : invitation
      ? unitLabel(invitation)
      : '—';

  const isSeasonalHouse =
    invitation?.organizationType === 'seasonal_house';

  return (
    <div className="container">
      <div className="card">
        <h1>
          {isSeasonalHouse && invitation
            ? invitation.organizationName
            : 'Acesso de visitante'}
        </h1>
        <p className="subtitle">
          {isSeasonalHouse
            ? 'Casa de temporada MoraVoz. Digite a senha da estadia para abrir a porta.'
            : 'Chame a unidade por voz e vídeo e fale com o morador.'}
        </p>

        {stage === 'loading' ? (
          <p>
            {waking
              ? 'O servidor está acordando… Isso pode levar até um minuto. Não feche esta página.'
              : 'Verificando o convite…'}
          </p>
        ) : null}

        {stage !== 'loading' && loading && waking ? (
          <div className="alert alert-info" role="status">
            O servidor está acordando… Isso pode levar até um minuto.
            Não feche esta página.
          </div>
        ) : null}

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

        {stage === 'access-code' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você chegou à {invitation.organizationName}.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Casa</span>
                <span className="value">{invitation.organizationName}</span>
              </li>
              <li>
                <span className="label">Convite válido até</span>
                <span className="value">
                  {formatDateTime(invitation.expiresAt)}
                </span>
              </li>
            </ul>
            {accessCodeOutcome ? (
              <>
                <div className="alert alert-success" role="status">
                  Código aceito.
                </div>
                {accessCodeOutcome.result === 'device_offline' ||
                accessCodeOutcome.status === 'device_offline' ? (
                  <p>
                    Comando registrado, mas nenhum módulo conectado — a porta
                    não abriu.
                  </p>
                ) : (
                  <p>A porta está abrindo.</p>
                )}
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={resetAccessCode}
                  >
                    Tentar novamente
                  </button>
                </div>
              </>
            ) : (
              <form onSubmit={submitAccessCode}>
                <div className="field">
                  <label htmlFor="senha-estadia">Senha da estadia</label>
                  <input
                    id="senha-estadia"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    autoComplete="one-time-code"
                    placeholder="6 dígitos"
                    value={accessCode}
                    onChange={(event) =>
                      setAccessCode(
                        event.target.value.replace(/\D/g, '').slice(0, 6),
                      )
                    }
                    disabled={loading}
                  />
                </div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={loading || accessCode.length !== 6}
                >
                  Abrir a porta
                </button>
              </form>
            )}
          </>
        ) : null}

        {stage === 'units' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você chegou ao {invitation.organizationName}.
              Escolha a unidade para onde você vai.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{invitation.organizationName}</span>
              </li>
              <li>
                <span className="label">Convite válido até</span>
                <span className="value">{formatDateTime(invitation.expiresAt)}</span>
              </li>
            </ul>
            {units.length === 0 ? (
              <>
                <div className="alert alert-error" role="alert">
                  Não há unidades disponíveis neste condomínio. Fale com o
                  síndico.
                </div>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={retryUnits}
                    disabled={loading}
                  >
                    {loading ? 'Verificando…' : 'Tentar novamente'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>Para qual unidade você vai?</p>
                <ul className="tenant-list">
                  {units.map((unit) => (
                    <li key={unit.id}>
                      <button
                        type="button"
                        onClick={() => void selectUnit(unit)}
                        disabled={loading}
                      >
                        <span className="tenant-role">
                          Unidade {invitationUnitLabel(unit)}
                        </span>
                        <span className="tenant-id">
                          {unit.block ? `Bloco ${unit.block}` : 'Sem bloco'}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : null}

        {stage === 'confirm' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você chegou ao {invitation.organizationName},{' '}
              {displayUnitLabel}.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{invitation.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{displayUnitLabel}</span>
              </li>
              <li>
                <span className="label">Convite válido até</span>
                <span className="value">{formatDateTime(invitation.expiresAt)}</span>
              </li>
            </ul>
            {unitAvailable === false ? (
              <div className="alert alert-error" role="alert">
                Não há moradores disponíveis nesta unidade no momento.
                Fale com o síndico ou tente novamente mais tarde.
              </div>
            ) : (
              <form onSubmit={confirmCall}>
                <p>
                  A chamada toca para os moradores da unidade. Quem
                  atender fala com você e pode abrir o portão.
                </p>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={loading}
                >
                  Chamar a unidade
                </button>
              </form>
            )}
            {invitation.requiresUnitChoice || unitAvailable === false ? (
              <div className="actions-row">
                {unitAvailable === false ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={retryUnitAvailability}
                    disabled={loading}
                  >
                    {loading ? 'Verificando…' : 'Tentar novamente'}
                  </button>
                ) : null}
                {invitation.requiresUnitChoice ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={backToUnits}
                    disabled={loading}
                  >
                    Escolher outra unidade
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}

        {stage === 'calling' && invitation ? (
          <>
            {callError && callStage !== 'in-call' ? (
              <div className="alert alert-error" role="alert">
                {callError}
              </div>
            ) : null}

            {callStage === 'ringing' ? (
              <div className="waiting" role="status">
                <div className="waiting-avatar" aria-hidden="true">
                  {initials(invitation.organizationName)}
                </div>
                <p className="waiting-name">Chamando a unidade…</p>
                <p className="waiting-org">
                  {invitation.organizationName} — {displayUnitLabel}
                </p>
                <p className="waiting-status">
                  Tocando para os moradores da unidade…
                </p>
                {localStream && !localHasCamera ? (
                  <p className="waiting-status">
                    Sem câmera: a chamada é só por voz. O morador ouve
                    você, mas não vê a sua imagem.
                  </p>
                ) : null}
                <p className="waiting-timer">
                  {formatRingTime(ringSeconds)}
                </p>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => hangupCall('Chamada cancelada.')}
                >
                  Cancelar
                </button>
              </div>
            ) : null}

            {callStage === 'in-call' ? (
              <div className="call-fullscreen">
                <video
                  ref={remoteVideoRef}
                  className="video-remote"
                  autoPlay
                  playsInline
                  muted
                />
                {/* Voz do morador: elemento próprio, independente
                    da câmera dele estar ligada ou desligada. */}
                <audio ref={remoteAudioRef} autoPlay />
                {remoteVideoMuted ? (
                  <div className="video-remote-off" role="status">
                    <div
                      className="video-remote-off-avatar"
                      aria-hidden="true"
                    >
                      {initials(invitation.organizationName)}
                    </div>
                    <p className="video-remote-off-name">
                      {invitation.organizationName}
                    </p>
                    <p className="video-remote-off-status">
                      O morador está com a câmera desligada
                    </p>
                  </div>
                ) : null}
                <div className="call-top-overlay">
                  <p className="call-top-name">{invitation.organizationName}</p>
                  <p className="call-top-detail" role="status">
                    {displayUnitLabel} · Chamada conectada ·{' '}
                    {formatRingTime(callSeconds)}
                  </p>
                </div>
                {localHasCamera ? (
                  <video
                    ref={localVideoRef}
                    className="video-local"
                    autoPlay
                    playsInline
                    muted
                    aria-label="A sua câmera"
                  />
                ) : (
                  <div className="video-local-off" role="status">
                    Sem câmera — só voz
                  </div>
                )}
                <div className="call-bottom-overlay">
                  {callError ? (
                    <div className="alert alert-error" role="alert">
                      {callError}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-danger call-end-button"
                    onClick={() => hangupCall()}
                  >
                    Encerrar
                  </button>
                </div>
              </div>
            ) : null}

            {callStage === 'idle' || callStage === 'ended' ? (
              <>
                {callEndMessage ? <p>{callEndMessage}</p> : null}
                <p>
                  Você pode chamar a unidade por voz e vídeo. Um morador
                  atende no aplicativo e depois abre o portão — esta
                  página não abre o portão.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void startCall()}
                    disabled={unitAvailable === false}
                  >
                    Chamar novamente
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={backToConfirm}
                  >
                    Voltar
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
