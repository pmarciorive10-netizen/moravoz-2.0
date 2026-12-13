import { createHash, createHmac, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/config.service';
import { SanitizedLoggerService } from '../../shared/logging/sanitized-logger.service';

/**
 * Cliente da Tuya Cloud OpenAPI (IoT Platform) — ver
 * `docs/architecture/gate-tuya.md`.
 *
 * Documentação oficial (Tuya Developer, "Sign Requests for Cloud
 * Authorization", v20230905; "Authorization Management"; "Send
 * commands", Cloud Services API Reference):
 * - Região América (Brasil): `https://openapi.tuyaus.com`.
 * - Token: `GET /v1.0/token?grant_type=1` → `access_token` (2 h),
 *   `refresh_token` (uso único), `expire` (segundos).
 * - Renovar: `GET /v1.0/token/{refresh_token}`.
 * - Assinatura (projetos criados após 30/06/2021 — a única aceite
 *   para projetos novos):
 *     token:    str = client_id + t + nonce + stringToSign
 *     negócio:  str = client_id + access_token + t + nonce + stringToSign
 *     sign = HMAC-SHA256(str, secret).toUpperCase()
 *     stringToSign = HTTPMethod + "\n" + Content-SHA256 + "\n" +
 *                    Headers + "\n" + URL
 *   `Content-SHA256` é o SHA256 hexadecimal do corpo (corpo vazio →
 *   `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`);
 *   `Headers` é vazio aqui (nenhum cabeçalho extra entra na
 *   assinatura); `URL` é caminho + query (ex.:
 *   `/v1.0/token?grant_type=1`); `t` é o timestamp em milissegundos
 *   (13 dígitos); `nonce` é um UUID por pedido (opcional).
 * - Enviar comando: `POST /v1.0/iot-03/devices/{device_id}/commands`
 *   com `{"commands":[{"code":"switch_1","value":true}]}` → devolve
 *   `{success: true, result: true}`.
 * - Info do dispositivo: `GET /v1.0/iot-03/devices/{device_id}` →
 *   `result.online` (booleano).
 * - Estado atual: `GET /v1.0/iot-03/devices/{device_id}/status` →
 *   `result: [{code, value, ...}]`.
 *
 * Semântica honesta (o ponto central desta integração): `success:
 * true` num comando significa SÓ que a nuvem Tuya aceitou o comando
 * — NÃO confirma que o dispositivo o executou. A confirmação de
 * execução não existe nesta API; o máximo que se faz é ler o estado
 * online e, depois do pulso, o estado do canal (best-effort). Nada
 * aqui finge que o portão abriu.
 *
 * Fail-safe: sem `TUYA_ACCESS_ID`/`TUYA_ACCESS_SECRET` o cliente fica
 * desativado e todos os métodos devolvem `{ok: false, reason:
 * 'tuya_not_configured'}` sem lançar. Nenhum método lança: um erro
 * de rede, timeout ou resposta inválida devolve um resultado
 * `ok: false` — o pedido HTTP responde sempre com o estado real.
 * Segredos (Access Secret, tokens) nunca vão para logs.
 */

/** SHA256 hexadecimal do corpo vazio (constante do padrão). */
export const EMPTY_BODY_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** SHA256 hexadecimal (minúsculas) de uma string UTF-8. */
export function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

/**
 * Monta o `stringToSign` da Tuya: método + `\n` + SHA256 do corpo +
 * `\n` + cabeçalhos extra (vazios aqui) + `\n` + URL (caminho + query).
 * Função pura, testável sem rede.
 */
export function buildStringToSign(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  body: string,
): string {
  return `${method}\n${sha256Hex(body)}\n\n${url}`;
}

/**
 * Assinatura HMAC-SHA256 em maiúsculas. `accessToken` vazio (ou
 * ausente) corresponde ao caso do token (`str = client_id + t +
 * nonce + stringToSign`); com token, ao caso de negócio (`str =
 * client_id + access_token + t + nonce + stringToSign`).
 */
export function computeTuyaSign(input: {
  clientId: string;
  accessToken?: string;
  t: string;
  nonce: string;
  stringToSign: string;
  secret: string;
}): string {
  const str =
    input.clientId +
    (input.accessToken ?? '') +
    input.t +
    input.nonce +
    input.stringToSign;
  return createHmac('sha256', input.secret)
    .update(str, 'utf8')
    .digest('hex')
    .toUpperCase();
}

/** Códigos de erro da Tuya com significado próprio para o MoraVoz. */
export const TUYA_ERROR_TOKEN_EXPIRED = 1010;
export const TUYA_ERROR_TOKEN_INVALID = 1011;
export const TUYA_ERROR_TOKEN_STATUS_INVALID = 1012;
export const TUYA_ERROR_SIGNATURE_ILLEGAL = 1004;
/** Assinatura IoT Core expirada (trial por renovar) — ver gate-tuya.md. */
export const TUYA_ERROR_IOT_CORE_EXPIRED = 28841002;

export type TuyaFailureReason =
  | 'tuya_not_configured'
  | 'tuya_request_failed'
  | 'tuya_auth_failed'
  | 'tuya_service_expired';

export type TuyaApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly reason: TuyaFailureReason;
      readonly code?: number;
    };

