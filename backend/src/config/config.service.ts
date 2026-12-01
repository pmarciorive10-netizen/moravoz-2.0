import { Inject, Injectable } from '@nestjs/common';
import type {
  AppConfig,
  CorsConfig,
  DatabaseConfig,
  NodeEnvironment,
  SafeAppConfigSummary,
} from './app-config.interface';

export const APP_CONFIG_TOKEN = Symbol('MORAVOZ_APP_CONFIG');

@Injectable()
export class AppConfigService {
  constructor(
    @Inject(APP_CONFIG_TOKEN)
    private readonly config: AppConfig,
  ) {}

  get nodeEnv(): NodeEnvironment {
    return this.config.nodeEnv;
  }

  get isProduction(): boolean {
    return this.config.isProduction;
  }

  get isDevelopment(): boolean {
    return this.config.isDevelopment;
  }

  get port(): number {
    return this.config.port;
  }

  get database(): DatabaseConfig {
    return this.config.database;
  }

  get globalAdminDatabase(): DatabaseConfig | null {
    return this.config.globalAdminDatabase;
  }

  get cors(): CorsConfig {
    return this.config.cors;
  }

  /**
   * Resumo técnico seguro para logs de inicialização, omitindo credenciais.
   */
  getSafeSummary(): SafeAppConfigSummary {
    return {
      nodeEnv: this.config.nodeEnv,
      port: this.config.port,
      database: {
        host: this.config.database.host,
        port: this.config.database.port,
        database: this.config.database.database,
        user: this.config.database.user,
        sslMode: this.config.database.sslMode,
        poolMax: this.config.database.poolMax,
      },
      globalAdminDatabaseConfigured: this.config.globalAdminDatabase !== null,
      corsAllowedOriginsCount: this.config.cors.allowedOrigins.length,
    };
  }
}
