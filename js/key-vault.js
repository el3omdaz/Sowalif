export const KEY_PROVIDERS = Object.freeze([
  { id: 'openrouter', setting: 'openRouterKey', label: 'OpenRouter' },
  { id: 'kie', setting: 'kieKey', label: 'kie.ai' },
  { id: 'piapi', setting: 'piapiKey', label: 'PiAPI' },
  { id: 'openai', setting: 'codingOpenAIKey', label: 'OpenAI' },
  { id: 'anthropic', setting: 'codingAnthropicKey', label: 'Anthropic' },
  { id: 'google', setting: 'codingGeminiKey', label: 'Google AI' },
]);
const byId = new Map(KEY_PROVIDERS.map(provider => [provider.id, provider]));
const problem = (message, code = 'vault_error') => Object.assign(new Error(message), { code });
const providerFor = id => byId.get(id) || (() => { throw problem('اختر خدمة معروفة.', 'invalid_provider'); })();
const validRevision = value => Number.isSafeInteger(value) && value >= 0;
const cleanEntry = (value, expectedProvider) => {
  if (!value || !byId.has(value.provider) || expectedProvider && value.provider !== expectedProvider || !validRevision(value.revision)
      || typeof value.deleted !== 'boolean' || (value.deleted ? value.key !== null : typeof value.key !== 'string' || !value.key || value.key.length > 4096)
      || value.updatedAt !== null && typeof value.updatedAt !== 'string') throw problem('تعذّر تأكيد بيانات خزنة المفاتيح.', 'invalid_response');
  return { provider: value.provider, key: value.key, revision: value.revision, deleted: value.deleted, updatedAt: value.updatedAt };
};

