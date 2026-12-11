import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { HttpException } from '@nestjs/common';

import { validateBackendEnv } from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { DatabaseAccessService } from '../dist/core/database/database-access.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { AuthContextService } from '../dist/core/auth/auth-context.service.js';
import { AuthSessionService } from '../dist/core/auth/auth-session.service.js';
import { AuthTokenService } from '../dist/core/auth/auth-token.service.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';
import { AdminService } from '../dist/core/admin/admin.service.js';
import { AdminController } from '../dist/core/admin/admin.controller.js';
import { InvitationService } from '../dist/core/invitations/invitation.service.js';
import { PublicAuthRateLimiter } from '../dist/core/invitations/invitation-rate-limiter.js';
import {
  GuestService,
  GENERIC_INVITATION_FAILURE_MESSAGE,
} from '../dist/core/guest/guest.service.js';
import { GuestController } from '../dist/core/guest/guest.controller.js';
import { GuestRateLimiter } from '../dist/core/guest/guest-rate-limiter.js';
import { hashInvitationToken } from '../dist/core/guest/guest-token.js';
import { CallService } from '../dist/core/calls/call.service.js';
import { CallsController } from '../dist/core/calls/calls.controller.js';
import { TurnService } from '../dist/core/turn/turn.service.js';
import { GuestTurnController } from '../dist/core/turn/turn.controller.js';

// ---------------------------------------------------------------------------
// Identidades fixas (UUIDs estáveis para asserções cross-tenant)
// ---------------------------------------------------------------------------
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_R = '33333333-3333-4333-8333-333333333333';
const TENANT_S = '44444444-4444-4444-8444-444444444444';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RESIDENT_A1 = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const RESIDENT_A2 = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const RESIDENT_B1 = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';
const UNIT_A1 = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
const UNIT_A2 = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
const UNIT_B1 = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
const UNIT_R1 = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';
const OWNER_EMAIL = 'dono@moravoz.local';
const NO_ORG = '00000000-0000-4000-8000-000000000099';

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
    DATABASE_PASSWORD: 'senha-de-teste',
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

function makeUsers() {
  return [
    { id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL, status: 'active', is_global_admin: true },
    { id: USER_A, full_name: 'Utilizador Teste', email: 'teste@moravoz.local', status: 'active', is_global_admin: false },
    { id: RESIDENT_A1, full_name: 'Ana Moradora', email: 'ana@moravoz.local', status: 'active', is_global_admin: false },
    { id: RESIDENT_A2, full_name: 'Bruno Morador', email: 'bruno@moravoz.local', status: 'active', is_global_admin: false },
    { id: RESIDENT_B1, full_name: 'Carla Moradora', email: 'carla@moravoz.local', status: 'active', is_global_admin: false },
  ];
}

function emptyStore() {
  return {
    organizations: [],
    units: [],
    memberships: [],
    invitations: [],
    qrPoints: [],
    visits: [],
    audit: [],
    devices: [],
  };
}

function seedOrganization(store, { id, name, slug, type }) {
  const stamp = new Date().toISOString();
  store.organizations.push({
    id,
    seq: store.organizations.length + 1,
    name,
    slug,
    document_number: null,
    organization_type: type,
    status: 'active',
    timezone: 'America/Sao_Paulo',
    logo_url: null,
    address: null,
    latitude: null,
    longitude: null,
    plan: 'basic',
    entrance_photo_url: null,
    declared_unit_count: null,
    created_at: stamp,
    updated_at: stamp,
  });
}

function seedUnit(store, { id, tenantId, code, block = null, floor = null, unitType = 'apartment' }) {
  const stamp = new Date().toISOString();
  store.units.push({
    id,
    tenant_id: tenantId,
    code,
    block_label: block,
    floor_label: floor,
    unit_type: unitType,
    status: 'active',
    created_at: stamp,
    updated_at: stamp,
  });
}

