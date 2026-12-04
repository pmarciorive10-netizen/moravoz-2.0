import type { MembershipRole } from './api';

/** Rótulos em pt-BR para os papéis de vínculo definidos no backend. */
export const ROLE_LABELS: Record<MembershipRole, string> = {
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

export function roleLabel(role: MembershipRole): string {
  return ROLE_LABELS[role] ?? role;
}
