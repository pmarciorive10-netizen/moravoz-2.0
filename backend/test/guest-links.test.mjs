import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { createHash, generateKeyPairSync } from 'node:crypto';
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
import { GateService } from '../dist/core/gate/gate.service.js';
import { EmailService } from '../dist/core/email/email.service.js';
import { GuestLinkService, hashGuestLinkToken } from '../dist/core/guest-links/guest-link.service.js';
import { GuestLinkController } from '../dist/core/guest-links/guest-link.controller.js';
import { GuestLinkRateLimiter } from '../dist/core/guest-links/guest-link-rate-limiter.js';
import { validateCreateGuestLinkInput } from '../dist/core/guest-links/guest-link.types.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const UNIT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UNIT_A2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const UNIT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_RESIDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const USER_RESIDENT_OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02';
const USER_ORG_ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03';
const USER_SYNDIC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04';
const USER_DOORMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05';
const USER_DEPENDENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa06';
const OWNER_EMAIL = 'dono@moravoz.local';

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
    { id: USER_RESIDENT, full_name: 'Maria Moradora', email: 'maria@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_RESIDENT_OWNER, full_name: 'João Dono da Casa', email: 'joao@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_ORG_ADMIN, full_name: 'Ana Administradora', email: 'ana@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_SYNDIC, full_name: 'Carlos Síndico', email: 'carlos@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_DOORMAN, full_name: 'José Porteiro', email: 'jose@moravoz.local', status: 'active', is_global_admin: false },
    { id: USER_DEPENDENT, full_name: 'Filho Dependente', email: 'filho@moravoz.local', status: 'active', is_global_admin: false },
  ];
}

