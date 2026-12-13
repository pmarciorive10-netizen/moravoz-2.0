// Tela de chamada a tocar (apps/mobile), estilo WhatsApp.
//
// Tela escura com o nome do condomínio em grande, a unidade e o
// visitante, e dois botões redondos lado a lado em baixo — Recusar
// (vermelho) e Atender (verde). Aceitar pede o microfone
// (obrigatório) e a câmera (opcional: negada, atende só por voz)
// e avisa o gateway (`call-accept`); recusar avisa `call-decline`.
// O botão voltar do Android nunca recusa em silêncio nem sai do
// aplicativo: pede confirmação ("Recusar chamada?") e só recusa
// pelo mesmo `onDecline` do botão Recusar. Durante o atendimento
// o voltar é segurado, como o botão Recusar já vem desativado.
// Chega aqui pelo toque do socket (app aberto) ou pela notificação
// push (app fechado/em segundo plano) — ver
// services/push-notifications.ts. Com o botão "Atender" da
// notificação, o App atende sozinho assim que esta tela aparece
// (auto-accept).
import { useEffect, useRef } from 'react';
import { Alert, BackHandler, Pressable, Text, View } from 'react-native';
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
  // Confirmação do botão voltar aberta: um segundo voltar rápido
  // não empilha outro diálogo por cima.
  const backConfirmOpenRef = useRef(false);

  // Botão voltar do Android com a chamada a tocar: pede
  // confirmação antes de recusar (nunca recusa em silêncio nem
  // sai do aplicativo). A recusar aqui é só neste aparelho — a
  // chamada pode continuar a tocar nos outros moradores da
  // unidade, como no botão Recusar. Durante o atendimento
  // (`accepting`) o voltar é segurado sem diálogo, em linha com
  // o botão Recusar desativado.
  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        if (!accepting && !backConfirmOpenRef.current) {
          backConfirmOpenRef.current = true;
          Alert.alert(
            'Recusar chamada?',
            'A chamada do portão será recusada neste aparelho.',
            [
              {
                text: 'Cancelar',
                style: 'cancel',
                onPress: () => {
                  backConfirmOpenRef.current = false;
                },
              },
              {
                text: 'Recusar',
                style: 'destructive',
                onPress: () => {
                  backConfirmOpenRef.current = false;
                  onDecline();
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
  }, [accepting, onDecline]);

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
