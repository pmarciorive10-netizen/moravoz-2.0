// Seletor multi-portão (apps/mobile, 2026-12-12).
//
// Imóvel com 2+ módulos ATIVOS: tocar em "Abrir Portão" (home ou
// durante a chamada) mostra esta folha com o nome e o estado de cada
// módulo (Online / Offline / Sem sinal — o `onlineState` do backend);
// tocar num módulo abre esse portão. Com 0 ou 1 módulo ativo não há
// seletor: o botão comporta-se exatamente como antes (o backend
// escolhe o predefinido da chamada ou o módulo mais antigo).
// Cancelar (botão ou voltar do Android) fecha sem abrir nada — o
// morador nunca fica preso no seletor, nem durante a chamada.
//
// O último módulo escolhido fica guardado por imóvel (AsyncStorage)
// e aparece marcado "Último usado" — é só uma marca visual; abrir
// continua a exigir o toque no módulo.
//
// Confirmação (polish, item 3): com `confirmBeforeOpen`, tocar num
// módulo NÃO abre logo — a mesma folha muda para "Abrir <nome>?"
// (com o imóvel, quando conhecido) e só o botão "Abrir portão"
// confirma; "Voltar" regressa à lista e cancelar/fechar não abre
// nada. É um toque extra no máximo e uma só folha, sem segundo
// diálogo. Quem chama sem a prop — o botão durante a chamada, em
// App.tsx — mantém o comportamento de sempre, SEM confirmação:
// com o visitante à espera no portão, a abertura é sensível ao
// tempo e o toque no módulo já é a escolha deliberada.
import { useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Modal, Pressable, Text, View } from 'react-native';
import type { GateDeviceView } from '../../services/api';
import { styles } from '../../app/styles';

/** Módulos que a escolha humana pode abrir: só os ativos. */
export function activeGateDevices(
  devices: readonly GateDeviceView[] | null,
): readonly GateDeviceView[] {
  return (devices ?? []).filter((device) => device.status === 'active');
}

function lastGateDeviceKey(tenantId: string): string {
  return `moravoz:lastGateDevice:${tenantId}`;
}

export async function readLastGateDeviceId(
  tenantId: string,
): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(lastGateDeviceKey(tenantId));
  } catch {
    return null;
  }
}

export async function saveLastGateDeviceId(
  tenantId: string,
  deviceId: string,
): Promise<void> {
  try {
    await AsyncStorage.setItem(lastGateDeviceKey(tenantId), deviceId);
  } catch {
    // A memória do último usado é um extra: falhar a guardar não
    // pode falhar a abertura do portão.
  }
}

function stateLabel(device: GateDeviceView): string {
  const state = device.onlineState ?? (device.online ? 'online' : 'offline');
  return state === 'online'
    ? 'Online'
    : state === 'unknown'
      ? 'Sem sinal'
      : 'Offline';
}

interface GateDevicePickerProps {
  readonly visible: boolean;
  readonly devices: readonly GateDeviceView[];
  readonly lastDeviceId: string | null;
  readonly onSelect: (device: GateDeviceView) => void;
  readonly onCancel: () => void;
  /**
   * true (cartão Portão da home): escolher um módulo pede
   * confirmação na mesma folha antes de abrir. Omitido/false
   * (durante a chamada): escolher abre logo, como sempre.
   */
  readonly confirmBeforeOpen?: boolean;
  /** Nome do imóvel, mostrado na confirmação quando conhecido. */
  readonly propertyName?: string | null;
}

export function GateDevicePicker({
  visible,
  devices,
  lastDeviceId,
  onSelect,
  onCancel,
  confirmBeforeOpen = false,
  propertyName = null,
}: GateDevicePickerProps) {
  // Módulo escolhido à espera de confirmação (só com
  // confirmBeforeOpen). Fecha/reabre a folha sempre na lista.
  const [pendingDevice, setPendingDevice] =
    useState<GateDeviceView | null>(null);
  useEffect(() => {
    if (!visible) {
      setPendingDevice(null);
    }
  }, [visible]);

  function cancel() {
    setPendingDevice(null);
    onCancel();
  }

  // Voltar do Android: na confirmação regressa à lista; na lista
  // cancela sem abrir nada (como o toque fora da folha).
  function handleRequestClose() {
    if (pendingDevice !== null) {
      setPendingDevice(null);
      return;
    }
    cancel();
  }

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={handleRequestClose}
    >
      <Pressable style={styles.gatePickerBackdrop} onPress={cancel}>
        <Pressable style={styles.gatePickerSheet} onPress={() => undefined}>
          {pendingDevice !== null ? (
            <>
              <Text style={styles.gatePickerTitle}>
                Abrir {pendingDevice.name}?
              </Text>
              <Text style={styles.gatePickerSubtitle}>
                {propertyName?.trim()
                  ? `${propertyName.trim()} · ${stateLabel(pendingDevice)}`
                  : stateLabel(pendingDevice)}
              </Text>
              <Pressable
                style={styles.buttonPrimary}
                onPress={() => {
                  const device = pendingDevice;
                  setPendingDevice(null);
                  onSelect(device);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Confirmar abertura de ${pendingDevice.name}`}
              >
                <Text style={styles.buttonPrimaryText}>Abrir portão</Text>
              </Pressable>
              <Pressable
                style={styles.buttonSecondary}
                onPress={() => setPendingDevice(null)}
                accessibilityRole="button"
                accessibilityLabel="Voltar à lista de portões"
              >
                <Text style={styles.buttonSecondaryText}>Voltar</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={styles.gatePickerTitle}>Qual portão abrir?</Text>
              <Text style={styles.gatePickerSubtitle}>
                Este imóvel tem {devices.length} módulos de portão.
              </Text>
              {devices.map((device) => {
                const state = stateLabel(device);
                return (
                  <Pressable
                    key={device.id}
                    style={styles.gatePickerRow}
                    onPress={() =>
                      confirmBeforeOpen
                        ? setPendingDevice(device)
                        : onSelect(device)
                    }
                    accessibilityLabel={`Abrir ${device.name}, ${state}`}
                  >
                    <View style={styles.gatePickerRowText}>
                      <Text style={styles.gatePickerRowName}>{device.name}</Text>
                      {device.id === lastDeviceId ? (
                        <Text style={styles.gatePickerRowHint}>Último usado</Text>
                      ) : null}
                    </View>
                    <View
                      style={[
                        styles.homeBadge,
                        state === 'Online'
                          ? styles.homeBadgeOnline
                          : styles.homeBadgeOffline,
                      ]}
                    >
                      <Text
                        style={
                          state === 'Online'
                            ? styles.homeBadgeTextOnline
                            : styles.homeBadgeTextOffline
                        }
                      >
                        {state}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
              <Pressable style={styles.buttonSecondary} onPress={cancel}>
                <Text style={styles.buttonSecondaryText}>Cancelar</Text>
              </Pressable>
            </>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}