function seedResident(store, { tenantId, userId, unitId, role = 'resident' }) {
  store.memberships.push({
    id: `mem-${tenantId.slice(0, 8)}-${userId.slice(0, 8)}`,
    tenant_id: tenantId,
    user_id: userId,
    unit_id: unitId,
    role,
    status: 'active',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
}

/** Condomínio A semeado: unidades 101 e 102 (bloco A) com moradores. */
function seedCondoA(store) {
  seedOrganization(store, { id: TENANT_A, name: 'Condomínio Teste A', slug: 'condominio-teste-a', type: 'condominium' });
  seedUnit(store, { id: UNIT_A1, tenantId: TENANT_A, code: '101', block: 'A' });
  seedUnit(store, { id: UNIT_A2, tenantId: TENANT_A, code: '102', block: 'A' });
  seedResident(store, { tenantId: TENANT_A, userId: RESIDENT_A1, unitId: UNIT_A1, role: 'resident_owner' });
  seedResident(store, { tenantId: TENANT_A, userId: RESIDENT_A2, unitId: UNIT_A2 });
}

function seedCondoB(store) {
  seedOrganization(store, { id: TENANT_B, name: 'Condomínio Teste B', slug: 'condominio-teste-b', type: 'condominium' });
  seedUnit(store, { id: UNIT_B1, tenantId: TENANT_B, code: '201', block: 'B' });
  seedResident(store, { tenantId: TENANT_B, userId: RESIDENT_B1, unitId: UNIT_B1 });
}

// ---------------------------------------------------------------------------
// Pool falso (global_admin) — AdminService + GuestService (operações públicas)
// ---------------------------------------------------------------------------
function createFakeGlobalAdminPool(users, store) {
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
  const lower = (value) => String(value ?? '').trim().toLowerCase();

  function orgRow(org) {
    return {
      ...org,
      unit_count: store.units.filter((u) => u.tenant_id === org.id && u.status === 'active').length,
      resident_count: store.memberships.filter(
        (m) => m.tenant_id === org.id && m.status === 'active' && ['resident_owner', 'resident', 'dependent'].includes(m.role),
      ).length,
      device_count: store.devices.filter((d) => d.tenant_id === org.id && d.status !== 'revoked').length,
      online_device_count: 0,
    };
  }

  function lookupInvitationRow(tokenHash) {
    const invitation = store.invitations.find((i) => i.activation_token_hash === tokenHash);
    if (!invitation) return null;
    const org = store.organizations.find((o) => o.id === invitation.tenant_id);
    if (!org) return null;
    const unit = invitation.unit_id === null
      ? null
      : store.units.find((u) => u.tenant_id === invitation.tenant_id && u.id === invitation.unit_id) ?? null;
    return {
      invitation_id: invitation.id,
      tenant_id: invitation.tenant_id,
      unit_id: invitation.unit_id,
      status: invitation.status,
      expires_at: invitation.expires_at,
      organization_name: org.name,
      organization_slug: org.slug,
      organization_type: org.organization_type,
      unit_code: unit ? unit.code : null,
      unit_block: unit ? unit.block_label : null,
    };
  }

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

        if (text.includes('admin:actor-name')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          return { rows: user ? [{ full_name: user.full_name }] : [], rowCount: user ? 1 : 0 };
        }
        if (text.includes('admin:owner-contact')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) return { rows: [], rowCount: 0 };
          return { rows: [{ full_name: user.full_name, email: user.email }], rowCount: 1 };
        }
        if (text.includes('FROM moravoz_core.users')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) return { rows: [], rowCount: 0 };
          return {
            rows: [{ id: user.id, full_name: user.full_name, is_global_admin: user.is_global_admin, status: user.status }],
            rowCount: 1,
          };
        }
        if (text.includes('admin:check-organization-slug')) {
          const [slug] = params;
          const found = store.organizations.some((o) => o.slug === slug);
          return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:insert-organization')) {
          const [name, slug, document_number, organization_type, timezone, logo_url, address, latitude, longitude, plan, entrance_photo_url, declared_unit_count] = params;
          const stamp = nowIso();
          const org = {
            id: nextId(), seq, name, slug, document_number, organization_type, status: 'active', timezone,
            logo_url, address, latitude, longitude, plan, entrance_photo_url, declared_unit_count,
            created_at: stamp, updated_at: stamp,
          };
          store.organizations.push(org);
          return { rows: [{ ...org }], rowCount: 1 };
        }
        if (text.includes('admin:get-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) return { rows: [], rowCount: 0 };
          return { rows: [orgRow(org)], rowCount: 1 };
        }
        if (text.includes('admin:require-active-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) return { rows: [], rowCount: 0 };
          return {
            rows: [{ id: org.id, name: org.name, slug: org.slug, organization_type: org.organization_type, status: org.status }],
            rowCount: 1,
          };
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
        if (text.includes('admin:insert-unit')) {
          const [tenantId, code, blockLabel, floorLabel, unitType] = params;
          const duplicate = store.units.some(
            (u) => u.tenant_id === tenantId && lower(u.block_label) === lower(blockLabel) && lower(u.code) === lower(code),
          );
          if (duplicate) {
            const error = new Error('duplicate key value violates unique constraint "uq_units_tenant_block_code"');
            error.code = '23505';
            throw error;
          }
          const stamp = nowIso();
          const unit = {
            id: nextId(), tenant_id: tenantId, code, block_label: blockLabel,
            floor_label: floorLabel, unit_type: unitType, status: 'active',
            created_at: stamp, updated_at: stamp,
          };
          store.units.push(unit);
          return { rows: [{ id: unit.id, code: unit.code, block_label: unit.block_label }], rowCount: 1 };
        }
        if (text.includes('admin:get-active-unit')) {
          const [tenantId, unitId] = params;
          const unit = store.units.find((u) => u.tenant_id === tenantId && u.id === unitId && u.status === 'active');
          if (!unit) return { rows: [], rowCount: 0 };
          return { rows: [{ id: unit.id, code: unit.code }], rowCount: 1 };
        }
        if (text.includes('admin:check-owner-membership')) {
          const [tenantId, userId] = params;
          const found = store.memberships.find(
            (m) => m.tenant_id === tenantId && m.user_id === userId && m.role === 'org_admin' && m.unit_id === null && m.status === 'active',
          );
          return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:insert-owner-membership')) {
          const [tenantId, userId] = params;
          const membership = {
            id: nextId(), tenant_id: tenantId, user_id: userId, unit_id: null,
            role: 'org_admin', status: 'active', created_at: nowIso(), updated_at: nowIso(),
          };
          store.memberships.push(membership);
          return { rows: [{ id: membership.id }], rowCount: 1 };
        }
        if (text.includes('admin:revoke-fixed-qr-invitation')) {
          const [tenantId, userId, membershipId] = params;
          for (const invitation of store.invitations) {
            if (invitation.tenant_id === tenantId && invitation.is_fixed_qr_invitation === true && invitation.status === 'approved') {
              invitation.status = 'revoked';
              invitation.revoked_by_user_id = userId;
              invitation.revoked_by_membership_id = membershipId;
              invitation.revoked_at = nowIso();
            }
          }
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:insert-fixed-qr-invitation')) {
          const [tenant_id, unit_id, invited_email, invited_full_name, activation_token_hash, invited_by_user_id, invited_by_membership_id, expires_at] = params;
          store.invitations.push({
            id: nextId(), tenant_id, unit_id, invited_email, invited_full_name,
            target_role: 'resident_owner', status: 'approved', activation_token_hash,
            invited_by_user_id, invited_by_membership_id, expires_at,
            is_fixed_qr_invitation: true, is_fixed_seasonal_invitation: false,
            qr_image_data_url: null,
            created_at: nowIso(),
          });
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:check-qr-point')) {
          const [tenantId, pointScope, unitId] = params;
          const found = store.qrPoints.find(
            (p) => p.tenant_id === tenantId && p.point_scope === pointScope && p.status === 'active'
              && (unitId === null ? p.unit_id === null : p.unit_id === unitId),
          );
          return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:insert-qr-point')) {
          const [tenantId, unitId, pointScope, label, publicToken] = params;
          const point = {
            id: nextId(), tenant_id: tenantId, unit_id: unitId, point_scope: pointScope,
            label, public_token: publicToken, status: 'active', created_at: nowIso(),
          };
          store.qrPoints.push(point);
          return { rows: [{ id: point.id }], rowCount: 1 };
        }
        if (text.includes('admin:get-qr-invitation')) {
          const [tenantId] = params;
          const found = [...store.invitations]
            .filter((i) => i.tenant_id === tenantId && i.is_fixed_qr_invitation === true && i.status === 'approved')
            .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
          if (!found) return { rows: [], rowCount: 0 };
          return { rows: [{ expires_at: found.expires_at, qr_image_data_url: found.qr_image_data_url ?? null }], rowCount: 1 };
        }
        if (text.includes('admin:save-qr-invitation-image')) {
          const [tenantId, dataUrl] = params;
          const found = [...store.invitations]
            .filter((i) => i.tenant_id === tenantId && i.is_fixed_qr_invitation === true && i.status === 'approved')
            .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
          if (!found) return { rows: [], rowCount: 0 };
          found.qr_image_data_url = dataUrl;
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:insert-audit-log')) {
          const [actor_user_id, actor_name, category, action, entity_type, entity_id, entity_name, details] = params;
          const entry = {
            id: nextId(), seq, actor_user_id, actor_name, actor_role: 'global_admin',
            category, action, entity_type, entity_id, entity_name, details, created_at: nowIso(),
          };
          store.audit.push(entry);
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('guest:lookup-invitation')) {
          const [tokenHash] = params;
          const row = lookupInvitationRow(tokenHash);
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        if (text.includes('guest:unit-by-id')) {
          const [tenantId, unitId] = params;
          const unit = store.units.find((u) => u.tenant_id === tenantId && u.id === unitId && u.status === 'active');
          if (!unit) return { rows: [], rowCount: 0 };
          return { rows: [{ id: unit.id, code: unit.code, block_label: unit.block_label }], rowCount: 1 };
        }
        if (text.includes('guest:list-active-units')) {
          const [tenantId] = params;
          const rows = store.units
            .filter((u) => u.tenant_id === tenantId && u.status === 'active')
            .sort((a, b) => {
              if (a.block_label === null && b.block_label !== null) return 1;
              if (a.block_label !== null && b.block_label === null) return -1;
              if (a.block_label !== b.block_label) return String(a.block_label).localeCompare(String(b.block_label));
              return a.code.localeCompare(b.code);
            })
            .map((u) => ({ id: u.id, code: u.code, block_label: u.block_label }));
          return { rows, rowCount: rows.length };
        }
        if (text.includes('guest:list-unit-residents')) {
          const [tenantId, unitId] = params;
          const rank = { resident_owner: 0, resident: 1, dependent: 2, syndic: 3, org_admin: 4, doorman: 5 };
          const rows = store.memberships
            .filter((m) => m.tenant_id === tenantId && m.unit_id === unitId && m.status === 'active')
            .map((m) => {
              const user = users.find((u) => u.id === m.user_id);
              return user && user.status === 'active' ? { user_id: user.id, full_name: user.full_name, role: m.role } : null;
            })
            .filter(Boolean)
            .sort((a, b) => (rank[a.role] ?? 6) - (rank[b.role] ?? 6) || a.full_name.localeCompare(b.full_name));
          return { rows, rowCount: rows.length };
        }
        if (text.includes('guest:insert-visit-request')) {
          const [tenantId, invitationId, visitorName, unitId] = params;
          const visit = {
            id: nextId(), tenant_id: tenantId, invitation_id: invitationId,
            visitor_name: visitorName, unit_id: unitId, status: 'pending', created_at: nowIso(),
          };
          store.visits.push(visit);
          return { rows: [{ id: visit.id, created_at: visit.created_at }], rowCount: 1 };
        }
        // isUnitResident (CallService): vínculo ativo do morador na unidade.
        if (text.includes('FROM moravoz_core.organization_memberships m') && text.includes('m.user_id')) {
          const [tenantId, userId, unitId] = params;
          const found = store.memberships.some(
            (m) => m.tenant_id === tenantId && m.user_id === userId && m.unit_id === unitId && m.status === 'active',
          );
          return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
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
  };
}

function createForbiddenAppPool() {
  return {
    isConfigured: () => true,
    async checkHealth() {
      return { status: 'up', latencyMs: 1 };
    },
    async connect() {
      throw new Error('o painel do dono nunca deve usar o pool comum moravoz_app');
    },
  };
}

// ---------------------------------------------------------------------------
// Pilha de serviços sobre o pool falso
// ---------------------------------------------------------------------------
async function makeStack(users, store) {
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
    createFakeGlobalAdminPool(users, store),
  );
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  // O `AdminService` cria os convites do cadastro (passo 2) pelo
  // `InvitationService` — com um email falso que regista os envios.
  const emailService = {
    sent: [],
    async sendInvitation(input) {
      emailService.sent.push({ kind: 'invitation', ...input });
      return { sent: true };
    },
    async sendPasswordReset(input) {
      emailService.sent.push({ kind: 'password-reset', ...input });
      return { sent: true };
    },
  };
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
  const adminController = new AdminController(adminService);
  // listPendingVisits corre por withNeonValidatedSession: o executor
  // falso abaixo responde à consulta marcada e o tenant vem da
  // variável `pendingTenantId` (definida por cada teste).
  let pendingTenantId = TENANT_A;
  const pendingExecutor = {
    query: async (text, params = []) => {
      if (text.includes('guest:list-pending-visits')) {
        const [tenantId] = params;
        const rows = store.visits
          .filter((v) => v.tenant_id === tenantId && v.status === 'pending')
          .map((v) => {
            const invitation = store.invitations.find((i) => i.id === v.invitation_id);
            const unitId = v.unit_id ?? invitation?.unit_id ?? null;
            const unit = unitId === null
              ? null
              : store.units.find((u) => u.tenant_id === v.tenant_id && u.id === unitId) ?? null;
            return {
              id: v.id,
              visitor_name: v.visitor_name,
              status: v.status,
              created_at: v.created_at,
              unit_code: unit ? unit.code : null,
              unit_block: unit ? unit.block_label : null,
            };
          });
        return { rows, rowCount: rows.length };
      }
      throw new Error(`SQL inesperado no executor de visitas pendentes: ${text}`);
    },
  };
  const pendingAuthSession = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(pendingExecutor, { tenantId: pendingTenantId, userId: USER_A, role: 'syndic', unitId: null }),
  };
  const guestService = new GuestService(dbAccess, pendingAuthSession);
  const guestController = new GuestController(guestService, new GuestRateLimiter());
  const turnService = new TurnService(configService, logger);
  const guestTurnController = new GuestTurnController(
    turnService,
    guestService,
    new GuestRateLimiter(),
  );
  return {
    tokenService,
    adminService,
    adminController,
    guestService,
    guestController,
    guestTurnController,
    store,
    setPendingTenant: (tenantId) => {
      pendingTenantId = tenantId;
    },
  };
}

function ownerToken(tokenService) {
  return tokenService.signAuthToken({
    userId: OWNER_ID,
    tenantId: null,
    role: 'global_admin',
  });
}

function tenantToken(tokenService) {
  return tokenService.signAuthToken({
    userId: USER_A,
    tenantId: TENANT_A,
    role: 'syndic',
  });
}

function guestRequest(ip = '10.0.0.1') {
  return { ip, headers: {} };
}

/** Executor falso do CallService: ponto QR + INSERT da chamada. */
function makeCallDbStub(store) {
  const seenInserts = [];
  return {
    seenInserts,
    db: {
      withGuestPublicOperation: async (operation) =>
        operation({
          query: async (text, params = []) => {
            if (text.includes('FROM moravoz_core.qr_call_points')) {
              const [tenantId, unitId] = params;
              const point =
                store.qrPoints.find(
                  (p) => p.tenant_id === tenantId && p.point_scope === 'unit_direct' && p.unit_id === unitId && p.status === 'active',
                ) ??
                store.qrPoints.find(
                  (p) => p.tenant_id === tenantId && p.point_scope === 'condominium_entrance' && p.unit_id === null && p.status === 'active',
                );
              return { rows: point ? [{ id: point.id, default_gate_device_id: null }] : [], rowCount: point ? 1 : 0 };
            }
            if (text.includes('INSERT INTO moravoz_core.call_sessions')) {
              seenInserts.push(params);
              return { rows: [{ id: 'call-1', ring_started_at: new Date() }], rowCount: 1 };
            }
            throw new Error(`SQL inesperado no CallService: ${text}`);
          },
        }),
    },
  };
}

// ---------------------------------------------------------------------------
// Cadastro de unidades (POST /admin/organizations/:id/units)
// ---------------------------------------------------------------------------
test('1. Dono regista uma unidade: 201, campos e auditoria', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const unit = await adminService.createUnit(token, TENANT_A, {
    code: '103',
    blockLabel: 'A',
    floorLabel: '2',
    unitType: 'apartment',
  });
  assert.equal(unit.code, '103');
  assert.equal(unit.block, 'A');
  assert.ok(unit.id);
  assert.equal(store.units.length, 3);
  const audit = store.audit.find((e) => e.action === 'unit_created');
  assert.ok(audit);
  assert.equal(audit.category, 'add');
  assert.equal(audit.entity_type, 'organization');
  assert.equal(audit.entity_id, TENANT_A);
  assert.match(audit.details, /103/);
});

test('2. Unidade duplicada (bloco + código) dá 409; mesmo código noutro bloco dá 201', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  await assert.rejects(
    () => adminService.createUnit(token, TENANT_A, { code: '101', blockLabel: 'A' }),
    (error) => error.status === 409,
    '101 no bloco A já existe',
  );
  await assert.rejects(
    () => adminService.createUnit(token, TENANT_A, { code: ' 101 ', blockLabel: ' a ' }),
    (error) => error.status === 409,
    'a comparação ignora maiúsculas e espaços',
  );
  const otherBlock = await adminService.createUnit(token, TENANT_A, { code: '101', blockLabel: 'B' });
  assert.equal(otherBlock.code, '101');
  assert.equal(otherBlock.block, 'B');
  assert.equal(store.units.length, 3);
});

