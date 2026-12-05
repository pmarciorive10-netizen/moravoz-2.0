import type { ReactNode } from 'react';
import OwnerShell from '@/components/owner/owner-shell';
import './owner.css';

export default function ProprietarioLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return <OwnerShell>{children}</OwnerShell>;
}
