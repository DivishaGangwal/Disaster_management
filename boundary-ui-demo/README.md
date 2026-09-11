# DSM boundary coverage lab

Standalone React + MapLibre UI demo, isolated from the production apps and packages. No main-project imports, edits, API calls, authentication, or backend connection.

```sh
cd boundary-ui-demo
npm install
npm run dev
```

Open http://127.0.0.1:5180. `npm run build` produces dist; `npm test` checks geographic filtering.

Click the map or drag the blue pin. Increase the radius. District/state mode selects every whole polygon intersecting the geodesic radius circle; adjacent selected outlines can retain internal administrative edges. Exact-circle mode filters by circle alone. The same geometry filters map markers and report list. Presets exercise coastal, northeastern, northern, southern, and multi-state views. Disaster-type filtering and selectable report details are included. Two synthetic reports share each district's representative point, so markers can overlap. Nothing is live.

The visual language, font, MapLibre renderer, OSM basemap, navigation controls, and operational panel pattern follow the existing authority dashboard. The demo map is independently implemented because the production OperationsMap is tied to deployment bounds and gateway/contracts; it is not a direct import of that component.

## Boundary provenance and limits

Source: https://github.com/geohacker/india (district/india_district.geojson and state/india_state.geojson), retrieved 2026-09-10. Historical dataset: 594 district features, 35 state/UT features. These are NOT current official boundaries. Simplified at 0.005 degrees for responsive UI testing; original source properties retained. Source repository provides provenance/licensing context; review upstream terms before redistribution or production use. Administrative and coastline shapes are illustrative, not authoritative. City/municipal boundaries are not included. The slider does not automatically switch administrative level: explicit modes make the test behavior inspectable.

Boundary data is bundled locally. The OSM basemap needs internet; selection and filtering remain available without map tiles. No geocoding or production services are used.

## Multiple coverage areas

Use **+ Add point**, then click the map or choose a city preset. Select an area row or its numbered pin to edit its name, radius, and boundary mode independently. Drag a numbered pin to move that centre. Each area has an enable checkbox and a remove button (one area is retained). Disabled areas keep a dimmed pin for editing but contribute no coverage or reports. The feed defaults to the union of all enabled areas; overlapping reports appear once. Use **Selected area only** to inspect one enabled area. Settings are held in memory and reset on refresh.
