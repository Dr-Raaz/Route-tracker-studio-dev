# Wayline GPS Chat Performance, Presence, and Receipts Design

**Date:** 2026-12-02  
**Repository:** `Dr-Raaz/Route-tracker-studio-dev`  
**Design branch:** `docs/chat-performance-presence-design`

## 1. Intent

Improve the Wayline GPS chat experience in three connected areas:

1. Opening a friend's conversation should feel immediate rather than waiting for Supabase network operations before navigation.
2. Friends should be able to see whether one another is currently active or when they were last seen.
3. Message senders should see sent, delivered, and read states.

The design must preserve existing chat behavior, friend-only messaging rules, realtime updates, message ordering, unread counts, push notifications, and location-sharing features.

## 2. Goals

- Navigate to a conversation shell immediately after a friend row is tapped.
- Show cached messages immediately when available; otherwise show a lightweight loading state while the initial fetch runs.
- Resolve a conversation ID and load remote messages asynchronously without allowing stale requests to overwrite the currently open conversation.
- Show **Active now** only while a friend's authenticated app session is actively present.
- Show a best-effort **Last seen** timestamp when the friend is offline.
- Show message states:
  - **Sent:** the message was successfully persisted by Supabase.
  - **Delivered:** the recipient's app explicitly acknowledged receiving the message.
  - **Read:** the recipient's read cursor has advanced through the message.
- Restrict presence and last-seen visibility to accepted friends, enforced by server-side authorization rather than UI filtering alone.
- Keep writes bounded: use monotonic conversation-level delivery/read cursors and batch acknowledgements rather than a database write for every message.
- Preserve existing push notification behavior. FCM acceptance or push send success must not be treated as proof of app-level delivery or reading.

## 3. Non-goals

- Typing indicators.
- Message reactions, media attachments, voice/video calls, or end-to-end encryption.
- Showing presence to pending, rejected, or non-friend accounts.
- Replacing the existing chat UI or changing the message composer.
- Reworking friend requests or location-sharing permissions.
- Treating an FCM push-provider response as a delivered receipt.

## 4. Current implementation findings

The current `main` branch has the following relevant foundations:

- `ChatScreen.tsx` currently waits for conversation selection work before opening the conversation view.
- `useChat.ts` owns selected conversation state, message threads, loading state, and the asynchronous conversation operations.
- `chatService.ts` calls `get_or_create_conversation`, `list_messages_v2`, `send_message_v2`, and `mark_conversation_read`.
- `ChatMessage` currently carries message identity, sender, body, creation time, and reply metadata, but no explicit delivered/read fields.
- Conversation participants already have `last_read_at` and `last_read_message_id`; the read cursor is updated through `mark_conversation_read`.
- Existing realtime invalidation and push notification paths must be retained.

These findings were confirmed from the current `main` versions of the chat screen, hook, and service files. The implementation plan must re-check the relevant SQL migrations, generated database types, and realtime subscription setup before changing interfaces.

## 5. Approaches considered

### A. Supabase Realtime Presence + persisted per-message receipts

Realtime Presence would provide online status, while every message would receive separate delivered/read updates.

**Trade-off:** conceptually direct, but creates avoidable write volume and more per-message synchronization work as conversations grow.

### B. Database-driven presence and receipts

Online status, last-seen, delivery, and read state would all be maintained through database updates and polling/heartbeats.

**Trade-off:** uses familiar persistence patterns, but is less responsive and creates periodic database traffic even when users are idle.

### C. Hybrid Realtime Presence + persisted last-seen + monotonic receipt cursors (selected)

- Use Supabase Realtime Presence for live online state.
- Persist a best-effort last-seen timestamp separately from transient online state.
- Keep the existing read cursor and add a monotonic delivered cursor for each conversation participant.
- Derive each outgoing message's tick state by comparing its position with the recipient's delivered/read cursors.
- Batch cursor advancement when the recipient receives or reads a group of messages.

**Why selected:** it provides immediate presence, durable receipt state, and bounded writes without introducing a per-message receipt update model.

## 6. Proposed behavior and architecture

### 6.1 Immediate conversation navigation

On friend-row selection:

1. Update the selected peer and open the conversation shell immediately; do not await message fetching, read marking, or the conversation-creation RPC before navigation.
2. If a conversation ID and cached thread are already available, render that cached thread immediately.
3. If the conversation ID is not yet known, render a pending shell for the selected friend while `get_or_create_conversation` runs in the background.
4. Once the RPC resolves, attach the conversation ID, load the latest message page, and merge it with any realtime/cached messages by message ID and chronological order.
5. Mark the conversation read asynchronously after the visible messages have been incorporated.
6. Associate every asynchronous result with a selection/request generation. Ignore results for a peer/conversation that is no longer selected.
7. Keep errors visible in the conversation view and provide retry behavior; do not silently leave a permanently empty shell.

The implementation should avoid duplicating RPC calls when the same conversation is already being resolved. Existing conversation list data should be reused where possible.

### 6.2 Live presence and last seen

Use Supabase Realtime Presence for transient online state. A signed-in client tracks its own authenticated user ID while the app is in the foreground and removes that presence when leaving the active session/channel.

Presence channel authorization must be enforced server-side:

- A user may publish/track only their own presence identity.
- A user may read another user's presence only when an accepted friendship exists.
- Pending requests and non-friends must not be able to subscribe to or inspect presence.
- Client-side hiding is not an authorization boundary.

Persist last-seen separately from transient Presence so it remains available when the user is offline. Prefer a narrowly scoped presence record/RPC with row-level security or equivalent server-side authorization; do not broaden public profile access merely to expose last-seen.

