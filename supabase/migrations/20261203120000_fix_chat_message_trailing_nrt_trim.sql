-- Preserve trailing n, r, and t characters when normalizing chat messages.
-- The previous migration double-escaped the whitespace character set, causing
-- btrim() to treat literal backslash/t/r/n characters as trim characters.

create or replace function public.send_message_v2(
  p_conversation_id uuid, p_body text, p_reply_to_message_id uuid default null
)
returns table (
  id uuid, conversation_id uuid, sender_id uuid, body text, created_at timestamptz,
  reply_to_message_id uuid, reply_body text, reply_sender_id uuid
)
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.conversations%rowtype;
  v_peer uuid;
  v_body text;
  v_msg public.messages%rowtype;
begin
  if v_uid is null
     or not (select public.is_verified_profile_owner())
     or not exists (select 1 from public.profiles p where p.user_id = v_uid) then
    raise exception using errcode = '42501', message = 'Verified account required.';
  end if;

  -- Trim only spaces, tabs, carriage returns, and line feeds.
  -- Keep literal trailing letters such as n, r, and t intact.
  v_body := pg_catalog.btrim(coalesce(p_body, ''), E' \t\r\n');

  if pg_catalog.char_length(v_body) not between 1 and 2000 then
    raise exception using errcode = '23514', message = 'Message must be between 1 and 2000 characters.';
  end if;

  select * into v_conv from public.conversations c where c.id = p_conversation_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  if v_conv.user_low <> v_uid and v_conv.user_high <> v_uid then
    raise exception using errcode = '42501', message = 'Not a conversation participant.';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('friend_pair:' || v_conv.user_low::text || ':' || v_conv.user_high::text, 0)
  );

  select * into v_conv from public.conversations c where c.id = p_conversation_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Conversation not found.';
  end if;

  v_peer := case when v_conv.user_low = v_uid then v_conv.user_high else v_conv.user_low end;

  if not exists (
    select 1 from public.friendships f
    where f.user_low = v_conv.user_low and f.user_high = v_conv.user_high
  ) then
    raise exception using errcode = '42501', message = 'You can only send messages to active friends.';
  end if;

  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages r
    where r.id = p_reply_to_message_id and r.conversation_id = p_conversation_id
  ) then
    raise exception using errcode = '22023', message = 'The message being replied to is unavailable.';
  end if;

  insert into public.messages(conversation_id, sender_id, body, reply_to_message_id)
    values(p_conversation_id, v_uid, v_body, p_reply_to_message_id)
    returning * into v_msg;

  update public.conversations as c
    set last_message_id = v_msg.id,
        last_message_at = v_msg.created_at,
        updated_at = v_msg.created_at
    where c.id = p_conversation_id;

  insert into public.conversation_participants(
    conversation_id, user_id, last_read_at, last_read_message_id, created_at, updated_at
  )
    values(p_conversation_id, v_uid, v_msg.created_at, v_msg.id, v_msg.created_at, v_msg.created_at)
    on conflict on constraint conversation_participants_pkey
    do update set
      last_read_at = excluded.last_read_at,
      last_read_message_id = excluded.last_read_message_id,
      updated_at = excluded.updated_at;

  insert into public.conversation_user_state(conversation_id, user_id, hidden_before)
    values(p_conversation_id, v_uid, null)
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
    select v_msg.id, v_msg.conversation_id, v_msg.sender_id, v_msg.body, v_msg.created_at,
           v_msg.reply_to_message_id, r.body, r.sender_id
    from (select 1) x
    left join public.messages r on r.id = v_msg.reply_to_message_id;
end;
$$;

revoke all on function public.send_message_v2(uuid, text, uuid) from public, anon;
grant execute on function public.send_message_v2(uuid, text, uuid) to authenticated;

-- Guard against regression: trailing n/r/t must survive, while whitespace is trimmed.
do $$
begin
  if pg_catalog.btrim('Plan', E' \t\r\n') <> 'Plan'
     or pg_catalog.btrim('ANN', E' \t\r\n') <> 'ANN'
     or pg_catalog.btrim('Start', E' \t\r\n') <> 'Start'
     or pg_catalog.btrim(E'  Plan \t\r\n', E' \t\r\n') <> 'Plan' then
    raise exception 'send_message_v2 body trimming regression: trailing letters or whitespace handling is incorrect';
  end if;
end;
$$;