function emptyStore() {
  return {
    organizations: [],
    units: [],
    memberships: [],
    guestLinks: [],
    devices: [],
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
 * Semeia um condomínio completo no store: imóvel, duas unidades,
 * módulo do portão e vínculos (moradora, proprietário, org_admin,
 * síndico, porteiro e dependente). É o ponto de partida dos testes
 * de links de convidado.
 */
function seedCondominium(store, nextId, nowIso) {
  const stamp = nowIso();
  store.organizations.push({
    id: TENANT_A,
    name: 'Residencial Vista Alegre',
    slug: 'residencial-vista-alegre',
    document_number: null,
    organization_type: 'condominium',
    status: 'active',
    timezone: 'America/Sao_Paulo',
    logo_url: null,
    address: 'Rua das Flores, 100 · São Paulo, SP',
    latitude: null,
    longitude: null,
    plan: 'professional',
    entrance_photo_url: null,
    declared_unit_count: 2,
    created_at: stamp,
    updated_at: stamp,
  });
  for (const [id, code] of [[UNIT_A, '101 Bloco A'], [UNIT_A2, '102 Bloco A']]) {
    store.units.push({
      id,
      tenant_id: TENANT_A,
      code,
      block_label: 'Bloco A',
      floor_label: null,
      unit_type: 'apartment',
      status: 'active',
      created_at: stamp,
      updated_at: stamp,
    });
  }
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
  store.memberships.push(
    { id: 'mem-res-a', tenant_id: TENANT_A, user_id: USER_RESIDENT, unit_id: UNIT_A, role: 'resident', status: 'active' },
    { id: 'mem-resowner-a', tenant_id: TENANT_A, user_id: USER_RESIDENT_OWNER, unit_id: UNIT_A, role: 'resident_owner', status: 'active' },
    { id: 'mem-orgadmin-a', tenant_id: TENANT_A, user_id: USER_ORG_ADMIN, unit_id: null, role: 'org_admin', status: 'active' },
    { id: 'mem-syndic-a', tenant_id: TENANT_A, user_id: USER_SYNDIC, unit_id: null, role: 'syndic', status: 'active' },
    { id: 'mem-door-a', tenant_id: TENANT_A, user_id: USER_DOORMAN, unit_id: null, role: 'doorman', status: 'active' },
    { id: 'mem-dep-a', tenant_id: TENANT_A, user_id: USER_DEPENDENT, unit_id: UNIT_A, role: 'dependent', status: 'active' },
  );
  void nextId;
}

function seedTenantB(store, nowIso) {
  const stamp = nowIso();
  store.organizations.push({
    id: TENANT_B,
    name: 'Residencial Parque Verde',
    slug: 'residencial-parque-verde',
    document_number: null,
    organization_type: 'condominium',
    status: 'active',
    timezone: 'America/Sao_Paulo',
    logo_url: null,
    address: null,
    latitude: null,
    longitude: null,
    plan: 'basic',
    entrance_photo_url: null,
    declared_unit_count: 1,
    created_at: stamp,
    updated_at: stamp,
  });
  store.units.push({
    id: UNIT_B,
    tenant_id: TENANT_B,
    code: '201 Bloco B',
    block_label: 'Bloco B',
    floor_label: null,
    unit_type: 'apartment',
    status: 'active',
    created_at: stamp,
    updated_at: stamp,
  });
  store.memberships.push(
    { id: 'mem-res-b', tenant_id: TENANT_B, user_id: USER_RESIDENT, unit_id: UNIT_B, role: 'resident', status: 'active' },
  );
}

function linkViewRow(store, link) {
  const unit = store.units.find((u) => u.id === link.unit_id);
  return { ...link, unit_code: unit ? unit.code : '' };
}

/**
 * Handlers das consultas de links de convidado (`-- guest-link:*`),
 * partilhados pelos dois pools falsos (o global e o de tenant).
 */
function handleGuestLinkQuery(store, nextId, nowIso, text, params) {
  // A revogação vem ANTES de `guest-link:revoke`: o marcador
  // `guest-link:get-for-revoke` contém `guest-link:revoke`.
  if (text.includes('guest-link:get-for-revoke')) {
    const [tenantId, linkId, unitId] = params;
    const link = store.guestLinks.find(
      (l) =>
        l.tenant_id === tenantId &&
        l.id === linkId &&
        (unitId === null || l.unit_id === unitId),
    );
    if (!link) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [linkViewRow(store, link)], rowCount: 1 };
  }
  if (text.includes('guest-link:lookup-by-hash')) {
    const [tokenHash] = params;
    const link = store.guestLinks.find((l) => l.token_hash === tokenHash);
    if (!link) {
      return { rows: [], rowCount: 0 };
    }
    const org = store.organizations.find((o) => o.id === link.tenant_id);
    const unit = store.units.find((u) => u.id === link.unit_id);
    if (!org || !unit) {
      return { rows: [], rowCount: 0 };
    }
    return {
      rows: [
        {
          id: link.id,
          tenant_id: link.tenant_id,
          unit_id: link.unit_id,
          organization_name: org.name,
          unit_code: unit.code,
          visitor_name: link.visitor_name,
          status: link.status,
          valid_from: link.valid_from,
          valid_until: link.valid_until,
          max_uses: link.max_uses,
          use_count: link.use_count,
        },
      ],
      rowCount: 1,
    };
  }
  if (text.includes('guest-link:mark-used')) {
    const [tenantId, id] = params;
    const link = store.guestLinks.find(
      (l) => l.tenant_id === tenantId && l.id === id,
    );
    if (!link) {
      return { rows: [], rowCount: 0 };
    }
    const now = Date.now();
    const usable =
      link.status === 'active' &&
      new Date(link.valid_from).getTime() <= now &&
      new Date(link.valid_until).getTime() >= now &&
      (link.max_uses === null || link.use_count < link.max_uses);
    if (!usable) {
      return { rows: [], rowCount: 0 };
    }
    link.last_used_at = nowIso();
    link.use_count += 1;
    link.updated_at = link.last_used_at;
    return { rows: [{ id: link.id }], rowCount: 1 };
  }
  if (text.includes('guest-link:insert')) {
    const [tenant_id, unit_id, token_hash, visitor_name, valid_from, valid_until, max_uses, created_by] = params;
    if (store.guestLinks.some((l) => l.token_hash === token_hash)) {
      const error = new Error('duplicate key value violates unique constraint "uq_guest_links_token_hash"');
      error.code = '23505';
      throw error;
    }
    const stamp = nowIso();
    const link = {
      id: nextId(),
      seq: store.guestLinks.length + 1,
      tenant_id,
      unit_id,
      token_hash,
      visitor_name,
      valid_from,
      valid_until,
      max_uses,
      use_count: 0,
      status: 'active',
      created_by,
      created_at: stamp,
      updated_at: stamp,
      last_used_at: null,
    };
    store.guestLinks.push(link);
    return { rows: [{ ...link }], rowCount: 1 };
  }
  if (text.includes('guest-link:list')) {
    const [tenantId, unitId] = params;
    const rows = store.guestLinks
      .filter(
        (l) =>
          l.tenant_id === tenantId &&
          (unitId === null || l.unit_id === unitId),
      )
      .sort((a, b) => b.seq - a.seq)
      .map((l) => linkViewRow(store, l));
    return { rows, rowCount: rows.length };
  }
  if (text.includes('guest-link:revoke')) {
    const [tenantId, linkId] = params;
    const link = store.guestLinks.find(
      (l) => l.tenant_id === tenantId && l.id === linkId,
    );
    if (!link) {
      return { rows: [], rowCount: 0 };
    }
    link.status = 'revoked';
    link.updated_at = nowIso();
    return { rows: [], rowCount: 1 };
  }
  if (text.includes('guest-link:get-unit')) {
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
  if (text.includes('guest-link:org-for-email')) {
    const [tenantId] = params;
    const org = store.organizations.find((o) => o.id === tenantId);
    if (!org) {
      return { rows: [], rowCount: 0 };
    }
    return {
      rows: [{ name: org.name, timezone: org.timezone }],
      rowCount: 1,
    };
  }
  return null;
}

/**
 * Pool em memória que simula o pool DEDICADO `moravoz_global_admin`:
 * operações públicas de convidados e despacho do portão.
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

        const guestLink = handleGuestLinkQuery(store, nextId, nowIso, text, params);
        if (guestLink) {
          return guestLink;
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
 * validação do vínculo da sessão e links do próprio condomínio.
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

        const guestLink = handleGuestLinkQuery(store, nextId, nowIso, text, params);
        if (guestLink) {
          return guestLink;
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

async function makeStack(users, store, rateLimiter, emailService) {
  // A URL do link usa o fallback quando GUEST_APP_URL não está
  // definida; sem isto, o ambiente onde os testes correm podia mudar
  // o resultado esperado. O email também é isolado: sem chave, o
  // `EmailService` real é um no-op honesto (`emailSent: false`).
  delete process.env.GUEST_APP_URL;
  delete process.env.EMAIL_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_PROVIDER;
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const configService = new AppConfigService(config);
  const tokenService = new AuthTokenService(configService);
  const tenantContext = new TenantContextService();
  const logger = new SanitizedLoggerService(tenantContext);
  const authContext = new AuthContextService();
  const appPool = createFakeAppPool(store);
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
  const publisherStub = {
    publishGateCommand: async () => ({
      published: false,
      reason: 'mqtt_not_configured',
    }),
  };
  const gateService = new GateService(dbAccess, authSessionService, publisherStub);
  const limiter = rateLimiter ?? new GuestLinkRateLimiter();
  const email = emailService ?? makeFakeEmailService();
  const guestLinkService = new GuestLinkService(
    dbAccess,
    authSessionService,
    gateService,
    limiter,
    email,
  );
  const guestLinkController = new GuestLinkController(guestLinkService);
  const guard = new JwtAuthGuard(tokenService);
  return {
    tokenService,
    authSessionService,
    gateService,
    guestLinkService,
    guestLinkController,
    guard,
    emailService: email,
    store,
    nextId: globalAdminPool.nextId,
    nowIso: globalAdminPool.nowIso,
  };
}

/**
 * Email falso (mesmo padrão dos testes de convites): regista os
 * envios e responde `{sent: true}` — simula o Resend configurado.
 */
function makeFakeEmailService() {
  const sent = [];
  return {
    sent,
    async sendGuestLink(input) {
      sent.push({ kind: 'guest-link', ...input });
      return { sent: true };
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

function tokenFromUrl(url) {
  return new URL(url).searchParams.get('token');
}

function makeSeededStack() {
  const users = makeUsers();
  const store = emptyStore();
  let idCounter = 5000;
  const nextId = () => {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  seedCondominium(store, nextId, () => new Date().toISOString());
  return { users, store };
}

const LINK_BODY = {
  visitorName: 'Ana Beatriz Souza',
  validFrom: pastIso(1),
  validUntil: futureIso(24 * 3),
};

test('1. GuestLinkRateLimiter: 5 tentativas por IP e por link, depois 429', () => {
  const limiter = new GuestLinkRateLimiter();
  const token = 'a'.repeat(43);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    limiter.check('203.0.113.10', token);
  }
  assert.throws(
    () => limiter.check('203.0.113.10', token),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'sexta tentativa do mesmo IP é 429',
  );
  // O mesmo link, a partir de outro IP, também está bloqueado
  // (o limite por link é independente do IP).
  assert.throws(
    () => limiter.check('203.0.113.99', token),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'limite por link bloqueia outros IPs',
  );
  // Outro link, a partir de outro IP, não é afetado.
  limiter.check('203.0.113.99', 'b'.repeat(43));
});

test('2. validateCreateGuestLinkInput: válido e casos inválidos', () => {
  const valid = validateCreateGuestLinkInput(LINK_BODY);
  assert.equal(valid.visitorName, 'Ana Beatriz Souza');
  assert.equal(valid.unitId, null);
  assert.equal(valid.maxUses, null);
  assert.equal(valid.visitorEmail, null);
  assert.ok(valid.validFrom instanceof Date);
  assert.ok(valid.validUntil > valid.validFrom);

  const withMaxUses = validateCreateGuestLinkInput({ ...LINK_BODY, maxUses: 2 });
  assert.equal(withMaxUses.maxUses, 2);

  // visitorEmail é opcional; quando presente, é normalizado
  // (espaços fora e minúsculas) e validado como email.
  const withEmail = validateCreateGuestLinkInput({
    ...LINK_BODY,
    visitorEmail: '  Ana@Exemplo.COM ',
  });
  assert.equal(withEmail.visitorEmail, 'ana@exemplo.com');

  const cases = [
    [{ ...LINK_BODY, visitorName: 'A' }, 'nome curto'],
    [{ ...LINK_BODY, visitorName: 'x'.repeat(81) }, 'nome longo'],
    [{ ...LINK_BODY, visitorName: 42 }, 'nome não é texto'],
    [{ ...LINK_BODY, validFrom: futureIso(5), validUntil: futureIso(1) }, 'fim antes do início'],
    [{ ...LINK_BODY, validFrom: futureIso(1), validUntil: futureIso(1) }, 'fim igual ao início'],
    [{ ...LINK_BODY, validFrom: 'não-data' }, 'data inválida'],
    [{ ...LINK_BODY, maxUses: 0 }, 'maxUses zero'],
    [{ ...LINK_BODY, maxUses: -1 }, 'maxUses negativo'],
    [{ ...LINK_BODY, maxUses: 1.5 }, 'maxUses não inteiro'],
    [{ ...LINK_BODY, maxUses: '2' }, 'maxUses não é número'],
    [{ ...LINK_BODY, unitId: 42 }, 'unitId não é texto'],
    [{ ...LINK_BODY, visitorEmail: 'nao-email' }, 'visitorEmail sem @'],
    [{ ...LINK_BODY, visitorEmail: 'ana@' }, 'visitorEmail sem domínio'],
    [{ ...LINK_BODY, visitorEmail: 'ana@exemplo' }, 'visitorEmail sem ponto no domínio'],
    [{ ...LINK_BODY, visitorEmail: 'ana @exemplo.com' }, 'visitorEmail com espaço'],
    [{ ...LINK_BODY, visitorEmail: 42 }, 'visitorEmail não é texto'],
    [{ ...LINK_BODY, visitorEmail: 'a@b' }, 'visitorEmail curto demais e sem ponto'],
    [null, 'corpo ausente'],
  ];
  for (const [body, label] of cases) {
    assert.throws(
      () => validateCreateGuestLinkInput(body),
      (error) => error.status === 400,
      label,
    );
  }
});

test('3. Moradora cria link: 201, URL completa com token, só o hash SHA-256 fica guardado', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  assert.equal(created.visitorName, 'Ana Beatriz Souza');
  assert.equal(created.status, 'active');
  assert.equal(created.organizationId, TENANT_A);
  assert.equal(created.unitId, UNIT_A);
  assert.equal(created.unitCode, '101 Bloco A');
  assert.equal(created.maxUses, null);
  assert.equal(created.useCount, 0);
  assert.equal(created.lastUsedAt, null);
  assert.ok(created.id);
  assert.ok(created.createdAt);
  // Sem visitorEmail, o comportamento é o de sempre: o link é
  // criado, a URL vem para partilha manual e emailSent é false.
  assert.equal(created.emailSent, false);

  // A URL completa só existe na resposta de criação.
  assert.match(
    created.url,
    /^https:\/\/moravoz-guest\.onrender\.com\/convidado\?token=[A-Za-z0-9_-]{43}$/,
  );
  const linkToken = tokenFromUrl(created.url);
  assert.equal(linkToken.length, 43);

  // Só o hash fica guardado: SHA-256 hex do token, nunca o token.
  assert.equal(store.guestLinks.length, 1);
  const stored = store.guestLinks[0];
  assert.equal(stored.token_hash, createHash('sha256').update(linkToken, 'utf8').digest('hex'));
  assert.match(stored.token_hash, /^[0-9a-f]{64}$/);
  assert.equal(stored.token_hash, hashGuestLinkToken(linkToken));
  assert.equal('token' in stored, false);
  assert.equal(JSON.stringify(store).includes(linkToken), false);

  // A listagem devolve a vista SEM o token nem a URL.
  const listed = await guestLinkService.listGuestLinksForMobile(token);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);
  assert.equal('url' in listed[0], false);
  assert.equal('token' in listed[0], false);
});

test('4. Papéis: resident, resident_owner, org_admin e syndic gerem; doorman e dependent recebem 403', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);

  const resident = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const residentOwner = tenantToken(tokenService, USER_RESIDENT_OWNER, TENANT_A, 'resident_owner', UNIT_A);
  const orgAdmin = tenantToken(tokenService, USER_ORG_ADMIN, TENANT_A, 'org_admin', null);
  const syndic = tenantToken(tokenService, USER_SYNDIC, TENANT_A, 'syndic', null);
  const doorman = tenantToken(tokenService, USER_DOORMAN, TENANT_A, 'doorman', null);
  const dependent = tenantToken(tokenService, USER_DEPENDENT, TENANT_A, 'dependent', UNIT_A);

  // Cada papel com acesso cria (o org_admin e o síndico indicam a unidade).
  const createdResident = await guestLinkService.createGuestLinkForMobile(resident, LINK_BODY);
  assert.equal(createdResident.unitId, UNIT_A);
  const createdOwner = await guestLinkService.createGuestLinkForMobile(residentOwner, {
    ...LINK_BODY,
    visitorName: 'Bruno Alves',
  });
  assert.equal(createdOwner.unitId, UNIT_A);
  const createdAdmin = await guestLinkService.createGuestLinkForMobile(orgAdmin, {
    ...LINK_BODY,
    unitId: UNIT_A2,
    visitorName: 'Carla Mendes',
  });
  assert.equal(createdAdmin.unitId, UNIT_A2);
  const createdSyndic = await guestLinkService.createGuestLinkForMobile(syndic, {
    ...LINK_BODY,
    unitId: UNIT_A,
    visitorName: 'Diego Rocha',
  });
  assert.equal(createdSyndic.unitId, UNIT_A);

  // org_admin/síndico sem unidade na sessão e sem unitId: 400.
  await assert.rejects(
    () => guestLinkService.createGuestLinkForMobile(orgAdmin, LINK_BODY),
    (error) => error.status === 400,
  );

  // doorman e dependent: 403 na criação e na listagem.
  for (const [badToken, label] of [
    [doorman, 'doorman'],
    [dependent, 'dependent'],
  ]) {
    await assert.rejects(
      () => guestLinkService.createGuestLinkForMobile(badToken, LINK_BODY),
      (error) => error instanceof ForbiddenException,
      `criação por ${label}`,
    );
    await assert.rejects(
      () => guestLinkService.listGuestLinksForMobile(badToken),
      (error) => error instanceof ForbiddenException,
      `listagem por ${label}`,
    );
    await assert.rejects(
      () => guestLinkService.revokeGuestLinkForMobile(badToken, createdResident.id),
      (error) => error instanceof ForbiddenException,
      `revogação por ${label}`,
    );
  }
  assert.equal(store.guestLinks.length, 4);
});

test('5. Isolamento por tenant e por unidade: moradora só vê os links da sua unidade', async () => {
  const { users, store } = makeSeededStack();
  seedTenantB(store, () => new Date().toISOString());
  const { tokenService, guestLinkService } = await makeStack(users, store);

  const residentA = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const residentB = tenantToken(tokenService, USER_RESIDENT, TENANT_B, 'resident', UNIT_B);
  const orgAdminA = tenantToken(tokenService, USER_ORG_ADMIN, TENANT_A, 'org_admin', null);

  const linkA = await guestLinkService.createGuestLinkForMobile(residentA, LINK_BODY);
  const linkA2 = await guestLinkService.createGuestLinkForMobile(orgAdminA, {
    ...LINK_BODY,
    unitId: UNIT_A2,
    visitorName: 'Visitante da 102',
  });
  const linkB = await guestLinkService.createGuestLinkForMobile(residentB, {
    ...LINK_BODY,
    visitorName: 'Visitante do outro condomínio',
  });

  // A moradora da 101 só vê o link da 101, não o da 102 nem o do outro condomínio.
  const listedA = await guestLinkService.listGuestLinksForMobile(residentA);
  assert.deepEqual(listedA.map((l) => l.id), [linkA.id]);
  // O org_admin sem unidade vê os links do condomínio todo.
  const listedAdmin = await guestLinkService.listGuestLinksForMobile(orgAdminA);
  assert.deepEqual(
    listedAdmin.map((l) => l.id).sort(),
    [linkA.id, linkA2.id].sort(),
  );
  // A moradora do condomínio B só vê o link de B.
  const listedB = await guestLinkService.listGuestLinksForMobile(residentB);
  assert.deepEqual(listedB.map((l) => l.id), [linkB.id]);

  // Criar na unidade de outro tenant: 404.
  await assert.rejects(
    () =>
      guestLinkService.createGuestLinkForMobile(residentB, {
        ...LINK_BODY,
        unitId: UNIT_A,
      }),
    (error) => error.status === 404,
    'unidade de outro tenant é 404',
  );
  // Revogar o link de outro tenant: 404.
  await assert.rejects(
    () => guestLinkService.revokeGuestLinkForMobile(residentB, linkA.id),
    (error) => error.status === 404,
    'revogar link de outro tenant é 404',
  );
  // Revogar o link de outra unidade do mesmo condomínio: 404 para a moradora.
  await assert.rejects(
    () => guestLinkService.revokeGuestLinkForMobile(residentA, linkA2.id),
    (error) => error.status === 404,
    'revogar link de outra unidade é 404',
  );
  assert.equal(store.guestLinks.length, 3);
});

test('6. Abertura com link válido: device_offline honesto, log com origem guest_link, uso registado', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  const linkToken = tokenFromUrl(created.url);

  // A página do visitante mostra só o mínimo.
  const page = await guestLinkService.findGuestLinkPage(linkToken);
  assert.deepEqual(page, {
    organizationName: 'Residencial Vista Alegre',
    unitCode: '101 Bloco A',
    visitorName: 'Ana Beatriz Souza',
    validUntil: created.validUntil,
  });
  assert.equal('token' in page, false);
  assert.equal('useCount' in page, false);

  const opened = await guestLinkService.openWithGuestLink(linkToken, '203.0.113.10');
  assert.equal(opened.opened, true);
  assert.equal(opened.status, 'device_offline');
  assert.equal(opened.result, 'device_offline');
  assert.equal(opened.resultCode, 'device_offline_no_mqtt');
  assert.equal(opened.gateDeviceId, 'dev-1');
  assert.equal(opened.deviceCode, 'MV-ESP32-0001');
  assert.equal(opened.callSessionId, null);
  assert.match(opened.message, /não abriu/);

  // O comando ficou na auditoria append-only com a origem do link.
  assert.equal(store.gateLogs.length, 1);
  const log = store.gateLogs[0];
  assert.equal(log.trigger_source, 'guest_link');
  assert.equal(log.command_id, opened.commandId);
  assert.equal(log.result, 'device_offline');
  assert.equal(log.triggered_by_user_id, null);
  assert.equal(log.triggered_by_membership_id, null);
  assert.equal(log.call_session_id, null);

  // O uso do link ficou registado.
  const listed = await guestLinkService.listGuestLinksForMobile(token);
  assert.equal(listed[0].useCount, 1);
  assert.ok(listed[0].lastUsedAt);
});

