// Tela da chamada ao vivo (apps/mobile).
//
// Mostra o vídeo do visitante (remoto) e o vídeo do morador (local,
// em miniatura), com os botões "Abrir portão" e "Desligar". A câmara
// do morador começa DESLIGADA: o visitante não vê o morador até ele
// tocar em "Abrir câmera"; a miniatura mostra "Câmara desligada"
// enquanto estiver desligada. A mídia é WebRTC direta (P2P) com o
// navegador do visitante; a sinalização passa pelo backend. O
// resultado do botão do portão vem do backend — sem dispositivo
// ligado, a mensagem diz isso mesmo.
// ===========================================================================
// Nota sobre a mídia: o vídeo remoto só aparece quando a ligação P2P
// estabelece (STUN público). Se a rede bloquear o P2P, o vídeo fica
// preto e a chamada não tem mídia — é uma limitação documentada em
// docs/architecture/live-call.md (TURN é o próximo passo).
// ===========================================================================
import { Pressable, Text, View } from 'react-native';
import { RTCView, type MediaStream } from 'react-native-webrtc';
import type { GateOpenResult } from '../../services/api';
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
      <Pressable style={styles.buttonSecondary} onPress={onToggleCamera}>
        <Text style={styles.buttonSecondaryText}>
          {localVideoEnabled ? 'Fechar câmera' : 'Abrir câmera'}
        </Text>
      </Pressable>
      <Pressable style={styles.buttonDanger} onPress={onHangup}>
        <Text style={styles.buttonDangerText}>Encerrar</Text>
      </Pressable>
    </View>
  );
}
