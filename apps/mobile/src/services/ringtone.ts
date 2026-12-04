// ===========================================================================
// MoraVoz 2.0 — Toque da chamada recebida (apps/mobile)
// ===========================================================================
// Ponte para o módulo nativo `CallKeepAlive` (Kotlin): enquanto a
// chamada está a tocar, toca o toque padrão do sistema em repetição
// e vibra com padrão de toque. O toque respeita o modo do aparelho:
// em silencioso não toca nem vibra; só vibração vibra sem som.
//
// As funções nunca lançam: se o módulo não existir (build antiga)
// ou o toque falhar, a chamada continua em silêncio.
// ===========================================================================

import { NativeModules } from 'react-native';

interface RingtoneNativeModule {
  startRinging(): void;
  stopRinging(): void;
}

const { CallKeepAlive } = NativeModules as {
  CallKeepAlive?: RingtoneNativeModule;
};

/** Começa a tocar (toque do sistema + vibração). */
export function startRingtone(): void {
  try {
    CallKeepAlive?.startRinging();
  } catch {
    // O toque nunca deve derrubar a chamada.
  }
}

/** Pára o toque e a vibração. */
export function stopRingtone(): void {
  try {
    CallKeepAlive?.stopRinging();
  } catch {
    // Parar o toque nunca deve derrubar a chamada.
  }
}
