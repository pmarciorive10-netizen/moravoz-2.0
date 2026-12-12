import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/** Máximo de falhas de login por chave dentro da janela. */
const DEFAULT_MAX_ATTEMPTS = 5;
/** Janela do rate-limit (15 minutos). */
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
/** Atraso anti-força-bruta aplicado a cada falha registada. */
const DEFAULT_DELAY_MS = 100;

/**
 * Limite simples, em memória, contra força bruta no login.
 *
 * - Chave: `${email normalizado}|${ip do cliente}` — um atacante não
 *   consegue bloquear a conta de outra pessoa a partir de outro IP, e
 *   um IP sozinho não bloqueia todos os e-mails;
 * - após `maxAttempts` falhas dentro de `windowMs`, o login responde
 *   429 até a janela expirar;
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
  private readonly failuresByKey = new Map<string, number[]>();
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
   * A mensagem pode ser própria da operação (ex.: troca de senha);
   * sem ela, vale a do login.
   */
  checkAllowed(
    key: string,
    message = 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.',
  ): void {
    if (this.failureTimestamps(key).length >= this.maxAttempts) {
      // O NestJS não tem uma exceção 429 própria: usa-se HttpException.
      throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Regista uma falha (com o atraso anti-força-bruta) para a chave. */
  async registerFailure(key: string): Promise<void> {
    const now = Date.now();
    const timestamps = this.failureTimestamps(key);
    timestamps.push(now);
    this.failuresByKey.set(key, timestamps);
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

  private failureTimestamps(key: string): number[] {
    const cutoff = Date.now() - this.windowMs;
    const kept = (this.failuresByKey.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length === 0) {
      this.failuresByKey.delete(key);
    } else {
      this.failuresByKey.set(key, kept);
    }
    return kept;
  }
}
