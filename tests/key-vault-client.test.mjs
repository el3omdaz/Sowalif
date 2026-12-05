import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyVault, KEY_PROVIDERS } from '../js/key-vault.js?v=59';

function fixture({ profile = 'owner-a', records = [], local = {}, device = {}, request: custom } = {}) {
  const persisted = new Map(Object.entries(local)), deviceValues = new Map(Object.entries(device)), runtime = new Map(), remote = new Map(records.map(row => [row.provider, structuredClone(row)]));
  const calls = [], events = [], browserEvents = new Map(); let session = profile ? { user: { id: profile }, access_token: 'token-' + profile } : null, locked = false, active = true, authListener;
  const db = { profileId: profile, isCurrentProfile: () => active,
    settings: { get: (key, fallback) => runtime.has(key) ? runtime.get(key) : locked && KEY_PROVIDERS.some(item => item.setting === key) ? fallback : persisted.get(key) ?? fallback,
      set: (key, value) => { persisted.set(key, structuredClone(value)); return true; } },
    providerKeys: { readStored: (key, { device: fromDevice } = {}) => (fromDevice ? deviceValues : persisted).get(key) || '',
      apply: (key, value) => { runtime.set(key, value); persisted.delete(key); locked = false; return true; }, unlock: () => { locked = false; }, clear: () => { runtime.clear(); locked = true; } },
  };
  const cloud = { auth: { getSession: async () => ({ data: { session }, error: null }), onAuthStateChange: fn => { authListener = fn; return { data: { subscription: { unsubscribe() {} } } }; } } };
  const entry = (provider, key, revision = 1) => ({ provider, key, revision, deleted: key === null, updatedAt: '2026-12-04T00:00:00Z' });
  async function request(body, context) {
    calls.push(structuredClone(body));
    const overridden = await custom?.({ body, context, remote, entry });
    if (overridden) return overridden;
    assert.equal(context.userId, profile); assert.equal(context.token, 'token-' + profile);
    if (body.action === 'list') return { data: { entries: structuredClone([...remote.values()]) } };
    const old = remote.get(body.provider);
    if ((old?.revision || 0) !== body.expectedRevision) return { error: { context: Response.json({ code: 'revision_conflict', currentRevision: old?.revision || 0 }, { status: 409 }) } };
    const saved = entry(body.provider, body.action === 'remove' ? null : body.key, body.expectedRevision + 1); remote.set(body.provider, saved);
    return { data: { entry: structuredClone(saved) } };
  }
  const api = createKeyVault({ cloud, db, request, now: () => 42, interval: () => 0,
    window: { addEventListener: (name, listener) => browserEvents.set(name, listener), removeEventListener: name => browserEvents.delete(name) }, document: undefined });
  api.subscribe(value => events.push(value));
  return { api, db, remote, runtime, persisted, calls, events, entry,
    setSession: value => { session = value; }, setActive: value => { active = value; }, fireAuth: (event, value) => authListener?.(event, value),
    fireStorage: key => browserEvents.get('storage')?.({ key }) };
}
const row = (provider, key, revision = 1) => ({ provider, key, revision, deleted: key === null, updatedAt: '2026-12-04T00:00:00Z' });

test('fresh signed-in device hydrates usable keys without persisting plaintext or emitting it in UI state', async () => {
  const f = fixture({ records: [row('openrouter', 'private-remote-key')] });
  const state = await f.api.load();
  assert.equal(f.db.settings.get('openRouterKey', ''), 'private-remote-key');
  assert.equal(f.persisted.has('openRouterKey'), false);
  assert.equal(state.signedIn, true); assert.equal(state.available, true);
  assert.equal(state.providers.find(provider => provider.id === 'openrouter').location, 'account');
  assert.equal(JSON.stringify([...f.persisted]).includes('private-remote-key'), false);
  assert.equal(JSON.stringify(f.events).includes('private-remote-key'), false);
  assert.deepEqual(f.calls, [{ action: 'list' }]);
});

test('old local keys stay local until explicit import, and account keys cannot be silently overwritten by import', async () => {
  const f = fixture({ local: { kieKey: 'legacy-kie-key' }, device: { piapiKey: 'device-piapi-key' }, records: [row('openrouter', 'existing-account-key')] });
  await f.api.load(); assert.ok(f.calls.every(call => call.action === 'list'));
  assert.equal(f.remote.has('kie'), false);
  const result = await f.api.importLocal(['kie', 'piapi', 'openrouter']);
  assert.deepEqual(result.imported, ['kie', 'piapi']); assert.equal(result.skipped.length, 1);
  assert.equal(f.remote.get('kie').key, 'legacy-kie-key'); assert.equal(f.remote.get('piapi').key, 'device-piapi-key');
  assert.equal(f.remote.get('openrouter').key, 'existing-account-key');
  assert.equal(f.persisted.has('kieKey'), false);
});

