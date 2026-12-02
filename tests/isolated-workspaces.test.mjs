import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, access, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceService, verifyIsolatedWorkspace } from '../server/local-agent/workspaces.mjs';

const git = (directory, ...args) => execFileSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function fixture(t, { busy = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sowalif-isolation-test-'));
  const source = join(root, 'source'), base = join(root, 'private'), outside = join(root, 'outside');
  for (const path of [source, base, outside]) await mkdir(path);
  const statePath = join(base, 'state.json');
  await writeFile(statePath, JSON.stringify({ directory: source, revision: 0, files: [], sessions: {} }));
  const getProject = async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); return { base, statePath, state, workspace: state.isolation?.executionDirectory || source }; };
  const service = createWorkspaceService({ getProject, isProjectBusy: () => busy });
  t.after(async () => {
    const project = await getProject();
    if (project.state.isolation?.kind === 'git-worktree') await service.discard('project', { confirmDiscard: true }).catch(() => {});
    const part = relative(tmpdir(), root); assert.equal(isAbsolute(part), false); assert.match(part, /^sowalif-isolation-test-[A-Za-z0-9]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, source, base, outside, service, getProject, statePath };
}

test('snapshot isolation keeps originals intact, copies binary and local configuration, and reports excluded dependencies', async t => {
  const f = await fixture(t), bytes = Buffer.from([0, 255, 80, 75, 13]);
  await writeFile(join(f.source, 'app.js'), 'original code');
  await writeFile(join(f.source, 'asset.bin'), bytes);
  await writeFile(join(f.source, '.env'), 'FAKE_KEY=private-local-test');
  await mkdir(join(f.source, 'node_modules')); await writeFile(join(f.source, 'node_modules', 'ignored.js'), 'dependency');
  const value = await f.service.create('project');
  assert.equal(value.mode, 'isolated'); assert.equal(value.isolation.kind, 'snapshot');
  assert.notEqual(value.directory, f.source);
  assert.deepEqual(await readFile(join(value.directory, 'asset.bin')), bytes);
  assert.equal(await readFile(join(value.directory, '.env'), 'utf8'), 'FAKE_KEY=private-local-test');
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'original code');
  assert.ok(value.isolation.excluded.some(item => item.path === 'node_modules'));
  assert.equal((await f.getProject()).state.directory, f.source);
  await assert.rejects(access(join(value.directory, 'node_modules')));
});

test('reviewed selected changes preserve binary bytes and unrelated newer original edits', async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, 'app.js'), 'original'); await writeFile(join(f.source, 'other.txt'), 'source initial');
  const created = await f.service.create('project');
  await writeFile(join(created.directory, 'app.js'), 'isolated implementation');
  const binary = Buffer.from([0, 255, 19, 2]); await writeFile(join(created.directory, 'new.bin'), binary);
  const review = await f.service.review('project');
  assert.deepEqual(review.changes.map(item => item.path), ['app.js', 'new.bin']);
  await writeFile(join(f.source, 'other.txt'), 'newer original customization');
  const applied = await f.service.apply('project', { reviewId: review.reviewId, paths: ['app.js'] });
  assert.deepEqual(applied.appliedPaths, ['app.js']);
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'isolated implementation');
  assert.equal(await readFile(join(f.source, 'other.txt'), 'utf8'), 'newer original customization');
  await assert.rejects(access(join(f.source, 'new.bin')));
  const remaining = await f.service.review('project');
  assert.deepEqual(remaining.changes.map(item => item.path), ['new.bin']);
  await f.service.apply('project', { reviewId: remaining.reviewId, paths: ['new.bin'] });
  assert.deepEqual(await readFile(join(f.source, 'new.bin')), binary);
  const project = await f.getProject();
  assert.equal(project.state.revision, 2); assert.equal(project.state.isolation.lastApply.state, 'complete');
});

