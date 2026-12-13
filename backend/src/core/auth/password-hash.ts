import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

interface ScryptOptions {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/**
 * `util.promisify(scrypt)` resolve para uma sobrecarga sem `options` no
 * `@types/node` deste projeto; o wrapper com callback é o caminho
 * tipado para passar N/r/p.
 */
function scryptKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (error, derived) => {
      if (error) {
        reject(error);
      } else {
        resolve(derived);
      }
    });
  });
}

/**
 * Hash de senha com `scrypt` (só `node:crypto`, sem dependências externas).
 *
 * Formato exato guardado em `moravoz_core.users.password_hash`:
 *
 *   scrypt$v=1$N=16384$r=8$p=1$<salt em base64url>$<hash em base64url>
 *
 * - `N=16384, r=8, p=1`, chave derivada de 64 bytes, salt aleatório de
 *   16 bytes (gerado com `crypto.randomBytes` por senha);
 * - o formato inclui os parâmetros, por isso a verificação futura pode
 *   mudar os parâmetros sem invalidar hashes antigos (basta aceitar a
 *   versão registada — hoje só existe `v=1`);
 * - NÃO é bcrypt nem argon2: o repo nunca definiu um formato antes, e
 *   este é o formato canónico a partir da Etapa 4.3. Nunca comparar
 *   hashes com `===` — usar sempre `verifyPassword` (comparação em
 *   tempo constante).
 */
const HASH_PREFIX = 'scrypt';
const HASH_VERSION = 1;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH_BYTES = 64;
const SALT_LENGTH_BYTES = 16;
const MAX_PLAIN_PASSWORD_LENGTH = 256;

// Hash sintético com formato válido, usado para gastar tempo semelhante
// ao de uma verificação real quando não há hash guardado (utilizador
// inexistente ou sem senha): evita distinguir por tempo se a conta
// existe ou se tem senha definida.
const DUMMY_STORED_HASH = [
  HASH_PREFIX,
  `v=${HASH_VERSION}`,
  `N=${SCRYPT_N}`,
  `r=${SCRYPT_R}`,
  `p=${SCRYPT_P}`,
  Buffer.alloc(SALT_LENGTH_BYTES).toString('base64url'),
  Buffer.alloc(SCRYPT_KEY_LENGTH_BYTES).toString('base64url'),
].join('$');

interface ParsedScryptHash {
  readonly n: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly hash: Buffer;
}

function parseScryptHash(storedHash: unknown): ParsedScryptHash | null {
  if (typeof storedHash !== 'string') {
    return null;
  }
  const parts = storedHash.split('$');
  // Formato: scrypt | v=1 | N=… | r=… | p=… | salt | hash  (7 partes)
  if (parts.length !== 7 || parts[0] !== HASH_PREFIX) {
    return null;
  }
  const [, versionPart, nPart, rPart, pPart, saltPart, hashPart] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (versionPart !== `v=${HASH_VERSION}`) {
    return null;
  }
  const n = Number(nPart?.replace('N=', ''));
  const r = Number(rPart?.replace('r=', ''));
  const p = Number(pPart?.replace('p=', ''));
  if (
    !Number.isSafeInteger(n) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    n <= 0 ||
    r <= 0 ||
    p <= 0
  ) {
    return null;
  }
  try {
    const salt = Buffer.from(saltPart ?? '', 'base64url');
    const hash = Buffer.from(hashPart ?? '', 'base64url');
    if (salt.length !== SALT_LENGTH_BYTES || hash.length !== SCRYPT_KEY_LENGTH_BYTES) {
      return null;
    }
    return { n, r, p, salt, hash };
  } catch {
    return null;
  }
}

/** Indica se `storedHash` está no formato scrypt suportado (sem revelar nada). */
export function isSupportedPasswordHashFormat(storedHash: unknown): boolean {
  return parseScryptHash(storedHash) !== null;
}

function assertPlainPassword(plainPassword: unknown): asserts plainPassword is string {
  if (typeof plainPassword !== 'string' || plainPassword.length === 0) {
    throw new TypeError('A senha precisa ser uma string não vazia.');
  }
  if (plainPassword.length > MAX_PLAIN_PASSWORD_LENGTH) {
    throw new RangeError(
      `A senha não pode exceder ${MAX_PLAIN_PASSWORD_LENGTH} caracteres.`,
    );
  }
}

/** Gera o hash scrypt de uma senha em texto claro (nunca guardar a senha). */
export async function hashPassword(plainPassword: string): Promise<string> {
  assertPlainPassword(plainPassword);
  const salt = randomBytes(SALT_LENGTH_BYTES);
  const derived = (await scryptKey(plainPassword, salt, SCRYPT_KEY_LENGTH_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  })) as Buffer;
  return [
    HASH_PREFIX,
    `v=${HASH_VERSION}`,
    `N=${SCRYPT_N}`,
    `r=${SCRYPT_R}`,
    `p=${SCRYPT_P}`,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

/**
 * Verifica uma senha em texto claro contra o hash guardado.
 * Devolve `false` para hash ausente, malformado ou senha errada — sem
 * distinguir os casos (e gastando tempo semelhante em todos eles).
 * Nunca regista nem devolve a senha.
 */
export async function verifyPassword(
  plainPassword: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  if (typeof plainPassword !== 'string' || plainPassword.length === 0) {
    return false;
  }
  if (plainPassword.length > MAX_PLAIN_PASSWORD_LENGTH) {
    return false;
  }
  const parsed = parseScryptHash(storedHash);
  if (!parsed) {
    // Hash ausente ou inválido: queima o mesmo custo de scrypt com um
    // hash sintético para não revelar por tempo se a conta existe/tem senha.
    const dummy = parseScryptHash(DUMMY_STORED_HASH);
    if (dummy) {
      await scryptKey(plainPassword, dummy.salt, dummy.hash.length, {
        N: dummy.n,
        r: dummy.r,
        p: dummy.p,
      });
    }
    return false;
  }
  const derived = (await scryptKey(plainPassword, parsed.salt, parsed.hash.length, {
    N: parsed.n,
    r: parsed.r,
    p: parsed.p,
  })) as Buffer;
  if (derived.length !== parsed.hash.length) {
    return false;
  }
  return timingSafeEqual(derived, parsed.hash);
}
