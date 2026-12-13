// Aba "Entradas" do gestor da casa de temporada: o registo de
// entradas pelo portão (GET /mobile/seasonal/entries), mais
// recentes primeiro. Substitui o Histórico de chamadas e as
// Notificações, que não fazem sentido aqui — o gestor não recebe
// chamadas; quem entra usa a senha no QR do portão.
//
// `source`/`result` vêm como códigos do backend (contrato
// confirmado): traduzem-se para pt-BR; um código desconhecido
// humaniza-se (snake_case -> palavras) em vez de se inventar um
// desfecho. `dispatched` é "comando enviado", NÃO abertura física
// confirmada; device_offline/rejected/error = não abriu. O registo
// não guarda o rótulo da senha usada, por isso a linha mostra a
// origem, o módulo e o actorName quando existe — nunca um nome
// inventado. Mostram-se TODAS as origens, incluindo os testes do
// módulo (system_test), rotulados como teste: escondê-los faria o
// registo parecer incompleto quando o gestor testa o portão.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  ApiError,
  listSeasonalEntries,
  type SeasonalEntry,
} from '../../services/api';
import { styles } from '../../app/styles';
import { formatDateTimePtBr } from './seasonal-helpers';

const SOURCE_LABELS: Record<string, string> = {
  guest_access_code: 'Senha de acesso no QR do portão',
  guest_link: 'Link de convidado',
  // Inclui o botão Abrir Portão do gestor (org_admin em
  // seasonal_house, 2026-12-13): nesta lista, quem abriu pelo
  // aplicativo é o gestor — o rótulo não finge que foi um morador.
  resident_app: 'Aplicativo (gestor)',
  web_admin: 'Painel web de gestão',
  call_session: 'Chamada pelo QR',
  qr_assisted: 'QR assistido',
  local_emergency: 'Abertura local de emergência',
  system_test: 'Teste do módulo',
};

const RESULT_LABELS: Record<string, string> = {
  dispatched: 'Comando enviado ao portão',
  device_offline: 'Módulo offline — o portão não abriu',
  rejected: 'Recusado — o portão não abriu',
  error: 'Erro — o portão não abriu',
};

/** Código desconhecido -> palavras legíveis, sem inventar sentido. */
function humanize(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : code;
}

function sourceLabel(entry: SeasonalEntry): string {
  return SOURCE_LABELS[entry.source] ?? humanize(entry.source);
}

function resultLabel(entry: SeasonalEntry): string {
  return RESULT_LABELS[entry.result] ?? humanize(entry.result);
}

interface SeasonalEntriesSectionProps {
  readonly token: string;
  /**
   * Incrementado pelo puxar-para-atualizar da tela principal para
   * recarregar a lista sem sair da aba. Trocar de aba também
   * recarrega (a seção remonta), como o padrão das outras abas.
   */
  readonly reloadKey?: number;
  readonly onLoadingChange?: (loading: boolean) => void;
}

export function SeasonalEntriesSection({
  token,
  reloadKey = 0,
  onLoadingChange,
}: SeasonalEntriesSectionProps) {
  const [entries, setEntries] = useState<readonly SeasonalEntry[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);

  const load = useCallback(async () => {
    if (loadingRef.current) {
      return;
    }
    loadingRef.current = true;
    onLoadingChange?.(true);
    try {
      const listed = await listSeasonalEntries(token);
      setEntries(listed);
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setError(
          'O registo de entradas ainda não está disponível no servidor. Tente novamente mais tarde.',
        );
      } else if (err instanceof ApiError && err.status === 403) {
        setError('O seu papel não permite ver as entradas desta casa.');
      } else {
        setError('Não foi possível carregar as entradas.');
      }
      setEntries((current) => current ?? []);
    } finally {
      loadingRef.current = false;
      onLoadingChange?.(false);
    }
  }, [token, onLoadingChange]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  return (
    <>
      <Text style={styles.homeSectionTitle}>Entradas</Text>
      <Text style={styles.bodyText}>
        Registros de abertura do portão desta casa, mais recentes
        primeiro — incluindo testes do módulo, identificados como
        teste.
      </Text>
      {entries === null && !error ? (
        <Text style={styles.bodyText}>Carregando as entradas…</Text>
      ) : null}
      {error ? (
        <>
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
          <Pressable
            style={styles.buttonSecondary}
            onPress={() => void load()}
          >
            <Text style={styles.buttonSecondaryText}>Tentar novamente</Text>
          </Pressable>
        </>
      ) : null}
      {entries !== null && !error && entries.length === 0 ? (
        <Text style={styles.bodyText}>
          Nenhuma entrada registrada ainda. Quando um hóspede abrir o
          portão com a senha, o registro aparece aqui.
        </Text>
      ) : null}
      {entries !== null && entries.length > 0 ? (
        <View style={styles.homeListCard}>
          {entries.map((entry, index) => {
            const actorName = entry.actorName?.trim() || null;
            const deviceName = entry.gateDeviceName?.trim() || null;
            const detailParts = [resultLabel(entry)];
            if (deviceName) {
              detailParts.push(deviceName);
            }
            if (actorName) {
              detailParts.push(actorName);
            }
            return (
              <View
                key={entry.id}
                style={[
                  styles.homeVisitRow,
                  index === entries.length - 1
                    ? styles.homeVisitRowLast
                    : null,
                ]}
              >
                <View style={styles.homeVisitInfo}>
                  <Text style={styles.homeVisitName}>
                    {sourceLabel(entry)}
                  </Text>
                  <Text style={styles.homeVisitDetail}>
                    {detailParts.join(' · ')}
                  </Text>
                </View>
                <Text style={styles.homeVisitDate}>
                  {formatDateTimePtBr(entry.occurredAt)}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}
