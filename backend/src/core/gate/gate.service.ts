import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-session.service';
import type {
  MembershipRole,
  VerifiedAuthSession,
} from '../auth/auth.types';
import { DatabaseAccessService } from '../database/database-access.service';
import type { QueryExecutor } from '../database/database.types';
import {
  GATE_COMMAND_PUBLISHER_TOKEN,
  type GateCommandPublisher,
} from './gate-command-publisher';
import { TuyaGateCommandService } from './tuya-gate-command.service';
import type { TuyaPulseReason } from './tuya-gate-command.service';
import {
  resolveGateOnlineState,
  TUYA_PRESENCE_CACHE_TTL_MS,
  TuyaPresenceService,
  type GateOnlineState,
} from './tuya-presence.service';

/** Papéis que podem pedir a abertura do portão em qualquer imóvel. */
export const GATE_OPEN_ROLES: readonly MembershipRole[] = [
  'resident_owner',
  'resident',
  'syndic',
  'doorman',
] as const;

/**
 * Quem pode abrir o portão (`POST /gate/open`).
 *
 * Regra base: `GATE_OPEN_ROLES`. Exceção decidida por Marcio em
 * 2026-12-13 ("coloca o botão Abrir Portão para o gestor"): o
 * `org_admin` pode abrir SOMENTE quando o imóvel é uma casa de
 * temporada (`seasonal_house`) — ele é o gestor da casa, já gere as
 * senhas dos hóspedes e pode precisar abrir para uma entrega ou
 * emergência sem estar no local. O `org_admin` de condomínio ou
 * residência continua SEM permissão: a decisão foi no contexto da
 * casa de temporada e não se alarga em silêncio. Sem o tipo do
 * imóvel (`organizationType` ausente/`null`), `org_admin` é negado
 * — quem chama tem de provar o tipo a partir da base, nunca do
 * cliente.
 */
export function canOpenGate(
  role: MembershipRole,
  organizationType?: string | null,
): boolean {
  if ((GATE_OPEN_ROLES as readonly string[]).includes(role)) {
    return true;
  }
  return role === 'org_admin' && organizationType === 'seasonal_house';
}

/** Origens de comando aceites pela auditoria (`gate_access_logs`). */
export type GateTriggerSource =
  | 'call_session'
  | 'web_admin'
  | 'resident_app'
  | 'guest_access_code'
  | 'guest_link'
  // Reconhecimento facial no terminal da entrada (migration 0026):
  // o ator na auditoria é a pessoa reconhecida, não o login do
  // terminal — a autorização é o cadastro facial ativo +
  // reconhecimento, não o papel de quem está logado no terminal.
  | 'facial_terminal'
  // Teste de portão do instalador/administrador (polimento item 4):
  // o vocabulário já existia no CHECK desde a 0002, por isso o
  // teste distingue-se na auditoria de comandos sem migration.
  | 'system_test';

/**
 * Cooldown do teste de portão por módulo: um teste de cada vez e
 * no máximo um a cada 10 s por módulo — evita pulsos repetidos por
 * cliques duplos e martelar a nuvem Tuya/broker. Em memória (uma
 * réplica, como os outros limitadores); reiniciar limpa.
 */
export const GATE_TEST_COOLDOWN_MS = 10_000;

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Resultado de `POST /gate/open` (o que a API devolve). */
export interface GateOpenResult {
  readonly commandId: string;
  readonly gateDeviceId: string;
  readonly deviceCode: string;
  /** Nome humano do módulo que recebeu o comando (seletor multi-portão). */
  readonly deviceName: string;
  /**
   * Provedor do dispositivo (`mqtt` = ESP32; `tuya` = EWS 222 via
   * Tuya Cloud). O caminho de envio depende dele — ver
   * `dispatchCommand`.
   */
  readonly provider: 'mqtt' | 'tuya';
  /**
   * `dispatched` quando o comando foi aceite pelo meio de envio
   * (PUBACK do broker MQTT, ou aceitação pela nuvem Tuya);
   * `device_offline` nos outros casos. Em nenhum dos casos se finge
   * que o portão abriu — e no caso Tuya, `dispatched` significa SÓ
   * que a nuvem aceitou ligar e desligar o canal, não que o relé
   * executou (ver a mensagem da resposta).
   */
  readonly status: 'device_offline' | 'dispatched';
  readonly result: 'device_offline' | 'dispatched';
  readonly resultCode:
    | 'device_offline_no_mqtt'
    | 'mqtt_publish_failed'
    | 'tuya_not_configured'
    | 'tuya_device_offline'
    | 'tuya_device_not_found'
    | 'tuya_request_failed'
    | 'tuya_auth_failed'
    | 'tuya_service_expired'
    | 'pulse_failed'
    | null;
  /**
   * Estado online do módulo na nuvem Tuya no momento do comando
   * (`tuya` apenas; `null` quando desconhecido ou quando o provedor
   * é `mqtt` — o MQTT não tem este sinal).
   */
  readonly deviceOnline: boolean | null;
  readonly callSessionId: string | null;
  readonly message: string;
}

