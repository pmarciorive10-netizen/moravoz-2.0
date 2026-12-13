'use client';

/**
 * Busca client-side nas listas já carregadas (Pacote 3): filtro por
 * "contém", sem acentos nem maiúsculas — "joao" encontra "João".
 * A busca só filtra o que a página já tem em memória; listas com
 * limite no servidor (ex.: chamadas recentes, 30) só são buscáveis
 * dentro do que foi carregado.
 */

/** Minúsculas e sem acentos, para comparar texto de busca. */
export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Verdadeiro quando a busca está vazia ou algum dos campos contém o
 * texto buscado (sem acentos/maiúsculas). Campos nulos são ignorados.
 */
export function matchesSearch(
  query: string,
  ...fields: readonly (string | null | undefined)[]
): boolean {
  const needle = normalizeSearchText(query);
  if (needle === '') return true;
  return fields.some(
    (field) =>
      field != null && normalizeSearchText(field).includes(needle),
  );
}

/**
 * Campo de busca de uma lista. `variant="owner"` usa os estilos do
 * painel do proprietário; `variant="plain"` os do painel de gestão.
 */
export function ListSearchInput({
  id,
  label,
  placeholder,
  value,
  onChange,
  variant = 'plain',
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  variant?: 'owner' | 'plain';
}) {
  return (
    <div
      className={variant === 'owner' ? 'owner-field' : 'field'}
      style={{ marginBottom: 12 }}
    >
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="text"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
      />
    </div>
  );
}

/** Estado vazio de uma busca sem resultados: "Nenhum resultado para X." */
export function ListSearchEmpty({
  query,
  variant = 'plain',
}: {
  query: string;
  variant?: 'owner' | 'plain';
}) {
  const text = `Nenhum resultado para “${query.trim()}”.`;
  return variant === 'owner' ? (
    <p className="owner-empty">{text}</p>
  ) : (
    <p>{text}</p>
  );
}