test('3. Unidade inválida dá 400; imóvel inexistente dá 404; token de tenant dá 401', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  for (const [body, label] of [
    [{ code: '' }, 'código vazio'],
    [{ code: 'x'.repeat(41) }, 'código demasiado longo'],
    [{ code: '201', unitType: 'castelo' }, 'tipo de unidade inválido'],
    [{ code: '201', blockLabel: 'x'.repeat(41) }, 'bloco demasiado longo'],
    [null, 'corpo ausente'],
  ]) {
    await assert.rejects(
      () => adminService.createUnit(token, TENANT_A, body),
      (error) => error.status === 400,
      label,
    );
  }
  await assert.rejects(
    () => adminService.createUnit(token, NO_ORG, { code: '201' }),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.createUnit(tenantToken(tokenService), TENANT_A, { code: '201' }),
    (error) => error instanceof InvalidAuthTokenError,
    'token de tenant nem chega à validação do corpo (401 via filtro HTTP)',
  );
  assert.equal(store.units.length, 2);
});

// ---------------------------------------------------------------------------
// Convite QR fixo (POST/GET /admin/organizations/:id/qr-invitation)
// ---------------------------------------------------------------------------
test('4. Condomínio sem unidade: QR da portaria (unit_id NULL) + ponto de portaria', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const issued = await adminService.createQrInvitation(token, TENANT_A, {});
  assert.match(issued.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.url, `/?convite=${issued.token}`);
  const invitation = store.invitations.find((i) => i.tenant_id === TENANT_A);
  assert.ok(invitation);
  assert.equal(invitation.unit_id, null);
  assert.equal(invitation.status, 'approved');
  assert.equal(invitation.is_fixed_qr_invitation, true);
  assert.equal(invitation.target_role, 'resident_owner');
  assert.equal(invitation.activation_token_hash, hashInvitationToken(issued.token));
  assert.ok(new Date(invitation.expires_at).getTime() - Date.now() > 4 * 365 * 24 * 60 * 60 * 1000);
  const point = store.qrPoints.find((p) => p.tenant_id === TENANT_A);
  assert.ok(point);
  assert.equal(point.point_scope, 'condominium_entrance');
  assert.equal(point.unit_id, null);
  assert.equal(point.status, 'active');
  assert.match(point.label, /Condomínio Teste A/);
  assert.match(point.public_token, /^[A-Za-z0-9_-]{32,128}$/);
  const status = await adminService.getQrInvitation(token, TENANT_A);
  assert.equal(status.exists, true);
  assert.equal(status.expiresAt, new Date(invitation.expires_at).toISOString());
  const audit = store.audit.find((e) => e.action === 'qr_invitation_created');
  assert.ok(audit);
  assert.match(audit.details, /portaria/);
});

