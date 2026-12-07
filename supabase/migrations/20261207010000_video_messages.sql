-- Video messaging support: additive schema extension on public.messages, private Storage bucket
-- with strict participant RLS policies, idempotent send_video_message RPC, and
-- push/list compatibility while preserving voice messaging untouched.

-- 1. Extend public.messages cleanly to allow 'video' alongside 'text' and 'voice'.
alter table public.messages
  drop constraint if exists messages_type_check,
  drop constraint if exists messages_voice_integrity_check,
  drop constraint if exists messages_media_integrity_check;

alter table public.messages
  add constraint messages_type_check
    check (message_type in ('text', 'voice', 'video')),
  add constraint messages_media_integrity_check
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
      or (
        message_type = 'video'
        and media_path is not null
        and (media_path collate "C") ~ ('^' || conversation_id::text || '/' || sender_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|webm|mov)$')
        and media_mime_type in ('video/mp4', 'video/webm', 'video/quicktime')
        and media_duration_ms between 1 and 120000
        and media_size_bytes between 1 and 26214400
        and media_waveform is null
      )
    );

-- 2. Private Supabase Storage bucket for video messages (no public URLs).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-video-messages',
  'chat-video-messages',
  false,
  26214400,
  array['video/mp4', 'video/webm', 'video/quicktime']
)
on conflict (id) do update
  set public = false,
      file_size_limit = 26214400,
      allowed_mime_types = array['video/mp4', 'video/webm', 'video/quicktime'];

-- 3. Path/participant authorization helpers for video storage.objects RLS.
create or replace function public.can_upload_video_media_object(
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
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|webm|mov)$' then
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

revoke all on function public.can_upload_video_media_object(text, uuid) from public, anon;
grant execute on function public.can_upload_video_media_object(text, uuid) to authenticated;

create or replace function public.can_read_video_media_object(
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
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|webm|mov)$' then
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
      and m.message_type = 'video'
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

revoke all on function public.can_read_video_media_object(text) from public, anon;
grant execute on function public.can_read_video_media_object(text) to authenticated;

drop policy if exists video_messages_select_participants on storage.objects;
create policy video_messages_select_participants
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'chat-video-messages'
    and public.can_read_video_media_object(name)
  );

drop policy if exists video_messages_insert_authorized_sender on storage.objects;
create policy video_messages_insert_authorized_sender
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'chat-video-messages'
    and public.can_upload_video_media_object(name, owner)
  );

drop policy if exists video_messages_delete_sender on storage.objects;
create policy video_messages_delete_sender
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'chat-video-messages'
    and owner = (select auth.uid())
    and (select public.is_verified_profile_owner())
  );

-- 4. Server-verified idempotent RPC to commit a video message after private storage upload.
create or replace function public.send_video_message(
  p_conversation_id uuid,
  p_media_path text,
  p_media_mime_type text,
  p_media_duration_ms integer,
  p_media_size_bytes integer,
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
  if (v_clean_path collate "C") !~ ('^' || p_conversation_id::text || '/' || v_uid::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|webm|mov)$') then
    raise exception using errcode = '22023', message = 'Invalid video media path.';
  end if;

  v_clean_mime := pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(p_media_mime_type, '')), ';', 1));
  if v_clean_mime not in ('video/mp4', 'video/webm', 'video/quicktime') then
    raise exception using errcode = '22023', message = 'Unsupported video format.';
  end if;

  if p_media_duration_ms is null or p_media_duration_ms < 1 or p_media_duration_ms > 120000 then
    raise exception using errcode = '23514', message = 'Video message duration must be between 1ms and 2 minutes.';
  end if;

  if p_media_size_bytes is null or p_media_size_bytes < 1 or p_media_size_bytes > 26214400 then
    raise exception using errcode = '23514', message = 'Video message size exceeds the 25 MB limit.';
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

  -- Idempotent return if this exact uploaded video object was already committed.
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

  -- Verify the private video object actually exists in storage and belongs to caller.
  select
    nullif(o.metadata->>'size', '')::bigint,
    pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(o.metadata->>'mimetype', '')), ';', 1))
  into v_storage_size, v_storage_mime
  from storage.objects as o
  where o.bucket_id = 'chat-video-messages'
    and o.name = v_clean_path
    and o.owner = v_uid;

  if not found then
    raise exception using errcode = 'P0002', message = 'Uploaded video recording was not found.';
  end if;

  if v_storage_size is not null and (v_storage_size < 1 or v_storage_size > 26214400) then
    raise exception using errcode = '23514', message = 'Uploaded video recording exceeds size limits.';
  end if;

  if v_storage_mime is not null and v_storage_mime <> '' and v_storage_mime not in ('video/mp4', 'video/webm', 'video/quicktime') then
    raise exception using errcode = '22023', message = 'Uploaded video recording has an unsupported MIME type.';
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
    'Video message',
    p_reply_to_message_id,
    'video',
    v_clean_path,
    v_verified_mime,
    p_media_duration_ms,
    v_verified_size,
    null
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

revoke all on function public.send_video_message(uuid, text, text, integer, integer, uuid) from public, anon;
grant execute on function public.send_video_message(uuid, text, text, integer, integer, uuid) to authenticated;
