import { Injectable } from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import { TuyaClientService } from './tuya-client.service';

/**
 * Presença (online/offline) dos módulos Tuya para EXIBIÇÃO de estado
 * (`GET /gate/devices`, painel do dono).
 *
 * Porquê existe: o estado online dos módulos era calculado só pelo
 * `last_seen_at` (visto nos últimos 5 minutos), que apenas o ack MQTT
 * atualiza (`GateAckService`). Um módulo Tuya nunca recebe ack — a
 * nuvem Tuya não confirma execução — por isso o EWS 222 da Casa LL
 * aparecia SEMPRE "Offline" no cartão Portão mesmo a abrir o portão.
 *
 * A fonte de verdade para um módulo Tuya é a nuvem:
 * `GET /v1.0/iot-03/devices/{id}` devolve `result.online` (já lido
 * pelo `TuyaClientService.getDevice` no caminho do comando). Este
 * serviço lê esse estado com cache para a listagem de módulos não
 * martelar a API Tuya a cada refresh do app (a conta é trial e tem
 * limite de chamadas):
 *
 * - Resposta conhecida (online/offline): cache de 20 s por módulo.
 *   O app consulta de 30 em 30 s com a tela inicial aberta, por isso
 *   este TTL mantém a leitura da nuvem em no máximo ~3 chamadas/min
 *   por módulo enquanto alguém está a olhar para o cartão.
 * - Falha da API ou resposta sem o campo `online`: estado
 *   DESCONHECIDO (`null`), cache curto de 30 s para não repetir a
 *   chamada a cada refresh durante uma falha — nunca se inventa
 *   online nem offline a partir de uma falha.
 * - Pedidos concorrentes para o mesmo módulo partilham a mesma
 *   chamada em curso (dedupe).
 * - `noteObserved` regista um estado acabado de observar noutro
 *   caminho (o comando de abertura já lê `online` antes do pulso),
 *   para o cartão refletir de imediato sem nova chamada à API.
 *
 * Isto é só leitura de estado para exibição: não envia comandos, não
 * altera o caminho de abertura do portão.
 */

/** Validade do cache quando a nuvem respondeu online/offline. */
export const TUYA_PRESENCE_CACHE_TTL_MS = 20 * 1000;

/** Validade do cache quando a nuvem falhou (estado desconhecido). */
export const TUYA_PRESENCE_FAILURE_CACHE_TTL_MS = 30 * 1000;

/** Janela de "visto recentemente" (`last_seen_at`) para contar online. */
export const GATE_ONLINE_WINDOW_MS = 5 * 60 * 1000;

/** Estado de exibição de um módulo do portão. */
export type GateOnlineState = 'online' | 'offline' | 'unknown';

/**
 * Regra única do estado online de exibição de um módulo:
 *
 * - Módulo não `active` (provisioning/disabled): `offline` — ainda
 *   não está em serviço, como sempre foi.
 * - MQTT (ESP32): presença é o ack — `online` só se `last_seen_at`
 *   estiver dentro da janela de 5 minutos; fora dela, `offline`.
 *   (Comportamento inalterado.)
 * - Tuya: manda a nuvem — `online`/`offline` conforme o
 *   `result.online` lido (com cache, ver acima). Se a nuvem não
 *   respondeu (`tuyaOnline === null`): um `last_seen_at` recente
 *   (comando aceite há pouco) ainda prova vida → `online`; sem essa
 *   prova, `unknown` — honesto, em vez do falso "Offline" de antes.
 */
export function resolveGateOnlineState(input: {
  readonly status: string;
  readonly provider: 'mqtt' | 'tuya';
  readonly lastSeenAt: string | null;
  readonly tuyaOnline: boolean | null;
  readonly nowMs?: number;
}): GateOnlineState {
  if (input.status !== 'active') {
    return 'offline';
  }
  const nowMs = input.nowMs ?? Date.now();
  const seenRecently =
    input.lastSeenAt !== null &&
    nowMs - new Date(input.lastSeenAt).getTime() < GATE_ONLINE_WINDOW_MS;
  if (input.provider === 'mqtt') {
    return seenRecently ? 'online' : 'offline';
  }
  if (input.tuyaOnline === true) {
    return 'online';
  }
  if (input.tuyaOnline === false) {
    return 'offline';
  }
  return seenRecently ? 'online' : 'unknown';
}

interface PresenceCacheEntry {
  readonly online: boolean | null;
  readonly expiresAtMs: number;
}

@Injectable()
export class TuyaPresenceService {
  private readonly cache = new Map<string, PresenceCacheEntry>();
  private readonly inFlight = new Map<string, Promise<boolean | null>>();
  private nowImpl: () => number = () => Date.now();

  constructor(
    private readonly tuyaClient: TuyaClientService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Apenas para testes: relógio falso (sem esperar pelo TTL). */
  setNowForTests(nowFn: () => number): void {
    this.nowImpl = nowFn;
  }

  /** Apenas para testes: limpa o cache de presença. */
  clearCacheForTests(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  /** Há credenciais Tuya configuradas. */
  isEnabled(): boolean {
    return this.tuyaClient.isEnabled();
  }

  /**
   * Estado online do módulo na nuvem Tuya: `true` online, `false`
   * offline, `null` desconhecido (sem credenciais, falha da API ou
   * resposta sem o campo). Nunca lança.
   */
  async getOnlineState(tuyaDeviceId: string): Promise<boolean | null> {
    if (!this.tuyaClient.isEnabled()) {
      return null;
    }
    const cached = this.cache.get(tuyaDeviceId);
    if (cached && cached.expiresAtMs > this.nowImpl()) {
      return cached.online;
    }
    const pending = this.inFlight.get(tuyaDeviceId);
    if (pending) {
      return pending;
    }
    const request = this.fetchOnlineState(tuyaDeviceId).finally(() => {
      this.inFlight.delete(tuyaDeviceId);
    });
    this.inFlight.set(tuyaDeviceId, request);
    return request;
  }

  /**
   * Regista um estado online acabado de observar noutro caminho (o
   * comando de abertura lê `online` antes do pulso): o cartão passa a
   * mostrá-lo de imediato, sem nova chamada à API. Estados
   * desconhecidos (`null`) não substituem o cache.
   */
  noteObserved(tuyaDeviceId: string, online: boolean | null): void {
    if (online === null) {
      return;
    }
    this.cache.set(tuyaDeviceId, {
      online,
      expiresAtMs: this.nowImpl() + TUYA_PRESENCE_CACHE_TTL_MS,
    });
  }

  private async fetchOnlineState(
    tuyaDeviceId: string,
  ): Promise<boolean | null> {
    let online: boolean | null = null;
    try {
      const device = await this.tuyaClient.getDevice(tuyaDeviceId);
      online = device.ok ? device.data.online : null;
      if (!device.ok) {
        this.logger.warn(
          'TuyaPresence',
          'Não foi possível ler o estado online do módulo Tuya: o cartão mostra estado desconhecido, não offline.',
          { deviceId: tuyaDeviceId, reason: device.reason },
        );
      }
    } catch {
      // O cliente Tuya não lança por desenho; se lançar, o estado é
      // desconhecido — nunca um falso offline.
      online = null;
    }
    this.cache.set(tuyaDeviceId, {
      online,
      expiresAtMs:
        this.nowImpl() +
        (online === null
          ? TUYA_PRESENCE_FAILURE_CACHE_TTL_MS
          : TUYA_PRESENCE_CACHE_TTL_MS),
    });
    return online;
  }
}
