# @moravoz/mobile

Aplicativo móvel dos moradores da plataforma **MoraVoz 2.0**, estruturado em **React Native** com suporte ao monorepositório `pnpm` via Metro bundler.

## Organização de Diretórios

```text
apps/mobile/src/
├── app/          # Ponto de entrada e providers futuros
├── components/   # Componentes reutilizáveis com identidade visual MoraVoz
├── features/     # Módulos funcionais dos moradores (etapas futuras)
├── navigation/   # Estrutura de navegação nativa (etapas futuras)
└── services/     # Comunicação com a API backend (etapas futuras)
```

> **Etapa 1:** Apenas estrutura base e configurações. Nenhuma tela, protótipo, autenticação ou integração nativa (Firebase, câmeras, WebRTC) foi adicionada nesta etapa.

## Telas (primeira versão de teste)

- **Login** (`src/features/auth/LoginScreen.tsx`): email + senha contra
  `POST /auth/login`; quando o utilizador tem vários condomínios, o
  backend responde 409 e a tela deixa escolher o condomínio. O token JWT
  fica guardado no aparelho (AsyncStorage).
- **Principal** (`src/features/home/HomeScreen.tsx`): sessão validada,
  visitas pendentes, estado da ligação de chamadas e botão "Abrir portão".
- **Chamada a tocar** (`src/features/calls/IncomingCallScreen.tsx`):
  nome do visitante e unidade, com Atender/Recusar.
- **Chamada ao vivo** (`src/features/calls/CallScreen.tsx`): vídeo do
  visitante e do morador (WebRTC direto, P2P, com STUN público) e botão
  "Abrir portão" ligado à chamada.
- **App** (`src/app/App.tsx`): navegação por estado e ligação ao gateway
  de sinalização (`/calls`, Socket.IO) com o JWT; a chamada só toca com
  o app aberto (primeiro plano) — não há notificação push nesta versão.

## Projetos nativos

Os projetos `android/` e `ios/` foram gerados a partir do template
React Native 0.78.2 (pacote `com.moravoz`, app `MoraVozMobile`), com
permissões de câmara e microfone já declaradas (AndroidManifest e
Info.plist). O plugin do Gradle do React Native é dependência de
desenvolvimento (`@react-native/gradle-plugin`) para que o pnpm o ligue
onde o `settings.gradle` o espera.

## APK de teste

O workflow `.github/workflows/android.yml` gera o APK Debug instalável
em cada push para a main que toque no app (artefacto
`moravoz-debug-apk`). Localmente não há Android SDK neste ambiente;
para compilar aqui é preciso o Android Studio ou o SDK de linha de
comando. Ver `docs/architecture/live-call.md` para o teste real da
chamada com dois aparelhos.
