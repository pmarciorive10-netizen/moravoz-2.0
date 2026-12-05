import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import 'reflect-metadata';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';

import {
  EnvironmentValidationError,
  validateBackendEnv,
} from '../dist/config/env.validation.js';
import { AppConfigService } from '../dist/config/config.service.js';
import {
  GATE_ACK_SUBSCRIPTION_TOPIC,
  buildGateAckTopic,
  buildGateCommandTopic,
  buildGateTopicPrefix,
  parseGateAckTopic,
} from '../../packages/shared-types/dist/index.js';
import {
  buildGateCommandPayload,
  gateCommandTopicFor,
  MqttGateCommandPublisher,
  parseGateAckMessage,
} from '../dist/core/gate/gate-command-publisher.js';
import { GateAckService } from '../dist/core/gate/gate-ack.service.js';
import { GateService } from '../dist/core/gate/gate.service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const DEVICE = 'portao-principal-teste';
const PREFIX = `moravoz/${TENANT}/devices/${DEVICE}`;
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const loggerStub = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function mqttConfig(overrides = {}) {
  return {
    brokerUrl: 'mqtt://127.0.0.1:1883',
    username: null,
    password: null,
    clientIdPrefix: 'moravoz-test-',
    connectTimeoutMs: 5000,
    enabled: true,
    ...overrides,
  };
}

function configStub(overrides = {}) {
  return { mqtt: mqttConfig(overrides) };
}

function command(overrides = {}) {
  return {
    commandId: randomUUID(),
    tenantId: TENANT,
    deviceCode: DEVICE,
    relayChannel: 1,
    pulseDurationMs: 1000,
    topicPrefix: PREFIX,
    ...overrides,
  };
}

/**
 * Cliente MQTT falso (EventEmitter): regista publicações/subscrições
 * e deixa cada teste decidir o comportamento (sucesso, erro, silêncio).
 */
class FakeMqttClient extends EventEmitter {
  constructor({ connected = true, publishBehavior = 'ok' } = {}) {
    super();
    this.connected = connected;
    this.publishBehavior = publishBehavior;
    this.published = [];
    this.subscribed = [];
    this.ended = false;
  }

  publish(topic, message, opts, callback) {
    this.published.push({ topic, message: message.toString(), opts });
    if (this.publishBehavior === 'error') {
      callback(new Error('PUBACK negado (teste).'));
    } else if (this.publishBehavior === 'silent') {
      // Nunca responde: o publicador tem de esgotar o timeout.
    } else {
      callback();
    }
  }

  subscribe(topic, opts, callback) {
    this.subscribed.push({ topic, opts });
    callback();
  }

  end(force) {
    this.ended = true;
    this.connected = false;
    return this;
  }
}

// ===========================================================================
// Contrato de tópicos e payloads (packages/shared-types/src/mqtt.ts)
// ===========================================================================

test('Contrato MQTT: prefixo, tópico de comandos, tópico de ack e subscrição', () => {
  assert.equal(buildGateTopicPrefix(TENANT, DEVICE), PREFIX);
  assert.equal(buildGateCommandTopic(PREFIX), `${PREFIX}/commands`);
  assert.equal(buildGateAckTopic(PREFIX), `${PREFIX}/ack`);
  assert.equal(GATE_ACK_SUBSCRIPTION_TOPIC, 'moravoz/+/devices/+/ack');
  assert.deepEqual(parseGateAckTopic(`${PREFIX}/ack`), {
    tenantId: TENANT,
    deviceCode: DEVICE,
  });
  assert.equal(parseGateAckTopic(`${PREFIX}/commands`), null);
  assert.equal(parseGateAckTopic('moravoz/outro/ack'), null);
  assert.equal(gateCommandTopicFor(command()), `${PREFIX}/commands`);
  // Sem prefixo guardado, deriva-se do tenant + device_code (CHECK 0001).
  const derived = gateCommandTopicFor({
    commandId: randomUUID(),
    tenantId: TENANT,
    deviceCode: DEVICE,
    relayChannel: 1,
    pulseDurationMs: 1000,
  });
  assert.equal(derived, `${PREFIX}/commands`);
});

