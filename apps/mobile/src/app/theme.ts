// Paleta Black Premium do redesign visual (2026-12-10).
// Fonte única de cores do app móvel; a identidade original do
// MoraVoz (azul-marinho, azul elétrico, ciano) mantém-se — só a
// apresentação muda. Nenhuma cor aqui afeta lógica ou dados.
export const theme = {
  /** Fundo principal do app. */
  background: '#020B1A',
  /** Fundo de superfícies (ex.: barra inferior, inputs). */
  surface: '#0B1930',
  /** Fundo dos cartões. */
  card: '#102344',
  /** Azul elétrico: botões principais e destaques. */
  primary: '#087BEB',
  /** Ciano: identidade da marca, elementos ativos. */
  secondary: '#00C9E8',
  /** Turquesa: acento da marca. */
  accent: '#00D6C2',
  /** Verde: indicadores de conexão e estado positivo. */
  success: '#00D68F',
  /** Títulos e informações principais. */
  text: '#FFFFFF',
  /** Textos secundários. */
  secondaryText: '#AAB9CE',
  /** Bordas finas em azul. */
  border: '#1E3A5F',
  /** Vermelho: alertas e notificações importantes. */
  danger: '#DC2626',
  /** Roxo discreto (cartão Visitante). */
  violet: '#6D28D9',
  /** Ícones e rótulos inativos. */
  muted: '#7E93AD',
  /** Âmbar para avisos (fundo escuro). */
  warningBackground: '#2B2108',
  warningBorder: '#8A6D1B',
  warningText: '#FDE68A',
  /** Vermelho escuro para caixas de erro (fundo escuro). */
  errorBackground: '#2A0E0E',
  errorBorder: '#7F1D1D',
  errorText: '#FCA5A5',
  /** Azul escuro para caixas de informação (fundo escuro). */
  infoBackground: '#0B2740',
  infoBorder: '#155E75',
  infoText: '#7DD3FC',
} as const;

export type Theme = typeof theme;