test('save updates the authenticated account only after server confirmation and keeps the key in runtime memory', async () => {
  const f = fixture();
  const saved = await f.api.save('openai', 'new-openai-key');
  assert.deepEqual(saved, { provider: 'openai', location: 'account', cloud: true, revision: 1 });
  assert.equal(f.remote.get('openai').key, 'new-openai-key');
  assert.equal(f.db.settings.get('codingOpenAIKey', ''), 'new-openai-key');
  assert.equal(f.persisted.has('codingOpenAIKey'), false);
  assert.equal(f.persisted.get('keyVaultState').providers.openai.revision, 1);
});

test('remote deletion clears stale runtime/local keys and explicit import does not resurrect tombstones', async () => {
  const f = fixture({ records: [row('kie', 'old-key')], local: { kieKey: 'older-account-copy' }, device: { kieKey: 'old-device-copy' } });
  await f.api.load(); assert.equal(f.api.getKey('kie'), 'old-key');
  f.remote.set('kie', row('kie', null, 2)); await f.api.load();
  assert.equal(f.api.getKey('kie'), ''); assert.equal(f.persisted.has('kieKey'), false);
  const imported = await f.api.importLocal(['kie']);
  assert.equal(imported.imported.length, 0); assert.equal(imported.skipped.length, 1);
  assert.equal(f.remote.get('kie').deleted, true);
});

test('CAS conflicts retain the proposed edit for review without replacing the usable account key or leaking values', async () => {
  let changed = false;
  const f = fixture({ records: [row('openrouter', 'known-account-key')], request: async ({ body, remote, entry }) => {
    if (body.action === 'save' && !changed) { changed = true; remote.set('openrouter', entry('openrouter', 'other-device-key', 2)); }
  } });
  await assert.rejects(f.api.save('openrouter', 'my-proposed-key'), error => error.code === 'revision_conflict');
  assert.equal(f.api.getKey('openrouter'), 'known-account-key');
  assert.equal(f.api.getKey('openrouter', { pending: true }), 'my-proposed-key');
  assert.equal(f.api.status().providers.find(provider => provider.id === 'openrouter').conflict, true);
  await f.api.load(); assert.equal(f.api.getKey('openrouter'), 'other-device-key');
  assert.equal(JSON.stringify(f.api.status()).includes('my-proposed-key'), false);
  await f.api.save('openrouter', 'my-proposed-key'); assert.equal(f.remote.get('openrouter').revision, 3);
});

test('network failure is never reported as cloud save and leaves the edited value only in pending memory', async () => {
  const f = fixture({ records: [row('openai', 'usable-key')], request: async ({ body }) => { if (body.action === 'save') throw new Error('must not forward secret values'); } });
  await assert.rejects(f.api.save('openai', 'unsaved-key'), error => error.code === 'network_error');
  assert.equal(f.api.getKey('openai'), 'usable-key');
  assert.equal(f.api.getKey('openai', { pending: true }), 'unsaved-key');
  assert.equal(f.persisted.has('codingOpenAIKey'), false);
  assert.equal(f.api.status().providers.find(provider => provider.id === 'openai').location, 'pending');
  assert.equal(JSON.stringify(f.api.status()).includes('unsaved-key'), false);
});

test('in-flight hydration cannot apply another account session or an account switched in another browser tab', async () => {
  for (const switchSession of [true, false]) {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const f = fixture({ records: [row('kie', 'must-stay-private')], request: async ({ body }) => { if (body.action === 'list') await gate; } });
    const loading = f.api.load();
    await new Promise(resolve => setImmediate(resolve));
    if (switchSession) f.setSession({ user: { id: 'owner-b' }, access_token: 'token-owner-b' }); else f.setActive(false);
    release(); await loading;
    assert.equal(f.runtime.has('kieKey'), false); assert.equal(f.db.settings.get('kieKey', ''), '');
    assert.equal(f.api.status().signedIn, false);
  }
});

test('logout locks runtime keys and auth lifecycle does not revive them after sign-out', async () => {
  const f = fixture({ records: [row('piapi', 'private-piapi-key')], device: { kieKey: 'device-mode-key' } });
  await f.api.start(); assert.equal(f.api.getKey('piapi'), 'private-piapi-key');
  f.setSession(null); f.fireAuth('SIGNED_OUT', null);
  assert.equal(f.api.getKey('piapi'), ''); assert.equal(f.runtime.size, 0);
  assert.equal(f.api.status().signedIn, false); assert.equal(f.persisted.has('piapiKey'), false);
  f.api.dispose();
});

test('device mode stays usable locally and does not call the cloud vault', async () => {
  const f = fixture({ profile: '' });
  assert.deepEqual(await f.api.save('kie', 'device-key'), { provider: 'kie', location: 'device', cloud: false });
  assert.equal(f.persisted.get('kieKey'), 'device-key'); assert.equal(f.calls.length, 0);
  await f.api.remove('kie'); assert.equal(f.persisted.get('kieKey'), ''); assert.equal(f.calls.length, 0);
});