test('buildGateCommandPayload: JSON com command_id, ação, canal, pulso e escopo', () => {
  const cmd = command({ relayChannel: 2, pulseDurationMs: 1500 });
  const payload = buildGateCommandPayload(cmd);
  assert.equal(payload.command_id, cmd.commandId);
  assert.equal(payload.action, 'open_gate');
  assert.equal(payload.relay_channel, 2);
  assert.equal(payload.pulse_ms, 1500);
  assert.equal(payload.tenant_id, TENANT);
  assert.equal(payload.device_code, DEVICE);
  assert.match(payload.issued_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(JSON.parse(JSON.stringify(payload)).command_id, cmd.commandId);
});

test('parseGateAckMessage: aceita relay_triggered/rejected e recusa o resto', () => {
  const commandId = randomUUID();
  const valid = parseGateAckMessage(
    `${PREFIX}/ack`,
    JSON.stringify({
      command_id: commandId,
      status: 'relay_triggered',
      relay_channel: 1,
      pulse_ms: 1000,
      executed_at: '2026-12-05T12:00:00.000Z',
    }),
  );
  assert.deepEqual(valid, {
    tenantId: TENANT,
    deviceCode: DEVICE,
    commandId,
    status: 'relay_triggered',
    relayChannel: 1,
    pulseMs: 1000,
    executedAt: '2026-12-05T12:00:00.000Z',
  });
  const rejected = parseGateAckMessage(
    `${PREFIX}/ack`,
    JSON.stringify({ command_id: commandId, status: 'rejected' }),
  );
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.relayChannel, null);
  assert.equal(rejected.pulseMs, null);
  // Inválidos: tópico errado, JSON partido, status, command_id, tenant.
  assert.equal(parseGateAckMessage(`${PREFIX}/commands`, '{}'), null);
  assert.equal(parseGateAckMessage(`${PREFIX}/ack`, 'não-json'), null);
  assert.equal(
    parseGateAckMessage(
      `${PREFIX}/ack`,
      JSON.stringify({ command_id: commandId, status: 'gate_opened' }),
    ),
    null,
  );
  assert.equal(
    parseGateAckMessage(
      `${PREFIX}/ack`,
      JSON.stringify({ command_id: 'não-uuid', status: 'rejected' }),
    ),
    null,
  );
  assert.equal(
    parseGateAckMessage(
      'moravoz/nao-uuid/devices/x/ack',
      JSON.stringify({ command_id: commandId, status: 'rejected' }),
    ),
    null,
  );
});

// ===========================================================================
// Validação de env vars (MQTT_*)
// ===========================================================================

function baseEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    PORT: '3001',
    CORS_ALLOWED_ORIGINS: 'https://admin.moravoz.local',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: '5432',
    DATABASE_NAME: 'moravoz_test_db',
    DATABASE_USER: 'moravoz_app',
    DATABASE_PASSWORD: 'senha-de-teste',
    DATABASE_SSL_MODE: 'disable',
    ...overrides,
  };
}

test('validateBackendEnv: sem MQTT_BROKER_URL o MQTT fica desativado (fail-safe)', () => {
  const config = validateBackendEnv(baseEnv());
  assert.equal(config.mqtt.enabled, false);
  assert.equal(config.mqtt.brokerUrl, null);
  assert.equal(config.mqtt.username, null);
  assert.equal(config.mqtt.password, null);
  assert.equal(config.mqtt.clientIdPrefix, 'moravoz-backend');
  assert.equal(config.mqtt.connectTimeoutMs, 5000);
  const service = new AppConfigService(config);
  assert.equal(service.mqtt.enabled, false);
  assert.equal(service.getSafeSummary().mqttConfigured, false);
});

test('validateBackendEnv: broker de teste EMQX público sem auth + prefixo de teste', () => {
  const config = validateBackendEnv(
    baseEnv({
      MQTT_BROKER_URL: 'mqtts://broker.emqx.io:8883',
      MQTT_CLIENT_ID_PREFIX: 'moravoz-test-',
      MQTT_CONNECT_TIMEOUT_MS: '3000',
    }),
  );
  assert.equal(config.mqtt.enabled, true);
  assert.equal(config.mqtt.brokerUrl, 'mqtts://broker.emqx.io:8883');
  assert.equal(config.mqtt.clientIdPrefix, 'moravoz-test-');
  assert.equal(config.mqtt.connectTimeoutMs, 3000);
  const service = new AppConfigService(config);
  assert.equal(service.getSafeSummary().mqttConfigured, true);
});

