package com.moravoz

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import android.view.WindowManager
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.Promise

/**
 * Módulo nativo que mantém uma chamada ativa e faz tocar a
 * chamada recebida:
 *
 * - `startCall()`: impede o ecrã de apagar (`FLAG_KEEP_SCREEN_ON`)
 *   e arranca o [CallKeepAliveService] em primeiro plano.
 * - `stopCall()`: limpa o flag do ecrã e para o serviço.
 * - `startRinging()`: toca o toque padrão do sistema em repetição
 *   e vibra com padrão de toque, enquanto a chamada está a tocar.
 * - `stopRinging()`: pára o toque e a vibração.
 *
 * Os métodos nunca lançam para o JS: o keep-alive e o toque são
 * reforços e nunca devem derrubar uma chamada. Se o toque falhar
 * (sem toque configurado, modo silencioso), a chamada continua
 * em silêncio.
 */
class CallKeepAliveModule(
  reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "CallKeepAlive"

  /** Leitor do toque do sistema; nulo quando não está a tocar. */
  private var ringtonePlayer: MediaPlayer? = null

  /** Vibrador do aparelho; nulo quando não está a vibrar. */
  private var ringtoneVibrator: Vibrator? = null

  /** Padrão de vibração de toque: pausa, vibra 1 s, pausa 1 s, repete. */
  private val vibrationPattern = longArrayOf(0, 1000, 1000)

  @ReactMethod
  fun startRinging() {
    try {
      // Já está a tocar: não arrancar um segundo toque.
      if (ringtonePlayer != null) {
        return
      }
      val context = reactApplicationContext
      val audioManager =
        context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      when (audioManager?.ringerMode) {
        // Silencioso: nem som nem vibração.
        AudioManager.RINGER_MODE_SILENT -> return
        // Só vibração: sem som.
        AudioManager.RINGER_MODE_VIBRATE -> startVibration(context)
        // Normal (ou desconhecido): som e vibração.
        else -> {
          startRingtoneSound(context)
          startVibration(context)
        }
      }
    } catch (e: Exception) {
      // O toque nunca deve derrubar a chamada: limpar o que ficou
      // a meio e continuar em silêncio.
      stopRingingInternal()
    }
  }

  @ReactMethod
  fun stopRinging() {
    try {
      stopRingingInternal()
    } catch (e: Exception) {
      // Parar o toque nunca deve lançar para o JS.
    }
  }

  private fun startRingtoneSound(context: Context) {
    val uri =
      RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
        ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        ?: return
    val player = MediaPlayer().apply {
      setDataSource(context, uri)
      setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build(),
      )
      isLooping = true
      prepare()
    }
    ringtonePlayer = player
    player.start()
  }

  private fun startVibration(context: Context) {
    @Suppress("DEPRECATION")
    val vibrator =
      context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        ?: return
    if (!vibrator.hasVibrator()) {
      return
    }
    ringtoneVibrator = vibrator
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      vibrator.vibrate(
        VibrationEffect.createWaveform(vibrationPattern, 0),
      )
    } else {
      @Suppress("DEPRECATION")
      vibrator.vibrate(vibrationPattern, 0)
    }
  }

  private fun stopRingingInternal() {
    try {
      ringtonePlayer?.stop()
    } catch (e: Exception) {
      // Já parado: nada a fazer.
    }
    try {
      ringtonePlayer?.release()
    } catch (e: Exception) {
      // Já libertado: nada a fazer.
    }
    ringtonePlayer = null
    try {
      ringtoneVibrator?.cancel()
    } catch (e: Exception) {
      // Já cancelado: nada a fazer.
    }
    ringtoneVibrator = null
  }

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

  /**
   * Permissão de ecrã inteiro (Android 14+): sem ela, a notificação
   * de chamada não abre o app em ecrã inteiro com o aparelho
   * bloqueado e é mostrada contraída na cortina, sem os botões
   * Atender/Recusar visíveis. Abaixo do Android 14 não há
   * interruptor do utilizador — a permissão declarada no manifesto
   * chega — por isso devolve sempre `true` aí.
   */
  @ReactMethod
  fun isFullScreenIntentAllowed(promise: Promise) {
    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        promise.resolve(true)
        return
      }
      val manager =
        reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      promise.resolve(manager?.canUseFullScreenIntent() ?: false)
    } catch (e: Exception) {
      promise.reject(e)
    }
  }

  /** Abre as definições do app na página do ecrã inteiro. */
  @ReactMethod
  fun openFullScreenIntentSettings() {
    try {
      val context = reactApplicationContext
      val intent =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
            data = Uri.parse("package:${context.packageName}")
          }
        } else {
          Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          }
        }
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    } catch (e: Exception) {
      // Abrir as definições nunca deve derrubar nada.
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
