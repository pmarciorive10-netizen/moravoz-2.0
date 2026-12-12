'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Endereço estruturado do imóvel: rua, número, bairro, cidade e
 * estado (UF) — o padrão de endereço brasileiro. Sem latitude nem
 * longitude: o formulário não pede GPS e nada é guardado.
 *
 * O endereço continua a ser gravado no backend como uma só string
 * (`address`, até 500 caracteres), composta a partir das partes —
 * por isso não foi preciso mexer na API nem nas migrações. A
 * composição é "Rua, Número - Bairro, Cidade - UF", omitindo as
 * partes vazias; `parseAddress` faz o caminho inverso (melhor
 * esforço) para preencher o formulário de edição.
 *
 * Sem `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` configurada, isto são só os
 * cinco campos de texto — nenhuma chamada ao Google é feita. Com a
 * chave, aparece o botão "Escolher no mapa": a API do Google Maps
 * carrega só nesse momento (lazy) e mostra uma caixa de pesquisa
 * (Places Autocomplete) + um mapa com um marcador arrastável.
 * Escolher um lugar ou arrastar o marcador (ou clicar no mapa)
 * preenche as partes do endereço a partir dos componentes do lugar.
 *
 * A chave é pública por desenho (`NEXT_PUBLIC_…`, embutida no build)
 * e nunca é escrita em código — vem da variável de ambiente do
 * serviço web. Sem faturação ativa e sem as APIs "Maps JavaScript
 * API" e "Places API" ligadas no Google Cloud, o mapa não carrega e
 * os campos continuam a funcionar à mão.
 */

const MAPS_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ?? '';
const DEFAULT_CENTER = { lat: -5.7945, lng: -35.211 }; // Natal/RN
const DEFAULT_ZOOM = 13;
const PLACE_ZOOM = 15;

export interface AddressParts {
  street: string;
  number: string;
  neighborhood: string;
  city: string;
  state: string;
}

export const EMPTY_ADDRESS_PARTS: AddressParts = {
  street: '',
  number: '',
  neighborhood: '',
  city: '',
  state: '',
};

export const BRAZILIAN_STATES: readonly { uf: string; name: string }[] = [
  { uf: 'AC', name: 'Acre' },
  { uf: 'AL', name: 'Alagoas' },
  { uf: 'AP', name: 'Amapá' },
  { uf: 'AM', name: 'Amazonas' },
  { uf: 'BA', name: 'Bahia' },
  { uf: 'CE', name: 'Ceará' },
  { uf: 'DF', name: 'Distrito Federal' },
  { uf: 'ES', name: 'Espírito Santo' },
  { uf: 'GO', name: 'Goiás' },
  { uf: 'MA', name: 'Maranhão' },
  { uf: 'MT', name: 'Mato Grosso' },
  { uf: 'MS', name: 'Mato Grosso do Sul' },
  { uf: 'MG', name: 'Minas Gerais' },
  { uf: 'PA', name: 'Pará' },
  { uf: 'PB', name: 'Paraíba' },
  { uf: 'PR', name: 'Paraná' },
  { uf: 'PE', name: 'Pernambuco' },
  { uf: 'PI', name: 'Piauí' },
  { uf: 'RJ', name: 'Rio de Janeiro' },
  { uf: 'RN', name: 'Rio Grande do Norte' },
  { uf: 'RS', name: 'Rio Grande do Sul' },
  { uf: 'RO', name: 'Rondônia' },
  { uf: 'RR', name: 'Roraima' },
  { uf: 'SC', name: 'Santa Catarina' },
  { uf: 'SP', name: 'São Paulo' },
  { uf: 'SE', name: 'Sergipe' },
  { uf: 'TO', name: 'Tocantins' },
];

/** "Rua X, 123 - Centro, Cidade - RN", omitindo as partes vazias. */
export function composeAddress(parts: AddressParts): string {
  const street = parts.street.trim();
  const number = parts.number.trim();
  const neighborhood = parts.neighborhood.trim();
  const city = parts.city.trim();
  const state = parts.state.trim().toUpperCase();
  let out = street;
  if (number) out += out ? `, ${number}` : number;
  if (neighborhood) out += out ? ` - ${neighborhood}` : neighborhood;
  if (city) out += out ? `, ${city}` : city;
  if (state) out += out ? ` - ${state}` : state;
  return out;
}

