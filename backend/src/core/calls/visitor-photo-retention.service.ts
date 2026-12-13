import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { DatabaseAccessService } from '../database/database-access.service';

/**
 * Retenção da foto do visitante: 25 dias (decisão do Marcio,
 * 12/12/2026). Depois do prazo a foto é apagada automaticamente e
 * o registo da chamada permanece. Mudar o prazo exige acompanhar
 * a exceção do trigger na migration 0024 — o banco impõe o mesmo
 * prazo e recusa apagar foto dentro dele.
 */
export const VISITOR_PHOTO_RETENTION_DAYS = 25;

/** Fotos apagadas por lote (o job repete até esvaziar, com teto). */
export const VISITOR_PHOTO_RETENTION_BATCH_SIZE = 500;

/** Teto de lotes por ciclo, para um ciclo nunca monopolizar o banco. */
const MAX_BATCHES_PER_RUN = 20;

/** Primeira passagem depois do arranque (não competir com o boot). */
const INITIAL_DELAY_MS = 2 * 60 * 1000;

/** Passagens seguintes: de hora em hora. */
const INTERVAL_MS = 60 * 60 * 1000;

/**
 * SQL de um lote de retenção. Idempotente e seguro com várias
 * instâncias: só anula foto+instante de captura de chamadas cuja
 * foto já passou do prazo (o trigger da migration 0024 impõe o
 * mesmo prazo e recusa qualquer outra alteração). Devolve quantas
 * fotos foram apagadas.
 */
export const VISITOR_PHOTO_RETENTION_SQL = `
  UPDATE moravoz_core.call_sessions
     SET visitor_photo_data_url = NULL,
         visitor_photo_captured_at = NULL
   WHERE id IN (
     SELECT id
       FROM moravoz_core.call_sessions
      WHERE visitor_photo_data_url IS NOT NULL
        AND visitor_photo_captured_at < now() - ($1 || ' days')::interval
      ORDER BY visitor_photo_captured_at
      LIMIT $2
   )`;

/**
 * Job de retenção da foto do visitante (25 dias).
 *
 * Corre no processo do backend (não há scheduler no projeto):
 * primeira passagem 2 minutos depois do arranque e depois de hora
 * em hora, sem bloquear o arranque nem os caminhos de chamada.
 * Usa a operação de sistema das chamadas (pool global dedicado,
 * sem contexto de tenant) porque a retenção é transversal a todos
 * os imóveis; a consulta é fixa e parametrizada só pelo prazo e
 * pelo tamanho do lote, e o trigger do banco garante que nada
 * além da foto vencida pode mudar.
 *
 * Falhas são registadas e tentadas de novo no ciclo seguinte —
 * nunca derrubam o servidor. Só a contagem é registada (sem PII).
 */
@Injectable()
export class VisitorPhotoRetentionService
  implements OnModuleInit, OnModuleDestroy
{
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly database: DatabaseAccessService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  onModuleInit(): void {
    this.initialTimer = setTimeout(() => {
      void this.runOnce();
      this.intervalTimer = setInterval(() => {
        void this.runOnce();
      }, INTERVAL_MS);
      this.intervalTimer.unref();
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.initialTimer = null;
    this.intervalTimer = null;
  }

  /** Uma passagem de retenção; devolve quantas fotos foram apagadas. */
  async runOnce(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let deleted = 0;
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
        const count = await this.database.withCallSystemOperation(
          async (executor) => {
            const result = await executor.query(
              VISITOR_PHOTO_RETENTION_SQL,
              [
                String(VISITOR_PHOTO_RETENTION_DAYS),
                VISITOR_PHOTO_RETENTION_BATCH_SIZE,
              ],
            );
            return result.rowCount ?? 0;
          },
        );
        deleted += count;
        if (count < VISITOR_PHOTO_RETENTION_BATCH_SIZE) break;
      }
      if (deleted > 0) {
        this.logger.info(
          'VisitorPhotoRetentionService',
          `Retenção da foto do visitante: ${deleted} foto(s) com mais de ${VISITOR_PHOTO_RETENTION_DAYS} dias apagada(s); registros das chamadas mantidos.`,
        );
      }
      return deleted;
    } catch (error) {
      this.logger.warn(
        'VisitorPhotoRetentionService',
        `Retenção da foto do visitante falhou neste ciclo (nova tentativa no próximo): ${
          error instanceof Error ? error.message : 'erro desconhecido'
        }`,
      );
      return 0;
    } finally {
      this.running = false;
    }
  }
}
