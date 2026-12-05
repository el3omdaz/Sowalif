import http from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, lstat, unlink, realpath, rename } from 'node:fs/promises';
import { resolve, join, dirname, relative, isAbsolute, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validProjectPath, mergeProjectFiles, projectFileBytes, projectFileFromBytes } from '../../js/project.js?v=53';
import { openArtifact, listArtifacts } from './artifacts.mjs';
import { stageInput, readInputMetadata, materializeInputs, inputManifestPrompt } from './inputs.mjs';
import { DEPLOYMENT_GUIDANCE } from './agent-policy.mjs';
import { createFileService } from './files.mjs';
import { FILE_SEARCH_VERSION } from './search-capabilities.mjs';
import { dockerRunArgs } from './docker-runtime.mjs';
import { createMarketFeed } from '../market-feed.mjs';
import { CODING_ENGINES, codingEngineById, codingModelConfig } from '../../js/agent-engines.js?v=51';
import { COMPARISON_VERSION, createComparison, publicComparison, saveComparison, loadComparison, verifyComparison, comparisonRun, parseComparisonPlan, backupComparison, finishComparisonApply, rollbackComparison } from './comparison.mjs';
import { createRunStore, publicRun, briefRun, compactRun, TASK_STORE_VERSION } from './run-store.mjs';
import { executionLimits, concurrentLimit } from './run-limits.mjs';
import { launchNativeCodex, nativeRuntimeStatus } from './host-runtime.mjs';
import { createWorkspaceService, verifyIsolatedWorkspace } from './workspaces.mjs';

export const IMAGE = 'sowalif-coding-agent:6';
const COMPARISON_IMAGE = 'sowalif-coding-agent:5';
const OPENROUTER_IMAGE = 'sowalif-coding-agent:4';
const DOCUMENT_IMAGE = 'sowalif-coding-agent:3';
const PREVIOUS_IMAGE = 'sowalif-coding-agent:2';
const LEGACY_IMAGE = 'sowalif-coding-agent:1';
const LEGACY_ENGINES = ['claude', 'codex'];
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const json = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(data)); };
const hash = id => createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
const failure = (message, code = 400) => Object.assign(new Error(message), { code });
async function body(req, limit = 700_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw failure('الطلب أكبر من الحد المسموح', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw failure('طلب JSON غير صالح'); }
}
async function command(binary, args) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', c => { out = (out + c).slice(-3000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolveCommand(out) : reject(new Error(`${binary} exit ${code}`)));
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Docker timeout')); }, 15000);
    child.on('close', () => clearTimeout(timeout));
  });
}
async function installedImage(engine, provider) {
  const compatible = engine === 'codex' && provider === 'openrouter' ? [IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE]
    : LEGACY_ENGINES.includes(engine) ? [IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE, DOCUMENT_IMAGE, PREVIOUS_IMAGE, LEGACY_IMAGE] : [IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE, DOCUMENT_IMAGE, PREVIOUS_IMAGE];
  for (const image of compatible) {
    try {
      await command('docker', ['image', 'inspect', image, '--format', '{{.Id}}']);
      return image;
    } catch { /* Try the compatible older image if present. */ }
  }
  return false;
}
export async function dockerReady(engine = 'claude', provider) { return Boolean(await installedImage(engine, provider)); }

