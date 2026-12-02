// Folder comparisons keep the reference read-only and require an explicit
// feature selection before the coding engine can change the target folder.
export function initProjectComparison({ getChat, isLocal, canStart = () => true, api, run,
  onTargetLinked = async () => {}, getTargetDirectory = () => '', getProjectId = chat => chat.id,
  onError = () => {}, bindOpen = true, document: doc = document } = {}) {
  const $ = id => doc.querySelector(`#${id}`);
  const sheet = $('comparisonSheet');
  if (!sheet) return { open() {}, refresh: async () => {}, isBusy: () => false };
  const source = $('comparisonSource');
  const target = $('comparisonTarget');
  const compare = $('comparisonAnalyze');
  const apply = $('comparisonApply');
  const rollback = $('comparisonRollback');
  const status = $('comparisonStatus');
  const records = new Map();
  let busy = false;
  let currentChatId = '';
  let generation = 0;
  const statusLabels = { 'source-only': 'في النسخة الأولى فقط', 'target-only': 'في النسخة الثانية فقط', modified: 'مختلف', unchanged: 'متطابق' };
  const reasonLabels = { 'git-metadata': 'بيانات Git الداخلية', 'private-config': 'إعدادات خاصة', environment: 'إعدادات البيئة', 'reserved-name': 'اسم محجوز', 'invalid-path': 'مسار غير صالح', 'generated-directory': 'ملفات مولّدة أو مكتبات', 'symbolic-link': 'رابط رمزي', 'unsupported-entry': 'عنصر غير منتظم في المجلد', generated: 'ملفات مولّدة أو مكتبات', dependency: 'مكتبات المشروع', symlink: 'رابط رمزي' };
  const make = (tag, text = '', className = '') => { const node = doc.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const sameChat = chat => getChat()?.id === chat.id;
  const record = () => records.get(currentChatId);
  const notice = text => { status.textContent = text; };
  const size = bytes => bytes == null ? 'غير موجود' : bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

  function controls() {
    const local = isLocal();
    source.disabled = target.disabled = busy || !local;
    compare.disabled = busy || !local;
    const entry = record();
    apply.disabled = busy || !local || entry?.data?.state !== 'analyzed' || !entry?.selected.size;
    if (rollback) { rollback.classList.toggle('hidden', !entry?.data?.backupAvailable); rollback.disabled = busy || !local; }
    for (const checkbox of $('comparisonFeatures').querySelectorAll('input')) checkbox.disabled = busy || entry?.data?.state !== 'analyzed';
    $('comparisonSelection').textContent = entry?.data?.features?.length ? `المحدد: ${entry.selected.size} من ${entry.data.features.length}` : '';
  }

  function render(data) {
    const entry = record();
    $('comparisonReport').classList.toggle('hidden', !data);
    $('comparisonFeatures').replaceChildren();
    $('comparisonFileList').replaceChildren();
    $('comparisonExcludedList').replaceChildren();
    $('comparisonChangedFiles')?.replaceChildren();
    $('comparisonChanged')?.classList.toggle('hidden', !data?.changedFiles?.length);
    if (!data) { controls(); return; }
    if (!Array.isArray(data.files) || !Array.isArray(data.features)) throw new Error('تقرير المقارنة غير مكتمل. أعد المقارنة.');
    const counts = data.counts || {};
    $('comparisonCounts').textContent = `في الأولى فقط: ${counts.sourceOnly || 0} · مختلف: ${counts.modified || 0} · في الثانية فقط: ${counts.targetOnly || 0} · متطابق: ${counts.unchanged || 0}`;
    $('comparisonSummary').textContent = data.summary || '';
    $('comparisonFilesSummary').textContent = `فروق الملفات (${data.files.length})`;
    for (const file of data.files) {
      const row = make('li');
      const path = make('bdi', file.path); path.dir = 'ltr';
      row.append(path, make('span', ` — ${statusLabels[file.status] || file.status} · الأولى: ${size(file.sourceSize ?? file.source?.size)} · الثانية: ${size(file.targetSize ?? file.target?.size)}`, 'muted'));
      $('comparisonFileList').append(row);
    }
    const excluded = data.excluded || [];
    $('comparisonExcluded').classList.toggle('hidden', !excluded.length);
    $('comparisonExcludedSummary').textContent = `مسارات خارج المقارنة (${excluded.length})`;
    for (const item of excluded) {
      const row = make('li');
      const path = make('bdi', item.path); path.dir = 'ltr';
      row.append(make('span', `${item.side === 'source' ? 'الأولى' : 'الثانية'} · ${item.kind === 'directory' ? 'مجلد' : 'ملف'}: `), path,
        make('span', ` — ${reasonLabels[item.reason] || item.reason}`));
      $('comparisonExcludedList').append(row);
    }
    $('comparisonFeatureHint').textContent = data.features.length
      ? 'اختر الميزات التي تريد نقلها. يدمج المحرك اختياراتك مع مراعاة تخصيص النسخة الثانية؛ راجع فروق النتيجة والاختبارات.'
      : data.state === 'analyzed' ? 'لم تُقترح ميزات للنقل في هذه المقارنة.' : 'يقرأ محرك البرمجة النسختين لتجهيز قائمة الميزات.';
    for (const feature of data.features) {
      if (typeof feature.id !== 'string' || typeof feature.title !== 'string') throw new Error('قائمة الميزات غير صالحة. أعد المقارنة.');
      const label = make('label', '', 'comparison-feature');
      const input = make('input'); input.type = 'checkbox'; input.value = feature.id; input.checked = entry.selected.has(feature.id);
      input.addEventListener('change', () => {
        if (busy || record() !== entry || entry.data.state !== 'analyzed') return;
        if (input.checked) entry.selected.add(feature.id); else entry.selected.delete(feature.id);
        controls();
      });
      const body = make('span', '', 'comparison-feature-body');
      body.append(make('strong', feature.title), make('span', feature.description || ''));
      if (feature.paths?.length) { const paths = make('small', feature.paths.join(' · '), 'muted'); paths.dir = 'ltr'; body.append(paths); }
      if (feature.checks?.length) body.append(make('small', `الفحص المقترح: ${feature.checks.join('، ')}`, 'muted'));
      label.append(input, body); $('comparisonFeatures').append(label);
    }
    const changes = data.changedFiles || [];
    if ($('comparisonChangedSummary')) $('comparisonChangedSummary').textContent = `الملفات التي تغيّرت بعد التنفيذ (${changes.length})`;
    for (const file of changes) {
      const row = make('li');
      const path = make('bdi', file.path); path.dir = 'ltr';
      row.append(path, make('span', ` — ${{ added: 'إضافة', modified: 'تعديل', deleted: 'حذف' }[file.status] || file.status}`));
      $('comparisonChangedFiles')?.append(row);
    }
    controls();
  }

  function fail(error, chat, entry) {
    if (entry) {
      entry.selected.clear();
      // A failed/stale request must never leave an actionable old plan.
      entry.data = { ...entry.data, files: Array.isArray(entry.data?.files) ? entry.data.files : [], state: 'failed', features: [], error: error.message };
    }
    if (sameChat(chat) && currentChatId === chat.id) { render(entry?.data); notice(error.message || 'تعذّرت المقارنة.'); }
    onError(error);
  }

  async function load(chat, id) {
    const data = await api(`comparisons/${encodeURIComponent(id)}?projectId=${encodeURIComponent(getProjectId(chat))}`);
    if (!data || data.id !== id) throw new Error('تعذّر التحقق من تقرير المقارنة.');
    const entry = records.get(chat.id);
    if (!entry || entry.id !== id) throw new Error('تغيّرت المقارنة. أعد اختيار المجلدين.');
    entry.data = data;
    entry.selected = new Set([...entry.selected].filter(value => data.features?.some(feature => feature.id === value)));
    if (sameChat(chat) && currentChatId === chat.id) render(data);
    return data;
  }

  async function perform(mode) {
    const chat = getChat();
    if (!chat || busy) return;
    if (!isLocal()) return notice('افتح نسخة نواة AI المحلية على الكمبيوتر لمقارنة المجلدين.');
    if (!canStart()) return notice('انتظر انتهاء العملية الحالية قبل بدء المقارنة.');
    const token = ++generation;
    let entry = record();
    if (mode === 'analyze' && (!source.value.trim() || !target.value.trim())) return notice('حدد مسار المجلد الأول والمجلد الثاني.');
    if (mode === 'apply' && (entry?.data?.state !== 'analyzed' || !entry.selected.size)) return notice('اختر الميزات المطلوبة من تقرير المقارنة أولاً.');
    busy = true; controls();
    try {
      if (mode === 'analyze') {
        notice('أفحص الملفات في النسختين…');
        const data = await api('comparisons', { projectId: getProjectId(chat), sourceDirectory: source.value.trim(), targetDirectory: target.value.trim() });
        if (!data || typeof data.id !== 'string') throw new Error('تعذّر إنشاء المقارنة. حدّث خدمة نواة AI المحلية ثم حاول مرة ثانية.');
        entry = { id: data.id, data, selected: new Set(), source: data.sourceDirectory || source.value.trim(), target: data.targetDirectory || target.value.trim() };
        records.set(chat.id, entry);
        await onTargetLinked(entry.target, chat);
        if (!sameChat(chat) || token !== generation) throw new Error('تغيّر المشروع قبل بدء التحليل. افتح المقارنة من المشروع المطلوب.');
        source.value = entry.source; target.value = entry.target;
        render(data); notice('المحرك يقرأ النسختين للقراءة فقط ويجهّز قائمة الميزات…');
      } else notice('أدمج الميزات المختارة في النسخة الثانية وأفحص النتيجة…');
      const result = await run({ id: entry.id, mode, ...(mode === 'apply' ? { selectedIds: [...entry.selected] } : {}) }, chat);
      if (result === false || result?.error || result?.stopped || result?.agentCompleted === false) throw new Error(result?.error || (result?.stopped ? 'توقّف التنفيذ. أعد المقارنة قبل المتابعة.' : 'لم يكتمل تنفيذ المقارنة.'));
      if (token !== generation) return;
      const data = await load(chat, entry.id);
      if (data.error || ['failed', 'stale'].includes(data.state)) throw new Error(data.error || 'تغيّرت ملفات النسختين. أعد المقارنة قبل التنفيذ.');
      if (mode === 'analyze' && data.state !== 'analyzed') throw new Error('لم يكتمل تقرير الميزات. أعد المقارنة.');
      if (mode === 'apply' && data.state !== 'applied') throw new Error('لم يتأكد اكتمال نقل الميزات. راجع سجل المحرك ثم أعد المقارنة.');
      if (mode === 'apply') entry.selected.clear();
      if (sameChat(chat) && currentChatId === chat.id) {
        render(data);
        notice(mode === 'analyze' ? 'اكتملت المقارنة. اختر الميزات المطلوبة؛ لن يبدأ التعديل قبل اختيارك.' : 'اكتمل تنفيذ الاختيارات على النسخة الثانية. راجع الملفات ونتائج الفحص في سجل المحرك.');
      }
    } catch (error) {
      if (mode === 'apply' && entry) {
        try { await load(chat, entry.id); } catch { /* Keep the original execution error. */ }
      }
      fail(error, chat, entry);
    }
    finally { busy = false; controls(); }
  }

  async function restore() {
    const chat = getChat(), entry = record();
    if (!chat || busy || !entry?.data?.backupAvailable || !isLocal() || !canStart()) return;
    busy = true; controls(); notice('أتحقق من التعديلات وأسترجع النسخة الثانية قبل النقل…');
    try {
      const restored = await api(`comparisons/${encodeURIComponent(entry.id)}/rollback`, { projectId: getProjectId(chat) });
      if (restored?.error) throw new Error(restored.error);
      entry.selected.clear();
      await load(chat, entry.id);
      if (sameChat(chat)) notice('تم استرجاع ملفات النسخة الثانية قبل النقل. ابدأ مقارنة جديدة لاختيار تعديلات أخرى.');
    } catch (error) { if (sameChat(chat)) notice(error.message || 'تعذّر الاسترجاع.'); onError(error); }
    finally { busy = false; controls(); }
  }

  function open() {
    const chat = getChat();
    if (!chat) return;
    currentChatId = chat.id;
    const entry = record();
    source.value = entry?.source || '';
    target.value = entry?.target || getTargetDirectory(chat) || '';
    sheet.classList.remove('hidden');
    render(entry?.data);
    notice(!isLocal() ? 'افتح نسخة نواة AI المحلية على الكمبيوتر لمقارنة المجلدين.'
      : busy ? 'المقارنة أو تنفيذ الاختيارات جارٍ في سجل المحرك.' : entry?.data?.error || 'الأولى مرجع للقراءة فقط. التعديل يكون على النسخة الثانية بعد اختيار الميزات.');
    controls();
  }

  async function refresh() {
    const chat = getChat(); const entry = chat && records.get(chat.id);
    if (!entry || busy) return;
    try { await load(chat, entry.id); } catch (error) { fail(error, chat, entry); }
  }
  const invalidate = () => {
    if (busy) return;
    generation++;
    records.delete(currentChatId);
    render();
    notice('تغيّر اختيار المجلدين. ابدأ مقارنة جديدة.');
  };
  source.addEventListener('input', invalidate); target.addEventListener('input', invalidate);
  compare.addEventListener('click', () => perform('analyze'));
  apply.addEventListener('click', () => perform('apply'));
  rollback?.addEventListener('click', restore);
  if (bindOpen) $('openComparison')?.addEventListener('click', open);
  return { open, refresh, isBusy: () => busy };
}
