import { IoAdapter } from '@nestjs/platform-socket.io';
import type { INestApplicationContext } from '@nestjs/common';
import type { Server, ServerOptions } from 'socket.io';

/**
 * Adaptador Socket.IO do backend com CORS explícito.
 *
 * O decorador `@WebSocketGateway` não consegue ler a configuração em
 * tempo de execução, por isso o CORS da sinalização é imposto aqui:
 * só as origens autorizadas em `CORS_ALLOWED_ORIGINS` podem abrir a
 * ligação WebSocket (`/calls`). Sem isto, o gateway aceitaria qualquer
 * origem. As mesmas origens do HTTP (`app.enableCors`) são usadas.
 */
export class MoravozSocketIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly allowedOrigins: readonly string[],
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    return super.createIOServer(port, {
      ...options,
      cors: {
        origin: [...this.allowedOrigins],
        credentials: true,
      },
    });
  }
}
