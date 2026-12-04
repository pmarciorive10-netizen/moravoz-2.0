'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ApiError, getSession, type SessionView } from '@/lib/api';
import { clearSession, readToken, readTokenExpiresAt } from '@/lib/auth';
import { roleLabel } from '@/lib/roles';

export default function PainelPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setExpiresAt(readTokenExpiresAt());
    getSession(token)
      .then((view) => {
        setSession(view);
        setError(null);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          clearSession();
          router.replace('/login');
          return;
        }
        setError('Não foi possível carregar os dados da sessão.');
      })
      .finally(() => setLoading(false));
  }, [router]);

  function onLogout() {
    clearSession();
    router.push('/login');
  }

  const expiresText =
    expiresAt !== null
      ? new Date(expiresAt).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null;

  return (
    <div className="container">
      <div className="card">
        <h1>Painel</h1>
        <p className="subtitle">
          Sessão validada com o backend do MoraVoz.
        </p>

        {loading ? <p>Carregando dados da sessão…</p> : null}

        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {session ? (
          <>
            <ul className="session-list">
              <li>
                <span className="label">Utilizador</span>
                <span className="value">{session.userId}</span>
              </li>
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{session.tenantId}</span>
              </li>
              <li>
                <span className="label">Papel</span>
                <span className="value">{roleLabel(session.role)}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{session.unitId ?? '—'}</span>
              </li>
              {expiresText ? (
                <li>
                  <span className="label">Sessão válida até</span>
                  <span className="value">{expiresText}</span>
                </li>
              ) : null}
            </ul>
            <div className="actions-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onLogout}
              >
                Sair
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
