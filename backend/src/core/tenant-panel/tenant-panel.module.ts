import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateModule } from '../gate/gate.module';
import { TenantPanelController } from './tenant-panel.controller';
import { TenantPanelService } from './tenant-panel.service';

/**
 * Painel de gestão por imóvel do administrador do imóvel (passo 3,
 * `/tenant/*`).
 *
 * Importa o `AuthModule` para o `AuthSessionService`
 * (`withTenantAdminSession`) e o `GateModule` para o `GateService`
 * (teste de portão, item 4 — mesmo caminho de comando, origem
 * `system_test`); o `DatabaseModule` é `@Global` e
 * entrega o `DatabaseAccessService`. Não há ciclo: nenhum módulo de
 * tenant importa este.
 */
@Module({
  imports: [AuthModule, GateModule],
  controllers: [TenantPanelController],
  providers: [TenantPanelService],
  exports: [TenantPanelService],
})
export class TenantPanelModule {}