test('5. Condomínio com unidade: QR da unidade + ponto unit_direct', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const issued = await adminService.createQrInvitation(token, TENANT_A, { unitId: UNIT_A2 });
  assert.ok(issued.token);
  const invitation = store.invitations.find((i) => i.tenant_id === TENANT_A);
  assert.equal(invitation.unit_id, UNIT_A2);
  const point = store.qrPoints.find((p) => p.tenant_id === TENANT_A);
  assert.equal(point.point_scope, 'unit_direct');
  assert.equal(point.unit_id, UNIT_A2);
  assert.match(point.label, /102/);
  await assert.rejects(
    () => adminService.createQrInvitation(token, TENANT_A, { unitId: UNIT_B1 }),
    (error) => error.status === 404,
    'unidade de outro condomínio é 404',
  );
  await assert.rejects(
    () => adminService.createQrInvitation(token, TENANT_A, { unitId: 'não-um-uuid' }),
    (error) => error.status === 400,
  );
});

test('6. Residência sem unidade cria a unidade única; com 2+ unidades dá 400', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedOrganization(store, { id: TENANT_R, name: 'Residência Teste', slug: 'residencia-teste', type: 'residence' });
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  // Sem nenhuma unidade, o QR cria a unidade única (UNICA) sozinho.
  const issued = await adminService.createQrInvitation(token, TENANT_R, {});
  assert.ok(issued.token);
  const autoUnit = store.units.find((u) => u.tenant_id === TENANT_R);
  assert.ok(autoUnit);
  assert.equal(autoUnit.code, 'UNICA');
  assert.equal(autoUnit.unit_type, 'house');
  const invitation = store.invitations.find((i) => i.tenant_id === TENANT_R);
  assert.equal(invitation.unit_id, autoUnit.id);
  assert.equal(store.qrPoints.find((p) => p.tenant_id === TENANT_R).point_scope, 'unit_direct');

  await adminService.createUnit(token, TENANT_R, { code: 'Anexo', unitType: 'house' });
  await assert.rejects(
    () => adminService.createQrInvitation(token, TENANT_R, {}),
    (error) => error.status === 400,
    'residência com duas unidades exige escolher',
  );
  const picked = await adminService.createQrInvitation(token, TENANT_R, { unitId: autoUnit.id });
  assert.ok(picked.token);
  assert.equal(store.invitations.filter((i) => i.tenant_id === TENANT_R && i.status === 'approved').length, 1);
});

