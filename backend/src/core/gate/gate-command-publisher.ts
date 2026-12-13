import { randomBytes } from 'node:crypto';
import {
  Inject,
  Injectable,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import {
  GATE_ACK_SUBSCRIPTION_TOPIC,
  GATE_COMMAND_ACTION_OPEN_GATE,
  GATE_COMMAND_QOS,
  GATE_COMMAND_RETAIN,
  buildGateAckTopic,
  buildGateCommandTopic,
  buildGateTopicPrefix,
  parseGateAckTopic,
  type GateCommandAckPayload,
  type GateCommandPayload,
} from '@moravoz/shared-types';
import { connect as mqttConnect, type MqttClient } from 'mqtt';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';

/**
 * Ponto de publicação do comando de abertura do portão no broker MQTT.
 *
 * Contrato (fonte única em `packages/shared-types/src/mqtt.ts`, detalhe
 * operacional em `docs/architecture/gate-hardware.md`):
 * - tópico de comandos: `<mqtt_topic_prefix>/commands`, isto é,
 *   `moravoz/<tenantId>/devices/<deviceCode>/commands`;
 * - payload JSON: `{command_id, action: 'open_gate', relay_channel,
 *   pulse_ms, tenant_id, device_code, issued_at}`;
 * - QoS 1, sem retained; o `command_id` é o UUID de
 *   `gate_access_logs.command_id` e correlaciona o ack.
 * - ack do módulo em `<prefix>/ack`:
 *   `{command_id, status: 'relay_triggered' | 'rejected', ...}` — o
 *   backend subscreve `moravoz/+/devices/+/ack` e regista o estágio
 *   `device_ack` (ver `GateAckService`).
 *
 * Fail-safe por desenho: sem `MQTT_BROKER_URL` o publicador fica
 * desativado e devolve sempre `{published: false, reason:
 * 'mqtt_not_configured'}` — o `GateService` regista então o comando
 * como `device_offline` e nenhum portão abre (nunca se finge que
 * abriu). Com broker, uma falha de ligação/publicação devolve
 * `publish_failed` e o pedido continua a responder com o estado real.
 */
export interface GateCommand {
  readonly commandId: string;
  readonly tenantId: string;
  readonly deviceCode: string;
  readonly relayChannel: number;
  readonly pulseDurationMs: number;
  /**
   * Prefixo MQTT do módulo (`gate_devices.mqtt_topic_prefix`), fonte
   * de verdade do tópico. Quando ausente, deriva-se de
   * `tenantId`/`deviceCode` (o CHECK do banco impõe a mesma forma).
   */
  readonly topicPrefix?: string;
}

export interface GatePublishResult {
  readonly published: boolean;
  readonly reason: 'mqtt_not_configured' | 'dispatched' | 'publish_failed';
}

export const GATE_COMMAND_PUBLISHER_TOKEN = Symbol(
  'MORAVOZ_GATE_COMMAND_PUBLISHER',
);

export interface GateCommandPublisher {
  publishGateCommand(command: GateCommand): Promise<GatePublishResult>;
}

/** Ack de um módulo já validado (tópico + payload). */
export interface GateCommandAck {
  readonly tenantId: string;
  readonly deviceCode: string;
  readonly commandId: string;
  readonly status: GateCommandAckPayload['status'];
  readonly relayChannel: number | null;
  readonly pulseMs: number | null;
  readonly executedAt: string | null;
}

/**
 * Quem recebe os acks (o `GateAckService`, que os regista em
 * `gate_access_logs`). Nunca lança: um ack inválido é ignorado.
 */
export type GateCommandAckHandler = (
  ack: GateCommandAck,
) => Promise<void> | void;

export const GATE_COMMAND_ACK_HANDLER_TOKEN = Symbol(
  'MORAVOZ_GATE_COMMAND_ACK_HANDLER',
);

/** Tópico de comandos de um comando (prefixo da base ou derivado). */
export function gateCommandTopicFor(command: GateCommand): string {
  const prefix =
    command.topicPrefix ?? buildGateTopicPrefix(command.tenantId, command.deviceCode);
  return buildGateCommandTopic(prefix);
}

/** Tópico de acks de um comando (só para referência/testes). */
export function gateAckTopicFor(command: GateCommand): string {
  const prefix =
    command.topicPrefix ?? buildGateTopicPrefix(command.tenantId, command.deviceCode);
  return buildGateAckTopic(prefix);
}

/**
 * Monta o payload de comando (função pura, testável sem broker).
 * `issued_at` é ISO 8601 UTC do instante da publicação.
 */
export function buildGateCommandPayload(
  command: GateCommand,
): GateCommandPayload {
  return {
    command_id: command.commandId,
    action: GATE_COMMAND_ACTION_OPEN_GATE,
    relay_channel: command.relayChannel,
    pulse_ms: command.pulseDurationMs,
    tenant_id: command.tenantId,
    device_code: command.deviceCode,
    issued_at: new Date().toISOString(),
  };
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Valida um ack recebido (função pura): o tópico tem de ter a forma
 * `moravoz/<tenant>/devices/<device>/ack` e o payload tem de ser
 * JSON com `command_id` UUID e `status` válido. Qualquer desvio
 * devolve `null` (ack ignorado — no broker público de teste chegam
 * também acks de terceiros, que nunca podem escrever na nossa base).
 */
export function parseGateAckMessage(
  topic: string,
  raw: Buffer | string,
): GateCommandAck | null {
  const scope = parseGateAckTopic(topic);
  if (!scope || !UUID_REGEX.test(scope.tenantId)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const payload = parsed as Record<string, unknown>;
  const commandId = payload['command_id'];
  const status = payload['status'];
  if (typeof commandId !== 'string' || !UUID_REGEX.test(commandId)) {
    return null;
  }
  if (status !== 'relay_triggered' && status !== 'rejected') {
    return null;
  }
  const relayChannel = payload['relay_channel'];
  const pulseMs = payload['pulse_ms'];
  const executedAt = payload['executed_at'];
  return {
    tenantId: scope.tenantId,
    deviceCode: scope.deviceCode,
    commandId,
    status,
    relayChannel:
      typeof relayChannel === 'number' && Number.isInteger(relayChannel)
        ? relayChannel
        : null,
    pulseMs:
      typeof pulseMs === 'number' && Number.isInteger(pulseMs) ? pulseMs : null,
    executedAt: typeof executedAt === 'string' ? executedAt : null,
  };
}

/** Implementação sem broker: nunca publica, só regista a ausência. */
@Injectable()
export class DisabledGateCommandPublisher implements GateCommandPublisher {
  constructor(private readonly logger: SanitizedLoggerService) {}

  async publishGateCommand(command: GateCommand): Promise<GatePublishResult> {
    this.logger.warn(
      'GateCommandPublisher',
      'MQTT não configurado: comando de abertura do portão registrado apenas na auditoria, sem envio ao dispositivo.',
      {
        commandId: command.commandId,
        tenantId: command.tenantId,
        deviceCode: command.deviceCode,
      },
    );
    return { published: false, reason: 'mqtt_not_configured' };
  }
}

/**
 * Publicador MQTT real (pacote `mqtt`, MQTT 3.1.1 — a versão que as
 * bibliotecas de firmware ESP32/ESP8266 falam).
 *
 * - Um único cliente partilhado, criado à primeira publicação (o
 *   arranque nunca bloqueia nem falha por causa do broker); reconexão
 *   automática do `mqtt` (1 s) com `clean: true` e `resubscribe`.
 * - `mqtts://` com verificação TLS por omissão (`rejectUnauthorized`:
 *   o EMQX Cloud Serverless exige SNI, que o `mqtt.js` envia a
 *   partir do host do URL). `mqtt://` sem TLS só para o broker local
 *   de testes.
 * - Antes de publicar, subscreve (uma vez) `moravoz/+/devices/+/ack`
 *   com QoS 1, para o ack não se perder por chegar antes da
 *   subscrição.
 * - Publicar espera o PUBACK (QoS 1) até `MQTT_CONNECT_TIMEOUT_MS`
 *   (omissão 5 s); sem PUBACK, timeout ou erro de ligação, devolve
 *   `publish_failed` sem lançar — o pedido HTTP responde sempre.
 */
@Injectable()
export class MqttGateCommandPublisher
  implements GateCommandPublisher, OnModuleDestroy
{
  private client: MqttClient | null = null;
  private clientPromise: Promise<MqttClient | null> | null = null;
  private ackSubscribed = false;
  private testClient: MqttClient | null = null;
  private ackHandler: GateCommandAckHandler | null;

  constructor(
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
    @Optional()
    @Inject(GATE_COMMAND_ACK_HANDLER_TOKEN)
    ackHandler?: GateCommandAckHandler | null,
  ) {
    this.ackHandler = ackHandler ?? null;
  }

  /** Apenas para testes: injeta um cliente MQTT falso (sem broker). */
  setClientForTests(client: MqttClient | null): void {
    this.testClient = client;
    this.client = null;
    this.clientPromise = null;
    this.ackSubscribed = false;
  }

  /** Apenas para testes / wiring: substitui o recetor de acks. */
  setAckHandler(handler: GateCommandAckHandler | null): void {
    this.ackHandler = handler;
  }

  /** Há broker configurado. */
  isEnabled(): boolean {
    return this.configService.mqtt.enabled;
  }

  /** O cliente está ligado ao broker neste momento. */
  isConnected(): boolean {
    return this.client?.connected === true;
  }

  async publishGateCommand(command: GateCommand): Promise<GatePublishResult> {
    const mqtt = this.configService.mqtt;
    if (!mqtt.enabled || !mqtt.brokerUrl) {
      this.logger.warn(
        'GateCommandPublisher',
        'MQTT não configurado: comando de abertura do portão registrado apenas na auditoria, sem envio ao dispositivo.',
        {
          commandId: command.commandId,
          tenantId: command.tenantId,
          deviceCode: command.deviceCode,
        },
      );
      return { published: false, reason: 'mqtt_not_configured' };
    }
    try {
      const client = await this.ensureConnected();
      if (!client || !client.connected) {
        this.logger.warn(
          'GateCommandPublisher',
          'Sem conexão com o broker MQTT: comando registrado apenas na auditoria.',
          {
            commandId: command.commandId,
            tenantId: command.tenantId,
            deviceCode: command.deviceCode,
          },
        );
        return { published: false, reason: 'publish_failed' };
      }
      await this.ensureAckSubscribed(client);
      const topic = gateCommandTopicFor(command);
      const payload = JSON.stringify(buildGateCommandPayload(command));
      await this.publishWithTimeout(client, topic, payload, mqtt.connectTimeoutMs);
      this.logger.info(
        'GateCommandPublisher',
        'Comando de abertura do portão enviado ao broker MQTT.',
        {
          commandId: command.commandId,
          tenantId: command.tenantId,
          deviceCode: command.deviceCode,
          topic,
        },
      );
      return { published: true, reason: 'dispatched' };
    } catch {
      this.logger.warn(
        'GateCommandPublisher',
        'Falha ao publicar o comando no broker MQTT: comando registrado apenas na auditoria.',
        {
          commandId: command.commandId,
          tenantId: command.tenantId,
          deviceCode: command.deviceCode,
        },
      );
      return { published: false, reason: 'publish_failed' };
    }
  }

  async onModuleDestroy(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.clientPromise = null;
    this.ackSubscribed = false;
    if (client) {
      try {
        client.end(true);
      } catch {
        // Encerramento best-effort: nada a fazer se já estiver fechado.
      }
    }
  }

  /**
   * Liga (ou reutiliza) o cliente. A espera pela ligação tem timeout
   * (`MQTT_CONNECT_TIMEOUT_MS`); sem ligação nesse prazo, devolve
   * `null` em vez de lançar — a reconexão automática continua em
   * segundo plano para a próxima publicação.
   */
  private async ensureConnected(): Promise<MqttClient | null> {
    if (this.client?.connected) {
      return this.client;
    }
    if (!this.clientPromise) {
      this.clientPromise = this.createClient();
    }
    const client = await this.clientPromise;
    if (!client) {
      this.clientPromise = null;
      return null;
    }
    if (client.connected) {
      return client;
    }
    const connected = await this.waitForConnect(
      client,
      this.configService.mqtt.connectTimeoutMs,
    );
    if (!connected) {
      return null;
    }
    return client;
  }

  private async createClient(): Promise<MqttClient | null> {
    const mqtt = this.configService.mqtt;
    if (!mqtt.brokerUrl) {
      return null;
    }
    if (this.testClient) {
      const injected = this.testClient;
      this.attachClientHandlers(injected);
      this.client = injected;
      return injected;
    }
    const clientId = `${mqtt.clientIdPrefix}-${randomBytes(4).toString('hex')}`;
    const client = mqttConnect(mqtt.brokerUrl, {
      clientId,
      username: mqtt.username ?? undefined,
      password: mqtt.password ?? undefined,
      protocolVersion: 4,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 1000,
      connectTimeout: mqtt.connectTimeoutMs,
      resubscribe: true,
    });
    this.attachClientHandlers(client);
    this.client = client;
    return client;
  }

  private attachClientHandlers(client: MqttClient): void {
    client.on('connect', () => {
      this.ackSubscribed = false;
      this.logger.info('GateCommandPublisher', 'Ligado ao broker MQTT.', {});
      void this.ensureAckSubscribed(client).catch(() => undefined);
    });
    client.on('reconnect', () => {
      this.logger.info(
        'GateCommandPublisher',
        'Reconectando ao broker MQTT.',
        {},
      );
    });
    client.on('offline', () => {
      this.logger.warn(
        'GateCommandPublisher',
        'Broker MQTT offline: os comandos ficam registrados como device_offline até reconectar.',
        {},
      );
    });
    client.on('close', () => {
      this.ackSubscribed = false;
    });
    // Sem este listener, um 'error' do socket derrubava o processo.
    client.on('error', (error: Error) => {
      this.logger.warn('GateCommandPublisher', 'Erro do cliente MQTT.', {
        error: error.message,
      });
    });
    client.on('message', (topic: string, payload: Buffer) => {
      void this.handleAckMessage(topic, payload);
    });
  }

  private waitForConnect(
    client: MqttClient,
    timeoutMs: number,
  ): Promise<boolean> {
    if (client.connected) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      const onConnect = (): void => {
        cleanup();
        resolve(true);
      };
      const onError = (): void => {
        // Erro transitório: a reconexão automática continua; só o
        // timeout decide o fracasso desta publicação.
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        client.removeListener('connect', onConnect);
        client.removeListener('error', onError);
      };
      client.once('connect', onConnect);
      client.once('error', onError);
    });
  }

  private async ensureAckSubscribed(client: MqttClient): Promise<void> {
    if (this.ackSubscribed || !client.connected) {
      return;
    }
    try {
      await this.subscribeWithTimeout(
        client,
        GATE_ACK_SUBSCRIPTION_TOPIC,
        this.configService.mqtt.connectTimeoutMs,
      );
      this.ackSubscribed = true;
    } catch {
      // Publicar continua a funcionar sem a subscrição; só os acks
      // se perdem até à próxima (re)ligação.
      this.logger.warn(
        'GateCommandPublisher',
        'Não foi possível subscrever os acks do portão: o comando segue sem confirmação do módulo.',
        {},
      );
    }
  }

  private publishWithTimeout(
    client: MqttClient,
    topic: string,
    payload: string,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timeout da publicação MQTT (sem PUBACK).'));
        }
      }, timeoutMs);
      try {
        client.publish(
          topic,
          payload,
          { qos: GATE_COMMAND_QOS, retain: GATE_COMMAND_RETAIN },
          (error?: Error) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          },
        );
      } catch (error) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error as Error);
        }
      }
    });
  }

  private subscribeWithTimeout(
    client: MqttClient,
    topic: string,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timeout da subscrição MQTT.'));
        }
      }, timeoutMs);
      try {
        client.subscribe(
          topic,
          { qos: GATE_COMMAND_QOS },
          (error?: Error | null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          },
        );
      } catch (error) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error as Error);
        }
      }
    });
  }

  private async handleAckMessage(
    topic: string,
    raw: Buffer,
  ): Promise<void> {
    const ack = parseGateAckMessage(topic, raw);
    if (!ack) {
      // Tópico ou payload inválido (inclui acks de terceiros no
      // broker público de teste): ignorar sem escrever nada.
      return;
    }
    if (!this.ackHandler) {
      this.logger.info(
        'GateCommandPublisher',
        'Ack do portão recebido sem receptor registrado (ignorado).',
        { commandId: ack.commandId, tenantId: ack.tenantId },
      );
      return;
    }
    try {
      await this.ackHandler(ack);
    } catch {
      this.logger.warn(
        'GateCommandPublisher',
        'Falha ao registrar o ack do portão (o comando já foi enviado).',
        { commandId: ack.commandId, tenantId: ack.tenantId },
      );
    }
  }
}
