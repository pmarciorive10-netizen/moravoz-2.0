'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
} from 'react';
import {
  ApiError,
  ApiTimeoutError,
  apiErrorCode,
  changePassword,
  deleteMyAccount,
  exportMyData,
  getSession,
  logoutAllSessions,
  updateProfileName,
  type SessionView,
} from '@/lib/api';
import { clearSession, readToken } from '@/lib/auth';
import { MIN_PASSWORD_LENGTH, passwordError } from '@/lib/password';
import { roleLabel, sessionPropertyLabel } from '@/lib/roles';
import SupportLink from '@/components/support-link';
import PasswordField from '@/components/password-field';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Conta (Pacote 2): perfil (nome editável, email só de leitura),
 * troca de senha e "sair de todos os aparelhos". Uma página só para
 * todos os contextos — proprietário, gestão do imóvel e sessão do
 * /painel — alcançável pelo topo/menu de cada painel.
 */

type BusyAction =
  | 'load'
  | 'name'
  | 'password'
  | 'logout-all'
  | 'export'
  | 'delete'
  | null;

export default function ContaPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [busy, setBusy] = useState<BusyAction>('load');
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameNotice, setNameNotice] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordFormError, setPasswordFormError] = useState<string | null>(
    null,
  );
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);

  const [confirmingLogoutAll, setConfirmingLogoutAll] = useState(false);
  const [logoutAllError, setLogoutAllError] = useState<string | null>(null);

  const [exportError, setExportError] = useState<string | null>(null);
  const [deletePassword, setDeletePassword] = useState('');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const waking = useServerWaking(busy !== null);

  const load = useCallback(() => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setBusy('load');
    setLoadError(null);
    getSession(token)
      .then((view) => {
        setSession(view);
        setName(view.name?.trim() ?? '');
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          clearSession();
          router.replace('/login');
          return;
        }
        setLoadError(
          'Não foi possível carregar os dados da conta. O servidor pode estar acordando ou indisponível.',
        );
      })
      .finally(() => setBusy(null));
  }, [router]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onSaveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    const trimmed = name.trim();
    setNameError(null);
    setNameNotice(null);
    if (trimmed.length < 2) {
      setNameError('Informe o seu nome (pelo menos 2 letras).');
      return;
    }
    setBusy('name');
    try {
      const updated = await updateProfileName(token, trimmed);
      setSession(updated);
      setName(updated.name?.trim() ?? trimmed);
      setNameNotice('Nome atualizado.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      if (err instanceof ApiError && err.status === 400) {
        setNameError('Nome inválido. Verifique o nome informado.');
      } else if (err instanceof ApiTimeoutError) {
        setNameError(
          'O servidor demorou demais para responder. Tente novamente.',
        );
      } else {
        setNameError('Não foi possível salvar o nome. Tente novamente.');
      }
    } finally {
      setBusy(null);
    }
  }

  async function onChangePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setPasswordFormError(null);
    setPasswordNotice(null);
    if (currentPassword === '') {
      setPasswordFormError('Informe a senha atual.');
      return;
    }
    // Mesma regra dos formulários de primeiro acesso/recuperação
    // (lib/password.ts): mínimo de 8 e confirmação igual.
    const validation = passwordError(newPassword, confirmPassword);
    if (validation) {
      setPasswordFormError(validation);
      return;
    }
    if (newPassword === currentPassword) {
      setPasswordFormError('A nova senha precisa ser diferente da atual.');
      return;
    }
    setBusy('password');
    try {
      await changePassword(token, currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordNotice(
        'Senha alterada. As sessões nos outros aparelhos foram encerradas; esta continua ativa.',
      );
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        apiErrorCode(err) === 'invalid_current_password'
      ) {
        setPasswordFormError('A senha atual está incorreta.');
      } else if (err instanceof ApiError && err.status === 401) {
        // 401 sem o código de senha atual = sessão morta.
        clearSession();
        router.replace('/login');
        return;
      } else if (err instanceof ApiError && err.status === 429) {
        setPasswordFormError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiError && err.status === 400) {
        setPasswordFormError(
          `Verifique a nova senha: ela precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`,
        );
      } else if (err instanceof ApiTimeoutError) {
        // Sem resposta não dá para confirmar se a troca foi aplicada.
        setPasswordFormError(
          'O servidor demorou demais para responder e não foi possível confirmar a troca. Tente novamente; se a senha atual não for aceita, use a nova senha.',
        );
      } else {
        setPasswordFormError(
          'Não foi possível trocar a senha agora. Tente novamente.',
        );
      }
    } finally {
      setBusy(null);
    }
  }

  async function onLogoutAll() {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setLogoutAllError(null);
    setBusy('logout-all');
    try {
      await logoutAllSessions(token);
      // Todas as sessões acabaram, incluindo esta.
      clearSession();
      router.replace('/login');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      if (err instanceof ApiTimeoutError) {
        setLogoutAllError(
          'O servidor demorou demais para responder e não foi possível confirmar. Se você continuar conectado aqui, tente novamente.',
        );
      } else {
        setLogoutAllError(
          'Não foi possível encerrar as sessões agora. Tente novamente.',
        );
      }
      setBusy(null);
    }
  }

  async function onExport() {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setExportError(null);
    setBusy('export');
    try {
      const data = await exportMyData(token);
      const blob = new Blob([JSON.stringify(data, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'meus-dados-moravoz.json';
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      }
      setExportError(
        err instanceof ApiTimeoutError
          ? 'O servidor demorou demais para responder. Tente novamente.'
          : 'Não foi possível exportar os seus dados agora. Tente novamente.',
      );
    } finally {
      setBusy(null);
    }
  }

  async function onDeleteAccount() {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    if (deletePassword === '') {
      setDeleteError('Informe a sua senha para confirmar a exclusão.');
      return;
    }
    setDeleteError(null);
    setBusy('delete');
    try {
      await deleteMyAccount(token, deletePassword);
      clearSession();
      router.replace('/login');
    } catch (err) {
      const code = apiErrorCode(err);
      if (code === 'invalid_current_password') {
        setDeleteError('A senha está incorreta. Confira e tente novamente.');
      } else if (code === 'owner_cannot_delete_account') {
        setDeleteError(
          'A conta proprietária da plataforma não pode ser excluída por aqui.',
        );
      } else if (code === 'last_org_admin') {
        const body = err instanceof ApiError ? err.body : null;
        const message =
          body && typeof body === 'object'
            ? (body as { message?: unknown }).message
            : null;
        setDeleteError(
          typeof message === 'string' && message
            ? message
            : 'Você é o único administrador de um imóvel. Convide outro administrador antes de excluir a conta.',
        );
      } else if (err instanceof ApiError && err.status === 401) {
        clearSession();
        router.replace('/login');
        return;
      } else if (err instanceof ApiError && err.status === 429) {
        setDeleteError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiTimeoutError) {
        setDeleteError(
          'O servidor demorou demais para responder e não foi possível confirmar a exclusão. Tente novamente.',
        );
      } else {
        setDeleteError(
          'Não foi possível excluir a conta agora. Tente novamente.',
        );
      }
      setBusy(null);
    }
  }

  const propertyLabel = session ? sessionPropertyLabel(session) : null;
  const backHref =
    session?.role === 'global_admin' ? '/painel/proprietario' : '/painel';
  const nameUnchanged =
    session !== null && name.trim() === (session.name?.trim() ?? '');

  return (
    <div className="container">
      <div className="card account-card">
        <p className="subtitle">
          <Link href={backHref}>← Voltar ao painel</Link>
        </p>
        <h1>Minha conta</h1>
        <p className="subtitle">
          Seu perfil, sua senha e suas sessões no MoraVoz.
        </p>

        {busy === 'load' ? <p>Carregando dados da conta…</p> : null}
        {waking ? <ServerWakingNotice /> : null}

        {loadError ? (
          <>
            <div className="alert alert-error" role="alert">
              {loadError}
            </div>
            <div className="actions-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void load()}
                disabled={busy !== null}
              >
                Tentar novamente
              </button>
            </div>
          </>
        ) : null}

        {session ? (
          <>
            <h2>Perfil</h2>
            <ul className="session-list">
              <li>
                <span className="label">Email</span>
                <span className="value">{session.email?.trim() || '—'}</span>
              </li>
              <li>
                <span className="label">Papel</span>
                <span className="value">{roleLabel(session.role)}</span>
              </li>
              {propertyLabel ? (
                <li>
                  <span className="label">Imóvel</span>
                  <span className="value">{propertyLabel}</span>
                </li>
              ) : null}
            </ul>
            {nameError ? (
              <div className="alert alert-error" role="alert">
                {nameError}
              </div>
            ) : null}
            {nameNotice ? (
              <div className="alert alert-info" role="status">
                {nameNotice}
              </div>
            ) : null}
            <form onSubmit={onSaveName}>
              <div className="field">
                <label htmlFor="conta-nome">Nome</label>
                <input
                  id="conta-nome"
                  type="text"
                  autoComplete="name"
                  minLength={2}
                  maxLength={120}
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  disabled={busy !== null}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy !== null || nameUnchanged}
              >
                {busy === 'name' ? 'Salvando…' : 'Salvar nome'}
              </button>
            </form>
            <p className="subtitle" style={{ marginTop: 12 }}>
              O email é o seu acesso e não pode ser alterado por aqui.
            </p>

            <h2>Senha</h2>
            {passwordFormError ? (
              <div className="alert alert-error" role="alert">
                {passwordFormError}
              </div>
            ) : null}
            {passwordNotice ? (
              <div className="alert alert-info" role="status">
                {passwordNotice}
              </div>
            ) : null}
            <form onSubmit={onChangePassword}>
              <PasswordField
                id="conta-senha-atual"
                label="Senha atual"
                value={currentPassword}
                onChange={setCurrentPassword}
                autoComplete="current-password"
                disabled={busy !== null}
              />
              <PasswordField
                id="conta-senha-nova"
                label="Nova senha"
                value={newPassword}
                onChange={setNewPassword}
                autoComplete="new-password"
                disabled={busy !== null}
              />
              <PasswordField
                id="conta-senha-confirmar"
                label="Confirmar nova senha"
                value={confirmPassword}
                onChange={setConfirmPassword}
                autoComplete="new-password"
                disabled={busy !== null}
              />
              <p className="subtitle">
                A nova senha precisa ter pelo menos {MIN_PASSWORD_LENGTH}{' '}
                caracteres. Ao trocar, as sessões nos outros aparelhos
                são encerradas.
              </p>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy !== null}
              >
                {busy === 'password' ? 'Alterando…' : 'Alterar senha'}
              </button>
            </form>

            <h2>Sessões</h2>
            <p>
              Encerre o acesso em todos os aparelhos onde a sua conta
              está conectada — celular, computador e este navegador.
              Você precisará entrar novamente em cada um deles.
            </p>
            {logoutAllError ? (
              <div className="alert alert-error" role="alert">
                {logoutAllError}
              </div>
            ) : null}
            {confirmingLogoutAll ? (
              <div className="alert alert-error" role="alertdialog" aria-label="Confirmar sair de todos os aparelhos">
                <p style={{ marginTop: 0 }}>
                  <strong>Sair de todos os aparelhos?</strong> Todas as
                  sessões da sua conta serão encerradas, incluindo esta.
                  Você será levado para a tela de entrada e precisará
                  entrar novamente em cada aparelho.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => void onLogoutAll()}
                    disabled={busy !== null}
                  >
                    {busy === 'logout-all'
                      ? 'Encerrando…'
                      : 'Sim, sair de todos'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setConfirmingLogoutAll(false)}
                    disabled={busy !== null}
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setConfirmingLogoutAll(true)}
                disabled={busy !== null}
              >
                Sair de todos os aparelhos
              </button>
            )}

            <h2>Meus dados</h2>
            <p>
              Baixe uma cópia dos seus dados pessoais em formato JSON:
              perfil, vínculos, chamadas que você atendeu, comandos de
              portão, ações de gestão, convites, links e códigos que
              você criou e notificações. A foto do visitante não vai
              embutida; ela está no histórico do imóvel e é apagada
              após 25 dias.
            </p>
            {exportError ? (
              <div className="alert alert-error" role="alert">
                {exportError}
              </div>
            ) : null}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void onExport()}
              disabled={busy !== null}
            >
              {busy === 'export' ? 'Exportando…' : 'Exportar meus dados'}
            </button>

            <h2>Excluir conta</h2>
            <p>
              Excluir a conta é definitivo: o seu nome, e-mail e
              vínculos são removidos, todas as sessões são encerradas
              e os links e códigos de acesso criados por você são
              revogados. Os registros de segurança do imóvel
              (chamadas, aberturas do portão e ações de gestão) são
              mantidos, como diz a Política de Privacidade. Se você
              for o único administrador de um imóvel, convide outro
              administrador antes.
            </p>
            {deleteError ? (
              <div className="alert alert-error" role="alert">
                {deleteError}
              </div>
            ) : null}
            <PasswordField
              id="conta-excluir-senha"
              label="Senha atual"
              value={deletePassword}
              onChange={setDeletePassword}
              autoComplete="current-password"
              disabled={busy !== null}
            />
            {confirmingDelete ? (
              <div
                className="alert alert-error"
                role="alertdialog"
                aria-label="Confirmar exclusão da conta"
              >
                <p style={{ marginTop: 0 }}>
                  <strong>Excluir conta definitivamente?</strong> Não
                  dá para desfazer. Você perderá o acesso a todos os
                  imóveis vinculados a esta conta.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-danger"
                    onClick={() => void onDeleteAccount()}
                    disabled={busy !== null}
                  >
                    {busy === 'delete'
                      ? 'Excluindo…'
                      : 'Sim, excluir minha conta'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setConfirmingDelete(false)}
                    disabled={busy !== null}
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setConfirmingDelete(true)}
                disabled={busy !== null}
              >
                Excluir conta
              </button>
            )}

            <h2>Suporte e documentos</h2>
            <p className="account-links">
              <SupportLink />
              <Link href="/privacidade">Política de Privacidade</Link>
              <Link href="/termos">Termos de Uso</Link>
            </p>
          </>
        ) : null}
      </div>
    </div>
  );
}