test('7. Regenerar o QR revoga o anterior: o token antigo deixa de validar', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService, guestService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const first = await adminService.createQrInvitation(token, TENANT_A, {});
  const second = await adminService.createQrInvitation(token, TENANT_A, {});
  assert.notEqual(first.token, second.token);
  const old = store.invitations.find((i) => i.activation_token_hash === hashInvitationToken(first.token));
  assert.equal(old.status, 'revoked');
  assert.ok(old.revoked_at);
  assert.equal(store.invitations.filter((i) => i.tenant_id === TENANT_A && i.is_fixed_qr_invitation && i.status === 'approved').length, 1);
  // O ponto QR não é duplicado na regeneração.
  assert.equal(store.qrPoints.filter((p) => p.tenant_id === TENANT_A).length, 1);
  await assert.rejects(
    () => guestService.findInvitationByToken(first.token),
    (error) => error.status === 404 && error.message === GENERIC_INVITATION_FAILURE_MESSAGE,
  );
  const view = await guestService.findInvitationByToken(second.token);
  assert.equal(view.organizationName, 'Condomínio Teste A');
  assert.equal(view.requiresUnitChoice, true);
});

test('8. Casa de temporada usa o convite próprio: QR dá 400; imóvel inexistente dá 404', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedOrganization(store, { id: TENANT_S, name: 'Casa Praia', slug: 'casa-praia', type: 'seasonal_house' });
  const { tokenService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  await assert.rejects(
    () => adminService.createQrInvitation(token, TENANT_S, {}),
    (error) => error.status === 400,
  );
  await assert.rejects(
    () => adminService.createQrInvitation(token, NO_ORG, {}),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.createQrInvitation(tenantToken(tokenService), TENANT_S, {}),
    (error) => error instanceof InvalidAuthTokenError,
  );
  const missing = await adminService.getQrInvitation(token, TENANT_S);
  assert.deepEqual(missing, { exists: false, expiresAt: null, qrImageDataUrl: null });
  await assert.rejects(
    () => adminService.getQrInvitation(token, NO_ORG),
    (error) => error.status === 404,
  );
});

