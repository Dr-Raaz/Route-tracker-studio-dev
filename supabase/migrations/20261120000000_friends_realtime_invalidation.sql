-- Additive migration: emit metadata-only Realtime invalidation events on the
-- existing private user:<uid> topic when friend requests or friendships change.
-- Leaves earlier migrations and RPC logic intact.

create or replace function public.broadcast_friend_request_invalidation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_payload jsonb;
begin
  if tg_op = 'INSERT' then
    v_kind := 'friend_request_created';
  elsif tg_op = 'UPDATE' and old.status is distinct from new.status then
    v_kind := 'friend_request_updated';
  else
    return new;
  end if;

  -- Invalidation-only payload: never include usernames, message bodies, or GPS coordinates.
  v_payload := pg_catalog.jsonb_build_object(
    'kind', v_kind,
    'request_id', new.id::text
  );

  perform realtime.send(
    payload => v_payload,
    event => 'friend_invalidation',
    topic => 'user:' || new.recipient_id::text,
    private => true
  );

  perform realtime.send(
    payload => v_payload,
    event => 'friend_invalidation',
    topic => 'user:' || new.sender_id::text,
    private => true
  );

  return new;
end;
$$;

revoke all on function public.broadcast_friend_request_invalidation() from public, anon, authenticated;

create trigger friend_requests_realtime_invalidation
  after insert or update on public.friend_requests
  for each row
  execute function public.broadcast_friend_request_invalidation();

create or replace function public.broadcast_friendship_removed_invalidation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
begin
  v_payload := pg_catalog.jsonb_build_object(
    'kind', 'friendship_removed',
    'request_id', old.id::text
  );

  perform realtime.send(
    payload => v_payload,
    event => 'friend_invalidation',
    topic => 'user:' || old.user_low::text,
    private => true
  );

  perform realtime.send(
    payload => v_payload,
    event => 'friend_invalidation',
    topic => 'user:' || old.user_high::text,
    private => true
  );

  return old;
end;
$$;

revoke all on function public.broadcast_friendship_removed_invalidation() from public, anon, authenticated;

create trigger friendships_realtime_invalidation
  after delete on public.friendships
  for each row
  execute function public.broadcast_friendship_removed_invalidation();
