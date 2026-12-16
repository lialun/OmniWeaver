export type Lang = 'zh' | 'en';

export const languages: readonly Lang[] = ['zh', 'en'];

type Entry = { zh: string; en: string };

// Flat dictionary. zh values must stay byte-identical to the original UI text.
const dict: Record<string, Entry> = {
  'reports.saving': { zh: '正在保存…', en: 'Saving…' },
  'chat.topicTitle': { zh: '创建你的专题', en: 'Create your topic' },
  'chat.topicClarify': {
    zh: '帮我梳理专题需求',
    en: 'Help me clarify my topic requirements',
  },
  'chat.topicReuse': {
    zh: '查看可复用的专题和任务',
    en: 'Inspect reusable topics and tasks',
  },
  'chat.topicPlan': {
    zh: '解释专题会如何研究和创建',
    en: 'Explain how a topic is researched and created',
  },
  'chat.topicNote': {
    zh: '专题创建对话 · 研究、复用、创建与验证的实际进展会显示在对话中。',
    en: 'Topic creation · Research, reuse, creation and verification progress appears in this conversation.',
  },
  'chat.topicPlaceholder': {
    zh: '描述你想关注的内容、用途和期望结果…',
    en: 'Describe what you want to follow, why, and the results you need…',
  },
  'theme.switchLight': { zh: '切换浅色主题', en: 'Switch to light theme' },
  'theme.switchDark': { zh: '切换深色主题', en: 'Switch to dark theme' },
  'tool.action.tasks_list': {
    zh: '检查已有工作流',
    en: 'Check existing workflows',
  },
  'tool.action.tasks_get': { zh: '读取工作流', en: 'Read workflow' },
  'tool.action.tasks_run': {
    zh: '启动工作流验证',
    en: 'Start workflow verification',
  },
  'tool.action.tables_list': {
    zh: '检查已有数据表',
    en: 'Check existing tables',
  },
  'tool.action.tables_save': { zh: '保存输出数据表', en: 'Save output table' },
  'tool.action.task_runs_get': {
    zh: '检查工作流运行结果',
    en: 'Check workflow run results',
  },
  'tool.action.tasks_contract': {
    zh: '查看工作流能力',
    en: 'Inspect workflow capabilities',
  },
  'tool.action.skills_read': {
    zh: '读取操作指导',
    en: 'Read operating guidance',
  },
  'tool.action.platform_tool_describe': {
    zh: '查看操作参数',
    en: 'Inspect operation schema',
  },
  'tool.action.platform_contract': {
    zh: '查看采集接口规范',
    en: 'Read collection contract',
  },
  'tool.action.platform_overview': {
    zh: '查看平台能力',
    en: 'Inspect platform capabilities',
  },
  'tool.action.browser_session_open': {
    zh: '打开调查页面',
    en: 'Open research page',
  },
  'tool.action.browser_navigate': { zh: '访问页面', en: 'Visit page' },
  'tool.action.browser_find': { zh: '查找页面内容', en: 'Find page content' },
  'tool.action.browser_snapshot': {
    zh: '读取页面内容',
    en: 'Read page content',
  },
  'tool.action.browser_evaluate': {
    zh: '检查页面数据',
    en: 'Inspect page data',
  },
  'tool.action.assets_get': {
    zh: '读取图片或附件',
    en: 'Read image or attachment',
  },
  'tool.action.platform_resources_read': {
    zh: '继续读取完整内容',
    en: 'Read full content segment',
  },
  'tool.returned': { zh: '返回 {count} 项', en: 'Returned {count} items' },
  'tool.image': { zh: '工具返回的图片', en: 'Image returned by the tool' },
  'chat.repairRecord': { zh: '修复记录', en: 'Repair record' },
  'repair.modelInterrupted': {
    zh: '诊断未完成 · AI 执行中断',
    en: 'Diagnosis interrupted · AI execution failed',
  },
  'repair.modelUnavailable': {
    zh: 'AI 诊断未执行 · 模型配置缺失',
    en: 'AI diagnosis skipped · Model configuration missing',
  },
  'repair.restartInterrupted': {
    zh: '诊断未完成 · 服务重启',
    en: 'Diagnosis interrupted · Backend restarted',
  },
  'repair.restartNext': {
    zh: '待后端稳定后，核对已保存检查和当前来源状态，再继续调查。',
    en: 'Once the backend is stable, check saved evidence and current source state before continuing.',
  },
  'repair.savedButUnverified': {
    zh: '已保存修改，但正式采集验证未通过；请查看下方失败原因。',
    en: 'Changes saved, but formal verification failed. See the cause below.',
  },
  'repair.modelNext': {
    zh: '先检查系统设置中的模型连接，再继续本轮诊断；此结果不代表原站故障。',
    en: 'Check the model connection in settings, then continue diagnosis. This is not evidence of a site outage.',
  },
  'repair.nextBelow': {
    zh: '采集尚未恢复。下方列出证据、未解决的问题和建议操作。',
    en: 'Collection is not restored. Evidence, gaps and suggested actions follow.',
  },
  'repair.attempts': { zh: '做过哪些检查', en: 'Checks performed' },
  'repair.nextStep': { zh: '下一步', en: 'Next step' },
  'repair.diagnosisDetails': {
    zh: '查看诊断详情',
    en: 'View diagnosis details',
  },
  'repair.openRecord': { zh: '打开执行记录', en: 'Open repair record' },
  'repair.verificationFailed': {
    zh: '已保存 · 验证未通过',
    en: 'Saved · Verification failed',
  },
  'repair.noAttempts': {
    zh: '此记录未保存可核对的工具尝试，无法补造调查过程。',
    en: 'No verifiable tool attempts were saved in this record.',
  },
  'repair.observed': { zh: '已取得结果', en: 'Result recorded' },
  'repair.checkFailed': { zh: '未通过', en: 'Check failed' },
  'repair.notFinished': { zh: '未完成', en: 'Unfinished' },
  'repair.target': { zh: '检查对象', en: 'Target' },
  'repair.route': { zh: '访问线路', en: 'Route' },
  'repair.observation': { zh: '观察结果', en: 'Observation' },
  'repair.proxy': { zh: '平台代理', en: 'Platform proxy' },
  'repair.openProxy': { zh: '打开代理设置', en: 'Open proxy settings' },
  'repair.openModel': { zh: '检查模型连接', en: 'Check model connection' },
  'repair.direct': { zh: '直连', en: 'Direct' },
  'repair.error.timeout': { zh: '请求超时', en: 'Request timed out' },
  'repair.error.refused': { zh: '连接被拒绝', en: 'Connection refused' },
  'repair.error.reset': { zh: '连接被重置', en: 'Connection reset' },
  'repair.error.dns': { zh: '域名解析失败', en: 'DNS resolution failed' },
  'repair.error.tls': {
    zh: 'TLS 证书验证失败',
    en: 'TLS certificate validation failed',
  },
  'repair.error.policy': {
    zh: '平台访问策略拒绝',
    en: 'Denied by platform policy',
  },
  'repair.error.connection': { zh: '未能取得响应', en: 'No response obtained' },
  'repair.error.typecheck': {
    zh: '代码未通过类型检查，采集尚未执行。完整错误保留在下方执行过程中。',
    en: 'Code failed type checking; collection did not execute. Full errors remain in the activity history below.',
  },
  'repair.candidateEntry': {
    zh: '候选来源入口：',
    en: 'Proposed source entry:',
  },
  'tool.action.network_diagnose': {
    zh: '对比直连与平台代理',
    en: 'Compare direct and proxy routes',
  },
  'chat.repairCommitUnknown': {
    zh: '历史记录未注明是否修改来源',
    en: 'The historic record does not state whether the source was changed',
  },
  'chat.repairCandidate': {
    zh: '修复候选与诊断',
    en: 'Repair candidate and diagnosis',
  },
  'chat.viewSource': { zh: '查看来源', en: 'View source' },
  'chat.followup': { zh: '继续处理 / 补充指导', en: 'Continue / add guidance' },
  'chat.followupPrompt': {
    zh: '继续处理来源 {sourceId}。请先读取修复会话 {conversationId} 的执行记录并核对当前来源，保留已完成操作，结合以下指导继续。上次修复结果：{diagnosis}\n\n我的补充指导：',
    en: 'Continue working on source {sourceId}. Read repair conversation {conversationId} and the current source first, preserve completed actions, then apply my guidance. Previous result: {diagnosis}\n\nMy guidance:',
  },
  'reports.create': { zh: '新建入口', en: 'New endpoint' },
  'reports.edit': { zh: '编辑配置', en: 'Edit settings' },
  'reports.namePlaceholder': {
    zh: '例如：构建通知',
    en: 'e.g. Build notifications',
  },
  'reports.descriptionPlaceholder': {
    zh: '说明接收什么消息，方便后续识别和复用',
    en: 'Describe the messages this endpoint receives',
  },
  'reports.reuseParser': { zh: '复用解析器', en: 'Reuse parser' },
  'reports.chooseParser': {
    zh: '选择入口以复制解析代码',
    en: 'Select an endpoint to copy its parser',
  },
  'reports.advanced': {
    zh: '高级配置 · 鉴权与解析代码',
    en: 'Advanced · Authentication & parser',
  },
  'reports.parserCode': { zh: '解析代码', en: 'Parser code' },
  'reports.mode': { zh: '处理模式', en: 'Handling mode' },
  'reports.modeDynamic': {
    zh: '动态 HTTP · 由代码处理请求并返回响应',
    en: 'Dynamic HTTP · Handle requests and reply in code',
  },
  'reports.modeAsync': {
    zh: '异步上报 · POST 接收后返回 202',
    en: 'Async reports · POST returns 202',
  },
  'reports.method': { zh: 'HTTP 方法', en: 'HTTP method' },
  'reports.query': { zh: '查询字符串', en: 'Query string' },
  'reports.sampleBase64': { zh: '正文使用 Base64', en: 'Body is Base64' },
  'reports.parserHeaders': {
    zh: '解析器可读取的请求头',
    en: 'Parser request headers',
  },
  'reports.parserHeadersHint': {
    zh: '用逗号分隔，最多 8 个。只填写解析所需的非敏感请求头，例如 ce-type。',
    en: 'Enter up to eight comma-separated, non-sensitive header names used by the parser, such as ce-type.',
  },
  'reports.revisionConflict': {
    zh: '配置已被更新。请保留你的草稿，刷新后再合并修改。',
    en: 'These settings changed. Keep a copy of your draft, then refresh before merging your changes.',
  },
  'reports.parserHint': {
    zh: 'ctx.body 提供解码后的数据，ctx.request 提供原始文本和已配置的请求头。',
    en: 'ctx.body holds decoded input. ctx.request provides raw text and configured headers.',
  },
  'reports.createHint': {
    zh: '默认无需 token，适合内网自用',
    en: 'No token required by default',
  },
  'reports.discardTitle': {
    zh: '放弃未保存的修改？',
    en: 'Discard unsaved changes?',
  },
  'reports.discardBody': {
    zh: '关闭后，本次未保存的内容将丢失。',
    en: 'Your unsaved changes will be lost.',
  },
  'reports.discard': { zh: '放弃修改', en: 'Discard changes' },
  'reports.saveFailed': {
    zh: '暂时无法确认保存结果。草稿已保留，请先核对已保存的配置，再决定是否重试。',
    en: 'The save result could not be confirmed. Your draft is retained. Check the saved settings before retrying.',
  },
  'reports.reviewSaved': {
    zh: '核对已保存的配置（新标签页）',
    en: 'Review saved settings (new tab)',
  },
  'reports.unavailableTitle': { zh: '此上报入口不可用', en: 'This endpoint is unavailable' },
  'reports.unavailableHint': { zh: '该入口可能已删除，或暂时无法在当前列表中找到。请刷新重试，或返回全部上报入口。', en: 'This endpoint may have been deleted or is missing from the current list. Refresh to retry, or return to all endpoints.' },
  'reports.loadFailed': {
    zh: '暂时无法加载上报入口',
    en: 'Could not load report endpoints',
  },
  'reports.loadRecovery': {
    zh: '检查网络连接后重试。已保存的入口不会更改。',
    en: 'Check your connection and retry. Saved endpoints are retained.',
  },
  'reports.errorDetails': { zh: '错误详情', en: 'Error details' },
  'reports.loadingEndpoints': {
    zh: '正在读取上报入口…',
    en: 'Loading report endpoints…',
  },
  'reports.loadingSource': {
    zh: '正在读取来源配置…',
    en: 'Loading source settings…',
  },
  'reports.sourceReadFailed': {
    zh: '暂时无法读取来源配置，请重试。',
    en: 'Could not load source settings. Retry to continue.',
  },
  'reports.unavailableEndpoint': {
    zh: '已保存入口（当前不可用）',
    en: 'Saved endpoint (unavailable)',
  },
  'reports.savedEndpointUnavailable': {
    zh: '已保存的上报入口当前不可用，请选择其他入口。',
    en: 'The saved report endpoint is unavailable. Choose another endpoint.',
  },
  'reports.secretTitle': {
    zh: '保存此上报密钥',
    en: 'Save this endpoint secret',
  },
  'reports.active': { zh: '接收中', en: 'Receiving' },
  'reports.paused': { zh: '已暂停', en: 'Paused' },
  'reports.pageHint': {
    zh: '接收外部消息，再按群或规则分发到独立数据源。',
    en: 'Receive external messages and route them to separate sources.',
  },
  'reports.noDescription': { zh: '暂无描述', en: 'No description' },
  'reports.boundCount': {
    zh: '{count} 个关联数据源',
    en: '{count} linked sources',
  },
  'reports.noToken': { zh: '无需 token', en: 'No token required' },
  'reports.emptyTitle': {
    zh: '连接你的第一个消息入口',
    en: 'Connect your first message endpoint',
  },
  'reports.emptyHint': {
    zh: '为外部服务创建接收地址。一个入口可以供多个数据源共用。',
    en: 'Create a URL for an external sender. Multiple sources can share an endpoint.',
  },
  'reports.flowCreate': { zh: '创建接收入口', en: 'Create an endpoint' },
  'reports.setupGuide': { zh: '如何接入消息', en: 'How to connect a sender' },
  'reports.flowConnect': { zh: '将地址填入发送方', en: 'Connect your sender' },
  'reports.flowSource': {
    zh: '添加关联数据源',
    en: 'Add linked sources',
  },
  'reports.allEndpoints': { zh: '全部上报入口', en: 'All endpoints' },
  'reports.pause': { zh: '暂停接收', en: 'Pause receiving' },
  'reports.resume': { zh: '恢复接收', en: 'Resume receiving' },
  'reports.createdHint': {
    zh: '入口已创建。将下方地址填入发送方，再添加需要接收消息的数据源。',
    en: 'Endpoint created. Connect your sender using the URL below, then add sources for its messages.',
  },
  'reports.endpointSections': { zh: '入口详情', en: 'Endpoint details' },
  'reports.tab.overview': { zh: '接入与数据源', en: 'Connection & sources' },
  'reports.tab.receipts': { zh: '接收记录', en: 'Receipts' },
  'reports.tab.test': { zh: '解析调试', en: 'Parser test' },
  'reports.senderSetup': { zh: '发送方配置', en: 'SENDER CONNECTION' },
  'reports.reportAddress': { zh: '上报地址', en: 'Report URL' },
  'reports.copyAddress': { zh: '复制上报 URL', en: 'Copy report URL' },
  'reports.copyManually': {
    zh: '浏览器未允许自动复制。地址已选中，请按 Ctrl+C 或 ⌘C 复制。',
    en: 'Automatic copying was blocked. The URL is selected; press Ctrl+C or ⌘C to copy it.',
  },
  'reports.senderHint': {
    zh: '将此地址填入发送方。当前入口无需 token。',
    en: 'Configure the sender with this URL. This endpoint needs no token.',
  },
  'reports.senderHmac': {
    zh: '发送方使用此入口密钥生成 HMAC-SHA1 签名，放入 X-Signature 请求头。',
    en: 'Sign requests with this endpoint’s HMAC-SHA1 secret and send X-Signature.',
  },
  'reports.senderBearer': {
    zh: '发送请求时携带 Authorization: Bearer 和此入口的上报密钥。',
    en: 'Send Authorization: Bearer followed by this endpoint’s secret.',
  },
  'reports.linkedSources': { zh: '关联数据源', en: 'Linked sources' },
  'reports.sourcesHint': {
    zh: '多个数据源可共用此地址，并各自设置过滤规则。',
    en: 'Multiple sources can share this URL and use their own filters.',
  },
  'reports.addSource': { zh: '添加数据源', en: 'Add source' },
  'reports.sourceSaved': { zh: '数据源「{name}」已保存。', en: 'Source “{name}” is saved.' },
  'reports.sourceSavedRefreshFailed': { zh: '数据源「{name}」已保存，但列表暂时无法刷新。无需再次创建，可从关联列表打开已保存的来源。', en: 'Source “{name}” is saved, but the list could not refresh. No need to create it again; open it from the linked sources list.' },
  'reports.deliveryOn': { zh: '接收已启用', en: 'Delivery enabled' },
  'reports.deliveryOff': { zh: '接收已暂停', en: 'Delivery paused' },
  'reports.noSources': { zh: '还没有关联数据源', en: 'No linked sources yet' },
  'reports.noSourcesHint': {
    zh: '入口可以接收请求；添加数据源后，消息才会进入数据中心。',
    en: 'The endpoint can receive requests. Add a source to display its messages in the data center.',
  },
  'reports.moreActions': { zh: '更多操作', en: 'More actions' },
  'reports.deleteHint': {
    zh: '删除前需要先移除关联数据源。接收记录也会一并删除。',
    en: 'Unlink all sources before deleting. Receipt history will also be removed.',
  },
  'reports.deleteConfirm': {
    zh: '确定删除“{name}”？接收地址将失效，接收记录也会删除。',
    en: 'Delete “{name}”? Its URL will stop working and receipt history will be deleted.',
  },
  'reports.rotateConfirm': {
    zh: '重置后旧密钥立即失效，需要同步更新发送方的配置。',
    en: 'The old secret will stop working. Update the sender with the new secret.',
  },
  'reports.receiptsHint': {
    zh: '最近 100 条请求。处理完成也可能写入 0 条，请核对解析数量和各来源写入数量。重试沿用原规则；重新处理使用当前规则更新已有内容，保留原回执。',
    en: 'Latest 100 requests. Completion can write zero items: check parsed and per-source counts. Retry keeps original rules; reprocessing uses current rules to update items and retains the original receipt.',
  },
  'reports.parsedCount': { zh: '解析 {count} 条', en: '{count} parsed' },
  'reports.writtenCount': { zh: '写入 {count} 条', en: '{count} written' },
  'reports.countUnknown': { zh: '数量未记录', en: 'Count not recorded' },
  'reports.reprocess': {
    zh: '按当前规则重新处理',
    en: 'Reprocess with current rules',
  },
  'reports.reprocessHint': {
    zh: '使用当前解析规则和已启用来源的筛选条件，可能更新已有内容并重新下载媒体。',
    en: 'Use current parser and enabled source filters; may update existing items and download media again.',
  },
  'reports.reprocessedFrom': {
    zh: '重新处理自 {id}',
    en: 'Reprocessed from {id}',
  },
  'reports.receivedAt': { zh: '接收时间', en: 'Received at' },
  'reports.processStatus': { zh: '处理结果', en: 'Processing' },
  'reports.deliveryCount': { zh: '已投递', en: 'Delivered to' },
  'reports.sourcesUnit': { zh: '个数据源', en: 'sources' },
  'reports.status.pending': { zh: '等待处理', en: 'Pending' },
  'reports.status.processing': { zh: '正在处理', en: 'Processing' },
  'reports.status.succeeded': { zh: '处理完成', en: 'Completed' },
  'reports.status.failed': { zh: '处理失败', en: 'Failed' },
  'reports.deliveryRebound': {
    zh: '来源已改绑，跳过投递',
    en: 'Skipped after source rebinding',
  },
  'reports.nextRetry': { zh: '下次重试 {time}', en: 'Next retry {time}' },
  'reports.waitingTitle': {
    zh: '等待第一条上报',
    en: 'Waiting for the first report',
  },
  'reports.waitingHint': {
    zh: '在发送方配置好地址并发送一条消息后，刷新这里查看接收结果。',
    en: 'Connect your sender and send a message, then refresh to see the result.',
  },
  'reports.refresh': { zh: '刷新', en: 'Refresh' },
  'reports.testHint': {
    zh: '按发送方的 Content-Type 和请求正文填写。调试使用当前保存的解析器。',
    en: 'Enter the sender’s Content-Type and request body to test the saved parser.',
  },
  'reports.runTest': { zh: '测试解析', en: 'Test parser' },
  'reports.testing': { zh: '正在测试…', en: 'Testing…' },
  'reports.parserChanged': { zh: '解析配置已更新，样例已保留。请重新测试；旧结果已清除。', en: 'Parsing settings changed; your sample is retained. Test again; previous results are cleared.' },
  'reports.invalidJson': {
    zh: 'JSON 格式有误，请检查后重试。',
    en: 'Invalid JSON. Check the sample and try again.',
  },
  'reports.editSource': { zh: '编辑上报数据源', en: 'Edit report source' },
  'reports.sourceNamePlaceholder': {
    zh: '例如：生产环境告警',
    en: 'e.g. Production alerts',
  },
  'reports.chooseEndpoint': { zh: '选择上报入口', en: 'Choose an endpoint' },
  'reports.sourceFilter': {
    zh: '消息过滤 · 可选',
    en: 'Message filter · Optional',
  },
  'reports.sourceFilterHint': {
    zh: '默认接收该入口的全部条目，也可以按解析后的字段筛选。',
    en: 'Receive all parsed items by default, or filter them by their fields.',
  },
  'reports.filterCode': { zh: '过滤代码', en: 'Filter code' },
  'reports.reuseHint': {
    zh: '复用已有入口，不会修改它的配置。',
    en: 'Reuse this endpoint without changing its settings.',
  },
  'reports.createFirstHint': {
    zh: '还没有入口？先新建一个，再继续添加数据源。',
    en: 'Create an endpoint first, then continue adding this source.',
  },
  'report.authMode': { zh: '上报鉴权方式', en: 'Report authentication' },
  'report.noAuth': {
    zh: '不校验 token（内网自用）',
    en: 'No token (trusted LAN)',
  },
  'report.endpoints': { zh: '上报入口', en: 'Report endpoints' },
  'runtime.dependencies': {
    zh: 'npm 依赖（包名 → 版本 JSON）',
    en: 'npm dependencies (package → version JSON)',
  },
  'network.save': { zh: '保存访问规则', en: 'Save access rules' },
  'report.title': { zh: '外部上报数据源', en: 'External report source' },
  'report.close': { zh: '关闭', en: 'Close' },
  'report.sourceName': { zh: '数据源名称', en: 'Source name' },
  'report.description': { zh: '描述', en: 'Description' },
  'report.endpoint': { zh: '上报入口', en: 'Report endpoint' },
  'report.endpointName': { zh: '入口名称', en: 'Endpoint name' },
  'report.saveEndpoint': { zh: '保存入口', en: 'Save endpoint' },
  'report.rotateToken': { zh: '重置上报密钥', en: 'Rotate token' },
  'report.deleteEndpoint': { zh: '删除入口', en: 'Delete endpoint' },
  'report.tokenHint': {
    zh: '密钥仅显示这一次。按所选鉴权方式配置发送方；重置立即使旧密钥失效。',
    en: 'Secret shown once. Configure the sender for the selected authentication mode. Rotation invalidates the old secret.',
  },
  'report.sample': { zh: '请求正文', en: 'Request body' },
  'report.enabled': { zh: '启用接收', en: 'Enable delivery' },
  'report.saveSource': { zh: '保存数据源', en: 'Save source' },
  'report.saved': { zh: '已保存', en: 'Saved' },
  'report.retry': { zh: '重试', en: 'Retry' },
  'report.type': { zh: '外部上报', en: 'External report' },
  'report.waiting': { zh: '等待外部上报', en: 'Waiting for reports' },
  'network.title': { zh: '内网 IP 白名单', en: 'Internal IP allowlist' },
  'network.hint': {
    zh: '每行一个 IP、CIDR 或 IPv4 通配符（如 192.168.*.*）。留空禁止内网访问。链接本地地址和云元数据地址始终禁止。',
    en: 'One IP, CIDR or trailing IPv4 wildcard per line, e.g. 192.168.*.*. Empty blocks internal access. Link-local and metadata addresses stay blocked.',
  },
  'app.title': {
    zh: 'OmniWeaver · 专题',
    en: 'OmniWeaver · Topics',
  },
  'app.description': {
    zh: 'OmniWeaver：持续收集、整理信息，按专题呈现内容',
    en: 'OmniWeaver: collect and organize information, presented by topic',
  },
  'lang.aria': {
    zh: '切换默认语言',
    en: 'Switch default language',
  },
  'lang.zhLabel': { zh: '中文', en: '中文' },
  'lang.enLabel': { zh: 'EN', en: 'EN' },

  'brand.tagline': {
    zh: '你的信息，井然有序',
    en: 'Your information, in order',
  },
  'nav.workspace': { zh: '工作空间', en: 'Workspace' },
  'nav.all': { zh: '数据中心', en: 'Data Center' },
  'nav.research': { zh: '来源发现', en: 'Source Discovery' },
  'nav.chat': { zh: 'AI 对话', en: 'AI Chat' },
  'nav.settings': { zh: '系统设置', en: 'Settings' },
  'service.connecting': { zh: '正在连接服务…', en: 'Connecting to service…' },
  'service.connected': {
    zh: '采集服务已连接',
    en: 'Collection service connected',
  },
  'service.offline': { zh: '服务未连接', en: 'Service not connected' },

  'home.refresh': { zh: '刷新数据', en: 'Refresh' },
  'error.connectionTitle': {
    zh: '采集概览暂时不可用',
    en: 'Collection overview unavailable',
  },
  'error.connectionInitialText': {
    zh: '尚未读取到概览数据，请重新连接。',
    en: 'Overview data has not loaded yet. Try reconnecting.',
  },
  'error.connectionText': {
    zh: '已保留上次的数据，请稍后重试。',
    en: 'Showing the last known data. Please try again.',
  },
  'error.reconnect': { zh: '重新连接', en: 'Reconnect' },
  'stats.aria': { zh: '采集概览', en: 'Collection overview' },
  'stats.attentionCount': { zh: '{count} 个采集异常', en: '{count} need attention' },
  'stats.sources': { zh: '全部数据源', en: 'All sources' },
  'stats.sourcesNote': {
    zh: '{count} 个自动采集中',
    en: '{count} collecting automatically',
  },
  'stats.attentionHint': {
    zh: '查看需要处理的数据源',
    en: 'View sources that need attention',
  },
  'stats.noAttention': {
    zh: '暂无持续采集异常',
    en: 'No persistent collection errors',
  },
  'stats.auto': { zh: '自动采集', en: 'Auto collection' },
  'stats.attentionNote': {
    zh: '{count} 个来源采集异常',
    en: '{count} sources have collection errors',
  },
  'stats.steadyNote': {
    zh: '按计划持续运行',
    en: 'Running continuously on schedule',
  },
  'stats.noneNote': {
    zh: '暂无启用的自动任务',
    en: 'No enabled automatic tasks',
  },
  'stats.content': { zh: '已收集内容', en: 'Collected content' },
  'stats.contentNote': {
    zh: '所有来源的采集记录',
    en: 'Records from all sources',
  },
  'stats.recent': { zh: '近 24 小时新增', en: 'Added in 24 hours' },
  'stats.countsLoading': { zh: '正在更新统计，可继续阅读', en: 'Updating counts; reading is available' },
  'stats.countsUnavailable': { zh: '统计暂不可用，可刷新重试', en: 'Counts unavailable; refresh to retry' },
  'stats.recentNote': {
    zh: '按首次采集时间统计',
    en: 'Counted by first-seen time',
  },
  'overview.lastSync': { zh: '最近同步 {time}', en: 'Last synced {time}' },
  'overview.waiting': { zh: '等待首次更新', en: 'Awaiting first sync' },
  'footer.tagline': { zh: '信息从这里开始', en: 'Where information begins' },

  'source.heading': { zh: '数据源', en: 'Sources' },
  'source.listAria': { zh: '数据源列表', en: 'Source list' },
  'source.keyboardHelp': { zh: '↑↓ / Home / End 浏览，键入名称开头定位；Enter / 空格选择，Tab 查看内容。', en: '↑/↓, Home/End or type a name prefix to browse. Enter/Space selects; Tab enters selected content.' },
  'source.filteredCount': {
    zh: '{shown} / {total} 个来源',
    en: '{shown} / {total} sources',
  },
  'source.searchPlaceholder': {
    zh: '搜索名称或地址',
    en: 'Search name or URL',
  },
  'source.filterStatus': { zh: '按采集状态筛选', en: 'Filter by status' },
  'source.filterType': { zh: '按来源类型筛选', en: 'Filter by type' },
  'source.statusAll': { zh: '全部状态', en: 'All statuses' },
  'source.statusRunning': { zh: '采集中', en: 'Collecting' },
  'source.statusNormal': { zh: '正常', en: 'Healthy' },
  'source.statusObserved': { zh: '偶发失败', en: 'Occasional failure' },
  'source.statusPersistent': { zh: '采集异常', en: 'Collection error' },
  'source.statusPaused': { zh: '已暂停', en: 'Paused' },
  'source.statusIdle': { zh: '未采集', en: 'Not collected yet' },
  'source.typeAll': { zh: '全部类型', en: 'All types' },
  'source.typeRss': { zh: 'RSS', en: 'RSS' },
  'source.typeWeb': { zh: '网页', en: 'Web page' },
  'source.typeApi': { zh: 'API', en: 'API' },
  'source.typeCustom': { zh: '自定义', en: 'Custom' },
  'source.clearFilters': { zh: '清除筛选', en: 'Clear filters' },

  'badge.collecting': { zh: '采集中', en: 'Collecting' },
  'badge.paused': { zh: '定时已暂停', en: 'Schedule paused' },
  'badge.observedFailure': { zh: '偶发失败', en: 'Occasional failure' },
  'badge.persistentFailure': { zh: '采集异常', en: 'Collection error' },
  'badge.running': { zh: '正常运行', en: 'Running' },
  'badge.waiting': { zh: '等待采集', en: 'Waiting' },
  'status.succeeded': { zh: '成功', en: 'Success' },
  'status.failed': { zh: '失败', en: 'Failed' },
  'status.interrupted': { zh: '已中断', en: 'Interrupted' },

  'time.notRun': { zh: '尚未运行', en: 'Not run yet' },
  'time.justNow': { zh: '刚刚', en: 'Just now' },
  'time.minutesAgo': { zh: '{count} 分钟前', en: '{count} min ago' },
  'time.hoursAgo': { zh: '{count} 小时前', en: '{count} h ago' },

  'card.itemCount': { zh: '{count} 条内容', en: '{count} items' },

  'nextRun.paused': { zh: '自动采集已暂停', en: 'Auto collection paused' },
  'nextRun.fetching': {
    zh: '正在获取最新内容',
    en: 'Fetching the latest content',
  },
  'nextRun.soon': {
    zh: '即将开始下一次采集',
    en: 'Next collection starting soon',
  },
  'nextRun.later': {
    zh: '{minutes} 分钟后采集',
    en: 'Next collection in {minutes} min',
  },

  'empty.noSources': { zh: '还没有数据源', en: 'No linked sources yet' },
  'source.loading': { zh: '正在读取数据源…', en: 'Loading sources…' },
  'source.unavailable': { zh: '数据源暂时无法读取', en: 'Sources unavailable' },
  'empty.noSourcesHint': {
    zh: '添加数据源后，采集状态会显示在这里。',
    en: 'Once you add sources, their status shows up here.',
  },
  'empty.noMatch': { zh: '没有匹配的数据源', en: 'No matching sources' },
  'empty.noMatchHint': {
    zh: '调整搜索词或筛选条件试试。',
    en: 'Try a different search or filter.',
  },

  'detail.emptyTitle': { zh: '采集内容', en: 'Collected content' },
  'detail.emptyHint': {
    zh: '选择一个数据源开始查看',
    en: 'Select a source to start viewing',
  },
  'detail.viewSource': { zh: '查看来源', en: 'Open source' },
  'detail.interval': {
    zh: '{minutes} 分钟采集一次',
    en: 'Collects every {minutes} minutes',
  },
  'detail.proxyTitle': {
    zh: '使用服务端全局 PROXY_URL',
    en: 'Use the server-wide PROXY_URL',
  },
  'detail.proxyLabel': { zh: '通过代理', en: 'Via proxy' },
  'detail.credentials': { zh: '凭据', en: 'Secrets' },
  'detail.config': { zh: '采集配置', en: 'Collection settings' },
  'detail.repairing': { zh: 'AI 修复中', en: 'AI repairing' },
  'detail.repairNow': { zh: '立即 AI 修复', en: 'AI repair now' },
  'detail.pauseTooltip': {
    zh: '暂停自动采集',
    en: 'Pause auto collection',
  },
  'detail.enableTooltip': {
    zh: '开启自动采集',
    en: 'Enable auto collection',
  },
  'detail.collectingBusy': { zh: '正在采集', en: 'Collecting' },
  'detail.runNow': { zh: '立即采集', en: 'Collect now' },
  'detail.lastSuccess': { zh: '上次成功', en: 'Last success' },
  'detail.delete': { zh: '删除来源', en: 'Delete source' },
  'detail.deleting': { zh: '删除中', en: 'Deleting' },
  'detail.lastErrorTitle': {
    zh: '最近一次采集未完成',
    en: 'The last collection did not finish',
  },
  'detail.viewLog': { zh: '查看记录', en: 'View log' },
  'detail.failureStreakObserved': {
    zh: '已连续失败 {count} 次；满 2 次且持续 4 小时后才会自动修复',
    en: '{count} consecutive failures; automatic repair starts after 2 failures over 4 hours',
  },
  'detail.failureStreakPersistent': {
    zh: '已连续失败 {count} 次，满足自动修复条件',
    en: '{count} consecutive failures; automatic repair is eligible',
  },

  'runError.proxy': {
    zh: '未配置代理，请先在系统设置中填写代理地址',
    en: 'No proxy configured; set the proxy address in settings',
  },
  'runError.timeout': {
    zh: '采集超时，请稍后重试；若持续出现，可在系统设置配置代理',
    en: 'Collection timed out; retry later, or configure a proxy in settings if it persists',
  },
  'runError.auth': {
    zh: '登录状态失效，请到“登录与凭据”重新登录',
    en: 'The login expired; sign in again under Logins & credentials',
  },
  'runError.network': {
    zh: '网络不可用，请检查网络或代理设置',
    en: 'Network unavailable; check the network or proxy settings',
  },
  'runError.sourceUnknown': {
    zh: '来源返回了未分类错误',
    en: 'The source reported an unclassified error',
  },
  'runError.source': {
    zh: '来源返回的数据无法解析，可尝试自动修复',
    en: 'The source returned data that could not be parsed; try automatic repair',
  },
  'runError.other': {
    zh: '采集失败，请查看运行日志',
    en: 'Collection failed; see the run log',
  },
  'runError.browserTimeout': {
    zh: '浏览器操作超时，请稍后重试；持续出现可改用 HTTP 采集',
    en: 'The browser call timed out; retry later, or switch to HTTP collection if it persists',
  },
  'runError.browserSessionLost': {
    zh: '采集时浏览器会话中断。下次运行会打开新会话。',
    en: 'The browser session disconnected during collection. The next run opens a new session.',
  },
  'runError.domain': {
    zh: '目标地址被安全策略拒绝（内网/保留地址或 DNS 异常），可检查 DNS 或在系统设置配置代理后重试',
    en: 'The target address was blocked by the security policy (private/reserved address or DNS problem); check DNS or configure a proxy in settings',
  },
  'runError.cancelled': {
    zh: '采集已取消',
    en: 'Collection was cancelled',
  },
  'runError.notFound': {
    zh: '来源地址不存在或已迁移，可尝试自动修复',
    en: 'The source URL is missing or moved; try automatic repair',
  },
  'runError.denied': {
    zh: '目标站点拒绝访问（地区限制或反爬），需要调整采集方式',
    en: 'The site denied access (region or anti-bot); the collection approach needs adjustment',
  },
  'runError.captcha': {
    zh: '目标站点要求验证码，需要人工处理',
    en: 'The site requires a CAPTCHA; manual action is needed',
  },
  'runError.upstream': {
    zh: '目标站点暂时不可用，请稍后重试',
    en: 'The site is temporarily unavailable; retry later',
  },
  'runError.http': {
    zh: '目标站点返回错误状态，请检查地址或稍后重试',
    en: 'The site returned an error status; check the URL or retry later',
  },
  'runError.browser': {
    zh: '主机浏览器不可用，请检查浏览器是否可启动',
    en: 'The host browser is unavailable; check that it can start',
  },
  'runError.browserOperation': {
    zh: '浏览器操作失败，可能需要调整采集步骤',
    en: 'A browser step failed; the collection steps may need adjustment',
  },
  'runError.credentials': {
    zh: '缺少或无法使用凭据，请到“登录与凭据”填写',
    en: 'A credential is missing or unusable; fill it in under Logins & credentials',
  },
  'runError.rateLimit': {
    zh: '被目标站点限流，请降低采集频率后重试',
    en: 'The target rate-limited the request; lower the collection frequency and retry',
  },
  'runError.code': {
    zh: '采集代码执行失败，可尝试自动修复',
    en: 'The collector code failed; try automatic repair',
  },
  'runError.interrupted': {
    zh: '服务重启导致运行中断，重新运行即可',
    en: 'A service restart interrupted the run; run it again',
  },

  'tab.aria': { zh: '数据源内容', en: 'Source content' },
  'tab.items': { zh: '采集内容', en: 'Collected content' },
  'tab.runs': { zh: '运行记录', en: 'Runs' },
  'tab.repairs': { zh: 'AI 修复记录', en: 'AI repairs' },
  'data.filter': { zh: '筛选已加载的内容', en: 'Filter loaded content' },

  'data.emptyTitle': { zh: '等待数据源', en: 'Waiting for a source' },
  'data.emptyHint': {
    zh: '来源和内容准备好后，会自动显示在这里。',
    en: 'Content appears here automatically once sources are ready.',
  },
  'list.contentCaption': { zh: '内容 / 摘要', en: 'Content / Summary' },
  'list.timeCaption': { zh: '时间', en: 'Date' },
  'item.untitled': { zh: '无标题内容', en: 'Untitled content' },
  'item.summaryTag': { zh: '文章摘要', en: 'Summary' },
  'item.localVideo': { zh: '已归档视频', en: 'Archived video' },
  'item.collectedAt': { zh: '采集于 {time}', en: 'Collected {time}' },
  'results.noneFiltered': {
    zh: '没有匹配的内容',
    en: 'No matching content',
  },
  'results.noneFilteredHint': {
    zh: '试试其他关键词，或加载更多内容。',
    en: 'Try other keywords, or load more content.',
  },
  'results.none': { zh: '尚未采集到内容', en: 'Nothing collected yet' },
  'results.noneHint': {
    zh: '点击「立即采集」，完成后内容会自动显示。',
    en: 'Click "Collect now"; new content appears here when it finishes.',
  },
  'data.loadedOf': {
    zh: '已加载 {loaded} / {total} 条',
    en: 'Loaded {loaded} / {total}',
  },
  'data.matched': { zh: '，匹配 {count} 条', en: ', {count} matched' },
  'data.loadedCount': { zh: '已加载 {loaded} 条', en: 'Loaded {loaded} items' },
  'data.loadMore': { zh: '加载更多', en: 'Load more' },
  'data.loading': { zh: '加载中…', en: 'Loading…' },
  'data.itemsUnavailable': { zh: '内容加载失败', en: 'Could not load content' },
  'data.retry': { zh: '重新加载', en: 'Reload' },
  'data.allShown': { zh: '已显示全部内容', en: 'All content shown' },

  'runs.ranAt': { zh: '运行时间', en: 'Ran at' },
  'runs.result': { zh: '结果', en: 'Result' },
  'runs.items': { zh: '获取条目', en: 'Items' },
  'runs.duration': { zh: '耗时', en: 'Duration' },
  'runs.fetched': { zh: '{count} 条', en: '{count} items' },
  'runs.seconds': { zh: '{seconds} 秒', en: '{seconds} s' },
  'runs.minutes': { zh: '{minutes} 分钟', en: '{minutes} min' },
  'runs.hoursMinutes': { zh: '{hours} 小时 {minutes} 分钟', en: '{hours} h {minutes} min' },
  'runs.elapsed': { zh: '已持续 {duration}', en: 'Elapsed {duration}' },
  'runs.inProgress': { zh: '进行中', en: 'In progress' },
  'runs.emptyTitle': { zh: '暂无运行记录', en: 'No runs yet' },
  'runs.emptyHint': {
    zh: '第一次采集完成后，可以在这里查看运行情况。',
    en: 'Run details appear here after the first collection.',
  },
  'runs.recentCount': { zh: '最近 {count} 次运行', en: 'Last {count} runs' },
  'runs.details': { zh: '查看日志', en: 'View log' },
  'runs.footerNote': {
    zh: '获取条目包含已存在内容的更新',
    en: 'Item counts include updates to existing content',
  },

  'repair.running': { zh: '修复中', en: 'Repairing' },
  'repair.succeeded': { zh: '修复成功', en: 'Repaired' },
  'repair.noChange': {
    zh: '无需修改 · 采集已恢复',
    en: 'Recovered without changes',
  },
  'repair.maintenance': { zh: '待平台维护', en: 'Platform maintenance needed' },
  'repair.maintenanceDetail': {
    zh: '采集尚未恢复。问题已定位到平台或共享适配器，应由平台维护者继续处理。',
    en: 'Collection is still blocked. The platform or shared adapter needs maintenance.',
  },
  'repair.preparation.artifact': {
    zh: '平台准备采集依赖失败，采集代码未开始运行。',
    en: 'The platform could not prepare collector dependencies. Collection code did not start.',
  },
  'repair.preparation.workspace': {
    zh: '平台挂载采集工作目录失败，采集代码未开始运行。',
    en: 'The platform could not mount the collection workspace. Collection code did not start.',
  },
  'repair.preparation.image': {
    zh: '平台准备执行镜像失败，采集代码未开始运行。',
    en: 'The platform could not prepare the executor image. Collection code did not start.',
  },
  'repair.preparation.control': {
    zh: '平台建立沙箱通信失败，采集代码未开始运行。',
    en: 'The platform could not open the sandbox connection. Collection code did not start.',
  },
  'repair.preparationNext': {
    zh: '平台侧先恢复上述执行环节，再用原配置复跑来源。',
    en: 'Restore the failed execution step, then rerun the source with its existing configuration.',
  },
  'repair.notStarted': { zh: '未开始调查', en: 'Investigation did not start' },
  'repair.notStartedDetail': {
    zh: '此历史记录只有重启通知，没有调查或修复证据；不计为一次已执行的修复。',
    en: 'This historical record contains only a restart notice and no investigation evidence. It is not an executed repair.',
  },
  'repair.technical': { zh: '查看技术详情', en: 'Technical details' },
  'repair.historicalNextStep': {
    zh: '当时建议',
    en: 'Recommendation at the time',
  },
  'repair.historicalOutcome': {
    zh: '当时结论：{outcome}',
    en: 'Historical outcome: {outcome}',
  },
  'tool.action.repair_candidate_review': {
    zh: '复核修复方案',
    en: 'Review repair candidate',
  },
  'tool.action.repair_adapter_compile': {
    zh: '验证适配器引用兼容性',
    en: 'Check adapter compatibility',
  },
  'tool.action.repair_adapter_publish': {
    zh: '发布共享适配器补丁',
    en: 'Publish shared adapter patch',
  },
  'repair.candidateAdapter': {
    zh: '候选共享适配器',
    en: 'Proposed shared adapter',
  },
  'repair.check.reviewUnavailable': {
    zh: 'AI 独立复核未完成，候选修改未保存；这不代表原站或采集代码出错。',
    en: 'Independent AI review did not finish. The candidate was not saved; this does not establish a site or collector defect.',
  },
  'repair.check.reviewUnavailableNext': {
    zh: '平台维护者应核对模型调用与超时，再继续验证已有候选。',
    en: 'The platform maintainer should inspect model requests and timeouts, then continue verifying the existing candidate.',
  },
  'repair.check.review': {
    zh: '修复方案尚未通过独立复核，修改未保存。',
    en: 'The candidate has not passed independent review; changes were not saved.',
  },
  'repair.check.reviewNext': {
    zh: '按复核原因修改方案，保留完整正文、必需媒体和采集范围后再验证。',
    en: 'Address the finding while preserving full bodies, required media and collection coverage.',
  },
  'repair.check.adapterConflict': {
    zh: '共享适配器或引用来源正在使用或已变更，候选未发布。',
    en: 'The shared adapter or a consumer was busy or changed. The candidate was not published.',
  },
  'repair.check.adapterConflictNext': {
    zh: '用当前版本重新验证候选。',
    en: 'Verify the candidate again against the current versions.',
  },
  'repair.check.adapterFormal': {
    zh: '原故障来源使用候选适配器复采失败，补丁未发布。',
    en: 'Formal collection with the proposed adapter failed. The patch was not published.',
  },
  'repair.check.adapterFormalNext': {
    zh: '查看正式采集记录中的报错，按实际故障修正方案。',
    en: 'Use the formal run error to revise the proposal.',
  },
  'repair.check.adapterTimeout': {
    zh: '共享补丁验证到达时限，候选未发布。',
    en: 'Shared patch verification reached its deadline before publication.',
  },
  'repair.check.adapterTimeoutNext': {
    zh: '查看已完成的检查，再继续验证。',
    en: 'Check completed validation steps before resuming verification.',
  },
  'repair.currentFailure': {
    zh: '最新采集失败（{at}）：{error}',
    en: 'The latest collection failed ({at}): {error}',
  },
  'repair.networkBoundary': {
    zh: '这些结果只说明所测方法和路径的响应；不代表浏览器已通过验证或正文可完整采集。',
    en: 'These results describe the tested method and path; they do not establish browser verification or complete content collection.',
  },
  'repair.currentRecovery': {
    zh: '当前最近采集已成功（{at}）。本次历史调查结论仍按当时证据保留。',
    en: 'The latest collection now passes ({at}). This historical investigation retains its original conclusion.',
  },
  'repair.formalObserved': {
    zh: '正式采集成功，写入 {count} 条；已保存运行记录。',
    en: 'Formal collection passed and wrote {count} items; the run record is saved.',
  },
  'repair.previewObserved': {
    zh: '预览返回 {count} 条样本；未保存来源或采集数据。正式运行仍需单独验证。',
    en: 'Preview returned {count} samples without saving source or collection data. Formal verification is separate.',
  },
  'repair.check.diagnostic': {
    zh: '临时诊断已取得观测信息，并按设计结束；这不表示来源已修复。',
    en: 'The diagnostic deliberately stopped after recording observations. This does not establish recovery.',
  },
  'repair.check.diagnosticNext': {
    zh: 'AI 应依据这条证据继续判断或生成修复方案。',
    en: 'Continue diagnosis or author a fix from this evidence.',
  },
  'repair.check.typecheck': {
    zh: '候选代码未通过类型检查，尚未执行采集。',
    en: 'Candidate code failed type checking before collection.',
  },
  'repair.check.typecheckNext': {
    zh: '由 AI 修正代码后重新预览；无需调整网站或账号。',
    en: 'Correct the code and preview again; no site or account change is indicated.',
  },
  'repair.check.platform': {
    zh: '检查受平台执行环境或中断影响，不能据此判断网站或采集代码有错。',
    en: 'Platform execution or interruption blocked the check; it does not establish a site or collector defect.',
  },
  'repair.check.platformNext': {
    zh: '平台维护者核对沙箱、工作区或重启事件，再用原代码验证正式采集。',
    en: 'Check sandbox, workspace or restart events, then verify unchanged formal collection.',
  },
  'repair.check.model': {
    zh: 'AI 请求或方案输出未完成。已经取得的工具证据仍保留。',
    en: 'The model request or proposal did not complete. Tool evidence is preserved.',
  },
  'repair.check.modelNext': {
    zh: '检查模型连接与输出限制，再从已保存的证据继续。',
    en: 'Check model transport and output limits, then continue from saved evidence.',
  },
  'repair.check.input': {
    zh: '工具参数或调用权限未通过校验，本次操作未执行。',
    en: 'Tool arguments or scope were rejected before execution.',
  },
  'repair.check.inputNext': {
    zh: '由 AI 按工具定义修正参数；不能通过重复调用绕过校验。',
    en: 'Correct arguments according to the tool contract; do not bypass validation.',
  },
  'repair.check.auth': {
    zh: '此访问路径提示需要平台账号授权或人工验证。',
    en: 'This access path requires account authorization or human verification.',
  },
  'repair.check.authNext': {
    zh: '结合当前来源绑定核验；匿名失败不能直接证明已绑定账号失效。',
    en: 'Verify the source binding; anonymous failure alone does not prove saved authorization expired.',
  },
  'repair.check.access': {
    zh: '本次访问没有取得预期响应，仍需区分线路、访问限制和原站响应。',
    en: 'Access did not return the expected response; distinguish routing, restrictions and publisher responses.',
  },
  'repair.check.accessNext': {
    zh: '核对具体对象、HTTP 状态及直连/代理对照，避免直接归为网站下线。',
    en: 'Inspect target, status and route comparisons before inferring a publisher outage.',
  },
  'repair.check.source': {
    zh: '真实采集路径未满足正文、媒体或数据结构要求，预览没有通过。',
    en: 'Collection did not satisfy required content, media or structure checks.',
  },
  'repair.check.sourceNext': {
    zh: 'AI 应定位具体条目和失败资源，再修复并验证；不能用空结果掩盖失败。',
    en: 'Identify the item and resource, then fix and verify; do not conceal failure with empty output.',
  },
  'repair.check.media': {
    zh: '文章所需图片或附件未能归档，当前预览不完整。',
    en: 'A required image or attachment could not be archived; this preview is incomplete.',
  },
  'repair.check.mediaNext': {
    zh: '检查下方资源地址与响应，再核实官方可用资源；不能跳过必需图片后宣称成功。',
    en: 'Inspect the resource and response, then verify an official working resource; do not omit required media and claim success.',
  },
  'repair.check.body': {
    zh: '没有取得符合要求的原文正文，预览已停止。',
    en: 'The required original body was not obtained, so preview stopped.',
  },
  'repair.check.bodyNext': {
    zh: '核对原生正文容器、访问提示及纯图片文章，不要把摘要或错误页当正文。',
    en: 'Check native content boundaries, access notices and image-only articles; do not treat an abstract or error page as the body.',
  },
  'repair.check.structure': {
    zh: '接口字段、页面结构或解析结果与代码预期不符。',
    en: 'Fields, page structure or parsing differed from the collector’s expectations.',
  },
  'repair.check.structureNext': {
    zh: 'AI 应查看当前官网与真实响应，检查入口迁移后再修正字段或选择器。',
    en: 'Inspect the current official entry and actual response before correcting fields or selectors.',
  },
  'repair.unfixable': { zh: '本轮未恢复采集', en: 'Collection not restored' },
  'repair.needsUser': { zh: '需要人工处理', en: 'Manual action required' },
  'repair.failed': { zh: '修复执行失败', en: 'Repair execution failed' },
  'repairs.emptyTitle': { zh: '暂无 AI 修复记录', en: 'No AI repair records' },
  'repairs.emptyHint': {
    zh: '自动修复会在连续失败 2 次且持续 4 小时后运行；也可以对当前失败手动发起诊断。',
    en: 'Automatic repair runs after 2 consecutive failures over 4 hours; you can also diagnose the current failure manually.',
  },
  'repairs.current': {
    zh: '当前失败：{reason}',
    en: 'Current failure: {reason}',
  },
  'repairs.policyHint': {
    zh: '自动修复会跳过网络、登录、风控等已知非代码问题；其它失败（包括未知错误）会自动尝试，也可以随时手动诊断。',
    en: 'Automatic repair skips known non-code failures such as network, login and anti-bot blocks, and attempts any other failure including unknown ones; you can also diagnose manually at any time.',
  },
  'repairs.count': {
    zh: '共 {count} 条修复记录',
    en: '{count} repair records',
  },
  'repairs.footerNote': {
    zh: '不保存 AI 提议的代码，只记录最终结果',
    en: 'AI-proposed code is never kept; only the final result is recorded',
  },

  'settings.sub': {
    zh: '管理网站账号与连接，配置 AI 和网络。',
    en: 'Manage site accounts, AI and network preferences.',
  },
  'status.reading': { zh: '读取中…', en: 'Loading…' },
  'storage.title': { zh: '存储管理', en: 'Storage' },
  'storage.alertTitle': { zh: '存储空间不足', en: 'Low storage space' },
  'storage.alertPaused': {
    zh: '已暂停保存新媒体',
    en: 'Saving new media is paused',
  },
  'storage.alertStale': {
    zh: '上次检测结果，正在重新检测',
    en: 'Last known state. Rechecking.',
  },
  'retention.default': { zh: '默认保留期限', en: 'Default data retention' },
  'retention.period': { zh: '数据保留期限', en: 'Data retention period' },
  'retention.forever': { zh: '保留全部', en: 'Keep all data' },
  'retention.days': { zh: '保留 {days} 天', en: 'Keep for {days} days' },
  'retention.inherit': {
    zh: '继承默认（{value}）',
    en: 'Inherit default ({value})',
  },
  'retention.inheritDefault': {
    zh: '继承系统默认',
    en: 'Inherit system default',
  },
  'retention.custom': { zh: '按天数保留', en: 'Keep for a number of days' },
  'retention.dayCount': { zh: '保留天数', en: 'Days to keep' },
  'retention.preview': { zh: '预览变更', en: 'Preview change' },
  'retention.previewing': { zh: '正在计算变更影响…', en: 'Calculating the impact…' },
  'retention.previewIncomplete': { zh: '未能确认本次变更的实际期限，请刷新后重新预览。', en: 'The effective period could not be confirmed. Refresh and preview the change again.' },
  'retention.previewChanged': { zh: '预览已过期，或数据、期限已变化。请重新预览后确认。', en: 'The preview expired, or the data or policy changed. Preview again before saving.' },
  'retention.sourceMissing': { zh: '该来源已不可用，请返回列表刷新。', en: 'This source is no longer available. Return to the list and refresh.' },
  'retention.saving': { zh: '正在保存保留期限…', en: 'Saving retention settings…' },
  'retention.saved': { zh: '保留期限已保存。', en: 'Retention settings saved.' },
  'retention.saveUnconfirmed': { zh: '暂时无法确认保存结果。输入已保留，请先核对当前设置。', en: 'The save result is unconfirmed. Your input is retained; check the current settings first.' },
  'retention.check': { zh: '检查保存结果', en: 'Check save result' },
  'retention.checking': { zh: '正在核对当前设置…', en: 'Checking current settings…' },
  'retention.checkFailed': { zh: '暂时无法读取当前设置，保存结果仍未确认。请重试检查。', en: 'Current settings could not be read. The save result remains unconfirmed; check again.' },
  'retention.currentMatches': { zh: '已确认当前设置与本次提交一致。', en: 'Current settings match what you submitted.' },
  'retention.pendingSubmission': { zh: '此前提交结果仍未确认。取消后续预览不会撤销已提交的请求。', en: 'The earlier submission is still unconfirmed. Cancelling a later preview does not undo a submitted request.' },
  'retention.currentWithDraft': { zh: '已确认当前设置为「{period}」。新的输入尚未保存。', en: 'Current settings are {period}. Your newer input has not been saved.' },
  'retention.currentDifferent': { zh: '当前读取的设置为「{period}」。输入已保留，可重新预览后再确认。', en: 'Current settings: {period}. Your input is retained; preview again before saving.' },
  'retention.impact': {
    zh: '影响 {sources} 个来源，当前可清理 {count} 条，已保护 {protected} 条。',
    en: 'Affects {sources} sources. {count} items are currently eligible and {protected} are protected.',
  },
  'retention.irreversible': {
    zh: '期限从首次采集时间起算。启用后将定期永久删除到期条目，以及无人引用的本地附件。',
    en: 'The period starts at first collection. Expired items and unreferenced local attachments will be permanently deleted in background batches.',
  },
  'retention.keep': {
    zh: '保存后将保留全部内容。',
    en: 'All content will be kept after saving.',
  },
  'retention.confirm': { zh: '确认保存', en: 'Confirm and save' },
  'retention.lastRun': {
    zh: '最近检查 {time}，所有来源共清理 {count} 条。',
    en: 'Last checked {time}. Removed {count} items across all sources.',
  },
  'retention.pendingMedia': {
    zh: '{count} 个附件等待引用解除或重试回收。',
    en: '{count} media files await release or cleanup retry.',
  },
  'storage.refresh': { zh: '刷新', en: 'Refresh' },
  'storage.measuring': { zh: '统计中…', en: 'Measuring…' },
  'storage.failed': {
    zh: '存储信息读取失败，请刷新重试。',
    en: 'Unable to read storage information. Refresh to retry.',
  },
  'storage.volume': {
    zh: '媒体目录所在磁盘',
    en: 'Disk containing media files',
  },
  'storage.available': {
    zh: '可用 / 共 {size}',
    en: 'available / {size} total',
  },
  'storage.unknownVolume': {
    zh: '暂未获取磁盘余量',
    en: 'Disk space is unavailable',
  },
  'storage.blocked': {
    zh: '新媒体保存已暂停',
    en: 'Saving new media is paused',
  },
  'storage.freeMore': {
    zh: '至少再腾出 {size} 即可恢复。',
    en: 'Free at least {size} to resume.',
  },
  'storage.freeFiles': {
    zh: '磁盘已无法创建新文件。清理文件后可恢复。',
    en: 'No new files can be created. Remove files to resume.',
  },
  'storage.writeFailed': {
    zh: '媒体磁盘空间不足。释放空间后重试。',
    en: 'Insufficient media disk space. Free some space and retry.',
  },
  'storage.name': { zh: '名称', en: 'Name' },
  'storage.search': { zh: '搜索数据源名称', en: 'Search source names' },
  'storage.sourceHint': { zh: '选择来源，查看占用明细或调整保留期限。', en: 'Open a source to inspect its storage or change its retention.' },
  'storage.count': { zh: '条数', en: 'Items' },
  'storage.size': { zh: '数据大小（估算）', en: 'Estimated data size' },
  'storage.data': { zh: '条目数据（估算）', en: 'Estimated item data' },
  'storage.media': { zh: '本地媒体', en: 'Local media' },
  'storage.sort': { zh: '存储排序', en: 'Sort storage' },
  'storage.sortSize': { zh: '大小从大到小', en: 'Largest first' },
  'storage.sortCount': { zh: '条数从多到少', en: 'Most items first' },
  'storage.back': { zh: '返回列表', en: 'Back to sources' },
  'storage.updated': { zh: '统计于 {time}', en: 'Measured {time}' },
  'storage.large': { zh: '大文件', en: 'Large files' },
  'storage.noFiles': {
    zh: '此来源暂无本地媒体。',
    en: 'This source has no local media.',
  },
  'storage.unlinked': { zh: '尚未关联条目', en: 'No linked item' },
  'storage.preview': { zh: '预览清理', en: 'Preview cleanup' },
  'storage.previewItem': {
    zh: '预览清理「{title}」',
    en: 'Preview cleanup for “{title}”',
  },
  'storage.previewChanged': {
    zh: '清理影响已变化，请重新打开预览。',
    en: 'The cleanup impact changed. Open the preview again.',
  },
  'storage.protected': {
    zh: '该条目仍被工作流或主题使用，已保护。',
    en: 'A workflow or topic still uses this item, so it is protected.',
  },
  'storage.reclaim': {
    zh: '预计释放媒体空间 {size}',
    en: 'Estimated media space freed: {size}',
  },
  'proxy.title': { zh: '网络代理', en: 'Network proxy' },
  'proxy.label': { zh: '代理 URL', en: 'Proxy URL' },
  'proxy.hint': {
    zh: '支持 <code>http://</code>、<code>https://</code>、<code>socks5://</code>，可包含用户名和密码。保存后只对开启“通过代理”的数据源生效。',
    en: 'Supports <code>http://</code>, <code>https://</code> and <code>socks5://</code>, optionally with a user name and password. Applies only to sources with "Via proxy" enabled.',
  },
  'proxy.save': { zh: '保存代理', en: 'Save proxy' },
  'proxy.saving': { zh: '正在保存…', en: 'Saving…' },
  'proxy.clear': { zh: '移除已保存代理', en: 'Remove saved proxy' },
  'proxy.env': { zh: '已配置 · 服务器默认', en: 'Configured · server default' },
  'proxy.db': { zh: '已配置 · 自定义', en: 'Configured · custom' },
  'proxy.unconfigured': { zh: '未配置', en: 'Not configured' },
  'proxy.savedPlaceholder': {
    zh: '已保存认证信息；输入完整 URL 可替换',
    en: 'Credentials saved; enter a full URL to replace them',
  },
  'proxy.reading': { zh: '读取代理配置…', en: 'Loading proxy config…' },
  'proxy.current': {
    zh: '当前代理：<code>{url}</code>',
    en: 'Current proxy: <code>{url}</code>',
  },
  'proxy.credKept': {
    zh: '（认证信息已加密保留）',
    en: ' (credentials kept encrypted)',
  },
  'proxy.envNote': {
    zh: '当前使用服务器默认代理；保存后优先使用此处设置。',
    en: 'Using the server default proxy. Saving here takes precedence.',
  },
  'proxy.overwriteNote': {
    zh: '保存新地址会替换当前代理；移除后恢复服务器默认设置。',
    en: 'Saving replaces the current proxy. Removing it restores the server default.',
  },
  'proxy.noneNote': {
    zh: '尚未配置代理。开启“通过代理”的来源需要先保存可用地址。',
    en: 'No proxy configured. Save a working address before enabling "Via proxy" on a source.',
  },
  'proxy.invalid': { zh: '请输入代理 URL', en: 'Enter a proxy URL' },
  'proxy.enterPlaceholder': {
    zh: 'http://127.0.0.1:7890',
    en: 'http://127.0.0.1:7890',
  },

  'llm.title': { zh: 'AI 模型', en: 'AI models' },
  'llm.add': { zh: '添加来源', en: 'Add provider' },
  'llm.edit': { zh: '编辑', en: 'Edit' },
  'llm.editNamed': { zh: '编辑 {name}', en: 'Edit {name}' },
  'llm.editModel': { zh: '编辑来源', en: 'Edit provider' },
  'llm.current': { zh: '日常模型', en: 'Everyday model' },
  'llm.activate': { zh: '设为日常', en: 'Use as everyday' },
  'llm.activateNamed': {
    zh: '将 {name} 设为当前模型',
    en: 'Set {name} as current model',
  },
  'llm.verifyAssigned': { zh: '验证模型', en: 'Verify model' },
  'llm.selectBeforeTest': {
    zh: '请先选择来源和具体模型。',
    en: 'Choose a provider and model first.',
  },
  'llm.sourcesTitle': { zh: '模型来源', en: 'Providers' },
  'llm.providerLabel': { zh: '选择来源', en: 'Provider' },
  'llm.pickModelHint': {
    zh: '选择或输入模型 ID',
    en: 'Choose or enter model ID',
  },
  'llm.saveSource': { zh: '保存来源', en: 'Save provider' },
  'llm.generalModelId': { zh: '日常使用的模型', en: 'Everyday model ID' },
  'llm.advancedModelId': { zh: '高能力使用的模型', en: 'Advanced model ID' },
  'llm.sharedConnectionHint': {
    zh: '不同用途可选择同一连接下的不同模型，共用已有密钥、协议与代理设置，无需重复配置。模型支持手动输入。',
    en: 'Model assignments can use different models from one connection, sharing its key, protocol and proxy. Model IDs can also be entered manually.',
  },
  'llm.routingCatalogManual': {
    zh: '部分连接的模型列表暂不可用，可以手动填写模型 ID。',
    en: 'A connection model list is unavailable; enter a model ID manually.',
  },
  'llm.general': { zh: '日常模型', en: 'Everyday model' },
  'llm.advancedModel': { zh: '高能力模型', en: 'Advanced model' },
  'llm.followGeneral': { zh: '跟随日常模型', en: 'Follow everyday model' },
  'llm.routingHint': {
    zh: '常规调用默认使用日常模型；复杂调用按声明使用高能力模型。未单独配置高能力模型时跟随日常模型。保存后对后续调用生效。',
    en: 'Routine calls use everyday; complex calls declare advanced needs. Unbound advanced follows everyday. Saving affects subsequent calls.',
  },
  'llm.routingRules': {
    zh: '为个别任务指定模型',
    en: 'Choose models for individual tasks',
  },
  'llm.rulesHint': {
    zh: '默认自动选择。只有想固定某个任务的模型时才需设置，保存后生效。',
    en: 'Usually unnecessary. Choose here when a task should always use an everyday or advanced model, or ask AI to adjust it.',
  },
  'llm.rulesEmpty': {
    zh: '当前所有任务都由平台自动分配模型。',
    en: 'All tasks currently follow automatic model assignment.',
  },
  'llm.ruleTask': { zh: '哪个任务', en: 'Task or feature' },
  'llm.ruleStep': { zh: '应用范围', en: 'Apply to' },
  'llm.chooseTask': {
    zh: '选择一个任务或功能',
    en: 'Choose a task or feature',
  },
  'llm.wholeTask': { zh: '整个任务', en: 'Whole task' },
  'llm.commonFunctions': { zh: '平台功能', en: 'Platform features' },
  'llm.platformWorkflows': {
    zh: '平台通用处理',
    en: 'Shared platform processing',
  },
  'llm.exampleWorkflows': { zh: '示例与验收', en: 'Examples and checks' },
  'llm.otherWorkflows': { zh: '其他任务', en: 'Other tasks' },
  'llm.taskSettingsLocation': {
    zh: '需要单独设置时，请打开对应任务的详情，在“使用模型”中调整。这里仅汇总已有设置。',
    en: 'Adjust models in the task details. This section summarizes existing overrides.',
  },
  'llm.topicWorkflows': { zh: '专题 · {name}', en: 'Topic · {name}' },
  'llm.myTasks': { zh: '我的任务', en: 'My tasks' },
  'llm.targetChat': { zh: 'AI 对话', en: 'AI chat' },
  'llm.targetResearch': { zh: '来源研究', en: 'Source research' },
  'llm.targetRepair': { zh: '来源修复', en: 'Source repair' },
  'llm.targetAllTasks': { zh: '全部处理任务', en: 'All processing tasks' },
  'llm.autoAssignment': { zh: '由平台自动选择', en: 'Automatic' },
  'llm.ruleChooseHint': {
    zh: '先选择任务，再选择希望它使用的模型。',
    en: 'Choose a task, then its model.',
  },
  'llm.aiManagedUsage': {
    zh: 'AI 对话设置的其他用途',
    en: 'Other usage configured through AI',
  },
  'llm.unavailableTask': { zh: '已不可用的任务', en: 'Unavailable task' },
  'llm.unavailableStep': { zh: '已不可用的步骤', en: 'Unavailable step' },
  'llm.savedStep': { zh: '已保存的步骤', en: 'Saved step' },
  'llm.savedModel': { zh: '此前指定的模型', en: 'Previously specified model' },
  'llm.ruleLoadFailed': {
    zh: '任务列表暂时无法读取，请重试；已有设置会保留。',
    en: 'Cannot load tasks. Retry; existing settings are preserved.',
  },
  'llm.stepLoadFailed': {
    zh: '步骤暂时无法读取，已有设置会保留。可稍后重新选择此任务。',
    en: 'Cannot load steps. Existing settings are preserved; reselect this task to retry.',
  },
  'llm.duplicateRule': {
    zh: '同一个任务或步骤只需要设置一次，请合并重复设置。',
    en: 'Use one setting per task or step; remove the duplicate.',
  },
  'llm.ruleModel': { zh: '使用模型', en: 'Model selection' },
  'llm.addRule': { zh: '添加任务设置', en: 'Add task setting' },
  'llm.removeRule': { zh: '恢复自动分配', en: 'Restore automatic' },
  'llm.saveRouting': { zh: '保存模型分配', en: 'Save model routing' },
  'llm.routingSaved': { zh: '模型分配已保存', en: 'Model routing saved' },
  'llm.emptyHint': {
    zh: '先添加来源并配置服务地址和凭据，再在上方选择日常与高能力模型。',
    en: 'Add a model with an endpoint and model ID to start chatting.',
  },
  'llm.incomplete': { zh: '待配置', en: 'Setup required' },
  'llm.incompleteModel': {
    zh: '未完成的模型配置',
    en: 'Incomplete model setup',
  },
  'llm.backToList': { zh: '返回模型设置', en: 'Back to model settings' },
  'llm.nameLabel': { zh: '来源名称（选填）', en: 'Provider name (optional)' },
  'llm.namePlaceholder': {
    zh: '如「我的模型服务」或「备用来源」',
    en: 'For example, My model provider',
  },
  'llm.retry': { zh: '重新加载', en: 'Reload' },
  'llm.savingProfile': { zh: '正在保存来源…', en: 'Saving provider…' },
  'llm.profileSaved': { zh: '已保存「{name}」', en: 'Saved “{name}”' },
  'llm.switched': { zh: '已切换到「{name}」', en: 'Switched to “{name}”' },
  'llm.switching': { zh: '正在切换模型…', en: 'Switching models…' },
  'llm.discardDraft': {
    zh: '放弃此模型尚未保存的修改？',
    en: 'Discard unsaved changes to this model?',
  },
  'llm.delete': { zh: '删除来源', en: 'Delete provider' },
  'llm.deleteTitle': { zh: '删除「{name}」？', en: 'Delete “{name}”?' },
  'llm.deleteHint': {
    zh: '此来源的连接配置和已保存的 API Key 将被删除。',
    en: 'This removes the model’s connection settings and saved API key.',
  },
  'llm.deleteActiveHint': {
    zh: '此来源的配置和 API Key 将被删除。请选择接替的来源，再确认其模型分配。',
    en: 'This removes the connection settings and API key. Choose the model to use for new requests.',
  },
  'llm.deleteLastHint': {
    zh: '此模型的配置和 API Key 将被删除。添加新模型后可继续使用对话，任务、专题发现和修复需要重新启用。',
    en: 'This removes the connection settings and API key. Add a model to resume chat, and re-enable tasks, discovery, and repairs that use AI.',
  },
  'llm.replacement': { zh: '接替的模型', en: 'Replacement model' },
  'llm.selectReplacement': { zh: '请选择模型', en: 'Select a model' },
  'llm.deleteConfirm': { zh: '确认删除', en: 'Confirm deletion' },
  'llm.deleted': { zh: '已删除「{name}」', en: 'Deleted “{name}”' },
  'llm.deletedAndSwitched': {
    zh: '已删除模型并切换到「{name}」',
    en: 'Model deleted. Switched to “{name}”.',
  },
  'llm.connectionTitle': { zh: '连接配置', en: 'Connection' },
  'llm.configureConnection': { zh: '填写服务地址', en: 'Enter an endpoint' },
  'llm.proxyOn': { zh: '代理', en: 'Proxy' },
  'llm.adapter': { zh: '模型适配器', en: 'Model adapter' },
  'llm.adapterHint': { zh: '适配器会转换此连接的请求和回复。可让 AI 按接口文档创建或修复。连接异常时可在此取消绑定。', en: 'Adapters transform requests and replies. Ask AI to create or repair one from API documentation. Detach it here to recover a connection.' },
  'llm.followAdapter': {zh:'跟随协议默认设置',en:'Follow protocol default'},
  'llm.noAdapter': { zh: '直接使用所选协议', en: 'Use the selected protocol directly' },
  'llm.adapterMissing': { zh: '已不可用，请重新选择', en: 'Unavailable, choose again' },
  'llm.protocolLabel': { zh: '调用协议', en: 'API protocol' },
  'llm.endpointLabel': {
    zh: '服务地址（Endpoint）',
    en: 'API endpoint',
  },
  'llm.modelLabel': { zh: '模型 ID', en: 'Model ID' },
  'llm.modelPlaceholder': {
    zh: '搜索或输入模型 ID',
    en: 'Search or enter a model ID',
  },
  'llm.chooseModel': { zh: '选择模型', en: 'Choose model' },
  'llm.useCustomModel': { zh: '使用「{model}」', en: 'Use “{model}”' },
  'llm.refreshModels': { zh: '刷新列表', en: 'Refresh list' },
  'llm.catalogIdle': {
    zh: '填写连接后加载模型。',
    en: 'Set up a connection to load models.',
  },
  'llm.catalogManual': {
    zh: '可以直接输入模型 ID。',
    en: 'You can enter a model ID.',
  },
  'llm.catalogLoading': {
    zh: '正在从此连接获取模型…',
    en: 'Fetching models from this connection…',
  },
  'llm.catalogCount': {
    zh: '{count} 个模型可选，也可直接输入 ID。',
    en: '{count} models available. You can also enter an ID.',
  },
  'llm.catalogEmpty': {
    zh: '此连接返回了空列表，可以手动填写模型 ID。',
    en: 'This connection returned an empty list. You can enter a model ID manually.',
  },
  'llm.catalogAuth': {
    zh: '服务拒绝了模型列表请求，请检查 API Key 或权限。也可以手动填写模型 ID。',
    en: 'Model list access was denied. Check the key or permissions, or enter a model ID.',
  },
  'llm.catalogUnsupported': {
    zh: '此连接未提供可读取的模型列表，请手动填写模型 ID。',
    en: 'This connection has no readable model list. Enter a model ID manually.',
  },
  'llm.catalogProxy': {
    zh: '请先在「网络代理」中配置代理地址。',
    en: 'Set an address under Network proxy first.',
  },
  'llm.catalogUnavailable': {
    zh: '暂时无法获取模型列表。可以刷新，或手动填写模型 ID。',
    en: 'The model list is unavailable. Refresh or enter a model ID manually.',
  },
  'llm.moreModels': {
    zh: '继续输入关键词查看更多匹配项。',
    en: 'Narrow the search to see more matches.',
  },
  'llm.noMatchingModels': { zh: '没有匹配的模型。', en: 'No matching models.' },
  'llm.contextLabel': {
    zh: '上下文窗口（tokens）',
    en: 'Context window (tokens)',
  },
  'llm.contextManual': {
    zh: '手动设置上下文窗口',
    en: 'Set a context window manually',
  },
  'llm.contextManualSummary': { zh: '上下文 · 手动', en: 'Context · Manual' },
  'llm.contextAutoSummary': { zh: '上下文 · 自动', en: 'Context · Auto' },
  'llm.contextDefault': {
    zh: '自动 · 使用平台默认预算。需要指定窗口时，可开启手动设置。',
    en: 'Auto · Uses the platform budget. Enable manual override to set an exact window.',
  },
  'llm.contextEstimate': {
    zh: '自动 · 约 {window} tokens（OpenRouter 参考，匹配 {id}）',
    en: 'Auto · about {window} tokens (OpenRouter estimate, matched {id})',
  },
  'llm.contextManualHint': {
    zh: '输入此模型的实际 token 窗口，用于保留和压缩对话历史。关闭手动设置即可恢复自动。',
    en: 'Enter this model’s token window for history retention and compaction. Turn off the override to use Auto.',
  },
  'llm.advanced': { zh: '高级设置', en: 'Advanced settings' },
  'llm.timeoutLabel': { zh: '请求超时（秒）', en: 'Request timeout (seconds)' },
  'llm.keyLabel': { zh: 'API Key', en: 'API key' },
  'llm.keyPlaceholderSaved': {
    zh: '已保存，留空保持不变',
    en: 'Saved; leave blank to keep it',
  },
  'llm.keyPlaceholderNew': {
    zh: '填写 OpenAI 兼容 API Key',
    en: 'Enter an OpenAI-compatible API key',
  },
  'llm.keyHint': {
    zh: '留空沿用此模型的密钥。更换服务时，请输入新密钥或清除旧密钥。',
    en: 'Leave blank to keep this model’s saved key. For a different service, enter a new key or clear the saved one.',
  },
  'llm.keyOptional': {
    zh: '服务无需身份验证时可以留空。',
    en: 'Leave blank if the service does not require authentication.',
  },
  'llm.keyRemovalPending': { zh: '保存后清除', en: 'Clears on save' },
  'llm.keyClearHint': {
    zh: '测试会使用无密钥的连接。保存后将清除此模型的 API Key。',
    en: 'Tests use the connection without the key. Saving clears this model’s API key.',
  },
  'llm.undoKeyClear': { zh: '撤销清除', en: 'Undo removal' },
  'llm.useProxyLabel': {
    zh: '通过代理访问 AI 模型',
    en: 'Use a proxy for AI models',
  },
  'llm.enableLabel': { zh: '启用 AI 修复', en: 'Enable AI repair' },
  'llm.autoRepairLabel': {
    zh: '连续失败后自动修复',
    en: 'Auto repair after recurring failures',
  },
  'llm.verifySave': { zh: '验证并保存', en: 'Verify and save' },
  'llm.saveOnly': { zh: '直接保存', en: 'Save without testing' },
  'llm.verifiedSaved': {
    zh: '已验证并保存 {model} · {latency} ms',
    en: 'Verified and saved {model} · {latency} ms',
  },
  'llm.verifyFailed': {
    zh: '验证失败，配置尚未保存。',
    en: 'Verification failed. Settings were not saved.',
  },
  'llm.savingVerified': { zh: '验证通过，正在保存…', en: 'Verified. Saving…' },
  'llm.verifiedSaveFailed': {
    zh: '验证通过，保存失败。',
    en: 'Verification passed, but saving failed.',
  },
  'llm.saveBusy': {
    zh: '正在保存其他设置，请稍后重试。',
    en: 'Other settings are being saved. Try again shortly.',
  },
  'llm.saveRepair': { zh: '保存修复设置', en: 'Save repair settings' },
  'llm.test': { zh: '测试连接与工具', en: 'Test connection and tools' },
  'llm.testBasic': { zh: '仅测试文本', en: 'Test text only' },
  'llm.testing': {
    zh: '正在用当前配置测试…',
    en: 'Testing with the current settings…',
  },
  'llm.testBasicSuccess': {
    zh: '文本测试通过 · {model} · {latency} ms',
    en: 'Text test passed · {model} · {latency} ms',
  },
  'llm.testToolsSuccess': {
    zh: '连接成功 · 多步工具调用通过 · {model} · {latency} ms',
    en: 'Connected · Multi-step tools passed · {model} · {latency} ms',
  },
  'llm.testBasicFailure': { zh: '文本测试失败。', en: 'Text test failed.' },
  'llm.testToolsFailure': {
    zh: '连接测试失败。',
    en: 'Connection test failed.',
  },
  'llm.clearKey': { zh: '清除 API Key', en: 'Clear API key' },
  'llm.modelEmpty': {
    zh: '先添加一个模型来源',
    en: 'Add a provider to get started',
  },

  'repair.cardTitle': {
    zh: '数据源 AI 修复',
    en: 'Source AI repair',
  },
  'repair.retentionDays': {
    zh: '自动修复记录保留天数',
    en: 'Automatic repair retention (days)',
  },
  'repair.retentionHint': {
    zh: '默认 30 天。系统按修复完成时间定期永久删除过期的自动修复记录和完整对话。',
    en: 'Default: 30 days. Expired automatic repair records and their full transcripts are permanently deleted based on completion time.',
  },
  'repair.cardHint': {
    zh: '修复使用“AI 模型”中已保存的配置。开启后可手动修复数据源，也可选择在连续失败后自动修复。',
    en: 'Repair uses your saved AI model. Enable manual repair and optionally repair sources after recurring failures.',
  },
  'settings.unsaved': { zh: '有未保存的修改', en: 'Unsaved changes' },
  'auth.searchShort': { zh: '搜索网站或账号', en: 'Search sites or accounts' },
  'auth.searchPlaceholder': {
    zh: '搜索网站、账号、备注或数据源',
    en: 'Search sites, accounts, remarks or sources',
  },
  'auth.filterLabel': { zh: '筛选账号状态', en: 'Filter account status' },
  'auth.columnSite': { zh: '网站', en: 'Website' },
  'auth.columnAccount': { zh: '账号与状态', en: 'Account & status' },
  'auth.columnCredentials': { zh: '登录凭据', en: 'Credentials' },
  'auth.columnSources': { zh: '关联数据源', en: 'Linked sources' },
  'auth.columnActions': { zh: '操作', en: 'Actions' },
  'auth.filterAll': { zh: '全部状态', en: 'All statuses' },
  'auth.filterAttention': { zh: '需要登录', en: 'Needs sign-in' },
  'auth.noResults': { zh: '没有找到匹配的账号', en: 'No matching accounts' },
  'auth.noResultsHint': {
    zh: '试试其他关键词，或清除筛选条件。',
    en: 'Try a different search or clear the filters.',
  },
  'auth.clearFilters': { zh: '清除筛选', en: 'Clear filters' },
  'auth.emptyTitle': { zh: '还没有接入网站', en: 'No connected sites yet' },
  'auth.connectSite': { zh: '在 AI 对话中接入网站', en: 'Connect a site in AI chat' },
  'auth.sourceCount': {
    zh: '关联 {count} 个数据源',
    en: '{count} linked sources',
  },
  'auth.addedAt': { zh: '添加于 {time}', en: 'Added {time}' },
  'auth.checkedAt': { zh: '最近验证 {time}', en: 'Last checked {time}' },
  'auth.resultCount': {
    zh: '找到 {count} 条登录记录',
    en: '{count} sign-in records found',
  },
  'auth.manage': { zh: '管理', en: 'Manage' },
  'auth.manageAccount': { zh: '管理 {name}', en: 'Manage {name}' },
  'auth.chooseMethodHint': {
    zh: '选择一种登录方式，完成后账号将显示在此网站下。',
    en: 'Choose a sign-in method. Your account will appear under this site.',
  },
  'auth.continue': { zh: '继续', en: 'Continue' },
  'auth.identityUnknown': { zh: '账号未识别', en: 'Account unidentified' },
  'auth.identityUnknownHint': {
    zh: '尚未确认属于哪个账号；这不代表凭据失效，也不会自动与其他记录合并。',
    en: 'Account identity is unknown. This does not mean the credentials are invalid; records are not automatically merged.',
  },
  'login.identityUnknown': {
    zh: '账号身份尚未识别。本次凭据独立保存，不会自动与其他登录记录合并。',
    en: 'Account identity is unknown. These credentials are saved separately and are not automatically merged with other sign-ins.',
  },
  'auth.verifiedUsername': { zh: '网站用户名：', en: 'Site username: ' },
  'auth.saveRemark': { zh: '保存备注', en: 'Save remark' },
  'auth.remarkSaved': { zh: '备注已保存', en: 'Remark saved' },
  'auth.discardRemark': { zh: '关闭或离开会清除未保存的备注，是否继续？', en: 'Leaving will discard the unsaved remark. Continue?' },
  'auth.pendingRemarkClose': { zh: '备注保存请求仍在处理。关闭不会撤销请求，请稍后核对结果。是否继续？', en: 'The remark save is still being processed. Closing does not undo it; check the result later. Continue?' },
  'auth.unconfirmedRemarkClose': { zh: '备注保存结果尚未确认。关闭会清除当前草稿，请稍后核对已保存的备注。是否继续？', en: 'The remark save result is unconfirmed. Closing clears this draft; check the saved remark later. Continue?' },
  'auth.remarkUnconfirmed': { zh: '保存结果尚未确认，输入已保留。请先核对已保存备注，再决定是否重试。', en: 'The save result is unconfirmed. Your input is retained. Check the saved remark before deciding whether to retry.' },
  'auth.checkRemark': { zh: '核对已保存备注', en: 'Check saved remark' },
  'auth.checkingRemark': { zh: '正在核对已保存备注…', en: 'Checking the saved remark…' },
  'auth.checkedRemark': { zh: '当前已保存的备注：{label}', en: 'Currently saved remark: {label}' },
  'auth.remarkReadFailed': { zh: '暂时无法读取已保存备注，输入已保留，请稍后重新核对。', en: 'The saved remark could not be read. Your input is retained; check again shortly.' },
  'auth.linkedSources': {
    zh: '关联的数据源（{count}）',
    en: 'Linked sources ({count})',
  },
  'auth.sourcesHint': {
    zh: '这些数据源正在使用此账号。点击数据源可查看并更换关联账号。',
    en: 'These sources use this account. Open a source to review or change its account.',
  },
  'auth.deleteLocalHint': {
    zh: '移除此处保存的账号和凭据。',
    en: 'Remove this saved account and its credentials.',
  },
  'login.retry': { zh: '重试登录', en: 'Try again' },
  'login.recoverStart': { zh: '读取登录状态', en: 'Check login status' },
  'login.startUnconfirmedTitle': {
    zh: '登录创建结果待确认',
    en: 'Sign-in creation unconfirmed',
  },
  'login.startFresh': { zh: '重新发起登录', en: 'Start a new sign-in' },
  'login.startUnconfirmed': {
    zh: '暂时无法确认登录是否已创建。读取本次登录状态后可继续。',
    en: 'The sign-in creation is unconfirmed. Check this request to continue.',
  },
  'login.startUnavailable': {
    zh: '原登录请求已不可用。请先检查账号列表，确认已保存的授权，再重新开始。',
    en: 'The original sign-in request is unavailable. Check saved accounts and authorizations before starting again.',
  },
  'login.startFailed': {
    zh: '暂时无法开始登录',
    en: 'Could not start sign-in',
  },
  'login.showCredential': { zh: '显示内容', en: 'Show value' },
  'login.hideCredential': { zh: '隐藏内容', en: 'Hide value' },
  'login.return': { zh: '返回账号列表', en: 'Back to accounts' },
  'login.securityNote': {
    zh: '凭据会加密保存，可在账号详情中查看遮盖后的预览。',
    en: 'Credentials are stored encrypted. Masked previews are available in account details.',
  },
  'auth.saving': { zh: '保存中…', en: 'Saving…' },
  'auth.deleting': { zh: '删除中…', en: 'Deleting…' },
  'toast.repairSaved': { zh: '修复设置已保存', en: 'Repair settings saved' },

  'auth.connection': { zh: '登录连接', en: 'Login connection' },
  'auth.chooseConnection': {
    zh: '选择登录账号',
    en: 'Choose a login connection',
  },
  'auth.unbound': { zh: '尚未绑定', en: 'Not bound' },
  'auth.cancel': { zh: '取消', en: 'Cancel' },
  'auth.connectionHint': {
    zh: '重新登录一次即可更新所有关联来源。更换账号前会试采，失败保留原设置。新增账号请前往系统设置。',
    en: 'Sign in again once to update all linked sources. Account changes are tested first; failed checks keep the original settings. Add accounts in Settings.',
  },
  'auth.requirementHint': {
    zh: '{count} 个数据源尚未选择账号。登录后，请在对应数据源中关联账号。',
    en: '{count} sources need a login connection. Set up a login and select an account in each source.',
  },
  'auth.siteSummary': {
    zh: '{sites} 个网站 · {accounts} 条登录记录 · {verified} 个已登录',
    en: '{sites} sites · {accounts} sign-in records · {verified} signed in',
  },
  'auth.pendingAccount': { zh: '待登录账号', en: 'Account awaiting sign-in' },
  'auth.unnamedAccount': { zh: '登录账号', en: 'Saved account' },
  'auth.usernameUnknown': {
    zh: '未获取到用户名，可添加备注区分',
    en: 'Username unavailable; add a remark to identify this account',
  },
  'auth.remark': { zh: '备注：', en: 'Remark: ' },
  'auth.remarkLabel': { zh: '账号备注', en: 'Account remark' },
  'auth.remarkHint': {
    zh: '仅修改平台中的备注，不会更改网站用户名或登录凭据。',
    en: 'Changes only the local remark, leaving the site username and credentials intact.',
  },
  'auth.rename': { zh: '修改备注', en: 'Edit remark' },
  'auth.deleteAccount': { zh: '删除账号', en: 'Delete account' },
  'auth.deleteHint': {
    zh: '此账号正在被数据源使用，解除关联后可删除。',
    en: 'This account is used by sources. Unbind them before deleting it.',
  },
  'auth.inUse': { zh: '正在使用此账号：{sources}', en: 'Used by: {sources}' },
  'auth.confirmDelete': {
    zh: '将从 OmniWeaver 中移除“{name}”及其保存的登录凭据，此操作无法撤销。之后可重新登录添加；网站上的账号不会被注销。',
    en: 'Remove “{name}” and its saved credentials from OmniWeaver? This cannot be undone. You can sign in again later; your account on the website will remain.',
  },
  'auth.deleted': { zh: '账号已删除', en: 'Account deleted' },
  'auth.noAccounts': {
    zh: '还没有登录账号，点击下方“新增登录”添加。',
    en: 'No accounts yet. Add a sign-in below.',
  },
  'auth.noCredentials': { zh: '尚未保存登录凭据', en: 'No credentials saved' },
  'auth.addLogin': { zh: '新增登录', en: 'Add sign-in' },
  'auth.chooseApplication': { zh: '选择应用', en: 'Choose app' },
  'auth.authorizeAccount': { zh: '授权账号', en: 'Authorize account' },
  'auth.newApplication': { zh: '添加其他应用…', en: 'Add another app…' },
  'auth.reuseApplicationHint': {
    zh: '复用应用配置，接下来授权本次登录的账号。其他账号的授权不会改变。',
    en: 'Reuse this app and authorize your account next. Existing accounts stay unchanged.',
  },
  'auth.linkedApplication': { zh: '授权使用的应用', en: 'Authorization app' },
  'auth.accountApplicationHint': {
    zh: '此账号通过以上应用授权，平台自动维护可续期的令牌。使用其他应用时，请通过“新增登录”建立新的授权。',
    en: 'This account authorizes through this app. Renewable tokens are maintained automatically. Add a sign-in to authorize with another app.',
  },
  'content.document': { zh: '文章 / 文档', en: 'Document' },
  'content.message': { zh: '聊天消息', en: 'Messages' },
  'content.record': { zh: '结构化记录', en: 'Record' },
  'content.defaultKind': { zh: '默认内容类型', en: 'Default content kind' },
  'content.unknownSender': { zh: '未知发送者', en: 'Unknown sender' },
  'content.noBody': { zh: '暂无正文', en: 'No content available' },
  'content.deleted': { zh: '此消息已撤回', en: 'This message was deleted' },
  'content.image': { zh: '消息图片', en: 'Content image' },
  'content.previewImage': { zh: '查看大图', en: 'Preview image' },
  'content.openImage': { zh: '打开原图', en: 'Open original image' },
  'content.previousImage': { zh: '上一张图片', en: 'Previous image' },
  'content.nextImage': { zh: '下一张图片', en: 'Next image' },
  'content.attachment': { zh: '附件', en: 'Attachment' },
  'content.details': { zh: '详情', en: 'Details' },
  'content.messageDetails': { zh: '查看消息详情', en: 'View message details' },
  'content.reply': { zh: '引用消息', en: 'Quoted message' },
  'content.loadEarlier': { zh: '加载更早的消息', en: 'Load earlier messages' },
  'content.messages': { zh: '群消息', en: 'Messages' },
  'content.readingTable': { zh: '正文表格', en: 'Content table' },
  'content.preformatted': { zh: '预格式化文本', en: 'Preformatted text' },
  'auth.configureApplication': {
    zh: '配置应用',
    en: 'Configure app',
  },
  'auth.configureApplicationHint': {
    zh: '填写本次登录使用的应用凭证，保存后继续授权账号。',
    en: 'Enter the app credentials for this sign-in, then save to authorize your account.',
  },
  'auth.applicationSetupHint': {
    zh: '先选择本次登录使用的应用，再授权用户账号。可以复用已有应用，也可以添加自己的应用。',
    en: 'Choose an app for this sign-in, then authorize your account. Reuse a saved app or add your own.',
  },
  'auth.setupFirst': {
    zh: '首次使用请先填写应用凭证，再授权登录。',
    en: 'Enter application credentials before adding your first sign-in.',
  },
  'auth.openAppConsole': {
    zh: '打开应用开发者后台',
    en: 'Open developer console',
  },
  'auth.applicationCredentials': {
    zh: '应用凭证',
    en: 'Application credentials',
  },
  'auth.secretRetained': {
    zh: '已保存，留空保留',
    en: 'Saved; leave blank to keep',
  },
  'auth.enterAppSecret': {
    zh: '填写开发者后台的 App Secret',
    en: 'Enter the App Secret from your developer console',
  },
  'auth.applicationSecretHint': {
    zh: '应用密钥加密保存在当前平台服务器，保存后不回显。每个用户账号仍需单独授权。',
    en: 'The secret is encrypted on this platform server and is never returned. Each user account still authorizes separately.',
  },
  'auth.saveAndLogin': { zh: '保存并继续登录', en: 'Save and sign in' },
  'auth.loadingApplication': {
    zh: '正在读取应用配置…',
    en: 'Loading application settings…',
  },
  'auth.setupSavedRefreshFailed': {
    zh: '应用配置已保存，但账号列表暂时无法刷新。重试只会重新读取列表，无需再次保存或填写密钥。',
    en: 'App settings are saved, but the account list could not refresh. Retry reloads the list; no need to save or enter the secret again.',
  },
  'auth.viewErrorCode': { zh: '查看错误代码', en: 'View error code' },
  'auth.setupReadFailed': { zh: '暂时无法读取应用配置，请重新加载后再继续。', en: 'Could not load app settings. Reload to continue.' },
  'auth.setupInvalid': { zh: '应用配置未通过校验。请检查填写内容后重试，当前输入已保留。', en: 'App settings did not pass validation. Check the fields and retry; your input is retained.' },
  'auth.setupChanged': { zh: '登录配置已更新。当前输入已保留，请返回账号设置，重新打开并核对后再保存。', en: 'Sign-in settings changed. Your input is retained. Return to account settings and reopen the form before saving.' },
  'auth.setupSecretRequired': { zh: '应用配置需要 App Secret。请核对应用密钥后重试，当前输入已保留。', en: 'An App Secret is required. Check the app secret and retry; your input is retained.' },
  'auth.setupMaskedSecret': { zh: '不能使用掩码或占位文字作为密钥。请填写真实的 App Secret 后重试。', en: 'A masked value or placeholder cannot be used as a secret. Enter the actual App Secret and retry.' },
  'auth.setupSaveUnconfirmed': { zh: '应用配置的保存结果暂时无法确认。当前输入已保留，请核对配置后再决定是否重试。', en: 'The app save result could not be confirmed. Your input is retained; check the settings before retrying.' },
  'auth.setupSavedRefreshing': { zh: '应用配置已保存，正在刷新账号列表…', en: 'App settings are saved. Refreshing the account list…' },
  'auth.refreshingAccounts': { zh: '刷新账号列表中…', en: 'Refreshing accounts…' },
  'auth.retryAndContinue': { zh: '重试并继续', en: 'Retry and continue' },
  'auth.closeSetup': { zh: '关闭', en: 'Close' },
  'auth.setupFailed': {
    zh: '接入配置未完成，请重试',
    en: 'Integration setup failed; please retry',
  },
  'auth.setupRequired': {
    zh: '此网站尚未配置可用的登录方式，可请 AI 完成配置。',
    en: 'No sign-in method is configured for this site. Ask the AI to set it up.',
  },
  'auth.expiresAt': { zh: '有效期至 {time}', en: 'Expires {time}' },
  'auth.title': { zh: '登录与凭据', en: 'Logins & credentials' },
  'auth.hint': {
    zh: '在每个网站下管理所有账号，查看登录状态和凭据，或新增登录。',
    en: 'Manage every account per site, review credentials and status, or add another sign-in.',
  },
  'auth.method': { zh: '登录方式', en: 'Sign-in method' },
  'auth.signIn': { zh: '登录', en: 'Sign in' },
  'auth.relogin': { zh: '重新登录', en: 'Sign in again' },
  'auth.unavailable': { zh: '暂不可用', en: 'Unavailable' },
  'auth.unavailableMethods': {
    zh: '查看不可用的登录方式',
    en: 'View unavailable sign-in methods',
  },
  'auth.retry': { zh: '重新加载', en: 'Reload' },
  'auth.reading': { zh: '读取登录状态…', en: 'Loading login status…' },
  'auth.checking': { zh: '检查中…', en: 'Checking…' },
  'auth.loggedIn': { zh: '已登录', en: 'Signed in' },
  'auth.savedShort': { zh: '已保存 · 未验证', en: 'Saved · Unverified' },
  'auth.expired': { zh: '已过期', en: 'Expired' },
  'auth.invalid': { zh: '异常', en: 'Problem' },
  'auth.notLoggedIn': { zh: '未登录', en: 'Not signed in' },
  'auth.nameJoin': { zh: '、', en: ', ' },
  'auth.noSources': { zh: '未关联数据源', en: 'No linked sources' },
  'auth.sourcesOf': { zh: '来源：{sources}', en: 'Sources: {sources}' },
  'auth.save': { zh: '保存', en: 'Save' },
  'auth.empty': {
    zh: '尚未配置网站登录，可通过 AI 接入网站后管理账号。',
    en: 'No site sign-ins configured. Ask the AI to connect a site to get started.',
  },

  'authError.missingSecret': {
    zh: '缺少凭据，请按下方说明填写',
    en: 'Missing secret; fill it in using the guidance below',
  },
  'authError.expired': {
    zh: '登录已失效，请重新登录',
    en: 'Login expired; sign in again',
  },
  'authError.invalidFormat': {
    zh: '凭据格式无法识别，请按教程重新复制',
    en: 'The credential format was not recognized; copy it again using the guide',
  },
  'authError.cookieFormat': {
    zh: 'Cookie 格式无法识别，请重新复制登录 Cookie',
    en: 'The cookie format was not recognized; copy the login cookie again',
  },
  'authError.masked': {
    zh: '这是遮盖后的预览，请填写真实凭据',
    en: 'That is a masked preview; enter the real credential',
  },
  'authError.unverified': {
    zh: '凭据尚未验证',
    en: 'Credentials not verified yet',
  },
  'authError.lastFailed': {
    zh: '凭据检查失败，请重新登录',
    en: 'The credential check failed; sign in again',
  },

  'nav.applications': { zh: '应用', en: 'Apps' },
  'nav.installed': { zh: '已安装', en: 'Installed' },
  'nav.marketplace': { zh: '应用商店', en: 'Marketplace' },
  'settings.title': { zh: '系统设置', en: 'Settings' },
  'settings.sections': { zh: '设置分类', en: 'Settings sections' },
  'language.settings': { zh: '平台语言', en: 'Platform language' },
  'language.default': { zh: '默认语言', en: 'Default language' },
  'language.defaultHint': {
    zh: '用于工作台和 AI 对话，也是内容翻译的默认目标语言。',
    en: 'Used for the workbench and AI chat, and as the default translation target.',
  },
  'language.save': { zh: '保存语言', en: 'Save language' },
  'language.saving': { zh: '正在保存语言…', en: 'Saving language…' },
  'language.apply': { zh: '应用到当前页面', en: 'Apply to this page' },
  'language.check': { zh: '核对语言设置', en: 'Check language setting' },
  'language.checking': { zh: '正在核对…', en: 'Checking…' },
  'language.applied': { zh: '当前语言设置已生效', en: 'The language setting is up to date' },
  'language.discardChanges': {
    zh: '切换语言会刷新页面。未保存的输入将丢失，已提交的操作不会被撤销。是否继续？',
    en: 'Changing language reloads the page. Unsaved input will be lost; submitted operations are not undone. Continue?',
  },
  'language.reloadDeferred': {
    zh: '默认语言已更新，当前操作仍保留。可在“平台语言”中刷新后应用新语言。',
    en: 'The default language has changed. Your work is retained; apply it from Platform language when ready.',
  },
  'language.saveUnconfirmed': {
    zh: '未能确认语言更新。当前输入仍保留，请稍后重试。',
    en: 'The language update could not be confirmed. Your input is retained; try again later.',
  },
  'language.checkUnconfirmed': {
    zh: '本次核对仍未能确认语言更新。输入仍保留，可稍后核对或重新保存。',
    en: 'This check could not confirm the update. Your input is retained; check again or save explicitly.',
  },
  'translation.enable': {
    zh: '自动翻译采集到的文档',
    en: 'Automatically translate collected documents',
  },
  'translation.task': { zh: '翻译任务', en: 'Translation task' },
  'translation.chooseTask': {
    zh: '选择采集触发任务',
    en: 'Choose a collection-triggered task',
  },
  'translation.tasksLoadFailed': {
    zh: '翻译任务列表暂时无法读取，已保留现有选择。请重新加载。',
    en: 'Translation tasks could not load. Your current selection is retained. Reload to retry.',
  },
  'translation.taskUnavailable': {
    zh: '已绑定任务不可用',
    en: 'Bound task unavailable',
  },
  'translation.hint': {
    zh: '仅处理文档类内容，译文使用平台语言。选择已启用的工作流，触发范围由工作流决定。原文会保留。',
    en: 'Only documents are translated into the platform language. Choose an enabled workflow to control when it runs. Originals are retained.',
  },
  'translation.save': { zh: '保存翻译设置', en: 'Save translation setting' },
  'translation.saved': {
    zh: '翻译设置已保存',
    en: 'Translation setting saved',
  },
  'translation.saveFailed': {
    zh: '翻译设置保存失败',
    en: 'Failed to save the translation setting',
  },
  'translation.translated': { zh: 'AI 译文', en: 'AI translation' },
  'translation.excerpt': {
    zh: 'AI 节选译文 · 超长文章仅翻译前部，全文请查看原文',
    en: 'AI excerpt translation · Open the original for the complete article',
  },
  'translation.original': { zh: '原文', en: 'Original' },
  'translation.showOriginal': {
    zh: '查看采集原文',
    en: 'Show collected original',
  },
  'translation.showTranslation': {
    zh: '查看 AI 译文',
    en: 'Show AI translation',
  },
  'errors.loadSettings': {
    zh: '读取设置失败',
    en: 'Failed to load settings',
  },
  'errors.loadLlm': {
    zh: '读取 AI 配置失败',
    en: 'Failed to load AI config',
  },
  'errors.loadAuth': {
    zh: '读取登录状态失败',
    en: 'Failed to load login status',
  },
  'errors.serviceUnavailable': {
    zh: '服务暂时不可用',
    en: 'Service temporarily unavailable',
  },
  'errors.requestFailed': {
    zh: '请求失败 {status}',
    en: 'Request failed ({status})',
  },
  'errors.loadFailed': { zh: '加载失败', en: 'Load failed' },

  'login.label': { zh: '登录', en: 'Sign-in' },
  'login.opening': { zh: '正在打开登录页面…', en: 'Opening the login page…' },
  'login.openingHint': {
    zh: '加载网站登录页面可能需要几秒。',
    en: 'The site may take a few seconds to load.',
  },
  'login.closeAria': { zh: '关闭登录', en: 'Close sign-in' },
  'login.verified': {
    zh: '登录成功，凭据已验证。',
    en: 'Signed in; credentials verified.',
  },
  'login.savedResult': {
    zh: '凭据已保存，尚未验证。',
    en: 'Credentials saved; not verified yet.',
  },
  'login.validating': {
    zh: '正在验证登录状态…',
    en: 'Validating login…',
  },
  'login.pollFailed': {
    zh: '暂时无法获取登录状态，正在重试。已填写的内容会保留。',
    en: 'Unable to check sign-in status. Retrying; your input is preserved.',
  },
  'login.incomplete': { zh: '登录未完成', en: 'Sign-in incomplete' },
  'login.interactionUpdated': {
    zh: '登录页面已更新，请根据当前页面重新操作。',
    en: 'Sign-in has updated. Review the current page and try again.',
  },
  'login.sessionUnavailable': {
    zh: '这次登录会话已失效，请在账号授权中重新发起登录。',
    en: 'This sign-in session has ended. Start a new sign-in in Account authorization.',
  },
  'login.activeSession': {
    zh: '当前登录会话发起于 {time}。可继续当前流程，或停止后重新登录。',
    en: 'This sign-in started at {time}. Continue it or stop it and start again.',
  },
  'login.restartSession': { zh: '停止并重新登录', en: 'Stop and start again' },
  'login.recovery': { zh: '登录遇到问题？', en: 'Trouble signing in?' },
  'login.stopSession': { zh: '停止此会话', en: 'Stop this session' },
  'login.done': { zh: '完成', en: 'Done' },
  'login.qrAlt': { zh: '登录二维码', en: 'Login QR code' },

  'config.closeAria': { zh: '关闭', en: 'Close' },
  'config.browser': { zh: '采集浏览器', en: 'Collection browser' },
  'config.browserUnselected': { zh: '未指定', en: 'Unspecified' },
  'config.scheduleGroup': { zh: '采集错峰组', en: 'Collection schedule group' },
  'config.scheduleGroupHint': { zh: '轮询来源默认按站点错峰。共享请求额度的来源可填写同一个组名。清空后恢复自动分组。', en: 'Polling sources are staggered by site. Use the same group name for sources sharing an upstream request limit. Clear this field to restore automatic assignment.' },
  'detail.scheduleGroup': { zh: '错峰组', en: 'Schedule group' },
  'config.hint': {
    zh: '配置保存在来源 config 中；SDK 采集器会读取这些选项。',
    en: 'Config stored on the source; SDK collectors read these options.',
  },
  'config.jsonLabel': { zh: 'config JSON', en: 'config JSON' },
  'config.save': { zh: '保存配置', en: 'Save config' },
  'config.saving': { zh: '正在保存配置…', en: 'Saving config…' },
  'config.readFailed': { zh: '暂时无法读取配置。请重试，也可以关闭后稍后再打开。', en: 'Config could not be loaded. Retry here, or close and reopen later.' },
  'config.objectRequired': { zh: 'config JSON 必须是 JSON 对象。输入已保留，请检查后再保存。', en: 'config JSON must be a JSON object. Your input is retained; check it before saving.' },
  'config.dependenciesInvalid': { zh: '依赖配置必须是“包名 → 版本字符串”的 JSON 对象，版本请使用引号。输入已保留。', en: 'Dependencies must map package names to quoted version strings. Your input is retained.' },
  'config.invalid': { zh: '配置未通过校验，输入已保留。请核对字段内容后再保存。', en: 'Config validation did not pass. Your input is retained; check the fields before saving again.' },
  'config.tooLarge': { zh: '配置内容超出请求限制，输入已保留。请缩小内容后再保存。', en: 'The config exceeds the request limit. Your input is retained; reduce its size before saving again.' },
  'config.discard': { zh: '关闭会清除未保存的配置，是否继续？', en: 'Closing discards the unsaved configuration. Continue?' },
  'config.pendingClose': { zh: '配置保存请求仍在处理。关闭不会撤销请求，请稍后重新打开核对结果。是否关闭？', en: 'The config save is still being processed. Closing does not undo it; reopen later to check the result. Close now?' },
  'config.unconfirmedClose': { zh: '配置保存结果尚未确认。关闭会清除当前草稿，请先核对或稍后重新打开检查。是否关闭？', en: 'The config save result is unconfirmed. Closing clears this draft; check the saved config now or reopen later. Close now?' },
  'config.unconfirmed': { zh: '保存结果尚未确认，输入已保留。请先核对已保存配置，再决定是否重试。', en: 'The save result is unconfirmed. Your input is retained. Check the saved config before deciding whether to retry.' },
  'config.reviewSaved': { zh: '在新标签页打开来源，核对已保存配置', en: 'Open the source in a new tab to check saved config' },
  'config.busy': { zh: '来源正在处理其他操作，请稍后再保存。输入已保留。', en: 'Another operation is using this source. Your input is retained; try saving again shortly.' },
  'config.notFound': { zh: '此来源已不可用，输入已保留。请核对来源后再继续。', en: 'This source is unavailable. Your input is retained; review the source before continuing.' },
  'config.savedRefreshFailed': { zh: '「{name}」的配置已保存，但列表暂时无法刷新。可重试读取，无需再次保存。', en: 'Config for “{name}” is saved, but the list could not refresh. Retry loading; no need to save again.' },
  cancel: { zh: '取消', en: 'Cancel' },

  'conv.deleteAction': { zh: '删除', en: 'Delete' },
  'conv.deleteConfirm': {
    zh: '永久删除会话“{title}”？全部消息、执行过程和会话摘要将一并删除，无法恢复。',
    en: 'Permanently delete "{title}"? All messages, execution traces and conversation summaries will be deleted. This cannot be undone.',
  },
  'conv.deleteRunning': {
    zh: '会话仍在运行，请停止生成或等待结束后再删除',
    en: 'Stop generation or wait for this conversation to finish before deleting it',
  },
  'conv.deleted': {
    zh: '\u5bf9\u8bdd\u5df2\u5220\u9664',
    en: 'Conversation deleted',
  },
  'conv.deleteFailed': {
    zh: '\u5220\u9664\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5',
    en: 'Delete failed, please retry',
  },
  'conv.empty': { zh: '还没有对话', en: 'No conversations yet' },
  'conv.groupChat': { zh: '会话历史', en: 'Chat history' },
  'conv.emptyRepair': {
    zh: '暂无自动修复记录',
    en: 'No automatic repairs yet',
  },
  'conv.groupRepair': { zh: '自动修复', en: 'Automatic repairs' },
  'conv.untitled': { zh: '未命名对话', en: 'Untitled conversation' },
  'conv.recordCount': { zh: '{count} 条记录', en: '{count} records' },
  'conv.listAria': { zh: '对话列表', en: 'Conversation list' },
  'conv.repairFailure': { zh: '来源失败', en: 'Source failure' },
  'conv.repairOutcome': { zh: '结论', en: 'Outcome' },
  'conv.repairDiagnosis': { zh: '诊断', en: 'Diagnosis' },
  'conv.repairSaved': {
    zh: '来源修改已保存。',
    en: 'Source changes have been saved.',
  },
  'conv.repairNotSaved': {
    zh: '未保存修复代码。',
    en: 'Repaired code has not been saved.',
  },
  'conv.repairRun': { zh: '验证运行', en: 'Verification run' },
  'conv.repairOutcomeCandidate': {
    zh: '已生成候选修复',
    en: 'Candidate fix generated',
  },
  'conv.repairOutcomeNeedsUser': {
    zh: '尚未恢复 · 有待处理事项',
    en: 'Not restored · Action required',
  },
  'conv.repairOutcomeUnfixable': {
    zh: '无法自动修复',
    en: 'Cannot be fixed automatically',
  },

  'chat.loadEarlier': { zh: '加载更早消息', en: 'Load earlier messages' },
  'chat.loadingEarlier': { zh: '正在加载更早消息…', en: 'Loading earlier messages…' },
  'chat.earlierLoaded': { zh: '更早消息已加载', en: 'Earlier messages loaded' },
  'chat.earlierFailed': { zh: '暂时无法读取更早消息，请重试。当前内容和草稿已保留。', en: 'Earlier messages could not be loaded. Try again; current content and drafts are retained.' },
  'chat.historyStart': { zh: '已到达会话开头', en: 'Start of conversation' },
  'chat.loadedCost': { zh: '已加载消息 ↑{input} ↓{output}', en: 'Loaded messages ↑{input} ↓{output}' },
  'chat.newChat': { zh: '新对话', en: 'New chat' },
  'chat.inputAria': { zh: '给 AI 发消息', en: 'Message the AI' },
  'chat.send': { zh: '发送', en: 'Send' },
  'chat.stop': { zh: '停止', en: 'Stop' },
  'chat.pending': { zh: '正在连接模型…', en: 'Connecting to the model…' },
  'chat.transcript': { zh: '对话内容', en: 'Conversation content' },
  'chat.checkingSaved': { zh: '正在核对已保存的请求记录…', en: 'Checking the saved request…' },
  'chat.cancelCheck': { zh: '取消核对', en: 'Cancel check' },
  'chat.checkAgain': { zh: '重新核对', en: 'Check again' },
  'chat.savedCheckFailed': { zh: '暂时无法核对请求记录。本次没有重新提交，原内容与草稿已保留，请重新核对。', en: 'The saved request could not be checked. Nothing was resubmitted; your content and draft are retained. Check again.' },
  'chat.checkCancelled': { zh: '已取消核对，原请求和草稿已保留；需要时可重新核对。', en: 'Check cancelled. Your request and draft are retained; check again when ready.' },
  'chat.checkScopeChanged': { zh: '已离开本次请求的上下文，没有继续执行。返回后可重新核对。', en: 'The request context changed, so execution did not continue. Return to check again.' },
  'chat.otherRequestRunning': { zh: '此会话仍在处理另一条请求，当前请求尚未重新提交。请稍后重新核对。', en: 'Another request is still running in this conversation. This request was not resubmitted; check again shortly.' },
  'chat.followingSaved': { zh: '这条请求仍在服务端处理，已保存的记录会自动更新。', en: 'This request is still running on the server. Saved progress will update automatically.' },
  'chat.retry': { zh: '重试', en: 'Retry' },
  'chat.connectionInterrupted': { zh: '连接中断，尚未确认本次请求的结果。重试会核对同一条请求；已完成的结果不会重新执行。', en: 'Connection interrupted. The result is unconfirmed. Retry checks this request; a completed result will be shown without running it again.' },
  'chat.savedReadFailed': { zh: '本次请求已有保存记录，但暂时无法读取结果。请重新读取，无需再次发送。', en: 'This request has a saved record, but its result could not be loaded. Read it again without resending.' },
  'chat.readSavedAgain': { zh: '重新读取已保存结果', en: 'Read saved result again' },
  'chat.configureModel': { zh: '配置 AI 模型', en: 'Configure AI model' },
  'chat.jumpBottom': { zh: '回到底部', en: 'Back to bottom' },
  'chat.cost': {
    zh: '本会话 ↑{input} ↓{output}',
    en: 'This conversation ↑{input} ↓{output}',
  },
  'chat.repairPrompt': {
    zh: '本次修复使用的 Prompt',
    en: 'Prompt used for this repair',
  },
  'chat.repairPromptMeta': {
    zh: '系统 {system} 字符 · 用户 {user} 字符',
    en: 'System {system} chars · User {user} chars',
  },
  'chat.repairPromptTools': {
    zh: '可用研究工具',
    en: 'Available research tools',
  },
  'chat.repairPromptSystem': { zh: 'System Prompt', en: 'System prompt' },
  'chat.repairPromptUser': { zh: 'User Prompt', en: 'User prompt' },
  'chat.repairNote': {
    zh: '自动修复记录为只读，修复请从数据源页面发起。',
    en: 'Auto-repair records are read-only; start repairs from the source page.',
  },
  'chat.you': { zh: '你', en: 'You' },
  'chat.metaAborted': { zh: '已停止', en: 'stopped' },
  'chat.metaFailed': { zh: '失败', en: 'failed' },
  'chat.failedNoReason': {
    zh: '生成失败，未记录失败原因',
    en: 'Generation failed; no reason was recorded',
  },
  'chat.noText': {
    zh: '模型没有返回文本。',
    en: 'The model returned no text.',
  },
  'chat.copy': { zh: '复制', en: 'Copy' },
  'chat.copyAria': { zh: '复制代码', en: 'Copy code' },
  'chat.copied': { zh: '已复制', en: 'Copied' },
  'login.changeMethod': { zh: '更换登录方式', en: 'Change sign-in method' },
  'login.copyCode': { zh: '复制代码', en: 'Copy code' },
  'login.codeCopied': { zh: '已复制', en: 'Copied' },
  'login.copyCodeManual': { zh: '已选中，请手动复制', en: 'Selected; copy manually' },

  'tool.running': { zh: '运行中', en: 'Running' },
  'tool.input': { zh: '参数', en: 'Input' },
  'tool.output': { zh: '结果', en: 'Output' },
  'tool.error': { zh: '错误', en: 'Error' },
  'usage.settingsTitle': { zh: 'AI 用量', en: 'AI usage' },
  'usage.inputTitle': {
    zh: '输入 token（本次所有模型步骤合计）',
    en: 'Input tokens (across all model steps)',
  },
  'usage.outputTitle': { zh: '输出 token', en: 'Output tokens' },
  'usage.cacheTitle': {
    zh: '命中缓存的输入 token',
    en: 'Input tokens served from cache',
  },
  'usage.cache': { zh: '缓存', en: 'Cache' },
  'usage.cacheSuffix': { zh: ' · 缓存 {tokens}', en: ' · cache {tokens}' },
  'reasoning.label': { zh: '思考', en: 'Reasoning' },
  'activity.reasoningCount': {
    zh: '{count} 段思考',
    en: '{count} reasoning steps',
  },
  'activity.toolCount': { zh: '{count} 个工具', en: '{count} tool calls' },
  'activity.errorCount': { zh: '{count} 个失败', en: '{count} errors' },
  'activity.stopped': { zh: '已停止', en: 'Stopped' },
  'activity.hasFailure': { zh: '有失败', en: 'With errors' },
  'activity.completed': { zh: '已完成', en: 'Completed' },
  'activity.titleTool': { zh: '执行过程', en: 'Activity' },
  'activity.titleThought': { zh: '思考过程', en: 'Thought process' },

  'safeJson.truncated': { zh: '… 已截断', en: '… truncated' },

  'article.header': { zh: '采集内容', en: 'Collected content' },
  'article.closeAria': { zh: '关闭详情', en: 'Close details' },
  'article.publishedAt': { zh: '发布于 {time}', en: 'Published {time}' },
  'article.summaryHeading': { zh: '概述', en: 'Summary' },
  'article.summaryOnly': {
    zh: '当前仅采集到来源概述，完整报道请查看原文。',
    en: 'Only the source summary was collected; read the original for the full story.',
  },
  'article.readOriginal': { zh: '阅读原文', en: 'Read original' },
  'article.noBodyYet': {
    zh: '尚未采集正文',
    en: 'Body not collected yet',
  },
  'article.noText': { zh: '暂无文字内容', en: 'No text content' },
  'article.firstSeen': { zh: '首次采集', en: 'First collected' },
  'article.lastSeen': { zh: '最近采集', en: 'Last collected' },
  'article.externalId': { zh: '来源条目标识', en: 'Source item ID' },
  'article.structured': { zh: '采集信息与完整记录', en: 'Collection info & full record' },
  'itemDelete.action': { zh: '删除', en: 'Delete' },
  'itemActions.label': { zh: '更多操作', en: 'More actions' },
  'itemActions.forItem': {
    zh: '「{title}」的更多操作',
    en: 'More actions for “{title}”',
  },
  'itemDelete.title': { zh: '删除这条内容？', en: 'Delete this item?' },
  'itemDelete.hint': {
    zh: '删除内容及其独用的本地附件，以后跳过此条。',
    en: 'Delete the content and its unshared local attachments, and skip it in future collections.',
  },
  'itemDelete.pending': { zh: '删除中…', en: 'Deleting…' },
  'itemDelete.deleted': { zh: '已删除', en: 'Item deleted' },
  'itemDelete.mediaFailed': {
    zh: '内容已删除，部分附件等待回收。',
    en: 'Item deleted. Some attachments are awaiting cleanup.',
  },
  'itemDelete.busy': {
    zh: '来源正在运行，结束后可再试。',
    en: 'Try again when the source finishes running.',
  },
  'itemDelete.history': { zh: '删除记录', en: 'Deleted items' },
  'itemDelete.empty': { zh: '暂无删除记录', en: 'No deleted items' },
  'itemDelete.allow': { zh: '允许重新采集', en: 'Allow recollection' },
  'itemDelete.allowed': { zh: '已允许重新采集', en: 'Recollection allowed' },
  'itemDelete.retry': { zh: '重试', en: 'Retry' },

  'secrets.header': { zh: '来源凭据', en: 'Source secrets' },
  'secrets.closeAria': { zh: '关闭凭据', en: 'Close secrets' },
  'secrets.heading': { zh: '{name} 的凭据', en: 'Secrets for {name}' },
  'secrets.defaultName': { zh: '来源', en: 'the source' },
  'secrets.intro': {
    zh: '网站登录请使用“登录连接”关联账号，并通过重新登录统一更新凭据。这里仅管理来源独立使用的其他凭据，不会随账号重新登录而更新，也不能覆盖关联账号管理的凭据。所有值仅在服务端加密保存。',
    en: 'Use Login connection to link an account and sign in again to update shared credentials. This form manages other source-specific secrets; they do not update when an account signs in again and cannot override account-managed credentials. Values are encrypted on the server.',
  },
  'secrets.nameLabel': { zh: '名称', en: 'Name' },
  'secrets.namePlaceholder': {
    zh: '例如 github_token',
    en: 'e.g. github_token',
  },
  'secrets.valueLabel': { zh: '值', en: 'Value' },
  'secrets.valuePlaceholder': {
    zh: '粘贴 Token 或 cookies JSON；保存后不会再次显示',
    en: 'Paste a token or cookies JSON; it is never shown again after saving',
  },
  'secrets.save': { zh: '保存凭据', en: 'Save secret' },
  'secrets.savedHeading': { zh: '已保存', en: 'Saved' },
  'secrets.reading': { zh: '正在读取…', en: 'Loading…' },
  'secrets.delete': { zh: '删除', en: 'Delete' },
  'secrets.empty': { zh: '尚未保存凭据。', en: 'No secrets saved yet.' },

  'confirm.deleteSource': {
    zh: '确定删除来源「{name}」？\n\n此来源的采集内容、运行记录和专属凭据将永久删除。关联工作流会保留，并停止接收此来源的内容。',
    en: 'Delete source "{name}"?\n\nIts collected content, run records, and source-specific secrets will be permanently deleted. Related workflows will stay in place and stop receiving content from this source.',
  },

  'reason.viewLog': { zh: '请查看运行记录', en: 'see the run log' },

  'toast.configSaved': { zh: '采集配置已保存 · {name}', en: 'Collection config saved · {name}' },
  'toast.configFailed': {
    zh: '配置保存失败',
    en: 'Failed to save the config',
  },
  'toast.loginStartFailed': {
    zh: '登录启动失败',
    en: 'Failed to start sign-in',
  },
  'toast.loggedIn': { zh: '已登录', en: 'Signed in' },
  'toast.loginFailed': { zh: '登录失败', en: 'Sign-in failed' },
  'toast.submitFailed': { zh: '提交失败', en: 'Submit failed' },
  'toast.collectDone': {
    zh: '采集完成，获取 {count} 条内容',
    en: 'Collection finished; {count} items fetched',
  },
  'toast.collectFailedReason': {
    zh: '采集失败：{reason}',
    en: 'Collection failed: {reason}',
  },
  'toast.collectFailed': { zh: '采集失败', en: 'Collection failed' },
  'toast.repairStarted': {
    zh: 'AI 修复已开始，完成后会更新记录',
    en: 'AI repair started; records update when it finishes',
  },
  'toast.repairFailed': { zh: 'AI 修复失败', en: 'AI repair failed' },
  'toast.pausedCollect': {
    zh: '已暂停自动采集，已采集的内容会保留',
    en: 'Auto collection paused; collected content is kept',
  },
  'toast.enabledCollect': {
    zh: '已开启自动采集',
    en: 'Auto collection enabled',
  },
  'toast.updateFailed': { zh: '更新失败', en: 'Update failed' },
  'toast.sourceDeleted': {
    zh: '已删除来源：{name}',
    en: 'Source deleted: {name}',
  },
  'toast.deleteFailed': { zh: '删除失败', en: 'Delete failed' },
  'toast.proxyEnabled': {
    zh: '该来源已启用代理',
    en: 'Proxy enabled for this source',
  },
  'toast.proxyDisabled': {
    zh: '该来源已关闭代理',
    en: 'Proxy disabled for this source',
  },
  'toast.proxyUpdateFailed': {
    zh: '代理设置更新失败',
    en: 'Failed to update the proxy setting',
  },
  'toast.proxySaveFailed': {
    zh: '代理配置保存失败',
    en: 'Failed to save the proxy config',
  },
  'toast.proxySaved': { zh: '代理配置已保存', en: 'Proxy config saved' },
  'toast.proxyCleared': {
    zh: '已移除保存的代理配置',
    en: 'Saved proxy settings removed',
  },
  'toast.llmSaveFailed': {
    zh: 'AI 配置保存失败',
    en: 'Failed to save the AI config',
  },
  'toast.testFailed': { zh: '连接测试失败', en: 'Connection test failed' },
  'toast.secretLoaded': { zh: '凭据加载失败', en: 'Failed to load secrets' },
  'toast.secretSaved': {
    zh: '凭据 {name} 已加密保存',
    en: 'Secret {name} stored encrypted',
  },
  'toast.secretSaveFailed': {
    zh: '凭据保存失败',
    en: 'Failed to save the secret',
  },
  'toast.secretDeleted': {
    zh: '凭据 {name} 已删除',
    en: 'Secret {name} deleted',
  },
  'toast.secretDeleteFailed': {
    zh: '凭据删除失败',
    en: 'Failed to delete the secret',
  },
  'chat.streamError': { zh: 'AI 请求失败', en: 'AI request failed' },
  'chat.noAnswerError': {
    zh: 'AI 没有返回内容',
    en: 'The AI returned no content',
  },
  'chat.stoppedGenerating': { zh: '已停止生成。', en: 'Generation stopped.' },
};

type ToolLabel={title:string;progress?:Entry;discoveryStep?:Entry};
let toolLabels:Record<string,ToolLabel>={};
export function setToolLabels(labels:Record<string,ToolLabel>={}){
  toolLabels=labels;
}
export function toolLabel(name:string,step=false){
  if(!Object.hasOwn(toolLabels,name))return undefined;
  const entry=toolLabels[name];
  return (step ? entry.discoveryStep?.[current] : undefined) ?? entry.progress?.[current] ?? entry.title;
}
let current: Lang = 'zh';

export function activeLanguage(): Lang {
  return current;
}

export function setLanguage(lang: Lang): void {
  current = languages.includes(lang) ? lang : 'zh';
  document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
}

export function t(
  key: string,
  params?: Record<string, string | number>,
): string {
  if(key.startsWith('tool.action.')){
    const label=toolLabel(key.slice('tool.action.'.length));
    if(label)return label;
  }
  const entry = dict[key];
  const zh = entry?.zh ?? key;
  const text = current === 'zh' ? zh : (entry?.en ?? zh);
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : match,
  );
}
