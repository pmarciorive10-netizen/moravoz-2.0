import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import 'reflect-metadata';
import { HttpException } from '@nestjs/common';

import {
  hashInvitationToken,
  isInvitationUsable,
  isValidInvitationTokenFormat,
  isValidUuidFormat,
  isValidVisitorName,
} from '../dist/core/guest/guest-token.js';
import { GuestRateLimiter } from '../dist/core/guest/guest-rate-limiter.js';

test('hashInvitationToken: SHA-256 em hexadecimal (64 caracteres), determinístico', () => {
  const token = 'convite-teste-AbC123_XyZ';
  const hash = hashInvitationToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, createHash('sha256').update(token, 'utf8').digest('hex'));
  assert.equal(hashInvitationToken(token), hash);
  assert.notEqual(hashInvitationToken('outro-token'), hash);
});

test('isValidInvitationTokenFormat: aceita base64url com 16 a 128 caracteres', () => {
  assert.equal(isValidInvitationTokenFormat('AbC123_XyZ-456789'), true);
  assert.equal(isValidInvitationTokenFormat('a'.repeat(128)), true);
  assert.equal(isValidInvitationTokenFormat('curto'), false);
  assert.equal(isValidInvitationTokenFormat('a'.repeat(129)), false);
  assert.equal(isValidInvitationTokenFormat('token com espaços'), false);
  assert.equal(isValidInvitationTokenFormat('token!invalido?'), false);
  assert.equal(isValidInvitationTokenFormat(''), false);
  assert.equal(isValidInvitationTokenFormat(null), false);
  assert.equal(isValidInvitationTokenFormat(123), false);
});

test('isValidVisitorName: 2 a 80 caracteres depois de remover espaços', () => {
  assert.equal(isValidVisitorName('Maria Silva'), true);
  assert.equal(isValidVisitorName('Al'), true);
  assert.equal(isValidVisitorName('  Ana  '), true);
  assert.equal(isValidVisitorName('A'), false);
  assert.equal(isValidVisitorName('   '), false);
  assert.equal(isValidVisitorName('a'.repeat(81)), false);
  assert.equal(isValidVisitorName(''), false);
  assert.equal(isValidVisitorName(null), false);
  assert.equal(isValidVisitorName(42), false);
});

test('isValidUuidFormat: aceita UUID com hífens, rejeita o resto', () => {
  assert.equal(isValidUuidFormat('c996e1a7-1475-4eda-a8af-435059bacad9'), true);
  assert.equal(isValidUuidFormat('C996E1A7-1475-4EDA-A8AF-435059BACAD9'), true);
  assert.equal(isValidUuidFormat('c996e1a714754edaa8af435059bacad9'), false);
  assert.equal(isValidUuidFormat('c996e1a7-1475-4eda-a8af'), false);
  assert.equal(isValidUuidFormat('não-um-uuid'), false);
  assert.equal(isValidUuidFormat(''), false);
  assert.equal(isValidUuidFormat(null), false);
  assert.equal(isValidUuidFormat(undefined), false);
  assert.equal(isValidUuidFormat(123), false);
});

test('isInvitationUsable: só convite aprovado e dentro da validade', () => {
  const future = new Date(Date.now() + 60 * 60 * 1000);
  const past = new Date(Date.now() - 60 * 60 * 1000);
  assert.equal(isInvitationUsable({ status: 'approved', expiresAt: future }), true);
  assert.equal(
    isInvitationUsable({ status: 'approved', expiresAt: future.toISOString() }),
    true,
  );
  assert.equal(isInvitationUsable({ status: 'approved', expiresAt: past }), false);
  assert.equal(
    isInvitationUsable({ status: 'pending_approval', expiresAt: future }),
    false,
  );
  assert.equal(isInvitationUsable({ status: 'revoked', expiresAt: future }), false);
  assert.equal(isInvitationUsable({ status: 'accepted', expiresAt: future }), false);
  assert.equal(isInvitationUsable({ status: 'approved', expiresAt: 'não-data' }), false);
  assert.equal(isInvitationUsable(null), false);
  assert.equal(isInvitationUsable(undefined), false);
});

test('GuestRateLimiter: bloqueia o IP após o limite e liberta outros IPs', () => {
  const limiter = GuestRateLimiter.withLimits(2, 15 * 60 * 1000);
  limiter.check('203.0.113.10');
  limiter.check('203.0.113.10');
  assert.throws(
    () => limiter.check('203.0.113.10'),
    (error) => error instanceof HttpException && error.getStatus() === 429,
  );
  // Outro IP não é afetado pelo bloqueio do primeiro.
  limiter.check('203.0.113.20');
});
