// Common UI terms are aliases for registry vocabulary, never for actions.
// Keep unknown words in the query so a typo cannot broaden the result.
const terms: Record<string, string> = {
  应用商店: 'marketplace search',
  商店: 'marketplace',
  打包应用: 'marketplace build',
  商店安装预览: 'marketplace preview',
  已撤下: 'services withdrawn list',
  重装应用: 'services restore preview',
  发行目录: 'services releases list',
  可安装应用: 'services releases list',
  发布目录: 'services releases list',
  应用发行包: 'services releases list',
  导出应用: 'services export',
  导出组合应用: 'services export',
  多工作流应用: 'services bundles list',
  组合应用: 'services bundles list',
  导入组合应用: 'services bundle preview',
  安装组合应用: 'services bundle install',
  暂停组合应用: 'services bundle change',
  应用管理: 'platform applications list',
  官方应用: 'platform applications list',
  检查应用更新: 'platform applications review',
  升级官方应用: 'platform applications upgrade',
  入口改名: 'platform applications change',
  修改入口名称: 'platform applications change',
  隐藏入口: 'platform applications change',
  我的应用: 'services list',
  自建应用: 'services list',
  暂停应用: 'services change',
  恢复应用: 'services change',
  撤下应用: 'services change',
  官方工作流: 'services package preview',
  翻译工作流: 'services package preview',
  导入应用包: 'services package preview',
  安装应用包: 'services package install',
  升级应用包: 'services package preview',
  应用页面: 'services page read',
  应用记录: 'services history',
  安装应用: 'applications change',
  停用应用: 'applications change',
  卸载应用: 'applications change',
  业务服务: 'services',
  管理页面: 'topics page template',
  专题模板: 'topics page template',
  默认页面模板: 'settings policy get',
  入口模板: 'topics page template',
  官方技能: 'settings method',
  内置技能: 'settings method',
  采集重试: 'collection retry policy',
  上报重试: 'report retry policy',
  修复流程: 'repair policy',
  调研流程: 'research policy',
  业务工具: 'services',
  工具: 'tool',
  数据目录: 'topics directory',
  自定义工具: 'services',
  服务: 'services',
  助手: 'assistant',
  自动修复: 'repair',
  策略: 'policy',
  决策规则: 'policy',
  规则: 'policy',
  页面: 'topic page',
  查看: 'list',
  场景提示词: 'settings prompt',
  修改规则: 'change policy',
  修改策略: 'change policy',
  业务事件: 'tasks contract event',
  数据来源: 'source',
  数据源: 'source',
  来源: 'source',
  采集器: 'source',
  采集: 'collect',
  预览: 'preview',
  修复: 'repair',
  正文: 'text',
  内容: 'item',
  运行记录: 'run',
  运行: 'run',
  执行: 'run',
  翻译: 'translation',
  外部账号: 'auth sites',
  续期: 'renewal',
  账号: 'account',
  账户: 'account',
  登录: 'login',
  授权: 'auth',
  浏览器: 'browser',
  网络: 'network',
  代理: 'proxy',
  上报: 'report',
  工作流: 'task',
  加工任务: 'task',
  任务: 'task',
  数据表: 'table',
  分组统计: 'table rows aggregate',
  求和: 'aggregate',
  汇总: 'aggregate',
  平均值: 'aggregate',
  专题: 'topic',
  来源发现: 'research',
  调研: 'research',
  模型: 'model',
  适配器: 'adapter',
  协议: 'protocol',
  用量: 'usage',
  向量: 'embed',
  客户端: 'client',
  技能: 'skill',
  提示词: 'settings guidance',
  操作说明: 'settings guidance',
  反馈: 'feedback',
  内存: 'runtime',
  资源占用: 'runtime',
  新增: 'create',
  创建: 'create',
  新建: 'create',
  添加: 'create',
  保存: 'save',
  更新: 'update',
  修改: 'update',
  删除: 'delete',
  列表: 'list',
  读取: 'get',
  测试: 'test',
  校验: 'validate',
  取消: 'cancel',
};
const pattern = new RegExp(
  Object.keys(terms)
    .sort((a, b) => b.length - a.length)
    .join('|'),
  'g',
);
export function searchTerms(query: string) {
  return query
    .toLowerCase()
    .replace(pattern, (word) => ' ' + terms[word] + ' ')
    .split(/[\s_-]+/)
    .filter(Boolean);
}

// An exact tool name outranks every other hit. Within keyword matches,
// prefer the operation's own name over incidental mentions in a manual.
export function searchRank(
  query: string,
  words: string[],
  name: string,
  title: string,
) {
  if (!words.length) return 0;
  if (name === query.trim().toLowerCase()) return Number.MAX_SAFE_INTEGER;
  if (query.trim().toLowerCase() === title.toLowerCase()) return 1000;
  const slug = name.replace(/_llm(?=_)/g, '_model');
  const parts = slug.split('_');
  const label = title.toLowerCase();
  // A bare group request should lead to discovery, even when its history
  // or administrative operations sort earlier alphabetically.
  let score = words.length===1 && words[0]===parts[0] && parts.at(-1)==='list' ? 1 : 0;
  for (const word of words) {
    const index = parts.findIndex(
      (part) => part === word || part === word + 's',
    );
    if (index >= 0) score += index === 0 ? 6 : 5;
    else if (label.includes(word)) score += 2;
  }
  return score + 1 / parts.length;
}
