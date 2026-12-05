// Tela de chamada a tocar (apps/mobile), estilo WhatsApp.
//
// Ecrã escuro com o nome do condomínio em grande, a unidade e o
// visitante, e dois botões redondos lado a lado em baixo — Recusar
// (vermelho) e Atender (verde). Aceitar pede a câmara e o microfone
// e avisa o gateway (`call-accept`); recusar avisa `call-decline`.
// Chega aqui pelo toque do socket (app aberto) ou pela notificação
// push (app fechado/em segundo plano) — ver
// services/push-notifications.ts. Com o botão "Atender" da
// notificação, o App atende sozinho assim que esta tela aparece
// (auto-accept).
import { Pressable, Text, View } from 'react-native';
import type { IncomingCallEvent } from '../../services/calls';
import { styles } from '../../app/styles';

interface IncomingCallScreenProps {
  readonly call: IncomingCallEvent;
  readonly accepting: boolean;
  readonly error: string | null;
  /**
   * Estado transitório (ex.: "A ligar ao servidor de chamadas…"
   * quando o morador tocou em Atender antes do socket ligar).
   */
  readonly status?: string | null;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

export function IncomingCallScreen({
  call,
  accepting,
  error,
  status,
  onAccept,
  onDecline,
}: IncomingCallScreenProps) {
  const initial =
    call.organizationName.trim().charAt(0).toUpperCase() || 'M';
  return (
    <View style={styles.incomingContainer}>
      <View style={styles.incomingTop}>
        <View style={styles.incomingAvatar}>
          <Text style={styles.incomingAvatarText}>{initial}</Text>
        </View>
        <Text style={styles.incomingOrgName}>{call.organizationName}</Text>
        <Text style={styles.incomingCallLabel}>Chamada do portão</Text>
        <Text style={styles.incomingDetail}>
          {call.visitorName} quer entrar na unidade {call.unitCode}
        </Text>
        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        {accepting ? (
          <Text style={styles.incomingStatus}>Atendendo…</Text>
        ) : null}
        {!accepting && status ? (
          <Text style={styles.incomingStatus}>{status}</Text>
        ) : null}
      </View>
      <View style={styles.incomingActionsRow}>
        <Pressable
          style={[styles.incomingActionButton, styles.incomingActionDecline]}
          onPress={onDecline}
          disabled={accepting}
        >
          <Text style={styles.incomingActionText}>Recusar</Text>
        </Pressable>
        <Pressable
          style={[styles.incomingActionButton, styles.incomingActionAnswer]}
          onPress={onAccept}
          disabled={accepting}
        >
          <Text style={styles.incomingActionText}>Atender</Text>
        </Pressable>
      </View>
    </View>
  );
}
