import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import {
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { AuthLoginService } from '../dist/core/auth/auth-login.service.js';
import { LoginRateLimiter } from '../dist/core/auth/login-rate-limiter.js';
import { RefreshTokenService } from '../dist/core/auth/refresh-token.service.js';
import { hashPassword } from '../dist/core/auth/password-hash.js';
import { EmailService } from '../dist/core/email/email.service.js';
import {
  InvitationService,
  hashInvitationToken,
} from '../dist/core/invitations/invitation.service.js';
import { InvitationController } from '../dist/core/invitations/invitation.controller.js';
import { PublicAuthRateLimiter } from '../dist/core/invitations/invitation-rate-limiter.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_R = '33333333-3333-4333-8333-333333333333';
const UNIT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12';
const UNIT_A3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13';
const UNIT_A4 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa14';
const UNIT_A_INACTIVE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa19';
const UNIT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_SYNDIC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04';
const USER_ORG_ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03';
const USER_RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const USER_DOORMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05';
const OWNER_EMAIL = 'dono@moravoz.local';
const SYNDIC_EMAIL = 'teste@moravoz.local';
const SYNDIC_PASSWORD = 'Moravoz-Teste-2026';
const NEW_PASSWORD = 'Senha-Forte-123!';

function makeTestKeyPair(kid = 'test-kid-1') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicJwk = { ...publicKey.export({ format: 'jwk' }), kid };
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { publicKey, privateKey, publicJwk, privatePem };
}

function createBaseTestEnv(keyPair, overrides = {}) {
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
    ...overrides,
  };
}

function emptyStore() {
  return {
    organizations: [],
    units: [],
    users: [],
    memberships: [],
    invitations: [],
    resetTokens: [],
    refreshTokens: [],
  };
}

async function seedWorld(store) {
  const syndicHash = await hashPassword(SYNDIC_PASSWORD);
  store.organizations.push(
    { id: TENANT_A, name: 'Condomínio Teste', status: 'active' },
    { id: TENANT_B, name: 'Residencial Parque Verde', status: 'active' },
  );
  store.units.push(
    { id: UNIT_A, tenant_id: TENANT_A, code: '101 Bloco A', block_label: 'A', status: 'active' },
    { id: UNIT_A2, tenant_id: TENANT_A, code: '102 Bloco A', block_label: 'A', status: 'active' },
    { id: UNIT_A3, tenant_id: TENANT_A, code: '201 Bloco B', block_label: 'B', status: 'active' },
    { id: UNIT_A4, tenant_id: TENANT_A, code: '103', block_label: null, status: 'active' },
    { id: UNIT_A_INACTIVE, tenant_id: TENANT_A, code: '301 Bloco C', block_label: 'C', status: 'inactive' },
    { id: UNIT_B, tenant_id: TENANT_B, code: '201 Bloco B', block_label: 'B', status: 'active' },
  );
  store.users.push(
    { id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL, password_hash: syndicHash, status: 'active', email_verified_at: null, is_global_admin: true },
    { id: USER_SYNDIC, full_name: 'Carlos Síndico', email: SYNDIC_EMAIL, password_hash: syndicHash, status: 'active', email_verified_at: null, is_global_admin: false },
    { id: USER_ORG_ADMIN, full_name: 'Ana Administradora', email: 'ana@moravoz.local', password_hash: syndicHash, status: 'active', email_verified_at: null, is_global_admin: false },
    { id: USER_RESIDENT, full_name: 'Maria Moradora', email: 'maria@moravoz.local', password_hash: syndicHash, status: 'active', email_verified_at: null, is_global_admin: false },
    { id: USER_DOORMAN, full_name: 'José Porteiro', email: 'jose@moravoz.local', password_hash: syndicHash, status: 'active', email_verified_at: null, is_global_admin: false },
  );
  store.memberships.push(
    { id: 'mem-syndic-a', tenant_id: TENANT_A, user_id: USER_SYNDIC, unit_id: null, role: 'syndic', status: 'active' },
    { id: 'mem-orgadmin-a', tenant_id: TENANT_A, user_id: USER_ORG_ADMIN, unit_id: null, role: 'org_admin', status: 'active' },
    { id: 'mem-res-a', tenant_id: TENANT_A, user_id: USER_RESIDENT, unit_id: UNIT_A, role: 'resident', status: 'active' },
    { id: 'mem-door-a', tenant_id: TENANT_A, user_id: USER_DOORMAN, unit_id: null, role: 'doorman', status: 'active' },
    { id: 'mem-syndic-b', tenant_id: TENANT_B, user_id: USER_SYNDIC, unit_id: null, role: 'syndic', status: 'active' },
  );
}

/**
 * Handlers das consultas de convites (`-- invite:*`), partilhados
 * pelo pool falso (o global dedicado — o único que o serviço usa).
 * A ordem importa: marcadores que são prefixo de outros
 * (`insert-membership` vs `insert-membership-active`) vêm depois.
 */
