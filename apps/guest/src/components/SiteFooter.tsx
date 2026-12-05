'use client';

import { usePathname } from 'next/navigation';

/**
 * Rodapé do app guest. Na página principal o texto diz que a página
 * não abre o portão (a abertura é do morador, por chamada); na
 * página do link de visitante (`/convidado`) o botão Abrir Portão
 * existe mesmo, por isso o texto muda para não contradizer a página.
 */
export default function SiteFooter() {
  const pathname = usePathname();
  const isGuestLink = pathname === '/convidado';
  return (
    <footer className="site-footer">
      <div className="container">
        {isGuestLink
          ? 'MoraVoz 2.0 — Link de visitante. Este link foi gerado pelo morador e só vale até à data indicada.'
          : 'MoraVoz 2.0 — Acesso de visitante. Esta página não abre o portão: a abertura acontece apenas com a autorização do morador.'}
      </div>
    </footer>
  );
}
