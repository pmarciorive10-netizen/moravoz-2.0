// Tela "QR do portão" do gestor da casa de temporada.
//
// Mostra a imagem guardada do QR fixo (GET /tenant/qr-invitation,
// só leitura): é esse QR que fica impresso no portão e que o
// hóspede escaneia para digitar a senha. O app NUNCA emite um QR
// novo (POST /tenant/qr-invitation): emitir invalida o QR impresso
// e quem chegar com o antigo fica sem entrar. Sem imagem guardada,
// a geração faz-se no painel web — a tela diz isso honestamente em
// vez de gerar aqui. O link do QR também não é recuperável por
// esta rota (só a imagem), por isso o compartilhar envia as
// instruções em texto, sem link inventado; partilhar a imagem
// exigiria biblioteca de ficheiros que o projeto não tem.
import { useCallback, useEffect, useState } from 'react';
import {
  Image,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  ApiError,
  getQrInvitation,
  type QrInvitationStatus,
} from '../../services/api';
import { styles } from '../../app/styles';
import { GradientButton } from '../../app/GradientButton';
import { formatDatePtBr } from './seasonal-helpers';

// Estilos locais: o QR precisa de fundo branco e margem para a
// câmera ler bem (a imagem guardada já é o QR; aqui só se emoldura).
const local = StyleSheet.create({
  qrWrap: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 16,
    alignItems: 'center',
    marginBottom: 16,
  },
  qrImage: {
    width: 260,
    height: 260,
  },
});

interface SeasonalQrSectionProps {
  readonly token: string;
  readonly organizationName?: string | null;
}

export function SeasonalQrSection({
  token,
  organizationName = null,
}: SeasonalQrSectionProps) {
  const [status, setStatus] = useState<QrInvitationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setImageFailed(false);
    try {
      setStatus(await getQrInvitation(token));
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setError(
          'O seu papel não permite ver o QR do portão desta casa.',
        );
      } else {
        setError('Não foi possível carregar o QR do portão.');
      }
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  async function shareInstructions() {
    setShareError(null);
    const houseName = organizationName?.trim();
    const message = [
      houseName
        ? `Como entrar — ${houseName}`
        : 'Como entrar na casa de temporada',
      '',
      'Ao chegar, escaneie o QR code no portão com a câmera do celular e digite a senha de acesso que você recebeu. O portão abre sem precisar instalar aplicativo.',
    ].join('\n');
    try {
      await Share.share({ title: 'QR do portão', message });
    } catch {
      setShareError('Não foi possível abrir o compartilhamento.');
    }
  }

  return (
    <>
      <Text style={styles.sectionTitle}>QR do portão</Text>
      <Text style={styles.bodyText}>
        Este é o QR fixo da casa: o hóspede escaneia o QR impresso no
        portão, digita a senha de acesso na página que abre e o portão
        abre — sem chamada e sem instalar o aplicativo.
      </Text>

      {loading ? (
        <Text style={styles.bodyText}>Carregando o QR do portão…</Text>
      ) : null}

      {error ? (
        <>
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => void load()}
          >
            <Text style={styles.buttonSecondaryText}>Tentar novamente</Text>
          </Pressable>
        </>
      ) : null}

      {!loading && !error && status ? (
        status.exists && status.qrImageDataUrl && !imageFailed ? (
          <>
            <View style={local.qrWrap}>
              <Image
                source={{ uri: status.qrImageDataUrl }}
                style={local.qrImage}
                resizeMode="contain"
                onError={() => setImageFailed(true)}
                accessibilityLabel="QR code do portão"
              />
            </View>
            {status.expiresAt ? (
              <Text style={styles.bodyText}>
                QR válido até {formatDatePtBr(status.expiresAt)}.
              </Text>
            ) : null}
            <Text style={styles.bodyText}>
              Confira se o QR impresso no portão é este. Para trocar o
              QR, use o painel web — gerar um novo invalida o impresso,
              por isso o aplicativo não gera QR novo.
            </Text>
          </>
        ) : status.exists ? (
          <View style={styles.warningBox}>
            <Text style={styles.warningText}>
              {imageFailed
                ? 'A imagem guardada do QR não pôde ser exibida. '
                : 'O QR do portão existe, mas a imagem dele ainda não está guardada. '}
              Gere ou guarde a imagem do QR no painel web para ela
              aparecer aqui. O aplicativo não gera um QR novo, porque
              isso invalidaria o QR já impresso no portão.
            </Text>
            {status.expiresAt ? (
              <Text style={styles.warningText}>
                QR atual válido até {formatDatePtBr(status.expiresAt)}.
              </Text>
            ) : null}
          </View>
        ) : (
          <View style={styles.warningBox}>
            <Text style={styles.warningText}>
              Esta casa ainda não tem QR do portão. Gere o QR no painel
              web e imprima para fixar no portão — sem ele, o hóspede
              não tem onde digitar a senha. O aplicativo não gera o QR,
              para nunca invalidar um QR já impresso.
            </Text>
          </View>
        )
      ) : null}

      {shareError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{shareError}</Text>
        </View>
      ) : null}
      <GradientButton
        label="Compartilhar instruções de entrada"
        onPress={() => void shareInstructions()}
      />
      <Text style={styles.bodyText}>
        O compartilhamento envia as instruções em texto. O link do QR
        não pode ser recuperado pelo aplicativo — o hóspede usa o QR
        impresso no portão e a senha que você compartilhar.
      </Text>
    </>
  );
}
