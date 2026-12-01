import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { CoreModule } from './core/core.module';

/**
 * Módulo raiz do backend central da plataforma MoraVoz 2.0.
 * Novos módulos de domínio serão registrados aqui a partir das próximas etapas.
 */
@Module({
  imports: [AppConfigModule, CoreModule],
})
export class AppModule {}
