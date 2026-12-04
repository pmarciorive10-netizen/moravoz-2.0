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
}
