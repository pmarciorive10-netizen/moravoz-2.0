import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';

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
import { GuestService } from '../dist/core/guest/guest.service.js';
import { hashInvitationToken } from '../dist/core/guest/guest-token.js';
import { GateService } from '../dist/core/gate/gate.service.js';
import { AccessCodeService } from '../dist/core/access-codes/access-code.service.js';
import { AccessCodeController } from '../dist/core/access-codes/access-code.controller.js';
import { AccessCodeRateLimiter } from '../dist/core/access-codes/access-code-rate-limiter.js';
import { validateCreateAccessCodeInput, validateUpdateAccessCodeInput } from '../dist/core/access-codes/access-code.types.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const UNIT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const UNIT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const USER_DEPENDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02';
const USER_RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03';
const USER_DOORMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04';
const OWNER_EMAIL = 'dono@moravoz.local';
const SEASONAL_TOKEN = 'convite-fixo-casa-praia-azul-0123456789abcdef';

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
    { id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL, status: 'active', is_global_admin: true },
    { id: USER_OWNER, full_name: 'João Dono da Casa', email: 'joao@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_DEPENDENT, full_name: 'Filho Dependente', email: 'filho@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_RESIDENT, full_name: 'Maria Moradora', email: 'maria@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_DOORMAN, full_name: 'José Porteiro', email: 'jose@moravoz.local', status: 'active', is_global_admin: false },
  ];
}

function emptyStore() {
  return {
    organizations: [],
    units: [],
    memberships: [],
    invitations: [],
    accessCodes: [],
    devices: [],
    audit: [],
    gateLogs: [],
  };
}

