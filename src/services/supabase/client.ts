import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from './database.types';
import { readSupabaseConfiguration } from './supabaseConfig';

const metaEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
const configurationResult = readSupabaseConfiguration({
  VITE_SUPABASE_URL: metaEnv?.VITE_SUPABASE_URL,
  VITE_SUPABASE_PUBLISHABLE_KEY: metaEnv?.VITE_SUPABASE_PUBLISHABLE_KEY,
});

export const supabaseConfiguration = configurationResult.configuration;
export let supabaseConfigurationError = configurationResult.error;
export let supabaseClient: SupabaseClient<Database> | null = null;

if (configurationResult.configuration) {
  try {
    supabaseClient = createClient<Database>(
      configurationResult.configuration.url,
      configurationResult.configuration.publishableKey,
      {
        auth: {
          autoRefreshToken: true,
          detectSessionInUrl: true,
          persistSession: true,
        },
      }
    );
  } catch {
    supabaseConfigurationError = 'Authentication is unavailable because the Supabase configuration could not be initialized.';
  }
}
