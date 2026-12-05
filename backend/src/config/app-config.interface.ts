export type NodeEnvironment = 'development' | 'test' | 'production';

/**
 * Níveis de verificação TLS/SSL suportados na conexão PostgreSQL:
 * - `disable`     : TCP sem criptografia (proibido em production).
 * - `prefer`      : tenta TLS e faz fallback para TCP sem TLS apenas se o servidor não suportar SSL (proibido em production).
 * - `require`     : exige TLS criptografado SEM validação de CA ou hostname (não equivale a verify-ca / verify-full).
 * - `verify-ca`   : exige TLS e valida cadeia de certificado contra CA confiável (sem validar hostname).
 * - `verify-full` : exige TLS, valida cadeia de certificado contra CA confiável E valida hostname (recomendado em production).
 */
export type DatabaseSslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly sslMode: DatabaseSslMode;
  readonly poolMax: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
}

export interface CorsConfig {
  readonly allowedOrigins: readonly string[];
}

/**
 * Autenticação JWT Ed25519 (pg_session_jwt) — Etapa 4.3 (parcial).
 *
 * - `publicJwk` é a JWK **pública** (kty OKP / crv Ed25519, com `x` e `kid`,
 *   SEM o campo privado `d`). É a mesma JWK entregue ao PostgreSQL no startup
 *   de cada conexão (`options: '-c pg_session_jwt.jwk=...'`) para que o banco
 *   verifique a assinatura do token.
 * - `privateKeyPem` é a chave privada Ed25519 (PKCS#8 PEM) usada APENAS pelo
 *   servidor para assinar tokens, após verificação de credencial no fluxo de
 *   login futuro. Nunca sai do servidor, nunca vai para log nem para o banco.
 * - Sem JWK pública configurada, a verificação de tokens fica indisponível
 *   (fail-closed): o guard rejeita tudo e `withAuthenticatedTenantTransaction`
 *   recusa abrir transação autenticada.
 */
export interface AuthJwtConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly ttlSeconds: number;
  readonly publicJwk: Readonly<Record<string, unknown>> | null;
  readonly publicJwkCompact: string | null;
  readonly privateKeyPem: string | null;
  readonly signingEnabled: boolean;
  readonly verificationEnabled: boolean;
}

export interface FirebaseConfig {
  /**
   * JSON inline da service account do Firebase (chave privada de
   * servidor), ou `null` quando não configurada. Nunca é registada
   * em logs nem devolvida em respostas — ver
   * `FirebaseMessagingService` (o envio FCM é fail-safe: sem ela,
   * as chamadas continuam só por Socket.IO).
   */
  readonly serviceAccountJson: string | null;
  /** Caminho no disco para o JSON da service account (alternativa). */
  readonly serviceAccountPath: string | null;
}

/**
 * Credenciais TURN efémeras (Cloudflare Realtime TURN) — Etapa TURN.
 *
 * - `keyId` é o `uid` da TURN key criada no dashboard Cloudflare
 *   (Realtime > TURN Server) ou via API; `keySecret` é o `secret`
 *   mostrado UMA só vez na criação (nunca vai para logs nem respostas).
 * - Sem os dois, o TURN fica desativado (fail-safe) e os endpoints de
 *   credenciais devolvem só o STUN — as chamadas continuam como antes.
 * - As credenciais efémeras são geradas pela API da Cloudflare
 *   (`POST /v1/turn/keys/{keyId}/credentials/generate-ice-servers`)
 *   com o TTL pedido aqui; nunca são guardadas.
 */
export interface TurnConfig {
  /** TURN key ID da Cloudflare (`uid`) ou `null` quando não configurado. */
  readonly keyId: string | null;
  /** Segredo da TURN key ou `null` quando não configurado. */
  readonly keySecret: string | null;
  /** TTL (s) pedido à Cloudflare para as credenciais efémeras. */
  readonly credentialTtlSeconds: number;
  /** Timeout (ms) da chamada à API da Cloudflare. */
  readonly requestTimeoutMs: number;
  /** Base URL da API de TURN da Cloudflare (para testes). */
  readonly apiBaseUrl: string;
  /** Atalho: há TURN configurado. */
  readonly enabled: boolean;
}

export interface MqttConfig {
  /**
   * URL do broker MQTT (`mqtt://`, `mqtts://`, `ws://` ou `wss://`),
   * ou `null` quando não configurado — nesse caso o publicador de
   * comandos do portão fica desativado (fail-safe) e `POST /gate/open`
   * responde honestamente `device_offline`, como antes. Nunca inclui
   * credenciais no URL: user/password vão em `username`/`password`.
   */
  readonly brokerUrl: string | null;
  /** Utilizador MQTT (opcional; sem broker, ignorado). */
  readonly username: string | null;
  /** Password MQTT (opcional; nunca vai para logs nem respostas). */
  readonly password: string | null;
  /**
   * Prefixo do client id do backend (`<prefix>-<8 hex aleatórios>`,
   * único por processo). Produção: `moravoz-prod-`; teste:
   * `moravoz-test-`.
   */
  readonly clientIdPrefix: string;
  /**
   * Timeout (ms) para ligar ao broker e para a confirmação de cada
   * publicação (PUBACK, QoS 1). Esgotado, o pedido responde
   * `device_offline` com `result_code: 'mqtt_publish_failed'`.
   */
  readonly connectTimeoutMs: number;
  /** Atalho: há broker configurado. */
  readonly enabled: boolean;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly isProduction: boolean;
  readonly isDevelopment: boolean;
  readonly port: number;
  readonly database: DatabaseConfig;
  readonly globalAdminDatabase: DatabaseConfig | null;
  readonly cors: CorsConfig;
  readonly authJwt: AuthJwtConfig;
  readonly firebase: FirebaseConfig;
  readonly mqtt: MqttConfig;
  readonly turn: TurnConfig;
}

export interface SafeAppConfigSummary {
  readonly nodeEnv: NodeEnvironment;
  readonly port: number;
  readonly database: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly user: string;
    readonly sslMode: DatabaseSslMode;
    readonly poolMax: number;
  };
  readonly globalAdminDatabaseConfigured: boolean;
  readonly corsAllowedOriginsCount: number;
  readonly authJwt: {
    readonly issuer: string;
    readonly audience: string;
    readonly ttlSeconds: number;
    readonly publicJwkConfigured: boolean;
    readonly signingEnabled: boolean;
    readonly verificationEnabled: boolean;
  };
  readonly firebaseConfigured: boolean;
  /** Há broker MQTT configurado (sem revelar URL nem credenciais). */
  readonly mqttConfigured: boolean;
  /** Há TURN configurado (sem revelar chave nem segredo). */
  readonly turnConfigured: boolean;
}
