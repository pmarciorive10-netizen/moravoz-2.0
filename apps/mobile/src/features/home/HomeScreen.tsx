// Tela principal do morador (apps/mobile) — redesign Black Premium
// 2026-12-10 (a estrutura é a do redesenho 2026-12-05, com a nova
// identidade: fundo #020B1A, cartões #102344, botões em gradiente
// #087BEB -> #00C9E8).
//
// Modelo em workspace/user/moravoz-modelo-interface-morador.md, com a
// paleta da logo (fundo #001020, gradiente #0080F0 -> #00F0D0, "Voz"
// em ciano #00E5F0): cabeçalho escuro com a marca "M" + "MoraVoz" +
// slogan e o avatar do perfil (sem sino no topo — as notificações
// ficam só na navegação inferior), foto de destaque do imóvel,
// cartão Portão com o estado real dos módulos (GET /gate/devices),
// Visitas Recentes e abas internas Início / Histórico / Notificações /
// Mais. Sessão, visitas, histórico e notificações carregam no
// arranque; os módulos do portão recarregam de 30 em 30 s com a aba
// Início aberta e o app em primeiro plano (e ao voltar ao app ou
// puxar para atualizar), para o selo Online/Offline acompanhar a
// queda/volta do módulo sem reiniciar o app. A chamada em si abre
// nas telas de toque e de chamada; este ecrã não atende chamadas.
//
// Gestor da casa de temporada (organizationType='seasonal_house'
// no /auth/me): variante própria neste mesmo ecrã — hero da casa,
// resumo de senhas (ativa agora/próxima estadia), ações rápidas
// (Nova senha/Senhas/QR do portão/Entradas), cartão Portão com
// estado real e botão Abrir Portão (decisão de Marcio,
// 2026-12-13: o hóspede entra com a senha no QR, mas o gestor
// também pode abrir daqui; o backend só aceita org_admin em
// seasonal_house) e abas Início/Entradas/Mais. Sem Visitas
// Recentes, sem cartão Visitante e sem avisos de chamada — ele não
// recebe chamadas. A interface do morador (residência/condomínio)
// não muda.
//
// A foto de destaque vem de GET /auth/me (organizationEntrancePhotoUrl
// e, se só ele existir, organizationLogoUrl): é a imagem cadastrada
// do imóvel, nunca uma imagem genérica fixa no código; sem imagem,
// um painel da identidade MoraVoz.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  BackHandler,
  Image,
  ImageBackground,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import {
  ApiError,
  ApiTimeoutError,
  SERVER_WAKING_AFTER_MS,
  getSession,
  listAccessCodes,
  listCallHistory,
  listGateDevices,
  listNotifications,
  listPendingVisits,
  markAllNotificationsRead,
  markNotificationRead,
  openGate,
  switchProperty,
  type AccessCodeView,
  type CallHistoryEntry,
  type GateDeviceView,
  type GateOpenResult,
  type MobileNotification,
  type PendingVisit,
  type SessionMembership,
  type SessionView,
} from '../../services/api';
import { clearSession } from '../../services/auth-storage';
import {
  isAppLoginRole,
  propertyChoiceDetail,
  propertyChoiceTitle,
} from '../../services/property-selector';
import {
  isFullScreenIntentAllowed,
  openFullScreenIntentSettings,
} from '../../services/full-screen-intent';
import {
  isNotificationPermissionGranted,
  registerCurrentPushToken,
  requestPushPermission,
} from '../../services/push-notifications';
import { styles } from '../../app/styles';
import { theme } from '../../app/theme';
import { GradientButton } from '../../app/GradientButton';
import { Icon, type IconName } from '../../app/icons';
import { MORAVOZ_LOGO_ICON_URI } from '../../assets/brand-images';
import { GuestLinksSection } from './GuestLinksSection';
import { AccessCodesSection } from './AccessCodesSection';
import { SeasonalQrSection } from './SeasonalQrSection';
import { SeasonalEntriesSection } from './SeasonalEntriesSection';
import {
  currentAccessCode,
  formatDateTimePtBr,
  nextAccessCode,
} from './seasonal-helpers';
import {
  AccountForm,
  AccountMenu,
  type AccountFormView,
} from './AccountSection';
import {
  activeGateDevices,
  GateDevicePicker,
  readLastGateDeviceId,
  saveLastGateDeviceId,
} from '../gate/GateDevicePicker';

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

// Papéis que gerenciam os códigos de acesso da casa de temporada
// (espelha ACCESS_CODE_MANAGE_ROLES do backend). A seção é da casa
// de temporada: quando o GET /auth/me enviar `organizationType`,
// ela só aparece em `seasonal_house`. Enquanto o backend não envia
// o campo (ausente/`null`), decide só o papel — morador comum,
// dependente e porteiro nunca veem o cartão; síndico/proprietário
// de condomínio veem até o campo chegar (pedido ao backend no
// Pacote 3, campo aditivo como o `organizationName`).
const ACCESS_CODE_MANAGE_ROLES = [
  'resident_owner',
  'org_admin',
  'syndic',
  'technician',
];

type HomeTab = 'inicio' | 'historico' | 'notificacoes' | 'entradas' | 'mais';

const TABS: readonly {
  readonly id: HomeTab;
  readonly label: string;
  readonly icon: IconName;
}[] = [
  { id: 'inicio', label: 'Início', icon: 'home' },
  { id: 'historico', label: 'Histórico', icon: 'history' },
  { id: 'notificacoes', label: 'Notificações', icon: 'bell' },
  { id: 'mais', label: 'Mais', icon: 'more' },
];

// Abas do gestor da casa de temporada: ele não recebe chamadas,
// por isso não há Histórico de chamadas nem Notificações — há as
// Entradas pelo portão. A aba Mais/conta é a mesma do morador.
const SEASONAL_TABS: readonly {
  readonly id: HomeTab;
  readonly label: string;
  readonly icon: IconName;
}[] = [
  { id: 'inicio', label: 'Início', icon: 'home' },
  { id: 'entradas', label: 'Entradas', icon: 'history' },
  { id: 'mais', label: 'Mais', icon: 'more' },
];

const RECENT_VISITS_LIMIT = 5;

/**
 * De quanto em quanto tempo o cartão Portão recarrega os módulos
 * com a aba Início aberta e o app em primeiro plano. O backend
 * guarda a presença Tuya em cache de 20 s, por isso este ritmo não
 * martela a API Tuya (no máximo ~3 leituras/min por módulo).
 */
const GATE_DEVICES_REFRESH_INTERVAL_MS = 30_000;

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

/**
 * "Visto há X" a partir do `lastSeenAt` mais recente dos módulos:
 * torna visível a idade do estado mostrado no cartão Portão (a
 * nuvem Tuya pode demorar minutos a perceber a queda). Null sem
 * nenhum registo válido — nunca se inventa uma hora.
 */
function formatGateLastSeen(
  devices: readonly GateDeviceView[] | null,
): string | null {
  if (devices === null) {
    return null;
  }
  let latestMs: number | null = null;
  for (const device of devices) {
    if (device.lastSeenAt === null) {
      continue;
    }
    const seenMs = new Date(device.lastSeenAt).getTime();
    if (!Number.isNaN(seenMs) && (latestMs === null || seenMs > latestMs)) {
      latestMs = seenMs;
    }
  }
  if (latestMs === null) {
    return null;
  }
  const elapsedSeconds = Math.max(
    0,
    Math.floor((Date.now() - latestMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return 'Visto agora mesmo';
  }
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return elapsedMinutes === 1
      ? 'Visto há 1 min'
      : `Visto há ${elapsedMinutes} min`;
  }
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return elapsedHours === 1
      ? 'Visto há 1 hora'
      : `Visto há ${elapsedHours} horas`;
  }
  const elapsedDays = Math.floor(elapsedHours / 24);
  return elapsedDays === 1
    ? 'Visto há 1 dia'
    : `Visto há ${elapsedDays} dias`;
}

