// ============================================================================
// MoraVoz Facial — geração do template NO NAVEGADOR (cadastro pelo site)
// ============================================================================
// O rosto é capturado pela webcam e o embedding é calculado aqui, no
// aparelho da pessoa, com o MESMO modelo do app terminal
// (`public/models/mobilefacenet.tflite`, cópia byte a byte do asset do
// terminal — ver `public/models/README.md`):
//
//   entrada 112×112 RGB, normalizada (p-128)/128  →  vetor de saída
//   L2-normalizado. `modelVersion: 'mobilefacenet-v1'`.
//
// O recorte espelha o terminal (`FaceEngine.kt`): caixa do rosto com
// 20% de margem de cada lado, redimensionada (esticada) para 112×112,
// sem alinhamento por landmarks — nem cá, nem lá. É essa paridade que
// faz o template cadastrado pelo site casar com o reconhecimento no
// terminal; mudar um lado sem o outro degrada a similaridade.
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

export const FACIAL_MODEL_VERSION = 'mobilefacenet-v1';
export const FACIAL_CONSENT_VERSION = 'facial-v1-2026-12-17';

/** Lado da entrada do modelo (112×112), igual ao terminal. */
const INPUT_SIZE = 112;
/** Margem em volta da caixa do rosto, igual ao terminal (20%). */
const FACE_PAD_RATIO = 0.2;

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
export const MIN_SAMPLE_COSINE = 0.45;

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
   * Embedding L2-normalizado do quadro atual. Com `box`, recorta a
   * caixa +20% (paridade com o terminal); sem caixa (modo oval),
   * recorta o quadrado central guiado pela oval da tela.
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
          boxes.push({
            x: box.originX,
            y: box.originY,
            width: box.width,
            height: box.height,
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
 * Recorta o rosto do quadro e devolve os pixels 112×112×3 já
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

  let sx: number;
  let sy: number;
  let sw: number;
  let sh: number;
  if (box) {
    const padX = box.width * FACE_PAD_RATIO;
    const padY = box.height * FACE_PAD_RATIO;
    sx = Math.max(0, box.x - padX);
    sy = Math.max(0, box.y - padY);
    sw = Math.min(frameWidth, box.x + box.width + padX) - sx;
    sh = Math.min(frameHeight, box.y + box.height + padY) - sy;
  } else {
    // Modo oval: quadrado central do tamanho da oval desenhada na tela
    // (ver `.facial-oval` em globals.css: 62% do menor lado do vídeo).
    const side = Math.min(frameWidth, frameHeight) * 0.62;
    sx = (frameWidth - side) / 2;
    sy = (frameHeight - side) / 2;
    sw = side;
    sh = side;
  }

  const canvas = document.createElement('canvas');
  canvas.width = INPUT_SIZE;
  canvas.height = INPUT_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('Este navegador não conseguiu processar a imagem da câmera.');
  }
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, INPUT_SIZE, INPUT_SIZE);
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
