import {
  createPrivateKey,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { importEd25519PublicKeyFromJwk } from '../../shared/crypto/ed25519-jwk';
import { STANDARD_UUID_REGEX } from '../tenancy/tenancy.constants';
import {
  AuthConfigurationError,
  ExpiredAuthTokenError,
  InvalidAuthTokenError,
} from './auth.errors';
import {
  isMembershipRole,
  type AuthTokenVerifier,
  type SignAuthTokenInput,
  type SignAuthTokenOverrides,
  type VerifiedAuthSession,
} from './auth.types';
import { base64UrlDecode, base64UrlEncode } from './auth.utils';

const JWT_HEADER = { alg: 'EdDSA', typ: 'JWT' } as const;

/** Tolerância de relógio (segundos) aceite em `iat`/`nbf` na verificação. */
const CLOCK_SKEW_SECONDS = 5;

/**
 * Assinatura e verificação local de JWT Ed25519 (EdDSA), sem dependências
 * externas — apenas `node:crypto`.
 *
 * Esta é a PRIMEIRA camada de validação. Ela NÃO basta sozinha: um token
 * com assinatura válida pode pertencer a um usuário sem vínculo ativo, com
 * vínculo suspenso ou de outra empresa. A segunda camada é a verificação
 * no banco (`auth.jwt_session_init()` + comparação de `auth.session()` +
 * consulta a `organization_memberships`), feita em
 * `DatabaseAccessService.withAuthenticatedTenantTransaction`.
 *
 * Regras de emissão (server-side, só após verificação de credencial no
 * fluxo de login da Etapa 4.3 — NÃO existe rota pública de emissão):
 * - `jti` é um inteiro estritamente crescente dentro do processo (época em
 *   segundos, com contador monotónico), como exige `pg_session_jwt`;
 * - `exp` curto (TTL configurado, padrão 900 s);
 * - `kid` do cabeçalho é o `kid` da JWK pública configurada.
 */
@Injectable()
export class AuthTokenService implements AuthTokenVerifier {
  private lastIssuedJti = 0;

  constructor(private readonly configService: AppConfigService) {}

  get verificationEnabled(): boolean {
    return this.configService.authJwt.verificationEnabled;
  }

  get signingEnabled(): boolean {
    return this.configService.authJwt.signingEnabled;
  }

  signAuthToken(
    input: SignAuthTokenInput,
    overrides: SignAuthTokenOverrides = {},
  ): string {
    const authJwt = this.configService.authJwt;
    if (!authJwt.signingEnabled || !authJwt.privateKeyPem) {
      throw new AuthConfigurationError(
        'Emissão de token indisponível: AUTH_JWT_PRIVATE_KEY_PEM não configurada.',
      );
    }
    const publicJwk = authJwt.publicJwk;
    if (!publicJwk || typeof publicJwk['kid'] !== 'string') {
      throw new AuthConfigurationError(
        'Emissão de token indisponível: AUTH_JWT_PUBLIC_JWK (com kid) não configurada.',
      );
    }

    const userId = normalizeUuid(input.userId, 'sub');
    const tenantId = normalizeUuid(input.tenantId, 'tenant_id');
    if (!isMembershipRole(input.role)) {
      throw new InvalidAuthTokenError('Papel (role) inválido para emissão de token.');
    }
    const unitId =
      input.unitId === undefined || input.unitId === null
        ? null
        : normalizeUuid(input.unitId, 'unit_id');

    const issuedAt = overrides.issuedAtSeconds ?? Math.floor(Date.now() / 1000);
    const ttlSeconds = overrides.ttlSeconds ?? authJwt.ttlSeconds;
    if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
      throw new InvalidAuthTokenError('Data de emissão (iat) inválida.');
    }
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new InvalidAuthTokenError('TTL do token inválido.');
    }

    const jti = overrides.jti ?? this.nextJti(issuedAt);

    const header = { ...JWT_HEADER, kid: publicJwk['kid'] as string };
    const payload: Record<string, unknown> = {
      sub: userId,
      tenant_id: tenantId,
      role: input.role,
      iss: authJwt.issuer,
      aud: authJwt.audience,
      iat: issuedAt,
      nbf: issuedAt,
      exp: issuedAt + ttlSeconds,
      jti,
    };
    if (unitId !== null) {
      payload['unit_id'] = unitId;
    }

    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
      JSON.stringify(payload),
    )}`;
    const privateKey = createPrivateKey({
      key: authJwt.privateKeyPem,
      format: 'pem',
    });
    const signature = sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  verifyAuthToken(rawToken: string): VerifiedAuthSession {
    const authJwt = this.configService.authJwt;
    if (!authJwt.verificationEnabled || !authJwt.publicJwk) {
      throw new AuthConfigurationError(
        'Verificação de token indisponível: AUTH_JWT_PUBLIC_JWK não configurada.',
      );
    }

    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || parts[2] === undefined) {
      throw new InvalidAuthTokenError();
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [
      string,
      string,
      string,
    ];

    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8')) as Record<
        string,
        unknown
      >;
      payload = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      throw new InvalidAuthTokenError();
    }

    if (header['alg'] !== 'EdDSA') {
      throw new InvalidAuthTokenError('Algoritmo do token deve ser EdDSA.');
    }
    if (header['typ'] !== undefined && header['typ'] !== 'JWT') {
      throw new InvalidAuthTokenError('Tipo do token deve ser JWT.');
    }
    const kid = header['kid'];
    if (typeof kid !== 'string' || kid !== authJwt.publicJwk['kid']) {
      throw new InvalidAuthTokenError('Identificador de chave (kid) desconhecido.');
    }

    const publicKey = getEd25519PublicKey(authJwt.publicJwk);
    let signatureValid: boolean;
    try {
      signatureValid = verify(
        null,
        Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
        publicKey,
        base64UrlDecode(encodedSignature),
      );
    } catch {
      throw new InvalidAuthTokenError();
    }
    if (!signatureValid) {
      throw new InvalidAuthTokenError('Assinatura do token inválida.');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    const exp = payload['exp'];
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp)) {
      throw new InvalidAuthTokenError('Expiração (exp) ausente ou inválida.');
    }
    if (exp <= nowSeconds) {
      throw new ExpiredAuthTokenError();
    }
    const iat = payload['iat'];
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat)) {
      throw new InvalidAuthTokenError('Data de emissão (iat) ausente ou inválida.');
    }
    if (iat > nowSeconds + CLOCK_SKEW_SECONDS) {
      throw new InvalidAuthTokenError('Data de emissão (iat) no futuro.');
    }
    const nbf = payload['nbf'];
    if (
      nbf !== undefined &&
      (typeof nbf !== 'number' ||
        !Number.isSafeInteger(nbf) ||
        nbf > nowSeconds + CLOCK_SKEW_SECONDS)
    ) {
      throw new InvalidAuthTokenError('Token ainda não é válido (nbf).');
    }
    if (payload['iss'] !== authJwt.issuer) {
      throw new InvalidAuthTokenError('Emissor (iss) do token não confere.');
    }
    const aud = payload['aud'];
    const audienceOk =
      aud === authJwt.audience ||
      (Array.isArray(aud) && aud.includes(authJwt.audience));
    if (!audienceOk) {
      throw new InvalidAuthTokenError('Audiência (aud) do token não confere.');
    }

    const jti = payload['jti'];
    if (typeof jti !== 'number' || !Number.isSafeInteger(jti) || jti < 0) {
      throw new InvalidAuthTokenError('Identificador (jti) do token inválido.');
    }

    const userId = normalizeUuid(payload['sub'], 'sub');
    const tenantId = normalizeUuid(payload['tenant_id'], 'tenant_id');
    if (!isMembershipRole(payload['role'])) {
      throw new InvalidAuthTokenError('Papel (role) do token inválido.');
    }
    const unitId =
      payload['unit_id'] === undefined || payload['unit_id'] === null
        ? null
        : normalizeUuid(payload['unit_id'], 'unit_id');

    return Object.freeze({
      userId,
      tenantId,
      role: payload['role'],
      unitId,
      issuer: authJwt.issuer,
      audience: authJwt.audience,
      issuedAt: iat,
      expiresAt: exp,
      jti,
      kid,
    });
  }

  private nextJti(issuedAtSeconds: number): number {
    const candidate = Math.max(issuedAtSeconds, this.lastIssuedJti + 1);
    this.lastIssuedJti = candidate;
    return candidate;
  }
}

function getEd25519PublicKey(publicJwk: Readonly<Record<string, unknown>>): KeyObject {
  let publicKey: KeyObject;
  try {
    publicKey = importEd25519PublicKeyFromJwk(publicJwk);
  } catch {
    throw new AuthConfigurationError('JWK pública configurada é inválida.');
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw new AuthConfigurationError('JWK pública configurada não é Ed25519.');
  }
  return publicKey;
}

function normalizeUuid(value: unknown, claim: string): string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!STANDARD_UUID_REGEX.test(normalized)) {
    throw new InvalidAuthTokenError(`Claim ${claim} deve ser um UUID válido.`);
  }
  return normalized;
}
