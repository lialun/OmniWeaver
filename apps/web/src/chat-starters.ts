import { activeLanguage, t } from './i18n';

type Copy = readonly [zh: string, en: string];
export const chatCopy = ([zh, en]: Copy) => activeLanguage() === 'en' ? en : zh;

const categories = [
  ['featured', ['常用', 'Popular']],
  ['topics', ['专题与发现', 'Topics & discovery']],
  ['sources', ['来源与采集', 'Sources & collection']],
  ['workflows', ['工作流与数据', 'Workflows & data']],
  ['platform', ['平台管理', 'Platform']],
] as const;
export type StarterCategory = (typeof categories)[number][0];

type Starter = {
  id: string;
  category: Exclude<StarterCategory, 'featured'>;
  icon: string;
  title: Copy;
  description: Copy;
  guide: Copy;
  prompt: Copy;
  placeholder: Copy;
  readOnly?: boolean;
};

export const chatStarters: readonly Starter[] = [
  {
    id: 'create-topic', category: 'topics', icon: 'layers',
    title: ['新建专题', 'Create a topic'],
    description: ['从关注的问题出发，组织来源、工作流和内容视图。', 'Turn a new area of interest into sources, workflows and views.'],
    guide: ['告诉我关注什么、给谁看、希望得到什么。我会先澄清目标并检查可复用的来源和任务，再与你确认专题方案。', 'Tell me what to follow, who it is for and what results you need. I will clarify the goal and check reusable sources and tasks before proposing a plan.'],
    prompt: ['我想创建一个专题。\n关注范围：\n使用场景：\n期望结果：', 'I want to create a topic.\nWhat to follow: \nWho it is for and how it will be used: \nExpected results: '],
    placeholder: ['描述你想关注的内容、用途和期望结果…', 'Describe what you want to follow, why, and the results you need…'],
  },
  {
    id: 'edit-topic', category: 'topics', icon: 'edit',
    title: ['修改专题', 'Edit a topic'],
    description: ['调整关注范围、筛选规则、工作流或内容视图。', 'Refine its scope, filtering, workflows or content views.'],
    guide: ['给出专题名称或链接，并说明要改什么、哪些部分需要保留。我会先读取当前配置，指出会受到影响的来源、工作流或视图。', 'Give me the topic name or link, the change you want and what to keep. I will inspect its current configuration and identify affected sources, workflows or views.'],
    prompt: ['请读取并检查这个专题，再给出修改方案，等我确认后再应用。\n专题名称或链接：\n希望修改：\n需要保留：', 'Inspect this topic and propose changes for me to review before applying them.\nTopic name or link: \nWhat to change: \nWhat to keep: '],
    placeholder: ['输入专题名称或链接，以及希望如何调整…', 'Enter a topic name or link and the changes you want…'],
  },
  {
    id: 'discover', category: 'topics', icon: 'globe',
    title: ['发现新来源', 'Discover sources'],
    description: ['围绕一个主题调研并比较候选渠道。', 'Research and compare candidate channels for a topic.'],
    guide: ['说明主题、目标语言或地区、想看的内容，以及已有来源。我会先梳理范围和评估标准，并给出候选来源。', 'Describe the subject, regions or languages, desired content and any existing sources. I will clarify the scope and evaluate candidate sources.'],
    prompt: ['请为下面的主题调研并比较候选来源，先给出调研结果。\n主题：\n语言或地区：\n希望获取的内容：', 'Research and compare candidate sources for this topic and start by sharing your findings.\nTopic: \nLanguages or regions: \nDesired content: '],
    placeholder: ['描述主题和你希望找到的来源…', 'Describe the topic and what kinds of sources you need…'],
  },
  {
    id: 'add-source', category: 'sources', icon: 'globe',
    title: ['接入数据来源', 'Connect a data source'],
    description: ['从网站、订阅源或外部上报开始。', 'Start with a website, feed or external report.'],
    guide: ['给出站点、频道链接或上报场景，并说明需要采集的字段。我会检查现有来源和接入方式，再提出可验证的方案。', 'Give me the site, channel link or reporting scenario and the data you need. I will check existing sources and propose a way to verify the integration.'],
    prompt: ['帮我设计这个来源的接入方案，先检查可复用的来源和实际访问方式。\n来源链接或上报场景：\n需要采集的内容：\n更新频率：', 'Design an integration for this source. Start by checking reuse and how the content can be accessed.\nSource link or reporting scenario: \nData to collect: \nUpdate frequency: '],
    placeholder: ['粘贴来源链接，或描述外部上报场景…', 'Paste a source link or describe the external reporting scenario…'],
  },
  {
    id: 'diagnose', category: 'sources', icon: 'activity',
    title: ['排查采集失败', 'Diagnose collection failures'],
    description: ['检查运行记录、错误和可行的下一步。', 'Inspect runs, errors and possible next steps.'],
    guide: ['给出来源名称、失败时间或错误线索。我会优先查看最近运行和已有修复证据，汇报已查明的情况和建议。', 'Share the source name, failure time or error clues. I will inspect recent runs and repair evidence, then summarize findings and next steps.'],
    prompt: ['请检查采集失败的原因，先汇报证据和建议，等我确认后再修改。\n来源：\n失败时间或错误线索：', 'Diagnose this collection failure and present evidence and recommendations before applying changes.\nSource: \nFailure time or error clues: '],
    placeholder: ['输入来源名称、失败时间或错误线索…', 'Enter a source name, failure time or error clues…'],
  },
  {
    id: 'list-sources', category: 'sources', icon: 'search',
    title: ['列出所有来源', 'List all sources'],
    description: ['查看已接入的来源、运行状态和异常。', 'See connected sources, their status and recent issues.'],
    guide: ['查询当前来源清单，包含每个来源的运行状态。', 'Read the current source inventory and run status.'],
    prompt: ['列出所有来源', 'List all sources'],
    placeholder: ['也可以按名称、类型或采集状态描述查询条件…', 'You can also describe a source name, type or collection status…'],
    readOnly: true,
  },
  {
    id:'create-app', category:'workflows',icon:'layers',
    title:['创建业务应用','Build an application'],
    description:['把一件常做的事变成可重复使用的工具、表单或助手。','Turn a recurring job into a reusable tool, form or assistant.'],
    guide:['举一个实际例子，说明你会填什么、希望看到什么，以及哪些事情不能自动做。我会先检查可复用的功能，用样例测试后再发布。','Describe what you enter, what you expect and what must stay manual. I will check existing tools and test an example before publishing.'],
    prompt:['请帮我创建一个业务应用，先用样例验证。\n我想完成的事\n通常会提供的信息\n期望的结果和一个例子\n需要人工确认的操作\n希望从哪里使用它','Build an application and test it with an example first.\nWhat I need\nWhat I can provide\nExpected result and an example\nActions that need my confirmation\nWhere I want to use it'],
    placeholder:['例如，输入件数就能计算总价，只报价不下单…','For example, calculate a quote from the quantity without placing an order…'],
  },
  {
    id: 'create-workflow', category: 'workflows', icon: 'flow',
    title: ['设计工作流', 'Design a workflow'],
    description: ['把采集结果变成整理、分析或发布步骤。', 'Turn collected information into processing, analysis or publishing steps.'],
    guide: ['告诉我输入从哪里来、要经过哪些处理、最后输出什么，以及如何触发。我会检查可复用任务并给出验证方案。', 'Describe where inputs come from, the processing steps, desired outputs and trigger. I will check reusable tasks and propose how to verify the workflow.'],
    prompt: ['帮我创建工作流。先理解需求、检查已有任务能否复用，然后给出工作流和验证方案。\n输入：\n处理规则：\n输出：\n触发方式：', 'Help me create a workflow. Check existing tasks for reuse, then propose a workflow and verification plan.\nInput: \nProcessing rules: \nOutput: \nTrigger: '],
    placeholder: ['描述工作流的输入、处理规则和期望输出…', 'Describe workflow inputs, processing rules and expected outputs…'],
  },
  {
    id: 'edit-workflow', category: 'workflows', icon: 'edit',
    title: ['调整工作流', 'Edit a workflow'],
    description: ['修改任务步骤、触发条件或输出。', 'Change task steps, triggers or outputs.'],
    guide: ['给出任务名称和要调整的步骤、触发条件或输出。我会先查看任务定义以及它的依赖和消费者。', 'Name the task and the steps, trigger or output you want to change. I will first inspect its definition, dependencies and consumers.'],
    prompt: ['请先检查这个工作流及其依赖，给出变更和验证方案。\n工作流：\n希望修改：\n需要保留：', 'Inspect this workflow and its dependencies first, then propose changes and verification.\nWorkflow: \nWhat to change: \nWhat to keep: '],
    placeholder: ['输入任务名称和希望调整的内容…', 'Enter the workflow name and desired changes…'],
  },
  {
    id: 'query-data', category: 'workflows', icon: 'search',
    title: ['查询数据与运行结果', 'Query data and runs'],
    description: ['从采集条目、任务结果或数据表中查找信息。', 'Find information in collected items, task results or data tables.'],
    guide: ['说明想查的数据、来源或任务、时间范围和输出形式。我会注明结果的出处和时间范围。', 'Tell me what data to find, where to look, the time range and the format you need. I will identify the origin and time range of the results.'],
    prompt: ['请查询并汇总以下内容，注明数据出处和时间范围。\n来源、任务或数据表：\n想了解：\n时间范围：', 'Find and summarize the following, with the data origin and time range.\nSource, task or table: \nQuestion: \nTime range: '],
    placeholder: ['描述要查的数据、时间范围和问题…', 'Describe the data, time range and question…'],
  },
  {
    id: 'connect-model', category: 'platform', icon: 'chat',
    title: ['接入或修复模型', 'Connect or repair a model'],
    description: ['提供接口文档和用途，让 AI 检查连接并适配协议。', 'Use API documentation to check a connection and adapt its format.'],
    guide: ['告诉我服务名称、接口文档和要完成的工作。我会检查已有连接，先用样本验证转换，再测试你需要的能力。密钥只在系统设置里填写。', 'Share the service name, API documentation and the task. I will check existing connections, test transformations with samples and verify the capabilities you need. Enter keys only in Settings.'],
    prompt: ['请帮我接入或修复模型，保留现在可用的连接。\n服务名称或接口文档链接\n想让它完成的工作\n目前遇到的问题（可选）', 'Connect or repair this model and keep my working connection available.\nService name or API documentation link\nWhat I want it to do\nCurrent problem (optional)'],
    placeholder: ['贴入接口文档链接，说明想做什么。请勿粘贴密钥。', 'Share a documentation link and what you need. Keep credentials out of chat.'],
  },
  {
    id: 'remember-method', category: 'platform', icon: 'file',
    title: ['保存常用做法', 'Save a reusable method'],
    description: ['把反复使用的工作步骤保存成技能，需要时调用。', 'Keep recurring instructions as a skill you can use on demand.'],
    guide: ['描述什么时候使用、怎么做和满意的结果。可以给一份去除隐私的样例。我会先核对已有技能，说明哪些任务会受影响。', 'Explain when to use it, the steps and a good result. You may include a sanitized example. I will check existing skills and explain where the change applies.'],
    prompt: ['请把这个做法保存为按需使用的技能。\n什么时候用\n需要做什么\n如何检查结果', 'Save this method as an on-demand skill.\nWhen to use it\nWhat to do\nHow to check the result'],
    placeholder: ['例如，每周整理一次客户反馈，按问题分组并附原文链接…', 'For example, group weekly customer feedback by issue with links to original comments…'],
  },
  {
    id: 'login', category: 'platform', icon: 'key',
    title: ['接入与排查登录', 'Set up or troubleshoot sign-in'],
    description: ['配置网站登录，或检查已有连接和失效原因。', 'Set up site sign-in or check existing connections and failures.'],
    guide: ['告诉我站点名称，以及是首次接入还是已有登录问题。我会检查可复用的登录方式和连接，再给出接入或修复方案。需要验证时，请在登录界面输入凭据。', 'Share the site and whether this is a first connection or an existing sign-in issue. I will check reusable methods and connections before proposing setup or repair. Enter credentials only in the sign-in interface.'],
    prompt: ['请帮助配置或排查以下网站的登录方式，先检查已有接入并说明方案。\n站点：\n首次接入或遇到的问题：', 'Help set up or troubleshoot sign-in for this site. Check existing integrations and explain the plan first.\nSite: \nFirst connection or existing issue: '],
    placeholder: ['输入网站和首次接入或登录问题…', 'Enter the site and setup or sign-in issue…'],
  },
  {
    id: 'usage', category: 'platform', icon: 'activity',
    title: ['分析模型用量', 'Analyze model usage'],
    description: ['查看平台模型请求、用量和异常。', 'Review model requests, usage and errors across the platform.'],
    guide: ['给出时间范围和关注的模块、模型或任务。我会查询实际记录，并说明统计覆盖范围。', 'Specify the time range and the module, model or task. I will query recorded usage and explain what the statistics cover.'],
    prompt: ['请检查平台记录的模型用量，并说明统计覆盖范围。\n时间范围：\n关注的模块、模型或任务：', 'Inspect recorded model usage and explain the statistics coverage.\nTime range: \nModule, model or task: '],
    placeholder: ['输入时间范围和关注的模块、模型或任务…', 'Enter a time range and module, model or task…'],
  },
  {
    id: 'capabilities', category: 'platform', icon: 'settings',
    title: ['查看平台能力', 'Explore platform capabilities'],
    description: ['确认有哪些功能、工具和使用范围。', 'Check available features, tools and their scope.'],
    guide: ['读取当前实例提供的平台能力与工具。', 'Read the features and tools available to this instance.'],
    prompt: ['读取平台能力和可用工具', 'Read platform capabilities and tools'],
    placeholder: ['也可以输入想了解的具体能力…', 'You can also ask about a specific capability…'],
    readOnly: true,
  },
];

