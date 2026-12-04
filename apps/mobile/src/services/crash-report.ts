// ===========================================================================
// MoraVoz 2.0 — Relatório de crash do app (apps/mobile)
// ===========================================================================
// Quando o app crasha (exceção não tratada), o processo morre antes de
// conseguir enviar seja o que for. O handler nativo
// (`CrashReportHandler`, Kotlin) guarda o erro num ficheiro interno;
// no arranque seguinte este serviço lê esse ficheiro e envia-o para
// `POST /mobile/crash-reports` no nosso próprio backend — sem nenhuma
// conta externa (nada de Sentry ou Crashlytics).
//
// - `flushPendingCrashReport()`: envia o relatório guardado, se houver,
//   e apaga o ficheiro só depois de aceite (202). Sem 202, o ficheiro
//   fica para tentar no arranque seguinte. Só se guarda 1 relatório.
// - `installJsErrorHandler()`: guarda erros JS não tratados
//   (`ErrorUtils.setGlobalHandler`) no mesmo ficheiro (report_type
//   'js'), encadeando para o handler anterior.
//
// As funções nunca lançam: o relatório nunca pode derrubar o arranque.
// ===========================================================================

import { NativeModules } from 'react-native';
import { API_BASE_URL } from './api';

interface CrashReportNativeModule {
  getPendingReport(): Promise<string | null>;
  clearPendingReport(): Promise<boolean>;
  saveReport(partialJson: string): Promise<boolean>;
}

const { CrashReport } = NativeModules as {
  CrashReport?: CrashReportNativeModule;
};

/** Contexto do momento do crash (ecrã atual, em chamada sim/não). */
export interface CrashContext {
  readonly screen?: string;
  readonly inCall?: boolean;
}

type GlobalErrorHandler = (error: Error, isFatal?: boolean) => void;

interface ErrorUtilsLike {
  getGlobalHandler(): GlobalErrorHandler | undefined;
  setGlobalHandler(handler: GlobalErrorHandler): void;
}

let currentContext: CrashContext = {};
let jsHandlerInstalled = false;

/** Atualiza o contexto enviado com o próximo relatório. */
export function setCrashContext(context: CrashContext): void {
  currentContext = { ...context };
}

/**
 * Envia o relatório de crash guardado (se houver) e apaga o ficheiro
 * depois de aceite (202). Sem 202, fica para o arranque seguinte.
 */
export async function flushPendingCrashReport(): Promise<void> {
  try {
    const raw = await CrashReport?.getPendingReport();
    if (!raw) {
      return;
    }
    let stored: Record<string, unknown>;
    try {
      stored = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // Ficheiro corrompido: apaga para não tentar para sempre.
      await CrashReport?.clearPendingReport();
      return;
    }
    const storedContext = stored['context'];
    const mergedContext = {
      ...(typeof storedContext === 'object' && storedContext !== null
        ? (storedContext as Record<string, unknown>)
        : {}),
      restartedAfterCrash: true,
      ...currentContext,
    };
    const res = await fetch(`${API_BASE_URL}/mobile/crash-reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...stored, context: mergedContext }),
    });
    if (res.status === 202) {
      await CrashReport?.clearPendingReport();
    }
    // Sem 202, o ficheiro fica para tentar no arranque seguinte.
  } catch {
    // O relatório nunca pode derrubar o arranque do app.
  }
}

/**
 * Guarda erros JS não tratados no mesmo ficheiro dos crashes nativos
 * e encadeia para o handler anterior (o comportamento do sistema —
 * ecrã vermelho em debug, reinício em release — mantém-se).
 */
export function installJsErrorHandler(): void {
  if (jsHandlerInstalled) {
    return;
  }
  jsHandlerInstalled = true;
  const errorUtils = (
    globalThis as unknown as { ErrorUtils?: ErrorUtilsLike }
  ).ErrorUtils;
  if (!errorUtils) {
    return;
  }
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    try {
      const message = error?.message ?? 'Erro JS desconhecido';
      const stack = error?.stack ?? String(error);
      void CrashReport?.saveReport(
        JSON.stringify({
          reportType: 'js',
          stackTrace: `${message}\n${stack}`.slice(0, 20480),
          context: { ...currentContext, isFatal: isFatal ?? false },
        }),
      );
    } catch {
      // Guardar o relatório nunca pode mudar o erro original.
    }
    // Sem handler anterior (não acontece no React Native), o erro
    // fica só guardado em ficheiro.
    previous?.(error, isFatal);
  });
}
