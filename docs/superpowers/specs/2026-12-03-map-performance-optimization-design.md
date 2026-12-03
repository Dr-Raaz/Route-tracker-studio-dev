# Map Performance Optimization — Design

## Intent
Improve responsiveness of the existing main tracking map and shared-location map on Android devices, especially during live location updates, without changing map appearance or provider.

## Goals
- Reduce avoidable MapLibre GeoJSON source writes in `JourneyMap`.
- Avoid redundant shared-map marker DOM/MapLibre updates when a participant's coordinates and marker offset have not changed.
- Preserve existing route geometry, GPS accuracy visualization, live-follow semantics, shared-location freshness, auto-fit rules, and user map gestures.
- Keep the existing MapLibre engine, OpenStreetMap raster tiles, styling, and controls.

## Non-goals
- No tile-provider or map-engine migration.
- No changes to native GPS, foreground services, background location sharing, Supabase, RPCs, or database migrations.
- No redesign, reduced location-update frequency, coordinate smoothing, or loss of route points.

## Approaches
1. **Targeted update isolation (selected):** Separate route, static-marker, and live-position source updates in `JourneyMap`; skip shared-marker position/offset writes when the rendered values are unchanged. This reduces repeated work without changing visible behavior.
2. **Map/provider migration (rejected):** A vector basemap or new tile service adds licensing, attribution, configuration, and network variables, and does not directly fix redundant UI updates.
3. **Broad rendering rewrite (rejected):** Reworking map lifecycle, WebView acceleration, or route rendering is disproportionate without profiling evidence and creates unnecessary regression risk.

## Constraints
- Work only on `feat/map-performance-optimization`, based on the verified `feat/native-background-live-sharing` head `8d3d963525fb7eef396accdb1559fd9d916d2a46`.
- Do not modify `main` or `android-apk-test-v2`.
- Preserve MapLibre GL JS 6.x and existing OSM tile URLs.
- Keep current location coordinates and accuracy values exact; do not throttle or discard GPS samples.
- No new runtime dependencies.

## Implementation decisions
- Add a small, pure coordinate-equality utility and unit tests.
- Split `JourneyMap` effects so a GPS position update does not rewrite start, finish, and inspected-point sources; route updates remain tied to route/mode/playback inputs.
- In `SharedLocationMap`, compare a marker's currently rendered coordinate and offset before calling `setLngLat` or `setOffset`.
- Do not alter camera-follow or shared auto-fit policy unless code-level evidence shows a redundant invocation can be removed without changing user-visible behavior.

## Validation
- Add tests proving coordinate equality for identical values across different object references, changed latitude/longitude, and null transitions.
- Add tests proving shared marker update decisions avoid writes for unchanged coordinates while still applying actual location changes.
- Run the full `npm test` suite and `npm run lint`; run the Android GitHub Actions workflow for the branch and inspect its result.
- Phone test both maps: pan/zoom while live updates arrive, verify markers and route still move, verify shared auto-fit and manual camera interaction, and confirm background route tracking/sharing remains unaffected.
