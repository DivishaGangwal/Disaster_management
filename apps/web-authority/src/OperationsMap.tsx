import { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { Map as MapLibreMap } from 'maplibre-gl';
// Without this, MapLibre can't resolve its tile-processing worker under
// Vite: GeoJSON sources (coverage fill/ring below) silently render zero
// pixels — data, paint and layer order all check out, the worker just
// never runs — while raster tiles and DOM markers are unaffected, since
// neither needs it. Same fix boundary-ui-demo/src/main.jsx already applied.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
maplibregl.setWorkerUrl(workerUrl);
import { DEPLOYMENT, TIME } from '@dsm/contracts';
import { e7ToFloat } from './coordinates';
import type { CoverageAreaWithGeometry } from './coverage.js';
import type { GatewayAudit, Incident, RegionalRecord } from './types';
import { isOperationallyUsable } from './operational-status';
import { reconcileKeyed } from './keyed-reconciler';

type Filter = 'incidents' | 'centres' | 'routes' | 'hazards' | 'gateways';

interface Props {
  incidents: Incident[];
  records: RegionalRecord[];
  gateways?: GatewayAudit;
  selected: string;
  onSelect: (id: string) => void;
  onQuickState?: (id: string, state: string) => void;
  /** Broadcast point being composed, in degrees. Shown as a draggable pin. */
  pick?: { lat: number; lon: number } | null;
  /** Supplying this turns the map into a location picker. */
  onPick?: (lat: number, lon: number) => void;
  /** Compact chrome for the campaign composer panel. */
  compact?: boolean;
  /** Coverage-filter areas actually in scope (enabled, and narrowed further to just the selected one under "selected area" scope) — drawn as fill/ring. Global state owned by App.tsx. */
  coverageAreas?: readonly CoverageAreaWithGeometry[];
  /** Every coverage area regardless of enabled/scope, for pins: a disabled area's pin stays visible but dimmed rather than disappearing, matching boundary-ui-demo. Defaults to `coverageAreas` when omitted. */
  allCoverageAreas?: readonly CoverageAreaWithGeometry[];
  onMoveCoverageArea?: (id: number, center: readonly [number, number]) => void;
  /** Which coverage area's editor is open in CoverageFilterBar, also owned by App.tsx — highlighted here so the bar and the map agree on one selection. */
  selectedCoverageAreaId?: number | null;
  onSelectCoverageArea?: (id: number) => void;
  /** Click-to-place mode for a new coverage area (App.tsx-owned "adding" flag): the next map click reports its coordinates here instead of the ordinary onPick flow. */
  placingCoverageArea?: boolean;
  onPlaceCoverageArea?: (lat: number, lon: number) => void;
  /** A one-shot camera move (e.g. a city preset click), distinct from the automatic "fly to selection" effect below — carries its own token so repeat requests to the same center/zoom still fire. */
  flyToRequest?: { center: readonly [number, number]; zoom: number; token: number } | null;
}

type OperationFeature = GeoJSON.Feature<GeoJSON.Point, GeoJSON.GeoJsonProperties>;

interface OperationMarker {
  readonly marker: maplibregl.Marker;
  readonly element: HTMLButtonElement;
  readonly glyph: HTMLSpanElement;
  readonly label: HTMLElement;
  properties: Record<string, string>;
  coordinates: [number, number];
}

export function OperationsMap({ incidents, records, gateways, selected, onSelect, onQuickState, pick, onPick, compact, coverageAreas, allCoverageAreas, onMoveCoverageArea, selectedCoverageAreaId, onSelectCoverageArea, placingCoverageArea, onPlaceCoverageArea, flyToRequest }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap>();
  const pickMarker = useRef<maplibregl.Marker>();
  const operationMarkers = useRef<Map<string, OperationMarker>>(new Map());
  const coveragePins = useRef<Map<string, maplibregl.Marker>>(new Map());
  const initialSelection = useRef(selected);
  const initialCoverageSelection = useRef(selectedCoverageAreaId);
  const lastFlyToken = useRef(0);
  const callbacks = useRef({ onSelect, onQuickState, onPick, onMoveCoverageArea, onSelectCoverageArea, placingCoverageArea, onPlaceCoverageArea, selectedCoverageAreaId });
  const [ready, setReady] = useState(false);
  const [created, setCreated] = useState(false);
  const [filters, setFilters] = useState<Set<Filter>>(() => new Set(['incidents', 'centres', 'routes', 'hazards', 'gateways']));
  const [mapReadout, setMapReadout] = useState<{ zoom: number; lat: number; lon: number }>({ zoom: 10.2, lat: DEPLOYMENT.map.centerLat, lon: DEPLOYMENT.map.centerLon });
  callbacks.current = { onSelect, onQuickState, onPick, onMoveCoverageArea, onSelectCoverageArea, placingCoverageArea, onPlaceCoverageArea, selectedCoverageAreaId };

  const data = useMemo(() => featureCollection(incidents, records, gateways, filters), [incidents, records, gateways, filters]);

  useEffect(() => {
    if (!container.current || map.current) return;
    const instance = new maplibregl.Map({
      container: container.current,
      style: {
        version: 8,
        glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        sources: {
          osm: {
            type: 'raster',
            tiles: [
              'https://a.tile.openstreetmap.org/{z}/{x}/{y}.png',
              'https://b.tile.openstreetmap.org/{z}/{x}/{y}.png',
              'https://c.tile.openstreetmap.org/{z}/{x}/{y}.png',
            ],
            tileSize: 256,
            maxzoom: 19,
            attribution: '© OpenStreetMap contributors',
          },
        },
        layers: [
          { id: 'basemap-background', type: 'background', paint: { 'background-color': '#e7edf0' } },
          { id: 'osm-basemap', type: 'raster', source: 'osm', paint: { 'raster-saturation': -0.2, 'raster-contrast': 0.04, 'raster-opacity': 0.95 } },
        ],
      },
      center: [DEPLOYMENT.map.centerLon, DEPLOYMENT.map.centerLat],
      zoom: 10.2,
      // 3, not 7: matches boundary-ui-demo's minZoom exactly, so the "All
      // India" coverage preset (zoom 3.8) can actually be reached instead of
      // being clamped back in — a tighter limit here silently overrode that
      // preset's own zoom value.
      minZoom: 3,
      maxZoom: 17,
      attributionControl: false,
      // Zoom anchors on the map's current center rather than the cursor/touch
      // point, so markers move predictably instead of sliding toward the pointer.
      scrollZoom: { around: 'center' },
      touchZoomRotate: { around: 'center' },
    });
    map.current = instance;
    setCreated(true);
    // Picking is registered outside the load handler: an operator can still
    // place a point when the basemap tiles are slow or unreachable.
    instance.on('click', (event) => {
      if (callbacks.current.placingCoverageArea) { callbacks.current.onPlaceCoverageArea?.(event.lngLat.lat, event.lngLat.lng); return; }
      // Ported from boundary-ui-demo's onPick: with an area selected (its
      // editor open) and not adding a new one, a plain map click moves that
      // area's center there — same effect as dragging its numbered pin.
      if (callbacks.current.selectedCoverageAreaId != null && callbacks.current.onMoveCoverageArea) {
        callbacks.current.onMoveCoverageArea(callbacks.current.selectedCoverageAreaId, [event.lngLat.lng, event.lngLat.lat]);
        return;
      }
      if (!callbacks.current.onPick) return;
      callbacks.current.onPick(event.lngLat.lat, event.lngLat.lng);
    });
    instance.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    instance.addControl(new maplibregl.FullscreenControl(), 'top-right');
    instance.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
    instance.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
    instance.on('load', () => {
      instance.on('mousemove', (event) => setMapReadout((current) => ({ ...current, lat: event.lngLat.lat, lon: event.lngLat.lng })));
      instance.on('zoomend', () => setMapReadout((current) => ({ ...current, zoom: instance.getZoom() })));
      // Coverage-filter areas (App.tsx-owned global state): drawn under the
      // operational markers, empty until a caller supplies coverageAreas.
      instance.addSource('coverage-fill', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      instance.addSource('coverage-ring', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      instance.addLayer({ id: 'coverage-fill-layer', type: 'fill', source: 'coverage-fill', paint: { 'fill-color': ['get', 'areaColor'], 'fill-opacity': 0.14 } });
      instance.addLayer({ id: 'coverage-fill-outline', type: 'line', source: 'coverage-fill', paint: { 'line-color': ['get', 'areaColor'], 'line-width': 1.5 } });
      instance.addLayer({ id: 'coverage-ring-line', type: 'line', source: 'coverage-ring', paint: { 'line-color': ['get', 'areaColor'], 'line-dasharray': [3, 3], 'line-width': 2 } });
      setReady(true);
    });
    return () => { operationMarkers.current.forEach((entry) => entry.marker.remove()); operationMarkers.current.clear(); coveragePins.current.forEach((marker) => marker.remove()); coveragePins.current.clear(); instance.remove(); map.current = undefined; setCreated(false); };
  }, []);

  useEffect(() => {
    if (!ready || !map.current) return;
    const features = data.features.filter((feature): feature is OperationFeature => feature.geometry.type === 'Point' && Boolean(feature.properties));
    const update = (entry: OperationMarker, feature: OperationFeature) => {
      const properties = feature.properties as Record<string, string>;
      const coordinates = feature.geometry.coordinates as [number, number];
      entry.properties = properties;
      entry.coordinates = coordinates;
      entry.element.className = 'maplibregl-marker ops-map-marker marker-' + properties.featureType + ' status-' + properties.status;
      entry.element.classList.toggle('selected', properties.id === selected);
      entry.element.setAttribute('aria-label', properties.label + ': ' + properties.subtitle);
      entry.element.title = properties.label + ' — ' + properties.subtitle;
      entry.glyph.textContent = properties.glyph;
      entry.label.textContent = properties.label;
      entry.marker.setLngLat(coordinates);
    };
    reconcileKeyed(
      operationMarkers.current,
      features,
      (feature) => String(feature.properties?.id),
      (feature) => {
        const button = document.createElement('button');
        button.type = 'button';
        const glyph = document.createElement('span');
        const label = document.createElement('small');
        const entry: OperationMarker = {
          marker: new maplibregl.Marker({ element: button, anchor: 'center' }),
          element: button,
          glyph,
          label,
          properties: {},
          coordinates: [0, 0],
        };
        button.append(glyph, label);
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          callbacks.current.onSelect(entry.properties.id);
          showPopup(map.current!, entry.coordinates, entry.properties, callbacks.current.onQuickState);
        });
        update(entry, feature);
        entry.marker.addTo(map.current!);
        return entry;
      },
      update,
      (entry) => entry.marker.remove(),
    );
  }, [data, ready]);

  useEffect(() => {
    if (!ready || !map.current) return;
    const colored = (feature: GeoJSON.Feature, area: CoverageAreaWithGeometry): GeoJSON.Feature => ({ ...feature, properties: { ...feature.properties, areaColor: area.color } });
    const areas = coverageAreas ?? [];
    (map.current.getSource('coverage-fill') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: areas.flatMap((area) => area.coverage.collection.features.map((feature) => colored(feature, area))) });
    (map.current.getSource('coverage-ring') as maplibregl.GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: areas.map((area) => colored(area.coverage.ring, area)) });
  }, [ready, coverageAreas]);

  const pinAreas = allCoverageAreas ?? coverageAreas ?? [];
  useEffect(() => {
    if (!map.current) return;
    const applyPinStyle = (button: HTMLButtonElement, area: CoverageAreaWithGeometry) => {
      button.style.background = area.color;
      // A disabled area is still shown on the map, just faded, rather than
      // vanishing — matches boundary-ui-demo's el.style.opacity treatment.
      button.style.opacity = area.enabled ? '1' : '.4';
      button.classList.toggle('selected', area.id === selectedCoverageAreaId);
    };
    reconcileKeyed(
      coveragePins.current,
      pinAreas,
      (area) => String(area.id),
      (area) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'coverage-pin';
        button.textContent = String(area.id);
        button.setAttribute('aria-label', `Coverage area ${area.name}`);
        // Matches the ordinary marker click pattern a few lines up: stop the
        // click reaching the map's own background handler, then report the
        // selection up so CoverageFilterBar and this map agree on one area.
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          callbacks.current.onSelectCoverageArea?.(area.id);
        });
        const marker = new maplibregl.Marker({ element: button, draggable: Boolean(callbacks.current.onMoveCoverageArea) }).setLngLat(area.center as [number, number]).addTo(map.current!);
        marker.on('dragend', () => { const position = marker.getLngLat(); callbacks.current.onMoveCoverageArea?.(area.id, [position.lng, position.lat]); });
        applyPinStyle(button, area);
        return marker;
      },
      (marker, area) => { marker.setLngLat(area.center as [number, number]); applyPinStyle(marker.getElement() as HTMLButtonElement, area); },
      (marker) => marker.remove(),
    );
  }, [pinAreas, selectedCoverageAreaId]);

  // A coverage pin's .selected class (static outline, no pulse — see
  // command-atlas.css) is already kept in sync by applyPinStyle inside the
  // reconcileKeyed effect above, which reruns on selectedCoverageAreaId.

  // Same "fly to what was just selected" pattern as the ordinary-marker
  // effect below — selecting a coverage area (chip or pin) now visibly
  // moves the map to it, not just the pin highlight above.
  useEffect(() => {
    if (!ready || !map.current) return;
    if (selectedCoverageAreaId === initialCoverageSelection.current) return;
    initialCoverageSelection.current = selectedCoverageAreaId;
    const area = pinAreas.find((item) => item.id === selectedCoverageAreaId);
    if (!area) return;
    const zoom = area.radiusKm > 1000 ? 3.8 : area.radiusKm > 300 ? 5.5 : area.radiusKm > 100 ? 6.3 : 8;
    map.current.easeTo({ center: area.center as [number, number], zoom, duration: 700 });
  }, [selectedCoverageAreaId, pinAreas, ready]);

  // A one-shot camera move requested from outside (a city preset click in
  // CoverageFilterBar), distinct from the effect above: that one only fires
  // when the *selected area id* changes, so it stays silent when a preset
  // moves the center of an area that was already selected. Ported from
  // boundary-ui-demo's preset(name), which always called map.flyTo regardless.
  useEffect(() => {
    if (!ready || !map.current || !flyToRequest) return;
    if (flyToRequest.token === lastFlyToken.current) return;
    lastFlyToken.current = flyToRequest.token;
    map.current.flyTo({ center: flyToRequest.center as [number, number], zoom: flyToRequest.zoom });
  }, [flyToRequest, ready]);

  useEffect(() => {
    operationMarkers.current.forEach((entry, id) => {
      const isSelected = id === selected;
      entry.element.classList.toggle('selected', isSelected);
      if (!isSelected) return;
      // One-shot pulse on selection change only (not on the periodic data
      // refresh, which retoggles .selected on every update() call).
      entry.element.classList.remove('pulse');
      void entry.element.offsetWidth;
      entry.element.classList.add('pulse');
    });
  }, [selected]);

  useEffect(() => {
    const instance = map.current;
    if (!created || !instance) return;
    instance.getCanvas().style.cursor = onPick || placingCoverageArea || (selectedCoverageAreaId != null && onMoveCoverageArea) ? 'crosshair' : '';
    if (!pick) { pickMarker.current?.remove(); pickMarker.current = undefined; return; }
    if (!pickMarker.current) {
      const marker = new maplibregl.Marker({ color: '#1565ff', draggable: Boolean(onPick), scale: 1.45 });
      marker.on('dragend', () => { const point = marker.getLngLat(); callbacks.current.onPick?.(point.lat, point.lng); });
      pickMarker.current = marker.setLngLat([pick.lon, pick.lat]).addTo(instance);
      return;
    }
    pickMarker.current.setLngLat([pick.lon, pick.lat]);
  }, [pick?.lat, pick?.lon, onPick, placingCoverageArea, selectedCoverageAreaId, onMoveCoverageArea, created]);

  useEffect(() => () => { pickMarker.current?.remove(); pickMarker.current = undefined; }, []);

  useEffect(() => {
    if (!ready || !map.current) return;
    if (selected === initialSelection.current) return;
    initialSelection.current = selected;
    const feature = data.features.find((item) => item.properties?.id === selected);
    if (feature?.geometry.type === 'Point') map.current.easeTo({ center: feature.geometry.coordinates as [number, number], zoom: Math.max(map.current.getZoom(), 14), duration: 700 });
  }, [selected, data, ready]);

  const movingCoverageArea = selectedCoverageAreaId != null && Boolean(onMoveCoverageArea);
  const toggle = (filter: Filter) => setFilters((current) => { const next = new Set(current); next.has(filter) ? next.delete(filter) : next.add(filter); return next; });
  const unavailable = records.filter((record) => !isOperationallyUsable(record)).length;
  const selectedLabel = records.find((record) => record.objectId === selected)?.name ?? incidents.find((incident) => incident.incidentId === selected)?.incidentId ?? gateways?.gateways.find((gateway) => gateway.gatewayToken === selected)?.nodeToken;
  return <div className={compact ? 'maplibre-shell compact' : 'maplibre-shell'}>
    <div className="map-toolbar" aria-label="Map layers">{(['incidents', 'centres', 'routes', 'hazards', ...(gateways ? ['gateways' as const] : [])] as Filter[]).map((filter) => <button key={filter} aria-pressed={filters.has(filter)} className={filters.has(filter) ? 'active' : ''} onClick={() => toggle(filter)}><i aria-hidden="true">{filters.has(filter) ? '✓' : ''}</i>{filter}</button>)}<button onClick={() => map.current?.fitBounds([[DEPLOYMENT.map.minLonE7 / 1e7, DEPLOYMENT.map.minLatE7 / 1e7], [DEPLOYMENT.map.maxLonE7 / 1e7, DEPLOYMENT.map.maxLatE7 / 1e7]], { padding: 44, maxZoom: 12 })}>Fit Mumbai</button></div>
    <div ref={container} className="maplibre-canvas" />
    {!compact && <div className="map-overview"><span><b>{data.features.length}</b> visible</span>{records.length > 0 && <><span><b>{records.length - unavailable}</b> available</span><span><b>{unavailable}</b> restricted</span></>}<span className="map-selection">{selectedLabel ?? 'No selection'}</span></div>}
    {placingCoverageArea ? <div className="map-pick-hint">Click the map to add a new coverage area</div> : movingCoverageArea ? <div className="map-pick-hint">Click the map to move this area, or drag its numbered pin</div> : onPick && <div className="map-pick-hint">{pick ? 'Drag the pin or click the map to move the broadcast point' : 'Click the map, or a marker, to set the broadcast point'}</div>}
    <div className="map-readout">Z{mapReadout.zoom.toFixed(1)} · {mapReadout.lat.toFixed(4)}, {mapReadout.lon.toFixed(4)}</div>
    {!ready && <div className="map-loading">Loading operational basemap…</div>}
  </div>;
}

