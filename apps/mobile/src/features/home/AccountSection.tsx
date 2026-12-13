// Conta do morador na aba "Mais" (auditoria, Pacote 2: conta):
// editar nome, trocar senha, sair de todos os aparelhos, suporte
// (só quando configurado — ver config/support.ts), links de
// Privacidade/Termos e a versão do aplicativo.
//
// `AccountMenu` vive dentro da aba Mais, abaixo do cartão de perfil
// e acima do botão "Sair" de sempre (que não muda: encerra só a
// sessão deste aparelho). Editar nome e trocar senha abrem como
// tela própria por cima das abas, no mesmo padrão da tela de
// convidados: botão "← Voltar" e botão voltar do Android voltam
// para a aba Mais sem fechar o aplicativo; durante o envio, voltar
// fica bloqueado para o formulário não sumir no meio do pedido.
import { useEffect, useState } from 'react';
import {
  Alert,
  BackHandler,
  Linking,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  apiErrorCode,
  changeMyPassword,
  deleteMyAccount,
  exportMyData,
  logoutAllFromServer,
  updateMyName,
  type SessionView,
} from '../../services/api';
import { SUPPORT_EMAIL, SUPPORT_WHATSAPP } from '../../config/support';
import { styles } from '../../app/styles';
import { GradientButton } from '../../app/GradientButton';
// Versão real do aplicativo, lida do package.json (nunca escrita à
// mão aqui: se o package.json mudar, a aba Mais acompanha).
import mobilePackage from '../../../package.json';

export type AccountFormView = 'edit-name' | 'change-password' | 'delete-account';

const PRIVACY_URL = 'https://moravoz.com.br/privacidade';
const TERMS_URL = 'https://moravoz.com.br/termos';

/** Mínimo da nova senha, o mesmo das páginas web de primeiro acesso/recuperação. */
const MIN_PASSWORD_LENGTH = 8;

// Estilos locais (só desta tela), no precedente da tela de
// convidados; o restante vem de `app/styles`.
const accountStyles = StyleSheet.create({
  dangerButtonText: {
    color: '#F87171',
    fontSize: 16,
    fontWeight: '700',
  },
  versionCard: {
    marginBottom: 16,
    paddingVertical: 4,
  },
  versionRow: {
    borderBottomWidth: 0,
  },
  readOnlyCard: {
    marginBottom: 16,
    paddingVertical: 4,
  },
  readOnlyRowLast: {
    borderBottomWidth: 0,
  },
  passwordField: {
    marginBottom: 16,
  },
  passwordInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  passwordInput: {
    flex: 1,
    marginBottom: 0,
  },
  passwordToggle: {
    paddingHorizontal: 12,
    paddingVertical: 11,
  },
  passwordToggleText: {
    color: '#00C9E8',
    fontSize: 14,
    fontWeight: '700',
  },
});

/**
 * Aviso de servidor acordando: true quando o pedido passa de
 * SERVER_WAKING_AFTER_MS (mesmo padrão do login/esqueci a senha).
 */
