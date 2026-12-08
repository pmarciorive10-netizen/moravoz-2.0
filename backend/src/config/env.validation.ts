import { createPrivateKey, createPublicKey } from 'node:crypto';
import { importEd25519PublicKeyFromJwk } from '../shared/crypto/ed25519-jwk';
import type {
  AppConfig,
  AuthJwtConfig,
  DatabaseConfig,
  DatabaseSslMode,
  MqttConfig,
  NodeEnvironment,
  TuyaConfig,
  TurnConfig,
} from './app-config.interface';

const VALID_NODE_ENVS: readonly NodeEnvironment[] = ['development', 'test', 'production'];
const VALID_SSL_MODES: readonly DatabaseSslMode[] = [
  'disable',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
];

const FORBIDDEN_APP_RUNTIME_ROLES = new Set(['moravoz_migrator', 'moravoz_global_admin']);
const FORBIDDEN_GLOBAL_ADMIN_ROLES = new Set(['moravoz_app', 'moravoz_migrator']);

export class EnvironmentValidationError extends Error {
  public readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `Falha na validação das variáveis de ambiente do backend: ${issues.join('; ')}`,
    );
    this.name = 'EnvironmentValidationError';
    this.issues = issues;
  }
}

function readRequiredString(
  env: NodeJS.ProcessEnv,
  key: string,
  issues: string[],
): string {
  const value = env[key]?.trim();
  if (!value) {
    issues.push(`${key} é obrigatória e não foi definida`);
    return '';
  }
  return value;
}

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
  issues: string[],
): number {
  const raw = env[key]?.trim();
  if (!raw) {
    return defaultValue;
  }
  if (!/^\d+$/.test(raw)) {
    issues.push(`${key} deve ser um número inteiro válido`);
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < min || parsed > max) {
    issues.push(`${key} deve estar entre ${min} e ${max}`);
    return defaultValue;
  }
  return parsed;
}

function parseCorsAllowedOrigins(
  raw: string | undefined,
  issues: string[],
): readonly string[] {
  if (!raw || !raw.trim()) {
    return [];
  }

  const origins = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const validated: string[] = [];
  for (const origin of origins) {
    if (origin === '*') {
      issues.push('CORS_ALLOWED_ORIGINS não permite wildcard "*"');
      continue;
    }
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push('CORS_ALLOWED_ORIGINS aceita apenas origens http ou https');
        continue;
      }
      validated.push(parsed.origin);
    } catch {
      issues.push('CORS_ALLOWED_ORIGINS contém uma URL de origem inválida');
    }
  }

  return validated;
}

/**
 * Valida a configuração JWT Ed25519 (pg_session_jwt).
 *
 * Regras fail-fast (sem expor valores sensíveis nas mensagens):
 * - `AUTH_JWT_PUBLIC_JWK`, quando presente, deve ser JSON compacto de uma JWK
 *   pública Ed25519 (`kty: 'OKP'`, `crv: 'Ed25519'`, `x` e `kid` presentes) e
 *   NUNCA pode conter o campo privado `d`.
 * - `AUTH_JWT_PRIVATE_KEY_PEM`, quando presente, deve ser uma chave privada
 *   Ed25519 PKCS#8 válida; se a JWK pública também estiver presente, a parte
 *   pública derivada da chave privada deve coincidir com o `x` da JWK
 *   (evita assinar com uma chave que o banco não consegue verificar).
 * - A chave privada é opcional: sem ela o backend verifica tokens, mas não
 *   assina (a emissão fica para o fluxo de login da Etapa 4.3).
 */