export function createKeyVault({ cloud, db, now = Date.now, endpoint = 'key-vault', request, window: win = globalThis.window,
  document: doc = globalThis.document, interval = globalThis.setInterval, clearInterval: clearTimer = globalThis.clearInterval } = {}) {
  if (!cloud?.auth || !db?.settings) throw new Error('Key vault needs an authenticated client and settings store.');
  const profile = db.profileId || '';
  const listeners = new Set(), pending = new Map(), operations = new Map();
  const rawMeta = profile ? db.settings.get('keyVaultState', {}) : {};
  const meta = Object.fromEntries(KEY_PROVIDERS.flatMap(({ id }) => validRevision(rawMeta?.providers?.[id]?.revision)
    ? [[id, { revision: rawMeta.providers[id].revision, deleted: rawMeta.providers[id].deleted === true, updatedAt: rawMeta.providers[id].updatedAt || null }]] : []));
  let epoch = 0, signedIn = false, loading = false, available = null, lastSync = 0, error = '', loadPromise, loadEpoch, started = false, suspended = false, timer, authSubscription;
  const readLocal = (provider, device = false) => {
    if (db.providerKeys?.readStored) return String(db.providerKeys.readStored(provider.setting, { device }) || '');
    return !meta[provider.id] && !device ? String(db.settings.get(provider.setting, '') || '') : '';
  };
  const localCandidate = provider => readLocal(provider) || (profile ? readLocal(provider, true) : '');
  const getKey = (id, options = {}) => {
    const provider = providerFor(id);
    return options.pending && pending.has(id) ? pending.get(id).key || '' : String(db.settings.get(provider.setting, '') || '');
  };
  const status = () => ({ mode: profile ? 'account' : 'device', signedIn, loading, available, lastSync, error,
    providers: KEY_PROVIDERS.map(provider => {
      const record = meta[provider.id], edit = pending.get(provider.id), hasKey = Boolean(getKey(provider.id));
      return { ...provider, hasKey, location: edit?.conflict ? 'conflict' : edit ? 'pending' : record && !record.deleted && hasKey ? 'account' : hasKey ? 'device' : 'none',
        revision: record?.revision || 0, deleted: record?.deleted === true, updatedAt: record?.updatedAt || null,
        localAvailable: Boolean(localCandidate(provider)), pending: Boolean(edit), conflict: edit?.conflict === true };
    }),
  });
  const publish = () => { const value = status(); for (const listener of listeners) { try { listener(value); } catch {} } return value; };
  const persistMeta = () => {
    if (!db.settings.set('keyVaultState', { version: 1, providers: structuredClone(meta) })) error = 'حُفظت المفاتيح في حسابك، لكن تعذّر حفظ حالة المزامنة على هذا الجهاز.';
  };
  const clearUnlocked = () => {
    epoch++; suspended = true; signedIn = false; available = null; lastSync = 0; loading = false; error = ''; pending.clear();
    if (db.providerKeys?.clear) db.providerKeys.clear();
    else if (profile) for (const provider of KEY_PROVIDERS) if (meta[provider.id]) db.settings.set(provider.setting, '');
    publish();
  };
  const lockFailure = (message, code = 'auth_required') => {
    clearUnlocked(); available = false; error = message; publish();
    return problem(message, code);
  };
  const checkOperationEpoch = operationEpoch => {
    if (epoch !== operationEpoch) throw problem('أُلغيت عملية المفتاح لأن جلسة الحساب تغيّرت. أعد المحاولة من الحساب الحالي.', 'account_changed');
  };
  const checkedSession = async () => {
    const result = await cloud.auth.getSession();
    const session = result.data?.session;
    if (result.error || !session?.user?.id || session.user.id !== profile || !session.access_token || db.isCurrentProfile?.() === false) {
      throw lockFailure('سجّل الدخول إلى حساب نواة AI لحفظ مفاتيحك ومزامنتها.');
    }
    signedIn = true;
    return { userId: session.user.id, token: session.access_token, epoch };
  };
  const assertCurrent = async context => {
    if (epoch !== context.epoch) throw problem('تغيّر الحساب أثناء العملية. افتح بيانات حسابك مجددًا.', 'account_changed');
    const result = await cloud.auth.getSession();
    if (result.error || result.data?.session?.user?.id !== context.userId || context.userId !== profile || epoch !== context.epoch || db.isCurrentProfile?.() === false) {
      throw lockFailure('تغيّر الحساب أثناء العملية. لم تُطبّق مفاتيح الحساب الآخر.', 'account_changed');
    }
  };
  async function invoke(body, context) {
    let response;
    try {
      response = request ? await request(body, context) : await cloud.functions.invoke(endpoint, {
        body, headers: { Authorization: `Bearer ${context.token}` }, signal: AbortSignal.timeout(12_000),
      });
    } catch { throw problem('تعذّر الاتصال بخزنة المفاتيح. لم يتم تأكيد الحفظ في الحساب.', 'network_error'); }
    // A response from an earlier session must not lock or change a newer one.
    await assertCurrent(context);
    if (response.error) {
      let detail = response.data || {};
      try { if (response.error.context?.json) detail = await response.error.context.json(); } catch {}
      await assertCurrent(context);
      const statusCode = response.error.context?.status || response.status;
      if (statusCode === 409 || detail.code === 'revision_conflict') throw problem('تغيّر المفتاح من جهاز آخر. تم الاحتفاظ بتعديلك للمراجعة؛ حدّث الخزنة ثم احفظه مجددًا إذا أردت استبداله.', 'revision_conflict');
      if ([401, 403].includes(statusCode)) throw lockFailure('سجّل الدخول مجددًا لمزامنة مفاتيح الحساب.');
      if (statusCode === 503 || detail.code === 'vault_unavailable' || statusCode === 404) throw problem('خدمة مزامنة المفاتيح غير مجهّزة على الخادم بعد. لم تُرفع مفاتيحك.', 'vault_unavailable');
      if (detail.code === 'invalid_key') throw problem('مفتاح الخدمة غير صالح. انسخه دون مسافات أو أسطر.', 'invalid_key');
      if (statusCode === 429) throw problem('تجاوزت حد الطلبات. حاول مجددًا بعد قليل.', 'rate_limited');
      const statusLabel = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? ` (HTTP ${statusCode})` : '';
      throw problem('تعذّر حفظ المفاتيح في الحساب' + statusLabel + '. تحقق من اتصال خدمة Key Vault وإعداداتها.', 'vault_error');
    }
    if (!response.data || typeof response.data !== 'object') throw problem('تعذّر تأكيد رد خزنة المفاتيح.', 'invalid_response');
    await assertCurrent(context);
    return response.data;
  }
  function applyEntry(entry) {
    const provider = providerFor(entry.provider), old = meta[entry.provider];
    if (old && entry.revision < old.revision) return false;
    const key = entry.deleted ? '' : entry.key;
    if (db.providerKeys?.apply) {
      if (!db.providerKeys.apply(provider.setting, key)) throw problem('تعذّر فتح المفتاح على هذا الجهاز.', 'local_cache_error');
    } else if (!db.settings.set(provider.setting, key)) throw problem('تعذّر فتح المفتاح على هذا الجهاز.', 'local_cache_error');
    meta[entry.provider] = { revision: entry.revision, deleted: entry.deleted, updatedAt: entry.updatedAt };
    return true;
  }
  async function performLoad() {
    const startEpoch = epoch;
    loading = true; error = ''; publish();
    try {
      const context = await checkedSession();
      const data = await invoke({ action: 'list' }, context);
      if (!Array.isArray(data.entries) || data.entries.length > KEY_PROVIDERS.length) throw problem('تعذّر تأكيد قائمة المفاتيح.', 'invalid_response');
      const entries = data.entries.map(entry => cleanEntry(entry));
      if (new Set(entries.map(entry => entry.provider)).size !== entries.length) throw problem('تعذّر تأكيد قائمة المفاتيح.', 'invalid_response');
      for (const entry of entries) applyEntry(entry);
      db.providerKeys?.unlock?.(); available = true; lastSync = now(); persistMeta();
    } catch (caught) {
      if (epoch === startEpoch || caught.code === 'auth_required') { available = false; error = caught.message; }
    } finally { if (epoch === startEpoch) loading = false; publish(); }
    return status();
  }
  function load() {
    if (!profile) { available = false; signedIn = false; error = ''; return Promise.resolve(publish()); }
    if (loadPromise) {
      if (loadEpoch === epoch) return loadPromise;
      const retryEpoch = epoch;
      return loadPromise.then(() => epoch === retryEpoch ? load() : status());
    }
    suspended = false;
    loadEpoch = epoch;
    loadPromise = performLoad().finally(() => { loadPromise = undefined; });
    return loadPromise;
  }
  const serialize = (id, operation, operationEpoch = epoch) => {
    const next = (operations.get(id) || Promise.resolve()).catch(() => {}).then(() => { checkOperationEpoch(operationEpoch); return operation(operationEpoch); });
    operations.set(id, next); next.finally(() => { if (operations.get(id) === next) operations.delete(id); }).catch(() => {});
    return next;
  };
  async function mutate(id, key, deleted, { importOnly = false, operationEpoch = epoch } = {}) {
    checkOperationEpoch(operationEpoch);
    const provider = providerFor(id);
    if (!deleted && (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key.trim()))) throw problem('أدخل مفتاح خدمة صالحًا دون مسافات أو أسطر.', 'invalid_key');
    key = deleted ? '' : key.trim();
    if (!profile) {
      if (!db.settings.set(provider.setting, key)) throw problem('تعذّر حفظ المفتاح على هذا الجهاز.', 'local_cache_error');
      pending.delete(id); error = ''; publish();
      return { provider: id, location: 'device', cloud: false };
    }
    const state = await load();
    checkOperationEpoch(operationEpoch);
    if (!state.signedIn || !state.available) throw problem(state.error || 'سجّل الدخول لمزامنة المفاتيح.', state.signedIn ? 'vault_unavailable' : 'auth_required');
    if (importOnly && meta[id]?.revision) throw problem('يوجد سجل لهذا المفتاح في حسابك. استخدم إدارة المفتاح لمراجعته بدل استبداله من نسخة جهاز قديمة.', 'import_conflict');
    const context = await checkedSession(), expectedRevision = meta[id]?.revision || 0;
    checkOperationEpoch(operationEpoch);
    pending.set(id, { key, deleted, conflict: false }); publish();
    try {
      const data = await invoke({ action: deleted ? 'remove' : 'save', provider: id, expectedRevision, ...(!deleted ? { key } : {}) }, context);
      const entry = cleanEntry(data.entry, id);
      if (entry.revision <= expectedRevision || entry.deleted !== deleted || !deleted && entry.key !== key) throw problem('لم يتم تأكيد حفظ إصدار المفتاح.', 'invalid_response');
      applyEntry(entry); pending.delete(id); error = ''; available = true; lastSync = now(); persistMeta(); publish();
      return { provider: id, location: 'account', cloud: true, revision: entry.revision };
    } catch (caught) {
      if (epoch === context.epoch) {
        const edit = pending.get(id); if (edit) edit.conflict = caught.code === 'revision_conflict';
        error = caught.message; publish();
      }
      throw caught;
    }
  }
  const save = (provider, key) => serialize(provider, operationEpoch => mutate(provider, key, false, { operationEpoch }));
  const remove = provider => serialize(provider, operationEpoch => mutate(provider, '', true, { operationEpoch }));
  async function importLocal(providers = KEY_PROVIDERS.map(provider => provider.id)) {
    const importEpoch = epoch;
    if (!profile) throw problem('سجّل الدخول أولًا لنقل مفاتيح الجهاز إلى حسابك.', 'auth_required');
    if (!Array.isArray(providers) || new Set(providers).size !== providers.length) throw problem('اختر الخدمات المطلوب نقل مفاتيحها.', 'invalid_provider');
    const candidates = providers.map(id => { const provider = providerFor(id); return { provider, key: localCandidate(provider) }; });
    const result = { imported: [], skipped: [], errors: [] };
    for (const { provider, key } of candidates) {
      if (!key) { result.skipped.push({ provider: provider.id, reason: 'لا يوجد مفتاح محلي لهذه الخدمة.' }); continue; }
      try { await serialize(provider.id, operationEpoch => mutate(provider.id, key, false, { importOnly: true, operationEpoch }), importEpoch); result.imported.push(provider.id); }
      catch (caught) {
        if (caught.code === 'import_conflict') result.skipped.push({ provider: provider.id, reason: caught.message });
        else result.errors.push({ provider: provider.id, message: caught.message });
      }
    }
    return result;
  }
  const reloadVisible = () => { if (!suspended && (!doc || doc.visibilityState === 'visible')) void load(); };
  const profileChanged = event => { if (event.key === 'sc.cloudProfile' && db.isCurrentProfile?.() === false) clearUnlocked(); };
  function start() {
    if (!started) {
      started = true;
      authSubscription = cloud.auth.onAuthStateChange?.((event, session) => {
        if (!session?.user || session.user.id !== profile) clearUnlocked();
        else if (!suspended || event === 'SIGNED_IN') {
          const eventEpoch = epoch;
          setTimeout(() => { if (started && epoch === eventEpoch && (!suspended || event === 'SIGNED_IN')) void load(); }, 0);
        }
      })?.data?.subscription;
      win?.addEventListener?.('online', reloadVisible); win?.addEventListener?.('focus', reloadVisible); win?.addEventListener?.('storage', profileChanged);
      doc?.addEventListener?.('visibilitychange', reloadVisible);
      timer = interval?.(reloadVisible, 60_000); timer?.unref?.();
    }
    return load();
  }
  function dispose() {
    if (timer) clearTimer?.(timer); authSubscription?.unsubscribe?.();
    win?.removeEventListener?.('online', reloadVisible); win?.removeEventListener?.('focus', reloadVisible); win?.removeEventListener?.('storage', profileChanged);
    doc?.removeEventListener?.('visibilitychange', reloadVisible); started = false; clearUnlocked(); listeners.clear();
  }
  return { status, load, save, remove, importLocal, getKey, clearUnlocked, start, dispose,
    subscribe(listener) { listeners.add(listener); listener(status()); return () => listeners.delete(listener); } };
}
