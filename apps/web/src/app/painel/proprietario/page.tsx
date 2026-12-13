'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  ORGANIZATION_TYPE_LABELS,
  getAdminSummary,
  listAuditLog,
  listOrganizations,
  type AdminSummary,
  type AuditLogEvent,
  type Organization,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage, formatDateTime, initials } from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Painel do proprietário: só resumo + atalhos (os 4 blocos aprovados).
 * Cada bloco abre a sua página dedicada; o Relatório mostra o
 * histórico real de eventos da auditoria.
 */
export default function ProprietarioPage() {
  const [summary, setSummary] = useState<AdminSummary | null>(null);
  const [recentOrgs, setRecentOrgs] = useState<readonly Organization[]>([]);
  const [recentEvents, setRecentEvents] = useState<readonly AuditLogEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    const token = readToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    Promise.all([
      getAdminSummary(token),
      listOrganizations(token),
      listAuditLog(token, undefined, 6),
    ])
      .then(([summaryResult, orgs, events]) => {
        setSummary(summaryResult);
        // Arquivados nunca entram nas listas normais (têm página própria).
        setRecentOrgs(orgs.filter((org) => org.status !== 'archived').slice(0, 5));
        setRecentEvents(events);
        setError(null);
      })
      .catch((err: unknown) => {
        setError(apiErrorMessage(err, 'Não foi possível carregar o painel.'));
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const waking = useServerWaking(loading);

  if (loading) {
    return (
      <>
        <p>Carregando resumo…</p>
        {waking ? <ServerWakingNotice variant="owner" /> : null}
      </>
    );
  }

  if (error) {
    return (
      <>
        <div className="owner-alert owner-alert-error" role="alert">
          {error}
        </div>
        <div style={{ marginTop: 12 }}>
          <button
            type="button"
            className="owner-btn owner-btn-primary"
            onClick={() => void load()}
          >
            Tentar novamente
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="owner-stats">
        <Link className="owner-stat" href="/painel/proprietario/condominios">
          <div className="owner-stat-top">
            <span className="owner-stat-delta">Ver todos</span>
          </div>
          <div className="owner-stat-num">{summary?.condominiums ?? 0}</div>
          <div className="owner-stat-label">Condomínios</div>
        </Link>
        <Link className="owner-stat" href="/painel/proprietario/residencias">
          <div className="owner-stat-top">
            <span className="owner-stat-delta">Ver todas</span>
          </div>
          <div className="owner-stat-num">{summary?.residences ?? 0}</div>
          <div className="owner-stat-label">Residências</div>
        </Link>
        <Link className="owner-stat" href="/painel/proprietario/temporadas">
          <div className="owner-stat-top">
            <span className="owner-stat-delta neutral">Diária ou temporada</span>
          </div>
          <div className="owner-stat-num">{summary?.seasonalHouses ?? 0}</div>
          <div className="owner-stat-label">Casas de temporada</div>
        </Link>
        <Link className="owner-stat" href="/painel/proprietario/relatorio">
          <div className="owner-stat-top">
            <span className="owner-stat-delta">Abrir relatório</span>
          </div>
          <div className="owner-stat-num">{summary?.auditEventsToday ?? 0}</div>
          <div className="owner-stat-label">Relatório · eventos de hoje</div>
        </Link>
      </div>

      <div className="owner-grid-2">
        <div className="owner-panel">
          <div className="owner-panel-head">
            <div>
              <h2>Imóveis</h2>
              <p>Os mais recentes na plataforma</p>
            </div>
            <Link className="owner-link-btn" href="/painel/proprietario/condominios">
              Ver todos
            </Link>
          </div>
          {recentOrgs.length === 0 ? (
            <p className="owner-empty">
              Ainda não há imóveis cadastrados. Cadastre o primeiro condomínio,
              residência ou casa de temporada.
            </p>
          ) : (
            recentOrgs.map((org) => (
              <Link
                key={org.id}
                className="owner-condo-row"
                href={`/painel/proprietario/${org.id}`}
              >
                <span className="owner-condo-thumb" aria-hidden="true">
                  {org.logoUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={org.logoUrl} alt="" />
                  ) : (
                    initials(org.name)
                  )}
                </span>
                <span>
                  <span className="owner-condo-name">{org.name}</span>
                  <br />
                  <span className="owner-condo-meta">
                    {ORGANIZATION_TYPE_LABELS[org.type]}
                    {org.address ? ` · ${org.address}` : ''}
                  </span>
                </span>
                <span className="owner-condo-nums">
                  <span>
                    <b>{org.unitCount}</b>
                    <span>unidades</span>
                  </span>
                  <span>
                    <b>{org.deviceCount}</b>
                    <span>módulos</span>
                  </span>
                </span>
              </Link>
            ))
          )}
        </div>

        <div className="owner-panel">
          <div className="owner-panel-head">
            <div>
              <h2>Atividade recente</h2>
              <p>Eventos do administrador</p>
            </div>
            <Link className="owner-link-btn" href="/painel/proprietario/relatorio">
              Relatório
            </Link>
          </div>
          {recentEvents.length === 0 ? (
            <p className="owner-empty">Ainda não há eventos registrados.</p>
          ) : (
            recentEvents.map((event) => (
              <div key={event.id} className="owner-feed-item">
                <div>
                  <div className="owner-feed-txt">
                    <b>{event.entityName}</b>
                    {event.details ? ` — ${event.details}` : ''}
                  </div>
                  <div className="owner-feed-time">
                    {formatDateTime(event.createdAt)} · {event.actorName}
                  </div>
                </div>
              </div>
            ))
          )}
          {summary !== null ? (
            <p className="owner-empty">
              Módulos Wi-Fi: {summary.devicesOnline} online ·{' '}
              {summary.devicesOffline} offline · {summary.devicesTotal} no total.
            </p>
          ) : null}
        </div>
      </div>
    </>
  );
}