test('9. Controller do dono: POST units / qr-invitation e GET qr-invitation', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminController } = await makeStack(users, store);
  const request = { authToken: ownerToken(tokenService) };

  const unit = await adminController.createUnit(request, TENANT_A, { code: '201', blockLabel: 'C' });
  assert.equal(unit.code, '201');
  const issued = await adminController.createQrInvitation(request, TENANT_A, {});
  assert.ok(issued.token);
  const status = await adminController.getQrInvitation(request, TENANT_A);
  assert.equal(status.exists, true);
  assert.ok(status.expiresAt);
});

test('10. Imagem do QR fixo: guardar na geração, ler no estado, limpar ao regenerar', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  const { tokenService, adminService, adminController } = await makeStack(users, store);
  const token = ownerToken(tokenService);
  const request = { authToken: token };
  const image = `data:image/png;base64,${Buffer.from('fake-qr-png-bytes').toString('base64')}`;

  // Sem QR gerado, guardar a imagem dá 404.
  await assert.rejects(
    () => adminService.saveQrInvitationImage(token, TENANT_A, { qrImageDataUrl: image }),
    (error) => error.status === 404,
  );

  await adminService.createQrInvitation(token, TENANT_A, {});
  let status = await adminService.getQrInvitation(token, TENANT_A);
  assert.equal(status.exists, true);
  assert.equal(status.qrImageDataUrl, null);

  // Guardar pela rota do controller.
  const saved = await adminController.saveQrInvitationImage(request, TENANT_A, { qrImageDataUrl: image });
  assert.deepEqual(saved, { saved: true });
  status = await adminService.getQrInvitation(token, TENANT_A);
  assert.equal(status.qrImageDataUrl, image);

  // Imagens inválidas dão 400.
  for (const bad of [
    {},
    { qrImageDataUrl: '' },
    { qrImageDataUrl: 'https://exemplo.com/qr.png' },
    { qrImageDataUrl: 'data:image/png;base64,!!!' },
    { qrImageDataUrl: `data:image/png;base64,${'A'.repeat(300_000)}` },
  ]) {
    await assert.rejects(
      () => adminService.saveQrInvitationImage(token, TENANT_A, bad),
      (error) => error.status === 400,
      `payload inválido dá 400: ${JSON.stringify(bad).slice(0, 40)}`,
    );
  }
  // O imóvel inexistente dá 404.
  await assert.rejects(
    () => adminService.saveQrInvitationImage(token, NO_ORG, { qrImageDataUrl: image }),
    (error) => error.status === 404,
  );

  // Regenerar o QR cria um convite novo sem imagem guardada.
  await adminService.createQrInvitation(token, TENANT_A, {});
  status = await adminService.getQrInvitation(token, TENANT_A);
  assert.equal(status.exists, true);
  assert.equal(status.qrImageDataUrl, null);
});

// ---------------------------------------------------------------------------
// Fluxo guest com convite da portaria
// ---------------------------------------------------------------------------
async function makeOrgQrStack() {
  const users = makeUsers();
  const store = emptyStore();
  seedCondoA(store);
  seedCondoB(store);
  const stack = await makeStack(users, store);
  const token = ownerToken(stack.tokenService);
  const orgQr = await stack.adminService.createQrInvitation(token, TENANT_A, {});
  const unitQr = await stack.adminService.createQrInvitation(token, TENANT_B, { unitId: UNIT_B1 });
  return { ...stack, store, orgToken: orgQr.token, unitToken: unitQr.token };
}

