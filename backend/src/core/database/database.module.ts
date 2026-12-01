import { Global, Module } from '@nestjs/common';
import {
  DATABASE_POOL_CONNECTOR_TOKEN,
  DatabaseAccessService,
  GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN,
} from './database-access.service';
import {
  GlobalAdminPostgresPoolService,
  PostgresPoolService,
} from './postgres-pool.service';

@Global()
@Module({
  providers: [
    PostgresPoolService,
    GlobalAdminPostgresPoolService,
    {
      provide: DATABASE_POOL_CONNECTOR_TOKEN,
      useExisting: PostgresPoolService,
    },
    {
      provide: GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN,
      useExisting: GlobalAdminPostgresPoolService,
    },
    DatabaseAccessService,
  ],
  exports: [
    PostgresPoolService,
    GlobalAdminPostgresPoolService,
    DATABASE_POOL_CONNECTOR_TOKEN,
    GLOBAL_ADMIN_POOL_CONNECTOR_TOKEN,
    DatabaseAccessService,
  ],
})
export class DatabaseModule {}
