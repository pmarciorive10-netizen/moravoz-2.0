# PostgreSQL — Fundação Multiempresa (MoraVoz 2.0)

Banco de dados relacional oficial da plataforma (**PostgreSQL 16**).

## Princípios Estruturais

1. **Isolamento por `tenant_id`:** todas as tabelas de domínio de negócio futuras deverão possuir coluna obrigatória `tenant_id UUID NOT NULL`.
2. **Row-Level Security (RLS):** ativado como defesa em profundidade utilizando a variável de sessão `app.current_tenant_id`.
3. **Sem dados fictícios:** o script `init/00-multi-tenant-foundation.sql` cria apenas o schema estrutural e a função auxiliar de leitura de tenant da sessão, sem criar tabelas de negócio nem registros fictícios.
