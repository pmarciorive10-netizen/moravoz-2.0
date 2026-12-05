// Tela principal do morador (apps/mobile) — redesenho 2026-12-05.
//
// Modelo em workspace/user/moravoz-modelo-interface-morador.md, com a
// paleta da logo (fundo #001020, gradiente #0080F0 -> #00F0D0, "Voz"
// em ciano #00E5F0): cabeçalho escuro com a marca "M" + "MoraVoz" +
// slogan e o avatar do perfil (sem sino no topo — as notificações
// ficam só na navegação inferior), cartão de boas-vindas, cartão
// Portão com o estado real dos módulos (GET /gate/devices), Visitas
// Recentes e abas internas Início / Histórico / Notificações / Mais.
// Os dados — sessão, visitas pendentes, histórico de chamadas,
// módulos — carregam-se uma vez no HomeScreen. A chamada em si abre nas telas de toque e de
// chamada; este ecrã não atende chamadas.
import { useEffect, useState } from 'react';
import {
  Image,
  ImageBackground,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import {
  ApiError,
  getSession,
  listCallHistory,
  listGateDevices,
  listPendingVisits,
  openGate,
  type CallHistoryEntry,
  type GateDeviceView,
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
import {
  MORAVOZ_GRADIENT_BUTTON_URI,
  MORAVOZ_LOGO_ICON_URI,
} from '../../assets/brand-images';
import { GuestLinksSection } from './GuestLinksSection';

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

// Papéis que criam links de convidado (resident, resident_owner,
// org_admin, syndic): só esses veem a função Visitante.
const GUEST_LINK_ALLOWED_ROLES = [
  'resident',
  'resident_owner',
  'org_admin',
  'syndic',
];

type HomeTab = 'inicio' | 'historico' | 'notificacoes' | 'mais';

const TABS: readonly { readonly id: HomeTab; readonly label: string }[] = [
  { id: 'inicio', label: 'Início' },
  { id: 'historico', label: 'Histórico' },
  { id: 'notificacoes', label: 'Notificações' },
  { id: 'mais', label: 'Mais' },
];

const RECENT_VISITS_LIMIT = 5;

/** Inicial de um nome (avatar); '?' quando não há nome. */
function initialOf(name: string | null): string {
  if (!name) {
    return '?';
  }
  const first = name.trim().charAt(0);
  return first ? first.toUpperCase() : '?';
}

/** Primeiro nome de `fullName`; null quando não há nome. */
function firstNameOf(fullName: string | null): string | null {
  if (!fullName) {
    return null;
  }
  const first = fullName.trim().split(/\s+/)[0];
  return first === undefined || first === '' ? null : first;
}

/**
 * Data/hora em pt-BR relativa: "Hoje, 21:47" / "Ontem, 18:21" /
 * "02/12, 20:40". Sem tipo de visita — os pedidos pendentes não
 * têm tipo (nada de ícones de vídeo/chamada/perdida).
 */
function formatRelativeDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfDate = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const diffDays = Math.round(
    (startOfToday.getTime() - startOfDate.getTime()) / 86_400_000,
  );
  const time = date.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });
  if (diffDays === 0) {
    return `Hoje, ${time}`;
  }
  if (diffDays === 1) {
    return `Ontem, ${time}`;
  }
  const dayMonth = date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
  });
  return `${dayMonth}, ${time}`;
}

function unitLabel(item: {
  readonly unitCode: string;
  readonly unitBlock: string | null;
}): string {
  return item.unitBlock
    ? `Unidade ${item.unitCode} — Bloco ${item.unitBlock}`
    : `Unidade ${item.unitCode}`;
}

