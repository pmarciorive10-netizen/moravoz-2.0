import type { Metadata } from 'next';
import Link from 'next/link';
import '../styles/globals.css';

export const metadata: Metadata = {
  title: 'MoraVoz 2.0 — Sua casa sempre ao seu alcance',
  description:
    'Plataforma para condomínios: o visitante escaneia o QR na portaria, fala com o morador por voz e vídeo, e o morador autoriza a abertura do portão pelo app.',
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="pt-BR">
      <body>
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
      </body>
    </html>
  );
}
