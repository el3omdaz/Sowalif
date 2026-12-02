import test from 'node:test';
import assert from 'node:assert/strict';
import { initProjectComparison } from '../js/project-comparison.js?v=57';

class Node {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.children = []; this.events = new Map();
    this.textContent = ''; this.value = ''; this.disabled = false; this.checked = false;
    const classes = new Set();
    this.classList = { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name), toggle(name, value = !classes.has(name)) { if (value) classes.add(name); else classes.delete(name); return value; } };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = [...children]; }
  addEventListener(type, callback) { const list = this.events.get(type) || []; list.push(callback); this.events.set(type, list); }
  async fire(type) { for (const callback of this.events.get(type) || []) await callback({ target: this, type }); }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(selector === 'input' && child.tagName === 'INPUT' ? [child] : []), ...child.querySelectorAll(selector)]); }
  set innerHTML(_value) { assert.fail('comparison data must never be interpolated into HTML'); }
}

function fixture({ local = true, allowed = true, runResult, getResult, pauseCreate, applyError } = {}) {
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Node(id.includes('Source') || id.includes('Target') ? 'input' : 'div')); return nodes.get(id); };
  const doc = { querySelector: selector => node(selector.slice(1)), createElement: tag => new Node(tag) };
  const calls = [], jobs = [], linked = [], errors = [];
  let chat = { id: 'project-1', mode: 'work' };
  let report;
  const feature = { id: 'feature-1', title: 'إضافة تسجيل الدخول', description: 'دمج شاشة الحساب مع الحفاظ على تخصيص النسخة الثانية', paths: ['src/login.js'], checks: ['اختبار تسجيل الدخول'] };
  const more = { id: 'feature-2', title: '<img src=x onerror=alert(1)>', description: 'literal <script>', paths: ['src/<img>.js'], checks: [] };
  const scanned = { id: 'comparison-id', projectId: chat.id, sourceDirectory: 'C:/Reference', targetDirectory: 'C:/Target', state: 'scanned',
    counts: { sourceOnly: 1, targetOnly: 1, modified: 1, unchanged: 0 },
    files: [{ path: 'src/login.js', status: 'source-only', source: { size: 50 }, target: null }, { path: 'target-custom.js', status: 'target-only', source: null, target: { size: 20 } }],
    excluded: [{ side: 'source', path: '.git', kind: 'directory', reason: 'git-metadata' }], features: [], summary: '' };
  const ui = initProjectComparison({ getChat: () => chat, isLocal: () => local, canStart: () => allowed, document: doc,
    getTargetDirectory: () => 'C:/Prefilled',
    api: async (path, data) => {
      calls.push({ path, data });
      if (path.endsWith('/rollback')) { report = { ...report, state: 'rolled-back', backupAvailable: false, features: [] }; return report; }
      if (data) { if (pauseCreate) await pauseCreate; report = structuredClone(scanned); return report; }
      return getResult || report;
    },
    run: async (request, selectedChat) => {
      jobs.push({ request, chat: selectedChat });
      if (runResult) return runResult;
      report = { ...report, state: request.mode === 'analyze' ? 'analyzed' : applyError ? 'failed' : 'applied', features: [feature, more], summary: 'تمت مقارنة الميزات',
        ...(request.mode === 'apply' ? { backupAvailable: true, changedFiles: [{ path: 'src/login.js', status: 'added' }] } : {}) };
      if (request.mode === 'apply' && applyError) return { error: applyError };
      return { agentCompleted: true };
    },
    onTargetLinked: async (directory, selectedChat) => { linked.push({ directory, chat: selectedChat }); }, onError: error => errors.push(error),
  });
  return { ui, node, calls, jobs, linked, errors, setChat: value => { chat = value; }, feature, more };
}

test('comparison analyzes first and applies only explicitly selected feature IDs to the target', async () => {
  const f = fixture();
  await f.node('openComparison').fire('click');
  assert.equal(f.node('comparisonTarget').value, 'C:/Prefilled');
  f.node('comparisonSource').value = 'C:/Reference'; f.node('comparisonTarget').value = 'C:/Target';
  await f.node('comparisonAnalyze').fire('click');
  assert.deepEqual(f.calls[0], { path: 'comparisons', data: { projectId: 'project-1', sourceDirectory: 'C:/Reference', targetDirectory: 'C:/Target' } });
  assert.equal(f.calls[1].path, 'comparisons/comparison-id?projectId=project-1');
  assert.deepEqual(f.linked.map(item => item.directory), ['C:/Target']);
  assert.deepEqual(f.jobs.map(item => item.request), [{ id: 'comparison-id', mode: 'analyze' }]);
  assert.equal(f.node('comparisonApply').disabled, true);
  const choices = f.node('comparisonFeatures').querySelectorAll('input');
  assert.equal(choices.length, 2);
  assert.ok(choices.every(choice => !choice.checked));
  choices[0].checked = true; await choices[0].fire('change');
  assert.equal(f.node('comparisonApply').disabled, false);
  await f.node('comparisonApply').fire('click');
  assert.deepEqual(f.jobs[1].request, { id: 'comparison-id', mode: 'apply', selectedIds: ['feature-1'] });
  assert.equal(f.node('comparisonApply').disabled, true);
  assert.match(f.node('comparisonStatus').textContent, /اكتمل تنفيذ الاختيارات/);
});

