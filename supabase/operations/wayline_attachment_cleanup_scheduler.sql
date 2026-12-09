-- Wayline GPS: hourly expired chat-attachment cleanup scheduler
-- Production Supabase project: sybyzfnelxiytqoeoylr
--
-- Purpose:
-- Invokes the deployed cleanup-expired-attachments Edge Function once per hour.
-- The Edge Function removes expired objects from the private chat-attachments
-- bucket and marks their message metadata as cloud-deleted.
--
-- Prerequisites:
--   1. pg_cron and pg_net extensions are enabled.
--   2. cleanup-expired-attachments is deployed with Verify JWT disabled.
--   3. Edge Function secret CLEANUP_CRON_SECRET is configured.
--   4. The identical secret is stored in Supabase Vault as:
--        wayline_cleanup_cron_secret
--
-- Security:
--   The secret is never embedded in this file or the cron command.
--   It is read from vault.decrypted_secrets at execution time.
--   Do not add secret values, service-role keys, or other credentials here.
--
-- Schedule:
--   15 * * * * = once per hour at minute 15 (pg_cron uses UTC).
--
-- Re-running this script is safe: Supabase Cron upserts a job when the same
-- case-sensitive job name is supplied to cron.schedule().

DO $setup$
DECLARE
  v_secret_exists boolean;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'
  ) THEN
    RAISE EXCEPTION 'pg_cron is not enabled';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = 'pg_net'
  ) THEN
    RAISE EXCEPTION 'pg_net is not enabled';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM vault.decrypted_secrets
    WHERE name = 'wayline_cleanup_cron_secret'
      AND decrypted_secret IS NOT NULL
      AND length(decrypted_secret) >= 32
  ) INTO v_secret_exists;

  IF NOT v_secret_exists THEN
    RAISE EXCEPTION
      'Vault secret wayline_cleanup_cron_secret is missing or shorter than 32 characters';
  END IF;

  PERFORM cron.schedule(
    'wayline-cleanup-expired-attachments-hourly',
    '15 * * * *',
    $job$
      SELECT net.http_post(
        url := 'https://sybyzfnelxiytqoeoylr.supabase.co/functions/v1/cleanup-expired-attachments',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cleanup-secret',
          (
            SELECT decrypted_secret
            FROM vault.decrypted_secrets
            WHERE name = 'wayline_cleanup_cron_secret'
          )
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 10000
      ) AS request_id;
    $job$
  );

  RAISE NOTICE
    'Hourly Wayline attachment cleanup job scheduled at minute 15 (UTC).';
END
$setup$;

-- Verify that the job exists and is active.
SELECT
  jobid,
  jobname,
  schedule,
  active
FROM cron.job
WHERE jobname = 'wayline-cleanup-expired-attachments-hourly';

-- Inspect recent executions after the first scheduled time has passed.
-- A newly created job correctly has no rows here until its first run.
-- SELECT
--   jobid,
--   status,
--   return_message,
--   start_time,
--   end_time
-- FROM cron.job_run_details
-- WHERE jobid = (
--   SELECT jobid
--   FROM cron.job
--   WHERE jobname = 'wayline-cleanup-expired-attachments-hourly'
-- )
-- ORDER BY start_time DESC
-- LIMIT 10;
