'use client';

import { useState } from 'react';
import type { RecentCall } from '@/lib/api';
import { formatDateTime, initials } from '@/components/owner/owner-helpers';

/**
 * Chamadas recentes do imóvel, com a foto do visitante quando
 * existe (capturada na chamada atendida — migration 0023). Usado
 * no painel de gestão (`GET /tenant/calls`) e no detalhe do
 * imóvel do dono (`GET /admin/organizations/:id/calls`): a mesma
 * leitura, muda só quem pede. A foto só chega nestes payloads
 * autenticados — nunca num URL público. Tocar na miniatura amplia.
 *
 * Estilos inline de propósito: o componente vive nos dois temas
 * (gestão claro, proprietário escuro) sem depender das classes de
 * nenhum deles; o texto herda a cor do painel.
 */

const OUTCOME_LABELS: Record<RecentCall['outcome'], string> = {
  answered: 'Atendida',
  missed: 'Perdida',
  canceled: 'Cancelada',
};

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function callDetail(call: RecentCall): string {
  const unit = call.unitBlock
    ? `Unidade ${call.unitCode} — Bloco ${call.unitBlock}`
    : `Unidade ${call.unitCode}`;
  const parts = [unit, OUTCOME_LABELS[call.outcome]];
  if (call.answeredByName) {
    parts.push(`atendida por ${call.answeredByName}`);
  }
  if (call.durationSeconds !== null) {
    parts.push(formatDuration(call.durationSeconds));
  }
  return parts.join(' · ');
}

export function RecentCallsList({
  calls,
  error,
}: {
  readonly calls: readonly RecentCall[];
  readonly error: string | null;
}) {
  const [enlarged, setEnlarged] = useState<RecentCall | null>(null);

  if (error) {
    return (
      <div className="alert alert-error" role="alert">
        {error}
      </div>
    );
  }
  if (calls.length === 0) {
    return <p className="subtitle">Ainda não há chamadas registradas.</p>;
  }

  return (
    <>
      <ul
        style={{
          listStyle: 'none',
          margin: '0 0 24px',
          padding: 0,
          display: 'grid',
          gap: 0,
        }}
      >
        {calls.map((call) => (
          <li
            key={call.callId}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              padding: '10px 0',
              borderBottom: '1px solid rgba(127, 147, 171, 0.25)',
            }}
          >
            {call.visitorPhotoDataUrl ? (
              <button
                type="button"
                onClick={() => setEnlarged(call)}
                aria-label={`Ver a foto de ${call.visitorName ?? 'Visitante'}`}
                style={{
                  padding: 0,
                  border: 0,
                  background: 'none',
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                {/* Foto embutida (data URL) do payload autenticado. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={call.visitorPhotoDataUrl}
                  alt={`Foto de ${call.visitorName ?? 'Visitante'}`}
                  width={52}
                  height={52}
                  style={{
                    width: 52,
                    height: 52,
                    borderRadius: 12,
                    objectFit: 'cover',
                    display: 'block',
                  }}
                />
              </button>
            ) : (
              <span
                aria-hidden="true"
                style={{
                  width: 52,
                  height: 52,
                  borderRadius: 12,
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontWeight: 800,
                  background: 'rgba(47, 123, 255, 0.16)',
                }}
              >
                {initials(call.visitorName ?? 'Visitante')}
              </span>
            )}
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', fontWeight: 700 }}>
                {call.visitorName ?? 'Visitante'}
              </span>
              <span style={{ display: 'block', fontSize: '0.9rem', opacity: 0.75 }}>
                {callDetail(call)}
              </span>
            </span>
            <span style={{ fontSize: '0.9rem', opacity: 0.75, textAlign: 'right' }}>
              {formatDateTime(call.startedAt)}
            </span>
          </li>
        ))}
      </ul>

      {enlarged?.visitorPhotoDataUrl ? (
        <div
          role="dialog"
          aria-label={`Foto de ${enlarged.visitorName ?? 'Visitante'}`}
          onClick={() => setEnlarged(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 50,
            background: 'rgba(2, 11, 26, 0.92)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 16,
            padding: 24,
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={enlarged.visitorPhotoDataUrl}
            alt={`Foto de ${enlarged.visitorName ?? 'Visitante'}`}
            style={{
              maxWidth: 'min(92vw, 560px)',
              maxHeight: '72vh',
              borderRadius: 16,
              objectFit: 'contain',
            }}
          />
          <p style={{ color: '#eaf1fd', margin: 0, textAlign: 'center' }}>
            <strong>{enlarged.visitorName ?? 'Visitante'}</strong>
            {' · '}
            {callDetail(enlarged)}
            {' · '}
            {formatDateTime(enlarged.startedAt)}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setEnlarged(null)}
          >
            Fechar
          </button>
        </div>
      ) : null}
    </>
  );
}
