'use client';

import { useRef, useState, type ChangeEvent } from 'react';

/**
 * Campo de imagem do imóvel (logótipo / fotografia da entrada):
 * carregar do dispositivo ou colar URL.
 *
 * O dono escolhe a imagem nos ficheiros do telemóvel ou do
 * computador ("Escolher imagem", `accept="image/*"`); a imagem é
 * comprimida no navegador (lado maior máx. 1200 px, JPEG q0.82;
 * PNG mantém PNG) e reduzida por passos até a data URL ficar abaixo
 * de ~300 KB — o backend aceita até 300 000 caracteres e o banco
 * (migration 0019) até 400 000. A pré-visualização mostra a imagem
 * atual (data URL ou URL http/https) e o botão "Remover" limpa o
 * campo. Por baixo fica sempre a alternativa "ou colar URL", para
 * não perder a funcionalidade anterior.
 *
 * O valor que sai daqui é a mesma string de sempre (`logoUrl` /
 * `entrancePhotoUrl`): data URL ou URL — a API não mudou.
 */

const MAX_DATA_URL_CHARS = 300000;
const MAX_SIDE_STEPS = [1200, 900, 700, 500, 350];
const JPEG_QUALITIES = [0.82, 0.7, 0.55, 0.4];

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('image-load'));
    };
    img.src = objectUrl;
  });
}

function renderToDataUrl(
  img: HTMLImageElement,
  maxSide: number,
  mime: string,
  quality: number,
): string {
  const scale = Math.min(
    1,
    maxSide / Math.max(img.naturalWidth, img.naturalHeight),
  );
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas');
  ctx.drawImage(img, 0, 0, width, height);
  return canvas.toDataURL(mime, quality);
}

/**
 * Comprime a imagem até a data URL caber no limite; devolve a data
 * URL. Lança `too-big` quando nem o passo mais pequeno chega.
 */
async function compressImageFile(file: File): Promise<string> {
  const img = await loadImage(file);
  const keepPng = file.type === 'image/png';
  const mime = keepPng ? 'image/png' : 'image/jpeg';
  const qualities = keepPng ? [0.92] : JPEG_QUALITIES;
  for (const maxSide of MAX_SIDE_STEPS) {
    for (const quality of qualities) {
      const dataUrl = renderToDataUrl(img, maxSide, mime, quality);
      if (dataUrl.length <= MAX_DATA_URL_CHARS) return dataUrl;
    }
  }
  throw new Error('too-big');
}

export interface ImageUploadFieldProps {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
}

export default function ImageUploadField({
  id,
  label,
  hint,
  value,
  onChange,
  disabled,
}: ImageUploadFieldProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const [previewBroken, setPreviewBroken] = useState(false);

  const isDataUrl = value.startsWith('data:image/');

  async function onFileSelected(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Limpa o input para permitir escolher o mesmo ficheiro outra vez.
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('O ficheiro tem de ser uma imagem (JPEG, PNG, WebP ou GIF).');
      return;
    }
    setError(null);
    setProcessing(true);
    try {
      const dataUrl = await compressImageFile(file);
      setPreviewBroken(false);
      onChange(dataUrl);
    } catch (err: unknown) {
      if (err instanceof Error && err.message === 'too-big') {
        setError(
          'A imagem continua demasiado grande mesmo depois de comprimir — escolhe uma imagem mais pequena.',
        );
      } else {
        setError('Não foi possível ler esta imagem. Tenta outro ficheiro.');
      }
    } finally {
      setProcessing(false);
    }
  }

  function onRemove() {
    setError(null);
    setPreviewBroken(false);
    onChange('');
  }

  return (
    <div className="owner-field full">
      <label htmlFor={isDataUrl ? undefined : `${id}-url`}>
        {label}
        {hint ? <small> ({hint})</small> : null}
      </label>
      <div className="owner-image-upload">
        {value && !previewBroken ? (
          <img
            src={value}
            alt={`Pré-visualização: ${label.toLowerCase()}`}
            className="owner-image-preview"
            onError={() => setPreviewBroken(true)}
          />
        ) : null}
        <div className="owner-image-row">
          <button
            type="button"
            className="owner-btn owner-btn-ghost"
            onClick={() => inputRef.current?.click()}
            disabled={disabled || processing}
          >
            {processing
              ? 'A comprimir…'
              : value
                ? 'Trocar imagem'
                : 'Escolher imagem'}
          </button>
          {value ? (
            <button
              type="button"
              className="owner-link-btn"
              onClick={onRemove}
              disabled={disabled || processing}
            >
              Remover
            </button>
          ) : null}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/*"
          className="owner-image-input"
          onChange={(event) => void onFileSelected(event)}
          disabled={disabled}
          aria-label={`Escolher ${label.toLowerCase()} do dispositivo`}
          tabIndex={-1}
        />
        {isDataUrl ? (
          <button
            type="button"
            className="owner-link-btn owner-image-url-toggle"
            onClick={onRemove}
            disabled={disabled || processing}
          >
            ou colar URL em vez disto
          </button>
        ) : (
          <input
            id={`${id}-url`}
            type="url"
            placeholder="ou colar URL: https://…/imagem.jpg"
            value={value}
            onChange={(event) => {
              setPreviewBroken(false);
              onChange(event.target.value);
            }}
            disabled={disabled || processing}
          />
        )}
        {error ? (
          <p className="owner-image-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
