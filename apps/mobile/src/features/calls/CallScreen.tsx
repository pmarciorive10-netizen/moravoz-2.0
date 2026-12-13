// Tela da chamada ao vivo (apps/mobile).
//
// Mostra o vídeo do visitante (remoto) e o vídeo do morador (local,
// em miniatura), com os botões "Abrir portão" e "Encerrar" e os
// controles da chamada: microfone (silenciar/reativar), viva-voz
// (saída de áudio) e câmera. A câmara do morador começa DESLIGADA:
// o visitante não vê o morador até ele tocar em "Câmera"; a
// miniatura mostra "Câmera desligada" enquanto estiver desligada.
// O microfone começa ligado, como sempre. A mídia é WebRTC direta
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
import { Pressable, Text, View } from 'react-native';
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
  const mountedRef = useRef(true);
  const routeRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Se a stream local mudar (nova chamada), reler o estado real do
  // microfone em vez de manter o da chamada anterior.
  useEffect(() => {
    setMicrophoneEnabled(
      localStream ? isLocalMicrophoneEnabled(localStream) : null,
    );
  }, [localStream]);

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

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Em chamada</Text>
      <Text style={styles.subtitle}>
        {visitorName} — unidade {unitCode}
      </Text>
      <View style={styles.videoArea}>
        {remoteStream ? (
          <RTCView
            streamURL={remoteStream.toURL()}
            style={styles.videoRemote}
            objectFit="cover"
          />
        ) : (
          <View style={styles.videoRemote} />
        )}
        {localStream ? (
          localVideoEnabled ? (
            <RTCView
              streamURL={localStream.toURL()}
              style={styles.videoLocal}
              objectFit="cover"
              mirror
            />
          ) : (
            <View style={styles.videoLocalOff}>
              <Text style={styles.videoLocalOffText}>Câmera desligada</Text>
            </View>
          )
        ) : null}
      </View>
      {!remoteStream ? (
        <Text style={styles.bodyText}>
          Conectando o vídeo com o visitante…
        </Text>
      ) : null}
      {gateResult ? (
        <View style={styles.infoBox}>
          <Text style={styles.infoText}>
            {chosenGateName
              ? `${gateResult.deviceName ?? chosenGateName}: ${gateResult.message}`
              : gateResult.message}
          </Text>
        </View>
      ) : null}
      {gateError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{gateError}</Text>
        </View>
      ) : null}
      <GradientButton
        label={gateLoading ? 'Enviando…' : 'Abrir portão'}
        onPress={onOpenGate}
        disabled={gateLoading}
      />
      {audioNotice ? (
        <View style={styles.warningBox}>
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
            localVideoEnabled ? styles.callControlButtonActive : null,
          ]}
          onPress={onToggleCamera}
          accessibilityRole="button"
          accessibilityLabel={
            localVideoEnabled ? 'Fechar câmera' : 'Abrir câmera'
          }
          accessibilityState={{ selected: localVideoEnabled }}
        >
          <Text style={styles.callControlLabel}>Câmera</Text>
          <Text
            style={[
              styles.callControlState,
              localVideoEnabled ? styles.callControlStateActive : null,
            ]}
          >
            {localVideoEnabled ? 'Ligada' : 'Desligada'}
          </Text>
        </Pressable>
      </View>
      {audioStatusText ? (
        <Text style={styles.callAudioStatusText}>{audioStatusText}</Text>
      ) : null}
      <Pressable
        style={styles.buttonDanger}
        onPress={onHangup}
        accessibilityRole="button"
        accessibilityLabel="Encerrar chamada"
      >
        <Text style={styles.buttonDangerText}>Encerrar</Text>
      </Pressable>
    </View>
  );
}
