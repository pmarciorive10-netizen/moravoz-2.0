// Seletor multi-portão (2026-12-12): POST /gate/open com
// `gateDeviceId` explícito abre ESSE módulo; sem ele, o comportamento
// é o de sempre (predefinido do ponto QR na chamada, senão o módulo
// mais antigo). Isolamento: id de outro imóvel responde 404 sem
// revelar existência; módulo do próprio imóvel mas não ativo, 409.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

import { GateService } from '../dist/core/gate/gate.service.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const UNIT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEV_A = 'a1111111-1111-4111-8111-111111111111'; // mais antigo, ativo
const DEV_B = 'b2222222-2222-4222-8222-222222222222'; // segundo, ativo
const DEV_OFF = 'd3333333-3333-4333-8333-333333333333'; // disabled
const DEV_OTHER = 'e4444444-4444-4444-8444-444444444444'; // outro imóvel
const CALL = 'f5555555-5555-4555-8555-555555555555';

const DEVICES = [
  { id: DEV_A, tenant: TENANT, name: 'Portão Principal', device_code: 'portao-principal', status: 'active' },
  { id: DEV_B, tenant: TENANT, name: 'Portão Garagem', device_code: 'portao-garagem', status: 'active' },
  { id: DEV_OFF, tenant: TENANT, name: 'Portão Fundo', device_code: 'portao-fundo', status: 'disabled' },
  { id: DEV_OTHER, tenant: OTHER_TENANT, name: 'Portão Alheio', device_code: 'portao-alheio', status: 'active' },
];

function deviceRow(device) {
  return {
    id: device.id,
    name: device.name,
    device_code: device.device_code,
    relay_channel: 1,
    pulse_duration_ms: 1000,
    mqtt_topic_prefix: `moravoz/${device.tenant}/devices/${device.device_code}`,
    provider: 'mqtt',
    tuya_device_id: null,
    tuya_switch_code: null,
    status: device.status,
  };
}

/**
 * Executor falso que simula as consultas do GateService sobre a
 * tabela acima, respeitando o filtro por tenant (é ele que prova o
 * isolamento: a query explícita recebe [tenantDaSessão, id]).
 */
function makeService({ role = 'resident', qrDefaultDeviceId = null } = {}) {
  const published = [];
  const inserts = [];
  const session = { tenantId: TENANT, userId: USER, role, unitId: UNIT };
  const executor = {
    query: async (text, params) => {
      if (text.includes('FROM moravoz_core.organization_memberships')) {
        return { rows: [{ id: 'mem-1' }] };
      }
      if (text.includes('FROM moravoz_core.call_sessions')) {
        return {
          rows: [
            {
              qr_call_point_id: 'qr-1',
              default_gate_device_id: qrDefaultDeviceId,
              status: 'answered',
              answered_by_user_id: USER,
            },
          ],
        };
      }
      if (text.includes('-- gate:explicit-device')) {
        const [tenantId, deviceId] = params;
        const device = DEVICES.find(
          (d) => d.tenant === tenantId && d.id === deviceId,
        );
        return { rows: device ? [deviceRow(device)] : [] };
      }
      if (text.includes('-- gate:first-device')) {
        const [tenantId] = params;
        const device = DEVICES.find(
          (d) =>
            d.tenant === tenantId &&
            (d.status === 'active' || d.status === 'provisioning'),
        );
        return { rows: device ? [deviceRow(device)] : [] };
      }
      if (text.includes('FROM moravoz_core.gate_devices')) {
        // findDeviceById (predefinido do ponto QR): tenant + id, não revogado.
        const [tenantId, deviceId] = params;
        const device = DEVICES.find(
          (d) =>
            d.tenant === tenantId &&
            d.id === deviceId &&
            d.status !== 'revoked',
        );
        return { rows: device ? [deviceRow(device)] : [] };
      }
      if (text.includes('INSERT INTO moravoz_core.gate_access_logs')) {
        inserts.push(params);
        return { rows: [] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    },
  };
  const authStub = {
    withNeonValidatedSession: async (_token, operation) =>
      operation(executor, session),
  };
  const publisherStub = {
    publishGateCommand: async (input) => {
      published.push(input);
      return { published: true };
    },
  };
  const service = new GateService({}, authStub, publisherStub, {}, {});
  return { service, published, inserts };
}

test('seletor: gateDeviceId explícito abre esse módulo (e só esse), com nome e auditoria', async () => {
  const { service, published, inserts } = makeService();
  const result = await service.openGate('jwt', { gateDeviceId: DEV_B });
  assert.equal(result.gateDeviceId, DEV_B);
  assert.equal(result.deviceName, 'Portão Garagem');
  assert.equal(result.status, 'dispatched');
  assert.equal(published.length, 1);
  assert.equal(published[0].deviceCode, 'portao-garagem');
  // A auditoria regista QUAL módulo foi aberto (gate_device_id).
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][2], DEV_B);
});

test('seletor: id de outro imóvel responde 404 e nada é publicado', async () => {
  const { service, published, inserts } = makeService();
  await assert.rejects(
    () => service.openGate('jwt', { gateDeviceId: DEV_OTHER }),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(published.length, 0);
  assert.equal(inserts.length, 0);
});

test('seletor: id malformado responde 404 (nunca 500 da coluna UUID)', async () => {
  const { service, published } = makeService();
  await assert.rejects(
    () => service.openGate('jwt', { gateDeviceId: 'nao-e-uuid' }),
    (error) => error instanceof NotFoundException,
  );
  assert.equal(published.length, 0);
});

test('seletor: módulo do imóvel mas não ativo responde 409 e nada é publicado', async () => {
  const { service, published, inserts } = makeService();
  await assert.rejects(
    () => service.openGate('jwt', { gateDeviceId: DEV_OFF }),
    (error) => error instanceof ConflictException,
  );
  assert.equal(published.length, 0);
  assert.equal(inserts.length, 0);
});

test('seletor: sem gateDeviceId abre o módulo mais antigo, como sempre', async () => {
  const { service, published } = makeService();
  const result = await service.openGate('jwt', {});
  assert.equal(result.gateDeviceId, DEV_A);
  assert.equal(published[0].deviceCode, 'portao-principal');
});

test('seletor: papel sem canOpenGate continua 403 mesmo com gateDeviceId', async () => {
  const { service, published } = makeService({ role: 'dependent' });
  await assert.rejects(
    () => service.openGate('jwt', { gateDeviceId: DEV_B }),
    (error) => error instanceof ForbiddenException,
  );
  assert.equal(published.length, 0);
});

test('seletor na chamada: escolha explícita ganha do predefinido do ponto QR', async () => {
  const { service, published, inserts } = makeService({
    qrDefaultDeviceId: DEV_A,
  });
  const result = await service.openGate('jwt', {
    callSessionId: CALL,
    gateDeviceId: DEV_B,
  });
  assert.equal(result.gateDeviceId, DEV_B);
  assert.equal(published[0].deviceCode, 'portao-garagem');
  // Origem continua call_session e o ponto QR fica na auditoria.
  assert.equal(inserts[0][3], 'call_session');
  assert.equal(inserts[0][7], 'qr-1');
});

test('seletor na chamada: sem escolha usa o predefinido do ponto QR, como sempre', async () => {
  const { service, published } = makeService({ qrDefaultDeviceId: DEV_B });
  const result = await service.openGate('jwt', { callSessionId: CALL });
  assert.equal(result.gateDeviceId, DEV_B);
  assert.equal(published[0].deviceCode, 'portao-garagem');
});