function useServerWaking(active: boolean): boolean {
  const [waking, setWaking] = useState(false);
  useEffect(() => {
    if (!active) {
      setWaking(false);
      return undefined;
    }
    const timer = setTimeout(() => setWaking(true), SERVER_WAKING_AFTER_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return waking;
}

function WakingNotice() {
  return (
    <View style={styles.infoBox}>
      <Text style={styles.infoText}>
        O servidor está acordando… Isso pode levar até um minuto. Não
        feche o aplicativo.
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Menu da conta (dentro da aba Mais)
// ---------------------------------------------------------------------------

interface AccountMenuProps {
  readonly token: string;
  readonly onEditName: () => void;
  readonly onChangePassword: () => void;
  readonly onDeleteAccount: () => void;
  /**
   * Chamado depois do POST /auth/logout-all confirmado (ou de um
   * 401 que mostra que a sessão já estava encerrada): limpa a
   * sessão local e volta ao login, pelo mesmo caminho do "Sair".
   */
  readonly onLoggedOutAll: () => void;
}

export function AccountMenu({
  token,
  onEditName,
  onChangePassword,
  onDeleteAccount,
  onLoggedOutAll,
}: AccountMenuProps) {
  const [error, setError] = useState<string | null>(null);
  const [loggingOutAll, setLoggingOutAll] = useState(false);
  const [exporting, setExporting] = useState(false);
  const waking = useServerWaking(loggingOutAll || exporting);

  // Suporte só aparece com contato configurado (config/support.ts):
  // WhatsApp tem prioridade; sem nenhum dos dois, sem opção — o app
  // nunca inventa número nem e-mail de suporte.
  const supportWhatsAppDigits = SUPPORT_WHATSAPP.replace(/\D/g, '');
  const supportEmail = SUPPORT_EMAIL.trim();

  async function openExternal(url: string, failureMessage: string) {
    // Sem canOpenURL antes: no Android ele pode responder "não"
    // para mailto mesmo havendo aplicativo de e-mail. Tenta abrir
    // direto e só avisa se a abertura falhar de verdade. O aviso é
    // um alerta porque o toque acontece no fim da lista, longe da
    // caixa de erro do topo do menu.
    try {
      await Linking.openURL(url);
    } catch {
      Alert.alert('Não foi possível abrir', failureMessage);
    }
  }

  async function doLogoutAll() {
    setError(null);
    setLoggingOutAll(true);
    try {
      await logoutAllFromServer(token);
      // Confirmado pelo servidor: agora sim limpa a sessão local e
      // volta ao login (o mesmo caminho do "Sair" normal).
      onLoggedOutAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Depois da tentativa de renovação, 401 quer dizer que a
        // sessão já estava encerrada no servidor — sair localmente
        // é o desfecho certo, não um erro para mostrar.
        onLoggedOutAll();
        return;
      }
      // Sem confirmação do servidor, ninguém saiu de lugar nenhum:
      // a sessão continua aqui e a mensagem diz isso.
      if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder e não foi possível confirmar a saída de todos os aparelhos. Verifique sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 429) {
        setError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else {
        setError(
          'Não foi possível sair de todos os aparelhos. Verifique sua conexão e tente novamente.',
        );
      }
      setLoggingOutAll(false);
    }
  }

  async function doExport() {
    setError(null);
    setExporting(true);
    try {
      const data = await exportMyData(token);
      await Share.share({
        title: 'Meus dados do MoraVoz',
        message: JSON.stringify(data, null, 2),
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onLoggedOutAll();
        return;
      }
      setError(
        err instanceof ApiTimeoutError
          ? 'O servidor demorou demais para responder. Verifique sua conexão e tente novamente.'
          : 'Não foi possível exportar os seus dados. Verifique sua conexão e tente novamente.',
      );
    } finally {
      setExporting(false);
    }
  }

  function confirmLogoutAll() {
    Alert.alert(
      'Sair de todos os aparelhos',
      'Todas as sessões da sua conta serão encerradas, incluindo a deste aparelho. Você precisará entrar novamente em cada aparelho onde usa o MoraVoz.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Sair de todos',
          style: 'destructive',
          onPress: () => void doLogoutAll(),
        },
      ],
    );
  }

  return (
    <>
      <Text style={styles.sectionTitle}>Conta</Text>
      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}
      {(loggingOutAll || exporting) && waking ? <WakingNotice /> : null}
      <Pressable
        style={styles.buttonSecondary}
        onPress={onEditName}
        disabled={loggingOutAll}
        accessibilityLabel="Editar nome"
      >
        <Text style={styles.buttonSecondaryText}>Editar nome</Text>
      </Pressable>
      <Pressable
        style={styles.buttonSecondary}
        onPress={onChangePassword}
        disabled={loggingOutAll}
        accessibilityLabel="Trocar senha"
      >
        <Text style={styles.buttonSecondaryText}>Trocar senha</Text>
      </Pressable>
      <Pressable
        style={styles.buttonSecondary}
        onPress={() => void doExport()}
        disabled={loggingOutAll || exporting}
        accessibilityLabel="Exportar meus dados"
      >
        <Text style={styles.buttonSecondaryText}>
          {exporting ? 'Exportando…' : 'Exportar meus dados'}
        </Text>
      </Pressable>
      <Pressable
        style={styles.buttonSecondary}
        onPress={onDeleteAccount}
        disabled={loggingOutAll || exporting}
        accessibilityLabel="Excluir conta"
      >
        <Text style={accountStyles.dangerButtonText}>Excluir conta</Text>
      </Pressable>
      <Pressable
        style={styles.buttonSecondary}
        onPress={confirmLogoutAll}
        disabled={loggingOutAll}
        accessibilityLabel="Sair de todos os aparelhos"
      >
        <Text style={accountStyles.dangerButtonText}>
          {loggingOutAll
            ? 'Saindo de todos os aparelhos…'
            : 'Sair de todos os aparelhos'}
        </Text>
      </Pressable>

      <Text style={styles.sectionTitle}>Ajuda e informações</Text>
      {supportWhatsAppDigits ? (
        <Pressable
          style={styles.buttonSecondary}
          onPress={() =>
            void openExternal(
              `https://wa.me/${supportWhatsAppDigits}`,
              'Não foi possível abrir o WhatsApp neste aparelho.',
            )
          }
          accessibilityLabel="Suporte pelo WhatsApp"
        >
          <Text style={styles.buttonSecondaryText}>
            Suporte pelo WhatsApp
          </Text>
        </Pressable>
      ) : null}
      {supportEmail ? (
        <Pressable
          style={styles.buttonSecondary}
          onPress={() =>
            void openExternal(
              `mailto:${supportEmail}`,
              'Não foi possível abrir o aplicativo de e-mail neste aparelho.',
            )
          }
          accessibilityLabel="Suporte por e-mail"
        >
          <Text style={styles.buttonSecondaryText}>Suporte por e-mail</Text>
        </Pressable>
      ) : null}
      <Pressable
        style={styles.buttonSecondary}
        onPress={() =>
          void openExternal(
            PRIVACY_URL,
            'Não foi possível abrir a página de privacidade.',
          )
        }
        accessibilityLabel="Política de Privacidade"
      >
        <Text style={styles.buttonSecondaryText}>
          Política de Privacidade
        </Text>
      </Pressable>
      <Pressable
        style={styles.buttonSecondary}
        onPress={() =>
          void openExternal(
            TERMS_URL,
            'Não foi possível abrir a página de termos de uso.',
          )
        }
        accessibilityLabel="Termos de Uso"
      >
        <Text style={styles.buttonSecondaryText}>Termos de Uso</Text>
      </Pressable>
      <View style={[styles.card, accountStyles.versionCard]}>
        <View style={[styles.row, accountStyles.versionRow]}>
          <Text style={styles.rowLabel}>Versão do aplicativo</Text>
          <Text style={styles.rowValue}>{mobilePackage.version}</Text>
        </View>
      </View>
    </>
  );
}

// ---------------------------------------------------------------------------
// Formulários (editar nome / trocar senha), por cima das abas
// ---------------------------------------------------------------------------

interface AccountFormProps {
  readonly token: string;
  readonly session: SessionView;
  readonly view: AccountFormView;
  readonly onBack: () => void;
  /** Perfil devolvido pelo PATCH /auth/me: atualiza a sessão local. */
  readonly onSessionUpdated: (profile: SessionView) => void;
  /** 401 sem ser senha atual errada: a sessão morreu -> login. */
  readonly onSessionExpired: () => void;
  /** Conta excluída confirmada: limpa a sessão local -> login. */
  readonly onAccountDeleted: () => void;
}

export function AccountForm({
  token,
  session,
  view,
  onBack,
  onSessionUpdated,
  onSessionExpired,
  onAccountDeleted,
}: AccountFormProps) {
  const [loading, setLoading] = useState(false);
  const waking = useServerWaking(loading);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Editar nome.
  const [name, setName] = useState(session.fullName ?? '');

  // Trocar senha. As senhas vivem só neste estado, nunca são
  // guardadas nem registradas, e são limpas após a troca.
  const [currentPassword, setCurrentPassword] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Botão voltar do Android: volta para a aba Mais em vez de fechar
  // o aplicativo (mesmo padrão da tela "Esqueci minha senha").
  // Durante o envio, o voltar é segurado para o formulário não
  // sumir no meio do pedido.
  useEffect(() => {
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        if (!loading) {
          onBack();
        }
        return true;
      },
    );
    return () => subscription.remove();
  }, [loading, onBack]);

  async function submitName() {
    const trimmed = name.trim();
    if (!trimmed) {
      setSuccess(null);
      setError('Informe o seu nome.');
      return;
    }
    setError(null);
    setSuccess(null);
    setLoading(true);
    try {
      const profile = await updateMyName(token, trimmed);
      // A saudação e o cartão de perfil leem da sessão local: com o
      // perfil novo aqui, o nome muda na hora, sem novo login.
      onSessionUpdated(profile);
      setName(profile.fullName ?? trimmed);
      setSuccess('Nome atualizado.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      }
      if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder e não foi possível confirmar a alteração. Verifique sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 429) {
        setError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 400) {
        setError('Confira o nome informado e tente novamente.');
      } else {
        setError(
          'Não foi possível salvar o nome. Verifique sua conexão e tente novamente.',
        );
      }
    } finally {
      setLoading(false);
    }
  }

  async function submitPassword() {
    setSuccess(null);
    if (!currentPassword) {
      setError('Informe a sua senha atual.');
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(
        `A nova senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`,
      );
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('A confirmação não confere com a nova senha.');
      return;
    }
    if (newPassword === currentPassword) {
      setError('A nova senha precisa ser diferente da senha atual.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      await changeMyPassword(token, currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccess(
        'Senha alterada. Os outros aparelhos foram desconectados e precisarão entrar com a nova senha. Este aparelho continua conectado.',
      );
    } catch (err) {
      if (apiErrorCode(err) === 'invalid_current_password') {
        // 401 distinto do servidor: é a senha atual, não a sessão
        // nem o servidor acordando.
        setError('A senha atual está incorreta. Confira e tente novamente.');
      } else if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      } else if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder e não foi possível confirmar a troca de senha. Verifique sua conexão e tente novamente. Se a senha atual for recusada na nova tentativa, é sinal de que a troca já tinha sido feita: nesse caso, a senha válida é a nova.',
        );
      } else if (err instanceof ApiError && err.status === 429) {
        setError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 400) {
        setError(
          `A nova senha não foi aceita. Use pelo menos ${MIN_PASSWORD_LENGTH} caracteres e uma senha diferente da atual.`,
        );
      } else {
        setError(
          'Não foi possível trocar a senha. Verifique sua conexão e tente novamente.',
        );
      }
    } finally {
      setLoading(false);
    }
  }

  async function submitDelete() {
    if (!deletePassword) {
      setError('Informe a sua senha para confirmar a exclusão.');
      return;
    }
    setError(null);
    setSuccess(null);
    setLoading(true);
    try {
      await deleteMyAccount(token, deletePassword);
      setDeletePassword('');
      Alert.alert(
        'Conta excluída',
        'A sua conta foi excluída e todas as sessões foram encerradas.',
        [{ text: 'OK', onPress: onAccountDeleted }],
        { cancelable: false },
      );
    } catch (err) {
      const code = apiErrorCode(err);
      if (code === 'invalid_current_password') {
        setError('A senha está incorreta. Confira e tente novamente.');
      } else if (code === 'owner_cannot_delete_account') {
        setError(
          'A conta proprietária da plataforma não pode ser excluída por aqui.',
        );
      } else if (code === 'last_org_admin') {
        const body = err instanceof ApiError ? err.body : null;
        const message =
          body && typeof body === 'object'
            ? (body as { message?: unknown }).message
            : null;
        setError(
          typeof message === 'string' && message
            ? message
            : 'Você é o único administrador de um imóvel. Convide outro administrador antes de excluir a conta.',
        );
      } else if (err instanceof ApiError && err.status === 401) {
        onSessionExpired();
        return;
      } else if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder e não foi possível confirmar a exclusão. Verifique sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 429) {
        setError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else {
        setError(
          'Não foi possível excluir a conta. Verifique sua conexão e tente novamente.',
        );
      }
    } finally {
      setLoading(false);
    }
  }

  const email = session.email?.trim() ? session.email.trim() : null;
  const organizationName = session.organizationName?.trim()
    ? session.organizationName.trim()
    : null;
  const nameUnchanged =
    name.trim() === (session.fullName ?? '').trim() && name.trim() !== '';

  return (
    <>
      <Pressable
        style={styles.buttonSecondary}
        onPress={onBack}
        disabled={loading}
        accessibilityLabel="Voltar para a aba Mais"
      >
        <Text style={styles.buttonSecondaryText}>← Voltar</Text>
      </Pressable>
      <Text style={styles.homeSectionTitle}>
        {view === 'edit-name'
          ? 'Editar nome'
          : view === 'change-password'
            ? 'Trocar senha'
            : 'Excluir conta'}
      </Text>
      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}
      {success ? (
        <View style={styles.infoBox}>
          <Text style={styles.infoText}>{success}</Text>
        </View>
      ) : null}
      {loading && waking ? <WakingNotice /> : null}

      {view === 'delete-account' ? (
        <>
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>
              Excluir a conta é definitivo: o seu nome, e-mail e
              vínculos são removidos, todas as sessões são encerradas
              e os links e códigos de acesso criados por você são
              revogados. Os registros de segurança do imóvel
              (chamadas, aberturas do portão e ações de gestão) são
              mantidos, como diz a Política de Privacidade. Se você
              for o único administrador de um imóvel, convide outro
              administrador antes.
            </Text>
          </View>
          <PasswordField
            label="Senha atual"
            value={deletePassword}
            onChangeText={setDeletePassword}
            editable={!loading}
          />
          <Pressable
            style={styles.buttonSecondary}
            onPress={() =>
              Alert.alert(
                'Excluir conta definitivamente?',
                'Não dá para desfazer. Você perderá o acesso a todos os imóveis vinculados a esta conta.',
                [
                  { text: 'Cancelar', style: 'cancel' },
                  {
                    text: 'Excluir conta',
                    style: 'destructive',
                    onPress: () => void submitDelete(),
                  },
                ],
              )
            }
            disabled={loading}
            accessibilityLabel="Excluir conta definitivamente"
          >
            <Text style={accountStyles.dangerButtonText}>
              {loading ? 'Excluindo…' : 'Excluir conta definitivamente'}
            </Text>
          </Pressable>
        </>
      ) : view === 'edit-name' ? (
        <>
          <View style={[styles.card, accountStyles.readOnlyCard]}>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Nome atual</Text>
              <Text style={styles.rowValue}>
                {session.fullName?.trim() ? session.fullName.trim() : 'Não informado'}
              </Text>
            </View>
            {email ? (
              <View style={styles.row}>
                <Text style={styles.rowLabel}>E-mail</Text>
                <Text style={styles.rowValue}>{email}</Text>
              </View>
            ) : null}
            <View style={[styles.row, accountStyles.readOnlyRowLast]}>
              <Text style={styles.rowLabel}>Imóvel</Text>
              <Text style={styles.rowValue}>
                {organizationName ?? 'Não informado'}
              </Text>
            </View>
          </View>
          <Text style={styles.label}>Novo nome</Text>
          <TextInput
            style={styles.input}
            value={name}
            onChangeText={setName}
            autoCapitalize="words"
            autoCorrect={false}
            placeholder="Seu nome completo"
            placeholderTextColor="#94A3B8"
            editable={!loading}
            accessibilityLabel="Novo nome"
          />
          <GradientButton
            label={loading ? 'Salvando…' : 'Salvar nome'}
            onPress={() => void submitName()}
            disabled={loading || nameUnchanged}
          />
          {nameUnchanged && !success ? (
            <Text style={styles.bodyText}>
              Esse já é o seu nome atual. Altere o campo para salvar um
              nome diferente.
            </Text>
          ) : null}
        </>
      ) : (
        <>
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>
              Ao trocar a senha, todos os outros aparelhos serão
              desconectados e precisarão entrar com a nova senha. Este
              aparelho continua conectado.
            </Text>
          </View>
          <PasswordField
            label="Senha atual"
            value={currentPassword}
            onChangeText={setCurrentPassword}
            editable={!loading}
          />
          <PasswordField
            label="Nova senha"
            value={newPassword}
            onChangeText={setNewPassword}
            editable={!loading}
            hint={`Pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`}
          />
          <PasswordField
            label="Confirmar nova senha"
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            editable={!loading}
          />
          <GradientButton
            label={loading ? 'Alterando…' : 'Alterar senha'}
            onPress={() => void submitPassword()}
            disabled={loading}
          />
        </>
      )}
    </>
  );
}

/** Campo de senha com mostrar/ocultar, no estilo dos demais campos. */
function PasswordField({
  label,
  value,
  onChangeText,
  editable,
  hint,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (value: string) => void;
  readonly editable: boolean;
  readonly hint?: string;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <View style={accountStyles.passwordField}>
      <Text style={styles.label}>{label}</Text>
      <View style={accountStyles.passwordInputRow}>
        <TextInput
          style={[styles.input, accountStyles.passwordInput]}
          value={value}
          onChangeText={onChangeText}
          secureTextEntry={!visible}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={label}
          placeholderTextColor="#94A3B8"
          editable={editable}
          accessibilityLabel={label}
        />
        <Pressable
          style={accountStyles.passwordToggle}
          onPress={() => setVisible((current) => !current)}
          accessibilityLabel={
            visible ? `Ocultar ${label.toLowerCase()}` : `Mostrar ${label.toLowerCase()}`
          }
        >
          <Text style={accountStyles.passwordToggleText}>
            {visible ? 'Ocultar' : 'Mostrar'}
          </Text>
        </Pressable>
      </View>
      {hint ? <Text style={styles.bodyText}>{hint}</Text> : null}
    </View>
  );
}