test('selected apply exposes actual changes and requires an explicit click to roll them back', async () => {
  const f = fixture(); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
  await f.node('comparisonAnalyze').fire('click');
  const choice = f.node('comparisonFeatures').querySelectorAll('input')[0]; choice.checked = true; await choice.fire('change');
  await f.node('comparisonApply').fire('click');
  assert.equal(f.node('comparisonRollback').classList.contains('hidden'), false);
  assert.equal(f.calls.some(call => call.path.endsWith('/rollback')), false);
  assert.equal(f.node('comparisonChangedFiles').children[0].children[0].textContent, 'src/login.js');
  await f.node('comparisonRollback').fire('click');
  assert.deepEqual(f.calls.find(call => call.path.endsWith('/rollback')), { path: 'comparisons/comparison-id/rollback', data: { projectId: 'project-1' } });
  assert.equal(f.node('comparisonRollback').classList.contains('hidden'), true);
  assert.equal(f.node('comparisonApply').disabled, true);
  assert.match(f.node('comparisonStatus').textContent, /تم استرجاع/);
});

test('a partially failed apply reloads the recovery report and keeps rollback available', async () => {
  const f = fixture({ applyError: 'Build failed after editing' }); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
  await f.node('comparisonAnalyze').fire('click');
  const choice = f.node('comparisonFeatures').querySelectorAll('input')[0]; choice.checked = true; await choice.fire('change');
  await f.node('comparisonApply').fire('click');
  assert.equal(f.node('comparisonRollback').classList.contains('hidden'), false);
  assert.match(f.node('comparisonStatus').textContent, /Build failed/);
  await f.node('comparisonRollback').fire('click');
  assert.match(f.node('comparisonStatus').textContent, /تم استرجاع/);
});

test('comparison titles, descriptions and file paths render as literal text and keep all inventory entries', async () => {
  const f = fixture(); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
  await f.node('comparisonAnalyze').fire('click');
  const labels = f.node('comparisonFeatures').children;
  assert.equal(labels[1].children[1].children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(labels[1].children[1].children[1].textContent, 'literal <script>');
  assert.equal(labels[1].children[1].children[2].textContent, 'src/<img>.js');
  assert.equal(f.node('comparisonFileList').children.length, 2);
  assert.equal(f.node('comparisonFileList').children[1].children[0].textContent, 'target-custom.js');
  assert.equal(f.node('comparisonExcludedList').children[0].children[1].textContent, '.git');
});

test('local service and active-task guards prevent starting a comparison', async () => {
  for (const options of [{ local: false }, { allowed: false }]) {
    const f = fixture(options); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
    await f.node('comparisonAnalyze').fire('click');
    assert.equal(f.calls.length, 0); assert.equal(f.jobs.length, 0);
    assert.match(f.node('comparisonStatus').textContent, /المحلية|انتظر/);
  }
});

test('a failed or stale analysis never leaves an actionable selection', async () => {
  for (const options of [
    { runResult: { error: 'Engine unavailable' } },
    { runResult: { stopped: true } },
    { getResult: { id: 'comparison-id', files: [], features: [], state: 'stale', error: 'Target changed' } },
  ]) {
    const f = fixture(options); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
    await f.node('comparisonAnalyze').fire('click');
    assert.equal(f.node('comparisonApply').disabled, true);
    assert.equal(f.node('comparisonFeatures').querySelectorAll('input').length, 0);
    assert.equal(f.errors.length, 1);
  }
});

test('changing folders invalidates a prior plan and reports stay with their own project', async () => {
  const f = fixture(); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
  await f.node('comparisonAnalyze').fire('click');
  const choice = f.node('comparisonFeatures').querySelectorAll('input')[0]; choice.checked = true; await choice.fire('change');
  f.setChat({ id: 'project-2', mode: 'work' }); f.ui.open();
  assert.equal(f.node('comparisonSource').value, ''); assert.equal(f.node('comparisonReport').classList.contains('hidden'), true);
  f.setChat({ id: 'project-1', mode: 'work' }); f.ui.open();
  assert.equal(f.node('comparisonFeatures').querySelectorAll('input')[0].checked, true);
  f.node('comparisonTarget').value = 'C:/Other'; await f.node('comparisonTarget').fire('input');
  assert.equal(f.node('comparisonApply').disabled, true); assert.equal(f.node('comparisonReport').classList.contains('hidden'), true);
  await f.node('comparisonApply').fire('click');
  assert.equal(f.jobs.length, 1);
});

test('duplicate compare clicks cannot create a second analysis while the first is pending', async () => {
  let release; const pending = new Promise(resolve => { release = resolve; });
  const f = fixture({ pauseCreate: pending }); f.ui.open(); f.node('comparisonSource').value = 'C:/Reference';
  const first = f.node('comparisonAnalyze').fire('click');
  assert.equal(f.ui.isBusy(), true); assert.equal(f.node('comparisonAnalyze').disabled, true);
  await f.node('comparisonAnalyze').fire('click');
  assert.equal(f.calls.length, 1);
  release(); await first;
  assert.equal(f.ui.isBusy(), false); assert.equal(f.jobs.length, 1);
});
