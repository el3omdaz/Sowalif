import test from 'node:test';
import assert from 'node:assert/strict';
const storage = new Map();
globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
const { readPersonalization, savePersonalization, saveRule, removeRule, captureMemory, preparePersonalContext, parseMemoryCommand, retrieveContext, mergePersonalization } = await import('../js/memory.js?v=58');
test.beforeEach(() => storage.clear());

test('new product names still recall legacy project conversations without rewriting their content', () => {
  const chats = [{ id: 'legacy-project', title: 'تطوير سوالف', messages: [
    { role: 'user', text: 'إصلاح سوالف وإضافة مقارنة المشاريع' },
    { role: 'assistant', text: 'المجلد الأصلي يبقى مصدر الملفات.' },
  ] }];
  const original = JSON.stringify(chats);
  for (const name of ['Nawa AI', 'نواة AI']) {
    const context = retrieveContext(chats, `كمل تطوير ${name}`, 'current');
    assert.equal(context[0]?.chatId, 'legacy-project');
    assert.match(context[0].user, /سوالف/);
  }
  assert.equal(JSON.stringify(chats), original);
});

test('gold shortcut is captured once and works in another chat with fresh search enabled', async () => {
  const saved = await preparePersonalContext({ id: 'first' }, 'متى ما قلت كلمة ذهب بس روح جيبلي آخر أخباره وتأثير الدولار', async () => []);
  assert.match(saved.action.text, /حُفظ اختصار/);
  assert.equal(saved.search, false);
  const later = await preparePersonalContext({ id: 'other' }, 'ذَهَب!', async () => []);
  assert.equal(later.search, true);
  assert.match(later.expanded, /آخر أخباره وتأثير الدولار/);
  assert.equal(readPersonalization().rules.length, 1);
  assert.equal((await preparePersonalContext({ id: 'other' }, 'ذهب صديقي للبيت', async () => [])).search, false);
});

test('quoted multiword rules, updates, deletion and normal quoted discussion', () => {
  assert.equal(parseMemoryCommand('اشرح الجملة: متى ما قلت كلمة ذهب جيب آخر الأخبار'), null);
  assert.equal(parseMemoryCommand('تذكر موضوعنا السابق؟'), null);
  assert.equal(parseMemoryCommand('تذكر موضوعنا السابق'), null);
  const command = parseMemoryCommand('احفظ عندك متى ما قلت "تقرير السوق" ابحث عن الأخبار');
  assert.equal(command.trigger, 'تقرير السوق');
  const first = saveRule(command);
  const updated = saveRule({ id: first.id, trigger: 'تقرير يومي', action: 'لخص مستجدات اليوم', search: true });
  assert.equal(updated.id, first.id);
  assert.equal(readPersonalization().rules.length, 1);
  removeRule(first.id);
  assert.equal(readPersonalization().rules.length, 0);
});

test('explicit preferences are stored once while ordinary conversation is not copied to permanent notes', () => {
  captureMemory('تذكر أني أفضل الرد باللهجة الكويتية');
  captureMemory('تذكر أني أفضل الرد باللهجة الكويتية');
  assert.equal(readPersonalization().notes.split('\n').length, 1);
  assert.equal(captureMemory('اليوم تكلمت مع صديقي عن الأسهم'), null);
});

test('custom instructions work with memory disabled without reading history or applying saved rules', async () => {
  saveRule({ trigger: 'ذهب', action: 'ابحث عن الذهب', search: true });
  savePersonalization({ instructions: 'رد باللهجة الكويتية', notes: 'معلومة شخصية', enabled: false });
  const context = await preparePersonalContext({ id: 'new' }, 'ذهب', async () => { throw new Error('must not load'); });
  assert.match(context.prompt, /رد باللهجة الكويتية/);
  assert.equal(context.prompt.includes('معلومة شخصية'), false);
  assert.equal(context.search, false);
  assert.equal(context.recallUnavailable, false);
  assert.equal(captureMemory('تذكر معلومة جديدة'), null);
});

