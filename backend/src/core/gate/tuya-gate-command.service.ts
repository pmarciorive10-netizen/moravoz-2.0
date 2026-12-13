import { Injectable } from '@nestjs/common';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import {
  TuyaClientService,
  type TuyaFailureReason,
} from './tuya-client.service';

/**
 * Pulso de abertura do portão num módulo Tuya (Intelbras EWS 222) —
 * ver `docs/architecture/gate-tuya.md`.
 *
 * O EWS 222 não tem modo de pulso nativo confirmado (o código de
 * contagem decrescente `countdown_1`/`countdown_2` existe em alguns
 * interruptores Tuya, mas não está confirmado para este modelo — ver o
 * doc), por isso o pulso é feito no backend: liga o canal, espera
 * `pulseDurationMs` e desliga-o.
 *
 * Semântica honesta: um comando aceite pela nuvem (`accepted: true`)
 * NÃO prova que o relé atuou — só que a Tuya aceitou o comando. Por
 * isso o resultado `ok: true` significa "a nuvem aceitou ligar e
 * desligar", e o campo `switchOffAfterPulse` diz o melhor que se
 * conseguiu verificar a seguir (leitura do estado do canal,
 * best-effort): `true` = o canal voltou a desligado, `false` = o
 * canal ficou ligado (o relé pode estar preso — ver o aviso no log),
 * `null` = não foi possível ler o estado. O `GateService` regista
 * `dispatched` SÓ com `ok: true` e a resposta diz isto com clareza.
 *
 * Fail-safe: sem credenciais Tuya, dispositivo offline na nuvem, ou
 * falha de rede/API, devolve `{ok: false, ...}` sem lançar — o pedido
 * HTTP responde sempre com o estado real. Se o "ligar" for aceite e
 * o "desligar" falhar, o resultado é `ok: false` com
 * `reason: 'pulse_failed'` (o relé pode ter ficado ligado) e o erro
 * fica no log para o Marcio desligar o canal no app.
 */
export interface TuyaPulseCommand {
  readonly deviceId: string;
  /** Código do canal no protocolo Tuya (`switch_1` ou `switch_2`). */
  readonly switchCode: string;
  /** Duração do pulso em milissegundos (100–15000). */
  readonly pulseDurationMs: number;
}

export type TuyaPulseReason =
  | TuyaFailureReason
  | 'tuya_device_offline'
  | 'tuya_device_not_found'
  | 'pulse_failed';

/**
 * União discriminada por `ok` (para o TypeScript estreitar `reason`):
 * `ok: true` só acontece com `reason: 'dispatched'`; `ok: false`
 * traz sempre um `TuyaPulseReason`.
 */
export type TuyaPulseResult =
  | {
      readonly ok: true;
      readonly reason: 'dispatched';
      /** Estado online do módulo na nuvem (`null` quando desconhecido). */
      readonly deviceOnline: boolean | null;
      /**
       * `true` se a leitura após o pulso confirmou o canal desligado,
       * `false` se o canal ficou ligado, `null` se não foi possível ler.
       */
      readonly switchOffAfterPulse: boolean | null;
    }
  | {
      readonly ok: false;
      readonly reason: TuyaPulseReason;
      /** Estado online do módulo na nuvem (`null` quando desconhecido). */
      readonly deviceOnline: boolean | null;
      readonly switchOffAfterPulse: null;
    };

type SleepFn = (ms: number) => Promise<void>;

const defaultSleep: SleepFn = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

@Injectable()
export class TuyaGateCommandService {
  private sleepImpl: SleepFn = defaultSleep;

