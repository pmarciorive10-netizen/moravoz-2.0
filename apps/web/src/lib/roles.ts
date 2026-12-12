import type { AnyRole, MembershipRole, SessionView } from './api';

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

/**
 * Rótulo do imóvel da sessão para exibição: nome do imóvel e, quando
 * faz sentido, a unidade — nunca UUIDs. Backend antigo sem os campos
 * de perfil cai no genérico "Imóvel"; a unidade única (UNICA) não se
 * mostra, porque não distingue nada. `null` para o proprietário
 * (sem vínculo com um imóvel).
 */
export function sessionPropertyLabel(session: SessionView): string | null {
  if (session.role === 'global_admin' || session.tenantId === null) {
    return null;
  }
  const name = session.organizationName?.trim() || 'Imóvel';
  const unitCode = session.unitCode?.trim();
  if (!unitCode || unitCode.toUpperCase() === 'UNICA') {
    return name;
  }
  const block = session.unitBlockLabel?.trim();
  return `${name} · Unidade ${unitCode}${block ? ` — Bloco ${block}` : ''}`;
}