test('apply rejects changed originals, changed staged files and unreviewed paths before writing', async t => {
  const f = await fixture(t); await writeFile(join(f.source, 'app.js'), 'original');
  const created = await f.service.create('project'); await writeFile(join(created.directory, 'app.js'), 'stage');
  let review = await f.service.review('project');
  await assert.rejects(f.service.apply('project', { reviewId: review.reviewId, paths: ['../outside.txt'] }), /ليست ضمن/);
  await writeFile(join(created.directory, 'app.js'), 'newer stage');
  await assert.rejects(f.service.apply('project', { reviewId: review.reviewId, paths: ['app.js'] }), /تغيّرت نسخة التجربة/);
  review = await f.service.review('project'); await writeFile(join(f.source, 'app.js'), 'newer original');
  await assert.rejects(f.service.apply('project', { reviewId: review.reviewId, paths: ['app.js'] }), /تغيّر الملف الأصلي/);
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'newer original');
  assert.equal((await f.service.review('project')).changes[0].conflict, true);
});

test('review reports an original deletion as a conflict without failing its preview or recreating the file', async t => {
  const f = await fixture(t); await writeFile(join(f.source, 'app.js'), 'original');
  const created = await f.service.create('project'); await writeFile(join(created.directory, 'app.js'), 'stage');
  await rm(join(f.source, 'app.js'));
  const review = await f.service.review('project');
  assert.equal(review.changes[0].conflict, true);
  assert.equal(review.changes[0].beforePreview.reason, 'absent');
  await assert.rejects(f.service.apply('project', { reviewId: review.reviewId, paths: ['app.js'] }), /تغيّر الملف الأصلي/);
  await assert.rejects(access(join(f.source, 'app.js')));
});

test('selective apply rejects a replaced original directory before writing any selected file', async t => {
  const f = await fixture(t); await writeFile(join(f.source, 'app.js'), 'original');
  await mkdir(join(f.source, 'nested')); await writeFile(join(f.source, 'nested', 'file.txt'), 'original nested');
  await writeFile(join(f.outside, 'file.txt'), 'outside');
  const created = await f.service.create('project');
  await writeFile(join(created.directory, 'app.js'), 'stage'); await writeFile(join(created.directory, 'nested', 'file.txt'), 'stage nested');
  const review = await f.service.review('project');
  await rm(join(f.source, 'nested', 'file.txt')); await rm(join(f.source, 'nested'), { recursive: true });
  await symlink(f.outside, join(f.source, 'nested'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.service.apply('project', { reviewId: review.reviewId, paths: ['app.js', 'nested/file.txt'] }), /رابط رمزي/);
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'original');
  assert.equal(await readFile(join(f.outside, 'file.txt'), 'utf8'), 'outside');
});

test('private configuration stays local and does not appear in review previews', async t => {
  const f = await fixture(t); await writeFile(join(f.source, '.env'), 'FAKE_KEY=original-private');
  const created = await f.service.create('project'); await writeFile(join(created.directory, '.env'), 'FAKE_KEY=updated-private');
  const review = await f.service.review('project');
  assert.equal(review.changes[0].path, '.env');
  assert.equal(review.changes[0].beforePreview.reason, 'private-configuration');
  assert.equal(review.changes[0].afterPreview.reason, 'private-configuration');
  assert.doesNotMatch(JSON.stringify(review), /original-private|updated-private/);
  await f.service.apply('project', { reviewId: review.reviewId, paths: ['.env'] });
  assert.equal(await readFile(join(f.source, '.env'), 'utf8'), 'FAKE_KEY=updated-private');
});

test('discard requires explicit abandonment of pending changes and only deletes the owned isolation', async t => {
  const f = await fixture(t); await writeFile(join(f.source, 'app.js'), 'original');
  const created = await f.service.create('project'); await writeFile(join(created.directory, 'app.js'), 'unapproved stage');
  await assert.rejects(f.service.discard('project'), /غير معتمدة/);
  const result = await f.service.discard('project', { confirmDiscard: true });
  assert.equal(result.mode, 'original'); assert.equal(result.directory, f.source);
  await assert.rejects(access(created.directory));
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'original');
});

