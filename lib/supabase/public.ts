import { createClient as createSupabaseClient } from '@supabase/supabase-js';

/**
 * Creates a cookie-free Supabase client for reads that are placed in the shared cache.
 *
 * A cached row is served to every visitor, so these queries must run with the anon key
 * under row-level security. Never use the service-role key here, and never read cookies
 * inside a cached function: both would let one visitor's response decide what the next
 * visitor sees.
 *
 * Use lib/supabase/server.ts instead when the query depends on who is signed in.
 */
export function createPublicClient() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_OR_ANON_KEY;

  if (!supabaseUrl) {
    throw new Error('Missing Supabase URL. Set SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL');
  }

  if (!supabaseKey) {
    throw new Error(
      'Missing Supabase anon key. Set SUPABASE_ANON_KEY or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_OR_ANON_KEY',
    );
  }

  return createSupabaseClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
