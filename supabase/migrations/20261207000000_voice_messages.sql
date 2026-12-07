-- Voice messaging support: additive schema on public.messages, private Storage bucket
-- with strict participant RLS policies, idempotent send_voice_message RPC, and
-- extended list_messages_v2 / list_conversations_v2 projections.

-- 1. Extend public.messages cleanly while keeping text-message defaults and constraints intact.
alter table public.messages
  add column if not exists message_type text not null default 'text',
  add column if not exists media_path text,
  add column if not exists media_mime_type text,
  add column if not exists media_duration_ms integer,
  add column if not exists media_size_bytes integer,
  add column if not exists media_waveform jsonb;

alter table public.messages
  drop constraint if exists messages_type_check,
  drop constraint if exists messages_voice_integrity_check;

alter table public.messages
  add constraint messages_type_check
    check (message_type in ('text', 'voice')),
  add constraint messages_voice_integrity_check
    check (
      (
        message_type = 'text'
        and media_path is null
        and media_mime_type is null
        and media_duration_ms is null
        and media_size_bytes is null
        and media_waveform is null
      )
      or (
        message_type = 'voice'
        and media_path is not null
        and (media_path collate "C") ~ ('^' || conversation_id::text || '/' || sender_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(m4a|mp4|aac|webm|ogg)$')
        and media_mime_type in ('audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg')
        and media_duration_ms between 1 and 300000
        and media_size_bytes between 1 and 10485760
        and (
          media_waveform is null
          or (
            pg_catalog.jsonb_typeof(media_waveform) = 'array'
            and pg_catalog.jsonb_array_length(media_waveform) between 1 and 64
          )
        )
      )
    );

create unique index if not exists messages_voice_media_path_unique_idx
  on public.messages (conversation_id, sender_id, media_path)
  where media_path is not null;

-- Ensure Edge Functions using service_role can read message_type cleanly.
grant select on table public.messages to service_role;

-- 2. Private Supabase Storage bucket for voice recordings (no public URLs).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-voice-messages',
  'chat-voice-messages',
  false,
  10485760,
  array['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 10485760,
      allowed_mime_types = array['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg'];

-- 3. Path/participant authorization helpers for storage.objects RLS.
create or replace function public.try_parse_uuid(p_value text)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_value is null or p_value = '' then
    return null;
  end if;
  return p_value::uuid;
exception
  when invalid_text_representation then
    return null;
end;
$$;

revoke all on function public.try_parse_uuid(text) from public, anon, authenticated;

create or replace function public.can_upload_voice_media_object(
  p_object_name text,
  p_owner uuid
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_parts text[];
  v_conv_id uuid;
  v_sender_id uuid;
  v_conv public.conversations%rowtype;
begin
  if v_uid is null
     or p_owner is null
     or p_owner <> v_uid
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    return false;
  end if;

  if p_object_name is null
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(m4a|mp4|aac|webm|ogg)$' then
    return false;
  end if;

  v_parts := pg_catalog.string_to_array(p_object_name, '/');
  if pg_catalog.array_length(v_parts, 1) <> 3 then
    return false;
  end if;

  v_conv_id := public.try_parse_uuid(v_parts[1]);
  v_sender_id := public.try_parse_uuid(v_parts[2]);

  if v_conv_id is null or v_sender_id is null or v_sender_id <> v_uid then
    return false;
  end if;

  select c.* into v_conv
  from public.conversations as c
  where c.id = v_conv_id;

  if not found then
    return false;
  end if;

  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    return false;
  end if;

  return public.is_chat_authorized_pair(v_conv.user_low, v_conv.user_high);
end;
$$;

revoke all on function public.can_upload_voice_media_object(text, uuid) from public, anon;
grant execute on function public.can_upload_voice_media_object(text, uuid) to authenticated;

create or replace function public.can_read_voice_media_object(
  p_object_name text
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_parts text[];
  v_conv_id uuid;
  v_sender_id uuid;
  v_conv public.conversations%rowtype;
  v_hidden_before timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    return false;
  end if;

  if p_object_name is null
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(m4a|mp4|aac|webm|ogg)$' then
    return false;
  end if;

  v_parts := pg_catalog.string_to_array(p_object_name, '/');
  if pg_catalog.array_length(v_parts, 1) <> 3 then
    return false;
  end if;

  v_conv_id := public.try_parse_uuid(v_parts[1]);
  v_sender_id := public.try_parse_uuid(v_parts[2]);
  if v_conv_id is null or v_sender_id is null then
    return false;
  end if;

  select c.* into v_conv
  from public.conversations as c
  where c.id = v_conv_id;

  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    return false;
  end if;

  -- Sender can inspect/retry their own uploaded object within their conversation path.
  if v_sender_id = v_uid then
    return true;
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state as s
  where s.conversation_id = v_conv_id
    and s.user_id = v_uid;

  return exists (
    select 1
    from public.messages as m
    where m.conversation_id = v_conv_id
      and m.message_type = 'voice'
      and m.media_path = p_object_name
      and (v_hidden_before is null or m.created_at > v_hidden_before)
      and not exists (
        select 1
        from public.message_user_deletions as d
        where d.message_id = m.id
          and d.user_id = v_uid
      )
  );
end;
$$;

revoke all on function public.can_read_voice_media_object(text) from public, anon;
grant execute on function public.can_read_voice_media_object(text) to authenticated;

drop policy if exists voice_messages_select_participants on storage.objects;
create policy voice_messages_select_participants
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'chat-voice-messages'
    and public.can_read_voice_media_object(name)
  );

drop policy if exists voice_messages_insert_authorized_sender on storage.objects;
create policy voice_messages_insert_authorized_sender
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'chat-voice-messages'
    and public.can_upload_voice_media_object(name, owner)
  );

drop policy if exists voice_messages_delete_sender on storage.objects;
create policy voice_messages_delete_sender
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'chat-voice-messages'
    and owner = (select auth.uid())
    and (select public.is_verified_profile_owner())
  );

-- 4. Server-verified idempotent RPC to commit a voice message after private storage upload.
create or replace function public.send_voice_message(
  p_conversation_id uuid,
  p_media_path text,
  p_media_mime_type text,
  p_media_duration_ms integer,
  p_media_size_bytes integer,
  p_media_waveform jsonb default null,
  p_reply_to_message_id uuid default null
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz,
  reply_to_message_id uuid,
  reply_body text,
  reply_sender_id uuid,
  message_type text,
  media_path text,
  media_mime_type text,
  media_duration_ms integer,
  media_size_bytes integer,
  media_waveform jsonb
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_msg public.messages%rowtype;
  v_clean_path text;
  v_clean_mime text;
  v_storage_size bigint;
  v_storage_mime text;
  v_verified_size integer;
  v_verified_mime text;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_conversation_id is null then
    raise exception using errcode = '22023', message = 'Conversation ID is required.';
  end if;

  v_clean_path := pg_catalog.btrim(coalesce(p_media_path, ''));
  if (v_clean_path collate "C") !~ ('^' || p_conversation_id::text || '/' || v_uid::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(m4a|mp4|aac|webm|ogg)$') then
    raise exception using errcode = '22023', message = 'Invalid voice media path.';
  end if;

  v_clean_mime := pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(p_media_mime_type, '')), ';', 1));
  if v_clean_mime not in ('audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg') then
    raise exception using errcode = '22023', message = 'Unsupported voice audio format.';
  end if;

  if p_media_duration_ms is null or p_media_duration_ms < 1 or p_media_duration_ms > 300000 then
    raise exception using errcode = '23514', message = 'Voice message duration must be between 1ms and 5 minutes.';
  end if;

  if p_media_size_bytes is null or p_media_size_bytes < 1 or p_media_size_bytes > 10485760 then
    raise exception using errcode = '23514', message = 'Voice message size exceeds the 10 MB limit.';
  end if;

  if p_media_waveform is not null then
    if pg_catalog.jsonb_typeof(p_media_waveform) <> 'array'
       or pg_catalog.jsonb_array_length(p_media_waveform) < 1
       or pg_catalog.jsonb_array_length(p_media_waveform) > 64 then
      raise exception using errcode = '22023', message = 'Invalid voice waveform metadata.';
    end if;
  end if;

  select c.* into v_conv from public.conversations as c where c.id = p_conversation_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );

  select c.* into v_conv from public.conversations as c where c.id = p_conversation_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;

  if not public.is_chat_authorized_pair(v_conv.user_low, v_conv.user_high) then
    raise exception using errcode = '42501', message = 'You can only send messages to active friends or Family members.';
  end if;

  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages as r
    where r.id = p_reply_to_message_id
      and r.conversation_id = p_conversation_id
  ) then
    raise exception using errcode = '22023', message = 'The message being replied to is unavailable.';
  end if;

  -- Idempotent return if this exact uploaded voice object was already committed.
  select m.* into v_msg
  from public.messages as m
  where m.conversation_id = p_conversation_id
    and m.sender_id = v_uid
    and m.media_path = v_clean_path;

  if found then
    return query
    select
      v_msg.id,
      v_msg.conversation_id,
      v_msg.sender_id,
      v_msg.body,
      v_msg.created_at,
      v_msg.reply_to_message_id,
      r.body,
      r.sender_id,
      v_msg.message_type,
      v_msg.media_path,
      v_msg.media_mime_type,
      v_msg.media_duration_ms,
      v_msg.media_size_bytes,
      v_msg.media_waveform
    from (select 1) as x
    left join public.messages as r on r.id = v_msg.reply_to_message_id;
    return;
  end if;

  -- Verify the private audio object actually exists in storage and belongs to caller.
  select
    nullif(o.metadata->>'size', '')::bigint,
    pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(o.metadata->>'mimetype', '')), ';', 1))
  into v_storage_size, v_storage_mime
  from storage.objects as o
  where o.bucket_id = 'chat-voice-messages'
    and o.name = v_clean_path
    and o.owner = v_uid;

  if not found then
    raise exception using errcode = 'P0002', message = 'Uploaded voice recording was not found.';
  end if;

  if v_storage_size is not null and (v_storage_size < 1 or v_storage_size > 10485760) then
    raise exception using errcode = '23514', message = 'Uploaded voice recording exceeds size limits.';
  end if;

  if v_storage_mime is not null and v_storage_mime <> '' and v_storage_mime not in ('audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg') then
    raise exception using errcode = '22023', message = 'Uploaded voice recording has an unsupported audio MIME type.';
  end if;

  v_verified_size := coalesce(v_storage_size::integer, p_media_size_bytes);
  v_verified_mime := case
    when v_storage_mime is not null and v_storage_mime <> '' then v_storage_mime
    else v_clean_mime
  end;

  insert into public.messages (
    conversation_id,
    sender_id,
    body,
    reply_to_message_id,
    message_type,
    media_path,
    media_mime_type,
    media_duration_ms,
    media_size_bytes,
    media_waveform
  )
  values (
    p_conversation_id,
    v_uid,
    'Voice message',
    p_reply_to_message_id,
    'voice',
    v_clean_path,
    v_verified_mime,
    p_media_duration_ms,
    v_verified_size,
    p_media_waveform
  )
  returning * into v_msg;

  update public.conversations as c
    set last_message_id = v_msg.id,
        last_message_at = v_msg.created_at,
        updated_at = v_msg.created_at
    where c.id = p_conversation_id;

  insert into public.conversation_participants (
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
  values (
    p_conversation_id, v_uid, v_msg.created_at, v_msg.id, v_msg.created_at, v_msg.created_at
  )
  on conflict on constraint conversation_participants_pkey
  do update set
    last_read_at = excluded.last_read_at,
    last_read_message_id = excluded.last_read_message_id,
    updated_at = excluded.updated_at;

  insert into public.conversation_user_state (conversation_id, user_id, hidden_before)
    values (p_conversation_id, v_uid, null)
    on conflict on constraint conversation_user_state_pkey do nothing;

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'message_created',
      'conversation_id', p_conversation_id::text,
      'message_id', v_msg.id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_peer::text,
    private := true
  );

  perform realtime.send(
    payload := pg_catalog.jsonb_build_object(
      'kind', 'message_created',
      'conversation_id', p_conversation_id::text,
      'message_id', v_msg.id::text
    ),
    event := 'chat_invalidation',
    topic := 'user:' || v_uid::text,
    private := true
  );

  return query
  select
    v_msg.id,
    v_msg.conversation_id,
    v_msg.sender_id,
    v_msg.body,
    v_msg.created_at,
    v_msg.reply_to_message_id,
    r.body,
    r.sender_id,
    v_msg.message_type,
    v_msg.media_path,
    v_msg.media_mime_type,
    v_msg.media_duration_ms,
    v_msg.media_size_bytes,
    v_msg.media_waveform
  from (select 1) as x
  left join public.messages as r on r.id = v_msg.reply_to_message_id;
