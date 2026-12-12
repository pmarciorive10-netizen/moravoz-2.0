import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InvitationsModule } from '../invitations/invitations.module';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { TechnicianService } from './technician.service';

/**
 * Painel do proprietário (`/admin/*`).
 *
 * Importa o `AuthModule` para o `AuthSessionService`
 * (`withOwnerValidatedSession`); o `DatabaseModule` é `@Global` e
 * entrega o `DatabaseAccessService` com os dois pools (comum e
 * dedicado `moravoz_global_admin`). Não há ciclo: nenhum módulo de
 * tenant importa este.
 */
@Module({
  imports: [AuthModule, InvitationsModule],
  controllers: [AdminController],
  providers: [AdminService, TechnicianService],
  exports: [AdminService],
})
export class AdminModule {}
