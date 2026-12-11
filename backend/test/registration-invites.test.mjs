/**
 * Cadastro de imóvel com administrador + moradores (passo 2).
 *
 * O formulário de cadastro (web, painel do proprietário) ganha os
 * campos "Administrador" (um email) e "Moradores" (lista de emails);
 * na criação (e na edição, só para emails novos) o servidor cria
 * os convites: admin → `org_admin`; moradores → `resident` (na
 * unidade indicada, no condomínio; na unidade única, na residência);
 * gestores da casa de temporada → `org_admin` (sem vínculo de
 * morador — não recebem chamadas). Cada convidado recebe o email de
 * convite pelo fluxo Resend existente, com o link de primeiro
 * acesso (`/primeiro-acesso?token=...`, 7 dias).
 *
 * Sem migration nova: organizações + convites já existem. Os
 * convites nascem na MESMA transação do imóvel (ou o imóvel nasce
 * com os convites, ou não nasce) e os emails saem DEPOIS do commit.
 *
 * Os testes usam pools em memória (mesmo padrão dos outros testes
 * de backend: marcadores `-- admin:*` / `-- invite:*`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { HttpException } from '@nestjs/common';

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
import { AdminService } from '../dist/core/admin/admin.service.js';
import { AdminController } from '../dist/core/admin/admin.controller.js';
import {
  deriveFullNameFromEmail,
  validateCreateOrganizationInput,
  validateUpdateOrganizationInput,
} from '../dist/core/admin/admin.types.js';
import { InvitationService } from '../dist/core/invitations/invitation.service.js';
import { PublicAuthRateLimiter } from '../dist/core/invitations/invitation-rate-limiter.js';

const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OWNER_EMAIL = 'dono@moravoz.local';
const EXISTING_EMAIL = 'existente@moravoz.local';
const EXISTING_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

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
    fixedInvitations: [],
    audit: [],
  };
}

function makeFakeEmailService(options = {}) {
  const sent = [];
  return {
    sent,
    async sendInvitation(input) {
      sent.push({ kind: 'invitation', ...input });
      return { sent: options.sent ?? true };
    },
    async sendPasswordReset(input) {
      sent.push({ kind: 'password-reset', ...input });
      return { sent: options.sent ?? true };
    },
  };
}

/**
 * Handlers das consultas de convites (`-- invite:*`), copiados do
 * padrão de `invitations.test.mjs` (só os que o cadastro usa).
 */
