-- Telegram-style file & media attachment support:
-- 1. Additive schema columns on public.messages for attachment filenames, sizes, download confirmation,
--    and cloud expiration / deletion lifecycle while preserving existing text, voice, and video messages.
-- 2. Private Supabase Storage bucket 'chat-attachments' (25 MB cap, executable blocklist, participant RLS).
-- 3. Server-verified idempotent send_attachment_message RPC, confirm_attachment_download RPC (24h post-download
--    cloud deletion scheduling vs 30-day default retention), and service_role cleanup RPCs.
-- 4. Updated list_messages_v2 and list_conversations_v2 preserving all existing columns and semantics.

-- 1. Add attachment lifecycle & metadata columns to public.messages.
alter table public.messages
  add column if not exists file_name text,
  add column if not exists file_size_bytes bigint,
  add column if not exists downloaded_at timestamptz,
  add column if not exists cloud_deleted_at timestamptz,
  add column if not exists cloud_expires_at timestamptz;

create index if not exists idx_messages_attachment_cloud_expiry
  on public.messages (cloud_expires_at)
  where message_type in ('image', 'file') and cloud_deleted_at is null;

-- 2. Helper to validate attachment extensions and MIME types (reject executables & dangerous scripts).
create or replace function public.is_safe_attachment_type(
  p_extension text,
  p_mime_type text
)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_ext text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_extension, '')));
  v_mime text := pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(p_mime_type, '')), ';', 1));
begin
  if v_ext = '' or v_ext !~ '^[a-z0-9]{1,16}$' then
    return false;
  end if;

  if v_ext in (
    'apk', 'aab', 'apks', 'xapk',
    'exe', 'dll', 'sys', 'drv', 'ocx', 'cpl', 'scr', 'com', 'pif', 'msi', 'msp', 'mst',
    'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'vba', 'wsf', 'wsh', 'hta',
    'sh', 'bash', 'zsh', 'csh', 'ksh', 'fish', 'run', 'bin', 'elf', 'appimage',
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'jse',
    'jar', 'jad', 'class', 'war', 'ear',
    'deb', 'rpm', 'dmg', 'pkg', 'ipa', 'iso', 'img',
    'reg', 'inf', 'lnk', 'url', 'scf',
    'py', 'pyc', 'pyo', 'rb', 'pl', 'php', 'phtml', 'asp', 'aspx', 'jsp', 'wasm'
  ) then
    return false;
  end if;

  if v_mime = '' or v_mime in (
    'application/vnd.android.package-archive',
    'application/x-msdownload',
    'application/x-msdos-program',
    'application/x-executable',
    'application/x-dosexec',
    'application/x-msi',
    'application/x-bat',
    'application/x-csh',
    'application/x-sh',
    'application/x-shellscript',
    'text/x-shellscript',
    'text/x-sh',
    'application/javascript',
    'application/x-javascript',
    'text/javascript',
    'text/ecmascript',
    'application/ecmascript',
    'application/java-archive',
    'application/x-java-archive',
    'application/x-apple-diskimage',
    'application/x-debian-package',
    'application/x-redhat-package-manager',
    'text/x-python',
    'application/x-httpd-php',
    'application/wasm'
  ) then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.is_safe_attachment_type(text, text) from public, anon;
grant execute on function public.is_safe_attachment_type(text, text) to authenticated, service_role;

-- 3. Extend public.messages check constraints to support 'image' and 'file' attachments.
alter table public.messages
  drop constraint if exists messages_type_check,
  drop constraint if exists messages_media_integrity_check;

