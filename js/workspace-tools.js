// Optional isolated workspaces: the original remains the default destination.
export function initWorkspaceTools({ getChat, isLocal, canStart = () => true, api, onChanged = async () => {},
  getProjectId = chat => chat.id, document: doc = document } = {}) {
  const $ = id => doc.querySelector(`#${id}`);
  const create = $('workspaceCreate'), review = $('workspaceReview'), apply = $('workspaceApply'), discard = $('workspaceDiscard');
  if (!create || !review || !apply || !discard) return { refresh: async () => {}, isBusy: () => false };
  const status = $('workspaceStatus'), list = $('workspaceChanges'), hint = $('workspaceModeHint');
  const records = new Map(); let busy = false;
  const make = (tag, text = '') => { const node = doc.createElement(tag); node.textContent = text; return node; };
  const current = () => records.get(getChat()?.id);
  const selected = record => [...(record?.selected || [])];
  const notice = value => { status.textContent = value; };
  const stateLabel = { added: 'إضافة', modified: 'تعديل', deleted: 'حذف' };
  function controls() {
    const record = current(), isolated = record?.data?.mode === 'isolated';
    create.disabled = busy || !isLocal() || isolated;
    review.disabled = discard.disabled = busy || !isLocal() || !isolated;
    apply.disabled = busy || !isLocal() || !record?.data?.reviewId || !record.selected.size;
    for (const node of list.querySelectorAll('input')) node.disabled = busy || node.dataset.conflict === 'true';
  }
  function render() {
    const record = current(), data = record?.data;
    hint.textContent = data?.mode === 'isolated'
      ? `العمل على نسخة معزولة من «${data.isolation.sourceDirectory}». الأصل يبقى كما هو حتى تعتمد الملفات المختارة.`
      : 'الوضع الحالي: المجلد الأصلي. يمكنك إنشاء نسخة معزولة لتجربة تغييرات ومراجعتها قبل اعتمادها.';
    list.replaceChildren();
    for (const file of data?.changes || []) {
      const item = make('li'), label = make('label'), input = make('input'); input.type = 'checkbox'; input.value = file.path;
      input.checked = record.selected.has(file.path); input.dataset.conflict = String(Boolean(file.conflict));
      input.addEventListener('change', () => {
        if (busy || file.conflict || current() !== record) return;
        if (input.checked) record.selected.add(file.path); else record.selected.delete(file.path);
        controls();
      });
      const path = make('bdi', file.path); path.dir = 'ltr';
      label.append(input, path, make('span', ` — ${stateLabel[file.status] || file.status}${file.conflict ? ' · تغيّر الملف الأصلي؛ يحتاج دمجًا قبل الاعتماد' : ''}`));
      item.append(label);
      for (const [name, preview] of [['الأصل الحالي', file.beforePreview], ['نسخة التجربة', file.afterPreview]]) {
        if (!preview?.available) continue;
        const details = make('details'), heading = make('summary', name + (preview.truncated ? ' · مقتطف جزئي' : '')), content = make('pre', preview.text);
        content.dir = 'ltr'; details.append(heading, content); item.append(details);
      }
      if (file.beforePreview?.reason === 'private-configuration' || file.afterPreview?.reason === 'private-configuration') item.append(make('small', 'ملف إعداد محلي؛ لا يُعرض محتواه في التقرير.'));
      list.append(item);
    }
    controls();
  }
  async function perform(action) {
    const chat = getChat(); if (!chat || busy) return;
    if (!isLocal()) return notice('افتح نسخة نواة AI المحلية لإدارة نسخة التجربة.');
    if (!canStart()) return notice('انتظر انتهاء مهمة المشروع قبل تغيير نسخة العمل.');
    const previous = records.get(chat.id), paths = selected(previous);
    if (action === 'apply' && (!previous?.data?.reviewId || !paths.length)) return notice('راجع التعديلات واختر الملفات المطلوب اعتمادها أولًا.');
    busy = true; controls();
    notice({ create: 'أنشئ نسخة تجربة مستقلة عن المجلد الأصلي…', review: 'أراجع الملفات التي تغيّرت في نسخة التجربة…',
      apply: 'أتحقق من الملفات وأعتمد الاختيارات في المجلد الأصلي…', discard: 'ألغي نسخة التجربة وأعود للمجلد الأصلي…', get: 'أقرأ وضع المشروع…' }[action]);
    try {
      const data = await api('workspaces', { projectId: getProjectId(chat), action,
        ...(action === 'apply' ? { reviewId: previous.data.reviewId, paths } : {}),
        ...(action === 'discard' ? { confirmDiscard: true } : {}) });
      if (!data || !['original', 'isolated'].includes(data.mode)) throw new Error('تعذّر تأكيد نسخة العمل الحالية. أعد قراءة وضع المشروع.');
      records.set(chat.id, { data, selected: new Set() });
      if (getChat()?.id === chat.id) render();
      if (action !== 'get' && action !== 'review') await onChanged(data, chat);
      if (getChat()?.id === chat.id) {
        render();
        notice(action === 'create' ? 'تم إنشاء نسخة التجربة. اطلب التعديلات ثم راجعها هنا قبل اعتمادها في الأصل.'
          : action === 'review' ? data.changes.length ? `تغيّر ${data.changes.length} ملف. اختر ما تريد اعتماده.` : 'لا توجد تعديلات جديدة في نسخة التجربة.'
            : action === 'apply' ? `تم اعتماد ${data.appliedPaths?.length || 0} ملف في المجلد الأصلي. نسخة التجربة باقية للمراجعة.`
              : action === 'discard' ? 'تم إلغاء نسخة التجربة. العمل الآن على المجلد الأصلي.' : data.mode === 'isolated' ? 'نسخة التجربة جاهزة للعمل.' : 'العمل على المجلد الأصلي.');
      }
    } catch (error) {
      if (action === 'apply' && previous) { previous.selected.clear(); delete previous.data.reviewId; if (getChat()?.id === chat.id) render(); }
      if (getChat()?.id === chat.id) notice(error.message || 'تعذّر تغيير نسخة العمل.');
    } finally { busy = false; controls(); }
  }
  for (const [button, action] of [[create, 'create'], [review, 'review'], [apply, 'apply'], [discard, 'discard']]) button.addEventListener('click', () => perform(action));
  render();
  return { refresh: () => perform('get'), isBusy: () => busy };
}
