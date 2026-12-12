import packageJson from '../../package.json';

/**
 * Versão do painel web, lida do `package.json` do app (única fonte:
 * subir a versão lá muda o rodapé sem tocar em código). O import de
 * JSON é suportado pelo tsconfig (`resolveJsonModule`) e pelo Next.
 */
export const WEB_VERSION: string = packageJson.version;
