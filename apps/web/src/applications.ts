import { marketplacePanel } from './marketplace';
import { openApplicationPage } from './application-page';
import { layoutEditor, type RecordLayout } from './record-layout';
import type { NativeSourceAction } from './source-actions';
import { preferenceButton } from './application-preferences';
import type { HistoryView } from './application-history';
import {
  packageInstaller,
  adapterExport,
  exportButton,
  type Bundle,
} from './application-files';
import {
  bindServiceActions,
  type ServiceAction, type OperationEntry,
} from './topic-service-actions';
import { activeLanguage, t, setToolLabels } from './i18n';

type WorkspaceAction = ServiceAction & { title: string; hasPage?: boolean };
type UpgradeSettings = {
  automation?: Automation | null;
  starters?: WorkflowStarter[];
  modelDefaults?: Record<string,string>;
};
type Automation = {
  operation: 'pollSources' | 'deliverReports' | 'observeFailure' | 'runDiscovery';
  intervalSeconds?: number;
};
export type WorkflowStarter = {title:string; englishTitle:string; code:string};
interface Catalog {
  histories?: HistoryView[];
  workspace?: WorkspaceAction[];
  operationEntries?: OperationEntry[];
  chatResults?: Record<string,string>;
  toolLabels?: Parameters<typeof setToolLabels>[0];
  moreWorkspace?: boolean;
  sourceActionsRevision?: string;
  revision: number;
  computationPackages?: Array<Pick<Catalog['items'][number],
    'id'|'title'|'installedVersion'|'state'|'operationNames'|'customizedOperations'>>;
  items: Array<{
    id: string;
    title: string;
    englishTitle: string;
    starters?: WorkflowStarter[];
    operationNames?:string[];
    customizedOperations?:string[];
    views: string[];
    workflow?: { name: string; version: string;afterInstall?:{zh:string;en:string} };
    layouts?: Record<string, RecordLayout>;
    viewTitles?: Record<string, { title: string; englishTitle: string }>;
    customTitles?: Record<string, string>;
    hiddenViews?: string[];
    sourceAction?: NativeSourceAction | null;
    automation?: (Automation & { paused: boolean }) | null;
    storageMissing?: boolean;
    installedVersion: string | null;
    availableVersion: string | null;
    updateAvailable: boolean;
    updateError?: string;
    state: 'enabled' | 'disabled' | 'absent' | 'unavailable';
    requires: string[];
  }>;
}
const tr = (zh: string, en: string) => (activeLanguage() === 'en' ? en : zh);
function operationName(spec: Automation) {
  return {
    pollSources: tr('定时采集', 'Scheduled collection'),
    deliverReports: tr('上报投递', 'Report delivery'),
    observeFailure: tr('自动修复触发', 'Automatic repair trigger'),
    runDiscovery: tr('定时调研', 'Scheduled discovery'),
  }[spec.operation];
}

function automationNotice(
  item: Catalog['items'][number],
  before?: Automation | null,
  after?: Automation | null,
) {
  if (before === undefined || after === undefined) return '';
  if (before && !after)
    return tr(
      `撤下${operationName(before)}。升级后停止触发新任务，保留原暂停设置。`,
      `Remove ${operationName(before)}. New triggers stop after the update. The pause setting is retained.`,
    );
  if (!after) return '';
  const name = operationName(after);
  const disabled = item.state === 'disabled' ? tr('应用仍为停用状态。', 'The app stays disabled.') : '';
  if (!before) {
    const timing = after.intervalSeconds
      ? tr(`每 ${after.intervalSeconds} 秒检查一次`, `checks every ${after.intervalSeconds} s`)
      : tr('采集失败时触发', 'triggers on collection failure');
    return tr(
      `新增${name}（${timing}）。升级后保持暂停，需手动恢复。`,
      `Add ${name} (${timing}). It stays paused until resumed manually. `,
    ) + disabled;
  }
  if (before.intervalSeconds === after.intervalSeconds) return '';
  const pause = item.automation?.paused ? tr('自动任务保持暂停。', 'Automation stays paused. ') : '';
  return tr(
    `${name}的检查间隔从 ${before.intervalSeconds} 秒改为 ${after.intervalSeconds} 秒。`,
    `${name} check interval changes from ${before.intervalSeconds} s to ${after.intervalSeconds} s. `,
  ) + pause + disabled;
}

export function applicationError(code: string | undefined) {
  switch (code) {
    case 'APPLICATION_CONFLICT':
    case 'TASK_REVISION_CONFLICT':
      return tr(
        '应用已在其他地方更新。请刷新列表，核对新版本后再操作。',
        'This application changed. Refresh the list and review the new version before continuing.',
      );
    case 'APPLICATION_MEMBER_BOUND':
      return tr(
        '该工作流属于组合应用。请在「应用 → 已安装」中统一启停或撤下。',
        'This workflow belongs to a bundle. Use the application controls to pause, resume or withdraw all members.',
      );
    case 'APPLICATION_DISABLED':
      return tr(
        '所需应用未启用。请在「应用 → 已安装」中核对依赖和状态。',
        'Check the required applications and their status in Applications.',
      );
    case 'APPLICATION_BASE_MISSING':
    case 'APPLICATION_MODULE_MISSING':
      return tr(
        '已安装版本的原件不完整。请先从备份恢复原件，再检查更新。',
        'Restore the installed original from backup before checking for updates.',
      );
    case 'APPLICATION_VERSION_REUSED':
      return tr(
        '发布包内容变了，但版本号相同。请使用带新版本号的发行包。',
        'Package contents changed under the same version. Use a new release.',
      );
    case 'APPLICATION_INCOMPATIBLE':
      return tr(
        '新版本改变了依赖或接口。请先核对兼容性，当前版本已保留。',
        'Dependencies or interfaces changed. Review compatibility. The current release was retained.',
      );
    case 'APPLICATION_SCOPE_CHANGED':
      return tr(
        '授权或触发范围有变化。请先暂停应用，重新检查文件。',
        'Access or triggers changed. Pause and review the package again.',
      );
    case 'APPLICATION_MERGE_REQUIRED':
      return tr(
        '检测到本地定制。请先用 AI 核对要保留的改动。',
        'Review your local changes with AI before upgrading.',
      );
    case 'GUIDANCE_CHANGED':
      return tr(
        '应用引用的操作指导已更改。请让 AI 核对并重新绑定，再恢复应用。',
        'Review and rebind the changed instructions before resuming this application.',
      );
  }
}
const targets: Record<string, string> = {
  'chat.workspace': '#nav-chat',
  'workflow.editor': '#nav-tasks',
  'settings.models': '#settings-tab-llm',
  'settings.accounts': '#settings-tab-auth',
  'source.list': '#nav-all',
  'settings.storage': '#settings-tab-storage',
  'research.list': '#nav-research',
  'topic.directory': '#platform-topics',
  'source.repair-history': '#tab-repairs',
  'chat.repairs': '[data-chat-mode="auto_repair"]',
  'settings.repair': '#settings-tab-repair',
  'settings.report': '#settings-tab-reports',
  'settings.translation': '#translation-form',
};

