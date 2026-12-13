'use client';

import { useEffect, useRef } from 'react';

/**
 * Atualização automática silenciosa (Pacote 3): chama `refresh` a
 * cada ~30s enquanto o separador está visível. Com o separador
 * escondido não faz pedidos; nunca sobrepõe dois pedidos; limpa o
 * intervalo ao desmontar.
 *
 * Quem chama decide o que reler: só secções de leitura (visitas
 * pendentes, estado dos módulos, chamadas recentes, atividade) —
 * nunca dados que alimentam formulários de edição, para não apagar
 * o que a pessoa está a escrever. Em erro, `refresh` deve manter os
 * dados atuais (silencioso: sem alertas nem ecrãs de carregamento).
 */
export function useAutoRefresh(
  refresh: () => Promise<void>,
  enabled = true,
  intervalMs = 30_000,
): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled) return;
    let inFlight = false;
    const tick = () => {
      if (document.visibilityState !== 'visible' || inFlight) return;
      inFlight = true;
      void refreshRef
        .current()
        .catch(() => {
          // Silencioso: os dados atuais ficam como estão.
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const timer = window.setInterval(tick, intervalMs);
    return () => window.clearInterval(timer);
  }, [enabled, intervalMs]);
}
