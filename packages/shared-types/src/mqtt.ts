import type { TenantId } from './tenancy.js';

/**
 * Convenções estruturais para comunicação MQTT com TLS.
 *
 * O contrato de comandos do portão vive aqui (fonte única, usada pelo
 * backend e — quando existir — pelo firmware do módulo ESP32):
 * tópico de comandos, payload de comando e payload de ack. O detalhe
 * operacional (broker, env vars, comportamento offline) está em
 * `docs/architecture/gate-hardware.md`.
 */

export type MqttQos = 0 | 1 | 2;

export const MQTT_TOPIC_ROOT = 'moravoz' as const;

export const MQTT_TLS_REQUIREMENTS = {
  protocol: 'mqtts',
  defaultPort: 8883,
  minTlsVersion: 'TLSv1.2',
  rejectUnauthorized: true,
} as const;

export interface MqttTenantTopicScope {
  readonly root: typeof MQTT_TOPIC_ROOT;
  readonly tenantId: TenantId;
  readonly channel: 'telemetry' | 'commands' | 'events' | 'status';
}

/**
 * QoS dos comandos de abertura do portão: 1 (pelo menos uma vez — o
 * broker confirma a receção com PUBACK; o `command_id` permite ao
 * módulo ignorar duplicados).
 */
export const GATE_COMMAND_QOS = 1 as const;

/** Comandos nunca são retidos no broker (sem `retained`). */
export const GATE_COMMAND_RETAIN = false as const;

/** Ação de comando suportada na v1 (única). */
export const GATE_COMMAND_ACTION_OPEN_GATE = 'open_gate' as const;

/**
 * Prefixo MQTT de um módulo (`gate_devices.mqtt_topic_prefix`, com
 * CHECK no banco a impor exatamente
 * `'moravoz/' || tenant_id || '/devices/' || device_code`).
 */
export function buildGateTopicPrefix(
  tenantId: string,
  deviceCode: string,
): string {
  return `${MQTT_TOPIC_ROOT}/${tenantId}/devices/${deviceCode}`;
}

/**
 * Tópico de comandos de um módulo: o prefixo do módulo + `/commands`.
 *
 * NOTA — isto substitui a forma antiga documentada em
 * `docs/architecture/mqtt-tls-architecture.md`
 * (`moravoz/<tenantId>/commands/<deviceId>`), que nunca foi
 * implementada: o prefixo é a base por módulo e os canais penduram
 * dele (`/commands`, `/ack`). Ver `docs/architecture/gate-hardware.md`.
 */
export function buildGateCommandTopic(topicPrefix: string): string {
  return `${topicPrefix}/commands`;
}

/** Tópico de acks de um módulo: o prefixo do módulo + `/ack`. */
export function buildGateAckTopic(topicPrefix: string): string {
  return `${topicPrefix}/ack`;
}

/**
 * Subscrição do backend aos acks de TODOS os módulos (o backend é o
 * único cliente que precisa de os ouvir; o `tenant_id` e o
 * `device_code` vêm do tópico e são validados antes de qualquer
 * escrita — ver `GateAckService`).
 */
export const GATE_ACK_SUBSCRIPTION_TOPIC =
  `${MQTT_TOPIC_ROOT}/+/devices/+/ack` as const;

/**
 * Extrai `tenantId` e `deviceCode` de um tópico de ack
 * (`moravoz/<tenantId>/devices/<deviceCode>/ack`); devolve `null`
 * quando o tópico não tem esse formato.
 */
export function parseGateAckTopic(topic: string): {
  readonly tenantId: string;
  readonly deviceCode: string;
} | null {
  const match =
    /^moravoz\/([^/]+)\/devices\/([^/]+)\/ack$/.exec(topic);
  if (!match) {
    return null;
  }
  return {
    tenantId: match[1] as string,
    deviceCode: match[2] as string,
  };
}

/**
 * Payload de comando de abertura do portão (backend -> módulo).
 * JSON, `snake_case` (iguais às colunas de `gate_access_logs`).
 * `command_id` é o mesmo UUID registado em `gate_access_logs` e é a
 * correlação do ack; `issued_at` é ISO 8601 UTC.
 */
export interface GateCommandPayload {
  readonly command_id: string;
  readonly action: typeof GATE_COMMAND_ACTION_OPEN_GATE;
  readonly relay_channel: number;
  readonly pulse_ms: number;
  readonly tenant_id: string;
  readonly device_code: string;
  readonly issued_at: string;
}

/** Resultado do relé comunicado pelo módulo no ack. */
export type GateAckStatus = 'relay_triggered' | 'rejected';

/**
 * Payload de ack (módulo -> backend, tópico `<prefix>/ack`).
 * `relay_triggered` = o relé fez o pulso (NÃO significa "portão
 * aberto" — só o sensor físico confirma isso, estágio
 * `physical_confirmation`); `rejected` = o módulo recusou o comando.
 * `relay_channel`/`pulse_ms`, quando presentes, têm de coincidir com
 * o `command_dispatch` — senão o ack é ignorado.
 */
export interface GateCommandAckPayload {
  readonly command_id: string;
  readonly status: GateAckStatus;
  readonly relay_channel?: number;
  readonly pulse_ms?: number;
  readonly executed_at?: string;
}
