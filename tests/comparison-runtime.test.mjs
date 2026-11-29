import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import vm from 'node:vm';
import { claudeToolPermission, DEPLOYMENT_GUIDANCE, taskApproval } from '../server/local-agent/agent-policy.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sowalif-comparison-policy-'));
  t.after(async () => {
    const local = relative(tmpdir(), root);
    assert.equal(isAbsolute(local), false);
    assert.match(local, /^sowalif-comparison-policy-[a-zA-Z0-9]+$/);
    await rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace'), reference = join(root, 'reference'), outside = join(root, 'outside');
  await Promise.all([workspace, reference, outside].map(path => mkdir(path)));
  await writeFile(join(workspace, 'app.js'), 'target-specific behavior');
  await writeFile(join(reference, 'app.js'), 'reference feature');
  await writeFile(join(outside, 'private.txt'), 'outside project');
  return { root, workspace, reference, outside };
}

const noApproval = async () => assert.fail('File permissions must not ask for a shell approval');

test('comparison tools can read both versions and only modify the target during apply', async t => {
  const { workspace, reference } = await fixture(t);
  for (const [tool, args] of [
    ['Read', { file_path: join(reference, 'app.js') }],
    ['Glob', { path: reference, pattern: '**/*.js' }],
    ['Grep', { path: reference, pattern: 'reference' }],
    ['Read', { file_path: join(workspace, 'app.js') }],
  ]) {
    assert.equal((await claudeToolPermission(tool, args, noApproval, workspace, [reference])).behavior, 'allow');
    assert.equal((await claudeToolPermission(tool, args, noApproval, workspace, [reference], true)).behavior, 'allow');
  }
  for (const tool of ['Write', 'Edit']) {
    assert.equal((await claudeToolPermission(tool, { file_path: join(reference, 'app.js') }, noApproval, workspace, [reference])).behavior, 'deny');
    assert.equal((await claudeToolPermission(tool, { file_path: join(workspace, 'app.js') }, noApproval, workspace, [reference], true)).behavior, 'deny');
    assert.equal((await claudeToolPermission(tool, { file_path: 'app.js' }, noApproval, workspace, [reference])).behavior, 'allow');
  }
  assert.equal((await claudeToolPermission('Read', { file_path: join(reference, 'app.js') }, noApproval, workspace)).behavior, 'deny');
});

test('comparison references do not grant traversal, glob, sibling or symlink escape access', async t => {
  const { workspace, reference, outside } = await fixture(t);
  await symlink(outside, join(reference, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const [tool, args] of [
    ['Read', { file_path: join(reference, 'escape', 'private.txt') }],
    ['Write', { file_path: join(reference, 'escape', 'new.txt') }],
    ['Read', { file_path: join(outside, 'private.txt') }],
    ['Grep', { path: join(reference, '..', 'outside'), pattern: 'private' }],
    ['Glob', { path: reference, pattern: '../outside/*' }],
    ['Glob', { path: reference, pattern: join(outside, '*') }],
  ]) assert.equal((await claudeToolPermission(tool, args, noApproval, workspace, [reference])).behavior, 'deny');
  assert.equal((await claudeToolPermission('Read', { file_path: join(reference, 'app.js') }, noApproval, workspace, ['../reference'])).behavior, 'deny');
});

test('comparison shell commands retain the explicit approval decision', async t => {
  const { workspace, reference } = await fixture(t);
  const asked = [];
  const request = { command: 'git diff --no-index /reference /workspace', description: 'Compare versions' };
  assert.equal((await claudeToolPermission('Bash', request, async (...args) => { asked.push(args); return false; }, workspace, [reference], true)).behavior, 'deny');
  assert.deepEqual(asked, [['Bash', request]]);
  assert.equal((await claudeToolPermission('Bash', request, async () => true, workspace, [reference], true)).behavior, 'allow');
});

function worker() {
  const captures = [], permissions = [];
  const context = vm.createContext({
    query: async function* (request) { captures.push(request); yield { type: 'result', subtype: 'success', result: 'completed' }; },
    createInterface: () => ({ on() {}, close() {} }),
    process: { stdin: {}, stdout: { write() {} }, argv: ['node', 'worker-fixture'], env: {} },
    claudeToolPermission: async (...args) => { permissions.push(args); return { behavior: 'allow' }; },
    taskApproval, DEPLOYMENT_GUIDANCE, AbortController,
  });
  const source = readFileSync(new URL('../server/local-agent/worker.mjs', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
  vm.runInContext(source, context);
  return { run: vm.runInContext('runAgent', context), captures, permissions };
}

test('Claude worker enables the fixed read-only reference only for validated comparison modes', async () => {
  for (const [config, analysis, references] of [
    [{ referencePath: '/reference', comparisonMode: 'analyze' }, true, ['/reference']],
    [{ referencePath: '/reference', comparisonMode: 'apply' }, false, ['/reference']],
    [{ referencePath: '/arbitrary', comparisonMode: 'analyze' }, false, []],
    [{ referencePath: '/reference', comparisonMode: 'unknown' }, false, []],
    [{}, false, []],
  ]) {
    const f = worker();
    await f.run({ key: 'fixture-key', provider: 'anthropic', prompt: 'Compare', ...config }, { send() {}, approve: async () => true });
    const options = f.captures[0].options;
    assert.equal(options.tools.includes('Write'), !analysis);
    assert.equal(options.tools.includes('Edit'), !analysis);
    assert.equal(options.tools.includes('Read'), true);
    if (analysis) assert.match(options.systemPrompt.append, /read-only comparison analysis/);
    await options.canUseTool('Read', { file_path: '/reference/app.js' });
    assert.equal(f.permissions[0][3], '/workspace');
    assert.deepEqual([...f.permissions[0][4]], references);
    assert.equal(f.permissions[0][5], analysis);
  }
});
