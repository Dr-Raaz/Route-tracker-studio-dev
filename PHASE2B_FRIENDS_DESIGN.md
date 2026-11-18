# Phase 2B: Friends System & Future Chat Compatibility Note

## Implemented Friends Database Foundation

Migration `supabase/migrations/20261118000000_friends_system.sql` adds:

- `public.friend_requests`: directed request records (`pending`, `accepted`, `declined`, `canceled`), `sender_id <> recipient_id` check, `responded_at` consistency check, and a unique partial index over `(least(sender_id, recipient_id), greatest(sender_id, recipient_id)) where status = 'pending'` to block duplicate and simultaneous crossed pending requests.
- `public.friendships`: canonical friend pairs (`user_low < user_high`, unique `(user_low, user_high)`), created atomically inside `respond_friend_request(..., 'accept')`.
- `public.username_lookup_events`: internal per-caller search audit table with RLS enabled and all client privileges revoked.
- Hardened `SECURITY DEFINER` RPCs (`set search_path = ''`, caller confirmed via `auth.uid()`, `public.is_verified_profile_owner()`, and an existing `public.profiles` row):
  - `lookup_profile_by_username(candidate_username)` (25 searches / 60s per caller protected by per-caller `pg_advisory_xact_lock`)
  - `send_friend_request(target_user_id)` (canonical pair `pg_advisory_xact_lock`, no silent acceptance of crossed requests)
  - `respond_friend_request(request_id, decision)` (pair lock + `FOR UPDATE`, recipient-only `accept`/`decline`, sender-only `cancel`, atomic friendship insert)
  - `list_friend_requests()`
  - `list_friends()`
  - `remove_friend(target_user_id)`

`public.profiles` and its existing RLS policies remain untouched.

## Database Design Implications for Future Chat (Phase 2C)

1. **Decouple conversations from `public.friendships` lifetime:**
   - Future `conversations` must key on canonical profile IDs `(user_low, user_high)` referencing `public.profiles(user_id)` — **never** `friendships(id) ON DELETE CASCADE`.
   - Deleting a row in `friendships` (`remove_friend`) will therefore never erase or cascade-delete conversations or messages, and refriending creates a new `friendships` row without altering prior conversation history.
2. **Separate read access from send authorization:**
   - Existing conversations and messages must remain readable (`SELECT`) by participants even after unfriending.
   - Only creating new conversations or inserting new messages (`INSERT`) should enforce an active `public.friendships` row (unless business rules require an existing thread to become read-only while unfriended, which is cleanly enforced by checking `public.friendships` in `INSERT` RLS / send RPCs while allowing `SELECT` for conversation participants).
3. **Permanent per-user vs. mutual deletion semantics:**
   - Because *"deletion for one user must not remove content belonging to the other user"* while *"deletion for both means actual permanent deletion"* (not merely hiding UI rows), Phase 2C will need explicit ownership/copy or reference-counted deletion state:
     - **Option A (per-participant mailbox/visibility state + physical GC):** Maintain per-user participant rows (`conversation_participants`: `user_id`, `deleted_before_at`, `active`) and per-message exclusion/ownership (`message_deletions` or two-owner visibility bits), where deleting *for me* revokes/clears only the caller's side (and a trigger/RPC physically `DELETE`s any `message` or `conversation` once both participants have deleted it), while deleting *for both* immediately executes physical `DELETE FROM public.messages` / `DELETE FROM public.conversations`.
     - **Option B (per-user message/conversation rows):** Store a separate copy per participant so "delete for me" executes an immediate physical `DELETE` on the caller's own row and "delete for both" executes physical `DELETE` on both copies in one `SECURITY DEFINER` transaction.
   - Phase 2B leaves `friendships` free of foreign keys or triggers from Chat so either Phase 2C model can be implemented cleanly without modifying `profiles`, `friend_requests`, or `friendships`.
