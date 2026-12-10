import type { INestApplication } from '@nestjs/common';
import { NestApplication, NestFactory } from '@nestjs/core';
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
  const app = await NestFactory.create<NestApplication>(AppModule, {
    logger: options.silentNestLogger ? false : ['error', 'warn', 'log'],
  });

  // Limite do corpo JSON: 1 MB. As imagens do imóvel (logótipo / foto
  // da entrada) chegam como data URL até ~300 KB (migration 0019 /
  // IMAGE_URL_MAX_LENGTH); o parser padrão (100 KB) rejeitava o corpo
  // antes do validador e devolvia 500. Com 1 MB o corpo chega ao
  // validador, que devolve 400 legível quando passa do limite. O
  // `useBodyParser` regista os parsers com os nomes que o adaptador
  // reconhece (`jsonParser` / `urlencodedParser`), por isso os
  // padrões não são registados outra vez no `init()`.
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: true });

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
