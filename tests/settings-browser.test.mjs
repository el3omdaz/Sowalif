import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createLocalServer } from '../server/local-agent/server.mjs';
import { createVaultHandler } from '../supabase/functions/key-vault/service.mjs';
import { base64 } from '../supabase/functions/key-vault/crypto.mjs';

const enabled = process.env.NAWA_SETTINGS_BROWSER_SMOKE === '1';
const origin = 'http://127.0.0.1:4781';
const projectHost = 'epifpqoyqrrxojeviuyp.supabase.co';
const artifactDirectory = resolve('.local-agent/settings-browser');
const owner = '11111111-1111-4111-8111-111111111111';
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = `${encoded({ alg: 'HS256', typ: 'JWT' })}.${encoded({ sub: owner, aud: 'authenticated', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.dGVzdC1zaWduYXR1cmU`;
const user = { id: owner, aud: 'authenticated', role: 'authenticated', email: 'browser-test@example.invalid', app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: {}, identities: [], created_at: '2026-12-04T00:00:00Z' };
const session = { access_token: token, refresh_token: 'test-refresh-token-only', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user };

function encryptedRepository() {
  const rows = new Map();
  return {
    rows,
    repository: {
      async list(userId) { return [...rows.values()].filter(row => row.user_id === userId).map(row => structuredClone(row)); },
      async get(userId, provider) { return structuredClone(rows.get(`${userId}:${provider}`) || null); },
      async write(value) {
        const id = `${value.userId}:${value.provider}`, current = rows.get(id);
        if ((current?.revision || 0) !== value.expectedRevision) return { conflict: true, currentRevision: current?.revision || 0 };
        const row = { user_id: value.userId, provider: value.provider, ciphertext: value.ciphertext, nonce: value.nonce, key_version: value.key_version,
          revision: (current?.revision || 0) + 1, deleted: value.deleted, updated_at: new Date().toISOString() };
        rows.set(id, row); return { row: structuredClone(row) };
      },
    },
  };
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'nawa-settings-browser-'));
  const server = createLocalServer({ dataDir, ready: async () => false, nativeReady: async () => ({ available: false }) });
  let browser, listening = false;
  t.after(async () => {
    await browser?.close();
    if (listening) await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
    const part = relative(tmpdir(), dataDir); assert.equal(isAbsolute(part), false); assert.match(part, /^nawa-settings-browser-[A-Za-z0-9]+$/);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });
  await mkdir(artifactDirectory, { recursive: true });
  if (process.env.NAWA_SETTINGS_REUSE_SERVICE === '1') {
    const health = await fetch(origin + '/api/agent/health', { signal: AbortSignal.timeout(5000) }).then(response => response.json());
    assert.equal(health.local, true); assert.equal(health.ready, true);
  } else await new Promise((done, fail) => { server.once('error', fail); server.listen(4781, '127.0.0.1', () => { listening = true; done(); }); });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  return { browser };
}

async function contextPage(browser, { signedIn = false, vault } = {}) {
  const context = await browser.newContext({ viewport: { width: 1320, height: 940 }, serviceWorkers: 'block' });
  const errors = [], external = [];
  if (signedIn) await context.addInitScript(({ owner, session }) => {
    if (location.origin !== 'http://127.0.0.1:4781') return;
    localStorage.setItem('sc.cloudProfile', owner); localStorage.setItem('sowalif-auth-v1', JSON.stringify(session));
  }, { owner, session });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === origin) return route.continue();
    external.push(url.pathname);
    if (url.hostname !== projectHost) return route.abort('blockedbyclient');
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization,apikey,content-type,x-client-info', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Content-Type': 'application/json' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers, body: '' });
    if (url.pathname === '/functions/v1/key-vault' && vault) {
      const response = await vault(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(), body: request.postData() }));
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    }
    if (url.pathname.startsWith('/auth/v1/')) return route.fulfill({ status: 200, headers, body: JSON.stringify(url.pathname.endsWith('/user') ? user : url.pathname.endsWith('/logout') ? {} : session) });
    if (url.pathname.startsWith('/rest/v1/')) {
      const body = request.method() === 'GET' ? [] : [{ ...(request.postDataJSON() || {}), revision: 1 }];
      return route.fulfill({ status: 200, headers, body: JSON.stringify(body) });
    }
    return route.fulfill({ status: 503, headers, body: JSON.stringify({ code: 'test_service_unavailable' }) });
  });
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof document.querySelector('#settingsSheet')?.querySelector('[data-settings-page="keys"]')?.onclick !== 'undefined');
  if (!await page.locator('#settingsSheet').isVisible()) await page.locator('#openSettings').click();
  await page.locator('#settingsSheet').waitFor({ state: 'visible' });
  return { context, page, errors, external };
}