test('7. Multi-uso: sem maxUses abre várias vezes; com maxUses: 2 a terceira é 401', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const unlimited = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  const unlimitedToken = tokenFromUrl(unlimited.url);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const opened = await guestLinkService.openWithGuestLink(unlimitedToken, `203.0.113.${20 + attempt}`);
    assert.equal(opened.opened, true);
    assert.equal(opened.result, 'device_offline');
  }

  const limited = await guestLinkService.createGuestLinkForMobile(token, {
    ...LINK_BODY,
    visitorName: 'Visitante com limite',
    maxUses: 2,
  });
  const limitedToken = tokenFromUrl(limited.url);
  await guestLinkService.openWithGuestLink(limitedToken, '203.0.113.30');
  await guestLinkService.openWithGuestLink(limitedToken, '203.0.113.31');
  await assert.rejects(
    () => guestLinkService.openWithGuestLink(limitedToken, '203.0.113.32'),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.message, 'Link de convidado inválido ou expirado.');
      return true;
    },
    'terceira abertura com maxUses: 2 é 401',
  );

  // Só as aberturas aceites ficaram no log do portão.
  assert.equal(store.gateLogs.length, 5);
  const listed = await guestLinkService.listGuestLinksForMobile(token);
  const limitedView = listed.find((l) => l.id === limited.id);
  assert.equal(limitedView.useCount, 2);
});

