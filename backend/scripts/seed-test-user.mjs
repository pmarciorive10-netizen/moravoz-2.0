// ============================================================================
// MoraVoz 2.0 — Seed de utilizador de TESTE (branch de testes, NUNCA produção)
// ============================================================================
// Uso (depois de `pnpm build` no backend, a partir de backend/):
//   DATABASE_URL='postgresql://<role>@ep-odd-salad-bd5saw0g.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require' \
//     node scripts/seed-test-user.mjs
//
// Variáveis opcionais:
//   SEED_TEST_EMAIL     (padrão: teste@moravoz.local)
//   SEED_TEST_NAME      (padrão: Utilizador Teste)
//   SEED_TEST_ORG_NAME  (padrão: Condomínio Teste)
//   SEED_TEST_ORG_SLUG  (padrão: condominio-teste)
//   SEED_TEST_ROLE      (padrão: syndic; um dos papéis de memberships)
//   SEED_TEST_PASSWORD  (se ausente, é gerada uma senha aleatória)
//
// O que faz (idempotente — pode correr várias vezes):
//   1. cria (ou reutiliza) a organização de teste;
//   2. cria (ou atualiza a senha de) o utilizador de teste, com hash scrypt
//      (ver backend/src/core/auth/password-hash.ts);
//   3. cria (ou reutiliza) o vínculo ativo utilizador <-> organização.
// A senha é mostrada UMA SÓ VEZ na saída e nunca é guardada em ficheiro.
//
// Pré-requisitos na branch de testes (antes de correr):
//   - fundação 00 + migrations 0001/0002/0003 aplicadas;
//   - correr como a role `moravoz_global_admin` (o INSERT em `users` e
//     em `organizations` é restrito a `global_admin` pelo RLS; o vínculo
//     é criado já sob o tenant da organização). Se correr como
//     `neondb_owner`, o script avisa e os INSERTs podem falhar com 42501.
// Guarda de segurança: recusa NODE_ENV=production e recusa qualquer
// host que não seja o da branch de testes.
// ============================================================================
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { hashPassword } from '../dist/core/auth/password-hash.js';

const { Pool } = pg;

const TEST_BRANCH_HOST = 'ep-odd-salad-bd5saw0g.c-8.us-east-2.aws.neon.tech';

const DEFAULTS = Object.freeze({
  email: 'teste@moravoz.local',
  fullName: 'Utilizador Teste',
  orgName: 'Condomínio Teste',
  orgSlug: 'condominio-teste',
  role: 'syndic',
});

/**
 * Cria (ou reutiliza) organização + utilizador + vínculo ativo de teste.
 * `pool` é um `pg.Pool` já apontado para a branch de testes. Devolve os
 * ids criados/reutilizados e a senha (gerada ou fornecida) — o chamador
 * é responsável por a mostrar uma só vez e não a guardar.
 */
