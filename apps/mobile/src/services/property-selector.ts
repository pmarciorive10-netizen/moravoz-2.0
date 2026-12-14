// ===========================================================================
// MoraVoz — Seletor de imóvel (apps/mobile)
// ===========================================================================
// O mesmo e-mail pode ser morador da residência e administrador da
// casa de temporada. O login sem papel devolve 409 com todos os
// vínculos quando há vários, e o GET /auth/me traz a lista em
// `memberships` para a aba "Mais" trocar de imóvel sem sair
// (POST /auth/switch). Este módulo concentra os rótulos pt-BR e os
// papéis que o aplicativo sabe abrir, para a tela de login e a aba
// Mais mostrarem exatamente o mesmo texto.
// ===========================================================================

import type { MembershipRole } from './api';

/**
 * Papéis que abrem o aplicativo: morador (residência/condomínio),
 * síndico/porteiro (botão do portão) e administrador (casa de
 * temporada). Técnico e dependente não têm interface no app — um
 * vínculo só com esses papéis não entra, como antes do seletor.
 * O proprietário (`global_admin`, sem vínculo) continua a entrar
 * como antes e não passa por aqui.
 */
export const APP_LOGIN_ROLES: readonly MembershipRole[] = [
  'resident',
  'resident_owner',
  'syndic',
  'doorman',
  'org_admin',
];

export function isAppLoginRole(role: string): role is MembershipRole {
  return (APP_LOGIN_ROLES as readonly string[]).includes(role);
}

const ROLE_LABELS: Record<string, string> = {
  org_admin: 'Administrador',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
  global_admin: 'Administrador global',
};

export function propertyRoleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

const ORGANIZATION_TYPE_LABELS: Record<string, string> = {
  condominium: 'Condomínio',
  residence: 'Residência',
  seasonal_house: 'Casa de temporada',
};

export function organizationTypeLabel(
  organizationType: string | null | undefined,
): string | null {
  if (!organizationType) {
    return null;
  }
  return ORGANIZATION_TYPE_LABELS[organizationType] ?? null;
}

/** Forma comum de um vínculo nas listas do seletor (login e Mais). */
export interface PropertyChoiceLike {
  readonly tenantId: string;
  readonly role: MembershipRole;
  readonly organizationName?: string | null;
  readonly organizationType?: string | null;
  /** Código da unidade no 409 do login. */
  readonly unitCode?: string | null;
  /** Código da unidade no `memberships` do /auth/me. */
  readonly unitName?: string | null;
  readonly unitBlockLabel?: string | null;
}

/** Nome do imóvel (nunca o UUID); "Imóvel" em backends antigos. */
export function propertyChoiceTitle(choice: PropertyChoiceLike): string {
  const name = choice.organizationName?.trim();
  return name ? name : 'Imóvel';
}

/**
 * Detalhe do vínculo: "Residência · Morador",
 * "Casa de temporada · Administrador", com a unidade quando faz
 * sentido (escondida sem código ou na unidade única "UNICA" das
 * residências/casas de temporada).
 */
export function propertyChoiceDetail(choice: PropertyChoiceLike): string {
  const parts: string[] = [];
  const typeLabel = organizationTypeLabel(choice.organizationType);
  if (typeLabel) {
    parts.push(typeLabel);
  }
  const unitCode = (choice.unitCode ?? choice.unitName)?.trim();
  if (unitCode && unitCode !== 'UNICA') {
    const block = choice.unitBlockLabel?.trim();
    parts.push(block ? `${block} · ${unitCode}` : unitCode);
  }
  parts.push(propertyRoleLabel(choice.role));
  return parts.join(' · ');
}
