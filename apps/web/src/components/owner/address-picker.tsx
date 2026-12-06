'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Campo de endereço com opção de Google Maps.
 *
 * Sem `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` configurada, isto é apenas o
 * campo de texto de sempre — nenhuma chamada ao Google é feita e nada
 * muda no formulário. Com a chave, aparece o botão "Escolher no mapa":
 * a API do Google Maps carrega só nesse momento (lazy) e mostra uma
 * caixa de pesquisa (Places Autocomplete) + um mapa com um marcador
 * arrastável. Escolher um lugar ou arrastar o marcador (ou clicar no
 * mapa) preenche o endereço e o GPS do formulário.
 *
 * A chave é pública por desenho (`NEXT_PUBLIC_…`, embutida no build)
 * e nunca é escrita em código — vem da variável de ambiente do
 * serviço web. Sem faturação ativa e sem as APIs "Maps JavaScript
 * API" e "Places API" ligadas no Google Cloud, o mapa não carrega e
 * o campo continua a funcionar como texto.
 */

const MAPS_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ?? '';
const DEFAULT_CENTER = { lat: -5.7945, lng: -35.211 }; // Natal/RN
const DEFAULT_ZOOM = 13;
const PLACE_ZOOM = 15;

/** Tipos mínimos da superfície da API do Google Maps que usamos. */
interface LatLngLiteral {
  lat: number;
  lng: number;
}
interface MapsLocation {
  lat(): number;
  lng(): number;
}
interface MapsPlace {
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
      results: { formatted_address?: string }[] | null,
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

interface AddressPickerProps {
  address: string;
  latitude: string;
  longitude: string;
  disabled?: boolean;
  onAddressChange(address: string): void;
  onLatitudeChange(latitude: string): void;
  onLongitudeChange(longitude: string): void;
}

export default function AddressPicker({
  address,
  latitude,
  longitude,
  disabled,
  onAddressChange,
  onLatitudeChange,
  onLongitudeChange,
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
  const coordsRef = useRef({ latitude, longitude });
  coordsRef.current = { latitude, longitude };

  const parseCoords = useCallback((): LatLngLiteral | null => {
    const lat = Number(coordsRef.current.latitude);
    const lng = Number(coordsRef.current.longitude);
    if (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180
    ) {
      return { lat, lng };
    }
    return null;
  }, []);

  const setCoords = useCallback(
    (position: LatLngLiteral) => {
      onLatitudeChange(String(position.lat));
      onLongitudeChange(String(position.lng));
    },
    [onLatitudeChange, onLongitudeChange],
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

    const center = parseCoords() ?? DEFAULT_CENTER;
    const map = new maps.Map(mapElement, {
      center,
      zoom: parseCoords() ? PLACE_ZOOM : DEFAULT_ZOOM,
    });
    mapInstanceRef.current = map;
    const marker = new maps.Marker({
      map,
      position: center,
      draggable: true,
    });
    markerRef.current = marker;
    geocoderRef.current = new maps.Geocoder();
    const autocomplete = new maps.places.Autocomplete(searchElement, {
      fields: ['formatted_address', 'geometry', 'name'],
      componentRestrictions: { country: 'br' },
    });
    autocompleteRef.current = autocomplete;

    const reverseGeocode = (position: LatLngLiteral) => {
      geocoderRef.current?.geocode(
        { location: position },
        (results, geocodeStatus) => {
          if (
            geocodeStatus === 'OK' &&
            results &&
            results[0]?.formatted_address
          ) {
            onAddressChange(results[0].formatted_address);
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
      onAddressChange(place.formatted_address ?? place.name ?? '');
      setCoords(position);
    });

    marker.addListener('dragend', () => {
      const position = marker.getPosition();
      if (!position) return;
      const latLng = { lat: position.lat(), lng: position.lng() };
      setCoords(latLng);
      reverseGeocode(latLng);
    });

    map.addListener('click', (event) => {
      if (!event.latLng) return;
      const position = { lat: event.latLng.lat(), lng: event.latLng.lng() };
      marker.setPosition(position);
      setCoords(position);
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
  }, [mapOpen, status, parseCoords, onAddressChange, setCoords]);

  return (
    <>
      <div className="owner-field full">
        <label htmlFor="novo-endereco">Endereço</label>
        <input
          id="novo-endereco"
          type="text"
          placeholder="Rua, número, bairro, cidade, UF"
          value={address}
          onChange={(event) => onAddressChange(event.target.value)}
          disabled={disabled}
        />
        {!mapsConfigured ? (
          <p className="owner-hint">
            Para escolher o endereço no mapa, falta configurar a chave do
            Google Maps no serviço web (NEXT_PUBLIC_GOOGLE_MAPS_API_KEY).
          </p>
        ) : null}
      </div>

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
                    — o endereço e o GPS preenchem-se sozinhos.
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
