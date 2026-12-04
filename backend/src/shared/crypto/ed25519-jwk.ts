import { createPublicKey, type KeyObject } from 'node:crypto';

/**
 * Importa uma JWK pública Ed25519 como `KeyObject`.
 *
 * O tipo `JsonWebKey` não está disponível no `lib` do TypeScript deste
 * projeto (sem DOM), por isso o cast fica isolado nesta função; o
 * chamador valida em runtime que `asymmetricKeyType === 'ed25519'`.
 * Lança se a JWK não for importável.
 */
export function importEd25519PublicKeyFromJwk(
  jwk: Readonly<Record<string, unknown>>,
): KeyObject {
  return createPublicKey({ key: jwk as never, format: 'jwk' });
}
