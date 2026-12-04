/**
 * Ponto de entrada do aplicativo MoraVoz (React Native).
 * Regista o componente raiz do app (src/app/App).
 */
import { AppRegistry } from 'react-native';
import { App } from './src/app/App';
import { name as appName } from './app.json';
import { installJsErrorHandler } from './src/services/crash-report';

// Erros JS não tratados são guardados num ficheiro interno para envio
// ao backend no arranque seguinte (ver services/crash-report.ts).
installJsErrorHandler();

AppRegistry.registerComponent(appName, () => App);
