import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { FILE_SEARCH_VERSION } from './search-capabilities.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const url = 'http://127.0.0.1:4781/';

export async function startLocalApp({ request = fetch, launch = spawn, base = root, platform = process.platform,
  log = console.log, error = console.error, startupTimeout = 15_000, pause = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  async function probe() {
    try {
      let response = await request(url + 'api/agent/health', { signal: AbortSignal.timeout(2500) });
      if (response.status === 404) response = await request(url + 'api/agent/status', { signal: AbortSignal.timeout(20_000) });
      const state = await response.json();
      if (!response.ok || state.local !== true) throw new Error('المنفذ المحلي مستخدم بواسطة خدمة أخرى.');
      return state;
    } catch (caught) {
      if (caught.cause?.code === 'ECONNREFUSED' || /connection refused/i.test(caught.message)) return null;
      throw caught;
    }
  }
  let state;
  try { state = await probe(); }
  catch { error('خدمة نواة AI المحلية لا تستجيب بعد. انتظر قليلًا وأعد المحاولة؛ لم تُشغّل نسخة ثانية على نفس المنفذ.'); return false; }
  const running = state?.local === true;
  if (running && (!Number.isInteger(state.fileSearchVersion) || state.fileSearchVersion < FILE_SEARCH_VERSION)) {
    error('خدمة نواة AI المفتوحة بالخلفية تحتاج إعادة تشغيل لتفعيل تحديث بحث الملفات. أعد تشغيل خدمة نواة AI ثم افتح Start-Sowalif.cmd. إذا تعذّر إيقاف الخدمة، أعد تشغيل الكمبيوتر.');
    return false;
  }
  if (!running) {
    await mkdir(join(base, '.local-agent'), { recursive: true });
    const out = await open(join(base, '.local-agent/server.log'), 'a');
    try {
      const child = launch(process.execPath, [join(base, 'server/local-agent/server.mjs')], { cwd: base, detached: true, windowsHide: true, stdio: ['ignore', out.fd, out.fd] });
      child.once?.('error', () => error('تعذّر بدء خدمة نواة AI. تحقق من تثبيت Node.js.'));
      child.unref();
    } finally { await out.close(); }
  }
  const deadline = Date.now() + startupTimeout;
  while (!state || state.ready === false) {
    if (Date.now() >= deadline) { error('تعذّر إكمال بدء خدمة نواة AI. راجع .local-agent/server.log ثم أعد المحاولة.'); return false; }
    await pause(150);
    try { state = await probe(); } catch { /* The new server may still be initializing. */ }
  }
  log('Nawa AI: ' + url);
  // The launcher is explicitly opened by the user to open their local app.
  if (platform === 'win32') launch('powershell.exe', ['-NoProfile', '-Command', `Start-Process '${url}'`], { windowsHide: true, stdio: 'ignore' }).unref();
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!await startLocalApp()) process.exitCode = 1;
}
