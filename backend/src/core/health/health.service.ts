import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { DatabaseAccessService } from '../database/database-access.service';
import type { DatabaseHealthStatus } from '../database/database.types';

export interface HealthCheckResponse {
  readonly status: 'ok' | 'degraded';
  readonly service: 'moravoz-2.0-backend';
  readonly environment: string;
  readonly timestamp: string;
  readonly checks: {
    readonly api: 'up';
    readonly database: DatabaseHealthStatus;
  };
}

@Injectable()
export class HealthService {
  constructor(
    private readonly configService: AppConfigService,
    private readonly databaseAccessService: DatabaseAccessService,
  ) {}

  async getHealth(): Promise<HealthCheckResponse> {
    const database = await this.databaseAccessService.checkHealth();
    return {
      status: database.status === 'up' ? 'ok' : 'degraded',
      service: 'moravoz-2.0-backend',
      environment: this.configService.nodeEnv,
      timestamp: new Date().toISOString(),
      checks: {
        api: 'up',
        database,
      },
    };
  }
}