test('unconfigured vault and malformed key lists fail closed without uploading or partially applying secrets', async () => {
  const unavailable = fixture({ local: { openRouterKey: 'local-key' }, request: async () => ({ error: { context: Response.json({ code: 'vault_unavailable' }, { status: 503 }) } }) });
  await assert.rejects(unavailable.api.save('openrouter', 'new-key'), error => error.code === 'vault_unavailable');
  assert.ok(unavailable.calls.every(call => call.action === 'list'));
  assert.equal(unavailable.api.getKey('openrouter'), 'local-key');
  const malformed = fixture({ request: async () => ({ data: { entries: [row('kie', 'valid-key'), row('unknown', 'invalid-key')] } }) });
  assert.equal((await malformed.api.load()).available, false); assert.equal(malformed.runtime.size, 0);
  await assert.rejects(malformed.api.save('kie', 'line\nbreak'), error => error.code === 'invalid_key');
});

test('server authorization refusal immediately clears already hydrated keys and preserves the sign-in error', async () => {
  for (const status of [401, 403]) {
    let refuse = false;
    const f = fixture({ records: [row('openai', 'previously-unlocked-key')], request: async () => refuse
      ? { error: { context: Response.json({ code: 'unauthorized' }, { status }) } } : undefined });
    await f.api.load(); assert.equal(f.api.getKey('openai'), 'previously-unlocked-key');
    refuse = true;
    const state = await f.api.load();
    assert.equal(state.signedIn, false); assert.equal(state.available, false);
    assert.equal(f.api.getKey('openai'), ''); assert.equal(f.runtime.size, 0);
    assert.match(state.error, /سجّل الدخول مجددًا/);
    assert.equal(JSON.stringify(state).includes('previously-unlocked-key'), false);
  }
});

test('queued save and remove are cancelled across logout even when the same account signs back in', async () => {
  let unblockSave, firstSaveStarted;
  const saveGate = new Promise(resolve => { unblockSave = resolve; }), started = new Promise(resolve => { firstSaveStarted = resolve; });
  const f = fixture({ records: [row('openai', 'original-key')], request: async ({ body }) => {
    if (body.action === 'save') { firstSaveStarted(); await saveGate; }
  } });
  const first = f.api.save('openai', 'already-dispatched-key');
  await started;
  const second = f.api.save('openai', 'queued-key-must-not-send');
  const removal = f.api.remove('openai');
  const outcomes = Promise.allSettled([first, second, removal]);
  f.api.clearUnlocked(); f.setSession(null);
  f.setSession({ user: { id: 'owner-a' }, access_token: 'token-owner-a' });
  await f.api.load();
  unblockSave();
  const results = await outcomes;
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.code === 'account_changed'));
  assert.equal(f.calls.filter(call => call.action === 'save').length, 1);
  assert.equal(f.calls.some(call => call.action === 'remove'), false);
  assert.notEqual(f.remote.get('openai').key, 'queued-key-must-not-send');
});

test('sign-in during an older in-flight load automatically hydrates the new session after the old response finishes', async () => {
  let releaseOld, oldStarted, nextStarted; let count = 0;
  const gate = new Promise(resolve => { releaseOld = resolve; }), started = new Promise(resolve => { oldStarted = resolve; }), next = new Promise(resolve => { nextStarted = resolve; });
  const f = fixture({ records: [row('kie', 'fresh-session-key')], request: async ({ body }) => {
    if (body.action !== 'list') return;
    count++;
    if (count === 1) { oldStarted(); await gate; } else nextStarted();
  } });
  const first = f.api.start(); await started;
  f.setSession(null); f.fireAuth('SIGNED_OUT', null);
  const signedIn = { user: { id: 'owner-a' }, access_token: 'token-owner-a' };
  f.setSession(signedIn); f.fireAuth('SIGNED_IN', signedIn);
  // The auth callback is deliberately deferred out of Supabase's auth lock.
  await new Promise(resolve => setTimeout(resolve, 5));
  releaseOld(); await first; await next; await f.api.load();
  assert.equal(f.api.status().signedIn, true); assert.equal(f.api.status().available, true);
  assert.equal(f.api.getKey('kie'), 'fresh-session-key'); assert.equal(count, 2);
  f.api.dispose();
});

test('a profile change in another tab locks keys immediately while the page waits to reload', async () => {
  const f = fixture({ records: [row('openrouter', 'current-profile-key')] });
  await f.api.start(); assert.equal(f.api.getKey('openrouter'), 'current-profile-key');
  f.setActive(false); f.fireStorage('sc.cloudProfile');
  assert.equal(f.runtime.size, 0); assert.equal(f.api.getKey('openrouter'), '');
  assert.equal(f.api.status().signedIn, false);
  f.api.dispose();
});
