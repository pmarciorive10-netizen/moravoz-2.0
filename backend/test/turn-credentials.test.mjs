import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { HttpException } from '@nestjs/common';

import { validateBackendEnv } from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import { TenantContextService } from '../dist/core/tenancy/tenant-context.service.js';
import { SanitizedLoggerService } from '../dist/shared/logging/sanitized-logger.service.js';
import { TurnService } from '../dist/core/turn/turn.service.js';
import {
  GuestTurnController,
  TurnController,
} from '../dist/core/turn/turn.controller.js';
import { GuestRateLimiter } from '../dist/core/guest/guest-rate-limiter.js';
import {
  GOOGLE_STUN_URL,
  parseCloudflareIceServers,
} from '../dist/core/turn/turn.types.js';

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

function makeLogger() {
  return new SanitizedLoggerService(new TenantContextService());
}

function makeService(turnOverrides = {}) {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(
    createBaseTestEnv(keyPair, {
      CLOUDFLARE_TURN_KEY_ID: 'test-turn-key-id-1234',
      CLOUDFLARE_API_TOKEN: 'test-turn-key-secret',
      ...turnOverrides,
    }),
  );
  const configService = new AppConfigService(config);
  return new TurnService(configService, makeLogger());
}

function cloudflareBody() {
  return {
    iceServers: [
      {
        urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'],
      },
      {
        urls: [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ],
        username: 'turn-user-abc',
        credential: 'turn-credential-xyz',
      },
    ],
  };
}

function stubFetch(handler) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function okResponse(body) {
  return {
    ok: true,
    status: 201,
    json: async () => body,
  };
}

test('env: sem TURN configurado, o arranque não falha e o TURN fica desativado', () => {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  assert.equal(config.turn.enabled, false);
  assert.equal(config.turn.keyId, null);
  assert.equal(config.turn.keySecret, null);
  assert.equal(config.turn.credentialTtlSeconds, 3600);
  assert.equal(config.turn.requestTimeoutMs, 5000);
  assert.equal(config.turn.apiBaseUrl, 'https://rtc.live.cloudflare.com');
});

test('env: TURN com os dois valores ativa; só um deles é erro', () => {
  const keyPair = makeTestKeyPair();
  const both = validateBackendEnv(
    createBaseTestEnv(keyPair, {
      CLOUDFLARE_TURN_KEY_ID: 'test-turn-key-id-1234',
      CLOUDFLARE_API_TOKEN: 'test-turn-key-secret',
    }),
  );
  assert.equal(both.turn.enabled, true);
  assert.equal(both.turn.keyId, 'test-turn-key-id-1234');

  assert.throws(() =>
    validateBackendEnv(
      createBaseTestEnv(keyPair, {
        CLOUDFLARE_TURN_KEY_ID: 'test-turn-key-id-1234',
      }),
    ),
  );
  assert.throws(() =>
    validateBackendEnv(
      createBaseTestEnv(keyPair, {
        CLOUDFLARE_API_TOKEN: 'test-turn-key-secret',
      }),
    ),
  );
});

test('env: TTL e timeout fora do intervalo são erro; base URL tem de ser https', () => {
  const keyPair = makeTestKeyPair();
  assert.throws(() =>
    validateBackendEnv(
      createBaseTestEnv(keyPair, { TURN_CREDENTIAL_TTL_SECONDS: '30' }),
    ),
  );
  assert.throws(() =>
    validateBackendEnv(
      createBaseTestEnv(keyPair, { TURN_CREDENTIAL_TTL_SECONDS: '90000' }),
    ),
  );
  assert.throws(() =>
    validateBackendEnv(
      createBaseTestEnv(keyPair, { TURN_API_BASE_URL: 'http://example.com' }),
    ),
  );
  const custom = validateBackendEnv(
    createBaseTestEnv(keyPair, { TURN_CREDENTIAL_TTL_SECONDS: '600' }),
  );
  assert.equal(custom.turn.credentialTtlSeconds, 600);
});

test('parseCloudflareIceServers: aceita a resposta válida e rejeita malformadas', () => {
  const parsed = parseCloudflareIceServers(cloudflareBody());
  assert.ok(parsed);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[1].urls, [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:443?transport=tcp',
  ]);
  assert.equal(parsed[1].username, 'turn-user-abc');
  assert.equal(parsed[1].credential, 'turn-credential-xyz');

  assert.equal(parseCloudflareIceServers({}), null);
  assert.equal(parseCloudflareIceServers({ iceServers: [] }), null);
  assert.equal(parseCloudflareIceServers({ iceServers: [{ foo: 1 }] }), null);
  assert.equal(
    parseCloudflareIceServers({
      iceServers: [{ urls: 'turn:x', username: 'u' }],
    }),
    null,
  );
  assert.equal(
    parseCloudflareIceServers({
      iceServers: Array.from({ length: 9 }, () => ({ urls: 'stun:x' })),
    }),
    null,
  );
});