/**
 * Melhor esforço para separar um endereço composto ("Rua X, 123 -
 * Centro, Cidade - RN") nas cinco partes. Endereços antigos em
 * texto livre que não sigam o formato caem inteiros na rua — o
 * utilizador corrige os campos.
 */
export function parseAddress(address: string): AddressParts {
  const parts: AddressParts = { ...EMPTY_ADDRESS_PARTS };
  let rest = address.trim();
  if (!rest) return parts;
  const stateMatch = rest.match(/\s+-\s+([A-Za-z]{2})\s*$/);
  if (stateMatch?.[1]) {
    parts.state = stateMatch[1].toUpperCase();
    rest = rest.slice(0, stateMatch.index).trim();
  }
  const dashSegments = rest
    .split(/\s+-\s+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '');
  const head = dashSegments[0] ?? '';
  const tail = dashSegments[1] ?? '';
  const headFields = head
    .split(/\s*,\s*/)
    .map((field) => field.trim())
    .filter((field) => field !== '');
  const tailFields = tail
    .split(/\s*,\s*/)
    .map((field) => field.trim())
    .filter((field) => field !== '');
  parts.street = headFields[0] ?? '';
  if (tailFields.length > 0) {
    // "Rua, Número - Bairro, Cidade": o 2.º campo da cabeça é o número.
    parts.number = headFields[1] ?? '';
    parts.neighborhood = tailFields[0] ?? '';
    parts.city = tailFields[1] ?? '';
  } else if (headFields.length >= 3) {
    // "Rua, Número, Cidade" (sem bairro): o 2.º é o número, o 3.º a cidade.
    parts.number = headFields[1] ?? '';
    parts.city = headFields[2] ?? '';
  } else if (headFields.length === 2) {
    // "Rua, Cidade" ou "Rua, Número": um número parece número (ou "s/n").
    const second = headFields[1] ?? '';
    if (/^[0-9]+[A-Za-z]?$/.test(second) || /^s\/n$/i.test(second)) {
      parts.number = second;
    } else {
      parts.city = second;
    }
  }
  return parts;
}

/** Tipos mínimos da superfície da API do Google Maps que usamos. */
interface LatLngLiteral {
  lat: number;
  lng: number;
}
interface MapsLocation {
  lat(): number;
  lng(): number;
}
interface AddressComponent {
  long_name: string;
  short_name: string;
  types: string[];
}
interface MapsPlace {
  address_components?: AddressComponent[];
  formatted_address?: string;
  name?: string;
  geometry?: { location?: MapsLocation };
}
interface MapsAutocomplete {
  addListener(event: 'place_changed', callback: () => void): void;
  getPlace(): MapsPlace;
}
interface MapsAutocompleteCtor {
  new (
    input: HTMLInputElement,
    opts: {
      fields: string[];
      componentRestrictions?: { country: string };
    },
  ): MapsAutocomplete;
}
interface MapsMarker {
  setPosition(position: LatLngLiteral): void;
  getPosition(): MapsLocation | null | undefined;
  addListener(event: 'dragend', callback: () => void): void;
}
interface MapsMarkerCtor {
  new (opts: {
    map: MapsMap;
    position: LatLngLiteral;
    draggable: boolean;
  }): MapsMarker;
}
interface MapsMap {
  setCenter(position: LatLngLiteral): void;
  setZoom(zoom: number): void;
  addListener(
    event: 'click',
    callback: (event: { latLng?: MapsLocation }) => void,
  ): void;
}
interface MapsMapCtor {
  new (
    element: HTMLElement,
    opts: { center: LatLngLiteral; zoom: number },
  ): MapsMap;
}
interface MapsGeocoder {
  geocode(
    request: { location: LatLngLiteral },
    callback: (
      results:
        | { address_components?: AddressComponent[] }[]
        | null,
      status: string,
    ) => void,
  ): void;
}
interface MapsGeocoderCtor {
  new (): MapsGeocoder;
}
interface MapsApi {
  Map: MapsMapCtor;
  Marker: MapsMarkerCtor;
  Geocoder: MapsGeocoderCtor;
  places: { Autocomplete: MapsAutocompleteCtor };
  event: { clearInstanceListeners(instance: object): void };
}

declare global {
  interface Window {
    google?: { maps: MapsApi };
  }
}

let mapsLoadPromise: Promise<MapsApi | null> | null = null;

