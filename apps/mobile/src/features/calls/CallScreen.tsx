// Tela da chamada ao vivo (apps/mobile), em tela cheia estilo
// WhatsApp: o vídeo do visitante cobre a tela inteira (cover, com
// corte nas bordas), a prévia do morador flutua num PiP arredondado
// (tocar troca os dois) e nome/tempo e controles são sobreposições
// sobre o vídeo. Sem vídeo do visitante, um fundo da marca com
// avatar e nome ocupa a tela toda. Botões "Abrir portão" e
// "Encerrar" e os
// controles da chamada: microfone (silenciar/reativar), viva-voz
// (saída de áudio) e câmera. A câmera do morador começa DESLIGADA:
// o visitante não vê o morador até ele tocar em "Câmera"; a
// miniatura mostra "Câmera desligada" enquanto estiver desligada.
// Sem câmera (permissão negada ou indisponível) a chamada é só
// por voz: a miniatura diz "Sem câmera — só voz" e o controle da
// câmera fica desativado como "Indisponível", nunca fingindo que
// liga. O botão voltar do Android nunca derruba a chamada em
// silêncio: pede confirmação ("Encerrar chamada?") e só encerra
// pelo mesmo `onHangup` do botão Encerrar. O microfone começa
// ligado, como sempre. A mídia é WebRTC direta
// (P2P) com o navegador do visitante; a sinalização passa pelo
// backend. O resultado do botão do portão vem do backend — sem
// dispositivo ligado, a mensagem diz isso mesmo.
//
// Microfone e viva-voz são controles locais e honestos:
// - silenciar só muda `enabled` no track de áudio local (sem
//   renegociar nem tocar na sinalização) e o estado mostrado é
//   lido de volta do track;
// - o viva-voz pede a rota ao módulo nativo (AudioManager) e o
//   estado mostrado é a rota real devolvida — se o sistema manter
//   Bluetooth/fone, a tela diz isso em vez de fingir "ligado".
//   Ao desmontar (fim da chamada), a rota de antes é reposta;
//   o `stopCall` nativo repõe também. No iOS ainda não há módulo
//   nativo de áudio: o viva-voz aparece como indisponível e o
//   microfone funciona na mesma.
// ===========================================================================
// Nota sobre a mídia: o vídeo remoto só aparece quando a ligação P2P
// estabelece (STUN público). Se a rede bloquear o P2P, o vídeo fica
// preto e a chamada não tem mídia — é uma limitação documentada em
// docs/architecture/live-call.md (TURN é o próximo passo).
// ===========================================================================
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  BackHandler,
  Pressable,
  StatusBar,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { RTCView, type MediaStream } from 'react-native-webrtc';
import type { GateOpenResult } from '../../services/api';
import {
  getCallAudioRoute,
  restoreCallAudioRoute,
  setCallSpeakerphoneOn,
  type CallAudioRouteState,
} from '../../services/call-keep-alive';
import {
  isLocalMicrophoneEnabled,
  setLocalMicrophoneEnabled,
} from '../../services/calls';
import { GradientButton } from '../../app/GradientButton';
import { styles } from '../../app/styles';

interface CallScreenProps {
  readonly visitorName: string;
  readonly unitCode: string;
  readonly localStream: MediaStream | null;
  readonly remoteStream: MediaStream | null;
  readonly localVideoEnabled: boolean;
  /**
   * `false` = chamada só por voz (sem track de vídeo local): o
   * controle da câmera fica desativado como indisponível.
   */
  readonly cameraAvailable: boolean;
  readonly onToggleCamera: () => void;
  readonly gateResult: GateOpenResult | null;
  /** Nome do módulo escolhido no seletor multi-portão (null = caminho de sempre). */
  readonly chosenGateName?: string | null;
  readonly gateError: string | null;
  readonly gateLoading: boolean;
  readonly onOpenGate: () => void;
  readonly onHangup: () => void;
}