test('validateBackendEnv: broker de produção com user/password', () => {
  const config = validateBackendEnv(
    baseEnv({
      MQTT_BROKER_URL: 'mqtts://moravoz-emqx.exemplo.cloud:8883',
      MQTT_USERNAME: 'moravoz-backend',
      MQTT_PASSWORD: 'segredo-de-teste',
      MQTT_CLIENT_ID_PREFIX: 'moravoz-prod-',
    }),
  );
  assert.equal(config.mqtt.username, 'moravoz-backend');
  assert.equal(config.mqtt.password, 'segredo-de-teste');
});

test('validateBackendEnv: recusa esquema inválido, credenciais no URL, password sem user e timeout fora do intervalo', () => {
  assert.throws(
    () => validateBackendEnv(baseEnv({ MQTT_BROKER_URL: 'http://broker:1883' })),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({ MQTT_BROKER_URL: 'mqtt://user:pass@broker:1883' }),
      ),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({
          MQTT_BROKER_URL: 'mqtt://broker:1883',
          MQTT_PASSWORD: 'sem-user',
        }),
      ),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({
          MQTT_BROKER_URL: 'mqtt://broker:1883',
          MQTT_CONNECT_TIMEOUT_MS: '50',
        }),
      ),
    EnvironmentValidationError,
  );
  assert.throws(
    () =>
      validateBackendEnv(
        baseEnv({
          MQTT_BROKER_URL: 'mqtt://broker:1883',
          MQTT_CLIENT_ID_PREFIX: 'prefixo com espaços',
        }),
      ),
    EnvironmentValidationError,
  );
});

// ===========================================================================
// MqttGateCommandPublisher com cliente falso
// ===========================================================================

test('MqttGateCommandPublisher: sem broker fica desativado e nunca toca no cliente', async () => {
  const publisher = new MqttGateCommandPublisher(
    configStub({ brokerUrl: null, enabled: false }),
    loggerStub,
  );
  const fake = new FakeMqttClient();
  publisher.setClientForTests(fake);
  const result = await publisher.publishGateCommand(command());
  assert.deepEqual(result, { published: false, reason: 'mqtt_not_configured' });
  assert.equal(fake.published.length, 0);
  assert.equal(fake.subscribed.length, 0);
});

test('MqttGateCommandPublisher: publica no tópico do módulo (QoS 1, sem retain) e subscreve os acks antes', async () => {
  const publisher = new MqttGateCommandPublisher(configStub(), loggerStub);
  const fake = new FakeMqttClient();
  publisher.setClientForTests(fake);
  const cmd = command();
  const result = await publisher.publishGateCommand(cmd);
  assert.deepEqual(result, { published: true, reason: 'dispatched' });
  assert.equal(fake.subscribed.length, 1);
  assert.equal(fake.subscribed[0].topic, GATE_ACK_SUBSCRIPTION_TOPIC);
  assert.equal(fake.subscribed[0].opts.qos, 1);
  assert.equal(fake.published.length, 1);
  assert.equal(fake.published[0].topic, `${PREFIX}/commands`);
  assert.deepEqual(fake.published[0].opts, { qos: 1, retain: false });
  const payload = JSON.parse(fake.published[0].message);
  assert.equal(payload.command_id, cmd.commandId);
  assert.equal(payload.action, 'open_gate');
  assert.equal(payload.relay_channel, 1);
  assert.equal(payload.pulse_ms, 1000);
  assert.equal(publisher.isEnabled(), true);
  assert.equal(publisher.isConnected(), true);
  await publisher.onModuleDestroy();
  assert.equal(fake.ended, true);
});

test('MqttGateCommandPublisher: erro de publicação devolve publish_failed sem lançar', async () => {
  const publisher = new MqttGateCommandPublisher(configStub(), loggerStub);
  publisher.setClientForTests(new FakeMqttClient({ publishBehavior: 'error' }));
  const result = await publisher.publishGateCommand(command());
  assert.deepEqual(result, { published: false, reason: 'publish_failed' });
});

