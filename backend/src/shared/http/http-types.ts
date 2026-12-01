/**
 * Contratos estruturais mínimos de HTTP desacoplados de declarações globais do Express.
 * Mantém tipagem estrita sob isolamento de dependências do pnpm sem exigir pacotes extras.
 */
export interface HttpRequestLike {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

export interface HttpResponseLike {
  setHeader(name: string, value: string): unknown;
  status(statusCode: number): {
    json(body: unknown): unknown;
  };
}

export type HttpNextFunction = () => void;

export interface HttpAdapterInstanceLike {
  disable?(setting: string): unknown;
}
