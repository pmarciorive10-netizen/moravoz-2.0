package com.moravoz

import android.content.Intent
import android.os.Build
import android.view.WindowManager
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Módulo nativo que mantém uma chamada ativa:
 *
 * - `startCall()`: impede o ecrã de apagar (`FLAG_KEEP_SCREEN_ON`)
 *   e arranca o [CallKeepAliveService] em primeiro plano.
 * - `stopCall()`: limpa o flag do ecrã e para o serviço.
 *
 * Os dois métodos nunca lançam para o JS: o keep-alive é um
 * reforço e nunca deve derrubar uma chamada.
 */
class CallKeepAliveModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "CallKeepAlive"

  @ReactMethod
  fun startCall() {
    try {
      setKeepScreenOn(true)
      val context = reactApplicationContext
      val intent = Intent(context, CallKeepAliveService::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    } catch (e: Exception) {
      // O keep-alive nunca deve derrubar a chamada.
    }
  }

  @ReactMethod
  fun stopCall() {
    try {
      setKeepScreenOn(false)
      reactApplicationContext.stopService(
        Intent(reactApplicationContext, CallKeepAliveService::class.java),
      )
    } catch (e: Exception) {
      // O keep-alive nunca deve derrubar a chamada.
    }
  }

  private fun setKeepScreenOn(enabled: Boolean) {
    val activity = currentActivity ?: return
    activity.runOnUiThread {
      val window = activity.window
      if (enabled) {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }
  }
}
