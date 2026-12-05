import type { Metadata } from 'next';
import SiteChrome from '../components/site-chrome';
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
        <SiteChrome>{children}</SiteChrome>
      </body>
    </html>
  );
}