test('recall finds matching Arabic topics across chats, excludes the current chat and deleted rule definitions', () => {
  const chats = [
    { id: 'old', title: 'تحليل الأسواق', updatedAt: 10, messages: [{ role: 'user', text: 'تابع تأثير عوائد السندات على الذهب', at: 10 }, { role: 'assistant', text: 'ارتفاع العائد الحقيقي يضغط على الذهب.' }] },
    { id: 'other', title: 'وصفة كيك', updatedAt: 11, messages: [{ role: 'user', text: 'مكونات الكيك' }, { role: 'assistant', text: 'بيض وطحين' }] },
    { id: 'rules', title: 'ذهب', messages: [{ role: 'user', text: 'متى ما قلت كلمة ذهب ابحث عن الأخبار' }] },
    { id: 'current', title: 'ذهب', messages: [{ role: 'user', text: 'الذهب' }, { role: 'assistant', text: 'الرد الحالي' }] },
  ];
  const result = retrieveContext(chats, 'شنو تأثير العوائد على الذهب؟', 'current');
  assert.equal(result[0].chatId, 'old');
  assert.match(result[0].assistant, /العائد الحقيقي/);
  assert.ok(result.every((r) => r.chatId !== 'current' && r.chatId !== 'rules' && r.chatId !== 'other'));
});

test('recall crosses older conversations and workspace modes on the same topic', async () => {
  const chats = [
    { id: 'gold-risk', title: 'مخاطر صفقة سابقة', updatedAt: 10, messages: [
      { role: 'user', text: 'تحليل XAU/USD يوم التضخم' },
      { role: 'assistant', text: 'كان هامش المخاطرة نصف بالمئة.' },
      { role: 'user', text: 'يعطيك العافية' },
    ] },
    { id: 'gold-ea', title: 'مشروع المنصة', mode: 'work', updatedAt: 20, messages: [
      { role: 'user', text: 'برمجة تنبيهات الذهب في MetaTrader 5' },
      { role: 'assistant', text: 'جرس واحد لكل شمعة.' },
    ] },
    ...Array.from({ length: 28 }, (_, i) => ({
      id: `recent-${i}`, updatedAt: 100 + i, messages: [{ role: 'user', text: 'تجربة وصفة الكيك' }],
    })),
    { id: 'current', updatedAt: 200, messages: [{ role: 'user', text: 'الذَّهَب في MT5' }] },
  ];
  const context = await preparePersonalContext(chats.at(-1), 'الذَّهَب في MT5', async (options) => {
    assert.deepEqual(options, { includeWorkspaces: true });
    return chats;
  });
  assert.deepEqual(context.sources.map(source => source.id), ['gold-ea', 'gold-risk']);
  assert.match(context.prompt, /هامش المخاطرة نصف بالمئة/);
  assert.match(context.prompt, /جرس واحد لكل شمعة/);
  assert.doesNotMatch(context.prompt, /وصفة الكيك|يعطيك العافية/);
});

test('a short follow-up can use the current topic, and an unnamed guess stays in chat', async () => {
  const chats = [
    { id: 'work', mode: 'work', updatedAt: 20, messages: [{ role: 'user', text: 'تصميم قاعدة البيانات' }] },
    { id: 'normal', updatedAt: 10, messages: [{ role: 'user', text: 'تصميم حديقة المنزل' }] },
  ];
  const query = 'كمل عن الموضوع السابق';
  const context = await preparePersonalContext({ id: 'new', messages: [
    { role: 'user', text: 'قاعدة البيانات' }, { role: 'assistant', text: 'شلون تبيها؟' }, { role: 'user', text: query },
  ] }, query, async () => chats);
  assert.deepEqual(context.sources.map(source => source.id), ['work']);
  assert.equal(retrieveContext(chats, query, 'new')[0].chatId, 'normal');
  assert.deepEqual(retrieveContext(chats, 'كمل عن العملات الرقمية', 'new'), []);
});

