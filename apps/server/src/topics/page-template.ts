export function pageTemplate({
  section,
  language,
}: {
  section: 'sources' | 'tasks' | 'research';
  language: 'en' | 'zh';
}) {
  const en = language === 'en';
  const name = {
    sources: en ? 'Sources' : '数据来源',
    tasks: en ? 'Workflows' : '工作流',
    research: en ? 'Discovery' : '来源发现',
  }[section];
  const placeholder = en ? 'Search by name' : '按名称查找';
  return {
    name,
    page: {
      entry: section,
      html: `<main><header><h1>${name}</h1><button data-workspace-open="${section}">${en ? 'All controls' : '完整管理'}</button></header>
<section data-workspace-list="${section}">
<label>${placeholder}<input type="search" data-topic-search></label>
<template><article><button data-workspace-item data-field="name"></button><span data-field="status"></span><span data-field="enabled"></span></article></template>
<footer><button data-topic-previous>${en ? 'Previous' : '上一页'}</button><span data-topic-status></span><button data-topic-next>${en ? 'Next' : '下一页'}</button></footer></section></main>`,
      css: `main{padding:clamp(12px,4vw,40px);max-width:68rem;margin:auto}header,footer,article,label{display:flex;align-items:center;flex-wrap:wrap;gap:12px;justify-content:space-between}h1{font-size:1.35rem}label{justify-content:flex-start;margin:1rem 0}button,input{border:1px solid color-mix(in srgb,currentColor 30%,transparent);color:inherit;background:transparent;border-radius:8px;padding:10px 14px;min-height:44px;max-width:100%;overflow-wrap:anywhere}button{cursor:pointer}button:disabled{opacity:.5}article{padding:12px 0;border-top:1px solid color-mix(in srgb,currentColor 20%,transparent)}article button{flex:1 1 12rem;text-align:left;font-weight:600;border:0}article span{font-size:.9rem}button:hover:not(:disabled){background:color-mix(in srgb,currentColor 8%,transparent)}footer{margin-top:14px}`,
    },
    fields: ['id', 'name', 'enabled', 'status', 'startedAt', 'updatedAt'],
    recovery: '#' + section,
  };
}
