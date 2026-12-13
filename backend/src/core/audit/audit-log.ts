import type { MembershipRole } from '../auth/auth.types';
import type { QueryExecutor } from '../database/database.types';

/**
 * Registo de auditoria das ações de gestão do administrador do
 * imóvel (migration 0021).
 *
 * As ações do dono continuam a ser registadas pelos serviços do
 * painel do proprietário (`AdminService.insertAudit` e afins, com
 * `tenant_id` NULL). Este ajudante regista as ações de TENANT —
 * org_admin/síndico/técnico no painel de gestão e
 * resident_owner nas senhas de acesso do app — na MESMA transação
 * da escrita que as causou: ou a ação e o registo acontecem os
 * dois, ou nenhum (rollback). Nunca se engole uma falha de
 * auditoria nem se regista uma ação que falhou.
 *
 * O isolamento é do banco: `tenant_id` é obrigatório para atores
 * de tenant (CHECK de coerência) e o RLS só deixa a role de tenant
 * ver/registar linhas do tenant da transação. Quem chama passa
 * sempre o tenant da sessão validada — nunca da URL/corpo.
 */

/** Papéis de tenant que fazem gestão e por isso são auditados. */
export type TenantAuditActorRole = Extract<
  MembershipRole,
  'org_admin' | 'syndic' | 'technician' | 'resident_owner'
>;

export type TenantAuditCategory = 'add' | 'edit' | 'remove';

export type TenantAuditAction =
  | 'organization_updated'
  | 'qr_invitation_created'
  | 'access_code_created'
  | 'access_code_revoked'
  | 'member_invited'
  | 'member_invite_revoked'
  | 'member_removed'
  | 'qr_point_default_device_changed'
  // Reutiliza as ações do dono (CHECK da 0021 já as aceita):
  // registar/editar/testar um módulo pelo painel do imóvel é o
  // mesmo evento, com ator de tenant — sem migration nova. O teste
  // de portão distingue-se no `details` («Teste de portão: …») e,
  // na auditoria de comandos, pela origem `system_test`.
  | 'gate_device_created'
  | 'gate_device_updated';

export type TenantAuditEntityType =
  | 'organization'
  | 'access_code'
  | 'member'
  | 'invitation'
  | 'qr_call_point'
  | 'gate_device';

export interface TenantAuditEntry {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly actorRole: TenantAuditActorRole;
  readonly category: TenantAuditCategory;
  readonly action: TenantAuditAction;
  readonly entityType: TenantAuditEntityType;
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
}

/** Uma linha do registo, na vista do painel do imóvel. */
export interface TenantAuditLogEntry {
  readonly id: string;
  readonly category: TenantAuditCategory;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly entityName: string;
  readonly details: string | null;
  readonly actorUserId: string;
  readonly actorName: string;
  readonly actorRole: string;
  readonly createdAt: string;
}

const ENTITY_NAME_MAX = 160;
const DETAILS_MAX = 1000;

function clip(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/**
 * Insere a linha de auditoria na transação do chamador. O nome do
 * ator é lido da conta (snapshot, como no caminho do dono); se a
 * conta não tiver nome, usa-se um rótulo genérico — nunca se falha
 * a ação por falta de nome.
 */
export async function insertTenantAudit(
  executor: QueryExecutor,
  entry: TenantAuditEntry,
): Promise<void> {
  const actor = await executor.query<{ full_name?: unknown }>(
    `-- audit:actor-name
     SELECT full_name FROM moravoz_core.users WHERE id = $1`,
    [entry.actorUserId],
  );
  const actorName =
    typeof actor.rows[0]?.full_name === 'string' &&
    actor.rows[0].full_name.trim().length > 0
      ? clip(actor.rows[0].full_name, ENTITY_NAME_MAX)
      : 'Administrador do imóvel';
  await executor.query(
    `-- audit:insert-tenant-audit-log
     INSERT INTO moravoz_core.admin_audit_log
       (tenant_id, actor_user_id, actor_name, actor_role, category,
        action, entity_type, entity_id, entity_name, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      entry.tenantId,
      entry.actorUserId,
      actorName,
      entry.actorRole,
      entry.category,
      entry.action,
      entry.entityType,
      entry.entityId,
      clip(entry.entityName, ENTITY_NAME_MAX),
      entry.details === null ? null : clip(entry.details, DETAILS_MAX),
    ],
  );
}
