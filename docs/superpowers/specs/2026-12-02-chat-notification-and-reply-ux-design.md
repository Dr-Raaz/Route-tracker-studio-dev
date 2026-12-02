# Chat notification and reply UX design

## Intent
Improve chat usability without changing message persistence, friend permissions, GPS tracking, or existing non-chat push events.

## Goals
- Suppress an incoming chat notification only when the app is foregrounded and that exact conversation is currently visible.
- Keep notifications from other conversations visible, including while the app is in another screen.
- Replace per-message notification spam with one notification per conversation, containing a bounded recent message history.
- Preserve the existing lock-screen preview behavior and sender-name resolution.
- Add a Copy action alongside Reply and Delete.
- Make a reply quote jump to its original message, loading older pages as needed and highlighting the target.

## Non-goals
- No database schema or message RPC changes.
- No changes to friend-only authorization, delivery/read receipts, message deletion, push device registration, location-sharing notifications, or GPS tracking.
- No notification grouping across different conversations.

## Constraints
- `main` remains canonical; implementation is isolated on `feat/chat-notification-and-reply-ux`.
- The permanent APK branch is not changed until the user approves merging the feature to main and then syncing main into the APK branch.
- Chat message push payloads must be data-only so Android can make the active-conversation decision before displaying a notification.
- Friend-request and location-request push payloads retain their existing notification payload behavior.
- Notification previews remain visible on the lock screen, matching the current app behavior.
- No new runtime dependencies.

## Approaches considered
1. Keep FCM notification payloads and rely on a stable notification tag. Rejected: the operating system renders background notifications before app code can decide whether the same conversation is open, and a tag replaces rather than accumulates message content.
2. Send data-only chat messages and render them in the existing native Firebase Messaging Service. Chosen: the service can inspect foreground/active-conversation state, maintain bounded per-conversation message history, and update one stable notification ID with MessagingStyle. Other event types keep their current FCM path.
3. Move all notifications to JavaScript/local notifications. Rejected: it would make background delivery and lock-screen reliability more fragile and unnecessarily change existing notification flows.

## Design decisions
- The chat hook informs the native WaylinePush plugin of the visible conversation. The native service suppresses only if Android reports the app foreground and the conversation ID matches.
- Leaving the chat or backgrounding the app clears the active conversation state. The native foreground check remains a second guard against stale state.
- Chat notification history is stored locally per conversation, capped at eight recent messages, and expired after 24 hours. Opening the conversation clears that history and its notification. Dismissing a notification starts a fresh batch next time.
- The notification ID and pending-intent request code are stable per conversation. NotificationCompat MessagingStyle provides the expandable accumulated view.
- Copy uses the WebView Clipboard API with a legacy document-copy fallback; failure is surfaced without affecting chat state.
- Reply quote navigation first checks loaded messages, then requests older pages until the target is found or history is exhausted. The target is centered and briefly highlighted.

## Acceptance criteria
- A message from the currently visible chat produces no notification while the app is foregrounded.
- A message from another chat produces a notification even if the app is foregrounded elsewhere.
- Background messages still notify.
- Two or more messages from one conversation update one notification and show the recent accumulated messages; another conversation gets a separate notification.
- Friend-request and location-request notifications keep their existing behavior.
- Copy copies the exact message body and leaves Reply/Delete available.
- Tapping a reply quote jumps to the referenced original message, including when it requires older-page loading.
- Existing TypeScript validation, unit tests, Android build, and Android unit tests pass.
