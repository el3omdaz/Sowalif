import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { transform } from 'esbuild';
import * as service from '../supabase/functions/key-vault/service.mjs';
import { base64 } from '../supabase/functions/key-vault/crypto.mjs';

const source = await readFile(new URL('../supabase/functions/key-vault/index.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'cjs', target: 'es2022' });
const owner = '11111111-1111-4111-8111-111111111111';
const jwt = 'signed.user.signature';
function entry(environment, { rejected = false } = {}) {
  const clients = [], verified = [], reads = [];
  let handler;
  const sdk = { createClient(url, key, options) {
    clients.push({ url, key, options });
    return { auth: { async getUser(token) { verified.push(token); return rejected ? { data: { user: null }, error: new Error('invalid session') } : { data: { user: { id: owner } }, error: null }; } },
      from(name) {
        const query = { select() { return query; }, eq(field, value) { reads.push({ name, field, value }); return query; }, order() { return query; }, limit: async () => ({ data: [], error: null }) };
        return query;
      },
    };
  } };
  vm.runInNewContext(code, { exports: {}, module: { exports: {} },
    require: name => { if (name.startsWith('npm:@supabase/supabase-js@')) return sdk; if (name === './service.mjs') return service; throw new Error('Unexpected import'); },
    Deno: { env: { get: key => environment[key] }, serve: value => { handler = value; } },
    AbortSignal, fetch, URL,
  });
  return { clients, verified, reads, request: () => handler(new Request('https://project.supabase.co/functions/v1/key-vault', {
    method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Origin: 'https://el3omdaz.github.io' }, body: JSON.stringify({ action: 'list' }),
  })) };
}

test('Edge entry compiles and verifies user with Auth before owner-filtered service-role reads', async () => {
  const f = entry({ SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SECRET_KEYS: JSON.stringify({ default: 'test-service-secret' }),
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: 'test-publishable-key' }), NAWA_VAULT_MASTER_KEY: base64(new Uint8Array(32).fill(7)) });
  const result = await f.request(); assert.equal(result.status, 200); assert.deepEqual(await result.json(), { entries: [] });
  assert.deepEqual(f.verified, [jwt]);
  assert.deepEqual(f.clients.map(client => client.key), ['test-service-secret', 'test-publishable-key']);
  assert.ok(f.reads.some(read => read.field === 'user_id' && read.value === owner));
  assert.equal(f.clients[0].options.auth.persistSession, false);
});

test('Edge entry accepts legacy server configuration but rejects an unverified user before database access', async () => {
  const f = entry({ SUPABASE_URL: 'https://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'legacy-test-service-secret',
    SUPABASE_ANON_KEY: 'legacy-test-public-key', NAWA_VAULT_MASTER_KEY: base64(new Uint8Array(32).fill(7)) }, { rejected: true });
  const result = await f.request(); assert.equal(result.status, 401); assert.equal(f.reads.length, 0);
  assert.deepEqual(f.clients.map(client => client.key), ['legacy-test-service-secret', 'legacy-test-public-key']);
  assert.equal(JSON.stringify(await result.json()).includes('secret'), false);
});

test('Edge entry without server configuration returns unavailable without initializing a client or leaking diagnostics', async () => {
  const f = entry({}); const result = await f.request();
  assert.equal(result.status, 503); assert.equal(f.clients.length, 0);
  assert.equal((await result.json()).code, 'vault_unavailable');
});
