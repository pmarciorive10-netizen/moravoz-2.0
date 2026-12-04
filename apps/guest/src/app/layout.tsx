import type { Metadata } from 'next';
import '../styles/globals.css';

export const metadata: Metadata = {
  title: 'MoraVoz 2.0 — Acesso de visitante',
  description:
    'Você foi convidado para um condomínio MoraVoz: confirme o convite, diga o seu nome e aguarde o morador.',
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="pt-BR">
      <body>
        <header className="site-header">
          <div className="container">
            <span className="brand">
              Mora<span>Voz</span>
            </span>
            <span className="site-nav" aria-label="Acesso de visitante">
              Acesso de visitante
            </span>
          </div>
        </header>
        <main>{children}</main>
        <footer className="site-footer">
          <div className="container">
            MoraVoz 2.0 — Acesso de visitante. Esta página não abre o portão:
            a abertura acontece apenas com a autorização do morador.
          </div>
        </footer>
      </body>
    </html>
  );
}
