import { activeLanguage } from './i18n';
export type RecordLayout = {
  available: string[];
  defaults: string[];
  sections: string[];
  customized: boolean;
};

// An application can select a fragment, never supply executable markup.
export function recordSections(
  order: string[] | undefined,
  fragments: Record<string, () => string>,
  separator = '\n',
) {
  return (order ?? Object.keys(fragments))
    .map((key) => (Object.hasOwn(fragments, key) ? fragments[key]() : ''))
    .filter(Boolean)
    .join(separator);
}

const labels: Record<string, [string, string]> = {
  sourceType: ['采集类型', 'Source type'],
  origin: ['来源站点', 'Source site'],
  interval: ['采集间隔', 'Collection interval'],
  itemCount: ['内容数量', 'Item count'],
  summary: ['摘要', 'Summary'],
  nextStep: ['下一步', 'Next step'],
  diagnosis: ['诊断详情', 'Diagnostic details'],
  actions: ['操作按钮', 'Actions'],
  reason: ['发现原因', 'Reason'],
  quality: ['质量核验', 'Quality checks'],
  codeReview: ['代码审查', 'Code review'],
  evidence: ['依据', 'Evidence'],
  links: ['来源链接', 'Source links'],
  samples: ['样本数', 'Sample count'],
  coverage: ['内容覆盖', 'Content coverage'],
  contentReview: ['原文核对', 'Content review'],
  feedback: ['反馈', 'Feedback'],
};
export function layoutEditor(
  title: string,
  layout: RecordLayout,
  save: (keys: string[] | null) => void,
) {
  const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
  const details = document.createElement('details');
  details.className = 'record-layout';
  const summary = document.createElement('summary');
  summary.textContent =
    title + ' · ' + tr('调整记录内容', 'Arrange record content');
  const fields = document.createElement('div');
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'button secondary';
  apply.textContent = tr('保存排列', 'Save layout');
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'text-button';
  reset.textContent = tr('恢复默认排列', 'Restore default layout');
  reset.disabled = !layout.customized;
  const keys = [
    ...layout.sections,
    ...layout.available.filter((key) => !layout.sections.includes(key)),
  ];
  const selected = new Set(layout.sections);
  const order = () => keys.filter((key) => selected.has(key));
  const sync = () => {
    apply.disabled =
      !selected.size ||
      JSON.stringify(order()) === JSON.stringify(layout.sections);
  };
  function render() {
    fields.replaceChildren();
    keys.forEach((key, index) => {
      const line = document.createElement('div');
      line.className = 'application-entry';
      const name = labels[key] ? tr(...labels[key]) : key;
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = selected.has(key);
      check.onchange = () => {
        if (check.checked) selected.add(key);
        else selected.delete(key);
        sync();
      };
      label.append(check, name);
      line.append(label);
      for (const delta of [-1, 1]) {
        const move = document.createElement('button');
        move.type = 'button';
        move.className = 'text-button';
        move.textContent =
          delta === -1 ? tr('上移', 'Move up') : tr('下移', 'Move down');
        move.setAttribute('aria-label', move.textContent + ' · ' + name);
        const to = index + delta;
        move.disabled = to < 0 || to >= keys.length;
        move.onclick = () => {
          [keys[index], keys[to]] = [keys[to], keys[index]];
          render();
          fields.children[to]?.querySelector('input')?.focus();
        };
        line.append(move);
      }
      fields.append(line);
    });
    sync();
  }
  apply.onclick = () => save(order());
  reset.onclick = () => save(null);
  details.append(summary, fields, apply, reset);
  render();
  return details;
}
