'use client';

import { supportLinks } from '@/lib/support';

/**
 * Entradas de suporte do painel: WhatsApp (`wa.me`) e/ou email
 * (`mailto:`), conforme preenchidos em `lib/support.ts`; sem nenhum
 * canal, nada aparece (escondidas). Usada no rodapé do site, no
 * menu do proprietário, na página da conta e em privacidade/termos.
 */
export default function SupportLink({
  className,
  prefix,
  suffix,
}: {
  className?: string;
  /** Texto ao redor dos links, mostrado só quando há canal de suporte. */
  prefix?: string;
  suffix?: string;
}) {
  const links = supportLinks();
  if (links.length === 0) {
    return null;
  }
  return (
    <>
      {prefix}
      {links.map((link, index) => (
        <span key={link.href}>
          {index > 0 ? ' · ' : null}
          <a
            className={className}
            href={link.href}
            {...(link.external
              ? { target: '_blank', rel: 'noopener noreferrer' }
              : {})}
          >
            {link.label}
          </a>
        </span>
      ))}
      {suffix}
    </>
  );
}
