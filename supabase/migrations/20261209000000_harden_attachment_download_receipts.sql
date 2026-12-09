-- Harden attachment download confirmation with a short-lived, single-use download receipt protocol.
-- Honest security boundary: client-submitted receipts cannot cryptographically prove permanent local
-- disk storage, but this protocol enforces the intended sequential workflow (issue receipt -> download
-- -> persist locally -> consume receipt) and prevents direct un-ticketed confirmation bypasses.

-- 1. Private receipt table (no direct access for anon/authenticated clients).
create table if not exists public.attachment_download_receipts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  receipt_token text not null unique,
  message_id uuid not null references public.messages(id) on delete cascade,
  receiver_user_id uuid not null references public.profiles(user_id) on delete cascade,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  constraint attachment_download_receipts_token_len check (pg_catalog.char_length(pg_catalog.btrim(receipt_token)) >= 32),
  constraint attachment_download_receipts_expiry_order check (expires_at > created_at)
);

create index if not exists idx_attachment_download_receipts_msg_user
  on public.attachment_download_receipts (message_id, receiver_user_id, created_at desc);

create index if not exists idx_attachment_download_receipts_unconsumed_expiry
  on public.attachment_download_receipts (expires_at)
  where consumed_at is null;

alter table public.attachment_download_receipts enable row level security;

revoke all on table public.attachment_download_receipts from public, anon, authenticated;
grant all on table public.attachment_download_receipts to service_role;

-- 2. Remove the legacy one-argument confirmation RPC so it cannot bypass the receipt protocol.
revoke all on function public.confirm_attachment_download(uuid) from public, anon, authenticated, service_role;
drop function if exists public.confirm_attachment_download(uuid);

-- 3. Issue a short-lived receiver-bound download receipt prior to downloading an attachment.
create or replace function public.create_attachment_download_receipt(
  p_message_id uuid
)
returns table (
  receipt_token text,
  message_id uuid,
  expires_at timestamptz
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
  v_hidden_before timestamptz;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_token text;
  v_expires_at timestamptz;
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
  where m.id = p_message_id;

  if not found then
    raise exception using errcode = 'P0002', message = 'Attachment message not found.';
  end if;

  select c.* into v_conv
  from public.conversations as c
  where c.id = v_msg.conversation_id;

  if not found or (v_conv.user_low <> v_uid and v_conv.user_high <> v_uid) then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  if v_msg.sender_id = v_uid then
    raise exception using errcode = '42501', message = 'Only the attachment receiver can request a download receipt.';
  end if;

  if v_msg.message_type not in ('image', 'file') or v_msg.media_path is null then
    raise exception using errcode = '22023', message = 'Message is not a downloadable attachment.';
  end if;

  if v_msg.cloud_deleted_at is not null
     or (v_msg.cloud_expires_at is not null and v_msg.cloud_expires_at <= v_now) then
    raise exception using errcode = 'P0002', message = 'Attachment is no longer available in cloud storage.';
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state as s
  where s.conversation_id = v_msg.conversation_id
    and s.user_id = v_uid;

  if (v_hidden_before is not null and v_msg.created_at <= v_hidden_before)
     or exists (
       select 1 from public.message_user_deletions as d
       where d.message_id = v_msg.id
         and d.user_id = v_uid
     ) then
    raise exception using errcode = 'P0002', message = 'Attachment message is unavailable.';
  end if;

  if not exists (
    select 1
    from storage.objects as o
    where o.bucket_id = 'chat-attachments'
      and o.name = v_msg.media_path
  ) then
    raise exception using errcode = 'P0002', message = 'Attachment is no longer available in cloud storage.';
  end if;

  -- Clean up old expired unconsumed receipts for this receiver/message to keep table bounded.
  delete from public.attachment_download_receipts as r
  where r.message_id = v_msg.id
    and r.receiver_user_id = v_uid
    and r.expires_at < v_now - interval '1 hour';

  v_token := pg_catalog.replace(
    pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text,
    '-',
    ''
  );
  v_expires_at := v_now + interval '15 minutes';

  insert into public.attachment_download_receipts (
    receipt_token,
    message_id,
    receiver_user_id,
    created_at,
    expires_at
  )
  values (
    v_token,
    v_msg.id,
    v_uid,
    v_now,
    v_expires_at
  );

  return query
  select v_token, v_msg.id, v_expires_at;
end;
$$;

revoke all on function public.create_attachment_download_receipt(uuid) from public, anon;
grant execute on function public.create_attachment_download_receipt(uuid) to authenticated;

-- 4. Consume a single-use download receipt atomically after local persistence succeeds.
create or replace function public.confirm_attachment_download(
  p_message_id uuid,
  p_receipt_token text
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
  v_token text := pg_catalog.btrim(coalesce(p_receipt_token, ''));
  v_receipt public.attachment_download_receipts%rowtype;
  v_msg public.messages%rowtype;
  v_conv public.conversations%rowtype;
  v_hidden_before timestamptz;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_next_expiry timestamptz;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles as p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  if p_message_id is null or v_token = '' then
    raise exception using errcode = '22023', message = 'Message ID and download receipt token are required.';
  end if;

  select r.* into v_receipt
  from public.attachment_download_receipts as r
  where r.receipt_token = v_token
  for update;

  if not found then
    raise exception using errcode = '42501', message = 'Invalid download receipt.';
  end if;

  if v_receipt.receiver_user_id <> v_uid then
    raise exception using errcode = '42501', message = 'Download receipt does not belong to the caller.';
  end if;

  if v_receipt.message_id <> p_message_id then
    raise exception using errcode = '22023', message = 'Download receipt does not match this attachment.';
  end if;

  if v_receipt.consumed_at is not null then
    raise exception using errcode = '22023', message = 'Download receipt has already been consumed.';
  end if;

  if v_receipt.expires_at <= v_now then
    raise exception using errcode = '22023', message = 'Download receipt has expired.';
  end if;

  update public.attachment_download_receipts as r
    set consumed_at = v_now
    where r.id = v_receipt.id
      and r.receiver_user_id = v_uid
      and r.message_id = p_message_id
      and r.consumed_at is null
      and r.expires_at > v_now;

  if not found then
    raise exception using errcode = '22023', message = 'Download receipt could not be consumed.';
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

  if v_msg.sender_id = v_uid then
    raise exception using errcode = '42501', message = 'Only the attachment receiver can confirm download.';
  end if;

  select s.hidden_before into v_hidden_before
  from public.conversation_user_state as s
  where s.conversation_id = v_msg.conversation_id
    and s.user_id = v_uid;

  if (v_hidden_before is not null and v_msg.created_at <= v_hidden_before)
     or exists (
       select 1 from public.message_user_deletions as d
       where d.message_id = v_msg.id
         and d.user_id = v_uid
     ) then
    raise exception using errcode = 'P0002', message = 'Attachment message is unavailable.';
  end if;

  if v_msg.cloud_deleted_at is null then
    v_next_expiry := case
      when v_msg.downloaded_at is not null then
        coalesce(v_msg.cloud_expires_at, v_msg.downloaded_at + interval '24 hours')
      else
        least(
          coalesce(v_msg.cloud_expires_at, v_now + interval '24 hours'),
          v_now + interval '24 hours'
        )
    end;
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

revoke all on function public.confirm_attachment_download(uuid, text) from public, anon;
grant execute on function public.confirm_attachment_download(uuid, text) to authenticated;