export function applicationWorkspace(
  root: HTMLElement,
  api: <T>(path: string, method?: string, data?: unknown, signal?:AbortSignal) => Promise<T>,
  onUpdate: (sourceActionsChanged: boolean) => void,
  reviewInChat: (prompt: string) => void,
  updateHistories: (views: HistoryView[]) => void,
) {
  const viewNames: Record<string, [string, string]> = {
    'chat.workspace': ['AI 对话','AI chat'],
    'workflow.editor': ['工作流','Workflows'],
    'settings.models': ['AI 模型','AI models'],
    'settings.accounts': ['外部账号', 'External accounts'],
    'source.list': ['数据中心', 'Data center'],
    'settings.storage': ['存储设置', 'Storage settings'],
    'research.list': ['调研工作区', 'Discovery workspace'],
    'topic.directory': ['专题导航', 'Topic navigation'],
    'source.repair': ['数据源修复按钮', 'Repair action'],
    'source.repair-history': ['数据源修复记录', 'Repair records'],
    'chat.repairs': ['对话中的修复记录', 'Chat repair history'],
    'settings.repair': ['修复设置', 'Repair settings'],
    'settings.report': ['上报设置', 'Report settings'],
    'settings.translation': ['翻译设置', 'Translation settings'],
  };
  const workspace = document.getElementById('workspace-applications')!;
  const actions: WorkspaceAction[] = [];
  bindServiceActions(workspace, actions, api);
  const installedActions:ServiceAction[]=[];
  bindServiceActions(root, installedActions, api);
  let workspaceKey = '';
  let openPage: ReturnType<typeof openApplicationPage> | undefined;
  function updateWorkspace(next: Catalog) {
    if (!next.workspace) return;
    const shortcuts=(next.operationEntries??[]).filter(op=>op.target==='workspace').map(op=>({
      ...op,title:tr(op.title,op.englishTitle??op.title),operation:true as const,
    }));
    const key = JSON.stringify([next.workspace, next.moreWorkspace,shortcuts]);
    if (workspaceKey === key) return;
    workspaceKey = key;
    if (openPage) {
      const current = next.workspace.find(item => item.name === openPage?.action.name);
      // A paged snapshot does not establish that later entries were withdrawn.
      if (current ? !current.hasPage || current.release !== openPage.action.release : !next.moreWorkspace)
        openPage.dismiss();
    }
    actions.length = 0;
    workspace.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'nav-caption';
    heading.textContent = tr('我的应用', 'My applications');
    const list = document.createElement('div');
    list.className = 'platform-topic-list';
    workspace.append(heading, list);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'text-button';
    more.textContent = tr('更多应用', 'More applications');
    const add = (items: WorkspaceAction[], hasMore: boolean) => {
      for (const item of items) {
        if (
          !(item.operation?/^[a-z][a-z0-9_]{0,63}$/:/^biz_[a-z][a-z0-9_]{0,58}$/).test(item.name) ||
          actions.some((entry) => entry.name === item.name)
        )
          continue;
        actions.push(item);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'nav-item';
        if (item.hasPage) {
          button.onclick = () => {
            openPage?.dismiss();
            openPage = openApplicationPage(item, api, () => { openPage = undefined; });
          };
        } else button.dataset.topicService = item.name;
        button.setAttribute('aria-label', item.title);
        button.title = item.title;
        const mark = document.createElementNS(
          'http://www.w3.org/2000/svg',
          'svg',
        );
        mark.setAttribute('aria-hidden', 'true');
        mark.setAttribute('viewBox', '0 0 24 24');
        mark.setAttribute('width', '20');
        mark.setAttribute('height', '20');
        mark.innerHTML =
          '<path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7"/>';
        const label = document.createElement('span');
        label.textContent = item.title;
        button.append(mark, label);
        list.append(button);
      }
      workspace.hidden = !actions.length;
      if (hasMore) list.append(more);
      else more.remove();
    };
    let offset = next.workspace.length;
    more.onclick = async () => {
      more.disabled = true;
      try {
        const page = await api<{
          items: WorkspaceAction[];
          nextOffset: number | null;
        }>('/services?target=workspace&offset=' + offset);
        if (!more.isConnected) return;
        add(page.items, page.nextOffset !== null);
        if (page.nextOffset !== null) offset = page.nextOffset;
      } catch {
        more.textContent = tr('重试', 'Retry');
      } finally {
        more.disabled = false;
      }
    };
    add([...shortcuts,...next.workspace], !!next.moreWorkspace);
  }
  const translationForm = document.getElementById('translation-form')!;
  const published = document.createElement('section');
  const installer = packageInstaller(
    api,
    () => Promise.all([refresh(), publications()]),
    reviewInChat,
    () => enabled('collection'),
  );
  let newest = 0;
  async function publications(offset = 0, message = '') {
    if (!offset) installer.refreshPackages();
    const operation = ++newest;
    const triggers = {
      source_failure: tr('采集失败', 'Collection failures'),
      collection: tr('采集内容变化', 'Collection changes'),
      table: tr('数据表变化', 'Table changes'),
      calendar: tr('日历计划', 'Calendar schedule'),
      interval: tr('间隔调度', 'Interval schedule'),
    };
    type Published = WorkspaceAction & {
      paused?: boolean;
      configurable?: boolean;
      unavailableDependencies?: string[];
      taskId: string;
      trigger?: keyof typeof triggers;
      automatic?: boolean;
    };
    try {
      const page = await api<{
        items: Published[];
        bundles?: Bundle[];
        nextOffset: number | null;
      }>('/services?includePaused=1&limit=20&offset=' + offset);
      if (operation !== newest || !Array.isArray(page.items)) return;
      if (offset > 0 && !page.items.length) return publications(0, message);
      if (!offset) published.replaceChildren();
      if (message) {
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        status.textContent = message;
        published.append(status);
      }
      if (!offset && page.items.length) {
        const title = document.createElement('h3');
        title.textContent = tr('自建应用', 'Your applications');
        published.append(title);
      }
      for (const bundle of page.bundles ?? []) {
        if (!page.items.some((item) => item.name === bundle.members[0].name))
          continue;
        const group = document.createElement('section');
        group.className = 'application-row';
        group.setAttribute('aria-label', bundle.title);
        const label = document.createElement('strong');
        label.textContent = bundle.title + ' · v' + bundle.version;
        const members = document.createElement('span');
        members.textContent =
          (bundle.paused ? tr('已暂停', 'Paused') : tr('已发布', 'Published')) +
          ' · ' +
          bundle.members.map((member) => member.title).join(' / ') +
          (bundle.tables?.length
            ? tr(' · 数据表 ', ' · Tables ') +
              bundle.tables.map((table) => table.id).join(', ')
            : '');
        group.append(label, members, exportButton(api, bundle));
        for (const action of bundle.paused
          ? ['resume', 'withdraw']
          : ['pause']) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'button secondary';
          button.textContent =
            action === 'resume'
              ? tr('恢复整个应用', 'Resume all')
              : action === 'pause'
                ? tr('暂停整个应用', 'Pause all')
                : tr('撤下整个应用', 'Withdraw all');
          button.onclick = async () => {
            if (busy) return;
            if (
              action === 'withdraw' &&
              !confirm(
                tr(
                  '撤下全部入口并关闭调度？工作流与业务数据将保留。',
                  'Withdraw all entries and stop schedules? Workflows and data will remain.',
                ),
              )
            )
              return;
            if (
              action === 'resume' &&
              bundle.members.some((member) => member.automatic) &&
              !confirm(
                tr(
                  '已开启的自动任务也会恢复，确认继续？',
                  'Enabled schedules will resume too. Continue?',
                ),
              )
            )
              return;
            busy = button.disabled = true;
            let note = tr(
              '应用已更新，请核对页面绑定。',
              'Application updated. Review pinned actions.',
            );
            try {
              await api('/services/bundles', 'POST', {
                key: bundle.key,
                release: bundle.release,
                action,
              });
            } catch (error) {
              note =
                error instanceof Error
                  ? error.message
                  : tr('请核对应用状态。', 'Check the application state.');
            } finally {
              busy = button.disabled = false;
            }
            await Promise.all([refresh(), publications(0, note)]);
          };
          group.append(button);
        }
        published.append(group);
      }
      for (const item of page.items) {
        const bundle = page.bundles?.find((group) =>
          group.members.some((member) => member.taskId === item.taskId),
        );
        const row = document.createElement('section');
        row.className = 'application-row';
        row.setAttribute('aria-label', item.title);
        const label = document.createElement('strong');
        label.textContent = item.title;
        const state = document.createElement('span');
        const missing = item.unavailableDependencies ?? [];
        state.textContent = item.paused
          ? tr('已暂停', 'Paused')
          : missing.length ? tr('暂不可用', 'Unavailable') : tr('已发布', 'Published');
        const trigger = item.trigger && triggers[item.trigger];
        if (!missing.length && trigger && (item.automatic || item.trigger !== 'interval'))
          state.textContent +=
            ' · ' +
            trigger +
            (item.automatic
              ? item.paused
                ? tr('（恢复时自动运行）', ' (automatic on resume)')
                : tr('（已开启）', ' (on)')
              : tr('（已关闭）', ' (off)'));
        row.append(label, state);
        if (bundle) state.textContent += ' · ' + bundle.title;
        else row.append(exportButton(api, item));
        if (missing.length) {
          state.append(tr(' · 请检查依赖应用及其授权', ' · Check required applications and grants'));
          for (const id of missing) {
            const dependency = catalog?.items.find(entry => entry.id === id);
            if (!dependency) {
              state.append(' · ' + id);
              continue;
            }
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'text-button';
            link.textContent = tr('查看', 'View ') + title(dependency);
            link.onclick = () => {
              if (dependency.state === 'absent') location.hash = '#marketplace';
              else root.querySelector<HTMLElement>('[data-native-application="' + CSS.escape(id) + '"]')?.focus();
            };
            state.append(link);
          }
        }
        if (item.configurable)
          row.append(
            preferenceButton(api, item, () =>
              Promise.all([
                refresh(),
                publications(0, tr('应用设置已保存', 'App settings saved')),
              ]),
            ),
          );
        const actions = bundle
          ? []
          : item.paused
            ? ['resume', 'withdraw']
            : ['pause'];
        if (item.automatic) actions.push('disable_trigger');
        else if (!missing.length && !item.paused && trigger && item.trigger !== 'interval')
          actions.push('enable_trigger');
        for (const action of actions) {
          const control = document.createElement('button');
          control.className = 'button secondary';
          control.type = 'button';
          control.disabled = action === 'resume' && missing.length > 0;
          control.textContent =
            action === 'enable_trigger'
              ? tr('开启自动运行', 'Enable automatic runs')
              : action === 'disable_trigger'
                ? tr('关闭自动运行', 'Disable automatic runs')
                : action === 'resume'
                  ? tr('恢复', 'Resume')
                  : action === 'withdraw'
                    ? tr('撤下', 'Withdraw')
                    : tr('暂停', 'Pause');
          control.onclick = async () => {
            if (busy) return;
            if (
              (action === 'enable_trigger' ||
                (action === 'resume' && item.automatic)) &&
              !confirm(
                item.title +
                  ' · ' +
                  trigger +
                  '\n' +
                  tr(
                    '将按工作流中保存的范围自动运行，可能处理积压数据或调用外部服务。确认已核对触发条件和权限？',
                    'This may process a backlog or call external services. Have you reviewed the workflow trigger and access?',
                  ),
              )
            )
              return;
            if (
              action === 'withdraw' &&
              !confirm(
                tr(
                  '撤下入口并关闭自动调度？工作流和数据将保留。',
                  'Withdraw and stop scheduling? The workflow and its data will remain.',
                ),
              )
            )
              return;
            busy = true;
            control.disabled = true;
            let note = tr(
              '已更新，请核对固定版本的页面按钮。',
              'Updated. Check page actions pinned to a previous release.',
            );
            try {
              await api('/services', 'POST', {
                name: item.name,
                release: item.release,
                action,
              });
            } catch (error) {
              note =
                error instanceof Error
                  ? error.message
                  : tr('请重新核对状态', 'Review the current state');
            } finally {
              busy = false;
              control.disabled = false;
            }
            await Promise.all([refresh(), publications(0, note)]);
          };
          row.append(control);
        }
        published.append(row);
      }
      if (typeof page.nextOffset === 'number' && page.nextOffset > offset) {
        const more = document.createElement('button');
        more.className = 'text-button';
        more.type = 'button';
        more.textContent = tr('更多自建应用', 'More applications');
        more.onclick = () => {
          more.remove();
          void publications(page.nextOffset!);
        };
        published.append(more);
      }
    } catch {
      if (operation === newest)
        published.textContent = tr(
          '自建应用读取失败，重新打开此页可重试。',
          'Could not load applications. Reopen this section to retry.',
        );
    }
  }
  let catalog: Catalog | undefined;
  let busy = false;
  const enabled = (id: string) =>
    !catalog ||
    catalog.items.some((item) => item.id === id && item.state === 'enabled');
  const view = (key: string) =>
    !catalog ||
    (['chat.workspace','workflow.editor','settings.models'].includes(key) &&
      !catalog.items.some(item=>['chat','workflows','models'].includes(item.id))) ||
    catalog.items.some(
      (item) => item.state === 'enabled' && item.views?.includes(key),
    );
  const title = (item: Catalog['items'][number]) =>
    activeLanguage() === 'en' ? (item.englishTitle ?? item.title) : item.title;
  function sections(key: string) {
    return catalog?.items.find(
      (item) => item.state === 'enabled' && item.views?.includes(key),
    )?.layouts?.[key]?.sections;
  }
  function entryTitle(key: string) {
    const item = catalog?.items.find(
      (item) => item.views?.includes(key) || item.hiddenViews?.includes(key),
    );
    const label = item?.viewTitles?.[key];
    return (
      item?.customTitles?.[key] ??
      (label ? tr(label.title, label.englishTitle) : undefined)
    );
  }
  function updateTitle(el: HTMLElement, key: string) {
    const name = entryTitle(key);
    if (key === 'topic.directory') {
      el.setAttribute('aria-label', name ?? tr('专题', 'Topics'));
      return;
    }
    const text =
      key === 'source.repair-history'
        ? el.firstChild
        : key === 'settings.translation'
          ? el.querySelector('label[for="translation-task"]')
          : el.querySelector('span');
    if (!text) return;
    el.dataset.originalLabel ??= text.textContent?.trim() ?? '';
    const label = name ?? el.dataset.originalLabel;
    text.textContent = label + (key === 'source.repair-history' ? ' ' : '');
    if (el.hasAttribute('aria-label')) el.setAttribute('aria-label', label);
    if (el.hasAttribute('title')) el.title = label;
  }
  function render(message = '') {
    document.getElementById('translation-slot')!.append(translationForm);
    root.replaceChildren();
    const note = document.createElement('p');
    note.className = 'settings-hint';
    note.textContent = tr(
      '管理已安装的应用和工作流。停用后不再接收新任务，卸载会保留数据和定制。',
      'Disabling stops new work. Reinstallation restores the previous version, data and customizations. Check for updates afterwards.',
    );
    const check = document.createElement('button');
    check.type = 'button';
    check.className = 'button secondary';
    check.textContent = tr('查找新版应用', 'Check for new releases');
    check.onclick = async () => {
      if (busy) return;
      busy = true;
      check.disabled = true;
      try {
        const next = await api<Catalog>('/applications?check=1');
        if (catalog && next.revision < catalog.revision) return;
        apply(next, true);
        const failed = next.items.some((item) => item.updateError);
        render(
          failed
            ? tr(
                '部分应用无法检查，请查看下方提示。',
                'Some releases could not be checked. See details below.',
              )
            : next.items.some((item) => item.updateAvailable)
              ? tr(
                  '发现新版本，请逐项检查。',
                  'New releases are available for review.',
                )
              : tr('没有发现更新。', 'No updates found.'),
        );
      } catch {
        render(
          tr(
            '无法检查更新，请稍后重试。',
            'Could not check for updates. Try again later.',
          ),
        );
      } finally {
        busy = false;
        check.disabled = false;
      }
    };
    root.append(note, check);
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = message;
    const packages = document.createElement('details');
    packages.className = 'installed-packages';
    const summary = document.createElement('summary');
    summary.textContent = tr('商店安装记录与模板', 'Installed packages and templates');
    packages.append(summary);
    packages.ontoggle = () => {
      if (!packages.open) return;
      packages.replaceChildren(summary, marketplacePanel(api,tr,async note=>{
        await refresh();
        render(note);
      },reviewInChat,true));
    };
    root.append(status, packages, installer.root);
    if (
      catalog?.items.some((i) => i.id === 'collection' && i.state === 'enabled')
    )
      root.append(adapterExport(api));
    root.append(published);
    installedActions.length=0;
    const rows: (Catalog['items'][number] & {portable?:boolean})[] = [
      ...(catalog?.items ?? []),
      ...(catalog?.computationPackages ?? []).map(item => ({
        ...item, englishTitle:item.title, views:[], requires:[], availableVersion:null,
        updateAvailable:false, portable:true,
      })),
    ];
    for (const item of rows) {
      if (item.state === 'absent') continue;
      const row = document.createElement('section');
      row.className = 'application-row';
      row.setAttribute('aria-label', title(item));
      if(item.portable) row.dataset.toolPackage = item.id;
      else row.dataset.nativeApplication = item.id;
      row.tabIndex = -1;
      const label = document.createElement('strong');
      label.textContent = title(item);
      const state = document.createElement('span');
      state.textContent = item.storageMissing
        ? tr(
            '存储结构不完整，请管理员核对数据库并重启后端',
            'Ask the administrator to check the database schema and restart the server',
          )
        : item.state === 'unavailable'
          ? tr('请检查应用包和依赖', 'Check package and dependencies')
          : item.state === 'enabled'
              ? tr('已启用', 'Enabled')
              : tr('已停用', 'Disabled');
      if (item.installedVersion)
        state.textContent += ' · v' + item.installedVersion;
      if (item.updateError)
        state.textContent += ' · ' + applicationError(item.updateError);
      if (item.updateAvailable && item.state !== 'unavailable')
        state.textContent +=
          tr(' · 可更新至 ', ' · Available ') + item.availableVersion;
      const automation = item.automation;
      const operation = automation && operationName(automation);
      if (operation && automation?.paused && item.state === 'enabled')
        state.textContent += ' · ' + operation + tr('已暂停', ' paused');
      const requires = catalog!.items.filter((dep) =>
        item.requires.includes(dep.id),
      );
      if (requires.length)
        state.textContent +=
          tr(' · 依赖 ', ' · Requires ') + requires.map(title).join(', ');
      row.append(label, state);
      if (item.state === 'enabled' && item.workflow) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'button secondary';
        open.textContent =
          tr('查看官方工作流', 'Review official workflow') +
          ' · v' +
          item.workflow.version;
        open.onclick = () => installer.openWorkflow(item.id,item.workflow?.afterInstall?.[activeLanguage()]);
        row.append(open);
      }
      const revision = catalog!.revision;
      if (
        item.state === 'unavailable' &&
        !item.availableVersion &&
        !item.installedVersion
      ) {
        root.append(row);
        continue;
      }
      if(item.state==='enabled' && item.operationNames){
        const details=document.createElement('details');
        details.className='application-views application-operations';
        const summary=document.createElement('summary');
        const count=item.customizedOperations?.length??0;
        summary.textContent=tr('工具','Tools')+' · '+item.operationNames.length+
          (count?tr('（已定制 '+count+'）',' ('+count+' customized)'):'');
        details.append(summary);
        let loaded=false;
        details.ontoggle=async()=>{
          if(!details.open||loaded)return;
          loaded=true;
          details.querySelector('div')?.remove();
          const content=document.createElement('div');
          content.setAttribute('role','status');
          content.textContent=tr('正在读取工具…','Loading tools…');
          details.append(content);
          try{
            const response=await api<{revision:number;operations:{name:string;title:string;release?:string;entry?:{target:string};handler?:{kind:string;key?:string;prepare?:boolean}}[]}>(
              '/applications/operations?summary=1&id='+encodeURIComponent(item.id));
            if(!details.isConnected)return;
            if(response.revision!==revision){await refresh();return;}
            content.removeAttribute('role');
            content.replaceChildren();
            const guide=document.createElement('p');
            guide.textContent=tr('只修改当前实例。已安装的官方原版会保留。','Edits apply to this instance. The installed original is retained.');
            content.append(guide);
            if(view('chat.workspace')){
              const ask=document.createElement('button');
              ask.type='button';
              ask.className='button secondary';
              ask.textContent=tr('用 AI 定制工具','Customize tools with AI');
              ask.onclick=()=>reviewInChat(tr(
                '请先用 platform_operations_get 查看应用 '+item.id+' 的工具，用通俗的语言介绍可以复用和定制的能力。先和我确认需求，再用示例数据试验。未经我确认不要保存或重置。',
                'Read the tools for '+item.id+' using platform_operations_get. Explain reusable operations, clarify the outcome, then test with sample data. Wait for my approval before saving or resetting.'));
              content.append(ask);
            }else guide.textContent+=tr('可用外部 MCP 定制工具。','Use an external MCP client to customize tools.');
            for(const op of response.operations){
              const line=document.createElement('div');
              const text=document.createElement('span');
              const writeTarget=op.handler?.kind==='variant'||op.handler?.prepare?op.handler.key:undefined;
              text.textContent=op.title+' · '+op.name+(writeTarget?' · '+tr('写入操作 ','Writes via ')+writeTarget:'');
              line.append(text);
              if(op.release&&(op.handler?.kind==='compute'||op.handler?.kind==='project')){
                if(op.entry?.target==='source')line.append(document.createTextNode(tr('在来源详情使用','Use on source details')));
                else{
                  const run=document.createElement('button');
                  run.type='button';
                  run.className='button secondary';
                  run.textContent=tr('运行','Run');
                  run.setAttribute('aria-label',tr('运行 · ','Run · ')+op.title);
                  run.dataset.topicService=op.name;
                  installedActions.push({name:op.name,release:op.release,operation:true});
                  line.append(run);
                }
              }
              if(item.customizedOperations?.includes(op.name)){
                const reset=document.createElement('button');
                reset.type='button';
                reset.className='text-button';
                reset.textContent=tr('重置定制','Reset customization');
                reset.onclick=async()=>{
                  if(busy)return;
                  busy=true;
                  reset.disabled=true;
                  try{
                    const original=await api<{revision:number;original:unknown}>('/applications/operations?id='+encodeURIComponent(item.id)+'&name='+encodeURIComponent(op.name));
                    if(original.revision!==revision){await refresh();return;}
                    if(!details.isConnected||!confirm(op.name+' · '+(original.original?
                      tr('清除本机定制并恢复官方版本？','Discard local changes and restore the official version?'):
                      tr('删除本机新增的工具？引用它的操作将不再可用。','Remove this local tool? Existing callers will lose access.'))))return;
                    await api('/applications/operations','POST',{id:item.id,name:op.name,revision,action:'reset'});
                    await refresh();
                  }catch{
                    await refresh();
                    render(tr('请刷新并核对工具状态。','Refresh and check tool status.'));
                  }finally{busy=false;reset.disabled=false;}
                };
                line.append(reset);
              }
              content.append(line);
            }
          }catch{
            loaded=false;
            content.textContent=tr('工具暂时不可用，请重新展开。','Reopen to retry loading tools.');

          }
        };
        row.append(details);
      }
      if(item.portable){
        root.append(row);
        continue;
      }
      const configurable = [
        ...(item.views ?? []),
        ...(item.hiddenViews ?? []),
      ].sort();
      if (item.state === 'enabled' && configurable.length) {
        const disclosure = document.createElement('details');
        disclosure.className = 'application-views';
        const summary = document.createElement('summary');
        summary.textContent = tr('显示入口', 'Visible entries');
        disclosure.append(summary);
        const hint = document.createElement('p');
        hint.textContent = tr(
          '隐藏只改变界面，自动运行和 AI 工具仍可用。',
          'Hiding changes the interface only. Automation and AI tools stay available.',
        );
        disclosure.append(hint);
        for (const view of configurable) {
          const label = document.createElement('label');
          const check = document.createElement('input');
          check.type = 'checkbox';
          check.dataset.applicationView = view;
          check.checked = item.views.includes(view);
          const changeEntry = async (
            rename?: string | null,
            sections?: string[] | null,
          ) => {
            if (busy) {
              check.checked = !check.checked;
              return;
            }
            check.disabled = busy = true;
            try {
              apply(
                await api<Catalog>('/applications', 'POST', {
                  revision,
                  id: item.id,
                  action:
                    sections !== undefined
                      ? 'arrange'
                      : rename !== undefined
                        ? 'rename'
                        : check.checked
                          ? 'show'
                          : 'hide',
                  ...(rename !== undefined && { title: rename }),
                  ...(sections !== undefined && { sections }),
                  view,
                }),
              );
            } catch {
              await refresh();
              render(
                tr('请核对当前入口设置。', 'Check the current entry settings.'),
              );
            } finally {
              busy = false;
              check.disabled = false;
              const replacement = Array.from(
                root.querySelectorAll<HTMLInputElement>(
                  '[data-application-view]',
                ),
              ).find((el) => el.dataset.applicationView === view);
              const group = replacement?.closest('details');
              if (group) {
                group.open = true;
                replacement?.focus();
              }
            }
          };
          check.onchange = () => changeEntry();
          label.append(check, viewNames[view] ? tr(...viewNames[view]) : view);
          const line = document.createElement('div');
          line.className = 'application-entry';
          line.append(label);
          const current = entryTitle(view);
          const rename = document.createElement('button');
          rename.type = 'button';
          rename.className = 'text-button';
          rename.textContent = tr('改名', 'Rename');
          rename.setAttribute(
            'aria-label',
            rename.textContent + ' · ' + label.textContent,
          );
          if (current) {
            const caption = document.createElement('small');
            caption.textContent = current;
            line.append(caption);
          }
          rename.onclick = () => {
            if (busy) return;
            const result = prompt(
              tr(
                '输入入口名称，留空恢复应用默认名称（最多 48 个字符）。',
                'Enter an entry name (up to 48 characters). Leave blank to restore the default.',
              ),
              current ?? '',
            );
            if (result === null) return;
            if (result.trim().length > 48) {
              status.textContent = tr(
                '名称最多 48 个字符。',
                'Use up to 48 characters.',
              );
              return;
            }
            void changeEntry(result.trim() || null);
          };
          if (view !== 'source.repair' || item.sourceAction !== null)
            line.append(rename);
          disclosure.append(line);
          const layout = item.layouts?.[view];
          if (layout)
            disclosure.append(
              layoutEditor(
                label.textContent ?? view,
                layout,
                (sections) => void changeEntry(undefined, sections),
              ),
            );
        }
        row.append(disclosure);
      }
      if (item.updateAvailable && item.state !== 'unavailable') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button secondary';
        button.textContent = tr('检查更新', 'Review update');
        button.onclick = async () => {
          if (busy) return;
          busy = true;
          button.disabled = true;
          try {
            const plan = await api<{
              revision: number;
              review: string;
              available: boolean;
              original?: UpgradeSettings;
              incoming?: UpgradeSettings & { version: string };
              customizedOperations?: {key:string;conflict:boolean}[];
              operationChanges?: { added: string[]; removed: string[]; changed: string[] };
              workflowChanges?: { added: string[]; removed: string[] };
              addedPolicies?: { key: string }[];
              changes: { customized: boolean }[];
              prompts: {
                key: string;
                name: string;
                customized: boolean;
                removed?: boolean;
              }[];
            }>('/applications/update?id=' + encodeURIComponent(item.id));
            if (
              !plan.available ||
              plan.revision !== revision ||
              (plan.incoming && plan.incoming.version !== item.availableVersion)
            ) {
              await refresh();
              render(
                tr(
                  '目录已变更，请重新检查。',
                  'The catalog changed. Review again.',
                ),
              );
              return;
            }
            const changes = plan.workflowChanges;
            const removed = plan.prompts.filter((entry) => entry.removed);
            const migrate = removed.filter((entry) => entry.customized);
            const ops=plan.operationChanges;
            const notice = [
              plan.customizedOperations?.length ? tr('保留本机工具定制，冲突需合并','Keep local tool changes and reconcile conflicts')+' · '+plan.customizedOperations.map(entry=>entry.key).join(', ') : '',
              ops?.added.length ? tr('新增工具','Added tools')+' · '+ops.added.join(', ') : '',
              ops?.changed.length ? tr('更新工具','Changed tools')+' · '+ops.changed.join(', ') : '',
              ops?.removed.length ? tr('停止提供工具','Withdrawn tools')+' · '+ops.removed.join(', ') : '',
              removed.length
                ? tr('新版将撤下对话说明', 'The update removes chat instructions') +
                  ' · ' + removed.map((entry) => entry.name || entry.key).join(', ')
                : '',
              JSON.stringify(plan.original?.starters)!==JSON.stringify(plan.incoming?.starters)
                ? tr('新建模板将更新，已有工作流保持原样。','Starter templates will change. Existing workflows are preserved.') : '',
              JSON.stringify(plan.original?.modelDefaults)!==JSON.stringify(plan.incoming?.modelDefaults)
                ? tr('默认模型路由将更新，保留你的指定规则。','Default model routing will change. Your overrides are preserved.') : '',
              automationNotice(item, plan.original?.automation, plan.incoming?.automation),
              plan.addedPolicies?.length
                ? tr('新增自动化规则', 'New automation policies') +
                  ' · ' +
                  plan.addedPolicies.map((p) => p.key).join(', ')
                : '',
              changes?.removed.length
                ? tr(
                    '依赖以下工具的工作流将暂停执行',
                    'Workflows requiring these tools will stop running',
                  ) +
                  ' · ' +
                  changes.removed.join(', ')
                : '',
              changes?.added.length
                ? tr(
                    '已授权的工作流可能恢复调用',
                    'Workflows with existing grants may resume using',
                  ) +
                  ' · ' +
                  changes.added.join(', ')
                : '',
            ]
              .filter(Boolean)
              .map((text) => text + '\n')
              .join('');
            if (migrate.length) {
              const names = migrate.map((entry) => entry.name || entry.key).join(', ');
              if (
                confirm(
                  notice +
                    tr(
                      `以下说明有本地定制，暂不能更新 · ${names}\n请先用 AI 制定迁移方案。确认需要保留的要求已迁移并核对生效后，再清除旧版的本地覆盖，重新预览更新。打开 AI 对话草稿？`,
                      `Local changes block this update · ${names}\nAsk AI to plan the migration. Move the requirements you want to keep and verify them before clearing the old overrides and reviewing the update again. Open a chat draft?`,
                    ),
                )
              )
                reviewInChat(
                  tr(
                    `请只读检查应用 ${item.id} 的更新。新版将撤下 ${names}。对照已安装的原版和当前定制，列出要保留的要求，提出迁移位置和验证方法，等我确认。不要直接清除旧版覆盖、写入设置或升级应用。提醒我在迁移并核对生效后，单独确认清除旧覆盖，再重新预览更新。`,
                    `Review the update for ${item.id} in read-only mode. The release removes ${names}. Compare the installed original and my local changes. List the requirements to retain, proposed migration targets and verification steps. Wait for my approval. Do not clear overrides, change settings or upgrade the app. Remind me to verify the migration and separately approve clearing the old overrides before reviewing the update again.`,
                  ),
                );
              return;
            }
            if (
              plan.customizedOperations?.some(entry=>entry.conflict) ||
              [...plan.changes, ...plan.prompts].some(
                (change) => change.customized,
              )
            ) {
              if (
                confirm(
                  notice +
                    tr(
                      '检测到本地定制。打开 AI 对话草稿，对照官方版本制定合并方案？',
                      'Local changes found. Open a chat draft to review the merge?',
                    ),
                )
              )
                reviewInChat(
                  tr(
                    '请检查应用 ' +
                      item.id +
                      ' 的可用更新。对照旧官方版本、我的当前版本和新官方版本，说明哪些定制需要保留，验证合并方案。等我确认后再升级。',
                    'Review the available update for ' +
                      item.id +
                      '. Compare the installed original, my current changes and the new release. Verify a merge that keeps my changes and wait for approval before upgrading.',
                  ),
                );
              return;
            }
            if (
              !confirm(
                notice +
                  tr('更新到 ', 'Update to ') +
                  item.availableVersion +
                  '?',
              )
            )
              return;
            apply(
              await api<Catalog>('/applications/update', 'POST', {
                id: item.id,
                revision,
                review: plan.review,
                merged: {},
              }),
            );
            await refresh();
            render(title(item) + ' · ' + tr('已更新', 'Updated'));
          } catch (error) {
            await refresh();
            render(
              error instanceof Error
                ? error.message
                : tr('检查更新失败', 'Update check failed'),
            );
          } finally {
            busy = false;
            button.disabled = false;
          }
        };
        row.append(button);
      }
      for (const [action, text] of item.state === 'unavailable'
        ? []
        : item.state === 'enabled'
            ? [
                ...(operation && automation
                  ? [
                      [
                        automation.paused
                          ? 'resume_automation'
                          : 'pause_automation',
                        (automation.paused
                          ? tr('恢复', 'Resume ')
                          : tr('暂停', 'Pause ')) + operation,
                      ],
                    ]
                  : []),
                ['disable', tr('停用', 'Disable')],
              ]
            : [
                ['enable', tr('启用', 'Enable')],
                ['uninstall', tr('卸载', 'Uninstall')],
              ]) {
        const button = document.createElement('button');
        button.className = 'button secondary';
        button.type = 'button';
        button.textContent = text;
        button.onclick = async () => {
          if (
            busy ||
            (action === 'uninstall' &&
              !confirm(tr('卸载并保留数据？', 'Uninstall and keep data?')))
          )
            return;
          if (
            action === 'resume_automation' &&
            !confirm(
              tr(
                '恢复自动处理？应用会按原设置检查待办，可能产生外部请求或模型费用。',
                'Resume automatic processing? Existing schedules may issue requests or incur model charges.',
              ),
            )
          )
            return;
          if (
            action === 'pause_automation' &&
            automation?.operation === 'deliverReports' &&
            !confirm(
              tr(
                '只暂停投递？新上报仍会进入待处理列表，达到上限后将拒收。要停止接收，请停用整个应用。',
                'Pause delivery only? Incoming reports will accumulate until the backlog is full. Disable the app to stop intake.',
              ),
            )
          )
            return;
          busy = true;
          button.disabled = true;
          try {
            apply(
              await api<Catalog>('/applications', 'POST', {
                id: item.id,
                action,
                revision,
              }),
            );
            await refresh();
            render(title(item) + ' · ' + tr('已更新', 'Updated'));
          } catch (error) {
            await refresh();
            render(
              error instanceof Error
                ? error.message
                : tr('请核对应用状态', 'Check the application state'),
            );
          } finally {
            busy = false;
            button.disabled = false;
          }
        };
        row.append(button);
      }
      if (item.id === 'translation' && view('settings.translation')) {
        row.append(translationForm);
      }
      root.append(row);
    }
  }
  function apply(next: Catalog, checked = false) {
    if (next?.workspace && (!catalog || next.revision >= catalog.revision))
      updateWorkspace(next);
    if (
      !Number.isInteger(next?.revision) ||
      !Array.isArray(next.items) ||
      (catalog && next.revision < catalog.revision)
    )
      return;
    if (next.histories) updateHistories(next.histories);
    const changed =
      next.sourceActionsRevision !== undefined &&
      next.sourceActionsRevision !== catalog?.sourceActionsRevision;
    if (catalog && next.revision === catalog.revision) {
      if (checked) {
        catalog.items = next.items;
        catalog.computationPackages = next.computationPackages;
      }
      if (changed) {
        catalog.sourceActionsRevision = next.sourceActionsRevision;
        onUpdate(true);
      }
      return;
    }
    const actionChanged =
      entryTitle('source.repair') !==
        next.items.find((i) => i.id === 'repair')?.customTitles?.[
          'source.repair'
        ] ||
      JSON.stringify(
        catalog?.items.find((i) => i.id === 'repair')?.sourceAction,
      ) !==
        JSON.stringify(next.items.find((i) => i.id === 'repair')?.sourceAction);
    const changedDependencies = catalog && root.checkVisibility();
    catalog = next;
    setToolLabels(next.toolLabels);
    if (changedDependencies) void publications();
    for (const [id, selector] of Object.entries(targets))
      document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
        el.hidden = !view(id);
        updateTitle(el, id);
      });
    if (!enabled('collection'))
      document.querySelector<HTMLElement>('#storage-alert')!.hidden = true;
    onUpdate(changed || actionChanged);
    render();
  }
  let refreshId = 0;
  async function refresh() {
    const request = ++refreshId;
    try {
      const snapshot = await api<Catalog>('/applications');
      if (request === refreshId) apply(snapshot);
    } catch {
      if (request !== refreshId) return;
      render(
        tr(
          '暂时无法读取应用状态，请稍后重新打开。',
          'Unable to load applications. Open again to retry.',
        ),
      );
    }
  }
  function sourceEntries(): NativeSourceAction[] {
    const local = entryTitle('source.repair');
    const configured =
      catalog?.items.flatMap((item) =>
        item.state === 'enabled' &&
        item.sourceAction &&
        (!item.operationNames || (item.sourceAction.operation && item.operationNames.includes(item.sourceAction.operation))) &&
        view(item.sourceAction.view)
          ? [
              local
                ? { ...item.sourceAction, title: local, englishTitle: local }
                : item.sourceAction,
            ]
          : [],
      ) ?? [];
    // Releases predating named actions expose only the original view.
    if (
      !configured.length &&
      view('source.repair') &&
      !catalog?.items.some(
        (item) => item.id === 'repair' && (item.sourceAction !== undefined || item.operationNames !== undefined),
      )
    )
      return [
        {
          view: 'source.repair',
          when: 'failed',
          title: local ?? t('detail.repairNow'),
        },
      ];
    return configured;
  }
  function openMarketplace(container: HTMLElement) {
    container.replaceChildren(marketplacePanel(api, tr, async message => {
      await refresh();
      render(message);
      if (location.hash === '#marketplace') location.hash = '#applications';
    }, reviewInChat));
  }
  return {
    openMarketplace,
    starters: () => view('workflow.editor') ? catalog?.items.find(i=>i.id==='workflows')?.starters ?? [] : [],
    enabled,
    view,
    sections,
    entryTitle,
    refresh,
    publications,
    sourceEntries,
    chatResult:(name:unknown)=>typeof name==='string' && Object.hasOwn(catalog?.chatResults??{},name)
      ? catalog?.chatResults?.[name] : undefined,
    sourceOperations:()=>catalog?.operationEntries?.filter(op=>op.target==='source')??[],
  };
}
