/**
 * Identidade visual oficial MoraVoz 2.0.
 * Fonte única de tokens de marca compartilhados entre web, mobile e guest.
 */
export const MORAVOZ_BRAND = {
  name: 'MoraVoz',
  platformName: 'MoraVoz 2.0',
  slogan: 'Sua casa sempre ao seu alcance.',
  colors: {
    navy: {
      950: '#061329',
      900: '#0A1E3F',
      800: '#102B57',
      700: '#173A73',
    },
    ocean: {
      600: '#0F4C81',
      500: '#1565A6',
    },
    aqua: {
      500: '#14B8A6',
      400: '#2DD4BF',
      300: '#5EEAD4',
    },
    neutral: {
      50: '#F8FAFC',
      100: '#F1F5F9',
      200: '#E2E8F0',
      700: '#334155',
      900: '#0F172A',
    },
  },
  gradients: {
    primaryCss: 'linear-gradient(135deg, #0A1E3F 0%, #0F4C81 52%, #14B8A6 100%)',
    primaryStops: ['#0A1E3F', '#0F4C81', '#14B8A6'] as const,
  },
} as const;

export type MoravozBrand = typeof MORAVOZ_BRAND;
