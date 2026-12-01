export class TenancyError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class MissingTenantContextError extends TenancyError {
  constructor(
    message = 'Operação bloqueada: contexto multiempresa verificado ausente.',
  ) {
    super('TENANT_CONTEXT_REQUIRED', message);
  }
}

export class InvalidTenantIdError extends TenancyError {
  constructor(
    message = 'Identificador de empresa (tenantId) inválido: esperado formato UUID.',
  ) {
    super('INVALID_TENANT_ID', message);
  }
}

export class CrossTenantAccessViolationError extends TenancyError {
  constructor(
    message = 'Acesso cruzado entre empresas bloqueado pela camada de isolamento.',
  ) {
    super('CROSS_TENANT_ACCESS_DENIED', message);
  }
}

export class UnauthorizedGlobalScopeError extends TenancyError {
  constructor(
    message = 'Escopo administrativo global não autorizado no contexto atual.',
  ) {
    super('GLOBAL_SCOPE_UNAUTHORIZED', message);
  }
}
