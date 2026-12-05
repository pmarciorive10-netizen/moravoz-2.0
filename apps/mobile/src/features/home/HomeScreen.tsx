// Tela principal do morador (apps/mobile).
//
// Mostra a sessão validada, as visitas pendentes do condomínio, o
// estado da ligação de chamadas ("Aguardando chamadas" quando o app
// está ligado ao gateway) e o botão "Abrir portão" para testar no
// celular. A chamada em si abre nas telas de toque e de chamada;
// este ecrã não atende chamadas.
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import {
  ApiError,
  getSession,
  listPendingVisits,
  openGate,
  type GateOpenResult,
  type PendingVisit,
  type SessionView,
} from '../../services/api';
import { clearSession } from '../../services/auth-storage';
import {
  isFullScreenIntentAllowed,
  openFullScreenIntentSettings,
} from '../../services/full-screen-intent';
import { styles } from '../../app/styles';
import { AccessCodesSection } from './AccessCodesSection';

const ROLE_LABELS: Record<string, string> = {
  org_admin: 'Administrador da organização',
  syndic: 'Síndico',
  doorman: 'Porteiro',
  technician: 'Técnico',
  resident_owner: 'Morador proprietário',
  resident: 'Morador',
  dependent: 'Dependente',
};

const GATE_ALLOWED_ROLES = ['resident_owner', 'resident', 'syndic', 'doorman'];

// Papéis que gerem códigos de acesso da casa de temporada
// (resident_owner, org_admin, syndic): só esses veem a secção.
const ACCESS_CODES_ALLOWED_ROLES = ['resident_owner', 'org_admin', 'syndic'];

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function unitLabel(visit: PendingVisit): string {
  return visit.unitBlock
    ? `Unidade ${visit.unitCode} — Bloco ${visit.unitBlock}`
    : `Unidade ${visit.unitCode}`;
}

interface HomeScreenProps {
  readonly token: string;
  readonly signalingConnected: boolean;
  readonly onLogout: () => void;
}