/** Carrega o script da API do Google Maps uma única vez. */
function loadGoogleMaps(): Promise<MapsApi | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.google?.maps) return Promise.resolve(window.google.maps);
  if (mapsLoadPromise) return mapsLoadPromise;
  mapsLoadPromise = new Promise<MapsApi | null>((resolve) => {
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(
      MAPS_API_KEY,
    )}&libraries=places&v=weekly`;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve(window.google?.maps ?? null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
  return mapsLoadPromise;
}

/** Extrai as cinco partes dos componentes de um lugar do Google. */
function partsFromComponents(
  components: readonly AddressComponent[] | undefined,
): AddressParts | null {
  if (!components) return null;
  const find = (type: string) =>
    components.find((component) => component.types.includes(type));
  const street = find('route')?.long_name ?? '';
  const number = find('street_number')?.long_name ?? '';
  const neighborhood =
    find('sublocality_level_1')?.long_name ??
    find('sublocality')?.long_name ??
    '';
  const city =
    find('locality')?.long_name ??
    find('administrative_area_level_2')?.long_name ??
    '';
  const state = find('administrative_area_level_1')?.short_name ?? '';
  if (!street && !city) return null;
  return {
    street,
    number,
    neighborhood,
    city,
    state: state.toUpperCase(),
  };
}

interface AddressPickerProps {
  parts: AddressParts;
  onPartsChange(parts: AddressParts): void;
  disabled?: boolean;
  /** Prefixo dos ids dos campos (ex.: "novo" ou "edit"). */
  idPrefix: string;
  /**
   * Mostrar o aviso de chave do Google Maps em falta (painel do
   * dono). No painel de gestão do imóvel o aviso é ruído para o
   * administrador — a chave é configuração do serviço web.
   */
  showMapsHint?: boolean;
}

export default function AddressPicker({
  parts,
  onPartsChange,
  disabled,
  idPrefix,
  showMapsHint = true,
}: AddressPickerProps) {
  const mapsConfigured = MAPS_API_KEY.trim() !== '';
  const [mapOpen, setMapOpen] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    'idle',
  );
  const searchRef = useRef<HTMLInputElement | null>(null);
  const mapRef = useRef<HTMLDivElement | null>(null);
  const mapsRef = useRef<MapsApi | null>(null);
  const mapInstanceRef = useRef<MapsMap | null>(null);
  const markerRef = useRef<MapsMarker | null>(null);
  const autocompleteRef = useRef<MapsAutocomplete | null>(null);
  const geocoderRef = useRef<MapsGeocoder | null>(null);

  const setPart = useCallback(
    (key: keyof AddressParts, value: string) => {
      onPartsChange({ ...parts, [key]: value });
    },
    [parts, onPartsChange],
  );

  const applyParts = useCallback(
    (next: AddressParts | null) => {
      if (next) onPartsChange(next);
    },
    [onPartsChange],
  );

  async function openMap() {
    setMapOpen(true);
    if (status === 'ready' || status === 'loading') return;
    setStatus('loading');
    const maps = await loadGoogleMaps();
    if (!maps) {
      setStatus('error');
      return;
    }
    mapsRef.current = maps;
    setStatus('ready');
  }

  useEffect(() => {
    if (!mapOpen || status !== 'ready' || !mapsRef.current) return;
    const maps = mapsRef.current;
    const mapElement = mapRef.current;
    const searchElement = searchRef.current;
    if (!mapElement || !searchElement) return;

    const map = new maps.Map(mapElement, {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
    });
    mapInstanceRef.current = map;
    const marker = new maps.Marker({
      map,
      position: DEFAULT_CENTER,
      draggable: true,
    });
    markerRef.current = marker;
    geocoderRef.current = new maps.Geocoder();
    const autocomplete = new maps.places.Autocomplete(searchElement, {
      fields: ['address_components', 'formatted_address', 'geometry', 'name'],
      componentRestrictions: { country: 'br' },
    });
    autocompleteRef.current = autocomplete;

    const reverseGeocode = (position: LatLngLiteral) => {
      geocoderRef.current?.geocode(
        { location: position },
        (results, geocodeStatus) => {
          if (geocodeStatus === 'OK' && results?.[0]) {
            applyParts(partsFromComponents(results[0].address_components));
          }
        },
      );
    };

    autocomplete.addListener('place_changed', () => {
      const place = autocomplete.getPlace();
      const location = place.geometry?.location;
      if (!location) return;
      const position = { lat: location.lat(), lng: location.lng() };
      marker.setPosition(position);
      map.setCenter(position);
      map.setZoom(PLACE_ZOOM);
      applyParts(partsFromComponents(place.address_components));
    });

    marker.addListener('dragend', () => {
      const position = marker.getPosition();
      if (!position) return;
      reverseGeocode({ lat: position.lat(), lng: position.lng() });
    });

    map.addListener('click', (event) => {
      if (!event.latLng) return;
      const position = { lat: event.latLng.lat(), lng: event.latLng.lng() };
      marker.setPosition(position);
      reverseGeocode(position);
    });

    return () => {
      if (autocompleteRef.current) {
        maps.event.clearInstanceListeners(autocompleteRef.current);
      }
      if (markerRef.current) {
        maps.event.clearInstanceListeners(markerRef.current);
      }
      if (mapInstanceRef.current) {
        maps.event.clearInstanceListeners(mapInstanceRef.current);
      }
      autocompleteRef.current = null;
      markerRef.current = null;
      mapInstanceRef.current = null;
    };
  }, [mapOpen, status, applyParts]);

  return (
    <>
      <div className="owner-field full">
        <label htmlFor={`${idPrefix}-rua`}>Rua</label>
        <input
          id={`${idPrefix}-rua`}
          type="text"
          placeholder="Ex.: Rua Pedra da Baleia"
          value={parts.street}
          onChange={(event) => setPart('street', event.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="owner-field">
        <label htmlFor={`${idPrefix}-numero`}>Número</label>
        <input
          id={`${idPrefix}-numero`}
          type="text"
          inputMode="numeric"
          placeholder="Ex.: 123"
          value={parts.number}
          onChange={(event) => setPart('number', event.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="owner-field">
        <label htmlFor={`${idPrefix}-bairro`}>Bairro</label>
        <input
          id={`${idPrefix}-bairro`}
          type="text"
          placeholder="Ex.: Centro"
          value={parts.neighborhood}
          onChange={(event) => setPart('neighborhood', event.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="owner-field">
        <label htmlFor={`${idPrefix}-cidade`}>Cidade</label>
        <input
          id={`${idPrefix}-cidade`}
          type="text"
          placeholder="Ex.: São Miguel do Gostoso"
          value={parts.city}
          onChange={(event) => setPart('city', event.target.value)}
          disabled={disabled}
        />
      </div>
      <div className="owner-field">
        <label htmlFor={`${idPrefix}-estado`}>Estado</label>
        <select
          id={`${idPrefix}-estado`}
          value={parts.state}
          onChange={(event) => setPart('state', event.target.value)}
          disabled={disabled}
        >
          <option value="">Selecionar UF</option>
          {BRAZILIAN_STATES.map((entry) => (
            <option key={entry.uf} value={entry.uf}>
              {entry.uf} — {entry.name}
            </option>
          ))}
        </select>
      </div>

      {!mapsConfigured && showMapsHint ? (
        <div className="owner-field full">
          <p className="owner-hint">
            Para escolher o endereço no mapa, falta configurar a chave do
            Google Maps no serviço web (NEXT_PUBLIC_GOOGLE_MAPS_API_KEY).
          </p>
        </div>
      ) : null}

      {mapsConfigured ? (
        <div className="owner-field full">
          {!mapOpen ? (
            <div>
              <button
                type="button"
                className="owner-btn owner-btn-ghost"
                onClick={() => void openMap()}
                disabled={disabled}
              >
                Escolher no mapa
              </button>
            </div>
          ) : (
            <div className="owner-map-wrap">
              <input
                ref={searchRef}
                type="text"
                placeholder="Pesquisar endereço no mapa…"
                disabled={disabled || status === 'loading'}
                aria-label="Pesquisar endereço no mapa"
              />
              {status === 'loading' ? (
                <p className="owner-hint">A carregar o mapa…</p>
              ) : null}
              {status === 'error' ? (
                <p className="owner-hint">
                  Não foi possível carregar o mapa — verifique a chave do
                  Google Maps e as APIs ativadas. O endereço pode continuar
                  a ser escrito à mão.
                </p>
              ) : null}
              {status === 'ready' ? (
                <>
                  <div
                    ref={mapRef}
                    className="owner-map"
                    aria-label="Mapa para escolher o endereço"
                  />
                  <p className="owner-hint">
                    Pesquise um lugar, arraste o marcador ou clique no mapa
                    — o endereço preenche-se sozinho.
                  </p>
                </>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </>
  );
}