alter table public.messages
  add constraint messages_type_check
    check (message_type in ('text', 'voice', 'video', 'image', 'file')),
  add constraint messages_media_integrity_check
    check (
      (
        message_type = 'text'
        and media_path is null
        and media_mime_type is null
        and media_duration_ms is null
        and media_size_bytes is null
        and media_waveform is null
        and file_name is null
        and file_size_bytes is null
        and downloaded_at is null
        and cloud_deleted_at is null
        and cloud_expires_at is null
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
      or (
        message_type = 'image'
        and media_path is not null
        and (media_path collate "C") ~ ('^' || conversation_id::text || '/' || sender_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|gif|heic|heif|bmp|avif)$')
        and media_mime_type in (
          'image/jpeg', 'image/png', 'image/webp', 'image/gif',
          'image/heic', 'image/heif', 'image/bmp', 'image/avif'
        )
        and file_name is not null
        and pg_catalog.char_length(pg_catalog.btrim(file_name)) between 1 and 255
        and file_size_bytes between 1 and 26214400
        and media_size_bytes between 1 and 26214400
        and media_waveform is null
      )
      or (
        message_type = 'file'
        and media_path is not null
        and (media_path collate "C") ~ ('^' || conversation_id::text || '/' || sender_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,16}$')
        and public.is_safe_attachment_type(pg_catalog.split_part(media_path, '.', 2), media_mime_type)
        and file_name is not null
        and pg_catalog.char_length(pg_catalog.btrim(file_name)) between 1 and 255
        and file_size_bytes between 1 and 26214400
        and media_size_bytes between 1 and 26214400
        and media_waveform is null
      )
    );

-- 4. Private Supabase Storage bucket for chat attachments (25 MB limit, no public URLs).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-attachments',
  'chat-attachments',
  false,
  26214400,
  null
)
on conflict (id) do update
  set public = false,
      file_size_limit = 26214400,
      allowed_mime_types = null;

-- 5. Path/participant authorization helpers for chat-attachments storage.objects RLS.
create or replace function public.can_upload_attachment_object(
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
  v_file_part text;
  v_ext text;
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
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,16}$' then
    return false;
  end if;

  v_parts := pg_catalog.string_to_array(p_object_name, '/');
  if pg_catalog.array_length(v_parts, 1) <> 3 then
    return false;
  end if;

  v_conv_id := public.try_parse_uuid(v_parts[1]);
  v_sender_id := public.try_parse_uuid(v_parts[2]);
  v_file_part := v_parts[3];
  v_ext := pg_catalog.split_part(v_file_part, '.', 2);

  if not public.is_safe_attachment_type(v_ext, 'application/octet-stream') then
    return false;
  end if;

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

revoke all on function public.can_upload_attachment_object(text, uuid) from public, anon;
grant execute on function public.can_upload_attachment_object(text, uuid) to authenticated;

create or replace function public.can_read_attachment_object(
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
     or (p_object_name collate "C") !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,16}$' then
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

  if v_sender_id = v_uid then
    return not exists (
      select 1
      from public.messages as m
      where m.conversation_id = v_conv_id
        and m.media_path = p_object_name
        and m.cloud_deleted_at is not null
    );
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state as s
  where s.conversation_id = v_conv_id
    and s.user_id = v_uid;

  return exists (
    select 1
    from public.messages as m
    where m.conversation_id = v_conv_id
      and m.message_type in ('image', 'file')
      and m.media_path = p_object_name
      and m.cloud_deleted_at is null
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

revoke all on function public.can_read_attachment_object(text) from public, anon;
grant execute on function public.can_read_attachment_object(text) to authenticated;

drop policy if exists attachments_select_participants on storage.objects;
create policy attachments_select_participants
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'chat-attachments'
    and public.can_read_attachment_object(name)
  );

drop policy if exists attachments_insert_authorized_sender on storage.objects;
create policy attachments_insert_authorized_sender
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and public.can_upload_attachment_object(name, owner)
  );

drop policy if exists attachments_delete_sender on storage.objects;
create policy attachments_delete_sender
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = 'chat-attachments'
    and owner = (select auth.uid())
    and (select public.is_verified_profile_owner())
  );

