import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, writeFile, readdir, lstat, realpath, copyFile, rename, unlink, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, relative, isAbsolute, sep } from 'node:path';
import { projectPathSyntaxIssue, projectPathIssue } from '../../js/project.js?v=53';

export const WORKSPACE_VERSION = 1;
const excludedDirectories = new Set(['.git', '.aws', '.ssh', '.local-agent', '.sowalif-inputs', 'node_modules', 'vendor', 'dist', 'build', 'coverage', 'outputs']);
const fail = (message, code = 400) => Object.assign(new Error(message), { code });
const inside = (root, path) => { const part = relative(root, path); return !part || (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)); };
const identity = stat => `${stat.dev}:${stat.ino}`;
const same = (a, b) => !a && !b || Boolean(a && b && a.path === b.path && a.sha256 === b.sha256 && a.size === b.size && a.mode === b.mode);
const byPath = files => new Map(files.map(file => [file.path.toLowerCase(), file]));

async function command(args) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn('git', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolveCommand(stdout) : reject(fail(stderr.trim() || `Git exit ${code}`)));
  });
}
const git = (directory, ...args) => command(['-C', directory, '-c', 'core.hooksPath=/dev/null', ...args]);

async function canonical(directory) {
  if (typeof directory !== 'string' || resolve(directory) !== directory || /[,\r\n\0]/.test(directory)) throw fail('اختر مجلد المشروع الأصلي بمساره الكامل.');
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw fail('اختر المجلد الأصلي بدل الرابط الرمزي.');
  const path = await realpath(directory);
  if (dirname(path) === path) throw fail('اختر مجلد التطبيق، وليس القرص كاملًا.');
  return { path, identity: identity(await lstat(path)) };
}

async function safePath(root, path, create = false) {
  if (projectPathSyntaxIssue(path)) throw fail(`مسار ملف غير صالح: ${path}`);
  const destination = resolve(root, ...path.split('/'));
  if (!inside(root, destination) || destination === root) throw fail('المسار خارج مجلد المشروع.');
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !inside(root, await realpath(current))) throw fail(`المسار يحتوي على رابط رمزي: ${path}`, 409);
      if (current !== destination && !stat.isDirectory()) throw fail(`أحد أجزاء المسار أصبح ملفًا: ${path}`, 409);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (create) await mkdir(dirname(destination), { recursive: true });
  return destination;
}

async function metadata(root, path) {
  const file = await safePath(root, path);
  let before;
  try { before = await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isFile()) throw fail(`المسار لم يعد ملفًا: ${path}`, 409);
  const handle = await open(file, 'r');
  try {
    const opened = await handle.stat();
    if (identity(before) !== identity(opened)) throw fail(`تغيّر الملف أثناء القراءة: ${path}`, 409);
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await handle.stat(), current = await lstat(file);
    if (identity(current) !== identity(opened) || current.isSymbolicLink() || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs) throw fail(`تغيّر الملف أثناء القراءة: ${path}`, 409);
    return { path, sha256: hash.digest('hex'), size: after.size, mode: after.mode & 0o777 };
  } finally { await handle.close(); }
}

async function inventory(root) {
  const files = [], excluded = [], seen = new Set();
  async function scan(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      const reason = projectPathSyntaxIssue(path) || (entry.isSymbolicLink() ? 'symbolic-link' : entry.name.toLowerCase() === '.git' || entry.isDirectory() && excludedDirectories.has(entry.name.toLowerCase()) ? 'excluded-directory' : null);
      if (reason) { excluded.push({ path, kind: entry.isDirectory() ? 'directory' : 'file', reason }); continue; }
      if (entry.isDirectory()) await scan(join(directory, entry.name), path + '/');
      else if (entry.isFile()) {
        const key = path.toLowerCase();
        if (seen.has(key)) throw fail(`يوجد مساران يختلفان بحالة الأحرف فقط: ${path}`);
        seen.add(key); files.push(await metadata(root, path));
      } else excluded.push({ path, kind: 'file', reason: 'unsupported-entry' });
    }
  }
  await scan(root);
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), excluded };
}