const setting = (page, key) => page.evaluate(async key => (await import('/js/db.js?v=59')).settings.get(key, ''), key);
async function nav(page, name) {
  const button = page.locator(`[data-settings-page="${name}"]`);
  if (!await button.isVisible()) await page.locator('#settingsMenuToggle').click();
  await button.click();
  await page.locator(`[data-settings="${name}"]`).waitFor({ state: 'visible' });
}
async function stable(page) { await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running')); }
async function noOverflow(page) {
  const sizes = await page.evaluate(() => {
    const shell = document.querySelector('#settingsSheet .settings-shell'), box = shell.getBoundingClientRect();
    return { viewport: innerWidth, document: document.documentElement.scrollWidth, shell: shell.scrollWidth, client: shell.clientWidth, left: box.left, right: box.right };
  });
  assert.ok(sizes.document <= sizes.viewport + 1, JSON.stringify(sizes));
  assert.ok(sizes.shell <= sizes.client + 1, JSON.stringify(sizes));
  assert.ok(sizes.left >= -1 && sizes.right <= sizes.viewport + 1, JSON.stringify(sizes));
}

test('real settings UI centralizes local fake keys, models/media controls and engine cards on desktop/mobile', { skip: !enabled, timeout: 120_000 }, async t => {
  const { browser } = await fixture(t), f = await contextPage(browser), { page } = f;
  await nav(page, 'keys');
  assert.equal(await page.locator('#settingsProviderCards > button').count(), 6);
  await page.locator('[data-provider="kie"]').click();
  await page.locator('#settingsKeyInput').fill('test-local-kie-browser-key');
  await page.locator('#settingsKeyReveal').click(); assert.equal(await page.locator('#settingsKeyInput').getAttribute('type'), 'text');
  await page.locator('#settingsKeySave').click();
  await page.waitForFunction(() => document.querySelector('#settingsKeyStatus').textContent.includes('تم حفظ المفتاح على هذا الجهاز'));
  assert.equal(await page.locator('#settingsKeyInput').inputValue(), '');
  assert.equal(await page.locator('#settingsKeyInput').getAttribute('type'), 'password');
  assert.equal(await setting(page, 'kieKey'), 'test-local-kie-browser-key');
  await page.screenshot({ path: join(artifactDirectory, 'keys-desktop.png') });

  await nav(page, 'models'); await page.locator('[data-settings-model-filter="all"]').click();
  await page.locator('#settingsModelSearch').fill('Claude Sonnet');
  const chatRow = page.locator('.settings-model-row').filter({ hasText: 'Claude Sonnet' }).first();
  await chatRow.waitFor({ state: 'visible' });
  await chatRow.locator('button[aria-label^="إضافة للمفضلة"]').click();
  await page.locator('[data-settings-model-filter="favorites"]').click();
  assert.ok(await page.locator('.settings-model-row').filter({ hasText: 'Claude Sonnet' }).count());
  await page.locator('.settings-model-row').filter({ hasText: 'Claude Sonnet' }).first().locator('button[aria-label^="إخفاء النموذج"]').click();
  await page.locator('[data-settings-model-filter="hidden"]').click();
  await page.locator('.settings-model-row').filter({ hasText: 'Claude Sonnet' }).first().locator('button[aria-label^="إظهار النموذج"]').click();
  await page.locator('#settingsModelSearch').fill(''); await page.locator('[data-settings-model-filter="all"]').click();

  await page.locator('[data-settings-model-tab="image"]').click(); await page.locator('#mediaProvider').selectOption('kie');
  await page.locator('#kieImageModel').selectOption('nano-banana-pro');
  assert.equal(await setting(page, 'imageProvider'), 'kie'); assert.equal(await setting(page, 'kieImageModel'), 'nano-banana-pro');
  await page.locator('#settingsModelSearch').fill('Nano Banana'); assert.ok(await page.locator('.settings-model-row').count());
  await page.locator('.settings-model-row').filter({ hasText: 'Nano Banana Pro' }).first().locator('button[aria-label^="إضافة للمفضلة"]').click();
  await page.locator('[data-settings-model-tab="video"]').click(); await page.locator('#mediaProvider').selectOption('piapi');
  const videoValue = await page.locator('#piapiVideoModel').evaluate(select => [...select.options].find(option => option.value !== select.value)?.value);
  assert.ok(videoValue); await page.locator('#piapiVideoModel').selectOption(videoValue);
  assert.equal(await setting(page, 'videoProvider'), 'piapi'); assert.equal(await setting(page, 'piapiVideoModel'), videoValue);
  assert.equal(await setting(page, 'imageProvider'), 'kie');
  await page.locator('[data-settings-model-tab="image"]').click(); assert.equal(await page.locator('#mediaProvider').inputValue(), 'kie');
  assert.equal(await page.locator('#kieImageModel').inputValue(), 'nano-banana-pro');
  await page.screenshot({ path: join(artifactDirectory, 'models-desktop.png') });

  await nav(page, 'agent'); await page.locator('[data-settings-engine="codex"]').click();
  assert.equal(await page.locator('[data-settings-engine="codex"]').getAttribute('aria-pressed'), 'true');
  await page.locator('#codingProvider').selectOption('openrouter');
  assert.equal(await setting(page, 'codingEngine'), 'codex'); assert.equal(await setting(page, 'codingProvider.codex'), 'openrouter');
  assert.equal(await page.locator('#codingBudgetFields').isVisible(), false);
  await page.screenshot({ path: join(artifactDirectory, 'programming-desktop.png') });

  await page.setViewportSize({ width: 390, height: 844 }); await stable(page); await nav(page, 'keys'); await noOverflow(page);
  await page.screenshot({ path: join(artifactDirectory, 'keys-mobile.png') });
  await nav(page, 'models'); await page.locator('#settingsSearch').fill('الفيديو');
  await page.waitForFunction(() => document.querySelector('[data-settings-model-tab="video"]').getAttribute('aria-selected') === 'true');
  await page.locator('#settingsSearch').fill(''); await nav(page, 'models');
  await noOverflow(page); await page.screenshot({ path: join(artifactDirectory, 'models-mobile.png') });
  await page.setViewportSize({ width: 320, height: 740 }); await stable(page); await noOverflow(page);
  assert.deepEqual(f.errors, []); await f.context.close();
});

test('two isolated signed-in browsers save, hydrate and delete the same account key using the real encrypted vault handler', { skip: !enabled, timeout: 120_000 }, async t => {
  const { browser } = await fixture(t), memory = encryptedRepository();
  const vault = createVaultHandler({ masterKey: base64(new Uint8Array(32).fill(31)), repository: memory.repository,
    authenticate: async received => received === token ? { id: owner } : null });
  const first = await contextPage(browser, { signedIn: true, vault });
  await nav(first.page, 'keys'); await first.page.locator('[data-provider="kie"]').click();
  await first.page.locator('#settingsKeyInput').fill('test-account-kie-browser-key'); await first.page.locator('#settingsKeySave').click();
  await first.page.waitForFunction(() => document.querySelector('#settingsKeyStatus').textContent.includes('تم حفظ المفتاح في حسابك'));
  assert.equal(JSON.stringify([...memory.rows.values()]).includes('test-account-kie-browser-key'), false);
  const row = memory.rows.get(owner + ':kie'); assert.ok(row.ciphertext); assert.ok(row.nonce);
  assert.equal(await first.page.evaluate(() => JSON.stringify({ ...localStorage }).includes('test-account-kie-browser-key')), false);

  const second = await contextPage(browser, { signedIn: true, vault }); await nav(second.page, 'keys');
  await second.page.waitForFunction(() => document.querySelector('[data-provider="kie"] .settings-key-badge').textContent === 'محفوظ في حسابك');
  assert.equal(await setting(second.page, 'kieKey'), 'test-account-kie-browser-key');
  assert.equal(await second.page.evaluate(() => JSON.stringify({ ...localStorage }).includes('test-account-kie-browser-key')), false);
  await second.page.screenshot({ path: join(artifactDirectory, 'account-vault-second-device.png') });

  await first.page.locator('.settings-key-more > summary').click(); await first.page.locator('#settingsKeyRemove').click();
  await first.page.waitForFunction(() => document.querySelector('#settingsKeyStatus').textContent.includes('تم حذف المفتاح من حسابك'));
  await second.page.locator('#settingsVaultSync').click();
  await second.page.waitForFunction(() => document.querySelector('[data-provider="kie"] .settings-key-badge').textContent === 'لم يُضف');
  assert.equal(await setting(second.page, 'kieKey'), ''); assert.equal(memory.rows.get(owner + ':kie').deleted, true);

  await second.page.locator('[data-provider="openai"]').click(); await second.page.locator('#settingsKeyInput').fill('test-unsaved-draft');
  await second.page.locator('#settingsKeyReveal').click();
  await second.page.evaluate(async () => { const { cloud } = await import('/js/cloud.js?v=59'); await cloud.auth.signOut({ scope: 'local' }); });
  await second.page.waitForFunction(() => document.querySelector('#settingsKeyInput').value === '' && document.querySelector('#settingsKeyEditor').hidden);
  assert.equal(await second.page.locator('#settingsKeyInput').getAttribute('type'), 'password');
  assert.deepEqual(first.errors, []); assert.deepEqual(second.errors, []);
  await first.context.close(); await second.context.close();
});
