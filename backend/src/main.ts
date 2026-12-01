import 'reflect-metadata';
import { createBackendApp } from './app.bootstrap';
import { AppConfigService } from './config/config.service';
import { SanitizedLoggerService } from './shared/logging/sanitized-logger.service';

async function bootstrap(): Promise<void> {
  const app = await createBackendApp();
  const configService = app.get(AppConfigService);
  const logger = app.get(SanitizedLoggerService);

  await app.listen(configService.port);

  logger.info('Main', 'API MoraVoz 2.0 em execução', {
    port: configService.port,
    nodeEnv: configService.nodeEnv,
  });
}

bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message : 'Erro desconhecido ao iniciar o backend.';
  // Evita exibir stack traces ou segredos diretamente na saída padrão em falhas de boot
  console.error(`[MoraVozBackend] Falha crítica na inicialização: ${message}`);
  process.exit(1);
});
