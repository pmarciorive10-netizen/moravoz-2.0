import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';
import {
  GOOGLE_STUN_URL,
  STUN_ONLY_ICE_SERVERS,
  parseCloudflareIceServers,
  type TurnCredentialsResponse,
} from './turn.types';

/**
 * Credenciais TURN efémeras (Cloudflare Realtime TURN).
 *
 * - Sem `CLOUDFLARE_TURN_KEY_ID` + `CLOUDFLARE_API_TOKEN`, devolve só
 *   o STUN — as chamadas continuam como antes e o arranque nunca
 *   falha por falta de TURN.
 * - Com TURN configurado, pede credenciais de curta duração à API da
 *   Cloudflare (`POST /v1/turn/keys/{keyId}/credentials/generate-ice-servers`,
 *   TTL pedido em `TURN_CREDENTIAL_TTL_SECONDS`, omissão 3600 s) e
 *   devolve o STUN do Google primeiro + os servidores da Cloudflare.
 * - Fail-safe: qualquer falha (rede, timeout, HTTP não-2xx, resposta
 *   malformada) devolve só o STUN — a chamada nunca morre por causa
 *   do TURN. O segredo da chave, o username e a credential NUNCA vão
 *   para logs: os avisos registam só o motivo, sem valores.
 * - Sem cache: cada pedido de credenciais gera umas novas (os
 *   setups de chamada são raros; a simplicidade vale mais que
 *   poupar uma chamada HTTP à Cloudflare por chamada).
 */
@Injectable()
export class TurnService {
  constructor(
    private readonly config: AppConfigService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  async getIceServers(): Promise<TurnCredentialsResponse> {
    const turn = this.config.turn;
    if (!turn.enabled || !turn.keyId || !turn.keySecret) {
      return {
        iceServers: STUN_ONLY_ICE_SERVERS,
        ttlSeconds: turn.credentialTtlSeconds,
      };
    }
    try {
      const url =
        `${turn.apiBaseUrl.replace(/\/$/, '')}/v1/turn/keys/` +
        `${encodeURIComponent(turn.keyId)}/credentials/generate-ice-servers`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${turn.keySecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: turn.credentialTtlSeconds }),
        signal: AbortSignal.timeout(turn.requestTimeoutMs),
      });
      if (!response.ok) {
        this.logger.warn('turn', 'Cloudflare TURN indisponível (HTTP não-2xx); a usar só STUN.', {
          status: response.status,
        });
        return {
          iceServers: STUN_ONLY_ICE_SERVERS,
          ttlSeconds: turn.credentialTtlSeconds,
        };
      }
      let body: unknown;
      try {
        body = (await response.json()) as unknown;
      } catch {
        this.logger.warn('turn', 'Resposta da Cloudflare TURN sem JSON válido; a usar só STUN.');
        return {
          iceServers: STUN_ONLY_ICE_SERVERS,
          ttlSeconds: turn.credentialTtlSeconds,
        };
      }
      const servers = parseCloudflareIceServers(body);
      if (!servers) {
        this.logger.warn('turn', 'Resposta da Cloudflare TURN malformada; a usar só STUN.');
        return {
          iceServers: STUN_ONLY_ICE_SERVERS,
          ttlSeconds: turn.credentialTtlSeconds,
        };
      }
      return {
        iceServers: [{ urls: GOOGLE_STUN_URL }, ...servers],
        ttlSeconds: turn.credentialTtlSeconds,
      };
    } catch (error) {
      this.logger.warn('turn', 'Falha ao gerar credenciais TURN; a usar só STUN.', {
        reason: error instanceof Error ? error.name : 'unknown',
      });
      return {
        iceServers: STUN_ONLY_ICE_SERVERS,
        ttlSeconds: turn.credentialTtlSeconds,
      };
    }
  }
}