function featureCollection(incidents: Incident[], records: RegionalRecord[], gateways: GatewayAudit | undefined, filters: Set<Filter>): GeoJSON.FeatureCollection<GeoJSON.Point> {
  const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
  if (filters.has('incidents')) for (const item of incidents) if (item.latE7 != null && item.lonE7 != null) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [e7ToFloat(item.lonE7), e7ToFloat(item.latE7)] }, properties: { id: item.incidentId, featureType: 'incident', glyph: `S${item.severity}`, label: categoryName(item.category), subtitle: `${item.peopleTotal ?? 0} people · ${item.observationCount} gateway observation${item.observationCount === 1 ? '' : 's'} · position ${locationAge(item)} old${item.locationAccuracyM == null ? '' : ` · ±${item.locationAccuracyM}m`}`, status: item.severity >= 3 ? 'critical' : item.severity === 2 ? 'urgent' : item.severity === 1 ? 'assistance' : 'information', state: item.state, severity: item.severity } });
  for (const item of records) {
    const group: Filter = item.kind === 'route' ? 'routes' : item.kind === 'hazard' ? 'hazards' : 'centres';
    if (!filters.has(group)) continue;
    features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [e7ToFloat(item.lonE7), e7ToFloat(item.latE7)] }, properties: { id: item.objectId, featureType: 'record', glyph: markerGlyph(item.kind), label: item.name, subtitle: `${item.district} · ${item.kind} · version ${item.version}`, status: item.state, state: item.state, kind: item.kind } });
  }
  if (gateways && filters.has('gateways')) for (const gateway of gateways.gateways) {
    const point = gatewayPoint(gateway.gatewayToken);
    if (!point) continue;
    const activity = gatewayActivity(gateways, gateway.gatewayToken);
    features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [point.lon, point.lat] }, properties: { id: gateway.gatewayToken, featureType: 'gateway', glyph: 'G', label: gateway.nodeToken.replaceAll('-', ' '), subtitle: `Registered gateway · ${activity.uploads} uploaded · ${activity.downloads} downloaded · ${activity.observations} observations`, status: activity.ageMs < GATEWAY_ACTIVE_WINDOW_MS ? 'online' : 'stale', state: activity.ageMs < GATEWAY_ACTIVE_WINDOW_MS ? 'online' : 'stale', kind: 'gateway' } });
  }
  return { type: 'FeatureCollection', features };
}

