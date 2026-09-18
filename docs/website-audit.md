# apps/web-authority audit

Read-only inspection of the current state of `apps/web-authority` on branch
`mumbai-national-wavepx-gateway`, including the coverage-area filter just
integrated from `boundary-ui-demo/`. No code was changed to produce this
report. All paths are repo-relative from `/Users/divishagangwal/Documents/Disaster_management`.

---

## 1. Remaining mock/synthetic/demo data sources

The search covered every `.tsx`/`.ts` file under `apps/web-authority/src` for
hardcoded arrays standing in for real content, "DEMO"/"MOCK"/"SIMULATION"/
"SANDBOX" language, `Math.random()`, and any component generating fake
coordinates, severities, names, or timestamps.

**Headline finding: there is no synthetic *report generator* left anywhere in
the reachable UI.** The hazard-feed/mock-report generator that used to live
in `boundary-ui-demo/src/main.jsx` was removed during integration and never
re-appears here. Everything the five tabs and the coverage bar render comes
from `App.tsx`'s `refresh()` poll (`api.overview/incidents/responders/
records/campaigns/packets/gateways`) or from client-only UI state (the
coverage areas themselves, which are explicitly local filter state, not
data). What follows are smaller, real gaps in that otherwise-clean picture.

### `RegionalRecord.synthetic` and `Responder.provisionedByDemo` are fetched but never shown
**File/location** → [types.ts:37](apps/web-authority/src/types.ts#L37), [types.ts:54](apps/web-authority/src/types.ts#L54). The backend marks *every* regional record `synthetic: true` (hardcoded literal type — the field can never be `false`) and every responder `provisionedByDemo: boolean`. Neither field is read anywhere in `apps/web-authority/src/*.tsx` (confirmed by search — only `types.ts` mentions them).
**What's wrong** → An operator has no way to tell, from the console itself, that every centre/hazard/route/responder they're looking at is prepared development data rather than a sourced, verified register — except for one small note in `PublishWorkspace.tsx` (`data-provenance` class, "Prepared development records · online basemap · not a sourced facility register"), which only covers the Publish tab. Coordinate, Campaign, and the top metrics bar carry no equivalent disclosure, even though the same `synthetic`/`provisionedByDemo` signal is sitting in every fetched record and responder.
**What real fix would involve** → Either surface `synthetic`/`provisionedByDemo` visibly wherever those records/responders appear (e.g. a small badge or the same provenance note extended to Coordinate's responder roster and centre list), or, if the intent is that provenance is a Publish-tab-only concern, state that deliberately somewhere rather than leaving it implicit.

### `Overview.region` and `Overview.latestAudit` are fetched but never rendered
**File/location** → [types.ts:253](apps/web-authority/src/types.ts#L253) (`region`) and [types.ts:260](apps/web-authority/src/types.ts#L260) (`latestAudit`), consumed only for `overview.counts.*` in `App.tsx`'s `Metrics()` (around line 129).
**What's wrong** → Not fake data — the opposite problem: `/api/overview` really does return a `region: {code, name, synthetic}` object and a `latestAudit: AuditRecord[]` (recent audit events), both fetched on every 3-second poll, and both silently dropped. Nothing in the UI shows the deployment's region identity from this payload, or a live audit feed.
**What real fix would involve** → Not this section's concern strictly (it's a "missing view," not "fake data"), but flagged here because it's adjacent — see §2 for the fuller treatment.

### `REGION_CENTRE` in `App.tsx` duplicates `DEPLOYMENT.map.centerLat/centerLon`
**File/location** → [App.tsx:353](apps/web-authority/src/App.tsx#L353) — `const REGION_CENTRE = { lat: 19.09, lon: 72.85 };`, used as the campaign composer's default broadcast pin.
**What's wrong** → This is a second, independently hardcoded copy of the exact same coordinate already defined as the single source of truth at `DEPLOYMENT.map.centerLat` / `DEPLOYMENT.map.centerLon` (used elsewhere in the same file, e.g. `OperationsMap.tsx`'s default map center). Not "fake" data — it's real Mumbai-center data — but it's a hand-duplicated literal instead of reading the canonical constant, so the two values can silently drift apart.
**What real fix would involve** → Replace `REGION_CENTRE` with `{ lat: DEPLOYMENT.map.centerLat, lon: DEPLOYMENT.map.centerLon }` (or drop it and reference `DEPLOYMENT.map` directly at the two call sites).

### `gatewayPoint()` deliberately never fabricates a gateway coordinate — flagged only because of what it causes
**File/location** → [OperationsMap.tsx:284-289](apps/web-authority/src/OperationsMap.tsx#L284-L289) — `function gatewayPoint(token) { ...; const provisioned: Record<string, {lat,lon}> = {}; return provisioned[token]; }`, with a comment explaining registration/heartbeat alone doesn't justify inventing a phone location.
**What's wrong** → Nothing — this is the correct, honest behavior (the mirror image of a mock-data problem, kept in this section for context). The consequence is that **no gateway ever appears on the map**, in any tab, regardless of how many gateways are registered and active, because the lookup table is permanently empty and there's no real provisioned-coordinate data source to fill it from.
**What real fix would involve** → Nothing to "fix" here re: honesty. If gateways should ever appear on the map, that requires a real backend field for a gateway's operational placement (none exists today — `GatewayAudit['gateways'][number]` has no lat/lon in `types.ts`), not a client-side change.

### Vendored `Math.random()` in the WavePX transfer-session code
**File/location** → [vendor/wavepx/transfer-session.ts:51](apps/web-authority/src/vendor/wavepx/transfer-session.ts#L51) — `this.sessionId = Math.floor(Math.random() * 256);`.
**What's wrong** → Not app data — this is the vendored third-party WavePX library generating a random protocol session ID for its acoustic transfer handshake, unrelated to disaster content. Included here only because it's the sole `Math.random()` in the whole app and worth ruling out explicitly.
**What real fix would involve** → Nothing; this is legitimate protocol-level randomness in vendored code, not a stand-in for real data.

---

## 2. Missing create/edit/delete affordances

Cross-checked every section's UI against the actual route table in
`apps/backend/src/server.ts`. The system-wide pattern: **nothing can ever be
hard-deleted anywhere** — there is no `DELETE` route in the entire backend
(confirmed: zero matches for `'DELETE'` in `server.ts`). Every "removal" in
this system is really a state transition (`archived`, `cleared`, `closed`,
etc.). That's a legitimate design choice for an audit-driven system, not
necessarily a bug, but it means every "delete" gap below is really "delete
doesn't exist anywhere, full stop," not a per-screen oversight.

### Coordinate — no way to create or edit an incident
**File/location** → `App.tsx`'s `CoordinateV2` and its children (`IncidentCommandCard`, priority list).
**What's wrong** → An operator can assign a responder and watch an incident's lifecycle, but cannot manually log a new incident (e.g. one reported by phone rather than through the mesh) or correct a miscategorized one (wrong `category`/`severity`).
**Backend support** → Does not exist. `server.ts` only has `GET /incidents` (line 159) and `GET /incidents/:id` (line 163) — no `POST`/`PUT` for incidents anywhere. Incidents are designed to originate only from real mobile SOS submissions via `/gateway/upload`. Adding manual creation/editing would require a new backend endpoint, not just UI wiring.

### Coordinate — no way to create, edit, or remove a responder
**File/location** → `App.tsx`'s `ResponderLine`/roster rendering (`CoordinateV2`, `unit-board` section).
**What's wrong** → Responders can be assigned to incidents and walked through status transitions (`accepted → en-route → arrived → resolved`), but there is no "add responder," "edit responder" (name/district/capabilities), or "remove/deactivate responder" control anywhere.
**Backend support** → Partial. `server.ts` has `GET /api/responders`, `POST /api/responders/:ref/assign`, `POST /api/responders/:ref/state` (lines 175-212) — no create, no edit, no delete/deactivate endpoint. This would need new backend routes before any UI work.

### Publish — no way to create or edit a hazard or route
**File/location** → [PublishWorkspace.tsx:69](apps/web-authority/src/PublishWorkspace.tsx#L69) (`const centre = !['hazard', 'route'].includes(record.kind);`) and [PublishWorkspace.tsx:75](apps/web-authority/src/PublishWorkspace.tsx#L75) (`{centre && <CentreEditor .../>}`). Hazards/routes get only the "Set operational state" buttons, no name/location/creation form.
**What's wrong** → An operator can change a hazard's state (`active`/`watch`/`cleared`) or a route's (`open`/`restricted`/`blocked`), but cannot create a new hazard/route, or move/rename an existing one, the way they can for shelters/medical points/food-water/safe-zones.
**Backend support** → Deliberately restricted, not missing by accident. `apps/backend/src/operations.ts`'s `RegionalRecordInput.kind` only accepts `'shelter' | 'medical' | 'food-water' | 'safe-zone'` (line 80), and `upsertRegionalCentre()` explicitly throws if the target `kind` is `'hazard'` or `'route'` (line 346: "only centres can be moved with this operation"). Extending this would be a deliberate backend contract change, not an oversight — flagging for awareness, not necessarily recommending it.

### Publish — the "reset to baseline" endpoint is fully implemented and never exposed
**File/location** → [api.ts:127](apps/web-authority/src/api.ts#L127) — `reset: () => request<{ok:true; seedVersion:string}>('/api/operations/reset', {method:'POST', body:'{}'})`. Search across all `.tsx` files for `api.reset` / `.reset(` returns zero call sites.
**What's wrong** → The backend fully supports restoring the seeded baseline (`operations.ts`, backed by `/api/operations/reset`), and the frontend API client already has a typed wrapper for it — but no button, menu item, or any UI path calls it anywhere.
**Backend support** → Already exists and works (confirmed via the backend test suite). Pure UI gap.

### Nowhere — no audit-log view, despite a working endpoint
**File/location** → [api.ts:80](apps/web-authority/src/api.ts#L80) — `audit: async () => (await request<{audit: AuditRecord[]}>('/api/audit')).audit`. Zero call sites for `api.audit` anywhere in `.tsx` files. Related: `Overview.latestAudit` (see §1) is fetched every 3 seconds and also never displayed.
**What's wrong** → Not create/edit/delete, but the same shape of gap: the backend already returns a full, real audit trail (who did what, when — every publish, assignment, campaign transition) and nothing in the console ever shows it. For an operations console built around accountable, auditable action, this is a conspicuous absence.
**Backend support** → Already exists (`GET /api/audit`, `server.ts:351`). Pure UI gap — a new "Audit" view or panel would be additive, no backend work needed.

### Coverage-area filter — CRUD is present except selection (see §3)
**File/location** → `CoverageFilterBar.tsx`.
**What's wrong** → Add ("+ Add area"), rename, radius, mode, enable-toggle, and remove are all present and wired to real local state (`App.tsx`'s `addCoverageArea`/`updateCoverageArea`/`removeCoverageArea`). The one missing/broken affordance — selecting an *already-added* area to bring up its editor — is a distinct, deeper bug, covered in full in §3 rather than repeated here.
**Backend support** → N/A — coverage areas are intentionally client-only filter state, never persisted server-side.

---

## 3. Coverage-area selection bug — root cause

**Reported symptom**: adding a new area works; selecting an already-added
area to view/focus/edit it does not, and did work in the original
`boundary-ui-demo/` prototype.

### What I checked first (and ruled out)
`CoverageFilterBar.tsx`'s own chip click handler:
```
onClick={() => setEditingId(editingId === area.id ? null : area.id)}
```
Traced this by hand against every state transition (initial `null`, clicking
area A, clicking a different area B, clicking A again). This toggle is
logically sound in isolation — clicking any chip other than the currently-
open one does set `editingId` to that chip's `area.id`, and `editing =
areas.find(a => a.id === editingId)` on the next line does pick it up, which
renders `<CoverageAreaEditor>` for it. I could not find a defect in this
specific handler through code tracing alone, so the reported "cannot select"
symptom is very unlikely to be explained by this line by itself.

### Root cause 1 — the ported map pin has no click handler at all
**File/location** → [OperationsMap.tsx:176-196](apps/web-authority/src/OperationsMap.tsx#L176-L196), the `coveragePins` `reconcileKeyed(...)` call's `create` callback.

The original prototype's numbered area pin (`boundary-ui-demo/src/main.jsx`,
no longer on disk but quoted verbatim from this session's own earlier read
of it) was:
```js
const button=document.createElement('button');...
button.addEventListener('click',e=>{e.stopPropagation();actions.current.setActiveId(p.id);});
marker=new maplibregl.Marker({element:button,draggable:true}).setLngLat(p.center).addTo(map.current);
marker.on('dragend',()=>{...});
```
Clicking a pin was the prototype's primary "select this area" gesture —
`stopPropagation()` kept the click from reaching the map's own background-
click handler, and `setActiveId` made that area the one being edited.

The integrated version's pin creation (`OperationsMap.tsx`) is:
```tsx
const marker = new maplibregl.Marker({ element: button, draggable: Boolean(callbacks.current.onMoveCoverageArea) })
  .setLngLat(area.center as [number, number]).addTo(map.current!);
marker.on('dragend', () => { ...callbacks.current.onMoveCoverageArea?.(area.id, [position.lng, position.lat]); });
```
**`dragend` is wired; `click` is not.** No `button.addEventListener('click', ...)` exists anywhere in this file for coverage pins, and there is no `onSelectCoverageArea` prop on `OperationsMap` at all (compare to the ordinary incident/record markers a few lines up, at [OperationsMap.tsx:140-166], which do have a full click handler calling `callbacks.current.onSelect(...)`). Clicking a pin on the map today does nothing — worse, because there's no `stopPropagation()`, the click bubbles to the map's own `instance.on('click', ...)` handler (line 97), which only acts if `onPick` is set (campaign composer context) and is a no-op on Coordinate/Publish.

### Root cause 2 — no link between "which area is open in the bar" and "which pin is highlighted on the map"
**File/location** → `CoverageFilterBar.tsx` (`editingId` state) vs. `OperationsMap.tsx` (coverage pin rendering).

Even setting root cause 1 aside: `CoverageFilterBar`'s `editingId` is **local
component state**, never lifted to `App.tsx` and never passed down into
`OperationsMap` in any form. `OperationsMap`'s coverage-pin `update`
callback only ever does `marker.setLngLat(...)` and sets the pin's
background color — there is no equivalent of the prototype's
`el.classList.toggle('is-active', p.id===current.id)`, because `OperationsMap`
has no prop carrying "which area id is currently selected" at all.

In the original prototype this didn't matter because the area list, its
editor, and the map were all in one page, in the same viewport, so opening
an area's editor and seeing its ring/fill highlighted on the map were the
same visual event. In the integrated version, the editor lives in the
persistent topbar chrome and the map lives inside whichever tab body is
active — so even where the chip toggle *does* work (opening the inline
editor), there is no visible feedback tying that back to a specific pin on
the map below it. A user watching the map while clicking chips would
reasonably conclude "selection doesn't do anything," because, on the map,
it doesn't.

### Secondary, related regression found while diagnosing this (same area, smaller bug)
**File/location** → `CoverageFilterBar.tsx`, `onPreset` wiring (`CoverageAreaEditor`'s preset buttons) at line 80, and the call site at line 56: `onPreset={(center, name) => onUpdate(editing.id, { center, name })}`.
**What's wrong** → The original prototype's preset handler auto-set the radius to 1800 km specifically for the "All India" preset (`radius: name==='All India' ? 1800 : 100`), because a country-wide view is useless at a 100 km radius. The integrated version's `onPreset` only patches `center` and `name`, never `radiusKm` — so clicking "All India" recenters the area on India's centroid but leaves whatever radius it already had (100 km by default), which covers almost nothing. Not the reported bug, but found in the same code path and worth fixing alongside it.

### What a fix would need (diagnosis only — not applied in this pass)
1. Add a `click` listener to the coverage-pin `button` in `OperationsMap.tsx`'s pin-creation callback, with `event.stopPropagation()`, calling a new `onSelectCoverageArea` prop.
2. Thread "currently selected/editing area id" from `CoverageFilterBar` up to `App.tsx` (lift `editingId` or add a callback), then down into both `CoordinateV2`/`PublishWorkspace` → `OperationsMap` as a prop, so the pin's `update` callback can apply an active/highlight style — mirroring `applyPinStyle`'s dropped `is-active` concept from the pre-integration version.
3. Separately, restore the "All India → 1800 km" (and implicitly "other city presets → 100 km") radius behavior in `onPreset`.

---

## 4. Features unrelated to this app's actual purpose

Went through all five reachable tabs plus the coverage bar fresh, as
rendered, then separately searched the source tree for anything that
doesn't belong regardless of reachability.

**On the five live screens themselves: nothing found.** Coordinate, Publish,
Campaign, WavePX Transmission, Packet Network, and the coverage filter bar
are all substantively about disaster coordination — incident response,
resource/hazard/route state, public alert composition, acoustic broadcast
testing, and packet/gateway evidence. Nothing screen-visible reads as
scaffolding from a different context.

Everything below is real, but exists only in source a user would never
reach — a developer working in this codebase would stumble into it, an
end user never would.

### A two-player naval battle game vendored inside the WavePX audio library
**File/location** → [vendor/wavepx/game-protocol.ts](apps/web-authority/src/vendor/wavepx/game-protocol.ts), [vendor/wavepx/game-state.ts](apps/web-authority/src/vendor/wavepx/game-state.ts).
**Why it's out of place** → These implement a complete Battleship-style
game protocol: `GameSubtype`, `ShotResult`, `SetupMessage`, `ShotMessage`,
`WinMessage`, `createGameState`, `canPlaceShip`, `placeShip`,
`toggleOrientation`, `GRID_SIZE`, `SHIP_SIZES`, turn-switching, win
detection. None of this has anything to do with disaster coordination —
it's almost certainly a leftover demo/example from whatever other
application originally used the upstream WavePX SDK before it was vendored
here wholesale (`vendor/wavepx/NOTICE.md`/`LICENSE` confirm it's a pinned
third-party import, per the header comment in `audio-link.ts`: *"WavePX owns
audio orchestration... pinned from https://github.com/0xNtive/wavepx..."*).
**Dead or reachable?** → Dead. Confirmed by search: nothing in the app's own
code (`App.tsx`, `audio-link.ts`, or any other `.tsx`/`.ts` file outside
`vendor/wavepx/`) imports any game-related symbol. `audio-link.ts` — the
only consumer of the vendored library — imports exactly two things from it:
`SonicPixel` and `SonicProtocol`, both from their own submodule files
directly, not through the vendor package's `index.ts` barrel. The game code
is only reachable by opening these files directly or importing the barrel
`vendor/wavepx/index.ts` (which nothing in this app does), so it is very
likely tree-shaken out of the production bundle — but it is real, present,
confusing source code a developer would encounter while working in this
directory.

### The rest of the unused WavePX surface (image transfer, QR, dithering)
**File/location** → [vendor/wavepx/qr.ts](apps/web-authority/src/vendor/wavepx/qr.ts), [vendor/wavepx/palette.ts](apps/web-authority/src/vendor/wavepx/palette.ts), [vendor/wavepx/dither.ts](apps/web-authority/src/vendor/wavepx/dither.ts), [vendor/wavepx/chunked.ts](apps/web-authority/src/vendor/wavepx/chunked.ts), [vendor/wavepx/rle.ts](apps/web-authority/src/vendor/wavepx/rle.ts).
**Why it's out of place** → Same story, lower-key: QR-code message encoding, color-palette quantization, dithering, and chunked-image transfer over audio. This app has no "send an image" or "generate a QR code" feature anywhere in its campaign/broadcast flow (confirmed — no `createQrMessage`/`quantizeColors`/`ditherImage`/`encodeChunkedImage` call site anywhere outside `vendor/wavepx/`). It's the generic WavePX SDK's full feature surface, of which this app deliberately uses only the raw binary-frame transport (per `audio-link.ts`'s own header comment).
**Dead or reachable?** → Dead by the same reasoning as the game code — vendored, exported from the barrel, never imported by the app itself.
**Supporting, minor finding** → `package.json`'s `"qrcode": "^1.5.4"` dependency exists solely to support `vendor/wavepx/qr.ts` (confirmed: the only `import ... from 'qrcode'` in the whole app is inside that unused file). Also `"@dsm/codec": "*"` is declared as a dependency but never imported anywhere in `apps/web-authority/src` (this app does its own local `e7ToFloat`/`floatToE7` in `coordinates.ts` instead). Neither is a functional problem, just weight with nothing using it.

### The legacy `Coordinate` (v1) component — dead, superseded, still in the file
**File/location** → [App.tsx:145-159](apps/web-authority/src/App.tsx#L145-L159) — `function Coordinate({ incidents, responders, onAssign, onResponderAction })`.
**Why it's out of place** → It's not foreign to the app's purpose (it's a full, earlier implementation of the same incident-command screen `CoordinateV2` replaced), but it is unreachable dead weight sitting in the file: its own severity/state/category/age filter row, its own `OperationsMap` call (missing `coverageAreas`/`gatewayAudit`, since it predates both), its own incident list/detail/roster panels. It never got deleted when `CoordinateV2` replaced it.
**Dead or reachable?** → Confirmed dead — `grep` for `\bCoordinate\b` (excluding `CoordinateV2`) in `App.tsx` finds only its own definition and the unrelated `key: 'coordinate'` nav string; the render tree in `App.tsx`'s return statement calls `CoordinateV2` exclusively. No import, no call site, not reachable from any user action.

---

## Prioritized — what I'd fix first, and why

This list is for reference only; nothing in it was applied in this pass.

1. **§3, root cause 1 (coverage pins have no click handler).** This is the
   single most concrete, most clearly-a-regression, most user-visible bug
   in the whole audit — a feature that demonstrably worked in the prototype
   and now silently does nothing, with an exact, small, well-understood fix
   (one `addEventListener('click', ...)` + one new prop). High user-facing
   impact, lowest risk, smallest diff.
2. **§3, root cause 2 (no selected-area feedback on the map).** Naturally
   bundled with #1 — fixing pin selection without also showing *which* pin
   is selected leaves the feature only half-restored.
3. **§2, the reset endpoint with no button.** A fully-working, already-
   tested backend capability with zero UI cost to expose — pure upside, no
   design or backend work required.
4. **§1, `synthetic`/`provisionedByDemo` provenance gap.** Directly on point
   for this codebase's own stated rule — INT-004 in
   `docs/agent-reference/01-PRODUCT-DECISIONS-AND-SCOPE.md`: *"The UI must
   not use 'verified' for demo role provisioning or checksum validity."*
   The finding here isn't a false "verified" claim, but the same underlying
   concern in reverse: real `provisionedByDemo`/`synthetic` flags exist and
   are silently dropped instead of surfaced, which the boundary checker's
   "truthful copy" gate doesn't currently catch either. Worth closing before
   it's mistaken for an oversight rather than a design choice.
5. **§4, the vendored game code.** Real, but purely a source-tree
   cleanliness issue with no user-facing or functional consequence (very
   likely already tree-shaken out of what ships) — lowest urgency of
   everything found, though also the cheapest to explain/delete if someone
   ever asks "why is there a Battleship game in the disaster app."
6. **Everything in §2 needing new backend endpoints** (responder CRUD,
   incident creation, hazard/route creation) — real gaps, but each is a
   deliberate-looking backend scope boundary, not an accident, so they need
   a product decision before any code, not just an audit note.