function handleInviteQuery(store, nextId, nowIso, text, params) {
  if (text.includes('invite:org-by-id')) {
    const [id] = params;
    const org = store.organizations.find((o) => o.id === id);
    return {
      rows: org
        ? [{
            id: org.id, name: org.name,
            organization_type: org.organization_type, status: org.status,
          }]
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
  return null;
}

/**
 * Handlers das consultas do painel (`-- admin:*`), só os que a
 * criação/edição de imóvel usa. A ordem importa: marcadores que
 * são prefixo de outros (`list-org-units` vs
 * `list-org-units-with-code`) vêm depois.
 */
function handleAdminQuery(store, nextId, nowIso, text, params) {
  if (text.includes('admin:actor-name')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    return {
      rows: user ? [{ full_name: user.full_name }] : [],
      rowCount: user ? 1 : 0,
    };
  }
  if (text.includes('admin:owner-contact')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    if (!user) return { rows: [], rowCount: 0 };
    return {
      rows: [{ full_name: user.full_name, email: user.email }],
      rowCount: 1,
    };
  }
  if (text.includes('admin:owner-full-name')) {
    const [userId] = params;
    const user = store.users.find((u) => u.id === userId);
    return {
      rows: user ? [{ full_name: user.full_name }] : [],
      rowCount: user ? 1 : 0,
    };
  }
  if (text.includes('admin:check-organization-slug')) {
    const [slug] = params;
    const found = store.organizations.some((o) => o.slug === slug);
    return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
  }
  if (text.includes('admin:insert-organization')) {
    const [
      name, slug, document_number, organization_type, timezone,
      logo_url, address, latitude, longitude, plan,
      entrance_photo_url, declared_unit_count,
    ] = params;
    const stamp = nowIso();
    const org = {
      id: nextId(), seq: store.organizations.length + 1,
      name, slug, document_number, organization_type,
      status: 'active', timezone, logo_url, address, latitude,
      longitude, plan, entrance_photo_url, declared_unit_count,
      created_at: stamp, updated_at: stamp,
    };
    store.organizations.push(org);
    return { rows: [{ ...org }], rowCount: 1 };
  }
  if (text.includes('admin:update-organization')) {
    const [
      id, name, plan, logo_url, address, latitude, longitude,
      entrance_photo_url, declared_unit_count, status,
    ] = params;
    const org = store.organizations.find((o) => o.id === id);
    if (!org) return { rows: [], rowCount: 0 };
    Object.assign(org, {
      name, plan, logo_url, address, latitude, longitude,
      entrance_photo_url, declared_unit_count, status,
      updated_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('admin:get-organization')) {
    const [id] = params;
    const org = store.organizations.find((o) => o.id === id);
    if (!org) return { rows: [], rowCount: 0 };
    const unitCount = store.units.filter(
      (u) => u.tenant_id === org.id && u.status === 'active',
    ).length;
    const residentCount = store.memberships.filter(
      (m) =>
        m.tenant_id === org.id &&
        m.status === 'active' &&
        ['resident_owner', 'resident', 'dependent'].includes(m.role),
    ).length;
    return {
      rows: [{
        ...org,
        unit_count: unitCount,
        resident_count: residentCount,
        device_count: 0,
        online_device_count: 0,
      }],
      rowCount: 1,
    };
  }
  if (text.includes('admin:insert-audit-log')) {
    const [
      actor_user_id, actor_name, category, action,
      entity_type, entity_id, entity_name, details,
    ] = params;
    store.audit.push({
      id: nextId(), actor_user_id, actor_name, actor_role: 'global_admin',
      category, action, entity_type, entity_id, entity_name, details,
      created_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('admin:list-org-units-with-code')) {
    const [tenantId] = params;
    const rows = store.units
      .filter((u) => u.tenant_id === tenantId && u.status === 'active')
      .map((u) => ({ id: u.id, code: u.code }));
    return { rows, rowCount: rows.length };
  }
  if (text.includes('admin:list-org-units')) {
    const [tenantId] = params;
    const rows = store.units
      .filter((u) => u.tenant_id === tenantId && u.status === 'active')
      .map((u) => ({ id: u.id }));
    return { rows, rowCount: rows.length };
  }
  if (text.includes('admin:insert-residence-unit')) {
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
  if (text.includes('admin:insert-seasonal-unit')) {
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
  if (text.includes('admin:check-owner-membership')) {
    const [tenantId, userId] = params;
    const found = store.memberships.find(
      (m) =>
        m.tenant_id === tenantId &&
        m.user_id === userId &&
        m.role === 'org_admin' &&
        m.unit_id === null &&
        m.status === 'active',
    );
    return {
      rows: found ? [{ id: found.id }] : [],
      rowCount: found ? 1 : 0,
    };
  }
  if (text.includes('admin:insert-owner-membership')) {
    const [tenantId, userId] = params;
    const membership = {
      id: nextId(), tenant_id: tenantId, user_id: userId, unit_id: null,
      role: 'org_admin', status: 'active',
      created_at: nowIso(), updated_at: nowIso(),
    };
    store.memberships.push(membership);
    return { rows: [{ id: membership.id }], rowCount: 1 };
  }
  if (text.includes('admin:revoke-fixed-invitation')) {
    const [tenantId, unitId] = params;
    for (const invitation of store.fixedInvitations) {
      if (
        invitation.tenant_id === tenantId &&
        invitation.unit_id === unitId &&
        invitation.status === 'approved'
      ) {
        invitation.status = 'revoked';
      }
    }
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('admin:insert-fixed-invitation')) {
    const [
      tenant_id, unit_id, invited_email, invited_full_name,
      activation_token_hash, invited_by_user_id,
      invited_by_membership_id, expires_at,
    ] = params;
    store.fixedInvitations.push({
      id: nextId(), tenant_id, unit_id, invited_email, invited_full_name,
      target_role: 'resident_owner', status: 'approved',
      activation_token_hash, invited_by_user_id,
      invited_by_membership_id, expires_at,
      is_fixed_seasonal_invitation: true, created_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('admin:unit-by-code')) {
    const [tenantId, code] = params;
    const unit = store.units
      .filter((u) => u.tenant_id === tenantId && u.code === code && u.status === 'active')
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))[0];
    return { rows: unit ? [{ id: unit.id }] : [], rowCount: unit ? 1 : 0 };
  }
  if (text.includes('admin:insert-unit-by-code')) {
    const [tenantId, code] = params;
    if (
      store.units.some(
        (u) => u.tenant_id === tenantId && u.code === code && u.status === 'active',
      )
    ) {
      const error = new Error('duplicate key value violates unique constraint "uq_units_tenant_block_code"');
      error.code = '23505';
      throw error;
    }
    const stamp = nowIso();
    const unit = {
      id: nextId(), tenant_id: tenantId, code,
      block_label: null, floor_label: null, unit_type: 'apartment',
      status: 'active', created_at: stamp, updated_at: stamp,
    };
    store.units.push(unit);
    return { rows: [{ id: unit.id }], rowCount: 1 };
  }
  if (text.includes('admin:invite-check-pending')) {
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
  if (text.includes('admin:invite-check-member')) {
    const [tenantId, role, unitId, email] = params;
    const user = store.users.find((u) => u.email === email);
    const found =
      user &&
      store.memberships.find(
        (m) =>
          m.tenant_id === tenantId &&
          m.role === role &&
          m.unit_id === unitId &&
          m.status === 'active' &&
          m.user_id === user.id,
      );
    return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
  }
  return null;
}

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
        const adminHandled = handleAdminQuery(store, nextId, nowIso, text, params);
        if (adminHandled) return adminHandled;
        const inviteHandled = handleInviteQuery(store, nextId, nowIso, text, params);
        if (inviteHandled) return inviteHandled;
        // Validação da conta do dono (withOwnerValidatedSession).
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

function createForbiddenAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('pool comum (moravoz_app) não é usado pelo painel do dono');
    },
  };
}

async function makeStack(options = {}) {
  const store = emptyStore();
  store.users.push({
    id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL,
    password_hash: 'scrypt$hash-do-dono', status: 'active',
    email_verified_at: null, is_global_admin: true,
  });
  if (options.existingUser) {
    store.users.push({
      id: EXISTING_ID, full_name: 'Utilizador Existente',
      email: EXISTING_EMAIL, password_hash: 'scrypt$hash-existente',
      status: 'active', email_verified_at: null, is_global_admin: false,
    });
  }
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const dbAccess = new DatabaseAccessService(
    createForbiddenAppPool(),
    tenantContext,
    logger,
    createFakeGlobalAdminPool(store),
  );
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const emailService = options.emailService ?? makeFakeEmailService();
  const invitationService = new InvitationService(
    dbAccess,
    authSessionService,
    tokenService,
    emailService,
    new PublicAuthRateLimiter(),
  );
  const adminService = new AdminService(
    dbAccess,
    authSessionService,
    invitationService,
  );
  const controller = new AdminController(adminService);
  return { tokenService, adminService, controller, emailService, store };
}

function ownerToken(tokenService) {
  return tokenService.signAuthToken({
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
  });
}

function fakeHttpRequest(token) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    authSession: undefined,
    authToken: token,
  };
}

function assertHttpError(promise, status, messagePart) {
  return promise.then(
    () => assert.fail(`esperava erro ${status}, mas resolveu`),
    (error) => {
      assert.ok(
        error instanceof HttpException,
        `esperava HttpException, recebeu ${error}`,
      );
      assert.equal(error.getStatus(), status);
      if (messagePart) {
        assert.match(error.message, new RegExp(messagePart));
      }
    },
  );
}

const RESIDENCE_BODY = {
  name: 'Casa Teste',
  type: 'residence',
  plan: 'professional',
  address: 'Rua Teste, 123 - Centro, São Miguel do Gostoso - RN',
};

// ---------------------------------------------------------------------------
// Validação
// ---------------------------------------------------------------------------

test('validação: nome deriva do email quando o formulário só dá o email', () => {
  assert.equal(deriveFullNameFromEmail('maria.silva@moravoz.local'), 'Maria Silva');
  assert.equal(deriveFullNameFromEmail('joao@moravoz.local'), 'Joao');
  assert.equal(deriveFullNameFromEmail('ana_clara-santos@moravoz.local'), 'Ana Clara Santos');
});

test('validação: criar residência com admin + moradores aceita e deriva nomes', () => {
  const input = validateCreateOrganizationInput({
    ...RESIDENCE_BODY,
    adminContact: { email: '  Admin@Moravoz.Local  ' },
    residentContacts: [
      { email: 'maria@moravoz.local', fullName: 'Maria Moradora' },
      { email: 'joao@moravoz.local' },
    ],
  });
  assert.equal(input.adminContact.email, 'admin@moravoz.local');
  assert.equal(input.adminContact.fullName, 'Admin');
  assert.equal(input.residentContacts[0].fullName, 'Maria Moradora');
  assert.equal(input.residentContacts[1].fullName, 'Joao');
  assert.equal(input.residentContacts[1].unitCode, null);
});

test('validação: email repetido entre os moradores dá 400', () => {
  assert.throws(
    () =>
      validateCreateOrganizationInput({
        ...RESIDENCE_BODY,
        residentContacts: [
          { email: 'maria@moravoz.local' },
          { email: 'MARIA@moravoz.local' },
        ],
      }),
    /repetido/,
  );
});

test('validação: admin com o mesmo email de um morador dá 400', () => {
  assert.throws(
    () =>
      validateCreateOrganizationInput({
        ...RESIDENCE_BODY,
        adminContact: { email: 'maria@moravoz.local' },
        residentContacts: [{ email: 'maria@moravoz.local' }],
      }),
    /não pode ser também um morador/,
  );
});

test('validação: email inválido do administrador dá 400', () => {
  assert.throws(
    () =>
      validateCreateOrganizationInput({
        ...RESIDENCE_BODY,
        adminContact: { email: 'nao-e-email' },
      }),
    /não é válido/,
  );
});

test('validação: condomínio exige unidade por morador; residência não', () => {
  assert.throws(
    () =>
      validateCreateOrganizationInput({
        name: 'Condomínio Teste',
        type: 'condominium',
        residentContacts: [{ email: 'maria@moravoz.local' }],
      }),
    /precisa da unidade/,
  );
  const residence = validateCreateOrganizationInput({
    ...RESIDENCE_BODY,
    residentContacts: [{ email: 'maria@moravoz.local' }],
  });
  assert.equal(residence.residentContacts[0].unitCode, null);
});

test('validação: edição só com pessoas novas é válida (não é "nada para atualizar")', () => {
  const patch = validateUpdateOrganizationInput({
    newResidentContacts: [{ email: 'nova@moravoz.local' }],
  });
  assert.equal(patch.newResidentContacts.length, 1);
  assert.equal(patch.newResidentContacts[0].email, 'nova@moravoz.local');
  assert.throws(
    () => validateUpdateOrganizationInput({}),
    /Nada para atualizar/,
  );
});

// ---------------------------------------------------------------------------
// Criação com convites
// ---------------------------------------------------------------------------

test('cadastro: residência com admin + 2 moradores cria 3 convites e envia 3 emails', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      ...RESIDENCE_BODY,
      adminContact: { email: 'admin@moravoz.local', fullName: 'Ana Administradora' },
      residentContacts: [
        { email: 'maria@moravoz.local', fullName: 'Maria Moradora' },
        { email: 'joao@moravoz.local' },
      ],
    },
  );
  assert.equal(created.type, 'residence');
  assert.equal(created.unitCount, 1);
  assert.equal(created.invitationsCreated.length, 3);
  assert.deepEqual(created.invitationsSkipped, []);
  const [adminInvite, mariaInvite, joaoInvite] = created.invitationsCreated;
  assert.equal(adminInvite.role, 'org_admin');
  assert.equal(adminInvite.unitId, null);
  assert.equal(mariaInvite.role, 'resident');
  assert.equal(joaoInvite.role, 'resident');
  assert.equal(mariaInvite.unitId, joaoInvite.unitId);
  assert.ok(mariaInvite.invitationUrl.includes('/primeiro-acesso?token='));
  assert.ok(created.invitationsCreated.every((i) => i.emailSent === true));
  // Emails enviados depois do commit, um por convite.
  assert.equal(stack.emailService.sent.length, 3);
  assert.deepEqual(
    stack.emailService.sent.map((s) => s.toEmail),
    ['admin@moravoz.local', 'maria@moravoz.local', 'joao@moravoz.local'],
  );
  assert.equal(
    stack.emailService.sent[0].organizationName,
    'Casa Teste',
  );
  // Auditoria: UMA entrada `organization_created`, com o nº de
  // convites no detalhe (a ação `invitation_created` não existe no
  // CHECK de `admin_audit_log.action`).
  assert.deepEqual(
    stack.store.audit.map((a) => a.action),
    ['organization_created'],
  );
  assert.match(stack.store.audit[0].details, /3 convites criados/);
  assert.match(stack.store.audit[0].details, /Maria Moradora/);
  // Na base: 3 utilizadores `invited` + 3 vínculos `invited` + 3 convites.
  assert.equal(stack.store.invitations.length, 3);
  assert.ok(stack.store.invitations.every((i) => i.status === 'pending'));
  const residentUnit = stack.store.units.find((u) => u.code === 'UNICA');
  assert.ok(residentUnit);
  assert.equal(mariaInvite.unitId, residentUnit.id);
});

test('cadastro: condomínio com moradores por unidade cria as unidades e convida na unidade certa', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      name: 'Condomínio Teste',
      type: 'condominium',
      plan: 'basic',
      adminContact: { email: 'sindico@moravoz.local' },
      residentContacts: [
        { email: 'maria@moravoz.local', unitCode: '101' },
        { email: 'joao@moravoz.local', unitCode: '101' },
        { email: 'ana@moravoz.local', unitCode: '102' },
      ],
    },
  );
  assert.equal(created.invitationsCreated.length, 4);
  const units = stack.store.units.filter((u) => u.tenant_id === created.id);
  assert.deepEqual(
    units.map((u) => u.code).sort(),
    ['101', '102'],
  );
  assert.ok(units.every((u) => u.unit_type === 'apartment'));
  const byEmail = new Map(
    created.invitationsCreated.map((i) => [i.email, i]),
  );
  assert.equal(byEmail.get('maria@moravoz.local').unitId, byEmail.get('joao@moravoz.local').unitId);
  assert.notEqual(byEmail.get('maria@moravoz.local').unitId, byEmail.get('ana@moravoz.local').unitId);
  assert.equal(byEmail.get('sindico@moravoz.local').role, 'org_admin');
});