function parseAuthJwtConfig(env: NodeJS.ProcessEnv, issues: string[]): AuthJwtConfig {
  const issuer = (env['AUTH_JWT_ISSUER']?.trim() || 'moravoz').slice(0, 128);
  const audience = (env['AUTH_JWT_AUDIENCE']?.trim() || 'moravoz').slice(0, 128);
  const ttlSeconds = readPositiveInt(env, 'AUTH_JWT_TTL_SECONDS', 900, 60, 86400, issues);

  let publicJwk: Readonly<Record<string, unknown>> | null = null;
  let publicJwkCompact: string | null = null;

  const rawJwk = env['AUTH_JWT_PUBLIC_JWK']?.trim() || '';
  if (rawJwk) {
    const issuesBeforeJwk = issues.length;
    try {
      const parsed: unknown = JSON.parse(rawJwk);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        issues.push('AUTH_JWT_PUBLIC_JWK deve ser um objeto JSON (JWK pública Ed25519)');
      } else {
        const jwk = parsed as Record<string, unknown>;
        if ('d' in jwk) {
          issues.push(
            'AUTH_JWT_PUBLIC_JWK não pode conter o campo privado "d" (utilize apenas a JWK pública)',
          );
        }
        if (jwk['kty'] !== 'OKP' || jwk['crv'] !== 'Ed25519') {
          issues.push('AUTH_JWT_PUBLIC_JWK deve ser Ed25519 (kty "OKP", crv "Ed25519")');
        }
        if (typeof jwk['x'] !== 'string' || !jwk['x']) {
          issues.push('AUTH_JWT_PUBLIC_JWK deve conter o campo público "x"');
        }
        if (typeof jwk['kid'] !== 'string' || !jwk['kid']) {
          issues.push('AUTH_JWT_PUBLIC_JWK deve conter o campo "kid"');
        }
        if (issues.length === issuesBeforeJwk) {
          // Valida que a JWK é importável como chave pública Ed25519
          try {
            const publicKey = importEd25519PublicKeyFromJwk(jwk);
            if (publicKey.asymmetricKeyType !== 'ed25519') {
              issues.push('AUTH_JWT_PUBLIC_JWK não é uma chave pública Ed25519 válida');
            }
          } catch {
            issues.push('AUTH_JWT_PUBLIC_JWK não é uma JWK pública Ed25519 válida');
          }
          publicJwk = Object.freeze({ ...jwk });
          // Forma compacta (sem espaços): a mesma string vai para o startup
          // da conexão PostgreSQL (`-c pg_session_jwt.jwk=...`), que divide
          // o parâmetro por espaços.
          publicJwkCompact = JSON.stringify(jwk);
        }
      }
    } catch {
      issues.push('AUTH_JWT_PUBLIC_JWK não é um JSON válido');
    }
  }

  let privateKeyPem: string | null = null;
  const rawPrivateKey = env['AUTH_JWT_PRIVATE_KEY_PEM']?.trim() || '';
  if (rawPrivateKey) {
    // Em ficheiros .env a PEM costuma vir numa só linha com `\n` literais.
    const normalizedPem = rawPrivateKey.replace(/\\n/g, '\n');
    try {
      const privateKey = createPrivateKey({ key: normalizedPem, format: 'pem' });
      if (privateKey.asymmetricKeyType !== 'ed25519') {
        issues.push('AUTH_JWT_PRIVATE_KEY_PEM deve ser uma chave privada Ed25519 (PKCS#8)');
      } else {
        privateKeyPem = normalizedPem;
        if (publicJwk) {
          const derivedPublicJwk = createPublicKey(privateKey).export({
            format: 'jwk',
          }) as unknown as Record<string, unknown>;
          if (derivedPublicJwk.x !== publicJwk['x']) {
            issues.push(
              'AUTH_JWT_PRIVATE_KEY_PEM não corresponde a AUTH_JWT_PUBLIC_JWK (a parte pública derivada diverge do campo "x")',
            );
          }
        }
      }
    } catch {
      issues.push('AUTH_JWT_PRIVATE_KEY_PEM não é uma chave privada PEM válida');
    }
  }

  return Object.freeze({
    issuer,
    audience,
    ttlSeconds,
    publicJwk,
    publicJwkCompact,
    privateKeyPem,
    signingEnabled: privateKeyPem !== null,
    verificationEnabled: publicJwk !== null,
  });
}

/**
 * Valida a configuração TURN (Cloudflare Realtime) — opcional e fail-safe.
 *
 * - Sem `CLOUDFLARE_TURN_KEY_ID` nem `CLOUDFLARE_API_TOKEN`, o TURN
 *   fica desativado e os endpoints de credenciais devolvem só o STUN —
 *   o arranque nunca falha por falta de TURN.
 * - Com um dos dois, o outro é obrigatório (vêm em par): a chave
 *   (`uid`) sem o segredo, ou vice-versa, é erro de configuração.
 * - `CLOUDFLARE_API_TOKEN` aqui é o **segredo da TURN key** mostrado
 *   uma só vez na criação da chave (não é um API token geral da
 *   Cloudflare) — ver `docs/architecture/turn.md`. Nenhum valor
 *   sensível aparece nas mensagens de erro.
 */
