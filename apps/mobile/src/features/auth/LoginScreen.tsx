// Tela de login do morador (apps/mobile) — restyle 2026-12-05:
// fundo escuro da marca (#001020) com a logo completa no topo.
// A lógica de login: email + senha contra `POST /auth/login`, com o
// papel pedido. O aplicativo é a superfície do morador, por isso
// pede primeiro `resident`; se o servidor responder 401 (o utilizador
// não tem vínculo de morador), tenta os papéis que também abrem o
// portão no app, por esta ordem (ver LOGIN_ROLE_CHAIN abaixo). Quando
// o utilizador tem vários vínculos com o papel pedido e não escolheu
// o condomínio, o backend responde 409 com a lista de condomínios
// (já filtrada por esse papel) e a tela deixa escolher antes de
// repetir o login com o `tenantId` e o mesmo papel. O token fica
// guardado no aparelho (AsyncStorage) até expirar.
import { useEffect, useState } from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  login,
  warmUpBackend,
  type LoginMembershipChoice,
  type MembershipRole,
  type TenantSelectionBody,
} from '../../services/api';
import { saveSession } from '../../services/auth-storage';
import { GradientButton } from '../../app/GradientButton';
import { styles } from '../../app/styles';
import { MORAVOZ_LOGO_FULL_URI } from '../../assets/brand-images';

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

/**
 * Cadeia de papéis que o aplicativo tenta no login, por ordem.
 *
 * O aplicativo é a superfície do morador, por isso pede primeiro
 * `resident`. Mas `resident_owner`, `syndic` e `doorman` também usam
 * o aplicativo para o botão do portão (`canOpenGate` inclui esses
 * papéis), por isso um utilizador que só seja síndico ou porteiro —
 * sem vínculo de morador — não pode ficar sem entrar: quando o
 * servidor responde 401 ao papel tentado (a senha estava certa, mas
 * não há vínculo ativo com esse papel), tenta-se o papel seguinte.
 * Só depois de esgotada a cadeia é que se mostra o erro genérico
 * "Email ou senha inválidos" (igual ao 401 do servidor, que não
 * distingue senha errada de papel em falta).
 *
 * Nota: cada 401 conta para o rate-limit do login (5 falhas / 15 min
 * por email+IP), por isso uma senha errada gasta até 4 tentativas
 * num só toque em "Entrar" — o segundo toque errado pode já cair
 * em 429 ("Muitos pedidos"). É o preço da cadeia; o servidor não
 * distingue os dois motivos do 401.
 */
const LOGIN_ROLE_CHAIN: readonly MembershipRole[] = [
  'resident',
  'resident_owner',
  'syndic',
  'doorman',
];

interface LoginScreenProps {
  readonly onLoggedIn: (token: string, expiresInSeconds: number) => void;
}

export function LoginScreen({ onLoggedIn }: LoginScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [choices, setChoices] = useState<readonly LoginMembershipChoice[] | null>(null);
  // Papel que gerou a lista do 409 (a lista vem filtrada por ele):
  // ao escolher um condomínio, repete-se o login com esse mesmo papel.
  const [choicesRole, setChoicesRole] = useState<MembershipRole | null>(null);
  const [loading, setLoading] = useState(false);
  // Espera longa (>5 s): quase de certeza o backend gratuito a
  // acordar do sono. Avisa-se em vez de deixar a tela muda a
  // parecer travada (ou senha errada).
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Acorda o backend já, enquanto a pessoa escreve email/senha:
    // quando tocar em Entrar, o servidor já está a caminho.
    warmUpBackend();
  }, []);

  async function doLogin(tenantId?: string) {
    setError(null);
    setLoading(true);
    setWaking(false);
    // O temporizador cobre a cadeia de papéis inteira (não cada
    // tentativa): o acordar acontece na primeira chamada.
    const wakingTimer = setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      // Com condomínio já escolhido, só há um papel possível — o que
      // gerou a lista do 409. Sem escolha, percorre a cadeia de
      // papéis (ver LOGIN_ROLE_CHAIN): o 401 de um papel sem vínculo
      // passa ao seguinte sem mostrar erro intermédio.
      const rolesToTry: readonly MembershipRole[] =
        tenantId !== undefined && choicesRole !== null
          ? [choicesRole]
          : LOGIN_ROLE_CHAIN;
      for (let i = 0; i < rolesToTry.length; i += 1) {
        const role = rolesToTry[i] as MembershipRole;
        const isLast = i === rolesToTry.length - 1;
        try {
          const result = await login(email.trim(), password, tenantId, role);
          if (isTenantSelectionBody(result)) {
            setChoicesRole(role);
            setChoices(result.memberships);
            return;
          }
          await saveSession(result.token, result.expiresInSeconds, result.refreshToken ?? null);
          onLoggedIn(result.token, result.expiresInSeconds);
          return;
        } catch (err) {
          if (err instanceof ApiError && err.status === 401 && !isLast && tenantId === undefined) {
            continue;
          }
          throw err;
        }
      }
    } catch (err) {
      if (err instanceof ApiTimeoutError) {
        // Sem resposta em 90 s: problema de ligação/servidor, nunca
        // de credenciais — a senha nem chegou a ser verificada.
        setError(
          'O servidor demorou demais para responder. Verifique a ligação e tente de novo.',
        );
      } else if (err instanceof ApiError && err.status === 401) {
        setError('Email ou senha inválidos.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível entrar. Verifique a ligação e tente de novo.');
      }
    } finally {
      clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }

  return (
    <View style={styles.loginRoot}>
      <ScrollView
        contentContainerStyle={styles.loginContent}
        keyboardShouldPersistTaps="handled"
      >
        <Image
          source={{ uri: MORAVOZ_LOGO_FULL_URI }}
          style={styles.loginLogo}
          resizeMode="contain"
        />
        <Text style={styles.loginSubtitle}>
          Entre com o email e a senha do seu condomínio.
        </Text>
        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        {loading && waking ? (
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>
              O servidor está acordando… Isso pode levar até um minuto.
              Não feche o aplicativo.
            </Text>
          </View>
        ) : null}
        <Text style={styles.loginLabel}>Email</Text>
        <TextInput
          style={styles.loginInput}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          placeholder="seu@email.com"
          placeholderTextColor="#94A3B8"
          editable={!loading}
        />
        <Text style={styles.loginLabel}>Senha</Text>
        <TextInput
          style={styles.loginInput}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          placeholder="Sua senha"
          placeholderTextColor="#94A3B8"
          editable={!loading}
        />
        <GradientButton
          label={loading ? 'Entrando…' : 'Entrar'}
          onPress={() => void doLogin()}
          disabled={loading}
        />
        {choices ? (
          <>
            <Text style={styles.loginSectionTitle}>Escolha o condomínio</Text>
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
      </ScrollView>
    </View>
  );
}
