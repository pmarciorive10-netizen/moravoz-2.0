import { Global, Module } from '@nestjs/common';
import { SanitizedLoggerService } from './logging/sanitized-logger.service';

@Global()
@Module({
  providers: [SanitizedLoggerService],
  exports: [SanitizedLoggerService],
})
export class SharedModule {}
