'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  ApiError,
  createVisitRequest,
  getInvitation,
  type InvitationView,
  type VisitRequestCreated,
} from '@/lib/api';

type Stage = 'code' | 'loading' | 'form' | 'sent';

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

function unitLabel(invitation: InvitationView): string {
  return invitation.unitBlock
    ? `Unidade ${invitation.unitCode} — Bloco ${invitation.unitBlock}`
    : `Unidade ${invitation.unitCode}`;
}

function GuestPageInner() {
  const searchParams = useSearchParams();
  const [stage, setStage] = useState<Stage>('code');
  const [code, setCode] = useState('');
  const [visitorName, setVisitorName] = useState('');
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [created, setCreated] = useState<VisitRequestCreated | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const validateToken = useCallback(async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError('Digite o código do convite.');
      return;
    }
    setError(null);
    setLoading(true);
    setStage('loading');
    try {
      const view = await getInvitation(trimmed);
      setInvitation(view);
      setToken(trimmed);
      setStage('form');
    } catch (err) {
      setInvitation(null);
      setToken(null);
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível verificar o convite. Verifique a ligação e tente de novo.');
      }
      setStage('code');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const convite = searchParams.get('convite');
    if (convite) {
      setCode(convite);
      void validateToken(convite);
    }
    // Só na abertura da página: o parâmetro `convite` vem do QR.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    await validateToken(code);
  }

  async function submitVisit(event: FormEvent) {
    event.preventDefault();
    if (!token) {
      setError('Convite inválido ou expirado.');
      setStage('code');
      return;
    }
    if (visitorName.trim().length < 2 || visitorName.trim().length > 80) {
      setError('Informe o seu nome (2 a 80 caracteres).');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const result = await createVisitRequest(token, visitorName.trim());
      setCreated(result);
      setStage('sent');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError('Convite inválido ou expirado. Confira o código e tente de novo.');
        setStage('code');
      } else if (err instanceof ApiError && err.status === 400) {
        setError('Informe o seu nome (2 a 80 caracteres).');
      } else if (err instanceof ApiError && err.status === 429) {
        setError('Muitos pedidos. Aguarde alguns minutos e tente de novo.');
      } else {
        setError('Não foi possível enviar o pedido. Verifique a ligação e tente de novo.');
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="container">
      <div className="card">
        <h1>Acesso de visitante</h1>
        <p className="subtitle">
          Você foi convidado para um condomínio MoraVoz. Confirme o convite e
          diga o seu nome para avisar o morador.
        </p>

        {stage === 'loading' ? <p>Verificando o convite…</p> : null}

        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : null}

        {stage === 'code' ? (
          <form onSubmit={submitCode}>
            <div className="field">
              <label htmlFor="codigo-convite">Código do convite</label>
              <input
                id="codigo-convite"
                type="text"
                autoComplete="off"
                placeholder="Cole aqui o código do convite"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                disabled={loading}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              Verificar convite
            </button>
          </form>
        ) : null}

        {stage === 'form' && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Você foi convidado para o {invitation.organizationName},{' '}
              {unitLabel(invitation)}.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{invitation.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{unitLabel(invitation)}</span>
              </li>
              <li>
                <span className="label">Convite válido até</span>
                <span className="value">{formatDateTime(invitation.expiresAt)}</span>
              </li>
            </ul>
            <form onSubmit={submitVisit}>
              <div className="field">
                <label htmlFor="nome-visitante">Seu nome</label>
                <input
                  id="nome-visitante"
                  type="text"
                  autoComplete="name"
                  placeholder="Digite o seu nome completo"
                  value={visitorName}
                  onChange={(event) => setVisitorName(event.target.value)}
                  disabled={loading}
                />
              </div>
              <button type="submit" className="btn btn-primary" disabled={loading}>
                Enviar pedido de visita
              </button>
            </form>
          </>
        ) : null}

        {stage === 'sent' && created && invitation ? (
          <>
            <div className="alert alert-info" role="status">
              Pedido enviado — aguardando o morador.
            </div>
            <ul className="session-list">
              <li>
                <span className="label">Visitante</span>
                <span className="value">{created.visitorName}</span>
              </li>
              <li>
                <span className="label">Condomínio</span>
                <span className="value">{created.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{unitLabel(invitation)}</span>
              </li>
            </ul>
            <p>
              O morador vai ser avisado do seu pedido. A chamada de voz e
              vídeo e a abertura do portão são o próximo passo — esta página
              não abre o portão.
            </p>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function GuestPage() {
  return (
    <Suspense fallback={<div className="container"><div className="card"><p>Carregando…</p></div></div>}>
      <GuestPageInner />
    </Suspense>
  );
}
