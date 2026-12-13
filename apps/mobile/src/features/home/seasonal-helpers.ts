// Helpers da interface do gestor da casa de temporada (senhas de
// acesso): estado verdadeiro calculado das datas, ordenação da
// lista, formatação pt-BR e entrada de data/hora amigável
// (DD/MM/AAAA HH:mm com máscara) — o projeto não tem biblioteca de
// date-picker e não se adiciona dependência nativa por isto.
//
// O estado do backend (`status: 'active' | 'revoked'`) NÃO diz se a
// senha está a valer agora: uma senha expirada continua 'active' no
// servidor. O estado mostrado calcula-se aqui, das datas, para a
// tela nunca dizer "Ativa" de uma senha que já expirou.
import type { AccessCodeView } from '../../services/api';

export type AccessCodeState = 'active-now' | 'upcoming' | 'expired' | 'revoked';

export const ACCESS_CODE_STATE_LABELS: Record<AccessCodeState, string> = {
  'active-now': 'Ativa agora',
  upcoming: 'Agendada',
  expired: 'Expirada',
  revoked: 'Revogada',
};

/** Estado verdadeiro de uma senha no instante `now` (ms epoch). */
export function accessCodeState(
  code: AccessCodeView,
  now: number = Date.now(),
): AccessCodeState {
  if (code.status === 'revoked') {
    return 'revoked';
  }
  const from = new Date(code.validFrom).getTime();
  const until = new Date(code.validUntil).getTime();
  if (!Number.isNaN(until) && now > until) {
    return 'expired';
  }
  if (!Number.isNaN(from) && now < from) {
    return 'upcoming';
  }
  return 'active-now';
}

const STATE_ORDER: Record<AccessCodeState, number> = {
  'active-now': 0,
  upcoming: 1,
  expired: 2,
  revoked: 3,
};

/**
 * Ordena para a lista do gestor: ativas agora (a expirar primeiro),
 * agendadas (a começar primeiro), expiradas e revogadas (mais
 * recentes primeiro). Não muta o array recebido.
 */
export function sortAccessCodes(
  codes: readonly AccessCodeView[],
  now: number = Date.now(),
): readonly AccessCodeView[] {
  return [...codes].sort((a, b) => {
    const stateA = accessCodeState(a, now);
    const stateB = accessCodeState(b, now);
    if (STATE_ORDER[stateA] !== STATE_ORDER[stateB]) {
      return STATE_ORDER[stateA] - STATE_ORDER[stateB];
    }
    const fromA = new Date(a.validFrom).getTime();
    const fromB = new Date(b.validFrom).getTime();
    const untilA = new Date(a.validUntil).getTime();
    const untilB = new Date(b.validUntil).getTime();
    if (stateA === 'active-now') {
      return untilA - untilB;
    }
    if (stateA === 'upcoming') {
      return fromA - fromB;
    }
    return untilB - untilA;
  });
}

/** Senha ativa agora que expira primeiro; null se nenhuma. */
export function currentAccessCode(
  codes: readonly AccessCodeView[],
  now: number = Date.now(),
): AccessCodeView | null {
  const sorted = sortAccessCodes(codes, now);
  return sorted.find((code) => accessCodeState(code, now) === 'active-now') ?? null;
}

/** Próxima estadia agendada (a começar primeiro); null se nenhuma. */
export function nextAccessCode(
  codes: readonly AccessCodeView[],
  now: number = Date.now(),
): AccessCodeView | null {
  const sorted = sortAccessCodes(codes, now);
  return sorted.find((code) => accessCodeState(code, now) === 'upcoming') ?? null;
}