function futureIso(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function pastIso(hours) {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

/**
 * Semeia uma casa de temporada completa no store: imóvel, unidade
 * única, módulo do portão e convite fixo aprovado (o QR da casa).
 * É o ponto de partida dos testes de abertura por senha.
 */
function seedSeasonalHouse(store, nextId, nowIso) {
  const stamp = nowIso();
  store.organizations.push({
    id: TENANT_A,
    name: 'Casa Praia Azul',
    slug: 'casa-praia-azul',
    document_number: null,
    organization_type: 'seasonal_house',
    status: 'active',
    timezone: 'America/Sao_Paulo',
    logo_url: null,
    address: 'Av. Beira-Mar, 2200 · Ubatuba, SP',
    latitude: null,
    longitude: null,
    plan: 'basic',
    entrance_photo_url: null,
    declared_unit_count: 1,
    created_at: stamp,
    updated_at: stamp,
  });
  store.units.push({
    id: UNIT_A,
    tenant_id: TENANT_A,
    code: 'UNICA',
    block_label: null,
    floor_label: null,
    unit_type: 'house',
    status: 'active',
    created_at: stamp,
    updated_at: stamp,
  });
  store.devices.push({
    id: 'dev-1',
    tenant_id: TENANT_A,
    name: 'Portão principal · ESP32',
    device_code: 'MV-ESP32-0001',
    hardware_uid: 'AA:BB:CC:DD:EE:01',
    device_type: 'esp32_relay',
    activation_type: 'dry_contact_pulse',
    relay_channel: 1,
    pulse_duration_ms: 1000,
    mqtt_client_id: 'mv.11111111.MV-ESP32-0001',
    mqtt_topic_prefix: `moravoz/${TENANT_A}/devices/MV-ESP32-0001`,
    firmware_version: null,
    wifi_ssid: null,
    status: 'provisioning',
    last_seen_at: null,
    created_at: stamp,
    updated_at: stamp,
  });
  store.invitations.push({
    id: nextId(),
    tenant_id: TENANT_A,
    unit_id: UNIT_A,
    invited_email: OWNER_EMAIL,
    invited_full_name: 'Dono Teste',
    target_role: 'resident_owner',
    status: 'approved',
    activation_token_hash: hashInvitationToken(SEASONAL_TOKEN),
    invited_by_user_id: OWNER_ID,
    invited_by_membership_id: 'mem-owner-1',
    expires_at: new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000).toISOString(),
    is_fixed_seasonal_invitation: true,
    created_at: stamp,
  });
}

/**
 * Handlers das consultas de senhas de acesso (`-- access-code:*`),
 * partilhados pelos dois pools falsos (o global e o de tenant).
 */
function handleAccessCodeQuery(store, nextId, nowIso, text, params) {
  if (text.includes('access-code:list-active-for-unit')) {
    const [tenantId, unitId] = params;
    const now = Date.now();
    const rows = store.accessCodes
      .filter(
        (c) =>
          c.tenant_id === tenantId &&
          c.unit_id === unitId &&
          c.status === 'active' &&
          new Date(c.valid_from).getTime() <= now &&
          new Date(c.valid_until).getTime() >= now,
      )
      .sort((a, b) => b.seq - a.seq)
      .map((c) => ({ id: c.id, code_hash: c.code_hash }));
    return { rows, rowCount: rows.length };
  }
  if (text.includes('access-code:list-active-hashes-for-unit')) {
    const [tenantId, unitId] = params;
    const rows = store.accessCodes
      .filter(
        (c) => c.tenant_id === tenantId && c.unit_id === unitId && c.status === 'active',
      )
      .map((c) => ({ id: c.id, code_hash: c.code_hash }));
    return { rows, rowCount: rows.length };
  }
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
  // A auditoria vem ANTES de `access-code:insert`: o marcador
  // `access-code:insert-audit-log` contém `access-code:insert`.
  if (text.includes('access-code:actor-name')) {
    return { rows: [{ full_name: 'Dono Teste' }], rowCount: 1 };
  }
  if (text.includes('access-code:insert-audit-log')) {
    const [
      actor_user_id,
      actor_name,
      category,
      action,
      entity_id,
      entity_name,
      details,
    ] = params;
    store.audit.push({
      id: nextId(),
      actor_user_id,
      actor_name,
      actor_role: 'global_admin',
      category,
      action,
      entity_type: 'access_code',
      entity_id,
      entity_name,
      details,
      created_at: nowIso(),
    });
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('access-code:insert')) {
    const [tenant_id, unit_id, code_hash, label, kind, valid_from, valid_until, created_by] = params;
    const stamp = nowIso();
    const code = {
      id: nextId(),
      seq: store.accessCodes.length + 1,
      tenant_id,
      unit_id,
      code_hash,
      label,
      kind,
      valid_from,
      valid_until,
      status: 'active',
      created_by,
      created_at: stamp,
      updated_at: stamp,
      last_used_at: null,
      use_count: 0,
    };
    store.accessCodes.push(code);
    return { rows: [{ ...code }], rowCount: 1 };
  }
  if (text.includes('access-code:mark-used')) {
    const [tenantId, id] = params;
    const code = store.accessCodes.find((c) => c.tenant_id === tenantId && c.id === id);
    if (!code) {
      return { rows: [], rowCount: 0 };
    }
    code.last_used_at = nowIso();
    code.use_count += 1;
    code.updated_at = code.last_used_at;
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('access-code:list-org-units')) {
    const [tenantId] = params;
    const rows = store.units
      .filter((u) => u.tenant_id === tenantId && u.status === 'active')
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
      .map((u) => ({ id: u.id, code: u.code }));
    return { rows, rowCount: rows.length };
  }
  // Antes de `access-code:list`: o marcador das entradas contém-no.
  if (text.includes('access-code:list-seasonal-entries')) {
    const [tenantId, limit] = params;
    const rows = store.gateLogs
      .filter(
        (g) => g.tenant_id === tenantId && g.event_stage === 'command_dispatch',
      )
      .sort((a, b) =>
        a.executed_at === b.executed_at
          ? (a.id < b.id ? 1 : -1)
          : (a.executed_at < b.executed_at ? 1 : -1),
      )
      .slice(0, limit)
      .map((g) => {
        const device = store.devices.find(
          (d) => d.tenant_id === g.tenant_id && d.id === g.gate_device_id,
        );
        const actor = (store.users ?? []).find(
          (u) => u.id === g.triggered_by_user_id,
        );
        return {
          id: g.id,
          executed_at: g.executed_at,
          trigger_source: g.trigger_source,
          result: g.result,
          result_code: g.result_code ?? null,
          gate_device_id: g.gate_device_id,
          gate_device_name: device ? device.name : null,
          gate_device_code: device ? device.device_code : null,
          triggered_by_user_id: g.triggered_by_user_id ?? null,
          actor_name: actor ? actor.full_name : null,
          call_session_id: g.call_session_id ?? null,
        };
      });
    return { rows, rowCount: rows.length };
  }
  if (text.includes('access-code:get-for-update')) {
    const [tenantId, codeId] = params;
    const code = store.accessCodes.find(
      (c) => c.tenant_id === tenantId && c.id === codeId,
    );
    if (!code) {
      return { rows: [], rowCount: 0 };
    }
    const unit = store.units.find((u) => u.id === code.unit_id);
    return {
      rows: [{ ...code, unit_code: unit ? unit.code : '' }],
      rowCount: 1,
    };
  }
  if (text.includes('access-code:update')) {
    const [tenantId, codeId, label, kind, valid_from, valid_until] = params;
    const code = store.accessCodes.find(
      (c) => c.tenant_id === tenantId && c.id === codeId && c.status === 'active',
    );
    if (!code) {
      return { rows: [], rowCount: 0 };
    }
    code.label = label;
    code.kind = kind;
    code.valid_from = valid_from;
    code.valid_until = valid_until;
    code.updated_at = nowIso();
    return { rows: [{ ...code }], rowCount: 1 };
  }
  if (text.includes('access-code:list')) {
    const [tenantId] = params;
    const rows = store.accessCodes
      .filter((c) => c.tenant_id === tenantId)
      .sort((a, b) => b.seq - a.seq)
      .map((c) => {
        const unit = store.units.find((u) => u.id === c.unit_id);
        return { ...c, unit_code: unit ? unit.code : '' };
      });
    return { rows, rowCount: rows.length };
  }
  if (text.includes('access-code:revoke')) {
    const [tenantId, codeId] = params;
    const code = store.accessCodes.find(
      (c) => c.tenant_id === tenantId && c.id === codeId && c.status === 'active',
    );
    if (!code) {
      return { rows: [], rowCount: 0 };
    }
    code.status = 'revoked';
    code.updated_at = nowIso();
    return { rows: [{ ...code }], rowCount: 1 };
  }
  if (text.includes('access-code:get-unit')) {
    const [tenantId, unitId] = params;
    const onlyActive = text.includes("status = 'active'");
    const unit = store.units.find(
      (u) =>
        u.tenant_id === tenantId &&
        u.id === unitId &&
        (!onlyActive || u.status === 'active'),
    );
    if (!unit) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [{ id: unit.id, code: unit.code }], rowCount: 1 };
  }
  if (text.includes('access-code:require-active-organization')) {
    const [id] = params;
    const org = store.organizations.find((o) => o.id === id);
    if (!org) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [{ id: org.id, name: org.name, status: org.status }], rowCount: 1 };
  }
  return null;
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`:
 * operações públicas de convidados, painel do dono e senhas de acesso.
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
    return {
      ...org,
      unit_count: unitCount,
      resident_count: residentCount,
      device_count: deviceCount,
      online_device_count: onlineDeviceCount,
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

        const accessCode = handleAccessCodeQuery(store, nextId, nowIso, text, params);
        if (accessCode) {
          return accessCode;
        }

        // Resolução do convite (GuestService.lookupUsableInvitation /
        // findInvitationByToken): hash do token -> convite + imóvel + unidade.
        if (text.includes('FROM moravoz_core.unit_invitations')) {
          const [tokenHash] = params;
          const invitation = store.invitations.find(
            (i) => i.activation_token_hash === tokenHash,
          );
          if (!invitation) {
            return { rows: [], rowCount: 0 };
          }
          const org = store.organizations.find((o) => o.id === invitation.tenant_id);
          const unit = store.units.find((u) => u.id === invitation.unit_id);
          if (!org || !unit) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                invitation_id: invitation.id,
                tenant_id: invitation.tenant_id,
                unit_id: invitation.unit_id,
                status: invitation.status,
                expires_at: invitation.expires_at,
                organization_name: org.name,
                organization_slug: org.slug,
                organization_type: org.organization_type,
                unit_code: unit.code,
                unit_block: unit.block_label,
              },
            ],
            rowCount: 1,
          };
        }

        // Primeiro dispositivo do condomínio (GateService).
        if (text.includes('gate:first-device')) {
          const [tenantId] = params;
          const device = store.devices
            .filter(
              (d) =>
                d.tenant_id === tenantId &&
                ['active', 'provisioning'].includes(d.status),
            )
            .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))[0];
          if (!device) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [
              {
                id: device.id,
                device_code: device.device_code,
                relay_channel: device.relay_channel,
                pulse_duration_ms: device.pulse_duration_ms,
                status: device.status,
              },
            ],
            rowCount: 1,
          };
        }
        if (text.includes('gate:insert-access-log')) {
          const [
            tenant_id,
            command_id,
            gate_device_id,
            trigger_source,
            triggered_by_user_id,
            triggered_by_membership_id,
            call_session_id,
            qr_call_point_id,
            relay_channel,
            pulse_duration_ms,
            result,
            result_code,
          ] = params;
          store.gateLogs.push({
            tenant_id,
            command_id,
            gate_device_id,
            trigger_source,
            triggered_by_user_id,
            triggered_by_membership_id,
            call_session_id,
            qr_call_point_id,
            relay_channel,
            pulse_duration_ms,
            result,
            result_code,
            executed_at: nowIso(),
          });
          return { rows: [], rowCount: 1 };
        }

        // Contacto do dono (e-mail + nome) para o convite fixo.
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
        if (text.includes('admin:actor-name')) {
          const [userId] = params;
          const user = users.find((u) => u.id === userId);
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
        if (text.includes('admin:get-organization')) {
          const [id] = params;
          const org = store.organizations.find((o) => o.id === id);
          if (!org) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [orgRow(org)], rowCount: 1 };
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
        if (text.includes('admin:list-org-units')) {
          const [tenantId] = params;
          const rows = store.units
            .filter((u) => u.tenant_id === tenantId && u.status === 'active')
            .sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
            .map((u) => ({ id: u.id }));
          return { rows, rowCount: rows.length };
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
          const invitation = {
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
          };
          store.invitations.push(invitation);
          return { rows: [], rowCount: 1 };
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
          store.audit.push({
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
          });
          return { rows: [], rowCount: 1 };
        }
        if (text.includes('admin:list-audit-log')) {
          const [category, limit] = params;
          const rows = store.audit
            .filter((e) => category === null || e.category === category)
            .sort((a, b) => b.seq - a.seq)
            .slice(0, limit);
          return { rows, rowCount: rows.length };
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

/**
 * Pool em memória que simula o pool comum `moravoz_app` (tenant):
 * validação do vínculo da sessão e senhas do próprio condomínio.
 */
function createFakeAppPool(store) {
  let seq = 0;
  const nowIso = () => {
    seq += 1;
    return new Date(Date.now() + seq).toISOString();
  };
  let idCounter = 1000;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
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
        if (state.scope !== 'tenant') {
          return { rows: [], rowCount: 0 };
        }

        const accessCode = handleAccessCodeQuery(store, nextId, nowIso, text, params);
        if (accessCode) {
          return accessCode;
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
          if (!membership) {
            return { rows: [], rowCount: 0 };
          }
          const org = store.organizations.find((o) => o.id === tenantId);
          if (!org || org.status !== 'active') {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [{ unit_id: membership.unit_id }], rowCount: 1 };
        }
        throw new Error(`SQL inesperado (pool app): ${text}`);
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

async function makeStack(users, store, rateLimiter) {
  store.users = users;
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const appPool = createFakeAppPool(store);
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
  const guestService = new GuestService(dbAccess, authSessionService);
  const publisherStub = {
    publishGateCommand: async () => ({
      published: false,
      reason: 'mqtt_not_configured',
    }),
  };
  const gateService = new GateService(dbAccess, authSessionService, publisherStub);
  const limiter = rateLimiter ?? new AccessCodeRateLimiter();
  const accessCodeService = new AccessCodeService(
    dbAccess,
    authSessionService,
    guestService,
    gateService,
    limiter,
  );
  const accessCodeController = new AccessCodeController(accessCodeService);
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
  const guard = new JwtAuthGuard(tokenService);
  return {
    tokenService,
    authSessionService,
    guestService,
    gateService,
    accessCodeService,
    accessCodeController,
    adminService,
    adminController,
    guard,
    store,
    nextId: globalAdminPool.nextId,
    nowIso: globalAdminPool.nowIso,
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

const CODE_BODY = {
  label: 'Estadia 12–19 dez · Família Duarte',
  kind: 'guest',
  validFrom: pastIso(1),
  validUntil: futureIso(24 * 7),
};
test('1. AccessCodeRateLimiter: 5 tentativas por IP e por convite, depois 429', () => {
  const limiter = new AccessCodeRateLimiter();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    limiter.check('203.0.113.10', SEASONAL_TOKEN);
  }
  assert.throws(
    () => limiter.check('203.0.113.10', SEASONAL_TOKEN),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'sexta tentativa do mesmo IP é 429',
  );
  // O mesmo convite, a partir de outro IP, também está bloqueado
  // (o limite por convite é independente do IP).
  assert.throws(
    () => limiter.check('203.0.113.99', SEASONAL_TOKEN),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'limite por convite bloqueia outros IPs',
  );
  // Outro convite, a partir de outro IP, não é afetado.
  limiter.check('203.0.113.99', 'outro-convite-0123456789abcdef');
});

test('2. validateCreateAccessCodeInput: válido e casos inválidos', () => {
  const valid = validateCreateAccessCodeInput(CODE_BODY);
  assert.equal(valid.label, 'Estadia 12–19 dez · Família Duarte');
  assert.equal(valid.kind, 'guest');
  assert.equal(valid.unitId, null);
  assert.ok(valid.validFrom instanceof Date);
  assert.ok(valid.validUntil > valid.validFrom);

  const cases = [
    [{ ...CODE_BODY, kind: 'master' }, 'tipo inválido'],
    [{ ...CODE_BODY, kind: 'guest', validFrom: futureIso(5), validUntil: futureIso(1) }, 'fim antes do início'],
    [{ ...CODE_BODY, validFrom: futureIso(1), validUntil: futureIso(1) }, 'fim igual ao início'],
    [{ ...CODE_BODY, validFrom: 'não-data' }, 'data inválida'],
    [{ ...CODE_BODY, label: 'A' }, 'rótulo curto'],
    [{ ...CODE_BODY, label: 'x'.repeat(81) }, 'rótulo longo'],
    [{ ...CODE_BODY, unitId: 42 }, 'unitId não é texto'],
    [null, 'corpo ausente'],
  ];
  for (const [body, label] of cases) {
    assert.throws(
      () => validateCreateAccessCodeInput(body),
      (error) => error.status === 400,
      label,
    );
  }
});

test('3. Dono cria senha na casa de temporada: unidade única implícita, senha de 6 dígitos, hash scrypt', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  const { tokenService, accessCodeService, adminService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const created = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, CODE_BODY);
  assert.match(created.code, /^\d{6}$/);
  assert.equal(created.label, CODE_BODY.label);
  assert.equal(created.kind, 'guest');
  assert.equal(created.status, 'active');
  assert.equal(created.organizationId, TENANT_A);
  assert.equal(created.unitId, UNIT_A);
  assert.equal(created.unitCode, 'UNICA');
  assert.equal(created.useCount, 0);
  assert.equal(created.lastUsedAt, null);
  assert.ok(created.id);
  assert.ok(created.createdAt);

  // Só o hash fica guardado, no formato scrypt das senhas de login.
  assert.equal(store.accessCodes.length, 1);
  assert.match(
    store.accessCodes[0].code_hash,
    /^scrypt\$v=1\$N=16384\$r=8\$p=1\$/,
  );
  assert.notEqual(store.accessCodes[0].code_hash, created.code);

  // A listagem devolve a vista SEM a senha em claro.
  const listed = await accessCodeService.listAccessCodesForOwner(token, TENANT_A);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);
  assert.equal('code' in listed[0], false);

  // A criação ficou no Relatório do painel.
  const events = await adminService.listAuditLog(token, 'add');
  const codeEvent = events.find((e) => e.action === 'access_code_created');
  assert.ok(codeEvent);
  assert.equal(codeEvent.entityType, 'access_code');
  assert.equal(codeEvent.entityId, created.id);
  assert.match(codeEvent.details, /Casa Praia Azul/);
  assert.match(codeEvent.details, /UNICA/);
});

test('4. Dono cria senha: unidade explícita, erros 400/404 e token de tenant é 401', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  store.units.push({
    id: UNIT_A2,
    tenant_id: TENANT_A,
    code: 'CASA-2',
    block_label: null,
    floor_label: null,
    unit_type: 'house',
    status: 'active',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const { tokenService, accessCodeService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  // Com duas unidades e sem unitId: 400.
  await assert.rejects(
    () => accessCodeService.createAccessCodeForOwner(token, TENANT_A, CODE_BODY),
    (error) => error.status === 400,
  );
  // Unidade explícita funciona.
  const created = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, {
    ...CODE_BODY,
    unitId: UNIT_A2,
    kind: 'visitor',
    label: 'Visitante da estadia',
  });
  assert.equal(created.unitId, UNIT_A2);
  assert.equal(created.unitCode, 'CASA-2');
  assert.equal(created.kind, 'visitor');
  // Unidade inexistente: 404.
  await assert.rejects(
    () =>
      accessCodeService.createAccessCodeForOwner(token, TENANT_A, {
        ...CODE_BODY,
        unitId: '00000000-0000-4000-8000-000000000099',
      }),
    (error) => error.status === 404,
  );
  // Imóvel inexistente: 404.
  await assert.rejects(
    () =>
      accessCodeService.createAccessCodeForOwner(
        token,
        '00000000-0000-4000-8000-000000000099',
        CODE_BODY,
      ),
    (error) => error.status === 404,
  );
  // Token de tenant não abre o painel do dono.
  const tenant = tenantToken(tokenService, USER_OWNER, TENANT_A, 'resident_owner', UNIT_A);
  await assert.rejects(
    () => accessCodeService.createAccessCodeForOwner(tenant, TENANT_A, CODE_BODY),
    InvalidAuthTokenError,
  );
  assert.equal(store.accessCodes.length, 1);
});

test('5. Abertura com a senha certa: device_offline honesto, log com origem guest_access_code, uso registado', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  const { tokenService, accessCodeService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const created = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, CODE_BODY);
  const opened = await accessCodeService.openWithAccessCode(
    SEASONAL_TOKEN,
    created.code,
    '203.0.113.10',
  );
  assert.equal(opened.opened, true);
  assert.equal(opened.status, 'device_offline');
  assert.equal(opened.result, 'device_offline');
  assert.equal(opened.resultCode, 'device_offline_no_mqtt');
  assert.equal(opened.gateDeviceId, 'dev-1');
  assert.equal(opened.deviceCode, 'MV-ESP32-0001');
  assert.equal(opened.callSessionId, null);
  assert.match(opened.message, /não abriu/);

  // O comando ficou na auditoria append-only com a origem da senha.
  assert.equal(store.gateLogs.length, 1);
  const log = store.gateLogs[0];
  assert.equal(log.trigger_source, 'guest_access_code');
  assert.equal(log.command_id, opened.commandId);
  assert.equal(log.result, 'device_offline');
  assert.equal(log.triggered_by_user_id, null);
  assert.equal(log.triggered_by_membership_id, null);
  assert.equal(log.call_session_id, null);

  // O uso da senha ficou registado.
  const listed = await accessCodeService.listAccessCodesForOwner(token, TENANT_A);
  assert.equal(listed[0].useCount, 1);
  assert.ok(listed[0].lastUsedAt);
});

test('6. Senha errada, expirada, revogada e convite inválido: 401/404 genéricos, sem enumeração', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  const { tokenService, accessCodeService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const good = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, CODE_BODY);
  const expired = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, {
    label: 'Estadia passada',
    kind: 'guest',
    validFrom: pastIso(48),
    validUntil: pastIso(24),
  });
  const revoked = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, {
    label: 'Estadia cancelada',
    kind: 'visitor',
    validFrom: pastIso(1),
    validUntil: futureIso(24),
  });
  await accessCodeService.revokeAccessCodeForOwner(token, TENANT_A, revoked.id);

  const wrongCode = good.code === '000000' ? '000001' : '000000';
  const attempts = [
    [SEASONAL_TOKEN, wrongCode, 'senha errada', '203.0.113.11'],
    [SEASONAL_TOKEN, expired.code, 'senha expirada', '203.0.113.12'],
    [SEASONAL_TOKEN, revoked.code, 'senha revogada', '203.0.113.13'],
  ];
  for (const [invitationToken, code, label, ip] of attempts) {
    await assert.rejects(
      () => accessCodeService.openWithAccessCode(invitationToken, code, ip),
      (error) => {
        assert.equal(error.status, 401, label);
        assert.equal(error.message, 'Código inválido ou expirado.', label);
        return true;
      },
      label,
    );
  }
  // Convite inválido/expirado: 404 genérico, igual ao fluxo guest.
  await assert.rejects(
    () => accessCodeService.openWithAccessCode('convite-inexistente-0123456789', good.code, '203.0.113.50'),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.message, 'Convite inválido ou expirado.');
      return true;
    },
  );
  // Nenhuma tentativa falhada abriu o portão nem marcou uso.
  assert.equal(store.gateLogs.length, 0);
  const listed = await accessCodeService.listAccessCodesForOwner(token, TENANT_A);
  assert.ok(listed.every((c) => c.useCount === 0));
});

test('7. Rate limit na abertura: 5 tentativas erradas e a 6ª é 429 (por IP e por convite)', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  const { tokenService, accessCodeService } = await makeStack(users, store);
  const token = ownerToken(tokenService);
  const created = await accessCodeService.createAccessCodeForOwner(token, TENANT_A, CODE_BODY);
  const wrongCode = created.code === '000000' ? '000001' : '000000';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      () => accessCodeService.openWithAccessCode(SEASONAL_TOKEN, wrongCode, '203.0.113.10'),
      (error) => error.status === 401,
      `tentativa ${attempt + 1} é 401`,
    );
  }
  await assert.rejects(
    () => accessCodeService.openWithAccessCode(SEASONAL_TOKEN, wrongCode, '203.0.113.10'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'sexta tentativa do mesmo IP é 429',
  );
  // O mesmo convite, de outro IP, também está bloqueado.
  await assert.rejects(
    () => accessCodeService.openWithAccessCode(SEASONAL_TOKEN, wrongCode, '203.0.113.20'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'limite por convite bloqueia outro IP',
  );
  assert.equal(store.gateLogs.length, 0);
});

test('8. Gestão no app: resident_owner gere; dependent, resident e doorman recebem 403; isolamento por tenant', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  store.organizations.push({
    id: TENANT_B,
    name: 'Casa da Serra',
    slug: 'casa-da-serra',
    document_number: null,
    organization_type: 'seasonal_house',
    status: 'active',
    timezone: 'America/Sao_Paulo',
    logo_url: null,
    address: null,
    latitude: null,
    longitude: null,
    plan: 'basic',
    entrance_photo_url: null,
    declared_unit_count: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  store.units.push({
    id: UNIT_B,
    tenant_id: TENANT_B,
    code: 'UNICA',
    block_label: null,
    floor_label: null,
    unit_type: 'house',
    status: 'active',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  store.memberships.push(
    { id: 'mem-owner-a', tenant_id: TENANT_A, user_id: USER_OWNER, unit_id: UNIT_A, role: 'resident_owner', status: 'active' },
    { id: 'mem-dep-a', tenant_id: TENANT_A, user_id: USER_DEPENDENT, unit_id: UNIT_A, role: 'dependent', status: 'active' },
    { id: 'mem-res-a', tenant_id: TENANT_A, user_id: USER_RESIDENT, unit_id: UNIT_A, role: 'resident', status: 'active' },
    { id: 'mem-door-a', tenant_id: TENANT_A, user_id: USER_DOORMAN, unit_id: null, role: 'doorman', status: 'active' },
    { id: 'mem-owner-b', tenant_id: TENANT_B, user_id: USER_OWNER, unit_id: UNIT_B, role: 'resident_owner', status: 'active' },
  );
  const { tokenService, accessCodeService } = await makeStack(users, store);

  const ownerA = tenantToken(tokenService, USER_OWNER, TENANT_A, 'resident_owner', UNIT_A);
  const dependent = tenantToken(tokenService, USER_DEPENDENT, TENANT_A, 'dependent', UNIT_A);
  const resident = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const doorman = tenantToken(tokenService, USER_DOORMAN, TENANT_A, 'doorman', null);
  const ownerB = tenantToken(tokenService, USER_OWNER, TENANT_B, 'resident_owner', UNIT_B);

  // resident_owner cria sem unitId (usa a unidade da sessão).
  const created = await accessCodeService.createAccessCodeForMobile(ownerA, CODE_BODY);
  assert.match(created.code, /^\d{6}$/);
  assert.equal(created.unitId, UNIT_A);
  assert.equal(created.organizationId, TENANT_A);

  // dependent, resident e doorman: 403.
  for (const [badToken, label] of [
    [dependent, 'dependent'],
    [resident, 'resident'],
    [doorman, 'doorman'],
  ]) {
    await assert.rejects(
      () => accessCodeService.createAccessCodeForMobile(badToken, CODE_BODY),
      (error) => error instanceof ForbiddenException,
      label,
    );
    await assert.rejects(
      () => accessCodeService.listAccessCodesForMobile(badToken),
      (error) => error instanceof ForbiddenException,
      `listagem por ${label}`,
    );
  }

  // Isolamento: o dono da casa B não vê as senhas da casa A nem cria
  // senha na unidade de A.
  assert.deepEqual(await accessCodeService.listAccessCodesForMobile(ownerB), []);
  await assert.rejects(
    () =>
      accessCodeService.createAccessCodeForMobile(ownerB, {
        ...CODE_BODY,
        unitId: UNIT_A,
      }),
    (error) => error.status === 404,
    'unidade de outro tenant é 404',
  );

  // O dono da casa A lista só as suas e revoga no app.
  const listedA = await accessCodeService.listAccessCodesForMobile(ownerA);
  assert.equal(listedA.length, 1);
  assert.equal(listedA[0].id, created.id);
  const revoked = await accessCodeService.revokeAccessCodeForMobile(ownerA, created.id);
  assert.deepEqual(revoked, { revoked: true });
  assert.deepEqual(await accessCodeService.listAccessCodesForMobile(ownerA), [
    { ...listedA[0], status: 'revoked' },
  ]);
  // Auditoria de tenant (0021): criar e revogar no app registam
  // com ator resident_owner e o tenant da casa.
  const tenantAudit = store.audit.filter((a) => a.tenant_id === TENANT_A);
  assert.deepEqual(
    tenantAudit.map((a) => a.action),
    ['access_code_created', 'access_code_revoked'],
  );
  assert.equal(tenantAudit[0].actor_role, 'resident_owner');
  assert.equal(tenantAudit[0].actor_name, 'João Dono da Casa');
  assert.equal(tenantAudit[0].entity_id, created.id);
  // Segunda revogação: 404.
  await assert.rejects(
    () => accessCodeService.revokeAccessCodeForMobile(ownerA, created.id),
    (error) => error.status === 404,
  );
  // Token do dono não entra nas rotas de tenant.
  await assert.rejects(
    () => accessCodeService.listAccessCodesForMobile(ownerToken(tokenService)),
    InvalidAuthTokenError,
  );
});

test('9. Casa de temporada: criação devolve convite fixo + unidade única; regeneração roda o token; organizationType na página do visitante', async () => {
  const users = makeUsers();
  const store = emptyStore();
  const { tokenService, adminService, adminController, guestService } = await makeStack(users, store);
  const token = ownerToken(tokenService);

  const created = await adminController.createOrganization(fakeHttpRequest(token), {
    name: 'Casa Praia Azul',
    type: 'seasonal_house',
    plan: 'basic',
    address: 'Av. Beira-Mar, 2200 · Ubatuba, SP',
    declaredUnitCount: 1,
  });
  assert.equal(created.type, 'seasonal_house');
  assert.equal(created.unitCount, 1);
  assert.ok(created.seasonalInvitation);
  assert.match(created.seasonalInvitation.token, /^[A-Za-z0-9_-]{16,128}$/);
  assert.equal(
    created.seasonalInvitation.url,
    `/?convite=${created.seasonalInvitation.token}`,
  );

  // A unidade única e o convite fixo ficaram guardados.
  const unit = store.units.find((u) => u.tenant_id === created.id);
  assert.ok(unit);
  assert.equal(unit.code, 'UNICA');
  assert.equal(unit.unit_type, 'house');
  const fixed = store.invitations.find(
    (i) => i.tenant_id === created.id && i.is_fixed_seasonal_invitation === true,
  );
  assert.ok(fixed);
  assert.equal(fixed.status, 'approved');
  assert.equal(fixed.invited_email, OWNER_EMAIL);
  assert.equal(fixed.target_role, 'resident_owner');
  assert.ok(
    new Date(fixed.expires_at).getTime() - Date.now() >
      4 * 365 * 24 * 60 * 60 * 1000,
    'validade de 5 anos',
  );
  // O dono ganhou o vínculo org_admin que emite o convite fixo.
  const ownerMembership = store.memberships.find(
    (m) => m.tenant_id === created.id && m.user_id === OWNER_ID && m.role === 'org_admin',
  );
  assert.ok(ownerMembership);
  assert.equal(ownerMembership.unit_id, null);

  // A página do visitante vê o tipo do imóvel (decide senha vs. chamada).
  const view = await guestService.findInvitationByToken(created.seasonalInvitation.token);
  assert.equal(view.organizationType, 'seasonal_house');
  assert.equal(view.organizationName, 'Casa Praia Azul');
  assert.equal(view.unitCode, 'UNICA');
  assert.equal(view.status, 'approved');

  // Regeneração: novo token, QR antigo deixa de funcionar.
  const renewed = await adminService.createSeasonalInvitation(token, created.id);
  assert.notEqual(renewed.token, created.seasonalInvitation.token);
  assert.equal(renewed.url, `/?convite=${renewed.token}`);
  assert.equal(fixed.status, 'revoked');
  await assert.rejects(
    () => guestService.findInvitationByToken(created.seasonalInvitation.token),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.message, 'Convite inválido ou expirado.');
      return true;
    },
    'token antigo é 404 depois da regeneração',
  );
  const renewedView = await guestService.findInvitationByToken(renewed.token);
  assert.equal(renewedView.organizationType, 'seasonal_house');

  // Condomínio não tem convite fixo: criação devolve null e a
  // regeneração é 400.
  const condo = await adminController.createOrganization(fakeHttpRequest(token), {
    name: 'Residencial Vista Alegre',
    type: 'condominium',
    plan: 'professional',
  });
  assert.equal(condo.seasonalInvitation, null);
  await assert.rejects(
    () => adminService.createSeasonalInvitation(token, condo.id),
    (error) => error.status === 400,
  );
});

test('10. Controller: sem token é 401; abertura pública valida o corpo', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  const { tokenService, accessCodeService, accessCodeController, guard } = await makeStack(users, store);

  assert.throws(
    () => guard.canActivate(fakeExecutionContext(fakeHttpRequest(null))),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );
  await assert.rejects(
    () => accessCodeController.listAccessCodesForMobile(fakeHttpRequest(null)),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );
  await assert.rejects(
    () =>
      accessCodeController.listAccessCodesForOwner(
        fakeHttpRequest(null),
        TENANT_A,
      ),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );

  // Abertura pública pelo controller: corpo sem token é 404 genérico,
  // sem senha é 401 genérico.
  const guestRequest = { ip: '203.0.113.10', headers: {}, socket: {} };
  await assert.rejects(
    () => accessCodeController.openWithAccessCode(guestRequest, { code: '123456' }),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.message, 'Convite inválido ou expirado.');
      return true;
    },
  );
  await assert.rejects(
    () =>
      accessCodeController.openWithAccessCode(guestRequest, {
        invitationToken: SEASONAL_TOKEN,
      }),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.message, 'Código inválido ou expirado.');
      return true;
    },
  );

  // E2E curto pelo controller: dono cria, hóspede abre.
  const token = ownerToken(tokenService);
  const created = await accessCodeController.createAccessCodeForOwner(
    fakeHttpRequest(token),
    TENANT_A,
    CODE_BODY,
  );
  const opened = await accessCodeController.openWithAccessCode(guestRequest, {
    invitationToken: SEASONAL_TOKEN,
    code: created.code,
  });
  assert.equal(opened.opened, true);
  assert.equal(opened.status, 'device_offline');
  const listed = await accessCodeController.listAccessCodesForOwner(
    fakeHttpRequest(token),
    TENANT_A,
  );
  assert.equal(listed.codes.length, 1);
  assert.equal(listed.codes[0].useCount, 1);
});


test('11. PATCH /mobile/access-codes/:codeId: editar/estender, 409 revogada, 404 outro tenant, 400 janela/campos', async () => {
  // Validação pura do corpo do PATCH.
  assert.deepEqual(validateUpdateAccessCodeInput({ label: '  Nova estadia  ' }), {
    label: 'Nova estadia',
  });
  for (const [body, label] of [
    [{}, 'sem campos'],
    [{ desconhecido: 1 }, 'só campos desconhecidos'],
    [{ label: 'x' }, 'rótulo curto'],
    [{ label: '   ' }, 'rótulo vazio'],
    [{ kind: 'master' }, 'tipo inválido'],
    [{ validUntil: 'não-data' }, 'data inválida'],
    [{ validUntil: null }, 'data nula'],
    [null, 'corpo ausente'],
  ]) {
    assert.throws(
      () => validateUpdateAccessCodeInput(body),
      (error) => error.status === 400,
      label,
    );
  }

  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  store.organizations.push({
    id: TENANT_B, name: 'Casa da Serra', slug: 'casa-da-serra',
    document_number: null, organization_type: 'seasonal_house',
    status: 'active', timezone: 'America/Sao_Paulo', logo_url: null,
    address: null, latitude: null, longitude: null, plan: 'basic',
    entrance_photo_url: null, declared_unit_count: 1,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  store.units.push({
    id: UNIT_B, tenant_id: TENANT_B, code: 'UNICA', block_label: null,
    floor_label: null, unit_type: 'house', status: 'active',
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  store.memberships.push(
    { id: 'mem-admin-a', tenant_id: TENANT_A, user_id: USER_OWNER, unit_id: null, role: 'org_admin', status: 'active' },
    { id: 'mem-res-a', tenant_id: TENANT_A, user_id: USER_RESIDENT, unit_id: UNIT_A, role: 'resident', status: 'active' },
    { id: 'mem-owner-b', tenant_id: TENANT_B, user_id: USER_OWNER, unit_id: UNIT_B, role: 'resident_owner', status: 'active' },
  );
  const { tokenService, accessCodeService, accessCodeController } = await makeStack(users, store);
  const manager = tenantToken(tokenService, USER_OWNER, TENANT_A, 'org_admin', null);
  const resident = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const otherTenant = tenantToken(tokenService, USER_OWNER, TENANT_B, 'resident_owner', UNIT_B);

  const created = await accessCodeService.createAccessCodeForMobile(manager, {
    ...CODE_BODY, unitId: UNIT_A,
  });
  const hashBefore = store.accessCodes[0].code_hash;

  // Estender a validade (só validUntil) pelo controller.
  const extendedUntil = futureIso(24 * 21);
  const extended = await accessCodeController.updateAccessCodeForMobile(
    fakeHttpRequest(manager), created.id, { validUntil: extendedUntil },
  );
  assert.equal(extended.id, created.id);
  assert.equal(extended.validUntil, extendedUntil);
  assert.equal(extended.validFrom, created.validFrom);
  assert.equal(extended.label, created.label);
  assert.equal('code' in extended, false, 'PATCH nunca devolve a senha em claro');
  assert.equal(store.accessCodes[0].code_hash, hashBefore, 'hash não muda');

  // Editar rótulo e tipo; a senha original continua a abrir.
  const edited = await accessCodeService.updateAccessCodeForMobile(manager, created.id, {
    label: '  Estadia prolongada · Família Duarte  ', kind: 'visitor',
  });
  assert.equal(edited.label, 'Estadia prolongada · Família Duarte');
  assert.equal(edited.kind, 'visitor');
  const opened = await accessCodeService.openWithAccessCode(
    SEASONAL_TOKEN, created.code, '203.0.113.30',
  );
  assert.equal(opened.opened, true);

  // Janela inválida depois da fusão: 400 (fim antes do início guardado
  // e início depois do fim guardado).
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForMobile(manager, created.id, {
      validUntil: pastIso(2),
    }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForMobile(manager, created.id, {
      validFrom: futureIso(24 * 30),
    }),
    (error) => error.status === 400,
  );
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForMobile(manager, created.id, {}),
    (error) => error.status === 400,
  );

  // Outro tenant e id inexistente/malformado: o mesmo 404, sem revelar.
  for (const [token, codeId, label] of [
    [otherTenant, created.id, 'senha de outro tenant'],
    [manager, '00000000-0000-4000-8000-000000000099', 'id inexistente'],
    [manager, 'não-é-uuid', 'id malformado'],
  ]) {
    await assert.rejects(
      () => accessCodeService.updateAccessCodeForMobile(token, codeId, { label: 'Tentativa' }),
      (error) => {
        assert.equal(error.status, 404, label);
        assert.equal(error.message, 'Senha de acesso não encontrada.', label);
        return true;
      },
      label,
    );
  }
  // Papel sem gestão: 403.
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForMobile(resident, created.id, { label: 'Tentativa' }),
    (error) => error instanceof ForbiddenException,
  );

  // Revogada: 409.
  const second = await accessCodeService.createAccessCodeForMobile(manager, {
    ...CODE_BODY, unitId: UNIT_A, label: 'Estadia cancelada',
  });
  await accessCodeService.revokeAccessCodeForMobile(manager, second.id);
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForMobile(manager, second.id, {
      validUntil: futureIso(24 * 30),
    }),
    (error) => error.status === 409,
  );

  // Auditoria de tenant: edições na categoria edit com detalhes.
  const edits = store.audit.filter(
    (a) => a.tenant_id === TENANT_A && a.category === 'edit',
  );
  assert.equal(edits.length, 2);
  assert.ok(edits.every((a) => a.entity_id === created.id));
  assert.match(edits[0].details, /Senha editada:/);
  assert.match(edits[0].details, /fim /);

  // Equivalente do dono (simétrico): edita e audita como global_admin.
  const ownerEdited = await accessCodeController.updateAccessCodeForOwner(
    fakeHttpRequest(ownerToken(tokenService)), TENANT_A, created.id,
    { label: 'Editada pelo dono' },
  );
  assert.equal(ownerEdited.label, 'Editada pelo dono');
  const ownerEdit = store.audit.find(
    (a) => a.actor_role === 'global_admin' && a.category === 'edit',
  );
  assert.ok(ownerEdit);
  assert.match(ownerEdit.details, /Senha editada:/);
  // Dono com imóvel errado: 404 (a senha não é desse imóvel).
  await assert.rejects(
    () => accessCodeService.updateAccessCodeForOwner(
      ownerToken(tokenService), TENANT_B, created.id, { label: 'Tentativa' },
    ),
    (error) => error.status === 404,
  );
});

test('12. GET /mobile/seasonal/entries: isolamento por tenant, ordem, limite e forma honesta', async () => {
  const users = makeUsers();
  const store = emptyStore();
  seedSeasonalHouse(store, (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; })(), () => new Date().toISOString());
  store.organizations.push({
    id: TENANT_B, name: 'Casa da Serra', slug: 'casa-da-serra',
    document_number: null, organization_type: 'seasonal_house',
    status: 'active', timezone: 'America/Sao_Paulo', logo_url: null,
    address: null, latitude: null, longitude: null, plan: 'basic',
    entrance_photo_url: null, declared_unit_count: 1,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
  store.memberships.push(
    { id: 'mem-admin-a', tenant_id: TENANT_A, user_id: USER_OWNER, unit_id: null, role: 'org_admin', status: 'active' },
    { id: 'mem-res-a', tenant_id: TENANT_A, user_id: USER_RESIDENT, unit_id: UNIT_A, role: 'resident', status: 'active' },
    { id: 'mem-admin-b', tenant_id: TENANT_B, user_id: USER_OWNER, unit_id: null, role: 'org_admin', status: 'active' },
  );
  const base = Date.now();
  const at = (minutesAgo) => new Date(base - minutesAgo * 60 * 1000).toISOString();
  const log = (overrides) => ({
    id: '00000000-0000-4000-8000-0000000000aa',
    tenant_id: TENANT_A,
    command_id: 'cmd-x',
    event_stage: 'command_dispatch',
    gate_device_id: 'dev-1',
    trigger_source: 'guest_access_code',
    triggered_by_user_id: null,
    triggered_by_membership_id: null,
    call_session_id: null,
    result: 'dispatched',
    result_code: null,
    executed_at: at(60),
    ...overrides,
  });
  store.gateLogs.push(
    log({ id: '00000000-0000-4000-8000-0000000000a1', executed_at: at(50) }),
    log({
      id: '00000000-0000-4000-8000-0000000000a2', executed_at: at(10),
      trigger_source: 'resident_app', result: 'device_offline',
      result_code: 'device_offline_no_mqtt', triggered_by_user_id: USER_OWNER,
    }),
    log({
      id: '00000000-0000-4000-8000-0000000000a3', executed_at: at(30),
      trigger_source: 'guest_link',
    }),
    // Mesmo comando, estágio seguinte: não duplica a entrada.
    log({
      id: '00000000-0000-4000-8000-0000000000a4', executed_at: at(9),
      event_stage: 'device_ack', result: 'relay_triggered',
    }),
    // Outro tenant, o mais recente de todos: nunca aparece para A.
    log({
      id: '00000000-0000-4000-8000-0000000000b1', tenant_id: TENANT_B,
      executed_at: at(1), gate_device_id: 'dev-b',
    }),
  );
  const { tokenService, accessCodeService, accessCodeController } = await makeStack(users, store);
  const manager = tenantToken(tokenService, USER_OWNER, TENANT_A, 'org_admin', null);
  const resident = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const managerB = tenantToken(tokenService, USER_OWNER, TENANT_B, 'org_admin', null);

  const { entries } = await accessCodeController.listSeasonalEntriesForMobile(
    fakeHttpRequest(manager), undefined,
  );
  assert.deepEqual(
    entries.map((e) => e.id),
    [
      '00000000-0000-4000-8000-0000000000a2',
      '00000000-0000-4000-8000-0000000000a3',
      '00000000-0000-4000-8000-0000000000a1',
    ],
    'só o tenant da sessão, command_dispatch, mais recentes primeiro',
  );
  assert.equal(entries[0].source, 'resident_app');
  assert.equal(entries[0].result, 'device_offline');
  assert.equal(entries[0].resultCode, 'device_offline_no_mqtt');
  assert.equal(entries[0].actorUserId, USER_OWNER);
  assert.equal(entries[0].actorName, 'João Dono da Casa');
  assert.equal(entries[0].gateDeviceId, 'dev-1');
  assert.equal(entries[0].gateDeviceName, 'Portão principal · ESP32');
  assert.equal(entries[0].gateDeviceCode, 'MV-ESP32-0001');
  assert.equal(entries[0].occurredAt, at(10));
  assert.equal(entries[0].callSessionId, null);
  assert.equal(entries[1].source, 'guest_link');
  assert.equal(entries[1].actorUserId, null);
  assert.equal(entries[1].actorName, null);
  assert.equal(entries[2].source, 'guest_access_code');
  // Sem invenção: o log não guarda qual senha abriu.
  assert.equal('accessCodeId' in entries[2], false);
  assert.equal('accessCodeLabel' in entries[2], false);

  // Limite respeitado; limite inválido é 400 no controller.
  const limited = await accessCodeService.listSeasonalEntriesForMobile(manager, 2);
  assert.equal(limited.length, 2);
  assert.equal(limited[0].id, entries[0].id);
  for (const bad of ['0', '101', '-1', 'abc', '1.5']) {
    await assert.rejects(
      () => accessCodeController.listSeasonalEntriesForMobile(fakeHttpRequest(manager), bad),
      (error) => error.status === 400,
      `limit=${bad}`,
    );
  }
  // Papel sem gestão: 403. Outro tenant vê só as suas entradas.
  await assert.rejects(
    () => accessCodeService.listSeasonalEntriesForMobile(resident, 30),
    (error) => error instanceof ForbiddenException,
  );
  const entriesB = await accessCodeService.listSeasonalEntriesForMobile(managerB, 30);
  assert.deepEqual(entriesB.map((e) => e.id), ['00000000-0000-4000-8000-0000000000b1']);
  assert.equal(entriesB[0].gateDeviceName, null);
});
