const normalized = value => String(value || '').normalize('NFKD').replace(/[\u064b-\u065f\u0670]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').toLocaleLowerCase().trim();

export function initSettingsNavigation({ document: doc = document, onPage = () => {}, onModelTab = () => {} } = {}) {
  const sheet = doc.querySelector('#settingsSheet');
  const pages = [...(sheet?.querySelectorAll('[data-settings]') || [])];
  const links = [...(sheet?.querySelectorAll('[data-settings-page]') || [])];
  const tabs = [...(sheet?.querySelectorAll('[data-settings-model-tab]') || [])];
  const panels = [...(sheet?.querySelectorAll('[data-settings-model-panel]') || [])];
  const search = doc.querySelector('#settingsSearch');
  const empty = doc.querySelector('#settingsSearchEmpty');
  const toggle = doc.querySelector('#settingsMenuToggle');
  const content = sheet?.querySelector('.settings-content');
  let current = 'keys', modelTab = 'chat';
  const available = new Set(pages.map(page => page.dataset.settings));
  const show = (node, visible) => { if (!node) return; node.hidden = !visible; node.classList.toggle('hidden', !visible); };

  function closeMenu() {
    sheet?.classList.remove('settings-mobile-nav-open');
    toggle?.setAttribute('aria-expanded', 'false');
  }
  function render() {
    for (const page of pages) {
      const selected = page.dataset.settings === current;
      if (!page.id) page.id = `settingsPage-${page.dataset.settings}`;
      if (page.tagName === 'DETAILS') page.open = selected;
      show(page, selected);
    }
    for (const link of links) link.setAttribute('aria-current', link.dataset.settingsPage === current ? 'page' : 'false');
    for (const tab of tabs) {
      const selected = tab.dataset.settingsModelTab === modelTab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    for (const panel of panels) show(panel, panel.dataset.settingsModelPanel === modelTab);
    for (const id of ['settingsMediaProviderRow', 'settingsMediaAdvancedRow']) show(doc.querySelector(`#${id}`), modelTab !== 'chat');
  }
  function setModelTab(value, { focus = false } = {}) {
    if (!tabs.some(tab => tab.dataset.settingsModelTab === value)) return;
    modelTab = value;
    render();
    if (focus) tabs.find(tab => tab.dataset.settingsModelTab === value)?.focus();
    onModelTab(modelTab);
  }
  function open(value, { preserveSearch = false } = {}) {
    const alias = value === 'media';
    const page = alias ? 'models' : available.has(value) ? value : current;
    if (!available.has(page)) return;
    current = page;
    if (alias) modelTab = 'image';
    if (!preserveSearch && search) { search.value = ''; for (const link of links) show(link, true); show(empty, false); }
    closeMenu();
    render();
    if (content) content.scrollTop = 0;
    onPage(current);
    if (current === 'models') onModelTab(modelTab);
  }
  function refreshSearch() {
    const query = normalized(search?.value);
    const matches = pages.filter(page => !query || normalized(page.textContent).includes(query));
    const matchingNames = new Set(matches.map(page => page.dataset.settings));
    for (const link of links) show(link, matchingNames.has(link.dataset.settingsPage));
    show(empty, Boolean(query && !matches.length));
    if (matches.length && !matchingNames.has(current)) open(matches[0].dataset.settings, { preserveSearch: true });
    if (current === 'models' && query) {
      const matchingPanel = panels.find(panel => normalized(panel.textContent).includes(query));
      if (matchingPanel) setModelTab(matchingPanel.dataset.settingsModelPanel);
    }
    if (query) { sheet?.classList.add('settings-mobile-nav-open'); toggle?.setAttribute('aria-expanded', 'true'); }
  }
  for (const link of links) link.addEventListener('click', () => open(link.dataset.settingsPage));
  for (const tab of tabs) {
    tab.addEventListener('click', () => setModelTab(tab.dataset.settingsModelTab));
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab);
      const next = event.key === 'ArrowLeft' ? (index + 1) % tabs.length : event.key === 'ArrowRight' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
      if (next === null) return;
      event.preventDefault(); setModelTab(tabs[next].dataset.settingsModelTab, { focus: true });
    });
  }
  toggle?.addEventListener('click', () => {
    const expanded = sheet.classList.toggle('settings-mobile-nav-open');
    toggle.setAttribute('aria-expanded', String(expanded));
  });
  search?.addEventListener('input', refreshSearch);
  sheet?.addEventListener('keydown', event => { if (event.key === 'Escape' && sheet.classList.contains('settings-mobile-nav-open')) { closeMenu(); toggle?.focus(); event.stopPropagation(); } });
  render();
  return { open, setModelTab, refreshSearch, getPage: () => current, getModelTab: () => modelTab, get page() { return current; }, get modelTab() { return modelTab; } };
}
