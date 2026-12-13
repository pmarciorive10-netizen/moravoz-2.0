import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';

import { GateService } from '../dist/core/gate/gate.service.js';
import { TenantPanelService } from '../dist/core/tenant-panel/tenant-panel.service.js';
import { validateUpdateTenantGateDeviceInput } from '../dist/core/tenant-panel/tenant-panel.types.js';
import { AdminService } from '../dist/core/admin/admin.service.js';
import { validateUpdateGateDeviceInput } from '../dist/core/admin/admin.types.js';

/**
 * Item 4 do polimento: editar e testar módulo do portão depois do
 * cadastro, no painel do imóvel e no painel do dono.
 *
 * Tudo com mocks — nenhum comando real sai daqui (publicador MQTT
 * e Tuya são stubs; o executor é falso). Prova: lista branca de
 * campos (identidade de hardware não se edita), isolamento por
 * tenant (404 fora do imóvel), papéis (só quem gere módulos),
 * auditoria (`system_test` no comando + «Teste de portão» na
 * gestão), cooldown e o mapeamento dispatched/offline/erro.
 */

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const DEVICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaac01';
const DEVICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbc1';
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const MEMBERSHIP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaab01';
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function deviceRow(overrides = {}) {
  return {
    id: DEVICE_A,
    name: 'Portão principal',
    device_code: 'MV-TUYA-0001',
    device_type: 'tuya_switch',
    provider: 'tuya',
    tuya_device_id: 'ews222testdevice01',
    tuya_switch_code: 'switch_1',
    activation_type: 'dry_contact_pulse',
    relay_channel: 1,
    pulse_duration_ms: 1000,
    mqtt_topic_prefix: `moravoz/${TENANT_A}/devices/MV-TUYA-0001`,
    wifi_ssid: 'Portaria-2G',
    status: 'active',
    last_seen_at: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Validação: lista branca estrita
// ---------------------------------------------------------------------------

test('edição pelo imóvel: aceita nome/canal/acionamento/pulso/Wi-Fi e deriva o relé do canal Tuya', () => {
  const patch = validateUpdateTenantGateDeviceInput({
    name: 'Portão social',
    tuyaSwitchCode: 'switch_2',
    activationType: 'active_pulse',
    pulseDurationMs: 2000,
    wifiSsid: 'Portaria-5G',
  });
  assert.deepEqual(patch, {
    name: 'Portão social',
    tuyaSwitchCode: 'switch_2',
    relayChannel: 2,
    activationType: 'active_pulse',
    pulseDurationMs: 2000,
    wifiSsid: 'Portaria-5G',
  });
});

test('edição pelo imóvel: identidade/estado/credenciais/tenant respondem 400', () => {
  for (const body of [
    { hardwareUid: 'AA:BB:CC:DD:EE:02' },
    { tuyaDeviceId: 'outrodevice12345' },
    { provider: 'mqtt' },
    { deviceCode: 'MV-OUTRO-1' },
    { status: 'disabled' },
    { tenantId: TENANT_B },
    { tuyaAccessSecret: 'segredo' },
    { firmwareVersion: '1.2.3' },
  ]) {
    assert.throws(
      () => validateUpdateTenantGateDeviceInput(body),
      (error) => error instanceof BadRequestException && error.status === 400,
      JSON.stringify(body),
    );
  }
});

test('edição pelo imóvel: valores inválidos respondem 400; vazio também', () => {
  for (const body of [
    {},
    { pulseDurationMs: 50 },
    { pulseDurationMs: 99999 },
    { activationType: 'raio_laser' },
    { tuyaSwitchCode: 'canal_1' },
    { relayChannel: 0 },
    { name: 'x' },
  ]) {
    assert.throws(
      () => validateUpdateTenantGateDeviceInput(body),
      (error) => error.status === 400,
      JSON.stringify(body),
    );
  }
});

test('edição pelo dono: lista branca também recusa identidade de hardware', () => {
  assert.throws(
    () => validateUpdateGateDeviceInput({ hardwareUid: 'AA:BB:CC:DD:EE:02' }),
    (error) => error.status === 400,
  );
  assert.throws(
    () => validateUpdateGateDeviceInput({ deviceCode: 'MV-OUTRO-1' }),
    (error) => error.status === 400,
  );
  assert.deepEqual(
    validateUpdateGateDeviceInput({ tuyaSwitchCode: 'switch_2', relayChannel: 2 }),
    { tuyaSwitchCode: 'switch_2', relayChannel: 2 },
  );
});

// ---------------------------------------------------------------------------
// GateService.dispatchTestCommand (mocks de MQTT/Tuya)
// ---------------------------------------------------------------------------

function gateServiceWith({ row = deviceRow(), publish, tuyaPulse } = {}) {
  const auditInserts = [];
  const queries = [];
  const executor = {
    query: async (text, params) => {
      queries.push({ text, params });
      if (text.includes('gate:test-device')) {
        // Isolamento: só devolve a linha se o tenant pedido for o dela.
        return { rows: params[0] === TENANT_A && params[1] === row.id ? [row] : [] };
      }
      if (text.includes('gate:insert-access-log')) {
        auditInserts.push(params);
        return { rows: [] };
      }
      if (text.includes('mark-tuya-device-seen-on-command')) {
        return { rows: [] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    },
  };
  const publisher = {
    calls: [],
    publishGateCommand: async (input) => {
      publisher.calls.push(input);
      return publish ?? { published: true };
    },
  };
  const tuya = {
    calls: [],
    pulseGateCommand: async (input) => {
      tuya.calls.push(input);
      return (
        tuyaPulse ?? { ok: true, deviceOnline: true, switchOffAfterPulse: true }
      );
    },
  };
  const presence = { noteObserved: () => {} };
  const service = new GateService({}, {}, publisher, tuya, presence);
  return { service, executor, publisher, tuya, auditInserts, queries };
}

const testInput = (overrides = {}) => ({
  tenantId: TENANT_A,
  gateDeviceId: DEVICE_A,
  triggeredByUserId: USER,
  triggeredByMembershipId: MEMBERSHIP,
  ...overrides,
});

test('teste Tuya dispatched: origem system_test, ator registado, sem chamada', async () => {
  const { service, executor, tuya, auditInserts } = gateServiceWith();
  const result = await service.dispatchTestCommand(executor, testInput());
  assert.equal(result.test, true);
  assert.equal(result.status, 'dispatched');
  assert.equal(result.callSessionId, null);
  assert.equal(tuya.calls.length, 1);
  assert.equal(tuya.calls[0].switchCode, 'switch_1');
  assert.equal(auditInserts.length, 1);
  const params = auditInserts[0];
  assert.equal(params[0], TENANT_A);
  assert.equal(params[2], DEVICE_A);
  assert.equal(params[3], 'system_test');
  assert.equal(params[4], USER);
  assert.equal(params[5], MEMBERSHIP);
  assert.equal(params[6], null); // call_session_id
  assert.equal(params[10], 'dispatched');
});

test('teste MQTT offline: device_offline honesto com resultCode, sem fingir abertura', async () => {
  const row = deviceRow({
    provider: 'mqtt',
    device_type: 'esp32_relay',
    tuya_device_id: null,
    tuya_switch_code: null,
    device_code: 'MV-ESP32-0001',
  });
  const { service, executor, publisher, auditInserts } = gateServiceWith({
    row,
    publish: { published: false, reason: 'not_configured' },
  });
  const result = await service.dispatchTestCommand(executor, testInput());
  assert.equal(result.status, 'device_offline');
  assert.equal(result.resultCode, 'device_offline_no_mqtt');
  assert.equal(publisher.calls.length, 1);
  assert.equal(auditInserts[0][3], 'system_test');
  assert.equal(auditInserts[0][10], 'device_offline');
});

test('teste Tuya com erro da nuvem: mapeia o motivo sem dispatched', async () => {
  const { service, executor } = gateServiceWith({
    tuyaPulse: { ok: false, reason: 'tuya_device_offline', deviceOnline: false },
  });
  const result = await service.dispatchTestCommand(executor, testInput());
  assert.equal(result.status, 'device_offline');
  assert.equal(result.resultCode, 'tuya_device_offline');
  assert.match(result.message, /offline/i);
});

test('teste: módulo de outro imóvel ou id malformado é 404 e não pulsa', async () => {
  const { service, executor, tuya } = gateServiceWith();
  await assert.rejects(
    () =>
      service.dispatchTestCommand(
        executor,
        testInput({ tenantId: TENANT_B, gateDeviceId: DEVICE_A }),
      ),
    (error) => error instanceof NotFoundException && error.status === 404,
  );
  await assert.rejects(
    () =>
      service.dispatchTestCommand(
        executor,
        testInput({ gateDeviceId: 'nao-e-uuid' }),
      ),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () =>
      service.dispatchTestCommand(
        executor,
        testInput({ gateDeviceId: DEVICE_B }),
      ),
    (error) => error.status === 404,
  );
  assert.equal(tuya.calls.length, 0);
});

test('teste: provisioning testa; disabled/maintenance/revoked dão 409 sem pulsar', async () => {
  const provisioning = gateServiceWith({
    row: deviceRow({ status: 'provisioning' }),
  });
  const ok = await provisioning.service.dispatchTestCommand(
    provisioning.executor,
    testInput(),
  );
  assert.equal(ok.status, 'dispatched');

  for (const status of ['disabled', 'maintenance', 'revoked']) {
    const ctx = gateServiceWith({ row: deviceRow({ status }) });
    await assert.rejects(
      () => ctx.service.dispatchTestCommand(ctx.executor, testInput()),
      (error) => error instanceof ConflictException && error.status === 409,
      status,
    );
    assert.equal(ctx.tuya.calls.length, 0, status);
    assert.equal(ctx.auditInserts.length, 0, status);
  }
});

test('teste: cooldown por módulo responde 429 sem segundo pulso', async () => {
  const { service, executor, tuya } = gateServiceWith();
  await service.dispatchTestCommand(executor, testInput());
  await assert.rejects(
    () => service.dispatchTestCommand(executor, testInput()),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
  assert.equal(tuya.calls.length, 1);
});

// ---------------------------------------------------------------------------
// TenantPanelService: editar/testar com sessão de gestão
// ---------------------------------------------------------------------------

function tenantPanelWith({ role = 'technician', gateStub } = {}) {
  const store = { device: deviceRow(), audits: [] };
  const executor = {
    query: async (text, params) => {
      if (text.includes('tenant-panel:get-organization')) {
        return {
          rows: [
            {
              id: TENANT_A,
              name: 'Condomínio A',
              slug: 'condominio-a',
              organization_type: 'condominium',
              status: 'active',
              timezone: 'America/Sao_Paulo',
              logo_url: null,
              address: null,
              latitude: null,
              longitude: null,
              plan: 'basic',
              entrance_photo_url: null,
              declared_unit_count: null,
              unit_count: 0,
              resident_count: 0,
              device_count: 1,
              online_device_count: 0,
              created_at: '2026-12-01T10:00:00.000Z',
              updated_at: '2026-12-01T10:00:00.000Z',
            },
          ],
        };
      }
      if (text.includes('tenant-panel:get-gate-device')) {
        const [tenantId, deviceId] = params;
        return {
          rows:
            tenantId === TENANT_A && deviceId === store.device.id
              ? [store.device]
              : [],
        };
      }
      if (text.includes('tenant-panel:update-gate-device')) {
        const [, , name, tuyaSwitchCode, activationType, relayChannel, pulse, wifi] =
          params;
        store.device = {
          ...store.device,
          name,
          tuya_switch_code: tuyaSwitchCode,
          activation_type: activationType,
          relay_channel: relayChannel,
          pulse_duration_ms: pulse,
          wifi_ssid: wifi,
        };
        return { rows: [] };
      }
      if (text.includes('tenant-panel:admin-membership')) {
        return { rows: [{ id: MEMBERSHIP }] };
      }
      if (text.includes('audit:actor-name')) {
        return { rows: [{ full_name: 'Técnico Teste' }] };
      }
      if (text.includes('audit:insert-tenant-audit-log')) {
        store.audits.push(params);
        return { rows: [] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    },
  };
  // Espelha o contrato de withTenantAdminSession (papéis provados
  // nos testes do painel): só org_admin/syndic/technician entram.
  const authStub = {
    withTenantAdminSession: async (_token, operation) => {
      if (!['org_admin', 'syndic', 'technician'].includes(role)) {
        throw new ForbiddenException('O seu papel não permite gerenciar este imóvel.');
      }
      return operation(executor, {
        tenantId: TENANT_A,
        userId: USER,
        role,
        unitId: null,
      });
    },
  };
  const service = new TenantPanelService(authStub, gateStub);
  return { service, store };
}

test('painel do imóvel: técnico edita nome/canal/pulso com auditoria gate_device_updated', async () => {
  const { service, store } = tenantPanelWith({ role: 'technician' });
  const updated = await service.updateGateDevice('jwt', DEVICE_A, {
    name: 'Portão social',
    tuyaSwitchCode: 'switch_2',
    pulseDurationMs: 2000,
  });
  assert.equal(updated.name, 'Portão social');
  assert.equal(updated.tuyaSwitchCode, 'switch_2');
  assert.equal(updated.relayChannel, 2);
  assert.equal(updated.pulseDurationMs, 2000);
  assert.equal(store.audits.length, 1);
  const audit = store.audits[0];
  assert.equal(audit[0], TENANT_A); // tenant_id
  assert.equal(audit[3], 'technician'); // actor_role
  assert.equal(audit[5], 'gate_device_updated'); // action
  assert.match(audit[9], /Canal Tuya: switch_1 → switch_2/);
  assert.match(audit[9], /Pulso: 1000 ms → 2000 ms/);
});

test('painel do imóvel: editar módulo de outro imóvel é 404; canal incoerente é 400', async () => {
  const { service } = tenantPanelWith({ role: 'org_admin' });
  await assert.rejects(
    () => service.updateGateDevice('jwt', DEVICE_B, { name: 'Outro nome' }),
    (error) => error.status === 404,
  );
  await assert.rejects(
    () => service.updateGateDevice('jwt', 'nao-e-uuid', { name: 'Outro nome' }),
    (error) => error.status === 404,
  );
  // Canal Tuya sem o relé correspondente (switch_2 com relé 1):
  await assert.rejects(
    () =>
      service.updateGateDevice('jwt', DEVICE_A, {
        tuyaSwitchCode: 'switch_2',
        relayChannel: 1,
      }),
    (error) => error.status === 400,
  );
});

test('painel do imóvel: morador e porteiro não editam nem testam (403)', async () => {
  for (const role of ['resident', 'resident_owner', 'doorman']) {
    const { service } = tenantPanelWith({
      role,
      gateStub: { dispatchTestCommand: async () => ({}) },
    });
    await assert.rejects(
      () => service.updateGateDevice('jwt', DEVICE_A, { name: 'Novo nome' }),
      (error) => error.status === 403,
      role,
    );
    await assert.rejects(
      () => service.testGateDevice('jwt', DEVICE_A),
      (error) => error.status === 403,
      role,
    );
  }
});

test('painel do imóvel: teste usa tenant da sessão + vínculo do ator e audita o marcador', async () => {
  const seen = [];
  const gateStub = {
    dispatchTestCommand: async (_executor, input) => {
      seen.push(input);
      return {
        test: true,
        commandId: 'cmd-1',
        gateDeviceId: DEVICE_A,
        deviceCode: 'MV-TUYA-0001',
        deviceName: 'Portão principal',
        provider: 'tuya',
        status: 'device_offline',
        result: 'device_offline',
        resultCode: 'tuya_device_offline',
        deviceOnline: false,
        callSessionId: null,
        message: 'offline',
      };
    },
  };
  const { service, store } = tenantPanelWith({ role: 'syndic', gateStub });
  const result = await service.testGateDevice('jwt', DEVICE_A);
  assert.equal(result.status, 'device_offline');
  assert.deepEqual(seen, [
    {
      tenantId: TENANT_A,
      gateDeviceId: DEVICE_A,
      triggeredByUserId: USER,
      triggeredByMembershipId: MEMBERSHIP,
    },
  ]);
  assert.equal(store.audits.length, 1);
  assert.equal(store.audits[0][5], 'gate_device_updated');
  assert.match(store.audits[0][9], /Teste de portão: device_offline \(tuya_device_offline\)/);
});

// ---------------------------------------------------------------------------
// AdminService (dono): teste sem vínculo, ator no Relatório
// ---------------------------------------------------------------------------

test('painel do dono: teste despacha sem membership e audita «Teste de portão»', async () => {
  const audits = [];
  const executor = {
    query: async (text, params) => {
      if (text.includes('admin:require-active-organization')) {
        return {
          rows:
            params[0] === TENANT_A
              ? [
                  {
                    id: TENANT_A,
                    name: 'Condomínio A',
                    slug: 'condominio-a',
                    organization_type: 'condominium',
                    status: 'active',
                  },
                ]
              : [],
        };
      }
      if (text.includes('admin:actor-name')) {
        return { rows: [{ full_name: 'Dono Teste' }] };
      }
      if (text.includes('admin:insert-audit-log')) {
        audits.push(params);
        return { rows: [] };
      }
      throw new Error(`SQL inesperado: ${text}`);
    },
  };
  const authStub = {
    withOwnerValidatedSession: async (_token, operation) =>
      operation(executor, { userId: OWNER, role: 'global_admin', tenantId: null }),
  };
  const seen = [];
  const gateStub = {
    dispatchTestCommand: async (_executor, input) => {
      seen.push(input);
      return {
        test: true,
        commandId: 'cmd-2',
        gateDeviceId: DEVICE_A,
        deviceCode: 'MV-TUYA-0001',
        deviceName: 'Portão principal',
        provider: 'tuya',
        status: 'dispatched',
        result: 'dispatched',
        resultCode: null,
        deviceOnline: true,
        callSessionId: null,
        message: 'aceito',
      };
    },
  };
  const service = new AdminService({}, authStub, {}, {}, gateStub);
  const result = await service.testGateDevice('jwt-dono', TENANT_A, DEVICE_A);
  assert.equal(result.status, 'dispatched');
  assert.deepEqual(seen, [
    {
      tenantId: TENANT_A,
      gateDeviceId: DEVICE_A,
      triggeredByUserId: null,
      triggeredByMembershipId: null,
    },
  ]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0][0], OWNER); // actor_user_id
  assert.equal(audits[0][3], 'gate_device_updated'); // action
  assert.match(audits[0][7], /Teste de portão: dispatched/);

  // Imóvel inexistente: 404 antes de qualquer pulso.
  await assert.rejects(
    () => service.testGateDevice('jwt-dono', TENANT_B, DEVICE_A),
    (error) => error.status === 404,
  );
  assert.equal(seen.length, 1);
});