export function launchDocker({ workspace, sessions, reference, readOnlyWorkspace = false, runLimits = {}, git, config, emit, done, image = IMAGE }) {
  const name = `sowalif-agent-${randomUUID()}`;
  const child = spawn('docker', dockerRunArgs({ workspace, sessions, reference, readOnlyWorkspace, runLimits, git, image, name }),
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let finished = false;
  const end = error => { if (finished) return; finished = true; clearTimeout(timer); lines.close(); done(error); };
  lines.on('line', line => { try { const event = JSON.parse(line); emit(event); } catch { /* ignore non-protocol output */ } });
  child.stderr.on('data', () => {});
  child.on('error', () => end(new Error('تعذّر تشغيل Docker')));
  child.on('close', code => end(code ? new Error('توقّف محرك البرمجة؛ تحقق من Docker والمفتاح') : null));
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ type: 'start', config }) + '\n');
  const stop = () => {
    child.stdin.write(JSON.stringify({ type: 'cancel' }) + '\n');
    // Kill only this named container, never the user's other containers.
    void command('docker', ['stop', '-t', '2', name]).catch(() => {});
  };
  const timer = runLimits.timeoutMs > 0 ? setTimeout(stop, runLimits.timeoutMs) : null;
  return { send: data => child.stdin.write(JSON.stringify(data) + '\n'), stop };
}
async function safeFile(root, path, create = false) {
  if (!validProjectPath(path)) throw failure(`مسار غير مسموح: ${path}`);
  const target = resolve(root, path);
  if (!target.startsWith(root + sep)) throw failure('مسار خارج المشروع');
  let current = root;
  for (const piece of path.split('/')) {
    current = join(current, piece);
    try { if ((await lstat(current)).isSymbolicLink()) throw failure('الروابط الرمزية غير مسموحة في ملفات المشروع'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  if (create) await mkdir(dirname(target), { recursive: true });
  return target;
}
export async function snapshot(root) {
  const files = [];
  async function walk(directory, prefix = '') {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + item.name;
      if (item.isSymbolicLink() || ['node_modules', 'vendor', 'dist', 'build', 'coverage', 'outputs', '.sowalif-inputs'].includes(item.name)) continue;
      if (!validProjectPath(item.isDirectory() ? `${name}/file.txt` : name)) continue;
      if (item.isDirectory()) await walk(join(directory, item.name), name + '/');
      else if (item.isFile() && validProjectPath(name)) {
        const target = await safeFile(root, name);
        files.push(projectFileFromBytes(name, await readFile(target)));
      }
    }
  }
  await walk(root);
  return mergeProjectFiles([], files);
}

export async function uploadPiapi(input, request = fetch) {
  if (typeof input.key !== 'string' || input.key.length < 8 || input.key.length > 512) throw failure('أدخل مفتاح PiAPI');
  if (!/^reference-\d+\.(jpg|png|webp)$/.test(input.fileName || '') || typeof input.data !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(input.data)) throw failure('صورة مرجعية غير صالحة');
  if (Buffer.from(input.data.split(',')[1], 'base64').length > 10 * 1024 * 1024) throw failure('الصورة تتجاوز 10 ميغابايت', 413);
  const response = await request('https://upload.theapi.app/api/ephemeral_resource', { method: 'POST', signal: AbortSignal.timeout(60_000), headers: { 'Content-Type': 'application/json', 'x-api-key': input.key }, body: JSON.stringify({ file_name: input.fileName, file_data: input.data }) });
  const result = await response.json();
  if (!response.ok || result.code !== 200 || !/^https:\/\//i.test(result.data?.url || '')) throw failure('تعذّر رفع الصورة إلى PiAPI. رفع الملفات يتطلب خطة Creator أو أعلى.', 502);
  return { url: result.data.url };
}

export function createLocalServer({ root = ROOT, dataDir = join(ROOT, '.local-agent'), launch = launchDocker, ready = installedImage, upload = uploadPiapi,
  launchNative = launchNativeCodex, nativeReady = nativeRuntimeStatus, maxConcurrent = concurrentLimit(), now = Date.now,
  market = createMarketFeed({ dataDir }) } = {}) {
  const csrf = randomBytes(32).toString('hex');
  const files = createFileService(resolve(dataDir));
  const runs = new Map();
  const active = new Map();
  const starting = new Set(), resources = new Map(), secrets = new Map(), workspaceActions = new Set();
  let closing = false;
  const projectWrites = new Map();
  const saveProjectState = p => {
    const state = JSON.stringify(p.state);
    const write = (projectWrites.get(p.statePath) || Promise.resolve()).catch(() => {}).then(async () => {
      const temporary = join(p.base, `state-${randomUUID()}.tmp`);
      await writeFile(temporary, state); await rename(temporary, p.statePath);
    });
    projectWrites.set(p.statePath, write); return write;
  };
  const store = createRunStore(resolve(dataDir));
  let initialized = false;
  const loaded = store.loadAll({ summariesBefore: now() - 3600_000 }).then(saved => { for (const run of saved) runs.set(run.id, run); initialized = true; });
  const capacity = concurrentLimit(maxConcurrent);
  let workspaces;
  const projectActive = id => active.has(id) || starting.has(id);
  const busy = id => projectActive(id) || workspaceActions.has(id) || workspaces?.isBusy(id);
  const canonicalInside = (root, candidate) => { const path = relative(root, candidate); return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)); };
  const reserve = async (id, requested) => {
    const entries = [];
    for (const entry of requested) entries.push({ path: await realpath(entry.path), write: entry.write });
    for (const [other, locks] of resources) {
      if (other === id) continue;
      for (const entry of entries) for (const lock of locks) {
        if ((entry.write || lock.write) && (canonicalInside(entry.path, lock.path) || canonicalInside(lock.path, entry.path))) throw failure('هذا المجلد مستخدم في مهمة أخرى؛ انتظر اكتمالها لحماية التعديلات.', 409);
      }
    }
    resources.set(id, entries);
  };
  const release = id => { starting.delete(id); if (!active.has(id)) resources.delete(id); };
  const persist = async (run, immediate = false) => { run.updatedAt = now(); await store.save(run, secrets.get(run.id) || [], immediate); };
  const project = async id => {
    if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id)) throw failure('معرّف مشروع غير صالح');
    const base = join(dataDir, hash(id));
    const workspace = join(base, 'workspace');
    const sessions = join(base, 'sessions');
    await mkdir(workspace, { recursive: true });
    await mkdir(sessions, { recursive: true });
    const statePath = join(base, 'state.json');
    let state;
    try { state = JSON.parse(await readFile(statePath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; state = { revision: 0, files: [], sessions: {} }; }
    if (state.isolation) await verifyIsolatedWorkspace(state.isolation);
    if (state.directory && await realpath(state.directory) !== state.directory) throw failure('تغيّر مكان مجلد المشروع. أعد ربطه قبل المتابعة.', 409);
    return { base, workspace: state.isolation?.executionDirectory || state.directory || workspace, sessions, statePath, state };
  };
  workspaces = createWorkspaceService({ getProject: project, isProjectBusy: projectActive });
  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || '';
      const port = server.address()?.port;
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return json(res, 403, { error: 'Local access only' });
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/api/agent/health' && req.method === 'GET') {
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        return json(res, 200, { local: true, ready: initialized && !closing, fileSearchVersion: FILE_SEARCH_VERSION, executionVersion: 1 });
      }
      await loaded;
      if (closing) return json(res, 503, { error: 'تُغلق خدمة التنفيذ وتحفظ المهام حاليًا.' });
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        const binaryInput = req.method === 'POST' && url.pathname === '/api/agent/input';
        const contentType = binaryInput ? /^application\/octet-stream(?:;|$)/i.test(req.headers['content-type'] || '') : req.headers['content-type']?.startsWith('application/json');
        if (req.method !== 'GET' && (req.headers.origin !== `http://${host}` || req.headers['x-sowalif-csrf'] !== csrf || !contentType)) return json(res, 403, { error: 'افتح الخدمة من واجهة نواة AI المحلية' });
        if (binaryInput) {
          const p = await project(url.searchParams.get('project'));
          return json(res, 201, await stageInput(p.base, url.searchParams.get('name'), req));
        }
        if (req.method === 'GET' && url.pathname === '/api/agent/input') {
          if ((req.headers.origin && req.headers.origin !== `http://${host}`) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'افتح المرفقات من واجهة نواة AI المحلية.' });
          const p = await project(url.searchParams.get('project'));
          return json(res, 200, await readInputMetadata(p.base, url.searchParams.get('id')));
        }
        if (url.pathname.startsWith('/api/market/')) {
          if ((req.headers.origin && req.headers.origin !== `http://${host}`) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) return json(res, 403, { error: 'افتح السوق من واجهة نواة AI.' });
          const action = url.pathname.slice('/api/market/'.length);
          if (req.method === 'GET') {
            if (action === 'status') return json(res, 200, { ...await market.status(), csrf });
            if (action === 'events') return json(res, 200, await market.events(url.searchParams.get('asset')));
            if (action === 'article') return json(res, 200, await market.article(url.searchParams.get('id')));
          } else if (req.method === 'POST') {
            if (action === 'config') return json(res, 200, await market.configure(await body(req, 16000)));
            if (action === 'refresh') { await body(req, 1000); return json(res, 200, await market.refresh()); }
          }
          return json(res, 404, { error: 'الخدمة غير متاحة.' });
        }
        if (url.pathname.startsWith('/api/files/')) {
          if ((req.headers.origin && req.headers.origin !== `http://${host}`) ||
              ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
            return json(res, 403, { error: 'افتح الخدمة من واجهة نواة AI المحلية' });
          }
          const action = url.pathname.slice('/api/files/'.length);
          if (action === 'session' && req.method === 'GET') return json(res, 200, { csrf, fileSearchVersion: FILE_SEARCH_VERSION });
          if (action === 'roots' && req.method === 'GET') return json(res, 200, await files.readRoots());
          if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
          const input = await body(req, action === 'change' ? 7 * 1024 * 1024 : 32 * 1024);
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure('الطلب غير صالح.');
          if (action === 'roots') return json(res, 200, await files.changeRoots(input));
          if (action === 'change') return json(res, 200, await files.change(input));
          if (action === 'read') return json(res, 200, await files.read(input));
          if (action === 'scan') {
            const disconnected = new AbortController();
            res.once('close', () => disconnected.abort());
            const result = await files.scan(input, disconnected.signal);
            if (!res.destroyed) return json(res, 200, result);
            return;
          }
          return json(res, 404, { error: 'Not found' });
        }
        if (url.pathname === '/api/agent/status' && req.method === 'GET') {
          const [image, nativeRuntime] = await Promise.all([ready('claude'), nativeReady()]);
          const engines = image === LEGACY_IMAGE ? LEGACY_ENGINES : image ? Object.keys(CODING_ENGINES) : [];
          if (nativeRuntime?.available && !engines.includes('codex')) engines.push('codex');
          return json(res, 200, { local: true, ready: Boolean(image) || nativeRuntime?.available === true, dockerReady: Boolean(image), nativeRuntime, csrf, engines, originalAttachments: true, documentTools: [IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE, DOCUMENT_IMAGE].includes(image), codexOpenRouter: [IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE].includes(image) || nativeRuntime?.available === true, comparisonVersion: COMPARISON_VERSION, comparisonReady: [IMAGE, COMPARISON_IMAGE].includes(image), browserToolsReady: image === IMAGE || nativeRuntime?.available === true, teamReady: image === IMAGE || nativeRuntime?.available === true, fileSearchVersion: FILE_SEARCH_VERSION, taskStoreVersion: TASK_STORE_VERSION, executionVersion: 1, maxConcurrent: capacity });
        }
        if (url.pathname === '/api/agent/tasks' && ['GET', 'POST'].includes(req.method)) {
          const input = req.method === 'POST' ? await body(req) : { projectIds: [url.searchParams.get('projectId')] };
          if (!Array.isArray(input.projectIds) || !input.projectIds.length || input.projectIds.some(id => typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id))) throw failure('حدد المشاريع المطلوبة لعرض المهام.');
          const selected = new Set(input.projectIds);
          const tasks = [...runs.values()].filter(run => selected.has(run.projectId)).sort((a, b) => b.createdAt - a.createdAt).map(run => briefRun(publicRun(run, secrets.get(run.id) || [])));
          return json(res, 200, { tasks, maxConcurrent: capacity });
        }
        if (url.pathname === '/api/agent/workspaces' && req.method === 'POST') {
          const input = await body(req);
          const actions = { get: () => workspaces.get(input.projectId), create: () => workspaces.create(input.projectId), review: () => workspaces.review(input.projectId), apply: () => workspaces.apply(input.projectId, { reviewId: input.reviewId, paths: input.paths }), discard: () => workspaces.discard(input.projectId, { confirmDiscard: input.confirmDiscard }) };
          if (!Object.hasOwn(actions, input.action)) throw failure('اختر إجراء مساحة العمل.');
          if (input.action === 'get') return json(res, 200, await actions.get());
          if (busy(input.projectId)) throw failure('انتظر انتهاء مهمة المشروع قبل تغيير نسخة العمل.', 409);
          workspaceActions.add(input.projectId);
          try {
            const p = await project(input.projectId);
            await reserve(input.projectId, [{ path: p.workspace, write: true }, ...(p.state.directory ? [{ path: p.state.directory, write: true }] : [])]);
            return json(res, 200, await actions[input.action]());
          } finally { workspaceActions.delete(input.projectId); release(input.projectId); }
        }
        if (url.pathname === '/api/agent/comparisons' && req.method === 'POST') {
          const input = await body(req);
          if (busy(input.projectId)) throw failure('انتظر انتهاء تنفيذ المشروع أولًا قبل مقارنة المجلدين.', 409);
          starting.add(input.projectId);
          try {
            const p = await project(input.projectId);
            if (p.state.isolation) throw failure('اعتمد مساحة العمل المعزولة أو أغلقها قبل بدء مقارنة النسخ.', 409);
            await reserve(input.projectId, [{ path: input.sourceDirectory, write: false }, { path: input.targetDirectory, write: false }]);
            const comparison = await createComparison(input);
            await saveComparison(p.base, comparison);
            if (p.state.directory !== comparison.targetDirectory) p.state.sessions = {};
            p.state.directory = comparison.targetDirectory;
            p.state.comparisonId = comparison.id;
            await saveProjectState(p);
            return json(res, 201, publicComparison(comparison));
          } finally { release(input.projectId); }
        }
        const rollbackMatch = /^\/api\/agent\/comparisons\/([a-f0-9-]+)\/rollback$/i.exec(url.pathname);
        if (rollbackMatch && req.method === 'POST') {
          const input = await body(req);
          if (busy(input.projectId)) throw failure('انتظر انتهاء تنفيذ المشروع قبل الاسترجاع.', 409);
          starting.add(input.projectId);
          try {
            const p = await project(input.projectId);
            await reserve(input.projectId, [{ path: p.workspace, write: true }]);
            const comparison = await loadComparison(p.base, rollbackMatch[1]);
            if (p.state.comparisonId !== comparison.id) throw failure('تغيّر ربط المقارنة؛ افتح التقرير الحالي.', 409);
            const restored = await rollbackComparison(comparison, p.state.directory);
            await saveComparison(p.base, comparison);
            p.state.revision++;
            p.state.sessions = {};
            delete p.state.lastRun;
            await saveProjectState(p);
            return json(res, 200, { ...publicComparison(comparison), ...restored });
          } finally { release(input.projectId); }
        }
        const comparisonMatch = /^\/api\/agent\/comparisons\/([a-f0-9-]+)$/i.exec(url.pathname);
        if (comparisonMatch && req.method === 'GET') {
          if ((req.headers.origin && req.headers.origin !== `http://${host}`) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) throw failure('افتح المقارنة من واجهة نواة AI المحلية.', 403);
          const p = await project(url.searchParams.get('projectId'));
          const comparison = await loadComparison(p.base, comparisonMatch[1]);
          if (!busy(comparison.projectId) && ['analyzing', 'applying'].includes(comparison.state)) {
            starting.add(comparison.projectId);
            try {
              comparison.state = 'failed';
              comparison.error = comparison.backup
                ? 'انقطع التنفيذ قبل تسجيل نتيجته. النسخة الاحتياطية المحلية محفوظة؛ يلزم مراجعة التغييرات يدويًا لأن الاسترجاع التلقائي قد يستبدل تعديلات أحدث.'
                : 'انقطع التحليل قبل اكتماله. أعد مقارنة النسختين.';
              await saveComparison(p.base, comparison);
            } finally { release(comparison.projectId); }
          }
          return json(res, 200, publicComparison(comparison));
        }
        if (url.pathname === '/api/agent/link' && req.method === 'POST') {
          const { projectId, directory } = await body(req);
          if (busy(projectId)) throw failure('انتظر انتهاء تنفيذ المشروع أولاً', 409);
          starting.add(projectId);
          try {
          if (typeof directory !== 'string' || resolve(directory) !== directory || directory.includes(',') || /[\r\n\0]/.test(directory)) throw failure('الصق المسار الكامل لمجلد المشروع');
          const canonical = await realpath(directory);
          if (!(await lstat(canonical)).isDirectory() || dirname(canonical) === canonical) throw failure('اختر مجلد المشروع نفسه');
          const p = await project(projectId);
          if (p.state.isolation) throw failure('اعتمد مساحة العمل المعزولة أو أغلقها قبل تغيير المجلد.', 409);
          await reserve(projectId, [{ path: canonical, write: true }]);
          p.state.directory = canonical;
          p.state.sessions = {};
          delete p.state.comparisonId;
          await saveProjectState(p);
          return json(res, 200, { directory: canonical });
          } finally { release(projectId); }
        }
        if (url.pathname === '/api/agent/git' && req.method === 'POST') {
          const { projectId, action, message } = await body(req);
          if (busy(projectId)) throw failure('انتظر انتهاء تنفيذ المشروع أولاً', 409);
          starting.add(projectId);
          try {
            const p = await project(projectId);
            const { state } = p;
            await reserve(projectId, [{ path: p.workspace, write: true }]);
            if (state.isolation) throw failure('راجع تغييرات مساحة العمل المعزولة واعتمدها قبل Git.', 409);
            if (!state.directory || await realpath(state.directory) !== state.directory) throw failure('اربط مجلد المشروع أولاً');
            const git = (...args) => command('git', ['-C', state.directory, '-c', 'core.hooksPath=/dev/null', ...args]);
            const paths = ['.', ':(top,exclude).sowalif-inputs', ':(top,exclude)outputs'];
            const top = await git('rev-parse', '--show-toplevel');
            if (await realpath(top.trim()) !== state.directory) throw failure('اختر جذر مستودع Git');
            if (action === 'status') return json(res, 200, { text: await git('status', '--short', '--untracked-files=all', '--', ...paths) });
            if (action === 'commit') {
              if (typeof message !== 'string' || !message.trim() || message.length > 160 || /[\r\n\0]/.test(message)) throw failure('اكتب وصفًا للتعديل');
              const status = await git('status', '--porcelain', '--untracked-files=all', '--', ...paths);
              if (!status.trim()) throw failure('لا توجد تغييرات للحفظ');
              await git('add', '-A', '--', ...paths);
              // --only also excludes private files previously staged by another tool.
              return json(res, 200, { text: await git('commit', '--only', '-m', message.trim(), '--', ...paths) });
            }
            if (action === 'push') {
              const remote = (await git('remote', 'get-url', '--push', 'origin')).trim();
              if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[\w-]+\/[\w.-]+$/i.test(remote)) throw failure('اضبط origin على مستودع GitHub');
              const branch = (await git('symbolic-ref', 'HEAD')).trim();
              await git('push', '--', 'origin', `HEAD:${branch}`);
              return json(res, 200, { text: `تم الرفع إلى ${branch.slice('refs/heads/'.length)}.` });
            }
            throw failure('عملية Git غير مدعومة');
          } finally { release(projectId); }
        }
        if (url.pathname === '/api/media/upload' && req.method === 'POST') return json(res, 200, await upload(await body(req, 15 * 1024 * 1024)));
        if (url.pathname === '/api/agent/artifact' && req.method === 'GET') {
          const p = await project(url.searchParams.get('project'));
          const path = url.searchParams.get('path');
          const { handle, size } = await openArtifact(p.workspace, path);
          const extension = extname(path).slice(1);
          const fallback = /^[a-z0-9]{1,12}$/i.test(extension) ? `download.${extension}` : 'download';
          const filename = encodeURIComponent(path.split('/').at(-1)).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
          res.setHeader('Content-Disposition', `attachment; filename="${fallback}"; filename*=UTF-8''${filename}`);
          res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          try { await pipeline(handle.createReadStream({ autoClose: false }), res); }
          finally { await handle.close(); }
          return;
        }
        if (url.pathname === '/api/agent/project' && req.method === 'GET') {
          const id = url.searchParams.get('id');
          const p = await project(id);
          if (active.has(id)) {
            const activeRun = active.get(id);
            return json(res, 200, { activeRun, activeEngine: runs.get(activeRun)?.engine });
          }
          const last = [...runs.values()].reverse().find(run => run.projectId === id);
          const previous = last ? { lastRun: last.id, lastEngine: last.engine } : {};
          if ([...runs.values()].some(run => run.projectId === id && run.state === 'interrupted' && !run.recovered)) previous.recoveryRequired = true;
          if (p.state.directory) return json(res, 200, { ...previous, directory: p.state.directory, revision: p.state.revision, artifacts: await listArtifacts(p.workspace) });
          return json(res, 200, { ...previous, revision: p.state.revision, files: await snapshot(p.workspace), artifacts: await listArtifacts(p.workspace) });
        }
        if (url.pathname === '/api/agent/recover' && req.method === 'POST') {
          const input = await body(req);
          if (busy(input.projectId)) throw failure('يوجد تنفيذ جارٍ للمشروع؛ تابعه أولاً', 409);
          starting.add(input.projectId);
          try {
            const p = await project(input.projectId);
            await reserve(input.projectId, [{ path: p.workspace, write: true }]);
            if (!p.state.directory) { p.state.files = await snapshot(p.workspace); p.state.revision++; }
            for (const old of runs.values()) if (old.projectId === input.projectId && old.state === 'interrupted' && !old.recovered) {
              const run = old.archived ? await store.read(old.id) : old;
              if (!run) throw failure('تعذّر فتح سجل المهمة المنقطعة قبل الاسترجاع.', 409);
              run.recovered = true; run.recoverable = false; run.revision = p.state.revision;
              if (!p.state.directory) run.files = p.state.files;
              if (run.sessionKey && run.sessionId) p.state.sessions[run.sessionKey] = run.sessionId;
              await persist(run, true);
              runs.set(run.id, old.archived ? compactRun(run) : run);
            }
            await saveProjectState(p);
            return json(res, 200, { ...(p.state.directory ? { directory: p.state.directory } : { files: p.state.files }), revision: p.state.revision, artifacts: await listArtifacts(p.workspace), recoveryRequired: false });
          } finally { release(input.projectId); }
        }
        if (url.pathname === '/api/agent/runs' && req.method === 'POST') {
          // Project transfers can contain large binary files encoded as base64.
          // Do not impose a separate app-size ceiling; available Node memory and
          // disk space still bound this JSON transport, unlike linked folders.
          const input = await body(req, Infinity);
          if (busy(input.projectId)) throw failure('يوجد تنفيذ جارٍ لهذا المشروع؛ انتظر أو أوقفه أولاً', 409);
          if (active.size + starting.size >= capacity) throw failure('وصل عدد المهام المتوازية للحد المتاح؛ تابع المهام الحالية ثم أعد المحاولة.', 429);
          if ([...runs.values()].some(run => run.projectId === input.projectId && run.state === 'interrupted' && !run.recovered)) throw failure('انقطع تنفيذ سابق لهذا المشروع. استرجع ملفات الكمبيوتر وراجعها قبل المتابعة.', 409);
          const runLimits = executionLimits(input.execution);
          const engine = codingEngineById(input.engine);
          if (!engine?.providers.includes(input.provider)) throw failure('اختر مزوّد محرك البرمجة الصحيح');
          if (typeof input.key !== 'string' || input.key.length < 8 || input.key.length > 512) throw failure('أدخل مفتاح المزوّد');
          if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 20_000) throw failure('اكتب طلباً ضمن 20 ألف حرف');
          if (input.projectRevision !== undefined && (!Number.isSafeInteger(input.projectRevision) || input.projectRevision < 0)) throw failure('إصدار مشروع المتصفح غير صالح. افتح المحادثة من جديد.');
          if (input.model && (typeof input.model !== 'string' || input.model.length > 150 || /[\r\n\0]/.test(input.model))) throw failure('معرّف نموذج غير صالح');
          if (input.autoApprove !== undefined && typeof input.autoApprove !== 'boolean') throw failure('إعداد صلاحية التنفيذ غير صالح');
          if (!Array.isArray(input.files)) throw failure('ملفات غير صالحة');
          if (runLimits.runtime === 'windows' && (input.engine !== 'codex' || input.comparison)) throw failure('تشغيل ويندوز متاح لمحرك Codex؛ مقارنة النسخ تستخدم بيئة Docker المحمية.');
          let files = [];
          starting.add(input.projectId);
          let p;
          let image;
          let originalInputs = [];
          let comparison, comparisonTask;
          const model = input.model || codingModelConfig(engine, input.provider).defaultModel;
          try {
            if (runLimits.runtime === 'windows') {
              const native = await nativeReady();
              if (!native?.available) throw failure(native?.error || 'محرك Codex لويندوز غير متاح. جهّزه أو اختر Docker.', 503);
            } else image = await ready(input.engine, input.provider);
            if (runLimits.runtime === 'docker' && !image) throw failure('بيئة Docker لهذا المحرك غير جاهزة؛ شغّل إعداد المحرك أولاً', 503);
            if (runLimits.runtime === 'docker' && input.engine === 'codex' && input.provider === 'openrouter' && typeof image === 'string' && ![IMAGE, COMPARISON_IMAGE, OPENROUTER_IMAGE].includes(image)) {
              throw failure('ربط Codex مع OpenRouter يحتاج تحديث بيئة المحرك: شغّل npm run agent:setup ثم أعد تشغيل خدمة نواة AI.', 503);
            }
            if (runLimits.runtime === 'docker' && LEGACY_ENGINES.includes(input.engine) && (runLimits.browserTools || runLimits.teamMode) && typeof image === 'string' && image !== IMAGE) {
              throw failure('أدوات المتصفح والمساعدين تحتاج تحديث بيئة المحرك: شغّل npm run agent:setup، أو عطّلها مؤقتًا من أدوات الشغل.', 503);
            }
            p = await project(input.projectId);
            if (Boolean(input.direct) !== Boolean(p.state.directory)) throw failure('أعد ربط مجلد المشروع من قسم الشغل.', 409);
            if (p.state.directory && await realpath(p.state.directory) !== p.state.directory) throw failure('تغيّر مسار المجلد. اربطه من جديد.');
            if (p.state.isolation && await realpath(p.workspace) !== p.workspace) throw failure('تغيّر مسار مساحة العمل المعزولة. راجعها قبل التنفيذ.', 409);
            if (input.comparison !== undefined) {
              if (p.state.isolation) throw failure('اعتمد مساحة العمل المعزولة أو أغلقها قبل المقارنة.', 409);
              if (!input.direct || !input.comparison || typeof input.comparison !== 'object') throw failure('اختر مجلدَي المقارنة من قسم الشغل أولًا.');
              if (typeof image === 'string' && ![IMAGE, COMPARISON_IMAGE].includes(image)) throw failure('مقارنة النسخ تحتاج تحديث بيئة المحرك: شغّل npm run agent:setup ثم أعد تشغيل خدمة نواة AI.', 503);
              comparison = await loadComparison(p.base, input.comparison.id);
              if (p.state.comparisonId !== comparison.id) throw failure('تغيّر ربط المشروع أو تقرير المقارنة؛ أعد المقارنة.', 409);
              comparisonTask = comparisonRun(comparison, input.comparison);
              try { await verifyComparison(comparison, p.state.directory); }
              catch (error) { comparison.state = 'stale'; comparison.error = error.message; await saveComparison(p.base, comparison); throw error; }
            }
            await reserve(input.projectId, [{ path: p.workspace, write: comparisonTask?.mode !== 'analyze' }, ...(comparisonTask ? [{ path: comparison.sourceDirectory, write: false }] : [])]);
            if (!p.state.directory) {
            files = mergeProjectFiles([], input.files);
            if ((input.workspaceRevision || 0) !== p.state.revision) throw failure('يوجد عمل محفوظ في الكمبيوتر. استخدم «استرجاع ملفات الكمبيوتر» قبل بدء طلب جديد.', 409);
            // Never overwrite a changed workspace from an old browser snapshot.
            const current = await snapshot(p.workspace);
            if (p.state.revision && JSON.stringify(current) !== JSON.stringify(p.state.files)) throw failure('تغيّرت ملفات الكمبيوتر خارج نواة AI؛ استرجعها أولاً.', 409);
            for (const file of p.state.files) if (!files.some(f => f.path === file.path)) await unlink(await safeFile(p.workspace, file.path)).catch(e => { if (e.code !== 'ENOENT') throw e; });
            for (const file of files) await writeFile(await safeFile(p.workspace, file.path, true), projectFileBytes(file));
            p.state.files = files;
            await saveProjectState(p);
            }
            if (!comparisonTask) originalInputs = await materializeInputs(p.base, p.workspace, input.attachments);
            else {
              if (comparisonTask.mode === 'apply') await backupComparison(p.base, comparison);
              comparison.state = comparisonTask.mode === 'analyze' ? 'analyzing' : 'applying';
              comparison.error = undefined;
              if (comparisonTask.mode === 'analyze') { comparison.features = []; comparison.summary = ''; }
              await saveComparison(p.base, comparison);
            }
          } catch (error) { release(input.projectId); throw error; }
          const id = randomUUID();
          const sessionKey = `${input.engine}:${input.provider}:${model || 'default'}:${runLimits.runtime}${p.state.isolation ? `:workspace:${p.state.isolation.id}` : ''}${comparisonTask ? `:comparison:${comparison.id}:${comparisonTask.mode}` : ''}`;
          const legacySessionKey = `${input.engine}:${input.provider}:${model || 'default'}${comparisonTask ? `:comparison:${comparison.id}:${comparisonTask.mode}` : ''}`;
          const run = { id, projectId: input.projectId, projectRevision: input.projectRevision, engine: input.engine, runtime: runLimits.runtime, runLimits, state: 'running', text: '', events: [], approvals: [], before: files, revision: p.state.revision, sessionKey, createdAt: now(),
            ...(comparisonTask ? { comparisonId: comparison.id, comparisonMode: comparisonTask.mode } : {}) };
          runs.set(id, run); active.set(input.projectId, id);
          starting.delete(input.projectId);
          secrets.set(id, [input.key]);
          try { await persist(run, true); }
          catch (error) { runs.delete(id); active.delete(input.projectId); resources.delete(input.projectId); secrets.delete(id); throw failure('تعذّر حفظ سجل المهمة؛ لم يبدأ التنفيذ.', 507); }
          const clean = value => String(value || '').replaceAll(input.key, '[key]').slice(0, 12000);
          const emit = event => {
            if (closing || settled) return;
            run.updatedAt = now();
            if (event.type === 'session') {
              run.sessionId = clean(event.id); p.state.sessions[sessionKey] = run.sessionId;
              void saveProjectState(p).catch(() => { run.persistenceError = 'تعذّر حفظ جلسة المحرك على القرص.'; void persist(run); });
              void persist(run); return;
            }
            if (event.type === 'delta') { const text = run.text + clean(event.text); if (text.length > 100_000) run.truncated = true; run.text = text.slice(0, 100_000); void persist(run); return; }
            if (event.type === 'approval') { run.approvals.push({ id: event.id, tool: clean(event.tool), input: { command: clean(event.input?.command), description: clean(event.input?.description) } }); void persist(run); return; }
            if (event.type === 'error') run.error = clean(event.message);
            if (event.type === 'result') { run.result = { type: 'result', sessionId: clean(event.sessionId), cost: event.cost, turns: event.turns }; run.completed = true; void persist(run); return; }
            run.events.push({ ...event, text: clean(event.text), input: clean(event.input) });
            if (run.events.length > 80) run.truncated = true;
            run.events = run.events.slice(-80); void persist(run);
          };
          let settled = false;
          const done = async error => {
            if (settled) return;
            settled = true;
            if (closing) return;
            try {
              run.artifacts = comparisonTask?.mode === 'analyze' ? [] : await listArtifacts(p.workspace);
              if (p.state.directory) run.directory = p.state.directory;
              else p.state.files = run.files = await snapshot(p.workspace);
              if (comparisonTask?.mode !== 'analyze') p.state.revision++;
              if (run.sessionId) p.state.sessions[sessionKey] = run.sessionId;
              await saveProjectState(p);
              run.revision = p.state.revision;
              for (const preview of ['dist/index.html', 'index.html']) {
                try { if ((await lstat(join(p.workspace, preview))).isFile()) { run.previewPath = preview; break; } } catch {}
              }
            } catch (e) { run.error ||= clean(e.message); }
            run.error ||= error ? clean(error.message) : !run.completed ? 'انتهى المحرك بدون نتيجة مكتملة' : undefined;
            run.state = run.stopped ? 'stopped' : run.error ? 'failed' : 'completed';
            if (comparisonTask) {
              if (comparisonTask.mode === 'apply' && comparison.backup) {
                try { await finishComparisonApply(comparison, p.state.directory); }
                catch (error) { run.error ||= clean(error.message); run.state = 'failed'; }
              }
              if (run.state === 'completed') {
                if (comparisonTask.mode === 'analyze') {
                  try {
                    // Read-only analysis must describe exactly the still-current pair.
                    await verifyComparison(comparison, p.state.directory);
                    Object.assign(comparison, parseComparisonPlan(run.text, comparison), { state: 'analyzed', error: undefined });
                  } catch (error) { comparison.state = error.code === 409 ? 'stale' : 'failed'; comparison.error = clean(error.message); run.error = clean(error.message); run.state = 'failed'; }
                } else comparison.state = 'applied';
              } else { comparison.state = 'failed'; comparison.error = run.error || 'توقّفت مقارنة النسختين قبل اكتمال النتيجة.'; }
              comparison.lastRun = run.id;
              comparison.updatedAt = Date.now();
              try { await saveComparison(p.base, comparison); }
              catch (error) { run.error ||= clean(error.message); run.state = 'failed'; }
            }
            run.approvals = [];
            try { await persist(run, true); } catch { run.error ||= 'تعذّر حفظ نتيجة المهمة في السجل الدائم؛ الملفات باقية على الكمبيوتر.'; run.state = 'failed'; }
            active.delete(input.projectId);
            resources.delete(input.projectId);
            delete run.handle;
            // Keep searchable history while releasing old file snapshots from memory.
            for (const [key, old] of runs) if (key !== id && old.state !== 'running' && !old.archived && now() - (old.updatedAt || old.createdAt) > 3600_000) {
              runs.set(key, compactRun(old)); secrets.delete(key);
            }
          };
          const context = comparisonTask ? 'You are working in Nawa AI. Reply in the user language. ' + comparisonTask.prompt
            : 'You are working in Nawa AI. Work only in /workspace. Implement the requested task and run relevant tests, reporting actual results. For web projects provide a runnable preview: use standalone HTML when appropriate, or build the requested framework into dist/index.html with relative asset URLs (for Vite use base ./). You can also create real downloadable PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, ZIP and image files whenever the user asks, without requiring a special mode or toggle. Save final deliverables in /workspace/outputs/ with descriptive filenames; put generation scripts outside outputs. Python packages reportlab, docx, openpyxl, pptx, arabic_reshaper and bidi plus Noto Arabic fonts are preinstalled. Use proper RTL and Arabic shaping/fonts for Arabic documents. Verify generated files open correctly; never merely rename plain text to a binary extension. Excel formulas must be real formulas; clearly distinguish calculated/cached values if no calculation engine is available. The workspace may include uploaded binary files and archives; preserve their original bytes. Inspect or extract archive contents only when relevant to the user request. Before extracting, reject absolute paths, parent traversal, symlinks and entries outside the chosen folder; do not overwrite existing files without review. For ZIP output use real compression such as Python zipfile.ZIP_DEFLATED, not a stored-only archive. The app automatically exposes outputs as download links; do not invent public URLs. Reply in the user language. ' + DEPLOYMENT_GUIDANCE + '\n\n' + input.prompt + inputManifestPrompt(originalInputs);
          try {
            const nativeContext = `You are working in Nawa AI on Windows. The project working directory is ${p.workspace}. Work only inside that project and use its existing tools. Use PowerShell and Windows-compatible commands. Inspect installed compilers, runtimes and dependencies before assuming they are present; do not assume the Linux/Docker document stack is installed. Implement the requested changes and run relevant checks, reporting actual results. Save user-requested deliverables under the project's outputs directory. ${DEPLOYMENT_GUIDANCE}\n\n${input.prompt}${inputManifestPrompt(originalInputs).replaceAll('/workspace/', p.workspace.replaceAll('\\', '/') + '/')}`;
            run.handle = (runLimits.runtime === 'windows' ? launchNative : launch)({ workspace: p.workspace, sessions: p.sessions, image: typeof image === 'string' ? image : IMAGE, runLimits, git: p.state.isolation?.git,
              ...(comparisonTask ? { reference: comparison.sourceDirectory, readOnlyWorkspace: comparisonTask.mode === 'analyze' } : {}),
              config: { engine: input.engine, provider: input.provider, key: input.key, model,
                ...(comparisonTask ? { comparisonMode: comparisonTask.mode, referencePath: '/reference', readOnlyWorkspace: comparisonTask.mode === 'analyze' } : {}),
                prompt: runLimits.runtime === 'windows' ? nativeContext : comparisonTask ? context : context + '\n\n' + (p.state.directory
                  ? 'Workspace source: original linked project folder. /workspace is mounted directly from that folder, not reconstructed from the browser file list. Inspect the real filesystem with your tools; a file absent from the browser import is not evidence that it is absent from the project. Existing Git metadata, project instructions, local environment files and dependencies remain in the original folder. Use local configuration when needed by build and test commands without printing credentials or copying their values into chat, generated source or publishable outputs.'
                  : 'Workspace source: imported project copy. Only files actually present under /workspace are available. Inspect the filesystem before editing; do not claim to have read or verified omitted files. If required project configuration or dependencies are missing, identify the missing paths and explain what is needed to run the relevant checks.'),
                runLimits, browserTools: runLimits.browserTools, teamMode: runLimits.teamMode,
                budget: Math.max(.1, Math.min(10, Number(input.budget) || 2)), sessionId: p.state.sessions[sessionKey] || (runLimits.runtime === 'docker' && !p.state.isolation ? p.state.sessions[legacySessionKey] : undefined), autoApprove: input.autoApprove === true }, emit, done });
          } catch (e) { await done(e); }
          return json(res, 202, { id });
        }
        const match = /^\/api\/agent\/runs\/([\w-]+)(?:\/(approval|stop))?$/.exec(url.pathname);
        let run = match && runs.get(match[1]);
        if (run?.archived && req.method === 'GET' && !match[2]) run = await store.read(run.id);
        if (!run) return json(res, 404, { error: 'المهمة غير موجودة؛ استرجع ملفات الكمبيوتر إن أُعيد تشغيل الخدمة' });
        if (req.method === 'GET' && !match[2]) {
          return json(res, 200, publicRun(run, secrets.get(run.id) || []));
        }
        if (req.method === 'POST' && match[2] === 'approval') {
          const answer = await body(req);
          if (!run.approvals.some(a => a.id === answer.id) || run.state !== 'running') throw failure('انتهت صلاحية الطلب');
          run.handle.send({ type: 'approval', id: answer.id, allow: answer.allow === true });
          run.approvals = run.approvals.filter(a => a.id !== answer.id);
          await persist(run, true);
          return json(res, 200, { ok: true });
        }
        if (req.method === 'POST' && match[2] === 'stop') {
          if (run.handle) { run.stopped = true; run.handle.stop(); }
          await persist(run, true);
          return json(res, 200, { ok: true });
        }
        return json(res, 405, { error: 'Method not allowed' });
      }
      if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
      if (url.pathname.startsWith('/preview/')) {
        const [, , projectId, ...parts] = url.pathname.split('/');
        const p = await project(projectId);
        const target = resolve(p.workspace, decodeURIComponent(parts.join('/')) || 'index.html');
        const real = await realpath(target);
        const canonicalRoot = await realpath(p.workspace);
        if (!real.startsWith(canonicalRoot + sep) || !/\.(html?|css|m?js|json|png|jpe?g|svg|webp|woff2?)$/i.test(real)) throw failure('معاينة غير متاحة', 404);
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'");
        res.setHeader('Access-Control-Allow-Origin', '*');
        return await serve(res, real);
      }
      const path = decodeURIComponent(url.pathname);
      if (!/^\/(?:index.html|oauth-microsoft.html|style.css|sw.js|manifest.webmanifest|icon-[\w.-]+\.png|(?:js|vendor)\/[\w.-]+\.(?:js|mjs))?$/.test(path)) throw failure('Not found', 404);
      return await serve(res, join(root, path === '/' ? 'index.html' : path));
    } catch (error) { if (!res.headersSent) json(res, error.statusCode || (typeof error.code === 'number' ? error.code : error.code === 'ENOENT' ? 404 : 400), { error: error.message }); else res.end(); }
  });
  server.on('listening', () => market.start());
  const closeServer = server.close.bind(server);
  server.close = callback => {
    closing = true;
    const saving = [];
    for (const run of runs.values()) if (run.state === 'running') {
      Object.assign(run, { state: 'interrupted', interrupted: true, recoverable: true, approvals: [], completed: false,
        error: 'أُغلقت خدمة التنفيذ. الملفات والجلسة محفوظتان؛ استرجع الملفات وراجعها ثم تابع المهمة.' });
      saving.push(persist(run, true)); run.handle?.stop();
    }
    return closeServer(error => {
      Promise.allSettled([...saving, ...projectWrites.values(), files.close()]).then(() => store.flush())
        .then(() => callback?.(error), failure => callback?.(error || failure));
    });
  };
  server.flushTasks = () => store.flush();
  server.isProjectBusy = busy;
  server.on('close', () => { market.close(); });
  return server;
}
async function serve(res, path) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
  const contents = await readFile(path);
  res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(contents);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createLocalServer();
  server.listen(4781, '127.0.0.1', () => console.log('Nawa AI local: http://127.0.0.1:4781'));
  process.on('SIGINT', () => { server.close(); setTimeout(() => process.exit(0), 3000).unref(); });
}