function changes(before, after) {
  const initial = byPath(before), current = byPath(after);
  return [...new Set([...initial.keys(), ...current.keys()])].sort().flatMap(key => {
    const first = initial.get(key), second = current.get(key);
    if (same(first, second)) return [];
    return [{ path: second?.path || first.path, status: !first ? 'added' : !second ? 'deleted' : 'modified', before: first || null, after: second || null }];
  });
}

async function persist(project) {
  const temporary = project.statePath + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(project.state));
  await rename(temporary, project.statePath);
}

async function privateStorage(base, source) {
  let parent = resolve(base, 'isolated-workspaces');
  if (inside(source, parent)) {
    const temporaryRoot = await realpath(tmpdir());
    if (inside(source, temporaryRoot)) throw fail('تعذّر إنشاء نسخة منفصلة. اختر مجلد التطبيق نفسه.');
    return mkdtemp(join(temporaryRoot, 'sowalif-isolated-'));
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  parent = await realpath(parent);
  if (inside(source, parent)) throw fail('مكان النسخة المعزولة ليس منفصلًا عن المشروع.');
  return mkdtemp(join(parent, 'sowalif-isolated-'));
}

async function owned(value) {
  if (!value || typeof value.id !== 'string' || !/^[a-f\d-]{36}$/i.test(value.id)) throw fail('بيانات النسخة المعزولة غير صالحة.');
  const root = resolve(value.storageDirectory), execution = resolve(value.executionDirectory);
  if (execution !== join(root, 'workspace') || !/^sowalif-isolated-[A-Za-z0-9]+$/.test(root.split(sep).at(-1)) || inside(value.sourceDirectory, root) || inside(root, value.sourceDirectory)) throw fail('تعذّر تأكيد مكان النسخة المعزولة.');
  if (await realpath(root) !== root || (await lstat(root)).isSymbolicLink()) throw fail('تغيّر مكان النسخة المعزولة.', 409);
  if (value.storageIdentity && identity(await lstat(root)) !== value.storageIdentity) throw fail('تغيّرت ملكية مكان النسخة المعزولة.', 409);
  const owner = JSON.parse(await readFile(join(root, 'owner.json'), 'utf8'));
  if (owner.id !== value.id || owner.sourceDirectory !== value.sourceDirectory) throw fail('تعذّر تأكيد ملكية النسخة المعزولة.');
  const checked = await canonical(value.executionDirectory);
  if (checked.path !== execution || checked.identity !== value.executionIdentity) throw fail('تغيّر مجلد التنفيذ المعزول.', 409);
  return { root, execution };
}

async function checkSource(value) {
  const current = await canonical(value.sourceDirectory);
  if (current.path !== value.sourceDirectory || current.identity !== value.sourceIdentity) throw fail('تغيّر مجلد المشروع الأصلي. أعد إنشاء نسخة التجربة.', 409);
}
export async function verifyIsolatedWorkspace(value) {
  await owned(value); await checkSource(value);
  if (value.kind !== 'git-worktree') {
    if (value.kind !== 'snapshot' || value.git) throw fail('بيانات نوع النسخة المعزولة غير متطابقة.', 409);
    return;
  }
  try {
    const config = value.git;
    if (!config || typeof config.commonDirectory !== 'string' || typeof config.worktreeDirectory !== 'string' || typeof config.worktreeRelative !== 'string' || projectPathSyntaxIssue(config.worktreeRelative)) throw new Error('Invalid Git workspace data');
    const common = await realpath(config.commonDirectory), worktree = await realpath(config.worktreeDirectory);
    const commonStat = await lstat(common), worktreeStat = await lstat(worktree);
    if (common !== config.commonDirectory || worktree !== config.worktreeDirectory || !commonStat.isDirectory() || !worktreeStat.isDirectory() || commonStat.isSymbolicLink() || worktreeStat.isSymbolicLink()) throw new Error('Git directory changed');
    const currentCommon = await realpath((await git(value.sourceDirectory, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim());
    const currentWorktree = await realpath((await git(value.executionDirectory, 'rev-parse', '--absolute-git-dir')).trim());
    const expectedRelative = relative(common, worktree).split(sep).join('/');
    if (currentCommon !== common || currentWorktree !== worktree || expectedRelative !== config.worktreeRelative || !/^worktrees\/[^/]+$/.test(expectedRelative) || !inside(common, worktree)) throw new Error('Git workspace does not match its source');
    if (config.commonIdentity && identity(commonStat) !== config.commonIdentity || config.worktreeIdentity && identity(worktreeStat) !== config.worktreeIdentity) throw new Error('Git directory identity changed');
  } catch (error) { throw fail('تغيّرت بيانات Git للنسخة المعزولة. أعد إنشاء نسخة التجربة قبل التشغيل أو الاعتماد.', 409); }
}

function publicValue(project, extra = {}) {
  const value = project.state.isolation;
  return { mode: value ? 'isolated' : 'original', directory: value?.executionDirectory || project.state.directory || project.workspace,
    ...(value ? { isolation: { id: value.id, sourceDirectory: value.sourceDirectory, executionDirectory: value.executionDirectory,
      kind: value.kind, createdAt: value.createdAt, excluded: value.excluded, recoveryAvailable: value.lastApply?.state === 'partial' } } : {}), ...extra };
}

async function copyVerified(source, destination, file) {
  const current = await metadata(source, file.path);
  if (!same(current, file)) throw fail(`تغيّر الملف قبل نسخه: ${file.path}`, 409);
  const target = await safePath(destination, file.path, true);
  await copyFile(await safePath(source, file.path), target);
  await chmod(target, file.mode).catch(() => {});
  if (!same(await metadata(destination, file.path), file)) throw fail(`تعذّر تأكيد نسخة الملف: ${file.path}`, 409);
}

async function preview(root, file, budget) {
  if (!file || projectPathIssue(file.path)) return { available: false, reason: file ? 'private-configuration' : 'absent' };
  const limit = Math.min(24_000, budget.remaining), bytes = new Uint8Array(limit);
  if (!limit) return { available: false, reason: 'preview-budget', truncated: true, totalBytes: file.size };
  const handle = await open(await safePath(root, file.path), 'r');
  let read;
  try { read = (await handle.read(bytes, 0, limit, 0)).bytesRead; } finally { await handle.close(); }
  budget.remaining -= read;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, read), { stream: file.size > read });
    if (text.includes('\0')) return { available: false, reason: 'binary', totalBytes: file.size };
    return { available: true, text, truncated: read < file.size, totalBytes: file.size };
  } catch { return { available: false, reason: 'binary', totalBytes: file.size }; }
}

