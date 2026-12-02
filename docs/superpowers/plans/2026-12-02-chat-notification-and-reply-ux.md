# Chat notification and reply UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver conversation-aware Android notifications, grouped chat previews, message copy, and reply-to-original navigation.

**Architecture:** Keep chat push events data-only and handle them in the existing native Firebase service, using the existing WaylinePush Capacitor bridge for active-chat state. Keep message copy and quote navigation inside ConversationScreen, using the existing paginated chat hook.

**Tech Stack:** React 19, TypeScript, Capacitor 8, Kotlin, Firebase Cloud Messaging, AndroidX NotificationCompat, Supabase Edge Functions.

**Spec:** `docs/superpowers/specs/2026-12-02-chat-notification-and-reply-ux-design.md`

## Global Constraints
- No changes to `main` or `android-apk-test-v2` until explicit user approval.
- No database migration or new runtime dependency.
- Preserve friend-only chat access, existing receipts, non-chat push events, and current lock-screen preview behavior.
- Keep grouped message history to eight messages per conversation and expire entries older than 24 hours.

## Review Focus
- A stale active-conversation value must not suppress a background notification; test the native foreground gate and clear-on-background path.
- A dismissed notification must not resurrect stale messages; reset history when no active notification exists.
- Two different conversations must not overwrite one another; use stable per-conversation notification IDs and pending-intent request codes.
- Older-page loading must not jump to the wrong reply target; select by exact message ID and stop at exhausted history.
- Clipboard API denial must not crash or break the conversation; verify fallback and visible failure handling.

---

### Task 1: Native conversation-aware grouped notifications

**Files:**
- Modify: `supabase/functions/send-push-notification/index.ts`
- Modify: `android/app/src/main/java/com/wayline/gps/notifications/WaylineFirebaseMessagingService.kt`
- Modify: `android/app/src/main/java/com/wayline/gps/notifications/WaylinePushPlugin.kt`
- Modify: `src/services/notifications/androidPushRegistration.ts`
- Modify: `src/hooks/useChat.ts`

**Interfaces:**
- Produces native `WaylinePush.setActiveConversation({ conversationId: string | null })`.
- TypeScript helper: `setActiveAndroidChatConversation(conversationId: string | null): Promise<void>`.

- [ ] Send chat message FCM events as data-only; leave friend and location events unchanged.
- [ ] Render one native notification per conversation, accumulating up to eight messages in MessagingStyle.
- [ ] Suppress only when app foreground state and active conversation ID both match.
- [ ] Clear active conversation on route/visibility change and clear preview history when chat opens or prior notification was dismissed.
- [ ] Preserve sender name, tap routing, notification sound/channel, and lock-screen visibility.
- [ ] Validate with Android build and a two-device test matrix.

### Task 2: Copy message action

**Files:**
- Modify: `src/features/chat/ConversationScreen.tsx`

**Interfaces:**
- Add Copy action to the existing message action row; preserve Reply, For me, and For both.
- Clipboard failure is shown through the existing conversation alert area.

- [ ] Copy exact message body using Clipboard API with legacy fallback.
- [ ] Verify Copy closes the action menu and does not change message state.
- [ ] Verify clipboard denial produces a visible error and leaves the conversation usable.

### Task 3: Navigate to original message from reply quote

**Files:**
- Modify: `src/features/chat/ConversationScreen.tsx`
- Consume existing: `onLoadOlder(): Promise<void>`, `messages`, `hasMoreMessages`, and `isLoadingOlder`.

- [ ] Make each reply quote an accessible button keyed to `replyToMessageId`.
- [ ] Scroll directly when the target message is already loaded.
- [ ] Otherwise load older pages sequentially until the exact target ID appears or history is exhausted.
- [ ] Center and briefly highlight the original message; show a clear unavailable message if the target is absent after history exhaustion.

### Task 4: Verification and release handoff

**Files:**
- Review all changes in Tasks 1–3.

- [ ] Run TypeScript validation, all existing tests, and production web build through CI.
- [ ] Run Android JVM tests and build debug + signed release APK through the repository workflow.
- [ ] Review the complete branch diff for regressions in chat, push, permissions, lock-screen visibility, and GPS.
- [ ] Open a PR targeting `main`; do not merge until the user approves.
- [ ] After approval and merge, create a separate PR syncing `main` into `android-apk-test-v2`, then build the APK from that permanent branch.
