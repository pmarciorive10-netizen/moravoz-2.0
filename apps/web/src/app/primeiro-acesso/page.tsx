'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type FormEvent } from 'react';
import { acceptInvite, lookupInvite, type InvitationLookup } from '@/lib/api';
import { MIN_PASSWORD_LENGTH, passwordError } from '@/lib/password';

/**
 * Primeiro acesso (página pública): o convidado abre o link do
 * convite (`/primeiro-acesso?token=…`) e o convite é aceite.
 *
 * Dois casos, decididos por `POST /auth/invite-lookup` (o token
 * prova a posse da caixa de entrada desse email):
 *
 * - CONTA NOVA: o convidado define a senha da conta (como antes).
 * - CONTA JÁ EXISTENTE E ATIVA: o convite só vincula o novo imóvel
 *   à conta — NÃO se pede senha nova (a senha continua a mesma e
 *   as sessões não são revogadas); o botão só confirma a vinculação.
 *
 * O token nunca é mostrado na página nem guardado em localStorage —
 * vai só no corpo dos POSTs. Não há auto-login: depois de aceitar,
 * o utilizador entra com o login normal.
 */
function PrimeiroAcessoForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const [lookup, setLookup] = useState<InvitationLookup | null>(null);
  const [checking, setChecking] = useState(true);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [linkedExisting, setLinkedExisting] = useState(false);

  useEffect(() => {
    if (!token) {
      setChecking(false);
      return;
    }
    let cancelled = false;
    setChecking(true);
    setLookupFailed(false);
    lookupInvite(token)
      .then((found) => {
        if (!cancelled) setLookup(found);
      })
      .catch(() => {
        if (!cancelled) setLookupFailed(true);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function onSubmitPassword(event: FormEvent<HTMLFormElement>) {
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
      const result = await acceptInvite(token, password);
      setLinkedExisting(result.existingAccount);
      setAccepted(true);
    } catch {
      // Erro sempre genérico: não se distingue token inválido,
      // expirado ou revogado.
      setError('Convite inválido ou expirado. Peça um novo convite a quem o convidou.');
    } finally {
      setLoading(false);
    }
  }

  async function onLinkExisting(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) return;
    setError(null);
    setLoading(true);
    try {
      const result = await acceptInvite(token);
      setLinkedExisting(result.existingAccount);
      setAccepted(true);
    } catch {
      setError('Convite inválido ou expirado. Peça um novo convite a quem o convidou.');
    } finally {
      setLoading(false);
    }
  }

  if (accepted) {
    return (
      <div className="card">
        <h1>{linkedExisting ? 'Imóvel vinculado' : 'Conta criada'}</h1>
        <p className="subtitle">
          {linkedExisting
            ? 'Este imóvel foi vinculado à sua conta MoraVoz. A sua senha continua a mesma — já pode entrar com o seu email e a senha que já usa.'
            : 'A sua senha foi definida. Já pode entrar com o seu email e a senha que acabou de criar.'}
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
      ) : checking ? (
        <p className="subtitle">Verificando o convite…</p>
      ) : lookupFailed || !lookup ? (
        <div className="alert alert-error" role="alert">
          Convite inválido ou expirado. Peça um novo convite a quem o
          convidou.
        </div>
      ) : lookup.hasAccount ? (
        <>
          <p className="subtitle">
            Você já tem uma conta MoraVoz. Este convite só vincula{' '}
            <strong>{lookup.organizationName}</strong>
            {lookup.unitCode ? ` (unidade ${lookup.unitCode})` : ''} à sua
            conta — a sua senha continua a mesma.
          </p>
          <form onSubmit={onLinkExisting}>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Vinculando…' : 'Vincular à minha conta'}
            </button>
          </form>
          <p className="subtitle">
            Vai entrar com o email {lookup.email} e a senha que já usa.
          </p>
        </>
      ) : (
        <>
          <p className="subtitle">
            Defina a senha da sua conta MoraVoz para começar a usar o
            aplicativo.
          </p>
          <form onSubmit={onSubmitPassword}>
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
              {loading ? 'Criando conta…' : 'Criar conta'}
            </button>
          </form>
        </>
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
