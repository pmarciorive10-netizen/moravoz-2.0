import type { TenantId } from './tenancy';

/**
 * Convenções estruturais para comunicação MQTT com TLS.
 * Nenhuma conexão real ou integração com módulos físicos existe nesta etapa.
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
