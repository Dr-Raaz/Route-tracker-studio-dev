# Native Background Live Sharing Implementation Plan

> **For agentic workers:** Implement task-by-task with test-first changes and independent verification at each task. Steps use checkbox syntax for tracking.

**Goal:** Keep Android live-location sharing publishing fresh coordinates in the background without changing route-recording behavior.

**Architecture:** Extend the existing Wayline foreground service and single Fused Location engine with coordinated route/share ownership. A native publisher uses the existing authenticated Supabase RPC; the JS layer synchronizes sessions and auth state and remains responsible for web publishing.

**Tech Stack:** Kotlin, Android Foreground Service, Google Fused Location Provider, Android Keystore, Capacitor 8, React/TypeScript, Supabase Auth and RPC, JUnit/instrumented Android tests, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-03-native-background-live-sharing-design.md`

## Global Constraints

- Work only on `feat/native-background-live-sharing`; do not commit, merge, or push changes to `main`.
- Preserve one Fused Location engine and one foreground service.
- Preserve the existing `publish_live_location` RPC and authenticated-user authorization.
- Never ship or store a service-role key.
- Never log access tokens, refresh tokens, authorization headers, or raw request bodies.
- Do not persist or replay stale location history; publish only a fresh latest fix.
- Keep web/browser live sharing unchanged.
- Keep Room schema and route-recording semantics unchanged.
- Android stack remains compile/target SDK 36, min SDK 24, Java 21, Kotlin 2.2.20, Capacitor 8.6.2.

## Review Focus

- Route recording stops while sharing remains active: prove the engine remains active and route finalization remains correct.
- Sharing stops while route recording remains active: prove route sampling continues without a second engine registration.
- Supabase refresh-token rotation: prove JS and native clients converge on the latest token pair without concurrent refresh.
- App/process recreation: prove active share configuration is restored safely and invalid credentials fail closed.
- Network loss/session expiry: prove bounded retry, no stale replay, and permanent session errors remove only the affected share session.

---

### Task 1: Characterize current engine and service lifecycle

**Files:**
- Inspect: `android/app/src/main/java/com/wayline/gps/tracking/location/FusedLocationEngine.kt`
- Inspect: `android/app/src/main/java/com/wayline/gps/tracking/service/TrackingServiceController.kt`
- Inspect: `android/app/src/main/java/com/wayline/gps/tracking/service/WaylineLocationForegroundService.kt`
- Test: existing service/controller and engine unit tests under `android/app/src/test/java/com/wayline/gps/tracking/`

- [ ] Record all engine start/stop paths and service detach conditions.
- [ ] Add/extend tests that prove route start, route stop, fatal interruption, and service teardown behavior before refactoring.
- [ ] Run the focused JVM tests and existing Android test suite; record baseline results.
- [ ] Commit the characterization tests before production changes.

### Task 2: Add coordinated single-engine ownership

**Files:**
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/location/FusedLocationEngine.kt`
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/service/TrackingServiceController.kt`
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/service/WaylineLocationForegroundService.kt`
- Test: matching engine/controller unit tests.

**Interfaces:**
- Add a service-scoped engine owner API with acquire/release semantics for `route-recording` and `live-sharing`.
- Route controller acquires/releases only its own owner; it must not stop the engine while another owner remains.
- A single measurement dispatches to route persistence and the live-sharing observer without replacing the existing controller listener.

- [ ] Write failing tests for route-only, share-only, both-active, route-stop-first, and share-stop-first ownership.
- [ ] Verify each test fails for the missing ownership behavior.
- [ ] Implement the minimal coordinator and listener fan-out.
- [ ] Run focused tests plus all existing JVM tests.
- [ ] Commit the ownership change.

### Task 3: Implement native Supabase session storage and RPC publisher

**Files:**
- Create: focused Kotlin files under `android/app/src/main/java/com/wayline/gps/tracking/sharing/` for encrypted auth storage, RPC transport, and publishing coordination.
- Modify: `android/app/build.gradle` only if a dependency is demonstrably required.
- Test: JVM unit tests for payload validation, refresh decisions, RPC result classification, bounded retry, and session filtering; instrumented test for Android Keystore storage.