const CALL_OUTCOME_LABELS: Record<CallHistoryEntry['outcome'], string> = {
  answered: 'Atendida',
  missed: 'Perdida',
  canceled: 'Cancelada',
};

const NOTIFICATION_OUTCOME_LABELS: Record<
  MobileNotification['outcome'],
  string
> = {
  ringing: 'Tocando',
  answered: 'Atendida',
  missed: 'Perdida',
  canceled: 'Cancelada',
};

/**
 * Linha de uma notificação guardada: visitante, unidade, desfecho e
 * data/hora. Por ler, a linha tem fundo e ponto de destaque; lida,
 * fica igual às outras linhas da lista.
 */
function NotificationRow({
  notification,
  onPress,
  last = false,
}: {
  readonly notification: MobileNotification;
  readonly onPress: () => void;
  readonly last?: boolean;
}) {
  const unread = notification.readAt === null;
  const detail =
    `Unidade ${notification.unitCode} · ` +
    NOTIFICATION_OUTCOME_LABELS[notification.outcome];
  return (
    <Pressable
      style={[
        styles.homeVisitRow,
        unread ? styles.homeNotificationRowUnread : null,
        last ? styles.homeVisitRowLast : null,
      ]}
      onPress={onPress}
      accessibilityLabel={`Notificação de ${notification.visitorName || 'Visitante'}`}
    >
      <View style={styles.homeVisitAvatar}>
        <Text style={styles.homeVisitAvatarText}>
          {initialOf(notification.visitorName)}
        </Text>
      </View>
      <View style={styles.homeVisitInfo}>
        <Text style={styles.homeVisitName}>
          {notification.visitorName || 'Visitante'}
        </Text>
        <Text style={styles.homeVisitDetail}>{detail}</Text>
      </View>
      {unread ? <View style={styles.homeNotificationDot} /> : null}
      <Text style={styles.homeVisitDate}>
        {formatRelativeDateTime(notification.deliveredAt)}
      </Text>
    </Pressable>
  );
}

/**
 * Linha do histórico de chamadas. Com foto do visitante
 * (capturada na chamada atendida), a miniatura substitui o avatar
 * de iniciais e tocar na linha amplia a foto; sem foto, a linha é
 * a de sempre, sem toque.
 */
function CallHistoryRow({
  call,
  last = false,
}: {
  readonly call: CallHistoryEntry;
  readonly last?: boolean;
}) {
  const [photoOpen, setPhotoOpen] = useState(false);
  const detail =
    `${unitLabel(call)} · ${CALL_OUTCOME_LABELS[call.outcome]}` +
    (call.durationSeconds !== null
      ? ` · ${formatDuration(call.durationSeconds)}`
      : '');
  // Foto do visitante desativada (2026-12-15): não exibir.
  const photo: string | null = null;
  const content = (
    <>
      {photo ? (
        <Image
          source={{ uri: photo }}
          style={styles.homeVisitPhoto}
          accessibilityLabel={`Foto de ${call.visitorName ?? 'Visitante'}`}
        />
      ) : (
        <View style={styles.homeVisitAvatar}>
          <Text style={styles.homeVisitAvatarText}>
            {initialOf(call.visitorName)}
          </Text>
        </View>
      )}
      <View style={styles.homeVisitInfo}>
        <Text style={styles.homeVisitName}>
          {call.visitorName ?? 'Visitante'}
        </Text>
        <Text style={styles.homeVisitDetail}>{detail}</Text>
      </View>
      <Text style={styles.homeVisitDate}>
        {formatRelativeDateTime(call.startedAt)}
      </Text>
    </>
  );
  if (!photo) {
    return (
      <View style={[styles.homeVisitRow, last ? styles.homeVisitRowLast : null]}>
        {content}
      </View>
    );
  }
  return (
    <>
      <Pressable
        style={[styles.homeVisitRow, last ? styles.homeVisitRowLast : null]}
        onPress={() => setPhotoOpen(true)}
        accessibilityLabel={`Ver a foto de ${call.visitorName ?? 'Visitante'}`}
      >
        {content}
      </Pressable>
      <Modal
        visible={photoOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setPhotoOpen(false)}
      >
        <View style={styles.homePhotoModalBackdrop}>
          <Image
            source={{ uri: photo }}
            style={styles.homePhotoModalImage}
            resizeMode="contain"
            accessibilityLabel={`Foto de ${call.visitorName ?? 'Visitante'}`}
          />
          <Text style={styles.homePhotoModalCaption}>
            {call.visitorName ?? 'Visitante'} · {detail}
          </Text>
          <Pressable
            style={styles.homePhotoModalClose}
            onPress={() => setPhotoOpen(false)}
            accessibilityLabel="Fechar a foto"
          >
            <Text style={styles.homePhotoModalCloseText}>Fechar</Text>
          </Pressable>
        </View>
      </Modal>
    </>
  );
}

