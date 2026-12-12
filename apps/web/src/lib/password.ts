/**
 * Regra de senha das páginas públicas (primeiro acesso e recuperação).
 *
 * O backend hoje só exige senha não vazia (máx. 256 caracteres) no
 * login — não há um mínimo imposto no servidor nem no seed. O web
 * exige 8 caracteres nestes formulários, como mínimo razoável, e a
 * confirmação tem de coincidir. Se o backend passar a impor um
 * mínimo, esta regra deve alinhar com ele.
 */
export const MIN_PASSWORD_LENGTH = 8;

/** Erro de validação para o par senha/confirmar-senha, ou `null`. */
export function passwordError(password: string, confirm: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `A senha precisa ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`;
  }
  if (password !== confirm) {
    return 'As senhas não são iguais.';
  }
  return null;
}