test('MqttGateCommandPublisher: publicação sem PUBACK esgota o timeout e devolve publish_failed', async () => {
  const publisher = new MqttGateCommandPublisher(
    configStub({ connectTimeoutMs: 50 }),
    loggerStub,
  );
  publisher.setClientForTests(new FakeMqttClient({ publishBehavior: 'silent' }));
  const started = Date.now();
  const result = await publisher.publishGateCommand(command());
  assert.deepEqual(result, { published: false, reason: 'publish_failed' });
  assert.ok(Date.now() - started < 5000, 'o timeout tem de ser o configurado, não infinito');
});

test('MqttGateCommandPublisher: espera pela ligação e publica quando ela chega; sem ligação, publish_failed', async () => {
  const publisher = new MqttGateCommandPublisher(
    configStub({ connectTimeoutMs: 200 }),
    loggerStub,
  );
  const fake = new FakeMqttClient({ connected: false });
  publisher.setClientForTests(fake);
  setTimeout(() => {
    fake.connected = true;
    fake.emit('connect');
  }, 10);
  const result = await publisher.publishGateCommand(command());
  assert.deepEqual(result, { published: true, reason: 'dispatched' });

  const publisher2 = new MqttGateCommandPublisher(
    configStub({ connectTimeoutMs: 50 }),
    loggerStub,
  );
  publisher2.setClientForTests(new FakeMqttClient({ connected: false }));
  const result2 = await publisher2.publishGateCommand(command());
  assert.deepEqual(result2, { published: false, reason: 'publish_failed' });
});

test('MqttGateCommandPublisher: ack válido chega ao handler; ack inválido é ignorado', async () => {
  const seen = [];
  const publisher = new MqttGateCommandPublisher(configStub(), loggerStub, (ack) => {
    seen.push(ack);
  });
  const fake = new FakeMqttClient();
  publisher.setClientForTests(fake);
  await publisher.publishGateCommand(command());
  const commandId = randomUUID();
  fake.emit(
    'message',
    `${PREFIX}/ack`,
    Buffer.from(
      JSON.stringify({ command_id: commandId, status: 'relay_triggered' }),
      'utf8',
    ),
  );
  fake.emit('message', `${PREFIX}/ack`, Buffer.from('lixo', 'utf8'));
  fake.emit(
    'message',
    'moravoz/tenant-qualquer/devices/x/ack',
    Buffer.from(
      JSON.stringify({ command_id: commandId, status: 'rejected' }),
      'utf8',
    ),
  );
  // O handler é chamado de forma assíncrona a partir do 'message'.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].commandId, commandId);
  assert.equal(seen[0].status, 'relay_triggered');
  assert.equal(seen[0].tenantId, TENANT);
});

// ===========================================================================
// GateService com o publicador real (cliente falso) + GateAckService
// ===========================================================================

function fakeExecutor(handler) {
  return { query: async (text, params) => handler(text, params) };
}

function gateServiceWithPublisher(publisher) {
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.organization_memberships')) {
            return { rows: [{ id: 'mem-1' }] };
          }
          if (text.includes('FROM moravoz_core.gate_devices')) {
            return {
              rows: [
                {
                  id: 'dev-1',
                  device_code: DEVICE,
                  relay_channel: 1,
                  pulse_duration_ms: 1000,
                  mqtt_topic_prefix: PREFIX,
                  status: 'active',
                },
              ],
            };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
        { tenantId: TENANT, userId: USER, role: 'resident', unitId: null },
      ),
  };
  return new GateService({}, authStub, publisher);
}

test('GateService.openGate com broker: dispatched, resultCode nulo e prefixo usado no tópico', async () => {
  const publisher = new MqttGateCommandPublisher(configStub(), loggerStub);
  const fake = new FakeMqttClient();
  publisher.setClientForTests(fake);
  const service = gateServiceWithPublisher(publisher);
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'dispatched');
  assert.equal(result.result, 'dispatched');
  assert.equal(result.resultCode, null);
  assert.equal(result.deviceCode, DEVICE);
  assert.equal(fake.published[0].topic, `${PREFIX}/commands`);
});