function VisitRow({
  visit,
  last = false,
}: {
  readonly visit: PendingVisit;
  readonly last?: boolean;
}) {
  return (
    <View style={[styles.homeVisitRow, last ? styles.homeVisitRowLast : null]}>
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
  /**
   * Sessão trocada de imóvel (seletor na aba Mais): o App atualiza
   * o token, religa o socket com a sessão nova e regista o push.
   * A tela recarrega sozinha pelo efeito que depende do token, e a
   * interface (morador vs. casa de temporada) segue o
   * `organizationType` da sessão nova.
   */
  readonly onSessionSwitched: (token: string) => void;
}

export function HomeScreen({
  token,
  signalingConnected,
  onLogout,
  onSessionSwitched,
}: HomeScreenProps) {
  const [activeTab, setActiveTab] = useState<HomeTab>('inicio');
  // Tela de convidados aberta a partir do cartão Visitante (não é
  // uma aba: sobrepõe o conteúdo da aba e volta com "Voltar").
  const [guestLinksOpen, setGuestLinksOpen] = useState(false);
  // Tela de códigos de acesso (casa de temporada), mesmo padrão da
  // tela de convidados: sobrepõe a aba Início e volta com "Voltar".
  const [accessCodesOpen, setAccessCodesOpen] = useState(false);
  // Aberta pela ação rápida "Nova senha" (foco no formulário).
  const [accessCodesFocusCreate, setAccessCodesFocusCreate] =
    useState(false);
  // Tela do QR do portão (casa de temporada), mesmo padrão.
  const [seasonalQrOpen, setSeasonalQrOpen] = useState(false);
  // Senhas da casa para o cartão de resumo da tela inicial
  // seasonal: null enquanto não carregaram.
  const [seasonalCodes, setSeasonalCodes] = useState<
    readonly AccessCodeView[] | null
  >(null);
  const [seasonalCodesError, setSeasonalCodesError] = useState<
    string | null
  >(null);
  // Puxar-para-atualizar da aba Entradas.
  const [entriesReloadKey, setEntriesReloadKey] = useState(0);
  const [entriesRefreshing, setEntriesRefreshing] = useState(false);
  // Formulário de conta aberto a partir da aba Mais (editar nome /
  // trocar senha): sobrepõe o conteúdo da aba como a tela de
  // convidados e volta com "Voltar" ou o botão voltar do Android.
  const [accountFormView, setAccountFormView] =
    useState<AccountFormView | null>(null);
  // Seletor de imóvel (aba Mais): troca em curso (tenant+papel) e
  // erro da última tentativa. Visível só com 2+ vínculos utilizáveis
  // no `memberships` do /auth/me.
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionView | null>(null);
  const [visits, setVisits] = useState<readonly PendingVisit[]>([]);
  const [visitsError, setVisitsError] = useState<string | null>(null);
  // Histórico de chamadas terminadas do morador (só as dele — ver
  // GET /mobile/calls/history): null enquanto não carregou.
  const [calls, setCalls] = useState<readonly CallHistoryEntry[] | null>(
    null,
  );
  const [callsError, setCallsError] = useState<string | null>(null);
  // Notificações guardadas (GET /mobile/notifications): null
  // enquanto não carregaram. O selo da aba precisa do nº de não
  // lidas antes de a aba abrir, por isso carregam-se no arranque
  // como o histórico; abrir a aba volta a carregar (ver
  // refreshNotifications).
  const [notifications, setNotifications] = useState<
    readonly MobileNotification[] | null
  >(null);
  const [notificationsError, setNotificationsError] = useState<string | null>(
    null,
  );
  const [unreadCount, setUnreadCount] = useState(0);
  // Guarda contra dois recarregamentos da aba em simultâneo.
  const notificationsRefreshingRef = useRef(false);
  // Módulos do portão: null enquanto não carregaram (o selo só se
  // mostra depois de saber a lista real — nunca inventado).
  const [devices, setDevices] = useState<readonly GateDeviceView[] | null>(
    null,
  );
  const [devicesError, setDevicesError] = useState<string | null>(null);
  // Atualização do cartão Portão: app em primeiro plano, indicador
  // do puxar-para-atualizar e guarda contra pedidos sobrepostos.
  const [appForeground, setAppForeground] = useState(
    AppState.currentState === 'active',
  );
  const [devicesRefreshing, setDevicesRefreshing] = useState(false);
  const devicesRefreshingRef = useRef(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Seletor multi-portão: visível só com 2+ módulos ativos; o último
  // escolhido neste imóvel aparece marcado no seletor.
  const [gatePickerVisible, setGatePickerVisible] = useState(false);
  const [lastGateDeviceId, setLastGateDeviceId] = useState<string | null>(
    null,
  );
  const [chosenGateName, setChosenGateName] = useState<string | null>(null);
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
  // Permissão de notificações negada: sem ela a chamada não toca
  // nem aparece com o app fechado. Começa `true` para o aviso não
  // piscar antes da primeira verificação; o "Agora não" esconde o
  // aviso só nesta sessão do app (não é guardado — volta no próximo
  // arranque enquanto a permissão continuar negada).
  const [notificationPermissionGranted, setNotificationPermissionGranted] =
    useState(true);
  const notificationPermissionGrantedRef = useRef(true);
  const [notificationWarningDismissed, setNotificationWarningDismissed] =
    useState(false);
  // Recarregamento manual da sessão ("Tentar novamente") e aviso de
  // servidor a acordar durante uma espera longa da sessão.
  const [sessionReloadKey, setSessionReloadKey] = useState(0);
  const [sessionWaking, setSessionWaking] = useState(false);
  // A foto de destaque falhou a carregar (URL inválida ou sem rede):
  // mostra-se o painel padrão em vez de um espaço vazio.
  const [heroImageFailed, setHeroImageFailed] = useState(false);

  /**
   * Verifica a permissão de notificações (sem pedir). Quando ela
   * passa de negada a concedida — pelo botão do aviso ou nas
   * configurações do aparelho — regista o token push: no arranque
   * sem permissão o registo foi saltado, e sem token no backend a
   * chamada continuaria sem chegar com o app fechado até ao
   * próximo arranque.
   */
  const checkNotificationPermission = useCallback(async () => {
    const granted = await isNotificationPermissionGranted();
    const wasGranted = notificationPermissionGrantedRef.current;
    notificationPermissionGrantedRef.current = granted;
    setNotificationPermissionGranted(granted);
    if (granted) {
      setNotificationWarningDismissed(false);
      if (!wasGranted) {
        void registerCurrentPushToken(tokenRef.current);
      }
    }
  }, []);

  useEffect(() => {
    void checkNotificationPermission();
  }, [checkNotificationPermission]);

  /** Botão "Permitir notificações" do aviso: pede e reverifica. */
  async function requestNotificationPermissionFromWarning() {
    await requestPushPermission();
    await checkNotificationPermission();
  }

  useEffect(() => {
    let cancelled = false;
    const wakingTimer = setTimeout(() => {
      if (!cancelled) {
        setSessionWaking(true);
      }
    }, SERVER_WAKING_AFTER_MS);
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
        void readLastGateDeviceId(view.tenantId).then(setLastGateDeviceId);
        // Visitas, histórico, notificações e módulos carregam em
        // paralelo, uma só vez; cada um falha sem deitar o outro
        // abaixo (401 em qualquer deles é sessão morta -> login).
        // Gestor da casa de temporada não recebe chamadas: visitas,
        // histórico e notificações nem se pedem (as abas dele são
        // Início/Entradas/Mais). Os módulos do portão pedem-se na
        // mesma, para o cartão Portão mostrar o estado real.
        const seasonalSession =
          view.organizationType === 'seasonal_house';
        const [
          visitsOutcome,
          devicesOutcome,
          callsOutcome,
          notificationsOutcome,
        ] = await Promise.allSettled([
          seasonalSession
            ? Promise.resolve([] as readonly PendingVisit[])
            : listPendingVisits(token),
          listGateDevices(token),
          seasonalSession
            ? Promise.resolve([] as readonly CallHistoryEntry[])
            : listCallHistory(token),
          seasonalSession
            ? Promise.resolve({
                notifications: [] as readonly MobileNotification[],
                unreadCount: 0,
              })
            : listNotifications(token),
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
        if (notificationsOutcome.status === 'fulfilled') {
          setNotifications(notificationsOutcome.value.notifications);
          setUnreadCount(notificationsOutcome.value.unreadCount);
          setNotificationsError(null);
        } else {
          const notificationsFailure: unknown = notificationsOutcome.reason;
          if (
            notificationsFailure instanceof ApiError &&
            notificationsFailure.status === 401
          ) {
            await clearSession();
            onLogout();
            return;
          }
          setNotifications([]);
          setUnreadCount(0);
          setNotificationsError('Não foi possível carregar as notificações.');
        }
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) {
          void clearSession().then(onLogout);
          return;
        }
        if (!cancelled) {
          setError(
            err instanceof ApiTimeoutError
              ? 'O servidor demorou demais para responder. Verifique a conexão e tente novamente.'
              : 'Não foi possível carregar os dados da sessão.',
          );
        }
      })
      .finally(() => {
        clearTimeout(wakingTimer);
        if (!cancelled) {
          setSessionWaking(false);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
      clearTimeout(wakingTimer);
    };
  }, [token, onLogout, sessionReloadKey]);

  /** "Tentar novamente" depois de a sessão falhar a carregar. */
  function retrySessionLoad() {
    setError(null);
    setLoading(true);
    setSessionWaking(false);
    setSessionReloadKey((current) => current + 1);
  }

  /**
   * Recarrega só os módulos do portão (selo Online/Offline/Sem
   * sinal e "visto há X"). Usado pelo polling da aba Início, pela
   * volta ao primeiro plano, ao reabrir a aba e pelo
   * puxar-para-atualizar. Uma falha mantém a última lista conhecida
   * e mostra o erro — nunca inventa estado; 401 é sessão morta.
   */
  const refreshGateDevices = useCallback(
    async (showIndicator = false) => {
      if (devicesRefreshingRef.current) {
        return;
      }
      devicesRefreshingRef.current = true;
      if (showIndicator) {
        setDevicesRefreshing(true);
      }
      const requestToken = token;
      try {
        const result = await listGateDevices(requestToken);
        if (tokenRef.current !== requestToken) {
          return;
        }
        setDevices(result);
        setDevicesError(null);
      } catch (err) {
        if (tokenRef.current !== requestToken) {
          return;
        }
        if (err instanceof ApiError && err.status === 401) {
          await clearSession();
          onLogout();
          return;
        }
        setDevices((current) => current ?? []);
        setDevicesError(
          'Não foi possível carregar os dispositivos do portão.',
        );
      } finally {
        devicesRefreshingRef.current = false;
        if (showIndicator) {
          setDevicesRefreshing(false);
        }
      }
    },
    [token, onLogout],
  );

  // Polling do cartão Portão: só com a aba Início visível (sem a
  // tela de convidados por cima), app em primeiro plano e a lista
  // inicial já carregada. Fora disso o intervalo nem existe — sem
  // gasto de bateria nem chamadas à API em segundo plano.
  const devicesLoaded = devices !== null;
  useEffect(() => {
    if (
      activeTab !== 'inicio' ||
      guestLinksOpen ||
      accessCodesOpen ||
      seasonalQrOpen ||
      !appForeground ||
      !devicesLoaded
    ) {
      return;
    }
    const interval = setInterval(() => {
      void refreshGateDevices();
    }, GATE_DEVICES_REFRESH_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [
    activeTab,
    guestLinksOpen,
    accessCodesOpen,
    seasonalQrOpen,
    appForeground,
    devicesLoaded,
    refreshGateDevices,
  ]);

  // Voltar ao primeiro plano recarrega já (sem esperar pelo próximo
  // ciclo do polling) quando a aba Início está visível.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      const foreground = state === 'active';
      setAppForeground(foreground);
      if (foreground) {
        // Voltou das configurações do aparelho: o aviso de
        // notificações limpa sozinho se a permissão foi concedida.
        void checkNotificationPermission();
        if (activeTab === 'inicio' && !guestLinksOpen && !accessCodesOpen && !seasonalQrOpen) {
          void refreshGateDevices();
        }
      }
    });
    return () => subscription.remove();
  }, [
    activeTab,
    guestLinksOpen,
    accessCodesOpen,
    seasonalQrOpen,
    refreshGateDevices,
    checkNotificationPermission,
  ]);

  useEffect(() => {
    if (!guestLinksOpen && !accessCodesOpen && !seasonalQrOpen) {
      return;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        setGuestLinksOpen(false);
        setAccessCodesOpen(false);
        setSeasonalQrOpen(false);
        return true;
      },
    );
    return () => subscription.remove();
  }, [guestLinksOpen, accessCodesOpen, seasonalQrOpen]);

  async function openGateNow(device?: GateDeviceView) {
    setGateError(null);
    setGateResult(null);
    setChosenGateName(device?.name ?? null);
    setGateLoading(true);
    try {
      const result = await openGate(
        token,
        device ? { gateDeviceId: device.id } : {},
      );
      setGateResult(result);
      if (device && session) {
        setLastGateDeviceId(device.id);
        void saveLastGateDeviceId(session.tenantId, device.id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setGateError('O seu papel não permite abrir o portão.');
      } else if (err instanceof ApiError && err.status === 409) {
        setGateError(
          device
            ? `Não foi possível abrir ${device.name}: o módulo pode já não estar ativo.`
            : 'Não foi possível abrir o portão: nenhum dispositivo configurado neste imóvel.',
        );
      } else if (err instanceof ApiError && err.status === 404 && device) {
        setGateError(
          `Não foi possível abrir ${device.name}: o módulo já não existe neste imóvel.`,
        );
      } else {
        setGateError('Não foi possível enviar o comando de abertura do portão.');
      }
    } finally {
      setGateLoading(false);
    }
  }

  // Botão do portão do cartão da home — sempre com confirmação
  // nomeando o portão/imóvel, para um toque acidental não abrir o
  // portão (polish, item 3). Com 2+ módulos ativos, a confirmação
  // vive dentro do próprio seletor (confirmBeforeOpen: escolher →
  // "Abrir <nome>?" na mesma folha, um toque extra no máximo, sem
  // segundo diálogo). Com 1 módulo ativo, confirma-se esse módulo
  // pelo nome e abre-se ele explicitamente. Com 0 módulos ou a
  // lista por carregar/falhada, confirma-se o portão do imóvel e
  // mantém-se o pedido sem módulo de sempre (o backend responde o
  // erro conhecido). Durante a chamada NÃO há confirmação — o
  // visitante está à espera e a abertura é sensível ao tempo; esse
  // botão é do App.tsx/CallScreen e não passa por aqui.
  function onOpenGatePress() {
    const active = activeGateDevices(devices);
    if (active.length >= 2) {
      setGatePickerVisible(true);
      return;
    }
    const device = active.length === 1 ? active[0] : undefined;
    const propertyName = session?.organizationName?.trim() || null;
    Alert.alert(
      device ? `Abrir ${device.name}?` : 'Abrir o portão?',
      propertyName
        ? `O portão de ${propertyName} será aberto agora.`
        : 'O portão será aberto agora.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Abrir portão',
          onPress: () => void openGateNow(device),
        },
      ],
    );
  }

  /**
   * Recarrega as notificações quando a aba fica ativa: lista e selo
   * frescos (as chamadas que chegaram entretanto). Não corre
   * enquanto o carregamento inicial ainda não chegou — esse já
   * preenche a lista e o selo — nem duas vezes em simultâneo.
   */
  async function refreshNotifications() {
    if (notifications === null || notificationsRefreshingRef.current) {
      return;
    }
    notificationsRefreshingRef.current = true;
    try {
      const result = await listNotifications(token);
      setNotifications(result.notifications);
      setUnreadCount(result.unreadCount);
      setNotificationsError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await clearSession();
        onLogout();
        return;
      }
      setNotificationsError('Não foi possível carregar as notificações.');
    } finally {
      notificationsRefreshingRef.current = false;
    }
  }

  /**
   * Tocar numa notificação marca-a como lida (POST .../read) e
   * atualiza a linha e o selo. Não abre a chamada: uma notificação
   * 'ringing' na lista é um toque que já passou — quando a chamada
   * está mesmo a tocar, o App mostra a tela de chamada recebida em
   * vez das abas; e reabrir a chamada a partir daqui exigiria
   * reconstruir o evento de sinalização (roomId, morador-alvo) que
   * a notificação não traz, além de mexer na máquina de estados de
   * chamada do App.tsx. Best-effort: se o pedido falhar, a linha
   * fica por ler.
   */
  async function markNotificationAsRead(notification: MobileNotification) {
    if (notification.readAt !== null) {
      return;
    }
    try {
      await markNotificationRead(token, notification.id);
      setNotifications((current) =>
        current === null
          ? current
          : current.map((item) =>
              item.id === notification.id
                ? { ...item, readAt: new Date().toISOString() }
                : item,
            ),
      );
      setUnreadCount((current) => Math.max(0, current - 1));
    } catch {
      // Fica por ler: o próximo carregamento volta a tentar.
    }
  }

  /** Marca todas as notificações como lidas (POST .../read-all). */
  async function markAllNotificationsAsRead() {
    if (unreadCount === 0) {
      return;
    }
    try {
      await markAllNotificationsRead(token);
      setNotifications((current) =>
        current === null
          ? current
          : current.map((item) =>
              item.readAt === null
                ? { ...item, readAt: new Date().toISOString() }
                : item,
            ),
      );
      setUnreadCount(0);
    } catch {
      // O selo e as linhas ficam como estão.
    }
  }

  // "Sair" pede confirmação (polish, item 3): um toque acidental
  // na aba Mais não pode encerrar a sessão — voltar a entrar exige
  // email e senha. Só o botão Sair confirma; a saída forçada por
  // sessão expirada (401) e o "Sair de todos os aparelhos" (que já
  // tem a sua confirmação) chamam logout() direto.
  function confirmLogout() {
    Alert.alert(
      'Sair da conta?',
      'Você precisará entrar novamente com seu e-mail e senha para usar o MoraVoz neste aparelho.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Sair',
          style: 'destructive',
          onPress: () => void logout(),
        },
      ],
    );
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

  const canManageAccessCodes =
    session !== null &&
    ACCESS_CODE_MANAGE_ROLES.includes(session.role) &&
    (session.organizationType == null ||
      session.organizationType === 'seasonal_house');

  // Interface do gestor da casa de temporada (organizationType do
  // /auth/me): tela inicial própria, abas Início/Entradas/Mais e
  // sem avisos de chamada — ele não recebe chamadas, o hóspede
  // entra com a senha no QR do portão.
  // Vínculos utilizáveis no app (seletor de imóvel): técnico/
  // dependente não têm interface aqui e ficam fora da lista.
  const switchableMemberships = (session?.memberships ?? []).filter(
    (membership) => isAppLoginRole(membership.role),
  );

  /**
   * Troca de imóvel pela aba Mais (POST /auth/switch): a sessão
   * nova já fica guardada pelo cliente da API; aqui limpa-se o
   * estado do imóvel anterior (nada dele pode aparecer no novo),
   * volta-se à aba Início e avisa-se o App para religar o socket.
   * Falha honesta: 404 = vínculo já não está disponível; o resto é
   * ligação/servidor. A sessão atual não muda quando falha.
   */
  async function switchToProperty(membership: SessionMembership) {
    const key = `${membership.tenantId}-${membership.role}`;
    if (switchingKey !== null) {
      return;
    }
    setSwitchError(null);
    setSwitchingKey(key);
    try {
      const result = await switchProperty(
        token,
        membership.tenantId,
        membership.role,
      );
      setGuestLinksOpen(false);
      setAccessCodesOpen(false);
      setAccessCodesFocusCreate(false);
      setSeasonalQrOpen(false);
      setAccountFormView(null);
      setSeasonalCodes(null);
      setSeasonalCodesError(null);
      setVisits([]);
      setVisitsError(null);
      setCalls(null);
      setCallsError(null);
      setNotifications(null);
      setNotificationsError(null);
      setUnreadCount(0);
      setDevices(null);
      setDevicesError(null);
      setGateResult(null);
      setGateError(null);
      setChosenGateName(null);
      setHeroImageFailed(false);
      setActiveTab('inicio');
      setLoading(true);
      onSessionSwitched(result.token);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setSwitchError(
          'Este imóvel já não está disponível para a sua conta.',
        );
        // A lista pode estar desatualizada: recarregar a sessão.
        retrySessionLoad();
      } else if (err instanceof ApiTimeoutError) {
        setSwitchError(
          'O servidor demorou demais para responder. Verifique a conexão e tente novamente.',
        );
      } else {
        setSwitchError(
          'Não foi possível trocar de imóvel. Verifique a conexão e tente novamente.',
        );
      }
    } finally {
      setSwitchingKey(null);
    }
  }

  const isSeasonalHouse = session?.organizationType === 'seasonal_house';
  const visibleTabs = isSeasonalHouse ? SEASONAL_TABS : TABS;

  // Botão Abrir Portão do gestor (decisão de Marcio, 2026-12-13):
  // só o org_admin da casa de temporada — espelha a regra do
  // backend (`canOpenGate(role, organizationType)`), que continua
  // a ser a autoridade e volta a validar papel, tipo do imóvel e
  // vínculo ativo. O org_admin de condomínio/residência não vê
  // botão nenhum aqui (a interface dele é a de morador/gestão web).
  const canOpenSeasonalGate =
    isSeasonalHouse && session?.role === 'org_admin';

  const refreshSeasonalCodes = useCallback(async () => {
    try {
      const listed = await listAccessCodes(token);
      setSeasonalCodes(listed);
      setSeasonalCodesError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await clearSession();
        onLogout();
        return;
      }
      setSeasonalCodes((current) => current ?? []);
      setSeasonalCodesError(
        'Não foi possível carregar as senhas de acesso.',
      );
    }
  }, [token, onLogout]);

  useEffect(() => {
    if (isSeasonalHouse) {
      void refreshSeasonalCodes();
    }
  }, [isSeasonalHouse, refreshSeasonalCodes]);

  // Se a sessão passar a seasonal com uma aba de morador aberta
  // (troca de vínculo), volta ao Início — Histórico/Notificações
  // não existem para o gestor.
  useEffect(() => {
    if (
      isSeasonalHouse &&
      (activeTab === 'historico' || activeTab === 'notificacoes')
    ) {
      setActiveTab('inicio');
    }
  }, [isSeasonalHouse, activeTab]);

  // Estado do selo do Portão, sempre a partir da lista real de
  // módulos: online se algum estiver online; sem sinal se nenhum
  // estiver online mas algum estiver desconhecido (o backend não
  // conseguiu confirmar — ex.: nuvem Tuya inacessível; não é
  // offline); offline se há módulos e todos estão offline; sem
  // dispositivo se a lista está vazia.
  const deviceState = (device: GateDeviceView) =>
    device.onlineState ?? (device.online ? 'online' : 'offline');
  const gateStatus: 'online' | 'offline' | 'unknown' | 'none' | null =
    devices === null
      ? null
      : devices.length === 0
        ? 'none'
        : devices.some((device) => deviceState(device) === 'online')
          ? 'online'
          : devices.some((device) => deviceState(device) === 'unknown')
            ? 'unknown'
            : 'offline';

  const gateLastSeenLabel = formatGateLastSeen(devices);

  // Resumo de senhas da tela inicial seasonal, derivado da lista
  // real: senha ativa agora (a expirar primeiro) ou próxima
  // estadia agendada; sem nenhuma das duas, diz-se isso mesmo.
  const seasonalCurrentCode =
    seasonalCodes === null ? null : currentAccessCode(seasonalCodes);
  const seasonalNextCode =
    seasonalCodes === null || seasonalCurrentCode !== null
      ? null
      : nextAccessCode(seasonalCodes);

  const firstName = firstNameOf(session?.fullName ?? null);

  // Foto de destaque da tela inicial: a fotografia da entrada
  // cadastrada do imóvel; se só o logótipo existir, usa-se ele; sem
  // imagem nenhuma, o painel padrão da identidade MoraVoz. Quando a
  // sessão muda (novo login), volta a tentar carregar a foto.
  const heroPhotoUri =
    session?.organizationEntrancePhotoUrl ??
    session?.organizationLogoUrl ??
    null;
  useEffect(() => {
    setHeroImageFailed(false);
  }, [heroPhotoUri]);

  const heroContent = (
    <>
      <Text style={styles.heroGreeting}>
        {firstName ? `Olá, ${firstName}!` : 'Olá!'}
      </Text>
      <Text style={styles.heroSubtitle}>
        {session?.organizationName?.trim()
          ? session.organizationName.trim()
          : 'Tudo certo por aqui'}
      </Text>
      <View style={styles.heroStatusPill}>
        <View
          style={
            isSeasonalHouse
              ? gateStatus === 'online'
                ? styles.heroStatusDot
                : styles.heroStatusDotOff
              : signalingConnected
                ? styles.heroStatusDot
                : styles.heroStatusDotOff
          }
        />
        <Text style={styles.heroStatusText}>
          {isSeasonalHouse
            ? gateStatus === 'online'
              ? 'Portão online'
              : gateStatus === 'offline'
                ? 'Portão offline'
                : gateStatus === 'none'
                  ? 'Sem módulo de portão'
                  : 'Casa de temporada'
            : signalingConnected
              ? 'Sistema Online'
              : 'Conectando ao servidor…'}
        </Text>
      </View>
    </>
  );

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
          onPress={() => {
            setAccountFormView(null);
            setActiveTab('mais');
          }}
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
        refreshControl={
          activeTab === 'inicio' &&
          !guestLinksOpen &&
          !accessCodesOpen &&
          !seasonalQrOpen ? (
            <RefreshControl
              refreshing={devicesRefreshing}
              onRefresh={() => {
                void refreshGateDevices(true);
                if (isSeasonalHouse) {
                  void refreshSeasonalCodes();
                }
              }}
              tintColor={theme.secondary}
              colors={[theme.secondary]}
            />
          ) : activeTab === 'entradas' && isSeasonalHouse ? (
            <RefreshControl
              refreshing={entriesRefreshing}
              onRefresh={() =>
                setEntriesReloadKey((current) => current + 1)
              }
              tintColor={theme.secondary}
              colors={[theme.secondary]}
            />
          ) : undefined
        }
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
        ) : accessCodesOpen && session ? (
          <>
            <Pressable
              style={styles.buttonSecondary}
              onPress={() => {
                setAccessCodesOpen(false);
                setAccessCodesFocusCreate(false);
                if (isSeasonalHouse) {
                  // O resumo da tela inicial reflete criar/editar/
                  // revogar feitos aqui dentro.
                  void refreshSeasonalCodes();
                }
              }}
            >
              <Text style={styles.buttonSecondaryText}>← Voltar</Text>
            </Pressable>
            <AccessCodesSection
              token={token}
              unitId={session.unitId}
              organizationName={session.organizationName ?? null}
              autoFocusCreate={accessCodesFocusCreate}
            />
          </>
        ) : seasonalQrOpen && session ? (
          <>
            <Pressable
              style={styles.buttonSecondary}
              onPress={() => setSeasonalQrOpen(false)}
            >
              <Text style={styles.buttonSecondaryText}>← Voltar</Text>
            </Pressable>
            <SeasonalQrSection
              token={token}
              organizationName={session.organizationName ?? null}
            />
          </>
        ) : accountFormView && session ? (
          <AccountForm
            token={token}
            session={session}
            view={accountFormView}
            onBack={() => setAccountFormView(null)}
            onSessionUpdated={(profile) =>
              // Mescla defensiva: o perfil do PATCH tem o mesmo
              // formato do GET /auth/me, mas nenhum campo local
              // (foto/logo do imóvel, e-mail) se perde se vier
              // ausente ou nulo na resposta.
              setSession((current) =>
                current
                  ? {
                      ...current,
                      ...profile,
                      organizationLogoUrl:
                        profile.organizationLogoUrl ??
                        current.organizationLogoUrl,
                      organizationEntrancePhotoUrl:
                        profile.organizationEntrancePhotoUrl ??
                        current.organizationEntrancePhotoUrl,
                      organizationName:
                        profile.organizationName ??
                        current.organizationName,
                      organizationType:
                        profile.organizationType ??
                        current.organizationType,
                      email: profile.email ?? current.email,
                    }
                  : profile,
              )
            }
            onSessionExpired={() => void logout()}
            onAccountDeleted={() => void logout()}
          />
        ) : (
          <>
        {activeTab === 'inicio' ? (
          <>
            {session && !isSeasonalHouse && fullScreenIntentBlocked ? (
              <View style={styles.warningBox}>
                <Text style={styles.warningText}>
                  Para a chamada abrir em tela cheia com o app fechado e
                  os botões Atender/Recusar aparecerem na notificação,
                  ative as notificações em tela cheia nas configurações do
                  aparelho.
                </Text>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={() => openFullScreenIntentSettings()}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Abrir configurações
                  </Text>
                </Pressable>
              </View>
            ) : null}
            {session &&
            !isSeasonalHouse &&
            !notificationPermissionGranted &&
            !notificationWarningDismissed ? (
              <View style={styles.warningBox}>
                <Text style={styles.warningText}>
                  As notificações estão desativadas. Sem essa permissão,
                  as chamadas do portão não vão tocar nem aparecer com o
                  aplicativo fechado. Ative as notificações para não
                  perder chamadas.
                </Text>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={() =>
                    void requestNotificationPermissionFromWarning()
                  }
                >
                  <Text style={styles.buttonSecondaryText}>
                    Permitir notificações
                  </Text>
                </Pressable>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={() => {
                    void Linking.openSettings().catch(() => undefined);
                  }}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Abrir configurações
                  </Text>
                </Pressable>
                <Pressable
                  style={styles.warningDismiss}
                  onPress={() => setNotificationWarningDismissed(true)}
                  accessibilityLabel="Agora não"
                >
                  <Text style={styles.warningDismissText}>Agora não</Text>
                </Pressable>
              </View>
            ) : null}
            {loading ? <Text style={styles.bodyText}>Carregando dados da sessão…</Text> : null}
            {loading && sessionWaking ? (
              <View style={styles.infoBox}>
                <Text style={styles.infoText}>
                  O servidor está acordando… Isso pode levar até um
                  minuto. Não feche o aplicativo.
                </Text>
              </View>
            ) : null}
            {error ? (
              <>
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>{error}</Text>
                </View>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={retrySessionLoad}
                  disabled={loading}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Tentar novamente
                  </Text>
                </Pressable>
              </>
            ) : null}
            {session ? (
              <>
                {heroPhotoUri && !heroImageFailed ? (
                  <ImageBackground
                    source={{ uri: heroPhotoUri }}
                    style={styles.heroImage}
                    imageStyle={styles.heroImageBackground}
                    resizeMode="cover"
                    onError={() => setHeroImageFailed(true)}
                  >
                    <View style={styles.heroOverlay} />
                    <View style={styles.heroContent}>{heroContent}</View>
                  </ImageBackground>
                ) : (
                  <View style={styles.heroFallback}>
                    <View style={styles.heroContent}>{heroContent}</View>
                  </View>
                )}

                <View style={styles.card}>
                  <View style={styles.homeGateHeader}>
                    <View style={styles.homeCardIconTile}>
                      <Icon name="gate" size={26} color="#FFFFFF" />
                    </View>
                    <View style={styles.homeCardTitleBlock}>
                      <Text style={styles.homeGateTitle}>Portão</Text>
                      <Text style={styles.homeGateSubtitle}>
                        {isSeasonalHouse
                          ? 'Entrada com senha no QR'
                          : 'Controle de acesso'}
                      </Text>
                      {gateLastSeenLabel ? (
                        <Text style={styles.homeGateLastSeen}>
                          {gateLastSeenLabel}
                        </Text>
                      ) : null}
                    </View>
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
                    ) : gateStatus === 'unknown' ? (
                      <View
                        style={[styles.homeBadge, styles.homeBadgeOffline]}
                      >
                        <Text style={styles.homeBadgeTextOffline}>
                          Sem sinal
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
                  {devicesError ? (
                    <View style={styles.errorBox}>
                      <Text style={styles.errorText}>{devicesError}</Text>
                    </View>
                  ) : null}
                  {canOpenGate && !isSeasonalHouse ? (
                    <>
                      <GradientButton
                        label={gateLoading ? 'Enviando…' : 'Abrir Portão'}
                        onPress={onOpenGatePress}
                        disabled={gateLoading}
                      />
                      {gateResult ? (
                        <View style={styles.infoBox}>
                          <Text style={styles.infoText}>
                            {chosenGateName
                              ? `${gateResult.deviceName ?? chosenGateName}: ${gateResult.message}`
                              : gateResult.message}
                          </Text>
                        </View>
                      ) : null}
                      {gateError ? (
                        <View style={styles.errorBox}>
                          <Text style={styles.errorText}>{gateError}</Text>
                        </View>
                      ) : null}
                    </>
                  ) : isSeasonalHouse ? (
                    <>
                      <Text style={styles.bodyText}>
                        O hóspede abre o portão escaneando o QR no
                        portão e digitando a senha de acesso — sem
                        chamada. Como gestor, você não recebe chamadas
                        desta casa, mas pode abrir o portão daqui
                        quando precisar.
                      </Text>
                      {canOpenSeasonalGate && gateStatus !== 'none' ? (
                        <>
                          <GradientButton
                            label={
                              gateLoading ? 'Enviando…' : 'Abrir Portão'
                            }
                            onPress={onOpenGatePress}
                            disabled={gateLoading}
                          />
                          {gateResult ? (
                            <View style={styles.infoBox}>
                              <Text style={styles.infoText}>
                                {chosenGateName
                                  ? `${gateResult.deviceName ?? chosenGateName}: ${gateResult.message}`
                                  : gateResult.message}
                              </Text>
                            </View>
                          ) : null}
                          {gateError ? (
                            <View style={styles.errorBox}>
                              <Text style={styles.errorText}>
                                {gateError}
                              </Text>
                            </View>
                          ) : null}
                        </>
                      ) : null}
                      {gateStatus === 'none' ? (
                        <View style={styles.warningBox}>
                          <Text style={styles.warningText}>
                            Nenhum módulo de portão está configurado
                            nesta casa: a senha sozinha não abre o
                            portão até o módulo ser instalado e
                            configurado.
                          </Text>
                        </View>
                      ) : gateStatus === 'offline' ? (
                        <View style={styles.warningBox}>
                          <Text style={styles.warningText}>
                            O módulo do portão está offline: enquanto
                            ele não voltar, a senha do hóspede não abre
                            o portão.
                          </Text>
                        </View>
                      ) : null}
                    </>
                  ) : (
                    <Text style={styles.bodyText}>
                      O seu papel não permite abrir o portão.
                    </Text>
                  )}
                </View>

                {isSeasonalHouse ? (
                  <>
                    <View style={[styles.card, { marginTop: 16 }]}>
                      <View style={styles.homeGateHeader}>
                        <View style={styles.homeCardIconTileVisitor}>
                          <Icon name="key" size={26} color="#FFFFFF" />
                        </View>
                        <View style={styles.homeCardTitleBlock}>
                          <Text style={styles.homeGateTitle}>
                            {seasonalCurrentCode
                              ? 'Senha ativa agora'
                              : seasonalNextCode
                                ? 'Próxima estadia'
                                : 'Senhas de acesso'}
                          </Text>
                          <Text style={styles.homeGateSubtitle}>
                            {seasonalCodes === null &&
                            !seasonalCodesError
                              ? 'Carregando as senhas…'
                              : seasonalCurrentCode
                                ? `${seasonalCurrentCode.label} · válida até ${formatDateTimePtBr(seasonalCurrentCode.validUntil)}`
                                : seasonalNextCode
                                  ? `${seasonalNextCode.label} · a partir de ${formatDateTimePtBr(seasonalNextCode.validFrom)}`
                                  : 'Nenhuma senha ativa no momento.'}
                          </Text>
                        </View>
                      </View>
                      {seasonalCodesError ? (
                        <>
                          <View style={styles.errorBox}>
                            <Text style={styles.errorText}>
                              {seasonalCodesError}
                            </Text>
                          </View>
                          <Pressable
                            style={styles.buttonSecondary}
                            onPress={() => void refreshSeasonalCodes()}
                          >
                            <Text style={styles.buttonSecondaryText}>
                              Tentar novamente
                            </Text>
                          </Pressable>
                        </>
                      ) : seasonalCodes !== null &&
                        !seasonalCurrentCode &&
                        !seasonalNextCode ? (
                        <Text style={styles.bodyText}>
                          Crie uma senha para o próximo hóspede entrar
                          pelo QR do portão.
                        </Text>
                      ) : null}
                    </View>

                    <View style={styles.seasonalQuickGrid}>
                      <Pressable
                        style={styles.seasonalQuickAction}
                        onPress={() => {
                          setAccessCodesFocusCreate(true);
                          setAccessCodesOpen(true);
                        }}
                        accessibilityLabel="Nova senha"
                      >
                        <View style={styles.homeCardIconTile}>
                          <Icon name="key" size={24} color="#FFFFFF" />
                        </View>
                        <Text style={styles.seasonalQuickLabel}>
                          Nova senha
                        </Text>
                        <Text style={styles.seasonalQuickHint}>
                          Para o próximo hóspede
                        </Text>
                      </Pressable>
                      <Pressable
                        style={styles.seasonalQuickAction}
                        onPress={() => {
                          setAccessCodesFocusCreate(false);
                          setAccessCodesOpen(true);
                        }}
                        accessibilityLabel="Senhas de acesso"
                      >
                        <View style={styles.homeCardIconTileVisitor}>
                          <Icon name="user" size={24} color="#FFFFFF" />
                        </View>
                        <Text style={styles.seasonalQuickLabel}>
                          Senhas de acesso
                        </Text>
                        <Text style={styles.seasonalQuickHint}>
                          Ver, editar e revogar
                        </Text>
                      </Pressable>
                      <Pressable
                        style={styles.seasonalQuickAction}
                        onPress={() => setSeasonalQrOpen(true)}
                        accessibilityLabel="QR do portão"
                      >
                        <View style={styles.homeCardIconTile}>
                          <Icon name="qr" size={24} color="#FFFFFF" />
                        </View>
                        <Text style={styles.seasonalQuickLabel}>
                          QR do portão
                        </Text>
                        <Text style={styles.seasonalQuickHint}>
                          O QR fixo da casa
                        </Text>
                      </Pressable>
                      <Pressable
                        style={styles.seasonalQuickAction}
                        onPress={() => setActiveTab('entradas')}
                        accessibilityLabel="Entradas"
                      >
                        <View style={styles.homeCardIconTileVisitor}>
                          <Icon name="history" size={24} color="#FFFFFF" />
                        </View>
                        <Text style={styles.seasonalQuickLabel}>
                          Entradas
                        </Text>
                        <Text style={styles.seasonalQuickHint}>
                          Aberturas do portão
                        </Text>
                      </Pressable>
                    </View>
                  </>
                ) : null}

                {!isSeasonalHouse && canUseGuestLinks ? (
                  <View style={[styles.card, { marginTop: 16 }]}>
                    <View style={styles.homeGateHeader}>
                      <View style={styles.homeCardIconTileVisitor}>
                        <Icon name="user" size={26} color="#FFFFFF" />
                      </View>
                      <View style={styles.homeCardTitleBlock}>
                        <Text style={styles.homeGateTitle}>Visitante</Text>
                        <Text style={styles.homeGateSubtitle}>
                          Crie um link para o visitante abrir o portão sem
                          chamada.
                        </Text>
                      </View>
                    </View>
                    <GradientButton
                      label="Criar link de convidado"
                      onPress={() => setGuestLinksOpen(true)}
                    />
                  </View>
                ) : null}

                {!isSeasonalHouse && canManageAccessCodes ? (
                  <View style={[styles.card, { marginTop: 16 }]}>
                    <View style={styles.homeGateHeader}>
                      <View style={styles.homeCardIconTileVisitor}>
                        <Icon name="gate" size={26} color="#FFFFFF" />
                      </View>
                      <View style={styles.homeCardTitleBlock}>
                        <Text style={styles.homeGateTitle}>
                          Códigos de acesso
                        </Text>
                        <Text style={styles.homeGateSubtitle}>
                          Senhas para hóspedes e visitantes abrirem o
                          portão da casa de temporada sem chamada.
                        </Text>
                      </View>
                    </View>
                    <GradientButton
                      label="Gerenciar códigos de acesso"
                      onPress={() => setAccessCodesOpen(true)}
                    />
                  </View>
                ) : null}

                {!isSeasonalHouse ? (
                  <>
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
                  <View style={styles.homeListCard}>
                    {visits
                      .slice(0, RECENT_VISITS_LIMIT)
                      .map((visit, index, list) => (
                        <VisitRow
                          key={visit.id}
                          visit={visit}
                          last={index === list.length - 1}
                        />
                      ))}
                  </View>
                )}
                  </>
                ) : null}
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
            ) : calls === null && error ? (
              <>
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>{error}</Text>
                </View>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={retrySessionLoad}
                  disabled={loading}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Tentar novamente
                  </Text>
                </Pressable>
              </>
            ) : calls === null ? (
              <Text style={styles.bodyText}>
                Carregando o histórico de chamadas…
              </Text>
            ) : calls.length === 0 ? (
              <Text style={styles.bodyText}>
                Nenhuma chamada registrada.
              </Text>
            ) : (
              <View style={styles.homeListCard}>
                {calls.map((call, index) => (
                  <CallHistoryRow
                    key={call.callId}
                    call={call}
                    last={index === calls.length - 1}
                  />
                ))}
              </View>
            )}
            <Text style={styles.homeSectionTitle}>Pedidos de visita</Text>
            {error && !session ? null : visitsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{visitsError}</Text>
              </View>
            ) : visits.length === 0 ? (
              <Text style={styles.bodyText}>
                Nenhum pedido de visita pendente.
              </Text>
            ) : (
              <View style={styles.homeListCard}>
                {visits.map((visit, index) => (
                  <VisitRow
                    key={visit.id}
                    visit={visit}
                    last={index === visits.length - 1}
                  />
                ))}
              </View>
            )}
          </>
        ) : null}

        {activeTab === 'notificacoes' ? (
          <>
            <View style={styles.homeSectionHeader}>
              <Text style={styles.homeSectionTitle}>Notificações</Text>
              {unreadCount > 0 ? (
                <Pressable
                  onPress={() => void markAllNotificationsAsRead()}
                >
                  <Text style={styles.homeSeeAll}>
                    Marcar todas como lidas
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {notificationsError ? (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{notificationsError}</Text>
              </View>
            ) : notifications === null && error ? (
              <>
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>{error}</Text>
                </View>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={retrySessionLoad}
                  disabled={loading}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Tentar novamente
                  </Text>
                </Pressable>
              </>
            ) : notifications === null ? (
              <Text style={styles.bodyText}>
                Carregando as notificações…
              </Text>
            ) : notifications.length === 0 ? (
              <Text style={styles.bodyText}>Nenhuma notificação.</Text>
            ) : (
              <View style={styles.homeListCard}>
                {notifications.map((notification, index) => (
                  <NotificationRow
                    key={notification.id}
                    notification={notification}
                    onPress={() => void markNotificationAsRead(notification)}
                    last={index === notifications.length - 1}
                  />
                ))}
              </View>
            )}
          </>
        ) : null}

        {activeTab === 'entradas' && isSeasonalHouse ? (
          <SeasonalEntriesSection
            token={token}
            reloadKey={entriesReloadKey}
            onLoadingChange={setEntriesRefreshing}
          />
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
                    {session.organizationName?.trim() ? (
                      <Text style={styles.homeProfileDetail}>
                        {session.organizationName.trim()}
                      </Text>
                    ) : null}
                    {session.email?.trim() ? (
                      <Text style={styles.homeProfileDetail}>
                        {session.email.trim()}
                      </Text>
                    ) : null}
                  </View>
                </View>
                {!isSeasonalHouse && fullScreenIntentBlocked ? (
                  <Pressable
                    style={styles.buttonSecondary}
                    onPress={() => openFullScreenIntentSettings()}
                  >
                    <Text style={styles.buttonSecondaryText}>
                      Abrir configurações de tela cheia
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : loading ? (
              <Text style={styles.bodyText}>Carregando dados da sessão…</Text>
            ) : (
              <>
                <View style={styles.errorBox}>
                  <Text style={styles.errorText}>
                    {error ??
                      'Não foi possível carregar os dados da sessão.'}
                  </Text>
                </View>
                <Pressable
                  style={styles.buttonSecondary}
                  onPress={retrySessionLoad}
                >
                  <Text style={styles.buttonSecondaryText}>
                    Tentar novamente
                  </Text>
                </Pressable>
              </>
            )}
            {session && switchableMemberships.length > 1 ? (
              <>
                <Text style={styles.homeSectionTitle}>Trocar de imóvel</Text>
                {switchError ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{switchError}</Text>
                  </View>
                ) : null}
                {switchableMemberships.map((membership) => {
                  const key = `${membership.tenantId}-${membership.role}`;
                  const isCurrent =
                    membership.tenantId === session.tenantId &&
                    membership.role === session.role;
                  const switching = switchingKey === key;
                  return (
                    <Pressable
                      key={key}
                      style={styles.buttonSecondary}
                      onPress={() => void switchToProperty(membership)}
                      disabled={isCurrent || switchingKey !== null}
                      accessibilityRole="button"
                      accessibilityLabel={`${propertyChoiceTitle(membership)}, ${propertyChoiceDetail(membership)}${isCurrent ? ', imóvel atual' : ''}`}
                      accessibilityState={{
                        disabled: isCurrent || switchingKey !== null,
                      }}
                    >
                      <Text style={styles.loginChoiceTitle}>
                        {propertyChoiceTitle(membership)}
                        {isCurrent ? ' · Atual' : ''}
                      </Text>
                      <Text style={styles.loginChoiceDetail}>
                        {switching
                          ? 'Trocando…'
                          : propertyChoiceDetail(membership)}
                      </Text>
                    </Pressable>
                  );
                })}
              </>
            ) : null}
            {session ? (
              <AccountMenu
                token={token}
                onEditName={() => setAccountFormView('edit-name')}
                onChangePassword={() =>
                  setAccountFormView('change-password')
                }
                onDeleteAccount={() =>
                  setAccountFormView('delete-account')
                }
                onLoggedOutAll={() => void logout()}
              />
            ) : null}
            {/* Sair sempre visível, mesmo sem sessão carregada: uma
                falha de rede nunca pode prender o morador na conta.
                Encerra só este aparelho; "Sair de todos os aparelhos"
                (no menu da conta, acima) encerra todas as sessões. */}
            <Pressable
              style={styles.buttonDanger}
              onPress={confirmLogout}
              accessibilityRole="button"
              accessibilityLabel="Sair"
            >
              <Text style={styles.buttonDangerText}>Sair</Text>
            </Pressable>
          </>
        ) : null}
          </>
        )}
      </ScrollView>

      <View style={styles.homeTabBar}>
        {visibleTabs.map((tab) => {
          const active = tab.id === activeTab;
          return (
            <Pressable
              key={tab.id}
              style={styles.homeTabButton}
              onPress={() => {
                setGuestLinksOpen(false);
                setAccessCodesOpen(false);
                setAccessCodesFocusCreate(false);
                setSeasonalQrOpen(false);
                setAccountFormView(null);
                if (tab.id === 'notificacoes') {
                  void refreshNotifications();
                }
                if (tab.id === 'inicio') {
                  void refreshGateDevices();
                  if (isSeasonalHouse) {
                    void refreshSeasonalCodes();
                  } else {
                    void checkNotificationPermission();
                  }
                }
                setActiveTab(tab.id);
              }}
            >
              <View style={styles.homeTabIcon}>
                <Icon
                  name={tab.icon}
                  size={22}
                  color={active ? theme.secondary : theme.muted}
                />
              </View>
              <View style={styles.homeTabLabelRow}>
                <Text
                  style={[
                    styles.homeTabLabel,
                    active
                      ? styles.homeTabLabelActive
                      : styles.homeTabLabelInactive,
                  ]}
                >
                  {tab.label}
                </Text>
                {tab.id === 'notificacoes' && unreadCount > 0 ? (
                  <View style={styles.homeTabBadge}>
                    <Text style={styles.homeTabBadgeText}>
                      {unreadCount > 99 ? '99+' : String(unreadCount)}
                    </Text>
                  </View>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
      <GateDevicePicker
        visible={gatePickerVisible}
        devices={activeGateDevices(devices)}
        lastDeviceId={lastGateDeviceId}
        confirmBeforeOpen
        propertyName={session?.organizationName ?? null}
        onSelect={(device) => {
          setGatePickerVisible(false);
          void openGateNow(device);
        }}
        onCancel={() => setGatePickerVisible(false)}
      />
    </View>
  );
}
