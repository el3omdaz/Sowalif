import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
const storage = new Map([['sc.cloudProfile', '11111111-1111-4111-8111-111111111111'], ['sc.kieKey', '"base-key"']]);
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange;
const first = await import('../js/db.js?tab-one');
const second = await import('../js/db.js?tab-two');
const chat = id => ({ id, title: id, updatedAt: 100, messages: [{ role: 'user', text: id }] });

test('two database connections queue changes atomically and cannot acknowledge a newer edit', async () => {
  await Promise.all([first.saveChat(chat('a'), false), second.saveChat(chat('b'), false)]);
  const initial = await first.readCloudState();
  assert.ok(initial.dirty.a); assert.ok(initial.dirty.b);
  const edited = { ...chat('a'), messages: [{ role: 'user', text: 'new edit' }] };
  await second.saveChat(edited, false); // Same timestamp deliberately: the outbox must still protect it.
  await first.recordCloudVersion('a', 1, initial.dirty.a.generation);
  let queue = await first.readCloudState();
  assert.ok(queue.dirty.a);
  assert.notEqual(queue.dirty.a.generation, initial.dirty.a.generation);
  assert.equal(await first.applyCloudChat({ ...chat('a'), title: 'stale remote' }, 100), false);
  assert.equal((await first.getChat('a')).messages[0].text, 'new edit');
  await first.recordCloudVersion('a', 2, queue.dirty.a.generation);
  queue = await second.readCloudState();
  assert.equal(queue.dirty.a, undefined);
  assert.equal(await second.applyCloudChat({ ...chat('a'), title: 'new remote' }, 100), true);
  await second.deleteChat('a');
  assert.equal((await first.readCloudState()).dirty.a.deleted, true);
});

test('cloud accounts keep their local provider keys and memory separate from device mode', async () => {
  assert.equal(first.settings.get('kieKey', ''), '');
  first.settings.set('kieKey', 'account-one-key');
  first.settings.set('customInstructions', 'account-one-memory');
  assert.equal(storage.get('sc.kieKey'), '"base-key"');
  storage.set('sc.cloudProfile', '22222222-2222-4222-8222-222222222222');
  const other = await import('../js/db.js?other-account');
  assert.equal(other.settings.get('kieKey', ''), '');
  assert.equal(other.settings.get('customInstructions', ''), '');
  assert.equal((await other.listChats()).length, 0);
  assert.equal(first.settings.get('kieKey', ''), '');
  assert.equal(first.settings.set('kieKey', 'must-not-write-after-profile-switch'), false);
  assert.equal(storage.get(`sc.user.${first.profileId}.kieKey`), '"account-one-key"');
});

test('account-switch drafts remain private to their source profile and outside cloud sync', async () => {
  const before = await first.readCloudState();
  const value = { chat: { id: 'unsent' }, text: 'private unsent text', attachments: [{ meta: { blob: 'local-only' } }] };
  await first.saveSessionDraft(value);
  assert.deepEqual(await second.readSessionDraft(), value);
  const other = await import('../js/db.js?other-account');
  assert.equal(await other.readSessionDraft(), undefined);
  assert.deepEqual(await first.readCloudState(), before);
  await second.clearSessionDraft();
  assert.equal(await first.readSessionDraft(), undefined);
});

test('cloud-vault credentials unlock only in runtime and never enter persistent settings or the cloud chat outbox', async () => {
  const previous = storage.get('sc.cloudProfile'); storage.set('sc.cloudProfile', first.profileId);
  const before = await first.readCloudState();
  assert.equal(first.isCurrentProfile(), true);
  first.settings.set('codingOpenAIKey', 'legacy-api-key');
  assert.equal(first.providerKeys.readStored('codingOpenAIKey'), 'legacy-api-key');
  assert.equal(first.providerKeys.apply('codingOpenAIKey', 'runtime-only-api-key'), true);
  assert.equal(first.settings.get('codingOpenAIKey', ''), 'runtime-only-api-key');
  assert.equal(storage.has(`sc.user.${first.profileId}.codingOpenAIKey`), false);
  assert.equal(first.settings.set('codingOpenAIKey', 'bypass-cloud-save'), false);
  first.settings.set('keyVaultState', { version: 1, providers: { openai: { revision: 3, deleted: false } } });
  assert.equal(JSON.stringify([...storage.values()]).includes('runtime-only-api-key'), false);
  assert.deepEqual(await first.readCloudState(), before);
  first.providerKeys.clear();
  assert.equal(first.settings.get('codingOpenAIKey', ''), '');
  assert.equal(storage.get('sc.kieKey'), '"base-key"');
  storage.set('sc.cloudProfile', previous);
  assert.equal(first.isCurrentProfile(), false);
});