test('GateService.openGate com falha de publicação: device_offline + mqtt_publish_failed', async () => {
  const publisher = new MqttGateCommandPublisher(configStub(), loggerStub);
  publisher.setClientForTests(new FakeMqttClient({ publishBehavior: 'error' }));
  const service = gateServiceWithPublisher(publisher);
  const result = await service.openGate('jwt-de-teste', {});
  assert.equal(result.status, 'device_offline');
  assert.equal(result.result, 'device_offline');
  assert.equal(result.resultCode, 'mqtt_publish_failed');
  assert.match(result.message, /Não foi possível enviar/);
});

function ackDbStub({ dispatch, insertBehavior = 'ok' } = {}) {
  const seen = { inserts: [], updates: [] };
  const dbStub = {
    withSystemTenantOperation: async (tenantId, operation) =>
      operation(
        fakeExecutor(async (text, params) => {
          if (text.includes('FROM moravoz_core.gate_access_logs')) {
            return { rows: dispatch ? [dispatch] : [] };
          }
          if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
            seen.inserts.push(params);
            if (insertBehavior === 'duplicate') {
              const error = new Error('duplicate key');
              error.code = '23505';
              throw error;
            }
            return { rows: [] };
          }
          if (text.includes('UPDATE moravoz_core.gate_devices')) {
            seen.updates.push(params);
            return { rows: [] };
          }
          throw new Error(`SQL inesperado: ${text}`);
        }),
      ),
  };
  return { dbStub, seen };
}

const DISPATCH_ROW = {
  gate_device_id: 'dev-1',
  trigger_source: 'web_admin',
  triggered_by_user_id: USER,
  triggered_by_membership_id: 'mem-1',
  call_session_id: null,
  qr_call_point_id: null,
  relay_channel: 1,
  pulse_duration_ms: 1000,
  result: 'dispatched',
};

test('GateAckService: ack válido regista device_ack e atualiza last_seen_at', async () => {
  const { dbStub, seen } = ackDbStub({ dispatch: DISPATCH_ROW });
  const service = new GateAckService(dbStub, loggerStub);
  const commandId = randomUUID();
  const ok = await service.recordAck({
    tenantId: TENANT,
    deviceCode: DEVICE,
    commandId,
    status: 'relay_triggered',
    relayChannel: 1,
    pulseMs: 1000,
    executedAt: null,
  });
  assert.equal(ok, true);
  assert.equal(seen.inserts.length, 1);
  const insert = seen.inserts[0];
  // VALUES: ($1 tenant, $2 command, 'device_ack' literal, $3 device,
  // $4 source, $5 user, $6 membership, $7 call, $8 qr, $9 relay,
  // $10 pulse, $11 result, $12 result_code).
  assert.equal(insert[0], TENANT);
  assert.equal(insert[1], commandId);
  assert.equal(insert[2], 'dev-1');
  assert.equal(insert[3], 'web_admin');
  assert.equal(insert[8], 1);
  assert.equal(insert[9], 1000);
  assert.equal(insert[10], 'relay_triggered');
  assert.equal(insert[11], null);
  assert.deepEqual(seen.updates, [[TENANT, 'dev-1']]);
});

test('GateAckService: ack rejected regista rejected; sem dispatch, com pulso divergente ou duplicado ignora', async () => {
  const { dbStub, seen } = ackDbStub({ dispatch: DISPATCH_ROW });
  const rejected = new GateAckService(dbStub, loggerStub);
  assert.equal(
    await rejected.recordAck({
      tenantId: TENANT,
      deviceCode: DEVICE,
      commandId: randomUUID(),
      status: 'rejected',
      relayChannel: 1,
      pulseMs: 1000,
      executedAt: null,
    }),
    true,
  );
  assert.equal(seen.inserts[0][10], 'rejected');
  assert.equal(seen.inserts[0][11], 'ack_rejected');
  const noDispatch = new GateAckService(ackDbStub({ dispatch: null }).dbStub, loggerStub);
  assert.equal(
    await noDispatch.recordAck({
      tenantId: TENANT,
      deviceCode: DEVICE,
      commandId: randomUUID(),
      status: 'relay_triggered',
      relayChannel: 1,
      pulseMs: 1000,
      executedAt: null,
    }),
    false,
  );

  const wrongPulse = new GateAckService(
    ackDbStub({ dispatch: DISPATCH_ROW }).dbStub,
    loggerStub,
  );
  assert.equal(
    await wrongPulse.recordAck({
      tenantId: TENANT,
      deviceCode: DEVICE,
      commandId: randomUUID(),
      status: 'relay_triggered',
      relayChannel: 1,
      pulseMs: 2000,
      executedAt: null,
    }),
    false,
  );

  const dup = ackDbStub({ dispatch: DISPATCH_ROW, insertBehavior: 'duplicate' });
  const dupService = new GateAckService(dup.dbStub, loggerStub);
  assert.equal(
    await dupService.recordAck({
      tenantId: TENANT,
      deviceCode: DEVICE,
      commandId: randomUUID(),
      status: 'relay_triggered',
      relayChannel: 1,
      pulseMs: 1000,
      executedAt: null,
    }),
    false,
  );
  assert.equal(dup.seen.updates.length, 0);
});

