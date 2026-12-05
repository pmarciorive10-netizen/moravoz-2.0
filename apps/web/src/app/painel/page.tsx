'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ApiError, getSession, listPendingVisits, logoutFromServer, onAccessTokenRefreshed, openGate, type GateOpenResult, type PendingVisit, type SessionView } from '@/lib/api';
import { clearSession, readRefreshToken, readToken, readTokenExpiresAt } from '@/lib/auth';
import { roleLabel } from '@/lib/roles';

/**
 * Painel do síndico/porteiro (web).
 *
 * Mostra a sessão validada, as visitas pendentes e um botão "Abrir
 * portão" para testar no desktop. A chamada de voz/vídeo com o
 * visitante NÃO chega a este painel: o morador recebe a chamada no
 * aplicativo móvel (apps/mobile). O botão do portão aqui usa a origem
 * `web_admin`, sem chamada associada.
 */
function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function unitLabel(visit: PendingVisit): string {
  return visit.unitBlock
    ? `Unidade ${visit.unitCode} — Bloco ${visit.unitBlock}`
    : `Unidade ${visit.unitCode}`;
}

const GATE_ALLOWED_ROLES = ['resident_owner', 'resident', 'syndic', 'doorman'];

export default function PainelPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionView | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [visits, setVisits] = useState<readonly PendingVisit[]>([]);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [gateResult, setGateResult] = useState<GateOpenResult | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateLoading, setGateLoading] = useState(false);

  useEffect(() => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    // Quando o access token é renovado (401 + refresh), a hora de
    // validade mostrada atualiza-se.
    const unsubscribe = onAccessTokenRefreshed(() => {
      setExpiresAt(readTokenExpiresAt());
    });
    setExpiresAt(readTokenExpiresAt());
    getSession(token)
      .then(async (view) => {
        // O dono não usa o painel do condomínio: vai para o painel do
        // proprietário (resumo + atalhos para Condomínios, Residências,
        // Casas de temporada e Relatório).
        if (view.role === 'global_admin') {
          router.replace('/painel/proprietario');
          return;
        }
        setSession(view);
        setError(null);
        try {
          const pending = await listPendingVisits(token);
          setVisits(pending);
          setVisitsError(null);
        } catch (visitError: unknown) {
          if (visitError instanceof ApiError && visitError.status === 401) {
            clearSession();
            router.replace('/login');
            return;
          }
          setVisitsError('Não foi possível carregar as visitas pendentes.');
        }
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
    return unsubscribe;
  }, [router]);

  async function onLogout() {
    // O logout no servidor revoga a sessão de refresh (só este
    // navegador — o refresh token guardado vai no corpo). Best-effort:
    // a sessão local é limpa na mesma, mesmo sem rede ou com 503.
    const token = readToken();
    if (token) {
      try {
        await logoutFromServer(token, readRefreshToken() ?? undefined);
      } catch {
        // O logout local nunca falha por isto.
      }
    }
    clearSession();
    router.push('/login');
  }

  async function openGateNow() {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setGateError(null);
    setGateResult(null);
    setGateLoading(true);
    try {
      const result = await openGate(token, {});
      setGateResult(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError('Não foi possível abrir o portão: nenhum dispositivo configurado para este condomínio.');
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  const expiresText =
    expiresAt !== null
      ? new Date(expiresAt).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null;

  const canOpenGate = session !== null && GATE_ALLOWED_ROLES.includes(session.role);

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

            <h2>Portão</h2>
            {canOpenGate ? (
              <>
                <p>
                  A chamada de voz e vídeo com o visitante chega no
                  aplicativo do morador. Este botão serve para testar a
                  abertura do portão no desktop.
                </p>
                <div className="actions-row">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void openGateNow()}
                    disabled={gateLoading}
                  >
                    Abrir portão
                  </button>
                </div>
                {gateResult ? (
                  <div className="alert alert-info" role="status">
                    {gateResult.message}
                  </div>
                ) : null}
                {gateError ? (
                  <div className="alert alert-error" role="alert">
                    {gateError}
                  </div>
                ) : null}
              </>
            ) : (
              <p>
                O seu papel não permite abrir o portão. A chamada de voz
                e vídeo com o visitante chega no aplicativo do morador.
              </p>
            )}

            <h2>Visitas pendentes</h2>
            {visitsError ? (
              <div className="alert alert-error" role="alert">
                {visitsError}
              </div>
            ) : visits.length === 0 ? (
              <p>Nenhum pedido de visita pendente.</p>
            ) : (
              <ul className="session-list">
                {visits.map((visit) => (
                  <li key={visit.id}>
                    <span className="label">{visit.visitorName}</span>
                    <span className="value">
                      {unitLabel(visit)} — {formatDateTime(visit.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="subtitle">
              Os pedidos chegam aqui quando um visitante envia o nome na
              página de convidados. O morador atende a chamada no
              aplicativo do celular.
            </p>
          </>
        ) : null}
      </div>
    </div>
  );
}
