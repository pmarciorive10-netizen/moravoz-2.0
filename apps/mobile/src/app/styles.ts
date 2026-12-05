// Estilos partilhados das telas do app (tokens de @moravoz/brand).
import { StyleSheet } from 'react-native';
import { MORAVOZ_BRAND } from '@moravoz/brand';

const { colors } = MORAVOZ_BRAND;

export const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.neutral[50],
    padding: 20,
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
});
