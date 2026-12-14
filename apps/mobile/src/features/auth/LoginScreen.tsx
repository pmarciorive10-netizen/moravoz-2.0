// Tela de login do morador (apps/mobile) — restyle 2026-12-05:
// fundo escuro da marca (#001020) com a logo completa no topo.
// A lógica de login (seletor de imóvel): email + senha contra
// `POST /auth/login` SEM papel nem tenant. Um só vínculo entra
// direto; vários vínculos respondem 409 com a lista completa
// (nome/tipo do imóvel + papel) e a tela deixa escolher — ex.:
// "Casa LL · Residência · Morador" e "Casa de Temporada Teste ·
// Casa de temporada · Administrador" — antes de repetir o login
// com o `tenantId` e o `role` escolhidos. Antes, o app tentava
// papéis em cadeia (resident primeiro) e quem era morador E
// administrador da casa de temporada nunca alcançava a interface
// seasonal. O token fica guardado no aparelho (AsyncStorage).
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
  type TenantSelectionBody,
} from '../../services/api';
import { saveSession } from '../../services/auth-storage';
import {
  isAppLoginRole,
  propertyChoiceDetail,
  propertyChoiceTitle,
} from '../../services/property-selector';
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
 * Papéis que abrem o aplicativo vivem em
 * `services/property-selector.ts` (`APP_LOGIN_ROLES`): a lista do
 * 409 é filtrada por eles — técnico/dependente não têm interface
 * no app e continuam sem entrar, como antes do seletor. Quando
 * sobra um só vínculo utilizável (ex.: morador + técnico), entra
 * direto nele sem mostrar escolha.
 *
 * Rate-limit: o login sem papel é UMA tentativa. Senha errada
 * conta uma vez; senha certa com vários vínculos (409) não conta
 * como falha no backend (regista sucesso), e o segundo login com
 * o imóvel escolhido também é senha certa — nada queima o limite
 * de 5 falhas/15 min.
 */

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

  async function doLogin(choice?: LoginMembershipChoice) {
    setError(null);
    setLoading(true);
    setWaking(false);
    // O temporizador cobre o login inteiro (incl. a escolha do
    // imóvel): o acordar acontece na primeira chamada.
    const wakingTimer = setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      // Sem escolha: login sem papel nem tenant — um vínculo entra
      // direto, vários respondem 409 com a lista completa. Com
      // escolha: repete com o tenantId + role escolhidos.
      let result = choice
        ? await login(email.trim(), password, choice.tenantId, choice.role)
        : await login(email.trim(), password);
      if (isTenantSelectionBody(result)) {
        const usable = result.memberships.filter((membership) =>
          isAppLoginRole(membership.role),
        );
        if (usable.length === 0) {
          // Só vínculos sem interface no app (técnico/dependente):
          // mesmo erro genérico de antes do seletor.
          setError('Email ou senha inválidos.');
          return;
        }
        if (usable.length > 1) {
          setChoices(usable);
          return;
        }
        // Um só vínculo utilizável: entra direto, sem escolha.
        const only = usable[0] as LoginMembershipChoice;
        result = await login(email.trim(), password, only.tenantId, only.role);
        if (isTenantSelectionBody(result)) {
          setChoices(
            result.memberships.filter((membership) =>
              isAppLoginRole(membership.role),
            ),
          );
          return;
        }
      }
      // Vínculo único sem interface no app (técnico/dependente): a
      // sessão nem é guardada — mesmo comportamento de antes. O
      // proprietário (global_admin, sem vínculo) entra como antes.
      const resultRole: string = result.user.role;
      if (!isAppLoginRole(resultRole) && resultRole !== 'global_admin') {
        setError('Email ou senha inválidos.');
        return;
      }
      setChoices(null);
      await saveSession(result.token, result.expiresInSeconds, result.refreshToken ?? null);
      onLoggedIn(result.token, result.expiresInSeconds);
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
                onPress={() => void doLogin(choice)}
                disabled={loading}
                accessibilityLabel={`${propertyChoiceTitle(choice)}, ${propertyChoiceDetail(choice)}`}
              >
                <Text style={styles.loginChoiceTitle}>
                  {propertyChoiceTitle(choice)}
                </Text>
                <Text style={styles.loginChoiceDetail}>
                  {propertyChoiceDetail(choice)}
                </Text>
              </Pressable>
            ))}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
