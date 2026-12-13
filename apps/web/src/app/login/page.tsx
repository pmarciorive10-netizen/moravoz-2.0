'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  login,
  warmUpBackend,
  type LoginMembershipChoice,
  type MembershipRole,
  type TenantSelectionBody,
} from '@/lib/api';
import { clearSession, readToken, saveSession } from '@/lib/auth';
import { roleLabel } from '@/lib/roles';
import PasswordField from '@/components/password-field';

function isTenantSelection(
  result: unknown,
): result is TenantSelectionBody {
  return (
    typeof result === 'object' &&
    result !== null &&
    'memberships' in result &&
    Array.isArray((result as TenantSelectionBody).memberships)
  );
}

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
    return `Muitas tentativas de login. Aguarde cerca de ${minutes} min e tente novamente.`;
  }
  return 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.';
}

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  // Espera longa (>5 s): quase de certeza o backend gratuito a
  // acordar do sono. Avisa-se em vez de deixar a página muda a
  // parecer travada (ou senha errada).
  const [waking, setWaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choices, setChoices] = useState<readonly LoginMembershipChoice[]>(
    [],
  );

  useEffect(() => {
    // Acorda o backend já, enquanto a pessoa escreve email/senha:
    // quando tocar em Entrar, o servidor já está a caminho.
    warmUpBackend();
    if (readToken()) {
      router.replace('/painel');
    }
  }, [router]);

  async function submit(selectedTenantId?: string, selectedRole?: MembershipRole) {
    setError(null);
    setLoading(true);
    setWaking(false);
    const wakingTimer = window.setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    try {
      const result = await login(email, password, selectedTenantId, selectedRole);
      if (isTenantSelection(result)) {
        setChoices(result.memberships);
        setError(null);
        return;
      }
      saveSession(result.token, result.expiresInSeconds, result.refreshToken ?? null);
      setChoices([]);
      router.push('/painel');
    } catch (err) {
      if (err instanceof ApiTimeoutError) {
        // Sem resposta em 90 s: problema de ligação/servidor, nunca
        // de credenciais — a senha nem chegou a ser verificada.
        setError(
          'O servidor demorou demais para responder. Verifique a sua conexão e tente novamente.',
        );
      } else if (err instanceof ApiError) {
        if (err.status === 401) {
          setError('Email ou senha inválidos.');
        } else if (err.status === 429) {
          setError(loginRateLimitMessage(err));
        } else if (err.status === 400) {
          setError('Verifique o email e a senha informados.');
        } else {
          setError('Não foi possível entrar. Tente novamente.');
        }
      } else {
        setError('Não foi possível falar com o servidor. Tente novamente.');
      }
    } finally {
      window.clearTimeout(wakingTimer);
      setWaking(false);
      setLoading(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setChoices([]);
    void submit();
  }

  function onChooseTenant(choice: LoginMembershipChoice) {
    // O vínculo escolhido já traz o papel: repete o login com o
    // tenantId E o papel desse vínculo, para a sessão ficar com o
    // papel escolhido (um e-mail pode ser morador num vínculo e
    // administrador noutro — ou no mesmo imóvel).
    void submit(choice.tenantId, choice.role);
  }

  function onBackToLogin() {
    setChoices([]);
    setError(null);
    clearSession();
  }

  return (
    <div className="container">
      <div className="card">
        <h1>Entrar</h1>
        <p className="subtitle">
          Acesse com o email e a senha da sua conta MoraVoz.
        </p>

        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {loading && waking ? (
          <div className="alert alert-info" role="status">
            O servidor está acordando… Isso pode levar até um minuto.
            Não feche esta página.
          </div>
        ) : null}

        {choices.length > 0 ? (
          <>
            <div className="alert alert-info" role="status">
              Sua conta pertence a mais de um imóvel. Escolha em qual
              deles você quer entrar.
            </div>
            <ul className="tenant-list">
              {choices.map((choice) => {
                // Nome do imóvel + unidade (quando faz sentido) +
                // papel — nunca UUIDs. Backend antigo sem os campos
                // novos cai no genérico "Imóvel". A unidade única
                // (UNICA) não se mostra: não distingue nada.
                const unitCode = choice.unitCode?.trim();
                const unitPart =
                  unitCode && unitCode.toUpperCase() !== 'UNICA'
                    ? `Unidade ${unitCode}${
                        choice.unitBlockLabel?.trim()
                          ? ` — Bloco ${choice.unitBlockLabel.trim()}`
                          : ''
                      }`
                    : null;
                return (
                  <li
                    key={`${choice.tenantId}-${choice.role}-${choice.unitId ?? ''}`}
                  >
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => onChooseTenant(choice)}
                    >
                      <span className="tenant-role">
                        {choice.organizationName?.trim() || 'Imóvel'}
                      </span>
                      <span className="tenant-id">
                        {[unitPart, roleLabel(choice.role)]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onBackToLogin}
            >
              Voltar
            </button>
          </>
        ) : (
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
            <PasswordField
              id="password"
              label="Senha"
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              disabled={loading}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
            >
              {loading ? 'Entrando…' : 'Entrar'}
            </button>
            <p className="subtitle" style={{ marginTop: 16 }}>
              <Link href="/esqueci-senha">Esqueci a senha</Link>
            </p>
          </form>
        )}
        <p className="subtitle login-legal-links">
          <Link href="/privacidade">Privacidade</Link>
          {' · '}
          <Link href="/termos">Termos de Uso</Link>
        </p>
      </div>
    </div>
  );
}
