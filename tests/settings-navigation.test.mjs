import test from 'node:test';
import assert from 'node:assert/strict';
import { initSettingsNavigation } from '../js/settings-navigation.js?v=58';

class Element {
  constructor(dataset = {}, textContent = '') { this.dataset = dataset; this.textContent = textContent; this.value = ''; this.events = new Map(); this.attributes = new Map(); this.classes = new Set(); this.classList = { add: name => this.classes.add(name), remove: name => this.classes.delete(name), contains: name => this.classes.has(name), toggle: (name, force) => { const active = force ?? !this.classes.has(name); if (active) this.classes.add(name); else this.classes.delete(name); return active; } }; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(name, callback) { this.events.set(name, callback); }
  fire(name, event = {}) { return this.events.get(name)?.({ preventDefault() {}, stopPropagation() {}, ...event }); }
  focus() { this.focused = true; }
}
function fixture() {
  const pages = [['keys', 'مفاتيح الخدمات OpenRouter'], ['models', 'النماذج محادثة صور الفيديو'], ['agent', 'البرمجة والتنفيذ'], ['cloud', 'الحساب والمزامنة']].map(([name, text]) => new Element({ settings: name }, text));
  const links = pages.map(page => new Element({ settingsPage: page.dataset.settings }));
  const tabs = ['chat', 'image', 'video'].map(name => new Element({ settingsModelTab: name }));
  const panels = [['chat', 'المحادثة'], ['image', 'نماذج الصور'], ['video', 'الفيديو وتحريك الصور']].map(([name, text]) => new Element({ settingsModelPanel: name }, text));
  const nodes = new Map(['settingsSheet', 'settingsSearch', 'settingsSearchEmpty', 'settingsMenuToggle', 'settingsMediaProviderRow', 'settingsMediaAdvancedRow'].map(id => [id, new Element()]));
  const content = new Element();
  nodes.get('settingsSheet').querySelector = selector => selector === '.settings-content' ? content : null;
  nodes.get('settingsSheet').querySelectorAll = selector => ({ '[data-settings]': pages, '[data-settings-page]': links, '[data-settings-model-tab]': tabs, '[data-settings-model-panel]': panels }[selector] || []);
  const events = [];
  const ui = initSettingsNavigation({ document: { querySelector: selector => nodes.get(selector.slice(1)) }, onPage: value => events.push(['page', value]), onModelTab: value => events.push(['tab', value]) });
  return { ui, pages, links, tabs, panels, nodes, events };
}

test('settings navigation preserves the selected page and media alias opens the image tab with shared provider controls', () => {
  const f = fixture(); f.ui.open('agent'); f.ui.open();
  assert.equal(f.ui.getPage(), 'agent'); assert.equal(f.pages.find(page => page.dataset.settings === 'agent').hidden, false);
  f.ui.open('media');
  assert.equal(f.ui.getPage(), 'models'); assert.equal(f.ui.getModelTab(), 'image');
  assert.equal(f.panels[1].hidden, false); assert.equal(f.panels[0].hidden, true);
  assert.equal(f.nodes.get('settingsMediaProviderRow').hidden, false);
  f.ui.setModelTab('chat'); assert.equal(f.nodes.get('settingsMediaProviderRow').hidden, true);
  assert.deepEqual(f.events.at(-1), ['tab', 'chat']);
});

test('search finds a setting section, opens matching model panels, and clearing it restores every destination', () => {
  const f = fixture(), search = f.nodes.get('settingsSearch');
  search.value = 'الفيديو'; search.fire('input');
  assert.equal(f.ui.page, 'models'); assert.equal(f.ui.modelTab, 'video');
  assert.equal(f.links.filter(link => !link.hidden).length, 1);
  search.value = 'غير موجود'; search.fire('input'); assert.equal(f.nodes.get('settingsSearchEmpty').hidden, false);
  search.value = ''; search.fire('input'); assert.equal(f.links.every(link => !link.hidden), true); assert.equal(f.nodes.get('settingsSearchEmpty').hidden, true);
});

test('model tabs support RTL arrow navigation and the mobile section menu closes after choosing a destination', () => {
  const f = fixture(); f.ui.open('models');
  f.tabs[0].fire('keydown', { key: 'ArrowLeft' });
  assert.equal(f.ui.modelTab, 'image'); assert.equal(f.tabs[1].focused, true); assert.equal(f.tabs[1].attributes.get('aria-selected'), 'true');
  f.tabs[1].fire('keydown', { key: 'End' }); assert.equal(f.ui.modelTab, 'video');
  const toggle = f.nodes.get('settingsMenuToggle'); toggle.fire('click'); assert.equal(toggle.attributes.get('aria-expanded'), 'true');
  f.links[0].fire('click'); assert.equal(toggle.attributes.get('aria-expanded'), 'false'); assert.equal(f.ui.page, 'keys');
});