test('GateAckService: falha da base nunca lança', async () => {
  const dbStub = {
    withSystemTenantOperation: async () => {
      throw new Error('base fora do ar (teste).');
    },
  };
  const service = new GateAckService(dbStub, loggerStub);
  assert.equal(
    await service.recordAck({
      tenantId: TENANT,
      deviceCode: DEVICE,
      commandId: randomUUID(),
      status: 'relay_triggered',
      relayChannel: null,
      pulseMs: null,
      executedAt: null,
    }),
    false,
  );
});

// ===========================================================================
// Integração contra broker local em processo (aedes)
// ===========================================================================

async function startLocalBroker(t) {
  // aedes 1.2.0: o broker cria-se com `Aedes.createBroker()` (async);
  // o default export foi removido.
  const broker = await Aedes.createBroker();
  const server = createServer(broker.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    await new Promise((resolve) => broker.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });
  return port;
}

test('Integração aedes: comando chega ao módulo e ack volta ao backend', async (t) => {
  const port = await startLocalBroker(t);
  const tenantId = randomUUID();
  const deviceCode = 'esp32-teste-01';
  const prefix = `moravoz/${tenantId}/devices/${deviceCode}`;
  const acks = [];
  const publisher = new MqttGateCommandPublisher(
    configStub({
      brokerUrl: `mqtt://127.0.0.1:${port}`,
      connectTimeoutMs: 5000,
    }),
    loggerStub,
    (ack) => {
      acks.push(ack);
    },
  );
  t.after(async () => publisher.onModuleDestroy());

  // Módulo falso: subscreve os comandos e responde com ack.
  const device = mqtt.connect(`mqtt://127.0.0.1:${port}`, {
    clientId: 'fake-esp32-teste',
    protocolVersion: 4,
    clean: true,
  });
  t.after(async () => {
    device.end(true);
  });
  await new Promise((resolve, reject) => {
    device.once('connect', resolve);
    device.once('error', reject);
  });
  const received = [];
  await device.subscribeAsync(`${prefix}/commands`, { qos: 1 });
  device.on('message', (topic, payload) => {
    const parsed = JSON.parse(payload.toString('utf8'));
    received.push({ topic, parsed });
    device.publish(
      `${prefix}/ack`,
      JSON.stringify({
        command_id: parsed.command_id,
        status: 'relay_triggered',
        relay_channel: parsed.relay_channel,
        pulse_ms: parsed.pulse_ms,
      }),
      { qos: 1, retain: false },
    );
  });

  const cmd = {
    commandId: randomUUID(),
    tenantId,
    deviceCode,
    relayChannel: 1,
    pulseDurationMs: 1000,
    topicPrefix: prefix,
  };
  const result = await publisher.publishGateCommand(cmd);
  assert.deepEqual(result, { published: true, reason: 'dispatched' });
  // O PUBACK pode chegar ao publicador antes de o broker entregar a
  // mensagem ao subscritor: esperar pela entrega (até 5 s).
  const deliveryDeadline = Date.now() + 5000;
  while (received.length === 0 && Date.now() < deliveryDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].topic, `${prefix}/commands`);
  assert.equal(received[0].parsed.command_id, cmd.commandId);
  assert.equal(received[0].parsed.action, 'open_gate');
  // O ack volta pelo wildcard e chega ao handler (espera por condição,
  // não por tempo fixo — o broker local pode ser lento no arranque).
  const ackDeadline = Date.now() + 5000;
  while (acks.length === 0 && Date.now() < ackDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(acks.length, 1);
  assert.equal(acks[0].commandId, cmd.commandId);
  assert.equal(acks[0].status, 'relay_triggered');
  assert.equal(acks[0].tenantId, tenantId);
});