function handleInviteQuery(store, nextId, nowIso, text, params) {
  if (text.includes('audit:actor-name')) {
    const user = store.users.find((u) => u.id === params[0]);
    return { rows: user ? [{ full_name: user.full_name }] : [], rowCount: user ? 1 : 0 };
  }
  if (text.includes('audit:insert-tenant-audit-log')) {
    const [tenant_id, actor_user_id, actor_name, actor_role, category, action, entity_type, entity_id, entity_name, details] = params;
    (store.audit ??= []).push({
      id: nextId(), tenant_id, actor_user_id, actor_name, actor_role,
      category, action, entity_type, entity_id, entity_name, details,
      created_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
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
    return { rows: [], rowCount: 0 };
  }
  if (text.includes('invite:org-by-id')) {
    const [id] = params;
    const org = store.organizations.find((o) => o.id === id);
    return { rows: org ? [{ ...org }] : [], rowCount: org ? 1 : 0 };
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
    const [email] = params;
    const user = store.users.find((u) => u.email === email);
    return {
      rows: user
        ? [{ id: user.id, full_name: user.full_name, status: user.status, password_hash: user.password_hash, is_global_admin: user.is_global_admin }]
        : [],
      rowCount: user ? 1 : 0,
    };
  }
  if (text.includes('invite:insert-user')) {
    const [full_name, email] = params;
    const stamp = nowIso();
    const user = {
      id: nextId(), full_name, email, password_hash: null,
      status: 'invited', email_verified_at: null, is_global_admin: false,
      created_at: stamp, updated_at: stamp,
    };
    store.users.push(user);
    return { rows: [{ ...user }], rowCount: 1 };
  }
  if (text.includes('invite:insert-residence-unit')) {
    const [tenantId] = params;
    const stamp = nowIso();
    const unit = {
      id: nextId(), tenant_id: tenantId, code: 'UNICA',
      block_label: null, floor_label: null, unit_type: 'house',
      status: 'active', created_at: stamp, updated_at: stamp,
    };
    store.units.push(unit);
    return { rows: [{ id: unit.id }], rowCount: 1 };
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
    return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('invite:update-membership-invited')) {
    const [id] = params;
    const found = store.memberships.find((m) => m.id === id);
    if (found) found.status = 'invited';
    return { rows: [], rowCount: found ? 1 : 0 };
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
    if (store.invitations.some((i) => i.token_hash === token_hash)) {
      const error = new Error('duplicate key value violates unique constraint "uq_user_invitations_token_hash"');
      error.code = '23505';
      throw error;
    }
    if (
      store.invitations.some(
        (i) =>
          i.tenant_id === tenant_id &&
          i.email === email &&
          i.role === role &&
          i.status === 'pending',
      )
    ) {
      const error = new Error('duplicate key value violates unique constraint "uq_user_invitations_pending"');
      error.code = '23505';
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
  if (text.includes('invite:list-units')) {
    const [tenantId] = params;
    const rows = store.units
      .filter((u) => u.tenant_id === tenantId && u.status === 'active')
      .sort((a, b) => {
        const blockA = a.block_label ?? null;
        const blockB = b.block_label ?? null;
        if (blockA === null && blockB !== null) return 1;
        if (blockA !== null && blockB === null) return -1;
        if (blockA !== null && blockB !== null && blockA !== blockB) {
          return blockA < blockB ? -1 : 1;
        }
        if (a.code !== b.code) return a.code < b.code ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      })
      .map((u) => ({
        id: u.id, code: u.code, block_label: u.block_label ?? null,
      }));
    return { rows, rowCount: rows.length };
  }
  if (text.includes('invite:list')) {
    const [tenantId] = params;
    const rows = store.invitations
      .filter((i) => i.tenant_id === tenantId)
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .map((i) => {
        const org = store.organizations.find((o) => o.id === i.tenant_id);
        const unit = store.units.find((u) => u.id === i.unit_id);
        return {
          ...i,
          organization_name: org ? org.name : '',
          unit_code: unit ? unit.code : null,
        };
      });
    return { rows, rowCount: rows.length };
  }
  if (text.includes('invite:invitation-by-id')) {
    const [tenantId, id] = params;
    const found = store.invitations.find((i) => i.tenant_id === tenantId && i.id === id);
    if (!found) return { rows: [], rowCount: 0 };
    const unit = found.unit_id ? store.units.find((u) => u.id === found.unit_id) : null;
    const org = store.organizations.find((o) => o.id === tenantId);
    return {
      rows: [{
        id: found.id, status: found.status, full_name: found.full_name,
        email: found.email, role: found.role,
        unit_code: unit ? unit.code : null,
        organization_name: org ? org.name : '',
      }],
      rowCount: 1,
    };
  }
  if (text.includes('invite:revoke-invitation')) {
    const [tenantId, id] = params;
    const found = store.invitations.find((i) => i.tenant_id === tenantId && i.id === id);
    if (found && found.status === 'pending') {
      found.status = 'revoked';
      return { rows: [{ id: found.id }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  if (text.includes('invite:resend-load')) {
    const [tenantId, id] = params;
    const found = store.invitations.find((i) => i.tenant_id === tenantId && i.id === id);
    if (!found) return { rows: [], rowCount: 0 };
    const unit = found.unit_id ? store.units.find((u) => u.id === found.unit_id) : null;
    const org = store.organizations.find((o) => o.id === tenantId);
    return {
      rows: [{
        ...found,
        organization_name: org ? org.name : '',
        unit_code: unit ? unit.code : null,
      }],
      rowCount: 1,
    };
  }
  if (text.includes('invite:resend-invitation')) {
    const [tenantId, id, token_hash, valid_until, invited_by] = params;
    const found = store.invitations.find((i) => i.tenant_id === tenantId && i.id === id);
    if (!found || !['pending', 'expired'].includes(found.status)) {
      return { rows: [], rowCount: 0 };
    }
    // Índice único de pendentes (tenant, email, role).
    if (
      store.invitations.some(
        (i) =>
          i.id !== id &&
          i.tenant_id === tenantId &&
          i.email === found.email &&
          i.role === found.role &&
          i.status === 'pending',
      )
    ) {
      const error = new Error('duplicate key value violates unique constraint "uq_user_invitations_pending"');
      error.code = '23505';
      throw error;
    }
    found.token_hash = token_hash;
    found.valid_until = valid_until;
    found.status = 'pending';
    found.invited_by = invited_by;
    return { rows: [{ ...found }], rowCount: 1 };
  }
  if (text.includes('invite:insert-owner-audit-log')) {
    const [actor_user_id, actor_name, entity_id, entity_name, details] = params;
    (store.audit ??= []).push({
      id: nextId(), tenant_id: null, actor_user_id, actor_name,
      actor_role: 'global_admin', category: 'add',
      action: 'member_invited', entity_type: 'invitation',
      entity_id, entity_name, details, created_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('invite:lookup-by-hash')) {
    const [tokenHash] = params;
    const found = store.invitations.find((i) => i.token_hash === tokenHash);
    return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('invite:mark-expired')) {
    const [id] = params;
    const found = store.invitations.find((i) => i.id === id);
    if (found && found.status === 'pending') found.status = 'expired';
    return { rows: [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('invite:set-password')) {
    const [userId, passwordHash] = params;
    const user = store.users.find((u) => u.id === userId);
    if (!user) return { rows: [], rowCount: 0 };
    user.password_hash = passwordHash;
    if (user.status === 'invited') user.status = 'active';
    if (!user.email_verified_at) user.email_verified_at = nowIso();
    return { rows: [{ status: user.status }], rowCount: 1 };
  }
  if (text.includes('invite:activate-membership')) {
    const [tenantId, userId, role, unitId] = params;
    const found = store.memberships.find(
      (m) =>
        m.tenant_id === tenantId &&
        m.user_id === userId &&
        m.role === role &&
        m.unit_id === unitId &&
        ['invited', 'revoked', 'suspended'].includes(m.status),
    );
    if (found) found.status = 'active';
    return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('invite:mark-accepted')) {
    const [id] = params;
    const found = store.invitations.find((i) => i.id === id);
    if (!found || found.status !== 'pending') {
      return { rows: [], rowCount: 0 };
    }
    found.status = 'accepted';
    found.accepted_at = nowIso();
    return { rows: [{ id: found.id }], rowCount: 1 };
  }
  if (text.includes('invite:revoke-refresh-tokens')) {
    const [userId] = params;
    let count = 0;
    for (const token of store.refreshTokens) {
      if (token.user_id === userId && !token.revoked_at) {
        token.revoked_at = nowIso();
        count += 1;
      }
    }
    return { rows: [], rowCount: count };
  }
  if (text.includes('invite:revoke-prior-reset-tokens')) {
    const [userId] = params;
    for (const token of store.resetTokens) {
      if (token.user_id === userId && token.status === 'pending') {
        token.status = 'revoked';
      }
    }
    return { rows: [], rowCount: 0 };
  }
  if (text.includes('invite:insert-reset-token')) {
    const [user_id, token_hash, valid_until] = params;
    if (store.resetTokens.some((t) => t.token_hash === token_hash)) {
      const error = new Error('duplicate key value violates unique constraint "uq_password_reset_tokens_token_hash"');
      error.code = '23505';
      throw error;
    }
    const stamp = nowIso();
    store.resetTokens.push({
      id: nextId(), user_id, token_hash, valid_until, status: 'pending',
      created_at: stamp, updated_at: stamp, used_at: null,
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('invite:lookup-reset-by-hash')) {
    const [tokenHash] = params;
    const found = store.resetTokens.find((t) => t.token_hash === tokenHash);
    if (!found) return { rows: [], rowCount: 0 };
    const user = store.users.find((u) => u.id === found.user_id);
    return {
      rows: [{ ...found, user_status: user ? user.status : 'archived' }],
      rowCount: 1,
    };
  }
  if (text.includes('invite:mark-reset-expired')) {
    const [id] = params;
    const found = store.resetTokens.find((t) => t.id === id);
    if (found && found.status === 'pending') found.status = 'expired';
    return { rows: [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('invite:mark-reset-used')) {
    const [id] = params;
    const found = store.resetTokens.find((t) => t.id === id);
    if (!found || found.status !== 'pending') {
      return { rows: [], rowCount: 0 };
    }
    found.status = 'used';
    found.used_at = nowIso();
    return { rows: [{ id: found.id }], rowCount: 1 };
  }
  if (text.includes('invite:inviter-membership')) {
    const [tenantId, userId] = params;
    const found = store.memberships.find(
      (m) =>
        m.tenant_id === tenantId &&
        m.user_id === userId &&
        (m.role === 'org_admin' || m.role === 'syndic') &&
        m.status === 'active',
    );
    if (!found) return { rows: [], rowCount: 0 };
    const org = store.organizations.find((o) => o.id === tenantId);
    const user = store.users.find((u) => u.id === userId);
    if (!org || org.status !== 'active' || !user || user.status !== 'active') {
      return { rows: [], rowCount: 0 };
    }
    return {
      rows: [{ role: found.role, full_name: user.full_name }],
      rowCount: 1,
    };
  }
  if (text.includes('invite:user-full-name')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    return {
      rows: user ? [{ full_name: user.full_name }] : [],
      rowCount: user ? 1 : 0,
    };
  }
  if (text.includes('invite:user-by-id')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    return {
      rows: user
        ? [{ id: user.id, status: user.status, password_hash: user.password_hash }]
        : [],
      rowCount: user ? 1 : 0,
    };
  }
  if (text.includes('invite:verify-email')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    if (user && !user.email_verified_at) user.email_verified_at = nowIso();
    return { rows: [], rowCount: user ? 1 : 0 };
  }
  if (text.includes('invite:org-name-by-id')) {
    const [id] = params;
    const org = store.organizations.find((o) => o.id === id);
    return {
      rows: org ? [{ name: org.name }] : [],
      rowCount: org ? 1 : 0,
    };
  }
  return null;
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`
 * (o único que o `InvitationService` usa: convites, aceitação e
 * recuperação correm todos em `withInvitationOperation` ou
 * `withOwnerValidatedSession`).
 */
function createFakeGlobalAdminPool(store) {
  let idCounter = 0;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  let seq = 0;
  const nowIso = () => {
    seq += 1;
    return new Date(Date.now() + seq).toISOString();
  };

  function makeClient() {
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
        if (state.scope !== 'global_admin') {
          return { rows: [], rowCount: 0 };
        }

        const handled = handleInviteQuery(store, nextId, nowIso, text, params);
        if (handled) {
          return handled;
        }

        // Validação da conta do dono (withOwnerValidatedSession).
        // (A consulta de credencial do login também seleciona
        // `is_global_admin`, mas usa `WHERE email = $1` — só entra
        // aqui o `WHERE id = $1`.)
        if (
          text.includes('is_global_admin') &&
          text.includes('FROM moravoz_core.users') &&
          text.includes('WHERE id = $1') &&
          !text.includes('password_hash')
        ) {
          const [userId] = params;
          const user = store.users.find((u) => u.id === userId);
          return {
            rows: user
              ? [{ is_global_admin: user.is_global_admin, status: user.status }]
              : [],
            rowCount: user ? 1 : 0,
          };
        }
        // Login: consulta de credencial por email.
        if (text.includes('password_hash') && text.includes('WHERE email = $1')) {
          const [email] = params;
          const user = store.users.find((u) => u.email === email);
          return {
            rows: user ? [{ ...user }] : [],
            rowCount: user ? 1 : 0,
          };
        }
        // Login: vínculos ativos do utilizador.
        if (text.includes('ORDER BY m.created_at ASC')) {
          const [userId] = params;
          const rows = store.memberships
            .filter((m) => m.user_id === userId && m.status === 'active')
            .filter((m) => {
              const org = store.organizations.find((o) => o.id === m.tenant_id);
              return org && org.status === 'active';
            })
            .map((m) => ({
              tenant_id: m.tenant_id, role: m.role, unit_id: m.unit_id,
            }));
          return { rows, rowCount: rows.length };
        }
        // Login: last_login_at.
        if (text.includes('last_login_at = now()')) {
          const [userId] = params;
          const user = store.users.find((u) => u.id === userId);
          if (user) user.last_login_at = nowIso();
          return { rows: [], rowCount: user ? 1 : 0 };
        }
        // Login / refresh: registo de refresh token.
        if (text.includes('INSERT INTO moravoz_core.refresh_tokens')) {
          const [tenant_id, user_id, token_hash, family_id] = params;
          store.refreshTokens.push({
            id: nextId(), tenant_id, user_id, token_hash, family_id,
            revoked_at: null, replaced_by_token_hash: null,
            created_at: nowIso(), updated_at: nowIso(), last_used_at: null,
          });
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`SQL inesperado (pool global): ${text}`);
      },
      release() {},
    };
  }

  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      return makeClient();
    },
    nextId,
    nowIso,
  };
}

function createFakeAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('pool comum (moravoz_app) não é usado pelos convites');
    },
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

async function makeStack(options = {}) {
  delete process.env.WEB_APP_URL;
  delete process.env.EMAIL_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_PROVIDER;
  const store = emptyStore();
  await seedWorld(store);
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const appPool = createFakeAppPool();
  const globalAdminPool = createFakeGlobalAdminPool(store);
  const dbAccess = new DatabaseAccessService(
    appPool,
    tenantContext,
    logger,
    globalAdminPool,
  );
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const emailService = options.emailService ?? makeFakeEmailService();
  const rateLimiter =
    options.rateLimiter ?? new PublicAuthRateLimiter();
  const invitationService = new InvitationService(
    dbAccess,
    authSessionService,
    tokenService,
    emailService,
    rateLimiter,
  );
  const invitationController = new InvitationController(invitationService);
  const loginRateLimiter = LoginRateLimiter.withLimits(5, 15 * 60 * 1000, 0);
  const refreshTokenService = new RefreshTokenService(
    dbAccess,
    tokenService,
    loginRateLimiter,
    configService,
    logger,
  );
  const authLoginService = new AuthLoginService(
    dbAccess,
    tokenService,
    loginRateLimiter,
    configService,
    logger,
    refreshTokenService,
  );
  return {
    store,
    tokenService,
    invitationService,
    invitationController,
    authLoginService,
    emailService,
  };
}

function ownerToken(tokenService) {
  return tokenService.signAuthToken({
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
  });
}

function tenantToken(tokenService, userId, tenantId, role, unitId) {
  return tokenService.signAuthToken({
    userId,
    tenantId,
    role,
    unitId: unitId ?? null,
  });
}

function tokenFromUrl(url) {
  return new URL(url).searchParams.get('token');
}

async function inviteResident(stack, email = 'novo@moravoz.local') {
  return stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email, fullName: 'Novo Morador', role: 'resident', unitId: UNIT_A },
  );
}

test('dono cria convite de morador: utilizador invited + vínculo invited + URL única + emailSent', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  assert.equal(created.email, 'novo@moravoz.local');
  assert.equal(created.role, 'resident');
  assert.equal(created.unitId, UNIT_A);
  assert.equal(created.status, 'pending');
  assert.equal(created.organizationName, 'Condomínio Teste');
  assert.equal(created.emailSent, true);
  assert.ok(created.invitationUrl.startsWith('https://moravoz-web.onrender.com/primeiro-acesso?token='));
  const token = tokenFromUrl(created.invitationUrl);
  assert.ok(token && token.length > 20);

  // O token em claro nunca fica guardado: só o hash SHA-256.
  const stored = stack.store.invitations[0];
  assert.equal(stored.token_hash, hashInvitationToken(token));
  assert.notEqual(stored.token_hash, token);
  assert.equal(stored.token_hash.length, 64);

  const user = stack.store.users.find((u) => u.email === 'novo@moravoz.local');
  assert.ok(user);
  assert.equal(user.status, 'invited');
  assert.equal(user.password_hash, null);
  const membership = stack.store.memberships.find(
    (m) => m.user_id === user.id && m.role === 'resident',
  );
  assert.ok(membership);
  assert.equal(membership.status, 'invited');
  assert.equal(membership.unit_id, UNIT_A);

  // O email de convite foi "enviado" com o nome do condomínio e a URL.
  assert.equal(stack.emailService.sent.length, 1);
  assert.equal(stack.emailService.sent[0].kind, 'invitation');
  assert.equal(stack.emailService.sent[0].organizationName, 'Condomínio Teste');
  assert.equal(stack.emailService.sent[0].invitationUrl, created.invitationUrl);
});

test('dono convida síndico e técnico sem unidade; porteiro não é convidável', async () => {
  const stack = await makeStack();
  const syndic = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email: 'sindico2@moravoz.local', fullName: 'Síndico Dois', role: 'syndic' },
  );
  assert.equal(syndic.role, 'syndic');
  assert.equal(syndic.unitId, null);

  // Passo 4: o técnico passou a ser convidável — mas só pelo dono
  // (a página de técnicos usa este caminho para o primeiro imóvel).
  const technician = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email: 'tec@moravoz.local', fullName: 'Técnico', role: 'technician' },
  );
  assert.equal(technician.role, 'technician');
  assert.equal(technician.unitId, null);

  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForOwner(
        ownerToken(stack.tokenService),
        TENANT_A,
        { email: 'porteiro2@moravoz.local', fullName: 'Porteiro Dois', role: 'doorman' },
      ),
    ForbiddenException,
  );
});

test('morador sem unidade no convite é 400; convite duplicado pendente é 409', async () => {
  const stack = await makeStack();
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForOwner(
        ownerToken(stack.tokenService),
        TENANT_A,
        { email: 'semunidade@moravoz.local', fullName: 'Sem Unidade', role: 'resident' },
      ),
    BadRequestException,
  );

  await inviteResident(stack);
  await assert.rejects(() => inviteResident(stack), ConflictException);
});

test('residência sem unidade: convite de morador cria a unidade única (UNICA)', async () => {
  const stack = await makeStack();
  stack.store.organizations.push({
    id: TENANT_R, name: 'Residência Teste', organization_type: 'residence', status: 'active',
  });
  assert.equal(stack.store.units.filter((u) => u.tenant_id === TENANT_R).length, 0);

  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_R,
    { email: 'morador@residencia.local', fullName: 'Morador Residência', role: 'resident' },
  );
  assert.equal(created.status, 'pending');
  const autoUnit = stack.store.units.find((u) => u.tenant_id === TENANT_R);
  assert.ok(autoUnit);
  assert.equal(autoUnit.code, 'UNICA');
  assert.equal(autoUnit.unit_type, 'house');
  assert.equal(created.unitId, autoUnit.id);
  const membership = stack.store.memberships.find(
    (m) => m.tenant_id === TENANT_R && m.role === 'resident',
  );
  assert.ok(membership);
  assert.equal(membership.unit_id, autoUnit.id);
});

test('convidar quem já é membro ativo do condomínio é 409', async () => {
  const stack = await makeStack();
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForOwner(
        ownerToken(stack.tokenService),
        TENANT_A,
        { email: SYNDIC_EMAIL, fullName: 'Carlos Síndico', role: 'syndic' },
      ),
    ConflictException,
  );
});

test('síndico convida morador do próprio condomínio; morador não convida; síndico não cria síndico', async () => {
  const stack = await makeStack();
  const syndicToken = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_A, 'syndic', null);
  const created = await stack.invitationService.createInvitationForTenant(
    syndicToken,
    { email: 'vizinho@moravoz.local', fullName: 'Vizinho Novo', role: 'resident', unitId: UNIT_A },
  );
  assert.equal(created.organizationId, TENANT_A);
  assert.equal(created.emailSent, true);
  // Auditoria de tenant (0021): convite do síndico fica registado.
  const inviteAudit = (stack.store.audit ?? []).filter(
    (a) => a.action === 'member_invited',
  );
  assert.equal(inviteAudit.length, 1);
  assert.equal(inviteAudit[0].tenant_id, TENANT_A);
  assert.equal(inviteAudit[0].actor_role, 'syndic');
  assert.equal(inviteAudit[0].entity_name, 'Vizinho Novo');

  const residentToken = tenantToken(stack.tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(
        residentToken,
        { email: 'outro@moravoz.local', fullName: 'Outro', role: 'resident', unitId: UNIT_A },
      ),
    ForbiddenException,
  );

  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(
        syndicToken,
        { email: 'sindico3@moravoz.local', fullName: 'Síndico Três', role: 'syndic' },
      ),
    ForbiddenException,
  );

  // O token do dono não serve para convidar como tenant.
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForTenant(
        ownerToken(stack.tokenService),
        { email: 'dono2@moravoz.local', fullName: 'Dono Dois', role: 'resident', unitId: UNIT_A },
      ),
    (error) => error.name === 'InvalidAuthTokenError',
  );
});

test('aceitar o convite ativa a conta e o vínculo; o login a seguir funciona', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const token = tokenFromUrl(created.invitationUrl);

  // Antes de aceitar, o login falha (conta invited, sem senha).
  await assert.rejects(
    () =>
      stack.authLoginService.login(
        { email: 'novo@moravoz.local', password: NEW_PASSWORD, tenantId: TENANT_A },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );

  const accepted = await stack.invitationService.acceptInvite(
    { token, password: NEW_PASSWORD },
    '127.0.0.1',
  );
  assert.deepEqual(accepted, { accepted: true, email: 'novo@moravoz.local', existingAccount: false });

  const user = stack.store.users.find((u) => u.email === 'novo@moravoz.local');
  assert.equal(user.status, 'active');
  assert.ok(user.password_hash.startsWith('scrypt$v=1$'));
  assert.ok(user.email_verified_at);
  const invitation = stack.store.invitations[0];
  assert.equal(invitation.status, 'accepted');
  assert.ok(invitation.accepted_at);

  const login = await stack.authLoginService.login(
    { email: 'novo@moravoz.local', password: NEW_PASSWORD, tenantId: TENANT_A },
    '127.0.0.1',
  );
  assert.ok('token' in login);
  assert.equal(login.role, 'resident');
  assert.equal(login.tenantId, TENANT_A);
  assert.equal(login.unitId, UNIT_A);
  assert.ok(login.refreshToken);
});

test('aceitar convite de email com conta ativa só vincula: senha e sessões intactas', async () => {
  const stack = await makeStack();
  const maria = stack.store.users.find((u) => u.email === 'maria@moravoz.local');
  const passwordBefore = maria.password_hash;

  // Sessão existente: login como moradora no condomínio A.
  const loginA = await stack.authLoginService.login(
    { email: 'maria@moravoz.local', password: SYNDIC_PASSWORD, tenantId: TENANT_A },
    '127.0.0.1',
  );
  assert.ok(loginA.refreshToken);
  assert.equal(stack.store.refreshTokens.length, 1);

  // Convite para o condomínio B (mesmo email, outra unidade).
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    { email: 'maria@moravoz.local', fullName: 'Maria Moradora', role: 'resident', unitId: UNIT_B },
  );
  assert.equal(created.emailSent, true);
  // O email usa o texto de conta existente.
  assert.equal(stack.emailService.sent[0].existingAccount, true);

  const token = tokenFromUrl(created.invitationUrl);
  const lookup = await stack.invitationService.lookupInvite({ token }, '127.0.0.1');
  assert.equal(lookup.hasAccount, true);
  assert.equal(lookup.organizationName, 'Residencial Parque Verde');
  assert.equal(lookup.role, 'resident');
  assert.equal(lookup.unitCode, '201 Bloco B');
  assert.equal(lookup.email, 'maria@moravoz.local');

  // Aceitar SEM senha: só vincula.
  const accepted = await stack.invitationService.acceptInvite({ token }, '127.0.0.1');
  assert.deepEqual(accepted, { accepted: true, email: 'maria@moravoz.local', existingAccount: true });

  // A senha NÃO mudou e a sessão anterior NÃO foi revogada.
  assert.equal(maria.password_hash, passwordBefore);
  assert.equal(stack.store.refreshTokens[0].revoked_at, null);

  // O vínculo novo está ativo e a senha antiga continua a entrar.
  const membershipB = stack.store.memberships.find(
    (m) => m.tenant_id === TENANT_B && m.user_id === USER_RESIDENT && m.role === 'resident',
  );
  assert.ok(membershipB);
  assert.equal(membershipB.status, 'active');
  const loginB = await stack.authLoginService.login(
    { email: 'maria@moravoz.local', password: SYNDIC_PASSWORD, tenantId: TENANT_B },
    '127.0.0.1',
  );
  assert.equal(loginB.role, 'resident');
  assert.equal(loginB.tenantId, TENANT_B);
});

test('aceitar convite de conta nova sem senha é 400; o convite continua pendente', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const token = tokenFromUrl(created.invitationUrl);

  await assert.rejects(
    () => stack.invitationService.acceptInvite({ token }, '127.0.0.1'),
    BadRequestException,
  );
  assert.equal(stack.store.invitations[0].status, 'pending');

  // lookup de conta nova: hasAccount false.
  const lookup = await stack.invitationService.lookupInvite({ token }, '127.0.0.1');
  assert.equal(lookup.hasAccount, false);
  assert.equal(lookup.organizationName, 'Condomínio Teste');
  assert.equal(lookup.unitCode, '101 Bloco A');
});

test('conta suspensa entre o convite e a aceitação responde 401 e nada muda', async () => {
  const stack = await makeStack();
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    { email: 'maria@moravoz.local', fullName: 'Maria Moradora', role: 'resident', unitId: UNIT_B },
  );
  const token = tokenFromUrl(created.invitationUrl);
  const maria = stack.store.users.find((u) => u.email === 'maria@moravoz.local');
  const passwordBefore = maria.password_hash;
  maria.status = 'suspended';

  await assert.rejects(
    () => stack.invitationService.acceptInvite({ token }, '127.0.0.1'),
    UnauthorizedException,
  );
  // Nada mudou: senha intacta, vínculo continua invited, convite pendente.
  assert.equal(maria.password_hash, passwordBefore);
  const membership = stack.store.memberships.find(
    (m) => m.tenant_id === TENANT_B && m.user_id === USER_RESIDENT,
  );
  assert.equal(membership.status, 'invited');
  assert.equal(stack.store.invitations[0].status, 'pending');

  // A consulta não revela o motivo: devolve hasAccount false (o
  // aceite é que falha com o 401 genérico).
  const lookup = await stack.invitationService.lookupInvite({ token }, '127.0.0.1');
  assert.equal(lookup.hasAccount, false);
});

test('invite-lookup: token inexistente ou já aceite responde 401 genérico', async () => {
  const stack = await makeStack();
  await assert.rejects(
    () => stack.invitationService.lookupInvite({ token: 'token-que-nao-existe' }, '127.0.0.1'),
    UnauthorizedException,
  );
  const created = await inviteResident(stack);
  const token = tokenFromUrl(created.invitationUrl);
  const lookup = await stack.invitationService.lookupInvite({ token }, '127.0.0.1');
  assert.equal(lookup.hasAccount, false);
  // Depois de aceite, a consulta já não funciona.
  await stack.invitationService.acceptInvite({ token, password: NEW_PASSWORD }, '127.0.0.1');
  await assert.rejects(
    () => stack.invitationService.lookupInvite({ token }, '127.0.0.1'),
    UnauthorizedException,
  );
});

test('convidar o email do dono como morador e aceitar não muda a senha do dono', async () => {
  const stack = await makeStack();
  const owner = stack.store.users.find((u) => u.email === OWNER_EMAIL);
  const passwordBefore = owner.password_hash;
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    { email: OWNER_EMAIL, fullName: 'Dono Teste', role: 'resident', unitId: UNIT_B },
  );
  assert.equal(stack.emailService.sent[0].existingAccount, true);
  const token = tokenFromUrl(created.invitationUrl);
  const accepted = await stack.invitationService.acceptInvite({ token }, '127.0.0.1');
  assert.deepEqual(accepted, { accepted: true, email: OWNER_EMAIL, existingAccount: true });
  assert.equal(owner.password_hash, passwordBefore);
  const membership = stack.store.memberships.find(
    (m) => m.tenant_id === TENANT_B && m.user_id === OWNER_ID && m.role === 'resident',
  );
  assert.ok(membership);
  assert.equal(membership.status, 'active');
});

test('email de convite: conta existente diz que a senha continua a mesma; conta nova pede para criar a senha', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  process.env.EMAIL_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'MoraVoz <noreply@moravoz.com.br>';
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true };
  };
  try {
    const emailService = new EmailService();
    // Destinatários em domínio real: `.local` é silenciado pela
    // guarda de cota (email-guard.test.mjs) e nunca chega ao fetch.
    await emailService.sendInvitation({
      toEmail: 'maria@exemplo.com',
      toFullName: 'Maria Moradora',
      organizationName: 'Condomínio Teste',
      invitedByName: 'Dono Teste',
      role: 'resident',
      invitationUrl: 'https://moravoz-web.onrender.com/primeiro-acesso?token=abc',
      validDays: 7,
      existingAccount: true,
    });
    await emailService.sendInvitation({
      toEmail: 'novo@exemplo.com',
      toFullName: 'Novo Morador',
      organizationName: 'Condomínio Teste',
      invitedByName: 'Dono Teste',
      role: 'resident',
      invitationUrl: 'https://moravoz-web.onrender.com/primeiro-acesso?token=def',
      validDays: 7,
      existingAccount: false,
    });
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM;
  }
  assert.equal(calls.length, 2);
  assert.match(calls[0].text, /a sua senha continua a mesma/);
  assert.match(calls[0].html, /a sua senha continua a mesma/);
  assert.doesNotMatch(calls[0].text, /Para criar a sua senha/);
  assert.match(calls[1].text, /Para criar a sua senha/);
  assert.doesNotMatch(calls[1].text, /a sua senha continua a mesma/);
});

test('aceitar duas vezes, com token errado ou revogado responde 401 genérico', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const token = tokenFromUrl(created.invitationUrl);

  await assert.rejects(
    () => stack.invitationService.acceptInvite({ token: 'token-que-nao-existe', password: NEW_PASSWORD }, '127.0.0.1'),
    UnauthorizedException,
  );

  await stack.invitationService.acceptInvite({ token, password: NEW_PASSWORD }, '127.0.0.1');
  await assert.rejects(
    () => stack.invitationService.acceptInvite({ token, password: NEW_PASSWORD }, '127.0.0.1'),
    UnauthorizedException,
  );

  const created2 = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email: 'revogado@moravoz.local', fullName: 'Revogado', role: 'resident', unitId: UNIT_A },
  );
  const revoked = await stack.invitationService.revokeInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    created2.id,
  );
  assert.deepEqual(revoked, { revoked: true });
  // Revogar outra vez continua 200 (idempotente).
  const revokedAgain = await stack.invitationService.revokeInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    created2.id,
  );
  assert.deepEqual(revokedAgain, { revoked: true });
  await assert.rejects(
    () =>
      stack.invitationService.acceptInvite(
        { token: tokenFromUrl(created2.invitationUrl), password: NEW_PASSWORD },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );
});

test('convite expirado responde 401 e fica marcado como expirado', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const stored = stack.store.invitations[0];
  stored.valid_until = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(
    () =>
      stack.invitationService.acceptInvite(
        { token: tokenFromUrl(created.invitationUrl), password: NEW_PASSWORD },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );
  assert.equal(stored.status, 'expired');
});

test('isolamento por tenant: síndico de outro condomínio não vê nem revoga o convite', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);

  // O síndico do condomínio B lista e não vê nada.
  const syndicBToken = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_B, 'syndic', null);
  const listedB = await stack.invitationService.listInvitationsForTenant(syndicBToken);
  assert.equal(listedB.length, 0);

  await assert.rejects(
    () => stack.invitationService.revokeInvitationForTenant(syndicBToken, created.id),
    (error) => error.name === 'NotFoundException',
  );

  // O convite continua pendente no condomínio A.
  const listedA = await stack.invitationService.listInvitationsForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
  );
  assert.equal(listedA.length, 1);
  assert.equal(listedA[0].status, 'pending');
  // A listagem nunca devolve a URL nem o token.
  assert.ok(!('invitationUrl' in listedA[0]));
});

test('dono lista as unidades ativas da organização, ordenadas por bloco e código', async () => {
  const stack = await makeStack();
  const units = await stack.invitationService.listUnitsForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
  );
  // Bloco A, depois B, sem bloco por último; dentro do bloco, por código.
  assert.deepEqual(
    units.map((u) => u.id),
    [UNIT_A, UNIT_A2, UNIT_A3, UNIT_A4],
  );
  assert.deepEqual(units[0], { id: UNIT_A, code: '101 Bloco A', block: 'A' });
  assert.deepEqual(units[2], { id: UNIT_A3, code: '201 Bloco B', block: 'B' });
  // Sem bloco → block null; unidade inativa não aparece.
  assert.deepEqual(units[3], { id: UNIT_A4, code: '103', block: null });
  assert.ok(!units.some((u) => u.id === UNIT_A_INACTIVE));
  // Só id, code e block — nada de floor_label, unit_type ou status.
  assert.deepEqual(Object.keys(units[0]).sort(), ['block', 'code', 'id']);
});

test('dono: organização inexistente ou inativa é 404', async () => {
  const stack = await makeStack();
  await assert.rejects(
    () =>
      stack.invitationService.listUnitsForOwner(
        ownerToken(stack.tokenService),
        '33333333-3333-4333-8333-333333333333',
      ),
    (error) => error.name === 'NotFoundException',
  );
  const orgA = stack.store.organizations.find((o) => o.id === TENANT_A);
  orgA.status = 'archived';
  await assert.rejects(
    () =>
      stack.invitationService.listUnitsForOwner(
        ownerToken(stack.tokenService),
        TENANT_A,
      ),
    (error) => error.name === 'NotFoundException',
  );
});

test('síndico e org_admin listam só as unidades do próprio condomínio; morador e porteiro são 403', async () => {
  const stack = await makeStack();
  const syndicA = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_A, 'syndic', null);
  const unitsA = await stack.invitationService.listUnitsForTenant(syndicA);
  assert.deepEqual(
    unitsA.map((u) => u.id),
    [UNIT_A, UNIT_A2, UNIT_A3, UNIT_A4],
  );

  // O síndico do condomínio B só vê as unidades de B.
  const syndicB = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_B, 'syndic', null);
  const unitsB = await stack.invitationService.listUnitsForTenant(syndicB);
  assert.deepEqual(unitsB, [{ id: UNIT_B, code: '201 Bloco B', block: 'B' }]);

  // Org_admin também pode listar.
  const orgAdminA = tenantToken(stack.tokenService, USER_ORG_ADMIN, TENANT_A, 'org_admin', null);
  assert.equal((await stack.invitationService.listUnitsForTenant(orgAdminA)).length, 4);

  // Morador e porteiro não listam unidades.
  const residentA = tenantToken(stack.tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  await assert.rejects(
    () => stack.invitationService.listUnitsForTenant(residentA),
    ForbiddenException,
  );
  const doormanA = tenantToken(stack.tokenService, USER_DOORMAN, TENANT_A, 'doorman', null);
  await assert.rejects(
    () => stack.invitationService.listUnitsForTenant(doormanA),
    ForbiddenException,
  );

  // O token do dono não serve numa rota de tenant.
  await assert.rejects(
    () => stack.invitationService.listUnitsForTenant(ownerToken(stack.tokenService)),
    (error) => error.name === 'InvalidAuthTokenError',
  );
});

test('forgot-password responde sempre 200; só cria token para utilizador ativo', async () => {
  const stack = await makeStack();
  const existing = await stack.invitationController.forgotPassword(
    { ip: '127.0.0.1', headers: {} },
    { email: SYNDIC_EMAIL },
  );
  assert.deepEqual(existing, { requested: true });
  assert.equal(stack.store.resetTokens.length, 1);
  assert.equal(stack.store.resetTokens[0].status, 'pending');
  assert.equal(stack.store.resetTokens[0].token_hash.length, 64);
  assert.equal(stack.emailService.sent.filter((s) => s.kind === 'password-reset').length, 1);

  // Segundo pedido revoga o token anterior (só um pendente).
  await stack.invitationService.forgotPassword({ email: SYNDIC_EMAIL }, '127.0.0.1');
  assert.equal(stack.store.resetTokens.length, 2);
  assert.equal(stack.store.resetTokens.filter((t) => t.status === 'pending').length, 1);
  assert.equal(stack.store.resetTokens[0].status, 'revoked');

  // Email inexistente: a mesma resposta, sem token nem email.
  const sentBefore = stack.emailService.sent.length;
  const unknown = await stack.invitationService.forgotPassword(
    { email: 'ninguem@moravoz.local' },
    '127.0.0.2',
  );
  assert.deepEqual(unknown, { requested: true });
  assert.equal(stack.store.resetTokens.length, 2);
  assert.equal(stack.emailService.sent.length, sentBefore);
});

test('reset define a nova senha, revoga as sessões e não aceita reutilização', async () => {
  const stack = await makeStack();
  // Sessão ativa do síndico (refresh token guardado).
  const login = await stack.authLoginService.login(
    { email: SYNDIC_EMAIL, password: SYNDIC_PASSWORD, tenantId: TENANT_A },
    '127.0.0.1',
  );
  assert.ok('refreshToken' in login);
  assert.equal(stack.store.refreshTokens.length, 1);
  assert.equal(stack.store.refreshTokens[0].revoked_at, null);

  await stack.invitationService.forgotPassword({ email: SYNDIC_EMAIL }, '127.0.0.1');
  const resetRow = stack.store.resetTokens.find((t) => t.status === 'pending');
  // O token em claro não está na base; recria-se a partir do email
  // enviado (o único sítio onde ele existe, como no fluxo real).
  const sentEmail = stack.emailService.sent.find((s) => s.kind === 'password-reset');
  const resetToken = new URL(sentEmail.resetUrl).searchParams.get('token');
  assert.equal(hashInvitationToken(resetToken), resetRow.token_hash);
  // O link do email aponta para a página do web (`/recuperar-senha`).
  assert.ok(sentEmail.resetUrl.startsWith('https://moravoz-web.onrender.com/recuperar-senha?token='));

  const reset = await stack.invitationService.resetPassword(
    { token: resetToken, password: NEW_PASSWORD },
    '127.0.0.1',
  );
  assert.deepEqual(reset, { reset: true });
  assert.equal(resetRow.status, 'used');
  assert.ok(resetRow.used_at);
  // Todas as sessões de refresh do utilizador foram revogadas.
  assert.ok(stack.store.refreshTokens.every((t) => t.revoked_at !== null));

  // A senha antiga já não entra; a nova entra.
  await assert.rejects(
    () =>
      stack.authLoginService.login(
        { email: SYNDIC_EMAIL, password: SYNDIC_PASSWORD, tenantId: TENANT_A },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );
  const loginNew = await stack.authLoginService.login(
    { email: SYNDIC_EMAIL, password: NEW_PASSWORD, tenantId: TENANT_A },
    '127.0.0.1',
  );
  assert.ok('token' in loginNew);

  // Reutilizar o token responde 401.
  await assert.rejects(
    () =>
      stack.invitationService.resetPassword(
        { token: resetToken, password: 'Outra-Senha-123!' },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );
});

test('reset com token expirado responde 401 e marca o token como expirado', async () => {
  const stack = await makeStack();
  await stack.invitationService.forgotPassword({ email: SYNDIC_EMAIL }, '127.0.0.1');
  const sentEmail = stack.emailService.sent.find((s) => s.kind === 'password-reset');
  const resetToken = new URL(sentEmail.resetUrl).searchParams.get('token');
  const row = stack.store.resetTokens[0];
  row.valid_until = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(
    () =>
      stack.invitationService.resetPassword(
        { token: resetToken, password: NEW_PASSWORD },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );
  assert.equal(row.status, 'expired');
});

test('endpoints públicos têm rate-limit 5/15 min por IP', async () => {
  const stack = await makeStack({
    rateLimiter: PublicAuthRateLimiter.withLimits(2, 60 * 1000),
  });
  await stack.invitationService.forgotPassword({ email: 'a@moravoz.local' }, '10.0.0.1');
  await stack.invitationService.forgotPassword({ email: 'b@moravoz.local' }, '10.0.0.1');
  await assert.rejects(
    () => stack.invitationService.forgotPassword({ email: 'c@moravoz.local' }, '10.0.0.1'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
  // Outro IP não é afetado; outro endpoint também não.
  const other = await stack.invitationService.forgotPassword({ email: 'd@moravoz.local' }, '10.0.0.2');
  assert.deepEqual(other, { requested: true });
});

test('sem chave de email, o convite é criado na mesma com emailSent false e link para partilha manual', async () => {
  const stack = await makeStack({ emailService: new EmailService() });
  // Destinatário real: `.local` é silenciado pela guarda de cota e
  // devolve sucesso mesmo sem chave (email-guard.test.mjs).
  const created = await inviteResident(stack, 'novo@exemplo.com');
  assert.equal(created.emailSent, false);
  assert.ok(created.invitationUrl.includes('/primeiro-acesso?token='));
  assert.equal(stack.store.invitations.length, 1);
  assert.equal(stack.store.invitations[0].status, 'pending');
});

test('validação: email inválido, senha curta e token vazio são 400', async () => {
  const stack = await makeStack();
  await assert.rejects(
    () =>
      stack.invitationService.createInvitationForOwner(
        ownerToken(stack.tokenService),
        TENANT_A,
        { email: 'nao-email', fullName: 'X', role: 'resident', unitId: UNIT_A },
      ),
    BadRequestException,
  );
  await assert.rejects(
    () => stack.invitationService.acceptInvite({ token: 'abc', password: 'curta' }, '127.0.0.1'),
    BadRequestException,
  );
  await assert.rejects(
    () => stack.invitationService.forgotPassword({ email: 'nao-email' }, '127.0.0.1'),
    BadRequestException,
  );
});

test('morador removido e convidado outra vez: aceitar reativa o mesmo vínculo sem trocar a senha', async () => {
  const stack = await makeStack();
  const maria = stack.store.users.find((u) => u.email === 'maria@moravoz.local');
  const passwordBefore = maria.password_hash;
  const membership = stack.store.memberships.find((m) => m.id === 'mem-res-a');
  assert.equal(membership.status, 'active');

  // Remoção (vínculo `revoked`, como faz o painel de gestão):
  // o login para esse imóvel deixa de funcionar.
  membership.status = 'revoked';
  await assert.rejects(
    () =>
      stack.authLoginService.login(
        { email: 'maria@moravoz.local', password: SYNDIC_PASSWORD, tenantId: TENANT_A },
        '127.0.0.1',
      ),
    UnauthorizedException,
  );

  // Convidar o mesmo email para a mesma unidade outra vez.
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email: 'maria@moravoz.local', fullName: 'Maria Moradora', role: 'resident', unitId: UNIT_A },
  );
  const token = tokenFromUrl(created.invitationUrl);
  const accepted = await stack.invitationService.acceptInvite({ token }, '127.0.0.1');
  assert.equal(accepted.existingAccount, true);
  assert.equal(maria.password_hash, passwordBefore, 'a senha não muda ao voltar');
  assert.equal(membership.status, 'active', 'o mesmo vínculo reativa');
  assert.equal(
    stack.store.memberships.filter(
      (m) => m.tenant_id === TENANT_A && m.user_id === USER_RESIDENT && m.role === 'resident',
    ).length,
    1,
    'sem linha duplicada',
  );
  const login = await stack.authLoginService.login(
    { email: 'maria@moravoz.local', password: SYNDIC_PASSWORD, tenantId: TENANT_A },
    '127.0.0.1',
  );
  assert.equal(login.role, 'resident');
});

test('aceitar convite pendente com vínculo revoked reativa (não marca aceite sem acesso)', async () => {
  const stack = await makeStack();
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    { email: 'maria@moravoz.local', fullName: 'Maria Moradora', role: 'resident', unitId: UNIT_B },
  );
  const token = tokenFromUrl(created.invitationUrl);
  // Simula um caminho que deixou o vínculo revogado com convite
  // pendente válido: aceitar tem de reativar, não colidir.
  const membership = stack.store.memberships.find(
    (m) => m.tenant_id === TENANT_B && m.user_id === USER_RESIDENT && m.role === 'resident',
  );
  membership.status = 'revoked';
  const accepted = await stack.invitationService.acceptInvite({ token }, '127.0.0.1');
  assert.equal(accepted.accepted, true);
  assert.equal(membership.status, 'active');
});

// ---------------------------------------------------------------------------
// Pacote 3 — reenvio de convite (dono e tenant) + listagem expirada
// ---------------------------------------------------------------------------

test('reenvio pelo dono: token roda, validade renova 7 dias, link antigo morre, email outra vez, auditoria', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const oldToken = tokenFromUrl(created.invitationUrl);
  const oldHash = stack.store.invitations[0].token_hash;
  const before = Date.now();

  const resent = await stack.invitationService.resendInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    created.id,
  );
  assert.equal(resent.id, created.id);
  assert.equal(resent.status, 'pending');
  assert.equal(resent.emailSent, true);
  const newToken = tokenFromUrl(resent.invitationUrl);
  assert.ok(newToken && newToken !== oldToken);
  const stored = stack.store.invitations[0];
  assert.equal(stored.token_hash, hashInvitationToken(newToken));
  assert.notEqual(stored.token_hash, oldHash);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.invited_by, OWNER_ID);
  const validMs = new Date(resent.validUntil).getTime();
  assert.ok(validMs > before + 6.9 * 24 * 60 * 60 * 1000);
  assert.ok(validMs < before + 7.1 * 24 * 60 * 60 * 1000);
  assert.equal(stack.emailService.sent.length, 2);
  assert.equal(stack.emailService.sent[1].invitationUrl, resent.invitationUrl);
  // Conta nova (sem senha): o email continua a pedir para criar senha.
  assert.equal(stack.emailService.sent[1].existingAccount, false);

  // O link antigo já não serve; o novo aceita.
  await assert.rejects(
    () => stack.invitationService.lookupInvite({ token: oldToken }, '127.0.0.1'),
    UnauthorizedException,
  );
  const accepted = await stack.invitationService.acceptInvite(
    { token: newToken, password: NEW_PASSWORD },
    '127.0.0.1',
  );
  assert.equal(accepted.accepted, true);

  // Auditoria do dono: member_invited com reenvio nos detalhes.
  const audit = (stack.store.audit ?? []).filter(
    (a) => a.action === 'member_invited' && a.actor_role === 'global_admin',
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].tenant_id, null);
  assert.equal(audit[0].entity_id, created.id);
  assert.ok(audit[0].details.includes('reenvio do convite'));
});

test('listagem mostra pendente fora da validade como expired; reenvio desse convite funciona', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  // Pendente na base, mas fora da validade.
  stack.store.invitations[0].valid_until = new Date(
    Date.now() - 60 * 1000,
  ).toISOString();

  const listed = await stack.invitationService.listInvitationsForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
  );
  assert.equal(listed[0].status, 'expired');
  // A vista é calculada: a base continua pending.
  assert.equal(stack.store.invitations[0].status, 'pending');

  const resent = await stack.invitationService.resendInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    created.id,
  );
  assert.equal(resent.status, 'pending');
  assert.ok(new Date(resent.validUntil).getTime() > Date.now());
  const listedAfter = await stack.invitationService.listInvitationsForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
  );
  assert.equal(listedAfter[0].status, 'pending');
});

test('reenvio de convite já marcado expired na base também funciona', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  stack.store.invitations[0].status = 'expired';
  stack.store.invitations[0].valid_until = new Date(
    Date.now() - 60 * 1000,
  ).toISOString();
  const resent = await stack.invitationService.resendInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    created.id,
  );
  assert.equal(resent.status, 'pending');
  assert.equal(stack.store.invitations[0].status, 'pending');
});

test('reenvio de convite aceite ou revogado é 409; inexistente, outro imóvel ou malformado é 404', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const owner = ownerToken(stack.tokenService);

  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        '99999999-9999-4999-8999-999999999999',
      ),
    NotFoundException,
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_B,
        created.id,
      ),
    NotFoundException,
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        'nao-e-um-uuid',
      ),
    NotFoundException,
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        'nao-e-um-uuid',
        created.id,
      ),
    NotFoundException,
  );

  await stack.invitationService.revokeInvitationForOwner(
    owner,
    TENANT_A,
    created.id,
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        created.id,
      ),
    ConflictException,
  );

  const second = await inviteResident(stack, 'segundo@moravoz.local');
  await stack.invitationService.acceptInvite(
    { token: tokenFromUrl(second.invitationUrl), password: NEW_PASSWORD },
    '127.0.0.1',
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        second.id,
      ),
    ConflictException,
  );
});

test('síndico reenvia convite do próprio condomínio; outro condomínio é 404; papel de gestão é 403', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const syndicA = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_A, 'syndic', null);
  const syndicB = tenantToken(stack.tokenService, USER_SYNDIC, TENANT_B, 'syndic', null);

  await assert.rejects(
    () => stack.invitationService.resendInvitationForTenant(syndicB, created.id),
    NotFoundException,
  );
  await assert.rejects(
    () => stack.invitationService.resendInvitationForTenant(syndicA, 'nao-e-um-uuid'),
    NotFoundException,
  );

  const resent = await stack.invitationService.resendInvitationForTenant(
    syndicA,
    created.id,
  );
  assert.equal(resent.status, 'pending');
  assert.equal(resent.emailSent, true);
  assert.equal(stack.store.invitations[0].invited_by, USER_SYNDIC);
  const audit = (stack.store.audit ?? []).filter(
    (a) => a.action === 'member_invited' && a.tenant_id === TENANT_A,
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_role, 'syndic');
  assert.ok(audit[0].details.includes('reenvio do convite'));

  // Convite de síndico criado pelo dono: o tenant NÃO o reenvia
  // (a URL de primeiro acesso desse papel não pode ir para o síndico).
  const syndicInvite = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_A,
    { email: 'sindico9@moravoz.local', fullName: 'Síndico Nove', role: 'syndic' },
  );
  await assert.rejects(
    () => stack.invitationService.resendInvitationForTenant(syndicA, syndicInvite.id),
    ForbiddenException,
  );

  // Morador não reenvia; token do dono não serve como tenant.
  const residentToken = tenantToken(stack.tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  await assert.rejects(
    () => stack.invitationService.resendInvitationForTenant(residentToken, created.id),
    ForbiddenException,
  );
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForTenant(
        ownerToken(stack.tokenService),
        created.id,
      ),
    (error) => error.name === 'InvalidAuthTokenError',
  );
});

test('reenvio: limite de 3 em 15 min por convite responde 429', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const owner = ownerToken(stack.tokenService);
  for (let i = 0; i < 3; i += 1) {
    const resent = await stack.invitationService.resendInvitationForOwner(
      owner,
      TENANT_A,
      created.id,
    );
    assert.equal(resent.status, 'pending');
  }
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        created.id,
      ),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
  // Outro convite não é afetado pelo limite deste.
  const other = await inviteResident(stack, 'outro-limite@moravoz.local');
  const resentOther = await stack.invitationService.resendInvitationForOwner(
    owner,
    TENANT_A,
    other.id,
  );
  assert.equal(resentOther.status, 'pending');
});

test('reenvio com vínculo revogado volta a invited; vínculo já ativo é 409; imóvel arquivado é 404', async () => {
  const stack = await makeStack();
  const created = await inviteResident(stack);
  const owner = ownerToken(stack.tokenService);
  const user = stack.store.users.find((u) => u.email === 'novo@moravoz.local');
  const membership = stack.store.memberships.find(
    (m) => m.user_id === user.id && m.role === 'resident',
  );
  membership.status = 'revoked';

  const resent = await stack.invitationService.resendInvitationForOwner(
    owner,
    TENANT_A,
    created.id,
  );
  assert.equal(resent.status, 'pending');
  assert.equal(membership.status, 'invited');

  membership.status = 'active';
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        created.id,
      ),
    ConflictException,
  );
  membership.status = 'invited';

  const org = stack.store.organizations.find((o) => o.id === TENANT_A);
  org.status = 'archived';
  await assert.rejects(
    () =>
      stack.invitationService.resendInvitationForOwner(
        owner,
        TENANT_A,
        created.id,
      ),
    NotFoundException,
  );
});

test('reenvio para conta existente: email usa o texto de conta existente', async () => {
  const stack = await makeStack();
  // Maria já tem conta ativa; convite para o condomínio B.
  const created = await stack.invitationService.createInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    { email: 'maria@moravoz.local', fullName: 'Maria Moradora', role: 'resident', unitId: UNIT_B },
  );
  const resent = await stack.invitationService.resendInvitationForOwner(
    ownerToken(stack.tokenService),
    TENANT_B,
    created.id,
  );
  assert.equal(resent.emailSent, true);
  const last = stack.emailService.sent[stack.emailService.sent.length - 1];
  assert.equal(last.existingAccount, true);
  assert.equal(last.invitationUrl, resent.invitationUrl);
});