test('workspace recall reads only transcript text from the selected profile', async () => {
  const oldIndexedDB = globalThis.indexedDB;
  const opened = [];
  const databases = new Map([
    ['smart-chat', [{ id: 'guest-private' }]],
    ['smart-chat-cloud-memory-test', [
      { id: 'image', mode: 'image', title: 'صورة الذهب', project: { files: [{ content: 'private source' }] }, messages: [
        { role: 'user', text: 'صمم صورة ذهب', at: 1, files: [{ text: 'private attachment' }] },
        { role: 'assistant', text: 'جهزت التصميم', at: 2, image: 'private asset' },
        { role: 'assistant', text: 'تعذّر توليد الصورة', error: true },
      ] },
      { id: 'chat', messages: [] },
    ]],
  ]);
  storage.set('sc.cloudProfile', 'memory-test');
  globalThis.indexedDB = { open(name) {
    opened.push(name);
    const request = { result: { transaction() {
      const transaction = { objectStore: () => ({ getAll: () => ({ result: databases.get(name) }) }) };
      queueMicrotask(() => transaction.oncomplete());
      return transaction;
    } } };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  try {
    const { recallChats } = await import('../js/db.js?memory-profile-fixture');
    assert.deepEqual((await recallChats()).map(chat => chat.id), ['chat']);
    const [image, chat] = await recallChats({ includeWorkspaces: true });
    assert.equal(chat.id, 'chat');
    assert.deepEqual(image, { id: 'image', title: 'صورة الذهب', mode: 'image', updatedAt: undefined, messages: [
      { role: 'user', text: 'صمم صورة ذهب', at: 1 }, { role: 'assistant', text: 'جهزت التصميم', at: 2 },
    ] });
    assert.deepEqual(opened, ['smart-chat-cloud-memory-test']);
  } finally {
    storage.delete('sc.cloudProfile');
    globalThis.indexedDB = oldIndexedDB;
  }
});

test('recall is bounded and labels ambiguous references as tentative', () => {
  const huge = 'ذهب '.repeat(4000);
  const chats = Array.from({ length: 20 }, (_, i) => ({ id: String(i), title: 'ذهب', updatedAt: i, messages: [{ role: 'user', text: huge }, { role: 'assistant', text: huge }] }));
  const result = retrieveContext(chats, 'ذهب', 'current');
  assert.ok(result.length <= 4);
  assert.ok(result.reduce((n, r) => n + r.user.length + r.assistant.length, 0) <= 6500);
  const fallback = retrieveContext([{ id: 'old', title: 'سابق', updatedAt: 5, messages: [{ role: 'user', text: 'تصميم حديقة المنزل' }] }], 'كمل عن الموضوع السابق', 'current');
  assert.equal(fallback[0].tentative, true);
});

test('unavailable history is reported without losing custom instructions', async () => {
  savePersonalization({ instructions: 'اختصر', notes: '', enabled: true });
  const result = await preparePersonalContext({ id: 'new' }, 'سؤال', async () => { throw new Error('db unavailable'); });
  assert.equal(result.recallUnavailable, true);
  assert.match(result.prompt, /اختصر/);
});

test('backup memory merges without overwriting existing instructions or duplicate rules', () => {
  savePersonalization({ instructions: 'تعليماتي الحالية', notes: 'معلومة قديمة', enabled: true });
  saveRule({ trigger: 'ذهب', action: 'طلبي الحالي', search: false });
  mergePersonalization({ instructions: 'تعليمات مستوردة', notes: 'معلومة قديمة\nمعلومة جديدة', rules: [{ trigger: 'ذهب', action: 'طلب مستورد', search: true }, { trigger: 'نفط', action: 'أخبار النفط', search: true }] });
  const config = readPersonalization();
  assert.equal(config.instructions, 'تعليماتي الحالية');
  assert.equal(config.notes.split('\n').length, 2);
  assert.equal(config.rules.find((r) => r.trigger === 'ذهب').action, 'طلبي الحالي');
  assert.equal(config.rules.length, 2);
});

test('storage failures do not falsely acknowledge saved memory', () => {
  const save = localStorage.setItem;
  localStorage.setItem = () => { throw new Error('full'); };
  try { assert.throws(() => captureMemory('تذكر أني أحب القراءة'), /تعذّر حفظ الذاكرة/); }
  finally { localStorage.setItem = save; }
});
