// ===========================================================================
// MoraVoz 2.0 — Permissão de ecrã inteiro (Android 14+) (apps/mobile)
// ===========================================================================
// Ponte para o módulo nativo `CallKeepAlive` (Kotlin): no Android 14+
// a notificação de chamada só abre o app em ecrã inteiro com o
// aparelho bloqueado se o utilizador tiver concedido o ecrã inteiro
// nas Definições (`USE_FULL_SCREEN_INTENT`, ver o AndroidManifest).
// Sem ela, a notificação é mostrada contraída na cortina — sem os
// botões Atender/Recusar visíveis — e o toque no corpo só abre o app
// na tela inicial. O Notifee 9.1.8 não expõe este estado, por isso a
// verificação é nativa (ver CallKeepAliveModule.kt).
//
// As funções nunca lançam: sem a permissão, o app mostra um aviso na
// tela inicial com o caminho para as Definições; sem o método nativo
// (build antiga), assume-se que está tudo bem para não incomodar o
// morador sem motivo.
// ===========================================================================

import { NativeModules, Platform } from 'react-native';

interface FullScreenIntentNativeModule {
  isFullScreenIntentAllowed(): Promise<boolean>;
  openFullScreenIntentSettings(): void;
}

const { CallKeepAlive } = NativeModules as {
  CallKeepAlive?: FullScreenIntentNativeModule;
};

/**
 * `true` quando a chamada pode abrir em ecrã inteiro (permissão
 * concedida, Android < 14, ou verificação indisponível). `false` só
 * quando o Android 14+ diz que a permissão está negada.
 */
export async function isFullScreenIntentAllowed(): Promise<boolean> {
  if (Platform.OS !== 'android') {
    return true;
  }
  try {
    const allowed = await CallKeepAlive?.isFullScreenIntentAllowed();
    return allowed !== false;
  } catch {
    return true;
  }
}

/** Abre as definições do app na página do ecrã inteiro. */
export function openFullScreenIntentSettings(): void {
  try {
    CallKeepAlive?.openFullScreenIntentSettings();
  } catch {
    // Abrir as definições nunca deve falhar nada.
  }
}