export interface TuyaDeviceInfo {
  readonly id: string;
  readonly name: string | null;
  /** `true` online, `false` offline, `null` quando a API não o diz. */
  readonly online: boolean | null;
}

export interface TuyaDeviceStatusEntry {
  readonly code: string;
  readonly value: unknown;
}

/** Resposta mínima do envelope da Tuya (`{success, code, msg, result, t}`). */
interface TuyaEnvelope {
  readonly success?: unknown;
  readonly code?: unknown;
  readonly msg?: unknown;
  readonly result?: unknown;
}

type FetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/** Margem (ms) antes da expiração para renovar o token. */
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

@Injectable()
export class TuyaClientService {
  private fetchImpl: FetchFn = (input, init) => fetch(input, init);
  private cachedToken: {
    accessToken: string;
    refreshToken: string | null;
    expiresAtMs: number;
  } | null = null;
  private tokenPromise: Promise<string | null> | null = null;

  constructor(
    private readonly configService: AppConfigService,
    private readonly logger: SanitizedLoggerService,
  ) {}

  /** Apenas para testes: injeta um `fetch` falso (sem rede). */
  setFetchForTests(fetchFn: FetchFn): void {
    this.fetchImpl = fetchFn;
    this.cachedToken = null;
    this.tokenPromise = null;
  }

  /** Apenas para testes: limpa o token em cache. */
  clearTokenForTests(): void {
    this.cachedToken = null;
    this.tokenPromise = null;
  }

  /** Há credenciais Tuya configuradas. */
  isEnabled(): boolean {
    return this.configService.tuya.enabled;
  }

  /**
   * Lê a informação do dispositivo (`GET /v1.0/iot-03/devices/{id}`),
   * incluindo o estado online. Não lança.
   */
  async getDevice(deviceId: string): Promise<TuyaApiResult<TuyaDeviceInfo>> {
    const response = await this.businessRequest(
      'GET',
      `/v1.0/iot-03/devices/${encodeURIComponent(deviceId)}`,
    );
    if (!response.ok) {
      return response;
    }
    const result = response.data as Record<string, unknown>;
    const online = result['online'];
    return {
      ok: true,
      data: {
        id: typeof result['id'] === 'string' ? result['id'] : deviceId,
        name: typeof result['name'] === 'string' ? result['name'] : null,
        online: typeof online === 'boolean' ? online : null,
      },
    };
  }

