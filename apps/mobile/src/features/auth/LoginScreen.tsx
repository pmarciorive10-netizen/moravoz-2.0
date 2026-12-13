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
  BackHandler,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  forgotPassword,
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

// Estilos locais do campo de senha com mostrar/ocultar (mesmo
// padrão do trocar senha em AccountSection, sem tocar em
// app/styles): o botão é texto "Mostrar"/"Ocultar" com alvo de
// toque de pelo menos 48dp de altura.
const loginStyles = StyleSheet.create({
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 16,
  },
  passwordInput: {
    flex: 1,
    marginBottom: 0,
  },
  passwordToggle: {
    minHeight: 48,
    minWidth: 76,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  passwordToggleText: {
    color: '#00C9E8',
    fontSize: 14,
    fontWeight: '700',
  },
});

const ROLE_LABELS: Record<string, string> = {
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

/**
 * Rótulos da escolha do imóvel: nome do imóvel (nunca o UUID),
 * unidade quando faz sentido (escondida sem código ou na unidade
 * única "UNICA" das residências/casas de temporada) e papel.
 * Backends antigos não enviam os nomes — nesse caso "Imóvel".
 */
function choiceTitle(choice: LoginMembershipChoice): string {
  const name = choice.organizationName?.trim();
  return name ? name : 'Imóvel';
}

function choiceDetail(choice: LoginMembershipChoice): string {
  const parts: string[] = [];
  const unitCode = choice.unitCode?.trim();
  if (unitCode && unitCode !== 'UNICA') {
    const block = choice.unitBlockLabel?.trim();
    parts.push(block ? `${block} · ${unitCode}` : unitCode);
  }
  parts.push(ROLE_LABELS[choice.role] ?? choice.role);
  return parts.join(' · ');
}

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
 * `org_admin` entra por último (Pacote 3): o administrador da casa
 * de temporada é org_admin sem vínculo de morador e precisa do app
 * para gerenciar os códigos de acesso dos hóspedes — sem este elo
 * ele nunca conseguia entrar. Fica depois de `doorman` para nenhum
 * papel que já entrava mudar de comportamento; quem também é
 * morador continua entrando como morador (a escolha de imóvel do
 * 409 só lista vínculos do papel tentado).
 *
 * Nota: a cadeia já não queima o rate-limit do login (5 falhas /
 * 15 min por email+IP). O backend só conta falhas de credencial:
 * senha certa sem o papel tentado não conta, e a mesma senha
 * errada repetida pela cadeia num só toque conta uma vez. Senhas
 * erradas diferentes contam cada uma, como deve ser.
 */
const LOGIN_ROLE_CHAIN: readonly MembershipRole[] = [
  'resident',
  'resident_owner',
  'syndic',
  'doorman',
  'org_admin',
];

/**
 * Mensagem do 429 do login: usa o `retryAfterSeconds` do corpo do
 * erro quando o backend o envia ("Aguarde cerca de X min"); sem
 * ele (backend antigo), a mensagem genérica de sempre.
 */
function loginRateLimitMessage(err: ApiError): string {
  const body = err.body as { retryAfterSeconds?: unknown } | null;
  const retryAfterSeconds =
    body && typeof body === 'object' ? body.retryAfterSeconds : undefined;
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return `Muitas tentativas. Aguarde cerca de ${minutes} min e tente novamente.`;
  }
  return 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';
}

interface LoginScreenProps {
  readonly onLoggedIn: (token: string, expiresInSeconds: number) => void;
}