test('10. Validar o convite da portaria: sem unidade, exige escolha', async () => {
  const { guestService, orgToken, unitToken } = await makeOrgQrStack();

  const view = await guestService.findInvitationByToken(orgToken);
  assert.equal(view.organizationName, 'Condomínio Teste A');
  assert.equal(view.organizationType, 'condominium');
  assert.equal(view.unitCode, null);
  assert.equal(view.unitBlock, null);
  assert.equal(view.unitId, null);
  assert.equal(view.requiresUnitChoice, true);

  const unitView = await guestService.findInvitationByToken(unitToken);
  assert.equal(unitView.unitCode, '201');
  assert.equal(unitView.unitId, UNIT_B1);
  assert.equal(unitView.requiresUnitChoice, false);

  await assert.rejects(
    () => guestService.findInvitationByToken('token-invalido-123456'),
    (error) => error.status === 404 && error.message === GENERIC_INVITATION_FAILURE_MESSAGE,
  );
});

test('11. Unidades do convite da portaria: só as do próprio condomínio', async () => {
  const { guestService, guestController, orgToken, unitToken } = await makeOrgQrStack();

  const { units } = await guestService.listUnitsForInvitation(orgToken);
  assert.deepEqual(units.map((u) => u.code), ['101', '102']);
  assert.deepEqual(units[0], { id: UNIT_A1, code: '101', block: 'A' });

  await assert.rejects(
    () => guestService.listUnitsForInvitation(unitToken),
    (error) => error.status === 404 && error.message === GENERIC_INVITATION_FAILURE_MESSAGE,
    'convite de unidade não lista unidades',
  );
  await assert.rejects(
    () => guestService.listUnitsForInvitation('token-invalido-123456'),
    (error) => error.status === 404,
  );
  // Pelo controller, com rate-limit por IP.
  const viaController = await guestController.listInvitationUnits(guestRequest(), orgToken);
  assert.equal(viaController.units.length, 2);
});

test('12. Moradores da unidade escolhida: só do condomínio do convite', async () => {
  const { guestService, orgToken, unitToken } = await makeOrgQrStack();

  const { residents } = await guestService.listUnitResidentsForInvitation(orgToken, UNIT_A1);
  assert.deepEqual(residents.map((r) => r.fullName), ['Ana Moradora']);
  assert.equal(residents[0].role, 'resident_owner');

  await assert.rejects(
    () => guestService.listUnitResidentsForInvitation(orgToken, UNIT_B1),
    (error) => error.status === 400,
    'unidade de outro condomínio é recusada',
  );
  await assert.rejects(
    () => guestService.listUnitResidentsForInvitation(orgToken, 'não-um-uuid'),
    (error) => error.status === 400,
  );
  // Convite de unidade: a unidade do convite serve; outra, não.
  const own = await guestService.listUnitResidentsForInvitation(unitToken, UNIT_B1);
  assert.deepEqual(own.residents.map((r) => r.fullName), ['Carla Moradora']);
  await assert.rejects(
    () => guestService.listUnitResidentsForInvitation(unitToken, UNIT_A1),
    (error) => error.status === 400,
  );
  // O endpoint antigo sem unidade responde 404 no convite da portaria.
  await assert.rejects(
    () => guestService.listUnitResidents(orgToken),
    (error) => error.status === 404,
  );
  const unitResidents = await guestService.listUnitResidents(unitToken);
  assert.equal(unitResidents.residents.length, 1);
});

test('13. Pedido de visita: portaria exige unidade; unidade fica guardada', async () => {
  const { guestService, guestController, orgToken, unitToken, store } = await makeOrgQrStack();

  await assert.rejects(
    () => guestService.createVisitRequest(orgToken, 'Maria Silva'),
    (error) => error.status === 400,
    'convite da portaria sem unidade',
  );
  await assert.rejects(
    () => guestService.createVisitRequest(orgToken, 'Maria Silva', UNIT_B1),
    (error) => error.status === 400,
    'unidade de outro condomínio',
  );
  const created = await guestService.createVisitRequest(orgToken, 'Maria Silva', UNIT_A2);
  assert.equal(created.status, 'pending');
  assert.equal(created.unitCode, '102');
  assert.equal(created.organizationName, 'Condomínio Teste A');
  const stored = store.visits.find((v) => v.id === created.visitRequestId);
  assert.ok(stored);
  assert.equal(stored.unit_id, UNIT_A2);

  // Convite de unidade: sem unitId usa a do convite; divergente dá 400.
  const fromUnit = await guestService.createVisitRequest(unitToken, 'João Visitante');
  assert.equal(fromUnit.unitCode, '201');
  assert.equal(store.visits.find((v) => v.id === fromUnit.visitRequestId).unit_id, UNIT_B1);
  await assert.rejects(
    () => guestService.createVisitRequest(unitToken, 'João Visitante', UNIT_A1),
    (error) => error.status === 400,
  );
  // Pelo controller, com unitId no corpo.
  const viaController = await guestController.createVisit(guestRequest('10.0.0.2'), {
    token: orgToken,
    visitorName: 'Ana Visitante',
    unitId: UNIT_A1,
  });
  assert.equal(viaController.unitCode, '101');
});