/** Duração de uma chamada em "m:ss" ("2:35"); segundos isolados ("0:43"). */
function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${rest.toString().padStart(2, '0')}`;
}

const CALL_OUTCOME_LABELS: Record<CallHistoryEntry['outcome'], string> = {
  answered: 'Atendida',
  missed: 'Perdida',
  canceled: 'Cancelada',
};

function CallHistoryRow({ call }: { readonly call: CallHistoryEntry }) {
  const detail =
    `${unitLabel(call)} · ${CALL_OUTCOME_LABELS[call.outcome]}` +
    (call.durationSeconds !== null
      ? ` · ${formatDuration(call.durationSeconds)}`
      : '');
  return (
    <View style={styles.homeVisitRow}>
      <View style={styles.homeVisitAvatar}>
        <Text style={styles.homeVisitAvatarText}>
          {initialOf(call.visitorName)}
        </Text>
      </View>
      <View style={styles.homeVisitInfo}>
        <Text style={styles.homeVisitName}>
          {call.visitorName ?? 'Visitante'}
        </Text>
        <Text style={styles.homeVisitDetail}>{detail}</Text>
      </View>
      <Text style={styles.homeVisitDate}>
        {formatRelativeDateTime(call.startedAt)}
      </Text>
    </View>
  );
}

function VisitRow({ visit }: { readonly visit: PendingVisit }) {
  return (
    <View style={styles.homeVisitRow}>
      <View style={styles.homeVisitAvatar}>
        <Text style={styles.homeVisitAvatarText}>
          {initialOf(visit.visitorName)}
        </Text>
      </View>
      <View style={styles.homeVisitInfo}>
        <Text style={styles.homeVisitName}>{visit.visitorName}</Text>
        <Text style={styles.homeVisitDetail}>{unitLabel(visit)}</Text>
      </View>
      <Text style={styles.homeVisitDate}>
        {formatRelativeDateTime(visit.createdAt)}
      </Text>
    </View>
  );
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
  const [activeTab, setActiveTab] = useState<HomeTab>('inicio');
  // Tela de convidados aberta a partir do cartão Visitante (não é
  // uma aba: sobrepõe o conteúdo da aba e volta com "Voltar").
  const [guestLinksOpen, setGuestLinksOpen] = useState(false);
  const [session, setSession] = useState<SessionView | null>(null);
  const [visits, setVisits] = useState<readonly PendingVisit[]>([]);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  // Histórico de chamadas terminadas do morador (só as dele — ver
  // GET /mobile/calls/history): null enquanto não carregou.
  const [calls, setCalls] = useState<readonly CallHistoryEntry[] | null>(
    null,
  );
  const [callsError, setCallsError] = useState<string | null>(null);
  // Módulos do portão: null enquanto não carregaram (o selo só se
  // mostra depois de saber a lista real — nunca inventado).
  const [devices, setDevices] = useState<readonly GateDeviceView[] | null>(
    null,
  );
  const [devicesError, setDevicesError] = useState<string | null>(null);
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
        // Visitas, histórico e módulos carregam em paralelo, uma só
        // vez; cada um falha sem deitar o outro abaixo (401 em
        // qualquer deles é sessão morta -> login).
        const [visitsOutcome, devicesOutcome, callsOutcome] =
          await Promise.allSettled([
            listPendingVisits(token),
            listGateDevices(token),
            listCallHistory(token),
          ]);
        if (cancelled) {
          return;
        }
        if (visitsOutcome.status === 'fulfilled') {
          setVisits(visitsOutcome.value);
          setVisitsError(null);
        } else {
          const visitError: unknown = visitsOutcome.reason;
          if (visitError instanceof ApiError && visitError.status === 401) {
            await clearSession();
            onLogout();
            return;
          }
          setVisitsError('Não foi possível carregar as visitas pendentes.');
        }
        if (devicesOutcome.status === 'fulfilled') {
          setDevices(devicesOutcome.value);
          setDevicesError(null);
        } else {
          const devicesFailure: unknown = devicesOutcome.reason;
          if (
            devicesFailure instanceof ApiError &&
            devicesFailure.status === 401
          ) {
            await clearSession();
            onLogout();
            return;
          }
          setDevices([]);
          setDevicesError(
            'Não foi possível carregar os dispositivos do portão.',
          );
        }
        if (callsOutcome.status === 'fulfilled') {
          setCalls(callsOutcome.value);
          setCallsError(null);
        } else {
          const callsFailure: unknown = callsOutcome.reason;
          if (
            callsFailure instanceof ApiError &&
            callsFailure.status === 401
          ) {
            await clearSession();
            onLogout();
            return;
          }
          setCalls([]);
          setCallsError(
            'Não foi possível carregar o histórico de chamadas.',
          );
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

  const canUseGuestLinks =
    session !== null && GUEST_LINK_ALLOWED_ROLES.includes(session.role);

  // Estado do selo do Portão, sempre a partir da lista real de
  // módulos: online se algum estiver online, offline se há módulos
  // mas nenhum online, sem dispositivo se a lista está vazia.
  const gateStatus: 'online' | 'offline' | 'none' | null =
    devices === null
      ? null
      : devices.length === 0
        ? 'none'
        : devices.some((device) => device.online)
          ? 'online'
          : 'offline';

  const firstName = firstNameOf(session?.fullName ?? null);

  return (
    <View style={styles.homeRoot}>
      <View style={styles.homeHeader}>
        <Image
          source={{ uri: MORAVOZ_LOGO_ICON_URI }}
          style={styles.homeLogoIcon}
        />
        <View style={styles.homeBrandText}>
          <Text style={styles.homeBrandName}>
            Mora<Text style={styles.homeBrandNameAccent}>Voz</Text>
          </Text>
          <Text style={styles.homeSlogan}>
            Sua casa sempre ao seu alcance
          </Text>
        </View>
        <Pressable
          style={styles.homeAvatar}
          onPress={() => setActiveTab('mais')}
          accessibilityLabel="Abrir perfil"
        >
          <Text style={styles.homeAvatarText}>
            {initialOf(session?.fullName ?? null)}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.homeBody}
        contentContainerStyle={styles.homeBodyContent}
      >
        {guestLinksOpen ? (
          <>
            <Pressable
              style={styles.buttonSecondary}
              onPress={() => setGuestLinksOpen(false)}
            >
              <Text style={styles.buttonSecondaryText}>← Voltar</Text>
            </Pressable>
            <GuestLinksSection token={token} />
          </>
        ) : (
          <>
        {activeTab === 'inicio' ? (
          <>
            {fullScreenIntentBlocked ? (
              <View style={styles.warningBox}>
                <Text style={styles.warningText}>
                  Para a chamada abrir em ecrã inteiro com o app fechado e
                  os botões Atender/Recusar aparecerem na notificação,
                  ative as notificações de ecrã inteiro nas definições do
                  aparelho.
                </Text>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={() => openFullScreenIntentSettings()}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Abrir definições
                  </Text>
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
                <View style={styles.homeWelcomeCard}>
                  <Text style={styles.homeWelcomeTitle}>
                    {firstName ? `Olá, ${firstName}!` : 'Olá!'}
                  </Text>
                  <Text style={styles.homeWelcomeSubtitle}>
                    Seja bem-vindo de volta ao MoraVoz
                  </Text>
                </View>
                <Text style={styles.homeStatusLine}>
                  {signalingConnected
                    ? 'Aguardando chamadas — o app está ligado e recebe as chamadas da portaria enquanto estiver aberto.'
                    : 'Ligando ao servidor de chamadas…'}
                </Text>

                <View style={styles.card}>
                  <View style={styles.homeGateHeader}>
                    <Text style={styles.homeGateTitle}>Portão</Text>
                    {gateStatus === 'online' ? (
                      <View
                        style={[styles.homeBadge, styles.homeBadgeOnline]}
                      >
                        <Text style={styles.homeBadgeTextOnline}>Online</Text>
                      </View>
                    ) : gateStatus === 'offline' ? (
                      <View
                        style={[styles.homeBadge, styles.homeBadgeOffline]}
                      >
                        <Text style={styles.homeBadgeTextOffline}>
                          Offline
                        </Text>
                      </View>
                    ) : gateStatus === 'none' ? (
                      <View
                        style={[styles.homeBadge, styles.homeBadgeOffline]}
                      >
                        <Text style={styles.homeBadgeTextOffline}>
                          Sem dispositivo
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.homeGateSubtitle}>
                    Controle de acesso
                  </Text>
                  {devicesError ? (
                    <View style={styles.errorBox}>
                      <Text style={styles.errorText}>{devicesError}</Text>
                    </View>
                  ) : null}
                  {canOpenGate ? (
                    <>
                      <ImageBackground
                        source={{ uri: MORAVOZ_GRADIENT_BUTTON_URI }}
                        style={styles.homeGateButton}
                        imageStyle={styles.homeGateButtonImage}
                        resizeMode="stretch"
                      >
                        <Pressable
                          style={styles.homeGateButtonPressable}
                          onPress={() => void openGateNow()}
                          disabled={gateLoading}
                        >
                          <Text style={styles.homeGateButtonText}>
                            {gateLoading ? 'Enviando…' : 'Abrir Portão'}
                          </Text>
                        </Pressable>
                      </ImageBackground>
                      {gateResult ? (
                        <View style={styles.infoBox}>
                          <Text style={styles.infoText}>
                            {gateResult.message}
                          </Text>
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
                </View>

                {canUseGuestLinks ? (
                  <View style={[styles.card, { marginTop: 16 }]}>
                    <Text style={styles.homeGateTitle}>Visitante</Text>
                    <Text style={styles.homeGateSubtitle}>
                      Cria um link para o visitante abrir o portão sem
                      chamada.
                    </Text>
                    <Pressable
                      style={styles.buttonPrimary}
                      onPress={() => setGuestLinksOpen(true)}
                    >
                      <Text style={styles.buttonPrimaryText}>
                        Criar link de convidado
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                <View style={styles.homeSectionHeader}>
                  <Text style={styles.homeSectionTitle}>
                    Visitas Recentes
                  </Text>
                  <Pressable onPress={() => setActiveTab('historico')}>
                    <Text style={styles.homeSeeAll}>Ver todas &gt;</Text>
                  </Pressable>
                </View>
                {visitsError ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{visitsError}</Text>
                  </View>
                ) : visits.length === 0 ? (
                  <Text style={styles.bodyText}>
                    Nenhum pedido de visita pendente.
                  </Text>
                ) : (
                  visits
                    .slice(0, RECENT_VISITS_LIMIT)
                    .map((visit) => <VisitRow key={visit.id} visit={visit} />)
                )}
              </>
            ) : null}
          </>
        ) : null}

        {activeTab === 'historico' ? (
          <>
            <Text style={styles.homeSectionTitle}>Histórico</Text>
            {callsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{callsError}</Text>
              </View>
            ) : calls === null ? (
              <Text style={styles.bodyText}>
                Carregando o histórico de chamadas…
              </Text>
            ) : calls.length === 0 ? (
              <Text style={styles.bodyText}>
                Nenhuma chamada registada.
              </Text>
            ) : (
              calls.map((call) => (
                <CallHistoryRow key={call.callId} call={call} />
              ))
            )}
            <Text style={styles.homeSectionTitle}>Pedidos de visita</Text>
            {visitsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{visitsError}</Text>
              </View>
            ) : visits.length === 0 ? (
              <Text style={styles.bodyText}>
                Nenhum pedido de visita pendente.
              </Text>
            ) : (
              visits.map((visit) => <VisitRow key={visit.id} visit={visit} />)
            )}
          </>
        ) : null}

        {activeTab === 'notificacoes' ? (
          <>
            <Text style={styles.homeSectionTitle}>Notificações</Text>
            <Text style={styles.bodyText}>Nenhuma notificação.</Text>
            <Text style={styles.bodyText}>
              O app ainda não guarda uma lista de notificações.
            </Text>
          </>
        ) : null}

        {activeTab === 'mais' ? (
          <>
            <Text style={styles.homeSectionTitle}>Mais</Text>
            {session ? (
              <View style={styles.card}>
                <View style={styles.homeProfileRow}>
                  <View style={styles.homeProfileAvatar}>
                    <Text style={styles.homeProfileAvatarText}>
                      {initialOf(session.fullName)}
                    </Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.homeProfileName}>
                      {session.fullName ?? 'Morador'}
                    </Text>
                    <Text style={styles.homeProfileDetail}>
                      {ROLE_LABELS[session.role] ?? session.role}
                    </Text>
                    <Text style={styles.homeProfileDetail}>
                      Unidade: {session.unitId ?? '—'}
                    </Text>
                  </View>
                </View>
                {fullScreenIntentBlocked ? (
                  <Pressable
                    style={styles.buttonSecondary}
                    onPress={() => openFullScreenIntentSettings()}
                  >
                    <Text style={styles.buttonSecondaryText}>
                      Abrir definições de ecrã inteiro
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  style={styles.buttonDanger}
                  onPress={() => void logout()}
                >
                  <Text style={styles.buttonDangerText}>Sair</Text>
                </Pressable>
              </View>
            ) : loading ? (
              <Text>Carregando dados da sessão…</Text>
            ) : (
              <Text style={styles.bodyText}>
                Não foi possível carregar os dados da sessão.
              </Text>
            )}
          </>
        ) : null}
          </>
        )}
      </ScrollView>

      <View style={styles.homeTabBar}>
        {TABS.map((tab) => (
          <Pressable
            key={tab.id}
            style={styles.homeTabButton}
            onPress={() => {
              setGuestLinksOpen(false);
              setActiveTab(tab.id);
            }}
          >
            <Text
              style={[
                styles.homeTabLabel,
                tab.id === activeTab
                  ? styles.homeTabLabelActive
                  : styles.homeTabLabelInactive,
              ]}
            >
              {tab.label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
