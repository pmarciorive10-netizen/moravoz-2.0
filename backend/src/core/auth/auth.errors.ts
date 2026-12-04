/**
 * Erros da camada de autenticação JWT. Todos mapeiam para HTTP 401 no
 * `GlobalHttpExceptionFilter`, com mensagem genérica ao cliente (nunca
 * revelar se foi assinatura, expiração ou claim que falhou).
 */
export class AuthError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class InvalidAuthTokenError extends AuthError {
  constructor(message = 'Token de autenticação inválido.') {
    super('INVALID_AUTH_TOKEN', message);
  }
}

export class ExpiredAuthTokenError extends AuthError {
  constructor(message = 'Token de autenticação expirado.') {
    super('AUTH_TOKEN_EXPIRED', message);
  }
}

export class AuthConfigurationError extends AuthError {
  constructor(
    message = 'Autenticação JWT indisponível neste ambiente (configuração incompleta).',
  ) {
    super('AUTH_NOT_CONFIGURED', message);
  }
}

export class AuthExtensionError extends AuthError {
  constructor(
    message = 'Extensão pg_session_jwt indisponível no banco de dados.',
  ) {
    super('PG_SESSION_JWT_UNAVAILABLE', message);
  }
}
