import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import vm from 'node:vm';
import { claudeToolPermission, DEPLOYMENT_GUIDANCE, taskApproval } from '../server/local-agent/agent-policy.mjs';
import { browserMcpConfig, BROWSER_TOOL_NAMES } from '../server/local-agent/browser-mcp.mjs';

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

function worker(messages = [{ type: 'result', subtype: 'success', result: 'completed' }]) {
  const captures = [], permissions = [];
  const context = vm.createContext({
    query: async function* (request) { captures.push(request); yield* messages; },
    createInterface: () => ({ on() {}, close() {} }),
    process: { stdin: {}, stdout: { write() {} }, argv: ['node', 'worker-fixture'], env: {} },
    claudeToolPermission: async (...args) => { permissions.push(args); return { behavior: 'allow' }; },
    taskApproval, DEPLOYMENT_GUIDANCE, AbortController, browserMcpConfig, BROWSER_TOOL_NAMES,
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

test('Claude browser and review team are opt-in with read-only bounded subagents and unchanged configured budget', async () => {
  const f = worker();
  await f.run({ provider: 'anthropic', key: 'fixture-key', prompt: 'Implement', browserTools: true, teamMode: true,
    runLimits: { maxTurns: 42, budget: 1.25 } }, { send() {}, approve: async () => true });
  const options = f.captures[0].options;
  assert.equal(options.maxTurns, 42); assert.equal(options.maxBudgetUsd, 1.25);
  assert.equal(options.tools.includes('Agent'), true);
  assert.equal(options.mcpServers.sowalif_browser.command.length > 0, true);
  assert.equal(options.allowedTools.length, 6);
  assert.ok(options.allowedTools.every(name => name.startsWith('mcp__sowalif_browser__browser_')));
  assert.equal(options.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
  assert.equal(options.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '2');
  assert.equal(options.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, '1');
  assert.deepEqual(Object.keys(options.agents), ['reviewer', 'test-reviewer']);
  for (const agent of Object.values(options.agents)) {
    assert.deepEqual([...agent.tools], ['Read', 'Glob', 'Grep']);
    assert.equal(agent.model, 'inherit'); assert.equal(agent.maxTurns, 20);
    for (const denied of ['Bash', 'Write', 'Edit', 'Agent', 'mcp__*']) assert.ok(agent.disallowedTools.includes(denied));
  }
  await options.canUseTool('Agent', { subagent_type: 'reviewer' });
  assert.equal(f.permissions[0][6], true);
  assert.deepEqual([...f.permissions[0][7]], ['reviewer', 'test-reviewer']);
  const off = worker(); await off.run({ key: 'fixture', provider: 'anthropic', prompt: 'Task', teamMode: false, browserTools: false }, { send() {} });
  assert.equal(off.captures[0].options.agents, undefined);
  assert.equal(off.captures[0].options.mcpServers, undefined);
  assert.equal(off.captures[0].options.tools.includes('Agent'), false);
});

test('the permission callback permits only enabled browser names and configured review agents', async () => {
  for (const name of BROWSER_TOOL_NAMES) {
    assert.equal((await claudeToolPermission(`mcp__sowalif_browser__${name}`, {}, noApproval, '/workspace', [], false, true)).behavior, 'allow');
    assert.equal((await claudeToolPermission(`mcp__sowalif_browser__${name}`, {}, noApproval, '/workspace', [], true, true)).behavior, 'deny');
  }
  assert.equal((await claudeToolPermission('mcp__sowalif_browser__arbitrary', {}, noApproval, '/workspace', [], false, true)).behavior, 'deny');
  assert.equal((await claudeToolPermission('Agent', { subagent_type: 'reviewer' }, noApproval, '/workspace', [], false, false, ['reviewer'])).behavior, 'allow');
  for (const type of ['general-purpose', 'fork', 'unknown', undefined]) assert.equal((await claudeToolPermission('Agent', { subagent_type: type }, noApproval, '/workspace', [], false, false, ['reviewer'])).behavior, 'deny');
  assert.equal((await claudeToolPermission('Agent', { subagent_type: 'reviewer' }, noApproval)).behavior, 'deny');
});

test('reviewer output and browser image bytes stay out of the main answer stream and progress logs', async () => {
  const events = [];
  const f = worker([
    { type: 'assistant', parent_tool_use_id: 'review', agent_id: 'reviewer-1', message: { content: [{ type: 'text', text: 'Independent finding' }] } },
    { type: 'stream_event', parent_tool_use_id: 'review', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Child text' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Main result' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'Saved screenshot' }, { type: 'image', source: { data: 'BASE64_BYTES_MUST_NOT_LOG' } }] }] } },
    { type: 'result', subtype: 'success', result: 'Main result' },
  ]);
  await f.run({ key: 'fixture', provider: 'anthropic', prompt: 'Task', teamMode: true }, { send: (type, data) => events.push({ type, ...data }) });
  assert.deepEqual(events.filter(event => event.type === 'delta').map(event => event.text), ['Main result']);
  assert.ok(events.some(event => event.review && event.text === 'Independent finding'));
  assert.equal(JSON.stringify(events).includes('BASE64_BYTES_MUST_NOT_LOG'), false);
});