function showPopup(map: MapLibreMap, coordinates: [number, number], properties: Record<string, string>, onQuickState?: (id: string, state: string) => void) {
  const root = document.createElement('div'); root.className = 'ops-popup';
  const type = document.createElement('span'); type.textContent = properties.featureType === 'incident' ? `SEVERITY ${properties.severity}` : properties.kind?.toUpperCase();
  const title = document.createElement('strong'); title.textContent = properties.label;
  const subtitle = document.createElement('p'); subtitle.textContent = properties.subtitle;
  const state = document.createElement('b'); state.textContent = properties.state;
  root.append(type, title, subtitle, state);
  if (properties.featureType === 'record' && onQuickState) {
    const next = properties.kind === 'route' ? (properties.state === 'blocked' ? 'open' : 'blocked') : properties.kind === 'hazard' ? (properties.state === 'cleared' ? 'active' : 'cleared') : (properties.state === 'closed' ? 'open' : 'closed');
    const button = document.createElement('button'); button.textContent = next === 'open' ? 'Re-open and publish' : `${next[0]!.toUpperCase()}${next.slice(1)} and publish`; button.onclick = () => { onQuickState(properties.id, next); popup.remove(); }; root.append(button);
  }
  const popup = new maplibregl.Popup({ offset: 14, closeButton: true, maxWidth: '300px' }).setLngLat(coordinates).setDOMContent(root).addTo(map);
}

