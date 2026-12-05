'use client';

import { useEffect, useState } from 'react';
import { listAuditLog, type AuditCategory, type AuditLogEvent } from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage, formatDateTime } from '@/components/owner/owner-helpers';

const ACTION_LABELS: Record<string, string> = {
  organization_created: 'Imóvel adicionado',
  organization_updated: 'Imóvel alterado',
  organization_removed: 'Imóvel removido',
  gate_device_created: 'Módulo adicionado',
  gate_device_updated: 'Módulo alterado',
  gate_device_removed: 'Módulo removido',
};

const FILTERS: readonly { value: AuditCategory | 'all'; label: string }[] = [
  { value: 'all', label: 'Todos' },
  { value: 'add', label: 'Adicionados' },
  { value: 'edit', label: 'Alterações' },
  { value: 'remove', label: 'Removidos' },
];

/**
 * Relatório: o histórico real de eventos do administrador (o que
 * mudou, o que foi adicionado ou removido, quem fez e quando). O
 * registo é permanente (append-only no banco).
 */
export default function RelatorioPage() {
  const [filter, setFilter] = useState<AuditCategory | 'all'>('all');
  const [events, setEvents] = useState<readonly AuditLogEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = readToken();
    if (!token) return;
    setLoading(true);
    listAuditLog(token, filter === 'all' ? undefined : filter, 100)
      .then((result) => {
        setEvents(result);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(apiErrorMessage(err, 'Não foi possível carregar o relatório.'));
      })
      .finally(() => setLoading(false));
  }, [filter]);

  return (
    <>
      <div className="owner-section-head">
        <div>
          <h2>Relatório de eventos</h2>
          <p>
            Tudo o que aconteceu na página do administrador: o que mudou, o
            que foi adicionado ou removido, quem fez e quando. Este registo é
            permanente.
          </p>
        </div>
      </div>

      <div className="owner-chips" role="group" aria-label="Filtrar eventos">
        {FILTERS.map((candidate) => (
          <button
            key={candidate.value}
            type="button"
            className={`owner-chip${filter === candidate.value ? ' active' : ''}`}
            aria-pressed={filter === candidate.value}
            onClick={() => setFilter(candidate.value)}
          >
            {candidate.label}
          </button>
        ))}
      </div>

      {loading ? <p>Carregando eventos…</p> : null}

      {error ? (
        <div className="owner-alert owner-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {!loading && !error && events.length === 0 ? (
        <p className="owner-empty">Ainda não há eventos neste filtro.</p>
      ) : null}

      <div className="owner-simple-list">
        {events.map((event) => (
          <div key={event.id} className="owner-person-row">
            <span
              className={`owner-pill ${
                event.category === 'add'
                  ? 'on'
                  : event.category === 'remove'
                    ? 'off'
                    : 'warn'
              }`}
            >
              {event.category === 'add'
                ? 'Adicionado'
                : event.category === 'remove'
                  ? 'Removido'
                  : 'Alteração'}
            </span>
            <div>
              <div className="owner-p-name">
                {ACTION_LABELS[event.action] ?? event.action}
              </div>
              <div className="owner-p-mail">
                {event.entityName}
                {event.details ? ` · ${event.details}` : ''}
              </div>
            </div>
            <span className="owner-ev-who">
              <span className="owner-avatar" aria-hidden="true">
                {(event.actorName.trim()[0] ?? 'A').toUpperCase()}
              </span>
              <span className="owner-ev-who-txt">
                <b>{event.actorName}</b>
                <i>Administrador global</i>
              </span>
            </span>
            <div className="owner-p-unit">
              <b>{formatDateTime(event.createdAt)}</b>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}
