-- Fix PL/pgSQL OUT-column ambiguity (SQLSTATE 42702) in public.get_or_create_conversation(uuid).
-- RETURNS TABLE declares an output column named `conversation_id`, which collides with
-- `on conflict (conversation_id, user_id) do nothing`. Use the named primary-key constraint
-- `conversation_participants_pkey` while preserving all existing auth, Family/friend authorization,
-- canonical pair locking, and return columns.

create or replace function public.get_or_create_conversation(target_user_id uuid)
returns table (
  conversation_id uuid,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  is_friend boolean,
  created_at timestamptz,
  last_message_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_caller_id uuid;
  v_low uuid;
  v_high uuid;
  v_now timestamptz;
  v_is_friend boolean;
  v_is_family boolean;
  v_target record;
  v_conv public.conversations%rowtype;
begin
  v_caller_id := (select auth.uid());
  if v_caller_id is null
     or not (select public.is_verified_profile_owner())
     or not exists (
       select 1
       from public.profiles as caller_profile
       where caller_profile.user_id = v_caller_id
     ) then
    raise exception using
      errcode = '42501',
      message = 'A verified account with a completed profile is required for messaging.';
  end if;

  if target_user_id is null or target_user_id = v_caller_id then
    raise exception using
      errcode = '22023',
      message = 'A valid friend or Family user ID is required to open a conversation.';
  end if;

  select p.user_id, p.username, p.display_name
  into v_target
  from public.profiles as p
  where p.user_id = target_user_id;

  if not found then
    raise exception using
      errcode = 'P0002',
      message = 'Target user profile not found.';
  end if;

  v_low := least(v_caller_id, target_user_id);
  v_high := greatest(v_caller_id, target_user_id);

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_low::text || ':' || v_high::text, 0)
  );

  v_is_friend := exists (
    select 1
    from public.friendships as f
    where f.user_low = v_low
      and f.user_high = v_high
  );
  v_is_family := public.is_active_family_pair(v_low, v_high);

  select c.*
  into v_conv
  from public.conversations as c
  where c.user_low = v_low
    and c.user_high = v_high;

  v_now := pg_catalog.now();

  if not found then
    if not v_is_friend and not v_is_family then
      raise exception using
        errcode = '42501',
        message = 'You can only start conversations with active friends or Family members.';
    end if;

    insert into public.conversations (user_low, user_high, created_at, updated_at)
    values (v_low, v_high, v_now, v_now)
    returning * into v_conv;
  end if;

  insert into public.conversation_participants (conversation_id, user_id, created_at, updated_at)
  values
    (v_conv.id, v_low, v_now, v_now),
    (v_conv.id, v_high, v_now, v_now)
  on conflict on constraint conversation_participants_pkey do nothing;

  return query
  select
    v_conv.id,
    v_target.user_id,
    v_target.username,
    v_target.display_name,
    v_is_friend,
    v_conv.created_at,
    v_conv.last_message_at;
end;
$$;

revoke all on function public.get_or_create_conversation(uuid) from public, anon;
grant execute on function public.get_or_create_conversation(uuid) to authenticated;
