import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalServer, IMAGE } from '../server/local-agent/server.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sowalif-comparison-test-'));
  const dataDir = join(root, 'private'), source = join(root, 'source'), target = join(root, 'target');
  await Promise.all([mkdir(dataDir), mkdir(source), mkdir(target)]);
  await writeFile(join(source, 'app.js'), 'reference feature');
  await mkdir(join(source, 'feature'));
  await writeFile(join(source, 'feature', 'new.bin'), Buffer.from([0, 255, 19, 80]));
  await writeFile(join(target, 'app.js'), 'target customization');
  await writeFile(join(target, 'target-only.txt'), 'keep this target feature');
  await writeFile(join(target, '.env'), 'FAKE_SETTING=local-only');
  const launches = [];
  const server = createLocalServer({ dataDir, ready: async () => IMAGE, launch(job) {
    launches.push(job);
    return { stop() { void job.done(new Error('test cleanup')); } };
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { csrf } = await fetch(origin + '/api/agent/status').then(response => response.json());
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Sowalif-CSRF': csrf };
  const post = async (path, body, extraHeaders = {}) => {
    const response = await fetch(origin + '/api/agent/' + path, { method: 'POST', headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const create = (extra = {}) => post('comparisons', { projectId: 'project', sourceDirectory: source, targetDirectory: target, ...extra });
  const get = id => fetch(`${origin}/api/agent/comparisons/${id}?projectId=project`).then(response => response.json());
  const run = (id, mode, selectedIds) => post('runs', { projectId: 'project', direct: true, engine: 'codex', provider: 'openai', key: 'fake-comparison-key', prompt: 'Use the selected comparison', files: [], comparison: { id, mode, ...(selectedIds ? { selectedIds } : {}) } });
  const features = [
    { id: 'selected-feature', title: 'ميزة مختارة', description: 'Integrate with target customization', paths: ['app.js', 'feature/new.bin'], checks: ['Run target tests'] },
    { id: 'unselected-feature', title: 'ميزة غير مختارة', description: 'Must not implement this feature', paths: ['target-only.txt'], checks: [] },
  ];
  const analyze = async (id, text = '```sowalif-comparison\n' + JSON.stringify({ summary: 'Comparison evidence', features }) + '\n```') => {
    const response = await run(id, 'analyze');
    assert.equal(response.status, 202, JSON.stringify(response.data));
    const job = launches.at(-1);
    job.emit({ type: 'delta', text });
    job.emit({ type: 'session', id: 'analysis-session' });
    job.emit({ type: 'result' });
    await job.done(null);
    return job;
  };
  t.after(async () => {
    for (const job of launches) await job.done(new Error('test cleanup'));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const insideTemp = relative(tmpdir(), root);
    assert.equal(isAbsolute(insideTemp), false);
    assert.match(insideTemp, /^sowalif-comparison-test-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, source, target, launches, post, create, get, run, analyze, origin };
}

test('comparison analyzes read-only, applies only selected features and can restore exact target bytes', async t => {
  const f = await fixture(t);
  const created = await f.create();
  assert.equal(created.status, 201);
  const { id } = created.data;
  assert.deepEqual(created.data.counts, { sourceOnly: 1, targetOnly: 1, modified: 1, unchanged: 0 });
  assert.ok(created.data.excluded.some(entry => entry.side === 'target' && entry.path === '.env'));
  const earlyApply = await f.run(id, 'apply', ['selected-feature']);
  assert.equal(earlyApply.status, 409);
  assert.equal(f.launches.length, 0);
  const analysis = await f.analyze(id);
  assert.equal(analysis.workspace, f.target);
  assert.equal(analysis.reference, f.source);
  assert.equal(analysis.readOnlyWorkspace, true);
  assert.equal(analysis.config.readOnlyWorkspace, true);
  assert.equal(analysis.config.referencePath, '/reference');
  const analyzed = await f.get(id);
  assert.equal(analyzed.state, 'analyzed');
  assert.equal(analyzed.features.length, 2);
  assert.equal(analyzed.backupAvailable, false);
  const project = await fetch(f.origin + '/api/agent/project?id=project').then(response => response.json());
  assert.equal(project.revision, 0, 'read-only analysis must not advance the workspace revision');
  assert.equal(await readFile(join(f.target, 'app.js'), 'utf8'), 'target customization');
  assert.equal((await f.run(id, 'apply', ['missing-feature'])).status, 400);
  const applying = await f.run(id, 'apply', ['selected-feature']);
  assert.equal(applying.status, 202, JSON.stringify(applying.data));
  const job = f.launches.at(-1);
  assert.equal(job.readOnlyWorkspace, false);
  assert.equal(job.reference, f.source);
  assert.equal(job.config.sessionId, undefined, 'write mode must not resume the read-only analysis session');
  assert.match(job.config.prompt, /selected-feature/);
  assert.doesNotMatch(job.config.prompt, /unselected-feature/);
  await writeFile(join(job.workspace, 'app.js'), 'target customization + selected feature');
  await mkdir(join(job.workspace, 'feature'));
  await writeFile(join(job.workspace, 'feature', 'new.bin'), Buffer.from([0, 255, 19, 80]));
  job.emit({ type: 'result' }); await job.done(null);
  const applied = await f.get(id);
  assert.equal(applied.state, 'applied');
  assert.equal(applied.backupAvailable, true);
  assert.deepEqual(applied.changedFiles.map(file => [file.path, file.status]), [['app.js', 'modified'], ['feature/new.bin', 'added']]);
  assert.equal(JSON.stringify(applied).includes('comparison-backups'), false);
  assert.equal(JSON.stringify(applied).includes('FAKE_SETTING'), false);
  assert.equal(JSON.stringify(applied).includes('fake-comparison-key'), false);
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'reference feature');
  assert.equal(await readFile(join(f.target, 'target-only.txt'), 'utf8'), 'keep this target feature');
  const restored = await f.post(`comparisons/${id}/rollback`, { projectId: 'project' });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.equal(restored.data.restored, 2);
  assert.equal(restored.data.state, 'rolled-back');
  assert.equal(restored.data.backupAvailable, false);
  assert.equal(await readFile(join(f.target, 'app.js'), 'utf8'), 'target customization');
  assert.deepEqual(await readdir(join(f.target, 'feature')), []);
  assert.equal(await readFile(join(f.target, '.env'), 'utf8'), 'FAKE_SETTING=local-only');
});

test('comparison rejects stale source or target files and invalid analysis cannot authorize apply', async t => {
  for (const side of ['source', 'target']) await t.test(side, async child => {
    const f = await fixture(child);
    const { data: { id } } = await f.create();
    await f.analyze(id);
    await writeFile(join(f[side], 'app.js'), 'newer external edit');
    const rejected = await f.run(id, 'apply', ['selected-feature']);
    assert.equal(rejected.status, 409);
    assert.match(rejected.data.error, /أعد المقارنة/);
    assert.equal(f.launches.length, 1);
  });
  await t.test('invalid plan', async child => {
    const f = await fixture(child);
    const { data: { id } } = await f.create();
    await f.analyze(id, 'Looks good, no structured report');
    assert.equal((await f.get(id)).state, 'failed');
    assert.equal((await f.run(id, 'apply', ['selected-feature'])).status, 409);
  });
  await t.test('out-of-project plan path', async child => {
    const f = await fixture(child);
    const { data: { id } } = await f.create();
    const malicious = { summary: 'Invalid path', features: [{ id: 'bad', title: 'Invalid', description: 'Invalid', paths: ['../outside.txt'], checks: [] }] };
    await f.analyze(id, '```sowalif-comparison\n' + JSON.stringify(malicious) + '\n```');
    assert.equal((await f.get(id)).state, 'failed');
    assert.equal((await f.run(id, 'apply', ['bad'])).status, 409);
  });
});

test('failed partial integrations remain recoverable and rollback refuses to overwrite newer edits', async t => {
  const f = await fixture(t);
  const { data: { id } } = await f.create();
  await f.analyze(id);
  assert.equal((await f.run(id, 'apply', ['selected-feature'])).status, 202);
  const job = f.launches.at(-1);
  await writeFile(join(f.target, 'app.js'), 'partial engine edit');
  await job.done(new Error('build failed'));
  const failed = await f.get(id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.backupAvailable, true);
  assert.deepEqual(failed.changedFiles.map(file => file.path), ['app.js']);
  await writeFile(join(f.target, 'target-only.txt'), 'newer user work');
  const rejected = await f.post(`comparisons/${id}/rollback`, { projectId: 'project' });
  assert.equal(rejected.status, 409);
  assert.match(rejected.data.error, /تعديلاتك الأحدث/);
  assert.equal(await readFile(join(f.target, 'app.js'), 'utf8'), 'partial engine edit');
  assert.equal(await readFile(join(f.target, 'target-only.txt'), 'utf8'), 'newer user work');
});

test('comparison rejects overlapping roots and blocks cross-site mutation requests', async t => {
  const f = await fixture(t);
  assert.equal((await f.create({ targetDirectory: f.source })).status, 400);
  await mkdir(join(f.source, 'nested'));
  assert.equal((await f.create({ targetDirectory: join(f.source, 'nested') })).status, 400);
  const foreign = await f.post('comparisons', { projectId: 'project', sourceDirectory: f.source, targetDirectory: f.target }, { Origin: 'https://outside.test' });
  assert.equal(foreign.status, 403);
  const alias = join(f.root, 'source-alias');
  try { await symlink(f.source, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) return; throw error; }
  const rejected = await f.create({ sourceDirectory: alias });
  assert.equal(rejected.status, 400);
  assert.equal(f.launches.length, 0);
});

test('binary target files restore byte-for-byte, while tampered backups cannot overwrite a target', async t => {
  const f = await fixture(t);
  const original = Buffer.from([0, 255, 17, 128, 22]);
  await writeFile(join(f.target, 'asset.bin'), original);
  await writeFile(join(f.source, 'asset.bin'), Buffer.from([0, 255, 33, 128, 44]));
  const { data: { id } } = await f.create();
  const plan = { summary: 'Binary asset change', features: [{ id: 'asset', title: 'Asset', description: 'New asset', paths: ['asset.bin'], checks: [] }] };
  await f.analyze(id, '```sowalif-comparison\n' + JSON.stringify(plan) + '\n```');
  assert.equal((await f.run(id, 'apply', ['asset'])).status, 202);
  const job = f.launches.at(-1);
  await writeFile(join(f.target, 'asset.bin'), Buffer.from([9, 7, 255, 1]));
  job.emit({ type: 'result' }); await job.done(null);
  const privateDirectory = (await readdir(f.dataDir)).find(name => /^[a-f0-9]{32}$/.test(name));
  const state = JSON.parse(await readFile(join(f.dataDir, privateDirectory, 'comparison.json'), 'utf8'));
  const saved = join(state.backup.directory, 'asset.bin');
  assert.deepEqual(await readFile(saved), original);
  await writeFile(saved, Buffer.from([1]));
  assert.equal((await f.post(`comparisons/${id}/rollback`, { projectId: 'project' })).status, 409);
  assert.deepEqual(await readFile(join(f.target, 'asset.bin')), Buffer.from([9, 7, 255, 1]));
  await writeFile(saved, original);
  assert.equal((await f.post(`comparisons/${id}/rollback`, { projectId: 'project' })).status, 200);
  assert.deepEqual(await readFile(join(f.target, 'asset.bin')), original);
});

test('rollback refuses symlinks introduced after apply without following them outside the target', async t => {
  const f = await fixture(t);
  const outside = join(f.root, 'outside.txt'); await writeFile(outside, 'outside unchanged');
  const { data: { id } } = await f.create();
  await f.analyze(id);
  assert.equal((await f.run(id, 'apply', ['selected-feature'])).status, 202);
  const job = f.launches.at(-1);
  await writeFile(join(f.target, 'app.js'), 'engine change');
  job.emit({ type: 'result' }); await job.done(null);
  await rm(join(f.target, 'app.js'));
  try { await symlink(outside, join(f.target, 'app.js')); }
  catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) { await writeFile(join(f.target, 'app.js'), 'engine change'); t.skip('Windows did not grant file-symlink creation'); return; } throw error; }
  assert.equal((await f.post(`comparisons/${id}/rollback`, { projectId: 'project' })).status, 409);
  assert.equal(await readFile(outside, 'utf8'), 'outside unchanged');
});

test('an interrupted run without a recorded completion cannot roll back later user edits', async t => {
  const f = await fixture(t);
  const { data: { id } } = await f.create();
  await f.analyze(id);
  assert.equal((await f.run(id, 'apply', ['selected-feature'])).status, 202);
  const job = f.launches.at(-1);
  await writeFile(join(f.target, 'app.js'), 'engine edit');
  job.emit({ type: 'result' }); await job.done(null);
  const privateDirectory = (await readdir(f.dataDir)).find(name => /^[a-f0-9]{32}$/.test(name));
  const statePath = join(f.dataDir, privateDirectory, 'comparison.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.state = 'applying';
  delete state.afterApply;
  delete state.changedFiles;
  await writeFile(statePath, JSON.stringify(state));
  await writeFile(join(f.target, 'app.js'), 'newer work after interrupted execution');
  const interrupted = await f.get(id);
  assert.equal(interrupted.state, 'failed');
  assert.equal(interrupted.backupAvailable, false);
  assert.match(interrupted.error, /تعديلات أحدث/);
  assert.equal((await f.post(`comparisons/${id}/rollback`, { projectId: 'project' })).status, 409);
  assert.equal(await readFile(join(f.target, 'app.js'), 'utf8'), 'newer work after interrupted execution');
});
