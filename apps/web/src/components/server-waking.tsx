'use client';

import { useEffect, useState } from 'react';
import { SERVER_WAKING_AFTER_MS } from '@/lib/api';

/**
 * `true` quando `active` (uma carga em curso) já dura mais de
 * `SERVER_WAKING_AFTER_MS` — quase de certeza o backend gratuito a
 * acordar do sono (~1 min). É o mesmo padrão do login, partilhado
 * pelos painéis para a espera longa não parecer travada.
 */
export function useServerWaking(active: boolean): boolean {
  const [waking, setWaking] = useState(false);

  useEffect(() => {
    if (!active) {
      setWaking(false);
      return;
    }
    const timer = window.setTimeout(
      () => setWaking(true),
      SERVER_WAKING_AFTER_MS,
    );
    return () => window.clearTimeout(timer);
  }, [active]);

  return waking;
}

/** Aviso "servidor acordando" (tema do painel do inquilino ou do dono). */
export function ServerWakingNotice({
  variant = 'tenant',
}: {
  variant?: 'tenant' | 'owner';
}) {
  return (
    <div
      className={
        variant === 'owner'
          ? 'owner-alert owner-alert-info'
          : 'alert alert-info'
      }
      role="status"
    >
      O servidor está acordando… Isso pode levar até um minuto. Não
      feche esta página.
    </div>
  );
}