test('8. Link errado, expirado, revogado e página inválida: 401/404 genéricos, sem enumeração', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const good = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  const goodToken = tokenFromUrl(good.url);
  const expired = await guestLinkService.createGuestLinkForMobile(token, {
    visitorName: 'Visita passada',
    validFrom: pastIso(48),
    validUntil: pastIso(24),
  });
  const expiredToken = tokenFromUrl(expired.url);
  const revoked = await guestLinkService.createGuestLinkForMobile(token, {
    visitorName: 'Visita cancelada',
    validFrom: pastIso(1),
    validUntil: futureIso(24),
  });
  const revokedToken = tokenFromUrl(revoked.url);
  await guestLinkService.revokeGuestLinkForMobile(token, revoked.id);

  const wrongToken = 'z'.repeat(43);
  assert.notEqual(wrongToken, goodToken);
  const attempts = [
    [wrongToken, 'link inexistente', '203.0.113.11'],
    [expiredToken, 'link expirado', '203.0.113.12'],
    [revokedToken, 'link revogado', '203.0.113.13'],
  ];
  for (const [linkToken, label, ip] of attempts) {
    await assert.rejects(
      () => guestLinkService.openWithGuestLink(linkToken, ip),
      (error) => {
        assert.equal(error.status, 401, label);
        assert.equal(error.message, 'Link de convidado inválido ou expirado.', label);
        return true;
      },
      label,
    );
  }
  // A página do visitante com os mesmos links: 404 genérico.
  for (const [linkToken, label] of attempts) {
    await assert.rejects(
      () => guestLinkService.findGuestLinkPage(linkToken),
      (error) => {
        assert.equal(error.status, 404, label);
        assert.equal(error.message, 'Link de convidado inválido ou expirado.', label);
        return true;
      },
      `página: ${label}`,
    );
  }
  // Nenhuma tentativa falhada abriu o portão nem marcou uso.
  assert.equal(store.gateLogs.length, 0);
  const listed = await guestLinkService.listGuestLinksForMobile(token);
  assert.ok(listed.every((l) => l.useCount === 0));
});

