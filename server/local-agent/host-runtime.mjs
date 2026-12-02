import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, lstat, realpath, readdir } from 'node:fs/promises';
import { win32, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runCodex } from './codex.mjs';

const execute = promisify(execFile);
export function nativePermissionConfig(writableRoots) {
  const config = { default_permissions: 'sowalif_project', 'permissions.sowalif_project.extends': ':workspace', 'permissions.sowalif_project.network.enabled': true };
  config['permissions.sowalif_project.filesystem'] = Object.fromEntries(writableRoots.map(path => [resolve(path), 'write']));
  return config;
}
export async function nativeRuntimeStatus({ platform = process.platform, env = process.env, locate = execute, exists = access, list = readdir, inspect = lstat } = {}) {
  if (platform !== 'win32') return { available: false, label: 'Windows · Codex', reason: 'يتطلب تشغيل ويندوز المحلي جهاز ويندوز.' };
  const candidates = [];
  if (env.SOWALIF_CODEX_BINARY) candidates.push(env.SOWALIF_CODEX_BINARY);
  try { candidates.push(...String((await locate('where.exe', ['codex.exe'], { windowsHide: true, timeout: 5000 })).stdout).trim().split(/\r?\n/)); } catch {}
  // The desktop installer can register Codex in PowerShell without adding it
  // to the environment inherited by Node. Inspect its versioned install folder.
  const appData = env.LOCALAPPDATA || (env.USERPROFILE && win32.join(env.USERPROFILE, 'AppData', 'Local'));
  if (appData && win32.isAbsolute(appData)) {
    const directory = win32.join(appData, 'OpenAI', 'Codex', 'bin');
    try {
      const versions = await Promise.allSettled((await list(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.isSymbolicLink()).map(async entry => {
        const binary = win32.join(directory, entry.name, 'codex.exe');
        return { binary, modified: (await inspect(binary)).mtimeMs };
      }));
      candidates.push(...versions.filter(entry => entry.status === 'fulfilled').map(entry => entry.value).sort((a, b) => b.modified - a.modified).map(entry => entry.binary));
    } catch { /* An explicit executable or PATH entry can still be used. */ }
  }
  for (const binary of candidates) {
    if (!win32.isAbsolute(binary) || !/codex\.exe$/i.test(binary) || /[\r\n\0]/.test(binary)) continue;
    try { await exists(binary); return { available: true, label: 'Windows · Codex', binary }; } catch {}
  }
  return { available: false, label: 'Windows · Codex', reason: 'ثبّت Codex على ويندوز أو أضف codex.exe إلى PATH ثم أعد تشغيل خدمة نواة AI.' };
}

export function launchNativeCodex({ workspace, sessions, config, emit, done, runLimits = {}, git }, {
  status = nativeRuntimeStatus, run = runCodex, makeDirectory = mkdir,
} = {}) {
  const controller = new AbortController(), approvals = new Map();
  let timer, settled = false;
  const finish = error => {
    if (settled) return; settled = true; clearTimeout(timer);
    for (const resolve of approvals.values()) resolve(false);
    approvals.clear(); void done(error);
  };
  const approve = (tool, input) => new Promise(resolveApproval => {
    const id = randomUUID();
    const timeout = setTimeout(() => { approvals.delete(id); resolveApproval(false); }, 300_000);
    approvals.set(id, allow => { clearTimeout(timeout); resolveApproval(allow); });
    emit({ type: 'approval', id, tool, input });
  });
  const stop = () => controller.abort(new Error('تم إيقاف تنفيذ ويندوز'));
  const minutes = Number(runLimits.timeoutMinutes || 0);
  if (minutes > 0) timer = setTimeout(stop, minutes * 60_000);
  void (async () => {
    if (config.engine !== 'codex') throw new Error('تشغيل ويندوز المحلي يدعم محرك Codex. اختر Docker للمحركات الأخرى.');
    if (config.comparisonMode) throw new Error('استخدم Docker لمقارنة النسخ حتى تبقى النسخة المرجعية للقراءة فقط.');
    const runtime = await status();
    if (!runtime.available) throw new Error(runtime.reason || 'محرك Codex المحلي غير متاح.');
    const home = join(sessions, 'codex-native');
    await makeDirectory(home, { recursive: true });
    const writableRoots = [resolve(workspace)];
    const envOverrides = {};
    // The workspace profile protects .git by default. Permit this project's
    // own metadata so requested commits work without granting another folder.
    const localGit = join(resolve(workspace), '.git');
    try {
      const entry = await lstat(localGit);
      if (entry.isDirectory() && !entry.isSymbolicLink() && await realpath(localGit) === localGit) writableRoots.push(localGit);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (git?.commonDirectory && git?.worktreeRelative) {
      writableRoots.push(resolve(git.commonDirectory));
      envOverrides.GIT_DIR = join(git.commonDirectory, git.worktreeRelative);
      envOverrides.GIT_COMMON_DIR = git.commonDirectory;
    }
    const configOverrides = nativePermissionConfig(writableRoots);
    await run({ ...config, runtime: 'windows' }, { signal: controller.signal, approve, send: (type, data) => emit({ type, ...data }) }, {
      binary: runtime.binary, workspace, home,
      approvalPolicy: config.autoApprove ? 'never' : 'on-request',
      sandboxPolicy: null, configOverrides,
      browserScript: fileURLToPath(new URL('./browser-mcp.mjs', import.meta.url)), nodeBinary: process.execPath,
      envOverrides,
    });
  })().then(() => finish(), finish);
  return { stop, send: answer => { const respond = approvals.get(answer.id); approvals.delete(answer.id); respond?.(answer.allow === true); } };
}
