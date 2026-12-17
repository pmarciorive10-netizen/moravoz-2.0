import {
  MiddlewareConsumer,
  Module,
  type NestModule,
  RequestMethod,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { GlobalHttpExceptionFilter } from '../shared/filters/global-http-exception.filter';
import { SharedModule } from '../shared/shared.module';
import { AdminModule } from './admin/admin.module';
import { AccessCodeModule } from './access-codes/access-code.module';
import { AuthModule } from './auth/auth.module';
import { CallModule } from './calls/call.module';
import { CrashReportModule } from './crash-reports/crash-report.module';
import { DatabaseModule } from './database/database.module';
import { FacialModule } from './facial/facial.module';
import { GateModule } from './gate/gate.module';
import { GuestLinkModule } from './guest-links/guest-link.module';
import { GuestModule } from './guest/guest.module';
import { InvitationsModule } from './invitations/invitations.module';
import { NotificationsModule } from './notifications/notifications.module';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { PushModule } from './push/push.module';
import { RequestContextMiddleware } from './tenancy/request-context.middleware';
import { TenancyModule } from './tenancy/tenancy.module';
import { TenantPanelModule } from './tenant-panel/tenant-panel.module';
import { TurnModule } from './turn/turn.module';

@Module({
  imports: [
    TenancyModule,
    SharedModule,
    DatabaseModule,
    AuthModule,
    AdminModule,
    AccessCodeModule,
    GuestModule,
    CallModule,
    GateModule,
    GuestLinkModule,
    InvitationsModule,
    NotificationsModule,
    CrashReportModule,
    PushModule,
    TenantPanelModule,
    TurnModule,
    FacialModule,
  ],
  controllers: [HealthController],
  providers: [
    HealthService,
    {
      provide: APP_FILTER,
      useClass: GlobalHttpExceptionFilter,
    },
  ],
  exports: [
    TenancyModule,
    SharedModule,
    DatabaseModule,
    AuthModule,
    AdminModule,
    AccessCodeModule,
    GuestModule,
    CallModule,
    GateModule,
    GuestLinkModule,
    InvitationsModule,
    NotificationsModule,
    CrashReportModule,
    PushModule,
    TenantPanelModule,
    TurnModule,
    FacialModule,
    HealthService,
  ],
})
export class CoreModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(RequestContextMiddleware)
      .forRoutes({ path: '*path', method: RequestMethod.ALL });
  }
}