test('9. Rate limit na abertura: 5 tentativas erradas e a 6ª é 429 (por IP e por link)', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const created = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  const linkToken = tokenFromUrl(created.url);
  const wrongToken = 'z'.repeat(43);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      () => guestLinkService.openWithGuestLink(wrongToken, '203.0.113.10'),
      (error) => error.status === 401,
      `tentativa ${attempt + 1} é 401`,
    );
  }
  await assert.rejects(
    () => guestLinkService.openWithGuestLink(wrongToken, '203.0.113.10'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'sexta tentativa do mesmo IP é 429',
  );
  // O mesmo link (o token errado é a chave), de outro IP, também está bloqueado.
  await assert.rejects(
    () => guestLinkService.openWithGuestLink(wrongToken, '203.0.113.20'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
    'limite por link bloqueia outro IP',
  );
  // O link válido, de outro IP, continua a funcionar: o limite é por
  // chave (IP + token), não global.
  const opened = await guestLinkService.openWithGuestLink(linkToken, '203.0.113.30');
  assert.equal(opened.opened, true);
  assert.equal(store.gateLogs.length, 1);
});

test('10. Revogação idempotente: segunda revogação continua 200; link inexistente é 404', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService } = await makeStack(users, store);
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  const first = await guestLinkService.revokeGuestLinkForMobile(token, created.id);
  assert.deepEqual(first, { revoked: true });
  const second = await guestLinkService.revokeGuestLinkForMobile(token, created.id);
  assert.deepEqual(second, { revoked: true }, 'segunda revogação é 200 outra vez');

  const listed = await guestLinkService.listGuestLinksForMobile(token);
  assert.equal(listed[0].status, 'revoked');

  await assert.rejects(
    () =>
      guestLinkService.revokeGuestLinkForMobile(
        token,
        '00000000-0000-4000-8000-000000000099',
      ),
    (error) => error.status === 404,
    'link inexistente é 404',
  );
  assert.equal(store.guestLinks.length, 1);
});

