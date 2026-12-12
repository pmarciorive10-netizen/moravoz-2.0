/**
 * Técnicos (passo 4): o dono regista técnicos e atribui-lhes
 * imóveis; o técnico só vê os imóveis atribuídos e gere-os pelo
 * painel por imóvel (passo 3).
 *
 * Desenho provado aqui:
 * - email novo com N imóveis → UM convite + UM email (primeiro
 *   imóvel), restantes vínculos `active` à espera do primeiro
 *   acesso; aceitar desbloqueia todos;
 * - conta existente → vínculo `active` direto, sem convite/email
 *   e sem tocar na senha;
 * - só o dono concede `technician`: org_admin/síndico/técnico não
 *   convidam técnicos (403), mas o técnico convida moradores do
 *   imóvel atribuído;
 * - desatribuir revoga o vínculo (nunca apaga), revoga convites
 *   pendentes desse imóvel e corta o acesso de imediato;
 * - isolamento: técnico do imóvel A/B recebe 401/403 no imóvel C
 *   (painel e convites), e token de tenant não entra nas rotas do
 *   dono.
 *
 * Pools em memória, mesmo padrão dos outros testes (marcadores
 * `-- admin:*` / `-- invite:*` / `-- tenant-panel:*`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';

import { validateBackendEnv } from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';
import { AdminController } from '../dist/core/admin/admin.controller.js';
import { TechnicianService } from '../dist/core/admin/technician.service.js';
import { InvitationService } from '../dist/core/invitations/invitation.service.js';
import { PublicAuthRateLimiter } from '../dist/core/invitations/invitation-rate-limiter.js';
import {
  OWNER_INVITABLE_ROLES,
  TENANT_INVITABLE_ROLES,
  TENANT_INVITER_ROLES,
} from '../dist/core/invitations/invitation.types.js';
import { ACCESS_CODE_MANAGE_ROLES } from '../dist/core/access-codes/access-code.service.js';
import { TenantPanelService } from '../dist/core/tenant-panel/tenant-panel.service.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const TENANT_OFF = '44444444-4444-4444-8444-444444444444';
const UNIT_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const EXISTING_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const OWNER_EMAIL = 'dono@moravoz.local';
const EXISTING_EMAIL = 'moradora@moravoz.local';
const TECH_EMAIL = 'tecnico@moravoz.local';

function makeTestKeyPair(kid = 'test-kid-1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid };
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { publicKey, privateKey, publicJwk, privatePem };
}

function createBaseTestEnv(keyPair) {
  return {
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '1',
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'test-only-ephemeral-value',
    DATABASE_SSL_MODE: 'disable',
    DATABASE_POOL_MAX: '5',
    AUTH_JWT_ISSUER: 'moravoz',
    AUTH_JWT_AUDIENCE: 'moravoz',
    AUTH_JWT_TTL_SECONDS: '900',
    AUTH_JWT_PUBLIC_JWK: JSON.stringify(keyPair.publicJwk),
    AUTH_JWT_PRIVATE_KEY_PEM: keyPair.privatePem,
  };
}

function makeStore() {
  const createdAt = '2026-12-01T10:00:00.000Z';
  return {
    organizations: [
      { id: TENANT_A, name: 'Condomínio A', slug: 'condominio-a', organization_type: 'condominium', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua A, 100', latitude: null, longitude: null, plan: 'professional', entrance_photo_url: null, declared_unit_count: 1, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_B, name: 'Residência B', slug: 'residencia-b', organization_type: 'residence', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua B, 200', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: null, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_C, name: 'Casa de Temporada C', slug: 'casa-c', organization_type: 'seasonal_house', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Praia C, 1', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: null, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_OFF, name: 'Imóvel Arquivado', slug: 'arquivado', organization_type: 'residence', status: 'archived', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua X, 1', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: null, created_at: createdAt, updated_at: createdAt },
    ],
    users: [
      { id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL, password_hash: 'scrypt$hash-do-dono', status: 'active', email_verified_at: null, is_global_admin: true },
      { id: ADMIN_A, full_name: 'Ana Administradora', email: 'ana@moravoz.local', password_hash: 'scrypt$hash-ana', status: 'active', email_verified_at: null, is_global_admin: false },
      { id: EXISTING_ID, full_name: 'Maria Moradora', email: EXISTING_EMAIL, password_hash: 'scrypt$hash-maria', status: 'active', email_verified_at: null, is_global_admin: false },
    ],
    memberships: [
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab01', tenant_id: TENANT_A, user_id: ADMIN_A, role: 'org_admin', unit_id: null, status: 'active' },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', tenant_id: TENANT_A, user_id: EXISTING_ID, role: 'resident', unit_id: UNIT_A1, status: 'active' },
    ],
    units: [
      { id: UNIT_A1, tenant_id: TENANT_A, code: '101', block_label: null, unit_type: 'apartment', status: 'active', created_at: createdAt },
    ],
    invitations: [],
    audit: [],
  };
}

function makeFakeEmailService() {
  const sent = [];
  return {
    sent,
    async sendInvitation(input) {
      sent.push({ kind: 'invitation', ...input });
      return { sent: true };
    },
    async sendPasswordReset(input) {
      sent.push({ kind: 'password-reset', ...input });
      return { sent: true };
    },
  };
}

function createFakePools(store) {
  let idCounter = 1000;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  let seq = 0;
  const nowIso = () => {
    seq += 1;
    return new Date(Date.now() + seq).toISOString();
  };

  function handleGlobalQuery(text, params) {
    // -- admin:list-technicians
    if (text.includes('admin:list-technicians')) {
      const [userId] = params;
      const rows = store.memberships
        .filter(
          (m) =>
            m.role === 'technician' &&
            m.unit_id === null &&
            m.status !== 'revoked' &&
            (userId === null || m.user_id === userId),
        )
        .map((m) => {
          const user = store.users.find((u) => u.id === m.user_id);
          const org = store.organizations.find((o) => o.id === m.tenant_id);
          return {
            user_id: m.user_id,
            full_name: user.full_name,
            email: user.email,
            user_status: user.status,
            tenant_id: m.tenant_id,
            membership_status: m.status,
            organization_name: org.name,
            organization_type: org.organization_type,
            organization_status: org.status,
          };
        })
        .sort(
          (a, b) =>
            a.full_name.localeCompare(b.full_name) ||
            a.email.localeCompare(b.email) ||
            a.organization_name.localeCompare(b.organization_name),
        );
      return { rows, rowCount: rows.length };
    }
    if (text.includes('admin:technician-organization')) {
      const org = store.organizations.find((o) => o.id === params[0]);
      return {
        rows: org ? [{ id: org.id, name: org.name, status: org.status }] : [],
        rowCount: org ? 1 : 0,
      };
    }
    if (text.includes('admin:technician-has-membership')) {
      const found = store.memberships.find(
        (m) => m.user_id === params[0] && m.role === 'technician' && m.unit_id === null,
      );
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }
    if (text.includes('admin:technician-user')) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user
          ? [{ id: user.id, full_name: user.full_name, email: user.email, status: user.status, password_hash: user.password_hash }]
          : [],
        rowCount: user ? 1 : 0,
      };
    }
    if (text.includes('admin:technician-membership')) {
      const [tenantId, userId] = params;
      const found = store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.user_id === userId &&
          m.role === 'technician' &&
          m.unit_id === null,
      );
      return {
        rows: found ? [{ id: found.id, status: found.status }] : [],
        rowCount: found ? 1 : 0,
      };
    }
    if (text.includes('admin:insert-technician-membership')) {
      const [tenantId, userId] = params;
      if (
        store.memberships.some(
          (m) =>
            m.tenant_id === tenantId &&
            m.user_id === userId &&
            m.role === 'technician' &&
            m.unit_id === null,
        )
      ) {
        const error = new Error('duplicate key value violates unique constraint "uq_memberships_org_role_without_unit"');
        error.code = '23505';
        throw error;
      }
      const membership = {
        id: nextId(), tenant_id: tenantId, user_id: userId,
        unit_id: null, role: 'technician', status: 'active',
      };
      store.memberships.push(membership);
      return { rows: [{ id: membership.id }], rowCount: 1 };
    }
    if (text.includes('admin:update-technician-membership-status')) {
      const [id, status] = params;
      const found = store.memberships.find((m) => m.id === id);
      if (found) found.status = status;
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    if (text.includes('admin:revoke-technician-invitations')) {
      const [tenantId, userId] = params;
      const rows = [];
      for (const invitation of store.invitations) {
        if (
          invitation.tenant_id === tenantId &&
          invitation.user_id === userId &&
          invitation.role === 'technician' &&
          invitation.status === 'pending'
        ) {
          invitation.status = 'revoked';
          rows.push({ id: invitation.id });
        }
      }
      return { rows, rowCount: rows.length };
    }
    if (text.includes('admin:technician-pending-invitation')) {
      const found = store.invitations.find(
        (i) =>
          i.user_id === params[0] &&
          i.status === 'pending' &&
          new Date(i.valid_until).getTime() > Date.now(),
      );
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }
    if (text.includes('admin:actor-name')) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user ? [{ full_name: user.full_name }] : [],
        rowCount: user ? 1 : 0,
      };
    }
    if (text.includes('audit:actor-name')) {
      const user = store.users.find((u) => u.id === params[0]);
      return { rows: user ? [{ full_name: user.full_name }] : [], rowCount: user ? 1 : 0 };
    }
    if (text.includes('audit:insert-tenant-audit-log')) {
      const [tenant_id, actor_user_id, actor_name, actor_role, category, action, entity_type, entity_id, entity_name, details] = params;
      store.audit.push({
        id: nextId(), tenant_id, actor_user_id, actor_name, actor_role,
        category, action, entity_type, entity_id, entity_name, details,
        created_at: nowIso(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('admin:insert-audit-log')) {
      // TechnicianService: (actor, actorName, category, orgId, orgName, details)
      // com action/entity literais no SQL.
      const [actor_user_id, actor_name, category, entity_id, entity_name, details] = params;
      store.audit.push({
        id: nextId(), actor_user_id, actor_name, actor_role: 'global_admin',
        category, action: 'organization_updated', entity_type: 'organization',
        entity_id, entity_name, details, created_at: nowIso(),
      });
      return { rows: [], rowCount: 1 };
    }
    // ---- convites (-- invite:*) ----
    if (text.includes('invite:org-by-id')) {
      const org = store.organizations.find((o) => o.id === params[0]);
      return {
        rows: org
          ? [{ id: org.id, name: org.name, organization_type: org.organization_type, status: org.status }]
          : [],
        rowCount: org ? 1 : 0,
      };
    }
    if (text.includes('invite:unit-by-id')) {
      const [tenantId, unitId] = params;
      const unit = store.units.find(
        (u) => u.tenant_id === tenantId && u.id === unitId && u.status === 'active',
      );
      return { rows: unit ? [{ id: unit.id, code: unit.code }] : [], rowCount: unit ? 1 : 0 };
    }
    if (text.includes('invite:pending-invitation')) {
      const [tenantId, email, role] = params;
      const found = store.invitations.find(
        (i) =>
          i.tenant_id === tenantId &&
          i.email === email &&
          i.role === role &&
          i.status === 'pending' &&
          new Date(i.valid_until).getTime() > Date.now(),
      );
      return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
    }
    if (text.includes('invite:user-by-email')) {
      const user = store.users.find((u) => u.email === params[0]);
      return {
        rows: user
          ? [{ id: user.id, full_name: user.full_name, status: user.status, password_hash: user.password_hash }]
          : [],
        rowCount: user ? 1 : 0,
      };
    }
    if (text.includes('invite:insert-user')) {
      const [full_name, email] = params;
      const user = {
        id: nextId(), full_name, email, password_hash: null,
        status: 'invited', email_verified_at: null, is_global_admin: false,
      };
      store.users.push(user);
      return { rows: [{ id: user.id, full_name, status: 'invited' }], rowCount: 1 };
    }
    if (text.includes('invite:membership-by-user-role-unit')) {
      const [tenantId, userId, role, unitId] = params;
      const found = store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.user_id === userId &&
          m.role === role &&
          m.unit_id === unitId,
      );
      return { rows: found ? [{ id: found.id, status: found.status }] : [], rowCount: found ? 1 : 0 };
    }
    if (text.includes('invite:update-membership-invited')) {
      const found = store.memberships.find((m) => m.id === params[0]);
      if (found) found.status = 'invited';
      return { rows: [], rowCount: found ? 1 : 0 };
    }
    // insert-membership-active ANTES de insert-membership (prefixo).
    if (text.includes('invite:insert-membership-active')) {
      const [tenant_id, user_id, unit_id, role] = params;
      const exists = store.memberships.some(
        (m) =>
          m.tenant_id === tenant_id &&
          m.user_id === user_id &&
          m.role === role &&
          m.unit_id === unit_id,
      );
      if (!exists) {
        store.memberships.push({
          id: nextId(), tenant_id, user_id, unit_id, role, status: 'active',
        });
      }
      return { rows: [], rowCount: exists ? 0 : 1 };
    }
    if (text.includes('invite:insert-membership')) {
      const [tenant_id, user_id, unit_id, role] = params;
      store.memberships.push({
        id: nextId(), tenant_id, user_id, unit_id, role, status: 'invited',
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('invite:insert-invitation')) {
      const [tenant_id, unit_id, user_id, email, full_name, role, invited_by, token_hash, valid_until] = params;
      // Migration 0013: o CHECK de papel ainda não aceita technician
      // (migration 0020 pendente de aprovação).
      if (store.rejectTechnicianInvitation && role === 'technician') {
        const error = new Error('new row for relation "user_invitations" violates check constraint "user_invitations_role_check"');
        error.code = '23514';
        throw error;
      }
      const stamp = nowIso();
      const invitation = {
        id: nextId(), tenant_id, unit_id, user_id, email, full_name, role,
        invited_by, token_hash, valid_until, status: 'pending',
        created_at: stamp, updated_at: stamp, accepted_at: null,
      };
      store.invitations.push(invitation);
      return { rows: [{ ...invitation }], rowCount: 1 };
    }
    if (text.includes('invite:inviter-membership')) {
      const [tenantId, userId] = params;
      // Os papéis aceites vêm do próprio SQL do serviço — se o
      // técnico sair da lista, este teste falha.
      const roleList = /m\.role IN \(([^)]+)\)/.exec(text)?.[1] ?? '';
      const roles = [...roleList.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
      const membership = store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.user_id === userId &&
          roles.includes(m.role) &&
          m.status === 'active',
      );
      const org = store.organizations.find((o) => o.id === tenantId);
      const user = store.users.find((u) => u.id === userId);
      if (!membership || !org || org.status !== 'active' || !user || user.status !== 'active') {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ role: membership.role, full_name: user.full_name }], rowCount: 1 };
    }
    if (text.includes('invite:lookup-by-hash')) {
      const invitation = store.invitations.find((i) => i.token_hash === params[0]);
      return {
        rows: invitation
          ? [{
              id: invitation.id, tenant_id: invitation.tenant_id,
              unit_id: invitation.unit_id, user_id: invitation.user_id,
              email: invitation.email, role: invitation.role,
              status: invitation.status, valid_until: invitation.valid_until,
            }]
          : [],
        rowCount: invitation ? 1 : 0,
      };
    }
    if (text.includes('invite:user-by-id')) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user
          ? [{ id: user.id, status: user.status, password_hash: user.password_hash }]
          : [],
        rowCount: user ? 1 : 0,
      };
    }
    if (text.includes('invite:verify-email')) {
      const user = store.users.find((u) => u.id === params[0]);
      if (user && !user.email_verified_at) user.email_verified_at = nowIso();
      return { rows: [], rowCount: user ? 1 : 0 };
    }
    if (text.includes('invite:set-password')) {
      const [id, passwordHash] = params;
      const user = store.users.find((u) => u.id === id);
      if (!user) return { rows: [], rowCount: 0 };
      user.password_hash = passwordHash;
      if (user.status === 'invited') user.status = 'active';
      if (!user.email_verified_at) user.email_verified_at = nowIso();
      return { rows: [{ status: user.status }], rowCount: 1 };
    }
    if (text.includes('invite:revoke-refresh-tokens')) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('invite:activate-membership')) {
      const [tenantId, userId, role, unitId] = params;
      const membership = store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.user_id === userId &&
          m.role === role &&
          m.unit_id === unitId &&
          ['invited', 'revoked', 'suspended'].includes(m.status),
      );
      if (!membership) return { rows: [], rowCount: 0 };
      membership.status = 'active';
      return { rows: [{ id: membership.id }], rowCount: 1 };
    }
    if (text.includes('invite:mark-accepted')) {
      const invitation = store.invitations.find(
        (i) => i.id === params[0] && i.status === 'pending',
      );
      if (!invitation) return { rows: [], rowCount: 0 };
      invitation.status = 'accepted';
      invitation.accepted_at = nowIso();
      return { rows: [{ id: invitation.id }], rowCount: 1 };
    }
    if (text.includes('invite:mark-expired')) {
      const invitation = store.invitations.find(
        (i) => i.id === params[0] && i.status === 'pending',
      );
      if (invitation) invitation.status = 'expired';
      return { rows: [], rowCount: invitation ? 1 : 0 };
    }
    // Validação da conta do dono (withOwnerValidatedSession).
    if (
      text.includes('is_global_admin') &&
      text.includes('FROM moravoz_core.users') &&
      text.includes('WHERE id = $1') &&
      !text.includes('password_hash')
    ) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user
          ? [{ is_global_admin: user.is_global_admin, status: user.status }]
          : [],
        rowCount: user ? 1 : 0,
      };
    }
    return null;
  }

  function handleTenantQuery(text, params) {
    if (text.includes('tenant-panel:get-organization')) {
      const org = store.organizations.find(
        (o) => o.id === params[0] && o.status === 'active',
      );
      if (!org) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          ...org,
          unit_count: store.units.filter((u) => u.tenant_id === org.id && u.status === 'active').length,
          resident_count: 0,
          device_count: 0,
          online_device_count: 0,
        }],
        rowCount: 1,
      };
    }
    if (text.includes('tenant-panel:list-members')) {
      const rows = store.memberships
        .filter((m) => m.tenant_id === params[0])
        .map((m) => {
          const user = store.users.find((u) => u.id === m.user_id);
          const unit = m.unit_id ? store.units.find((u) => u.id === m.unit_id) : null;
          return {
            user_id: m.user_id,
            full_name: user.full_name,
            email: user.email,
            role: m.role,
            unit_id: m.unit_id,
            unit_code: unit ? unit.code : null,
            status: m.status,
          };
        });
      return { rows, rowCount: rows.length };
    }
    // Validação do vínculo ativo da sessão (withNeonValidatedSession).
    if (text.includes('FROM moravoz_core.organization_memberships')) {
      const [tenantId, userId, role, unitId] = params;
      const membership = store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.user_id === userId &&
          m.role === role &&
          m.status === 'active' &&
          (m.unit_id === unitId || (unitId === null && m.unit_id === null)),
      );
      if (!membership) return { rows: [], rowCount: 0 };
      const org = store.organizations.find((o) => o.id === tenantId);
      const user = store.users.find((u) => u.id === userId);
      if (!org || org.status !== 'active' || !user || user.status !== 'active') {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [{ unit_id: membership.unit_id }], rowCount: 1 };
    }
    return null;
  }

  function makePool(expectedScope, handler, label) {
    return {
      isConfigured: () => true,
      async checkHealth() {
        return { status: 'up', latencyMs: 1 };
      },
      async connect() {
        const state = { scope: '' };
        return {
          isBroken: () => false,
          async query(text, params = []) {
            if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
              return { rows: [], rowCount: 0 };
            }
            if (text === 'DISCARD ALL') {
              state.scope = '';
              return { rows: [], rowCount: 0 };
            }
            if (text.startsWith('SELECT set_config($1, $2, true)')) {
              const [k1, v1, k2, v2] = params;
              if (k1 === 'app.current_access_scope') state.scope = v1;
              if (k2 === 'app.current_access_scope') state.scope = v2;
              return { rows: [{ set_config: v1 }], rowCount: 1 };
            }
            if (state.scope !== expectedScope) {
              return { rows: [], rowCount: 0 };
            }
            const handled = handler(text, params);
            if (handled) return handled;
            throw new Error(`SQL inesperado (${label}): ${text}`);
          },
          release() {},
        };
      },
    };
  }

  return {
    appPool: makePool('tenant', handleTenantQuery, 'pool app'),
    globalPool: makePool('global_admin', handleGlobalQuery, 'pool global'),
  };
}

function makeStack() {
  const store = makeStore();
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const { appPool, globalPool } = createFakePools(store);
  const dbAccess = new DatabaseAccessService(
    appPool,
    tenantContext,
    logger,
    globalPool,
  );
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const emailService = makeFakeEmailService();
  const invitationService = new InvitationService(
    dbAccess,
    authSessionService,
    tokenService,
    emailService,
    new PublicAuthRateLimiter(),
  );
  const technicianService = new TechnicianService(
    authSessionService,
    invitationService,
  );
  const tenantPanelService = new TenantPanelService(authSessionService);
  const controller = new AdminController(
    undefined,
    invitationService,
    technicianService,
  );
  return {
    store,
    tokenService,
    emailService,
    invitationService,
    technicianService,
    tenantPanelService,
    controller,
  };
}

function ownerToken(tokenService) {
  return tokenService.signAuthToken({
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
  });
}

function tenantToken(tokenService, userId, tenantId, role, unitId = null) {
  return tokenService.signAuthToken({ userId, tenantId, role, unitId });
}

function httpStatus(error) {
  return error instanceof HttpException ? error.getStatus() : null;
}

function tokenFromInvitationUrl(url) {
  return new URL(url).searchParams.get('token');
}

async function registerNewTechnician(stack, organizationIds = [TENANT_A, TENANT_B]) {
  return stack.technicianService.registerTechnician(
    ownerToken(stack.tokenService),
    { email: TECH_EMAIL, fullName: 'Técnico Teste', organizationIds },
  );
}

// ---------------------------------------------------------------------------
// Regras de papel (contrato)
// ---------------------------------------------------------------------------

test('1. Só o dono concede technician; técnico convida moradores e gere códigos', () => {
  assert.ok(OWNER_INVITABLE_ROLES.includes('technician'));
  assert.ok(!OWNER_INVITABLE_ROLES.includes('doorman'));
  assert.ok(!TENANT_INVITABLE_ROLES.includes('technician'));
  assert.ok(!TENANT_INVITABLE_ROLES.includes('org_admin'));
  assert.ok(TENANT_INVITER_ROLES.includes('technician'));
  assert.ok(ACCESS_CODE_MANAGE_ROLES.includes('technician'));
});

// ---------------------------------------------------------------------------
// Registo de email novo: um convite, um email, todos os imóveis
// ---------------------------------------------------------------------------

test('2. Registar técnico novo com 2 imóveis: 1 convite, 1 email, vínculos invited+active', async () => {
  const stack = makeStack();
  const result = await registerNewTechnician(stack);

  assert.equal(result.existingAccount, false);
  assert.equal(result.invitationPending, false);
  assert.equal(result.emailSent, true);
  assert.ok(result.invitationUrl.includes('/primeiro-acesso?token='));
  assert.deepEqual(result.assignedOrganizationIds, [TENANT_A, TENANT_B]);
  assert.deepEqual(result.alreadyAssignedOrganizationIds, []);

  // Exatamente UM convite e UM email, mesmo com 2 imóveis.
  assert.equal(stack.store.invitations.length, 1);
  assert.equal(stack.store.invitations[0].tenant_id, TENANT_A);
  assert.equal(stack.store.invitations[0].role, 'technician');
  assert.equal(stack.emailService.sent.length, 1);
  assert.equal(stack.emailService.sent[0].toEmail, TECH_EMAIL);
  assert.match(stack.emailService.sent[0].organizationName, /Condomínio A e mais 1 imóvel/);

  const user = stack.store.users.find((u) => u.email === TECH_EMAIL);
  assert.equal(user.status, 'invited');
  assert.equal(user.password_hash, null);
  const membershipA = stack.store.memberships.find(
    (m) => m.user_id === user.id && m.tenant_id === TENANT_A,
  );
  const membershipB = stack.store.memberships.find(
    (m) => m.user_id === user.id && m.tenant_id === TENANT_B,
  );
  assert.equal(membershipA.role, 'technician');
  assert.equal(membershipA.unit_id, null);
  assert.equal(membershipA.status, 'invited');
  assert.equal(membershipB.status, 'active');

  // Auditoria: uma linha por imóvel, categoria add.
  assert.equal(stack.store.audit.length, 2);
  assert.ok(stack.store.audit.every((a) => a.category === 'add'));
  assert.ok(stack.store.audit.every((a) => /Técnico Teste/.test(a.details)));

  // A lista do dono mostra o técnico com os 2 imóveis.
  const technicians = await stack.technicianService.listTechnicians(
    ownerToken(stack.tokenService),
  );
  assert.equal(technicians.length, 1);
  assert.equal(technicians[0].email, TECH_EMAIL);
  assert.equal(technicians[0].status, 'invited');
  assert.deepEqual(
    technicians[0].assignments.map((a) => a.organizationId).sort(),
    [TENANT_A, TENANT_B].sort(),
  );
});

test('3. Aceitar o convite ativa a conta e desbloqueia os 2 imóveis; imóvel C é 401', async () => {
  const stack = makeStack();
  const result = await registerNewTechnician(stack);
  const token = tokenFromInvitationUrl(result.invitationUrl);

  const accepted = await stack.invitationService.acceptInvite(
    { token, password: 'senha-do-tecnico-1' },
    '10.0.0.1',
  );
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.existingAccount, false);

  const user = stack.store.users.find((u) => u.email === TECH_EMAIL);
  assert.equal(user.status, 'active');
  assert.ok(user.password_hash.startsWith('scrypt$'));
  for (const tenantId of [TENANT_A, TENANT_B]) {
    const membership = stack.store.memberships.find(
      (m) => m.user_id === user.id && m.tenant_id === tenantId,
    );
    assert.equal(membership.status, 'active');
  }

  // Painel por imóvel nos dois imóveis atribuídos.
  for (const [tenantId, name] of [[TENANT_A, 'Condomínio A'], [TENANT_B, 'Residência B']]) {
    const org = await stack.tenantPanelService.getOrganization(
      tenantToken(stack.tokenService, user.id, tenantId, 'technician'),
    );
    assert.equal(org.id, tenantId);
    assert.equal(org.name, name);
  }
  const members = await stack.tenantPanelService.listMembers(
    tenantToken(stack.tokenService, user.id, TENANT_A, 'technician'),
  );
  assert.ok(members.some((m) => m.email === TECH_EMAIL && m.role === 'technician'));

  // Imóvel não atribuído: mesmo com token forjado para C, o vínculo
  // ativo não existe e a validação no banco rejeita (401).
  await assert.rejects(
    () =>
      stack.tenantPanelService.getOrganization(
        tenantToken(stack.tokenService, user.id, TENANT_C, 'technician'),
      ),
    (error) => error instanceof InvalidAuthTokenError,
  );
  // E convidar moradores em C também é 403 (sem vínculo de gestão em C).
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(
        tenantToken(stack.tokenService, user.id, TENANT_C, 'technician'),
        { email: 'novo@moravoz.local', fullName: 'Novo', role: 'resident', unitId: UNIT_A1 },
      ),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
});

// ---------------------------------------------------------------------------
// Conta existente: vínculo direto, senha intacta
// ---------------------------------------------------------------------------

test('4. Conta existente ganha vínculo ativo sem convite/email e sem tocar na senha', async () => {
  const stack = makeStack();
  const result = await stack.technicianService.registerTechnician(
    ownerToken(stack.tokenService),
    { email: EXISTING_EMAIL, fullName: 'Maria Moradora', organizationIds: [TENANT_B] },
  );
  assert.equal(result.existingAccount, true);
  assert.equal(result.invitationUrl, null);
  assert.equal(result.emailSent, false);
  assert.equal(stack.store.invitations.length, 0);
  assert.equal(stack.emailService.sent.length, 0);

  const user = stack.store.users.find((u) => u.id === EXISTING_ID);
  assert.equal(user.password_hash, 'scrypt$hash-maria');
  assert.equal(user.status, 'active');
  const membership = stack.store.memberships.find(
    (m) => m.user_id === EXISTING_ID && m.tenant_id === TENANT_B && m.role === 'technician',
  );
  assert.equal(membership.status, 'active');

  // Repetir o registo: já atribuído, sem nova auditoria.
  const auditBefore = stack.store.audit.length;
  const again = await stack.technicianService.registerTechnician(
    ownerToken(stack.tokenService),
    { email: EXISTING_EMAIL, organizationIds: [TENANT_B] },
  );
  assert.deepEqual(again.assignedOrganizationIds, []);
  assert.deepEqual(again.alreadyAssignedOrganizationIds, [TENANT_B]);
  assert.equal(stack.store.audit.length, auditBefore);
});

// ---------------------------------------------------------------------------
// Só o dono regista técnicos
// ---------------------------------------------------------------------------

test('5. org_admin e técnico não convidam técnicos (403); técnico convida morador', async () => {
  const stack = makeStack();
  const registered = await registerNewTechnician(stack, [TENANT_A]);
  await stack.invitationService.acceptInvite(
    { token: tokenFromInvitationUrl(registered.invitationUrl), password: 'senha-do-tecnico-1' },
    '10.0.0.2',
  );
  const technician = stack.store.users.find((u) => u.email === TECH_EMAIL);

  const adminToken = tenantToken(stack.tokenService, ADMIN_A, TENANT_A, 'org_admin');
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(adminToken, {
        email: 'outro-tec@moravoz.local', fullName: 'Outro', role: 'technician',
      }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );

  const techToken = tenantToken(stack.tokenService, technician.id, TENANT_A, 'technician');
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(techToken, {
        email: 'outro-tec@moravoz.local', fullName: 'Outro', role: 'technician',
      }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(techToken, {
        email: 'admin2@moravoz.local', fullName: 'Admin', role: 'org_admin',
      }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );

  // Mas convida moradores do imóvel atribuído.
  const invited = await stack.invitationService.createInvitationForTenant(techToken, {
    email: 'morador-novo@moravoz.local', fullName: 'Morador Novo',
    role: 'resident', unitId: UNIT_A1,
  });
  assert.equal(invited.role, 'resident');
  assert.equal(invited.organizationId, TENANT_A);

  // Token de tenant nas rotas do dono: 401.
  await assert.rejects(
    () => stack.technicianService.listTechnicians(adminToken),
    (error) => error instanceof InvalidAuthTokenError,
  );
  await assert.rejects(
    () =>
      stack.technicianService.registerTechnician(techToken, {
        email: 'x@moravoz.local', organizationIds: [TENANT_C],
      }),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

// ---------------------------------------------------------------------------
// Atribuir mais / desatribuir
// ---------------------------------------------------------------------------

test('6. Atribuir imóvel adicional e desatribuir corta o acesso de imediato', async () => {
  const stack = makeStack();
  const registered = await registerNewTechnician(stack);
  await stack.invitationService.acceptInvite(
    { token: tokenFromInvitationUrl(registered.invitationUrl), password: 'senha-do-tecnico-1' },
    '10.0.0.3',
  );
  const technician = stack.store.users.find((u) => u.email === TECH_EMAIL);
  const owner = ownerToken(stack.tokenService);

  const assigned = await stack.technicianService.assignProperties(
    owner,
    technician.id,
    { organizationIds: [TENANT_C] },
  );
  assert.deepEqual(assigned.assignedOrganizationIds, [TENANT_C]);
  assert.equal(assigned.existingAccount, true);
  const orgC = await stack.tenantPanelService.getOrganization(
    tenantToken(stack.tokenService, technician.id, TENANT_C, 'technician'),
  );
  assert.equal(orgC.id, TENANT_C);

  // Desatribuir B: vínculo revoked (linha fica), acesso cai, auditoria remove.
  const unassigned = await stack.technicianService.unassignProperty(
    owner,
    technician.id,
    TENANT_B,
  );
  assert.deepEqual(unassigned, {
    unassigned: true, alreadyRevoked: false, needsNewInvitation: false,
  });
  const membershipB = stack.store.memberships.find(
    (m) => m.user_id === technician.id && m.tenant_id === TENANT_B,
  );
  assert.equal(membershipB.status, 'revoked');
  await assert.rejects(
    () =>
      stack.tenantPanelService.getOrganization(
        tenantToken(stack.tokenService, technician.id, TENANT_B, 'technician'),
      ),
    (error) => error instanceof InvalidAuthTokenError,
  );
  const removeAudit = stack.store.audit.filter((a) => a.category === 'remove');
  assert.equal(removeAudit.length, 1);
  assert.equal(removeAudit[0].entity_id, TENANT_B);
  assert.match(removeAudit[0].details, /removido do imóvel/);

  // Repetir é idempotente; a lista já não mostra B.
  const again = await stack.technicianService.unassignProperty(
    owner,
    technician.id,
    TENANT_B,
  );
  assert.equal(again.alreadyRevoked, true);
  const technicians = await stack.technicianService.listTechnicians(owner);
  assert.deepEqual(
    technicians[0].assignments.map((a) => a.organizationId).sort(),
    [TENANT_A, TENANT_C].sort(),
  );

  // Reatribuir reativa a mesma linha.
  const reassigned = await stack.technicianService.assignProperties(
    owner,
    technician.id,
    { organizationIds: [TENANT_B] },
  );
  assert.deepEqual(reassigned.assignedOrganizationIds, [TENANT_B]);
  assert.equal(membershipB.status, 'active');
});

test('7. Desatribuir o imóvel do convite antes da aceitação revoga o convite e avisa', async () => {
  const stack = makeStack();
  const registered = await registerNewTechnician(stack);
  const technician = stack.store.users.find((u) => u.email === TECH_EMAIL);
  const owner = ownerToken(stack.tokenService);

  const unassigned = await stack.technicianService.unassignProperty(
    owner,
    technician.id,
    TENANT_A,
  );
  assert.equal(unassigned.alreadyRevoked, false);
  // Continua com B mas sem convite pendente: precisa de convite novo.
  assert.equal(unassigned.needsNewInvitation, true);
  assert.equal(stack.store.invitations[0].status, 'revoked');

  // O link antigo já não aceita.
  await assert.rejects(
    () =>
      stack.invitationService.acceptInvite(
        { token: tokenFromInvitationUrl(registered.invitationUrl), password: 'senha-do-tecnico-1' },
        '10.0.0.4',
      ),
    (error) => httpStatus(error) === 401,
  );

  // Atribuir outro imóvel gera convite novo (um email) e a aceitação
  // desbloqueia B e C — nunca A.
  const assigned = await stack.technicianService.assignProperties(
    owner,
    technician.id,
    { organizationIds: [TENANT_C] },
  );
  assert.equal(assigned.invitationPending, false);
  assert.ok(assigned.invitationUrl);
  assert.equal(assigned.emailSent, true);
  await stack.invitationService.acceptInvite(
    { token: tokenFromInvitationUrl(assigned.invitationUrl), password: 'senha-do-tecnico-1' },
    '10.0.0.5',
  );
  for (const tenantId of [TENANT_B, TENANT_C]) {
    const org = await stack.tenantPanelService.getOrganization(
      tenantToken(stack.tokenService, technician.id, tenantId, 'technician'),
    );
    assert.equal(org.id, tenantId);
  }
  await assert.rejects(
    () =>
      stack.tenantPanelService.getOrganization(
        tenantToken(stack.tokenService, technician.id, TENANT_A, 'technician'),
      ),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

test('8. Registar outra vez com convite pendente não envia segundo email', async () => {
  const stack = makeStack();
  await registerNewTechnician(stack, [TENANT_A]);
  const again = await stack.technicianService.registerTechnician(
    ownerToken(stack.tokenService),
    { email: TECH_EMAIL, fullName: 'Técnico Teste', organizationIds: [TENANT_B] },
  );
  assert.equal(again.invitationPending, true);
  assert.equal(again.invitationUrl, null);
  assert.equal(again.emailSent, false);
  assert.deepEqual(again.assignedOrganizationIds, [TENANT_B]);
  assert.equal(stack.store.invitations.length, 1);
  assert.equal(stack.emailService.sent.length, 1);
});

// ---------------------------------------------------------------------------
// Validação e negativos
// ---------------------------------------------------------------------------

test('9. Validação: corpo inválido 400, imóvel inexistente/inativo 404, não-técnico 404', async () => {
  const stack = makeStack();
  const owner = ownerToken(stack.tokenService);

  await assert.rejects(
    () => stack.technicianService.registerTechnician(owner, { email: TECH_EMAIL, organizationIds: [] }),
    (error) => httpStatus(error) === 400,
  );
  await assert.rejects(
    () => stack.technicianService.registerTechnician(owner, { email: 'sem-arroba', organizationIds: [TENANT_A] }),
    (error) => httpStatus(error) === 400,
  );
  await assert.rejects(
    () => stack.technicianService.registerTechnician(owner, { email: TECH_EMAIL, organizationIds: ['nao-e-uuid'] }),
    (error) => httpStatus(error) === 400,
  );
  await assert.rejects(
    () =>
      stack.technicianService.registerTechnician(owner, {
        email: TECH_EMAIL,
        organizationIds: ['99999999-9999-4999-8999-999999999999'],
      }),
    (error) => httpStatus(error) === 404,
  );
  await assert.rejects(
    () =>
      stack.technicianService.registerTechnician(owner, {
        email: TECH_EMAIL, organizationIds: [TENANT_OFF],
      }),
    (error) => httpStatus(error) === 404,
  );
  // Atribuir por id a quem nunca foi técnico: 404 (regista-se pelo email).
  await assert.rejects(
    () =>
      stack.technicianService.assignProperties(owner, EXISTING_ID, {
        organizationIds: [TENANT_B],
      }),
    (error) => httpStatus(error) === 404,
  );
  // Nada foi criado nos pedidos falhados.
  assert.equal(stack.store.users.some((u) => u.email === TECH_EMAIL), false);
  assert.equal(stack.store.invitations.length, 0);
});

test('10. Email suspenso não pode ser registado como técnico (409)', async () => {
  const stack = makeStack();
  stack.store.users.push({
    id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1', full_name: 'Suspenso',
    email: 'suspenso@moravoz.local', password_hash: 'scrypt$hash',
    status: 'suspended', email_verified_at: null, is_global_admin: false,
  });
  await assert.rejects(
    () =>
      stack.technicianService.registerTechnician(ownerToken(stack.tokenService), {
        email: 'suspenso@moravoz.local', organizationIds: [TENANT_A],
      }),
    (error) => httpStatus(error) === 409,
  );
});

// ---------------------------------------------------------------------------
// Controlador
// ---------------------------------------------------------------------------

test('11. Controlador /admin/technicians lista e regista; handlers têm @Req()', async () => {
  const stack = makeStack();
  const token = ownerToken(stack.tokenService);
  const request = { headers: { authorization: `Bearer ${token}` }, authToken: token };

  const created = await stack.controller.registerTechnician(request, {
    email: TECH_EMAIL, fullName: 'Técnico Teste', organizationIds: [TENANT_A],
  });
  assert.equal(created.technician.email, TECH_EMAIL);

  const listed = await stack.controller.listTechnicians(request);
  assert.equal(listed.technicians.length, 1);
  assert.equal(listed.technicians[0].assignments.length, 1);

  for (const handler of [
    'listTechnicians',
    'registerTechnician',
    'assignTechnicianProperties',
    'unassignTechnicianProperty',
  ]) {
    const metadata =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, AdminController, handler) ?? {};
    const requestParam = metadata[`${RouteParamtypes.REQUEST}:0`];
    assert.ok(
      requestParam && requestParam.index === 0,
      `${handler}: sem @Req() no primeiro parâmetro`,
    );
  }
});


test('12. Sem a migration do CHECK, email novo falha com 409 legível (não 500)', async () => {
  const stack = makeStack();
  stack.store.rejectTechnicianInvitation = true;
  await assert.rejects(
    () => registerNewTechnician(stack, [TENANT_A]),
    (error) =>
      httpStatus(error) === 409 && /migration pendente/.test(error.message),
  );
  // Conta existente continua a funcionar sem a migration.
  const result = await stack.technicianService.registerTechnician(
    ownerToken(stack.tokenService),
    { email: EXISTING_EMAIL, organizationIds: [TENANT_B] },
  );
  assert.equal(result.existingAccount, true);
});
