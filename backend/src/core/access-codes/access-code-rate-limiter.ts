import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/**
 * Máximo de tentativas de abertura por senha dentro da janela.
 * A senha tem só 6 dígitos (1 milhão de combinações): 5 tentativas
 * por 15 minutos por IP e por convite tornam a força bruta inviável
 * sem bloquear um hóspede legítimo que se engane algumas vezes.
 */
const DEFAULT_MAX_ATTEMPTS = 5;
/** Janela do rate-limit (15 minutos). */
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Limite forte, em memória, para `POST /guest/access-code/open`.
 *
 * - Duas chaves independentes: IP do cliente E convite (hash SHA-256
 *   do token — o token em claro nunca fica guardado aqui);
 * - exceder QUALQUER uma das duas responde 429 até a janela expirar.
 *
 * Limites: isto NÃO é proteção de produção. Em produção, o limite tem
 * de ser distribuído (ex.: Redis) e combinado com CAPTCHA, porque o
 * estado em memória perde-se a cada reinício e não é partilhado entre
 * réplicas. Os valores padrão (5 tentativas / 15 min) são os do
 * contrato da abertura por senha.
 *
 * Nota de implementação: o construtor NÃO recebe parâmetros (ver
 * `GuestRateLimiter`); testes que precisem de outros valores usam
 * `AccessCodeRateLimiter.withLimits(...)`.
 */
@Injectable()
export class AccessCodeRateLimiter {
  private readonly attemptsByKey = new Map<string, number[]>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;

  constructor() {
    this.maxAttempts = DEFAULT_MAX_ATTEMPTS;
    this.windowMs = DEFAULT_WINDOW_MS;
  }

  /** Instância com limites próprios (só para testes). */
  static withLimits(maxAttempts: number, windowMs: number): AccessCodeRateLimiter {
    const limiter = new AccessCodeRateLimiter();
    // Os campos são privados; Object.assign é o caminho tipado para os
    // ajustar aqui dentro da própria classe.
    Object.assign(limiter, { maxAttempts, windowMs });
    return limiter;
  }

  /**
   * Regista uma tentativa do IP para o convite e lança 429 quando
   * qualquer um dos limites é excedido.
   */
  check(ip: string, invitationToken: string): void {
    this.checkKey(`ip:${ip}`);
    this.checkKey(`invitation:${hashInvitationTokenForRateLimit(invitationToken)}`);
  }

  private checkKey(key: string): void {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const timestamps = (this.attemptsByKey.get(key) ?? []).filter(
      (timestamp) => timestamp > windowStart,
    );
    if (timestamps.length >= this.maxAttempts) {
      throw new HttpException(
        'Muitas tentativas. Tente novamente mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    timestamps.push(now);
    this.attemptsByKey.set(key, timestamps);
  }
}

function hashInvitationTokenForRateLimit(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