test('Integração aedes: broker fora do ar devolve publish_failed sem lançar', async () => {
  const publisher = new MqttGateCommandPublisher(
    configStub({
      brokerUrl: 'mqtt://127.0.0.1:1',
      connectTimeoutMs: 1000,
    }),
    loggerStub,
  );
  const result = await publisher.publishGateCommand(command());
  assert.deepEqual(result, { published: false, reason: 'publish_failed' });
  await publisher.onModuleDestroy();
});

// ===========================================================================
// Integração contra o broker público de teste (EMQX) — só com opt-in
//
// NOTA: este teste precisa de rede sem restrições. Na sandbox deste
// ambiente o proxy de egresso bloqueia o MQTT/TLS direto para
// broker.emqx.io:8883 (openssl s_client falha igual, sem código nosso:
// `wrong version number`), por isso aqui ele falha por rede e não por
// código. O mesmo caminho (publicador, QoS 1, payload, ack) está
// coberto localmente pelo teste aedes acima; este teste corre-se numa
// rede normal (ou no Render) com:
//   MQTT_LIVE_BROKER_TEST=1 node --test --test-name-pattern="Integração EMQX público" test/mqtt-publisher.test.mjs
// ===========================================================================

test(
  'Integração EMQX público: comando e ack contra mqtts://broker.emqx.io:8883',
  { skip: process.env.MQTT_LIVE_BROKER_TEST !== '1' },
  async (t) => {
    const tenantId = randomUUID();
    const deviceCode = `teste-${randomUUID().slice(0, 8)}`;
    const prefix = `moravoz/${tenantId}/devices/${deviceCode}`;
    const acks = [];
    const publisher = new MqttGateCommandPublisher(
      configStub({
        brokerUrl: 'mqtts://broker.emqx.io:8883',
        username: null,
        password: null,
        clientIdPrefix: 'moravoz-test-',
        connectTimeoutMs: 10000,
      }),
      loggerStub,
      (ack) => {
        acks.push(ack);
      },
    );
    t.after(async () => publisher.onModuleDestroy());

    const device = mqtt.connect('mqtts://broker.emqx.io:8883', {
      clientId: `fake-esp32-${randomUUID().slice(0, 8)}`,
      protocolVersion: 4,
      clean: true,
      connectTimeout: 10000,
    });
    t.after(async () => {
      device.end(true);
    });
    await new Promise((resolve, reject) => {
      device.once('connect', resolve);
      device.once('error', reject);
    });
    const received = [];
    await device.subscribeAsync(`${prefix}/commands`, { qos: 1 });
    device.on('message', (topic, payload) => {
      const parsed = JSON.parse(payload.toString('utf8'));
      received.push({ topic, parsed });
      device.publish(
        `${prefix}/ack`,
        JSON.stringify({
          command_id: parsed.command_id,
          status: 'relay_triggered',
          relay_channel: parsed.relay_channel,
          pulse_ms: parsed.pulse_ms,
        }),
        { qos: 1, retain: false },
      );
    });

    const cmd = {
      commandId: randomUUID(),
      tenantId,
      deviceCode,
      relayChannel: 1,
      pulseDurationMs: 1000,
      topicPrefix: prefix,
    };
    const result = await publisher.publishGateCommand(cmd);
    assert.deepEqual(result, { published: true, reason: 'dispatched' });
    const deliveryDeadline = Date.now() + 10000;
    while (received.length === 0 && Date.now() < deliveryDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(received.length, 1);
    assert.equal(received[0].parsed.command_id, cmd.commandId);
    const ackDeadline = Date.now() + 10000;
    while (acks.length === 0 && Date.now() < ackDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(acks.length, 1);
    assert.equal(acks[0].commandId, cmd.commandId);
    assert.equal(acks[0].status, 'relay_triggered');
  },
);
