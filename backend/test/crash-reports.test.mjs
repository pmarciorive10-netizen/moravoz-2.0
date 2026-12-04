import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';

import {
  MAX_CONTEXT_JSON_CHARS,
  MAX_STACK_TRACE_CHARS,
  validateCrashReport,
} from '../dist/core/crash-reports/crash-report.js';
import { CrashReportService } from '../dist/core/crash-reports/crash-report.service.js';
import { CrashReportController } from '../dist/core/crash-reports/crash-report.controller.js';
import { GuestRateLimiter } from '../dist/core/guest/guest-rate-limiter.js';

function validBody(overrides = {}) {
  return {
    appVersion: '0.1.0',
    platform: 'android',
    osVersion: '14',
    deviceModel: 'Pixel 8',
    reportType: 'java',
    stackTrace: 'java.lang.RuntimeException: boom\n\tat com.moravoz.MainActivity.onCreate',
    context: { screen: 'call', inCall: true },
    ...overrides,
  };
}

test('validateCrashReport: aceita um relatório válido e normaliza os textos', () => {
  const report = validateCrashReport(
    validBody({ appVersion: '  0.1.0  ', context: undefined }),
  );
  assert.equal(report.appVersion, '0.1.0');
  assert.equal(report.platform, 'android');
  assert.equal(report.reportType, 'java');
  assert.deepEqual(report.context, {});
});

test('validateCrashReport: aceita reportType "js"', () => {
  const report = validateCrashReport(validBody({ reportType: 'js' }));
  assert.equal(report.reportType, 'js');
});

test('validateCrashReport: rejeita corpo não-objeto, campos em falta e reportType inválido', () => {
  for (const body of [null, 'texto', 42, [], validBody({ reportType: 'native' }), validBody({ reportType: undefined }), validBody({ appVersion: '' }), validBody({ appVersion: 'x'.repeat(51) }), validBody({ stackTrace: '' }), validBody({ platform: 123 }), validBody({ context: 'não-objeto' }), validBody({ context: [] })]) {
    assert.throws(
      () => validateCrashReport(body),
      (error) => error instanceof HttpException && error.getStatus() === 400,
    );
  }
});

test('validateCrashReport: rejeita stack trace acima de 20 KB e contexto acima de 2 KB', () => {
  assert.throws(
    () => validateCrashReport(validBody({ stackTrace: 'x'.repeat(MAX_STACK_TRACE_CHARS + 1) })),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );
  assert.throws(
    () =>
      validateCrashReport(
        validBody({ context: { nota: 'x'.repeat(MAX_CONTEXT_JSON_CHARS) } }),
      ),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );
});

test('CrashReportService.record: insere na tabela com SQL parametrizado', async () => {
  const seen = [];
  const fakeExecutor = {
    query: async (text, params) => {
      seen.push({ text, params });
      return { rows: [] };
    },
  };
  const fakeDb = {
    withAnonymousSystemOperation: async (operation) => operation(fakeExecutor),
  };
  const service = new CrashReportService(fakeDb);
  await service.record(validateCrashReport(validBody()));

  assert.equal(seen.length, 1);
  assert.match(seen[0].text, /INSERT INTO moravoz_core\.mobile_crash_reports/);
  assert.match(seen[0].text, /\$1, \$2, \$3, \$4, \$5, \$6, \$7::jsonb/);
  assert.deepEqual(seen[0].params.slice(0, 6), [
    '0.1.0',
    'android',
    '14',
    'Pixel 8',
    'java',
    'java.lang.RuntimeException: boom\n\tat com.moravoz.MainActivity.onCreate',
  ]);
  assert.equal(JSON.parse(seen[0].params[6]).screen, 'call');
});

test('CrashReportController: 202 com relatório válido, 400 com inválido, 429 após o limite', async () => {
  const recorded = [];
  const fakeService = { record: async (report) => recorded.push(report) };
  const limiter = GuestRateLimiter.withLimits(1, 15 * 60 * 1000);
  const controller = new CrashReportController(fakeService, limiter);
  const request = { ip: '203.0.113.10', headers: {} };

  const ok = await controller.report(request, validBody());
  assert.deepEqual(ok, { received: true });
  assert.equal(recorded.length, 1);

  // O segundo pedido do mesmo IP excede o limite (1 pedido / 15 min).
  await assert.rejects(
    () => controller.report(request, validBody()),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );

  // Outro IP: o limite não se aplica, mas o corpo inválido é 400.
  await assert.rejects(
    () => controller.report({ ip: '203.0.113.20', headers: {} }, validBody({ stackTrace: '' })),
    (error) => error instanceof HttpException && error.getStatus() === 400,
  );
});
