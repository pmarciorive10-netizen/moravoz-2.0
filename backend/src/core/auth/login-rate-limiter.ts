import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/** Máximo de falhas de login por chave dentro da janela. */
const DEFAULT_MAX_ATTEMPTS = 5;
/** Janela do rate-limit (15 minutos). */
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
/** Atraso anti-força-bruta aplicado a cada falha registada. */
const DEFAULT_DELAY_MS = 100;
/**
 * Janela de deduplicação de falhas idênticas (60 s): a mesma senha
 * errada repetida em sucessão rápida — a cadeia de papéis do app
 * tenta até 5 papéis num só toque em "Entrar", todos com a mesma
 * senha — conta UMA vez. Senhas diferentes contam sempre, cada uma.
 */
const DEDUPE_WINDOW_MS = 60 * 1000;

/** Uma falha registada: quando, e (opcional) a impressão da senha. */
interface FailureRecord {
  readonly at: number;
  /**
   * SHA-256 (hex) da senha tentada, calculado por quem chama — a
   * senha em claro nunca chega aqui nem é guardada/registada. Serve
   * só para reconhecer a repetição rápida da mesma senha errada.
   */
  readonly fingerprint?: string;
}

/**
 * Limite simples, em memória, contra força bruta no login.
 *
 * - Chave: `${email normalizado}|${ip do cliente}` — um atacante não
 *   consegue bloquear a conta de outra pessoa a partir de outro IP, e
 *   um IP sozinho não bloqueia todos os e-mails;
 * - após `maxAttempts` falhas dentro de `windowMs`, o login responde
 *   429 (com `retryAfterSeconds` no corpo: segundos até a falha mais
 *   antiga sair da janela) até a janela expirar;
 * - a mesma senha errada repetida dentro de `DEDUPE_WINDOW_MS` conta
 *   uma só vez (impressão SHA-256 da senha — ver `registerFailure`);
 *   senhas diferentes contam sempre;
 * - um login com sucesso limpa o contador da chave;
 * - cada falha tem um pequeno atraso (`delayMs`) para abrandar tentativas
 *   automatizadas.
 *
 * Limites: isto NÃO é proteção de produção. Em produção, o limite tem
 * de ser distribuído (ex.: Redis) e combinado com CAPTCHA/bloqueio de
 * conta, porque o estado em memória perde-se a cada reinício e não é
 * partilhado entre réplicas. Os valores padrão (5 falhas / 15 min) são
 * conservadores para o ambiente de testes.
 *
 * Nota de implementação: o construtor NÃO recebe parâmetros. Parâmetros
 * primitivos (`number`) com valores padrão fariam o NestJS tentar
 * resolvê-los como dependências (`design:paramtypes: [Number, ...]`) e
 * o arranque da aplicação morreria sem erro claro. Os limites vivem
 * nestas constantes; testes que precisem de outros valores usam
 * `LoginRateLimiter.withLimits(...)`.
 */
@Injectable()
export class LoginRateLimiter {
  private readonly failuresByKey = new Map<string, FailureRecord[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly delayMs: number;

  constructor() {
    this.maxAttempts = DEFAULT_MAX_ATTEMPTS;
    this.windowMs = DEFAULT_WINDOW_MS;
    this.delayMs = DEFAULT_DELAY_MS;
  }

  /** Instância com limites próprios (só para testes). */
  static withLimits(
    maxAttempts: number,
    windowMs: number,
    delayMs: number,
  ): LoginRateLimiter {
    const limiter = new LoginRateLimiter();
    // Os campos são privados; Object.assign é o caminho tipado para os
    // ajustar aqui dentro da própria classe.
    Object.assign(limiter, { maxAttempts, windowMs, delayMs });
    return limiter;
  }

  /**
   * Lança 429 se a chave já esgotou as tentativas na janela atual.
   * O corpo traz `retryAfterSeconds` (segundos até a falha mais
   * antiga sair da janela e uma nova tentativa ser aceite) para o
   * cliente dizer quanto esperar. A mensagem pode ser própria da
   * operação (ex.: troca de senha) e é usada tal e qual; sem ela,
   * vale a do login, já com os minutos de espera.
   */
  checkAllowed(key: string, message?: string): void {
    const failures = this.failureRecords(key);
    if (failures.length >= this.maxAttempts) {
      const now = Date.now();
      const oldest = Math.min(...failures.map((failure) => failure.at));
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.windowMs - now) / 1000),
      );
      const minutes = Math.ceil(retryAfterSeconds / 60);
      const wait =
        minutes <= 1
          ? 'Aguarde cerca de 1 minuto'
          : `Aguarde ${minutes} minutos`;
      // O NestJS não tem uma exceção 429 própria: usa-se HttpException.
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message:
            message ??
            `Muitas tentativas de login. ${wait} e tente novamente.`,
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Regista uma falha (com o atraso anti-força-bruta) para a chave.
   * Com `fingerprint` (SHA-256 hex da senha tentada, calculado por
   * quem chama — nunca a senha), uma falha idêntica registada há
   * menos de `DEDUPE_WINDOW_MS` não conta outra vez: é a cadeia de
   * papéis do app a repetir a mesma senha num só toque, não uma
   * nova tentativa de adivinhar. Senhas diferentes (impressões
   * diferentes) contam sempre, e a mesma senha depois da janela de
   * deduplicação volta a contar. Sem impressão (ex.: troca de
   * senha, refresh), cada falha conta, como antes.
   */
  async registerFailure(key: string, fingerprint?: string): Promise<void> {
    const now = Date.now();
    const failures = this.failureRecords(key);
    const isRapidRepeat =
      fingerprint !== undefined &&
      failures.some(
        (failure) =>
          failure.fingerprint === fingerprint &&
          now - failure.at <= DEDUPE_WINDOW_MS,
      );
    if (!isRapidRepeat) {
      failures.push(
        fingerprint === undefined ? { at: now } : { at: now, fingerprint },
      );
      this.failuresByKey.set(key, failures);
    }
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
  }

  /** Limpa as falhas da chave (login com sucesso). */
  registerSuccess(key: string): void {
    this.failuresByKey.delete(key);
  }

  /** Só para testes: limpa todo o estado do limitador. */
  resetAll(): void {
    this.failuresByKey.clear();
  }

  private failureRecords(key: string): FailureRecord[] {
    const cutoff = Date.now() - this.windowMs;
    const kept = (this.failuresByKey.get(key) ?? []).filter(
      (failure) => failure.at > cutoff,
    );
    if (kept.length === 0) {
      this.failuresByKey.delete(key);
    } else {
      this.failuresByKey.set(key, kept);
    }
    return kept;
  }
}
