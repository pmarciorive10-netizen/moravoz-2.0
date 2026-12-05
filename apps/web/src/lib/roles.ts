import type { AnyRole, MembershipRole } from './api';

/** Rótulos em pt-BR para os papéis de vínculo definidos no backend. */
export const ROLE_LABELS: Record<AnyRole, string> = {
  global_admin: 'Administrador global',
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

export function roleLabel(role: AnyRole): string {
  return ROLE_LABELS[role] ?? role;
}

export type { MembershipRole };
