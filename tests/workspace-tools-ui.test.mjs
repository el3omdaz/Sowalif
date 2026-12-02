import test from 'node:test';
import assert from 'node:assert/strict';
import { initWorkspaceTools } from '../js/workspace-tools.js?v=57';

class Element {
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.events = new Map(); this.dataset = {}; this.value = ''; this.checked = false; this.disabled = false; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(type, fn) { this.events.set(type, fn); }
  fire(type) { return this.events.get(type)?.({ target: this }); }
  querySelectorAll(selector) { return this.children.flatMap(item => [...(selector === 'input' && item.tagName === 'INPUT' ? [item] : []), ...item.querySelectorAll(selector)]); }
  set innerHTML(_) { assert.fail('file paths must render as text'); }
}
function fixture({ local = true, error } = {}) {
  const nodes = new Map(), calls = [], changed = [];
  const node = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
  const doc = { querySelector: selector => node(selector.slice(1)), createElement: tag => new Element(tag) };
  let state = { mode: 'original', directory: 'C:/original' };
  const controller = initWorkspaceTools({ getChat: () => ({ id: 'project' }), isLocal: () => local, document: doc,
    getProjectId: chat => 'account-' + chat.id,
    api: async (path, request) => {
      calls.push({ path, request }); if (error) throw new Error(error);
      if (request.action === 'create') state = { mode: 'isolated', directory: 'C:/private/copy', isolation: { sourceDirectory: 'C:/original', executionDirectory: 'C:/private/copy' } };
      if (request.action === 'review') state = { ...state, reviewId: 'review-1', changes: [
        { path: 'app.js', status: 'modified', beforePreview: { available: true, text: 'old' }, afterPreview: { available: true, text: 'new' } },
        { path: '<script>.txt', status: 'added', conflict: true },
      ] };
      if (request.action === 'apply') state = { ...state, reviewId: undefined, changes: [], appliedPaths: request.paths };
      if (request.action === 'discard') state = { mode: 'original', directory: 'C:/original' };
      return state;
    }, onChanged: async data => changed.push(data),
  });
  return { controller, node, calls, changed };
}

test('isolation UI keeps original default, reviews and applies only selected non-conflicting files', async () => {
  const f = fixture();
  assert.equal(f.node('workspaceCreate').disabled, false);
  assert.equal(f.node('workspaceApply').disabled, true);
  await f.node('workspaceCreate').fire('click');
  assert.match(f.node('workspaceModeHint').textContent, /نسخة معزولة/);
  await f.node('workspaceReview').fire('click');
  const inputs = f.node('workspaceChanges').querySelectorAll('input');
  assert.ok(inputs.every(input => !input.checked)); assert.equal(inputs[1].disabled, true);
  inputs[0].checked = true; await inputs[0].fire('change');
  await f.node('workspaceApply').fire('click');
  assert.deepEqual(f.calls.at(-1), { path: 'workspaces', request: { projectId: 'account-project', action: 'apply', reviewId: 'review-1', paths: ['app.js'] } });
  assert.equal(f.node('workspaceApply').disabled, true);
  assert.equal(f.changed.length, 2);
});

test('discard is an explicit action and local-only errors preserve the current selection state', async () => {
  const f = fixture(); await f.node('workspaceCreate').fire('click');
  assert.equal(f.calls.some(call => call.request.action === 'discard'), false);
  await f.node('workspaceDiscard').fire('click');
  assert.deepEqual(f.calls.at(-1).request, { projectId: 'account-project', action: 'discard', confirmDiscard: true });
  assert.match(f.node('workspaceStatus').textContent, /المجلد الأصلي/);
  const remote = fixture({ local: false }); await remote.node('workspaceCreate').fire('click');
  assert.equal(remote.calls.length, 0); assert.match(remote.node('workspaceStatus').textContent, /المحلية/);
  const failed = fixture({ error: 'Original changed' }); await failed.node('workspaceCreate').fire('click');
  assert.match(failed.node('workspaceStatus').textContent, /Original changed/);
});

test('untrusted paths are literal text and conflicting files cannot be selected', async () => {
  const f = fixture(); await f.node('workspaceCreate').fire('click'); await f.node('workspaceReview').fire('click');
  const row = f.node('workspaceChanges').children[1];
  assert.equal(row.children[0].children[1].textContent, '<script>.txt');
  const checkbox = row.children[0].children[0]; checkbox.checked = true; await checkbox.fire('change');
  assert.equal(f.node('workspaceApply').disabled, true);
});