test('cadastro: casa de temporada convida gestores como org_admin, sem vínculo de morador', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      name: 'Casa de Temporada Teste',
      type: 'seasonal_house',
      residentContacts: [
        { email: 'gestor1@moravoz.local' },
        { email: 'gestor2@moravoz.local' },
      ],
    },
  );
  assert.equal(created.invitationsCreated.length, 2);
  assert.ok(
    created.invitationsCreated.every((i) => i.role === 'org_admin'),
  );
  assert.ok(
    created.invitationsCreated.every((i) => i.unitId === null),
  );
  // Nenhum vínculo de morador criado para os gestores.
  assert.equal(
    stack.store.memberships.filter((m) => m.role === 'resident').length,
    0,
  );
  // O convite fixo da casa (QR, 5 anos) continua a existir.
  assert.equal(stack.store.fixedInvitations.length, 1);
  assert.equal(stack.store.fixedInvitations[0].status, 'approved');
  assert.equal(stack.emailService.sent.length, 2);
});

test('cadastro: email repetido no pedido dá 400 e o imóvel NÃO é criado', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  await assertHttpError(
    stack.controller.createOrganization(fakeHttpRequest(token), {
      ...RESIDENCE_BODY,
      residentContacts: [
        { email: 'maria@moravoz.local' },
        { email: 'maria@moravoz.local' },
      ],
    }),
    400,
    'repetido',
  );
  assert.equal(stack.store.organizations.length, 0);
  assert.equal(stack.store.invitations.length, 0);
  assert.equal(stack.emailService.sent.length, 0);
});

