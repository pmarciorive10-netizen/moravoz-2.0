import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';

import {
  resolveGateOnlineState,
  TuyaPresenceService,
  TUYA_PRESENCE_CACHE_TTL_MS,
  TUYA_PRESENCE_FAILURE_CACHE_TTL_MS,
} from '../dist/core/gate/tuya-presence.service.js';

// ===========================================================================
// Presença Tuya para exibição: o cartão Portão mostrava sempre "Offline"
// para o EWS 222 porque o estado online vinha só do last_seen_at, que
// apenas o ack MQTT atualiza. A fonte de verdade do módulo Tuya é a
// nuvem (result.online), lida com cache para não martelar a API trial.
// ===========================================================================

const DEVICE_ID = 'ews222testdevice01';

function loggerStub() {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function presenceWithClient(client) {
  const service = new TuyaPresenceService(client, loggerStub());
  let now = 1_000_000;
  service.setNowForTests(() => now);
  return {
    service,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('TuyaPresenceService: TTLs de presença são 20 s / 30 s', () => {
  assert.equal(TUYA_PRESENCE_CACHE_TTL_MS, 20_000);
  assert.equal(TUYA_PRESENCE_FAILURE_CACHE_TTL_MS, 30_000);
});

test('resolveGateOnlineState: matriz completa da regra', () => {
  const now = Date.now();
  const recent = new Date(now - 60_000).toISOString();
  const stale = new Date(now - 10 * 60_000).toISOString();
  const base = { status: 'active', nowMs: now };

  // MQTT: presença é o ack (last_seen_at) — comportamento de sempre.
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'mqtt', lastSeenAt: recent, tuyaOnline: null }),
    'online',
  );
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'mqtt', lastSeenAt: stale, tuyaOnline: null }),
    'offline',
  );
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'mqtt', lastSeenAt: null, tuyaOnline: null }),
    'offline',
  );

  // Tuya: manda a nuvem, mesmo sem last_seen_at (o bug do cartão).
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'tuya', lastSeenAt: null, tuyaOnline: true }),
    'online',
  );
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'tuya', lastSeenAt: recent, tuyaOnline: false }),
    'offline',
  );
  // Nuvem sem resposta: prova recente de vida -> online; sem prova ->
  // unknown (nunca um falso offline).
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'tuya', lastSeenAt: recent, tuyaOnline: null }),
    'online',
  );
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'tuya', lastSeenAt: stale, tuyaOnline: null }),
    'unknown',
  );
  assert.equal(
    resolveGateOnlineState({ ...base, provider: 'tuya', lastSeenAt: null, tuyaOnline: null }),
    'unknown',
  );

  // Módulo fora de serviço nunca está online.
  assert.equal(
    resolveGateOnlineState({
      status: 'disabled',
      provider: 'tuya',
      lastSeenAt: recent,
      tuyaOnline: true,
      nowMs: now,
    }),
    'offline',
  );
  assert.equal(
    resolveGateOnlineState({
      status: 'provisioning',
      provider: 'mqtt',
      lastSeenAt: recent,
      tuyaOnline: null,
      nowMs: now,
    }),
    'offline',
  );
});

test('TuyaPresenceService: lê a nuvem e serve do cache durante o TTL', async () => {
  let calls = 0;
  const client = {
    isEnabled: () => true,
    getDevice: async () => {
      calls += 1;
      return { ok: true, data: { id: DEVICE_ID, name: null, online: true } };
    },
  };
  const { service, advance } = presenceWithClient(client);

  assert.equal(await service.getOnlineState(DEVICE_ID), true);
  assert.equal(await service.getOnlineState(DEVICE_ID), true);
  assert.equal(calls, 1);

  advance(TUYA_PRESENCE_CACHE_TTL_MS - 1);
  assert.equal(await service.getOnlineState(DEVICE_ID), true);
  assert.equal(calls, 1);

  advance(2);
  assert.equal(await service.getOnlineState(DEVICE_ID), true);
  assert.equal(calls, 2);
});

test('TuyaPresenceService: offline da nuvem também fica em cache', async () => {
  let calls = 0;
  const client = {
    isEnabled: () => true,
    getDevice: async () => {
      calls += 1;
      return { ok: true, data: { id: DEVICE_ID, name: null, online: false } };
    },
  };
  const { service } = presenceWithClient(client);
  assert.equal(await service.getOnlineState(DEVICE_ID), false);
  assert.equal(await service.getOnlineState(DEVICE_ID), false);
  assert.equal(calls, 1);
});

test('TuyaPresenceService: falha da API -> desconhecido (null), cache curto, depois tenta outra vez', async () => {
  let calls = 0;
  const client = {
    isEnabled: () => true,
    getDevice: async () => {
      calls += 1;
      return { ok: false, reason: 'tuya_request_failed' };
    },
  };
  const { service, advance } = presenceWithClient(client);

  assert.equal(await service.getOnlineState(DEVICE_ID), null);
  assert.equal(await service.getOnlineState(DEVICE_ID), null);
  assert.equal(calls, 1);

  advance(TUYA_PRESENCE_FAILURE_CACHE_TTL_MS + 1);
  assert.equal(await service.getOnlineState(DEVICE_ID), null);
  assert.equal(calls, 2);
});

test('TuyaPresenceService: resposta sem campo online -> desconhecido', async () => {
  const client = {
    isEnabled: () => true,
    getDevice: async () => ({
      ok: true,
      data: { id: DEVICE_ID, name: null, online: null },
    }),
  };
  const { service } = presenceWithClient(client);
  assert.equal(await service.getOnlineState(DEVICE_ID), null);
});

test('TuyaPresenceService: sem credenciais -> desconhecido sem chamar a API', async () => {
  let calls = 0;
  const client = {
    isEnabled: () => false,
    getDevice: async () => {
      calls += 1;
      return { ok: true, data: { id: DEVICE_ID, name: null, online: true } };
    },
  };
  const { service } = presenceWithClient(client);
  assert.equal(await service.getOnlineState(DEVICE_ID), null);
  assert.equal(calls, 0);
});

test('TuyaPresenceService: pedidos concorrentes partilham a mesma chamada', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const client = {
    isEnabled: () => true,
    getDevice: async () => {
      calls += 1;
      await gate;
      return { ok: true, data: { id: DEVICE_ID, name: null, online: true } };
    },
  };
  const { service } = presenceWithClient(client);
  const first = service.getOnlineState(DEVICE_ID);
  const second = service.getOnlineState(DEVICE_ID);
  release();
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(calls, 1);
});

test('TuyaPresenceService: noteObserved alimenta o cache sem chamada à API', async () => {
  let calls = 0;
  const client = {
    isEnabled: () => true,
    getDevice: async () => {
      calls += 1;
      return { ok: true, data: { id: DEVICE_ID, name: null, online: false } };
    },
  };
  const { service, advance } = presenceWithClient(client);

  // O comando de abertura acabou de ver o módulo online na nuvem.
  service.noteObserved(DEVICE_ID, true);
  assert.equal(await service.getOnlineState(DEVICE_ID), true);
  assert.equal(calls, 0);

  // Desconhecido não substitui o cache.
  service.noteObserved(DEVICE_ID, null);
  assert.equal(await service.getOnlineState(DEVICE_ID), true);

  // Depois do TTL volta a ler a nuvem (agora offline).
  advance(TUYA_PRESENCE_CACHE_TTL_MS + 1);
  assert.equal(await service.getOnlineState(DEVICE_ID), false);
  assert.equal(calls, 1);
});
