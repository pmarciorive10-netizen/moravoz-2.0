'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { resetPassword } from '@/lib/api';
import { MIN_PASSWORD_LENGTH, passwordError } from '@/lib/password';

/**
 * Recuperar senha (página pública): o utilizador abre o link do email
 * (`/recuperar-senha?token=…`) e define a senha nova.
 *
 * O token nunca é mostrado na página nem guardado em localStorage —
 * vai só no corpo do POST /auth/reset-password. O erro é sempre
 * genérico (token inválido, expirado ou já usado).
 */
function RecuperarSenhaForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reset, setReset] = useState(false);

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
      await resetPassword(token, password);
      setReset(true);
    } catch {
      setError('Link inválido ou expirado. Peça uma nova recuperação de senha.');
    } finally {
      setLoading(false);
    }
  }

  if (reset) {
    return (
      <div className="card">
        <h1>Senha redefinida</h1>
        <p className="subtitle">
          A sua senha foi alterada. Já pode entrar com a senha nova.
        </p>
        <Link className="btn btn-primary" href="/login">
          Ir para o login
        </Link>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Recuperar senha</h1>
      <p className="subtitle">Defina uma senha nova para a sua conta MoraVoz.</p>

      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {!token ? (
        <div className="alert alert-error" role="alert">
          Link inválido — falta o token. Abra o link completo que recebeu
          por email ou peça uma nova recuperação de senha.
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
            A senha precisa ter pelo menos {MIN_PASSWORD_LENGTH} caracteres.
          </p>
          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Redefinindo…' : 'Redefinir senha'}
          </button>
        </form>
      )}
    </div>
  );
}

export default function RecuperarSenhaPage() {
  return (
    <div className="container">
      <Suspense>
        <RecuperarSenhaForm />
      </Suspense>
    </div>
  );
}
