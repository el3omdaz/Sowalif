import test from 'node:test';
import assert from 'node:assert/strict';
import { createVaultCipher, base64 } from '../supabase/functions/key-vault/crypto.mjs';
import { createVaultHandler, allowedVaultOrigins, createSupabaseVaultRepository } from '../supabase/functions/key-vault/service.mjs';

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const master = base64(new Uint8Array(32).fill(19));
const origin = 'https://el3omdaz.github.io';
const tokenA = 'verified.alice.signature', tokenB = 'verified.bob.signature';
const tokens = new Map([[tokenA, alice], [tokenB, bob]]);

function fixture(options = {}) {
  const rows = new Map(), reads = [], writes = [], authentications = [];
  const repository = {
    async list(userId) { reads.push(userId); return [...rows.values()].filter(row => row.user_id === userId).map(row => structuredClone(row)); },
    async get(userId, provider) { reads.push(userId); return structuredClone(rows.get(userId + ':' + provider) || null); },
    async write(value) {
      const id = value.userId + ':' + value.provider, current = rows.get(id);
      if ((current?.revision || 0) !== value.expectedRevision) return { conflict: true, currentRevision: current?.revision || 0 };
      const row = { user_id: value.userId, provider: value.provider, ciphertext: value.ciphertext, nonce: value.nonce,
        key_version: value.key_version, revision: (current?.revision || 0) + 1, deleted: value.deleted, updated_at: '2026-12-04T12:00:00.000Z' };
      rows.set(id, row); writes.push(structuredClone(row)); return { row: structuredClone(row) };
    },
    ...options.repository,
  };
  const handler = createVaultHandler({ masterKey: master, repository, authenticate: async token => {
    authentications.push(token); return tokens.has(token) ? { id: tokens.get(token) } : null;
  }, ...options });
  const request = async (input, { token = tokenA, method = 'POST', headers = {}, body } = {}) => {
    const response = await handler(new Request('https://project.supabase.co/functions/v1/key-vault', {
      method, headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      ...(method === 'POST' ? { body: body ?? JSON.stringify(input) } : {}),
    }));
    return { response, status: response.status, value: response.status === 204 ? null : await response.json() };
  };
  return { request, rows, reads, writes, authentications };
}

test('AES-GCM ciphertext is randomized and authenticated to account, provider and revision', async () => {
  const cipher = await createVaultCipher(master);
  const context = { userId: alice, provider: 'openrouter', revision: 1 };
  const first = await cipher.encrypt({ ...context, value: 'test-secret-only' });
  const second = await cipher.encrypt({ ...context, value: 'test-secret-only' });
  assert.notEqual(first.nonce, second.nonce); assert.notEqual(first.ciphertext, second.ciphertext);
  assert.equal(await cipher.decrypt({ ...context, ...first }), 'test-secret-only');
  assert.equal(JSON.stringify(first).includes('test-secret-only'), false);
  for (const changed of [{ userId: bob }, { provider: 'kie' }, { revision: 2 }, { key_version: 2 },
    { ciphertext: (first.ciphertext[0] === 'A' ? 'B' : 'A') + first.ciphertext.slice(1) }]) {
    await assert.rejects(cipher.decrypt({ ...context, ...first, ...changed }), error => error.status === 503 && !error.message.includes('test-secret-only'));
  }
});

test('invalid master keys fail closed instead of storing plaintext or accepting weak keys', async () => {
  for (const invalid of ['', 'not-base64', base64(new Uint8Array(16)), base64(new Uint8Array(33)), ' '.repeat(44)]) {
    await assert.rejects(createVaultCipher(invalid), error => error.status === 503 && error.code === 'vault_unavailable');
    const f = fixture({ masterKey: invalid });
    const result = await f.request({ action: 'save', provider: 'kie', key: 'test-key', expectedRevision: 0 });
    assert.equal(result.status, 503); assert.equal(result.value.code, 'vault_unavailable'); assert.equal(f.writes.length, 0);
  }
});