export function CallScreen({
  visitorName,
  unitCode,
  localStream,
  remoteStream,
  localVideoEnabled,
  cameraAvailable,
  onToggleCamera,
  gateResult,
  chosenGateName,
  gateError,
  gateLoading,
  onOpenGate,
  onHangup,
}: CallScreenProps) {
  // Estado real do microfone, lido do track de áudio local
  // (null = sem track de áudio: controle indisponível).
  const [microphoneEnabled, setMicrophoneEnabled] = useState<boolean | null>(
    () => (localStream ? isLocalMicrophoneEnabled(localStream) : null),
  );
  // Rota de áudio real reportada pelo nativo (null depois de
  // verificar = indisponível neste aparelho/build, ex.: iOS).
  const [audioRoute, setAudioRoute] = useState<CallAudioRouteState | null>(
    null,
  );
  const [audioRouteChecked, setAudioRouteChecked] = useState(false);
  const [speakerBusy, setSpeakerBusy] = useState(false);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  // Vídeo do visitante mudo (câmera dele desligada ou ainda sem
  // imagens): mostra o fundo com avatar em tela cheia em vez de
  // um retângulo preto. Lido do track remoto, como na página do
  // visitante — sem sinalização extra.
  const [remoteVideoMuted, setRemoteVideoMuted] = useState(true);
  // PiP trocado com o vídeo principal (tocar no PiP alterna).
  const [pipSwapped, setPipSwapped] = useState(false);
  // Tempo de chamada desde que esta tela montou (atendimento).
  const [callSeconds, setCallSeconds] = useState(0);
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const mountedRef = useRef(true);
  const routeRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Confirmação do botão voltar aberta: um segundo voltar rápido
  // não empilha outro diálogo por cima.
  const backConfirmOpenRef = useRef(false);

  // Se a stream local mudar (nova chamada), reler o estado real do
  // microfone em vez de manter o da chamada anterior.
  useEffect(() => {
    setMicrophoneEnabled(
      localStream ? isLocalMicrophoneEnabled(localStream) : null,
    );
  }, [localStream]);

  // Observar o track de vídeo remoto: mudo = sem imagens do
  // visitante (câmera desligada ou P2P ainda estabelecendo).
  useEffect(() => {
    const track = remoteStream?.getVideoTracks()[0] ?? null;
    if (!track) {
      setRemoteVideoMuted(true);
      return undefined;
    }
    setRemoteVideoMuted(track.muted);
    track.onmute = () => setRemoteVideoMuted(true);
    track.onunmute = () => setRemoteVideoMuted(false);
    return () => {
      track.onmute = null;
      track.onunmute = null;
    };
  }, [remoteStream]);

  // Sem câmera local ligada não há o que trocar: o visitante volta
  // a ser o vídeo principal.
  useEffect(() => {
    if (!localVideoEnabled) {
      setPipSwapped(false);
    }
  }, [localVideoEnabled]);

  // Botão voltar do Android durante a chamada: nunca encerra em
  // silêncio nem sai do aplicativo — pede confirmação e só o
  // "Encerrar" chama o mesmo `onHangup` do botão da tela. Com o
  // seletor de portões aberto, quem recebe o voltar é o diálogo
  // do seletor (Modal), que fecha sem tocar na chamada.
  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        if (!backConfirmOpenRef.current) {
          backConfirmOpenRef.current = true;
          Alert.alert(
            'Encerrar chamada?',
            'A chamada com o visitante será encerrada.',
            [
              {
                text: 'Cancelar',
                style: 'cancel',
                onPress: () => {
                  backConfirmOpenRef.current = false;
                },
              },
              {
                text: 'Encerrar',
                style: 'destructive',
                onPress: () => {
                  backConfirmOpenRef.current = false;
                  onHangup();
                },
              },
            ],
            {
              cancelable: true,
              onDismiss: () => {
                backConfirmOpenRef.current = false;
              },
            },
          );
        }
        return true;
      },
    );
    return () => subscription.remove();
  }, [onHangup]);

  // Cronômetro da chamada (só apresentação).
  useEffect(() => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      setCallSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // Ao entrar na chamada, ler a rota de áudio real (pode já ser
  // Bluetooth/fone). Ao sair (desmontar), repor a rota de antes da
  // chamada — sem efeito se o viva-voz nunca foi mexido.
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    void getCallAudioRoute().then((state) => {
      if (!cancelled) {
        setAudioRoute(state);
        setAudioRouteChecked(true);
      }
    });
    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (routeRecheckTimerRef.current !== null) {
        clearTimeout(routeRecheckTimerRef.current);
        routeRecheckTimerRef.current = null;
      }
      restoreCallAudioRoute();
    };
  }, []);

  function toggleMicrophone() {
    if (!localStream) {
      return;
    }
    // Ler o estado real antes de inverter: a tela nunca decide a
    // partir de um estado velho.
    const current = isLocalMicrophoneEnabled(localStream);
    if (current === null) {
      setMicrophoneEnabled(null);
      setAudioNotice('Microfone indisponível nesta chamada.');
      return;
    }
    const applied = setLocalMicrophoneEnabled(localStream, !current);
    setMicrophoneEnabled(applied);
    if (applied === null) {
      setAudioNotice('Microfone indisponível nesta chamada.');
    }
  }

  async function toggleSpeakerphone() {
    if (speakerBusy || !audioRouteChecked) {
      return;
    }
    if (audioRoute === null) {
      setAudioNotice(
        'Viva-voz indisponível neste aparelho. O áudio continua na saída atual.',
      );
      return;
    }
    const desired = audioRoute.route !== 'speaker';
    setSpeakerBusy(true);
    setAudioNotice(null);
    const result = await setCallSpeakerphoneOn(desired);
    if (!mountedRef.current) {
      return;
    }
    setSpeakerBusy(false);
    if (result === null) {
      setAudioRoute(null);
      setAudioNotice(
        'Viva-voz indisponível neste aparelho. O áudio continua na saída atual.',
      );
      return;
    }
    setAudioRoute(result);
    if (result.speakerphoneOn !== desired) {
      // O sistema não aplicou o pedido (ex.: manteve o Bluetooth):
      // dizer a verdade em vez de mostrar o estado pedido.
      setAudioNotice(
        result.route === 'bluetooth'
          ? 'O áudio continua no Bluetooth.'
          : result.route === 'wired'
            ? 'O áudio continua no fone com fio.'
            : desired
              ? 'Não foi possível ligar o viva-voz neste aparelho.'
              : 'Não foi possível desligar o viva-voz neste aparelho.',
      );
    }
    // A troca de rota pode demorar um instante a assentar
    // (Bluetooth, sobretudo): reler a rota real logo a seguir e
    // limpar o aviso se ela entretanto ficar como pedido.
    if (routeRecheckTimerRef.current !== null) {
      clearTimeout(routeRecheckTimerRef.current);
    }
    routeRecheckTimerRef.current = setTimeout(() => {
      routeRecheckTimerRef.current = null;
      void getCallAudioRoute().then((state) => {
        if (!mountedRef.current || state === null) {
          return;
        }
        setAudioRoute(state);
        if (state.speakerphoneOn === desired) {
          setAudioNotice(null);
        }
      });
    }, 700);
  }

  const microphoneStateText =
    microphoneEnabled === null
      ? 'Indisponível'
      : microphoneEnabled
        ? 'Ligado'
        : 'Silenciado';
  const speakerStateText = !audioRouteChecked
    ? 'Verificando…'
    : audioRoute === null
      ? 'Indisponível'
      : audioRoute.route === 'speaker'
        ? 'Ligado'
        : audioRoute.route === 'bluetooth'
          ? 'Bluetooth'
          : audioRoute.route === 'wired'
            ? 'Fone com fio'
            : 'Desligado';
  const audioStatusText =
    microphoneEnabled === false
      ? 'O visitante não está ouvindo você.'
      : audioRoute?.route === 'bluetooth'
        ? 'Você está ouvindo pelo Bluetooth.'
        : audioRoute?.route === 'wired'
          ? 'Você está ouvindo pelo fone com fio.'
          : null;

  const mainIsLocal = pipSwapped && localStream !== null && localVideoEnabled;
  const canSwapPip =
    localStream !== null && localVideoEnabled && remoteStream !== null;
  const visitorInitials = visitorName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
  const callTimeText = formatCallTime(callSeconds);
  // Visitante só por voz (negou a câmera): a stream remota chega
  // sem track de vídeo. Lido a cada render — o cronômetro redesenha
  // a tela a cada segundo, por isso um track que chegue logo depois
  // do áudio corrige o texto em no máximo um segundo.
  const remoteHasVideoTrack =
    remoteStream !== null && remoteStream.getVideoTracks().length > 0;
  const callStatusText = !remoteStream
    ? 'Conectando com o visitante…'
    : !remoteHasVideoTrack
      ? 'Visitante sem câmera — só voz'
      : remoteVideoMuted
        ? 'Câmera do visitante desligada'
        : 'Em chamada';
  const pipTop = (StatusBar.currentHeight ?? 0) + 88;

  return (
    <View style={styles.callContainer}>
      {mainIsLocal && localStream ? (
        <RTCView
          streamURL={localStream.toURL()}
          style={styles.callMainVideo}
          objectFit="cover"
          mirror
          zOrder={0}
        />
      ) : remoteStream ? (
        <RTCView
          streamURL={remoteStream.toURL()}
          style={styles.callMainVideo}
          objectFit="cover"
          zOrder={0}
        />
      ) : null}
      {!mainIsLocal && (!remoteStream || remoteVideoMuted) ? (
        <View style={styles.callPlaceholder}>
          <View style={styles.callPlaceholderAvatar}>
            <Text style={styles.callPlaceholderAvatarText}>
              {visitorInitials || 'V'}
            </Text>
          </View>
          <Text style={styles.callPlaceholderName}>{visitorName}</Text>
          <Text style={styles.callPlaceholderStatus}>{callStatusText}</Text>
        </View>
      ) : null}
      <View style={styles.callTopOverlay} pointerEvents="none">
        <Text style={styles.callTopName} numberOfLines={1}>
          {visitorName}
        </Text>
        <Text style={styles.callTopDetail} numberOfLines={1}>
          Unidade {unitCode} · {callStatusText} · {callTimeText}
        </Text>
      </View>
      {localStream ? (
        <Pressable
          style={[
            styles.callPip,
            {
              top: pipTop,
              width: landscape ? 144 : 108,
              height: landscape ? 96 : 144,
            },
          ]}
          onPress={() => {
            if (canSwapPip) {
              setPipSwapped((current) => !current);
            }
          }}
          disabled={!canSwapPip}
          accessibilityRole="button"
          accessibilityLabel={
            canSwapPip
              ? mainIsLocal
                ? 'Mostrar o visitante em tela cheia'
                : 'Mostrar a sua câmera em tela cheia'
              : !cameraAvailable
                ? 'Sem câmera nesta chamada — só voz'
                : localVideoEnabled
                  ? 'A sua câmera'
                  : 'Câmera desligada'
          }
        >
          {mainIsLocal ? (
            remoteStream && !remoteVideoMuted ? (
              <RTCView
                streamURL={remoteStream.toURL()}
                style={styles.callPipVideo}
                objectFit="cover"
                zOrder={1}
              />
            ) : (
              <View style={styles.callPipOff}>
                <Text style={styles.callPipOffText}>{visitorName}</Text>
              </View>
            )
          ) : localVideoEnabled ? (
            <RTCView
              streamURL={localStream.toURL()}
              style={styles.callPipVideo}
              objectFit="cover"
              mirror
              zOrder={1}
            />
          ) : (
            <View style={styles.callPipOff}>
              <Text style={styles.callPipOffText}>
                {cameraAvailable
                  ? 'Câmera desligada'
                  : 'Sem câmera — só voz'}
              </Text>
            </View>
          )}
        </Pressable>
      ) : null}
      <View
        style={[
          styles.callBottomOverlay,
          landscape
            ? { left: Math.round(width * 0.16), right: Math.round(width * 0.16) }
            : null,
        ]}
      >
      {gateResult ? (
        <View style={[styles.infoBox, styles.callNoticeBox]}>
          <Text style={styles.infoText}>
            {chosenGateName
              ? `${gateResult.deviceName ?? chosenGateName}: ${gateResult.message}`
              : gateResult.message}
          </Text>
        </View>
      ) : null}
      {gateError ? (
        <View style={[styles.errorBox, styles.callNoticeBox]}>
          <Text style={styles.errorText}>{gateError}</Text>
        </View>
      ) : null}
      <GradientButton
        style={styles.callGateButton}
        label={gateLoading ? 'Enviando…' : 'Abrir portão'}
        onPress={onOpenGate}
        disabled={gateLoading}
      />
      {audioNotice ? (
        <View style={[styles.warningBox, styles.callNoticeBox]}>
          <Text style={styles.warningText}>{audioNotice}</Text>
        </View>
      ) : null}
      <View style={styles.callControlsRow}>
        <Pressable
          style={[
            styles.callControlButton,
            microphoneEnabled === true
              ? styles.callControlButtonActive
              : microphoneEnabled === false
                ? styles.callControlButtonMuted
                : styles.callControlButtonDisabled,
          ]}
          onPress={toggleMicrophone}
          disabled={microphoneEnabled === null}
          accessibilityRole="button"
          accessibilityLabel={
            microphoneEnabled === null
              ? 'Microfone indisponível'
              : microphoneEnabled
                ? 'Silenciar microfone'
                : 'Ativar microfone'
          }
          accessibilityState={{
            selected: microphoneEnabled === true,
            disabled: microphoneEnabled === null,
          }}
        >
          <Text style={styles.callControlLabel}>Microfone</Text>
          <Text
            style={[
              styles.callControlState,
              microphoneEnabled === true
                ? styles.callControlStateActive
                : microphoneEnabled === false
                  ? styles.callControlStateMuted
                  : null,
            ]}
          >
            {microphoneStateText}
          </Text>
        </Pressable>
        <Pressable
          style={[
            styles.callControlButton,
            audioRoute?.route === 'speaker'
              ? styles.callControlButtonActive
              : audioRoute === null && audioRouteChecked
                ? styles.callControlButtonDisabled
                : null,
          ]}
          onPress={() => void toggleSpeakerphone()}
          disabled={speakerBusy || !audioRouteChecked}
          accessibilityRole="button"
          accessibilityLabel={
            audioRoute === null && audioRouteChecked
              ? 'Viva-voz indisponível neste aparelho'
              : audioRoute?.route === 'speaker'
                ? 'Desligar viva-voz'
                : 'Ligar viva-voz'
          }
          accessibilityState={{
            selected: audioRoute?.route === 'speaker',
            disabled: speakerBusy || !audioRouteChecked,
            busy: speakerBusy,
          }}
        >
          <Text style={styles.callControlLabel}>Viva-voz</Text>
          <Text
            style={[
              styles.callControlState,
              audioRoute?.route === 'speaker'
                ? styles.callControlStateActive
                : null,
            ]}
          >
            {speakerStateText}
          </Text>
        </Pressable>
        <Pressable
          style={[
            styles.callControlButton,
            cameraAvailable && localVideoEnabled
              ? styles.callControlButtonActive
              : !cameraAvailable
                ? styles.callControlButtonDisabled
                : null,
          ]}
          onPress={onToggleCamera}
          disabled={!cameraAvailable}
          accessibilityRole="button"
          accessibilityLabel={
            !cameraAvailable
              ? 'Câmera indisponível nesta chamada'
              : localVideoEnabled
                ? 'Fechar câmera'
                : 'Abrir câmera'
          }
          accessibilityState={{
            selected: cameraAvailable && localVideoEnabled,
            disabled: !cameraAvailable,
          }}
        >
          <Text style={styles.callControlLabel}>Câmera</Text>
          <Text
            style={[
              styles.callControlState,
              cameraAvailable && localVideoEnabled
                ? styles.callControlStateActive
                : null,
            ]}
          >
            {!cameraAvailable
              ? 'Indisponível'
              : localVideoEnabled
                ? 'Ligada'
                : 'Desligada'}
          </Text>
        </Pressable>
      </View>
      {audioStatusText ? (
        <Text style={styles.callAudioStatusText}>{audioStatusText}</Text>
      ) : null}
      <Pressable
        style={styles.callEndButton}
        onPress={onHangup}
        accessibilityRole="button"
        accessibilityLabel="Encerrar chamada"
      >
        <Text style={styles.buttonDangerText}>Encerrar</Text>
      </Pressable>
      </View>
    </View>
  );
}

function formatCallTime(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}
