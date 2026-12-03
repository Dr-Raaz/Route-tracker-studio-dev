# Native Background Live Sharing Design

## Intent

Keep Wayline's live-location sharing active after Android minimizes the app or suspends its WebView. The user expects a friend's map to continue receiving fresh coordinates while sharing is active. The existing route-recording behavior is a protected regression boundary.

## Current behavior and root cause

- `useSharedLocation` owns the live GPS watch and calls `publishLiveLocation` from JavaScript.
- The RPC is `public.publish_live_location`; it requires the authenticated user's JWT and writes only the latest coordinate per user/session.
- Android's existing `WaylineLocationForegroundService` owns a native `FusedLocationEngine` for route recording and persists route samples to Room.
- `TrackingServiceController` currently owns the engine's single listener and starts/stops the engine as part of route-session lifecycle.
- Consequently, the current live-sharing publisher depends on WebView JavaScript, while route recording does not.

## Goals

1. On Android, active unpaused share sessions continue to publish fresh coordinates while the app is minimized and the WebView is suspended.
2. Use the existing foreground-service and Fused Location architecture; do not introduce a second independently managed GPS engine.
3. Support share-only operation when no route is being recorded, and simultaneous route recording plus live sharing.
4. Support multiple active share sessions, pause/resume, explicit stop, sign-out, service/process recreation, expired sessions, and network loss.
5. Preserve the existing Supabase RPC authorization and validation. No service-role key or other server secret may be shipped in the APK.
6. Keep browser/web publishing behavior unchanged.
7. Keep route recording, Room persistence, recovery, and existing notification behavior unchanged except for coordinated foreground-service ownership/notification text when sharing is also active.

## Non-goals

- GPS accuracy/interval tuning. Treat this as a separate follow-up after background continuity is proven.
- Changing the database schema, RLS, RPC contract, or Edge Functions unless implementation evidence shows a necessary server-side defect.
- Persisting a history of offline location points. The existing RPC stores only the latest location; on reconnect, publish only a fresh latest fix, never replay stale coordinates.
- Changing the map UI or sharing-request UX.

## Architecture decision

Extend the existing native foreground-service lifecycle so route recording and live sharing are two owners of one Fused Location engine.

- Keep one engine instance and one native service. Introduce explicit shared ownership so stopping route recording does not stop GPS while live sharing remains active, and stopping sharing does not stop an active route.
- Fan out each native measurement to the existing route persistence path and a focused native live-sharing publisher. The publisher must not write route samples to Room.
- Add a native bridge for synchronizing the active, unpaused session IDs and Supabase auth session from the JavaScript client. JavaScript remains authoritative for app-level session discovery and pause state; native code becomes authoritative for background GPS acquisition and publishing on Android.
- Store native access/refresh credentials encrypted with Android Keystore-backed encryption. Never log tokens or request headers.
- Native code refreshes expired Supabase access tokens as needed. Because Supabase refresh tokens rotate, synchronize the latest rotated session back to the JS Supabase client before normal app API work resumes; prevent simultaneous JS/native refresh-token rotation while the native service owns the session.
- Use the existing `publish_live_location` RPC with the caller's user JWT and publishable key. Retry transient network/server failures with bounded backoff and only the newest still-fresh measurement. Refresh once on authentication expiry. Remove sessions rejected as ended/expired; do not loop on permanent authorization/validation failures.
- Start the foreground service while the app is visible in response to an active share state. Persist the minimal active share configuration securely enough for sticky service recovery. Stop the GPS engine only when neither route recording nor live sharing owns it.
- Web platforms continue using the existing JS provider/publisher path.

## Security and lifecycle constraints

- Only authenticated user access/refresh tokens and the public Supabase publishable key may be stored; never use a service-role key.
- Use Android Keystore-backed encryption for stored tokens and clear native auth/session state on sign-out.
- Do not persist raw GPS history for sharing. Do not replay old fixes after reconnect.
- Treat session expiry and server-side termination as authoritative; the RPC remains the final authorization check.
- Preserve Android foreground-service type `location`, existing runtime location permissions, and notification behavior. Do not add `ACCESS_BACKGROUND_LOCATION` without proving it is required for the chosen foreground-start flow and reviewing Android policy implications.
- The existing route-recording state machine and Room database schema are regression-sensitive and must remain compatible.

## Approaches considered

1. **Keep JS publishing and add more polling/retries:** rejected. It cannot guarantee execution while Android suspends the WebView.
2. **Add a second independent location foreground service/engine:** rejected. It duplicates lifecycle, notifications, and GPS requests and can interfere with route tracking.
3. **Extend the existing foreground service with coordinated engine ownership and native publishing:** selected. It solves the WebView suspension problem while preserving one GPS engine and a single service lifecycle.

## Acceptance criteria

- Android share-only: a user starts sharing, minimizes the app, and the server receives fresh location updates at the configured cadence without WebView callbacks.
- Android combined mode: route recording and live sharing run together; stopping either feature leaves the other running.
- Pause/resume/stop and sign-out are reflected natively without orphaned publishing.
- Expired/ended sessions stop being published; temporary network loss retries and later publishes only a fresh fix.
- Access-token refresh and refresh-token rotation do not invalidate the JS app session.
- No secrets appear in logs, source, APK configuration, or Supabase requests beyond the authenticated user's own session tokens.
- Existing route tracking tests and Android build remain green.
- Real-device testing verifies foreground notification, app minimization, screen lock, app process recreation where supported, and two-account viewer updates.
