import { activeLanguage } from './i18n';

type Value = string | number | boolean;
type Preference = {
  key: string;
  title: string;
  defaultValue: Value;
  value?: Value;
};
type Api = <T>(path: string, method?: string, data?: unknown) => Promise<T>;
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);

export function preferenceButton(
  api: Api,
  item: { taskId: string; name: string; release: string; title: string },
  refresh: () => Promise<unknown>,
) {
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'button secondary';
  open.textContent = tr('应用设置', 'App settings');
  open.onclick = async () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'compact-dialog';
    const form = document.createElement('form');
    form.className = 'config-form application-preferences';
    const heading = document.createElement('h2');
    heading.textContent = item.title;
    dialog.setAttribute('aria-label', item.title + ' · ' + open.textContent);
    const note = document.createElement('p');
    note.className = 'settings-hint';
    note.textContent = tr(
      '设置会用于下次运行。请勿填写密码或密钥。保存后需核对固定版本的页面操作。',
      'New runs use these settings. Keep credentials out. Review pinned page actions after saving.',
    );
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = tr('正在读取…', 'Loading…');
    const controls = document.createElement('div');
    controls.className = 'chat-dialog-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'button secondary';
    cancel.textContent = tr('关闭', 'Close');
    cancel.onclick = () => dialog.close();
    const save = document.createElement('button');
    save.className = 'button primary';
    save.textContent = tr('保存设置', 'Save settings');
    save.disabled = true;
    controls.append(cancel, save);
    form.append(heading, note, status, controls);
    dialog.append(form);
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    try {
      const { task } = await api<{
        task: {
          id: string;
          revision: number;
          definition: {
            service?: { name: string };
            appSettings?: Preference[];
          };
        };
      }>('/tasks/' + item.taskId);
      if (!dialog.open) return;
      if (
        task.id + ':' + task.revision !== item.release ||
        task.definition.service?.name !== item.name ||
        !task.definition.appSettings?.length
      )
        throw Error();
      const patch = new Map<string, Value | null>();
      for (const field of task.definition.appSettings) {
        const group = document.createElement('div');
        const label = document.createElement('label');
        label.textContent = field.title;
        const input = document.createElement('input');
        input.type =
          typeof field.defaultValue === 'boolean'
            ? 'checkbox'
            : typeof field.defaultValue === 'number'
              ? 'number'
              : 'text';
        if (input.type === 'number') {
          input.step = 'any';
          input.required = true;
        }
        if (input.type === 'text') input.maxLength = 500;
        const set = (value: Value) => {
          if (input.type === 'checkbox') input.checked = Boolean(value);
          else input.value = String(value);
        };
        set(field.value ?? field.defaultValue);
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'text-button';
        reset.textContent = tr('使用默认值', 'Use default');
        reset.disabled = field.value === undefined;
        input.oninput = () => {
          const value =
            input.type === 'checkbox'
              ? input.checked
              : input.type === 'number'
                ? input.valueAsNumber
                : input.value;
          if (value === field.value) patch.delete(field.key);
          else patch.set(field.key, value);
          reset.disabled = false;
          save.disabled = !patch.size;
        };
        reset.onclick = () => {
          set(field.defaultValue);
          if (field.value === undefined) patch.delete(field.key);
          else patch.set(field.key, null);
          reset.disabled = true;
          save.disabled = !patch.size;
        };
        label.append(input);
        group.append(label, reset);
        form.insertBefore(group, status);
      }
      status.textContent = '';
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (save.disabled || !patch.size) return;
        const fields = form.querySelectorAll('input,button');
        const active = Array.from(fields).filter(
          (el) => !el.hasAttribute('disabled'),
        );
        active.forEach((el) => el.setAttribute('disabled', ''));
        dialog.oncancel = (e) => e.preventDefault();
        try {
          await api('/services', 'POST', {
            name: item.name,
            release: item.release,
            action: 'configure',
            values: Object.fromEntries(patch),
          });
          dialog.close();
          await refresh();
        } catch {
          status.textContent = tr(
            '未确认保存结果，修改已保留。请核对当前版本后再提交。',
            'Save not confirmed. Your draft is retained. Check the current revision.',
          );
          active.forEach((el) => el.removeAttribute('disabled'));
          dialog.oncancel = null;
        }
      };
    } catch {
      if (dialog.open)
        status.textContent = tr(
          '设置已变化或无法读取，请关闭并刷新应用列表。',
          'Settings changed or could not be read. Close and refresh the list.',
        );
    }
  };
  return open;
}
