// Estilos partilhados das telas do app (tokens de @moravoz/brand).
import { StatusBar, StyleSheet } from 'react-native';
import { MORAVOZ_BRAND } from '@moravoz/brand';

const { colors } = MORAVOZ_BRAND;

// Altura da barra de estado do Android. A app desenha edge-to-edge
// (Android 15) e, sem este recuo, o conteúdo ficava por baixo da barra
// de estado do sistema, com os ícones do telemóvel por cima da marca.
// No iOS é undefined e vale 0.
const STATUS_BAR_HEIGHT = StatusBar.currentHeight ?? 0;

export const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.neutral[50],
    padding: 20,
    paddingTop: 20 + STATUS_BAR_HEIGHT,
  },
  card: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.neutral[200],
    padding: 20,
  },
  title: {
    fontSize: 24,
    fontWeight: '800',
    color: colors.navy[900],
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 15,
    color: colors.neutral[700],
    marginBottom: 20,
  },
  label: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.navy[800],
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: colors.neutral[200],
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 16,
    marginBottom: 16,
    color: colors.neutral[900],
    backgroundColor: '#FFFFFF',
  },
  buttonPrimary: {
    backgroundColor: colors.aqua[500],
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
    marginBottom: 12,
  },
  buttonPrimaryText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  buttonSecondary: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: colors.neutral[200],
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
    marginBottom: 12,
  },
  buttonSecondaryText: {
    color: colors.navy[900],
    fontSize: 16,
    fontWeight: '700',
  },
  buttonDanger: {
    backgroundColor: '#B91C1C',
    borderRadius: 8,
    paddingVertical: 13,
    alignItems: 'center',
    marginBottom: 12,
  },
  buttonDangerText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  errorBox: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
  },
  errorText: {
    color: '#991B1B',
    fontSize: 14,
  },
  infoBox: {
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
  },
  infoText: {
    color: '#1E40AF',
    fontSize: 14,
  },
  // Aviso (não é erro): ex. a permissão de ecrã inteiro por conceder.
  warningBox: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
  },
  warningText: {
    color: '#92400E',
    fontSize: 14,
    marginBottom: 8,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.neutral[200],
  },
  rowLabel: {
    fontWeight: '700',
    color: colors.navy[800],
  },
  rowValue: {
    color: colors.neutral[700],
    flexShrink: 1,
    textAlign: 'right',
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: colors.navy[900],
    marginTop: 24,
    marginBottom: 8,
  },
  // Códigos de acesso da casa de temporada (secção do proprietário):
  // escolha de tipo Hóspede/Visitante, senha gerada em destaque e
  // botão pequeno de revogação por código.
  chipRow: {
    flexDirection: 'row',
    marginBottom: 16,
  },
  chip: {
    flex: 1,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: colors.neutral[200],
    borderRadius: 8,
    paddingVertical: 11,
    alignItems: 'center',
    marginRight: 8,
  },
  chipSelected: {
    backgroundColor: colors.navy[900],
    borderColor: colors.navy[900],
  },
  chipText: {
    color: colors.navy[900],
    fontSize: 15,
    fontWeight: '700',
  },
  chipTextSelected: {
    color: '#FFFFFF',
  },
  codeBox: {
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 8,
    padding: 12,
    marginBottom: 16,
    alignItems: 'center',
  },
  codeValue: {
    fontSize: 32,
    fontWeight: '800',
    letterSpacing: 8,
    color: colors.navy[900],
    marginVertical: 8,
  },
  codeItem: {
    borderWidth: 1,
    borderColor: colors.neutral[200],
    borderRadius: 8,
    padding: 12,
    marginBottom: 12,
  },
  codeItemTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.navy[900],
    marginBottom: 4,
  },
  codeItemDetail: {
    fontSize: 14,
    color: colors.neutral[700],
    marginBottom: 2,
  },
  revokeButton: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DC2626',
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
    marginTop: 8,
  },
  revokeButtonText: {
    color: '#DC2626',
    fontSize: 14,
    fontWeight: '700',
  },
  bodyText: {
    fontSize: 15,
    color: colors.neutral[700],
    marginBottom: 12,
  },
  videoArea: {
    flex: 1,
    backgroundColor: colors.navy[950],
    borderRadius: 12,
    overflow: 'hidden',
    marginBottom: 16,
  },
  videoRemote: {
    flex: 1,
    backgroundColor: colors.navy[950],
  },
  videoLocal: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    width: 120,
    height: 160,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#FFFFFF',
    backgroundColor: colors.navy[800],
  },
  // Miniatura quando a câmara do morador está desligada: mesmo
  // tamanho da miniatura de vídeo, com o aviso no lugar da imagem.
  videoLocalOff: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    width: 120,
    height: 160,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#FFFFFF',
    backgroundColor: colors.navy[800],
    justifyContent: 'center',
    alignItems: 'center',
    padding: 8,
  },
  videoLocalOffText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
  },
  // Tela de chamada a tocar (estilo WhatsApp): ecrã escuro, nome do
  // condomínio em grande e dois botões redondos — Recusar (vermelho)
  // e Atender (verde) — lado a lado em baixo.
  incomingContainer: {
    flex: 1,
    backgroundColor: colors.navy[950],
    padding: 20,
    paddingTop: 20 + STATUS_BAR_HEIGHT,
    justifyContent: 'space-between',
  },
  incomingTop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  incomingAvatar: {
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: colors.aqua[500],
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 24,
  },
  incomingAvatarText: {
    color: '#FFFFFF',
    fontSize: 48,
    fontWeight: '800',
  },
  incomingOrgName: {
    color: '#FFFFFF',
    fontSize: 28,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 8,
  },
  incomingCallLabel: {
    color: '#CBD5E1',
    fontSize: 16,
    textAlign: 'center',
    marginBottom: 4,
  },
  incomingDetail: {
    color: '#FFFFFF',
    fontSize: 17,
    textAlign: 'center',
  },
  incomingStatus: {
    color: '#CBD5E1',
    fontSize: 15,
    textAlign: 'center',
    marginTop: 16,
  },
  incomingActionsRow: {
    flexDirection: 'row',
    justifyContent: 'space-evenly',
    alignItems: 'center',
    paddingBottom: 32,
  },
  incomingActionButton: {
    width: 84,
    height: 84,
    borderRadius: 42,
    justifyContent: 'center',
    alignItems: 'center',
  },
  incomingActionAnswer: {
    backgroundColor: '#22C55E',
  },
  incomingActionDecline: {
    backgroundColor: '#DC2626',
  },
  incomingActionText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
    textAlign: 'center',
  },
  // -------------------------------------------------------------------------
  // Tela inicial do morador (redesenho 2026-12-05): paleta da logo —
  // fundo escuro #001020 no cabeçalho e na barra inferior, corpo
  // claro #F8FAFC e cartões brancos. Sem ícones nem emoji: só texto.
  // -------------------------------------------------------------------------
  // Ecrã de carregamento do App (fundo escuro da marca).
  loadingContainer: {
    flex: 1,
    backgroundColor: '#001020',
    justifyContent: 'center',
    alignItems: 'center',
    paddingTop: STATUS_BAR_HEIGHT,
  },
  homeRoot: {
    flex: 1,
    backgroundColor: '#F8FAFC',
  },
  homeHeader: {
    backgroundColor: '#001020',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    paddingTop: 12 + STATUS_BAR_HEIGHT,
  },
  homeLogoIcon: {
    width: 44,
    height: 44,
    borderRadius: 8,
  },
  homeBrandText: {
    flex: 1,
    marginLeft: 12,
  },
  homeBrandName: {
    fontSize: 22,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  homeBrandNameAccent: {
    color: '#00E5F0',
  },
  homeSlogan: {
    fontSize: 12,
    color: '#94A3B8',
    marginTop: 1,
  },
  homeAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#00F0D0',
    justifyContent: 'center',
    alignItems: 'center',
  },
  homeAvatarText: {
    color: '#FFFFFF',
    fontSize: 20,
    fontWeight: '800',
  },
  homeBody: {
    flex: 1,
  },
  homeBodyContent: {
    padding: 16,
    paddingBottom: 24,
  },
  // Cartão de boas-vindas (azul-marinho).
  homeWelcomeCard: {
    backgroundColor: '#0A1E3F',
    borderRadius: 12,
    padding: 20,
    marginBottom: 16,
  },
  homeWelcomeTitle: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '800',
    marginBottom: 4,
  },
  homeWelcomeSubtitle: {
    color: '#CBD5E1',
    fontSize: 14,
  },
  homeStatusLine: {
    fontSize: 13,
    color: '#475569',
    marginBottom: 16,
  },
  // Cartão Portão: título + selo de estado + botão em gradiente.
  homeGateHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 2,
  },
  homeGateTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: colors.navy[900],
  },
  homeGateSubtitle: {
    fontSize: 14,
    color: colors.neutral[700],
    marginBottom: 12,
  },
  homeBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  homeBadgeOnline: {
    backgroundColor: '#DCFCE7',
  },
  homeBadgeOffline: {
    backgroundColor: '#F1F5F9',
  },
  homeBadgeTextOnline: {
    color: '#15803D',
    fontSize: 13,
    fontWeight: '700',
  },
  homeBadgeTextOffline: {
    color: '#64748B',
    fontSize: 13,
    fontWeight: '700',
  },
  homeGateButton: {
    borderRadius: 8,
    overflow: 'hidden',
    marginBottom: 12,
  },
  homeGateButtonImage: {
    borderRadius: 8,
  },
  homeGateButtonPressable: {
    paddingVertical: 14,
    alignItems: 'center',
  },
  homeGateButtonText: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '800',
  },
  // Secção "Visitas Recentes" / Histórico.
  homeSectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'baseline',
    marginTop: 24,
    marginBottom: 8,
  },
  homeSectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: colors.navy[900],
  },
  homeSeeAll: {
    color: '#0080F0',
    fontSize: 14,
    fontWeight: '700',
  },
  homeVisitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.neutral[200],
  },
  homeVisitAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#E2E8F0',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  homeVisitAvatarText: {
    color: '#0A1E3F',
    fontSize: 18,
    fontWeight: '800',
  },
  homeVisitInfo: {
    flex: 1,
  },
  homeVisitName: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.navy[900],
  },
  homeVisitDetail: {
    fontSize: 13,
    color: colors.neutral[700],
    marginTop: 2,
  },
  homeVisitDate: {
    fontSize: 13,
    color: '#64748B',
    textAlign: 'right',
    marginLeft: 8,
  },
  // Linha de notificação por ler: fundo e ponto de destaque.
  homeNotificationRowUnread: {
    backgroundColor: '#EFF6FF',
  },
  homeNotificationDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#0080F0',
    marginLeft: 8,
  },
  // Cartão de perfil da aba Mais.
  homeProfileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 16,
  },
  homeProfileAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: '#00F0D0',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 16,
  },
  homeProfileAvatarText: {
    color: '#FFFFFF',
    fontSize: 28,
    fontWeight: '800',
  },
  homeProfileName: {
    fontSize: 18,
    fontWeight: '800',
    color: colors.navy[900],
  },
  homeProfileDetail: {
    fontSize: 14,
    color: colors.neutral[700],
    marginTop: 2,
  },
  // Barra inferior: só rótulos de texto; ativa em ciano.
  homeTabBar: {
    flexDirection: 'row',
    backgroundColor: '#001020',
    borderTopWidth: 1,
    borderTopColor: '#0A1E3F',
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  homeTabButton: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 10,
  },
  homeTabLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
  homeTabLabelActive: {
    color: '#00F0D0',
  },
  homeTabLabelInactive: {
    color: '#94A3B8',
  },
  // Selo vermelho com o nº de notificações por ler na aba
  // Notificações (modelo da interface do morador).
  homeTabBadge: {
    backgroundColor: '#DC2626',
    borderRadius: 999,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    justifyContent: 'center',
    alignItems: 'center',
    marginLeft: 4,
  },
  homeTabBadgeText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '800',
  },
  // -------------------------------------------------------------------------
  // Login (restyle 2026-12-05): fundo escuro da marca + logo completa.
  // -------------------------------------------------------------------------
  loginRoot: {
    flex: 1,
    backgroundColor: '#001020',
    paddingTop: STATUS_BAR_HEIGHT,
  },
  loginContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 20,
  },
  loginLogo: {
    width: '100%',
    aspectRatio: 2,
    marginBottom: 8,
  },
  loginSubtitle: {
    fontSize: 15,
    color: '#CBD5E1',
    marginBottom: 20,
    textAlign: 'center',
  },
  loginLabel: {
    fontSize: 14,
    fontWeight: '700',
    color: '#E2E8F0',
    marginBottom: 6,
  },
  loginInput: {
    borderWidth: 1,
    borderColor: '#1E3A5F',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 16,
    marginBottom: 16,
    color: '#FFFFFF',
    backgroundColor: '#0A1E3F',
  },
  loginSectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#FFFFFF',
    marginTop: 24,
    marginBottom: 8,
  },
});