export function LoginScreen({ onLoggedIn }: LoginScreenProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // Mostrar/ocultar a senha do login (nasce oculta). A vista
  // "Esqueci minha senha" não tem campo de senha, por isso não há
  // botão lá; o trocar senha (AccountSection) já tem os seus.
  const [passwordVisible, setPasswordVisible] = useState(false);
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
  // "Esqueci minha senha": vista própria dentro da tela de login
  // (sem navegação nova). O link enviado abre a página web de
  // redefinição, como hoje — não há redefinição dentro do app.
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotLoading, setForgotLoading] = useState(false);
  const [forgotWaking, setForgotWaking] = useState(false);
  const [forgotError, setForgotError] = useState<string | null>(null);
  const [forgotSent, setForgotSent] = useState(false);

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
          'O servidor demorou demais para responder. Verifique a conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 401) {
        setError('Email ou senha inválidos.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError(loginRateLimitMessage(err));
      } else {
        setError('Não foi possível entrar. Verifique a conexão e tente novamente.');
      }
    } finally {
      clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }

  function openForgotPassword() {
    // Pré-preenche com o email já escrito no login e acorda o
    // servidor enquanto a pessoa confirma.
    setForgotEmail(email.trim());
    setForgotError(null);
    setForgotSent(false);
    setForgotOpen(true);
    warmUpBackend();
  }

  function closeForgotPassword() {
    // O email confirmado aqui volta para o campo do login.
    if (forgotEmail.trim()) {
      setEmail(forgotEmail.trim());
    }
    setForgotOpen(false);
    setForgotError(null);
    setForgotSent(false);
  }

  async function doForgotPassword() {
    const target = forgotEmail.trim();
    if (!target || !target.includes('@')) {
      setForgotError('Informe um e-mail válido.');
      return;
    }
    setForgotError(null);
    setForgotLoading(true);
    setForgotWaking(false);
    const wakingTimer = setTimeout(
      () => setForgotWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      await forgotPassword(target);
      // Resposta genérica do backend: nunca se afirma que o email
      // está cadastrado (nem que o link foi mesmo enviado).
      setForgotSent(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setForgotError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 400) {
        setForgotError('Informe um e-mail válido.');
      } else if (err instanceof ApiTimeoutError) {
        setForgotError(
          'O servidor demorou demais para responder. Verifique a conexão e tente novamente.',
        );
      } else {
        setForgotError(
          'Não foi possível enviar o pedido. Verifique a conexão e tente novamente.',
        );
      }
    } finally {
      clearTimeout(wakingTimer);
      setForgotWaking(false);
      setForgotLoading(false);
    }
  }

  // Botão voltar do Android na vista de redefinição: volta ao
  // login em vez de fechar o aplicativo.
  useEffect(() => {
    if (!forgotOpen) {
      return undefined;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        closeForgotPassword();
        return true;
      },
    );
    return () => subscription.remove();
    // closeForgotPassword lê o email atual da vista.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forgotOpen, forgotEmail]);

  if (forgotOpen) {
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
            Informe o e-mail da sua conta para receber o link de
            redefinição de senha.
          </Text>
          {forgotError ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{forgotError}</Text>
            </View>
          ) : null}
          {forgotLoading && forgotWaking ? (
            <View style={styles.infoBox}>
              <Text style={styles.infoText}>
                O servidor está acordando… Isso pode levar até um minuto.
                Não feche o aplicativo.
              </Text>
            </View>
          ) : null}
          {forgotSent ? (
            <>
              <View style={styles.infoBox}>
                <Text style={styles.infoText}>
                  Se o e-mail {forgotEmail.trim()} estiver cadastrado,
                  você receberá um link para redefinir a senha. Verifique
                  também o spam. O link vale por 1 hora.
                </Text>
              </View>
              <GradientButton
                label="Voltar para o login"
                onPress={closeForgotPassword}
              />
              <Pressable
                style={styles.loginForgotLink}
                onPress={() => setForgotSent(false)}
                accessibilityLabel="Usar outro e-mail"
              >
                <Text style={styles.loginForgotLinkText}>
                  Usar outro e-mail
                </Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={styles.loginLabel}>Email</Text>
              <TextInput
                style={styles.loginInput}
                value={forgotEmail}
                onChangeText={setForgotEmail}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                placeholder="seu@email.com"
                placeholderTextColor="#94A3B8"
                editable={!forgotLoading}
              />
              <GradientButton
                label={
                  forgotLoading
                    ? 'Enviando…'
                    : 'Enviar link de redefinição'
                }
                onPress={() => void doForgotPassword()}
                disabled={forgotLoading}
              />
              <Pressable
                style={styles.loginForgotLink}
                onPress={closeForgotPassword}
                disabled={forgotLoading}
                accessibilityLabel="Voltar para o login"
              >
                <Text style={styles.loginForgotLinkText}>
                  ← Voltar para o login
                </Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      </View>
    );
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
        <View style={loginStyles.passwordRow}>
          <TextInput
            style={[styles.loginInput, loginStyles.passwordInput]}
            value={password}
            onChangeText={setPassword}
            secureTextEntry={!passwordVisible}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="Sua senha"
            placeholderTextColor="#94A3B8"
            editable={!loading}
            accessibilityLabel="Senha"
          />
          <Pressable
            style={loginStyles.passwordToggle}
            onPress={() => setPasswordVisible((current) => !current)}
            disabled={loading}
            accessibilityRole="button"
            accessibilityLabel={
              passwordVisible ? 'Ocultar senha' : 'Mostrar senha'
            }
            accessibilityState={{ disabled: loading }}
          >
            <Text style={loginStyles.passwordToggleText}>
              {passwordVisible ? 'Ocultar' : 'Mostrar'}
            </Text>
          </Pressable>
        </View>
        <GradientButton
          label={loading ? 'Entrando…' : 'Entrar'}
          onPress={() => void doLogin()}
          disabled={loading}
        />
        <Pressable
          style={styles.loginForgotLink}
          onPress={openForgotPassword}
          disabled={loading}
          accessibilityLabel="Esqueci minha senha"
        >
          <Text style={styles.loginForgotLinkText}>
            Esqueci minha senha
          </Text>
        </Pressable>
        {choices ? (
          <>
            <Text style={styles.loginSectionTitle}>Escolha o imóvel</Text>
            {choices.map((choice) => (
              <Pressable
                key={`${choice.tenantId}-${choice.role}-${choice.unitId ?? ''}`}
                style={styles.buttonSecondary}
                onPress={() => void doLogin(choice.tenantId)}
                disabled={loading}
                accessibilityLabel={`${choiceTitle(choice)}, ${choiceDetail(choice)}`}
              >
                <Text style={styles.loginChoiceTitle}>
                  {choiceTitle(choice)}
                </Text>
                <Text style={styles.loginChoiceDetail}>
                  {choiceDetail(choice)}
                </Text>
              </Pressable>
            ))}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
