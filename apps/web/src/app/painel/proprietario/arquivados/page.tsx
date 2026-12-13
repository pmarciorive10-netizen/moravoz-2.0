'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  ORGANIZATION_TYPE_LABELS,
  listOrganizations,
  restoreOrganization,
  type Organization,
} from '@/lib/api';
import { readToken } from '@/lib/auth';
import { apiErrorMessage, initials } from '@/components/owner/owner-helpers';
import {
  ListSearchEmpty,
  ListSearchInput,
  matchesSearch,
} from '@/components/list-search';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';

/**
 * Imóveis arquivados (Pacote 3): arquivar não apaga — os dados
 * ficam guardados e o imóvel sai das listas normais. Aqui o dono
 * vê os arquivados e pode restaurar um: volta tal como estava,
 * mas acessos revogados continuam revogados (restaurar não
 * ressuscita convites nem vínculos removidos).
 */
export default function ArquivadosPage() {
  const [orgs, setOrgs] = useState<readonly Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const load = useCallback(() => {
    const token = readToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    listOrganizations(token, undefined, true)
      .then((result) => {
        setOrgs(result.filter((org) => org.status === 'archived'));
        setError(null);
      })
      .catch((err: unknown) => {
        setError(
          apiErrorMessage(err, 'Não foi possível carregar os arquivados.'),
        );
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const waking = useServerWaking(loading);

  async function onRestore(org: Organization) {
    const token = readToken();
    if (!token) return;
    if (
      !window.confirm(
        `Restaurar "${org.name}"? O imóvel volta às listas com os dados tal como estavam. Acessos revogados continuam revogados — restaurar não volta a dar acesso a quem foi removido.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    setBusyId(org.id);
    try {
      const restored = await restoreOrganization(token, org.id);
      setOrgs((current) => current.filter((item) => item.id !== org.id));
      setNotice(
        `"${restored.name}" foi restaurado e já aparece nas listas de imóveis.`,
      );
    } catch (err: unknown) {
      setError(apiErrorMessage(err, 'Não foi possível restaurar o imóvel.'));
    } finally {
      setBusyId(null);
    }
  }

  const visible = orgs.filter((org) =>
    matchesSearch(
      search,
      org.name,
      org.address,
      ORGANIZATION_TYPE_LABELS[org.type],
    ),
  );

  return (
    <>
      <div className="owner-section-head">
        <div>
          <h2>Arquivados</h2>
          <p>
            {orgs.length} {orgs.length === 1 ? 'imóvel arquivado' : 'imóveis arquivados'} ·
            arquivar não apaga os dados — restaurar traz o imóvel de volta
            tal como estava, sem ressuscitar acessos revogados.
          </p>
        </div>
      </div>

      {loading ? <p>Carregando…</p> : null}
      {loading && waking ? <ServerWakingNotice variant="owner" /> : null}

      {error ? (
        <>
          <div className="owner-alert owner-alert-error" role="alert">
            {error}
          </div>
          {!loading && orgs.length === 0 ? (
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
          ) : null}
        </>
      ) : null}
      {notice ? (
        <div className="owner-alert owner-alert-info" role="status">
          {notice}
        </div>
      ) : null}

      {!loading && !error && orgs.length === 0 ? (
        <p className="owner-empty">Não há imóveis arquivados.</p>
      ) : null}

      {orgs.length > 0 ? (
        <ListSearchInput
          id="arquivados-busca"
          label="Buscar nos arquivados"
          placeholder="Nome, endereço ou tipo do imóvel…"
          value={search}
          onChange={setSearch}
          variant="owner"
        />
      ) : null}

      {orgs.length > 0 && visible.length === 0 ? (
        <ListSearchEmpty query={search} variant="owner" />
      ) : (
        <div className="owner-rows">
          {visible.map((org) => (
            <div key={org.id} className="owner-device-row">
              <div className="owner-device-ic" aria-hidden="true">
                {initials(org.name)}
              </div>
              <div>
                <div className="owner-d-name">{org.name}</div>
                <div className="owner-d-meta">
                  {ORGANIZATION_TYPE_LABELS[org.type]}
                  {org.address ? ` · ${org.address}` : ''}
                </div>
              </div>
              <div className="owner-d-right">
                <span className="owner-pill off">Arquivado</span>
                <button
                  type="button"
                  className="owner-btn owner-btn-primary"
                  onClick={() => void onRestore(org)}
                  disabled={busyId === org.id}
                >
                  {busyId === org.id ? 'Restaurando…' : 'Restaurar'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
