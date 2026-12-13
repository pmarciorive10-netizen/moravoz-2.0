import type { Metadata } from 'next';
import '../styles/globals.css';
import SiteFooter from '../components/SiteFooter';

export const metadata: Metadata = {
  title: 'MoraVoz — Acesso de visitante',
  description:
    'Você chegou a um imóvel com MoraVoz: escolha a unidade, se houver, e chame o morador por voz e vídeo.',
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
        <SiteFooter />
      </body>
    </html>
  );
}
