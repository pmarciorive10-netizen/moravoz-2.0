'use client';

import { useState, type FormEvent } from 'react';
import {
  ACTIVATION_TYPE_LABELS,
  type ActivationType,
  type GateTestResult,
} from '@/lib/api';

/**
 * Edição e teste de módulo do portão (polimento item 4), partilhado
 * pelo painel de gestão do imóvel e pelo painel do proprietário —
 * só muda o estilo (`variant`: classes globais vs. `owner-*`).
 *
 * Editável: nome, canal (Tuya `switch_1`/`switch_2` ou canal do
 * relé MQTT), tipo de acionamento, duração do pulso e rede Wi-Fi
 * (nome). A identidade do hardware (provedor, device id da Tuya,
 * identificador/código do módulo) NÃO se edita: trocar de aparelho
 * é cadastrar um módulo novo — o formulário diz isso.
 */

export interface GateDeviceEditable {
  readonly id: string;
  readonly name: string;
  readonly provider: 'mqtt' | 'tuya';
  readonly tuyaSwitchCode?: string | null;
  readonly relayChannel?: number | null;
  readonly activationType?: ActivationType | null;
  readonly pulseDurationMs?: number | null;
  readonly wifiSsid?: string | null;
}

export interface GateDeviceEditBody {
  readonly name: string;
  readonly tuyaSwitchCode?: string;
  readonly relayChannel: number;
  readonly activationType: ActivationType;
  readonly pulseDurationMs: number;
  readonly wifiSsid: string | null;
}

/** Texto da confirmação do teste, nomeando módulo e imóvel. */
export function gateTestConfirmText(
  deviceName: string,
  propertyName: string,
): string {
  return (
    `Testar o portão agora? O módulo “${deviceName}” de ${propertyName} ` +
    'vai receber um pulso de teste e o portão pode abrir. ' +
    'Confirme que é seguro abrir neste momento.'
  );
}

/**
 * Feedback honesto do teste: `dispatched` é só «o meio de envio
 * aceitou», nunca «o portão abriu»; offline diz que não abriu. A
 * mensagem detalhada vem do backend.
 */
export function gateTestFeedback(result: GateTestResult): {
  ok: boolean;
  text: string;
} {
  if (result.status === 'dispatched') {
    return {
      ok: true,
      text:
        `Teste enviado ao módulo “${result.deviceName ?? result.deviceCode}”: ` +
        'o comando foi aceito. Confirme no local se o portão abriu. ' +
        result.message,
    };
  }
  return {
    ok: false,
    text:
      `Teste registrado, mas o portão não abriu: ${result.message}`,
  };
}

export default function GateDeviceEditForm({
  device,
  variant,
  busy,
  onCancel,
  onSave,
}: {
  device: GateDeviceEditable;
  variant: 'panel' | 'owner';
  busy: boolean;
  onCancel: () => void;
  onSave: (body: GateDeviceEditBody) => void;
}) {
  const [name, setName] = useState(device.name);
  const [tuyaChannel, setTuyaChannel] = useState(
    device.tuyaSwitchCode === 'switch_2' ? 'switch_2' : 'switch_1',
  );
  const [relayChannel, setRelayChannel] = useState(
    String(device.relayChannel ?? 1),
  );
  const [activation, setActivation] = useState<ActivationType>(
    device.activationType ?? 'dry_contact_pulse',
  );
  const [pulse, setPulse] = useState(String(device.pulseDurationMs ?? 1000));
  const [wifi, setWifi] = useState(device.wifiSsid ?? '');

  const fieldClass = variant === 'owner' ? 'owner-field' : 'field';
  const primaryClass =
    variant === 'owner' ? 'owner-btn owner-btn-primary' : 'btn btn-primary';
  const ghostClass =
    variant === 'owner' ? 'owner-btn owner-btn-ghost' : 'btn btn-secondary';
  const hintClass = variant === 'owner' ? 'owner-hint' : 'subtitle';
  const prefix = `edit-dev-${device.id}`;

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const channel =
      device.provider === 'tuya'
        ? Number(tuyaChannel.replace('switch_', ''))
        : Number(relayChannel) || 1;
    onSave({
      name: name.trim(),
      ...(device.provider === 'tuya'
        ? { tuyaSwitchCode: tuyaChannel }
        : {}),
      relayChannel: channel,
      activationType: activation,
      pulseDurationMs: Number(pulse) || 1000,
      wifiSsid: wifi.trim() || null,
    });
  }

  return (
    <form onSubmit={onSubmit} aria-label={`Editar módulo ${device.name}`}>
      <div className={fieldClass}>
        <label htmlFor={`${prefix}-nome`}>Nome do módulo</label>
        <input
          id={`${prefix}-nome`}
          type="text"
          required
          minLength={2}
          maxLength={120}
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
        />
      </div>
      {device.provider === 'tuya' ? (
        <div className={fieldClass}>
          <label htmlFor={`${prefix}-canal`}>Canal ligado ao portão</label>
          <select
            id={`${prefix}-canal`}
            value={tuyaChannel}
            onChange={(event) => setTuyaChannel(event.target.value)}
            disabled={busy}
          >
            <option value="switch_1">Canal 1 (switch_1)</option>
            <option value="switch_2">Canal 2 (switch_2)</option>
          </select>
        </div>
      ) : (
        <div className={fieldClass}>
          <label htmlFor={`${prefix}-canal`}>Canal do relé</label>
          <input
            id={`${prefix}-canal`}
            type="number"
            min="1"
            max="16"
            step="1"
            value={relayChannel}
            onChange={(event) => setRelayChannel(event.target.value)}
            disabled={busy}
          />
        </div>
      )}
      <div className={fieldClass}>
        <label htmlFor={`${prefix}-acionamento`}>Tipo de acionamento</label>
        <select
          id={`${prefix}-acionamento`}
          value={activation}
          onChange={(event) =>
            setActivation(event.target.value as ActivationType)
          }
          disabled={busy}
        >
          {(
            Object.entries(ACTIVATION_TYPE_LABELS) as [
              ActivationType,
              string,
            ][]
          ).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className={fieldClass}>
        <label htmlFor={`${prefix}-pulso`}>Duração do pulso (ms)</label>
        <input
          id={`${prefix}-pulso`}
          type="number"
          min="100"
          max="15000"
          step="100"
          value={pulse}
          onChange={(event) => setPulse(event.target.value)}
          disabled={busy}
        />
      </div>
      <div className={fieldClass}>
        <label htmlFor={`${prefix}-wifi`}>
          Rede Wi-Fi <small>(só o nome da rede, opcional)</small>
        </label>
        <input
          id={`${prefix}-wifi`}
          type="text"
          value={wifi}
          onChange={(event) => setWifi(event.target.value)}
          disabled={busy}
        />
      </div>
      <p className={hintClass}>
        A identidade do hardware (tipo de módulo, device id /
        identificador e código) não se edita — para trocar de
        aparelho, cadastre um módulo novo.
      </p>
      <button type="submit" className={primaryClass} disabled={busy}>
        {busy ? 'Salvando…' : 'Salvar módulo'}
      </button>{' '}
      <button
        type="button"
        className={ghostClass}
        onClick={onCancel}
        disabled={busy}
      >
        Cancelar
      </button>
    </form>
  );
}