function categoryName(value: number): string { return ['Medical', 'Trapped', 'Fire', 'Flood', 'Violence', 'Structural collapse', 'Missing person', 'Other'][value] ?? 'Emergency'; }
function markerGlyph(kind: string): string { return kind === 'medical' ? '+' : kind === 'hazard' ? '!' : kind === 'route' ? 'R' : kind === 'shelter' ? 'S' : kind === 'safe-zone' ? 'A' : 'W'; }
function locationAge(item: Incident): string { const nowS = Math.floor((Date.now() - TIME.DEMO_EPOCH_MS) / 1000); const seconds = Math.max(0, nowS - (item.locationReportedAtS ?? item.updatedAtS) + (item.locationAgeS ?? 0)); return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`; }
const GATEWAY_ACTIVE_WINDOW_MS = 10 * 60_000;
function gatewayActivity(audit: GatewayAudit, token: string) { const transfers = audit.transfers.filter((item) => item.gatewayToken === token); const observations = audit.observations.filter((item) => item.gatewayToken === token); const lastAtMs = Math.max(0, ...transfers.map((item) => item.atMs), ...observations.map((item) => item.uploadedAtMs)); return { ageMs: lastAtMs ? Date.now() - lastAtMs : Number.POSITIVE_INFINITY, uploads: transfers.filter((item) => item.direction === 'upload').reduce((sum, item) => sum + item.itemCount, 0), downloads: transfers.filter((item) => item.direction === 'download').reduce((sum, item) => sum + item.itemCount, 0), observations: observations.length }; }
function gatewayPoint(token: string): { lat: number; lon: number } | undefined {
  // A gateway appears on the map only when its token has an explicitly
  // provisioned operational coordinate. Registration/heartbeat alone does
  // not justify inventing a phone location.
  const provisioned: Record<string, { lat: number; lon: number }> = {};
  return provisioned[token];
}