/** Resultado de um teste de portão (`system_test`): o mesmo do comando, marcado. */
export interface GateTestResult extends GateOpenResult {
  readonly test: true;
}

interface GateDeviceRow {
  readonly id: string;
  readonly name?: string;
  readonly device_code: string;
  readonly relay_channel: number;
  readonly pulse_duration_ms: number;
  readonly mqtt_topic_prefix: string;
  readonly provider: string;
  readonly tuya_device_id: string | null;
  readonly tuya_switch_code: string | null;
  readonly status: string;
}

/** Linha de `gate_devices` para `GET /gate/devices`. */
interface GateDeviceListRow {
  readonly id: string;
  readonly name: string;
  readonly device_code: string;
  readonly provider: string;
  readonly tuya_device_id: string | null;
  readonly tuya_switch_code?: string | null;
  readonly activation_type?: string | null;
  readonly relay_channel?: number | string | null;
  readonly pulse_duration_ms?: number | string | null;
  readonly wifi_ssid?: string | null;
  readonly status: string;
  readonly last_seen_at: string | Date | null;
}

/**
 * Módulo do portão com estado online (o que `GET /gate/devices`
 * devolve). A regra é a de `resolveGateOnlineState`: MQTT pela
 * presença do ack (`last_seen_at` nos últimos 5 minutos); Tuya pelo
 * estado real na nuvem (com cache — ver `TuyaPresenceService`), com
 * `unknown` quando a nuvem não responde e não há prova recente de
 * vida. Antes, um módulo Tuya aparecia sempre offline porque nunca
 * recebe ack nem atualiza `last_seen_at`. `online` (booleano) mantém
 * a compatibilidade com apps antigos: é `onlineState === 'online'`.
 */
export interface GateDeviceView {
  readonly id: string;
  readonly name: string;
  readonly deviceCode: string;
  readonly provider: 'mqtt' | 'tuya';
  readonly status: string;
  readonly online: boolean;
  readonly onlineState: GateOnlineState;
  readonly lastSeenAt: string | null;
  /**
   * Campos editáveis do módulo (formulário de edição do painel de
   * gestão, item 4). `null` só em linhas de teste sem as colunas —
   * na base são sempre preenchidos. A identidade do hardware
   * (device id Tuya/hardware_uid/código) NÃO vai aqui: não se
   * edita pelo painel do imóvel.
   */
  readonly tuyaSwitchCode: string | null;
  readonly activationType: string | null;
  readonly relayChannel: number | null;
  readonly pulseDurationMs: number | null;
  readonly wifiSsid: string | null;
}

/**
 * Mensagens honestas para cada falha do caminho Tuya (o `result_code`
 * vai na auditoria; a mensagem vai na resposta — nenhuma finge que o
 * portão abriu).
 */
const TUYA_RESULT_MESSAGES: Record<TuyaPulseReason, string> = {
  tuya_not_configured:
    'A integração Tuya não está configurada no backend (TUYA_ACCESS_ID/TUYA_ACCESS_SECRET): o comando foi registrado na auditoria, mas o portão não abriu.',
  tuya_device_offline:
    'O módulo Tuya está offline na nuvem: o comando foi registrado na auditoria, mas o portão não abriu.',
  tuya_device_not_found:
    'O módulo Tuya não foi encontrado no projeto da nuvem Tuya: o comando foi registrado na auditoria, mas o portão não abriu.',
  tuya_request_failed:
    'Não foi possível falar com a nuvem Tuya: o comando foi registrado na auditoria, mas o portão não abriu.',
  tuya_auth_failed:
    'A nuvem Tuya recusou a autenticação (Access ID/Secret inválidos ou token expirado): o comando foi registrado na auditoria, mas o portão não abriu.',
  tuya_service_expired:
    'A assinatura IoT Core da Tuya expirou (o trial precisa ser renovado no console da Tuya): o comando foi registrado na auditoria, mas o portão não abriu.',
  pulse_failed:
    'O pulso Tuya não se completou (o canal pode ter ficado ligado — desligue-o no app Izy/Mibo Smart): o comando foi registrado na auditoria.',
};

interface CallGateRow {
  readonly qr_call_point_id: string;
  readonly default_gate_device_id: string | null;
  readonly status: string;
  readonly answered_by_user_id: string | null;
}