end;
$$;

revoke all on function public.send_voice_message(uuid, text, text, integer, integer, jsonb, uuid) from public, anon;
grant execute on function public.send_voice_message(uuid, text, text, integer, integer, jsonb, uuid) to authenticated;

-- 5. Extend list_messages_v2 and list_conversations_v2 with voice metadata columns.
drop function if exists public.list_messages_v2(uuid, timestamptz, uuid, integer);
create function public.list_messages_v2(
  p_conversation_id uuid,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 50
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz,
  reply_to_message_id uuid,
  reply_body text,
  reply_sender_id uuid,
  delivery_state text,
  message_type text,
  media_path text,
  media_mime_type text,
  media_duration_ms integer,
  media_size_bytes integer,
  media_waveform jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_hidden_before timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;
  if p_conversation_id is null or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception using errcode = '22023', message = 'Invalid conversation or pagination cursor.';
  end if;

  select c.* into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then raise exception using errcode = 'P0002', message = 'Conversation not found.'; end if;
  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;
  select s.hidden_before into v_hidden_before
  from public.conversation_user_state s
  where s.conversation_id = p_conversation_id and s.user_id = v_uid;

  return query
  select
    m.id,
    m.conversation_id,
    m.sender_id,
    m.body,
    m.created_at,
    m.reply_to_message_id,
    case when rm.id is not null
      and not exists (select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid)
      and (v_hidden_before is null or rm.created_at > v_hidden_before)
      then rm.body else null end,
    case when rm.id is not null
      and not exists (select 1 from public.message_user_deletions rd where rd.message_id = rm.id and rd.user_id = v_uid)
      and (v_hidden_before is null or rm.created_at > v_hidden_before)
      then rm.sender_id else null end,
    case
      when m.sender_id <> v_uid then null
      when peer_cp.last_read_at is not null
        and ((peer_cp.last_read_message_id is null and m.created_at <= peer_cp.last_read_at)
          or (peer_cp.last_read_message_id is not null
            and (m.created_at, m.id) <= (peer_cp.last_read_at, peer_cp.last_read_message_id))) then 'read'
      when peer_cp.last_delivered_message_id is not null
        and (m.created_at, m.id) <= (peer_cp.last_delivered_at, peer_cp.last_delivered_message_id) then 'delivered'
      else 'sent'
    end,
    m.message_type,
    m.media_path,
    m.media_mime_type,
    m.media_duration_ms,
    m.media_size_bytes,
    m.media_waveform
  from public.messages m
  left join public.messages rm
    on rm.id = m.reply_to_message_id and rm.conversation_id = m.conversation_id
  left join public.conversation_participants peer_cp
    on peer_cp.conversation_id = m.conversation_id and peer_cp.user_id = v_peer
  where m.conversation_id = p_conversation_id
    and (v_hidden_before is null or m.created_at > v_hidden_before)
    and not exists (
      select 1 from public.message_user_deletions d
      where d.message_id = m.id and d.user_id = v_uid
    )
    and (p_before_created_at is null or (m.created_at, m.id) < (p_before_created_at, p_before_id))
  order by m.created_at desc, m.id desc
  limit least(greatest(coalesce(p_limit,50),1),100);
end;
$$;
revoke all on function public.list_messages_v2(uuid,timestamptz,uuid,integer) from public, anon;
grant execute on function public.list_messages_v2(uuid,timestamptz,uuid,integer) to authenticated;

drop function if exists public.list_conversations_v2();
create function public.list_conversations_v2()
returns table (
  conversation_id uuid,
  peer_user_id uuid,
  peer_username text,
  peer_display_name text,
  is_friend boolean,
  last_message_id uuid,
  last_message_sender_id uuid,
  last_message_body text,
  last_message_created_at timestamptz,
  last_read_at timestamptz,
  unread_count bigint,
  created_at timestamptz,
  muted_until timestamptz,
  last_message_type text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;
  return query
  select
    lc.conversation_id, lc.peer_user_id, lc.peer_username, lc.peer_display_name, lc.is_friend,
    lm.id, lm.sender_id, lm.body, lm.created_at, cp.last_read_at,
    (select count(*) from public.messages um
      where um.conversation_id = c.id and um.sender_id <> v_uid
        and (s.hidden_before is null or um.created_at > s.hidden_before)
        and not exists (select 1 from public.message_user_deletions ud where ud.message_id = um.id and ud.user_id = v_uid)
        and (cp.last_read_at is null
          or (cp.last_read_message_id is null and um.created_at > cp.last_read_at)
          or (cp.last_read_message_id is not null and (um.created_at,um.id) > (cp.last_read_at,cp.last_read_message_id)))
    ),
    lc.created_at, s.muted_until, lm.message_type
  from public.list_conversations() lc
  join public.conversations c on c.id = lc.conversation_id
  left join public.conversation_user_state s on s.conversation_id = c.id and s.user_id = v_uid
  left join public.conversation_participants cp on cp.conversation_id = c.id and cp.user_id = v_uid
  left join lateral (
    select m.id, m.sender_id, m.body, m.created_at, m.message_type
    from public.messages m
    where m.conversation_id = c.id
      and (s.hidden_before is null or m.created_at > s.hidden_before)
      and not exists (select 1 from public.message_user_deletions d where d.message_id = m.id and d.user_id = v_uid)
    order by m.created_at desc, m.id desc limit 1
  ) lm on true
  where s.hidden_before is null or exists (
    select 1 from public.messages vm where vm.conversation_id = c.id
      and vm.created_at > s.hidden_before
      and not exists (select 1 from public.message_user_deletions vd where vd.message_id = vm.id and vd.user_id = v_uid)
  )
  order by coalesce(lm.created_at, lc.created_at) desc, lc.conversation_id desc;
end;
$$;
revoke all on function public.list_conversations_v2() from public, anon;
grant execute on function public.list_conversations_v2() to authenticated;