test('verified account keys round-trip without storing plaintext and cannot be read from another account', async () => {
  const f = fixture();
  const saved = await f.request({ action: 'save', provider: 'openrouter', key: 'test-alice-key', expectedRevision: 0 });
  assert.equal(saved.status, 200); assert.equal(saved.value.entry.key, 'test-alice-key'); assert.equal(saved.value.entry.revision, 1);
  assert.equal(JSON.stringify(f.writes).includes('test-alice-key'), false);
  const other = await f.request({ action: 'list' }, { token: tokenB });
  assert.deepEqual(other.value, { entries: [] });
  const absent = await f.request({ action: 'get', provider: 'openrouter' }, { token: tokenB });
  assert.deepEqual(absent.value.entry, { provider: 'openrouter', key: null, revision: 0, deleted: true, updatedAt: null });
  assert.deepEqual((await f.request({ action: 'list' })).value.entries, [saved.value.entry]);
  const bobKey = await f.request({ action: 'save', provider: 'openrouter', key: 'test-bob-key', expectedRevision: 0 }, { token: tokenB });
  assert.equal(bobKey.status, 200); assert.equal(bobKey.value.entry.revision, 1);
  assert.equal((await f.request({ action: 'get', provider: 'openrouter' })).value.entry.key, 'test-alice-key');
  for (const result of [saved, other, absent]) {
    assert.equal(result.response.headers.get('cache-control'), 'no-store, private');
    assert.equal(result.response.headers.get('access-control-allow-origin'), origin);
  }
});

test('CAS and deletion tombstones reject stale updates and prevent deleted keys reappearing', async () => {
  const f = fixture();
  await f.request({ action: 'save', provider: 'kie', key: 'first-test-key', expectedRevision: 0 });
  const stale = await f.request({ action: 'save', provider: 'kie', key: 'stale-test-key', expectedRevision: 0 });
  assert.equal(stale.status, 409); assert.equal(stale.value.code, 'revision_conflict'); assert.equal(stale.value.currentRevision, 1);
  assert.equal(JSON.stringify(stale.value).includes('stale-test-key'), false);
  const removed = await f.request({ action: 'remove', provider: 'kie', expectedRevision: 1 });
  assert.equal(removed.value.entry.revision, 2); assert.equal(removed.value.entry.deleted, true); assert.equal(removed.value.entry.key, null);
  const tombstone = f.rows.get(alice + ':kie'); assert.equal(tombstone.ciphertext, null); assert.equal(tombstone.nonce, null);
  const resurrect = await f.request({ action: 'save', provider: 'kie', key: 'offline-test-key', expectedRevision: 1 });
  assert.equal(resurrect.status, 409); assert.equal(resurrect.value.currentRevision, 2);
  assert.equal((await f.request({ action: 'list' })).value.entries[0].deleted, true);
  const current = await f.request({ action: 'save', provider: 'kie', key: 'new-test-key', expectedRevision: 2 });
  assert.equal(current.status, 200); assert.equal(current.value.entry.revision, 3); assert.equal(current.value.entry.deleted, false);
});

