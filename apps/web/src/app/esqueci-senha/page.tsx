'use client';

import { useState, type FormEvent } from 'react';
import { forgotPassword } from '@/lib/api';

/**
 * Esqueci a senha (página pública): pede o email e dispara
 * POST /auth/forgot-password.
 *
 * A resposta é sempre a mesma mensagem genérica — exista o email ou
 * não — para não revelar que contas existem.
 */
export default function EsqueciSenhaPage() {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await forgotPassword(email.trim());
      setSent(true);
    } catch {
      setError('Não foi possível falar com o servidor. Tente novamente.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="container">
      <div className="card">
        <h1>Esqueci a senha</h1>
        {sent ? (
          <div className="alert alert-info" role="status">
            Se o email existir na plataforma, vais receber as instruções
            para redefinir a senha.
          </div>
        ) : (
          <>
            <p className="subtitle">
              Informe o email da sua conta e enviamos as instruções para
              criar uma senha nova.
            </p>
            {error ? (
              <div className="alert alert-error" role="alert">
                {error}
              </div>
            ) : null}
            <form onSubmit={onSubmit}>
              <div className="field">
                <label htmlFor="email">Email</label>
                <input
                  id="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={loading}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={loading}
              >
                {loading ? 'Enviando…' : 'Enviar instruções'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
