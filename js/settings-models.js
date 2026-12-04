const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.3L12 17.5l-5.7 3 1.1-6.3-4.6-4.5 6.4-.9Z"/></svg>';
const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
export function initSettingsModels({ document: doc = document, settings, getCatalog, getDefault, setDefault, onChanged = () => {}, isBusy = () => false }) {
  const $ = id => doc.querySelector(`#${id}`);
  let kind = 'chat', filter = 'favorites';
  const storageKey = (type, mediaKind = kind) => `${type}${mediaKind === 'chat' ? 'Chat' : mediaKind === 'video' ? 'Video' : 'Image'}Models`;
  const make = (tag, text, className) => { const node = doc.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const values = type => new Set(settings.get(storageKey(type), []) || []);
  function toggle(type, id) {
    if (isBusy()) return;
    const current = values(type); current.has(id) ? current.delete(id) : current.add(id);
    if (!settings.set(storageKey(type), [...current])) return;
    render(); onChanged();
  }
  function render() {
    const list = $('settingsModelList'); if (!list) return;
    const query = ($('settingsModelSearch').value || '').trim().toLowerCase(), favorites = values('favorite'), hidden = values('hidden');
    const current = getDefault(kind), catalogue = getCatalog(kind);
    const matching = catalogue.filter(model => `${model.name} ${model.maker || ''} ${model.id}`.toLowerCase().includes(query));
    const hasFavorites = catalogue.some(model => favorites.has(model.id));
    const models = matching.filter(model => filter === 'hidden' ? hidden.has(model.id) : !hidden.has(model.id) && (filter === 'all' || query || (hasFavorites ? favorites.has(model.id) : model.id === current)));
    list.replaceChildren();
    if (!models.length) list.append(make('p', query ? 'ما لقيت نموذج بهذا الاسم.' : filter === 'hidden' ? 'لا توجد نماذج مخفية.' : 'أضف نماذج للمفضلة من «كل النماذج».', 'muted'));
    for (const model of models) {
      const row = make('div', '', 'settings-model-row');
      const info = make('div', '', 'settings-model-info'); info.append(make('strong', model.name), make('small', model.maker || ''));
      row.append(info);
      if (current === model.id) row.append(make('span', 'الافتراضي', 'settings-model-default'));
      else {
        const use = make('button', 'جعله الافتراضي', 'btn ghost settings-use-default'); use.type = 'button'; use.disabled = isBusy();
        use.addEventListener('click', async () => { if (isBusy()) return; await setDefault(kind, model); render(); onChanged(); }); row.append(use);
      }
      for (const [type, svg, active, label] of [
        ['favorite', STAR, favorites.has(model.id), favorites.has(model.id) ? 'إزالة من المفضلة' : 'إضافة للمفضلة'],
        ['hidden', EYE, hidden.has(model.id), hidden.has(model.id) ? 'إظهار النموذج' : 'إخفاء النموذج'],
      ]) {
        const button = make('button', '', `icon-btn settings-model-action${type === 'favorite' && active ? ' active' : ''}${type === 'hidden' && active ? ' is-hidden-model' : ''}`);
        button.type = 'button'; button.innerHTML = svg; button.disabled = isBusy();
        button.setAttribute('aria-label', `${label}: ${model.name}`); button.setAttribute('aria-pressed', String(active));
        button.addEventListener('click', () => toggle(type, model.id)); row.append(button);
      }
      list.append(row);
    }
    for (const button of doc.querySelectorAll('[data-settings-model-filter]')) button.setAttribute('aria-pressed', String(button.dataset.settingsModelFilter === filter));
    $('settingsFavoritesOnly').checked = settings.get('favoriteModelsOnly', true) !== false;
    const thinking = $('settingsDefaultThinking'); if (thinking) thinking.value = settings.get('defaultReasoning', 'max');
  }
  $('settingsModelSearch')?.addEventListener('input', render);
  for (const button of doc.querySelectorAll('[data-settings-model-filter]')) button.addEventListener('click', () => { filter = button.dataset.settingsModelFilter; render(); });
  $('settingsFavoritesOnly')?.addEventListener('change', event => { settings.set('favoriteModelsOnly', event.target.checked); onChanged(); });
  $('settingsDefaultThinking')?.addEventListener('change', event => { if (['normal', 'deep', 'max'].includes(event.target.value)) { settings.set('defaultReasoning', event.target.value); onChanged(); } });
  return { render, setTab(value) { if (!['chat', 'image', 'video'].includes(value)) return; kind = value; $('settingsModelSearch').value = ''; render(); }, getKind: () => kind };
}
