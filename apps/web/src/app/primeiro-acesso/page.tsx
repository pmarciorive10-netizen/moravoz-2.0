'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { acceptInvite } from '@/lib/api';
import { MIN_PASSWORD_LENGTH, passwordError } from '@/lib/password';

/**
 * Primeiro acesso (página pública): o convidado abre o link do
 * convite (`/primeiro-acesso?token=…`) e define a senha da conta.
 *
 * O token nunca é mostrado na página nem guardado em localStorage —
 * vai só no corpo do POST /auth/accept-invite. Não há auto-login:
 * depois de aceitar, o utilizador entra com o login normal.
 */
function PrimeiroAcessoForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) return;
    const validation = passwordError(password, confirm);
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setLoading(true);
    try {
      await acceptInvite(token, password);
      setAccepted(true);
    } catch {
      // Erro sempre genérico: não se distingue token inválido,
      // expirado ou revogado.
      setError('Convite inválido ou expirado. Peça um novo convite a quem o convidou.');
    } finally {
      setLoading(false);
    }
  }

  if (accepted) {
    return (
      <div className="card">
        <h1>Conta criada</h1>
        <p className="subtitle">
          A sua senha foi definida. Já pode entrar com o seu email e a
          senha que acabou de criar.
        </p>
        <Link className="btn btn-primary" href="/login">
          Ir para o login
        </Link>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Primeiro acesso</h1>
      <p className="subtitle">
        Defina a senha da sua conta MoraVoz para começar a usar o aplicativo.
      </p>

      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {!token ? (
        <div className="alert alert-error" role="alert">
          Link de convite inválido — falta o token. Abra o link completo
          que recebeu ou peça um novo convite.
        </div>
      ) : (
        <form onSubmit={onSubmit}>
          <div className="field">
            <label htmlFor="password">Nova senha</label>
            <input
              id="password"
              type="password"
              autoComplete="new-password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={loading}
            />
          </div>
          <div className="field">
            <label htmlFor="confirm">Confirmar senha</label>
            <input
              id="confirm"
              type="password"
              autoComplete="new-password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              disabled={loading}
            />
          </div>
          <p className="subtitle">
            A senha tem de ter pelo menos {MIN_PASSWORD_LENGTH} carateres.
          </p>
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Criando conta…' : 'Criar conta'}
          </button>
        </form>
      )}
    </div>
  );
}

export default function PrimeiroAcessoPage() {
  return (
    <div className="container">
      <Suspense>
        <PrimeiroAcessoForm />
      </Suspense>
    </div>
  );
}
