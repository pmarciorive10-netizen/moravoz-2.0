// Tela de login do morador (apps/mobile).
//
// Email + senha contra `POST /auth/login`. Quando o utilizador tem
// vários vínculos e não escolheu o condomínio, o backend responde 409
// com a lista de condomínios e a tela deixa escolher antes de repetir
// o login com o `tenantId`. O token fica guardado no aparelho
// (AsyncStorage) até expirar.
import { useState } from 'react';
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  login,
  type LoginMembershipChoice,
  type TenantSelectionBody,
} from '../../services/api';
import { saveSession } from '../../services/auth-storage';
import { styles } from '../../app/styles';

const ROLE_LABELS: Record<string, string> = {
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

function isTenantSelectionBody(
  body: unknown,
): body is TenantSelectionBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { memberships?: unknown }).memberships)
  );
}

interface LoginScreenProps {
  readonly onLoggedIn: (token: string, expiresInSeconds: number) => void;
}

export function LoginScreen({ onLoggedIn }: LoginScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [choices, setChoices] = useState<readonly LoginMembershipChoice[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function doLogin(tenantId?: string) {
    setError(null);
    setLoading(true);
    try {
      const result = await login(email.trim(), password, tenantId);
      if (isTenantSelectionBody(result)) {
        setChoices(result.memberships);
        return;
      }
      await saveSession(result.token, result.expiresInSeconds, result.refreshToken ?? null);
      onLoggedIn(result.token, result.expiresInSeconds);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('Email ou senha inválidos.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível entrar. Verifique a ligação e tente de novo.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.card}>
        <Text style={styles.title}>MoraVoz</Text>
        <Text style={styles.subtitle}>
          Entre com o email e a senha do seu condomínio.
        </Text>
        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        <Text style={styles.label}>Email</Text>
        <TextInput
          style={styles.input}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          placeholder="seu@email.com"
          editable={!loading}
        />
        <Text style={styles.label}>Senha</Text>
        <TextInput
          style={styles.input}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          placeholder="Sua senha"
          editable={!loading}
        />
        <Pressable
          style={styles.buttonPrimary}
          onPress={() => void doLogin()}
          disabled={loading}
        >
          <Text style={styles.buttonPrimaryText}>
            {loading ? 'Entrando…' : 'Entrar'}
          </Text>
        </Pressable>
        {choices ? (
          <>
            <Text style={styles.sectionTitle}>Escolha o condomínio</Text>
            {choices.map((choice) => (
              <Pressable
                key={choice.tenantId}
                style={styles.buttonSecondary}
                onPress={() => void doLogin(choice.tenantId)}
                disabled={loading}
              >
                <Text style={styles.buttonSecondaryText}>
                  {ROLE_LABELS[choice.role] ?? choice.role}
                </Text>
              </Pressable>
            ))}
          </>
        ) : null}
      </View>
    </ScrollView>
  );
}