  constructor(
    private readonly tuyaClient: TuyaClientService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Apenas para testes: injeta um `sleep` falso (sem esperar). */
  setSleepForTests(sleepFn: SleepFn): void {
    this.sleepImpl = sleepFn;
  }

  /** Há credenciais Tuya configuradas. */
  isEnabled(): boolean {
    return this.tuyaClient.isEnabled();
  }

  async pulseGateCommand(
    command: TuyaPulseCommand,
  ): Promise<TuyaPulseResult> {
    const notOk = (
      reason: TuyaPulseReason,
      deviceOnline: boolean | null,
    ): TuyaPulseResult => ({
      ok: false,
      reason,
      deviceOnline,
      switchOffAfterPulse: null,
    });

    if (!this.tuyaClient.isEnabled()) {
      this.logger.warn(
        'TuyaGateCommand',
        'Integração Tuya não configurada: comando de abertura do portão registrado apenas na auditoria, sem envio ao módulo.',
        { deviceId: command.deviceId },
      );
      return notOk('tuya_not_configured', null);
    }

    // 1. Estado online do módulo na nuvem (best-effort, mas decisivo
    // quando diz offline: a nuvem aceitaria o comando na mesma, mas
    // nada o entregaria ao módulo — não vale a pena enviar).
    const device = await this.tuyaClient.getDevice(command.deviceId);
    if (!device.ok) {
      if (device.reason === 'tuya_service_expired') {
        return notOk('tuya_service_expired', null);
      }
      if (device.reason === 'tuya_auth_failed') {
        return notOk('tuya_auth_failed', null);
      }
      if (device.reason === 'tuya_not_configured') {
        return notOk('tuya_not_configured', null);
      }
      return notOk('tuya_request_failed', null);
    }
    if (device.data.online === false) {
      this.logger.warn(
        'TuyaGateCommand',
        'Módulo Tuya offline na nuvem: comando de abertura do portão registrado apenas na auditoria, sem envio ao módulo.',
        { deviceId: command.deviceId },
      );
      return notOk('tuya_device_offline', false);
    }
    const deviceOnline = device.data.online;

    // 2. Ligar o canal (o relé intermediário fecha o botão do portão).
    const switchedOn = await this.tuyaClient.sendCommand(
      command.deviceId,
      command.switchCode,
      true,
    );
    if (!switchedOn.ok) {
      return notOk(switchedOn.reason, deviceOnline);
    }
    if (!switchedOn.data.accepted) {
      this.logger.warn(
        'TuyaGateCommand',
        'A nuvem Tuya não aceitou o comando de ligar o canal.',
        { deviceId: command.deviceId, switchCode: command.switchCode },
      );
      return notOk('pulse_failed', deviceOnline);
    }

    // 3. Esperar o pulso e desligar o canal.
    await this.sleepImpl(command.pulseDurationMs);
    const switchedOff = await this.tuyaClient.sendCommand(
      command.deviceId,
      command.switchCode,
      false,
    );
    if (!switchedOff.ok) {
      // O pior caso: o canal ficou ligado (o botão do portão fica
      // premido). Não se finge sucesso — o erro fica no log e o
      // Marcio desliga o canal no app Izy/Mibo Smart.
      this.logger.error(
        'TuyaGateCommand',
        'A nuvem Tuya aceitou ligar o canal mas FALHOU ao desligar: o relé pode ter ficado ligado. Desligue o canal no app Izy/Mibo Smart.',
        { deviceId: command.deviceId, switchCode: command.switchCode },
      );
      return notOk(switchedOff.reason, deviceOnline);
    }
    if (!switchedOff.data.accepted) {
      this.logger.error(
        'TuyaGateCommand',
        'A nuvem Tuya não aceitou o comando de desligar o canal: o relé pode ter ficado ligado. Desligue o canal no app Izy/Mibo Smart.',
        { deviceId: command.deviceId, switchCode: command.switchCode },
      );
      return notOk('pulse_failed', deviceOnline);
    }

    // 4. Best-effort: confirmar que o canal voltou a desligado.
    const switchOffAfterPulse = await this.readSwitchOff(
      command.deviceId,
      command.switchCode,
    );
    return {
      ok: true,
      reason: 'dispatched',
      deviceOnline,
      switchOffAfterPulse,
    };
  }

  private async readSwitchOff(
    deviceId: string,
    switchCode: string,
  ): Promise<boolean | null> {
    const status = await this.tuyaClient.getDeviceStatus(deviceId);
    if (!status.ok) {
      return null;
    }
    const entry = status.data.find((item) => item.code === switchCode);
    if (!entry || typeof entry.value !== 'boolean') {
      return null;
    }
    return entry.value === false;
  }
}
