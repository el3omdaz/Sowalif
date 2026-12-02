import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { createLocalServer, IMAGE } from '../server/local-agent/server.mjs';
import { executionLimits, concurrentLimit } from '../server/local-agent/run-limits.mjs';
import { createRunStore } from '../server/local-agent/run-store.mjs';
const closers = new WeakMap();

async function area(t) {
  const root = await mkdtemp(join(tmpdir(), 'sowalif-durable-'));
  closers.set(t, []);
  t.after(async () => { for (const close of closers.get(t)) await close(); const part = relative(tmpdir(), root); assert.equal(isAbsolute(part), false); assert.match(part, /^sowalif-durable-[a-zA-Z0-9]+$/); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return root;
}
async function fixture(t, dataDir, overrides = {}) {
  const jobs = [];
  const launch = options => { jobs.push(options); return { send() {}, stop() {} }; };
  const server = createLocalServer({ dataDir, ready: async () => IMAGE, nativeReady: async () => ({ available: false }), launch, ...overrides });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const status = await fetch(origin + '/api/agent/status').then(response => response.json());
  const get = path => fetch(origin + '/api/agent/' + path).then(response => response.json());
  const post = (path, input) => fetch(origin + '/api/agent/' + path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Sowalif-CSRF': status.csrf }, body: JSON.stringify(input) });
  let closed = false;
  const close = () => closed ? Promise.resolve() : new Promise((resolve, reject) => { closed = true; server.close(error => error ? reject(error) : resolve()); });
  closers.get(t)?.push(close);
  t.after(close);
  return { server, origin, status, jobs, get, post, close };
}
const request = (projectId, extra = {}) => ({ projectId, engine: 'codex', provider: 'openai', key: 'fake-secret-key-for-test', prompt: 'Implement the task', files: [], ...extra });

test('execution defaults allow long tasks and validate trusted resource settings without raising budget', () => {
  const defaults = executionLimits();
  assert.equal(defaults.timeoutMs, 0); assert.equal(defaults.maxTurns, 100);
  assert.equal(defaults.memoryMb, 3072); assert.equal(defaults.cpus, 2); assert.equal(defaults.budget, undefined);
  assert.equal(concurrentLimit('4'), 4);
  for (const value of [{ timeoutMinutes: 1 }, { maxTurns: 301 }, { memoryMb: 511 }, { cpus: 0 }, { runtime: 'shell' }, { browserTools: 'true' }]) assert.throws(() => executionLimits(value));
  assert.throws(() => concurrentLimit(5));
});

test('different projects execute concurrently, duplicate and capacity checks preserve running jobs', async t => {
  const root = await area(t), f = await fixture(t, root);
  assert.equal(f.status.taskStoreVersion, 1); assert.equal(f.status.maxConcurrent, 2);
  assert.equal((await f.post('runs', request('first'))).status, 202);
  assert.equal((await f.post('runs', request('second'))).status, 202);
  assert.equal((await f.post('runs', request('first'))).status, 409);
  assert.equal((await f.post('runs', request('third'))).status, 429);
  const tasks = await (await f.post('tasks', { projectIds: ['first', 'second'] })).json();
  assert.equal(tasks.tasks.length, 2); assert.ok(tasks.tasks.every(task => task.state === 'running'));
  f.jobs[0].emit({ type: 'result' }); await f.jobs[0].done(null);
  assert.equal((await f.post('runs', request('third'))).status, 202);
  assert.equal(f.jobs.length, 3);
});

test('two project IDs bound to the same original folder cannot write concurrently', async t => {
  const root = await area(t), source = join(root, 'original'); await mkdir(source);
  const f = await fixture(t, join(root, 'service'));
  for (const projectId of ['one', 'two']) assert.equal((await f.post('link', { projectId, directory: source })).status, 200);
  assert.equal((await f.post('runs', request('one', { direct: true }))).status, 202);
  const duplicate = await f.post('runs', request('two', { direct: true }));
  assert.equal(duplicate.status, 409); assert.match((await duplicate.json()).error, /مجلد/);
  assert.equal(f.jobs.length, 1);
});

test('completed results survive service restart with session and progress but no provider credentials', async t => {
  const root = await area(t), f = await fixture(t, root);
  const response = await f.post('runs', request('durable')); const { id } = await response.json();
  f.jobs[0].emit({ type: 'session', id: 'session-durable' });
  f.jobs[0].emit({ type: 'delta', text: 'fake-secret-key-for-test completed work' });
  f.jobs[0].emit({ type: 'tool-result', text: 'Checked files' });
  f.jobs[0].emit({ type: 'result', sessionId: 'session-durable', apiKey: 'fake-secret-key-for-test' });
  await f.jobs[0].done(null); await f.close();
  const raw = await readFile(join(root, 'tasks', id + '.json'), 'utf8');
  assert.equal(raw.includes('fake-secret-key-for-test'), false);
  const restarted = await fixture(t, root);
  const recovered = await restarted.get('runs/' + id);
  assert.equal(recovered.state, 'completed'); assert.match(recovered.text, /completed work/);
  assert.equal(recovered.sessionId, undefined); assert.equal(recovered.sessionKey, undefined);
  assert.equal(recovered.events[0].text, 'Checked files');
  assert.equal((await restarted.get('tasks?projectId=durable')).tasks[0].id, id);
  assert.equal((await restarted.post('runs', request('durable', { workspaceRevision: 1 }))).status, 202);
  assert.equal(restarted.jobs[0].config.sessionId, 'session-durable');
});

test('interrupted runs require recovery, preserve actual partial files and reuse the saved session only on explicit continuation', async t => {
  const root = await area(t), f = await fixture(t, root);
  const first = request('interrupted', { files: [{ path: 'index.html', content: 'before' }] });
  const { id } = await (await f.post('runs', first)).json();
  f.jobs[0].emit({ type: 'session', id: 'session-before-shutdown' });
  f.jobs[0].emit({ type: 'delta', text: 'Working' });
  await writeFile(join(f.jobs[0].workspace, 'index.html'), 'saved partial work');
  await f.close();
  const restarted = await fixture(t, root);
  const history = await restarted.get('runs/' + id);
  assert.equal(history.state, 'interrupted'); assert.equal(history.completed, false);
  assert.equal((await restarted.get('project?id=interrupted')).recoveryRequired, true);
  assert.equal((await restarted.post('runs', first)).status, 409);
  const recovered = await (await restarted.post('recover', { projectId: 'interrupted' })).json();
  assert.equal(recovered.files[0].content, 'saved partial work'); assert.equal(recovered.recoveryRequired, false);
  assert.equal((await restarted.post('runs', request('interrupted', { files: recovered.files, workspaceRevision: recovered.revision }))).status, 202);
  assert.equal(restarted.jobs[0].config.sessionId, 'session-before-shutdown');
  assert.equal(await readFile(join(restarted.jobs[0].workspace, 'index.html'), 'utf8'), 'saved partial work');
});

test('Windows execution is explicit, propagates limits and never selects a Docker comparison implicitly', async t => {
  const root = await area(t), native = [];
  const f = await fixture(t, root, { nativeReady: async () => ({ available: true }), launchNative(options) { native.push(options); return { stop() {}, send() {} }; } });
  const response = await f.post('runs', request('windows', { execution: { runtime: 'windows', timeoutMinutes: 60, maxTurns: 90, browserTools: true } }));
  assert.equal(response.status, 202); assert.equal(f.jobs.length, 0);
  assert.equal(native[0].runLimits.timeoutMs, 3_600_000); assert.equal(native[0].config.runLimits.maxTurns, 90);
  assert.equal(native[0].config.browserTools, true); assert.equal(native[0].config.budget, 2);
  assert.equal((await f.post('runs', request('invalid', { comparison: { id: 'bad', mode: 'analyze' }, execution: { runtime: 'windows' } }))).status, 400);
});

test('task journal progress truncation is explicit and profiles only receive requested projects', async t => {
  const root = await area(t), f = await fixture(t, root);
  const { id } = await (await f.post('runs', request('profile-a'))).json();
  for (let i = 0; i < 85; i++) f.jobs[0].emit({ type: 'tool-result', text: 'step ' + i });
  f.jobs[0].emit({ type: 'result' }); await f.jobs[0].done(null);
  assert.equal((await f.get('runs/' + id)).truncated, true);
  assert.equal((await f.get('tasks?projectId=profile-b')).tasks.length, 0);
  assert.equal((await readdir(join(root, 'tasks'))).filter(name => name.endsWith('.json')).length, 1);
});

test('old completed tasks remain listed and their full journal can be read without restarting the service', async t => {
  const root = await area(t); let clock = 1_800_000_000_000;
  const f = await fixture(t, root, { now: () => clock });
  const { id } = await (await f.post('runs', request('historical', { files: [{ path: 'kept.txt', content: 'original snapshot' }] }))).json();
  f.jobs[0].emit({ type: 'delta', text: 'Original report' });
  f.jobs[0].emit({ type: 'tool-result', text: 'Historical check' });
  f.jobs[0].emit({ type: 'result' }); await f.jobs[0].done(null);
  clock += 3_600_001;
  assert.equal((await f.post('runs', request('newer'))).status, 202);
  f.jobs[1].emit({ type: 'result' }); await f.jobs[1].done(null);
  const listed = await f.get('tasks?projectId=historical');
  assert.equal(listed.tasks[0].id, id); assert.equal(listed.tasks[0].state, 'completed');
  assert.equal(listed.tasks[0].progress, 'Historical check');
  // Updating this test-owned journal proves result lookup reads the archive,
  // rather than keeping heavy historical files in the live run map.
  const path = join(root, 'tasks', id + '.json');
  const journal = JSON.parse(await readFile(path, 'utf8')); journal.text = 'Report loaded from the durable archive';
  await writeFile(path, JSON.stringify(journal));
  const result = await f.get('runs/' + id);
  assert.equal(result.text, 'Report loaded from the durable archive');
  assert.equal(result.files[0].content, 'original snapshot');
  assert.equal(result.before[0].path, 'kept.txt');
});

test('streamed progress traverses large project snapshots only at the debounced write and preserves latest redacted data', async t => {
  const root = await area(t), store = createRunStore(root, { delay: 60_000 });
  let contentReads = 0;
  const file = { path: 'large.txt', get content() { contentReads++; return 'fake-private-provider-key data\n'.repeat(50_000); } };
  const run = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', projectId: 'streaming', state: 'running', createdAt: Date.now(), text: '', before: [file], events: [] };
  for (let step = 0; step < 100; step++) {
    run.text = `Latest step ${step} fake-private-provider-key`;
    await store.save(run, ['fake-private-provider-key']);
  }
  assert.equal(contentReads, 0, 'incoming tokens must not repeatedly clone imported file contents');
  await store.flush();
  assert.equal(contentReads, 1, 'one coalesced checkpoint reads the project once');
  const persisted = await readFile(join(root, 'tasks', run.id + '.json'), 'utf8');
  assert.equal(persisted.includes('fake-private-provider-key'), false);
  assert.equal(JSON.parse(persisted).text, 'Latest step 99 [key]');
});

test('terminal writes freeze their data and remain ordered after pending progress updates', async t => {
  const root = await area(t), store = createRunStore(root, { delay: 60_000 });
  const run = { id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', projectId: 'terminal', state: 'running', text: 'progress', files: [{ path: 'main.js', content: 'before' }] };
  await store.save(run);
  run.state = 'completed'; run.text = 'first completed'; run.files[0].content = 'first frozen snapshot';
  const first = store.save(run, [], true);
  run.state = 'stopped'; run.text = 'second checkpoint'; run.files[0].content = 'second frozen snapshot';
  const second = store.save(run, [], true);
  run.state = 'running'; run.text = 'later mutation'; run.files[0].content = 'must not overwrite the checkpoint';
  await Promise.all([first, second]); await store.flush();
  const persisted = JSON.parse(await readFile(join(root, 'tasks', run.id + '.json'), 'utf8'));
  assert.equal(persisted.state, 'stopped');
  assert.equal(persisted.text, 'second checkpoint');
  assert.equal(persisted.files[0].content, 'second frozen snapshot');
});

test('flush surfaces write errors and a later explicit checkpoint can recover the journal', async t => {
  const root = await area(t), store = createRunStore(root, { delay: 60_000 });
  const run = { id: 'cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa', projectId: 'write-failure', state: 'running', text: 'pending' };
  const tasks = join(root, 'tasks'); await writeFile(tasks, 'not a directory');
  await store.save(run);
  await assert.rejects(store.flush());
  await rm(tasks);
  run.state = 'completed'; run.text = 'durable after retry';
  await store.save(run, [], true); await store.flush();
  assert.equal((await store.read(run.id)).text, 'durable after retry');
});