test('14. Visitas pendentes mostram a unidade do QR da portaria', async () => {
  const { guestService, orgToken, unitToken, setPendingTenant } = await makeOrgQrStack();

  await guestService.createVisitRequest(orgToken, 'Maria Silva', UNIT_A2);
  await guestService.createVisitRequest(unitToken, 'João Visitante');

  setPendingTenant(TENANT_A);
  const visitsA = await guestService.listPendingVisits('token-de-sessao-qualquer');
  assert.equal(visitsA.length, 1);
  assert.equal(visitsA[0].visitorName, 'Maria Silva');
  assert.equal(visitsA[0].unitCode, '102');
  assert.equal(visitsA[0].unitBlock, 'A');

  // Isolamento: o outro condomínio não vê as visitas deste.
  setPendingTenant(TENANT_B);
  const visitsB = await guestService.listPendingVisits('token-de-sessao-qualquer');
  assert.equal(visitsB.length, 1);
  assert.equal(visitsB[0].visitorName, 'João Visitante');
  assert.equal(visitsB[0].unitCode, '201');
});

// ---------------------------------------------------------------------------
// Chamada com convite da portaria + TURN
// ---------------------------------------------------------------------------
test('15. Chamada: portaria exige unidade; unidade escolhida é o alvo e o ponto', async () => {
  const { guestService, orgToken, unitToken, store } = await makeOrgQrStack();
  const { db, seenInserts } = makeCallDbStub(store);
  const callService = new CallService(db, {}, guestService);

  await assert.rejects(
    () => callService.createCall(orgToken, 'Maria Silva'),
    (error) => error.status === 400,
    'convite da portaria sem unidade',
  );
  const created = await callService.createCall(orgToken, 'Maria Silva', undefined, UNIT_A1);
  assert.equal(created.status, 'ringing');
  assert.equal(created.targetUnitId, UNIT_A1);
  assert.equal(created.unitCode, '101');
  assert.equal(created.tenantId, TENANT_A);
  assert.equal(seenInserts.length, 1);
  // O INSERT usou o ponto da portaria (o único ponto do condomínio A).
  assert.equal(seenInserts[0][1], store.qrPoints.find((p) => p.tenant_id === TENANT_A).id);
  assert.equal(seenInserts[0][2], UNIT_A1);

  // Convite de unidade continua igual a antes: sem unitId, 201.
  const fromUnit = await callService.createCall(unitToken, 'João Visitante');
  assert.equal(fromUnit.targetUnitId, UNIT_B1);
  assert.equal(fromUnit.unitCode, '201');
  await assert.rejects(
    () => callService.createCall(unitToken, 'João Visitante', undefined, UNIT_A1),
    (error) => error.status === 400,
    'unitId divergente do convite de unidade',
  );
});

test('16. Chamada dirigida ao morador da unidade escolhida', async () => {
  const { guestService, orgToken, store } = await makeOrgQrStack();
  const { db, seenInserts } = makeCallDbStub(store);
  const callService = new CallService(db, {}, guestService);

  const created = await callService.createCall(orgToken, 'Maria Silva', RESIDENT_A1, UNIT_A1);
  assert.equal(created.targetUserId, RESIDENT_A1);
  assert.equal(created.targetUnitId, UNIT_A1);
  assert.equal(seenInserts[0][3], RESIDENT_A1);
  await assert.rejects(
    () => callService.createCall(orgToken, 'Maria Silva', RESIDENT_B1, UNIT_A1),
    (error) => error.status === 400,
    'morador de outro condomínio não pode ser o alvo',
  );
});

test('17. Controller de chamadas passa unitId ao serviço', async () => {
  const { guestService, orgToken, store } = await makeOrgQrStack();
  const { db } = makeCallDbStub(store);
  const callService = new CallService(db, {}, guestService);
  const gateway = { notifyIncomingCall: () => undefined };
  const pushService = { sendIncomingCall: async () => undefined };
  const controller = new CallsController(callService, gateway, new GuestRateLimiter(), pushService);

  const created = await controller.createCall(guestRequest('10.0.0.9'), {
    token: orgToken,
    visitorName: 'Maria Silva',
    unitId: UNIT_A2,
  });
  assert.equal(created.targetUnitId, UNIT_A2);
  assert.equal(created.unitCode, '102');
  await assert.rejects(
    () => controller.createCall(guestRequest('10.0.0.10'), { visitorName: 'Maria Silva', unitId: UNIT_A2 }),
    (error) => error.status === 404,
    'sem token, o mesmo 404 genérico',
  );
});

test('18. TURN com convite da portaria: válido devolve credenciais; inválido dá 404', async () => {
  const { guestService, guestTurnController, orgToken } = await makeOrgQrStack();
  assert.ok(guestService);

  const result = await guestTurnController.getGuestTurnCredentials(guestRequest('10.0.0.20'), orgToken);
  assert.ok(result.iceServers.length >= 1);
  assert.equal(result.iceServers[0].urls, 'stun:stun.l.google.com:19302');
  assert.equal(result.ttlSeconds, 3600);
  await assert.rejects(
    () => guestTurnController.getGuestTurnCredentials(guestRequest('10.0.0.21'), 'token-invalido-123456'),
    (error) => error instanceof HttpException && error.getStatus() === 404,
  );
});

test('19. Rate-limit público do guest continua a valer nas rotas novas', async () => {
  const { guestController, orgToken } = await makeOrgQrStack();
  const limited = new GuestController(
    // Reutiliza o serviço através de um controller com limite baixo.
    guestController['guestService'] ?? guestController.guestService,
    GuestRateLimiter.withLimits(2, 60_000),
  );
  const request = guestRequest('10.0.0.30');
  await limited.listInvitationUnits(request, orgToken);
  await limited.listInvitationUnits(request, orgToken);
  await assert.rejects(
    () => limited.listInvitationUnits(request, orgToken),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
});
