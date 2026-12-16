import type { Input, Decision } from '@omniweaver/policy';

export default function template({ section, language }: Input): Decision {
  const en = language === 'en';
  const name = {
    sources: en ? 'Sources' : '数据来源',
    tasks: en ? 'Workflows' : '工作流',
    research: en ? 'Discovery' : '来源发现',
  }[section];
  return {
    name,
    html: `<main>
<header><h1>${name}</h1><button data-workspace-open="${section}">${en ? 'All controls' : '完整管理'}</button></header>
<section data-workspace-list="${section}">
<label>${en ? 'Search by name' : '按名称查找'}<input type="search" data-topic-search></label>
<template><article><button data-workspace-item data-field="name"></button><span data-field="status"></span><span data-field="enabled"></span></article></template>
<footer><button data-topic-previous>${en ? 'Previous' : '上一页'}</button><span data-topic-status></span><button data-topic-next>${en ? 'Next' : '下一页'}</button></footer>
</section></main>`,
    css: `main{max-width:68rem;margin:auto;padding:clamp(12px,4vw,40px)}
header,footer,article,label{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
h1{font-size:1.35rem}label,footer{margin:1rem 0}label{justify-content:flex-start}
button,input,article{border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:10px;padding:10px 14px}
button,input{background:transparent;color:inherit;min-height:44px;max-width:100%;overflow-wrap:anywhere}
button{cursor:pointer}button:disabled{opacity:.5}button:hover:not(:disabled){background:color-mix(in srgb,currentColor 8%,transparent)}
article{margin:.5rem 0}article button{flex:1 1 12rem;text-align:left;font-weight:600;border:0}article span{font-size:.9rem}`,
  };
}
