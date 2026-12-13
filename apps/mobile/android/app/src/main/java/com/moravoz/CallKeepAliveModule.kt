package com.moravoz

import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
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
import com.facebook.react.bridge.WritableMap
import com.facebook.react.bridge.WritableNativeMap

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
 * - `getAudioRoute()` / `setSpeakerphoneOn()` /
 *   `restoreAudioRoute()`: saída de áudio da chamada (viva-voz).
 *   O estado devolvido é sempre a rota real do [AudioManager]
 *   depois do pedido — o sistema pode manter Bluetooth/fone — e a
 *   rota/modo de antes da chamada são repostos no fim
 *   (`stopCall` também repõe), para o viva-voz não ficar preso.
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

  /**
   * Estado de áudio de antes da chamada, guardado em `startCall`
   * (ou no primeiro toque no viva-voz, se `startCall` não tiver
   * corrido) para repor no fim. Nulo = ainda não guardado.
   */
  private var priorAudioMode: Int? = null
  private var priorSpeakerphoneOn: Boolean? = null
  private var priorCommunicationDeviceId: Int? = null

  /** Só repomos a rota se fomos nós a mexer nela nesta chamada. */
  private var audioRouteChangedByUs = false

  /** O viva-voz foi ligado pelo caminho antigo (`setSpeakerphoneOn`). */
  private var legacySpeakerphoneUsed = false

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
      // Guardar a rota/modo de antes da chamada já aqui: é o
      // momento mais cedo que o nativo vê, antes de o morador
      // tocar no viva-voz. Não muda rota nenhuma.
      audioManager()?.let { capturePriorAudioState(it) }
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
      // Fim da chamada: repor a saída de áudio de antes dela (sem
      // efeito se o viva-voz nunca foi mexido).
      restoreAudioRouteInternal()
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

  // -----------------------------------------------------------------
  // Saída de áudio da chamada (viva-voz)
  // -----------------------------------------------------------------

  private fun audioManager(): AudioManager? =
    reactApplicationContext.getSystemService(Context.AUDIO_SERVICE)
      as? AudioManager

  /** Rota de áudio real neste momento (ver `currentAudioRoute`). */
  @ReactMethod
  fun getAudioRoute(promise: Promise) {
    try {
      val manager = audioManager()
      if (manager == null) {
        promise.reject("audio_unavailable", "AudioManager indisponível")
        return
      }
      promise.resolve(audioRouteStateMap(manager))
    } catch (e: Exception) {
      promise.reject(e)
    }
  }

  /**
   * Pede viva-voz ligado/desligado e resolve com a rota real que
   * ficou aplicada. Desligar não força o alto-falante do ouvido:
   * limpa a escolha e o sistema volta à saída normal (Bluetooth/
   * fone com fio se estiver ligado, senão o ouvido) — é o
   * comportamento esperado de um telefone e evita pedir a
   * permissão Bluetooth só para voltar ao fone.
   */
  @ReactMethod
  fun setSpeakerphoneOn(enabled: Boolean, promise: Promise) {
    try {
      val manager = audioManager()
      if (manager == null) {
        promise.reject("audio_unavailable", "AudioManager indisponível")
        return
      }
      capturePriorAudioState(manager)
      // A rota viva-voz/ouvido só se aplica em modo de comunicação;
      // o WebRTC já o usa durante a chamada, mas garantimos aqui.
      manager.mode = AudioManager.MODE_IN_COMMUNICATION
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        if (enabled) {
          val speaker = availableCommunicationDevices(manager).firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
          }
          val applied =
            speaker != null && manager.setCommunicationDevice(speaker)
          if (!applied) {
            @Suppress("DEPRECATION")
            manager.isSpeakerphoneOn = true
            legacySpeakerphoneUsed = true
          }
        } else {
          manager.clearCommunicationDevice()
          if (legacySpeakerphoneUsed) {
            @Suppress("DEPRECATION")
            manager.isSpeakerphoneOn = false
          }
          // Alguns aparelhos mantêm o viva-voz depois de limpar a
          // escolha: nesse caso, pedir o ouvido explicitamente.
          if (currentAudioRoute(manager) == "speaker") {
            val earpiece =
              availableCommunicationDevices(manager).firstOrNull {
                it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
              }
            if (earpiece != null) {
              manager.setCommunicationDevice(earpiece)
            }
          }
        }
      } else {
        @Suppress("DEPRECATION")
        manager.isSpeakerphoneOn = enabled
        legacySpeakerphoneUsed = true
      }
      audioRouteChangedByUs = true
      promise.resolve(audioRouteStateMap(manager))
    } catch (e: Exception) {
      promise.reject(e)
    }
  }

  /** Repõe a rota/modo de antes da chamada; resolve com a rota real. */
  @ReactMethod
  fun restoreAudioRoute(promise: Promise) {
    try {
      restoreAudioRouteInternal()
      val manager = audioManager()
      if (manager == null) {
        promise.resolve(null)
      } else {
        promise.resolve(audioRouteStateMap(manager))
      }
    } catch (e: Exception) {
      promise.reject(e)
    }
  }

  private fun capturePriorAudioState(manager: AudioManager) {
    if (priorAudioMode != null) {
      return
    }
    priorAudioMode = manager.mode
    @Suppress("DEPRECATION")
    priorSpeakerphoneOn = manager.isSpeakerphoneOn
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      priorCommunicationDeviceId = try {
        manager.communicationDevice?.id
      } catch (e: Exception) {
        null
      }
    }
  }

  private fun clearPriorAudioState() {
    priorAudioMode = null
    priorSpeakerphoneOn = null
    priorCommunicationDeviceId = null
    audioRouteChangedByUs = false
    legacySpeakerphoneUsed = false
  }

  /**
   * Repõe o que guardámos, só se fomos nós a mexer na rota. O modo
   * guardado pode já ser `MODE_IN_COMMUNICATION` (o WebRTC põe-no
   * antes de conseguirmos guardar o anterior): nesse caso volta a
   * `MODE_NORMAL`, porque depois da chamada este app não tem razão
   * para manter o modo de comunicação preso.
   */
  private fun restoreAudioRouteInternal() {
    val manager = audioManager()
    if (manager == null || !audioRouteChangedByUs) {
      clearPriorAudioState()
      return
    }
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        manager.clearCommunicationDevice()
        if (legacySpeakerphoneUsed) {
          @Suppress("DEPRECATION")
          manager.isSpeakerphoneOn = priorSpeakerphoneOn ?: false
        }
        // Repor uma escolha anterior explícita (ex.: ouvido/viva-voz).
        // Bluetooth fica de fora de propósito: escolhê-lo à mão
        // exige a permissão BLUETOOTH_CONNECT (Android 12+), que o
        // app não pede; ao limpar a escolha, o sistema volta a
        // selecionar o fone sozinho se ele continuar ligado.
        val priorId = priorCommunicationDeviceId
        if (priorId != null) {
          val priorDevice =
            availableCommunicationDevices(manager).firstOrNull {
              it.id == priorId && !isBluetoothType(it.type)
            }
          if (priorDevice != null) {
            manager.setCommunicationDevice(priorDevice)
          }
        }
      } else {
        @Suppress("DEPRECATION")
        manager.isSpeakerphoneOn = priorSpeakerphoneOn ?: false
      }
      val priorMode = priorAudioMode
      manager.mode =
        if (priorMode == null ||
          priorMode == AudioManager.MODE_IN_COMMUNICATION
        ) {
          AudioManager.MODE_NORMAL
        } else {
          priorMode
        }
    } catch (e: Exception) {
      // Repor o áudio nunca deve derrubar o fim da chamada.
    } finally {
      clearPriorAudioState()
    }
  }

  private fun availableCommunicationDevices(
    manager: AudioManager,
  ): List<AudioDeviceInfo> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      return emptyList()
    }
    return try {
      manager.availableCommunicationDevices ?: emptyList()
    } catch (e: Exception) {
      emptyList()
    }
  }

  // As constantes TYPE_BLE_* (Android 12+) e TYPE_HEARING_AID são
  // embutidas na compilação e estas funções só são chamadas nos
  // caminhos Android 12+ acima.
  @SuppressLint("NewApi")
  private fun isBluetoothType(type: Int): Boolean =
    type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
      type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
      type == AudioDeviceInfo.TYPE_BLE_SPEAKER

  @SuppressLint("NewApi")
  private fun isExternalType(type: Int): Boolean =
    isBluetoothType(type) ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
      type == AudioDeviceInfo.TYPE_USB_HEADSET ||
      type == AudioDeviceInfo.TYPE_HEARING_AID

  private fun routeForType(type: Int): String = when {
    type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
    type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
    isBluetoothType(type) -> "bluetooth"
    type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
      type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
      type == AudioDeviceInfo.TYPE_USB_HEADSET -> "wired"
    else -> "other"
  }

  /**
   * Rota real: no Android 12+ é o dispositivo de comunicação que o
   * sistema reporta; antes disso (ou sem dispositivo escolhido)
   * lemos as flags clássicas do [AudioManager].
   */
  @Suppress("DEPRECATION")
  private fun currentAudioRoute(manager: AudioManager): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val device = try {
        manager.communicationDevice
      } catch (e: Exception) {
        null
      }
      if (device != null) {
        return routeForType(device.type)
      }
    }
    return when {
      manager.isSpeakerphoneOn -> "speaker"
      manager.isBluetoothScoOn || manager.isBluetoothA2dpOn -> "bluetooth"
      manager.isWiredHeadsetOn -> "wired"
      manager.mode == AudioManager.MODE_IN_COMMUNICATION -> "earpiece"
      else -> "other"
    }
  }

  @Suppress("DEPRECATION")
  private fun externalDeviceConnected(manager: AudioManager): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      return availableCommunicationDevices(manager).any {
        isExternalType(it.type)
      }
    }
    return manager.isWiredHeadsetOn ||
      manager.isBluetoothA2dpOn ||
      manager.isBluetoothScoOn
  }

  private fun audioRouteStateMap(manager: AudioManager): WritableMap {
    val route = currentAudioRoute(manager)
    return WritableNativeMap().apply {
      putString("route", route)
      putBoolean("speakerphoneOn", route == "speaker")
      putBoolean(
        "externalDeviceConnected",
        externalDeviceConnected(manager),
      )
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
