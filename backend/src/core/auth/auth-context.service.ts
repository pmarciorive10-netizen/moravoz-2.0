import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import { InvalidAuthTokenError } from './auth.errors';
import type { AnyVerifiedAuthSession } from './auth.types';

/**
 * Contexto de autenticação da requisição (AsyncLocalStorage), análogo ao
 * `TenantContextService`.
 *
 * A sessão só é estabelecida DEPOIS da validação no banco
 * (`withAuthenticatedTenantTransaction`): a sessão guardada aqui já passou
 * por verificação local de assinatura + `auth.jwt_session_init()` +
 * comparação de `auth.session()` + vínculo ativo em
 * `organization_memberships`. Estabelecer uma sessão diferente (outro
 * usuário/tenant) sobre uma já ativa é bloqueado, tal como a troca
 * silenciosa de tenant.
 */
@Injectable()
export class AuthContextService {
  private readonly storage = new AsyncLocalStorage<AnyVerifiedAuthSession | null>();

  runWithVerifiedAuthSession<T>(
    session: AnyVerifiedAuthSession,
    callback: () => T,
  ): T {
    const active = this.storage.getStore();
    if (active) {
      if (
        active.userId !== session.userId ||
        active.tenantId !== session.tenantId ||
        active.role !== session.role
      ) {
        throw new InvalidAuthTokenError(
          'Troca de sessão autenticada dentro da mesma requisição bloqueada.',
        );
      }
      return callback();
    }
    return this.storage.run(Object.freeze({ ...session }), callback);
  }

  getCurrentAuthSession(): AnyVerifiedAuthSession | undefined {
    return this.storage.getStore() ?? undefined;
  }

  requireAuthSession(): AnyVerifiedAuthSession {
    const session = this.storage.getStore();
    if (!session) {
      throw new InvalidAuthTokenError('Sessão autenticada verificada ausente.');
    }
    return session;
  }
}
