'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  ORGANIZATION_TYPE_LABELS,
  PLAN_LABELS,
  listOrganizations,
  type Organization,
  type OrganizationType,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage, initials } from '@/components/owner/owner-helpers';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';

/**
 * Página dedicada de um tipo de imóvel: só gere imóveis desse tipo
 * (Condomínios gere só condomínios, e por aí fora). Toque num cartão
 * para ver o detalhe do imóvel (resumo + módulos do portão).
 */
export default function PropertyTypePage({
  type,
  title,
  subtitle,
  emptyText,
}: {
  type: OrganizationType;
  title: string;
  subtitle: string;
  emptyText: string;
}) {
  const [orgs, setOrgs] = useState<readonly Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(() => {
    const token = readToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    listOrganizations(token, type)
      .then((result) => {
        // Arquivados nunca entram nas listas normais (têm página própria).
        setOrgs(result.filter((org) => org.status !== 'archived'));
        setError(null);
      })
      .catch((err: unknown) => {
        setError(apiErrorMessage(err, 'Não foi possível carregar os imóveis.'));
      })
      .finally(() => setLoading(false));
  }, [type]);

  useEffect(() => {
    void load();
  }, [load]);

  const waking = useServerWaking(loading);

  return (
    <>
      <div className="owner-section-head">
        <div>
          <h2>{title}</h2>
          <p>
            {orgs.length} {orgs.length === 1 ? 'ativo' : 'ativos'}
            {subtitle ? ` · ${subtitle}` : ''}
          </p>
        </div>
        <Link
          className="owner-btn owner-btn-primary"
          href={`/painel/proprietario/novo?tipo=${type}`}
        >
          + Cadastrar {ORGANIZATION_TYPE_LABELS[type].toLowerCase()}
        </Link>
      </div>

      {loading ? <p>Carregando…</p> : null}
      {loading && waking ? <ServerWakingNotice variant="owner" /> : null}

      {error ? (
        <>
          <div className="owner-alert owner-alert-error" role="alert">
            {error}
          </div>
          <div style={{ marginTop: 12 }}>
            <button
              type="button"
              className="owner-btn owner-btn-primary"
              onClick={() => void load()}
              disabled={loading}
            >
              Tentar novamente
            </button>
          </div>
        </>
      ) : null}

      {!loading && !error && orgs.length === 0 ? (
        <p className="owner-empty">{emptyText}</p>
      ) : null}

      {orgs.length > 0 ? (
        <ListSearchInput
          id={`busca-${type}`}
          label={`Buscar em ${title.toLowerCase()}`}
          placeholder="Nome ou endereço do imóvel…"
          value={search}
          onChange={setSearch}
          variant="owner"
        />
      ) : null}
      {orgs.length > 0 &&
      !orgs.some((org) => matchesSearch(search, org.name, org.address)) ? (
        <ListSearchEmpty query={search} variant="owner" />
      ) : null}

      <div className="owner-condo-grid">
        {orgs
          .filter((org) => matchesSearch(search, org.name, org.address))
          .map((org) => (
          <Link
            key={org.id}
            className="owner-condo-card"
            href={`/painel/proprietario/${org.id}`}
          >
            <div className="photo">
              {org.entrancePhotoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={org.entrancePhotoUrl} alt={`Entrada de ${org.name}`} />
              ) : (
                <span className="mono" aria-hidden="true">
                  {initials(org.name)}
                </span>
              )}
              <span className="owner-pill on">{PLAN_LABELS[org.plan]}</span>
            </div>
            <div className="body">
              <h3>{org.name}</h3>
              {org.address ? <div className="addr">{org.address}</div> : null}
              <div className="owner-mini-stats">
                <div className="owner-mini-stat">
                  <b>{org.unitCount}</b>
                  <span>unidades</span>
                </div>
                <div className="owner-mini-stat">
                  <b>{org.residentCount}</b>
                  <span>moradores</span>
                </div>
                <div className="owner-mini-stat">
                  <b>{org.onlineDeviceCount}/{org.deviceCount}</b>
                  <span>módulos online</span>
                </div>
              </div>
            </div>
          </Link>
          ))}
      </div>
    </>
  );
}
