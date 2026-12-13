'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  ApiError,
  getGuestLink,
  openGuestLink,
  type GuestLinkView,
} from '@/lib/api';

/**
 * Página do link de visitante (`/convidado?token=...`): o morador
 * gera o link no app e partilha-o com o visitante (por WhatsApp);
 * o visitante abre o link e toca em "Abrir Portão" — sem chamada,
 * sem instalar nada. O token nunca é mostrado na página além do
 * que já vem no URL.
 */
type PageState =
  | 'loading'
  | 'valid'
  | 'invalid'
  | 'expired'
  | 'rate-limited'
  | 'no-token'
  | 'error';

type OpenOutcome = 'dispatched' | 'device_offline';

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

/**
 * O contrato diz que o GET responde 404 genérico quando o link é
 * inválido, expirado ou revogado, sem distinguir o motivo — por
 * isso o 404 mostra a mensagem genérica. Se o backend vier a
 * assinalar a expiração no corpo (p. ex. `code`/`reason: "expired"`
 * ou um `validUntil`), aproveita-se para mostrar o estado
 * "expirou" com a data em que era válido.
 */
function expiredInfo(body: unknown): {
  expired: boolean;
  validUntil: string | null;
} {
  if (!body || typeof body !== 'object') {
    return { expired: false, validUntil: null };
  }
  const record = body as Record<string, unknown>;
  const validUntil =
    typeof record.validUntil === 'string' ? record.validUntil : null;
  const marker = [record.code, record.error, record.reason].find(
    (value): value is string => typeof value === 'string',
  );
  const expired =
    (marker !== undefined && /expir/i.test(marker)) || validUntil !== null;
  return { expired, validUntil };
}

function ConvidadoPageInner() {
  const searchParams = useSearchParams();
  const [state, setState] = useState<PageState>('loading');
  const [token, setToken] = useState<string | null>(null);
  const [link, setLink] = useState<GuestLinkView | null>(null);
  // Data até à qual o link era válido, quando a sabemos (estado
  // "expirou" vindo de um 200 com validUntil no passado, ou de um
  // 404 cujo corpo a indique).
  const [expiredUntil, setExpiredUntil] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [outcome, setOutcome] = useState<OpenOutcome | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  const loadLink = useCallback(async (value: string) => {
    setState('loading');
    setOutcome(null);
    setOpenError(null);
    setExpiredUntil(null);
    try {
      const view = await getGuestLink(value);
      if (new Date(view.validUntil).getTime() < Date.now()) {
        // Defesa: um 200 com a validade já passada é um link expirado.
        setLink(view);
        setExpiredUntil(view.validUntil);
        setState('expired');
        return;
      }
      setLink(view);
      setState('valid');
    } catch (err) {
      setLink(null);
      if (err instanceof ApiError && err.status === 404) {
        const info = expiredInfo(err.body);
        if (info.expired) {
          setExpiredUntil(info.validUntil);
          setState('expired');
        } else {
          setState('invalid');
        }
      } else if (err instanceof ApiError && err.status === 429) {
        setState('rate-limited');
      } else {
        setState('error');
      }
    }
  }, []);

  useEffect(() => {
    const value = searchParams.get('token');
    if (!value) {
      setToken(null);
      setState('no-token');
      return;
    }
    setToken(value);
    void loadLink(value);
    // Só na abertura da página: o parâmetro `token` vem do link partilhado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function openGate() {
    if (!token || opening || outcome === 'dispatched') {
      return;
    }
    setOpening(true);
    setOpenError(null);
    try {
      const result = await openGuestLink(token);
      setOutcome(result.result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Link inválido, expirado, revogado ou esgotado desde a verificação.
        setLink(null);
        setState('invalid');
      } else if (err instanceof ApiError && err.status === 429) {
        setState('rate-limited');
      } else {
        setOpenError(
          'Não foi possível abrir a porta. Verifique a conexão e tente novamente.',
        );
      }
    } finally {
      setOpening(false);
    }
  }

  const isValid = state === 'valid' && link !== null;

  return (
    <div className="container">
      <div className="card card-convidado">
        <div className="convidado-hero">
          <h1>{isValid ? link.organizationName : 'Acesso de visitante'}</h1>
          <p>
            {isValid
              ? `Unidade ${link.unitCode}`
              : 'Link de visitante MoraVoz — toque no botão para abrir o portão.'}
          </p>
        </div>

        {state === 'loading' ? <p role="status">Verificando o link…</p> : null}

        {state === 'no-token' ? (
          <div className="alert alert-info" role="status">
            Abra o link que recebeu do morador para abrir o portão. Se
            chegou aqui por engano, peça ao morador para enviar o link
            novamente.
          </div>
        ) : null}

        {state === 'invalid' ? (
          <div className="alert alert-error" role="alert">
            Link inválido ou já revogado. Peça ao morador um novo link de
            visitante.
          </div>
        ) : null}

        {state === 'expired' ? (
          <div className="alert alert-error" role="alert">
            Este link expirou
            {expiredUntil
              ? ` — era válido até ${formatDateTime(expiredUntil)}`
              : ''}
            . Peça ao morador um novo link de visitante.
          </div>
        ) : null}

        {state === 'rate-limited' ? (
          <div className="alert alert-error" role="alert">
            Muitas tentativas — tente novamente daqui a uns minutos.
          </div>
        ) : null}

        {state === 'error' ? (
          <>
            <div className="alert alert-error" role="alert">
              Não foi possível verificar o link. Verifique a conexão e
              tente novamente.
            </div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => token && void loadLink(token)}
            >
              Tentar novamente
            </button>
          </>
        ) : null}

        {isValid ? (
          <>
            <ul className="session-list">
              <li>
                <span className="label">Imóvel</span>
                <span className="value">{link.organizationName}</span>
              </li>
              <li>
                <span className="label">Unidade</span>
                <span className="value">{link.unitCode}</span>
              </li>
              <li>
                <span className="label">Visitante</span>
                <span className="value">{link.visitorName}</span>
              </li>
              <li>
                <span className="label">Válido até</span>
                <span className="value">
                  {formatDateTime(link.validUntil)}
                </span>
              </li>
            </ul>

            {openError ? (
              <div className="alert alert-error" role="alert">
                {openError}
              </div>
            ) : null}

            {outcome === 'dispatched' ? (
              <div className="alert alert-success" role="status">
                Comando enviado. O portão está abrindo.
              </div>
            ) : null}

            {outcome === 'device_offline' ? (
              <>
                <div className="alert alert-info" role="status">
                  Comando registrado, mas não há módulo conectado — a porta
                  não abriu.
                </div>
                <button
                  type="button"
                  className="btn-gate"
                  onClick={openGate}
                  disabled={opening}
                >
                  {opening ? 'Abrindo…' : 'Tentar novamente'}
                </button>
              </>
            ) : null}

            {outcome === null ? (
              <button
                type="button"
                className="btn-gate"
                onClick={openGate}
                disabled={opening}
              >
                {opening ? 'Abrindo…' : 'Abrir Portão'}
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function ConvidadoPage() {
  return (
    <Suspense
      fallback={
        <div className="container">
          <div className="card">
            <p>Verificando o link…</p>
          </div>
        </div>
      }
    >
      <ConvidadoPageInner />
    </Suspense>
  );
}
