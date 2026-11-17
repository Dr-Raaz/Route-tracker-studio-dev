-- Secure boolean-only username availability check for verified authenticated users.
-- Uses SECURITY DEFINER with a fixed empty search_path and explicit caller checks
-- so clients never require a broad SELECT RLS policy on public.profiles.
create or replace function public.is_username_available(candidate_username text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  caller_id uuid;
  trimmed_username text;
  normalized_username text;
begin
  caller_id := (select auth.uid());
  if caller_id is null or not (select public.is_verified_profile_owner()) then
    raise exception using
      errcode = '42501',
      message = 'Email verification is required to check username availability.';
  end if;

  trimmed_username := pg_catalog.btrim(pg_catalog.coalesce(candidate_username, ''), ' ');
  if (trimmed_username collate "C") !~ '^[A-Za-z0-9_]{3,24}$' then
    raise exception using
      errcode = '23514',
      message = 'Username must be 3 to 24 ASCII letters, numbers, or underscores.';
  end if;

  normalized_username := pg_catalog.lower(trimmed_username collate "C");

  return not exists (
    select 1
    from public.profiles as p
    where (p.username collate "C") = normalized_username
      and p.user_id <> caller_id
  );
end;
$$;

revoke all on function public.is_username_available(text) from public, anon;
grant execute on function public.is_username_available(text) to authenticated;