test('11. Controller: sem token é 401; abertura pública e página pelo controller', async () => {
  const { users, store } = makeSeededStack();
  const { tokenService, guestLinkService, guestLinkController, guard } = await makeStack(users, store);

  assert.throws(
    () => guard.canActivate(fakeExecutionContext(fakeHttpRequest(null))),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );
  await assert.rejects(
    () => guestLinkController.listGuestLinksForMobile(fakeHttpRequest(null)),
    (error) => {
      assert.ok(error instanceof UnauthorizedException);
      assert.equal(error.status, 401);
      return true;
    },
  );

  // Abertura pública pelo controller: token vazio é 401 genérico.
  const guestRequest = { ip: '203.0.113.10', headers: {}, socket: {} };
  await assert.rejects(
    () => guestLinkController.openWithGuestLink(guestRequest, ''),
    (error) => {
      assert.equal(error.status, 401);
      assert.equal(error.message, 'Link de convidado inválido ou expirado.');
      return true;
    },
  );
  // Página pública com token inexistente: 404 genérico.
  await assert.rejects(
    () => guestLinkController.findGuestLinkPage('z'.repeat(43)),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.message, 'Link de convidado inválido ou expirado.');
      return true;
    },
  );

  // E2E curto pelo controller: moradora cria, visitante vê a página e abre.
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);
  const created = await guestLinkController.createGuestLinkForMobile(
    fakeHttpRequest(token),
    LINK_BODY,
  );
  const linkToken = tokenFromUrl(created.url);
  const page = await guestLinkController.findGuestLinkPage(linkToken);
  assert.equal(page.organizationName, 'Residencial Vista Alegre');
  const opened = await guestLinkController.openWithGuestLink(guestRequest, linkToken);
  assert.equal(opened.opened, true);
  assert.equal(opened.status, 'device_offline');
  const listed = await guestLinkController.listGuestLinksForMobile(fakeHttpRequest(token));
  assert.equal(listed.links.length, 1);
  assert.equal(listed.links[0].useCount, 1);

  // Token do dono não entra nas rotas de tenant.
  await assert.rejects(
    () => guestLinkService.listGuestLinksForMobile(ownerToken(tokenService)),
    InvalidAuthTokenError,
  );
});

