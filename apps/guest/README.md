# @moravoz/guest

Aplicação web dedicada ao acesso temporário de hóspedes na plataforma **MoraVoz 2.0**, estruturada em **Next.js (App Router)**.

## Organização de Diretórios

```text
apps/guest/src/
├── app/          # Rotas e layouts App Router (etapas futuras)
├── components/   # Componentes leves voltados à experiência do hóspede
├── features/     # Fluxos futuros de acesso convidado
├── lib/          # Clientes HTTP e utilitários internos
└── styles/       # Estilos globais e identidade visual oficial MoraVoz
```

> **Etapa 2:** Página do visitante implementada — confirmação de convite
> (`/?convite=<token>` ou código digitado à mão), formulário com o nome do
> visitante e registo do pedido de visita. A chamada de voz/vídeo e a
> abertura do portão são o próximo passo e não são simuladas.
