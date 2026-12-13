'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  ApiError,
  getAdminSummary,
  getSession,
  logoutFromServer,
  type AdminSummary,
  type SessionView,
} from '@/lib/api';
import { clearSession, readRefreshToken, readToken } from '@/lib/auth';
import {
  ServerWakingNotice,
  useServerWaking,
} from '@/components/server-waking';
import SupportLink from '@/components/support-link';
import { WEB_VERSION } from '@/lib/version';

const NAV_ITEMS = [
  { href: '/painel/proprietario', label: 'Painel', exact: true },
  { href: '/painel/proprietario/condominios', label: 'Condomínios', exact: false },
  { href: '/painel/proprietario/residencias', label: 'Residências', exact: false },
  { href: '/painel/proprietario/temporadas', label: 'Casas de temporada', exact: false },
  { href: '/painel/proprietario/tecnicos', label: 'Técnicos', exact: false },
  { href: '/painel/proprietario/relatorio', label: 'Relatório', exact: false },
  { href: '/painel/proprietario/arquivados', label: 'Arquivados', exact: false },
];

const TITLES: Record<string, { title: string; crumb: string }> = {
  '/painel/proprietario': { title: 'Painel', crumb: 'MoraVoz · Visão geral' },
  '/painel/proprietario/condominios': { title: 'Condomínios', crumb: 'MoraVoz · Condomínios' },
  '/painel/proprietario/residencias': { title: 'Residências', crumb: 'MoraVoz · Residências' },
  '/painel/proprietario/temporadas': { title: 'Casas de temporada', crumb: 'MoraVoz · Casas de temporada' },
  '/painel/proprietario/tecnicos': { title: 'Técnicos', crumb: 'MoraVoz · Técnicos' },
  '/painel/proprietario/relatorio': { title: 'Relatório de eventos', crumb: 'MoraVoz · Auditoria' },
  '/painel/proprietario/arquivados': { title: 'Arquivados', crumb: 'MoraVoz · Imóveis arquivados' },
  '/painel/proprietario/novo': { title: 'Cadastrar imóvel', crumb: 'MoraVoz · Novo imóvel' },
};

/**
 * Concha do painel do proprietário: barra lateral escura, topo e guarda
 * de sessão. Só a sessão do dono (`role: 'global_admin'`) entra aqui:
 * sem token ou com 401 volta ao login; com papel de condomínio volta
 * ao painel do condomínio (`/painel`).
 */
export default function OwnerShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [session, setSession] = useState<SessionView | null>(null);
  const [summary, setSummary] = useState<AdminSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadSession = useCallback(() => {
    const token = readToken();
    if (!token) {
      router.replace('/login');
      return;
    }
    setLoading(true);
    setLoadError(null);
    getSession(token)
      .then(async (view) => {
        if (view.role !== 'global_admin') {
          router.replace('/painel');
          return;
        }
        setSession(view);
        try {
          setSummary(await getAdminSummary(token));
        } catch {
          // O selo da barra lateral é acessório; o painel vive sem ele.
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          clearSession();
          router.replace('/login');
          return;
        }
        // Servidor a dormir/em baixo NÃO é sessão inválida: sem
        // sessão validada não se mostra o painel do dono, mas a
        // concha (com Sair no topo) fica e oferece tentar de novo —
        // antes isto voltava ao login, que com token guardado
        // devolvia para aqui em ciclo.
        setLoadError(
          'Não foi possível carregar o painel. O servidor pode estar acordando ou indisponível.',
        );
      })
      .finally(() => setLoading(false));
  }, [router]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const waking = useServerWaking(loading && !session);

  async function onLogout() {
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

  const titleInfo =
    TITLES[pathname] ??
    (pathname.startsWith('/painel/proprietario/')
      ? { title: 'Imóvel', crumb: 'MoraVoz · Detalhe do imóvel' }
      : { title: 'Painel', crumb: 'MoraVoz · Visão geral' });

  return (
    <div className="owner-app">
      <aside className="owner-sidebar" aria-label="Menu principal">
        <div className="owner-brand">
          <div className="owner-brand-mark" aria-hidden="true">
            M
          </div>
          <div>
            <div className="owner-brand-name">
              Mora<em>Voz</em>
            </div>
            <div className="owner-brand-sub">Painel administrativo</div>
          </div>
        </div>
        <nav className="owner-nav">
          <div className="owner-nav-label">Gestão</div>
          {NAV_ITEMS.map((item) => {
            const active = item.exact
              ? pathname === item.href
              : pathname === item.href ||
                pathname.startsWith(`${item.href}/`);
            return (
              <Link
                key={item.href}
                className={`owner-nav-item${active ? ' active' : ''}`}
                href={item.href}
              >
                {item.label}
                {item.href.endsWith('/condominios') &&
                summary !== null &&
                summary.condominiums > 0 ? (
                  <span className="owner-nav-badge">{summary.condominiums}</span>
                ) : null}
              </Link>
            );
          })}
        </nav>
        <div className="owner-sidebar-foot">
          <div className="owner-user-card">
            <div className="owner-avatar" aria-hidden="true">
              {(session?.name?.trim() || 'P').charAt(0).toUpperCase()}
            </div>
            <div>
              <div className="owner-user-name">
                {session?.name?.trim() || 'Proprietário'}
              </div>
              <div className="owner-user-role">
                {session?.email?.trim() || 'Administrador global'}
              </div>
            </div>
          </div>
          <nav className="owner-foot-links" aria-label="Conta e documentos">
            <Link href="/painel/conta">Minha conta</Link>
            <SupportLink />
            <Link href="/privacidade">Privacidade</Link>
            <Link href="/termos">Termos de Uso</Link>
            <span className="owner-foot-version">Versão {WEB_VERSION}</span>
          </nav>
          <button type="button" className="owner-logout" onClick={() => void onLogout()}>
            Sair
          </button>
        </div>
      </aside>

      <div className="owner-main">
        <header className="owner-topbar">
          <div>
            <div className="owner-crumb">{titleInfo.crumb}</div>
            <h1>{titleInfo.title}</h1>
          </div>
          <div className="owner-topbar-right">
            <Link className="owner-btn owner-btn-primary" href="/painel/proprietario/novo">
              + Cadastrar imóvel
            </Link>
            <Link className="owner-btn owner-btn-ghost" href="/painel/conta">
              Minha conta
            </Link>
            {/* Sair também no topo: no celular a barra lateral (com o
                outro Sair) fica escondida e não havia como sair. */}
            <button
              type="button"
              className="owner-btn owner-btn-ghost"
              onClick={() => void onLogout()}
            >
              Sair
            </button>
          </div>
        </header>
        <div className="owner-content">
          <nav className="owner-mobile-nav" aria-label="Menu principal">
            {NAV_ITEMS.map((item) => {
              const active = item.exact
                ? pathname === item.href
                : pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link
                  key={item.href}
                  className={`owner-chip${active ? ' active' : ''}`}
                  href={item.href}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
          {loading || !session ? (
            <>
              {loadError && !loading ? (
                <>
                  <div className="owner-alert owner-alert-error" role="alert">
                    {loadError}
                  </div>
                  <div style={{ marginTop: 12 }}>
                    <button
                      type="button"
                      className="owner-btn owner-btn-primary"
                      onClick={() => void loadSession()}
                    >
                      Tentar novamente
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p>Carregando painel do proprietário…</p>
                  {waking ? <ServerWakingNotice variant="owner" /> : null}
                </>
              )}
            </>
          ) : (
            children
          )}
        </div>
      </div>
    </div>
  );
}
