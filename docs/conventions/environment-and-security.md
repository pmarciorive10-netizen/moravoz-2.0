# Variáveis de Ambiente e Segurança — MoraVoz 2.0

## Regras Obrigatórias

1. **Zero segredos versionados:** senhas, tokens, chaves privadas, certificados TLS (`.pem`, `.key`, `.crt`) e arquivos `.env` reais nunca devem ser adicionados ao controle de versão.
2. **Arquivos modelo (`.env.example`):** cada camada mantém seu próprio `.env.example` contendo exclusivamente nomes de variáveis e valores estruturais não sensíveis.
3. **Falha explícita em infraestrutura:** o `docker-compose.yml` utiliza sintaxe `${VAR:?mensagem}` para impedir inicialização com senhas padrão embutidas.
4. **Isolamento por ambiente:** ambientes de desenvolvimento, homologação e produção devem utilizar cofres de segredos e certificados independentes.
