# Map Performance Optimization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce avoidable MapLibre rendering work in both maps without changing their appearance, provider, or location behavior.

**Architecture:** Add a pure coordinate comparison helper, isolate `JourneyMap` route/static/live source effects, and avoid redundant marker updates in `SharedLocationMap`. Existing MapLibre sources, markers, and camera policies remain in place.

**Tech Stack:** React 19, TypeScript, MapLibre GL JS 6.x, Node's built-in test runner via `tsx`.

**Spec:** `docs/superpowers/specs/2026-12-03-map-performance-optimization-design.md`

## Global Constraints
- Only edit `feat/map-performance-optimization`; base SHA is `8d3d963525fb7eef396accdb1559fd9d916d2a46`.
- Do not modify `main` or `android-apk-test-v2`.
- Preserve OSM raster tiles, MapLibre, current visual design, route geometry, exact GPS coordinates/accuracy, and background tracking/sharing.
- Add no dependencies and make no Supabase or native Android changes.

## Review Focus
- A transition from a missing coordinate to a valid coordinate must update the marker; reverse transition must remove/clear it through existing lifecycle.
- A new coordinate object with identical numeric values must not trigger redundant marker writes.
- A change to only latitude or only longitude must still update the marker.
- A change in marker overlap offset with unchanged coordinates must still update the marker offset.
- Switching map mode or playback data must still refresh the correct route sources and retain existing camera behavior.

---

### Task 1: Isolate MapLibre updates and deduplicate unchanged marker writes

**Files:**
- Modify: `src/utils/geo.ts`
- Test: `src/utils/geo.test.ts`
- Modify: `src/features/map/JourneyMap.tsx`
- Modify: `src/features/chat/SharedLocationMap.tsx`
- Test: `src/features/chat/sharedLocationMapHelpers.test.ts`
- Modify: `src/features/chat/sharedLocationMapHelpers.ts`

**Interfaces:**
- Produces: `areGeoCoordinatesEqual(a, b): boolean` in `src/utils/geo.ts`, accepting nullable/undefined values with `latitude` and `longitude`.
- Produces: `hasSharedMarkerCoordinateChanged(previous, next): boolean` in `sharedLocationMapHelpers.ts`, comparing valid latitude/longitude values for marker position updates.

- [ ] **Step 1: Write failing tests for coordinate equality**
  - In `src/utils/geo.test.ts`, assert that separately allocated objects with equal latitude/longitude compare equal; either coordinate changing compares unequal; null/undefined pairs compare equal only when both are absent; absent-to-present and present-to-absent compare unequal.
  - In `src/features/chat/sharedLocationMapHelpers.test.ts`, assert unchanged marker coordinates do not require a position update and a latitude or longitude change does.

- [ ] **Step 2: Run focused tests and verify the expected failure**
  - Run: `npm test`
  - Expected: test runner reports the new helper imports/exports or assertions failing because the helpers are not implemented yet; no unrelated test should fail.

- [ ] **Step 3: Implement the pure comparison helpers**
  - Add `areGeoCoordinatesEqual` in `src/utils/geo.ts`.
  - Add `hasSharedMarkerCoordinateChanged` in `src/features/chat/sharedLocationMapHelpers.ts`, reusing the existing coordinate validation rules where appropriate.

- [ ] **Step 4: Isolate JourneyMap source updates**
  - In `JourneyMap.tsx`, separate route source writes (mode, route coordinates, progressive playback coordinates), static point writes (start, finish, inspected), and live point/accuracy writes (current coordinate and accuracy).
  - Ensure a current-position update does not rewrite the route-independent start, finish, or inspected sources.
  - Preserve the current initial load behavior, route mode styling, playback overlay imperative API, and camera-follow policy.

- [ ] **Step 5: Avoid redundant SharedLocationMap marker writes**
  - In the existing marker effect, call `setLngLat` only when the marker's current coordinate differs from the incoming location.
  - Call `setOffset` only when the current marker offset differs from the newly calculated overlap offset.
  - Continue updating marker labels when peer display name changes and retain marker removal for participants no longer present.

- [ ] **Step 6: Run focused and full verification**
  - Run: `npm test`
  - Expected: all tests pass, including new equality and marker-update tests.
  - Run: `npm run lint`
  - Expected: TypeScript completes with no errors.

- [ ] **Step 7: Review diff and commit**
  - Verify only the six listed source/test files changed; no GPS, native, sharing service, database, or tile-provider changes.
  - Commit: `perf(map): avoid redundant map source and marker updates`.

### Task 2: Verify Android integration and review scope

**Files:**
- No additional source changes unless verification exposes a regression.

**Interfaces:**
- Consumes: Task 1's source-update separation and coordinate comparison helpers.
- Produces: a verified feature-branch build suitable for phone testing; no merge into `main`.

- [ ] **Step 1: Run Android CI on the feature branch**
  - Trigger the existing Android workflow through a branch push.
  - Expected: web build, TypeScript checks/tests if included, Android unit tests, and APK build complete successfully.

- [ ] **Step 2: Inspect workflow output**
  - Check each job and step, not just the overall run status.
  - Record any skipped checks or unrelated failures explicitly.

- [ ] **Step 3: Review the final diff**
  - Confirm the implementation does not touch native tracking, background sharing, Supabase, route filtering, route persistence, or tile configuration.
  - Leave the branch unmerged for user review and device testing.
