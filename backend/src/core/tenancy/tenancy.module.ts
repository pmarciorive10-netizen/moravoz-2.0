import { Global, Module } from '@nestjs/common';
import { TENANT_CONTEXT_PROVIDER_TOKEN } from './tenancy.constants';
import { RequestContextMiddleware } from './request-context.middleware';
import { TenantContextService } from './tenant-context.service';

@Global()
@Module({
  providers: [
    TenantContextService,
    RequestContextMiddleware,
    {
      provide: TENANT_CONTEXT_PROVIDER_TOKEN,
      useExisting: TenantContextService,
    },
  ],
  exports: [
    TenantContextService,
    RequestContextMiddleware,
    TENANT_CONTEXT_PROVIDER_TOKEN,
  ],
})
export class TenancyModule {}
