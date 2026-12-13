import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/** Máximo de pedidos públicos de convite/senha por IP dentro da janela. */
const DEFAULT_MAX_REQUESTS = 5;
/** Janela do rate-limit (15 minutos). */
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Limite simples, em memória, para os endpoints públicos de convites
 * e recuperação de senha (`POST /auth/accept-invite`,
 * `POST /auth/forgot-password`, `POST /auth/reset-password`).
 *
 * - Chave: IP do cliente (+ o tipo de endpoint) — os endpoints não
 *   têm utilizador autenticado;
 * - 5 tentativas / 15 min por IP e por endpoint: o token não pode ser
 *   enumerado por força bruta, e o `forgot-password` não pode ser
 *   usado para inundar um email de pedidos;
 * - o limite conta ANTES de qualquer validação do token.
 *
 * Limites: isto NÃO é proteção de produção. Em produção, o limite tem
 * de ser distribuído (ex.: Redis) e combinado com CAPTCHA, porque o
 * estado em memória perde-se a cada reinício e não é partilhado entre
 * réplicas.
 *
 * Nota de implementação: o construtor NÃO recebe parâmetros (ver
 * `GuestRateLimiter`); testes que precisem de outros valores usam
 * `PublicAuthRateLimiter.withLimits(...)`.
 */
@Injectable()
export class PublicAuthRateLimiter {
  private readonly requestsByKey = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor() {
    this.maxRequests = DEFAULT_MAX_REQUESTS;
    this.windowMs = DEFAULT_WINDOW_MS;
  }

  /** Instância com limites próprios (só para testes). */
  static withLimits(maxRequests: number, windowMs: number): PublicAuthRateLimiter {
    const limiter = new PublicAuthRateLimiter();
    Object.assign(limiter, { maxRequests, windowMs });
    return limiter;
  }

  /** Regista um pedido do IP para o endpoint e lança 429 quando esgota. */
  check(endpoint: string, ip: string): void {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const key = `${endpoint}|${ip}`;
    const timestamps = (this.requestsByKey.get(key) ?? []).filter(
      (timestamp) => timestamp > windowStart,
    );
    if (timestamps.length >= this.maxRequests) {
      throw new HttpException(
        'Muitas tentativas. Tente novamente mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    timestamps.push(now);
    this.requestsByKey.set(key, timestamps);
  }
}
