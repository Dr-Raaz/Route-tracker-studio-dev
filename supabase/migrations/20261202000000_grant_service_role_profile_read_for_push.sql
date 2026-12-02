-- The push notification Edge Function uses the service_role client to resolve
-- the authenticated sender's display name. Keep this server-only; do not grant
-- profile table access to anon or authenticated roles here.
grant select on table public.profiles to service_role;
