// ===========================================================================
// MoraVoz — Canal de suporte exibido na aba "Mais" do aplicativo
// ===========================================================================
//
// Canal TEMPORÁRIO definido por Marcio em 2026-12-12 (será trocado por um
// canal específico do MoraVoz depois — para trocar, basta editar estas duas
// constantes e gerar um novo APK).
//
// - SUPPORT_WHATSAPP: número com código do país e DDD, só dígitos
//   (sem "+", espaços ou traços), no formato que o link wa.me espera.
// - SUPPORT_EMAIL: endereço de e-mail completo do suporte.
//
// Se os dois voltarem a ficar vazios, a aba "Mais" não mostra a opção
// de suporte. O app nunca deve inventar um contato.
// ===========================================================================

/** WhatsApp do suporte (só dígitos, com código do país + DDD). Vazio = sem suporte por WhatsApp. */
export const SUPPORT_WHATSAPP = '5584994246797';

/** E-mail do suporte. Vazio = sem suporte por e-mail. */
export const SUPPORT_EMAIL = 'p.marciorive10@gmail.com';
