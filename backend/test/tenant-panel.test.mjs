import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants.js';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum.js';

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
import { hashInvitationToken } from '../dist/core/guest/guest-token.js';
import { TenantPanelService } from '../dist/core/tenant-panel/tenant-panel.service.js';
import { TenantPanelController } from '../dist/core/tenant-panel/tenant-panel.controller.js';

/**
 * Painel de gestão por imóvel (passo 3): o administrador do imóvel
 * gere SÓ o seu imóvel — moradores, pontos de chamada QR (módulo
 * padrão) e QR fixo — e o tenant vem sempre da sessão validada.
 *
 * Os testes provam o isolamento: o administrador do imóvel A não
 * lê nem altera nada do imóvel B (404 nos ids de B, e as listagens
 * nunca devolvem linhas de B); o dono continua pelo caminho do dono
 * (401 aqui); morador e porteiro recebem 403.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_SEASONAL = '33333333-3333-4333-8333-333333333333';
const TENANT_RESIDENCE = '44444444-4444-4444-8444-444444444444';
const UNIT_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const UNIT_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UNIT_SEASONAL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UNIT_RES = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OWNER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ADMIN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const SYNDIC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02';
const RESIDENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03';
const DOORMAN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04';
const INVITED_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05';
const ADMIN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const ADMIN_SEASONAL = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const ADMIN_RES = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const MEMBERSHIP_A_ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab01';
const MEMBERSHIP_A_SYNDIC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab02';
const MEMBERSHIP_A_RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab03';
const MEMBERSHIP_A_DOORMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab04';
const MEMBERSHIP_A_INVITED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab05';
const MEMBERSHIP_B_ADMIN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const MEMBERSHIP_SEASONAL_ADMIN = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const MEMBERSHIP_RES_ADMIN = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';
const DEV_A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaac01';
const DEV_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaac02';
const DEV_A3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaac03';
const DEV_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbc1';
const POINT_A_ENTRANCE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaad01';
const POINT_A_UNIT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaad02';
const POINT_B_ENTRANCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbd1';
const INV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaae01';
const INV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbe1';
const INV_SEASONAL = 'cccccccc-cccc-4ccc-8ccc-ccccccccccce1';
const OWNER_EMAIL = 'dono@moravoz.local';
const QR_IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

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

function makeStore() {
  const createdAt = '2026-12-01T10:00:00.000Z';
  return {
    organizations: [
      { id: TENANT_A, name: 'Condomínio A', slug: 'condominio-a', organization_type: 'condominium', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua A, 100', latitude: null, longitude: null, plan: 'professional', entrance_photo_url: null, declared_unit_count: 2, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_B, name: 'Condomínio B', slug: 'condominio-b', organization_type: 'condominium', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua B, 200', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: 1, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_SEASONAL, name: 'Casa de Temporada S', slug: 'casa-temporada-s', organization_type: 'seasonal_house', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Praia S, 1', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: null, created_at: createdAt, updated_at: createdAt },
      { id: TENANT_RESIDENCE, name: 'Residência R', slug: 'residencia-r', organization_type: 'residence', status: 'active', timezone: 'America/Sao_Paulo', logo_url: null, address: 'Rua R, 9', latitude: null, longitude: null, plan: 'basic', entrance_photo_url: null, declared_unit_count: null, created_at: createdAt, updated_at: createdAt },
    ],
    users: [
      { id: OWNER_ID, full_name: 'Dono Teste', email: OWNER_EMAIL, status: 'active' },
      { id: ADMIN_A, full_name: 'Ana Administradora', email: 'ana@moravoz.local', status: 'active' },
      { id: SYNDIC_A, full_name: 'Sérgio Síndico', email: 'sergio@moravoz.local', status: 'active' },
      { id: RESIDENT_A, full_name: 'Maria Moradora', email: 'maria@moravoz.local', status: 'active' },
      { id: DOORMAN_A, full_name: 'José Porteiro', email: 'jose@moravoz.local', status: 'active' },
      { id: INVITED_A, full_name: 'Igor Convidado', email: 'igor@moravoz.local', status: 'invited' },
      { id: ADMIN_B, full_name: 'Bruno Administrador', email: 'bruno@moravoz.local', status: 'active' },
      { id: ADMIN_SEASONAL, full_name: 'Sónia Temporada', email: 'sonia@moravoz.local', status: 'active' },
      { id: ADMIN_RES, full_name: 'Rui Residência', email: 'rui@moravoz.local', status: 'active' },
    ],
    memberships: [
      { id: MEMBERSHIP_A_ADMIN, tenant_id: TENANT_A, user_id: ADMIN_A, role: 'org_admin', unit_id: null, status: 'active' },
      { id: MEMBERSHIP_A_SYNDIC, tenant_id: TENANT_A, user_id: SYNDIC_A, role: 'syndic', unit_id: null, status: 'active' },
      { id: MEMBERSHIP_A_RESIDENT, tenant_id: TENANT_A, user_id: RESIDENT_A, role: 'resident', unit_id: UNIT_A1, status: 'active' },
      { id: MEMBERSHIP_A_DOORMAN, tenant_id: TENANT_A, user_id: DOORMAN_A, role: 'doorman', unit_id: null, status: 'active' },
      { id: MEMBERSHIP_A_INVITED, tenant_id: TENANT_A, user_id: INVITED_A, role: 'resident', unit_id: UNIT_A2, status: 'invited' },
      { id: MEMBERSHIP_B_ADMIN, tenant_id: TENANT_B, user_id: ADMIN_B, role: 'org_admin', unit_id: null, status: 'active' },
      { id: MEMBERSHIP_SEASONAL_ADMIN, tenant_id: TENANT_SEASONAL, user_id: ADMIN_SEASONAL, role: 'org_admin', unit_id: null, status: 'active' },
      { id: MEMBERSHIP_RES_ADMIN, tenant_id: TENANT_RESIDENCE, user_id: ADMIN_RES, role: 'org_admin', unit_id: null, status: 'active' },
    ],
    units: [
      { id: UNIT_A1, tenant_id: TENANT_A, code: '101', unit_type: 'apartment', status: 'active', created_at: createdAt },
      { id: UNIT_A2, tenant_id: TENANT_A, code: '102', unit_type: 'apartment', status: 'active', created_at: createdAt },
      { id: UNIT_B1, tenant_id: TENANT_B, code: '201', unit_type: 'apartment', status: 'active', created_at: createdAt },
      { id: UNIT_SEASONAL, tenant_id: TENANT_SEASONAL, code: 'UNICA', unit_type: 'house', status: 'active', created_at: createdAt },
      { id: UNIT_RES, tenant_id: TENANT_RESIDENCE, code: 'UNICA', unit_type: 'house', status: 'active', created_at: createdAt },
    ],
    gateDevices: [
      { id: DEV_A1, tenant_id: TENANT_A, name: 'Portão A1', device_code: 'DEV-A1', hardware_uid: 'hw-a1-01', device_type: 'esp32', provider: 'mqtt', tuya_device_id: null, tuya_switch_code: null, activation_type: 'pulse', relay_channel: 1, pulse_duration_ms: 1000, wifi_ssid: null, firmware_version: null, status: 'active', last_seen_at: new Date().toISOString(), created_at: createdAt, updated_at: createdAt },
      { id: DEV_A2, tenant_id: TENANT_A, name: 'Portão A2 desligado', device_code: 'DEV-A2', hardware_uid: 'hw-a2', device_type: 'esp32', provider: 'mqtt', tuya_device_id: null, tuya_switch_code: null, activation_type: 'pulse', relay_channel: 1, pulse_duration_ms: 1000, wifi_ssid: null, firmware_version: null, status: 'disabled', last_seen_at: null, created_at: createdAt, updated_at: createdAt },
      { id: DEV_A3, tenant_id: TENANT_A, name: 'Portão A3 revogado', device_code: 'DEV-A3', hardware_uid: 'hw-a3', device_type: 'esp32', provider: 'mqtt', tuya_device_id: null, tuya_switch_code: null, activation_type: 'pulse', relay_channel: 1, pulse_duration_ms: 1000, wifi_ssid: null, firmware_version: null, status: 'revoked', last_seen_at: null, created_at: createdAt, updated_at: createdAt },
      { id: DEV_B1, tenant_id: TENANT_B, name: 'Portão B1', device_code: 'DEV-B1', hardware_uid: 'hw-b1-01', device_type: 'esp32', provider: 'mqtt', tuya_device_id: null, tuya_switch_code: null, activation_type: 'pulse', relay_channel: 1, pulse_duration_ms: 1000, wifi_ssid: null, firmware_version: null, status: 'active', last_seen_at: null, created_at: createdAt, updated_at: createdAt },
    ],
    qrPoints: [
      { id: POINT_A_ENTRANCE, tenant_id: TENANT_A, unit_id: null, point_scope: 'condominium_entrance', label: 'Portaria — Condomínio A', public_token: 'pt-a-entrance', default_gate_device_id: null, status: 'active', created_at: createdAt, updated_at: createdAt },
      { id: POINT_A_UNIT, tenant_id: TENANT_A, unit_id: UNIT_A1, point_scope: 'unit_direct', label: 'Portaria — Unidade 101', public_token: 'pt-a-unit', default_gate_device_id: DEV_A1, status: 'active', created_at: createdAt, updated_at: createdAt },
      { id: POINT_B_ENTRANCE, tenant_id: TENANT_B, unit_id: null, point_scope: 'condominium_entrance', label: 'Portaria — Condomínio B', public_token: 'pt-b-entrance', default_gate_device_id: null, status: 'active', created_at: createdAt, updated_at: createdAt },
    ],
    fixedInvitations: [
      { id: INV_A, tenant_id: TENANT_A, unit_id: null, invited_email: 'ana@moravoz.local', invited_full_name: 'Ana Administradora', target_role: 'resident_owner', status: 'approved', activation_token_hash: 'hash-a', invited_by_user_id: ADMIN_A, invited_by_membership_id: MEMBERSHIP_A_ADMIN, expires_at: '2031-12-01T00:00:00.000Z', is_fixed_qr_invitation: true, is_fixed_seasonal_invitation: false, qr_image_data_url: null, created_at: createdAt, revoked_by_user_id: null, revoked_by_membership_id: null, revoked_at: null },
      { id: INV_B, tenant_id: TENANT_B, unit_id: null, invited_email: 'bruno@moravoz.local', invited_full_name: 'Bruno Administrador', target_role: 'resident_owner', status: 'approved', activation_token_hash: 'hash-b', invited_by_user_id: ADMIN_B, invited_by_membership_id: MEMBERSHIP_B_ADMIN, expires_at: '2031-12-01T00:00:00.000Z', is_fixed_qr_invitation: true, is_fixed_seasonal_invitation: false, qr_image_data_url: null, created_at: createdAt, revoked_by_user_id: null, revoked_by_membership_id: null, revoked_at: null },
      { id: INV_SEASONAL, tenant_id: TENANT_SEASONAL, unit_id: UNIT_SEASONAL, invited_email: 'sonia@moravoz.local', invited_full_name: 'Sónia Temporada', target_role: 'resident_owner', status: 'approved', activation_token_hash: 'hash-s', invited_by_user_id: ADMIN_SEASONAL, invited_by_membership_id: MEMBERSHIP_SEASONAL_ADMIN, expires_at: '2031-12-01T00:00:00.000Z', is_fixed_qr_invitation: false, is_fixed_seasonal_invitation: true, qr_image_data_url: null, created_at: createdAt, revoked_by_user_id: null, revoked_by_membership_id: null, revoked_at: null },
    ],
    auditLog: [],
  };
}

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

  function orgViewRow(org) {
    const unitCount = store.units.filter(
      (u) => u.tenant_id === org.id && u.status === 'active',
    ).length;
    const residentCount = store.memberships.filter(
      (m) =>
        m.tenant_id === org.id &&
        m.status === 'active' &&
        ['resident_owner', 'resident', 'dependent'].includes(m.role),
    ).length;
    const deviceCount = store.gateDevices.filter(
      (d) => d.tenant_id === org.id && d.status !== 'revoked',
    ).length;
    const onlineDeviceCount = store.gateDevices.filter(
      (d) =>
        d.tenant_id === org.id &&
        d.status === 'active' &&
        d.last_seen_at !== null &&
        Date.now() - new Date(d.last_seen_at).getTime() < 5 * 60 * 1000,
    ).length;
    return {
      ...org,
      unit_count: unitCount,
      resident_count: residentCount,
      device_count: deviceCount,
      online_device_count: onlineDeviceCount,
    };
  }

  function pointViewRow(point) {
    const unit = point.unit_id
      ? store.units.find((u) => u.id === point.unit_id)
      : null;
    const device = point.default_gate_device_id
      ? store.gateDevices.find((d) => d.id === point.default_gate_device_id)
      : null;
    return {
      id: point.id,
      label: point.label,
      point_scope: point.point_scope,
      unit_id: point.unit_id,
      unit_code: unit ? unit.code : null,
      default_gate_device_id: point.default_gate_device_id,
      default_gate_device_name: device ? device.name : null,
      status: point.status,
    };
  }

  function handleTenantPanelQuery(text, params) {
    // -- tenant-panel:get-organization
    if (text.includes('tenant-panel:get-organization')) {
      const org = store.organizations.find(
        (o) => o.id === params[0] && o.status === 'active',
      );
      return { rows: org ? [orgViewRow(org)] : [], rowCount: org ? 1 : 0 };
    }
    // -- tenant-panel:update-organization
    if (text.includes('tenant-panel:update-organization')) {
      const org = store.organizations.find(
        (o) => o.id === params[0] && o.status === 'active',
      );
      if (!org) {
        return { rows: [], rowCount: 0 };
      }
      org.name = params[1];
      org.address = params[2];
      org.entrance_photo_url = params[3];
      org.updated_at = nowIso();
      return { rows: [{ id: org.id }], rowCount: 1 };
    }
    // -- tenant-panel:list-members
    if (text.includes('tenant-panel:list-members')) {
      const rows = store.memberships
        .filter((m) => m.tenant_id === params[0] && m.status !== 'revoked')
        .map((m) => {
          const user = store.users.find((u) => u.id === m.user_id);
          const unit = m.unit_id
            ? store.units.find((u) => u.id === m.unit_id)
            : null;
          return {
            membership_id: m.id,
            user_id: m.user_id,
            full_name: user ? user.full_name : '',
            email: user ? user.email : '',
            role: m.role,
            unit_id: m.unit_id,
            unit_code: unit ? unit.code : null,
            status: m.status,
          };
        })
        .sort((a, b) =>
          a.status.localeCompare(b.status) ||
          a.full_name.localeCompare(b.full_name) ||
          a.email.localeCompare(b.email),
        );
      return { rows, rowCount: rows.length };
    }
    // -- tenant-panel:read-member
    if (text.includes('tenant-panel:read-member')) {
      const membership = store.memberships.find(
        (m) => m.tenant_id === params[0] && m.id === params[1],
      );
      if (!membership) {
        return { rows: [], rowCount: 0 };
      }
      const user = store.users.find((u) => u.id === membership.user_id);
      const unit = membership.unit_id
        ? store.units.find((u) => u.id === membership.unit_id)
        : null;
      return {
        rows: [
          {
            membership_id: membership.id,
            user_id: membership.user_id,
            full_name: user ? user.full_name : '',
            email: user ? user.email : '',
            role: membership.role,
            unit_id: membership.unit_id,
            unit_code: unit ? unit.code : null,
            status: membership.status,
          },
        ],
        rowCount: 1,
      };
    }
    // -- tenant-panel:revoke-member-membership
    if (text.includes('tenant-panel:revoke-member-membership')) {
      const membership = store.memberships.find(
        (m) => m.tenant_id === params[0] && m.id === params[1],
      );
      if (!membership) {
        return { rows: [], rowCount: 0 };
      }
      membership.status = 'revoked';
      return { rows: [], rowCount: 1 };
    }
    // -- tenant-panel:revoke-member-invitations
    if (text.includes('tenant-panel:revoke-member-invitations')) {
      const rows = [];
      for (const invitation of store.userInvitations ?? []) {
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
    // -- tenant-panel:list-qr-points
    if (text.includes('tenant-panel:list-qr-points')) {
      const rows = store.qrPoints
        .filter((p) => p.tenant_id === params[0] && p.status === 'active')
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map(pointViewRow);
      return { rows, rowCount: rows.length };
    }
    // -- tenant-panel:read-qr-point
    if (text.includes('tenant-panel:read-qr-point')) {
      const point = store.qrPoints.find(
        (p) =>
          p.tenant_id === params[0] && p.id === params[1] && p.status === 'active',
      );
      return {
        rows: point ? [pointViewRow(point)] : [],
        rowCount: point ? 1 : 0,
      };
    }
    // -- tenant-panel:read-gate-device
    if (text.includes('tenant-panel:read-gate-device')) {
      const device = store.gateDevices.find(
        (d) =>
          d.tenant_id === params[0] && d.id === params[1] && d.status !== 'revoked',
      );
      return {
        rows: device ? [{ id: device.id, status: device.status }] : [],
        rowCount: device ? 1 : 0,
      };
    }
    // -- tenant-panel:check-device-hardware-uid
    // O RLS só deixa ver módulos do próprio imóvel: um identificador
    // registado noutro imóvel NÃO aparece aqui (só a unicidade
    // global no INSERT o apanha).
    if (text.includes('tenant-panel:check-device-hardware-uid')) {
      const found = store.gateDevices.some(
        (d) => d.tenant_id === params[0] && d.hardware_uid === params[1],
      );
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }
    // -- tenant-panel:check-device-code
    if (text.includes('tenant-panel:check-device-code')) {
      const found = store.gateDevices.some(
        (d) => d.tenant_id === params[0] && d.device_code === params[1],
      );
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }
    // -- tenant-panel:insert-gate-device
    if (text.includes('tenant-panel:insert-gate-device')) {
      const [tenantId, name, deviceCode, hardwareUid, deviceType, provider, tuyaDeviceId, tuyaSwitchCode, activationType, relayChannel, pulseDurationMs, mqttClientId, mqttTopicPrefix, firmwareVersion, wifiSsid] = params;
      // Unicidades do banco: hardware_uid e mqtt_client_id são
      // globais (mesmo escondidos pelo RLS), device_code é por imóvel.
      const duplicate =
        store.gateDevices.some((d) => d.hardware_uid === hardwareUid) ||
        store.gateDevices.some((d) => d.mqtt_client_id === mqttClientId) ||
        store.gateDevices.some(
          (d) => d.tenant_id === tenantId && d.device_code === deviceCode,
        );
      if (duplicate) {
        const error = new Error('duplicate key value violates unique constraint');
        error.code = '23505';
        throw error;
      }
      const device = {
        id: nextId(),
        tenant_id: tenantId,
        name,
        device_code: deviceCode,
        hardware_uid: hardwareUid,
        device_type: deviceType,
        provider,
        tuya_device_id: tuyaDeviceId,
        tuya_switch_code: tuyaSwitchCode,
        activation_type: activationType,
        relay_channel: relayChannel,
        pulse_duration_ms: pulseDurationMs,
        mqtt_client_id: mqttClientId,
        mqtt_topic_prefix: mqttTopicPrefix,
        firmware_version: firmwareVersion,
        wifi_ssid: wifiSsid,
        // O estado inicial vem do literal no INSERT do serviço:
        // módulo do painel do imóvel nasce 'active' (decisão do Marcio).
        status: text.includes("'active')") ? 'active' : 'provisioning',
        last_seen_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      store.gateDevices.push(device);
      return {
        rows: [{
          id: device.id,
          name: device.name,
          device_code: device.device_code,
          provider: device.provider,
          status: device.status,
          last_seen_at: device.last_seen_at,
        }],
        rowCount: 1,
      };
    }
    // -- tenant-panel:set-qr-point-default-device
    if (text.includes('tenant-panel:set-qr-point-default-device')) {
      const point = store.qrPoints.find(
        (p) =>
          p.tenant_id === params[0] && p.id === params[1] && p.status === 'active',
      );
      if (!point) {
        return { rows: [], rowCount: 0 };
      }
      point.default_gate_device_id = params[2];
      point.updated_at = nowIso();
      return { rows: [{ id: point.id }], rowCount: 1 };
    }
    // -- tenant-panel:get-qr-invitation
    if (text.includes('tenant-panel:get-qr-invitation')) {
      const seasonal = text.includes('is_fixed_seasonal_invitation');
      const rows = store.fixedInvitations
        .filter(
          (i) =>
            i.tenant_id === params[0] &&
            i.status === 'approved' &&
            (seasonal ? i.is_fixed_seasonal_invitation : i.is_fixed_qr_invitation),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      const row = rows[0];
      return {
        rows: row
          ? [{ expires_at: row.expires_at, qr_image_data_url: row.qr_image_data_url }]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    // -- tenant-panel:issuer-contact
    if (text.includes('tenant-panel:issuer-contact')) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user ? [{ full_name: user.full_name, email: user.email }] : [],
        rowCount: user ? 1 : 0,
      };
    }
    // -- tenant-panel:admin-membership
    if (text.includes('tenant-panel:admin-membership')) {
      const membership = store.memberships.find(
        (m) =>
          m.tenant_id === params[0] &&
          m.user_id === params[1] &&
          m.role === params[2] &&
          m.status === 'active',
      );
      return {
        rows: membership ? [{ id: membership.id }] : [],
        rowCount: membership ? 1 : 0,
      };
    }
    // -- tenant-panel:list-org-units-with-code
    if (text.includes('tenant-panel:list-org-units-with-code')) {
      const rows = store.units
        .filter((u) => u.tenant_id === params[0] && u.status === 'active')
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((u) => ({ id: u.id, code: u.code }));
      return { rows, rowCount: rows.length };
    }
    // -- tenant-panel:get-active-unit
    if (text.includes('tenant-panel:get-active-unit')) {
      const unit = store.units.find(
        (u) => u.tenant_id === params[0] && u.id === params[1] && u.status === 'active',
      );
      return {
        rows: unit ? [{ id: unit.id, code: unit.code }] : [],
        rowCount: unit ? 1 : 0,
      };
    }
    // -- tenant-panel:insert-single-unit
    if (text.includes('tenant-panel:insert-single-unit')) {
      const unit = {
        id: nextId(),
        tenant_id: params[0],
        code: 'UNICA',
        unit_type: 'house',
        status: 'active',
        created_at: nowIso(),
      };
      store.units.push(unit);
      return { rows: [{ id: unit.id }], rowCount: 1 };
    }
    // -- tenant-panel:check-qr-point
    if (text.includes('tenant-panel:check-qr-point')) {
      const point = store.qrPoints.find(
        (p) =>
          p.tenant_id === params[0] &&
          p.point_scope === params[1] &&
          p.status === 'active' &&
          (params[2] === null ? p.unit_id === null : p.unit_id === params[2]),
      );
      return {
        rows: point ? [{ id: point.id }] : [],
        rowCount: point ? 1 : 0,
      };
    }
    // -- tenant-panel:insert-qr-point
    if (text.includes('tenant-panel:insert-qr-point')) {
      store.qrPoints.push({
        id: nextId(),
        tenant_id: params[0],
        unit_id: params[1],
        point_scope: params[2],
        label: params[3],
        public_token: params[4],
        default_gate_device_id: null,
        status: 'active',
        created_at: nowIso(),
        updated_at: nowIso(),
      });
      return { rows: [], rowCount: 0 };
    }
    // -- tenant-panel:revoke-fixed-qr-invitation
    if (text.includes('tenant-panel:revoke-fixed-qr-invitation')) {
      for (const invitation of store.fixedInvitations) {
        if (
          invitation.tenant_id === params[0] &&
          invitation.is_fixed_qr_invitation &&
          invitation.status === 'approved'
        ) {
          invitation.status = 'revoked';
          invitation.revoked_by_user_id = params[1];
          invitation.revoked_by_membership_id = params[2];
          invitation.revoked_at = nowIso();
        }
      }
      return { rows: [], rowCount: 0 };
    }
    // -- tenant-panel:revoke-fixed-invitation
    if (text.includes('tenant-panel:revoke-fixed-invitation')) {
      for (const invitation of store.fixedInvitations) {
        if (
          invitation.tenant_id === params[0] &&
          invitation.unit_id === params[1] &&
          invitation.is_fixed_seasonal_invitation &&
          invitation.status === 'approved'
        ) {
          invitation.status = 'revoked';
          invitation.revoked_by_user_id = params[2];
          invitation.revoked_by_membership_id = params[3];
          invitation.revoked_at = nowIso();
        }
      }
      return { rows: [], rowCount: 0 };
    }
    // -- tenant-panel:insert-fixed-qr-invitation
    if (text.includes('tenant-panel:insert-fixed-qr-invitation')) {
      const [tenantId, unitId, email, fullName, hash, byUser, byMembership, expiresAt] = params;
      store.fixedInvitations.push({
        id: nextId(),
        tenant_id: tenantId,
        unit_id: unitId,
        invited_email: email,
        invited_full_name: fullName,
        target_role: 'resident_owner',
        status: 'approved',
        activation_token_hash: hash,
        invited_by_user_id: byUser,
        invited_by_membership_id: byMembership,
        expires_at: expiresAt,
        is_fixed_qr_invitation: true,
        is_fixed_seasonal_invitation: false,
        qr_image_data_url: null,
        created_at: nowIso(),
        revoked_by_user_id: null,
        revoked_by_membership_id: null,
        revoked_at: null,
      });
      return { rows: [], rowCount: 0 };
    }
    // -- tenant-panel:insert-fixed-invitation
    if (text.includes('tenant-panel:insert-fixed-invitation')) {
      const [tenantId, unitId, email, fullName, hash, byUser, byMembership, expiresAt] = params;
      store.fixedInvitations.push({
        id: nextId(),
        tenant_id: tenantId,
        unit_id: unitId,
        invited_email: email,
        invited_full_name: fullName,
        target_role: 'resident_owner',
        status: 'approved',
        activation_token_hash: hash,
        invited_by_user_id: byUser,
        invited_by_membership_id: byMembership,
        expires_at: expiresAt,
        is_fixed_qr_invitation: false,
        is_fixed_seasonal_invitation: true,
        qr_image_data_url: null,
        created_at: nowIso(),
        revoked_by_user_id: null,
        revoked_by_membership_id: null,
        revoked_at: null,
      });
      return { rows: [], rowCount: 0 };
    }
    // -- tenant-panel:save-qr-image
    if (text.includes('tenant-panel:save-qr-image')) {
      const rows = store.fixedInvitations
        .filter(
          (i) =>
            i.tenant_id === params[0] &&
            (i.is_fixed_qr_invitation || i.is_fixed_seasonal_invitation) &&
            i.status === 'approved',
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
      const row = rows[0];
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.qr_image_data_url = params[1];
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    // -- audit:actor-name
    if (text.includes('audit:actor-name')) {
      const user = store.users.find((u) => u.id === params[0]);
      return {
        rows: user ? [{ full_name: user.full_name }] : [],
        rowCount: user ? 1 : 0,
      };
    }
    // -- audit:insert-tenant-audit-log
    if (text.includes('audit:insert-tenant-audit-log')) {
      const [tenantId, actorUserId, actorName, actorRole, category, action, entityType, entityId, entityName, details] = params;
      store.auditLog.push({
        id: nextId(),
        tenant_id: tenantId,
        actor_user_id: actorUserId,
        actor_name: actorName,
        actor_role: actorRole,
        category,
        action,
        entity_type: entityType,
        entity_id: entityId,
        entity_name: entityName,
        details,
        created_at: nowIso(),
      });
      return { rows: [], rowCount: 1 };
    }
    // -- tenant-panel:list-audit-log
    if (text.includes('tenant-panel:list-audit-log')) {
      const rows = store.auditLog
        .filter((a) => a.tenant_id === params[0])
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, params[1]);
      return { rows, rowCount: rows.length };
    }
    return null;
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
        if (state.scope !== 'tenant') {
          return { rows: [], rowCount: 0 };
        }

        const tenantPanel = handleTenantPanelQuery(text, params);
        if (tenantPanel) {
          return tenantPanel;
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
          const user = store.users.find((u) => u.id === userId);
          if (!user || user.status !== 'active') {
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
    nextId,
    nowIso,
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
  const appPool = createFakeAppPool(store);
  const dbAccess = new DatabaseAccessService(
    appPool,
    tenantContext,
    logger,
    undefined,
  );
  const authSessionService = new AuthSessionService(
    tokenService,
    dbAccess,
    authContext,
    tenantContext,
  );
  const tenantPanelService = new TenantPanelService(authSessionService);
  const tenantPanelController = new TenantPanelController(tenantPanelService);
  const guard = new JwtAuthGuard(tokenService);
  return {
    tokenService,
    authSessionService,
    tenantPanelService,
    tenantPanelController,
    guard,
    store,
    nextId: appPool.nextId,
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

function httpStatus(error) {
  return error instanceof HttpException ? error.getStatus() : null;
}

// ---------------------------------------------------------------------------
// Papel da sessão (withTenantAdminSession)
// ---------------------------------------------------------------------------

test('1. Token do dono (global_admin) recebe 401 no painel do imóvel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  await assert.rejects(
    () => tenantPanelService.getOrganization(ownerToken(tokenService)),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

test('2. Morador (resident) recebe 403 no painel do imóvel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'resident', UNIT_A1);
  await assert.rejects(
    () => tenantPanelService.getOrganization(token),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
});

test('3. Porteiro (doorman) recebe 403 no painel do imóvel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, DOORMAN_A, TENANT_A, 'doorman', null);
  await assert.rejects(
    () => tenantPanelService.listMembers(token),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
});

test('4. Token com papel que não corresponde ao vínculo no banco recebe 401', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  // Maria é resident do imóvel A; o token diz org_admin.
  const token = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () => tenantPanelService.getOrganization(token),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

test('5. JwtAuthGuard rejeita o pedido sem token com 401', async () => {
  const { guard } = makeStack();
  const request = fakeHttpRequest(null);
  assert.throws(
    () => guard.canActivate(fakeExecutionContext(request)),
    (error) => error instanceof HttpException && httpStatus(error) === 401,
  );
});

// ---------------------------------------------------------------------------
// Resumo do imóvel e moradores
// ---------------------------------------------------------------------------

test('6. org_admin vê o resumo do seu imóvel, com contagens', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const org = await tenantPanelService.getOrganization(token);
  assert.equal(org.id, TENANT_A);
  assert.equal(org.name, 'Condomínio A');
  assert.equal(org.type, 'condominium');
  assert.equal(org.unitCount, 2);
  assert.equal(org.residentCount, 1); // só o vínculo ativo; o convidado (invited) não conta
  assert.equal(org.deviceCount, 2);
  assert.equal(org.onlineDeviceCount, 1);
});

test('7. Síndico também gere o imóvel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, SYNDIC_A, TENANT_A, 'syndic', null);
  const org = await tenantPanelService.getOrganization(token);
  assert.equal(org.id, TENANT_A);
});

test('8. listMembers devolve só os vínculos do próprio imóvel, com unidade e estado', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const members = await tenantPanelService.listMembers(token);
  assert.equal(members.length, 5);
  assert.ok(members.every((m) => m.email !== 'bruno@moravoz.local'));
  const resident = members.find((m) => m.email === 'maria@moravoz.local');
  assert.equal(resident.role, 'resident');
  assert.equal(resident.unitCode, '101');
  assert.equal(resident.status, 'active');
  const invited = members.find((m) => m.email === 'igor@moravoz.local');
  assert.equal(invited.status, 'invited');
  assert.equal(invited.unitCode, '102');
  const admin = members.find((m) => m.email === 'ana@moravoz.local');
  assert.equal(admin.role, 'org_admin');
  assert.equal(admin.unitId, null);
});

test('9. listMembers do imóvel B não vê membros do imóvel A', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_B, TENANT_B, 'org_admin', null);
  const members = await tenantPanelService.listMembers(token);
  assert.equal(members.length, 1);
  assert.equal(members[0].email, 'bruno@moravoz.local');
});

// ---------------------------------------------------------------------------
// Pontos de chamada QR (módulo padrão)
// ---------------------------------------------------------------------------

test('10. listQrCallPoints devolve só os pontos do próprio imóvel, com o módulo padrão', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const points = await tenantPanelService.listQrCallPoints(token);
  assert.equal(points.length, 2);
  const entrance = points.find((p) => p.id === POINT_A_ENTRANCE);
  assert.equal(entrance.pointScope, 'condominium_entrance');
  assert.equal(entrance.unitId, null);
  assert.equal(entrance.defaultGateDeviceId, null);
  const unit = points.find((p) => p.id === POINT_A_UNIT);
  assert.equal(unit.pointScope, 'unit_direct');
  assert.equal(unit.unitCode, '101');
  assert.equal(unit.defaultGateDeviceId, DEV_A1);
  assert.equal(unit.defaultGateDeviceName, 'Portão A1');
});

test('11. Mudar o módulo padrão do ponto da portaria e depois limpar', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const updated = await tenantPanelService.setQrCallPointDefaultDevice(
    token,
    POINT_A_ENTRANCE,
    { deviceId: DEV_A1 },
  );
  assert.equal(updated.id, POINT_A_ENTRANCE);
  assert.equal(updated.defaultGateDeviceId, DEV_A1);
  assert.equal(updated.defaultGateDeviceName, 'Portão A1');
  const point = store.qrPoints.find((p) => p.id === POINT_A_ENTRANCE);
  assert.equal(point.default_gate_device_id, DEV_A1);
  const cleared = await tenantPanelService.setQrCallPointDefaultDevice(
    token,
    POINT_A_ENTRANCE,
    { deviceId: null },
  );
  assert.equal(cleared.defaultGateDeviceId, null);
  assert.equal(cleared.defaultGateDeviceName, null);
});

test('12. Mudar o módulo padrão de um ponto de outro imóvel responde 404', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(token, POINT_B_ENTRANCE, {
        deviceId: DEV_A1,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 404,
  );
});

test('13. Mudar o módulo padrão para um módulo de outro imóvel responde 404', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(token, POINT_A_ENTRANCE, {
        deviceId: DEV_B1,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 404,
  );
});

test('14. Módulo revogado como padrão responde 404; módulo desligado responde 400', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(token, POINT_A_ENTRANCE, {
        deviceId: DEV_A3,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 404,
  );
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(token, POINT_A_ENTRANCE, {
        deviceId: DEV_A2,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 400,
  );
});

test('15. Corpo inválido do módulo padrão responde 400; morador recebe 403', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(token, POINT_A_ENTRANCE, {
        deviceId: 42,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 400,
  );
  const residentToken = tenantToken(
    tokenService,
    RESIDENT_A,
    TENANT_A,
    'resident',
    UNIT_A1,
  );
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(residentToken, POINT_A_ENTRANCE, {
        deviceId: DEV_A1,
      }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
});

// ---------------------------------------------------------------------------
// QR fixo do imóvel
// ---------------------------------------------------------------------------

test('16. getQrInvitation devolve o QR existente; sem QR, exists=false', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const tokenA = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const statusA = await tenantPanelService.getQrInvitation(tokenA);
  assert.equal(statusA.exists, true);
  assert.equal(statusA.expiresAt, '2031-12-01T00:00:00.000Z');
  assert.equal(statusA.qrImageDataUrl, null);
  // A residência R ainda não tem QR fixo.
  const tokenR = tenantToken(tokenService, ADMIN_RES, TENANT_RESIDENCE, 'org_admin', null);
  const statusR = await tenantPanelService.getQrInvitation(tokenR);
  assert.equal(statusR.exists, false);
  assert.equal(statusR.expiresAt, null);
});

test('17. getQrInvitation da casa de temporada lê o convite fixo de temporada', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(
    tokenService,
    ADMIN_SEASONAL,
    TENANT_SEASONAL,
    'org_admin',
    null,
  );
  const status = await tenantPanelService.getQrInvitation(token);
  assert.equal(status.exists, true);
  assert.equal(status.expiresAt, '2031-12-01T00:00:00.000Z');
});

test('18. Gerar o QR do condomínio revoga o anterior e reutiliza o ponto da portaria', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const invitation = await tenantPanelService.createQrInvitation(token, {});
  assert.ok(invitation.token.length >= 32);
  assert.equal(invitation.url, `/?convite=${invitation.token}`);
  const old = store.fixedInvitations.find((i) => i.id === INV_A);
  assert.equal(old.status, 'revoked');
  assert.equal(old.revoked_by_user_id, ADMIN_A);
  assert.equal(old.revoked_by_membership_id, MEMBERSHIP_A_ADMIN);
  const created = store.fixedInvitations.find(
    (i) => i.tenant_id === TENANT_A && i.status === 'approved',
  );
  assert.ok(created);
  assert.equal(created.is_fixed_qr_invitation, true);
  assert.equal(created.unit_id, null);
  assert.equal(
    created.activation_token_hash,
    hashInvitationToken(invitation.token),
  );
  // O QR do outro imóvel não foi tocado.
  const other = store.fixedInvitations.find((i) => i.id === INV_B);
  assert.equal(other.status, 'approved');
  // O ponto da portaria foi reutilizado, não duplicado.
  const entrances = store.qrPoints.filter(
    (p) =>
      p.tenant_id === TENANT_A &&
      p.point_scope === 'condominium_entrance' &&
      p.status === 'active',
  );
  assert.equal(entrances.length, 1);
});

test('19. Gerar o QR de uma unidade do condomínio cria o ponto unit_direct', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const invitation = await tenantPanelService.createQrInvitation(token, {
    unitId: UNIT_A2,
  });
  assert.ok(invitation.token.length >= 32);
  const created = store.fixedInvitations.find(
    (i) =>
      i.tenant_id === TENANT_A &&
      i.status === 'approved' &&
      i.unit_id === UNIT_A2,
  );
  assert.ok(created);
  const point = store.qrPoints.find(
    (p) =>
      p.tenant_id === TENANT_A &&
      p.unit_id === UNIT_A2 &&
      p.point_scope === 'unit_direct' &&
      p.status === 'active',
  );
  assert.ok(point);
});

test('20. Gerar o QR de unidade de outro imóvel responde 404', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () => tenantPanelService.createQrInvitation(token, { unitId: UNIT_B1 }),
    (error) => error instanceof HttpException && httpStatus(error) === 404,
  );
});

test('21. Gerar o QR da residência usa a unidade única e cria o ponto', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_RES, TENANT_RESIDENCE, 'org_admin', null);
  const invitation = await tenantPanelService.createQrInvitation(token, {});
  assert.ok(invitation.token.length >= 32);
  const created = store.fixedInvitations.find(
    (i) => i.tenant_id === TENANT_RESIDENCE && i.status === 'approved',
  );
  assert.ok(created);
  assert.equal(created.unit_id, UNIT_RES);
  const point = store.qrPoints.find(
    (p) =>
      p.tenant_id === TENANT_RESIDENCE &&
      p.point_scope === 'unit_direct' &&
      p.status === 'active',
  );
  assert.ok(point);
  const status = await tenantPanelService.getQrInvitation(token);
  assert.equal(status.exists, true);
});

test('22. Gerar o QR da casa de temporada revoga o convite de temporada anterior e não cria ponto', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(
    tokenService,
    ADMIN_SEASONAL,
    TENANT_SEASONAL,
    'org_admin',
    null,
  );
  const invitation = await tenantPanelService.createQrInvitation(token, {});
  assert.ok(invitation.token.length >= 32);
  const old = store.fixedInvitations.find((i) => i.id === INV_SEASONAL);
  assert.equal(old.status, 'revoked');
  const created = store.fixedInvitations.find(
    (i) => i.tenant_id === TENANT_SEASONAL && i.status === 'approved',
  );
  assert.ok(created);
  assert.equal(created.is_fixed_seasonal_invitation, true);
  assert.equal(created.unit_id, UNIT_SEASONAL);
  // A casa de temporada não usa ponto de chamada (senha da estadia).
  const points = store.qrPoints.filter((p) => p.tenant_id === TENANT_SEASONAL);
  assert.equal(points.length, 0);
});

// ---------------------------------------------------------------------------
// Imagem do QR fixo
// ---------------------------------------------------------------------------

test('23. Guardar a imagem do QR no convite fixo aprovado mais recente', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const result = await tenantPanelService.saveQrInvitationImage(token, {
    qrImageDataUrl: QR_IMAGE,
  });
  assert.deepEqual(result, { saved: true });
  const invitation = store.fixedInvitations.find((i) => i.id === INV_A);
  assert.equal(invitation.qr_image_data_url, QR_IMAGE);
  const status = await tenantPanelService.getQrInvitation(token);
  assert.equal(status.qrImageDataUrl, QR_IMAGE);
});

test('24. Guardar imagem sem QR fixo responde 404; imagem inválida responde 400', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const tokenR = tenantToken(tokenService, ADMIN_RES, TENANT_RESIDENCE, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.saveQrInvitationImage(tokenR, {
        qrImageDataUrl: QR_IMAGE,
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 404,
  );
  const tokenA = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.saveQrInvitationImage(tokenA, {
        qrImageDataUrl: 'data:image/jpeg;base64,abcd',
      }),
    (error) => error instanceof HttpException && httpStatus(error) === 400,
  );
});

// ---------------------------------------------------------------------------
// Controlador (passagem do token)
// ---------------------------------------------------------------------------

test('25. O controlador /tenant devolve o resumo do imóvel do token', async () => {
  const { tokenService, tenantPanelController, guard } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const request = fakeHttpRequest(token);
  assert.equal(guard.canActivate(fakeExecutionContext(request)), true);
  const org = await tenantPanelController.getOrganization(request);
  assert.equal(org.id, TENANT_A);
  assert.equal(org.name, 'Condomínio A');
});

test('26. Todos os handlers declaram @Req() no primeiro parâmetro (regressão: sem o decorador o Nest passa undefined e request.authToken rebenta com TypeError 500 em produção)', () => {
  const handlers = [
    'getOrganization',
    'updateOrganization',
    'listMembers',
    'removeMember',
    'listQrCallPoints',
    'createGateDevice',
    'setQrCallPointDefaultDevice',
    'getQrInvitation',
    'createQrInvitation',
    'saveQrInvitationImage',
  ];
  for (const handler of handlers) {
    const metadata =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, TenantPanelController, handler) ?? {};
    const requestParam = metadata[`${RouteParamtypes.REQUEST}:0`];
    assert.ok(
      requestParam && requestParam.index === 0,
      `${handler}: sem @Req() no primeiro parâmetro`,
    );
  }
});

// ---------------------------------------------------------------------------
// Remover morador (vínculo -> `revoked`, acesso cortado, histórico intacto)
// ---------------------------------------------------------------------------

const DEPENDENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa06';
const RESIDENT_OWNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07';
const TECHNICIAN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa08';
const MEMBERSHIP_A_DEPENDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab06';
const MEMBERSHIP_A_RESIDENT_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab07';
const MEMBERSHIP_A_TECHNICIAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab08';

function addMember(store, { userId, name, email, role, unitId, membershipId, status = 'active' }) {
  store.users.push({ id: userId, full_name: name, email, status: 'active' });
  store.memberships.push({
    id: membershipId,
    tenant_id: TENANT_A,
    user_id: userId,
    role,
    unit_id: unitId,
    status,
  });
}

test('27. org_admin remove morador: vínculo revoked (não apagado), convites pendentes do papel revogados, sai da lista e o token antigo é rejeitado', async () => {
  const { tokenService, tenantPanelService, authSessionService, store } = makeStack();
  store.userInvitations = [
    { id: 'inv-pendente-resident', tenant_id: TENANT_A, user_id: RESIDENT_A, role: 'resident', status: 'pending' },
    { id: 'inv-pendente-admin', tenant_id: TENANT_A, user_id: RESIDENT_A, role: 'org_admin', status: 'pending' },
    { id: 'inv-outro-imovel', tenant_id: TENANT_B, user_id: RESIDENT_A, role: 'resident', status: 'pending' },
  ];
  // Histórico que referencia a conta: nada disto pode ser tocado.
  store.history = [
    { kind: 'call', user_id: RESIDENT_A },
    { kind: 'gate-log', user_id: RESIDENT_A },
    { kind: 'visit', user_id: RESIDENT_A },
  ];
  const adminToken = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const residentToken = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'resident', UNIT_A1);

  const result = await tenantPanelService.removeMember(adminToken, MEMBERSHIP_A_RESIDENT);
  assert.equal(result.removed, true);
  assert.equal(result.alreadyRemoved, false);
  assert.equal(result.userId, RESIDENT_A);
  assert.equal(result.role, 'resident');

  const membership = store.memberships.find((m) => m.id === MEMBERSHIP_A_RESIDENT);
  assert.ok(membership, 'a linha do vínculo continua a existir');
  assert.equal(membership.status, 'revoked');
  assert.equal(store.userInvitations[0].status, 'revoked');
  assert.equal(store.userInvitations[1].status, 'pending', 'convite de outro papel não é tocado');
  assert.equal(store.userInvitations[2].status, 'pending', 'convite de outro imóvel não é tocado');
  assert.equal(store.history.length, 3);
  assert.ok(store.users.some((u) => u.id === RESIDENT_A), 'a conta não é apagada');

  const members = await tenantPanelService.listMembers(adminToken);
  assert.ok(members.every((m) => m.userId !== RESIDENT_A));

  // Token já emitido do morador removido: a validação no banco rejeita.
  await assert.rejects(
    () => authSessionService.withNeonValidatedSession(residentToken, async () => 'ok'),
    (error) => error instanceof InvalidAuthTokenError,
  );

  // Repetir é idempotente.
  const again = await tenantPanelService.removeMember(adminToken, MEMBERSHIP_A_RESIDENT);
  assert.equal(again.alreadyRemoved, true);
});

test('28. Síndico e técnico removem dependent e resident_owner', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addMember(store, { userId: DEPENDENT_A, name: 'Davi Dependente', email: 'davi@moravoz.local', role: 'dependent', unitId: UNIT_A1, membershipId: MEMBERSHIP_A_DEPENDENT });
  addMember(store, { userId: RESIDENT_OWNER_A, name: 'Olga Proprietária', email: 'olga@moravoz.local', role: 'resident_owner', unitId: UNIT_A2, membershipId: MEMBERSHIP_A_RESIDENT_OWNER });
  addMember(store, { userId: TECHNICIAN_A, name: 'Tiago Técnico', email: 'tiago@moravoz.local', role: 'technician', unitId: null, membershipId: MEMBERSHIP_A_TECHNICIAN });

  const syndicToken = tenantToken(tokenService, SYNDIC_A, TENANT_A, 'syndic', null);
  const removedDependent = await tenantPanelService.removeMember(syndicToken, MEMBERSHIP_A_DEPENDENT);
  assert.equal(removedDependent.role, 'dependent');

  const technicianToken = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const removedOwner = await tenantPanelService.removeMember(technicianToken, MEMBERSHIP_A_RESIDENT_OWNER);
  assert.equal(removedOwner.role, 'resident_owner');
  assert.equal(
    store.memberships.find((m) => m.id === MEMBERSHIP_A_RESIDENT_OWNER).status,
    'revoked',
  );
});

test('29. Ninguém remove o próprio acesso (nem outro vínculo da mesma conta)', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const adminToken = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await assert.rejects(
    () => tenantPanelService.removeMember(adminToken, MEMBERSHIP_A_ADMIN),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
  // A mesma conta também é moradora: remover esse vínculo continua a ser auto-remoção.
  const ownResidentMembership = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab09';
  store.memberships.push({
    id: ownResidentMembership,
    tenant_id: TENANT_A,
    user_id: ADMIN_A,
    role: 'resident',
    unit_id: UNIT_A1,
    status: 'active',
  });
  await assert.rejects(
    () => tenantPanelService.removeMember(adminToken, ownResidentMembership),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
});

test('30. Gestão e técnico não saem pelo painel do imóvel (403) — só o dono remove', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addMember(store, { userId: TECHNICIAN_A, name: 'Tiago Técnico', email: 'tiago@moravoz.local', role: 'technician', unitId: null, membershipId: MEMBERSHIP_A_TECHNICIAN });
  const adminToken = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  for (const membershipId of [MEMBERSHIP_A_SYNDIC, MEMBERSHIP_A_DOORMAN, MEMBERSHIP_A_TECHNICIAN]) {
    await assert.rejects(
      () => tenantPanelService.removeMember(adminToken, membershipId),
      (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
    );
  }
  // O imóvel continua com o seu org_admin ativo.
  assert.equal(
    store.memberships.find((m) => m.id === MEMBERSHIP_A_ADMIN).status,
    'active',
  );
});

test('31. Vínculo de outro imóvel, inexistente ou id malformado responde 404 sem revelar', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const adminToken = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  for (const membershipId of [
    MEMBERSHIP_B_ADMIN,
    '99999999-9999-4999-8999-999999999999',
    'nao-e-um-uuid',
    '',
  ]) {
    await assert.rejects(
      () => tenantPanelService.removeMember(adminToken, membershipId),
      (error) => error instanceof HttpException && httpStatus(error) === 404,
    );
  }
  assert.equal(
    store.memberships.find((m) => m.id === MEMBERSHIP_B_ADMIN).status,
    'active',
  );
});

test('32. Morador a tentar remover recebe 403; dono recebe 401 neste painel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const residentToken = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'resident', UNIT_A1);
  await assert.rejects(
    () => tenantPanelService.removeMember(residentToken, MEMBERSHIP_A_INVITED),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
  await assert.rejects(
    () => tenantPanelService.removeMember(ownerToken(tokenService), MEMBERSHIP_A_RESIDENT),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

test('33. Remover convidado pendente revoga o vínculo e o convite', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  store.userInvitations = [
    { id: 'inv-igor', tenant_id: TENANT_A, user_id: INVITED_A, role: 'resident', status: 'pending' },
  ];
  const adminToken = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const result = await tenantPanelService.removeMember(adminToken, MEMBERSHIP_A_INVITED);
  assert.equal(result.alreadyRemoved, false);
  assert.equal(store.memberships.find((m) => m.id === MEMBERSHIP_A_INVITED).status, 'revoked');
  assert.equal(store.userInvitations[0].status, 'revoked');
});

// ---------------------------------------------------------------------------
// Editar dados do imóvel (nome, endereço estruturado, foto da entrada)
// ---------------------------------------------------------------------------

const PHOTO_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

test('34. org_admin edita nome, endereço estruturado e foto; resumo reflete e o slug não muda', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const updated = await tenantPanelService.updateOrganization(token, {
    name: 'Condomínio A Renovado',
    addressParts: {
      street: 'Rua Pedra da Baleia',
      number: '123',
      neighborhood: 'Centro',
      city: 'São Miguel do Gostoso',
      state: 'rn',
    },
    entrancePhotoUrl: PHOTO_DATA_URL,
  });
  assert.equal(updated.name, 'Condomínio A Renovado');
  assert.equal(
    updated.address,
    'Rua Pedra da Baleia, 123 - Centro, São Miguel do Gostoso - RN',
  );
  assert.equal(updated.entrancePhotoUrl, PHOTO_DATA_URL);
  assert.equal(updated.slug, 'condominio-a');
  assert.equal(updated.type, 'condominium');
  assert.equal(updated.plan, 'professional');
  const org = await tenantPanelService.getOrganization(token);
  assert.equal(org.name, 'Condomínio A Renovado');
  assert.equal(org.address, updated.address);
  assert.equal(org.entrancePhotoUrl, PHOTO_DATA_URL);
  // O imóvel B não foi tocado.
  const orgB = store.organizations.find((o) => o.id === TENANT_B);
  assert.equal(orgB.name, 'Condomínio B');
  assert.equal(orgB.address, 'Rua B, 200');
  assert.equal(orgB.entrance_photo_url, null);
});

test('35. Síndico e técnico atribuído também editam; edição parcial só muda o campo indicado', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addMember(store, {
    userId: TECHNICIAN_A,
    name: 'Tiago Técnico',
    email: 'tiago@moravoz.local',
    role: 'technician',
    unitId: null,
    membershipId: MEMBERSHIP_A_TECHNICIAN,
  });
  const syndicToken = tenantToken(tokenService, SYNDIC_A, TENANT_A, 'syndic', null);
  const bySyndic = await tenantPanelService.updateOrganization(syndicToken, {
    name: 'Condomínio A do Síndico',
  });
  assert.equal(bySyndic.name, 'Condomínio A do Síndico');
  assert.equal(bySyndic.address, 'Rua A, 100');
  const techToken = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const byTech = await tenantPanelService.updateOrganization(techToken, {
    addressParts: { street: 'Rua Nova', city: 'Natal', state: 'RN' },
  });
  assert.equal(byTech.name, 'Condomínio A do Síndico');
  assert.equal(byTech.address, 'Rua Nova, Natal - RN');
});

test('36. Morador e porteiro recebem 403 ao editar; dono recebe 401 neste painel', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const residentToken = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'resident', UNIT_A1);
  await assert.rejects(
    () => tenantPanelService.updateOrganization(residentToken, { name: 'Invadido' }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
  const doormanToken = tenantToken(tokenService, DOORMAN_A, TENANT_A, 'doorman', null);
  await assert.rejects(
    () => tenantPanelService.updateOrganization(doormanToken, { name: 'Invadido' }),
    (error) => error instanceof ForbiddenException && httpStatus(error) === 403,
  );
  await assert.rejects(
    () => tenantPanelService.updateOrganization(ownerToken(tokenService), { name: 'Invadido' }),
    (error) => error instanceof InvalidAuthTokenError,
  );
  assert.equal(
    store.organizations.find((o) => o.id === TENANT_A).name,
    'Condomínio A',
  );
});

test('37. Tipo, plano, estado e outros campos fora da lista respondem 400 sem tocar no imóvel', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const attempts = [
    { type: 'residence' },
    { organizationType: 'residence' },
    { plan: 'business' },
    { status: 'suspended' },
    { slug: 'outro-slug' },
    { declaredUnitCount: 99 },
    { timezone: 'UTC' },
    { latitude: -5.8, longitude: -35.2 },
    { logoUrl: PHOTO_DATA_URL },
    { tenantId: TENANT_B, name: 'Imóvel B invadido' },
    { id: TENANT_B, name: 'Imóvel B invadido' },
    { address: 'Rua Livre, 1' },
    {},
    { name: 'Válido', plan: 'business' },
  ];
  for (const body of attempts) {
    await assert.rejects(
      () => tenantPanelService.updateOrganization(token, body),
      (error) => httpStatus(error) === 400,
      `corpo devia responder 400: ${JSON.stringify(body)}`,
    );
  }
  const orgA = store.organizations.find((o) => o.id === TENANT_A);
  assert.equal(orgA.name, 'Condomínio A');
  assert.equal(orgA.plan, 'professional');
  assert.equal(orgA.status, 'active');
  assert.equal(orgA.logo_url, null);
  const orgB = store.organizations.find((o) => o.id === TENANT_B);
  assert.equal(orgB.name, 'Condomínio B');
});

test('38. Endereço inválido responde 400: UF desconhecida, parte demasiado longa, campo estranho, tipo errado', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const attempts = [
    { addressParts: { street: 'Rua X', city: 'Natal', state: 'XX' } },
    { addressParts: { street: 'Rua X', city: 'Natal', state: 'Rio Grande do Norte' } },
    { addressParts: { street: 'R'.repeat(201) } },
    { addressParts: { street: 'Rua X', cep: '59585-000' } },
    { addressParts: 'Rua X, 1 - Centro, Natal - RN' },
    { addressParts: { street: 123 } },
    { name: 'A' },
    { name: 'N'.repeat(161) },
  ];
  for (const body of attempts) {
    await assert.rejects(
      () => tenantPanelService.updateOrganization(token, body),
      (error) => httpStatus(error) === 400,
      `corpo devia responder 400: ${JSON.stringify(body).slice(0, 80)}`,
    );
  }
  assert.equal(
    store.organizations.find((o) => o.id === TENANT_A).address,
    'Rua A, 100',
  );
});

test('39. Foto inválida responde 400: esquema estranho, tipo não-imagem e demasiado grande; URL https e remoção funcionam', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const attempts = [
    { entrancePhotoUrl: 'javascript:alert(1)' },
    { entrancePhotoUrl: 'data:text/html;base64,PGI+' },
    { entrancePhotoUrl: 'ftp://example.com/foto.jpg' },
    { entrancePhotoUrl: `data:image/jpeg;base64,${'A'.repeat(300001)}` },
    { entrancePhotoUrl: 42 },
  ];
  for (const body of attempts) {
    await assert.rejects(
      () => tenantPanelService.updateOrganization(token, body),
      (error) => httpStatus(error) === 400,
      `foto devia responder 400: ${String(body.entrancePhotoUrl).slice(0, 60)}`,
    );
  }
  assert.equal(
    store.organizations.find((o) => o.id === TENANT_A).entrance_photo_url,
    null,
  );
  const withUrl = await tenantPanelService.updateOrganization(token, {
    entrancePhotoUrl: 'https://example.com/entrada.jpg',
  });
  assert.equal(withUrl.entrancePhotoUrl, 'https://example.com/entrada.jpg');
  const removed = await tenantPanelService.updateOrganization(token, {
    entrancePhotoUrl: null,
  });
  assert.equal(removed.entrancePhotoUrl, null);
});

test('40. Limpar o endereço (partes vazias ou null) grava null; compor omite partes vazias como no painel do dono', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const onlyCity = await tenantPanelService.updateOrganization(token, {
    addressParts: { city: 'Natal', state: 'RN' },
  });
  assert.equal(onlyCity.address, 'Natal - RN');
  const cleared = await tenantPanelService.updateOrganization(token, {
    addressParts: { street: '  ', number: '', neighborhood: null },
  });
  assert.equal(cleared.address, null);
  const set = await tenantPanelService.updateOrganization(token, {
    addressParts: { street: 'Rua Y', number: 's/n' },
  });
  assert.equal(set.address, 'Rua Y, s/n');
  const clearedNull = await tenantPanelService.updateOrganization(token, {
    addressParts: null,
  });
  assert.equal(clearedNull.address, null);
});

test('41. O controlador PATCH /tenant/organization edita o imóvel do token (e só esse)', async () => {
  const { tokenService, tenantPanelController, guard, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_B, TENANT_B, 'org_admin', null);
  const request = fakeHttpRequest(token);
  assert.equal(guard.canActivate(fakeExecutionContext(request)), true);
  const updated = await tenantPanelController.updateOrganization(request, {
    name: 'Condomínio B Editado',
  });
  assert.equal(updated.id, TENANT_B);
  assert.equal(updated.name, 'Condomínio B Editado');
  assert.equal(
    store.organizations.find((o) => o.id === TENANT_A).name,
    'Condomínio A',
  );
});

// ---------------------------------------------------------------------------
// Auditoria das ações do administrador (migration 0021)
// ---------------------------------------------------------------------------

test('42. Editar o imóvel regista organization_updated com ator, papel e tenant; sem mudança não regista', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await tenantPanelService.updateOrganization(token, { name: 'Condomínio A' });
  assert.equal(store.auditLog.length, 0, 'sem mudança, sem registo');
  await tenantPanelService.updateOrganization(token, {
    name: 'Condomínio A Novo',
  });
  assert.equal(store.auditLog.length, 1);
  const [row] = store.auditLog;
  assert.equal(row.tenant_id, TENANT_A);
  assert.equal(row.actor_user_id, ADMIN_A);
  assert.equal(row.actor_name, 'Ana Administradora');
  assert.equal(row.actor_role, 'org_admin');
  assert.equal(row.category, 'edit');
  assert.equal(row.action, 'organization_updated');
  assert.equal(row.entity_type, 'organization');
  assert.equal(row.entity_id, TENANT_A);
  assert.match(row.details, /Nome: Condomínio A → Condomínio A Novo/);
});

test('43. Remover morador regista member_removed; repetir (idempotente) não duplica', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, SYNDIC_A, TENANT_A, 'syndic', null);
  await tenantPanelService.removeMember(token, MEMBERSHIP_A_RESIDENT);
  await tenantPanelService.removeMember(token, MEMBERSHIP_A_RESIDENT);
  const rows = store.auditLog.filter((a) => a.action === 'member_removed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor_role, 'syndic');
  assert.equal(rows[0].actor_name, 'Sérgio Síndico');
  assert.equal(rows[0].entity_type, 'member');
  assert.equal(rows[0].entity_id, MEMBERSHIP_A_RESIDENT);
  assert.equal(rows[0].entity_name, 'Maria Moradora');
  assert.match(rows[0].details, /maria@moravoz\.local/);
  assert.match(rows[0].details, /unidade 101/);
});

test('44. Gerar QR e mudar módulo padrão registam; mesmo módulo não regista', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const token = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  await tenantPanelService.createQrInvitation(token, {});
  await tenantPanelService.setQrCallPointDefaultDevice(
    token,
    POINT_A_ENTRANCE,
    { deviceId: DEV_A1 },
  );
  await tenantPanelService.setQrCallPointDefaultDevice(
    token,
    POINT_A_ENTRANCE,
    { deviceId: DEV_A1 },
  );
  const actions = store.auditLog.map((a) => a.action);
  assert.deepEqual(actions, [
    'qr_invitation_created',
    'qr_point_default_device_changed',
  ]);
  assert.equal(store.auditLog[1].entity_type, 'qr_call_point');
  assert.match(store.auditLog[1].details, /mais antigo → Portão A1/);
});

test('45. Atividade recente só mostra linhas do próprio imóvel (isolamento)', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  const tokenA = tenantToken(tokenService, ADMIN_A, TENANT_A, 'org_admin', null);
  const tokenB = tenantToken(tokenService, ADMIN_B, TENANT_B, 'org_admin', null);
  await tenantPanelService.updateOrganization(tokenA, { name: 'A Editado' });
  await tenantPanelService.updateOrganization(tokenB, { name: 'B Editado' });
  const eventsA = await tenantPanelService.listAuditLog(tokenA, undefined);
  const eventsB = await tenantPanelService.listAuditLog(tokenB, undefined);
  assert.equal(eventsA.length, 1);
  assert.equal(eventsA[0].entityName, 'A Editado');
  assert.equal(eventsA[0].actorName, 'Ana Administradora');
  assert.equal(eventsB.length, 1);
  assert.equal(eventsB[0].entityName, 'B Editado');
  assert.equal(store.auditLog.length, 2);
});

// ---------------------------------------------------------------------------
// Registar módulo do portão pelo painel do imóvel (técnico/instalador)
// ---------------------------------------------------------------------------

function addTechnician(store) {
  addMember(store, { userId: TECHNICIAN_A, name: 'Tiago Técnico', email: 'tiago@moravoz.local', role: 'technician', unitId: null, membershipId: MEMBERSHIP_A_TECHNICIAN });
}

test('46. Técnico regista módulo Tuya: nasce active, hardware_uid = device id, canal deriva do switch, auditoria gate_device_created', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const token = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const created = await tenantPanelService.createGateDevice(token, {
    name: 'Portão principal · EWS 222',
    provider: 'tuya',
    tuyaDeviceId: 'eb6274a1014034516ampxd',
    tuyaSwitchCode: 'switch_2',
    activationType: 'dry_contact_pulse',
    pulseDurationMs: 1000,
  });
  assert.equal(created.provider, 'tuya');
  assert.equal(created.status, 'active');
  assert.equal(created.online, false);
  // Ativo mas ainda sem sinal da nuvem: 'unknown' (Sem sinal),
  // nunca um Offline falso.
  assert.equal(created.onlineState, 'unknown');
  assert.match(created.deviceCode, /^MV-TUYA-\d{4}$/);

  const row = store.gateDevices.find((d) => d.id === created.id);
  assert.equal(row.tenant_id, TENANT_A);
  assert.equal(row.hardware_uid, 'eb6274a1014034516ampxd');
  assert.equal(row.device_type, 'tuya_switch');
  assert.equal(row.tuya_device_id, 'eb6274a1014034516ampxd');
  assert.equal(row.tuya_switch_code, 'switch_2');
  assert.equal(row.relay_channel, 2);
  assert.equal(row.mqtt_topic_prefix, `moravoz/${TENANT_A}/devices/${created.deviceCode}`);

  const audit = store.auditLog.filter((a) => a.action === 'gate_device_created');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].tenant_id, TENANT_A);
  assert.equal(audit[0].actor_user_id, TECHNICIAN_A);
  assert.equal(audit[0].actor_role, 'technician');
  assert.equal(audit[0].category, 'add');
  assert.equal(audit[0].entity_type, 'gate_device');
  assert.equal(audit[0].entity_id, created.id);
  assert.match(audit[0].details, /Tuya switch_2/);

  // Nasce ativo: já pode ser o módulo padrão de um ponto QR.
  const point = await tenantPanelService.setQrCallPointDefaultDevice(
    token,
    POINT_A_ENTRANCE,
    { deviceId: created.id },
  );
  assert.equal(point.defaultGateDeviceId, created.id);
});

test('47. Técnico e síndico registam módulo ESP32/MQTT com a validação do dono', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const technicianToken = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const created = await tenantPanelService.createGateDevice(technicianToken, {
    name: 'Portão de serviço · ESP32',
    hardwareUid: 'AA:BB:CC:DD:EE:02',
    activationType: 'active_pulse',
    pulseDurationMs: 1500,
    wifiSsid: 'Portaria-A',
  });
  assert.equal(created.provider, 'mqtt');
  assert.equal(created.status, 'active');
  assert.match(created.deviceCode, /^MV-ESP32-\d{4}$/);
  const row = store.gateDevices.find((d) => d.id === created.id);
  assert.equal(row.device_type, 'esp32_relay');
  assert.equal(row.tuya_device_id, null);
  assert.equal(row.wifi_ssid, 'Portaria-A');

  const syndicToken = tenantToken(tokenService, SYNDIC_A, TENANT_A, 'syndic', null);
  const bySyndic = await tenantPanelService.createGateDevice(syndicToken, {
    name: 'Portão lateral',
    hardwareUid: 'esp32-lateral-01',
    activationType: 'ppa_motor',
  });
  assert.equal(bySyndic.provider, 'mqtt');
  assert.equal(
    store.auditLog.filter((a) => a.action === 'gate_device_created').length,
    2,
  );
});

test('48. Identificador duplicado (neste ou noutro imóvel) responde o mesmo 409 genérico, sem revelar onde está registado', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const token = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const body = (hardwareUid) => ({
    name: 'Módulo repetido',
    hardwareUid,
    activationType: 'dry_contact_pulse',
  });
  // Duplicado no próprio imóvel (DEV_A1: hw-a1-01).
  await assert.rejects(
    () => tenantPanelService.createGateDevice(token, body('hw-a1-01')),
    (error) =>
      httpStatus(error) === 409 &&
      /Já existe um módulo com este identificador de hardware/.test(error.message),
  );
  // Duplicado noutro imóvel (DEV_B1: hw-b1-01, escondido pelo RLS —
  // só a unicidade global no INSERT apanha): a MESMA mensagem,
  // sem nomear o imóvel B nem o módulo dele.
  await assert.rejects(
    () => tenantPanelService.createGateDevice(token, body('hw-b1-01')),
    (error) =>
      httpStatus(error) === 409 &&
      /Já existe um módulo com este identificador de hardware/.test(error.message) &&
      !/Condomínio B|Portão B1|DEV-B1/.test(error.message),
  );
  // O mesmo aparelho Tuya não entra em dois imóveis: o device id
  // é o hardware_uid, por isso a segunda vez (aqui, no mesmo
  // imóvel) também é 409 — e seria igual vindo de outro imóvel.
  const tuyaBody = {
    name: 'EWS 222',
    provider: 'tuya',
    tuyaDeviceId: 'eb0000000000000001abcd',
    tuyaSwitchCode: 'switch_1',
    activationType: 'dry_contact_pulse',
  };
  await tenantPanelService.createGateDevice(token, tuyaBody);
  await assert.rejects(
    () => tenantPanelService.createGateDevice(token, tuyaBody),
    (error) => httpStatus(error) === 409,
  );
  // Código do módulo repetido neste imóvel: 409 próprio (visível na lista).
  await assert.rejects(
    () =>
      tenantPanelService.createGateDevice(token, {
        ...body('hw-novo-01'),
        deviceCode: 'DEV-A1',
      }),
    (error) =>
      httpStatus(error) === 409 && /neste imóvel/.test(error.message),
  );
  // Nada disto escreveu auditoria de criação além da do EWS 222.
  assert.equal(
    store.auditLog.filter((a) => a.action === 'gate_device_created').length,
    1,
  );
});

test('49. Campos inválidos por provedor respondem 400 (validação partilhada do dono)', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const token = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const cases = [
    // Tuya sem device id / sem canal / canal inválido / canal ≠ relé.
    { name: 'EWS', provider: 'tuya', tuyaSwitchCode: 'switch_1', activationType: 'dry_contact_pulse' },
    { name: 'EWS', provider: 'tuya', tuyaDeviceId: 'eb0000000000000002abcd', activationType: 'dry_contact_pulse' },
    { name: 'EWS', provider: 'tuya', tuyaDeviceId: 'eb0000000000000002abcd', tuyaSwitchCode: 'canal1', activationType: 'dry_contact_pulse' },
    { name: 'EWS', provider: 'tuya', tuyaDeviceId: 'eb0000000000000002abcd', tuyaSwitchCode: 'switch_2', relayChannel: 1, activationType: 'dry_contact_pulse' },
    // MQTT com campos Tuya.
    { name: 'ESP', hardwareUid: 'esp32-0001', tuyaDeviceId: 'eb0000000000000002abcd', activationType: 'dry_contact_pulse' },
    // Hardware uid inválido / nome curto / acionamento inválido / pulso fora do intervalo.
    { name: 'ESP', hardwareUid: 'uid com espaços!', activationType: 'dry_contact_pulse' },
    { name: 'E', hardwareUid: 'esp32-0002', activationType: 'dry_contact_pulse' },
    { name: 'ESP', hardwareUid: 'esp32-0003', activationType: 'explodir' },
    { name: 'ESP', hardwareUid: 'esp32-0004', activationType: 'dry_contact_pulse', pulseDurationMs: 50 },
    // Provedor desconhecido.
    { name: 'ESP', hardwareUid: 'esp32-0005', provider: 'zigbee', activationType: 'dry_contact_pulse' },
  ];
  for (const body of cases) {
    await assert.rejects(
      () => tenantPanelService.createGateDevice(token, body),
      (error) => httpStatus(error) === 400,
      JSON.stringify(body),
    );
  }
  assert.equal(store.gateDevices.length, 4, 'nenhum módulo foi criado');
  assert.equal(store.auditLog.length, 0);
});

test('50. Credenciais e campos fora da lista branca respondem 400 — nunca são aceites nem ignorados', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const token = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const base = {
    name: 'EWS 222',
    provider: 'tuya',
    tuyaDeviceId: 'eb0000000000000003abcd',
    tuyaSwitchCode: 'switch_1',
    activationType: 'dry_contact_pulse',
  };
  for (const extra of [
    { tuyaAccessId: 'qualquer' },
    { tuyaAccessSecret: 'qualquer' },
    { accessSecret: 'qualquer' },
    { tenantId: TENANT_B },
    { organizationId: TENANT_B },
    { status: 'active' },
  ]) {
    await assert.rejects(
      () => tenantPanelService.createGateDevice(token, { ...base, ...extra }),
      (error) => httpStatus(error) === 400,
      JSON.stringify(extra),
    );
  }
  assert.equal(store.gateDevices.length, 4, 'nenhum módulo foi criado');
});

test('51. Morador recebe 403 e o dono 401 ao registar módulo pelo painel do imóvel', async () => {
  const { tokenService, tenantPanelService } = makeStack();
  const body = {
    name: 'Portão novo',
    hardwareUid: 'esp32-0099',
    activationType: 'dry_contact_pulse',
  };
  const residentToken = tenantToken(tokenService, RESIDENT_A, TENANT_A, 'resident', UNIT_A1);
  await assert.rejects(
    () => tenantPanelService.createGateDevice(residentToken, body),
    (error) => httpStatus(error) === 403,
  );
  const doormanToken = tenantToken(tokenService, DOORMAN_A, TENANT_A, 'doorman', null);
  await assert.rejects(
    () => tenantPanelService.createGateDevice(doormanToken, body),
    (error) => httpStatus(error) === 403,
  );
  await assert.rejects(
    () => tenantPanelService.createGateDevice(ownerToken(tokenService), body),
    (error) => error instanceof InvalidAuthTokenError,
  );
});

test('52. O módulo criado fica no imóvel da sessão — o administrador de outro imóvel não o vê nem o usa como padrão', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const tokenA = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  const created = await tenantPanelService.createGateDevice(tokenA, {
    name: 'Portão novo A',
    hardwareUid: 'esp32-novo-a',
    activationType: 'dry_contact_pulse',
  });
  assert.equal(
    store.gateDevices.find((d) => d.id === created.id).tenant_id,
    TENANT_A,
  );
  // O administrador do imóvel B não consegue pôr o módulo de A
  // como padrão do ponto dele: 404, como se não existisse.
  const tokenB = tenantToken(tokenService, ADMIN_B, TENANT_B, 'org_admin', null);
  await assert.rejects(
    () =>
      tenantPanelService.setQrCallPointDefaultDevice(tokenB, POINT_B_ENTRANCE, {
        deviceId: created.id,
      }),
    (error) => httpStatus(error) === 404,
  );
});

test('53. Técnico gera e regenera o QR fixo; auditoria regista o técnico como ator', async () => {
  const { tokenService, tenantPanelService, store } = makeStack();
  addTechnician(store);
  const token = tenantToken(tokenService, TECHNICIAN_A, TENANT_A, 'technician', null);
  // Regressão (12/12/2026): o trigger validate_unit_invitation_write
  // recusava o papel technician no INSERT (e na revogação) do convite
  // fixo — HTTP 500 ao gerar o QR como técnico. A migration 0022
  // alarga os papéis do trigger; aqui prova-se o caminho do serviço.
  const first = await tenantPanelService.createQrInvitation(token, {});
  assert.ok(first.token.length >= 32);
  const old = store.fixedInvitations.find((i) => i.id === INV_A);
  assert.equal(old.status, 'revoked');
  assert.equal(old.revoked_by_user_id, TECHNICIAN_A);
  assert.equal(old.revoked_by_membership_id, MEMBERSHIP_A_TECHNICIAN);
  const second = await tenantPanelService.createQrInvitation(token, {});
  assert.ok(second.token.length >= 32);
  assert.notEqual(second.token, first.token);
  const approved = store.fixedInvitations.filter(
    (i) => i.tenant_id === TENANT_A && i.status === 'approved',
  );
  assert.equal(approved.length, 1);
  const audit = store.auditLog.filter((a) => a.action === 'qr_invitation_created');
  assert.equal(audit.length, 2);
  assert.ok(audit.every((a) => a.actor_user_id === TECHNICIAN_A && a.actor_role === 'technician' && a.tenant_id === TENANT_A));
});
