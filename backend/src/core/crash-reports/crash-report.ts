import { BadRequestException } from '@nestjs/common';

/**
 * Regras do relatório de crash do app móvel (fluxo crash-reports).
 *
 * O app guarda o erro num ficheiro interno quando crasha e envia-o
 * para `POST /mobile/crash-reports` no arranque seguinte — ver
 * `apps/mobile/src/services/crash-report.ts`. O endpoint é público e
 * anónimo (o app pode estar sem sessão válida depois do crash), por
 * isso a validação aqui é a única barreira contra lixo: tipos
 * estritos, tamanhos curtos e nada de dados pessoais.
 *
 * Limites (iguais aos CHECKs da migration 0005):
 * - `stack_trace`: 1 a 20480 caracteres;
 * - `context`: objeto JSON simples até 2048 caracteres serializado;
 * - restantes textos: 1 a 50/20/100 caracteres conforme o campo.
 */

/** Origem do erro: 'java' (Android) ou 'js' (erro JS não tratado). */
export type CrashReportType = 'java' | 'js';

/** Relatório de crash já validado e normalizado. */
export interface CrashReportInput {
  readonly appVersion: string;
  readonly platform: string;
  readonly osVersion: string;
  readonly deviceModel: string;
  readonly reportType: CrashReportType;
  readonly stackTrace: string;
  readonly context: Record<string, unknown>;
}

/** Tamanho máximo do stack trace (20 KB, igual ao CHECK da migration). */
export const MAX_STACK_TRACE_CHARS = 20480;
/** Tamanho máximo do contexto JSON serializado (2 KB). */
export const MAX_CONTEXT_JSON_CHARS = 2048;

const MAX_APP_VERSION_CHARS = 50;
const MAX_PLATFORM_CHARS = 20;
const MAX_OS_VERSION_CHARS = 50;
const MAX_DEVICE_MODEL_CHARS = 100;

function requiredText(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== 'string') {
    throw new BadRequestException(`Relatório de crash inválido: "${field}".`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxChars) {
    throw new BadRequestException(`Relatório de crash inválido: "${field}".`);
  }
  return trimmed;
}

/**
 * Valida e normaliza o corpo de `POST /mobile/crash-reports`.
 * Lança `BadRequestException` com mensagem genérica em qualquer campo
 * em falta, com tipo errado ou acima do limite — sem revelar qual a
 * regra exata que falhou além do nome do campo.
 */
export function validateCrashReport(body: unknown): CrashReportInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Relatório de crash inválido.');
  }
  const raw = body as Record<string, unknown>;

  const reportType = raw['reportType'];
  if (reportType !== 'java' && reportType !== 'js') {
    throw new BadRequestException('Relatório de crash inválido: "reportType".');
  }

  const stackTrace = requiredText(
    raw['stackTrace'],
    'stackTrace',
    MAX_STACK_TRACE_CHARS,
  );

  const context = raw['context'] === undefined ? {} : raw['context'];
  if (typeof context !== 'object' || context === null || Array.isArray(context)) {
    throw new BadRequestException('Relatório de crash inválido: "context".');
  }
  let contextJson: string;
  try {
    contextJson = JSON.stringify(context) ?? '';
  } catch {
    throw new BadRequestException('Relatório de crash inválido: "context".');
  }
  if (contextJson.length > MAX_CONTEXT_JSON_CHARS) {
    throw new BadRequestException('Relatório de crash inválido: "context".');
  }

  return {
    appVersion: requiredText(raw['appVersion'], 'appVersion', MAX_APP_VERSION_CHARS),
    platform: requiredText(raw['platform'], 'platform', MAX_PLATFORM_CHARS),
    osVersion: requiredText(raw['osVersion'], 'osVersion', MAX_OS_VERSION_CHARS),
    deviceModel: requiredText(raw['deviceModel'], 'deviceModel', MAX_DEVICE_MODEL_CHARS),
    reportType,
    stackTrace,
    context: context as Record<string, unknown>,
  };
}