-- 6. Server-verified idempotent RPC to commit an image or file attachment after private storage upload.
create or replace function public.send_attachment_message(
  p_conversation_id uuid,
  p_message_type text,
  p_media_path text,
  p_media_mime_type text,
  p_file_name text,
  p_file_size_bytes bigint,
  p_media_duration_ms integer default null,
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
  media_waveform jsonb,
  file_name text,
  file_size_bytes bigint,
  downloaded_at timestamptz,
  cloud_deleted_at timestamptz,
  cloud_expires_at timestamptz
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
  v_clean_type text;
  v_clean_path text;
  v_clean_mime text;
  v_clean_file_name text;
  v_ext text;
  v_storage_size bigint;
  v_storage_mime text;
  v_verified_size bigint;
  v_verified_mime text;
  v_body_label text;
  v_expires_at timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_conversation_id is null then
    raise exception using errcode = '22023', message = 'Conversation ID is required.';
  end if;

  v_clean_type := pg_catalog.lower(pg_catalog.btrim(coalesce(p_message_type, '')));
  if v_clean_type not in ('image', 'file') then
    raise exception using errcode = '22023', message = 'Invalid attachment message type.';
  end if;

  v_clean_path := pg_catalog.btrim(coalesce(p_media_path, ''));
  if (v_clean_path collate "C") !~ ('^' || p_conversation_id::text || '/' || v_uid::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,16}$') then
    raise exception using errcode = '22023', message = 'Invalid attachment storage path.';
  end if;

  v_ext := pg_catalog.split_part(pg_catalog.split_part(v_clean_path, '/', 3), '.', 2);
  v_clean_mime := pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(p_media_mime_type, '')), ';', 1));
  if v_clean_mime = '' then
    v_clean_mime := 'application/octet-stream';
  end if;

  if not public.is_safe_attachment_type(v_ext, v_clean_mime) then
    raise exception using errcode = '22023', message = 'This file type is blocked for security reasons.';
  end if;

  if v_clean_type = 'image' then
    if v_ext not in ('jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'bmp', 'avif')
       or v_clean_mime not in (
         'image/jpeg', 'image/png', 'image/webp', 'image/gif',
         'image/heic', 'image/heif', 'image/bmp', 'image/avif'
       ) then
      raise exception using errcode = '22023', message = 'Unsupported image format.';
    end if;
  end if;

  v_clean_file_name := pg_catalog.left(
    pg_catalog.regexp_replace(pg_catalog.btrim(coalesce(p_file_name, '')), '[\x00-\x1f\x7f/\\]+', '_', 'g'),
    255
  );
  if v_clean_file_name = '' then
    raise exception using errcode = '22023', message = 'Attachment file name is required.';
  end if;

  if p_file_size_bytes is null or p_file_size_bytes < 1 or p_file_size_bytes > 26214400 then
    raise exception using errcode = '23514', message = 'Attachment size exceeds the 25 MB limit.';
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
    raise exception using errcode = '42501', message = 'You can only send attachments to active friends or Family members.';
  end if;

  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages as r
    where r.id = p_reply_to_message_id
      and r.conversation_id = p_conversation_id
  ) then
    raise exception using errcode = '22023', message = 'The message being replied to is unavailable.';
  end if;

  -- Idempotent return if this exact uploaded attachment object was already committed.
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
      v_msg.media_waveform,
      v_msg.file_name,
      v_msg.file_size_bytes,
      v_msg.downloaded_at,
      v_msg.cloud_deleted_at,
      v_msg.cloud_expires_at
    from (select 1) as x
    left join public.messages as r on r.id = v_msg.reply_to_message_id;
    return;
  end if;

  -- Verify the private attachment object actually exists in storage and belongs to caller.
  select
    nullif(o.metadata->>'size', '')::bigint,
    pg_catalog.lower(pg_catalog.split_part(pg_catalog.btrim(coalesce(o.metadata->>'mimetype', '')), ';', 1))
  into v_storage_size, v_storage_mime
  from storage.objects as o
  where o.bucket_id = 'chat-attachments'
    and o.name = v_clean_path
    and o.owner = v_uid;

  if not found then
    raise exception using errcode = 'P0002', message = 'Uploaded attachment was not found.';
  end if;

  if v_storage_size is not null and (v_storage_size < 1 or v_storage_size > 26214400) then
    raise exception using errcode = '23514', message = 'Uploaded attachment exceeds the 25 MB limit.';
  end if;

  v_verified_mime := case
    when v_storage_mime is not null and v_storage_mime <> '' then v_storage_mime
    else v_clean_mime
  end;

  if not public.is_safe_attachment_type(v_ext, v_verified_mime) then
    raise exception using errcode = '22023', message = 'Uploaded attachment type is not permitted.';
  end if;

  v_verified_size := coalesce(v_storage_size, p_file_size_bytes);
  v_expires_at := pg_catalog.clock_timestamp() + interval '30 days';
  v_body_label := case
    when v_clean_type = 'image' then 'Photo'
    when v_verified_mime like 'video/%' then 'Video'
    else v_clean_file_name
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
    media_waveform,
    file_name,
    file_size_bytes,
    cloud_expires_at
  )
  values (
    p_conversation_id,
    v_uid,
    v_body_label,
    p_reply_to_message_id,
    v_clean_type,
    v_clean_path,
    v_verified_mime,
    case when p_media_duration_ms is not null and p_media_duration_ms > 0 then p_media_duration_ms else null end,
    v_verified_size::integer,
    null,
    v_clean_file_name,
    v_verified_size,
    v_expires_at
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
    v_msg.media_waveform,
    v_msg.file_name,
    v_msg.file_size_bytes,
    v_msg.downloaded_at,
    v_msg.cloud_deleted_at,
    v_msg.cloud_expires_at
  from (select 1) as x
  left join public.messages as r on r.id = v_msg.reply_to_message_id;
end;
$$;

revoke all on function public.send_attachment_message(uuid, text, text, text, text, bigint, integer, uuid) from public, anon;
grant execute on function public.send_attachment_message(uuid, text, text, text, text, bigint, integer, uuid) to authenticated;

-- 7. Server-verified RPC to confirm receiver download and schedule cloud deletion 24 hours later.
create or replace function public.confirm_attachment_download(
  p_message_id uuid
)
returns table (
  message_id uuid,
  downloaded_at timestamptz,
  cloud_expires_at timestamptz,
  cloud_deleted_at timestamptz
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_msg public.messages%rowtype;
  v_conv public.conversations%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_next_expiry timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_message_id is null then
    raise exception using errcode = '22023', message = 'Message ID is required.';
  end if;

  select m.* into v_msg
  from public.messages as m
  where m.id = p_message_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Attachment message not found.';
  end if;

  if v_msg.message_type not in ('image', 'file') then
    raise exception using errcode = '22023', message = 'Message is not a downloadable attachment.';
  end if;

  select c.* into v_conv
  from public.conversations as c
  where c.id = v_msg.conversation_id;

  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  if exists (
    select 1 from public.message_user_deletions as d
    where d.message_id = v_msg.id and d.user_id = v_uid
  ) then
    raise exception using errcode = 'P0002', message = 'Attachment message is unavailable.';
  end if;

  -- Only receiver downloads start the 24-hour cloud cleanup timer.
  if v_msg.sender_id <> v_uid and v_msg.cloud_deleted_at is null then
    v_next_expiry := least(
      coalesce(v_msg.cloud_expires_at, v_now + interval '24 hours'),
      v_now + interval '24 hours'
    );
    update public.messages as m
      set downloaded_at = coalesce(m.downloaded_at, v_now),
          cloud_expires_at = v_next_expiry
      where m.id = v_msg.id
      returning * into v_msg;
  end if;

  return query
  select v_msg.id, v_msg.downloaded_at, v_msg.cloud_expires_at, v_msg.cloud_deleted_at;
end;
$$;

revoke all on function public.confirm_attachment_download(uuid) from public, anon;
grant execute on function public.confirm_attachment_download(uuid) to authenticated;

-- 8. Cleanup RPCs restricted to service_role for scheduled Edge Function execution.
create or replace function public.list_expired_attachments(
  p_limit integer default 100
)
returns table (
  id uuid,
  media_path text,
  cloud_expires_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id, m.media_path, m.cloud_expires_at
  from public.messages as m
  where m.message_type in ('image', 'file')
    and m.cloud_deleted_at is null
    and m.media_path is not null
    and m.cloud_expires_at is not null
    and m.cloud_expires_at <= pg_catalog.clock_timestamp()
  order by m.cloud_expires_at asc, m.id asc
  limit least(greatest(coalesce(p_limit, 100), 1), 500);
$$;

revoke all on function public.list_expired_attachments(integer) from public, anon, authenticated;
grant execute on function public.list_expired_attachments(integer) to service_role;

create or replace function public.mark_attachment_cloud_deleted(
  p_message_ids uuid[]
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_updated integer := 0;
begin
  if p_message_ids is null or pg_catalog.array_length(p_message_ids, 1) is null then
    return 0;
  end if;

  update public.messages as m
    set cloud_deleted_at = coalesce(m.cloud_deleted_at, pg_catalog.clock_timestamp())
    where m.id = any(p_message_ids)
      and m.message_type in ('image', 'file')
      and m.cloud_deleted_at is null;

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

revoke all on function public.mark_attachment_cloud_deleted(uuid[]) from public, anon, authenticated;
grant execute on function public.mark_attachment_cloud_deleted(uuid[]) to service_role;

-- 9. Extend list_messages_v2 with attachment metadata & cloud expiry columns.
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
  media_waveform jsonb,
  file_name text,
  file_size_bytes bigint,
  downloaded_at timestamptz,
  cloud_deleted_at timestamptz,
  cloud_expires_at timestamptz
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
    m.media_waveform,
    m.file_name,
    m.file_size_bytes,
    m.downloaded_at,
    m.cloud_deleted_at,
    m.cloud_expires_at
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