export async function seedTestUser(pool, options = {}) {
  const email = (options.email ?? DEFAULTS.email).trim().toLowerCase();
  const fullName = options.fullName ?? DEFAULTS.fullName;
  const orgName = options.orgName ?? DEFAULTS.orgName;
  const orgSlug = options.orgSlug ?? DEFAULTS.orgSlug;
  const role = options.role ?? DEFAULTS.role;
  const password =
    options.password ?? randomBytes(15).toString('base64url');
  const passwordHash = await hashPassword(password);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const who = await client.query('SELECT current_user AS role');
    const currentRole = who.rows[0]?.role;
    if (currentRole !== 'moravoz_global_admin') {
      console.warn(
        `AVISO: a correr como "${currentRole}" e não como "moravoz_global_admin". ` +
          'Os INSERTs em users/organizations podem ser bloqueados pelo RLS (42501).',
      );
    }

    // Fase 1 — identidade global: exige escopo global_admin.
    await client.query(
      "SELECT set_config('app.current_access_scope', 'global_admin', true)",
    );
    const orgResult = await client.query(
      `INSERT INTO moravoz_core.organizations (name, slug, organization_type, status, timezone)
       VALUES ($1, $2, 'condominium', 'active', 'America/Sao_Paulo')
       ON CONFLICT (slug) DO NOTHING
       RETURNING id`,
      [orgName, orgSlug],
    );
    let tenantId = orgResult.rows[0]?.id ?? null;
    let orgCreated = Boolean(tenantId);
    if (!tenantId) {
      const existing = await client.query(
        'SELECT id FROM moravoz_core.organizations WHERE slug = $1',
        [orgSlug],
      );
      tenantId = existing.rows[0]?.id ?? null;
    }
    if (!tenantId) {
      throw new Error('Não foi possível criar ou localizar a organização de teste.');
    }

    const userResult = await client.query(
      `INSERT INTO moravoz_core.users (full_name, email, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             full_name = EXCLUDED.full_name
       RETURNING id`,
      [fullName, email, passwordHash],
    );
    const userId = userResult.rows[0]?.id ?? null;
    if (!userId) {
      throw new Error('Não foi possível criar ou localizar o utilizador de teste.');
    }

    // Fase 2 — vínculo: já sob o tenant da organização (RLS aplica-se).
    await client.query(
      'SELECT set_config($1, $2, true), set_config($3, $4, true)',
      [
        'app.current_access_scope',
        'tenant',
        'app.current_tenant_id',
        tenantId,
      ],
    );
    const membershipResult = await client.query(
      `INSERT INTO moravoz_core.organization_memberships
         (tenant_id, user_id, role, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [tenantId, userId, role],
    );
    const membershipCreated = membershipResult.rowCount === 1;

    // Verificação: o vínculo tem de estar visível e ativo.
    const check = await client.query(
      `SELECT m.tenant_id, m.user_id, m.role, m.status
         FROM moravoz_core.organization_memberships m
        WHERE m.tenant_id = $1 AND m.user_id = $2 AND m.role = $3`,
      [tenantId, userId, role],
    );
    if (check.rowCount !== 1 || check.rows[0]?.status !== 'active') {
      throw new Error('O vínculo de teste não ficou ativo após o INSERT.');
    }

    await client.query('COMMIT');
    return {
      userId,
      tenantId,
      orgSlug,
      role,
      email,
      password,
      orgCreated,
      membershipCreated,
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // rollback best-effort; o erro original é o que interessa
    }
    throw error;
  } finally {
    client.release();
  }
}

function buildPoolFromEnv() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Seed de teste recusado com NODE_ENV=production.');
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    if (!databaseUrl.includes(TEST_BRANCH_HOST)) {
      throw new Error(
        `DATABASE_URL não aponta para a branch de testes (${TEST_BRANCH_HOST}). Abortado.`,
      );
    }
    return new Pool({ connectionString: databaseUrl });
  }
  const host = process.env.DATABASE_HOST?.trim() ?? '';
  if (host !== TEST_BRANCH_HOST) {
    throw new Error(
      `DATABASE_HOST tem de ser a branch de testes (${TEST_BRANCH_HOST}). Abortado.`,
    );
  }
  return new Pool({
    host,
    port: Number(process.env.DATABASE_PORT ?? 5432),
    database: process.env.DATABASE_NAME?.trim() ?? 'neondb',
    user: process.env.DATABASE_USER?.trim() ?? 'moravoz_global_admin',
    password: process.env.DATABASE_PASSWORD?.trim() ?? '',
    ssl: { rejectUnauthorized: true },
  });
}

async function main() {
  let pool;
  try {
    pool = buildPoolFromEnv();
    const result = await seedTestUser(pool, {
      email: process.env.SEED_TEST_EMAIL,
      fullName: process.env.SEED_TEST_NAME,
      orgName: process.env.SEED_TEST_ORG_NAME,
      orgSlug: process.env.SEED_TEST_ORG_SLUG,
      role: process.env.SEED_TEST_ROLE,
      password: process.env.SEED_TEST_PASSWORD?.trim() || undefined,
    });
    console.log('OK: utilizador de teste pronto na branch de testes.');
    console.log(`  organização: ${result.orgSlug} (${result.tenantId}) [nova: ${result.orgCreated}]`);
    console.log(`  utilizador:  ${result.email} (${result.userId})`);
    console.log(`  vínculo:     ${result.role} [novo: ${result.membershipCreated}]`);
    console.log('  SENHA DE TESTE (mostrada uma só vez — guarde-a agora):');
    console.log(`  ${result.password}`);
    console.log('Testar o login com:');
    console.log(
      `  curl -s -X POST http://localhost:3001/auth/login -H 'Content-Type: application/json' \\`,
    );
    console.log(
      `    -d '{"email":"${result.email}","password":"<a senha acima>","tenantId":"${result.tenantId}"}'`,
    );
  } catch (error) {
    console.error(`ERRO no seed de teste: ${error.message}`);
    if (error.code === '42501') {
      console.error(
        'Sugestão: correr o seed como moravoz_global_admin (o RLS bloqueia ' +
          'INSERTs em users/organizations para outras roles).',
      );
    }
    process.exitCode = 1;
  } finally {
    if (pool) {
      await pool.end();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