function parseTurnConfig(
  env: NodeJS.ProcessEnv,
  issues: string[],
): TurnConfig {
  const keyId = env['CLOUDFLARE_TURN_KEY_ID']?.trim() || null;
  const keySecret = env['CLOUDFLARE_API_TOKEN']?.trim() || null;
  const credentialTtlSeconds = readPositiveInt(
    env,
    'TURN_CREDENTIAL_TTL_SECONDS',
    3600,
    60,
    86400,
    issues,
  );
  const requestTimeoutMs = readPositiveInt(
    env,
    'TURN_REQUEST_TIMEOUT_MS',
    5000,
    1000,
    30000,
    issues,
  );
  const apiBaseUrl =
    env['TURN_API_BASE_URL']?.trim() || 'https://rtc.live.cloudflare.com';

  if ((keyId === null) !== (keySecret === null)) {
    issues.push(
      'CLOUDFLARE_TURN_KEY_ID e CLOUDFLARE_API_TOKEN devem ser definidos em par',
    );
  }
  if (keyId && !/^[A-Za-z0-9_-]{8,128}$/.test(keyId)) {
    issues.push('CLOUDFLARE_TURN_KEY_ID tem um formato inválido');
  }
  let parsedApiBaseUrl: URL | null = null;
  try {
    parsedApiBaseUrl = new URL(apiBaseUrl);
  } catch {
    parsedApiBaseUrl = null;
  }
  if (!parsedApiBaseUrl || parsedApiBaseUrl.protocol !== 'https:') {
    issues.push('TURN_API_BASE_URL deve ser uma URL https válida');
  }

  return Object.freeze({
    keyId,
    keySecret,
    credentialTtlSeconds,
    requestTimeoutMs,
    apiBaseUrl,
    enabled: keyId !== null && keySecret !== null,
  });
}

/**
 * Valida a configuração Tuya Cloud do portão (opcional e fail-safe).
 *
 * - Sem `TUYA_ACCESS_ID` nem `TUYA_ACCESS_SECRET`, a integração fica
 *   desativada e `POST /gate/open` num dispositivo `tuya` responde
 *   `device_offline` — o arranque nunca falha por falta de Tuya e o
 *   caminho MQTT não é afetado.
 * - Com um dos dois, o outro é obrigatório (vêm em par).
 * - `TUYA_ENDPOINT` é a base regional da OpenAPI; Brasil = América =
 *   `https://openapi.tuyaus.com` (omissão). Tem de ser `https://` e
 *   um dos hosts oficiais da Tuya (`openapi.tuyaus.com`,
 *   `openapi.tuyaeu.com`, `openapi.tuyacn.com`, `openapi.tuyain.com`
 *   ou as variantes `-us-e`/`-weaz`/`-ueaz`).
 * - Nenhum valor sensível aparece nas mensagens de erro — ver
 *   `docs/architecture/gate-tuya.md`.
 */
function parseTuyaConfig(
  env: NodeJS.ProcessEnv,
  issues: string[],
): TuyaConfig {
  const accessId = env['TUYA_ACCESS_ID']?.trim() || null;
  const accessSecret = env['TUYA_ACCESS_SECRET']?.trim() || null;
  const endpoint =
    env['TUYA_ENDPOINT']?.trim() || 'https://openapi.tuyaus.com';
  const requestTimeoutMs = readPositiveInt(
    env,
    'TUYA_REQUEST_TIMEOUT_MS',
    5000,
    1000,
    30000,
    issues,
  );

  if ((accessId === null) !== (accessSecret === null)) {
    issues.push(
      'TUYA_ACCESS_ID e TUYA_ACCESS_SECRET devem ser definidos em par',
    );
  }
  if (accessId && !/^[A-Za-z0-9]{8,64}$/.test(accessId)) {
    issues.push('TUYA_ACCESS_ID tem um formato inválido');
  }
  let parsedEndpoint: URL | null = null;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    parsedEndpoint = null;
  }
  if (!parsedEndpoint || parsedEndpoint.protocol !== 'https:') {
    issues.push('TUYA_ENDPOINT deve ser uma URL https válida');
  } else if (
    !/^(openapi\.tuyaus\.com|openapi-us-e\.tuyaus\.com|openapi\.tuyaeu\.com|openapi-weaz\.tuyaeu\.com|openapi\.tuyacn\.com|openapi\.tuyain\.com)$/.test(
      parsedEndpoint.hostname,
    )
  ) {
    issues.push(
      'TUYA_ENDPOINT tem de ser um host oficial da OpenAPI da Tuya (ex.: https://openapi.tuyaus.com)',
    );
  }

  return Object.freeze({
    accessId,
    accessSecret,
    endpoint,
    requestTimeoutMs,
    enabled: accessId !== null && accessSecret !== null,
  });
}

