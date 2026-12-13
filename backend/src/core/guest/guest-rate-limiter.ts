import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

/** Máximo de pedidos públicos de convidados por IP dentro da janela. */
const DEFAULT_MAX_REQUESTS = 60;
/** Janela do rate-limit (15 minutos). */
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Limite simples, em memória, para os endpoints públicos de convidados
 * (`GET /guest/invitations/:token` e `POST /guest/visits`).
 *
 * - Chave: IP do cliente — os endpoints não têm utilizador autenticado;
 * - após `maxRequests` pedidos dentro de `windowMs`, responde 429 até
 *   a janela expirar.
 *
 * Limites: isto NÃO é proteção de produção. Em produção, o limite tem
 * de ser distribuído (ex.: Redis) e combinado com CAPTCHA, porque o
 * estado em memória perde-se a cada reinício e não é partilhado entre
 * réplicas. Os valores padrão (60 pedidos / 15 min por IP) são
 * conservadores para o ambiente de testes.
 *
 * Nota de implementação: o construtor NÃO recebe parâmetros. Parâmetros
 * primitivos (`number`) com valores padrão fariam o NestJS tentar
 * resolvê-los como dependências e o arranque da aplicação morreria sem
 * erro claro. Os limites vivem nestas constantes; testes que precisem
 * de outros valores usam `GuestRateLimiter.withLimits(...)`.
 */
@Injectable()
export class GuestRateLimiter {
  private readonly requestsByIp = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor() {
    this.maxRequests = DEFAULT_MAX_REQUESTS;
    this.windowMs = DEFAULT_WINDOW_MS;
  }

  /** Instância com limites próprios (só para testes). */
  static withLimits(maxRequests: number, windowMs: number): GuestRateLimiter {
    const limiter = new GuestRateLimiter();
    // Os campos são privados; Object.assign é o caminho tipado para os
    // ajustar aqui dentro da própria classe.
    Object.assign(limiter, { maxRequests, windowMs });
    return limiter;
  }

  /** Regista um pedido do IP e lança 429 quando o limite é excedido. */
  check(ip: string): void {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const timestamps = (this.requestsByIp.get(ip) ?? []).filter(
      (timestamp) => timestamp > windowStart,
    );
    if (timestamps.length >= this.maxRequests) {
      throw new HttpException(
        'Muitas tentativas. Tente novamente mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    timestamps.push(now);
    this.requestsByIp.set(ip, timestamps);
  }
}
