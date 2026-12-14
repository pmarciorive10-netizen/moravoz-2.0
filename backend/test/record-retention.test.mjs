// Retenção dos registros (2 anos de calendário, migration 0025):
// o job diário apaga logs do portão, visitas, auditoria e chamadas
// vencidas, nessa ordem (FK RESTRICT dos logs para a chamada), em
// lotes e de forma idempotente. O prazo também é imposto pelo
// banco (triggers + RLS + grants) — aqui testa-se o job com
// executor falso, como no teste da foto de 25 dias.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';

import {
  RecordRetentionService,
  RECORD_RETENTION_BATCH_SIZE,
  RECORD_RETENTION_STEPS,
  RECORD_RETENTION_YEARS,
} from '../dist/core/calls/record-retention.service.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function serviceWith(rowCountsByTable) {
  const calls = [];
  const queues = new Map(
    Object.entries(rowCountsByTable).map(([table, counts]) => [
      table,
      [...counts],
    ]),
  );
  const database = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async (text, params) => {
          const table = RECORD_RETENTION_STEPS.find((step) =>
            text.includes(`DELETE FROM moravoz_core.${step.table}`),
          )?.table;
          calls.push({ table, text, params });
          const queue = queues.get(table) ?? [];
          return { rowCount: queue.length ? queue.shift() : 0, rows: [] };
        },
      }),
  };
  return {
    service: new RecordRetentionService(database, silentLogger),
    calls,
  };
}

test('prazo é 2 anos de calendário e a ordem respeita a FK dos logs', () => {
  assert.equal(RECORD_RETENTION_YEARS, 2);
  assert.deepEqual(
    RECORD_RETENTION_STEPS.map((step) => step.table),
    [
      'gate_access_logs',
      'guest_visit_requests',
      'admin_audit_log',
      'call_sessions',
    ],
  );
  for (const step of RECORD_RETENTION_STEPS) {
    // Anos de calendário, nunca 730 dias.
    assert.match(step.sql, /now\(\) - \(\$1 \|\| ' years'\)::interval/);
    assert.doesNotMatch(step.sql, /730|days/);
    assert.doesNotMatch(step.sql, /UPDATE/i);
  }
  // Logs do portão vencem por executed_at; os restantes por created_at.
  assert.match(RECORD_RETENTION_STEPS[0].sql, /executed_at </);
  for (const step of RECORD_RETENTION_STEPS.slice(1)) {
    assert.match(step.sql, /created_at </);
  }
  // Chamada ainda referenciada por log não vencido fica p/ o ciclo seguinte.
  assert.match(RECORD_RETENTION_STEPS[3].sql, /NOT EXISTS/);
  assert.match(RECORD_RETENTION_STEPS[3].sql, /gate_access_logs/);
});

test('runOnce apaga em lotes por tabela e passa prazo + lote', async () => {
  const { service, calls } = serviceWith({
    gate_access_logs: [RECORD_RETENTION_BATCH_SIZE, 3],
    guest_visit_requests: [0],
    admin_audit_log: [5],
    call_sessions: [2],
  });
  const deleted = await service.runOnce();
  assert.deepEqual(deleted, {
    gate_access_logs: RECORD_RETENTION_BATCH_SIZE + 3,
    admin_audit_log: 5,
    call_sessions: 2,
  });
  assert.deepEqual(
    calls.map((call) => call.table),
    [
      'gate_access_logs',
      'gate_access_logs',
      'guest_visit_requests',
      'admin_audit_log',
      'call_sessions',
    ],
  );
  for (const call of calls) {
    assert.deepEqual(call.params, ['2', RECORD_RETENTION_BATCH_SIZE]);
  }
});

test('runOnce sem registros vencidos não apaga nada (idempotente)', async () => {
  const { service, calls } = serviceWith({});
  assert.deepEqual(await service.runOnce(), {});
  assert.deepEqual(await service.runOnce(), {});
  assert.equal(calls.length, RECORD_RETENTION_STEPS.length * 2);
});

test('runOnce com falha no banco não lança e tenta no próximo ciclo', async () => {
  let attempts = 0;
  const database = {
    withCallSystemOperation: async () => {
      attempts += 1;
      throw new Error('pool global não configurado');
    },
  };
  const service = new RecordRetentionService(database, silentLogger);
  assert.deepEqual(await service.runOnce(), {});
  assert.deepEqual(await service.runOnce(), {});
  assert.equal(attempts, 2);
});

test('runOnce concorrente não corre duas vezes ao mesmo tempo', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let operations = 0;
  const database = {
    withCallSystemOperation: async (operation) => {
      operations += 1;
      await gate;
      return operation({ query: async () => ({ rowCount: 0, rows: [] }) });
    },
  };
  const service = new RecordRetentionService(database, silentLogger);
  const first = service.runOnce();
  const second = await service.runOnce();
  assert.deepEqual(second, {});
  release();
  assert.deepEqual(await first, {});
  assert.equal(operations, RECORD_RETENTION_STEPS.length);
});
