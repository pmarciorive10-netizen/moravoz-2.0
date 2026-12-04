// Tela de chamada a tocar (apps/mobile).
//
// Mostra quem está a chamar (nome do visitante e unidade) e deixa o
// morador aceitar ou recusar. Aceitar pede a câmara e o microfone e
// avisa o gateway (`call-accept`); recusar avisa `call-decline`.
// Chega aqui pelo toque do socket (app aberto) ou pela notificação
// push (app fechado/em segundo plano) — ver services/push-notifications.ts.
import { Pressable, Text, View } from 'react-native';
import type { IncomingCallEvent } from '../../services/calls';
import { styles } from '../../app/styles';

interface IncomingCallScreenProps {
  readonly call: IncomingCallEvent;
  readonly accepting: boolean;
  readonly error: string | null;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

export function IncomingCallScreen({
  call,
  accepting,
  error,
  onAccept,
  onDecline,
}: IncomingCallScreenProps) {
  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <Text style={styles.title}>Chamada a tocar</Text>
        <Text style={styles.subtitle}>
          {call.visitorName} quer entrar na unidade {call.unitCode}
          {` (${call.organizationName})`}.
        </Text>
        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        <Pressable
          style={styles.buttonPrimary}
          onPress={onAccept}
          disabled={accepting}
        >
          <Text style={styles.buttonPrimaryText}>
            {accepting ? 'Atendendo…' : 'Atender'}
          </Text>
        </Pressable>
        <Pressable
          style={styles.buttonDanger}
          onPress={onDecline}
          disabled={accepting}
        >
          <Text style={styles.buttonDangerText}>Recusar</Text>
        </Pressable>
      </View>
    </View>
  );
}
