import { mkdir, readFile, writeFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const TASK_STORE_VERSION = 1;
const idPattern = /^[a-f\d-]{36}$/i;
const fields = ['id', 'projectId', 'projectRevision', 'engine', 'runtime', 'state', 'text', 'events', 'approvals', 'before', 'files', 'revision', 'sessionKey', 'sessionId', 'createdAt', 'updatedAt', 'comparisonId', 'comparisonMode', 'artifacts', 'directory', 'previewPath', 'error', 'stopped', 'completed', 'truncated', 'interrupted', 'recoverable', 'recovered', 'persistenceError', 'progress', 'runLimits', 'result'];
const secretProperty = /^(?:key|apiKey|api_key|authToken|accessToken|refreshToken|authorization|password|config|handle)$/i;
function clean(value, secrets = []) {
  if (typeof value === 'string') return secrets.reduce((text, secret) => secret ? text.replaceAll(secret, '[key]') : text, value);
  if (Array.isArray(value)) return value.map(item => clean(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !secretProperty.test(key)).map(([key, item]) => [key, clean(item, secrets)]));
  return value;
}
export function storedRun(run, secrets = []) {
  return clean(Object.fromEntries(fields.filter(key => run[key] !== undefined).map(key => [key, run[key]])), secrets);
}
export function publicRun(run, secrets = []) {
  const { sessionKey, sessionId, ...value } = storedRun(run, secrets);
  return value;
}
export const briefRun = run => ({ id: run.id, projectId: run.projectId, engine: run.engine, runtime: run.runtime || 'docker', state: run.recovered ? 'recovered' : run.state,
  createdAt: run.createdAt, updatedAt: run.updatedAt || run.createdAt, revision: run.revision, error: run.error,
  recoverable: run.recoverable === true, truncated: run.truncated === true,
  progress: run.progress || run.events?.at(-1)?.text || (run.approvals?.length ? 'بانتظار الموافقة' : ''),
  previewPath: run.previewPath, comparisonId: run.comparisonId });
export const compactRun = run => ({ ...briefRun(run), archived: true, recovered: run.recovered, interrupted: run.interrupted,
  sessionKey: run.sessionKey, sessionId: run.sessionId, projectRevision: run.projectRevision });

export function createRunStore(dataDirectory, { delay = 150 } = {}) {
  const directory = join(dataDirectory, 'tasks');
  let queue = Promise.resolve();
  const pending = new Map(), timers = new Map(), versions = new Map();
  const write = (id, entry) => {
    const operation = queue.catch(() => {}).then(async () => {
      // Progress saves hold a live reference until this write actually runs.
      // A newer progress/terminal save can supersede an unwritten checkpoint.
      if (!entry.frozen && versions.get(id) !== entry.version) return;
      const value = entry.frozen ? entry.value : storedRun(entry.run, entry.secrets);
      const serialized = JSON.stringify(value);
      await mkdir(directory, { recursive: true });
      const temporary = join(directory, `${id}-${randomUUID()}.tmp`);
      await writeFile(temporary, serialized);
      await rename(temporary, join(directory, id + '.json'));
    });
    queue = operation; return operation;
  };
  async function save(run, secrets = [], immediate = false) {
    if (!idPattern.test(run.id)) throw new Error('Invalid persisted task ID');
    // Terminal snapshots must be immutable at the caller's checkpoint. Ordinary
    // token deltas should not clone all imported project files before debounce.
    const value = immediate ? storedRun(run, secrets) : undefined;
    const version = (versions.get(run.id) || 0) + 1;
    versions.set(run.id, version);
    const entry = immediate ? { frozen: true, value, version } : { run, secrets: [...secrets], version };
    pending.set(run.id, entry);
    if (!immediate) {
      if (!timers.has(run.id)) {
        const timer = setTimeout(() => {
          timers.delete(run.id); const latest = pending.get(run.id); pending.delete(run.id);
          if (latest) void write(run.id, latest).catch(() => {});
        }, delay);
        timer.unref?.(); timers.set(run.id, timer);
      }
      return;
    }
    clearTimeout(timers.get(run.id)); timers.delete(run.id); pending.delete(run.id);
    await write(run.id, entry);
  }
  async function read(id) {
    if (!idPattern.test(id)) return null;
    try {
      const value = JSON.parse(await readFile(join(directory, id + '.json'), 'utf8'));
      return value.id === id ? storedRun(value) : null;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function loadAll({ summariesBefore = -Infinity } = {}) {
    await mkdir(directory, { recursive: true });
    const runs = [];
    for (const name of await readdir(directory)) {
      if (!name.endsWith('.json') || !idPattern.test(name.slice(0, -5))) continue;
      try {
        const run = JSON.parse(await readFile(join(directory, name), 'utf8'));
        if (run.id + '.json' !== name || typeof run.projectId !== 'string') continue;
        if (['running', 'stopping', 'queued'].includes(run.state)) {
          Object.assign(run, { state: 'interrupted', interrupted: true, recoverable: true, approvals: [], completed: false,
            error: 'انقطعت خدمة التنفيذ. الملفات والجلسة محفوظتان؛ راجع النتيجة ثم تابع المهمة صراحةً.', updatedAt: Date.now() });
          await save(run, [], true);
        }
        runs.push(run.state !== 'running' && (run.updatedAt || run.createdAt) < summariesBefore ? compactRun(run) : run);
      } catch { /* An unreadable journal does not prevent opening other projects. */ }
    }
    return runs.sort((a, b) => a.createdAt - b.createdAt);
  }
  async function flush() {
    for (const [id, value] of pending) {
      clearTimeout(timers.get(id)); timers.delete(id); pending.delete(id); await write(id, value);
    }
    await queue;
  }
  return { save, read, loadAll, flush };
}
