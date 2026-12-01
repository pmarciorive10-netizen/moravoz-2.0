import { Global, Module } from '@nestjs/common';
import { APP_CONFIG_TOKEN, AppConfigService } from './config.service';
import { validateBackendEnv } from './env.validation';

@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG_TOKEN,
      useFactory: () => validateBackendEnv(process.env),
    },
    AppConfigService,
  ],
  exports: [APP_CONFIG_TOKEN, AppConfigService],
})
export class AppConfigModule {}
