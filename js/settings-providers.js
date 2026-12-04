export const SETTINGS_PROVIDERS = [
  { id: 'openrouter', setting: 'openRouterKey', name: 'OpenRouter', mark: 'OR', uses: ['المحادثة', 'البرمجة'], url: 'https://openrouter.ai/settings/keys' },
  { id: 'kie', setting: 'kieKey', name: 'kie.ai', mark: 'K', uses: ['المحادثة', 'الصور', 'الفيديو'], url: 'https://kie.ai' },
  { id: 'piapi', setting: 'piapiKey', name: 'PiAPI', mark: 'Pi', uses: ['الصور', 'الفيديو'], url: 'https://app.piapi.ai' },
  { id: 'openai', setting: 'codingOpenAIKey', name: 'OpenAI', mark: 'AI', uses: ['البرمجة'], url: 'https://platform.openai.com/api-keys' },
  { id: 'anthropic', setting: 'codingAnthropicKey', name: 'Anthropic', mark: 'A', uses: ['البرمجة'], url: 'https://console.anthropic.com/settings/keys' },
  { id: 'google', setting: 'codingGeminiKey', name: 'Google AI', mark: 'G', uses: ['البرمجة'], url: 'https://aistudio.google.com/apikey' },
];

export function initProviderSettings({ document: doc = document, settings, vault, onChanged = () => {}, canWrite = () => true, openAccount = () => {} }) {
  const $ = id => doc.querySelector(`#${id}`);
  let selected = '', busy = false;
  let wasSignedIn = vault.status().signedIn;
  const make = (tag, text, className) => { const node = doc.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const state = () => vault.status();
  const metadata = provider => state().providers.find(item => item.id === provider.id) || { hasKey: Boolean(settings.get(provider.setting, '')), location: 'device' };
  const locationLabel = row => row.conflict ? 'يحتاج مراجعة' : row.pending ? 'بانتظار الحفظ في حسابك' : !row.hasKey ? 'لم يُضف' : row.location === 'account' ? 'محفوظ في حسابك' : 'محفوظ على هذا الجهاز';
  const notice = text => { $('settingsKeyStatus').textContent = text; };
  function clear() {
    $('settingsKeyInput').value = ''; $('settingsKeyInput').type = 'password';
    $('settingsKeyReveal')?.setAttribute('aria-pressed', 'false');
  }
  function controls() {
    for (const id of ['settingsKeySave', 'settingsVaultSync', 'settingsVaultImport']) if ($(id)) $(id).disabled = busy;
    if ($('settingsKeyRemove')) $('settingsKeyRemove').disabled = busy || !selected || !metadata(SETTINGS_PROVIDERS.find(item => item.id === selected)).hasKey;
  }
  function refresh() {
    const snapshot = state(), list = $('settingsProviderCards'); if (!list) return;
    if (wasSignedIn && !snapshot.signedIn) {
      clear(); selected = ''; $('settingsKeyEditor').hidden = true; $('settingsKeyEditor').classList.add('hidden');
    }
    wasSignedIn = snapshot.signedIn;
    list.replaceChildren();
    for (const provider of SETTINGS_PROVIDERS) {
      const row = metadata(provider), card = make('button', '', 'settings-provider-card');
      card.type = 'button'; card.dataset.provider = provider.id;
      card.setAttribute('aria-pressed', String(selected === provider.id));
      card.append(make('span', provider.mark, 'settings-provider-mark'), make('strong', provider.name), make('span', locationLabel(row), `settings-key-badge${row.conflict ? ' conflict' : ''}`));
      const uses = make('span', '', 'settings-provider-uses');
      for (const use of provider.uses) uses.append(make('small', use));
      card.append(uses, make('span', row.hasKey ? 'إدارة المفتاح' : 'إضافة مفتاح', 'settings-provider-action'));
      card.addEventListener('click', () => open(provider.id)); list.append(card);
    }
    const summary = $('settingsVaultStatus');
    summary.textContent = snapshot.loading ? 'جارٍ مزامنة مفاتيح حسابك…'
      : !snapshot.signedIn ? 'المفاتيح محفوظة على هذا الجهاز. سجّل الدخول لحفظها في حسابك واستخدامها على أجهزتك.'
        : snapshot.error || (snapshot.available === false ? 'مزامنة المفاتيح غير جاهزة. المفاتيح المحلية باقية على هذا الجهاز.'
          : snapshot.lastSync ? 'مفاتيح حسابك متزامنة. المفاتيح القديمة على الجهاز تحتاج اختيار نقلها إلى الحساب.' : 'اضغط مزامنة لقراءة مفاتيح حسابك.');
    $('settingsVaultSync').textContent = snapshot.signedIn ? 'مزامنة المفاتيح' : 'تسجيل الدخول';
    const importHidden = !snapshot.signedIn || !snapshot.providers.some(item => item.localAvailable && item.location !== 'account');
    $('settingsVaultImport').hidden = importHidden;
    $('settingsVaultImport').classList.toggle('hidden', importHidden);
    if (selected) {
      const provider = SETTINGS_PROVIDERS.find(item => item.id === selected), row = metadata(provider);
      $('settingsKeySave').textContent = snapshot.signedIn ? 'حفظ في حسابي' : 'حفظ على هذا الجهاز';
      $('settingsKeyRemove').textContent = row.location === 'account' ? 'حذف من حسابي وأجهزتي' : 'إزالة من هذا الجهاز';
      $('settingsKeyRemove').disabled = busy || !row.hasKey;
      $('settingsKeyInput').placeholder = row.hasKey ? 'الصق مفتاحًا جديدًا لتغييره' : 'الصق مفتاح الخدمة هنا';
    }
    controls();
  }
  function open(id) {
    const provider = SETTINGS_PROVIDERS.find(item => item.id === id); if (!provider || busy) return;
    selected = id; clear(); notice('');
    $('settingsKeyName').textContent = provider.name;
    $('settingsKeyHelp').href = provider.url;
    $('settingsKeyEditor').hidden = false; $('settingsKeyEditor').classList.remove('hidden');
    refresh(); $('settingsKeyInput').focus();
  }
  async function operation(action) {
    if (busy || !canWrite()) return notice('انتظر انتهاء الطلب الحالي قبل تعديل المفاتيح.');
    busy = true; controls();
    try { await action(); await onChanged(); }
    catch (error) { notice(error.message || 'تعذّر حفظ التغيير.'); }
    finally { busy = false; refresh(); }
  }
  $('settingsKeySave')?.addEventListener('click', () => {
    const value = $('settingsKeyInput').value.trim();
    if (!value) return notice('الصق المفتاح أولًا.');
    return operation(async () => {
      const saved = await vault.save(selected, value); clear();
      notice(saved.cloud ? 'تم حفظ المفتاح في حسابك ومزامنته. يُفحص مع المزوّد عند الاستخدام.' : 'تم حفظ المفتاح على هذا الجهاز. سجّل الدخول لمزامنته بحسابك.');
    });
  });
  $('settingsKeyRemove')?.addEventListener('click', () => operation(async () => {
    const saved = await vault.remove(selected); clear();
    notice(saved.cloud ? 'تم حذف المفتاح من حسابك. يزول من الأجهزة الأخرى عند مزامنتها.' : 'تمت إزالة المفتاح من هذا الجهاز.');
  }));
  $('settingsKeyReveal')?.addEventListener('click', () => {
    const field = $('settingsKeyInput'), reveal = field.type === 'password';
    field.type = reveal ? 'text' : 'password';
    $('settingsKeyReveal').setAttribute('aria-pressed', String(reveal));
    $('settingsKeyReveal').setAttribute('aria-label', reveal ? 'إخفاء المفتاح' : 'إظهار المفتاح المكتوب');
  });
  $('settingsVaultSync')?.addEventListener('click', () => {
    if (!state().signedIn) return openAccount();
    return operation(async () => { await vault.load(); notice(state().error || 'تم تحديث مفاتيح الحساب.'); });
  });
  $('settingsVaultImport')?.addEventListener('click', () => operation(async () => {
    const result = await vault.importLocal();
    notice(`تم نقل ${result.imported.length} مفتاح إلى حسابك.${result.errors.length ? ' تعذّر نقل بعض المفاتيح؛ بقيت على الجهاز.' : ''}${result.skipped.length ? ' المفاتيح الموجودة بالحساب لم تُستبدل.' : ''}`);
  }));
  $('settingsSheet')?.addEventListener('click', event => { if (event.target === $('settingsSheet') || event.target.closest('[data-close]')) clear(); });
  vault.subscribe(refresh);
  refresh();
  return { refresh, open, clear };
}