**Interfaces:**
- Publisher accepts active session IDs, Supabase URL, publishable key, access token, refresh token, and native location measurements.
- Publisher calls `POST /rest/v1/rpc/publish_live_location` with `session_id`, `latitude`, `longitude`, `accuracy_m`, `heading`, `speed`, and ISO-8601 `captured_at`.
- Refresh uses Supabase Auth `/auth/v1/token?grant_type=refresh_token`; persist the rotated pair before retrying.
- Permanent session errors remove only the affected session; transient errors use bounded exponential backoff and retain only the latest fresh fix.

- [ ] Write failing unit tests for RPC payload mapping, token expiry, refresh success/failure, 401 retry, 5xx/network retry, expired session removal, and stale-fix rejection.
- [ ] Verify tests fail for the expected missing behavior.
- [ ] Implement transport, token vault, and publisher with injectable HTTP/clock dependencies.
- [ ] Run JVM tests and Android Keystore instrumentation tests.
- [ ] Commit the native publisher.

### Task 4: Integrate share lifecycle into the existing foreground service

**Files:**
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/service/WaylineLocationForegroundService.kt`
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/service/TrackingNotificationManager.kt`
- Modify: `android/app/src/main/java/com/wayline/gps/tracking/bridge/WaylineTrackingPlugin.kt`
- Modify: `src/services/gps/WaylineTrackingPlugin.ts`
- Test: service command, bridge mapping, and sticky-recovery tests.

**Interfaces:**
- Add bridge methods to update/start active live-sharing sessions, stop live sharing, clear native auth on sign-out, and retrieve the latest native auth session for JS synchronization.
- The service owns both route and share activity and stops foreground mode only when neither is active.
- Sticky restart restores share-only state and reuses the same engine owner coordinator.

- [ ] Write failing tests for share start/update/stop, route+share coexistence, service detach rules, and sticky recovery.
- [ ] Verify tests fail for the expected missing behavior.
- [ ] Implement service commands, bridge methods, and notification updates.
- [ ] Run focused and full JVM/instrumented tests.
- [ ] Commit service and bridge integration.

### Task 5: Connect React/Supabase auth and share-session lifecycle

**Files:**
- Modify: `src/hooks/useSharedLocation.ts`
- Modify: `src/services/supabase/client.ts`
- Modify: the existing auth/session lifecycle hook that owns `onAuthStateChange`
- Modify: `src/services/gps/WaylineTrackingPlugin.ts`
- Test: TypeScript unit tests for native session sync, auth handoff, pause/resume, sign-out, and Android-vs-web provider selection.

- [ ] Write failing tests proving Android native publishing receives active unpaused session IDs and credentials, while web keeps the existing JS publisher.
- [ ] Write failing tests for rotated-token synchronization before JS API work resumes and native auth cleanup on sign-out.
- [ ] Verify tests fail for the expected missing behavior.
- [ ] Implement Android bridge synchronization and prevent concurrent JS/native refresh-token rotation while native owns refresh.
- [ ] Ensure app foreground/resume synchronizes the latest native token pair into Supabase JS before restarting JS auto-refresh.
- [ ] Run all TypeScript tests, typecheck, and web build.
- [ ] Commit React/auth integration.

### Task 6: End-to-end verification and branch review

**Files:**
- Modify tests only where evidence identifies a missing regression case.
- Review all changed Kotlin, TypeScript, manifest, and Gradle files.

- [ ] Run the complete JVM test suite, Android instrumented tests, TypeScript tests, typecheck, and production web build.
- [ ] Push to this feature branch and inspect the GitHub Actions Android build; resolve every failure before proceeding.
- [ ] Review the final diff for route-recording changes, credential leakage, duplicate GPS subscriptions, unbounded retries, and stale coordinate replay.
- [ ] Open a draft PR from `feat/native-background-live-sharing` to `main` only after automated checks pass.
- [ ] Do not merge until the user completes real-device tests: share-only, app minimized, screen locked, route+share coexistence, stop/pause/resume, and two-account viewer updates.
