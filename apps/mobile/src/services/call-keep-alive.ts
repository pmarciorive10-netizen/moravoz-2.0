// ===========================================================================
// MoraVoz 2.0 — Keep-alive da chamada (apps/mobile)
// ===========================================================================
// Ponte para o módulo nativo `CallKeepAlive` (Kotlin): durante uma
// chamada ativa, mantém o ecrã aceso e o app em primeiro plano com
// um serviço de tipo `phoneCall`, para o Android não suspender o app
// quando o ecrã apaga. Sem este reforço, a chamada cai quando o
// processo morre — o gateway regista então `callee_hangup`.
//
// As funções nunca lançam: se o módulo não existir (build antiga) ou
// o serviço não arrancar (ex.: sem permissão de notificações), a
// chamada continua sem o keep-alive.
// ===========================================================================

import { NativeModules } from 'react-native';

interface CallKeepAliveNativeModule {
  startCall(): void;
  stopCall(): void;
}

const { CallKeepAlive } = NativeModules as {
  CallKeepAlive?: CallKeepAliveNativeModule;
};

/** Liga o keep-alive: ecrã aceso + serviço em primeiro plano. */
export function startCallKeepAlive(): void {
  try {
    CallKeepAlive?.startCall();
  } catch {
    // O keep-alive nunca deve derrubar a chamada.
  }
}

/** Desliga o keep-alive: liberta o ecrã e para o serviço. */
export function stopCallKeepAlive(): void {
  try {
    CallKeepAlive?.stopCall();
  } catch {
    // O keep-alive nunca deve derrubar a chamada.
  }
}
