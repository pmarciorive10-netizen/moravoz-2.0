#!/usr/bin/env sh
# ==============================================================================
# MoraVoz 2.0 — Ativação segura de credenciais das roles PostgreSQL (Docker Init)
# ==============================================================================
# Executado automaticamente pelo container PostgreSQL após 00-multi-tenant-foundation.sql.
# Nenhuma senha fixa existe neste script: todas as senhas vêm exclusivamente
# de variáveis de ambiente locais definidas no .env (ignorado pelo Git).
# ==============================================================================

set -eu

configure_role_login() {
  role_name="$1"
  role_password="$2"

  if [ -z "$role_password" ]; then
    echo "[MoraVoz PG Init] Variável de senha ausente para role ${role_name}; mantendo role em modo NOLOGIN."
    return 0
  fi

  psql -v ON_ERROR_STOP=1 \
    --username "$POSTGRES_USER" \
    --dbname "$POSTGRES_DB" \
    -v role_pw="$role_password" <<SQL
ALTER ROLE ${role_name} WITH LOGIN PASSWORD :'role_pw';
SQL

  echo "[MoraVoz PG Init] Role ${role_name} configurada com LOGIN (sem privilégios de superusuário/BYPASSRLS)."
}

configure_role_login "moravoz_migrator" "${MORAVOZ_MIGRATOR_PASSWORD:-}"
configure_role_login "moravoz_app" "${MORAVOZ_APP_PASSWORD:-}"
configure_role_login "moravoz_global_admin" "${MORAVOZ_GLOBAL_ADMIN_PASSWORD:-}"
