begin;

set local role postgres;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

insert into auth.users (
  id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('91000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', 'alice-react@example.test', 'hash', now(), '{}', '{}', now(), now()),
  ('91000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', 'bob-react@example.test', 'hash', now(), '{}', '{}', now(), now()),
  ('91000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', 'charlie-react@example.test', 'hash', now(), '{}', '{}', now(), now()),
  ('91000000-0000-4000-8000-000000000004', 'authenticated', 'authenticated', 'unverified-react@example.test', 'hash', null, '{}', '{}', now(), now())
on conflict (id) do nothing;

insert into public.profiles (user_id, username, display_name)
values
  ('91000000-0000-4000-8000-000000000001', 'alice_react', 'Alice React'),
  ('91000000-0000-4000-8000-000000000002', 'bob_react', 'Bob React'),
  ('91000000-0000-4000-8000-000000000003', 'charlie_react', 'Charlie React'),
  ('91000000-0000-4000-8000-000000000004', 'unverified_react', 'Unverified React')
on conflict (user_id) do nothing;

insert into public.friendships (user_low, user_high)
values ('91000000-0000-4000-8000-000000000001', '91000000-0000-4000-8000-000000000002')
on conflict do nothing;

create temp table react_test_ids (
  conv_id uuid,
  msg_id uuid,
  msg2_id uuid
) on commit drop;

grant all privileges on table react_test_ids to authenticated;

create temp table tap_output (
  seq integer primary key,
  tap text not null
) on commit drop;

grant select, insert on table tap_output to authenticated, anon;

insert into tap_output (seq, tap)
select 0, plan(19);

-- 1. RLS is enabled on message_reactions
insert into tap_output (seq, tap)
select 1, ok(
  (select relrowsecurity from pg_class where oid = 'public.message_reactions'::regclass),
  'RLS enabled on public.message_reactions'
);

-- 2-4. Anonymous callers cannot read table or execute reaction RPCs
set local role anon;
insert into tap_output (seq, tap)
select 2, throws_ok(
  $$select * from public.message_reactions$$,
  '42501', null,
  'anon cannot query public.message_reactions'
);

insert into tap_output (seq, tap)
select 3, throws_ok(
  $$select * from public.toggle_message_reaction('92000000-0000-4000-8000-000000000001'::uuid, '❤️')$$,
  '42501', null,
  'anon cannot call toggle_message_reaction'
);

insert into tap_output (seq, tap)
select 4, throws_ok(
  $$select public.get_message_reactions('92000000-0000-4000-8000-000000000001'::uuid)$$,
  '42501', null,
  'anon cannot call get_message_reactions'
);

-- 5. Unverified user cannot toggle reaction
set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000004';
insert into tap_output (seq, tap)
select 5, throws_ok(
  $$select * from public.toggle_message_reaction('92000000-0000-4000-8000-000000000001'::uuid, '❤️')$$,
  '42501', null,
  'unverified user cannot call toggle_message_reaction'
);

-- Create conversation & messages as Alice
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000001';
insert into react_test_ids (conv_id)
select conversation_id from public.get_or_create_conversation('91000000-0000-4000-8000-000000000002');

update react_test_ids
set msg_id = (
  select id from public.send_message_v2(conv_id, 'React target message', null)
);

update react_test_ids
set msg2_id = (
  select id from public.send_message_v2(conv_id, 'Second cascade target message', null)
);

-- 6. Direct authenticated client INSERT/DELETE on message_reactions is blocked
insert into tap_output (seq, tap)
select 6, throws_ok(
  $$insert into public.message_reactions (message_id, user_id, emoji)
    values ((select msg_id from react_test_ids), '91000000-0000-4000-8000-000000000001', '👍')$$,
  '42501', null,
  'authenticated user cannot directly insert into message_reactions'
);

-- 7. Non-participant Charlie cannot toggle or inspect reactions
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000003';
insert into tap_output (seq, tap)
select 7, throws_ok(
  $$select * from public.toggle_message_reaction((select msg_id from react_test_ids), '👍')$$,
  '42501', null,
  'non-participant cannot toggle_message_reaction'
);

insert into tap_output (seq, tap)
select 8, throws_ok(
  $$select public.get_message_reactions((select msg_id from react_test_ids))$$,
  '42501', null,
  'non-participant cannot call get_message_reactions'
);

-- 9. Alice adds 3 distinct reactions successfully
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000001';
insert into tap_output (seq, tap)
select 9, ok(
  (select action = 'added' and jsonb_array_length(reactions) = 1
   from public.toggle_message_reaction((select msg_id from react_test_ids), '❤️'))
  and
  (select action = 'added' and jsonb_array_length(reactions) = 2
   from public.toggle_message_reaction((select msg_id from react_test_ids), '😂'))
  and
  (select action = 'added' and jsonb_array_length(reactions) = 3
   from public.toggle_message_reaction((select msg_id from react_test_ids), '👍')),
  'Alice can add up to 3 distinct emoji reactions'
);

-- 10. 4th distinct reaction by Alice raises 23514 and leaves existing 3 intact
insert into tap_output (seq, tap)
select 10, throws_ok(
  $$select * from public.toggle_message_reaction((select msg_id from react_test_ids), '🔥')$$,
  '23514', 'Maximum of 3 reactions per message reached.',
  '4th distinct reaction for same user and message is rejected with 23514'
);

insert into tap_output (seq, tap)
select 11, is(
  (select count(*)::int from public.message_reactions
   where message_id = (select msg_id from react_test_ids)
     and user_id = '91000000-0000-4000-8000-000000000001'),
  3,
  'existing 3 reactions remain unchanged when 4th is rejected'
);

-- 12. Toggle off existing reaction removes it and allows adding another
insert into tap_output (seq, tap)
select 12, ok(
  (select action = 'removed' and jsonb_array_length(reactions) = 2
   from public.toggle_message_reaction((select msg_id from react_test_ids), '👍'))
  and
  (select action = 'added' and jsonb_array_length(reactions) = 3
   from public.toggle_message_reaction((select msg_id from react_test_ids), '🔥')),
  'removing one of 3 reactions decrements count and allows selecting another'
);

-- 13. Peer Bob can react independently with ❤️ and 😮; counts & reacted_by_me are accurate per user
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000002';
insert into tap_output (seq, tap)
select 13, ok(
  (select action = 'added'
   from public.toggle_message_reaction((select msg_id from react_test_ids), '❤️'))
  and
  (select action = 'added'
   from public.toggle_message_reaction((select msg_id from react_test_ids), '😮'))
  and
  exists (
    select 1
    from jsonb_array_elements(public.get_message_reactions((select msg_id from react_test_ids))) elem
    where elem->>'emoji' = '❤️' and (elem->>'count')::int = 2 and (elem->>'reacted_by_me')::boolean = true
  )
  and
  exists (
    select 1
    from jsonb_array_elements(public.get_message_reactions((select msg_id from react_test_ids))) elem
    where elem->>'emoji' = '😂' and (elem->>'count')::int = 1 and (elem->>'reacted_by_me')::boolean = false
  ),
  'Bob adds independent reactions with accurate per-emoji counts and reacted_by_me'
);

-- Diagnostic output for failed assertion 13 (kept inside the test transaction).
-- These rows are printed by the final tap_output SELECT and roll back with the test.
insert into tap_output (seq, tap)
select 130,
  'DEBUG get_message_reactions=' ||
  coalesce(
    public.get_message_reactions((select msg_id from react_test_ids))::text,
    'NULL'
  );

insert into tap_output (seq, tap)
select 131,
  'DEBUG raw reaction rows=' ||
  coalesce(
    (
      select string_agg(
        mr.emoji || ' | user=' || mr.user_id::text,
        '; ' order by mr.emoji, mr.user_id
      )
      from public.message_reactions mr
      where mr.message_id = (select msg_id from react_test_ids)
    ),
    'none'
  );

insert into tap_output (seq, tap)
select 132,
  'DEBUG Bob reaction count=' ||
  (
    select count(*)::text
    from public.message_reactions mr
    where mr.message_id = (select msg_id from react_test_ids)
      and mr.user_id = '91000000-0000-4000-8000-000000000002'
  );

insert into tap_output (seq, tap)
select 133,
  'DEBUG Alice reaction count=' ||
  (
    select count(*)::text
    from public.message_reactions mr
    where mr.message_id = (select msg_id from react_test_ids)
      and mr.user_id = '91000000-0000-4000-8000-000000000001'
  );

-- 14. list_messages_v2 includes reactions array for participant
insert into tap_output (seq, tap)
select 14, ok(
  exists (
    select 1
    from public.list_messages_v2((select conv_id from react_test_ids), null, null, 20) lm
    where lm.id = (select msg_id from react_test_ids)
      and jsonb_array_length(lm.reactions) = 4
  ),
  'list_messages_v2 includes aggregated reactions column'
);

-- 15. Realtime invalidation broadcast emits reaction_updated metadata without emoji or message text
reset role;
insert into tap_output (seq, tap)
select 15, ok(
  exists (
    select 1
    from realtime.messages rm
    where rm.topic = 'user:91000000-0000-4000-8000-000000000002'
      and rm.event = 'chat_invalidation'
      and rm.payload->>'kind' = 'reaction_updated'
      and rm.payload->>'conversation_id' = (select conv_id::text from react_test_ids)
      and rm.payload->>'message_id' = (select msg_id::text from react_test_ids)
      and not (rm.payload ? 'emoji')
      and not (rm.payload ? 'body')
  ),
  'realtime chat_invalidation emits reaction_updated metadata without emoji or message text'
);

-- 16. Defense-in-depth trigger blocks inserting 4th reaction even via privileged SQL
insert into tap_output (seq, tap)
select 16, throws_ok(
  $$insert into public.message_reactions (message_id, user_id, emoji)
    values ((select msg_id from react_test_ids), '91000000-0000-4000-8000-000000000001', '👏')$$,
  '23514', 'Maximum of 3 reactions per message reached.',
  'BEFORE INSERT trigger enforces max 3 reactions per user per message'
);

-- 17. Self-deleted message blocks reaction toggle & get_message_reactions for deleting user
set local role authenticated;
set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000002';

insert into tap_output (seq, tap)
select 17, ok(
  public.chat_delete_message((select msg_id from react_test_ids), false),
  'Bob deletes message for himself'
);

insert into tap_output (seq, tap)
select 18, throws_ok(
  $$select * from public.toggle_message_reaction((select msg_id from react_test_ids), '👍')$$,
  'P0002', 'Message is unavailable.',
  'user cannot react to a message deleted for self'
);

-- 19. Bilateral delete cascades message_reactions cleanup
set local request.jwt.claim.sub = '91000000-0000-4000-8000-000000000001';
do $$
declare
  v_msg2 uuid;
begin
  select msg2_id into v_msg2 from react_test_ids;
  perform public.toggle_message_reaction(v_msg2, '🎉');
  perform public.chat_delete_message(v_msg2, true);
end;
$$;

reset role;
insert into tap_output (seq, tap)
select 19, is(
  (select count(*)::int from public.message_reactions
   where message_id = (select msg2_id from react_test_ids)),
  0,
  'bilateral message delete cascades cleanup of message_reactions rows'
);

insert into tap_output (seq, tap)
select 19 + row_number() over (), result
from finish() as result;

insert into tap_output (seq, tap)
select 999, '# PASS: all 19 pgTAP assertions passed'
where not exists (
  select 1
  from tap_output
  where seq > 19
     or tap ~ '(^|\n)not ok '
)
  and (select count(*) from tap_output where seq between 1 and 19) = 19;

select tap as pgtap_output
from tap_output
order by seq;

rollback;
