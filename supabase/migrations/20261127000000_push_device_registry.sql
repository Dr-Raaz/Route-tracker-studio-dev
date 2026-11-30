-- Push notification device registry. Tokens are private to their owner.
create table if not exists public.push_devices (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token text not null,
  platform text not null default 'android',
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  last_seen_at timestamptz not null default pg_catalog.now(),
  constraint push_devices_platform_valid check (platform in ('android')),
  constraint push_devices_user_token_unique unique (user_id, token)
);

create index if not exists push_devices_user_idx on public.push_devices(user_id);
alter table public.push_devices enable row level security;

drop policy if exists push_devices_select_own on public.push_devices;
create policy push_devices_select_own on public.push_devices
  for select to authenticated using (user_id = (select auth.uid()));

drop policy if exists push_devices_insert_own on public.push_devices;
create policy push_devices_insert_own on public.push_devices
  for insert to authenticated with check (
    user_id = (select auth.uid())
    and (select public.is_verified_profile_owner())
  );

drop policy if exists push_devices_update_own on public.push_devices;
create policy push_devices_update_own on public.push_devices
  for update to authenticated using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists push_devices_delete_own on public.push_devices;
create policy push_devices_delete_own on public.push_devices
  for delete to authenticated using (user_id = (select auth.uid()));

revoke all on table public.push_devices from public, anon;
grant select, insert, update, delete on table public.push_devices to authenticated;

-- Server-only idempotency ledger: one push per originating event and recipient.
create table if not exists public.push_notification_deliveries (
  event_key text primary key,
  event_type text not null,
  event_id uuid not null,
  sender_id uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending',
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint push_notification_deliveries_status_valid
    check (status in ('pending', 'sent', 'failed'))
);

alter table public.push_notification_deliveries enable row level security;
revoke all on table public.push_notification_deliveries from public, anon, authenticated;