/** "20/12/2026, 15:00" em pt-BR; devolve o ISO se a data for inválida. */
export function formatDateTimePtBr(iso: string): string {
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

/** "20/12/2026" em pt-BR; devolve o ISO se a data for inválida. */
export function formatDatePtBr(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

/** Date -> "DD/MM/AAAA HH:mm" (hora local), o formato dos campos. */
export function toBrDateTimeInput(date: Date): string {
  return (
    `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${date.getFullYear()} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/**
 * Máscara de digitação DD/MM/AAAA HH:mm: a pessoa digita só números
 * (teclado numérico) e os separadores entram sozinhos. Apagar
 * também funciona — a máscara reconstrói-se dos dígitos restantes.
 */
export function maskBrDateTimeInput(value: string): string {
  const digits = value.replace(/\D/g, '').slice(0, 12);
  let masked = digits.slice(0, 2);
  if (digits.length > 2) {
    masked += `/${digits.slice(2, 4)}`;
  }
  if (digits.length > 4) {
    masked += `/${digits.slice(4, 8)}`;
  }
  if (digits.length > 8) {
    masked += ` ${digits.slice(8, 10)}`;
  }
  if (digits.length > 10) {
    masked += `:${digits.slice(10, 12)}`;
  }
  return masked;
}

const BR_DATETIME_PATTERN =
  /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?$/;
const LEGACY_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;

/**
 * Valida "DD/MM/AAAA HH:mm" (hora opcional: início do dia) e
 * converte para ISO em hora local. Aceita também o formato antigo
 * "AAAA-MM-DD HH:mm", para ninguém ficar preso a um formato. Null
 * quando a data não existe (ex.: 31/02).
 */
export function parseBrDateTimeInput(value: string): string | null {
  const trimmed = value.trim();
  const br = BR_DATETIME_PATTERN.exec(trimmed);
  const legacy = br ? null : LEGACY_DATETIME_PATTERN.exec(trimmed);
  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  if (br) {
    day = Number(br[1]);
    month = Number(br[2]);
    year = Number(br[3]);
    hour = br[4] === undefined ? 0 : Number(br[4]);
    minute = br[5] === undefined ? 0 : Number(br[5]);
  } else if (legacy) {
    year = Number(legacy[1]);
    month = Number(legacy[2]);
    day = Number(legacy[3]);
    hour = legacy[4] === undefined ? 0 : Number(legacy[4]);
    minute = legacy[5] === undefined ? 0 : Number(legacy[5]);
  } else {
    return null;
  }
  const date = new Date(year, month - 1, day, hour, minute);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.toISOString();
}

// ---------------------------------------------------------------------------
// Presets rápidos de validade. Preenchem os campos de início/fim; o
// que vai ao backend são sempre as datas explícitas dos campos, que
// a pessoa pode ajustar depois (ajustar desmarca o preset).
// ---------------------------------------------------------------------------

export type ValidityPresetId = 'weekend' | '7days' | '30days' | 'custom';

export const VALIDITY_PRESETS: readonly {
  readonly id: ValidityPresetId;
  readonly label: string;
}[] = [
  { id: 'weekend', label: 'Fim de semana' },
  { id: '7days', label: '7 dias' },
  { id: '30days', label: '30 dias' },
  { id: 'custom', label: 'Personalizado' },
];

/**
 * Intervalo de um preset a partir de `now`:
 * - fim de semana: sexta 15:00 -> domingo 11:00 (check-in/check-out
 *   típicos). Se já é fim de semana e ainda dá tempo, começa agora
 *   e termina domingo 11:00; domingo depois das 11:00 salta para o
 *   fim de semana seguinte.
 * - 7/30 dias: de agora até daqui a 7/30 dias às 11:00.
 * - personalizado: null (os campos ficam como estão).
 */
export function validityPresetRange(
  preset: ValidityPresetId,
  now: Date = new Date(),
): { readonly from: Date; readonly until: Date } | null {
  if (preset === 'custom') {
    return null;
  }
  if (preset === '7days' || preset === '30days') {
    const days = preset === '7days' ? 7 : 30;
    const until = new Date(now);
    until.setDate(until.getDate() + days);
    until.setHours(11, 0, 0, 0);
    return { from: new Date(now), until };
  }
  // Fim de semana (sexta=5, sábado=6, domingo=0).
  const day = now.getDay();
  const friday = new Date(now);
  friday.setHours(15, 0, 0, 0);
  if (day === 5 && now.getTime() >= friday.getTime()) {
    // Sexta depois do check-in: começa agora, termina domingo.
    const sunday = new Date(now);
    sunday.setDate(sunday.getDate() + 2);
    sunday.setHours(11, 0, 0, 0);
    return { from: new Date(now), until: sunday };
  }
  if (day === 6) {
    const sunday = new Date(now);
    sunday.setDate(sunday.getDate() + 1);
    sunday.setHours(11, 0, 0, 0);
    return { from: new Date(now), until: sunday };
  }
  if (day === 0) {
    const sundayEnd = new Date(now);
    sundayEnd.setHours(11, 0, 0, 0);
    if (now.getTime() < sundayEnd.getTime()) {
      return { from: new Date(now), until: sundayEnd };
    }
    friday.setDate(friday.getDate() + 5);
  } else {
    // Segunda a quinta (e sexta antes das 15:00): próxima sexta.
    const daysToFriday = (5 - day + 7) % 7;
    friday.setDate(friday.getDate() + daysToFriday);
  }
  const sunday = new Date(friday);
  sunday.setDate(sunday.getDate() + 2);
  sunday.setHours(11, 0, 0, 0);
  return { from: friday, until: sunday };
}
