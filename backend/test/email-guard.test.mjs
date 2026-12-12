import test from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';

import {
  EmailService,
  isTestEmailRecipient,
} from '../dist/core/email/email.service.js';

// ===========================================================================
// Guarda de cota de email (2026-12-12): teste e produção partilham a
// mesma conta/cota gratuita do Resend (100 emails/dia) e os convites
// dos testes E2E para @teste.moravoz.local / @moravoz.local consumiram
// 81 envios num só dia, quase deixando a produção sem cota. Destinatários
// `.local` (domínio especial não encaminhável, nunca uma caixa real) são
// silenciados no ponto único de envio (EmailService.send): nenhuma chamada
// ao Resend, forma de sucesso {sent: true} preservada para os fluxos de
// convite/reset/link se comportarem igual nos testes. Endereços reais
// continuam a enviar normalmente. Sem rede nestes testes: o fetch é
// intercetado e contado.
// ===========================================================================

// Silencia o Logger do Nest nestes testes (a linha de supressão é
// verificada pelo comportamento — zero chamadas ao Resend — e não
// precisa de poluir a saída da suite).
Logger.overrideLogger({
  log: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  verbose: () => {},
  fatal: () => {},
});

const INVITATION = {
  toFullName: 'Moradora Teste',
  organizationName: 'Casa Teste',
  invitedByName: 'Marcio',
  role: 'resident',
  invitationUrl: 'https://moravoz.com.br/primeiro-acesso?token=abc',
  validDays: 7,
};

const RESET = {
  toFullName: 'Moradora Teste',
  resetUrl: 'https://moravoz.com.br/recuperar-senha?token=abc',
  validMinutes: 60,
};

const GUEST_LINK = {
  visitorName: 'Visitante Teste',
  organizationName: 'Casa Teste',
  unitCode: 'UNICA',
  guestLinkUrl: 'https://moravoz-guest.onrender.com/?convite=abc',
  validFrom: new Date('2026-12-12T08:00:00.000Z'),
  validUntil: new Date('2026-12-13T08:00:00.000Z'),
};

/**
 * Corre `fn` com o email configurado (chave fictícia) e o fetch
 * intercetado; devolve os pedidos que teriam ido para o Resend.
 */
async function withMockedResend(fn) {
  const requests = [];
  const originalFetch = globalThis.fetch;
  const previousEnv = {
    EMAIL_API_KEY: process.env.EMAIL_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200 };
  };
  process.env.EMAIL_API_KEY = 're_test_key';
  process.env.EMAIL_FROM = 'MoraVoz <noreply@moravoz.com.br>';
  delete process.env.EMAIL_PROVIDER;
  try {
    await fn(requests);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
  return requests;
}

test('isTestEmailRecipient: domínios .local são destinatários de teste', () => {
  for (const email of [
    'morador-a@teste.moravoz.local',
    'dono@moravoz.local',
    'alguem@qualquer.coisa.local',
    'ALGUEM@TESTE.MORAVOZ.LOCAL',
    'alguem@local',
    'alguem@moravoz.local.',
    '  alguem@moravoz.local  ',
    'Nome Teste <alguem@moravoz.local>',
  ]) {
    assert.equal(isTestEmailRecipient(email), true, email);
  }
});

test('isTestEmailRecipient: endereços reais não são silenciados', () => {
  for (const email of [
    'ana@exemplo.com',
    'alguem@moravoz.com.br',
    'alguem@fakelocal.com',
    'alguem@moravoz.local.evil.com',
    'alguem@local.com',
    'sem-arroba',
    '',
  ]) {
    assert.equal(isTestEmailRecipient(email), false, email);
  }
});

test('convite para .local: sucesso sem nenhuma chamada ao Resend', async () => {
  const requests = await withMockedResend(async () => {
    const service = new EmailService();
    const result = await service.sendInvitation({
      ...INVITATION,
      toEmail: 'morador-a@teste.moravoz.local',
    });
    assert.deepEqual(result, { sent: true });
  });
  assert.equal(requests.length, 0);
});

test('reset e link de visitante para .local: silenciados da mesma forma', async () => {
  const requests = await withMockedResend(async () => {
    const service = new EmailService();
    assert.deepEqual(
      await service.sendPasswordReset({
        ...RESET,
        toEmail: 'dono@moravoz.local',
      }),
      { sent: true },
    );
    assert.deepEqual(
      await service.sendGuestLink({
        ...GUEST_LINK,
        toEmail: 'visitante@teste.moravoz.local',
      }),
      { sent: true },
    );
  });
  assert.equal(requests.length, 0);
});

test('convite para endereço real: envio ao Resend tentado normalmente', async () => {
  const requests = await withMockedResend(async () => {
    const service = new EmailService();
    const result = await service.sendInvitation({
      ...INVITATION,
      toEmail: 'ana@exemplo.com',
    });
    assert.deepEqual(result, { sent: true });
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  const body = JSON.parse(requests[0].options.body);
  assert.deepEqual(body.to, ['ana@exemplo.com']);
});

test('sem email configurado: .local continua sucesso, real continua email_not_configured', async () => {
  const previousEnv = {
    EMAIL_API_KEY: process.env.EMAIL_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER,
  };
  delete process.env.EMAIL_API_KEY;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_PROVIDER;
  try {
    const service = new EmailService();
    assert.deepEqual(
      await service.sendInvitation({
        ...INVITATION,
        toEmail: 'morador-a@teste.moravoz.local',
      }),
      { sent: true },
    );
    assert.deepEqual(
      await service.sendInvitation({
        ...INVITATION,
        toEmail: 'ana@exemplo.com',
      }),
      { sent: false, reason: 'email_not_configured' },
    );
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});