const featured = ['create-topic', 'edit-topic', 'add-source', 'diagnose', 'create-workflow', 'list-sources'];

export function renderChatStart(
  starterId: string | undefined,
  category: StarterCategory,
  icon: (name: string) => string,
  escape: (value: unknown) => string,
  enabled: (id:string) => boolean = () => true,
) {
  const available = chatStarters.filter(item => {
    if (item.id === 'discover') return enabled('research');
    if (item.id === 'diagnose') return enabled('repair');
    if (item.category === 'topics') return enabled('topics');
    if (item.category === 'sources') return enabled('collection');
    return true;
  });
  const starter = available.find(({ id }) => id === starterId);
  if (starter) {
    const startingTopic = starter.id === 'create-topic';
    const topicGuides = [
      ['chat.topicClarify', false],
      ['chat.topicReuse', true],
      ['chat.topicPlan', true],
    ] as const;
    return `<section class="chat-start chat-guide" ${startingTopic ? 'data-topic-chat' : ''}>
      <button class="chat-guide-back" type="button" data-chat-clear-starter>${icon('back')}${chatCopy(['所有开始方式', 'All starters'])}</button>
      <span class="chat-start-mark">${icon(starter.icon)}</span>
      <h2>${startingTopic ? t('chat.topicTitle') : chatCopy(starter.title)}</h2>
      <p>${chatCopy(starter.guide)}</p>
      <div class="chat-guide-examples"><strong>${chatCopy(['你可以这样开始', 'Try starting here'])}</strong>
        <div class="chat-guide-options">
          <button type="button" data-chat-template>${icon('file')}${chatCopy(['填入输入模板', 'Fill in a template'])}</button>
          ${startingTopic ? topicGuides.map(([key, send]) => `<button type="button" ${send ? 'data-chat-suggestion' : 'data-chat-example'}="${escape(t(key))}">${t(key)}</button>`).join('') : ''}
        </div>
      </div>
    </section>`;
  }
  const groups = categories.filter(([id]) => id === 'featured' || available.some(item => item.category === id));
  if (!groups.some(([id]) => id === category)) category = 'featured';
  const starters = category === 'featured'
    ? [...featured,'query-data','connect-model','remember-method','capabilities'].flatMap(id => available.filter(item => item.id === id)).slice(0,featured.length)
    : available.filter(item => item.category === category);
  return `<section class="chat-start">
    <span class="chat-start-mark">${icon('sparkles')}</span>
    <h2>${chatCopy(['今天想完成什么？', 'What would you like to do?'])}</h2>
    <p>${chatCopy(['直接提问，或从一个任务开始。', 'Ask a question or choose a task to get started.'])}</p>
    <div class="chat-start-filter" role="group" aria-label="${chatCopy(['任务分类', 'Task categories'])}">
      ${groups.map(([id, label]) => `<button type="button" data-chat-category="${id}" aria-pressed="${id === category}">${chatCopy(label)}</button>`).join('')}
    </div>
    <div class="chat-start-grid">${starters.map(starter => `<button class="chat-starter" type="button" ${starter.readOnly ? `data-chat-suggestion="${escape(chatCopy(starter.prompt))}"` : `data-chat-starter="${starter.id}"`} aria-label="${chatCopy(starter.title)}">
      <span class="chat-starter-icon" data-category="${starter.category}">${icon(starter.icon)}</span><span><strong>${chatCopy(starter.title)}</strong><small>${chatCopy(starter.description)}</small></span>${icon(starter.readOnly ? 'arrow' : 'chevron')}
    </button>`).join('')}</div>
  </section>`;
}


