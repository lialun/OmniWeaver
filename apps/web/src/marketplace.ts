type Entry = {
  name: string;
  title: string;
  description: string;
  activation?: string;
  version: string;
  kinds: string[];
  state: string;
  requires: Record<string, string>;
  installedVersion?: string;
  installedDigest?: string;
  requiredBy: string[];
};
type ResponsePage = {
  items: Entry[];
  total: number;
  nextOffset: number | null;
  revision: number;
};
type Plan = {
  name: string;
  review: string;
  actions: {
    name: string;
    title: string;
    action: string;
    version: string;
    grants?: unknown[];
    services?: string[];
    tools?: string[];
    removedTools?: string[];
    changedInputs?: string[];
    conflicts?: string[];
    pending?: string[];
    automation?: unknown;
  }[];
};

export function marketplacePanel(
  api: <T>(path: string, method?: string, data?: unknown) => Promise<T>,
  tr: (zh: string, en: string) => string,
  changed: (message: string) => Promise<void>,
  chat: (message: string) => void,
  installedOnly = false,
) {
  const panel = document.createElement('section');
  panel.className = 'ow-market';
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, label = '') {
    const el = document.createElement(tag);
    el.textContent = label;
    return el;
  }
  const summary = node(
    'p',
    tr(
      '查找、预览和安装应用。在「已安装」中管理已有应用。',
      'Find and install applications. Manage your apps in Installed.',
    ),
  );
  panel.setAttribute(
    'aria-label',
    installedOnly
      ? tr('商店安装记录', 'Installed packages')
      : tr('应用商店', 'Marketplace'),
  );
  const search = node('input');
  search.type = 'search';
  search.placeholder = tr(
    '搜索应用名称、用途或依赖',
    'Find by name, purpose or dependency',
  );
  search.setAttribute('aria-label', search.placeholder);
  const status = node('p');
  status.setAttribute('role', 'status');
  const list = node('div');
  const detail = node('div');
  const action = (label: string, run: () => Promise<void>) => {
    const btn = node('button', label);
    btn.className = 'button secondary';
    btn.type = 'button';
    btn.onclick = async () => {
      if (busy) return;
      btn.disabled = true;
      busy = true;
      search.disabled = true;
      try {
        await run();
      } catch (e) {
        status.textContent =
          e instanceof Error
            ? e.message
            : tr('请重新检查应用。', 'Review this application again.');
      } finally {
        busy = false;
        btn.disabled = false;
        search.disabled = false;
      }
    };
    return btn;
  };
  let busy = false,
    request = 0;
  const post = <T>(op: string, value: unknown) =>
    api<T>('/marketplace/' + op, 'POST', value);
  const labels: Record<string, string> = {
    restore: tr('恢复', 'Restore'),
    retained: tr('已移除，原件保留', 'Removed, original retained'),
    paused: tr('服务已暂停', 'Service paused'),
    ready: tr('服务可用', 'Service ready'),
    withdrawn: tr('服务已撤下', 'Service withdrawn'),
    install: tr('安装', 'Install'),
    enable: tr('重新启用', 'Enable'),
    update: tr('升级', 'Update'),
    reuse: tr('复用', 'Reuse'),
    enabled: tr('已启用', 'Enabled'),
    disabled: tr('已停用', 'Disabled'),
    installed: tr('已安装', 'Installed'),
    absent: tr('未安装', 'Not installed'),
    offline: tr('仅本机', 'Local only'),
    conflict: tr('版本冲突', 'Version conflict'),
    unavailable: tr('缺少依赖', 'Unavailable'),
  };
  const files = node('input');
  files.type = 'file';
  files.accept = '.json,application/json';
  files.hidden = true;
  const importButton = action(tr('导入商店包', 'Import package'), async () =>
    files.click(),
  );
  files.onchange = async () => {
    const file = files.files?.[0];
    files.value = '';
    if (!file || busy) return;
    busy = true;
    try {
      if (file.size > 512 * 1024)
        throw Error(tr('应用包超过 512 KiB', 'Package exceeds 512 KiB'));
      await preview({ package: JSON.parse(await file.text()) });
    } catch (e) {
      status.textContent =
        e instanceof Error ? e.message : tr('包格式错误', 'Invalid package');
    } finally {
      busy = false;
    }
  };
  const ask = action(tr('用 AI 打包', 'Package with AI'), async () =>
    chat(
      tr(
        '请帮我把指定的应用、专题或模块打包。先检查商店和本机依赖，列出可分享内容、风险和需重新配置的项目。暂不公开发布。',
        'Help me package an application. Review reuse, dependencies, private data and required bindings first. Do not publish.',
      ),
    ),
  );
  const controls = node('div');
  // Use the picker only for this explicit import. Keep the ordinary
  // application file form independent when browsing the marketplace.
  controls.append(importButton, ask);
  if (installedOnly) panel.append(status, detail, list);
  else panel.append(summary, search, controls, status, detail, list);
  function inspect(label: string, data: unknown) {
    const block = node('details');
    block.append(
      node('summary', label),
      node('pre', JSON.stringify(data, null, 2)),
    );
    return block;
  }
  async function preview(target: { name: string } | { package: unknown }) {
    ++request;
    detail.replaceChildren();
    status.textContent = tr(
      '正在检查依赖和权限…',
      'Reviewing dependencies and access…',
    );
    const plan = await post<Plan>('preview', target);
    status.textContent = tr('安装顺序与影响', 'Installation order and impact');
    const order = node('ol');
    let pending = 0,
      services = 0;
    for (const step of plan.actions) {
      const li = node(
        'li',
        labels[step.action] +
          ' · ' +
          step.title +
          ' (' +
          step.name +
          ' ' +
          step.version +
          ')',
      );
      if (step.action !== 'reuse' && step.automation)
        li.append(
          node(
            'p',
            tr(
              '会启用该应用的后台功能，请核对自动任务。',
              'Check the background automation that will be enabled.',
            ),
          ),
        );
      if (step.removedTools?.length)
        li.append(
          node(
            'p',
            tr(
              '新版将撤下以下工具。请检查调用它们的工作流',
              'The release removes these tools. Check workflows that call them',
            ) +
              ' · ' +
              step.removedTools.join(', '),
          ),
        );
      if (step.changedInputs?.length)
        li.append(
          node(
            'p',
            tr(
              '以下工具的输入已变更，旧调用可能失败',
              'Input changes may break existing calls',
            ) +
              ' · ' +
              step.changedInputs.join(', '),
          ),
        );
      if (step.tools?.length)
        li.append(
          node(
            'p',
            tr(
              '安装后可调用的计算工具',
              'Computation tools after installation',
            ) +
              ' · ' +
              step.tools.join(', '),
          ),
        );
      if (step.conflicts?.length) {
        li.append(
          node(
            'p',
            tr(
              '这些工具在本机和新版中都有改动，请先单独合并该应用',
              'Merge local and incoming changes for this application first',
            ) +
              ' · ' +
              step.conflicts.join(', '),
          ),
        );
        li.append(
          action(tr('请 AI 比较改动', 'Compare with AI'), async () => {
            const key =
              step.name +
              ' ' +
              step.version +
              ' · ' +
              step.conflicts!.join(', ');
            chat(
              tr(
                '请用 marketplace_get 和 platform_operations_get 比较安装原件、本机和候选版本。核对候选包，缺少文件时先向我索取。请先说明差异，等我确认后再用 mergedOperations 单独预览该应用的升级。',
                'Use marketplace_get and platform_operations_get to compare the baseline, local tools and candidate. Ask for any missing package. Explain the differences and wait for approval before previewing this app separately with mergedOperations.',
              ) +
                ' ' +
                key,
            );
          }),
        );
      }
      if (step.grants?.length)
        li.append(inspect(tr('查看工具与授权', 'Inspect grants'), step.grants));
      if (step.pending?.length) {
        pending += step.pending.length;
        li.append(
          node(
            'p',
            tr(
              '只保存模板，需另行配置',
              'Templates only, configuration required',
            ) +
              ' · ' +
              step.pending.join(', '),
          ),
        );
      }
      services += step.services?.length ?? 0;
      order.append(li);
    }
    detail.append(order);
    if ('package' in target)
      detail.append(
        inspect(tr('待安装文件', 'Package contents'), target.package),
      );
    if (services)
      detail.append(
        node(
          'p',
          tr(
            '新工作流安装后暂停。请核对权限后在「已安装」中恢复。',
            'New services start paused. Review grants before resuming.',
          ),
        ),
      );
    if (
      !plan.actions.some((a) => a.conflicts?.length) &&
      plan.actions.some((a) => a.action !== 'reuse')
    )
      detail.append(
        action(tr('确认执行以上计划', 'Apply reviewed plan'), async () => {
          await post('install', { target, review: plan.review });
          await changed(
            plan.name +
              ' · ' +
              (pending
                ? tr('已保存，部分模板需配置', 'Saved, configuration required')
                : tr('计划已完成', 'Installed')),
          );
        }),
      );
    detail.append(
      action(tr('取消', 'Cancel'), async () => {
        detail.replaceChildren();
        status.textContent = '';
      }),
    );
    detail.scrollIntoView({ block: 'nearest' });
  }
  async function load(offset = 0) {
    const current = ++request;
    if (!offset) {
      list.replaceChildren();
      detail.replaceChildren();
    }
    status.textContent = tr('正在读取应用商店…', 'Loading marketplace…');
    try {
      const result = await post<ResponsePage>('search', {
        query: search.value.trim(),
        offset,
        limit: 20,
        ...(installedOnly ? { installedOnly: true } : {}),
      });
      if (current !== request) return;
      status.textContent =
        installedOnly && !result.total
          ? tr(
              '还没有从商店安装的应用包。',
              'No packages installed from the marketplace yet.',
            )
          : tr('应用数量', 'Applications') + ' · ' + result.total;
      list.querySelector('[data-more]')?.remove();
      for (const item of result.items) {
        const row = node('article');
        row.className = 'application-row';
        const content = node('span');
        content.append(
          node('strong', item.title),
          node(
            'small',
            item.name +
              ' · ' +
              (installedOnly ? item.installedVersion : item.version) +
              ' · ' +
              (labels[item.state] || item.state),
          ),
          node('p', item.description),
        );
        if (item.activation)
          content.append(
            node('small', labels[item.activation] || item.activation),
          );
        const deps = Object.keys(item.requires);
        if (deps.length)
          content.append(
            node('small', tr('依赖', 'Requires') + ' · ' + deps.join(', ')),
          );
        if (item.requiredBy.length)
          content.append(
            node(
              'small',
              tr('使用方', 'Used by') + ' · ' + item.requiredBy.join(', '),
            ),
          );
        row.append(content);
        row.append(
          action(tr('查看定义', 'Details'), async () => {
            ++request;
            const data = await post<{ candidate: unknown; installed: unknown }>(
              'get',
              { name: item.name },
            );
            detail.replaceChildren(inspect(item.title, data));
            (detail.firstChild as HTMLDetailsElement).open = true;
            if (!item.kinds.includes('official'))
              detail.append(
                action(tr('下载应用包', 'Download package'), async () => {
                  const file =
                    data.candidate ??
                    (data.installed as { pack: unknown }).pack;
                  const a = node('a');
                  a.download = item.name + '.json';
                  a.href = URL.createObjectURL(
                    new Blob([JSON.stringify(file)], {
                      type: 'application/json',
                    }),
                  );
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                }),
              );
            if (item.installedDigest && data.installed) {
              const local = data.installed as {
                pack: {
                  resources: {
                    kind: string;
                    id: string;
                    definition?: {
                      operation?: { handler?: { kind?: string; key?: string } };
                    };
                  }[];
                };
              };
              for (const r of local.pack.resources) {
                if (
                  ![
                    'source',
                    'model-adapter',
                    'operation',
                    'login-driver',
                    'skill',
                    'policy',
                    'prompt',
                  ].includes(r.kind)
                )
                  continue;
                const handler =
                  r.kind === 'operation'
                    ? r.definition?.operation?.handler
                    : undefined;
                const writeTarget =
                  handler?.kind === 'variant' ? handler.key : undefined;
                const notice = writeTarget
                  ? tr(
                      '此工具使用写入操作 ' +
                        writeTarget +
                        '。激活只创建本机工具，调用时会写入数据。',
                      'Uses write operation ' +
                        writeTarget +
                        '. Activation creates the tool. Calling it writes data.',
                    )
                  : '';
                if (notice) detail.append(node('p', notice));
                detail.append(
                  action(
                    tr('应用模板', 'Apply template') + ' · ' + r.id,
                    async () => {
                      if (
                        !confirm(
                          (notice ? notice + '\n' : '') +
                            tr(
                              '请确认已检查模板内容和权限。将创建本机副本，采集源默认停用。已有副本请勿重复导入。',
                              'Review contents and permissions first. This creates a local copy. Sources start disabled. Avoid duplicate imports.',
                            ),
                        )
                      )
                        return;
                      const saved = await post<{ id: string }>('activate', {
                        name: item.name,
                        digest: item.installedDigest,
                        resource: r.id,
                      });
                      await changed(
                        tr('已应用模板', 'Template applied') + ' · ' + saved.id,
                      );
                    },
                  ),
                );
              }
            }
            detail.scrollIntoView({ block: 'nearest' });
          }),
        );
        if (['disabled', 'absent', 'update', 'retained'].includes(item.state))
          row.append(
            action(tr('预览安装', 'Review installation'), () =>
              preview({ name: item.name }),
            ),
          );
        if (item.installedDigest)
          row.append(
            action(tr('移除安装记录', 'Remove registration'), async () => {
              if (
                !confirm(
                  tr(
                    '保留已导入的资源与数据。确认移除商店记录？',
                    'Keep imported resources and data and remove this registration?',
                  ),
                )
              )
                return;
              await post('remove', {
                name: item.name,
                revision: result.revision,
                digest: item.installedDigest,
              });
              await changed(tr('安装记录已移除', 'Registration removed'));
            }),
          );
        list.append(row);
      }
      if (result.nextOffset !== null) {
        const more = action(tr('更多应用', 'More'), () =>
          load(result.nextOffset!),
        );
        more.dataset.more = '';
        list.append(more);
      }
    } catch (e) {
      if (current === request)
        status.textContent =
          e instanceof Error
            ? e.message
            : tr('商店暂不可用', 'Marketplace unavailable');
    }
  }
  void load();
  search.oninput = () => {
    if (!busy) void load();
  };
  return panel;
}
