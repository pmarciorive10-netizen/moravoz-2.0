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

export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly isProduction: boolean;
  readonly isDevelopment: boolean;
  readonly port: number;
  readonly database: DatabaseConfig;
  readonly globalAdminDatabase: DatabaseConfig | null;
  readonly cors: CorsConfig;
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
}
