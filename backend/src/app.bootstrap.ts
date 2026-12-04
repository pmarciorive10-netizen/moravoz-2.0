import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppConfigService } from './config/config.service';
import { MoravozSocketIoAdapter } from './core/calls/calls-ws.adapter';
import type { HttpAdapterInstanceLike } from './shared/http/http-types';
import { SanitizedLoggerService } from './shared/logging/sanitized-logger.service';

export interface CreateBackendAppOptions {
  readonly silentNestLogger?: boolean;
}

/**
 * Inicializa a instância NestJS do backend com:
 * - Validação obrigatória das variáveis de ambiente via AppConfigModule;
 * - Remoção do cabeçalho `x-powered-by`;
 * - Política CORS preparada por lista explícita de origens autorizadas;
 * - Shutdown hooks para encerramento seguro do pool PostgreSQL.
 */
export async function createBackendApp(
  options: CreateBackendAppOptions = {},
): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: options.silentNestLogger ? false : ['error', 'warn', 'log'],
  });

  const configService = app.get(AppConfigService);
  const logger = app.get(SanitizedLoggerService);

  const httpInstance = app
    .getHttpAdapter()
    .getInstance() as HttpAdapterInstanceLike;
  httpInstance.disable?.('x-powered-by');

  // A sinalização WebRTC (`/calls`) corre no mesmo servidor HTTP, com
  // o mesmo CORS explícito do HTTP (o adaptador impõe as origens).
  app.useWebSocketAdapter(
    new MoravozSocketIoAdapter(app, configService.cors.allowedOrigins),
  );

  const allowedOrigins = new Set(configService.cors.allowedOrigins);
  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      // Requisições sem cabeçalho Origin (ex.: health checks internos/servidor) são permitidas
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-correlation-id'],
  });

  app.enableShutdownHooks();

  logger.info('Bootstrap', 'Backend MoraVoz 2.0 configurado', {
    config: configService.getSafeSummary(),
  });

  return app;
}