/**
 * Abertura do portão (estágio `command_dispatch` da auditoria).
 *
 * - Só papéis com permissão (`resident_owner`, `resident`, `syndic`,
 *   `doorman` — e o `org_admin` apenas em casa de temporada, ver
 *   `canOpenGate`) e com vínculo ativo no imóvel; os outros recebem
 *   403. A sessão é validada no banco pelo caminho compatível com o
 *   Neon (`AuthSessionService.withNeonValidatedSession`).
 * - Quando o pedido vem de uma chamada (`callSessionId`), a chamada
 *   tem de existir no condomínio, estar `answered` ou `ended` e ter
 *   sido atendida por quem pede — a mesma regra que o trigger de
 *   `gate_access_logs` exige para um `dispatched`. O dispositivo
 *   usado é o predefinido do ponto QR dessa chamada, ou o primeiro
 *   dispositivo do condomínio quando o ponto não tem nenhum — e um
 *   predefinido revogado é ignorado e cai para o primeiro dispositivo.
 * - Seletor multi-portão: um `gateDeviceId` explícito (escolha humana
 *   no app/painel) ganha do predefinido do ponto QR, com ou sem
 *   chamada. Tem de ser um módulo ATIVO do condomínio da sessão:
 *   id de outro imóvel (ou malformado) responde 404 sem revelar se
 *   existe; módulo conhecido mas não ativo (provisioning/maintenance/
 *   disabled/revoked) responde 409. Sem `gateDeviceId`, o
 *   comportamento é exatamente o de sempre (apps antigos incluídos).
 * - Sem chamada, a origem é `web_admin`/`resident_app` e usa-se o
 *   dispositivo indicado (`gateDeviceId`) ou o primeiro do condomínio.
 * - O comando é enviado pelo provedor do dispositivo
 *   (`gate_devices.provider`, migration 0016): `mqtt` publica pelo
 *   `GateCommandPublisher` (MQTT real quando há broker configurado;
 *   sem broker, a implementação desativada) e `tuya` dispara o pulso
 *   pela Tuya Cloud API (`TuyaGateCommandService`). Sem meio de envio,
 *   o comando fica registado na auditoria append-only como
 *   `device_offline` e NENHUM portão abre. A resposta diz isso com
 *   clareza — nunca se devolve `dispatched` sem o meio de envio
 *   confirmar; no caso Tuya, `dispatched` significa só que a nuvem
 *   aceitou o comando, não que o relé executou.
 */
@Injectable()
export class GateService {
  /** Último teste por `tenantId:deviceId` (cooldown, ver acima). */
  private readonly lastTestAtByDevice = new Map<string, number>();

  constructor(
    private readonly databaseAccessService: DatabaseAccessService,
    private readonly authSessionService: AuthSessionService,
    @Inject(GATE_COMMAND_PUBLISHER_TOKEN)
    private readonly gateCommandPublisher: GateCommandPublisher,
    private readonly tuyaGateCommandService: TuyaGateCommandService,
    private readonly tuyaPresenceService: TuyaPresenceService,
  ) {}

