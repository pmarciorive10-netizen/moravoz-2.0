// ===========================================================================
// MoraVoz 2.0 — Keep-alive da chamada + saída de áudio (apps/mobile)
// ===========================================================================
// Ponte para o módulo nativo `CallKeepAlive` (Kotlin): durante uma
// chamada ativa, mantém o ecrã aceso e o app em primeiro plano com
// um serviço de tipo `phoneCall`, para o Android não suspender o app
// quando o ecrã apaga. Sem este reforço, a chamada cai quando o
// processo morre — o gateway regista então `callee_hangup`.
//
// O mesmo módulo trata da saída de áudio da chamada (viva-voz):
// `getCallAudioRoute` lê a rota real do AudioManager,
// `setCallSpeakerphoneOn` pede viva-voz ligado/desligado e devolve
// a rota que ficou aplicada (o sistema pode manter Bluetooth/fone,
// por exemplo) e `restoreCallAudioRoute` repõe a rota/modo de
// antes da chamada. `stopCall` nativo também repõe, por isso o fim
// da chamada nunca deixa o viva-voz preso.
//
// As funções nunca lançam: se o módulo não existir (build antiga,
// iOS — onde ainda não há módulo nativo de áudio) ou o serviço não
// arrancar (ex.: sem permissão de notificações), a chamada continua
// sem o keep-alive e a rota devolve `null` (indisponível).
// ===========================================================================

import { NativeModules } from 'react-native';

/**
 * Saída de áudio real da chamada, como o Android a reporta:
 * `speaker` (viva-voz), `earpiece` (alto-falante do ouvido),
 * `bluetooth`, `wired` (fone com fio/USB) ou `other` (outra saída
 * que o sistema escolheu).
 */
export type CallAudioRoute =
  | 'speaker'
  | 'earpiece'
  | 'bluetooth'
  | 'wired'
  | 'other';

export interface CallAudioRouteState {
  readonly route: CallAudioRoute;
  /** `true` apenas quando a rota real é o viva-voz. */
  readonly speakerphoneOn: boolean;
  /** Há um fone Bluetooth/com fio ligado que pode receber o áudio. */
  readonly externalDeviceConnected: boolean;
}

interface CallKeepAliveNativeModule {
  startCall(): void;
  stopCall(): void;
  // Saída de áudio: opcionais porque builds antigas do módulo não
  // os têm — nesse caso a tela mostra o viva-voz como indisponível.
  getAudioRoute?(): Promise<unknown>;
  setSpeakerphoneOn?(enabled: boolean): Promise<unknown>;
  restoreAudioRoute?(): Promise<unknown>;
}

const { CallKeepAlive } = NativeModules as {
  CallKeepAlive?: CallKeepAliveNativeModule;
};

const CALL_AUDIO_ROUTES: readonly CallAudioRoute[] = [
  'speaker',
  'earpiece',
  'bluetooth',
  'wired',
  'other',
];

/** Valida a resposta nativa; qualquer forma inesperada é `null`. */
function parseCallAudioRouteState(value: unknown): CallAudioRouteState | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const route = (value as { route?: unknown }).route;
  if (
    typeof route !== 'string' ||
    !CALL_AUDIO_ROUTES.includes(route as CallAudioRoute)
  ) {
    return null;
  }
  const externalDeviceConnected = (
    value as { externalDeviceConnected?: unknown }
  ).externalDeviceConnected;
  return {
    route: route as CallAudioRoute,
    // Derivado da rota real, não do pedido: a tela nunca mostra
    // "viva-voz ligado" se o áudio estiver noutra saída.
    speakerphoneOn: route === 'speaker',
    externalDeviceConnected: externalDeviceConnected === true,
  };
}

/** Liga o keep-alive: ecrã aceso + serviço em primeiro plano. */
export function startCallKeepAlive(): void {
  try {
    CallKeepAlive?.startCall();
  } catch {
    // O keep-alive nunca deve derrubar a chamada.
  }
}

/**
 * Desliga o keep-alive: liberta o ecrã, para o serviço e repõe a
 * saída de áudio de antes da chamada (se o viva-voz foi mexido).
 */
export function stopCallKeepAlive(): void {
  try {
    CallKeepAlive?.stopCall();
  } catch {
    // O keep-alive nunca deve derrubar a chamada.
  }
}

/**
 * Rota de áudio real neste momento, ou `null` quando não há como
 * saber (iOS/build antiga sem os métodos de áudio).
 */
export async function getCallAudioRoute(): Promise<CallAudioRouteState | null> {
  try {
    if (!CallKeepAlive?.getAudioRoute) {
      return null;
    }
    return parseCallAudioRouteState(await CallKeepAlive.getAudioRoute());
  } catch {
    return null;
  }
}

/**
 * Pede viva-voz ligado (`true`) ou desligado (`false` — o áudio
 * volta à saída normal: Bluetooth/fone se houver, senão o ouvido).
 * Devolve a rota real depois do pedido, que pode não ser a pedida
 * (ex.: o sistema mantém o Bluetooth); `null` se indisponível.
 */
export async function setCallSpeakerphoneOn(
  enabled: boolean,
): Promise<CallAudioRouteState | null> {
  try {
    if (!CallKeepAlive?.setSpeakerphoneOn) {
      return null;
    }
    return parseCallAudioRouteState(
      await CallKeepAlive.setSpeakerphoneOn(enabled),
    );
  } catch {
    return null;
  }
}

/**
 * Repõe a rota/modo de áudio de antes da chamada. Sem efeito se o
 * viva-voz nunca foi mexido nesta chamada. Nunca lança.
 */
export function restoreCallAudioRoute(): void {
  try {
    // Fire-and-forget: a reposição não pode atrasar o fim da
    // chamada nem derrubar a tela ao desmontar.
    void CallKeepAlive?.restoreAudioRoute?.()?.catch(() => undefined);
  } catch {
    // Repor o áudio nunca deve derrubar nada.
  }
}
