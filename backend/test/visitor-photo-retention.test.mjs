// Retenção da foto do visitante (25 dias, migration 0024): o job
// apaga fotos com mais de 25 dias (anula foto + instante de
// captura, registo da chamada fica), em lotes, idempotente e sem
// derrubar o servidor em caso de falha. O prazo também é imposto
// pelo trigger no banco — aqui testa-se o job com executor falso.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';

import {
  VisitorPhotoRetentionService,
  VISITOR_PHOTO_RETENTION_BATCH_SIZE,
  VISITOR_PHOTO_RETENTION_DAYS,
  VISITOR_PHOTO_RETENTION_SQL,
} from '../dist/core/calls/visitor-photo-retention.service.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function serviceWith(rowCounts) {
  const calls = [];
  const queue = [...rowCounts];
  const database = {
    withCallSystemOperation: async (operation) =>
      operation({
        query: async (text, params) => {
          calls.push({ text, params });
          return { rowCount: queue.length ? queue.shift() : 0, rows: [] };
        },
      }),
  };
  return {
    service: new VisitorPhotoRetentionService(database, silentLogger),
    calls,
  };
}

test('prazo de retenção é 25 dias e o SQL só anula a foto vencida', () => {
  assert.equal(VISITOR_PHOTO_RETENTION_DAYS, 25);
  assert.match(VISITOR_PHOTO_RETENTION_SQL, /visitor_photo_data_url = NULL/);
  assert.match(VISITOR_PHOTO_RETENTION_SQL, /visitor_photo_captured_at = NULL/);
  assert.match(
    VISITOR_PHOTO_RETENTION_SQL,
    /visitor_photo_captured_at < now\(\) - \(\$1 \|\| ' days'\)::interval/,
  );
  // Nada de DELETE: o registo da chamada permanece.
  assert.doesNotMatch(VISITOR_PHOTO_RETENTION_SQL, /DELETE/i);
});

test('runOnce apaga em lotes até esvaziar e passa prazo + lote', async () => {
  const { service, calls } = serviceWith([
    VISITOR_PHOTO_RETENTION_BATCH_SIZE,
    VISITOR_PHOTO_RETENTION_BATCH_SIZE,
    7,
  ]);
  const deleted = await service.runOnce();
  assert.equal(deleted, VISITOR_PHOTO_RETENTION_BATCH_SIZE * 2 + 7);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.params, [
      '25',
      VISITOR_PHOTO_RETENTION_BATCH_SIZE,
    ]);
  }
});

test('runOnce sem fotos vencidas não apaga nada (idempotente)', async () => {
  const { service, calls } = serviceWith([0, 0]);
  assert.equal(await service.runOnce(), 0);
  assert.equal(await service.runOnce(), 0);
  assert.equal(calls.length, 2);
});

test('runOnce com falha no banco não lança e tenta no próximo ciclo', async () => {
  let attempts = 0;
  const database = {
    withCallSystemOperation: async () => {
      attempts += 1;
      throw new Error('pool global não configurado');
    },
  };
  const service = new VisitorPhotoRetentionService(database, silentLogger);
  assert.equal(await service.runOnce(), 0);
  assert.equal(await service.runOnce(), 0);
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
  const service = new VisitorPhotoRetentionService(database, silentLogger);
  const first = service.runOnce();
  const second = await service.runOnce();
  assert.equal(second, 0);
  release();
  assert.equal(await first, 0);
  assert.equal(operations, 1);
});
