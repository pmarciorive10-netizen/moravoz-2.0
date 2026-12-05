import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'MoraVoz — Link de visitante',
  description:
    'Você recebeu um link de visitante MoraVoz: toque em Abrir Portão para entrar.',
};

export default function ConvidadoLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return <>{children}</>;
}
