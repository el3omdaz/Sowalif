import { connectedAccounts, CONNECTED_SCOPES } from './connected-accounts.js?v=57';
import { connectGoogle, connectMicrosoft, microsoftRedirectUri, prepareGoogleOAuth } from './account-oauth.js?v=57';
import { organizerIntent } from './organizer-intent.js?v=50';
import { requestText } from './text-dialog.js?v=50';

const shortcutTasks = {
  files: [['تصفح الملفات', 'اعرض الملفات'], ['أكبر الملفات', 'أكبر الملفات'], ['المكررات', 'الملفات المتكررة']],
  mail: [['المرفقات', 'الإيميلات اللي فيها مرفقات'], ['غير المقروءة', 'الإيميلات غير المقروءة'], ['للمراجعة', 'الإيميلات اللي ما أحتاجها']],
  drive: [['عرض الملفات', 'اعرض الملفات']],
};

function formatSize(size) {
  if (size == null) return '';
  size = Number(size);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  const unit = Math.min(4, Math.floor(Math.log(size) / Math.log(1024)));
  return `${(size / 1024 ** unit).toFixed(1)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}

export function initOrganizer({ localAgentOrigin, settings, getAttachmentChat, attachDocument, attachFile, planFileSearch }) {
  const $ = id => document.getElementById(id);
  const sheet = $('organizerSheet');
  const source = $('organizerSource');
  const roots = $('organizerRoot');
  const results = $('organizerResults');
  const task = $('organizerTask');
  const client = $('organizerClient');
  const status = $('organizerStatus');
  const fileStatus = $('organizerFileStatus');
  const linkForm = $('organizerLinkForm');
  const createForm = $('organizerCreateForm');
  const more = $('organizerMore');
  const aiSearch = $('organizerAiSearch');
  const accounts = { google: new Map(), microsoft: new Map() };
  const selection = { gmail: '', gdrive: '', outlook: '', onedrive: '' };
  const accountSources = { google: ['gmail', 'gdrive'], microsoft: ['outlook', 'onedrive'] };
  const accountSelect = $('organizerAccount');
  let csrf = '';
  let busy = false;
  let nextPage = null;
  let lastSearch = null;
  let localDirectory = '';
  let rootsAvailable = false;
  let localTotals = {};
  let localIssues = new Map();
  let omittedIssues = 0;
  let issueDetails = null;
  let searchExplanation = '';
  if (aiSearch) aiSearch.checked = settings.get('organizerAiSearch', false) === true;

  const mode = () => source.value === 'files' ? 'files' : ['gmail', 'outlook'].includes(source.value) ? 'mail' : 'drive';
  const provider = () => ['gmail', 'gdrive'].includes(source.value) ? 'google' : 'microsoft';
  const accountList = () => accounts[provider()];
  const activeToken = () => accountList().get(selection[source.value])?.token;
  const api = () => connectedAccounts({ [provider() + 'Token']: activeToken() });
  const visible = (item, show) => item?.classList.toggle('hidden', !show);

  async function local(path, data) {
    if (!localAgentOrigin()) throw new Error('افتح نسخة نواة AI للكمبيوتر على http://127.0.0.1:4781/ لإدارة ملفات الجهاز.');
    async function request(route, options) {
      let response;
      try {
        response = await fetch(`/api/files/${route}`, { ...options, cache: 'no-store', signal: AbortSignal.timeout(route === 'scan' ? 60_000 : 15_000) });
      } catch {
        throw new Error('تعذّر الاتصال بخدمة ملفات الكمبيوتر. شغّل نواة AI من Start-Sowalif.cmd وحاول مرة ثانية.');
      }
      let result;
      try { result = await response.json(); } catch { /* An older service can return a page. */ }
      if (!response.ok || !result) {
        if (response.status === 403) csrf = '';
        throw new Error(response.status === 404 || !result ? 'خدمة الملفات تحتاج تحديث. أعد تشغيل نسخة نواة AI للكمبيوتر.' :
          result.error || 'تعذّر تنفيذ مهمة الملفات.');
      }
      return result;
    }
    if (data === undefined) {
      const result = await request(path);
      if (path === 'session') {
        if (!Number.isInteger(result.fileSearchVersion) || result.fileSearchVersion < 2) throw new Error('خدمة الكمبيوتر المفتوحة ما زالت تستخدم البحث القديم. أعد تشغيل خدمة نواة AI المحلية بعد التحديث، ثم حدّث الصفحة وأعد البحث.');
        csrf = result.csrf;
        if (!csrf) throw new Error('تعذّر بدء جلسة ملفات الكمبيوتر.');
      }
      return result;
    }
    if (!csrf) {
      ({ csrf } = await request('session'));
      if (!csrf) throw new Error('تعذّر بدء جلسة ملفات الكمبيوتر.');
    }
    return request(path, { method: 'POST', headers: { 'X-Sowalif-CSRF': csrf, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  }

  function updateLocalControls() {
    const selected = rootsAvailable && Boolean(roots.value);
    roots.disabled = busy || !selected;
    $('organizerLink').disabled = busy || !localAgentOrigin();
    $('organizerUnlink').disabled = $('organizerCreate').disabled = busy || !selected || roots.value === '*';
    if (aiSearch) aiSearch.disabled = busy || !localAgentOrigin();
    const scope = $('organizerSearchScope');
    if (scope) scope.disabled = busy;
  }

  async function action(fn, feedback = status) {
    if (busy) return;
    busy = true;
    source.disabled = true;
    accountSelect.disabled = true;
    updateLocalControls();
    feedback.textContent = 'جاري التنفيذ…';
    try {
      await fn();
      if (feedback.textContent === 'جاري التنفيذ…') feedback.textContent = '';
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      source.disabled = false;
      accountSelect.disabled = false;
      busy = false;
      updateLocalControls();
    }
  }

  function button(title, onClick) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'btn ghost';
    element.textContent = title;
    element.onclick = () => { if (!busy) onClick(); };
    return element;
  }

  function item(title, text) {
    const element = document.createElement('article');
    const heading = document.createElement('strong');
    heading.dir = 'auto';
    heading.textContent = title;
    const meta = document.createElement('p');
    meta.dir = 'auto';
    meta.className = 'muted';
    meta.textContent = text;
    const controls = document.createElement('div');
    controls.className = 'row';
    element.append(heading, meta, controls);
    return { element, controls };
  }

  function clearResults() {
    results.replaceChildren();
    visible($('organizerBulkMail'), false);
    nextPage = null;
    lastSearch = null;
    localTotals = {};
    localIssues = new Map();
    omittedIssues = 0;
    issueDetails = null;
    searchExplanation = '';
    visible(more, false);
  }

  async function loadRoots(selection = roots.value) {
    const { roots: entries } = await local('roots');
    rootsAvailable = entries.length > 0;
    roots.replaceChildren(...(rootsAvailable ? entries.map(entry => new Option(entry.path, entry.path)) :
      [new Option('ما أضفت مجلد أو قرص للحين', '')]));
    if (entries.length > 1) roots.append(new Option('كل المجلدات والأقراص المرتبطة', '*'));
    if (entries.some(entry => entry.path === selection) || selection === '*' && entries.length > 1) roots.value = selection;
    fileStatus.textContent = rootsAvailable ? '' : 'أضف مجلد أو قرص عشان تبدأ البحث فيه.';
  }

  function showConnection() {
    const name = provider() === 'google' ? 'Google' : 'Microsoft';
    const list = accountList();
    const connected = Boolean(activeToken());
    visible($('organizerAccountRow'), list.size > 0);
    $('organizerAccountLabel').textContent = 'حساب ' + name;
    accountSelect.setAttribute('aria-label', 'حساب ' + name);
    accountSelect.replaceChildren(...[...list.values()].map(account => new Option(account.email, account.id)));
    accountSelect.value = selection[source.value];
    $('organizerConnect').textContent = list.size ? 'إضافة حساب ' + name : 'ربط الحساب';
    visible($('organizerConnect'), true);
    visible($('organizerDisconnect'), connected);
    visible($('organizerCompose'), connected && mode() === 'mail');
  }

  function showSource() {
    clearResults();
    localDirectory = '';
    task.value = '';
    task.placeholder = mode() === 'files' ? 'اسم ملف أو كلمة داخله؛ مثال: ابحث عن كلمة مطار داخل ملف وورد' : 'اكتب كلمة للبحث أو اختر مهمة';
    const browsingCloud = mode() !== 'files';
    const useBrowser = browsingCloud && Boolean(window.sowalifDesktop);
    visible($('organizerLocal'), !browsingCloud);
    visible($('organizerCloud'), browsingCloud && !useBrowser);
    visible($('organizerDesktopCloud'), useBrowser);
    visible($('organizerSearch'), !useBrowser);
    visible($('organizerSearchScopeRow'), !browsingCloud);
    visible($('organizerAiSearchRow'), !browsingCloud);
    $('organizerMessage').reset();
    visible($('organizerMessage'), false);
    if (useBrowser) { status.textContent = ''; return; }
    $('organizerShortcuts').replaceChildren(...shortcutTasks[mode()].map(([label, value]) => button(label, () => {
      task.value = value;
      void runSearch();
    })));
    if (mode() === 'files') {
      status.textContent = '';
      const localPage = localAgentOrigin();
      const notice = $('organizerLocalNotice');
      notice.textContent = 'إدارة ملفات ويندوز تعمل من نسخة الكمبيوتر. شغّل Start-Sowalif.cmd، ثم افتح نسخة الكمبيوتر.';
      visible(notice, !localPage);
      visible($('organizerOpenLocal'), !localPage);
      updateLocalControls();
      if (localPage) void action(loadRoots, fileStatus);
    } else {
      const service = provider();
      client.value = settings.get(`organizerClient.${service}`, '');
      $('organizerConnectConfig').open = !client.value;
      $('organizerConnectHelp').textContent = service === 'google'
        ? `فعّل Gmail API وDrive API وأضف ${location.origin} ضمن عناوين JavaScript المسموحة في Google Cloud.`
        : location.hostname === '127.0.0.1'
          ? 'لربط Microsoft محليًا، افتح نواة AI على http://localhost:4781/ واستخدم http://localhost:4781/oauth-microsoft.html في إعداد تطبيق SPA.'
          : `سجّل تطبيق SPA في Microsoft Entra وأضف عنوان الرجوع ${microsoftRedirectUri()}.`;
      if (service === 'google') void prepareGoogleOAuth().catch(() => {});
      showConnection();
      status.textContent = activeToken() ? 'الحساب متصل في هذه الجلسة.' : 'اربط حسابك للبحث.';
    }
  }

  function renderLocalFile(file, target) {
    const directory = file.kind === 'directory';
    const { element, controls } = item(file.name, [directory ? 'مجلد' : formatSize(file.size), file.path].filter(Boolean).join(' · '));
    if (directory) {
      controls.append(button('فتح المجلد', () => {
        localDirectory = file.path;
        task.value = 'اعرض الملفات';
        void runSearch();
      }));
      target.append(element);
      return;
    }
    if (file.match?.type === 'content') {
      const match = document.createElement('p');
      match.className = 'organizer-mail-body';
      match.dir = 'auto';
      match.textContent = `تطابق داخل المحتوى${file.match.format ? ` · ${file.match.format.toUpperCase()}` : ''}\n${file.match.snippet || ''}`;
      element.insertBefore(match, controls);
    }
    controls.append(button('قراءة النص', () => void action(async () => {
      const output = await local('read', { root: roots.value, path: file.path });
      let preview = element.querySelector('pre');
      if (!preview) {
        preview = document.createElement('pre');
        preview.dir = 'auto';
        preview.className = 'organizer-mail-body';
        element.append(preview);
      }
      preview.textContent = output.text || 'ملف نصي فارغ.';
      status.textContent = output.partial ? 'تم عرض أول جزء من الملف.' : 'تم عرض نص الملف.';
    })));
    controls.append(button('أرفق النص بالشات', () => void action(async () => {
      const chat = getAttachmentChat();
      const output = await local('read', { root: roots.value, path: file.path });
      await attachDocument(file.name, output.text, output.partial, chat);
      visible(sheet, false);
    })));
    function transfer(actionName, label) {
      controls.append(button(label, async () => {
        const destination = (await requestText('الصق المسار الكامل للملف في مكانه الجديد', file.path))?.trim();
        if (!destination || destination === file.path) return;
        void action(async () => {
          const changed = await local('change', { action: actionName, path: file.path, destination });
          if (actionName === 'move') element.remove();
          status.textContent = `تم ${label} إلى ${changed.destination}.`;
        });
      }));
    }
    transfer('move', 'نقل');
    transfer('copy', 'نسخ');
    controls.append(button('إلى المهملات', () => {
      if (!confirm(`تنقل «${file.path}» إلى مهملات نواة AI؟`)) return;
      void action(async () => {
        const change = await local('change', { action: 'trash', path: file.path });
        controls.replaceChildren(button('استرجاع', () => void action(async () => {
          await local('change', { action: 'restore', path: change.destination, destination: file.path });
          element.remove();
          renderLocalFile(file, target);
          status.textContent = 'تم استرجاع الملف.';
        })));
        status.textContent = `تم نقل الملف إلى ${change.destination}.`;
      });
    }));
    target.append(element);
  }

  function renderLocal(result) {
    issueDetails?.remove();
    issueDetails = null;
    for (const key of ['scanned', 'skipped', 'contentScanned', 'contentSkipped', 'contentUnsupported', 'contentErrors']) {
      localTotals[key] = (localTotals[key] || 0) + (Number(result[key]) || 0);
    }
    for (const issue of result.issues || []) {
      const path = String(issue.path || 'ملف غير محدد');
      const reason = String(issue.reason || 'لم توضح الخدمة سبب تعذّر القراءة.');
      const key = path + '\0' + reason;
      if (localIssues.has(key)) continue;
      if (localIssues.size < 100) localIssues.set(key, { path, reason });
      else omittedIssues++;
    }
    localTotals.matches = (localTotals.matches || 0) + (result.files?.length || 0) + (result.groups || []).reduce((sum, group) => sum + group.files.length, 0);
    for (const file of result.files || []) renderLocalFile(file, results);
    for (const group of result.groups || []) {
      const section = document.createElement('section');
      const heading = document.createElement('h4');
      heading.textContent = `${group.count || group.files.length} نسخ متطابقة · ${formatSize(group.size)} لكل نسخة`;
      section.append(heading);
      for (const file of group.files) renderLocalFile(file, section);
      results.append(section);
    }
    if (localIssues.size) {
      issueDetails = document.createElement('details');
      issueDetails.className = 'organizer-search-issues';
      issueDetails.setAttribute('aria-label', 'الملفات التي لم تُقرأ وأسبابها');
      const summary = document.createElement('summary');
      summary.textContent = `الملفات التي لم تُقرأ وأسبابها (${localIssues.size}${omittedIssues ? '+' : ''})`;
      const list = document.createElement('ul');
      for (const issue of localIssues.values()) {
        const line = document.createElement('li');
        line.dir = 'auto';
        line.textContent = `${issue.path}: ${issue.reason}`;
        list.append(line);
      }
      issueDetails.append(summary, list);
      if (omittedIssues) {
        const note = document.createElement('p');
        note.textContent = `وردت ${omittedIssues} ملاحظات إضافية لم تُعرض لتبقى القائمة قابلة للقراءة.`;
        issueDetails.append(note);
      }
      results.append(issueDetails);
    }
    const unread = Boolean(localTotals.skipped || localTotals.contentSkipped || localTotals.contentErrors || localTotals.contentUnsupported || localIssues.size);
    const pending = Boolean(result.nextCursor);
    status.textContent = [
      searchExplanation && `فهم الطلب: ${searchExplanation}`,
      localTotals.matches ? `عُثر على ${localTotals.matches} نتيجة.` : pending
        ? 'ما ظهرت نتائج حتى الآن؛ البحث لم يشمل كل المحتوى.' : unread
          ? 'انتهى فحص النطاق المتاح بدون تطابق، لكن تعذّرت قراءة بعض الملفات؛ لا يمكن نفي وجود الاسم أو العبارة داخلها.' : result.partial
            ? 'توقّف الفحص قبل اكتمال النطاق؛ لا يمكن تأكيد عدم وجود نتائج.' : 'ما لقيت نتائج في النطاق الذي اكتمل فحصه.',
      `تم فحص ${localTotals.scanned} ملف.`,
      'contentScanned' in result || localTotals.contentSkipped ? `تم البحث داخل ${localTotals.contentScanned || 0} ملف.` : '',
      localTotals.skipped ? `تعذّر الوصول إلى ${localTotals.skipped} عنصر.` : '',
      localTotals.contentSkipped ? `لم يكتمل فحص محتوى ${localTotals.contentSkipped} ملف.` : '',
      localTotals.contentUnsupported ? `${localTotals.contentUnsupported} ملف بصيغة لا تتوفر لها قراءة نصية.` : '',
      localTotals.contentErrors ? `تعذّرت قراءة محتوى ${localTotals.contentErrors} ملف.` : '',
      pending ? 'اضغط «متابعة البحث» لفحص بقية النطاق.' : unread
        ? issueDetails ? 'افتح «الملفات التي لم تُقرأ وأسبابها» لمعرفة الملف والسبب.' : 'لم تُرجع الخدمة اسم الملف أو سبب تعذّر قراءته.' : result.partial ? 'النتائج ليست شاملة لكل النطاق.' : '',
      result.more && !result.nextCursor ? 'تم عرض أول النتائج ضمن حد العرض.' : '',
      ...[...localIssues.values()].slice(0, 3).map(issue => `${issue.path}: ${issue.reason}`),
    ].filter(Boolean).join(' ');
  }

  function renderMail(message) {
    const { element, controls } = item(message.subject || 'بدون موضوع', [message.from, message.date && new Date(message.date).toLocaleString('ar'), !message.unread ? '' : 'غير مقروءة', message.attachmentCount ? 'فيها مرفقات' : ''].filter(Boolean).join(' · '));
    const selection = document.createElement('input');
    selection.type = 'checkbox';
    selection.dataset.mailId = message.id;
    selection.setAttribute('aria-label', `تحديد رسالة ${message.subject || 'بدون موضوع'}`);
    element.prepend(selection);
    const body = document.createElement('p');
    body.dir = 'auto';
    body.className = 'organizer-mail-body';
    body.textContent = message.snippet || '';
    element.insertBefore(body, controls);
    controls.append(button('قراءة', () => void action(async () => {
      const full = await api().readMail(provider(), message.id);
      body.textContent = full.body || full.snippet || 'الرسالة بدون نص مقروء.';
      const files = document.createElement('div');
      files.className = 'row';
      for (const file of full.attachments || []) {
        files.append(button(`تنزيل ${file.name}`, () => void action(async () => {
          download(file.name, await api().mailAttachment(provider(), message.id, file));
        })), button(`أرفق ${file.name} بالشات`, () => void action(async () => {
          const chat = getAttachmentChat();
          const blob = await api().mailAttachment(provider(), message.id, file);
          await attachFile(new File([blob], file.name, { type: blob.type }), chat);
          visible(sheet, false);
        })));
      }
      element.querySelector('.organizer-attachments')?.remove();
      files.classList.add('organizer-attachments');
      element.append(files);
    })));
    controls.append(button('أرفق الرسالة بالشات', () => void action(async () => {
      const chat = getAttachmentChat();
      const full = await api().readMail(provider(), message.id);
      const text = [full.from, full.date, full.body || full.snippet].filter(Boolean).join('\n');
      await attachDocument(full.subject || message.subject || 'رسالة بريد', text, false, chat);
      visible(sheet, false);
    })));
    const mark = button(message.unread ? 'تحديد كمقروءة' : 'تحديد كغير مقروءة', () => void action(async () => {
      await api().updateMail(provider(), message.id, message.unread ? 'read' : 'unread');
      message.unread = !message.unread;
      mark.textContent = message.unread ? 'تحديد كمقروءة' : 'تحديد كغير مقروءة';
      status.textContent = 'تم تحديث حالة الرسالة.';
    }));
    controls.append(mark, button('أرشفة', () => void action(async () => {
      await api().updateMail(provider(), message.id, 'archive');
      element.remove();
      status.textContent = 'تمت أرشفة الرسالة.';
    })), button('إلى المهملات', () => {
      if (!confirm(`تنقل رسالة «${message.subject || 'بدون موضوع'}» إلى المهملات؟`)) return;
      void action(async () => {
        await api().trashMail(provider(), message.id);
        element.remove();
        status.textContent = 'تم نقل الرسالة إلى المهملات.';
      });
    }));
    results.append(element);
    visible($('organizerBulkMail'), true);
  }

  function renderDrive(file) {
    const { element, controls } = item(file.name, [file.folder ? 'مجلد' : formatSize(file.size), file.modified && new Date(file.modified).toLocaleString('ar')].filter(Boolean).join(' · '));
    if (file.url && /^https:\/\//i.test(file.url)) {
      const link = document.createElement('a');
      link.href = file.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'فتح في المزوّد';
      controls.append(link);
    }
    if (file.folder) controls.append(button('تصفح المجلد', () => {
      clearResults();
      lastSearch = { action: 'search', parentId: file.id };
      void runSearch(true);
    }));
    else controls.append(button('تنزيل', () => void action(async () => {
      const { name, blob } = await api().driveDownload(provider(), file.id);
      download(name, blob);
    })), button('أرفق بالشات', () => void action(async () => {
      const chat = getAttachmentChat();
      const { name, blob } = await api().driveDownload(provider(), file.id);
      await attachFile(new File([blob], name, { type: blob.type || file.mimeType }), chat);
      visible(sheet, false);
    })));
    controls.append(button('نقل', async () => {
      const name = (await requestText('اكتب اسم المجلد الذي تريد النقل إليه'))?.trim();
      if (!name) return;
      void action(async () => {
        const found = await api().searchDrive(provider(), name, { limit: 30, foldersOnly: true });
        const folders = found.items.filter(candidate => candidate.folder && candidate.id !== file.id);
        if (!folders.length) throw new Error('ما لقيت مجلدًا مطابقًا للاسم.');
        const choice = Number(await requestText(`اختر رقم المجلد\n${folders.map((folder, i) => `${i + 1}. ${folder.name}`).join('\n')}`));
        if (!folders[choice - 1]) return;
        await api().moveDrive(provider(), file.id, folders[choice - 1].id);
        element.remove();
        status.textContent = 'تم نقل العنصر.';
      });
    }), button('إلى المهملات', () => {
      if (!confirm(`تنقل «${file.name}» إلى المهملات؟`)) return;
      void action(async () => {
        await api().trashDrive(provider(), file.id);
        element.remove();
        status.textContent = 'تم نقل العنصر إلى المهملات.';
      });
    }));
    results.append(element);
  }

  async function runSearch(append = false) {
    if (busy) return;
    if (!append) clearResults();
    await action(async () => {
      const kind = mode();
      if (kind === 'files') await local('session');
      const input = task.value.trim();
      const scope = $('organizerSearchScope')?.value || 'both';
      let intent = append ? lastSearch : null;
      if (!append && kind === 'files' && aiSearch?.checked) {
        if (!input) throw new Error('اكتب وصف الملف أو الشيء الذي تريد البحث عنه.');
        if (!localAgentOrigin()) throw new Error('افتح نسخة نواة AI المحلية للبحث داخل ملفات الكمبيوتر.');
        if (!roots.value) throw new Error('أضف مجلدًا أو قرصًا أولًا.');
        if (typeof planFileSearch !== 'function') throw new Error('خدمة فهم البحث غير متاحة. حدّث الصفحة أو أوقف خيار البحث بالذكاء الاصطناعي.');
        status.textContent = 'أفهم وصفك وأجهّز البحث في النطاق المحدد…';
        const plan = await planFileSearch({ text: input, searchIn: scope, signal: AbortSignal.timeout(60_000) });
        if (!plan || !['find', 'largest', 'duplicates', 'browse'].includes(plan.action)) throw new Error('تعذّر تحديد بحث واضح من الوصف. وضّح طلبك وحاول مرة ثانية.');
        // The model chooses search terms only. The selected local root and all
        // file access remain controlled by the UI and the local file service.
        intent = Object.fromEntries(['action', 'query', 'queries', 'searchIn', 'fileQuery', 'fileTypes', 'limit'].filter(key => plan[key] !== undefined).map(key => [key, plan[key]]));
        if (intent.action === 'find' && !intent.query && !intent.queries?.length) throw new Error('تعذّر تحديد كلمة للبحث. وضّح وصف الملف وحاول مرة ثانية.');
        if (intent.action === 'find') intent.searchContent = (intent.searchIn || scope) !== 'name';
        searchExplanation = typeof plan.explanation === 'string' ? plan.explanation.slice(0, 500) : '';
        status.textContent = `${searchExplanation ? `فهم الطلب: ${searchExplanation} ` : ''}جاري البحث الفعلي في النطاق المحدد…`;
      } else if (!append) {
        intent = organizerIntent(input, kind) || (input && (kind === 'files' ? { action: 'find', query: input } : { action: 'search', query: input }));
      }
      if (!intent) throw new Error('اكتب اسمًا للبحث أو اختر إحدى المهام الظاهرة.');
      if (kind === 'files') {
        if (!roots.value) throw new Error('أضف مجلدًا أو قرصًا أولًا.');
        if (roots.value === '*' && intent.action === 'browse') throw new Error('اختر مجلدًا أو قرصًا واحدًا للتصفح.');
        const search = intent.action === 'find' && !intent.searchIn ? { ...intent, searchIn: scope, searchContent: scope !== 'name' } : intent;
        const result = await local('scan', { ...search, root: roots.value, directory: intent.action === 'browse' && localDirectory || undefined,
          ...(append && nextPage ? { cursor: nextPage } : {}) });
        if (intent.action === 'browse' && localDirectory) {
          results.append(button('العودة إلى جذر المجلد', () => {
            localDirectory = '';
            void runSearch();
          }));
        }
        renderLocal(result);
        lastSearch = search;
        nextPage = result.nextCursor || null;
        more.textContent = 'متابعة البحث';
        visible(more, Boolean(nextPage));
        return;
      }
      if (!activeToken()) throw new Error('اربط الحساب أولًا.');
      const options = { limit: 25, cursor: append ? nextPage : undefined, attachmentsOnly: intent.attachmentsOnly,
        unreadOnly: intent.unreadOnly, from: intent.from, review: intent.review, parentId: intent.parentId };
      const method = kind === 'mail' ? 'searchMail' : 'searchDrive';
      const result = await api()[method](provider(), intent.query || '', options);
      for (const entry of result.items) (kind === 'mail' ? renderMail : renderDrive)(entry);
      lastSearch = intent;
      nextPage = result.cursor;
      more.textContent = 'نتائج أكثر';
      visible(more, Boolean(nextPage));
      const count = results.childElementCount;
      if (intent.review) {
        status.textContent = `عدد الرسائل المرشحة للمراجعة: ${count}. المعايير: رسائل مقروءة عمرها أكثر من 90 يومًا، بدون مرفقات أو نجمة أو علامة متابعة.`;
      } else status.textContent = count ? `عدد النتائج المعروضة: ${count}.` : 'ما لقيت نتائج.';
    });
  }

  function download(name, blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name || 'attachment';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  $('openOrganizer').onclick = () => {
    visible(sheet, true);
    if (!busy) showSource();
    source.focus();
  };
  source.onchange = showSource;
  accountSelect.onchange = () => {
    if (busy || !accountList().has(accountSelect.value)) return;
    selection[source.value] = accountSelect.value;
    showSource();
  };
  roots.onchange = () => {
    localDirectory = '';
    clearResults();
    updateLocalControls();
    toggleForm(createForm, $('organizerCreate'), false);
    fileStatus.textContent = '';
    status.textContent = '';
  };
  $('organizerSearch').onsubmit = event => { event.preventDefault(); void runSearch(); };
  if (aiSearch) aiSearch.onchange = () => {
    if (settings.set('organizerAiSearch', aiSearch.checked) === false) {
      aiSearch.checked = settings.get('organizerAiSearch', false) === true;
      status.textContent = 'تعذّر حفظ اختيار البحث بالذكاء الاصطناعي.';
    }
  };
  more.onclick = () => { if (nextPage) void runSearch(true); };
  for (const [id, operation] of [['organizerArchiveSelected', 'archive'], ['organizerTrashSelected', 'trash']]) {
    $(id).onclick = () => {
      if (busy || mode() !== 'mail') return;
      const selected = [...results.querySelectorAll('input[data-mail-id]:checked')];
      if (!selected.length) {
        status.textContent = 'حدّد الرسائل من نتائج البحث أولًا.';
        return;
      }
      const description = operation === 'archive' ? 'أرشفة' : 'نقل للمهملات';
      if (!confirm(`تنفّذ «${description}» لعدد ${selected.length} من الرسائل المحددة؟`)) return;
      void action(async () => {
        let completed = 0;
        try {
          for (const field of selected) {
            await api().updateMail(provider(), field.dataset.mailId, operation);
            field.closest('article').remove();
            completed++;
          }
          status.textContent = `تم تنفيذ العملية على ${completed} رسالة.`;
        } catch (error) {
          status.textContent = `تم تنفيذ العملية على ${completed} من ${selected.length} رسالة. ${error.message}`;
        } finally {
          visible($('organizerBulkMail'), Boolean(results.childElementCount));
        }
      });
    };
  }
  function toggleForm(form, control, expanded) {
    visible(form, expanded);
    control.setAttribute('aria-expanded', String(expanded));
  }
  function linkLocalRoot(path) {
    return action(async () => {
      const { roots: entries } = await local('roots', { path });
      const selection = entries.find(entry => entry.path.toLowerCase() === path.toLowerCase())?.path || entries.at(-1)?.path;
      await loadRoots(selection);
      clearResults();
      linkForm.reset();
      toggleForm(linkForm, $('organizerLink'), false);
      fileStatus.textContent = `تمت إضافة «${roots.value}».`;
    }, fileStatus);
  }
  $('organizerLink').onclick = async () => {
    if (busy || !localAgentOrigin()) return;
    if (window.sowalifDesktop?.pickDirectory) {
      try {
        const path = await window.sowalifDesktop.pickDirectory();
        if (path && mode() === 'files') await linkLocalRoot(path);
      } catch { fileStatus.textContent = 'تعذّر فتح نافذة اختيار المجلد.'; }
      return;
    }
    const expanded = linkForm.classList.contains('hidden');
    toggleForm(linkForm, $('organizerLink'), expanded);
    toggleForm(createForm, $('organizerCreate'), false);
    if (expanded) $('organizerRootPath').focus();
  };
  linkForm.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const path = $('organizerRootPath').value.trim().replace(/^"(.*)"$/, '$1');
    if (!path) { fileStatus.textContent = 'أدخل مسار المجلد أو القرص.'; return; }
    void linkLocalRoot(path);
  };
  $('organizerUnlink').onclick = () => {
    const path = roots.value;
    if (busy || !path || path === '*' || !confirm(`تلغي وصول نواة AI إلى «${path}»؟`)) return;
    void action(async () => {
      await local('roots', { path, remove: true });
      clearResults();
      toggleForm(createForm, $('organizerCreate'), false);
      await loadRoots();
      fileStatus.textContent = `تمت إزالة الوصول إلى «${path}».`;
    }, fileStatus);
  };
  $('organizerCreate').onclick = () => {
    if (busy || !roots.value || roots.value === '*') return;
    const expanded = createForm.classList.contains('hidden');
    toggleForm(createForm, $('organizerCreate'), expanded);
    toggleForm(linkForm, $('organizerLink'), false);
    if (expanded) $('organizerNewName').focus();
  };
  $('organizerNewType').onchange = () => visible($('organizerNewText'), $('organizerNewType').value === 'create');
  createForm.onsubmit = event => {
    event.preventDefault();
    if (busy || !roots.value || roots.value === '*') return;
    const root = roots.value;
    const name = $('organizerNewName').value.trim();
    if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
      fileStatus.textContent = 'اكتب اسم ملف أو مجلد صالح داخل المسار المحدد.';
      return;
    }
    const directory = localDirectory || root;
    const separator = directory.includes('\\') ? '\\' : '/';
    const path = directory.endsWith(separator) ? directory + name : directory + separator + name;
    const kind = $('organizerNewType').value;
    void action(async () => {
      const changed = await local('change', { root, path, action: kind, content: $('organizerNewContent').value });
      fileStatus.textContent = `تم إنشاء ${changed.path}.`;
      createForm.reset();
      visible($('organizerNewText'), false);
      toggleForm(createForm, $('organizerCreate'), false);
    }, fileStatus);
  };
  $('organizerConnect').onclick = () => {
    if (busy) return;
    const id = client.value.trim();
    if (!id) {
      $('organizerConnectConfig').open = true;
      client.focus();
      status.textContent = 'أدخل معرّف تطبيق OAuth من إعداد الاتصال.';
      return;
    }
    const which = provider();
    void action(async () => {
      const connect = which === 'google' ? connectGoogle : connectMicrosoft;
      const token = await connect(id, CONNECTED_SCOPES[which]);
      const accountApi = connectedAccounts({ [which + 'Token']: token });
      const account = await accountApi[which + 'Profile']();
      accounts[which].set(account.id, { ...account, token });
      selection[source.value] = account.id;
      for (const key of accountSources[which]) selection[key] ||= account.id;
      settings.set(`organizerClient.${which}`, id);
      showSource();
      $('organizerConnectConfig').open = false;
      showConnection();
      status.textContent = 'تم ربط الحساب لهذه الجلسة.';
    });
  };
  $('organizerDisconnect').onclick = () => {
    if (busy) return;
    const list = accountList();
    const removed = selection[source.value];
    list.delete(removed);
    for (const key of accountSources[provider()]) {
      if (selection[key] === removed) selection[key] = list.keys().next().value || '';
    }
    showSource();
  };
  $('organizerCompose').onclick = () => {
    if (busy) return;
    visible($('organizerMessage'), $('organizerMessage').classList.contains('hidden'));
    $('organizerTo').focus();
  };
  $('organizerMessage').onsubmit = event => {
    event.preventDefault();
    if (busy || !activeToken()) return;
    const to = $('organizerTo').value.trim();
    const subject = $('organizerSubject').value.trim();
    const body = $('organizerBody').value.trim();
    if (!to || !subject || !body || !confirm(`ترسل «${subject}» إلى ${to}؟`)) return;
    const form = event.target;
    void action(async () => {
      await api().sendMail(provider(), { to, subject, body });
      form.reset();
      visible(form, false);
      status.textContent = 'تم إرسال الرسالة.';
    });
  };
}
