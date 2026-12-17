import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GateModule } from '../gate/gate.module';
import { FacialController } from './facial.controller';
import { FacialService } from './facial.service';

/**
 * MoraVoz Facial (`/facial/*`): cadastro facial por imóvel e
 * terminal fixo na entrada que reconhece e abre o portão.
 *
 * Importa o `AuthModule` para o guard JWT e a validação de sessão
 * de tenant, e o `GateModule` para despachar a abertura pelo mesmo
 * caminho de `POST /gate/open` (`GateService`). Não há ciclo:
 * nenhum desses módulos importa este.
 */
@Module({
  imports: [AuthModule, GateModule],
  controllers: [FacialController],
  providers: [FacialService],
  exports: [FacialService],
})
export class FacialModule {}
