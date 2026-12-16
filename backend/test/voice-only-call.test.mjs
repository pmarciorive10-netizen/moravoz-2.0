// Atender só por voz (bug confirmado por Marcio em 16/12/2026):
// com a câmera do morador desligada, o visitante não ouvia o
// morador — só ouvia ao abrir a câmera. A voz não pode depender
// do vídeo em nenhum dos lados:
//  - guest: áudio remoto num <audio> próprio (só tracks de
//    áudio), <video> remoto mudo, cópia nova do stream a cada
//    track para o React religar os elementos;
//  - mobile: microfone reafirmado ligado após desligar a
//    câmera na captura, estado do microfone preservado ao
//    alternar a câmera, áudio negociado antes do vídeo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

test('guest: voz do morador em <audio> próprio, vídeo remoto mudo', () => {
  const page = read('apps/guest/src/app/page.tsx');
  assert.match(page, /<audio ref=\{remoteAudioRef\} autoPlay \/>/);
  assert.match(page, /new MediaStream\(audioTracks\)/);
  assert.match(page, /remoteStream\?\.getAudioTracks\(\)/);
  // Vídeo remoto mudo: a voz sai só pelo <audio>, sem duplicar.
  assert.match(
    page,
    /ref=\{remoteVideoRef\}[\s\S]{0,200}?muted\s*\/>/,
  );
  // Cópia nova por track: ontrack repete o mesmo objeto.
  assert.match(page, /new MediaStream\(remote\.getTracks\(\)\)/);
});

test('mobile: microfone independente da câmera', () => {
  const calls = read('apps/mobile/src/services/calls.ts');
  // Captura: desliga vídeo e reafirma microfone ligado.
  assert.match(
    calls,
    /setLocalCameraEnabled\(stream, false\);[\s\S]{0,600}?setLocalMicrophoneEnabled\(stream, true\);/,
  );
  // Negociação: áudio antes do vídeo.
  assert.match(
    calls,
    /\.\.\.localStream\.getAudioTracks\(\),\s*\.\.\.localStream\.getVideoTracks\(\),/,
  );
  const app = read('apps/mobile/src/app/App.tsx');
  // Alternar câmera preserva o estado do microfone.
  assert.match(app, /microphoneWasEnabled = isLocalMicrophoneEnabled\(stream\)/);
  assert.match(
    app,
    /setLocalMicrophoneEnabled\(stream, microphoneWasEnabled\)/,
  );
});

test('guest: negociação com áudio antes do vídeo', () => {
  const calls = read('apps/guest/src/lib/calls.ts');
  assert.match(
    calls,
    /\.\.\.localStream\.getAudioTracks\(\),\s*\.\.\.localStream\.getVideoTracks\(\),/,
  );
});