// Load only the summaries explicitly published as starters. The catalog
// may supply labels and descriptions, never markup or auto-send controls.
export async function loadServiceStarters(
 grid:HTMLElement,
 api:<T>(path:string)=>Promise<T>,
 icon:(name:string)=>string,
 offset=0,
) {
 const more=document.createElement('button');
 more.type='button';
 more.className='text-button';
 more.addEventListener('click',()=>{
   more.remove();
   void loadServiceStarters(grid,api,icon,offset);
 });
 try {
   const result=await api<{items:{name:string;title:string;starter:string}[];nextOffset?:number|null}>('/services?starters=1&limit=12&offset='+offset);
   if(!grid.isConnected)return;
   for(const item of result.items){
     if(!/^biz_[a-z][a-z0-9_]{0,58}$/.test(item.name)||!item.starter)continue;
     const card=document.createElement('button');
     card.type='button';
     card.className='chat-starter';
     card.dataset.chatExample=chatCopy([
       '请核对 '+item.name+' 的当前用途和输入，再用它完成下面的工作。\n我的需求',
       'Check the current purpose and inputs of '+item.name+' before using it.\nMy request',
     ]);
     card.innerHTML='<span class="chat-starter-icon" data-category="workflows">'+icon('chat')+'</span><span><strong></strong><small></small></span>'+icon('chevron');
     card.querySelector('strong')!.textContent=item.title;
     card.querySelector('small')!.textContent=item.starter;
     card.setAttribute('aria-label',item.title);
     grid.append(card);
   }
   if(typeof result.nextOffset==='number' && result.nextOffset>offset){
     offset=result.nextOffset;
     more.textContent=chatCopy(['更多业务应用','More applications']);
     grid.append(more);
   }
 } catch {
   if(!grid.isConnected)return;
   more.textContent=chatCopy(['重新加载业务应用','Reload applications']);
   grid.append(more);
 }
}
