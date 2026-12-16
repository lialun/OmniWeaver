import { activeLanguage } from './i18n';
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );
async function api<T>(
  path: string,
  method = 'GET',
  input?: unknown,
): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-omniweaver-ui': '1' },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
  if (!response.ok)
    throw new Error(
      tr('读取或保存失败，请重试。', 'Could not load or save. Retry.'),
    );
  return response.json();
}
type Settings = {
  activeProfileId?: string;
  profiles?: Array<{ id: string; name: string; model: string }>;
  routing?: {
    decisionProfileId?: string | null;
    decisionModel?: string;
    advancedProfileId: string | null;
    generalModel?: string;
    advancedModel?: string;
    rules: Array<{ usage: string; selection: string }>;
  };
};
export function taskModelSettings(
  taskId: string,
  nodeId?: string,
) {
  const root = document.createElement('section');
  root.className = 'task-model-settings';
  root.dataset.modelTask = taskId;
  root.innerHTML = `<h3>${tr('使用模型', 'Model selection')}</h3><p data-model-status>${tr('正在读取设置…', 'Loading settings…')}</p><div data-model-controls hidden><label>${tr('整个任务使用', 'Whole task')}<select data-model-choice><option value="">${tr('自动选择', 'Automatic')}</option><option value="general">${tr('日常模型', 'Everyday')}</option><option value="advanced">${tr('高能力模型', 'Advanced')}</option></select></label><button class="button secondary" type="button" data-model-save>${tr('保存模型设置', 'Save model setting')}</button><p>${tr('对后续调用生效。任务运行记录保持原样。', 'Applies to future calls; existing run records are preserved.')}</p><details><summary>${tr('按步骤调整', 'Adjust individual steps')}</summary><p>${tr('只影响步骤中已有的 AI 调用，不会让普通步骤额外调用模型。', 'Only affects existing AI calls in a step; ordinary steps do not gain model calls.')}</p><div data-model-steps></div></details><p data-model-recent></p></div><button type="button" class="text-button" data-model-retry>${tr('重试', 'Retry')}</button>`;
  const scopeUsage = nodeId
    ? `task:${taskId}:node:${nodeId}`
    : `task:${taskId}`;
  if (nodeId) {
    root.dataset.modelNode = nodeId;
    root.querySelector('h3')!.textContent = tr(
      '此节点使用的模型',
      'Model for this node',
    );
    const label = root.querySelector('label')!;
    label.childNodes[0].textContent = tr('选择模型', 'Choose model');
    root.querySelector('option')!.textContent = tr(
      '跟随工作流设置',
      'Follow workflow settings',
    );
    root.querySelector('details')!.hidden = true;
    root.querySelector('[data-model-save]')!.textContent = tr(
      '保存节点模型',
      'Save node model',
    );
  }
  const status = root.querySelector<HTMLElement>('[data-model-status]')!;
  const choice = root.querySelector<HTMLSelectElement>('[data-model-choice]')!;
  const save = root.querySelector<HTMLButtonElement>('[data-model-save]')!;
  const controls = root.querySelector<HTMLElement>('[data-model-controls]')!;
  const retry = root.querySelector<HTMLButtonElement>('[data-model-retry]')!;
  const edited = new Set<EventTarget>();
  const syncEdited = () => root.toggleAttribute('data-model-edited', edited.size > 0);
  root.addEventListener('change', (event) => {
    if (event.target) edited.add(event.target);
    syncEdited();
  });
  root.addEventListener('task-model-updated', () => {
    if (busy) return;
    if (edited.size) {
      status.textContent = tr(
        '其他位置的模型设置已更新，当前未保存的选择已保留。可保存或刷新。',
        'Model settings changed elsewhere; your unsaved choices are preserved. Save or refresh.',
      );
      return;
    }
    void load();
  });
  let busy = false;
  let loadVersion = 0;
  function setBusy(value: boolean) {
    busy = value;
    root
      .querySelectorAll<HTMLButtonElement | HTMLSelectElement>('button,select')
      .forEach((field) => {
        field.disabled = value;
      });
  }
  choice.addEventListener('change', () => {
    status.textContent = tr(
      '尚未保存。保存后对后续调用生效。',
      'Unsaved. Save to apply to future calls.',
    );
  });
  let settings: Settings;
  function options(select: HTMLSelectElement, value = '') {
    select.querySelector('option[value=decision]')?.remove();
    if (settings.routing?.decisionProfileId) select.add(new Option(tr('决策模型', 'Decision'), 'decision'));
    if (value && ![...select.options].some((o) => o.value === value))
      select.add(
        new Option(
          tr('已有指定模型（可更改）', 'Existing pinned model'),
          value,
        ),
      );
    select.value = value;
  }
  function describe() {
    const selected =
      choice.value ||
      (nodeId
        ? (settings.routing?.rules.find(
            (rule) => rule.usage === `task:${taskId}`,
          )?.selection ?? '')
        : '');
    const profileId =
      selected === 'decision' ? settings.routing?.decisionProfileId : selected === 'advanced'
        ? (settings.routing?.advancedProfileId ?? settings.activeProfileId)
        : selected && selected !== 'general'
          ? selected
          : settings.activeProfileId;
    const profile = settings.profiles?.find((p) => p.id === profileId);
    const model =
      selected === 'decision' ? settings.routing?.decisionModel ?? profile?.model : selected && selected !== 'general' && selected !== 'advanced'
        ? profile?.model
        : selected === 'advanced' && settings.routing?.advancedProfileId
          ? (settings.routing?.advancedModel ?? profile?.model)
          : (settings.routing?.generalModel ?? profile?.model);
    const stepOverrides =
      settings.routing?.rules.filter((rule) =>
        rule.usage.startsWith(`task:${taskId}:node:`),
      ).length ?? 0;
    status.textContent = selected
      ? `${nodeId && !choice.value ? tr('跟随工作流', 'Following workflow') : tr('已指定', 'Assigned')}: ${choice.selectedOptions[0]?.textContent}${model ? ' · ' + model : ''}`
      : tr(
          '当前自动选择：各步骤按任务配置与平台规则选择模型。',
          'Automatic: each step follows task configuration and platform rules.',
        );
    if (selected === 'advanced' && !settings.routing?.advancedProfileId)
      status.textContent += tr(
        '（高能力模型未单独配置，当前跟随日常模型）',
        ' (Advanced is unbound and currently follows everyday)',
      );
    if (stepOverrides && !nodeId)
      status.textContent += tr(
        ` 其中 ${stepOverrides} 个步骤有单独设置，优先于整个任务。`,
        ` ${stepOverrides} step overrides take precedence.`,
      );
  }
  async function change(usage: string, selection: string) {
    const result = await api<{ llm: Settings }>(
      '/settings/llm/profiles',
      'PUT',
      { action: 'rule', usage, selection: selection || null },
    );
    settings = result.llm;
    for (const panel of document.querySelectorAll<HTMLElement>(
      '.task-model-settings',
    )) {
      if (panel !== root && panel.dataset.modelTask === taskId)
        panel.dispatchEvent(new Event('task-model-updated'));
    }
  }
  async function load() {
    if (busy) return;
    setBusy(true);
    const version = ++loadVersion;
    retry.hidden = false;
    retry.textContent = tr('刷新设置与用量', 'Refresh settings and usage');
    try {
      const [configuration, detail] = await Promise.all([
        api<{ llm: Settings }>('/settings/llm'),
        api<{
          task: {
            definition: {
              name: string;
              nodes: Array<{ id: string; name: string }>;
            };
          };
        }>(`/tasks/${taskId}`),
      ]);
      settings = configuration.llm ?? {};
      edited.clear();
      syncEdited();
      const selectedNode = nodeId
        ? detail.task.definition.nodes.find((node) => node.id === nodeId)
        : undefined;
      if (nodeId && !selectedNode)
        throw new Error(
          tr(
            '此节点已不存在，请刷新工作流。',
            'This node no longer exists. Refresh the workflow.',
          ),
        );
      options(
        choice,
        settings.routing?.rules.find((rule) => rule.usage === scopeUsage)
          ?.selection,
      );
      describe();
      controls.hidden = false;
      const steps = root.querySelector<HTMLElement>('[data-model-steps]')!;
      steps.replaceChildren();
      for (const node of nodeId ? [] : detail.task.definition.nodes) {
        const row = document.createElement('label');
        row.className = 'task-model-step';
        row.innerHTML = `${escape(node.name)}<select><option value="">${tr('跟随任务设置', 'Follow task')}</option><option value="general">${tr('日常模型', 'Everyday')}</option><option value="advanced">${tr('高能力模型', 'Advanced')}</option></select><button class="text-button" type="button">${tr('保存此步骤', 'Save step')}</button>`;
        const select = row.querySelector('select')!;
        const usage = `task:${taskId}:node:${node.id}`;
        options(
          select,
          settings.routing?.rules.find((rule) => rule.usage === usage)
            ?.selection,
        );
        row.querySelector('button')!.addEventListener('click', async () => {
          if (busy) return;
          setBusy(true);
          status.textContent = tr('正在保存…', 'Saving…');
          try {
            await change(usage, select.value);
            edited.delete(select);
            syncEdited();
            status.textContent = tr(
              '步骤设置已保存，对后续调用生效。',
              'Step setting saved for future calls.',
            );
          } catch (error) {
            status.textContent = (error as Error).message;
          } finally {
            setBusy(false);
          }
        });
        steps.append(row);
      }
      const until = new Date().toISOString(),
        from = new Date(Date.now() - 30 * 86400000).toISOString();
      const query = new URLSearchParams({
        taskId,
        ...(nodeId ? { nodeId } : {}),
        limit: '1',
        sort: 'time',
        from,
        to: until,
      });
      void api<{
        calls?: Array<{
          actual_model: string | null;
          requested_model: string;
          started_at: string;
          status: string;
        }>;
      }>(`/ai/usage/calls?${query}`)
        .then((result) => {
          if (version !== loadVersion) return;
          const call = result.calls?.[0];
          root.querySelector('[data-model-recent]')!.textContent = call
            ? `${tr('最近请求使用', 'Latest request')}: ${call.actual_model ?? call.requested_model} · ${new Date(call.started_at).toLocaleString(activeLanguage() === 'en' ? 'en-US' : 'zh-CN')}${call.status === 'succeeded' ? '' : ' · ' + tr('未完成，不代表任务成功', 'Not completed; not task success')}`
            : tr(
                '近 30 天暂无模型调用记录。',
                'No model request records in the last 30 days.',
              );
        })
        .catch(() => {
          if (version !== loadVersion) return;
          root.querySelector('[data-model-recent]')!.textContent = tr(
            '暂时无法读取模型使用记录。',
            'Model usage records unavailable.',
          );
        });
    } catch (error) {
      status.textContent = (error as Error).message;
      retry.hidden = false;
    } finally {
      setBusy(false);
    }
  }
  save.addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    status.textContent = tr('正在保存…', 'Saving…');
    try {
      await change(scopeUsage, choice.value);
      edited.delete(choice);
      syncEdited();
      describe();
      status.textContent += tr(
        ' 已保存，对后续调用生效。',
        ' Saved for future calls.',
      );
    } catch (error) {
      status.textContent = (error as Error).message;
    } finally {
      setBusy(false);
    }
  });
  retry.addEventListener('click', () => void load());
  void load();
  return root;
}
