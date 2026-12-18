// ============================================================================
// MoraVoz Facial — geração do template NO NAVEGADOR (cadastro pelo site)
// ============================================================================
// O rosto é capturado pela webcam e o embedding é calculado aqui, no
// aparelho da pessoa, com o MESMO modelo do app terminal
// (`public/models/mobilefacenet.tflite`, cópia byte a byte do asset do
// terminal — ver `public/models/README.md`):
//
//   entrada 112×112 RGB, normalizada (p-128)/128  →  vetor de saída
//   L2-normalizado. `modelVersion: 'mobilefacenet-v2-aligned'`.
//
// O recorte espelha o terminal (`FaceEngine.kt`): ALINHAMENTO pelos
// olhos (transformação de similaridade: olhos nas posições canônicas
// do ArcFace/MobileFaceNet em 112×112) + espelho horizontal, porque o
// terminal analisa a imagem espelhada da câmera frontal e o vídeo do
// navegador não vem espelhado. A v1 recortava a caixa do rosto sem
// alinhar e sem espelhar: o cadastro bom casava só 0,60–0,78 e um
// recadastro à noite casou 0,31 no terminal (18/12/2026) — o modelo
// foi treinado com rostos alinhados, então qualquer diferença de
// recorte entre cadastro e terminal derrubava a similaridade.
// Templates v1 NÃO são comparáveis com a v2: o terminal ignora
// modelVersion diferente e a pessoa recadastra.
//
// Detecção do rosto: MediaPipe tasks-vision FaceDetector
// (blaze_face_short_range), também no navegador. Os binários WASM do
// tfjs-tflite e do MediaPipe e o modelo do detector vêm de CDN com
// versão fixada (são arquivos estáticos de código/modelo — nenhum dado
// da pessoa vai para lá; a imagem nunca sai desta página). Servir os
// WASM do próprio domínio custaria ~45 MB de binários no repositório/
// deploy; se um dia isso importar, é trocar as constantes de URL abaixo
// por caminhos locais. Se o detector não carregar (sem rede, CDN fora,
// navegador antigo), o cadastro é RECUSADO com opção de tentar de
// novo: o recorte guiado pela oval desalinhava o rosto e o template
// resultante casava só ~0,2–0,3 no terminal (18/12/2026) — a pessoa
// cadastrada era recusada na entrada sem entender por quê.
//
// Nenhuma foto é enviada ou guardada: desta página só sai o template
// (vetor de números) para `POST /facial/enrollments`.
//
// Este módulo só pode ser importado no navegador (usa canvas/vídeo);
// as bibliotecas pesadas entram por import dinâmico, fora do bundle
// das outras páginas.
// ============================================================================

import type { FaceDetector } from '@mediapipe/tasks-vision';
import type { TFLiteModel } from '@tensorflow/tfjs-tflite';

export const FACIAL_MODEL_VERSION = 'mobilefacenet-v2-aligned';
export const FACIAL_CONSENT_VERSION = 'facial-v1-2026-12-17';

/** Lado da entrada do modelo (112×112), igual ao terminal. */
const INPUT_SIZE = 112;
/** Olhos nas posições canônicas (112×112), iguais ao terminal. */
const CANONICAL_EYE_LEFT = { x: 38.2946, y: 51.6963 } as const;
const CANONICAL_EYE_RIGHT = { x: 73.5318, y: 51.5014 } as const;

/**
 * Fração mínima da largura do vídeo que o rosto precisa ocupar para a
 * amostra valer — a mesma exigência do terminal (>25%). Rosto pequeno
 * na webcam gera template fraco: em 18/12/2026 um recadastro aceito
 * com captura degradada casou só 0,13–0,34 no terminal (limiar 0,60),
 * enquanto o cadastro bom da manhã casava 0,60–0,78.
 */
export const MIN_FACE_WIDTH_RATIO = 0.25;