test('cadastro: gestor da temporada com o email do dono é ignorado (já é membro ativo)', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      name: 'Casa de Temporada Teste',
      type: 'seasonal_house',
      residentContacts: [{ email: OWNER_EMAIL }],
    },
  );
  // O dono já tem vínculo org_admin na casa (emissor do convite
  // fixo) — não se cria convite para ele, e a criação não falha.
  assert.equal(created.invitationsCreated.length, 0);
  assert.deepEqual(created.invitationsSkipped, [
    { email: OWNER_EMAIL, reason: 'active_member' },
  ]);
  assert.equal(stack.emailService.sent.length, 0);
});

test('cadastro: email não configurado devolve emailSent false e o link para partilha manual', async () => {
  const stack = await makeStack({
    emailService: makeFakeEmailService({ sent: false }),
  });
  const token = ownerToken(stack.tokenService);
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      ...RESIDENCE_BODY,
      residentContacts: [{ email: 'maria@moravoz.local' }],
    },
  );
  assert.equal(created.invitationsCreated.length, 1);
  assert.equal(created.invitationsCreated[0].emailSent, false);
  assert.ok(
    created.invitationsCreated[0].invitationUrl.includes('/primeiro-acesso?token='),
  );
});

// ---------------------------------------------------------------------------
// Edição com convites
// ---------------------------------------------------------------------------

