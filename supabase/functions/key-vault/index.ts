import { createClient } from 'npm:@supabase/supabase-js@2.119.0';
import { createVaultHandler, createSupabaseVaultRepository, allowedVaultOrigins, unavailable } from './service.mjs';

function serverKey(dictionaryName: string, legacyName: string): string {
  try {
    const values = JSON.parse(Deno.env.get(dictionaryName) || '{}');
    if (typeof values.default === 'string' && values.default) return values.default;
  } catch { /* Legacy deployments still expose their legacy key. */ }
  return Deno.env.get(legacyName) || '';
}

const url = Deno.env.get('SUPABASE_URL') || '';
const secret = serverKey('SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY');
const publishable = serverKey('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY');
const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: {
  fetch: (input: RequestInfo | URL, init: RequestInit = {}) => fetch(input, { ...init,
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  }),
} };
const admin = url && secret ? createClient(url, secret, options) : null;
const authClient = url && (publishable || secret) ? createClient(url, publishable || secret, options) : null;
const handler = createVaultHandler({
  masterKey: Deno.env.get('NAWA_VAULT_MASTER_KEY') || '',
  allowedOrigins: allowedVaultOrigins(Deno.env.get('NAWA_VAULT_ALLOWED_ORIGINS') || ''),
  authenticate: async (jwt: string) => {
    if (!authClient || !admin) throw unavailable();
    // This makes a verification request to Auth. Decoded client claims alone
    // are never accepted as proof of identity or ownership.
    const { data, error } = await authClient.auth.getUser(jwt);
    return error ? null : data.user;
  },
  repository: admin ? createSupabaseVaultRepository(admin) : {
    list() { throw unavailable(); }, get() { throw unavailable(); }, write() { throw unavailable(); },
  },
});

Deno.serve(handler);