/**
 * Similaridade mínima entre amostras do mesmo cadastro. Abaixo disto a
 * amostra é recusada (provavelmente outra pessoa na frente da câmera
 * ou recorte ruim) em vez de contaminar a média. Subiu de 0,30 para
 * 0,45 depois do recadastro degradado de 18/12/2026: amostra que mal
 * casa com a primeira não vai casar com o terminal (limiar 0,60).
 */
export const MIN_SAMPLE_COSINE = 0.55;

const MODEL_URL = '/models/mobilefacenet.tflite';
const TFLITE_WASM_PATH =
  'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-tflite@0.0.1-alpha.10/wasm/';
const MEDIAPIPE_WASM_PATH =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm';
const FACE_DETECTOR_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

/** Caixa de um rosto detectado, em pixels do quadro do vídeo. */
export interface FaceBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Olhos em pixels do quadro (keypoints 0/1 do detector), p/ alinhar. */
  readonly eyes: readonly { readonly x: number; readonly y: number }[] | null;
}

export interface FacialEngine {
  /** `null` quando o detector não carregou (recorte guiado pela oval). */
  readonly detector: FaceDetector | null;
  /** Motivo do detector indisponível, para a tela avisar com honestidade. */
  readonly detectorError: string | null;
  /**
   * Rostos no quadro atual do vídeo. `null` = sem detector (modo
   * oval); lista vazia = detector ativo e nenhum rosto encontrado.
   */
  detectFaces(video: HTMLVideoElement): FaceBox[] | null;
  /**
   * Embedding L2-normalizado do quadro atual, alinhado pelos olhos
   * (paridade com o terminal). Sem olhos detectados, lança erro: a
   * amostra é recusada em vez de gravar template desalinhado.
   */
  embed(video: HTMLVideoElement, box: FaceBox | null): Promise<Float32Array>;
}

let enginePromise: Promise<FacialEngine> | null = null;
let lastDetectTimestampMs = 0;

/**
 * Carrega modelo + detector uma vez por página (as chamadas seguintes
 * reutilizam). Falha do MODELO é erro fatal (sem ele não há template);
 * falha do DETECTOR degrada para o recorte pela oval.
 */
