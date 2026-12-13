import { ApiError, ApiTimeoutError } from '@/lib/api';

/** Iniciais para o avatar (ex.: "Residencial Vista Alegre" → "RV"). */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'M';
  const first = parts[0]?.[0] ?? 'M';
  if (parts.length === 1) {
    const second = parts[0]?.[1] ?? '';
    return (first + second).toUpperCase();
  }
  const last = parts[parts.length - 1]?.[0] ?? '';
  return (first + last).toUpperCase();
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Mensagem legível para um erro da API (401/403/404/409/400). */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiTimeoutError) {
    return 'O servidor demorou demais para responder. Tente novamente.';
  }
  if (err instanceof ApiError) {
    const body = err.body as { message?: unknown } | null;
    if (typeof body?.message === 'string' && body.message.trim() !== '') {
      return body.message;
    }
    if (err.status === 401) return 'Sessão expirada. Entre novamente.';
    if (err.status === 403) return 'Sem permissão para esta ação.';
    if (err.status === 404) return 'Não encontrado.';
    if (err.status === 409) return 'Já existe um registro com esses dados.';
  }
  return fallback;
}
