import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { DatabaseAccessService } from '../database/database-access.service';

/**
 * Retenção dos registros: 2 anos de calendário (decisão do Marcio,
 * 14/12/2026 — «Apagar registros após 2 anos»). Não são 730 dias:
 * o prazo é `now() - interval '2 years'` no PostgreSQL, que
 * respeita anos bissextos, e é o mesmo prazo imposto pelos
 * triggers/políticas da migration 0025. Mudar o prazo exige nova
 * migration a acompanhar esta constante.
 *
 * Âmbito (migration 0025): logs do portão, pedidos de visita,
 * auditoria de gestão e chamadas (as notificações da chamada
 * morrem com ela, por FK CASCADE; a foto do visitante já foi
 * apagada aos 25 dias). Contas, vínculos e imóveis nunca são
 * apagados por este job.
 */
export const RECORD_RETENTION_YEARS = 2;

/** Registros apagados por lote, por tabela. */
export const RECORD_RETENTION_BATCH_SIZE = 500;

/** Teto de lotes por tabela e por ciclo. */
const MAX_BATCHES_PER_TABLE = 20;

/** Primeira passagem depois do arranque (não competir com o boot
 * nem com o job da foto, que corre aos 2 minutos). */
const INITIAL_DELAY_MS = 5 * 60 * 1000;

/** Passagens seguintes: uma vez por dia. */
const INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * SQL de um lote por tabela, na ordem obrigatória: os logs do
 * portão referenciam a chamada (ON DELETE RESTRICT), por isso são
 * apagados antes dela. Uma chamada vencida ainda referenciada por
 * um log não vencido (abertura minutos depois do início, na
 * fronteira dos 2 anos) é excluída e fica para o ciclo seguinte —
 * nunca faz o lote falhar.
 *
 * Idempotente e seguro com várias instâncias: só apaga linhas
 * vencidas, e o banco (migration 0025) recusa apagar qualquer
 * linha dentro do prazo, mesmo se este SQL mudar.
 */
export const RECORD_RETENTION_STEPS: ReadonlyArray<{
  table: string;
  sql: string;
}> = [
  {
    table: 'gate_access_logs',
    sql: `
      DELETE FROM moravoz_core.gate_access_logs
       WHERE id IN (
         SELECT id
           FROM moravoz_core.gate_access_logs
          WHERE executed_at < now() - ($1 || ' years')::interval
          ORDER BY executed_at
          LIMIT $2
       )`,
  },
  {
    table: 'guest_visit_requests',
    sql: `
      DELETE FROM moravoz_core.guest_visit_requests
       WHERE id IN (
         SELECT id
           FROM moravoz_core.guest_visit_requests
          WHERE created_at < now() - ($1 || ' years')::interval
          ORDER BY created_at
          LIMIT $2
       )`,
  },
  {
    table: 'admin_audit_log',
    sql: `
      DELETE FROM moravoz_core.admin_audit_log
       WHERE id IN (
         SELECT id
           FROM moravoz_core.admin_audit_log
          WHERE created_at < now() - ($1 || ' years')::interval
          ORDER BY created_at
          LIMIT $2
       )`,
  },
  {
    table: 'call_sessions',
    sql: `
      DELETE FROM moravoz_core.call_sessions
       WHERE id IN (
         SELECT cs.id
           FROM moravoz_core.call_sessions cs
          WHERE cs.created_at < now() - ($1 || ' years')::interval
            AND NOT EXISTS (
              SELECT 1
                FROM moravoz_core.gate_access_logs g
               WHERE g.tenant_id = cs.tenant_id
                 AND g.call_session_id = cs.id
            )
          ORDER BY cs.created_at
          LIMIT $2
       )`,
  },
];

/**
 * Job diário de retenção dos registros (2 anos).
 *
 * Corre no processo do backend (não há scheduler no projeto):
 * primeira passagem 5 minutos depois do arranque e depois uma vez
 * por dia, sem bloquear o arranque nem os caminhos de chamada.
 * Usa a operação de sistema (pool global dedicado, sem contexto de
 * tenant) porque a retenção é transversal a todos os imóveis; as
 * consultas são fixas e parametrizadas só pelo prazo e pelo lote,
 * e a migration 0025 garante no banco que nada dentro do prazo
 * pode ser apagado nem por um tenant.
 *
 * Falhas são registadas e tentadas de novo no ciclo seguinte —
 * nunca derrubam o servidor. Só contagens são registadas (sem PII).
 */
@Injectable()
export class RecordRetentionService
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

  /**
   * Uma passagem de retenção; devolve quantos registros foram
   * apagados por tabela (só tabelas com apagamentos).
   */
  async runOnce(): Promise<Record<string, number>> {
    if (this.running) return {};
    this.running = true;
    const deleted: Record<string, number> = {};
    try {
      for (const step of RECORD_RETENTION_STEPS) {
        let tableDeleted = 0;
        for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
          const count = await this.database.withCallSystemOperation(
            async (executor) => {
              const result = await executor.query(step.sql, [
                String(RECORD_RETENTION_YEARS),
                RECORD_RETENTION_BATCH_SIZE,
              ]);
              return result.rowCount ?? 0;
            },
          );
          tableDeleted += count;
          if (count < RECORD_RETENTION_BATCH_SIZE) break;
        }
        if (tableDeleted > 0) deleted[step.table] = tableDeleted;
      }
      const total = Object.values(deleted).reduce((a, b) => a + b, 0);
      if (total > 0) {
        this.logger.info(
          'RecordRetentionService',
          `Retenção de registros (${RECORD_RETENTION_YEARS} anos): ${total} registro(s) apagado(s) — ${Object.entries(
            deleted,
          )
            .map(([table, count]) => `${table}=${count}`)
            .join(', ')}.`,
        );
      }
      return deleted;
    } catch (error) {
      this.logger.warn(
        'RecordRetentionService',
        `Retenção de registros falhou neste ciclo (nova tentativa no próximo): ${
          error instanceof Error ? error.message : 'erro desconhecido'
        }`,
      );
      return deleted;
    } finally {
      this.running = false;
    }
  }
}