test('12. Com visitorEmail e email configurado: link enviado por email, emailSent true, email não guardado', async () => {
  const { users, store } = makeSeededStack();
  const stack = await makeStack(users, store);
  const { tokenService, guestLinkService } = stack;
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, {
    ...LINK_BODY,
    visitorEmail: 'ana@exemplo.com',
  });
  assert.equal(created.emailSent, true);
  assert.ok(created.url.includes('/convidado?token='));

  // O envio levou o essencial: condomínio, unidade, visitante, o
  // link e a janela de validade.
  assert.equal(stack.emailService.sent.length, 1);
  const sent = stack.emailService.sent[0];
  assert.equal(sent.kind, 'guest-link');
  assert.equal(sent.toEmail, 'ana@exemplo.com');
  assert.equal(sent.visitorName, 'Ana Beatriz Souza');
  assert.equal(sent.organizationName, 'Residencial Vista Alegre');
  assert.equal(sent.unitCode, '101 Bloco A');
  assert.equal(sent.guestLinkUrl, created.url);
  assert.ok(sent.validFrom instanceof Date);
  assert.ok(sent.validUntil instanceof Date);
  assert.equal(sent.validUntil.getTime(), new Date(LINK_BODY.validUntil).getTime());
  assert.equal(sent.timeZone, 'America/Sao_Paulo');

  // O link ficou guardado como sempre — e o email do visitante NÃO
  // ficou guardado em lado nenhum (transiente, como o WhatsApp).
  assert.equal(store.guestLinks.length, 1);
  assert.equal(JSON.stringify(store).includes('ana@exemplo.com'), false);
  assert.equal('visitor_email' in store.guestLinks[0], false);
  assert.equal('visitorEmail' in store.guestLinks[0], false);

  // A listagem continua sem URL nem email.
  const listed = await guestLinkService.listGuestLinksForMobile(token);
  assert.equal(listed.length, 1);
  assert.equal('url' in listed[0], false);
  assert.equal(JSON.stringify(listed).includes('ana@exemplo.com'), false);
});

