// Estilos partilhados das telas do app — redesign Black Premium
// (2026-12-10). Só apresentação: nenhum estilo aqui muda lógica,
// dados ou navegação. Paleta em `app/theme.ts` (Background #020B1A,
// Surface #0B1930, Card #102344, Primary #087BEB, Secondary #00C9E8,
// Accent #00D6C2, Success #00D68F, Text #FFFFFF, Secondary Text
// #AAB9CE). Botões de ação usam o gradiente #087BEB -> #00C9E8
// (ImageBackground com o PNG embutido — ver GradientButton).
import { StatusBar, StyleSheet } from 'react-native';
import { theme } from './theme';

// Altura da barra de estado do Android. A app desenha edge-to-edge
// (Android 15) e, sem este recuo, o conteúdo ficava por baixo da barra
// de estado do sistema, com os ícones do telemóvel por cima da marca.
// No iOS é undefined e vale 0.
const STATUS_BAR_HEIGHT = StatusBar.currentHeight ?? 0;

export const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
    padding: 20,
    paddingTop: 20 + STATUS_BAR_HEIGHT,
  },
  card: {
    backgroundColor: theme.card,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: theme.border,
    padding: 20,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 4,
  },
  title: {
    fontSize: 24,
    fontWeight: '800',
    color: theme.text,
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 15,
    color: theme.secondaryText,
    marginBottom: 20,
  },
  label: {
    fontSize: 14,
    fontWeight: '700',
    color: theme.text,
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 16,
    marginBottom: 16,
    color: theme.text,
    backgroundColor: theme.surface,
  },
  buttonPrimary: {
    backgroundColor: theme.primary,
    borderRadius: 12,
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
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    marginBottom: 12,
  },
  buttonSecondaryText: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '700',
  },
  buttonDanger: {
    backgroundColor: theme.danger,
    borderRadius: 12,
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
    backgroundColor: theme.errorBackground,
    borderWidth: 1,
    borderColor: theme.errorBorder,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  errorText: {
    color: theme.errorText,
    fontSize: 14,
  },
  infoBox: {
    backgroundColor: theme.infoBackground,
    borderWidth: 1,
    borderColor: theme.infoBorder,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  infoText: {
    color: theme.infoText,
    fontSize: 14,
  },
  // Aviso (não é erro): ex. a permissão de ecrã inteiro por conceder.
  warningBox: {
    backgroundColor: theme.warningBackground,
    borderWidth: 1,
    borderColor: theme.warningBorder,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
  },
  warningText: {
    color: theme.warningText,
    fontSize: 14,
    marginBottom: 8,
  },
  warningDismiss: {
    alignItems: 'center',
    paddingVertical: 6,
  },
  warningDismissText: {
    color: theme.warningText,
    fontSize: 14,
    fontWeight: '700',
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  rowLabel: {
    fontWeight: '700',
    color: theme.text,
  },
  rowValue: {
    color: theme.secondaryText,
    flexShrink: 1,
    textAlign: 'right',
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: theme.text,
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
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingVertical: 11,
    alignItems: 'center',
    marginRight: 8,
  },
  chipSelected: {
    backgroundColor: theme.primary,
    borderColor: theme.primary,
  },
  chipText: {
    color: theme.text,
    fontSize: 15,
    fontWeight: '700',
  },
  chipTextSelected: {
    color: '#FFFFFF',
  },
  codeBox: {
    backgroundColor: theme.warningBackground,
    borderWidth: 1,
    borderColor: theme.warningBorder,
    borderRadius: 12,
    padding: 12,
    marginBottom: 16,
    alignItems: 'center',
  },
  codeValue: {
    fontSize: 32,
    fontWeight: '800',
    letterSpacing: 8,
    color: theme.text,
    marginVertical: 8,
  },
  codeItem: {
    backgroundColor: theme.card,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    padding: 12,
    marginBottom: 12,
  },
  codeItemTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: theme.text,
    marginBottom: 4,
  },
  codeItemDetail: {
    fontSize: 14,
    color: theme.secondaryText,
    marginBottom: 2,
  },
  revokeButton: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.danger,
    borderRadius: 8,
    paddingVertical: 8,
    alignItems: 'center',
    marginTop: 8,
  },
  revokeButtonText: {
    color: '#F87171',
    fontSize: 14,
    fontWeight: '700',
  },
  bodyText: {
    fontSize: 15,
    color: theme.secondaryText,
    marginBottom: 12,
  },
  // Chamada ao vivo em tela cheia (estilo WhatsApp): o vídeo do
  // visitante cobre a tela inteira (objectFit cover no RTCView,
  // com corte nas bordas em vez de caixa pequena com faixas), a
  // prévia do morador flutua num PiP arredondado e nome/tempo e
  // controles são sobreposições translúcidas sobre o vídeo.
  callContainer: {
    flex: 1,
    backgroundColor: '#000000',
    position: 'relative',
    overflow: 'hidden',
  },
  callMainVideo: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: '#000000',
  },
  // Sem vídeo do visitante (conectando ou câmera desligada dele):
  // fundo escuro da marca ocupando a tela toda, com avatar e nome
  // no centro — nunca uma caixinha no meio da tela.
  callPlaceholder: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
    paddingBottom: 160,
  },
  callPlaceholderAvatar: {
    width: 112,
    height: 112,
    borderRadius: 56,
    backgroundColor: theme.primary,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 20,
  },
  callPlaceholderAvatarText: {
    color: '#FFFFFF',
    fontSize: 44,
    fontWeight: '800',
  },
  callPlaceholderName: {
    color: '#FFFFFF',
    fontSize: 24,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 6,
  },
  callPlaceholderStatus: {
    color: theme.secondaryText,
    fontSize: 15,
    textAlign: 'center',
  },
  // Nome/unidade/tempo sobrepostos no topo, sobre faixa translúcida
  // para ler bem com qualquer imagem atrás. O recuo superior soma a
  // barra de estado (edge-to-edge/notch).
  callTopOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingTop: 12 + STATUS_BAR_HEIGHT,
    paddingHorizontal: 20,
    paddingBottom: 14,
    backgroundColor: 'rgba(2, 11, 26, 0.55)',
  },
  callTopName: {
    color: '#FFFFFF',
    fontSize: 20,
    fontWeight: '800',
  },
  callTopDetail: {
    color: '#D7E6F5',
    fontSize: 14,
    marginTop: 2,
  },
  // PiP da prévia local (ou do visitante, quando trocado): canto
  // superior direito, abaixo da faixa do topo, arredondado e com
  // borda — tocar troca com o vídeo principal.
  callPip: {
    position: 'absolute',
    right: 16,
    width: 108,
    height: 144,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: 'rgba(255, 255, 255, 0.85)',
    backgroundColor: theme.surface,
    overflow: 'hidden',
    elevation: 6,
  },
  callPipVideo: {
    flex: 1,
    backgroundColor: theme.surface,
  },
  callPipOff: {
    flex: 1,
    backgroundColor: theme.surface,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 8,
  },
  callPipOffText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'center',
  },
  // Painel inferior translúcido com portão, avisos, controles e
  // encerrar — flutua sobre o vídeo sem roubar altura dele.
  callBottomOverlay: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 12,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(0, 201, 232, 0.35)',
    backgroundColor: 'rgba(2, 11, 26, 0.82)',
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 4,
  },
  callGateButton: {
    marginBottom: 12,
  },
  callNoticeBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 10,
    marginBottom: 12,
  },
  callEndButton: {
    backgroundColor: theme.danger,
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: 'center',
    marginBottom: 10,
  },
  // Controles da chamada (microfone / viva-voz / câmera): três
  // alvos grandes lado a lado, estilo Black Premium. O estado vai
  // em texto por baixo do nome — nunca só na cor.
  callControlsRow: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 12,
  },
  callControlButton: {
    flex: 1,
    minHeight: 68,
    backgroundColor: 'rgba(11, 25, 48, 0.92)',
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    paddingHorizontal: 6,
  },
  // Controle ligado (microfone aberto, viva-voz, câmera aberta).
  callControlButtonActive: {
    borderColor: theme.secondary,
    backgroundColor: 'rgba(11, 39, 64, 0.95)',
  },
  // Microfone silenciado: aviso visível de que o visitante não ouve.
  callControlButtonMuted: {
    borderColor: theme.errorBorder,
    backgroundColor: 'rgba(42, 14, 14, 0.95)',
  },
  callControlButtonDisabled: {
    opacity: 0.45,
  },
  callControlLabel: {
    color: theme.text,
    fontSize: 15,
    fontWeight: '700',
    textAlign: 'center',
  },
  callControlState: {
    color: theme.secondaryText,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 3,
  },
  callControlStateActive: {
    color: theme.secondary,
  },
  callControlStateMuted: {
    color: theme.errorText,
  },
  // Linha de estado do áudio por baixo dos controles (ex.:
  // "O visitante não está ouvindo você.").
  callAudioStatusText: {
    fontSize: 14,
    color: '#D7E6F5',
    textAlign: 'center',
    marginBottom: 12,
  },
  // Tela de chamada a tocar (estilo WhatsApp): ecrã escuro, nome do
  // condomínio em grande e dois botões redondos — Recusar (vermelho)
  // e Atender (verde) — lado a lado em baixo.
  incomingContainer: {
    flex: 1,
    backgroundColor: theme.background,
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
    backgroundColor: theme.primary,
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
    color: theme.secondaryText,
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
    color: theme.secondaryText,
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
    backgroundColor: theme.success,
  },
  incomingActionDecline: {
    backgroundColor: theme.danger,
  },
  incomingActionText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
    textAlign: 'center',
  },
  // -------------------------------------------------------------------------
  // Botão de ação em gradiente (ver GradientButton): ImageBackground
  // com o PNG de gradiente #087BEB -> #00C9E8.
  // -------------------------------------------------------------------------
  gradientButton: {
    borderRadius: 12,
    overflow: 'hidden',
    marginBottom: 12,
  },
  gradientButtonImage: {
    borderRadius: 12,
  },
  gradientButtonPressable: {
    paddingVertical: 14,
    alignItems: 'center',
  },
  gradientButtonDisabled: {
    opacity: 0.5,
  },
  gradientButtonText: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '800',
  },
  // -------------------------------------------------------------------------
  // Tela inicial do morador (redesign Black Premium 2026-12-10):
  // cabeçalho escuro com a marca, foto de destaque do imóvel,
  // cartões premium do Portão e do Visitante, Visitas Recentes e
  // barra inferior. Sem ícones emoji: os ícones são formas em View
  // (ver app/icons.tsx).
  // -------------------------------------------------------------------------
  // Ecrã de carregamento do App (fundo escuro da marca).
  loadingContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    paddingTop: STATUS_BAR_HEIGHT,
  },
  homeRoot: {
    flex: 1,
    backgroundColor: theme.background,
  },
  // Aviso breve sobre a tela inicial (ex.: outro morador atendeu a
  // chamada primeiro — passo 5). Desaparece sozinho.
  callNotice: {
    position: 'absolute',
    top: 12 + STATUS_BAR_HEIGHT,
    left: 16,
    right: 16,
    zIndex: 10,
    backgroundColor: '#0B2A3A',
    borderColor: theme.accent,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  callNoticeText: {
    color: theme.text,
    fontSize: 15,
    textAlign: 'center',
  },
  homeHeader: {
    backgroundColor: theme.background,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    paddingTop: 12 + STATUS_BAR_HEIGHT,
  },
  homeLogoIcon: {
    width: 44,
    height: 44,
    borderRadius: 10,
    backgroundColor: '#001020',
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
    color: theme.secondary,
  },
  homeSlogan: {
    fontSize: 12,
    color: theme.secondaryText,
    marginTop: 1,
  },
  homeAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.accent,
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
  // Foto de destaque do imóvel: a fotografia da entrada cadastrada
  // (ou o logótipo, se só ele existir); sem foto, um painel da
  // identidade MoraVoz — nunca uma imagem genérica fixa.
  heroImage: {
    height: 232,
    borderRadius: 16,
    overflow: 'hidden',
    marginBottom: 16,
  },
  heroImageBackground: {
    borderRadius: 16,
  },
  heroFallback: {
    height: 232,
    borderRadius: 16,
    overflow: 'hidden',
    marginBottom: 16,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
  },
  heroOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(2, 11, 26, 0.55)',
    borderRadius: 16,
  },
  heroContent: {
    flex: 1,
    justifyContent: 'flex-end',
    padding: 16,
  },
  heroGreeting: {
    color: '#FFFFFF',
    fontSize: 24,
    fontWeight: '800',
    marginBottom: 2,
  },
  heroSubtitle: {
    color: '#E2E8F0',
    fontSize: 14,
    marginBottom: 12,
  },
  heroStatusPill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(2, 11, 26, 0.65)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.18)',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  heroStatusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.success,
    marginRight: 6,
  },
  heroStatusDotOff: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#F59E0B',
    marginRight: 6,
  },
  heroStatusText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  // Cartão Portão / Visitante: título + selo de estado + botão.
  homeGateHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  homeCardIconTile: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: theme.primary,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  homeCardIconTileVisitor: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: theme.violet,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  homeCardTitleBlock: {
    flex: 1,
  },
  homeGateTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: theme.text,
  },
  homeGateSubtitle: {
    fontSize: 14,
    color: theme.secondaryText,
    marginTop: 2,
  },
  // Idade do estado do cartão Portão ("Visto há 2 min"), discreta
  // por baixo do subtítulo — a deteção da nuvem pode demorar.
  homeGateLastSeen: {
    fontSize: 12,
    color: theme.muted,
    marginTop: 2,
  },
  homeBadge: {
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  homeBadgeOnline: {
    backgroundColor: '#0E3B2E',
  },
  homeBadgeOffline: {
    backgroundColor: '#1E293B',
  },
  homeBadgeTextOnline: {
    color: theme.success,
    fontSize: 13,
    fontWeight: '700',
  },
  homeBadgeTextOffline: {
    color: theme.secondaryText,
    fontSize: 13,
    fontWeight: '700',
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
    color: theme.text,
  },
  homeSeeAll: {
    color: theme.secondary,
    fontSize: 14,
    fontWeight: '700',
  },
  // Lista de visitas dentro de um cartão: as linhas mantêm o
  // separador, exceto a última (homeVisitRowLast).
  homeListCard: {
    backgroundColor: theme.card,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: theme.border,
    paddingHorizontal: 16,
    paddingVertical: 4,
    overflow: 'hidden',
  },
  homeVisitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  homeVisitRowLast: {
    borderBottomWidth: 0,
  },
  homeVisitAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#1B3A5C',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  homeVisitAvatarText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '800',
  },
  // Foto do visitante no histórico: miniatura redonda no lugar do
  // avatar de iniciais; tocar na linha amplia (modal abaixo).
  homeVisitPhoto: {
    width: 44,
    height: 44,
    borderRadius: 22,
    marginRight: 12,
    backgroundColor: '#1B3A5C',
  },
  homePhotoModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(2, 11, 26, 0.92)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  homePhotoModalImage: {
    width: '100%',
    aspectRatio: 4 / 3,
    borderRadius: 16,
    backgroundColor: '#102344',
  },
  homePhotoModalCaption: {
    color: theme.text,
    fontSize: 15,
    fontWeight: '700',
    marginTop: 16,
    textAlign: 'center',
  },
  homePhotoModalClose: {
    marginTop: 20,
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 999,
    backgroundColor: theme.accent,
  },
  homePhotoModalCloseText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  homeVisitInfo: {
    flex: 1,
  },
  homeVisitName: {
    fontSize: 15,
    fontWeight: '700',
    color: theme.text,
  },
  homeVisitDetail: {
    fontSize: 13,
    color: theme.secondaryText,
    marginTop: 2,
  },
  homeVisitDate: {
    fontSize: 13,
    color: theme.muted,
    textAlign: 'right',
    marginLeft: 8,
  },
  // Linha de notificação por ler: fundo e ponto de destaque.
  homeNotificationRowUnread: {
    backgroundColor: '#0B2A4A',
  },
  homeNotificationDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.secondary,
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
    backgroundColor: theme.accent,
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
    color: theme.text,
  },
  homeProfileDetail: {
    fontSize: 14,
    color: theme.secondaryText,
    marginTop: 2,
  },
  // Barra inferior: ícone + rótulo por aba; ativa em ciano.
  homeTabBar: {
    flexDirection: 'row',
    backgroundColor: theme.surface,
    borderTopWidth: 1,
    borderTopColor: theme.border,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingTop: 6,
    paddingBottom: 10,
    paddingHorizontal: 8,
  },
  homeTabButton: {
    flex: 1,
    flexDirection: 'column',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 6,
  },
  homeTabIcon: {
    marginBottom: 3,
  },
  homeTabLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  homeTabLabel: {
    fontSize: 11,
    fontWeight: '700',
  },
  homeTabLabelActive: {
    color: theme.secondary,
  },
  homeTabLabelInactive: {
    color: theme.muted,
  },
  // Selo vermelho com o nº de notificações por ler na aba
  // Notificações (modelo da interface do morador).
  homeTabBadge: {
    backgroundColor: theme.danger,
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
  // Login: fundo escuro da marca + logo completa.
  // -------------------------------------------------------------------------
  loginRoot: {
    flex: 1,
    backgroundColor: theme.background,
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
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: '#001020',
  },
  loginSubtitle: {
    fontSize: 15,
    color: theme.secondaryText,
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
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 16,
    marginBottom: 16,
    color: '#FFFFFF',
    backgroundColor: theme.surface,
  },
  loginSectionTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#FFFFFF',
    marginTop: 24,
    marginBottom: 8,
  },
  // "Esqueci minha senha" por baixo do botão Entrar.
  loginForgotLink: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  loginForgotLinkText: {
    color: theme.secondary,
    fontSize: 15,
    fontWeight: '700',
  },
  // Escolha do imóvel (vários vínculos): nome em destaque e, por
  // baixo, unidade e papel — nunca UUIDs.
  loginChoiceTitle: {
    color: theme.text,
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  loginChoiceDetail: {
    color: theme.secondaryText,
    fontSize: 14,
    marginTop: 2,
    textAlign: 'center',
  },
  // Casa de temporada (gestor): ações rápidas em grade 2x2 na tela
  // inicial — Nova senha / Senhas de acesso / QR do portão /
  // Entradas. Mesma identidade dos cartões do morador.
  seasonalQuickGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    marginTop: 16,
  },
  seasonalQuickAction: {
    width: '48.5%',
    backgroundColor: theme.card,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: theme.border,
    padding: 16,
    marginBottom: 12,
  },
  seasonalQuickLabel: {
    fontSize: 15,
    fontWeight: '800',
    color: theme.text,
    marginTop: 10,
  },
  seasonalQuickHint: {
    fontSize: 12,
    color: theme.secondaryText,
    marginTop: 2,
  },
  // Seletor multi-portão (imóvel com 2+ módulos ativos): folha
  // inferior sobre a tela atual, sem sair da chamada. Cancelar volta
  // sem abrir nada — nunca prende o morador.
  gatePickerBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(2, 11, 26, 0.72)',
    justifyContent: 'flex-end',
  },
  gatePickerSheet: {
    backgroundColor: theme.card,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderColor: theme.border,
    padding: 20,
    paddingBottom: 28,
  },
  gatePickerTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: theme.text,
    marginBottom: 4,
  },
  gatePickerSubtitle: {
    fontSize: 14,
    color: theme.secondaryText,
    marginBottom: 16,
  },
  gatePickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 14,
    marginBottom: 10,
  },
  gatePickerRowText: {
    flex: 1,
  },
  gatePickerRowName: {
    fontSize: 16,
    fontWeight: '700',
    color: theme.text,
  },
  gatePickerRowHint: {
    fontSize: 13,
    color: theme.secondary,
    marginTop: 2,
  },
});
