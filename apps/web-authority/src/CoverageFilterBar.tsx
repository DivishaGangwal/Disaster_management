import { useEffect, useRef } from 'react';
import { DEPLOYMENT, HazardType, type HazardTypeValue } from '@dsm/contracts';
import type { CoverageArea, CoverageMode } from './coverage.js';

/**
 * Global coverage-radius filter, ported from boundary-ui-demo. Lives in the
 * persistent app chrome (rendered once in App.tsx, directly under the
 * topbar) rather than as its own tab: it narrows what Coordinate and Publish
 * show, the same way regardless of which section is active. Area state
 * *and* the selected/editing area id are both owned by App.tsx (the latter
 * lifted out of this component so OperationsMap's coverage pins can share
 * and highlight the same selection) — this component only edits and reports.
 */

const AREA_COLORS = ['#2767c8', '#a04491', '#16846a', '#bd671c', '#6752b8', '#347c91'];
const CITY_PRESETS: Record<string, readonly [number, number]> = {
  Mumbai: [DEPLOYMENT.map.centerLon, DEPLOYMENT.map.centerLat],
  Guwahati: [91.7362, 26.1445],
  Delhi: [77.209, 28.614],
  Chennai: [80.27, 13.083],
  'All India': [79, 23],
};
const COVERAGE_MODE_OPTIONS: readonly { value: CoverageMode; label: string }[] = [
  { value: 'districts', label: 'Follow districts' },
  { value: 'states', label: 'Follow states' },
  { value: 'circle', label: 'Exact circle' },
];
// Real hazard categories (packages/contracts HazardType), replacing the old
// mock kinds list (Flood/Landslide/Cyclone/Earthquake/Fire) the standalone
// demo used.
const HAZARD_TYPE_LABELS: Record<HazardTypeValue, string> = {
  [HazardType.FIRE]: 'Fire',
  [HazardType.FLOOD]: 'Flood',
  [HazardType.COLLAPSE]: 'Collapse',
  [HazardType.LANDSLIDE]: 'Landslide',
  [HazardType.CHEMICAL]: 'Chemical',
  [HazardType.GAS_LEAK]: 'Gas leak',
  [HazardType.ELECTRICAL]: 'Electrical',
  [HazardType.CROWD]: 'Crowd',
  [HazardType.OTHER]: 'Other',
};
function presetZoom(name: string): number { return name === 'All India' ? 3.8 : 6.3; }
function presetRadiusKm(name: string): number { return name === 'All India' ? 1800 : 100; }

export { AREA_COLORS };

export interface CoverageStats {
  readonly count: number;
  readonly districts: number;
  readonly enabledAreas: number;
  readonly critical: number;
  readonly scope: 'all' | 'selected';
}

interface Props {
  areas: readonly CoverageArea[];
  boundaryError: string;
  selectedAreaId: number | null;
  onSelectArea: (id: number | null) => void;
  onAdd: (center: readonly [number, number], name?: string, radiusKm?: number) => number;
  onUpdate: (id: number, patch: Partial<CoverageArea>) => void;
  onRemove: (id: number) => void;
  /** Moves the map camera outright (a city preset click) — distinct from selection, which only eases to a pin when the selected id itself changes. */
  onFlyTo: (center: readonly [number, number], zoom: number) => void;
  scope: 'all' | 'selected';
  onScopeChange: (scope: 'all' | 'selected') => void;
  hazardTypeFilter: HazardTypeValue | 'all';
  onHazardTypeFilterChange: (value: HazardTypeValue | 'all') => void;
  stats: CoverageStats;
  adding: boolean;
  onStartAdding: () => void;
  onCancelAdding: () => void;
}

