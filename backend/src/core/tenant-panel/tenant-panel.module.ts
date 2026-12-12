import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TenantPanelController } from './tenant-panel.controller';
import { TenantPanelService } from './tenant-panel.service';

/**
 * Painel de gestão por imóvel do administrador do imóvel (passo 3,
 * `/tenant/*`).
 *
 * Importa o `AuthModule` para o `AuthSessionService`
 * (`withTenantAdminSession`); o `DatabaseModule` é `@Global` e
 * entrega o `DatabaseAccessService`. Não há ciclo: nenhum módulo de
 * tenant importa este.
 */
@Module({
  imports: [AuthModule],
  controllers: [TenantPanelController],
  providers: [TenantPanelService],
  exports: [TenantPanelService],
})
export class TenantPanelModule {}
