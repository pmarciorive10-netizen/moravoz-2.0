/**
 * Ponto de entrada do aplicativo MoraVoz (React Native).
 * Regista o componente raiz do app (src/app/App).
 */
import { AppRegistry } from 'react-native';
import { App } from './src/app/App';
import { name as appName } from './app.json';
import { installJsErrorHandler } from './src/services/crash-report';
import { registerPushBackgroundHandler } from './src/services/push-background';

// Erros JS não tratados são guardados num ficheiro interno para envio
// ao backend no arranque seguinte (ver services/crash-report.ts).
installJsErrorHandler();

// Mensagens FCM com o app fechado/em segundo plano: mostra a
// notificação de chamada recebida (ver services/push-background.ts).
// Tem de ser registado aqui, fora do React, no arranque do app.
registerPushBackgroundHandler();

AppRegistry.registerComponent(appName, () => App);
