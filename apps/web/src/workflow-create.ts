import { activeLanguage } from './i18n';
import type { WorkflowStarter } from './applications';

export function createWorkflow(
  api: <T>(path: string, method: string, data: unknown) => Promise<T>,
  starters: WorkflowStarter[],
  open: (id: string) => void,
  topic?: { id: string; name: string; revision: number },
) {
  const en = activeLanguage() === 'en';
  const tr = (zh: string, english: string) => (en ? english : zh);
  const dialog = document.createElement('dialog');
  dialog.className = 'compact-dialog';
  dialog.setAttribute('aria-label', tr('新建工作流', 'New workflow'));
  dialog.innerHTML = `<form class="config-form application-preferences">
    <h2>${tr('新建工作流', 'New workflow')}</h2>
    <p class="settings-hint"></p>
    <label>${tr('工作流名称', 'Workflow name')}<input name="title" required maxlength="120" autofocus /></label>
    <label>${tr('起步模板', 'Starter template')}<select name="starter"></select></label>
    <p class="settings-hint">${tr('仅手动运行。创建后可编辑步骤和设置自动运行。', 'Manual runs only. Edit steps and configure automation after creation.')}</p>
    <p role="alert"></p>
    <div class="chat-dialog-actions"><button type="button" class="button secondary">${tr('取消', 'Cancel')}</button>
    <button type="submit" class="button primary">${tr('创建并打开', 'Create and open')}</button></div></form>`;
  const form = dialog.querySelector('form')!;
  const select = form.querySelector('select')!;
  const name = form.querySelector('input')!;
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const cancel = form.querySelector<HTMLButtonElement>('[type=button]')!;
  const status = form.querySelector('[role=alert]')!;
  if (topic)
    form.querySelector('p')!.textContent =
      tr('所属专题 · ', 'Topic · ') + topic.name;
  for (const item of starters)
    select.add(new Option(en ? item.englishTitle : item.title));
  if (!starters.length) {
    submit.disabled = true;
    status.textContent = tr(
      '请先安装或更新工作流应用。',
      'Install or update Workflows first.',
    );
  }
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (e) => {
    if (cancel.disabled) e.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled || !name.value.trim()) return;
    const starter = starters[select.selectedIndex];
    submit.disabled = cancel.disabled = true;
    try {
      const result = await api<{ taskId: string }>('/tasks', 'POST', {
        topic: topic && { id: topic.id, revision: topic.revision },
        definition: {
          name: name.value.trim(),
          enabled: false,
          input: { rows: [] },
          nodes: [
            { id: 'start', name: select.value, tools: [], code: starter.code },
          ],
        },
      });
      dialog.close();
      open(result.taskId);
    } catch {
      status.textContent = tr(
        '未能确认创建结果，请刷新列表并核对专题后再试。',
        'Check the workflow list and refresh the topic before retrying.',
      );
      cancel.disabled = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}