/**
 * Valida a configuração MQTT do portão (opcional e fail-safe).
 *
 * - Sem `MQTT_BROKER_URL`, o publicador fica desativado e `POST
 *   /gate/open` responde `device_offline` como antes — o arranque
 *   nunca falha por falta de broker.
 * - Com broker, o URL tem de ser `mqtt://`, `mqtts://`, `ws://` ou
 *   `wss://` (sem credenciais embutidas: user/password vão nas vars
 *   próprias) e `MQTT_PASSWORD` exige `MQTT_USERNAME`.
 * - Produção usa EMQX Cloud Serverless (`mqtts://`, porta 8883, SNI);
 *   teste usa o broker público `mqtts://broker.emqx.io:8883` sem
 *   autenticação — ver `docs/architecture/gate-hardware.md`. Nenhum
 *   valor sensível aparece nas mensagens de erro.
 */
function parseMqttConfig(
  env: NodeJS.ProcessEnv,
  issues: string[],
): MqttConfig {
  const brokerUrl = env['MQTT_BROKER_URL']?.trim() || null;
  const username = env['MQTT_USERNAME']?.trim() || null;
  const password = env['MQTT_PASSWORD']?.trim() || null;
  const clientIdPrefix =
    env['MQTT_CLIENT_ID_PREFIX']?.trim() || 'moravoz-backend';
  const connectTimeoutMs = readPositiveInt(
    env,
    'MQTT_CONNECT_TIMEOUT_MS',
    5000,
    1000,
    30000,
    issues,
  );

  if (brokerUrl) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(brokerUrl);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      issues.push('MQTT_BROKER_URL deve ser uma URL válida');
    } else if (
      parsed.protocol !== 'mqtt:' &&
      parsed.protocol !== 'mqtts:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      issues.push(
        'MQTT_BROKER_URL deve usar mqtt://, mqtts://, ws:// ou wss://',
      );
    } else {
      if (parsed.username || parsed.password) {
        issues.push(
          'MQTT_BROKER_URL não pode conter credenciais (utilize MQTT_USERNAME e MQTT_PASSWORD)',
        );
      }
      if (parsed.protocol === 'mqtts:' || parsed.protocol === 'wss:') {
        // TLS com verificação de CA/hostname (mqtt.js: rejectUnauthorized
        // por omissão); nada a validar aqui além do esquema.
      }
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(clientIdPrefix)) {
      issues.push(
        'MQTT_CLIENT_ID_PREFIX deve ter 1 a 64 caracteres (letras, dígitos, ".", "_" ou "-")',
      );
    }
  }
  if (password && !username) {
    issues.push('MQTT_PASSWORD exige MQTT_USERNAME');
  }

  return Object.freeze({
    brokerUrl,
    username,
    password,
    clientIdPrefix,
    connectTimeoutMs,
    enabled: brokerUrl !== null,
  });
}

/**
 * Valida todas as variáveis de ambiente obrigatórias do backend.
 * Nunca inclui valores sensíveis (como DATABASE_PASSWORD ou GLOBAL_ADMIN_DATABASE_PASSWORD)
 * em mensagens de erro.
 */
