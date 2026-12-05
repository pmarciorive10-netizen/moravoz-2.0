'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

/**
 * Cromagem do site (cabeçalho + rodapé). Nas rotas do painel do
 * proprietário (`/painel/proprietario/*`) o painel traz a sua própria
 * concha escura (barra lateral + topo), por isso o cabeçalho e o
 * rodapé claros do site são escondidos aí.
 */
export default function SiteChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const isOwnerPanel = pathname.startsWith('/painel/proprietario');

  if (isOwnerPanel) {
    return <main>{children}</main>;
  }

  return (
    <>
      <header className="site-header">
        <div className="container">
          <Link className="brand" href="/">
            Mora<span>Voz</span>
          </Link>
          <nav className="site-nav" aria-label="Navegação principal">
            <Link href="/">Início</Link>
            <Link href="/login">Entrar</Link>
            <Link href="/painel">Painel</Link>
          </nav>
        </div>
      </header>
      <main>{children}</main>
      <footer className="site-footer">
        <div className="container">
          MoraVoz 2.0 — Ambiente de testes. Conectado ao backend de testes
          do MoraVoz.
        </div>
      </footer>
    </>
  );
}