async function createResidence(stack, token) {
  return stack.controller.createOrganization(fakeHttpRequest(token), {
    ...RESIDENCE_BODY,
  });
}

test('edição: adicionar morador novo cria convite; reenviar o mesmo email é ignorado', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const org = await createResidence(stack, token);
  const first = await stack.controller.updateOrganization(
    fakeHttpRequest(token),
    org.id,
    { newResidentContacts: [{ email: 'maria@moravoz.local' }] },
  );
  assert.equal(first.invitationsCreated.length, 1);
  assert.equal(first.invitationsCreated[0].role, 'resident');
  assert.deepEqual(first.invitationsSkipped, []);
  // O nome do imóvel não mudou (edição só com pessoas).
  assert.equal(first.name, 'Casa Teste');
  // Reenviar o mesmo email: convite pendente → ignorado, sem erro.
  const second = await stack.controller.updateOrganization(
    fakeHttpRequest(token),
    org.id,
    { newResidentContacts: [{ email: 'maria@moravoz.local' }] },
  );
  assert.equal(second.invitationsCreated.length, 0);
  assert.deepEqual(second.invitationsSkipped, [
    { email: 'maria@moravoz.local', reason: 'pending_invite' },
  ]);
  assert.equal(stack.store.invitations.length, 1);
  assert.equal(stack.emailService.sent.length, 1);
});

