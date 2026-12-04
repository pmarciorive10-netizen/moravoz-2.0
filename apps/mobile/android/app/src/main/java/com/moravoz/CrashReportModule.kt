package com.moravoz

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Ponte para o relatório de crash (ver `CrashReportHandler`).
 *
 * - `getPendingReport`: devolve o relatório guardado (JSON em texto)
 *   ou `null` quando não há crash por enviar;
 * - `clearPendingReport`: apaga o ficheiro depois de enviado (202);
 * - `saveReport`: guarda um erro JS não tratado no mesmo ficheiro
 *   (o nativo enriquece-o com os dados do aparelho).
 *
 * Nenhum método rejeita a Promise: em caso de erro devolve `null` ou
 * `false` — o relatório nunca pode derrubar o arranque do app.
 */
class CrashReportModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  init {
    // Reinstala o handler depois do arranque do React Native, caso o
    // framework tenha substituído o handler instalado no onCreate.
    CrashReportHandler.install(reactContext.applicationContext)
  }

  override fun getName(): String = "CrashReport"

  @ReactMethod
  fun getPendingReport(promise: Promise) {
    try {
      promise.resolve(CrashReportHandler.readPendingReport(reactApplicationContext))
    } catch (_: Exception) {
      promise.resolve(null)
    }
  }

  @ReactMethod
  fun clearPendingReport(promise: Promise) {
    try {
      promise.resolve(CrashReportHandler.clearPendingReport(reactApplicationContext))
    } catch (_: Exception) {
      promise.resolve(false)
    }
  }

  @ReactMethod
  fun saveReport(partialJson: String, promise: Promise) {
    try {
      promise.resolve(CrashReportHandler.saveReport(reactApplicationContext, partialJson))
    } catch (_: Exception) {
      promise.resolve(false)
    }
  }
}
