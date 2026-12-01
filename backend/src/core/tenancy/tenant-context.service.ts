import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { TenantContext, TenantId } from '@moravoz/shared-types';
import { STANDARD_UUID_REGEX } from './tenancy.constants';
import {
  CrossTenantAccessViolationError,
  InvalidTenantIdError,
  MissingTenantContextError,
  UnauthorizedGlobalScopeError,
} from './tenancy.errors';
import type {
  ExecutionTenancyContext,
  GlobalAdminContext,
  RequestContextSnapshot,
  TenantContextProvider,
  TenantScopedContext,
} from './tenant-context.interface';

export function assertValidTenantId(tenantId: TenantId): TenantId {
  const normalized = typeof tenantId === 'string' ? tenantId.trim() : '';
  if (!STANDARD_UUID_REGEX.test(normalized)) {
    throw new InvalidTenantIdError();
  }
  return normalized.toLowerCase();
}

@Injectable()
export class TenantContextService implements TenantContextProvider {
  private readonly storage = new AsyncLocalStorage<RequestContextSnapshot>();

  /**
   * Inicia um escopo isolado de requisição HTTP sem contexto de empresa confiado.
   * Ao término da execução assíncrona, o AsyncLocalStorage descarta o estado automaticamente.
   */
  runWithRequestContext<T>(correlationId: string, callback: () => T): T {
    const safeCorrelationId = correlationId.trim() || randomUUID();
    const snapshot: RequestContextSnapshot = Object.freeze({
      correlationId: safeCorrelationId,
      tenancy: null,
    });
    return this.storage.run(snapshot, callback);
  }

  /**
   * Estabelece um contexto de tenant validado exclusivamente pelo servidor.
   * Impede que uma execução já vinculada a outro tenant realize troca silenciosa de empresa.
   */
  runWithVerifiedTenant<T>(
    tenantId: TenantId,
    callback: () => T,
    correlationId?: string,
  ): T {
    const normalizedTenantId = assertValidTenantId(tenantId);
    const active = this.storage.getStore();

    if (
      active?.tenancy?.scope === 'tenant' &&
      active.tenancy.tenantId !== normalizedTenantId
    ) {
      throw new CrossTenantAccessViolationError();
    }

    const effectiveCorrelationId =
      correlationId?.trim() || active?.correlationId || randomUUID();

    const tenancy: TenantScopedContext = Object.freeze({
      scope: 'tenant',
      tenantId: normalizedTenantId,
      correlationId: effectiveCorrelationId,
      verifiedByServer: true,
    });

    const nextSnapshot: RequestContextSnapshot = Object.freeze({
      correlationId: effectiveCorrelationId,
      tenancy,
    });

    return this.storage.run(nextSnapshot, callback);
  }

  /**
   * Estabelece um escopo global administrativo (futuro proprietário MoraVoz).
   * Não pode ser invocado a partir de um contexto já restrito a uma empresa (previne escalonamento).
   */
  runWithVerifiedGlobalAdmin<T>(
    reason: string,
    callback: () => T,
    correlationId?: string,
  ): T {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length < 3) {
      throw new UnauthorizedGlobalScopeError(
        'Escopo administrativo global exige justificativa técnica auditável.',
      );
    }

    const active = this.storage.getStore();
    if (active?.tenancy?.scope === 'tenant') {
      throw new UnauthorizedGlobalScopeError(
        'Escalonamento de contexto de empresa para escopo global administrativo bloqueado.',
      );
    }

    const effectiveCorrelationId =
      correlationId?.trim() || active?.correlationId || randomUUID();

    const tenancy: GlobalAdminContext = Object.freeze({
      scope: 'global_admin',
      tenantId: null,
      correlationId: effectiveCorrelationId,
      verifiedByServer: true,
      reason: trimmedReason,
    });

    const nextSnapshot: RequestContextSnapshot = Object.freeze({
      correlationId: effectiveCorrelationId,
      tenancy,
    });

    return this.storage.run(nextSnapshot, callback);
  }

  getCorrelationId(): string | undefined {
    return this.storage.getStore()?.correlationId;
  }

  getCurrentExecutionContext(): ExecutionTenancyContext | undefined {
    return this.storage.getStore()?.tenancy ?? undefined;
  }

  getCurrentTenantContext(): TenantContext | undefined {
    const tenancy = this.storage.getStore()?.tenancy;
    if (!tenancy || tenancy.scope !== 'tenant') {
      return undefined;
    }
    return {
      tenantId: tenancy.tenantId,
      correlationId: tenancy.correlationId,
    };
  }

  requireTenantContext(): TenantScopedContext {
    const tenancy = this.storage.getStore()?.tenancy;
    if (!tenancy || tenancy.scope !== 'tenant') {
      throw new MissingTenantContextError();
    }
    return tenancy;
  }

  requireGlobalAdminContext(): GlobalAdminContext {
    const tenancy = this.storage.getStore()?.tenancy;
    if (!tenancy || tenancy.scope !== 'global_admin') {
      throw new UnauthorizedGlobalScopeError();
    }
    return tenancy;
  }

  requireExecutionContext(): ExecutionTenancyContext {
    const tenancy = this.storage.getStore()?.tenancy;
    if (!tenancy) {
      throw new MissingTenantContextError();
    }
    return tenancy;
  }

  /**
   * Defesa em profundidade na camada de aplicação:
   * valida se o contexto ativo tem permissão para operar sobre `targetTenantId`.
   */
  assertTenantAccess(targetTenantId: TenantId): void {
    const normalizedTarget = assertValidTenantId(targetTenantId);
    const tenancy = this.requireExecutionContext();

    if (tenancy.scope === 'global_admin') {
      return;
    }

    if (tenancy.tenantId !== normalizedTarget) {
      throw new CrossTenantAccessViolationError();
    }
  }
}
