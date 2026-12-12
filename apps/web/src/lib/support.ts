/**
 * Canal de suporte do MoraVoz (Pacote 2: conta).
 *
 * Canal TEMPORÁRIO definido por Marcio em 2026-12-12 (será trocado
 * por um canal específico do MoraVoz depois — para trocar, basta
 * editar estas duas constantes). Os dois canais preenchidos aparecem
 * lado a lado; um vazio some; os dois vazios escondem a entrada
 * "Suporte" em todo o painel — nunca se mostra um número ou
 * endereço inventado.
 *
 * Formato do WhatsApp: só dígitos, com código do país e DDD
 * (ex.: '5511999999999'). Formato do email: endereço completo
 * (ex.: 'suporte@exemplo.com.br').
 */
export const SUPPORT_WHATSAPP = '5584994246797';
export const SUPPORT_EMAIL = 'p.marciorive10@gmail.com';

export interface SupportLink {
  readonly href: string;
  readonly label: string;
  /** `true` para o link externo do WhatsApp (abre em nova aba). */
  readonly external: boolean;
}

/**
 * Links de suporte a mostrar (WhatsApp e/ou email, conforme
 * preenchidos acima); lista vazia = entrada escondida.
 */
export function supportLinks(): SupportLink[] {
  const links: SupportLink[] = [];
  const whatsappDigits = SUPPORT_WHATSAPP.replace(/\D/g, '');
  if (whatsappDigits !== '') {
    links.push({
      href: `https://wa.me/${whatsappDigits}`,
      label: 'Suporte no WhatsApp',
      external: true,
    });
  }
  const email = SUPPORT_EMAIL.trim();
  if (email !== '') {
    links.push({
      href: `mailto:${email}`,
      label: 'Suporte por email',
      external: false,
    });
  }
  return links;
}