export function loadFacialEngine(): Promise<FacialEngine> {
  if (!enginePromise) {
    enginePromise = createEngine().catch((err: unknown) => {
      // Não guardar a falha: uma nova tentativa pode funcionar
      // (ex.: a rede voltou).
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

/**
 * Descarta o motor carregado para a próxima chamada recarregar modelo
 * e detector do zero. Usado quando o detector não carregou: sem ele o
 * cadastro é recusado (recorte pela oval gera template que o terminal
 * não reconhece), então a pessoa precisa de um caminho de retry sem
 * recarregar a página inteira.
 */
export function resetFacialEngine(): void {
  enginePromise = null;
}

async function createEngine(): Promise<FacialEngine> {
  const [tf, tflite] = await Promise.all([
    import('@tensorflow/tfjs'),
    import('@tensorflow/tfjs-tflite'),
  ]);
  // Backend CPU: o tfjs aqui só monta o tensor de entrada/saída — quem
  // roda o modelo é o interpretador TFLite (WASM). CPU evita depender
  // de WebGL, que falta/falha em parte dos navegadores de portaria.
  await tf.setBackend('cpu');
  await tf.ready();
  tflite.setWasmPath(TFLITE_WASM_PATH);
  // O binário .tflite não viaja no snapshot-push (só UTF-8); em
  // produção/teste o modelo vem do .b64.txt ao lado, decodificado
  // no navegador. Localmente o .tflite direto também funciona.
  let model: TFLiteModel;
  try {
    const res = await fetch(MODEL_URL);
    if (!res.ok) throw new Error(`modelo ${res.status}`);
    model = await tflite.loadTFLiteModel(await res.arrayBuffer());
  } catch {
    const parts = await Promise.all(
      [0, 1, 2, 3].map(async (i) => {
        const res = await fetch(`${MODEL_URL}.b64.part0${i}`);
        if (!res.ok) throw new Error('Não consegui baixar o modelo facial.');
        return res.text();
      }),
    );
    const b64 = parts.join('').replace(/\s+/g, '');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    model = await tflite.loadTFLiteModel(bytes.buffer);
  }

  let detector: FaceDetector | null = null;
  let detectorError: string | null = null;
  // O detector é obrigatório para cadastrar (sem ele o recorte sai
  // desalinhado e o terminal recusa a pessoa). Falha de rede/CDN é
  // transitória com frequência: tenta 3 vezes antes de desistir.
  for (let attempt = 0; attempt < 3 && !detector; attempt += 1) {
    try {
      detector = await createFaceDetector();
    } catch (err) {
      detectorError =
        err instanceof Error ? err.message : 'Detector de rosto indisponível.';
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
  }

  return {
    detector,
    detectorError,
    detectFaces(video) {
      if (!detector) return null;
      // detectForVideo exige timestamps estritamente crescentes.
      const now = Math.max(Date.now(), lastDetectTimestampMs + 1);
      lastDetectTimestampMs = now;
      const result = detector.detectForVideo(video, now);
      const boxes: FaceBox[] = [];
      for (const detection of result.detections) {
        const box = detection.boundingBox;
        if (box && box.width > 0 && box.height > 0) {
          // Keypoints do blaze_face: 0 = olho direito, 1 = olho
          // esquerdo (normalizados). Sem os dois, sem alinhamento.
          const kp = detection.keypoints;
          const eyes =
            kp.length >= 2 && kp[0] && kp[1]
              ? [
                  { x: kp[0].x * video.videoWidth, y: kp[0].y * video.videoHeight },
                  { x: kp[1].x * video.videoWidth, y: kp[1].y * video.videoHeight },
                ]
              : null;
          boxes.push({
            x: box.originX,
            y: box.originY,
            width: box.width,
            height: box.height,
            eyes,
          });
        }
      }
      return boxes;
    },
    async embed(video, box) {
      const pixels = cropToInputPixels(video, box);
      const input = tf.tensor4d(pixels, [1, INPUT_SIZE, INPUT_SIZE, 3]);
      try {
        // O tfjs-tflite tipa a entrada com o Tensor do tfjs-core e o
        // tensor4d devolve o Tensor do tfjs — em runtime é o mesmo
        // objeto; o cast só reconcilia os dois tipos.
        const output = model.predict(
          input as unknown as Parameters<TFLiteModel['predict']>[0],
        );
        const tensor = Array.isArray(output)
          ? output[0]
          : output instanceof tf.Tensor
            ? output
            : Object.values(output)[0];
        if (!tensor) {
          throw new Error('O modelo facial não devolveu o vetor do rosto.');
        }
        const data = await tensor.data();
        if (tensor !== input) tensor.dispose();
        return normalizeL2(Float32Array.from(data));
      } finally {
        input.dispose();
      }
    },
  };
}

async function createFaceDetector(): Promise<FaceDetector> {
  const vision = await import('@mediapipe/tasks-vision');
  const fileset = await vision.FilesetResolver.forVisionTasks(
    MEDIAPIPE_WASM_PATH,
  );
  return vision.FaceDetector.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: FACE_DETECTOR_MODEL_URL,
      delegate: 'CPU',
    },
    runningMode: 'VIDEO',
    minDetectionConfidence: 0.5,
  });
}

/**
 * Alinha o rosto pelos olhos para 112×112 e devolve os pixels
 * normalizados (p-128)/128 em RGB — o mesmo pré-processamento do
 * terminal. O canvas é descartado logo a seguir; nada é guardado.
 */
function cropToInputPixels(
  video: HTMLVideoElement,
  box: FaceBox | null,
): Float32Array {
  const frameWidth = video.videoWidth;
  const frameHeight = video.videoHeight;
  if (frameWidth === 0 || frameHeight === 0) {
    throw new Error('A câmera ainda não entregou imagem. Tente de novo.');
  }
  const eyes = box?.eyes;
  if (!eyes || eyes.length < 2 || !eyes[0] || !eyes[1]) {
    throw new Error(
      'Não consegui localizar os olhos para alinhar o rosto. Fique de frente, com boa luz, e capture de novo.',
    );
  }
  // Ordena os olhos por x (o terminal faz o mesmo no bitmap espelhado).
  const [eyeA, eyeB] = eyes[0].x <= eyes[1].x ? [eyes[0], eyes[1]] : [eyes[1], eyes[0]];
  const dx = eyeB.x - eyeA.x;
  const dy = eyeB.y - eyeA.y;
  const eyeDist = Math.hypot(dx, dy);
  if (eyeDist < 8) {
    throw new Error(
      'Aproxime-se da câmera: os olhos ficaram pequenos demais para alinhar o rosto.',
    );
  }
  const canonicalDist = CANONICAL_EYE_RIGHT.x - CANONICAL_EYE_LEFT.x;
  const scale = canonicalDist / eyeDist;
  const angle = Math.atan2(dy, dx);
  const srcMidX = (eyeA.x + eyeB.x) / 2;
  const srcMidY = (eyeA.y + eyeB.y) / 2;
  const dstMidX = (CANONICAL_EYE_LEFT.x + CANONICAL_EYE_RIGHT.x) / 2;
  const dstMidY = (CANONICAL_EYE_LEFT.y + CANONICAL_EYE_RIGHT.y) / 2;

  const canvas = document.createElement('canvas');
  canvas.width = INPUT_SIZE;
  canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Este navegador não conseguiu processar a imagem da câmera.');
  }
  // Espelho horizontal por fora: o terminal analisa a imagem
  // espelhada da câmera frontal; o vídeo do navegador, não. Sem
  // igualar a orientação, o template nasce "invertido" p/ o terminal.
  ctx.translate(INPUT_SIZE, 0);
  ctx.scale(-1, 1);
  ctx.translate(dstMidX, dstMidY);
  ctx.rotate(-angle);
  ctx.scale(scale, scale);
  ctx.translate(-srcMidX, -srcMidY);
  ctx.drawImage(video, 0, 0);
  const rgba = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE).data;
  const pixels = new Float32Array(INPUT_SIZE * INPUT_SIZE * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    pixels[j] = ((rgba[i] ?? 0) - 128) / 128;
    pixels[j + 1] = ((rgba[i + 1] ?? 0) - 128) / 128;
    pixels[j + 2] = ((rgba[i + 2] ?? 0) - 128) / 128;
  }
  return pixels;
}

/** Vetor unitário (mesma normalização do `FaceMath` do terminal). */
export function normalizeL2(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (norm === 0 || !Number.isFinite(norm)) {
    throw new Error('Não foi possível gerar o vetor do rosto desta amostra.');
  }
  const out = new Float32Array(vector.length);
  for (let i = 0; i < vector.length; i += 1) {
    out[i] = (vector[i] ?? 0) / norm;
  }
  return out;
}

/** Similaridade cosseno entre dois vetores já normalizados. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}

/**
 * Template final do cadastro: média das amostras, normalizada de novo.
 * É este vetor (e só ele) que vai para `POST /facial/enrollments`.
 */
export function averageTemplate(samples: readonly Float32Array[]): number[] {
  if (samples.length === 0) {
    throw new Error('Nenhuma amostra capturada.');
  }
  const size = samples[0]?.length ?? 0;
  const mean = new Float32Array(size);
  for (const sample of samples) {
    if (sample.length !== size) {
      throw new Error('Amostras com tamanhos diferentes — refaça a captura.');
    }
    for (let i = 0; i < size; i += 1) {
      mean[i] = (mean[i] ?? 0) + (sample[i] ?? 0) / samples.length;
    }
  }
  return Array.from(normalizeL2(mean));
}