  /**
   * Lê o estado atual dos pontos do dispositivo (`GET
   * /v1.0/iot-03/devices/{id}/status`). Não lança.
   */
  async getDeviceStatus(
    deviceId: string,
  ): Promise<TuyaApiResult<readonly TuyaDeviceStatusEntry[]>> {
    const response = await this.businessRequest(
      'GET',
      `/v1.0/iot-03/devices/${encodeURIComponent(deviceId)}/status`,
    );
    if (!response.ok) {
      return response;
    }
    const result = response.data;
    if (!Array.isArray(result)) {
      return { ok: false, reason: 'tuya_request_failed' };
    }
    const entries: TuyaDeviceStatusEntry[] = [];
    for (const item of result) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (typeof record['code'] !== 'string') {
        continue;
      }
      entries.push({ code: record['code'], value: record['value'] });
    }
    return { ok: true, data: entries };
  }

  /**
   * Envia UM comando a um canal (`POST
   * /v1.0/iot-03/devices/{id}/commands`,
   * `{"commands":[{"code": code, "value": value}]}`).
   *
   * `accepted: true` significa SÓ que a nuvem aceitou o comando
   * (`success: true` e `result: true`) — não é confirmação de
   * execução no dispositivo. Não lança.
   */
  async sendCommand(
    deviceId: string,
    code: string,
    value: boolean,
  ): Promise<
    TuyaApiResult<{ readonly accepted: boolean }>
  > {
    const response = await this.businessRequest(
      'POST',
      `/v1.0/iot-03/devices/${encodeURIComponent(deviceId)}/commands`,
      JSON.stringify({ commands: [{ code, value }] }),
    );
    if (!response.ok) {
      return response;
    }
    return { ok: true, data: { accepted: response.data === true } };
  }

  /**
   * Pedido de negócio (com `access_token`): obtém o token, assina,
   * chama a API e, se o token tiver expirado (`1010`/`1011`/`1012`),
   * renova-o UMA vez e repete o pedido. Não lança.
   */
  private async businessRequest(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Promise<TuyaApiResult<unknown>> {
    if (!this.isEnabled()) {
      return { ok: false, reason: 'tuya_not_configured' };
    }
    const first = await this.businessRequestOnce(method, path, body);
    if (first.ok) {
      return first;
    }
    if (
      first.reason === 'tuya_auth_failed' &&
      (first.code === TUYA_ERROR_TOKEN_EXPIRED ||
        first.code === TUYA_ERROR_TOKEN_INVALID ||
        first.code === TUYA_ERROR_TOKEN_STATUS_INVALID)
    ) {
      // Token expirado/inválido: descarta-o, renova e repete UMA vez.
      this.cachedToken = null;
      return this.businessRequestOnce(method, path, body);
    }
    return first;
  }

  private async businessRequestOnce(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Promise<TuyaApiResult<unknown>> {
    const accessToken = await this.getAccessToken();
    if (!accessToken) {
      return { ok: false, reason: 'tuya_auth_failed' };
    }
    return this.signedRequest(method, path, body, accessToken);
  }

  /**
   * Pedido assinado (token ou negócio): monta cabeçalhos, assina com
   * HMAC-SHA256 e interpreta o envelope da Tuya. Não lança.
   */
  private async signedRequest(
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    accessToken: string | null,
  ): Promise<TuyaApiResult<unknown>> {
    const tuya = this.configService.tuya;
    if (!tuya.accessId || !tuya.accessSecret) {
      return { ok: false, reason: 'tuya_not_configured' };
    }
    const t = String(Date.now());
    const nonce = randomUUID();
    const stringToSign = buildStringToSign(method, path, body ?? '');
    const sign = computeTuyaSign({
      clientId: tuya.accessId,
      accessToken: accessToken ?? undefined,
      t,
      nonce,
      stringToSign,
      secret: tuya.accessSecret,
    });
    const headers: Record<string, string> = {
      client_id: tuya.accessId,
      sign,
      sign_method: 'HMAC-SHA256',
      t,
      nonce,
    };
    if (accessToken) {
      headers['access_token'] = accessToken;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), tuya.requestTimeoutMs);
      try {
        response = await this.fetchImpl(`${tuya.endpoint}${path}`, {
          method,
          headers,
          body,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      this.logger.warn('TuyaClient', 'Falha de rede na chamada à API da Tuya.', {
        method,
        path,
        error: error instanceof Error ? error.message : 'desconhecido',
      });
      return { ok: false, reason: 'tuya_request_failed' };
    }
    let parsed: unknown;
    try {
      parsed = (await response.json()) as unknown;
    } catch {
      return { ok: false, reason: 'tuya_request_failed' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: 'tuya_request_failed' };
    }
    const envelope = parsed as TuyaEnvelope;
    if (envelope.success !== true) {
      const code =
        typeof envelope.code === 'number' ? envelope.code : undefined;
      if (code === TUYA_ERROR_IOT_CORE_EXPIRED) {
        // Trial do IoT Core expirado: todas as chamadas são recusadas
        // até o Marcio renovar o trial (ver gate-tuya.md).
        this.logger.warn(
          'TuyaClient',
          'Assinatura IoT Core da Tuya expirada (o trial precisa ser renovado no console da Tuya).',
          { code },
        );
        return { ok: false, reason: 'tuya_service_expired', code };
      }
      if (
        code === TUYA_ERROR_SIGNATURE_ILLEGAL ||
        code === TUYA_ERROR_TOKEN_EXPIRED ||
        code === TUYA_ERROR_TOKEN_INVALID ||
        code === TUYA_ERROR_TOKEN_STATUS_INVALID
      ) {
        return { ok: false, reason: 'tuya_auth_failed', code };
      }
      return { ok: false, reason: 'tuya_request_failed', code };
    }
    return { ok: true, data: envelope.result ?? null };
  }

  /**
   * Token de acesso em cache (renovado antes de expirar). Concorrência:
   * vários pedidos em simultâneo partilham a mesma obtenção do token.
   * Devolve `null` quando não consegue obter um token (sem lançar).
   */
  private async getAccessToken(): Promise<string | null> {
    const cached = this.cachedToken;
    if (
      cached &&
      cached.expiresAtMs - Date.now() > TOKEN_REFRESH_MARGIN_MS
    ) {
      return cached.accessToken;
    }
    if (!this.tokenPromise) {
      this.tokenPromise = this.fetchAccessToken(cached?.refreshToken ?? null);
    }
    try {
      return await this.tokenPromise;
    } finally {
      this.tokenPromise = null;
    }
  }

  private async fetchAccessToken(
    refreshToken: string | null,
  ): Promise<string | null> {
    const tuya = this.configService.tuya;
    if (!tuya.accessId || !tuya.accessSecret) {
      return null;
    }
    // Renovar (refresh_token de uso único) quando há um; senão, pedir
    // um token novo. Ambos são pedidos de "token" (sem access_token).
    const path = refreshToken
      ? `/v1.0/token/${encodeURIComponent(refreshToken)}`
      : '/v1.0/token?grant_type=1';
    const result = await this.signedRequest('GET', path, undefined, null);
    if (!result.ok) {
      if (refreshToken) {
        // O refresh falhou (o refresh_token só vale uma vez): tenta um
        // token novo em vez de desistir.
        this.logger.warn(
          'TuyaClient',
          'Renovação do token Tuya falhou; a pedir um token novo.',
          {},
        );
        const retry = await this.signedRequest(
          'GET',
          '/v1.0/token?grant_type=1',
          undefined,
          null,
        );
        if (!retry.ok || !isTokenResult(retry.data)) {
          return null;
        }
        this.storeToken(retry.data);
        return retry.data.access_token;
      }
      return null;
    }
    if (!isTokenResult(result.data)) {
      return null;
    }
    this.storeToken(result.data);
    return result.data.access_token;
  }

  private storeToken(data: {
    access_token: string;
    refresh_token: string;
    expire?: number;
    expire_time?: number;
  }): void {
    // A API real da Tuya devolve `expire_time` (segundos de validade
    // restantes); `expire` é o nome que aparece em exemplos/docs e é
    // aceite como alternativa. Sem nenhum dos dois, o token não é
    // guardado como válido (ver isTokenResult).
    const lifetimeSeconds =
      typeof data.expire_time === 'number'
        ? data.expire_time
        : typeof data.expire === 'number'
          ? data.expire
          : 0;
    this.cachedToken = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      expiresAtMs: Date.now() + Math.max(0, lifetimeSeconds) * 1000,
    };
  }
}

function isTokenResult(data: unknown): data is {
  access_token: string;
  refresh_token: string;
  expire?: number;
  expire_time?: number;
} {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return false;
  }
  const record = data as Record<string, unknown>;
  return (
    typeof record['access_token'] === 'string' &&
    record['access_token'].length > 0 &&
    (typeof record['expire'] === 'number' ||
      typeof record['expire_time'] === 'number')
  );
}
