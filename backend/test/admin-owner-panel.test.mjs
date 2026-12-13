import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';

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
import { JwtAuthGuard } from '../dist/core/auth/auth.guard.js';
import { InvalidAuthTokenError } from '../dist/core/auth/auth.errors.js';
import { AdminService } from '../dist/core/admin/admin.service.js';
import { AdminController } from '../dist/core/admin/admin.controller.js';
import { InvitationService } from '../dist/core/invitations/invitation.service.js';
import { PublicAuthRateLimiter } from '../dist/core/invitations/invitation-rate-limiter.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_EMAIL = 'dono@moravoz.local';
const EMAIL_A = 'teste@moravoz.local';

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

function makeUsers() {
  return [
    {
      id: OWNER_ID,
      full_name: 'Dono Teste',
      email: OWNER_EMAIL,
      status: 'active',
      is_global_admin: true,
    },
    {
      id: USER_A,
      full_name: 'Utilizador Teste',
      email: EMAIL_A,
      status: 'active',
      is_global_admin: false,
    },
  ];
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`
 * para o painel do dono: organizações, módulos, auditoria, unidades
 * e vínculos (só para as contagens). As consultas do `AdminService`
 * trazem marcadores `-- admin:<nome>`; o fake casa por marcador e
 * devolve linhas no mesmo formato do PostgreSQL (contagens como
 * número, datas ISO).
 */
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

  function countsFor(orgId) {
    const unitCount = store.units.filter(
      (u) => u.tenant_id === orgId && u.status === 'active',
    ).length;
    const residentCount = store.memberships.filter(
      (m) =>
        m.tenant_id === orgId &&
        m.status === 'active' &&
        ['resident_owner', 'resident', 'dependent'].includes(m.role),
    ).length;
    const devices = store.devices.filter((d) => d.tenant_id === orgId);
    const deviceCount = devices.filter((d) => d.status !== 'revoked').length;
    const onlineDeviceCount = devices.filter(
      (d) =>
        d.status === 'active' &&
        d.last_seen_at !== null &&
        Date.now() - new Date(d.last_seen_at).getTime() < 5 * 60 * 1000,
    ).length;
    return { unitCount, residentCount, deviceCount, onlineDeviceCount };
  }

  function orgRow(org) {
    const { unitCount, residentCount, deviceCount, onlineDeviceCount } =
      countsFor(org.id);
    // O PostgreSQL devolve os aliases das contagens em snake_case.
    return {
      ...org,
      unit_count: unitCount,
      resident_count: residentCount,
      device_count: deviceCount,
      online_device_count: onlineDeviceCount,
    };
  }

  function deviceRow(device) {
    return { ...device };
  }

  function auditRow(entry) {
    return { ...entry };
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

        // Nome do ator (snapshot para a auditoria).
        if (text.includes('admin:actor-name')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          return {
            rows: user ? [{ full_name: user.full_name }] : [],
            rowCount: user ? 1 : 0,
          };
        }
        // Contacto do dono (e-mail + nome) para o convite fixo da casa
        // de temporada. Vem ANTES do ramo genérico de users: a consulta
        // também contém `FROM moravoz_core.users`.
        if (text.includes('admin:owner-contact')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [{ full_name: user.full_name, email: user.email }],
            rowCount: 1,
          };
        }
        // Validação da conta do dono (is_global_admin + active).
        if (text.includes('FROM moravoz_core.users')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
          if (!user) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                id: user.id,
                full_name: user.full_name,
                is_global_admin: user.is_global_admin,
                status: user.status,
              },
            ],
            rowCount: 1,
          };
        }

        if (text.includes('admin:list-organizations')) {
          const [typeFilter, includeArchived] = params;
          const rows = store.organizations
            .filter(
              (o) =>
                (typeFilter === null || o.organization_type === typeFilter) &&
                (includeArchived === true || o.status !== 'archived'),
            )
            .sort((a, b) => b.seq - a.seq)
            .map(orgRow);
          return { rows, rowCount: rows.length };
        }
        if (text.includes('admin:get-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [orgRow(org)], rowCount: 1 };
        }
        if (text.includes('admin:check-organization-slug')) {
          const [slug] = params;
          const found = store.organizations.some((o) => o.slug === slug);
          return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:insert-organization')) {
          const [
            name,
            slug,
            document_number,
            organization_type,
            timezone,
            logo_url,
            address,
            latitude,
            longitude,
            plan,
            entrance_photo_url,
            declared_unit_count,
          ] = params;
          const stamp = nowIso();
          const org = {
            id: nextId(),
            seq,
            name,
            slug,
            document_number,
            organization_type,
            status: 'active',
            timezone,
            logo_url,
            address,
            latitude,
            longitude,
            plan,
            entrance_photo_url,
            declared_unit_count,
            created_at: stamp,
            updated_at: stamp,
          };
          store.organizations.push(org);
          return { rows: [{ ...org }], rowCount: 1 };
        }
        if (text.includes('admin:update-organization')) {
          const [
            id,
            name,
            plan,
            logo_url,
            address,
            latitude,
            longitude,
            entrance_photo_url,
            declared_unit_count,
            status,
          ] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) {
            return { rows: [], rowCount: 0 };
          }
          Object.assign(org, {
            name,
            plan,
            logo_url,
            address,
            latitude,
            longitude,
            entrance_photo_url,
            declared_unit_count,
            status,
            updated_at: nowIso(),
          });
          return { rows: [], rowCount: 1 };
        }
        if (
          text.includes('admin:list-organization-members') ||
          text.includes('admin:read-organization-member')
        ) {
          const [tenantId, membershipId] = params;
          const rows = store.memberships
            .filter(
              (m) =>
                m.tenant_id === tenantId &&
                (membershipId === undefined
                  ? m.status !== 'revoked'
                  : m.id === membershipId),
            )
            .map((m) => {
              const user = users.find((u) => u.id === m.user_id);
              const unit = m.unit_id
                ? store.units.find((u) => u.id === m.unit_id)
                : null;
              return {
                membership_id: m.id,
                user_id: m.user_id,
                full_name: user ? user.full_name : '',
                email: user ? user.email : '',
                role: m.role,
                unit_id: m.unit_id ?? null,
                unit_code: unit ? unit.code : null,
                status: m.status,
              };
            });
          return { rows, rowCount: rows.length };
        }
        if (text.includes('admin:count-active-org-admins')) {
          const total = store.memberships.filter(
            (m) =>
              m.tenant_id === params[0] &&
              m.role === 'org_admin' &&
              m.status === 'active',
          ).length;
          return { rows: [{ total }], rowCount: 1 };
        }
        if (text.includes('admin:revoke-member-membership')) {
          const membership = store.memberships.find(
            (m) => m.tenant_id === params[0] && m.id === params[1],
          );
          if (!membership) {
            return { rows: [], rowCount: 0 };
          }
          membership.status = 'revoked';
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:revoke-member-invitations')) {
          const rows = [];
          for (const invitation of store.invitations) {
            if (
              invitation.tenant_id === params[0] &&
              invitation.user_id === params[1] &&
              invitation.role === params[2] &&
              invitation.status === 'pending'
            ) {
              invitation.status = 'revoked';
              rows.push({ id: invitation.id });
            }
          }
          return { rows, rowCount: rows.length };
        }
        if (text.includes('admin:archive-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org || org.status === 'archived') {
            return { rows: [], rowCount: 0 };
          }
          org.status = 'archived';
          org.updated_at = nowIso();
          return { rows: [{ id }], rowCount: 1 };
        }
        if (text.includes('admin:restore-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org || org.status !== 'archived') {
            return { rows: [], rowCount: 0 };
          }
          org.status = 'active';
          org.updated_at = nowIso();
          return { rows: [{ id }], rowCount: 1 };
        }
        if (text.includes('admin:require-active-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                id: org.id,
                name: org.name,
                slug: org.slug,
                organization_type: org.organization_type,
                status: org.status,
              },
            ],
            rowCount: 1,
          };
        }
        // Convite fixo da casa de temporada (unidade única + vínculo
        // org_admin do dono + convite aprovado de 5 anos).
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
            id: nextId(),
            tenant_id: tenantId,
            code: 'UNICA',
            block_label: null,
            floor_label: null,
            unit_type: 'house',
            status: 'active',
            created_at: stamp,
            updated_at: stamp,
          };
          store.units.push(unit);
          return { rows: [{ id: unit.id }], rowCount: 1 };
        }
        if (text.includes('admin:insert-seasonal-unit')) {
          const [tenantId] = params;
          const stamp = nowIso();
          const unit = {
            id: nextId(),
            tenant_id: tenantId,
            code: 'UNICA',
            block_label: null,
            floor_label: null,
            unit_type: 'house',
            status: 'active',
            created_at: stamp,
            updated_at: stamp,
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
            id: nextId(),
            tenant_id: tenantId,
            user_id: userId,
            unit_id: null,
            role: 'org_admin',
            status: 'active',
            created_at: nowIso(),
            updated_at: nowIso(),
          };
          store.memberships.push(membership);
          return { rows: [{ id: membership.id }], rowCount: 1 };
        }
        if (text.includes('admin:revoke-fixed-invitation')) {
          const [tenantId, unitId, userId, membershipId] = params;
          for (const invitation of store.invitations) {
            if (
              invitation.tenant_id === tenantId &&
              invitation.unit_id === unitId &&
              invitation.is_fixed_seasonal_invitation === true &&
              invitation.status === 'approved'
            ) {
              invitation.status = 'revoked';
              invitation.revoked_by_user_id = userId;
              invitation.revoked_by_membership_id = membershipId;
              invitation.revoked_at = nowIso();
            }
          }
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:insert-fixed-invitation')) {
          const [
            tenant_id,
            unit_id,
            invited_email,
            invited_full_name,
            activation_token_hash,
            invited_by_user_id,
            invited_by_membership_id,
            expires_at,
          ] = params;
          store.invitations.push({
            id: nextId(),
            tenant_id,
            unit_id,
            invited_email,
            invited_full_name,
            target_role: 'resident_owner',
            status: 'approved',
            activation_token_hash,
            invited_by_user_id,
            invited_by_membership_id,
            expires_at,
            is_fixed_seasonal_invitation: true,
            created_at: nowIso(),
          });
          return { rows: [], rowCount: 1 };
        }

        if (text.includes('admin:list-gate-devices')) {
          const [orgId] = params;
          const rows = store.devices
            .filter((d) => d.tenant_id === orgId && d.status !== 'revoked')
            .sort((a, b) => b.seq - a.seq)
            .map(deviceRow);
          return { rows, rowCount: rows.length };
        }
        if (text.includes('admin:check-device-hardware-uid')) {
          const [uid] = params;
          const found = store.devices.some((d) => d.hardware_uid === uid);
          return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:check-device-code')) {
          const [orgId, code] = params;
          const found = store.devices.some(
            (d) => d.tenant_id === orgId && d.device_code === code,
          );
          return { rows: found ? [{ '1': 1 }] : [], rowCount: found ? 1 : 0 };
        }
        if (text.includes('admin:insert-gate-device')) {
          const [
            tenant_id,
            name,
            device_code,
            hardware_uid,
            device_type,
            provider,
            tuya_device_id,
            tuya_switch_code,
            activation_type,
            relay_channel,
            pulse_duration_ms,
            mqtt_client_id,
            mqtt_topic_prefix,
            firmware_version,
            wifi_ssid,
          ] = params;
          const stamp = nowIso();
          const device = {
            id: nextId(),
            seq,
            tenant_id,
            name,
            device_code,
            hardware_uid,
            device_type,
            provider,
            tuya_device_id,
            tuya_switch_code,
            activation_type,
            relay_channel,
            pulse_duration_ms,
            mqtt_client_id,
            mqtt_topic_prefix,
            firmware_version,
            wifi_ssid,
            status: 'provisioning',
            last_seen_at: null,
            created_at: stamp,
            updated_at: stamp,
          };
          store.devices.push(device);
          return { rows: [deviceRow(device)], rowCount: 1 };
        }
        if (text.includes('admin:get-gate-device')) {
          const [orgId, deviceId] = params;
          const device = store.devices.find(
            (d) =>
              d.tenant_id === orgId &&
              d.id === deviceId &&
              d.status !== 'revoked',
          );
          if (!device) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [deviceRow(device)], rowCount: 1 };
        }
        if (text.includes('admin:update-gate-device')) {
          const [
            orgId,
            deviceId,
            name,
            device_type,
            provider,
            tuya_device_id,
            tuya_switch_code,
            activation_type,
            relay_channel,
            pulse_duration_ms,
            wifi_ssid,
            firmware_version,
            status,
          ] = params;
          const device = store.devices.find(
            (d) => d.tenant_id === orgId && d.id === deviceId,
          );
          if (!device) {
            return { rows: [], rowCount: 0 };
          }
          Object.assign(device, {
            name,
            device_type,
            provider,
            tuya_device_id,
            tuya_switch_code,
            activation_type,
            relay_channel,
            pulse_duration_ms,
            wifi_ssid,
            firmware_version,
            status,
            updated_at: nowIso(),
          });
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:revoke-gate-device')) {
          const [orgId, deviceId] = params;
          const device = store.devices.find(
            (d) => d.tenant_id === orgId && d.id === deviceId,
          );
          if (!device || device.status === 'revoked') {
            return { rows: [], rowCount: 0 };
          }
          device.status = 'revoked';
          device.updated_at = nowIso();
          return { rows: [{ id: deviceId }], rowCount: 1 };
        }

        if (text.includes('admin:insert-audit-log')) {
          const [
            actor_user_id,
            actor_name,
            category,
            action,
            entity_type,
            entity_id,
            entity_name,
            details,
          ] = params;
          const entry = {
            id: nextId(),
            seq,
            actor_user_id,
            actor_name,
            actor_role: 'global_admin',
            category,
            action,
            entity_type,
            entity_id,
            entity_name,
            details,
            created_at: nowIso(),
          };
          store.audit.push(entry);
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:list-audit-log')) {
          const [category, limit] = params;
          const rows = store.audit
            .filter((e) => category === null || e.category === category)
            .sort((a, b) => b.seq - a.seq)
            .slice(0, limit)
            .map(auditRow);
          return { rows, rowCount: rows.length };
        }
        if (text.includes('admin:summary')) {
          const active = store.organizations.filter((o) => o.status !== 'archived');
          const condominiums = active.filter(
            (o) => o.organization_type === 'condominium',
          ).length;
          const residences = active.filter(
            (o) => o.organization_type === 'residence',
          ).length;
          const seasonalHouses = active.filter(
            (o) => o.organization_type === 'seasonal_house',
          ).length;
          const devicesTotal = store.devices.filter(
            (d) => d.status !== 'revoked',
          ).length;
          const devicesOnline = store.devices.filter(
            (d) =>
              d.status === 'active' &&
              d.last_seen_at !== null &&
              Date.now() - new Date(d.last_seen_at).getTime() < 5 * 60 * 1000,
          ).length;
          const today = new Date();
          const auditEventsToday = store.audit.filter((e) => {
            const at = new Date(e.created_at);
            return (
              at.getFullYear() === today.getFullYear() &&
              at.getMonth() === today.getMonth() &&
              at.getDate() === today.getDate()
            );
          }).length;
          return {
            rows: [
              {
                condominiums,
                residences,
                seasonal_houses: seasonalHouses,
                devices_online: devicesOnline,
                devices_total: devicesTotal,
                audit_events_today: auditEventsToday,
              },
            ],
            rowCount: 1,
          };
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

function emptyStore() {
  return {
    organizations: [],
    devices: [],
    audit: [],
    units: [],
    memberships: [],
    invitations: [],
  };
}

async function makeAdminStack(users, store) {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const appPool = createForbiddenAppPool();
  const globalAdminPool = createFakeGlobalAdminPool(users, store);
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
  // O `AdminService` cria os convites do cadastro (passo 2) pelo
  // `InvitationService` — com um email falso que regista os envios
  // (os testes deste ficheiro não convidam ninguém, mas o serviço
  // tem de existir no construtor).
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
  const controller = new AdminController(adminService);
  const guard = new JwtAuthGuard(tokenService);
  return { tokenService, authSessionService, adminService, controller, guard, store, emailService };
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

function fakeHttpRequest(token) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    authSession: undefined,
    authToken: token,
  };
}

function fakeExecutionContext(request) {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  };
}

const CONDO_BODY = {
  name: 'Residencial Vista Alegre',
  type: 'condominium',
  plan: 'professional',
  address: 'Av. das Nações, 1450 · São Paulo, SP',
  latitude: -23.5614,
  longitude: -46.6559,
  declaredUnitCount: 48,
  logoUrl: 'https://exemplo.local/logo.png',
  entrancePhotoUrl: 'https://exemplo.local/entrada.jpg',
};

test('1. Dono lista organizações vazias; resumo zerado', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);

  const list = await adminService.listOrganizations(ownerToken(tokenService));
  assert.deepEqual(list, []);

  const summary = await adminService.getSummary(ownerToken(tokenService));
  assert.deepEqual(summary, {
    condominiums: 0,
    residences: 0,
    seasonalHouses: 0,
    totalOrganizations: 0,
    devicesOnline: 0,
    devicesOffline: 0,
    devicesTotal: 0,
    auditEventsToday: 0,
  });
});

test('2. Dono cria condomínio: slug, contagens e auditoria', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminService.createOrganization(token, CONDO_BODY);
  assert.equal(created.name, 'Residencial Vista Alegre');
  assert.equal(created.slug, 'residencial-vista-alegre');
  assert.equal(created.type, 'condominium');
  assert.equal(created.plan, 'professional');
  assert.equal(created.status, 'active');
  assert.equal(created.address, 'Av. das Nações, 1450 · São Paulo, SP');
  assert.equal(created.latitude, -23.5614);
  assert.equal(created.longitude, -46.6559);
  assert.equal(created.declaredUnitCount, 48);
  assert.equal(created.unitCount, 0);
  assert.equal(created.residentCount, 0);
  assert.equal(created.deviceCount, 0);
  assert.ok(created.id);
  assert.ok(created.createdAt);

  // O mesmo nome duas vezes gera slug com sufixo, não erro.
  const second = await adminService.createOrganization(token, {
    ...CONDO_BODY,
    address: 'Outro endereço',
  });
  assert.equal(second.slug, 'residencial-vista-alegre-2');

  const events = await adminService.listAuditLog(token);
  assert.equal(events.length, 2);
  assert.equal(events[0].category, 'add');
  assert.equal(events[0].action, 'organization_created');
  assert.equal(events[0].entityType, 'organization');
  assert.equal(events[0].entityName, 'Residencial Vista Alegre');
  assert.equal(events[0].actorName, 'Dono Teste');
  assert.equal(events[0].actorRole, 'global_admin');
  assert.match(events[0].details, /Condomínio/);
  assert.match(events[0].details, /Profissional/);

  const summary = await adminService.getSummary(token);
  assert.equal(summary.condominiums, 2);
  assert.equal(summary.auditEventsToday, 2);
});

test('3. Tipos de imóvel: residência e casa de temporada, filtro por tipo', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const condo = await adminService.createOrganization(token, CONDO_BODY);
  assert.equal(condo.seasonalInvitation, null);
  const house = await adminService.createOrganization(token, {
    name: 'Casa da Família Duarte',
    type: 'residence',
    plan: 'basic',
    address: 'Rua das Hortênsias, 88 · Campos do Jordão, SP',
    declaredUnitCount: 1,
  });
  assert.equal(house.slug, 'casa-da-familia-duarte');
  assert.equal(house.type, 'residence');
  // A residência nasce com a unidade única (UNICA), como a casa de
  // temporada — não se regista unidade à mão no detalhe.
  assert.equal(house.unitCount, 1);
  const houseUnit = store.units.find((u) => u.tenant_id === house.id);
  assert.ok(houseUnit);
  assert.equal(houseUnit.code, 'UNICA');
  assert.equal(houseUnit.unit_type, 'house');
  const seasonal = await adminService.createOrganization(token, {
    name: 'Casa Praia Azul',
    type: 'seasonal_house',
    plan: 'basic',
    address: 'Av. Beira-Mar, 2200 · Ubatuba, SP',
    declaredUnitCount: 1,
  });
  assert.equal(seasonal.type, 'seasonal_house');
  // A casa de temporada nasce com a unidade única e o convite fixo.
  assert.equal(seasonal.unitCount, 1);
  assert.ok(seasonal.seasonalInvitation);
  assert.match(seasonal.seasonalInvitation.token, /^[A-Za-z0-9_-]{16,128}$/);
  assert.equal(
    seasonal.seasonalInvitation.url,
    `/?convite=${seasonal.seasonalInvitation.token}`,
  );
  const fixed = store.invitations.find(
    (i) => i.tenant_id === seasonal.id && i.is_fixed_seasonal_invitation === true,
  );
  assert.ok(fixed);
  assert.equal(fixed.status, 'approved');

  const all = await adminService.listOrganizations(token);
  assert.equal(all.length, 3);
  const condos = await adminService.listOrganizations(token, 'condominium');
  assert.equal(condos.length, 1);
  assert.equal(condos[0].type, 'condominium');
  const houses = await adminService.listOrganizations(token, 'residence');
  assert.equal(houses.length, 1);
  assert.equal(houses[0].name, 'Casa da Família Duarte');
  const seasonalList = await adminService.listOrganizations(token, 'seasonal_house');
  assert.equal(seasonalList.length, 1);

  const summary = await adminService.getSummary(token);
  assert.deepEqual(
    {
      condominiums: summary.condominiums,
      residences: summary.residences,
      seasonalHouses: summary.seasonalHouses,
      totalOrganizations: summary.totalOrganizations,
    },
    { condominiums: 1, residences: 1, seasonalHouses: 1, totalOrganizations: 3 },
  );
});

test('4. Criação inválida: tipo, plano, GPS incompleto e nome curto dão 400', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const cases = [
    [{ ...CONDO_BODY, type: 'enterprise' }, 'tipo enterprise não é do painel'],
    [{ ...CONDO_BODY, plan: 'gold' }, 'plano inválido'],
    [{ ...CONDO_BODY, latitude: -23.5, longitude: null }, 'GPS incompleto'],
    [{ ...CONDO_BODY, latitude: 91, longitude: -46 }, 'latitude fora do intervalo'],
    [{ ...CONDO_BODY, name: 'A' }, 'nome curto'],
    [{ ...CONDO_BODY, declaredUnitCount: 0 }, 'nº de unidades inválido'],
    [null, 'corpo ausente'],
  ];
  for (const [body, label] of cases) {
    await assert.rejects(
      () => adminService.createOrganization(token, body),
      (error) => {
        assert.equal(error.status, 400, label);
        return true;
      },
      label,
    );
  }
  assert.equal(store.organizations.length, 0);
  assert.equal(store.audit.length, 0);
});

test('5. Editar imóvel: plano muda e auditoria regista a alteração', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminService.createOrganization(token, CONDO_BODY);
  const updated = await adminService.updateOrganization(token, created.id, {
    plan: 'business',
    address: 'Rua dos Ipês, 320 · Campinas, SP',
  });
  assert.equal(updated.plan, 'business');
  assert.equal(updated.address, 'Rua dos Ipês, 320 · Campinas, SP');
  assert.equal(updated.name, 'Residencial Vista Alegre');

  const edits = await adminService.listAuditLog(token, 'edit');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].action, 'organization_updated');
  assert.match(edits[0].details, /Plano: Profissional → Empresarial/);
  assert.match(edits[0].details, /Endereço/);

  // Corpo vazio: 400; imóvel inexistente: 404.
  await assert.rejects(
    () => adminService.updateOrganization(token, created.id, {}),
    (error) => error.status === 400,
  );
  await assert.rejects(
    () =>
      adminService.updateOrganization(token, '00000000-0000-4000-8000-000000000099', {
        plan: 'basic',
      }),
    (error) => error.status === 404,
  );
});

test('6. Remover imóvel: arquiva, some da lista, fica no Relatório', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminService.createOrganization(token, CONDO_BODY);
  const removed = await adminService.removeOrganization(token, created.id);
  assert.equal(removed.status, 'archived');

  const list = await adminService.listOrganizations(token);
  assert.equal(list.length, 0);
  const withArchived = await adminService.listOrganizations(token, undefined, true);
  assert.equal(withArchived.length, 1);
  assert.equal(withArchived[0].status, 'archived');
  const detail = await adminService.getOrganization(token, created.id);
  assert.equal(detail.status, 'archived');

  const removals = await adminService.listAuditLog(token, 'remove');
  assert.equal(removals.length, 1);
  assert.equal(removals[0].action, 'organization_removed');
  assert.match(removals[0].details, /Condomínio removido/);

  await assert.rejects(
    () => adminService.removeOrganization(token, created.id),
    (error) => error.status === 404,
    'segunda remoção é 404',
  );
});

test('7. Módulos: criar (código gerado), listar, online/offline honesto', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const org = await adminService.createOrganization(token, CONDO_BODY);
  const device = await adminService.createGateDevice(token, org.id, {
    name: 'Portão principal · ESP32',
    hardwareUid: 'AA:BB:CC:DD:EE:01',
    activationType: 'dry_contact_pulse',
    pulseDurationMs: 1000,
    wifiSsid: 'VistaAlegre-Portaria',
  });
  assert.match(device.deviceCode, /^MV-ESP32-\d{4}$/);
  assert.equal(device.status, 'provisioning');
  assert.equal(device.online, false);
  assert.equal(device.activationType, 'dry_contact_pulse');
  assert.equal(device.pulseDurationMs, 1000);
  assert.equal(device.wifiSsid, 'VistaAlegre-Portaria');
  assert.equal(device.organizationId, org.id);

  const devices = await adminService.listGateDevices(token, org.id);
  assert.equal(devices.length, 1);

  const orgAfter = await adminService.getOrganization(token, org.id);
  assert.equal(orgAfter.deviceCount, 1);
  assert.equal(orgAfter.onlineDeviceCount, 0);

  // Sem hardware ligado, o módulo fica offline; com last_seen recente
  // e estado active, passa a online.
  await adminService.updateGateDevice(token, org.id, device.id, {
    status: 'active',
  });
  const stored = store.devices.find((d) => d.id === device.id);
  stored.last_seen_at = new Date().toISOString();
  const online = await adminService.listGateDevices(token, org.id);
  assert.equal(online[0].online, true);
  const orgOnline = await adminService.getOrganization(token, org.id);
  assert.equal(orgOnline.onlineDeviceCount, 1);

  const summary = await adminService.getSummary(token);
  assert.equal(summary.devicesTotal, 1);
  assert.equal(summary.devicesOnline, 1);
  assert.equal(summary.devicesOffline, 0);
});

test('8. Módulos: hardware duplicado e código duplicado dão 409; tipo inválido dá 400', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const org = await adminService.createOrganization(token, CONDO_BODY);
  await adminService.createGateDevice(token, org.id, {
    name: 'Portão principal',
    hardwareUid: 'AA:BB:CC:DD:EE:01',
    deviceCode: 'MV-ESP32-0142',
    activationType: 'dry_contact_pulse',
  });

  await assert.rejects(
    () =>
      adminService.createGateDevice(token, org.id, {
        name: 'Outro portão',
        hardwareUid: 'AA:BB:CC:DD:EE:01',
        activationType: 'ppa_motor',
      }),
    (error) => error.status === 409,
    'hardware_uid duplicado',
  );
  await assert.rejects(
    () =>
      adminService.createGateDevice(token, org.id, {
        name: 'Outro portão',
        hardwareUid: 'AA:BB:CC:DD:EE:02',
        deviceCode: 'MV-ESP32-0142',
        activationType: 'ppa_motor',
      }),
    (error) => error.status === 409,
    'device_code duplicado no imóvel',
  );
  await assert.rejects(
    () =>
      adminService.createGateDevice(token, org.id, {
        name: 'Outro portão',
        hardwareUid: 'AA:BB:CC:DD:EE:03',
        activationType: 'raio_laser',
      }),
    (error) => error.status === 400,
    'tipo de acionamento inválido',
  );
  await assert.rejects(
    () =>
      adminService.createGateDevice(token, org.id, {
        name: 'Outro portão',
        hardwareUid: 'AA:BB:CC:DD:EE:03',
        activationType: 'ppa_motor',
        pulseDurationMs: 50,
      }),
    (error) => error.status === 400,
    'pulso fora do intervalo',
  );
  assert.equal(store.devices.length, 1);
});

test('9. Módulos: editar e remover (revogar) com auditoria', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const org = await adminService.createOrganization(token, CONDO_BODY);
  const device = await adminService.createGateDevice(token, org.id, {
    name: 'Portão de serviço · ESP32',
    hardwareUid: 'AA:BB:CC:DD:EE:09',
    deviceCode: 'MV-ESP32-0151',
    activationType: 'dry_contact_pulse',
    pulseDurationMs: 1000,
  });

  const updated = await adminService.updateGateDevice(token, org.id, device.id, {
    activationType: 'ppa_motor',
    pulseDurationMs: 3000,
    status: 'disabled',
  });
  assert.equal(updated.activationType, 'ppa_motor');
  assert.equal(updated.pulseDurationMs, 3000);
  assert.equal(updated.status, 'disabled');

  const edits = await adminService.listAuditLog(token, 'edit');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].action, 'gate_device_updated');
  assert.match(edits[0].details, /Motor PPA/);

  const removed = await adminService.removeGateDevice(token, org.id, device.id);
  assert.equal(removed.status, 'revoked');
  assert.equal(removed.online, false);
  assert.deepEqual(await adminService.listGateDevices(token, org.id), []);
  const orgAfter = await adminService.getOrganization(token, org.id);
  assert.equal(orgAfter.deviceCount, 0);

  const removals = await adminService.listAuditLog(token, 'remove');
  assert.equal(removals.length, 1);
  assert.equal(removals[0].action, 'gate_device_removed');
  assert.match(removals[0].details, /MV-ESP32-0151/);

  await assert.rejects(
    () => adminService.removeGateDevice(token, org.id, device.id),
    (error) => error.status === 404,
    'segunda remoção do módulo é 404',
  );
  await assert.rejects(
    () => adminService.listGateDevices(token, '00000000-0000-4000-8000-000000000099'),
    (error) => error.status === 404,
    'imóvel inexistente é 404',
  );
});

test('10. Relatório: filtro por categoria e limite', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const org = await adminService.createOrganization(token, CONDO_BODY);
  await adminService.updateOrganization(token, org.id, { plan: 'business' });
  await adminService.createGateDevice(token, org.id, {
    name: 'Portão principal',
    hardwareUid: 'AA:BB:CC:DD:EE:01',
    activationType: 'active_pulse',
  });
  await adminService.removeOrganization(token, org.id);

  const all = await adminService.listAuditLog(token);
  assert.equal(all.length, 4);
  // Mais recente primeiro: a remoção é o primeiro evento.
  assert.equal(all[0].category, 'remove');

  const adds = await adminService.listAuditLog(token, 'add');
  assert.equal(adds.length, 2);
  assert.ok(adds.every((e) => e.category === 'add'));
  const limited = await adminService.listAuditLog(token, undefined, 2);
  assert.equal(limited.length, 2);

  await assert.rejects(
    () => adminService.listAuditLog(token, 'bogus'),
    (error) => error.status === 400,
  );
});

test('11. Token de tenant NÃO abre o painel do dono', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);

  const tenant = tenantToken(tokenService);
  await assert.rejects(
    () => adminService.listOrganizations(tenant),
    InvalidAuthTokenError,
  );
  await assert.rejects(
    () => adminService.createOrganization(tenant, CONDO_BODY),
    InvalidAuthTokenError,
  );
  await assert.rejects(
    () => adminService.getSummary(tenant),
    InvalidAuthTokenError,
  );
  await assert.rejects(
    () => adminService.listAuditLog(tenant),
    InvalidAuthTokenError,
  );
  // Mesmo com corpo inválido, o token de tenant responde 401 (a
  // sessão é validada antes do corpo).
  await assert.rejects(
    () =>
      adminService.createOrganization(tenant, {
        name: 'X',
        type: 'enterprise',
      }),
    InvalidAuthTokenError,
    'corpo inválido com token de tenant continua 401',
  );
  await assert.rejects(
    () => adminService.listOrganizations(tenant, 'enterprise'),
    InvalidAuthTokenError,
    'filtro inválido com token de tenant continua 401',
  );
  assert.equal(store.organizations.length, 0);
  assert.equal(store.audit.length, 0);
});

test('12. Sem token: guard e controller respondem 401', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, controller, guard } = await makeAdminStack(users, store);

  // Guard JWT sem Authorization: 401.
  assert.throws(
    () => guard.canActivate(fakeExecutionContext(fakeHttpRequest(null))),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );
  // Guard com token de tenant válido passa (a rejeição é do serviço).
  assert.equal(
    guard.canActivate(
      fakeExecutionContext(fakeHttpRequest(tenantToken(tokenService))),
    ),
    true,
  );
  // Controller sem token: 401 antes de chegar ao serviço.
  await assert.rejects(
    () => controller.listOrganizations(fakeHttpRequest(null), undefined, undefined),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );
  // Controller com token do dono funciona end-to-end (HTTP).
  const created = await controller.createOrganization(
    fakeHttpRequest(ownerToken(tokenService)),
    CONDO_BODY,
  );
  assert.equal(created.slug, 'residencial-vista-alegre');
  const listed = await controller.listOrganizations(
    fakeHttpRequest(ownerToken(tokenService)),
    undefined,
    undefined,
  );
  assert.equal(listed.organizations.length, 1);
});

test('13. Dono sem a marca (ou suspenso) perde o painel', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  assert.equal((await adminService.listOrganizations(token)).length, 0);

  users[0].is_global_admin = false;
  await assert.rejects(
    () => adminService.listOrganizations(token),
    InvalidAuthTokenError,
    'marca retirada depois do login',
  );
  users[0].is_global_admin = true;

  users[0].status = 'suspended';
  await assert.rejects(
    () => adminService.listOrganizations(token),
    InvalidAuthTokenError,
    'conta suspensa depois do login',
  );
  users[0].status = 'active';

  // Token forjado com role global_admin para um utilizador comum: 401.
  const forged = tokenService.signAuthToken({
    userId: USER_A,
    tenantId: null,
    role: 'global_admin',
  });
  await assert.rejects(
    () => adminService.listOrganizations(forged),
    InvalidAuthTokenError,
  );
});

test('14. Contagens do resumo usam unidades e moradores reais', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const org = await adminService.createOrganization(token, CONDO_BODY);
  store.units.push(
    { tenant_id: org.id, status: 'active' },
    { tenant_id: org.id, status: 'active' },
    { tenant_id: org.id, status: 'inactive' },
  );
  store.memberships.push(
    { tenant_id: org.id, role: 'resident', status: 'active' },
    { tenant_id: org.id, role: 'resident_owner', status: 'active' },
    { tenant_id: org.id, role: 'syndic', status: 'active' },
    { tenant_id: org.id, role: 'resident', status: 'revoked' },
  );
  const detail = await adminService.getOrganization(token, org.id);
  assert.equal(detail.unitCount, 2);
  assert.equal(detail.residentCount, 2);
});

test('15. Imagens do imóvel: data URL aceite; prefixo inválido e tamanho dão 400', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  // Data URL de imagem (upload do dispositivo, comprimida no navegador).
  const dataUrl = `data:image/jpeg;base64,${'A'.repeat(1000)}`;
  const created = await adminService.createOrganization(token, {
    ...CONDO_BODY,
    logoUrl: dataUrl,
  });
  assert.equal(created.logoUrl, dataUrl);

  // URL http/https continua a funcionar.
  const createdHttp = await adminService.createOrganization(token, {
    ...CONDO_BODY,
    name: 'Residencial Vista Bela',
    logoUrl: 'https://exemplo.local/logo.png',
  });
  assert.equal(createdHttp.logoUrl, 'https://exemplo.local/logo.png');

  // Prefixos inválidos dão 400 (nunca gravar texto arbitrário nestas colunas).
  const invalidCases = [
    [{ ...CONDO_BODY, logoUrl: 'ftp://exemplo.local/logo.png' }, 'esquema ftp'],
    [{ ...CONDO_BODY, logoUrl: 'javascript:alert(1)' }, 'esquema javascript'],
    [{ ...CONDO_BODY, logoUrl: 'data:text/plain;base64,SGVsbG8=' }, 'data URL não-imagem'],
    [{ ...CONDO_BODY, logoUrl: 'data:image/svg+xml;base64,PHN2Zz4=' }, 'SVG não aceite'],
    [{ ...CONDO_BODY, entrancePhotoUrl: 'data:image/bmp;base64,AAAA' }, 'BMP não aceite'],
    [
      { ...CONDO_BODY, logoUrl: `data:image/png;base64,${'A'.repeat(300001)}` },
      'data URL acima de 300000 caracteres',
    ],
    [{ ...CONDO_BODY, address: 'A'.repeat(501) }, 'endereço continua limitado a 500'],
  ];
  for (const [body, label] of invalidCases) {
    await assert.rejects(
      () => adminService.createOrganization(token, body),
      (error) => {
        assert.equal(error.status, 400, label);
        return true;
      },
      label,
    );
  }

  // Na atualização vale a mesma regra: data URL válida grava, prefixo inválido dá 400.
  const updated = await adminService.updateOrganization(token, created.id, {
    entrancePhotoUrl: 'data:image/png;base64,AAAA',
  });
  assert.equal(updated.entrancePhotoUrl, 'data:image/png;base64,AAAA');
  await assert.rejects(
    () =>
      adminService.updateOrganization(token, created.id, {
        entrancePhotoUrl: 'ftp://exemplo.local/entrada.jpg',
      }),
    (error) => {
      assert.equal(error.status, 400);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Remover membro pelo dono (qualquer papel, com auditoria)
// ---------------------------------------------------------------------------

const MEMBER_ADMIN_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11';
const MEMBER_ADMIN_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12';
const MEMBER_RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13';
const MEMBERSHIP_ADMIN_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab11';
const MEMBERSHIP_ADMIN_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab12';
const MEMBERSHIP_RESIDENT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab13';
const MEMBERSHIP_OWNER_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab14';

async function stackWithMembers() {
  const users = makeUsers();
  users.push(
    { id: MEMBER_ADMIN_1, full_name: 'Ana Admin', email: 'ana@moravoz.local', status: 'active', is_global_admin: false },
    { id: MEMBER_ADMIN_2, full_name: 'Beto Admin', email: 'beto@moravoz.local', status: 'active', is_global_admin: false },
    { id: MEMBER_RESIDENT, full_name: 'Maria Moradora', email: 'maria@moravoz.local', status: 'active', is_global_admin: false },
  );
  const store = emptyStore();
  const stack = await makeAdminStack(users, store);
  const token = ownerToken(stack.tokenService);
  const org = await stack.adminService.createOrganization(token, CONDO_BODY);
  store.memberships.push(
    { id: MEMBERSHIP_ADMIN_1, tenant_id: org.id, user_id: MEMBER_ADMIN_1, role: 'org_admin', unit_id: null, status: 'active' },
    { id: MEMBERSHIP_ADMIN_2, tenant_id: org.id, user_id: MEMBER_ADMIN_2, role: 'org_admin', unit_id: null, status: 'active' },
    { id: MEMBERSHIP_RESIDENT_1, tenant_id: org.id, user_id: MEMBER_RESIDENT, role: 'resident', unit_id: null, status: 'active' },
  );
  return { ...stack, users, token, org };
}

test('16. Dono lista membros e remove administrador: vínculo revoked, convite pendente revogado, auditoria registada', async () => {
  const { adminService, token, org, store } = await stackWithMembers();
  store.invitations.push({
    id: 'inv-admin-pendente',
    tenant_id: org.id,
    user_id: MEMBER_ADMIN_1,
    role: 'org_admin',
    status: 'pending',
  });
  const members = await adminService.listOrganizationMembers(token, org.id);
  assert.ok(members.some((m) => m.membershipId === MEMBERSHIP_ADMIN_1));

  const auditBefore = store.audit.length;
  const result = await adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_ADMIN_1);
  assert.equal(result.removed, true);
  assert.equal(result.alreadyRemoved, false);
  assert.equal(result.role, 'org_admin');
  assert.equal(store.memberships.find((m) => m.id === MEMBERSHIP_ADMIN_1).status, 'revoked');
  assert.equal(store.invitations[0].status, 'revoked');
  assert.equal(store.audit.length, auditBefore + 1);
  const entry = store.audit[store.audit.length - 1];
  assert.equal(entry.category, 'remove');
  assert.equal(entry.entity_id, org.id);
  assert.match(entry.details, /Ana Admin/);

  const after = await adminService.listOrganizationMembers(token, org.id);
  assert.ok(after.every((m) => m.membershipId !== MEMBERSHIP_ADMIN_1));

  const again = await adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_ADMIN_1);
  assert.equal(again.alreadyRemoved, true);
  assert.equal(store.audit.length, auditBefore + 1, 'repetir não duplica auditoria');
});

test('17. Dono não remove o último org_admin ativo (409) nem o próprio vínculo (403)', async () => {
  const { adminService, token, org, store } = await stackWithMembers();
  await adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_ADMIN_2);
  await assert.rejects(
    () => adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_ADMIN_1),
    (error) => error.status === 409,
  );
  assert.equal(store.memberships.find((m) => m.id === MEMBERSHIP_ADMIN_1).status, 'active');

  store.memberships.push({
    id: MEMBERSHIP_OWNER_1,
    tenant_id: org.id,
    user_id: OWNER_ID,
    role: 'org_admin',
    unit_id: null,
    status: 'active',
  });
  await assert.rejects(
    () => adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_OWNER_1),
    (error) => error.status === 403,
  );
});

test('18. Dono remove morador; vínculo de outro imóvel/inexistente/malformado responde 404; token de tenant 401', async () => {
  const { adminService, tokenService, token, org, store } = await stackWithMembers();
  const other = await adminService.createOrganization(token, {
    ...CONDO_BODY,
    name: 'Residencial Outro',
  });
  await assert.rejects(
    () => adminService.removeOrganizationMember(token, other.id, MEMBERSHIP_RESIDENT_1),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.removeOrganizationMember(token, org.id, 'nao-e-um-uuid'),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.removeOrganizationMember(token, 'nao-e-um-uuid', MEMBERSHIP_RESIDENT_1),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.removeOrganizationMember(tenantToken(tokenService), org.id, MEMBERSHIP_RESIDENT_1),
    InvalidAuthTokenError,
  );
  const result = await adminService.removeOrganizationMember(token, org.id, MEMBERSHIP_RESIDENT_1);
  assert.equal(result.role, 'resident');
  assert.equal(store.memberships.find((m) => m.id === MEMBERSHIP_RESIDENT_1).status, 'revoked');
});

test('19. Restaurar imóvel arquivado: volta a ativo, aparece na lista e fica no Relatório', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminService.createOrganization(token, CONDO_BODY);
  await adminService.removeOrganization(token, created.id);
  assert.equal((await adminService.listOrganizations(token)).length, 0);

  const restored = await adminService.restoreOrganization(token, created.id);
  assert.equal(restored.id, created.id);
  assert.equal(restored.status, 'active');
  const list = await adminService.listOrganizations(token);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'active');

  const edits = await adminService.listAuditLog(token, 'edit');
  const restoreEntry = edits.find((e) => e.action === 'organization_updated');
  assert.ok(restoreEntry, 'restauro registado na auditoria');
  assert.equal(restoreEntry.entityId, created.id);
  assert.match(restoreEntry.details, /restaurado do arquivo/);
});

test('20. Restaurar: ativo ou suspenso é 409, inexistente/malformado é 404, token de tenant é 401', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService } = await makeAdminStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminService.createOrganization(token, CONDO_BODY);

  // Já ativo: 409 honesto (não é idempotente).
  await assert.rejects(
    () => adminService.restoreOrganization(token, created.id),
    (error) => error.status === 409,
  );
  // Suspenso também não restaura.
  store.organizations[0].status = 'suspended';
  await assert.rejects(
    () => adminService.restoreOrganization(token, created.id),
    (error) => error.status === 409,
  );
  store.organizations[0].status = 'archived';

  await assert.rejects(
    () =>
      adminService.restoreOrganization(
        token,
        '99999999-9999-4999-8999-999999999999',
      ),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => adminService.restoreOrganization(token, 'nao-e-um-uuid'),
    (error) => error.status === 404,
  );
  // Só o dono restaura: token de tenant é 401 e nada muda.
  await assert.rejects(
    () =>
      adminService.restoreOrganization(tenantToken(tokenService), created.id),
    InvalidAuthTokenError,
  );
  assert.equal(store.organizations[0].status, 'archived');
});