  async openGate(
    rawToken: string,
    body: unknown,
  ): Promise<GateOpenResult> {
    const { gateDeviceId, callSessionId } = (body ?? {}) as {
      gateDeviceId?: unknown;
      callSessionId?: unknown;
    };
    if (
      (gateDeviceId !== undefined && typeof gateDeviceId !== 'string') ||
      (callSessionId !== undefined && typeof callSessionId !== 'string')
    ) {
      throw new ConflictException('Pedido de abertura do portão inválido.');
    }
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        // O gestor (`org_admin`) só abre em casa de temporada: o
        // tipo do imóvel vem da base (tenant da sessão), nunca do
        // pedido. Para os papéis base nem se consulta.
        let organizationType: string | null = null;
        if (session.role === 'org_admin') {
          const orgResult = await executor.query(
            `-- gate:organization-type
             SELECT organization_type
               FROM moravoz_core.organizations
              WHERE id = $1`,
            [session.tenantId],
          );
          const orgRow = orgResult.rows[0] as
            | { organization_type?: unknown }
            | undefined;
          organizationType =
            typeof orgRow?.organization_type === 'string'
              ? orgRow.organization_type
              : null;
        }
        if (!canOpenGate(session.role, organizationType)) {
          throw new ForbiddenException(
            'O seu papel não permite abrir o portão.',
          );
        }
        const membershipId = await this.findActiveMembershipId(
          executor,
          session,
        );
        const device = await this.resolveDevice(
          executor,
          session.tenantId,
          session.userId,
          gateDeviceId,
          callSessionId,
        );
        // Sem chamada, a origem depende de quem pede: o morador abre
        // pelo app (`resident_app`); o painel do dono/síndico/porteiro
        // usa `web_admin`. A auditoria (`validate_gate_access_log_insert`)
        // REJEITA `web_admin` com papel de morador quando o pulso tem
        // sucesso — sem isto, o botão do portão no app do morador devolvia
        // 500 sempre que o portão abria de facto (2026-12-09, Casa LL).
        // O gestor da casa de temporada (`org_admin`, só chega aqui
        // em `seasonal_house`) abre pelo botão do aplicativo — o
        // painel web não tem botão de portão para ele — por isso a
        // origem é `resident_app` (o trigger da auditoria aceita
        // `org_admin` nessa origem desde a 0002). O ator continua
        // identificado pelo vínculo na auditoria.
        const triggerSource = callSessionId
          ? 'call_session'
          : session.role === 'resident' ||
              session.role === 'resident_owner' ||
              session.role === 'dependent' ||
              session.role === 'org_admin'
            ? 'resident_app'
            : 'web_admin';
        return this.dispatchCommand(executor, {
          tenantId: session.tenantId,
          device: device.row,
          triggerSource,
          triggeredByUserId: session.userId,
          triggeredByMembershipId: membershipId,
          callSessionId: callSessionId ?? null,
          qrCallPointId: device.qrCallPointId,
        });
      },
    );
  }

  /**
   * Lista os módulos do portão do condomínio, só leitura, com o estado
   * online de cada um (`GET /gate/devices`).
   *
   * Só exige sessão de tenant válida (qualquer membro autenticado pode
   * VER o estado); abrir o portão continua a exigir os papéis de
   * `openGate`. Módulos revogados (remoção suave) não aparecem — a
   * mesma regra da listagem do painel do dono.
   */
  async listDevices(rawToken: string): Promise<GateDeviceView[]> {
    return this.authSessionService.withNeonValidatedSession(
      rawToken,
      async (executor, session: VerifiedAuthSession) => {
        const result = await executor.query(
          `-- gate:list-devices
           SELECT id, name, device_code, provider, tuya_device_id,
                  tuya_switch_code, activation_type, relay_channel,
                  pulse_duration_ms, wifi_ssid, status, last_seen_at
             FROM moravoz_core.gate_devices
            WHERE tenant_id = $1
              AND status <> 'revoked'
            ORDER BY created_at ASC`,
          [session.tenantId],
        );
        const rows = result.rows as GateDeviceListRow[];
        // Presença Tuya em paralelo (com cache de 20 s no serviço —
        // refreshes do app não martelam a API Tuya). Só módulos Tuya
        // ativos precisam da nuvem; MQTT resolve pelo last_seen_at.
        const tuyaOnlineByDeviceId = new Map<string, boolean | null>();
        await Promise.all(
          rows
            .filter(
              (row) =>
                row.provider === 'tuya' &&
                row.status === 'active' &&
                row.tuya_device_id !== null,
            )
            .map(async (row) => {
              const online =
                (await this.tuyaPresenceService?.getOnlineState(
                  row.tuya_device_id as string,
                )) ?? null;
              tuyaOnlineByDeviceId.set(row.id, online);
            }),
        );
        const views: GateDeviceView[] = [];
        for (const row of rows) {
          const provider = row.provider === 'tuya' ? 'tuya' : 'mqtt';
          let lastSeenAt =
            row.last_seen_at === null ? null : toIso(row.last_seen_at);
          const tuyaOnline = tuyaOnlineByDeviceId.get(row.id) ?? null;
          if (provider === 'tuya' && tuyaOnline === true) {
            // A nuvem acabou de confirmar o módulo vivo: regista o
            // last_seen_at (o equivalente Tuya do ack MQTT) para os
            // painéis web, que leem essa coluna, também o mostrarem
            // online. Só quando está velho/ausente, para a listagem
            // não escrever a cada refresh.
            const stale =
              lastSeenAt === null ||
              Date.now() - new Date(lastSeenAt).getTime() >=
                TUYA_PRESENCE_CACHE_TTL_MS;
            if (stale) {
              await executor.query(
                `-- gate:mark-tuya-device-seen
                 UPDATE moravoz_core.gate_devices
                    SET last_seen_at = pg_catalog.now()
                  WHERE tenant_id = $1
                    AND id = $2`,
                [session.tenantId, row.id],
              );
              lastSeenAt = new Date().toISOString();
            }
          }
          const onlineState = resolveGateOnlineState({
            status: row.status,
            provider,
            lastSeenAt,
            tuyaOnline,
          });
          views.push({
            id: row.id,
            name: row.name,
            deviceCode: row.device_code,
            provider,
            status: row.status,
            online: onlineState === 'online',
            onlineState,
            lastSeenAt,
            tuyaSwitchCode: row.tuya_switch_code ?? null,
            activationType: row.activation_type ?? null,
            relayChannel:
              row.relay_channel === null || row.relay_channel === undefined
                ? null
                : Number(row.relay_channel),
            pulseDurationMs:
              row.pulse_duration_ms === null ||
              row.pulse_duration_ms === undefined
                ? null
                : Number(row.pulse_duration_ms),
            wifiSsid: row.wifi_ssid ?? null,
          });
        }
        return views;
      },
    );
  }

  /**
   * Teste de portão (polimento item 4): pulsa UM módulo explícito
   * para o instalador/administrador confirmar a instalação, sem
   * chamada nem efeitos de sessão de chamada.
   *
   * Quem pode: a autorização é do chamador — o painel do imóvel
   * (`withTenantAdminSession`: org_admin/syndic/technician, com o
   * vínculo do ator) e o painel do dono (`withOwnerValidatedSession`,
   * sem vínculo: o ator fica na auditoria de gestão, e o comando
   * vai sem membership, como os comandos anónimos). Morador e
   * porteiro nunca chegam aqui: não gerem módulos.
   *
   * Isolamento: o módulo é procurado DENTRO do tenant indicado
   * (sessão do imóvel ou imóvel do painel do dono) — id de outro
   * imóvel ou malformado responde 404, sem revelar se existe.
   * Estados testáveis: `active` e `provisioning` (testar antes de
   * ativar é o caso de uso da instalação); `maintenance`/
   * `disabled`/`revoked` respondem 409 e NÃO pulsam.
   *
   * Auditoria: o comando entra em `gate_access_logs` com origem
   * `system_test` (vocabulário existente, sem migration) pelo
   * mesmo `dispatchCommand` da abertura normal — resultado
   * honesto `dispatched`/`device_offline` com o mesmo
   * `resultCode`. O chamador regista ainda a ação de gestão
   * (`gate_device_updated` com «Teste de portão: …» nos detalhes)
   * na mesma transação.
   *
   * Cooldown: um teste por módulo a cada `GATE_TEST_COOLDOWN_MS`;
   * dentro da janela responde 429 sem pulsar nem auditar comando.
   */
  async dispatchTestCommand(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      gateDeviceId: string;
      triggeredByUserId: string | null;
      triggeredByMembershipId: string | null;
    },
  ): Promise<GateTestResult> {
    const device = await this.resolveTestDevice(
      executor,
      input.tenantId,
      input.gateDeviceId,
    );
    const cooldownKey = `${input.tenantId}:${device.id}`;
    const now = Date.now();
    const lastTestAt = this.lastTestAtByDevice.get(cooldownKey);
    if (
      lastTestAt !== undefined &&
      now - lastTestAt < GATE_TEST_COOLDOWN_MS
    ) {
      throw new HttpException(
        'Aguarde alguns segundos antes de testar este módulo outra vez.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.lastTestAtByDevice.set(cooldownKey, now);
    const result = await this.dispatchCommand(executor, {
      tenantId: input.tenantId,
      device,
      triggerSource: 'system_test',
      triggeredByUserId: input.triggeredByUserId,
      triggeredByMembershipId: input.triggeredByMembershipId,
      callSessionId: null,
      qrCallPointId: null,
    });
    return { ...result, test: true };
  }

  /**
   * Módulo explícito do teste: dentro do tenant, `active` ou
   * `provisioning`. Outro imóvel/malformado/inexistente: 404.
   * Conhecido mas não testável: 409.
   */
  private async resolveTestDevice(
    executor: QueryExecutor,
    tenantId: string,
    gateDeviceId: string,
  ): Promise<GateDeviceRow> {
    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(gateDeviceId)) {
      throw new NotFoundException('Módulo de portão não encontrado.');
    }
    const result = await executor.query(
      `-- gate:test-device
       SELECT id, name, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix,
              provider, tuya_device_id, tuya_switch_code, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND id = $2`,
      [tenantId, gateDeviceId],
    );
    const device = result.rows[0] as GateDeviceRow | undefined;
    if (!device) {
      throw new NotFoundException('Módulo de portão não encontrado.');
    }
    if (device.status !== 'active' && device.status !== 'provisioning') {
      throw new ConflictException(
        'Este módulo não pode ser testado neste estado. Ative o módulo e tente novamente.',
      );
    }
    return device;
  }

  /**
   * Despacha um comando de abertura por senha da casa de temporada
   * (`POST /guest/access-code/open`, origem `guest_access_code`).
   *
   * É o MESMO caminho de `openGate` — primeiro dispositivo do
   * condomínio, publicação pelo `GateCommandPublisher` e registo em
   * `gate_access_logs` — mas sem sessão nem ator: o hóspede é anónimo
   * e a senha já foi validada pelo chamador (`AccessCodeService`).
   * Sem dispositivo configurado, responde 409 como `openGate`; sem
   * hardware ligado, o resultado honesto é `device_offline`.
   */
  async dispatchGuestAccessCodeCommand(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateOpenResult> {
    const device = await this.resolveFirstDevice(executor, tenantId);
    return this.dispatchCommand(executor, {
      tenantId,
      device,
      triggerSource: 'guest_access_code',
      triggeredByUserId: null,
      triggeredByMembershipId: null,
      callSessionId: null,
      qrCallPointId: null,
    });
  }

  /**
   * Despacha um comando de abertura por link de convidado
   * (`POST /guest/links/:token/open`, origem `guest_link`).
   *
   * É o MESMO caminho de `openGate` — primeiro dispositivo do
   * condomínio, publicação pelo `GateCommandPublisher` e registo em
   * `gate_access_logs` — mas sem sessão nem ator: o visitante é
   * anónimo e o link já foi validado pelo chamador
   * (`GuestLinkService`). Sem dispositivo configurado, responde 409
   * como `openGate`; sem hardware ligado, o resultado honesto é
   * `device_offline`.
   */
  async dispatchGuestLinkCommand(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateOpenResult> {
    const device = await this.resolveFirstDevice(executor, tenantId);
    return this.dispatchCommand(executor, {
      tenantId,
      device,
      triggerSource: 'guest_link',
      triggeredByUserId: null,
      triggeredByMembershipId: null,
      callSessionId: null,
      qrCallPointId: null,
    });
  }

  /**
   * Despacha um comando de abertura por reconhecimento facial
   * (`POST /facial/terminal/open`, origem `facial_terminal`).
   *
   * É o MESMO caminho de `openGate` — módulo indicado
   * (`gateDeviceId`, tem de ser ativo do tenant: outro imóvel ou
   * malformado responde 404, inativo responde 409) ou o primeiro
   * módulo do imóvel — mas a autorização NÃO vem do papel do login
   * do terminal: o chamador (`FacialService`) já validou cadastro
   * facial ativo/válido, score e vínculo ativo da pessoa
   * reconhecida, que é o ator registado na auditoria. Por isso
   * `canOpenGate` não se aplica aqui e não foi alterado. Sem
   * módulo configurado, responde 409 como `openGate`; sem hardware
   * ligado, o resultado honesto é `device_offline`.
   */
  async dispatchFacialTerminalCommand(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      gateDeviceId: string | null;
      triggeredByUserId: string;
      triggeredByMembershipId: string;
    },
  ): Promise<GateOpenResult> {
    const device =
      input.gateDeviceId !== null
        ? await this.resolveExplicitDevice(
            executor,
            input.tenantId,
            input.gateDeviceId,
          )
        : await this.resolveFirstDevice(executor, input.tenantId);
    return this.dispatchCommand(executor, {
      tenantId: input.tenantId,
      device,
      triggerSource: 'facial_terminal',
      triggeredByUserId: input.triggeredByUserId,
      triggeredByMembershipId: input.triggeredByMembershipId,
      callSessionId: null,
      qrCallPointId: null,
    });
  }

  /**
   * Publica o comando e regista o estágio `command_dispatch` na
   * auditoria append-only. Partilhado por `openGate`, pela abertura
   * por senha e pela abertura por link: a única diferença é a origem
   * e o ator.
   *
   * O meio de envio depende do provedor do dispositivo
   * (`gate_devices.provider`, migration 0016):
   * - `mqtt` (ESP32): o caminho de sempre — `GateCommandPublisher`
   *   publica no tópico do módulo e espera o PUBACK.
   * - `tuya` (EWS 222): `TuyaGateCommandService.pulseGateCommand`
   *   liga o canal, espera o pulso e desliga-o pela Tuya Cloud API.
   *   `dispatched` aqui significa SÓ que a nuvem aceitou ligar e
   *   desligar — não que o relé executou (ver `gate-tuya.md`).
   */
  private async dispatchCommand(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      device: GateDeviceRow;
      triggerSource: GateTriggerSource;
      triggeredByUserId: string | null;
      triggeredByMembershipId: string | null;
      callSessionId: string | null;
      qrCallPointId: string | null;
    },
  ): Promise<GateOpenResult> {
    const commandId = randomUUID();
    if (input.device.provider === 'tuya') {
      return this.dispatchTuyaCommand(executor, input, commandId);
    }
    const publish = await this.gateCommandPublisher.publishGateCommand({
      commandId,
      tenantId: input.tenantId,
      deviceCode: input.device.device_code,
      relayChannel: input.device.relay_channel,
      pulseDurationMs: input.device.pulse_duration_ms,
      topicPrefix: input.device.mqtt_topic_prefix,
    });
    // Sem broker, o resultado honesto é `device_offline`: o comando
    // fica auditado, mas nada foi enviado ao dispositivo. Com broker
    // mas falha de publicação, o motivo fica no `result_code`.
    const result = publish.published ? 'dispatched' : 'device_offline';
    const resultCode = publish.published
      ? null
      : publish.reason === 'publish_failed'
        ? 'mqtt_publish_failed'
        : 'device_offline_no_mqtt';
    await this.insertDispatchAudit(executor, input, commandId, result, resultCode);
    return {
      commandId,
      gateDeviceId: input.device.id,
      deviceCode: input.device.device_code,
      deviceName: input.device.name ?? input.device.device_code,
      provider: 'mqtt',
      status: result,
      result,
      resultCode,
      deviceOnline: null,
      callSessionId: input.callSessionId,
      message: publish.published
        ? 'Comando enviado ao dispositivo do portão.'
        : publish.reason === 'publish_failed'
          ? 'Não foi possível enviar o comando ao dispositivo do portão: o comando foi registrado na auditoria, mas o portão não abriu.'
          : 'Nenhum dispositivo de portão conectado: o comando foi registrado na auditoria, mas o portão não abriu.',
    };
  }

  /**
   * Despacha um comando de abertura por Tuya Cloud (EWS 222).
   *
   * O CHECK `chk_gate_devices_tuya_fields` (migration 0016) garante
   * que um dispositivo `tuya` tem sempre `tuya_device_id` e
   * `tuya_switch_code`; a guarda abaixo só existe para o caso de
   * uma linha anterior à migration ser lida sem as colunas.
   */
  private async dispatchTuyaCommand(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      device: GateDeviceRow;
      triggerSource: GateTriggerSource;
      triggeredByUserId: string | null;
      triggeredByMembershipId: string | null;
      callSessionId: string | null;
      qrCallPointId: string | null;
    },
    commandId: string,
  ): Promise<GateOpenResult> {
    const base = {
      commandId,
      gateDeviceId: input.device.id,
      deviceCode: input.device.device_code,
      deviceName: input.device.name ?? input.device.device_code,
      provider: 'tuya' as const,
      callSessionId: input.callSessionId,
    };
    if (!input.device.tuya_device_id || !input.device.tuya_switch_code) {
      await this.insertDispatchAudit(
        executor,
        input,
        commandId,
        'device_offline',
        'tuya_request_failed',
      );
      return {
        ...base,
        status: 'device_offline',
        result: 'device_offline',
        resultCode: 'tuya_request_failed',
        deviceOnline: null,
        message:
          'O dispositivo Tuya não tem device id nem canal configurados: o comando foi registrado na auditoria, mas o portão não abriu.',
      };
    }
    const pulse = await this.tuyaGateCommandService.pulseGateCommand({
      deviceId: input.device.tuya_device_id,
      switchCode: input.device.tuya_switch_code,
      pulseDurationMs: input.device.pulse_duration_ms,
    });
    const result = pulse.ok ? 'dispatched' : 'device_offline';
    const resultCode = pulse.ok ? null : pulse.reason;
    await this.insertDispatchAudit(executor, input, commandId, result, resultCode);
    // Presença para exibição (não muda a semântica do comando): o
    // estado online que a nuvem acabou de dizer alimenta o cache do
    // cartão Portão, e um módulo comprovadamente vivo (online na
    // nuvem, ou pulso aceite) regista last_seen_at — o equivalente
    // Tuya do ack MQTT, para os painéis web também o verem online.
    this.tuyaPresenceService?.noteObserved(
      input.device.tuya_device_id,
      pulse.ok ? true : pulse.deviceOnline,
    );
    if (pulse.ok || pulse.deviceOnline === true) {
      await executor.query(
        `-- gate:mark-tuya-device-seen-on-command
         UPDATE moravoz_core.gate_devices
            SET last_seen_at = pg_catalog.now()
          WHERE tenant_id = $1
            AND id = $2`,
        [input.tenantId, input.device.id],
      );
    }
    return {
      ...base,
      status: result,
      result,
      resultCode,
      deviceOnline: pulse.deviceOnline,
      message: pulse.ok
        ? 'Comando aceito pela nuvem Tuya: o canal foi ligado e desligado. ' +
          'Isto NÃO confirma que o relé executou — confirma o estado do módulo no app Izy/Mibo Smart.' +
          (pulse.switchOffAfterPulse === true
            ? ' A leitura seguinte confirmou o canal desligado.'
            : pulse.switchOffAfterPulse === false
              ? ' Atenção: a leitura seguinte encontrou o canal ainda ligado — desligue-o no app.'
              : '')
        : TUYA_RESULT_MESSAGES[pulse.reason],
    };
  }

  /** Regista o estágio `command_dispatch` na auditoria append-only. */
  private async insertDispatchAudit(
    executor: QueryExecutor,
    input: {
      tenantId: string;
      device: GateDeviceRow;
      triggerSource: GateTriggerSource;
      triggeredByUserId: string | null;
      triggeredByMembershipId: string | null;
      callSessionId: string | null;
      qrCallPointId: string | null;
    },
    commandId: string,
    result: 'device_offline' | 'dispatched',
    resultCode: GateOpenResult['resultCode'],
  ): Promise<void> {
    await executor.query(
      `-- gate:insert-access-log
       INSERT INTO moravoz_core.gate_access_logs
         (tenant_id, command_id, event_stage, gate_device_id,
          trigger_source, triggered_by_user_id, triggered_by_membership_id,
          call_session_id, qr_call_point_id,
          relay_channel, pulse_duration_ms, result, result_code)
       VALUES ($1, $2, 'command_dispatch', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        input.tenantId,
        commandId,
        input.device.id,
        input.triggerSource,
        input.triggeredByUserId,
        input.triggeredByMembershipId,
        input.callSessionId,
        input.qrCallPointId,
        input.device.relay_channel,
        input.device.pulse_duration_ms,
        result,
        resultCode ?? null,
      ],
    );
  }

  private async findActiveMembershipId(
    executor: QueryExecutor,
    session: VerifiedAuthSession,
  ): Promise<string> {
    const result = await executor.query(
      `SELECT id
         FROM moravoz_core.organization_memberships
        WHERE tenant_id = $1
          AND user_id = $2
          AND role = $3
          AND status = 'active'`,
      [session.tenantId, session.userId, session.role],
    );
    const row = result.rows[0] as { id: string } | undefined;
    if (!row) {
      throw new NotFoundException('Vínculo ativo não encontrado.');
    }
    return row.id;
  }

  private async resolveDevice(
    executor: QueryExecutor,
    tenantId: string,
    userId: string,
    gateDeviceId: string | undefined,
    callSessionId: string | undefined,
  ): Promise<{ row: GateDeviceRow; qrCallPointId: string | null }> {
    let qrCallPointId: string | null = null;
    let qrDefaultDeviceId: string | null = null;
    if (callSessionId) {
      const callResult = await executor.query(
        `SELECT c.qr_call_point_id AS qr_call_point_id,
                q.default_gate_device_id AS default_gate_device_id,
                c.status AS status,
                c.answered_by_user_id AS answered_by_user_id
           FROM moravoz_core.call_sessions c
           JOIN moravoz_core.qr_call_points q
             ON q.tenant_id = c.tenant_id AND q.id = c.qr_call_point_id
          WHERE c.tenant_id = $1
            AND c.id = $2`,
        [tenantId, callSessionId],
      );
      const call = callResult.rows[0] as CallGateRow | undefined;
      if (!call) {
        throw new NotFoundException('Chamada não encontrada.');
      }
      if (
        (call.status !== 'answered' && call.status !== 'ended') ||
        call.answered_by_user_id !== userId
      ) {
        throw new ConflictException(
          'A chamada precisa estar atendida por você para abrir o portão.',
        );
      }
      qrCallPointId = call.qr_call_point_id;
      qrDefaultDeviceId = call.default_gate_device_id;
    }
    // Escolha humana explícita (seletor multi-portão) ganha do
    // predefinido do ponto QR — mas só depois de validar a chamada
    // acima, para o botão durante a chamada continuar a exigir que
    // quem pede seja quem atendeu.
    if (gateDeviceId !== undefined) {
      const device = await this.resolveExplicitDevice(
        executor,
        tenantId,
        gateDeviceId,
      );
      return { row: device, qrCallPointId };
    }
    if (qrDefaultDeviceId) {
      // Sem escolha explícita, o caminho da chamada é o de sempre:
      // predefinido do ponto QR (revogado cai para o primeiro).
      const device = await this.findDeviceById(
        executor,
        tenantId,
        qrDefaultDeviceId,
      );
      if (device) {
        return { row: device, qrCallPointId };
      }
    }
    return { row: await this.resolveFirstDevice(executor, tenantId), qrCallPointId };
  }

  /**
   * Dispositivo escolhido explicitamente pelo seletor multi-portão.
   *
   * Isolamento: a procura é sempre dentro do condomínio da sessão —
   * um id de outro imóvel responde 404, tal como um id inexistente
   * ou malformado (não se revela se o módulo existe noutro imóvel,
   * e um id não-UUID nunca chega à coluna UUID). Um módulo do
   * próprio imóvel mas não ativo responde 409: a escolha humana só
   * abre módulos ativos (o caminho sem escolha mantém a regra
   * antiga de aceitar também `provisioning` como primeiro módulo).
   */
  private async resolveExplicitDevice(
    executor: QueryExecutor,
    tenantId: string,
    gateDeviceId: string,
  ): Promise<GateDeviceRow> {
    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(gateDeviceId)) {
      throw new NotFoundException('Dispositivo de portão não encontrado.');
    }
    const result = await executor.query(
      `-- gate:explicit-device
       SELECT id, name, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix,
              provider, tuya_device_id, tuya_switch_code, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND id = $2`,
      [tenantId, gateDeviceId],
    );
    const device = result.rows[0] as GateDeviceRow | undefined;
    if (!device) {
      throw new NotFoundException('Dispositivo de portão não encontrado.');
    }
    if (device.status !== 'active') {
      throw new ConflictException(
        'O módulo de portão escolhido não está ativo.',
      );
    }
    return device;
  }

  /**
   * Primeiro dispositivo do condomínio (`active` ou `provisioning`,
   * o mais antigo). Partilhado por `openGate` (quando não há
   * dispositivo indicado nem chamada) e pela abertura por senha.
   */
  private async resolveFirstDevice(
    executor: QueryExecutor,
    tenantId: string,
  ): Promise<GateDeviceRow> {
    const first = await executor.query(
      `-- gate:first-device
       SELECT id, name, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix,
              provider, tuya_device_id, tuya_switch_code, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND status IN ('active', 'provisioning')
        ORDER BY created_at ASC
        LIMIT 1`,
      [tenantId],
    );
    const device = first.rows[0] as GateDeviceRow | undefined;
    if (!device) {
      throw new ConflictException(
        'Nenhum dispositivo de portão configurado para este condomínio.',
      );
    }
    return device;
  }

  private async findDeviceById(
    executor: QueryExecutor,
    tenantId: string,
    deviceId: string,
  ): Promise<GateDeviceRow | null> {
    // Um módulo revogado nunca é devolvido: no caminho da chamada, um
    // predefinido revogado no ponto QR cai para o primeiro dispositivo
    // do condomínio; num pedido explícito, o chamador recebe 404.
    // (2026-12-08: o ponto QR de teste apontava para um módulo MQTT
    // revogado e o botão da chamada ia sempre para ele, sem nada
    // acontecer, enquanto o botão da home já usava o EWS 222.)
    const result = await executor.query(
      `SELECT id, name, device_code, relay_channel, pulse_duration_ms, mqtt_topic_prefix,
              provider, tuya_device_id, tuya_switch_code, status
         FROM moravoz_core.gate_devices
        WHERE tenant_id = $1
          AND id = $2
          AND status <> 'revoked'`,
      [tenantId, deviceId],
    );
    return (result.rows[0] as GateDeviceRow | undefined) ?? null;
  }
}