Update last-seen on meaningful foreground/background transitions and use a conservative heartbeat only if lifecycle behavior requires it. Do not write every few seconds. A sudden process kill or network loss may prevent a final background update, so last-seen is explicitly best-effort.

UI rules:

- Online friend: green indicator and **Active now**.
- Offline friend: **Last seen** with a human-readable relative time.
- Unknown/unavailable status: omit the status rather than inventing one.
- Presence is shown only in friend contexts and only when server authorization allows it.

Realtime Presence is transient; do not persist a stale `is_online=true` value as authoritative state. The client should stop showing Active now when the Presence session is absent or stale.

### 6.3 Sent, delivered, and read receipts

Use a conversation-participant cursor model:

- **Sent:** successful response from `send_message_v2` confirms persistence.
- **Delivered:** recipient client acknowledges the highest contiguous message it has actually received for that conversation.
- **Read:** existing `last_read_message_id` / `last_read_at` cursor indicates the recipient has read through that message.

Add a delivered cursor to the participant state (message ID plus timestamp, with a migration and generated type updates). Advance it monotonically and only for messages in the relevant conversation. The acknowledgement should be batched, idempotent, and server-validated against the recipient's participant identity and message ordering.

For a sender's message, derive the visual state by comparing the message position with the recipient's cursors:

- Before delivered cursor: single grey tick (sent).
- At or before delivered cursor: double grey ticks (delivered).
- At or before read cursor: double blue ticks (read).

The recipient acknowledges delivery only after the app has actually received the message through a realtime event or successful message fetch. A push notification being queued or accepted by FCM is not sufficient. If the recipient is offline, the message remains Sent until the app reconnects and acknowledges it.

Read acknowledgement remains tied to the existing read behavior: the conversation is open and the relevant messages have been presented as read, not merely fetched in the background. Cursor advancement must be monotonic so older asynchronous updates cannot move receipt state backwards.

### 6.4 Realtime synchronization

- Reuse the current chat invalidation/subscription conventions where possible.
- Publish or invalidate receipt changes so the sender's open conversation and conversation list update without polling.
- Presence subscriptions must be scoped to the currently relevant friend set and cleaned up on selection/auth changes.
- Avoid one subscription per message.
- Reconcile missed realtime events with the existing message-page fetch and cursor state after reconnect.

### 6.5 Database security and migration

The implementation requires an additive migration (or migrations) for the delivered cursor and persisted last-seen storage/RPC, plus authorization policies for presence access.

Before writing SQL, inspect the live migration history and current schema. The migration must:

- Preserve existing read cursor semantics and existing rows.
- Be safe to apply to an already-populated production database.
- Enforce friendship checks in server-side RPCs/RLS.
- Prevent users from advancing another user's delivery/read cursor.
- Validate that cursor message IDs belong to the same conversation.
- Avoid exposing presence records to non-friends.
- Include appropriate indexes only where query plans justify them.

Do not rewrite existing message data or reset existing read state.

## 7. UX acceptance criteria

1. Tapping an existing conversation opens its shell without waiting for a network round trip.
2. Cached messages appear immediately when available; remote updates merge without duplicates or order regressions.
3. Tapping a new friend's row opens a pending conversation shell immediately while the conversation RPC runs.
4. Rapidly switching between friends never displays messages from the previously selected friend in the new conversation.
5. A friend sees **Active now** while the other friend has an active foreground Presence session.
6. When the friend goes offline, the status changes to a best-effort last-seen value; stale online state must expire.
7. A non-friend cannot read another user's presence or last-seen data by calling Supabase directly.
8. The sender sees one grey tick after persistence, two grey ticks after recipient-app acknowledgement, and two blue ticks after the read cursor advances.
9. Reconnects and duplicate acknowledgements do not regress or corrupt receipt state.
10. Existing message send/delete, unread counts, read tracking, push notifications, friend restrictions, and location-sharing chat actions continue to work.

## 8. Constraints and implementation calls

- Keep `main` as the canonical source branch; do not commit feature implementation directly to `main`.
- Build the feature on an isolated feature branch based on the latest `main`, then propose it for review/merge through a pull request.
- The permanent Android APK branch remains `android-apk-test-v2`; it is not the development branch for this feature.
- Do not modify Firebase/FCM delivery behavior unless a specific integration change is proven necessary.
- Do not add a new dependency unless the existing Supabase client cannot support the required behavior.
- Keep existing TypeScript service and hook boundaries unless the implementation inspection demonstrates a better established project pattern.
- Any schema change must include generated TypeScript database types and migration tests/verification.

## 9. Builder decisions

The implementation engineer may choose exact heartbeat cadence, presence subscription batching, and the most suitable server-side policy/RPC shape after inspecting current Supabase configuration and migrations. These choices must satisfy the security, write-volume, and stale-presence requirements above.

The implementation engineer must verify the exact message ordering semantics before defining cursor comparison. If timestamp ordering can collide, use the existing stable message ordering tuple (timestamp plus message ID) or an equivalent server-defined ordering.

## 10. Verification

The implementation is not complete until:

- Unit tests cover immediate navigation state, stale-request suppression, chronological merge, monotonic cursor comparison, and receipt-state derivation.
- SQL/RLS checks prove non-friends cannot access presence or mutate another participant's cursors.
- Integration tests cover two authenticated friend accounts, including online/offline transitions, delivery, read receipts, reconnects, and duplicate acknowledgements.
- Existing chat and push notification test suites pass.
- Android foreground/background lifecycle behavior is checked on a real device or a representative Android test environment.
- The final pull request documents tests actually run and any unverified device-specific behavior.