test('edição: email de membro ativo é ignorado (active_member)', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const org = await createResidence(stack, token);
  const unit = stack.store.units.find((u) => u.tenant_id === org.id);
  // Membro ativo semeado à mão: morador da unidade única.
  const memberUser = {
    id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    full_name: 'Membro Ativo', email: 'ativo@moravoz.local',
    password_hash: 'scrypt$hash', status: 'active',
    email_verified_at: null, is_global_admin: false,
  };
  stack.store.users.push(memberUser);
  stack.store.memberships.push({
    id: 'mem-ativo', tenant_id: org.id, user_id: memberUser.id,
    unit_id: unit.id, role: 'resident', status: 'active',
  });
  const updated = await stack.controller.updateOrganization(
    fakeHttpRequest(token),
    org.id,
    { newResidentContacts: [{ email: 'ativo@moravoz.local' }] },
  );
  assert.equal(updated.invitationsCreated.length, 0);
  assert.deepEqual(updated.invitationsSkipped, [
    { email: 'ativo@moravoz.local', reason: 'active_member' },
  ]);
});

test('edição: adicionar administrador + mudar o nome ao mesmo tempo', async () => {
  const stack = await makeStack();
  const token = ownerToken(stack.tokenService);
  const org = await createResidence(stack, token);
  const updated = await stack.controller.updateOrganization(
    fakeHttpRequest(token),
    org.id,
    {
      name: 'Casa Teste Renovada',
      newAdminContact: { email: 'admin@moravoz.local' },
    },
  );
  assert.equal(updated.name, 'Casa Teste Renovada');
  assert.equal(updated.invitationsCreated.length, 1);
  assert.equal(updated.invitationsCreated[0].role, 'org_admin');
  // Auditoria: UMA entrada `organization_updated` por edição, com
  // a mudança de nome e o convite no detalhe.
  assert.deepEqual(
    stack.store.audit.map((a) => a.action),
    ['organization_created', 'organization_updated'],
  );
  assert.match(stack.store.audit[1].details, /convite criado/);
});