test('concurrent first writes preserve one winner and report one conflict', async () => {
  const f = fixture();
  const results = await Promise.all(['candidate-a', 'candidate-b'].map(key => f.request({ action: 'save', provider: 'openai', key, expectedRevision: 0 })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(f.writes.length, 1);
  const winner = results.find(result => result.status === 200).value.entry;
  assert.equal((await f.request({ action: 'get', provider: 'openai' })).value.entry.key, winner.key);
});

test('only verified JWT identity scopes requests; client-supplied identity is rejected', async () => {
  const f = fixture();
  assert.equal((await f.request({ action: 'list' }, { token: 'looks.valid.unverified' })).status, 401);
  assert.equal(f.reads.length, 0);
  const forged = await f.request({ action: 'list', userId: bob });
  assert.equal(forged.status, 400); assert.equal(f.reads.length, 0);
  assert.equal((await f.request({ action: 'list' }, { headers: { Authorization: 'Bearer sb_publishable_fake' } })).status, 401);
  assert.equal((await f.request({ action: 'list' }, { headers: { Authorization: '' } })).status, 401);
});

test('input, origin and method restrictions reject unsafe requests without echoing secrets', async () => {
  const f = fixture();
  for (const input of [null, [], {}, { action: 'unknown' }, { action: 'get', provider: 'other' },
    { action: 'save', provider: 'kie', key: 'fake-secret', expectedRevision: -1 },
    { action: 'save', provider: 'kie', key: 'fake-secret', expectedRevision: Number.MAX_SAFE_INTEGER },
    { action: 'save', provider: 'kie', key: 'fake-secret', expectedRevision: 0.1 },
    { action: 'save', provider: 'kie', key: 'fake-secret\nheader-injection', expectedRevision: 0 },
    { action: 'save', provider: 'kie', key: 'x'.repeat(4097), expectedRevision: 0 }]) {
    const result = await f.request(input); assert.equal(result.status, 400); assert.equal(JSON.stringify(result.value).includes('fake-secret'), false);
  }
  assert.equal((await f.request({}, { body: 'x'.repeat(16_385) })).status, 413);
  assert.equal((await f.request({}, { body: '{bad JSON' })).status, 400);
  assert.equal((await f.request({}, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.request({}, { method: 'GET' })).status, 405);
  const denied = await f.request({}, { headers: { Origin: 'https://attacker.example' } });
  assert.equal(denied.status, 403); assert.equal(denied.response.headers.has('access-control-allow-origin'), false);
  const preflight = await f.request(undefined, { method: 'OPTIONS', headers: { Authorization: '' } });
  assert.equal(preflight.status, 204); assert.equal(preflight.response.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  assert.equal(f.writes.length, 0);
});

test('bad ciphertext, wrong owners and backend errors never return partial plaintext or diagnostics', async () => {
  const f = fixture();
  await f.request({ action: 'save', provider: 'openai', key: 'never-leak-this-test-key', expectedRevision: 0 });
  f.rows.get(alice + ':openai').nonce = 'invalidnonce';
  const bad = await f.request({ action: 'list' });
  assert.equal(bad.status, 503); assert.equal(JSON.stringify(bad.value).includes('never-leak-this-test-key'), false);
  const broken = fixture({ repository: { async list() { throw new Error('Database credentials sensitive detail'); } } });
  assert.equal(JSON.stringify((await broken.request({ action: 'list' })).value).includes('sensitive'), false);
  const spoofedError = fixture({ repository: { async list() { throw Object.assign(new Error('internal-sensitive-secret'), { status: 500, code: 'vault_unavailable' }); } } });
  const safe = await spoofedError.request({ action: 'list' }); assert.equal(safe.status, 503); assert.equal(JSON.stringify(safe.value).includes('sensitive'), false);
  const wrongOwner = fixture({ repository: { async get() { return { user_id: bob, provider: 'openai', revision: 1, deleted: true }; } } });
  assert.equal((await wrongOwner.request({ action: 'get', provider: 'openai' })).status, 503);
  const wrongProvider = fixture({ repository: { async get() { return { user_id: alice, provider: 'kie', revision: 1, deleted: true }; } } });
  assert.equal((await wrongProvider.request({ action: 'get', provider: 'openai' })).status, 503);
});

test('allowed origins stay exact and cannot be widened with wildcards or paths', () => {
  const origins = allowedVaultOrigins('https://custom.example,*,https://bad.example/path,https://custom.example.evil');
  assert.equal(origins.has('https://custom.example'), true); assert.equal(origins.has('*'), false);
  assert.equal(origins.has('https://bad.example'), false); assert.equal(origins.has('http://localhost:9999'), false);
});

test('Supabase adapter scopes reads by owner and maps SQL CAS conflicts to current revision', async () => {
  const calls = [];
  const client = {
    from(name) {
      calls.push(['from', name]);
      const query = { select(value) { calls.push(['select', value]); return query; }, eq(name, value) { calls.push(['eq', name, value]); return query; },
        maybeSingle: async () => ({ data: { revision: 4 }, error: null }) };
      return query;
    },
    rpc: async (name, args) => { calls.push(['rpc', name, args]); return { data: null, error: { code: '40001', message: 'internal DB details' } }; },
  };
  const repository = createSupabaseVaultRepository(client);
  const result = await repository.write({ userId: alice, provider: 'kie', expectedRevision: 2, deleted: true, ciphertext: null, nonce: null, key_version: 1 });
  assert.deepEqual(result, { conflict: true, currentRevision: 4 });
  assert.ok(calls.some(call => call[0] === 'eq' && call[1] === 'user_id' && call[2] === alice));
  assert.ok(calls.some(call => call[0] === 'eq' && call[1] === 'provider' && call[2] === 'kie'));
});