export function createWorkspaceService({ getProject, isProjectBusy = () => false } = {}) {
  const operations = new Set();
  async function transaction(projectId, task) {
    if (operations.has(projectId) || await isProjectBusy(projectId)) throw fail('انتظر انتهاء مهمة المشروع قبل تغيير نسخة العمل.', 409);
    operations.add(projectId);
    try { return await task(await getProject(projectId)); } finally { operations.delete(projectId); }
  }
  async function get(projectId) { return publicValue(await getProject(projectId)); }
  async function create(projectId) {
    return transaction(projectId, async project => {
      if (project.state.isolation) throw fail('المشروع يعمل على نسخة معزولة بالفعل. اعتمدها أو ألغها أولًا.', 409);
      if (!project.state.directory) throw fail('اربط مجلد المشروع الأصلي أولًا.');
      const source = await canonical(project.state.directory), baseline = await inventory(source.path);
      const storageDirectory = await privateStorage(project.base, source.path), executionDirectory = join(storageDirectory, 'workspace');
      const value = { id: randomUUID(), sourceDirectory: source.path, sourceIdentity: source.identity, storageDirectory, executionDirectory,
        createdAt: Date.now(), storageIdentity: identity(await lstat(storageDirectory)), baseline: baseline.files, excluded: baseline.excluded, kind: 'snapshot' };
      await writeFile(join(storageDirectory, 'owner.json'), JSON.stringify({ id: value.id, sourceDirectory: source.path }));
      let worktreeCreated = false;
      try {
        let isRootRepository = false;
        try { isRootRepository = await realpath((await git(source.path, 'rev-parse', '--show-toplevel')).trim()) === source.path; await git(source.path, 'rev-parse', '--verify', 'HEAD'); } catch { isRootRepository = false; }
        if (isRootRepository) {
          await git(source.path, 'worktree', 'add', '--detach', executionDirectory, 'HEAD'); worktreeCreated = true;
          value.executionIdentity = identity(await lstat(executionDirectory));
          const commonDirectory = await realpath((await git(source.path, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim());
          const worktreeDirectory = await realpath((await git(executionDirectory, 'rev-parse', '--absolute-git-dir')).trim());
          const worktreeRelative = relative(commonDirectory, worktreeDirectory).split(sep).join('/');
          if (!inside(commonDirectory, worktreeDirectory) || !worktreeRelative.startsWith('worktrees/')) throw fail('تعذّر تأكيد بيانات نسخة Git.');
          value.kind = 'git-worktree'; value.git = { commonDirectory, worktreeDirectory, worktreeRelative,
            commonIdentity: identity(await lstat(commonDirectory)), worktreeIdentity: identity(await lstat(worktreeDirectory)) };
          const existing = await inventory(executionDirectory), expected = byPath(baseline.files);
          for (const file of existing.files) if (!expected.has(file.path.toLowerCase())) await unlink(await safePath(executionDirectory, file.path));
        } else await mkdir(executionDirectory);
        value.executionIdentity = identity(await lstat(executionDirectory));
        for (const file of baseline.files) await copyVerified(source.path, executionDirectory, file);
        const current = await inventory(source.path);
        if (JSON.stringify(current.files) !== JSON.stringify(baseline.files)) throw fail('تغيّرت ملفات المشروع أثناء إنشاء النسخة. أعد المحاولة.', 409);
        await checkSource(value);
        project.state.isolation = value; project.state.sessions = {}; delete project.state.comparisonId;
        await persist(project);
        return publicValue(project);
      } catch (error) {
        // These are freshly created, verified paths, never user-supplied cleanup targets.
        // If the directory was replaced, retain it for review rather than deleting it.
        try {
          const checked = await owned(value);
          if (worktreeCreated && value.git) { await verifyIsolatedWorkspace(value); await git(source.path, 'worktree', 'remove', '--force', executionDirectory); }
          await rm(checked.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch { /* Never replace the original error with an unsafe cleanup attempt. */ }
        throw error;
      }
    });
  }
  async function review(projectId) {
    return transaction(projectId, async project => {
      const value = project.state.isolation;
      if (!value) throw fail('أنشئ نسخة معزولة قبل مراجعة تعديلات التجربة.');
      await verifyIsolatedWorkspace(value);
      const current = await inventory(value.executionDirectory), list = changes(value.baseline, current.files);
      const source = byPath((await inventory(value.sourceDirectory)).files);
      const reviewValue = { id: randomUUID(), createdAt: Date.now(), changes: list };
      value.review = reviewValue; await persist(project);
      const budget = { remaining: 240_000 }, out = [];
      for (const item of list) out.push({ path: item.path, status: item.status, before: item.before, after: item.after,
        conflict: !same(source.get((item.before?.path || item.path).toLowerCase()), item.before),
        beforePreview: await preview(value.sourceDirectory, source.get((item.before?.path || item.path).toLowerCase()), budget), afterPreview: await preview(value.executionDirectory, item.after, budget) });
      return publicValue(project, { reviewId: reviewValue.id, changes: out, excluded: current.excluded });
    });
  }
  async function apply(projectId, { reviewId, paths } = {}) {
    return transaction(projectId, async project => {
      const value = project.state.isolation;
      if (!value || !value.review || value.review.id !== reviewId) throw fail('راجع التعديلات الحالية قبل اعتمادها.', 409);
      await verifyIsolatedWorkspace(value);
      if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string') || new Set(paths).size !== paths.length) throw fail('اختر الملفات المطلوب اعتمادها من التقرير.');
      const selected = paths.map(path => value.review.changes.find(item => item.path === path));
      if (selected.some(item => !item)) throw fail('بعض الملفات ليست ضمن تقرير المراجعة.', 409);
      for (const item of selected) {
        const original = await metadata(value.sourceDirectory, item.before?.path || item.path);
        if (!same(original, item.before)) throw fail(`تغيّر الملف الأصلي: ${item.path}. ادمج التعديلات الأحدث قبل الاعتماد.`, 409);
        if (!same(await metadata(value.executionDirectory, item.after?.path || item.path), item.after)) throw fail(`تغيّرت نسخة التجربة: ${item.path}. أعد المراجعة.`, 409);
      }
      const backupDirectory = join(value.storageDirectory, 'apply-backups', randomUUID());
      await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
      for (const item of selected) if (item.before) await copyVerified(value.sourceDirectory, backupDirectory, item.before);
      value.lastApply = { state: 'applying', backupDirectory, changes: selected, applied: [], at: Date.now() }; await persist(project);
      try {
        for (const item of selected) {
          if (!same(await metadata(value.sourceDirectory, item.before?.path || item.path), item.before)) throw fail(`تغيّر الملف الأصلي قبل الحفظ: ${item.path}.`, 409);
          if (!same(await metadata(value.executionDirectory, item.after?.path || item.path), item.after)) throw fail(`تغيّرت نسخة التجربة قبل الحفظ: ${item.path}.`, 409);
          if (!item.after) await unlink(await safePath(value.sourceDirectory, item.before.path));
          else {
            const target = await safePath(value.sourceDirectory, item.after.path, true), temporary = join(dirname(target), `.sowalif-isolation-${randomUUID()}`);
            try {
              await copyFile(await safePath(value.executionDirectory, item.after.path), temporary); await chmod(temporary, item.after.mode).catch(() => {});
              if ((await metadata(dirname(temporary), temporary.split(sep).at(-1))).sha256 !== item.after.sha256) throw fail(`تعذّر تأكيد الملف قبل الاعتماد: ${item.path}.`, 409);
              await rename(temporary, target);
            } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
            if (item.before && item.before.path !== item.after.path && process.platform !== 'win32') await unlink(await safePath(value.sourceDirectory, item.before.path));
          }
          value.lastApply.applied.push(item.path);
        }
        const baseline = byPath(value.baseline);
        for (const item of selected) { baseline.delete((item.before?.path || item.path).toLowerCase()); if (item.after) baseline.set(item.after.path.toLowerCase(), item.after); }
        value.baseline = [...baseline.values()].sort((a, b) => a.path.localeCompare(b.path)); value.lastApply.state = 'complete'; delete value.review;
        project.state.revision = (project.state.revision || 0) + 1; await persist(project);
        return publicValue(project, { appliedPaths: selected.map(item => item.path) });
      } catch (error) { value.lastApply.state = 'partial'; value.lastApply.error = error.message; await persist(project); throw fail(`تعذّر إكمال الاعتماد: ${error.message} نسخة الرجوع المحلية محفوظة للمراجعة.`, error.code || 409); }
    });
  }
  async function discard(projectId, { confirmDiscard = false } = {}) {
    return transaction(projectId, async project => {
      const value = project.state.isolation;
      if (!value) return publicValue(project);
      await verifyIsolatedWorkspace(value);
      const checked = await owned(value);
      const pending = changes(value.baseline, (await inventory(value.executionDirectory)).files);
      if (pending.length && confirmDiscard !== true) throw fail('نسخة التجربة فيها تعديلات غير معتمدة. اختر إلغاء النسخة وتجاهل تعديلاتها صراحةً.', 409);
      if (value.lastApply?.state === 'partial') throw fail('يوجد اعتماد جزئي ونسخة رجوع محفوظة. راجع الملفات قبل حذف نسخة التجربة.', 409);
      if (value.kind === 'git-worktree') {
        const currentGit = await realpath((await git(checked.execution, 'rev-parse', '--absolute-git-dir')).trim());
        if (currentGit !== value.git?.worktreeDirectory) throw fail('تغيّرت بيانات نسخة Git. أوقف الحذف لحماية ملفاتك.', 409);
        await git(value.sourceDirectory, 'worktree', 'remove', '--force', checked.execution);
      }
      // owned() verified exact root, owner marker, independent original and execution identity.
      await rm(checked.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      delete project.state.isolation; project.state.sessions = {}; delete project.state.comparisonId;
      await persist(project); return publicValue(project);
    });
  }
  return { get, create, review, apply, discard, isBusy: projectId => operations.has(projectId) };
}