// ---------------------------------------------------------------------------
// Convidar um email que já tem conta: só vincula, sem trocar a senha
// ---------------------------------------------------------------------------

test('ressalva: convidar email com conta ativa reutiliza o utilizador (sem criar outro)', async () => {
  // O convite é criado para a conta existente. Aceitar o convite
  // NÃO troca a senha dessa conta (ver `acceptInvite`): só vincula
  // o novo imóvel à conta que já existe — a senha continua a mesma
  // e as sessões não são revogadas. O dono pode convidar sem medo
  // um email que já tem conta noutro imóvel.
  const stack = await makeStack({ existingUser: true });
  const token = ownerToken(stack.tokenService);
  const usersBefore = stack.store.users.length;
  const created = await stack.controller.createOrganization(
    fakeHttpRequest(token),
    {
      ...RESIDENCE_BODY,
      residentContacts: [{ email: EXISTING_EMAIL }],
    },
  );
  assert.equal(created.invitationsCreated.length, 1);
  assert.equal(created.invitationsCreated[0].email, EXISTING_EMAIL);
  assert.equal(stack.store.users.length, usersBefore);
  const invitation = stack.store.invitations[0];
  assert.equal(invitation.user_id, EXISTING_ID);
  const membership = stack.store.memberships.find(
    (m) => m.user_id === EXISTING_ID && m.role === 'resident',
  );
  assert.ok(membership);
  assert.equal(membership.status, 'invited');
  // A senha existente NÃO muda na criação do convite — nem quando o
  // convidado aceita o convite (o aceite de conta existente só
  // vincula o imóvel; ver `acceptInvite` em invitations.test.mjs).
  const user = stack.store.users.find((u) => u.id === EXISTING_ID);
  assert.equal(user.password_hash, 'scrypt$hash-existente');
});
