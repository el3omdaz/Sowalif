import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { nativeRuntimeStatus, launchNativeCodex, nativePermissionConfig } from '../server/local-agent/host-runtime.mjs';
import { codexConfigValue } from '../server/local-agent/codex.mjs';

test('native availability discovers an executable without reading user login or credential files', async () => {
  assert.equal((await nativeRuntimeStatus({ platform: 'linux' })).available, false);
  const result = await nativeRuntimeStatus({ platform: 'win32', env: {}, locate: async () => ({ stdout: 'C:\\Tools\\codex.exe\r\n' }), exists: async () => {} });
  assert.equal(result.available, true); assert.equal(result.binary, 'C:\\Tools\\codex.exe');
});

test('native availability finds the desktop install when only PowerShell knows its command', async () => {
  const result = await nativeRuntimeStatus({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    locate: async () => { throw new Error('not on PATH'); }, exists: async () => {},
    list: async () => ['old', 'new', 'incomplete'].map(name => ({ name, isDirectory: () => true, isSymbolicLink: () => false })),
    inspect: async path => { if (path.includes('incomplete')) throw new Error('install interrupted'); return { mtimeMs: path.includes('new') ? 2 : 1 }; },
  });
  assert.equal(result.available, true);
  assert.match(result.binary, /\\new\\codex\.exe$/);
});

test('Windows coding keeps project-write restrictions and never uses externalSandbox', async () => {
  let request; const events = [];
  await new Promise((resolve, reject) => {
    launchNativeCodex({ workspace: 'C:/apps/project', sessions: 'C:/sessions', config: { engine: 'codex', key: 'fake-key', autoApprove: true },
      emit: event => events.push(event), done: error => error ? reject(error) : resolve() }, {
      status: async () => ({ available: true, binary: 'C:/Tools/codex.exe' }), makeDirectory: async () => {},
      run: async (_config, handlers, options) => { request = options; handlers.send('result', { sessionId: 'native-session' }); },
    });
  });
  assert.equal(request.sandboxPolicy, null); assert.equal(request.approvalPolicy, 'never');
  assert.equal(request.configOverrides.default_permissions, 'sowalif_project');
  assert.equal(request.configOverrides['permissions.sowalif_project.extends'], ':workspace');
  assert.deepEqual(Object.values(request.configOverrides['permissions.sowalif_project.filesystem']), ['write']);
  assert.equal(events[0].sessionId, 'native-session');
  assert.equal(JSON.stringify(request).includes('fake-key'), false);
});

test('native runtime refuses unsupported engines and comparison before starting a process', async () => {
  for (const config of [{ engine: 'claude' }, { engine: 'codex', comparisonMode: 'analyze' }]) {
    await new Promise(resolve => launchNativeCodex({ workspace: 'C:/project', sessions: 'C:/sessions', config, emit() {}, done: error => { assert.ok(error); resolve(); } }, {
      status: async () => assert.fail('must not probe runtime'), run: async () => assert.fail('must not launch'),
    }));
  }
});

test('real Windows permission profile writes inside the selected project and denies a sibling path', { skip: process.env.SOWALIF_NATIVE_SMOKE !== '1' || process.platform !== 'win32' }, async () => {
  const parent = resolve('.local-agent'); await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'native-security-'));
  try {
    const workspace = join(root, 'project'), home = join(root, 'home'), outside = join(root, 'outside.txt');
    await mkdir(workspace); await mkdir(home); await writeFile(outside, 'preserve');
    const runtime = await nativeRuntimeStatus(); assert.equal(runtime.available, true, runtime.reason);
    const args = Object.entries(nativePermissionConfig([workspace])).flatMap(([name, value]) => ['-c', `${name}=${codexConfigValue(value)}`]);
    const literal = value => `'${value.replaceAll("'", "''")}'`;
    const command = `$ErrorActionPreference='Stop'; Set-Content -LiteralPath ${literal(join(workspace, 'inside.txt'))} -Value 'ok'; try { Set-Content -LiteralPath ${literal(outside)} -Value 'bad'; throw 'OUTSIDE_WRITE_ALLOWED' } catch { if ($_.Exception.Message -eq 'OUTSIDE_WRITE_ALLOWED') { throw }; Write-Output 'NATIVE_CUSTOM_PROFILE_BOUNDARY_OK' }`;
    const output = execFileSync(runtime.binary, [...args, 'sandbox', '-P', 'sowalif_project', '-C', workspace, 'powershell.exe', '-NoProfile', '-Command', command], {
      env: { ...process.env, CODEX_HOME: home }, windowsHide: true, encoding: 'utf8', timeout: 45000,
    });
    assert.match(output, /NATIVE_CUSTOM_PROFILE_BOUNDARY_OK/);
    assert.equal(await readFile(outside, 'utf8'), 'preserve');
    assert.match(await readFile(join(workspace, 'inside.txt'), 'utf8'), /ok/);
  } finally {
    const path = relative(parent, root);
    assert.equal(isAbsolute(path), false); assert.match(path, /^native-security-[A-Za-z0-9]+$/);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
