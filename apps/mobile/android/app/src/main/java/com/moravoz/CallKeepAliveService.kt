package com.moravoz

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Serviço em primeiro plano que mantém a chamada MoraVoz viva quando
 * o ecrã apaga ou o Android tenta suspender o app.
 *
 * - Tipo `phoneCall`: o Android trata-o como chamada em curso e não
 *   mata o processo por economia de bateria durante a chamada.
 * - Notificação permanente ("Chamada MoraVoz em curso") no seu
 *   próprio canal, que ao tocar volta ao app.
 * - Sem `POST_NOTIFICATIONS` (Android 13+, permissão negada), o
 *   `startForeground` lança `SecurityException`: nesse caso o serviço
 *   para-se a si próprio em vez de derrubar o app — a chamada
 *   continua, só sem notificação (o ecrã continua aceso pelo módulo).
 */
class CallKeepAliveService : Service() {

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_ID,
          buildNotification(),
          ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL,
        )
      } else {
        @Suppress("DEPRECATION")
        startForeground(NOTIFICATION_ID, buildNotification())
      }
    } catch (e: SecurityException) {
      // Sem permissão de notificações: não é possível ficar em
      // primeiro plano. Parar sem derrubar o app.
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    stopForeground(true)
    super.onDestroy()
  }

  private fun buildNotification(): Notification {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = getSystemService(NotificationManager::class.java)
      if (manager?.getNotificationChannel(CHANNEL_ID) == null) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          "Chamadas MoraVoz",
          NotificationManager.IMPORTANCE_LOW,
        )
        channel.description =
          "Mantém a chamada MoraVoz ativa enquanto falas com o visitante."
        manager?.createNotificationChannel(channel)
      }
    }

    val intent = Intent(this, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val pendingIntent = PendingIntent.getActivity(
      this,
      0,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setContentTitle("Chamada MoraVoz em curso")
      .setContentText("Estás numa chamada com um visitante.")
      .setSmallIcon(android.R.drawable.ic_menu_call)
      .setContentIntent(pendingIntent)
      .setOngoing(true)
      .build()
  }

  companion object {
    const val CHANNEL_ID = "moravoz_calls"
    const val NOTIFICATION_ID = 1001
  }
}