test('service: sem TURN configurado devolve só STUN e não chama a Cloudflare', async () => {
  const keyPair = makeTestKeyPair();
  const config = validateBackendEnv(createBaseTestEnv(keyPair));
  const service = new TurnService(
    new AppConfigService(config),
    makeLogger(),
  );
  const stub = stubFetch(() => {
    throw new Error('não devia chamar o fetch');
  });
  try {
    const result = await service.getIceServers();
    assert.deepEqual(result, {
      iceServers: [{ urls: GOOGLE_STUN_URL }],
      ttlSeconds: 3600,
    });
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('service: com TURN configurado pede credenciais e põe o STUN do Google primeiro', async () => {
  const service = makeService({ TURN_CREDENTIAL_TTL_SECONDS: '600' });
  const stub = stubFetch(() => okResponse(cloudflareBody()));
  try {
    const result = await service.getIceServers();
    assert.equal(result.ttlSeconds, 600);
    assert.equal(result.iceServers[0].urls, GOOGLE_STUN_URL);
    assert.equal(result.iceServers.length, 3);
    const turnEntry = result.iceServers[2];
    assert.equal(turnEntry.username, 'turn-user-abc');
    assert.equal(turnEntry.credential, 'turn-credential-xyz');
    assert.equal(stub.calls.length, 1);
    const call = stub.calls[0];
    assert.equal(
      call.url,
      'https://rtc.live.cloudflare.com/v1/turn/keys/test-turn-key-id-1234/credentials/generate-ice-servers',
    );
    assert.equal(call.options.method, 'POST');
    assert.equal(
      call.options.headers.Authorization,
      'Bearer test-turn-key-secret',
    );
    assert.equal(JSON.parse(call.options.body).ttl, 600);
  } finally {
    stub.restore();
  }
});

test('service: HTTP não-2xx, erro de rede e JSON malformado caem para só STUN', async () => {
  const service = makeService();
  const cases = [
    { ok: false, status: 401, json: async () => ({}) },
    {
      ok: true,
      status: 201,
      json: async () => {
        throw new Error('bad json');
      },
    },
    { ok: true, status: 201, json: async () => ({ iceServers: [] }) },
  ];
  for (const response of cases) {
    const stub = stubFetch(() => response);
    try {
      const result = await service.getIceServers();
      assert.deepEqual(result.iceServers, [{ urls: GOOGLE_STUN_URL }]);
    } finally {
      stub.restore();
    }
  }
  const throwing = stubFetch(() => {
    throw new Error('rede em baixo');
  });
  try {
    const result = await service.getIceServers();
    assert.deepEqual(result.iceServers, [{ urls: GOOGLE_STUN_URL }]);
  } finally {
    throwing.restore();
  }
});

test('controller autenticado: devolve o resultado do serviço', async () => {
  const service = makeService();
  const stub = stubFetch(() => okResponse(cloudflareBody()));
  try {
    const controller = new TurnController(service);
    const result = await controller.getCallTurnCredentials();
    assert.equal(result.iceServers[0].urls, GOOGLE_STUN_URL);
    assert.equal(result.iceServers.length, 3);
  } finally {
    stub.restore();
  }
});

test('controller guest: sem token ou convite inválido dá 404 genérico; válido devolve credenciais', async () => {
  const service = makeService();
  const stub = stubFetch(() => okResponse(cloudflareBody()));
  const usable = {
    invitationId: 'inv-1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    unitId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    organizationName: 'Condomínio Teste',
    unitCode: '101 Bloco A',
  };
  const guestService = {
    lookupUsableInvitation: async (token) =>
      token === 'convite-valido' ? usable : null,
  };
  const controller = new GuestTurnController(
    service,
    guestService,
    new GuestRateLimiter(),
  );
  const request = { ip: '10.0.0.1', headers: {} };
  try {
    await assert.rejects(
      controller.getGuestTurnCredentials(request, undefined),
      (error) => error.status === 404,
    );
    await assert.rejects(
      controller.getGuestTurnCredentials(request, 'convite-falso'),
      (error) => error.status === 404,
    );
    const result = await controller.getGuestTurnCredentials(
      request,
      'convite-valido',
    );
    assert.equal(result.iceServers[0].urls, GOOGLE_STUN_URL);
    assert.equal(result.iceServers.length, 3);
  } finally {
    stub.restore();
  }
});

test('controller guest: rate-limit por IP responde 429', async () => {
  const service = makeService();
  const stub = stubFetch(() => okResponse(cloudflareBody()));
  const guestService = {
    lookupUsableInvitation: async () => ({
      invitationId: 'inv-1',
      tenantId: '11111111-1111-4111-8111-111111111111',
      unitId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      organizationName: 'Condomínio Teste',
      unitCode: '101 Bloco A',
    }),
  };
  const controller = new GuestTurnController(
    service,
    guestService,
    GuestRateLimiter.withLimits(2, 60_000),
  );
  const request = { ip: '10.0.0.2', headers: {} };
  try {
    await controller.getGuestTurnCredentials(request, 'convite-valido');
    await controller.getGuestTurnCredentials(request, 'convite-valido');
    await assert.rejects(
      controller.getGuestTurnCredentials(request, 'convite-valido'),
      (error) => error instanceof HttpException && error.getStatus() === 429,
    );
  } finally {
    stub.restore();
  }
});