test('real Git worktree includes current tracked edits, deletions and untracked files without changing source status', async t => {
  const f = await fixture(t);
  git(f.source, 'init'); git(f.source, 'config', 'user.name', 'Fixture'); git(f.source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(f.source, 'app.js'), 'committed'); await writeFile(join(f.source, 'removed.txt'), 'delete later');
  git(f.source, 'add', '.'); git(f.source, 'commit', '-m', 'Initial');
  await writeFile(join(f.source, 'app.js'), 'current uncommitted code'); await rm(join(f.source, 'removed.txt'));
  await writeFile(join(f.source, 'untracked.txt'), 'current untracked code');
  const before = git(f.source, 'status', '--porcelain');
  const created = await f.service.create('project');
  assert.equal(created.isolation.kind, 'git-worktree');
  assert.equal(await readFile(join(created.directory, 'app.js'), 'utf8'), 'current uncommitted code');
  assert.equal(await readFile(join(created.directory, 'untracked.txt'), 'utf8'), 'current untracked code');
  await assert.rejects(access(join(created.directory, 'removed.txt')));
  assert.equal(git(f.source, 'status', '--porcelain'), before);
  const project = await f.getProject();
  assert.ok(project.state.isolation.git.worktreeRelative.startsWith('worktrees/'));
  assert.equal(git(created.directory, 'rev-parse', '--is-inside-work-tree'), 'true');
  await f.service.discard('project');
  assert.equal(git(f.source, 'status', '--porcelain'), before);
  assert.equal(git(f.source, 'worktree', 'list', '--porcelain').includes(created.directory.replaceAll('\\', '/')), false);
});

test('Git verification binds extra writable metadata to the original repository and exact registered worktree', async t => {
  const f = await fixture(t);
  git(f.source, 'init'); git(f.source, 'config', 'user.name', 'Fixture'); git(f.source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(f.source, 'app.js'), 'committed'); git(f.source, 'add', '.'); git(f.source, 'commit', '-m', 'Initial');
  await f.service.create('project');
  const value = (await f.getProject()).state.isolation;
  await verifyIsolatedWorkspace(value);
  for (const gitConfig of [
    { ...value.git, commonDirectory: f.outside },
    { ...value.git, worktreeDirectory: f.outside },
    { ...value.git, worktreeRelative: '../outside' },
    { ...value.git, worktreeRelative: 'worktrees/another-worktree' },
    { ...value.git, commonIdentity: 'replaced-identity' },
    { ...value.git, worktreeIdentity: 'replaced-identity' },
  ]) await assert.rejects(verifyIsolatedWorkspace({ ...value, git: gitConfig }), /تغيّرت بيانات Git/);
  await assert.rejects(verifyIsolatedWorkspace({ ...value, git: undefined }), /تغيّرت بيانات Git/);
  await assert.rejects(verifyIsolatedWorkspace({ ...value, kind: 'snapshot' }), /نوع النسخة/);
  assert.equal(await readFile(join(f.source, 'app.js'), 'utf8'), 'committed');
});

test('symbolic directory escapes are excluded and changed execution identities cannot be discarded', async t => {
  const f = await fixture(t); await writeFile(join(f.outside, 'keep.txt'), 'outside must survive');
  await symlink(f.outside, join(f.source, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const created = await f.service.create('project');
  assert.ok(created.isolation.excluded.some(item => item.path === 'link' && item.reason === 'symbolic-link'));
  await assert.rejects(access(join(created.directory, 'link')));
  const project = await f.getProject(), original = project.state.isolation.executionDirectory;
  project.state.isolation.executionDirectory = f.outside; await writeFile(f.statePath, JSON.stringify(project.state));
  await assert.rejects(f.service.discard('project', { confirmDiscard: true }), /مكان النسخة المعزولة/);
  assert.equal(await readFile(join(f.outside, 'keep.txt'), 'utf8'), 'outside must survive');
  project.state.isolation.executionDirectory = original; await writeFile(f.statePath, JSON.stringify(project.state));
});

test('busy projects reject isolation changes before creating directories', async t => {
  const f = await fixture(t, { busy: true });
  await assert.rejects(f.service.create('project'), /انتظر انتهاء/);
  assert.equal((await f.getProject()).state.isolation, undefined);
  assert.deepEqual(await readdir(f.base), ['state.json']);
});
