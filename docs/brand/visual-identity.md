# Identidade Visual Oficial — MoraVoz 2.0

## Assinatura Institucional

- **Nome da plataforma:** MoraVoz 2.0
- **Slogan oficial:** *Sua casa sempre ao seu alcance.*

## Paleta Oficial

| Token | Hexadecimal | Uso Previsto |
| :--- | :--- | :--- |
| Azul-marinho profundo (`navy.950`) | `#061329` | Fundos escuros de alto contraste |
| Azul-marinho oficial (`navy.900`) | `#0A1E3F` | Cor institucional primária |
| Azul oceano (`ocean.600`) | `#0F4C81` | Transição intermediária do degradê e destaques |
| Verde-água (`aqua.500`) | `#14B8A6` | Ponto final do degradê e acentos de ação |
| Neutro claro (`neutral.50`) | `#F8FAFC` | Superfícies claras |

## Degradê Institucional (Azul / Verde-Água)

```css
linear-gradient(135deg, #0A1E3F 0%, #0F4C81 52%, #14B8A6 100%)
```

## Referência em Código

Todos os tokens oficiais estão centralizados em `packages/brand/src/index.ts` (`@moravoz/brand`) para consumo consistente entre `apps/web`, `apps/mobile` e `apps/guest` nas próximas etapas.