test('13. Com visitorEmail mas sem email configurado (EmailService real, sem chave): link criado com emailSent false + URL para partilha manual', async () => {
  const { users, store } = makeSeededStack();
  const stack = await makeStack(users, store, undefined, new EmailService());
  const { tokenService, guestLinkService } = stack;
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, {
    ...LINK_BODY,
    visitorEmail: 'ana@exemplo.com',
  });
  // Nunca se diz que o email saiu quando não saiu.
  assert.equal(created.emailSent, false);
  assert.match(
    created.url,
    /^https:\/\/moravoz-guest\.onrender\.com\/convidado\?token=[A-Za-z0-9_-]{43}$/,
  );
  assert.equal(store.guestLinks.length, 1);
  assert.equal(store.guestLinks[0].visitor_name, 'Ana Beatriz Souza');

  // O link funciona na mesma: a página e a abertura não dependem do email.
  const linkToken = tokenFromUrl(created.url);
  const page = await guestLinkService.findGuestLinkPage(linkToken);
  assert.equal(page.organizationName, 'Residencial Vista Alegre');
  const opened = await guestLinkService.openWithGuestLink(linkToken, '203.0.113.40');
  assert.equal(opened.opened, true);
  assert.equal(opened.result, 'device_offline');
});

test('14. visitorEmail inválido é 400 e não cria link nem tenta enviar', async () => {
  const { users, store } = makeSeededStack();
  const stack = await makeStack(users, store);
  const { tokenService, guestLinkService } = stack;
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  for (const badEmail of ['nao-email', 'ana@', 'ana@exemplo', 42]) {
    await assert.rejects(
      () =>
        guestLinkService.createGuestLinkForMobile(token, {
          ...LINK_BODY,
          visitorEmail: badEmail,
        }),
      (error) => error.status === 400,
      `visitorEmail inválido: ${String(badEmail)}`,
    );
  }
  assert.equal(store.guestLinks.length, 0);
  assert.equal(stack.emailService.sent.length, 0);
});

test('15. Sem visitorEmail, o email nunca é tentado (comportamento de sempre)', async () => {
  const { users, store } = makeSeededStack();
  const stack = await makeStack(users, store);
  const { tokenService, guestLinkService } = stack;
  const token = tenantToken(tokenService, USER_RESIDENT, TENANT_A, 'resident', UNIT_A);

  const created = await guestLinkService.createGuestLinkForMobile(token, LINK_BODY);
  assert.equal(created.emailSent, false);
  assert.ok(created.url.includes('/convidado?token='));
  assert.equal(stack.emailService.sent.length, 0);
  assert.equal(store.guestLinks.length, 1);
});

test('16. EmailService.sendGuestLink: assunto e corpo em PT-BR com condomínio, visitante, link e validade', async () => {
  // O envio real (Resend) é verificado com o `fetch` intercetado:
  // sem chave, é no-op honesto; com chave, o pedido leva o corpo
  // esperado. Não há rede nestes testes.
  delete process.env.EMAIL_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_PROVIDER;
  const unconfigured = new EmailService();
  const notSent = await unconfigured.sendGuestLink({
    toEmail: 'ana@exemplo.com',
    visitorName: 'Ana Beatriz Souza',
    organizationName: 'Residencial Vista Alegre',
    unitCode: '101 Bloco A',
    guestLinkUrl: 'https://moravoz-guest.onrender.com/convidado?token=abc',
    validFrom: new Date('2026-12-05T08:00:00.000Z'),
    validUntil: new Date('2026-12-08T08:00:00.000Z'),
  });
  assert.deepEqual(notSent, { sent: false, reason: 'email_not_configured' });

  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200 };
  };
  try {
    process.env.EMAIL_API_KEY = 're_test_key';
    process.env.EMAIL_FROM = 'MoraVoz <ola@moravoz.app>';
    const configured = new EmailService();
    const sent = await configured.sendGuestLink({
      toEmail: 'ana@exemplo.com',
      visitorName: 'Ana Beatriz Souza',
      organizationName: 'Residencial Vista Alegre',
      unitCode: '101 Bloco A',
      guestLinkUrl: 'https://moravoz-guest.onrender.com/convidado?token=abc',
      validFrom: new Date('2026-12-05T08:00:00.000Z'),
      validUntil: new Date('2026-12-08T08:00:00.000Z'),
    });
    assert.deepEqual(sent, { sent: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://api.resend.com/emails');
    const body = JSON.parse(requests[0].options.body);
    assert.equal(body.from, 'MoraVoz <ola@moravoz.app>');
    assert.deepEqual(body.to, ['ana@exemplo.com']);
    assert.match(body.subject, /Residencial Vista Alegre/);
    assert.match(body.text, /Ana Beatriz Souza/);
    assert.match(body.text, /Residencial Vista Alegre/);
    assert.match(body.text, /101 Bloco A/);
    assert.match(body.text, /https:\/\/moravoz-guest\.onrender\.com\/convidado\?token=abc/);
    // A validade é mostrada em PT-BR no fuso do condomínio
    // («5 de dez. de 2026, 05:00» até «8 de dez. de 2026, 05:00»,
    // America/Sao_Paulo = UTC-3).
    assert.match(body.text, /5 de dez\. de 2026, 05:00/);
    assert.match(body.text, /8 de dez\. de 2026, 05:00/);
    assert.match(body.html, /Residencial Vista Alegre/);
    assert.match(body.html, /convidado\?token=abc/);
    // A chave nunca vai no corpo; vai no cabeçalho Authorization.
    assert.equal(JSON.stringify(body).includes('re_test_key'), false);
    assert.equal(requests[0].options.headers.Authorization, 'Bearer re_test_key');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM;
    delete process.env.EMAIL_PROVIDER;
  }
});
