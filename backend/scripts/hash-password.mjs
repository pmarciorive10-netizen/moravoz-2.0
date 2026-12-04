// ============================================================================
// MoraVoz 2.0 — Gerar um hash de senha (scrypt) para `moravoz_core.users`
// ============================================================================
// Uso (depois de `pnpm build` no backend):
//   printf 'senha-do-utilizador' | node scripts/hash-password.mjs
//
// A senha é lida do stdin (nunca como argumento — ficaria no histórico
// do shell) e o script imprime SÓ o hash, no formato
//   scrypt$v=1$N=16384$r=8$p=1$<salt>$<hash>
// que é o formato aceite por `verifyPassword`
// (backend/src/core/auth/password-hash.ts). Nunca imprime a senha.
// ============================================================================
import { readFileSync } from 'node:fs';
import { hashPassword } from '../dist/core/auth/password-hash.js';

async function main() {
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (!password) {
    console.error('ERRO: senha vazia no stdin.');
    process.exitCode = 2;
    return;
  }
  console.log(await hashPassword(password));
}

await main();