export function validateBackendEnv(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const issues: string[] = [];

  const rawNodeEnv = (env['NODE_ENV']?.trim() || 'development') as NodeEnvironment;
  if (!VALID_NODE_ENVS.includes(rawNodeEnv)) {
    issues.push(`NODE_ENV deve ser um de: ${VALID_NODE_ENVS.join(', ')}`);
  }

  const port = readPositiveInt(env, 'PORT', 3001, 1, 65535, issues);

  const dbHost = readRequiredString(env, 'DATABASE_HOST', issues);
  const dbPort = readPositiveInt(env, 'DATABASE_PORT', 5432, 1, 65535, issues);
  const dbName = readRequiredString(env, 'DATABASE_NAME', issues);
  const dbUser = readRequiredString(env, 'DATABASE_USER', issues);
  const dbPassword = readRequiredString(env, 'DATABASE_PASSWORD', issues);

  if (dbUser) {
    const normalizedDbUser = dbUser.toLowerCase();
    if (FORBIDDEN_APP_RUNTIME_ROLES.has(normalizedDbUser)) {
      issues.push(
        'DATABASE_USER não pode usar role privilegiada ou administrativa (utilize moravoz_app)',
      );
    }
    if (rawNodeEnv === 'production' && normalizedDbUser === 'postgres') {
      issues.push(
        'DATABASE_USER não pode utilizar superusuário "postgres" em ambiente de produção',
      );
    }
  }

  const rawSslMode = (env['DATABASE_SSL_MODE']?.trim() || 'verify-full') as DatabaseSslMode;
  if (!VALID_SSL_MODES.includes(rawSslMode)) {
    issues.push(`DATABASE_SSL_MODE deve ser um de: ${VALID_SSL_MODES.join(', ')}`);
  } else if (
    rawNodeEnv === 'production' &&
    (rawSslMode === 'disable' || rawSslMode === 'prefer')
  ) {
    issues.push(
      'DATABASE_SSL_MODE não pode ser "disable" nem "prefer" em ambiente de produção (utilize verify-full ou verify-ca)',
    );
  }

  const poolMax = readPositiveInt(env, 'DATABASE_POOL_MAX', 10, 1, 100, issues);
  const idleTimeoutMs = readPositiveInt(
    env,
    'DATABASE_POOL_IDLE_TIMEOUT_MS',
    30000,
    1000,
    300000,
    issues,
  );
  const connectionTimeoutMs = readPositiveInt(
    env,
    'DATABASE_CONNECTION_TIMEOUT_MS',
    5000,
    500,
    60000,
    issues,
  );

  // Pool administrativo global dedicado (opcional; jamais compartilha credencial com DATABASE_USER)
  const globalAdminUser = env['GLOBAL_ADMIN_DATABASE_USER']?.trim() || '';
  const globalAdminPassword = env['GLOBAL_ADMIN_DATABASE_PASSWORD']?.trim() || '';
  const globalAdminPoolMax = readPositiveInt(
    env,
    'GLOBAL_ADMIN_DATABASE_POOL_MAX',
    2,
    1,
    20,
    issues,
  );

  let globalAdminDatabase: DatabaseConfig | null = null;
  if (globalAdminUser || globalAdminPassword) {
    if (!globalAdminUser || !globalAdminPassword) {
      issues.push(
        'GLOBAL_ADMIN_DATABASE_USER e GLOBAL_ADMIN_DATABASE_PASSWORD devem ser definidos em par',
      );
    } else {
      const normalizedGlobalUser = globalAdminUser.toLowerCase();
      if (dbUser && normalizedGlobalUser === dbUser.toLowerCase()) {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER não pode ser igual a DATABASE_USER; credenciais devem ser separadas',
        );
      }
      if (FORBIDDEN_GLOBAL_ADMIN_ROLES.has(normalizedGlobalUser)) {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER deve apontar para a role dedicada moravoz_global_admin',
        );
      }
      if (rawNodeEnv === 'production' && normalizedGlobalUser === 'postgres') {
        issues.push(
          'GLOBAL_ADMIN_DATABASE_USER não pode utilizar superusuário "postgres" em ambiente de produção',
        );
      }

      globalAdminDatabase = Object.freeze({
        host: dbHost,
        port: dbPort,
        database: dbName,
        user: globalAdminUser,
        password: globalAdminPassword,
        sslMode: rawSslMode,
        poolMax: globalAdminPoolMax,
        idleTimeoutMs,
        connectionTimeoutMs,
      });
    }
  }

  const allowedOrigins = parseCorsAllowedOrigins(env['CORS_ALLOWED_ORIGINS'], issues);

  const authJwt = parseAuthJwtConfig(env, issues);

  // Firebase Cloud Messaging (envio push das chamadas recebidas).
  // Opcional e fail-safe: sem service account configurada o backend
  // arranca na mesma e as chamadas continuam só por Socket.IO (ver
  // `FirebaseMessagingService`). O JSON nunca é validado aqui para o
  // arranque não falhar por uma credencial má — o serviço regista o
  // aviso quando tenta iniciar o Firebase Admin.
  const firebaseServiceAccountJson =
    env['FIREBASE_SERVICE_ACCOUNT_JSON']?.trim() || null;
  const firebaseServiceAccountPath =
    env['FIREBASE_SERVICE_ACCOUNT_PATH']?.trim() || null;

  const mqtt = parseMqttConfig(env, issues);

  const tuya = parseTuyaConfig(env, issues);

  const turn = parseTurnConfig(env, issues);

  if (issues.length > 0) {
    throw new EnvironmentValidationError(issues);
  }

  return Object.freeze({
    nodeEnv: rawNodeEnv,
    isProduction: rawNodeEnv === 'production',
    isDevelopment: rawNodeEnv === 'development',
    port,
    database: Object.freeze({
      host: dbHost,
      port: dbPort,
      database: dbName,
      user: dbUser,
      password: dbPassword,
      sslMode: rawSslMode,
      poolMax,
      idleTimeoutMs,
      connectionTimeoutMs,
    }),
    globalAdminDatabase,
    cors: Object.freeze({
      allowedOrigins: Object.freeze([...allowedOrigins]),
    }),
    authJwt,
    firebase: Object.freeze({
      serviceAccountJson: firebaseServiceAccountJson,
      serviceAccountPath: firebaseServiceAccountPath,
    }),
    mqtt,
    tuya,
    turn,
  });
}
