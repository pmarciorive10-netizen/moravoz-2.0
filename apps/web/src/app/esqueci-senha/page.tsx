'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  ApiTimeoutError,
  forgotPassword,
  warmUpBackend,
} from '@/lib/api';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Esqueci a senha (página pública): pede o email e dispara
 * POST /auth/forgot-password.
 *
 * Em sucesso, a mensagem é sempre a mesma genérica — exista o email
 * ou não — para não revelar que contas existem. Mas um erro real
 * (429, servidor em baixo, timeout) mostra-se como erro: dizer
 * "vais receber as instruções" quando nenhum email saiu deixava a
 * pessoa à espera de um email que nunca chega.
 */
export default function EsqueciSenhaPage() {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waking = useServerWaking(loading);

  useEffect(() => {
    // Acorda o backend enquanto a pessoa escreve o email.
    warmUpBackend();
  }, []);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError(
          'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
        );
      } else if (err instanceof ApiTimeoutError) {
        setError(
          'O servidor demorou demais para responder. Tente novamente.',
        );
      } else {
        // Falha genérica (servidor/rede): nunca revela se o email
        // existe; o formulário fica para tentar outra vez.
        setError(
          'Não foi possível enviar o pedido agora. Tente novamente.',
        );
      }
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
            Se o email existir na plataforma, você vai receber as instruções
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
            {loading && waking ? <ServerWakingNotice /> : null}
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
