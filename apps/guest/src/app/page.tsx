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
  getInvitationUnits,
  getUnitResidents,
  getUnitResidentsForUnit,
  invitationUnitLabel,
  openWithAccessCode,
  type AccessCodeOpenResult,
  type CallCreated,
  type InvitationUnit,
  type InvitationView,
  type UnitResident,
} from '@/lib/api';
import {
  connectGuestCallSocket,
  createPeerConnection,
  type CallAnsweredEvent,
  type CallEndedEvent,
  type CallSignalEvent,
} from '@/lib/calls';

/**
 * Fluxo do visitante (sem nome): código do convite -> escolhe o
 * morador -> confirma e a chamada começa logo. O pedido de visita
 * continua a ser registado para o painel do síndico/porteiro, com o
 * nome genérico "Visitante"; a chamada usa o mesmo nome.
 */
const VISITOR_DISPLAY_NAME = 'Visitante';

type Stage = 'code' | 'loading' | 'units' | 'residents' | 'calling' | 'access-code';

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

function roleLabel(role: string): string {
  switch (role) {
    case 'resident_owner':
      return 'Proprietário';
    case 'resident':
      return 'Morador';
    case 'dependent':
      return 'Dependente';
    case 'syndic':
      return 'Síndico';
    case 'org_admin':
      return 'Administrador';
    case 'doorman':
      return 'Porteiro';
    default:
      return 'Morador';
  }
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
  const [residents, setResidents] = useState<readonly UnitResident[]>([]);
  const [selectedResidentId, setSelectedResidentId] = useState<string | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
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
  const ringStartedAtRef = useRef<number | null>(null);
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
    // A área de vídeo só monta quando a chamada é atendida (durante
    // a espera não há vídeo): voltar a ligar o stream quando a tela
    // muda garante que o vídeo aparece ao atender.
  }, [localStream, callStage]);

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
    // Idem para o vídeo do morador.
  }, [remoteStream, callStage]);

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

  async function startCall(residentUserId: string) {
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
      // A unidade viaja na chamada: obrigatória no convite ao nível
      // do imóvel e tem de coincidir com a unidade do convite ao
      // nível da unidade.
      call = await createCall(
        token,
        VISITOR_DISPLAY_NAME,
        residentUserId,
        selectedUnit?.id ?? invitation?.unitId ?? undefined,
      );
    } catch (err) {
      cleanupCall();
      if (err instanceof ApiError && err.status === 404) {
        setCallError('Convite inválido ou expirado. Confira o código e tente de novo.');
      } else if (err instanceof ApiError && err.status === 409) {
        setCallError('Não há ponto de chamada configurado para esta unidade.');
      } else if (err instanceof ApiError && err.status === 400) {
        setCallError('Morador inválido para esta unidade. Escolha outro morador.');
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
    setResidents([]);
    setSelectedResidentId(null);
    setStage('units');
  }

  /** Voltar à escolha do morador (depois de cancelar ou terminar). */
  function backToResidents() {
    cleanupCall();
    setCallStage('idle');
    setCallInfo(null);
    setCallEndMessage(null);
    setCallError(null);
    setStage('residents');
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
      if (view.organizationType === 'seasonal_house') {
        // Casa de temporada: não há chamada nem lista de moradores —
        // o hóspede abre a porta com a senha da estadia.
        setUnits([]);
        setSelectedUnit(null);
        setResidents([]);
        setSelectedResidentId(null);
        setAccessCode('');
        setAccessCodeOutcome(null);
        setStage('access-code');
        return;
      }
      if (view.requiresUnitChoice) {
        // QR ao nível do imóvel: primeiro a unidade, só depois os
        // moradores dessa unidade.
        const invitationUnits = await getInvitationUnits(trimmed);
        setUnits(invitationUnits);
        setSelectedUnit(null);
        setResidents([]);
        setSelectedResidentId(null);
        setStage('units');
        return;
      }
      // Convite ao nível da unidade: a unidade já é conhecida.
      setUnits([]);
      setSelectedUnit(
        view.unitId && view.unitCode
          ? { id: view.unitId, code: view.unitCode, block: view.unitBlock }
          : null,
      );
      const unitResidents = await getUnitResidents(trimmed);
      setResidents(unitResidents);
      // Com um só morador, já fica selecionado: é só confirmar.
      const onlyResident =
        unitResidents.length === 1 ? unitResidents[0] : undefined;
      setSelectedResidentId(onlyResident ? onlyResident.userId : null);
      setStage('residents');
    } catch (err) {
      setInvitation(null);
      setToken(null);
      setUnits([]);
      setSelectedUnit(null);
      setResidents([]);
      setSelectedResidentId(null);
      setAccessCode('');
      setAccessCodeOutcome(null);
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

  /** Unidade escolhida no convite ao nível do imóvel: carrega os moradores dela. */
  async function selectUnit(unit: InvitationUnit) {
    if (!token) {
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const unitResidents = await getUnitResidentsForUnit(token, unit.id);
      setSelectedUnit(unit);
      setResidents(unitResidents);
      // Com um só morador, já fica selecionado: é só confirmar.
      const onlyResident =
        unitResidents.length === 1 ? unitResidents[0] : undefined;
      setSelectedResidentId(onlyResident ? onlyResident.userId : null);
      setStage('residents');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível carregar os moradores desta unidade. Verifique a ligação e tente de novo.');
      }
    } finally {
      setLoading(false);
    }
  }

  /**
   * Casa de temporada: abre a porta com a senha da estadia. A senha
   * vive só no estado do formulário e é limpa logo após a submissão.
   */
  async function submitAccessCode(event: FormEvent) {
    event.preventDefault();
    if (!token) {
      setError('Convite inválido ou expirado. Confira o código e tente de novo.');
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
        setError('Demasiadas tentativas. Tenta novamente mais tarde.');
      } else {
        setError(
          'Não foi possível abrir a porta. Verifique a ligação e tente de novo.',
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
   * Confirmar o morador: regista o pedido de visita (nome genérico
   * "Visitante", para o painel do síndico/porteiro) e começa logo a
   * chamada dirigida a esse morador.
   */
  async function confirmResident(event: FormEvent) {
    event.preventDefault();
    if (!token || !selectedResidentId) {
      setError('Escolha o morador para ligar.');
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
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível registar a visita. Verifique a ligação e tente de novo.');
      }
      setLoading(false);
      return;
    }
    setLoading(false);
    setStage('calling');
    await startCall(selectedResidentId);
  }

  const selectedResident =
    residents.find((resident) => resident.userId === selectedResidentId) ??
    null;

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
            : 'Você foi convidado para um condomínio MoraVoz. Confirme o convite, escolha o morador e ligue.'}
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
                  Código aceite.
                </div>
                {accessCodeOutcome.result === 'device_offline' ||
                accessCodeOutcome.status === 'device_offline' ? (
                  <p>
                    Comando registado, mas nenhum módulo ligado — a porta
                    não abriu.
                  </p>
                ) : (
                  <p>A porta está a abrir.</p>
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
              Você foi convidado para o {invitation.organizationName}.
              Escolha a unidade para onde vai.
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
              <div className="alert alert-error" role="alert">
                Não há unidades disponíveis neste condomínio. Fale com o
                síndico.
              </div>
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

        {stage === 'residents' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você foi convidado para o {invitation.organizationName},{' '}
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
            {residents.length === 0 ? (
              <div className="alert alert-error" role="alert">
                Não há moradores disponíveis nesta unidade. Fale com o
                síndico.
              </div>
            ) : (
              <form onSubmit={confirmResident}>
                <p>Para quem quer ligar?</p>
                <ul className="tenant-list">
                  {residents.map((resident) => (
                    <li key={resident.userId}>
                      <button
                        type="button"
                        className={
                          resident.userId === selectedResidentId
                            ? 'selected'
                            : undefined
                        }
                        onClick={() =>
                          setSelectedResidentId(resident.userId)
                        }
                      >
                        <span className="tenant-role">{resident.fullName}</span>
                        <span className="tenant-id">
                          {roleLabel(resident.role)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={loading || !selectedResidentId}
                >
                  {selectedResident
                    ? `Ligar para ${selectedResident.fullName}`
                    : 'Escolha o morador'}
                </button>
              </form>
            )}
            {invitation.requiresUnitChoice ? (
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={backToUnits}
                >
                  Escolher outra unidade
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {stage === 'calling' && invitation ? (
          <>
            {callError ? (
              <div className="alert alert-error" role="alert">
                {callError}
              </div>
            ) : null}

            {callStage === 'ringing' ? (
              <div className="waiting" role="status">
                <div className="waiting-avatar" aria-hidden="true">
                  {initials(selectedResident?.fullName ?? 'Morador')}
                </div>
                <p className="waiting-name">
                  A chamar{' '}
                  {selectedResident
                    ? selectedResident.fullName
                    : 'o morador'}
                  …
                </p>
                <p className="waiting-org">
                  {invitation.organizationName} — {displayUnitLabel}
                </p>
                <p className="waiting-status">A chamar o morador…</p>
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
              <>
                <p role="status">Ligação estabelecida.</p>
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
                    onClick={() => hangupCall()}
                  >
                    Desligar
                  </button>
                </div>
              </>
            ) : null}

            {callStage === 'idle' || callStage === 'ended' ? (
              <>
                {callEndMessage ? <p>{callEndMessage}</p> : null}
                <p>
                  Pode chamar o morador por voz e vídeo. O morador atende
                  no painel e depois abre o portão — esta página não abre
                  o portão.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() =>
                      selectedResidentId
                        ? void startCall(selectedResidentId)
                        : undefined
                    }
                    disabled={!selectedResidentId}
                  >
                    Ligar de novo
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={backToResidents}
                  >
                    Escolher outro morador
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
