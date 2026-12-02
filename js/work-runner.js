export function initWorkRunner({ getChat, getChats, getProjectId, isLocal, getExecution, saveExecution, loadStatus, api, onFollow, onStop, onRuntimeChange = () => {}, document: doc = document }) {
  const $ = id => doc.querySelector(`#${id}`);
  let generation = 0;
  const fields = { runtime: 'workRuntime', timeoutMinutes: 'workTimeout', maxTurns: 'workTurns', memoryMb: 'workMemory', cpus: 'workCpus', browserTools: 'workBrowser', teamMode: 'workTeam' };
  const labels = { running: 'يعمل', stopping: 'جاري الإيقاف', completed: 'اكتمل', failed: 'تعذّر الإكمال', stopped: 'متوقف', interrupted: 'يحتاج استرجاعًا', recovered: 'تم الاسترجاع' };
  const make = (tag, text) => { const node = doc.createElement(tag); node.textContent = text; return node; };
  function renderPreferences() {
    const options = getExecution(getChat());
    for (const [key, id] of Object.entries(fields)) {
      const field = $(id); if (!field) continue;
      if (typeof options[key] === 'boolean') field.checked = options[key]; else field.value = options[key];
      field.disabled = !isLocal();
    }
  }
  function save() {
    const chat = getChat(); if (!chat || !isLocal()) return;
    const options = { ...getExecution(chat) };
    for (const [key, id] of Object.entries(fields)) {
      const field = $(id);
      options[key] = key === 'runtime' ? field.value : ['browserTools', 'teamMode'].includes(key) ? field.checked : Number(field.value);
    }
    const valid = ['docker', 'windows'].includes(options.runtime) && Number.isInteger(options.timeoutMinutes) && (options.timeoutMinutes === 0 || options.timeoutMinutes >= 5 && options.timeoutMinutes <= 1440)
      && Number.isInteger(options.maxTurns) && options.maxTurns >= 1 && options.maxTurns <= 300
      && Number.isInteger(options.memoryMb) && options.memoryMb >= 512 && options.memoryMb <= 32768
      && Number.isInteger(options.cpus) && options.cpus >= 1 && options.cpus <= 16;
    if (!valid || !saveExecution(chat, options)) { $('workRunnerStatus').textContent = 'تعذّر حفظ الإعداد. راجع الأرقام وحدود الحقول.'; renderPreferences(); return; }
    onRuntimeChange(options, chat);
    $('workRunnerStatus').textContent = 'تم حفظ بيئة التنفيذ لهذا المشروع.';
  }
  async function refresh() {
    const chat = getChat(), token = ++generation;
    renderPreferences();
    if (!isLocal()) { $('workRunnerStatus').textContent = 'افتح نسخة نواة AI المحلية لتشغيل المهام وإدارة بيئتها.'; return; }
    try {
      const state = await loadStatus();
      if (token !== generation || getChat() !== chat) return;
      $('workRunnerStatus').textContent = `${state.dockerReady ? 'Docker جاهز' : 'Docker غير متاح'} · ${state.nativeRuntime?.available ? 'Codex على ويندوز جاهز' : 'Codex على ويندوز غير متاح'} · مهام متوازية: ${state.maxConcurrent || 1}`;
      if (state.executionVersion !== 1) { $('workRunnerStatus').textContent += ' · أعد تشغيل خدمة نواة AI لتفعيل التحديث.'; return; }
      const chats = [...getChats(), ...(chat ? [chat] : [])];
      const byProject = new Map(chats.map(item => [getProjectId(item), item]));
      const result = await api('tasks', { projectIds: [...byProject.keys()] });
      if (token !== generation || getChat() !== chat) return;
      $('workTaskList').replaceChildren();
      for (const task of result.tasks || []) {
        const row = make('li', ''); row.className = 'work-task';
        row.append(make('strong', byProject.get(task.projectId)?.title || 'مشروع'), make('span', ` · ${labels[task.state] || task.state} · ${task.engine} · ${task.runtime || 'docker'}`));
        if (task.error) row.append(make('p', task.error));
        const follow = make('button', task.state === 'running' ? 'متابعة المهمة' : 'عرض النتيجة'); follow.className = 'btn ghost';
        follow.addEventListener('click', async () => { follow.disabled = true; try { await onFollow(task, byProject.get(task.projectId)); } catch (error) { $('workRunnerStatus').textContent = error.message; } finally { follow.disabled = false; } });
        row.append(follow);
        if (task.state === 'running') {
          const stop = make('button', 'إيقاف وحفظ'); stop.className = 'btn ghost';
          stop.addEventListener('click', async () => { stop.disabled = true; try { await onStop(task); await refresh(); } catch (error) { $('workRunnerStatus').textContent = error.message; } finally { stop.disabled = false; } }); row.append(stop);
        }
        $('workTaskList').append(row);
      }
      $('workTaskCount').textContent = `المهام المحفوظة: ${(result.tasks || []).length}`;
    } catch (error) { if (token === generation) $('workRunnerStatus').textContent = error.message; }
  }
  for (const id of Object.values(fields)) $(id)?.addEventListener('change', save);
  $('workRefreshTasks')?.addEventListener('click', refresh);
  return { refresh, renderPreferences };
}