export function CoverageFilterBar({ areas, boundaryError, selectedAreaId, onSelectArea, onAdd, onUpdate, onRemove, onFlyTo, scope, onScopeChange, hazardTypeFilter, onHazardTypeFilterChange, stats, adding, onStartAdding, onCancelAdding }: Props) {
  const editing = areas.find((area) => area.id === selectedAreaId);
  const enabledCount = areas.filter((area) => area.enabled).length;
  const editorRef = useRef<HTMLDivElement>(null);
  // The bar sits at the very top of the page; scroll the editor into view
  // when it opens so selecting an area is never silently invisible below
  // whatever the operator had already scrolled past.
  useEffect(() => { if (selectedAreaId !== null) editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [selectedAreaId]);

  const completeAddAtPreset = (center: readonly [number, number], name: string) => {
    const radiusKm = presetRadiusKm(name);
    const id = onAdd(center, name, radiusKm);
    onSelectArea(id);
    onFlyTo(center, presetZoom(name));
    onCancelAdding();
  };

  return <div className="coverage-bar">
    <div className="coverage-bar-row">
      <div className="coverage-bar-summary">
        <strong>Coverage filter</strong>
        <span>{areas.length === 0 ? 'Off · showing everything' : `${enabledCount} of ${areas.length} area${areas.length === 1 ? '' : 's'} active`}</span>
      </div>
      <div className="coverage-chips">
        {areas.map((area) => <button key={area.id} aria-pressed={selectedAreaId === area.id} className={selectedAreaId === area.id ? 'coverage-chip editing' : 'coverage-chip'} style={{ opacity: area.enabled ? 1 : 0.5 }} onClick={() => onSelectArea(selectedAreaId === area.id ? null : area.id)}>
          <i style={{ background: area.color }} />{area.name}<small>{area.radiusKm.toLocaleString()} km</small>
        </button>)}
        <button aria-pressed={adding} className={adding ? 'chip editing' : 'chip'} onClick={() => (adding ? onCancelAdding() : onStartAdding())}>{adding ? 'Cancel adding' : '+ Add area'}</button>
      </div>
    </div>
    {adding && <div className="coverage-add-hint-row">
      <p role="status" className="coverage-add-hint">Click the map, or choose a city preset below, to place the new area.</p>
      <div className="coverage-presets">{Object.entries(CITY_PRESETS).map(([name, center]) => <button key={name} className="chip" onClick={() => completeAddAtPreset(center, name)}>{name}</button>)}</div>
    </div>}
    {boundaryError && <p className="coverage-bar-error" role="alert">{boundaryError}. Reload to retry — the filter cannot evaluate areas without boundary data.</p>}
    {areas.length > 0 && <div className="coverage-bar-filters">
      <div className="coverage-bar-stats">
        <small>{stats.scope === 'selected' ? 'IN SELECTED AREA' : 'IN ALL ENABLED AREAS'}</small>
        <strong>{stats.count} <span>items</span></strong>
        <span className="coverage-bar-stats-line">{stats.districts} district{stats.districts === 1 ? '' : 's'} · {stats.enabledAreas} enabled area{stats.enabledAreas === 1 ? '' : 's'} · {stats.critical} critical</span>
      </div>
      <label className="filter">Message coverage<select value={scope} onChange={(event) => onScopeChange(event.target.value as 'all' | 'selected')}>
        <option value="all">All enabled areas (combined)</option>
        <option value="selected">Selected area only</option>
      </select></label>
      <label className="filter">Disaster type<select value={hazardTypeFilter === 'all' ? 'all' : String(hazardTypeFilter)} onChange={(event) => onHazardTypeFilterChange(event.target.value === 'all' ? 'all' : (Number(event.target.value) as HazardTypeValue))}>
        <option value="all">All events</option>
        {Object.entries(HAZARD_TYPE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>}
    {editing && <div ref={editorRef}><CoverageAreaEditor area={editing} onUpdate={onUpdate} onRemove={(id) => { onRemove(id); onSelectArea(null); }} onClose={() => onSelectArea(null)} onPreset={(center, name, radiusKm) => { onUpdate(editing.id, { center, name, radiusKm }); onFlyTo(center, presetZoom(name)); }} /></div>}
    {areas.length > 0 && <p className="coverage-bar-disclaimer">Historical/simplified district and state boundaries — not an authoritative register. <a href="https://github.com/geohacker/india" target="_blank" rel="noreferrer">Boundary source</a></p>}
  </div>;
}

function CoverageAreaEditor({ area, onUpdate, onRemove, onClose, onPreset }: {
  area: CoverageArea;
  onUpdate: (id: number, patch: Partial<CoverageArea>) => void;
  onRemove: (id: number) => void;
  onClose: () => void;
  onPreset: (center: readonly [number, number], name: string, radiusKm: number) => void;
}) {
  return <div className="coverage-editor" role="group" aria-label={`Editing ${area.name}`}>
    <div className="coverage-editor-row">
      <label className="coverage-editor-name">Area name<input value={area.name} maxLength={40} onChange={(event) => onUpdate(area.id, { name: event.target.value })} /></label>
      <label className="coverage-editor-toggle"><input type="checkbox" checked={area.enabled} onChange={(event) => onUpdate(area.id, { enabled: event.target.checked })} />Enabled</label>
      <button className="button ghost" onClick={onClose}>Done</button>
      <button className="coverage-editor-remove" onClick={() => onRemove(area.id)}>Remove area</button>
    </div>
    <div className="coverage-editor-row">
      <div className="control-title"><label htmlFor="coverage-bar-radius">Radius</label><strong>{area.radiusKm.toLocaleString()} <small>km</small></strong></div>
      <input id="coverage-bar-radius" type="range" min={5} max={2000} step={5} value={area.radiusKm} onChange={(event) => onUpdate(area.id, { radiusKm: Number(event.target.value) })} />
    </div>
    <div className="coverage-editor-row">
      <div className="modes" aria-label="Coverage mode">{COVERAGE_MODE_OPTIONS.map((option) => <button key={option.value} aria-pressed={area.mode === option.value} onClick={() => onUpdate(area.id, { mode: option.value })}>{option.label}</button>)}</div>
      {/* Only "All India" needs a country-wide radius; every other preset uses the same 100 km default the editor already starts a new area with, matching the original boundary-ui-demo prototype's preset(name) behaviour. */}
      <div className="coverage-presets">{Object.entries(CITY_PRESETS).map(([name, center]) => <button key={name} className="chip" onClick={() => onPreset(center, name, presetRadiusKm(name))}>{name}</button>)}</div>
    </div>
    <div className="coverage-editor-row">
      <label>Latitude<input type="number" step="0.0001" min={-90} max={90} value={area.center[1].toFixed(4)} onChange={(event) => { const lat = Number(event.target.value); if (Number.isFinite(lat)) onUpdate(area.id, { center: [area.center[0], lat] }); }} /></label>
      <label>Longitude<input type="number" step="0.0001" min={-180} max={180} value={area.center[0].toFixed(4)} onChange={(event) => { const lon = Number(event.target.value); if (Number.isFinite(lon)) onUpdate(area.id, { center: [lon, area.center[1]] }); }} /></label>
      <p className="mode-help">{area.mode === 'circle' ? 'Only items inside the distance circle are included.' : `Whole ${area.mode} touched by the circle are included. Drag this area's numbered pin on the Coordinate or Publish map to reposition it.`}</p>
    </div>
  </div>;
}