export function HomeScreen({
  token,
  signalingConnected,
  onLogout,
}: HomeScreenProps) {
  const [session, setSession] = useState<SessionView | null>(null);
  const [visits, setVisits] = useState<readonly PendingVisit[]>([]);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [gateResult, setGateResult] = useState<GateOpenResult | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [gateLoading, setGateLoading] = useState(false);
  // Ecrã inteiro por conceder (Android 14+): sem ele a chamada não
  // abre em ecrã inteiro com o app fechado e a notificação chega
  // contraída, sem os botões Atender/Recusar visíveis.
  const [fullScreenIntentBlocked, setFullScreenIntentBlocked] =
    useState(false);

  useEffect(() => {
    let cancelled = false;
    // Verificado a cada carregamento da sessão (login e renovação do
    // token): se o morador ativar a permissão nas Definições e voltar,
    // o aviso desaparece sem reiniciar o app.
    void isFullScreenIntentAllowed().then((allowed) => {
      if (!cancelled) {
        setFullScreenIntentBlocked(!allowed);
      }
    });
    getSession(token)
      .then(async (view) => {
        if (cancelled) {
          return;
        }
        setSession(view);
        try {
          const pending = await listPendingVisits(token);
          if (!cancelled) {
            setVisits(pending);
            setVisitsError(null);
          }
        } catch (visitError: unknown) {
          if (visitError instanceof ApiError && visitError.status === 401) {
            await clearSession();
            onLogout();
            return;
          }
          if (!cancelled) {
            setVisitsError('Não foi possível carregar as visitas pendentes.');
          }
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          void clearSession().then(onLogout);
          return;
        }
        if (!cancelled) {
          setError('Não foi possível carregar os dados da sessão.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, onLogout]);

  async function openGateNow() {
    setGateError(null);
    setGateResult(null);
    setGateLoading(true);
    try {
      const result = await openGate(token, {});
      setGateResult(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError(
          'Não foi possível abrir o portão: nenhum dispositivo configurado para este condomínio.',
        );
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  async function logout() {
    // O logout completo (revogação no servidor + limpeza da sessão
    // local) é do `App.handleLogout`: aqui só se pede para sair, para
    // o refresh token guardado ainda estar lá quando o servidor for
    // chamado — limpar primeiro revogaria TODAS as sessões.
    onLogout();
  }

  const canOpenGate =
    session !== null && GATE_ALLOWED_ROLES.includes(session.role);

  const canManageAccessCodes =
    session !== null && ACCESS_CODES_ALLOWED_ROLES.includes(session.role);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.card}>
        <Text style={styles.title}>MoraVoz</Text>
        {signalingConnected ? (
          <View style={styles.infoBox}>
            <Text style={styles.infoText}>
              Aguardando chamadas — o app está ligado e recebe as chamadas
              da portaria enquanto estiver aberto.
            </Text>
          </View>
        ) : (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>
              Ligando ao servidor de chamadas…
            </Text>
          </View>
        )}
        {fullScreenIntentBlocked ? (
          <View style={styles.warningBox}>
            <Text style={styles.warningText}>
              Para a chamada abrir em ecrã inteiro com o app fechado e os
              botões Atender/Recusar aparecerem na notificação, ative as
              notificações de ecrã inteiro nas definições do aparelho.
            </Text>
            <Pressable
              style={styles.buttonSecondary}
              onPress={() => openFullScreenIntentSettings()}
            >
              <Text style={styles.buttonSecondaryText}>Abrir definições</Text>
            </Pressable>
          </View>
        ) : null}
        {loading ? <Text>Carregando dados da sessão…</Text> : null}
        {error ? (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </View>
        ) : null}
        {session ? (
          <>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Papel</Text>
              <Text style={styles.rowValue}>
                {ROLE_LABELS[session.role] ?? session.role}
              </Text>
            </View>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Unidade</Text>
              <Text style={styles.rowValue}>{session.unitId ?? '—'}</Text>
            </View>
            <Pressable
              style={styles.buttonSecondary}
              onPress={() => void logout()}
            >
              <Text style={styles.buttonSecondaryText}>Sair</Text>
            </Pressable>

            <Text style={styles.sectionTitle}>Portão</Text>
            {canOpenGate ? (
              <>
                <Pressable
                  style={styles.buttonPrimary}
                  onPress={() => void openGateNow()}
                  disabled={gateLoading}
                >
                  <Text style={styles.buttonPrimaryText}>
                    {gateLoading ? 'Enviando…' : 'Abrir portão'}
                  </Text>
                </Pressable>
                {gateResult ? (
                  <View style={styles.infoBox}>
                    <Text style={styles.infoText}>{gateResult.message}</Text>
                  </View>
                ) : null}
                {gateError ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{gateError}</Text>
                  </View>
                ) : null}
              </>
            ) : (
              <Text style={styles.bodyText}>
                O seu papel não permite abrir o portão.
              </Text>
            )}

            {canManageAccessCodes ? (
              <AccessCodesSection token={token} unitId={session.unitId} />
            ) : null}

            <Text style={styles.sectionTitle}>Visitas pendentes</Text>
            {visitsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{visitsError}</Text>
              </View>
            ) : visits.length === 0 ? (
              <Text style={styles.bodyText}>
                Nenhum pedido de visita pendente.
              </Text>
            ) : (
              visits.map((visit) => (
                <View key={visit.id} style={styles.row}>
                  <Text style={styles.rowLabel}>{visit.visitorName}</Text>
                  <Text style={styles.rowValue}>
                    {unitLabel(visit)} — {formatDateTime(visit.createdAt)}
                  </Text>
                </View>
              ))
            )}
          </>
        ) : null}
      </View>
    </ScrollView>
  );
}
