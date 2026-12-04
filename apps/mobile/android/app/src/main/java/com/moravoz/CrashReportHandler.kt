package com.moravoz

import android.content.Context
import android.os.Build
import android.os.Process
import org.json.JSONObject
import java.io.File
import kotlin.system.exitProcess

/**
 * Relatório de crash do app, enviado para o nosso próprio backend.
 *
 * Quando o app crasha com uma exceção não tratada (Java/Kotlin), o
 * processo morre antes de conseguir enviar seja o que for. Por isso o
 * handler instalado aqui só escreve o erro num ficheiro interno
 * (`crash-report.json`); no arranque seguinte o JS lê esse ficheiro e
 * envia-o para `POST /mobile/crash-reports` (ver
 * `apps/mobile/src/services/crash-report.ts`). Só se guarda 1 relatório:
 * um crash novo substitui o anterior por enviar.
 *
 * Limitações (ver também o relatório da implementação):
 * - Crashes nativos em C++ (ex.: dentro do WebRTC) NÃO passam por este
 *   handler — o processo morre sem stack trace Java. Se o próximo
 *   crash não gerar relatório, é esse o caso e passa a ser preciso um
 *   relator de crashes nativos (ex.: Google Play Console ou Sentry).
 * - O handler é instalado no `onCreate` do `MainApplication` e
 *   reinstalado quando o módulo `CrashReportModule` é criado, caso o
 *   React Native substitua o handler no arranque.
 */
object CrashReportHandler {
  private const val FILE_NAME = "crash-report.json"

  /** Tamanho máximo do stack trace guardado/enviado (20 KB). */
  const val MAX_STACK_TRACE_CHARS = 20480

  /**
   * Instala o handler de exceções não tratadas. Encadeia para o handler
   * anterior (o comportamento de crash do sistema mantém-se). Nunca lança.
   */
  fun install(context: Context) {
    try {
      val previous = Thread.getDefaultUncaughtExceptionHandler()
      if (previous is CrashReportingHandler) {
        return
      }
      Thread.setDefaultUncaughtExceptionHandler(
        CrashReportingHandler(context.applicationContext, previous),
      )
    } catch (_: Exception) {
      // O relatório nunca pode impedir o arranque do app.
    }
  }

  fun pendingReportFile(context: Context): File =
    File(context.filesDir, FILE_NAME)

  fun readPendingReport(context: Context): String? {
    return try {
      val file = pendingReportFile(context)
      if (!file.exists()) null else file.readText()
    } catch (_: Exception) {
      null
    }
  }

  fun clearPendingReport(context: Context): Boolean {
    return try {
      pendingReportFile(context).delete()
    } catch (_: Exception) {
      false
    }
  }

  /**
   * Guarda um relatório parcial (ex.: erro JS vindo do
   * `ErrorUtils.setGlobalHandler`), enriquecido com os dados do
   * aparelho. Substitui o relatório anterior, se houver.
   */
  fun saveReport(context: Context, partialJson: String): Boolean {
    return try {
      val partial = JSONObject(partialJson)
      val report = buildReportJson(
        context,
        partial.optString("reportType", "js"),
        partial.optString("stackTrace", ""),
        partial.optJSONObject("context"),
      )
      pendingReportFile(context).writeText(report)
      true
    } catch (_: Exception) {
      false
    }
  }

  /**
   * Monta o JSON completo do relatório (campos exigidos pelo endpoint),
   * com os dados do aparelho preenchidos aqui no nativo.
   */
  internal fun buildReportJson(
    context: Context,
    reportType: String,
    stackTrace: String,
    contextJson: JSONObject?,
  ): String {
    val appVersion = try {
      @Suppress("DEPRECATION")
      context.packageManager.getPackageInfo(context.packageName, 0).versionName
        ?: "unknown"
    } catch (_: Exception) {
      "unknown"
    }
    val mergedContext = JSONObject()
    contextJson?.let { source ->
      val keys = source.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        mergedContext.put(key, source.opt(key))
      }
    }
    mergedContext.put("crashedAt", System.currentTimeMillis())
    return JSONObject()
      .put("appVersion", appVersion)
      .put("platform", "android")
      .put("osVersion", "${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})")
      .put("deviceModel", Build.MODEL ?: "unknown")
      .put("reportType", reportType)
      .put("stackTrace", stackTrace.take(MAX_STACK_TRACE_CHARS))
      .put("context", mergedContext)
      .toString()
  }

  /**
   * Handler que guarda o erro em ficheiro e depois encadeia para o
   * handler anterior. Se não houver handler anterior, mata o processo
   * (comportamento padrão do sistema para exceções não tratadas).
   */
  private class CrashReportingHandler(
    private val context: Context,
    private val previous: Thread.UncaughtExceptionHandler?,
  ) : Thread.UncaughtExceptionHandler {
    override fun uncaughtException(thread: Thread, error: Throwable) {
      try {
        val report = buildReportJson(
          context,
          "java",
          error.stackTraceToString(),
          null,
        )
        pendingReportFile(context).writeText(report)
      } catch (_: Exception) {
        // Guardar o relatório nunca pode atrasar ou mudar o crash.
      }
      if (previous != null) {
        previous.uncaughtException(thread, error)
      } else {
        Process.killProcess(Process.myPid())
        exitProcess(10)
      }
    }
  }
}
