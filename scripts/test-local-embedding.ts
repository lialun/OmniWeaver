import assert from 'node:assert/strict';

// The two events in each topic share entities and vocabulary but differ in
// location, date, action or quantity. All articles below are synthetic.
const events = [
  ['滨海市交通局批准北岸至环岛航线每周末增开12班渡轮。',
   '北岸到环岛的渡船周末班次将增加十二班，已获滨海交通部门批准。',
   'Coastal City approved twelve additional weekend ferry trips between North Shore and Ring Island.'],
  ['滨海市就北岸至环岛的渡轮票价上涨公开征求意见。',
   '北岸到环岛渡船拟涨价，滨海市向公众征求反馈。',
   'Coastal City opened a public consultation on raising ferry fares between North Shore and Ring Island.'],
  ['清江市疾控部门因供水检测不合格发布烧开饮用水通知，涉及东区三所学校。',
   '东区三所学校收到饮用水须烧开的通知，原因是清江市的水样未达标准。',
   'Qingjiang advised three eastern district schools to boil drinking water after a failed water test.'],
  ['清江市西区三所学校因供水管道施工于周三停水。',
   '因管道工程，清江西区有三所学校周三暂停供水。',
   'Three western district schools in Qingjiang lost water service Wednesday due to pipe construction.'],
  ['星桥公司召回2025年生产的1800台充电器，原因是插头可能过热。',
   '插头存在过热风险，星桥召回一千八百台2025年出厂的充电器。',
   'Starbridge recalled 1,800 chargers made in 2025 because their plugs could overheat.'],
  ['星桥公布新款车载充电器，计划六月首批发货1800台。',
   '星桥发布新车载充电器，六月将出货首批一千八百台。',
   'Starbridge unveiled a new car charger and plans to ship the first 1,800 in June.'],
  ['北湖博物馆因三楼漏水临时关闭陶瓷展厅。',
   '三层出现漏水，北湖博物馆暂停开放陶瓷展。',
   'North Lake Museum temporarily closed its ceramics gallery after a leak on the third floor.'],
  ['北湖博物馆完成装修，定于周六重新开放陶瓷展厅。',
   '装修完成后，北湖博物馆的陶瓷展将于本周六恢复开放。',
   'North Lake Museum will reopen the ceramics gallery Saturday after renovations.'],
  ['南谷市在9月18日的议会表决中否决新太阳能项目。',
   '南谷市议会没有通过新增太阳能项目，表决发生在九月十八日。',
   'South Valley council voted down a new solar project on September 18.'],
  ['南谷市9月18日批准给现有太阳能电站扩建储能设施。',
   '九月十八日南谷市同意为在运太阳能电站增建电池储能。',
   'South Valley approved adding battery storage at an existing solar plant on September 18.'],
  ['银岭铁路隧道因信号故障在周一关闭了两个小时。',
   '周一银岭隧道的列车停运两小时，原因为信号设备故障。',
   'Silver Ridge rail tunnel closed for two hours on Monday after a signal failure.'],
  ['银岭铁路隧道将在下周一夜间进行两小时例行维护。',
   '下周一晚上，银岭隧道安排了持续两小时的定期检修。',
   'Silver Ridge rail tunnel is scheduled for two hours of routine maintenance next Monday night.'],
] as const;

const target = process.env.EMBEDDING_TEST_URL;
assert.ok(target, 'Set EMBEDDING_TEST_URL to the local embedding endpoint or OmniWeaver MCP endpoint');
const url = new URL(target);
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
const platform = url.pathname === '/mcp';
let space: string | undefined;
const latencies: number[] = [];

async function embed(text: string, id: number): Promise<number[]> {
  const start = performance.now();
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(platform ? {
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + process.env.API_TOKEN,
      } : {}),
    },
    body: JSON.stringify(platform ? {
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'text_embed', arguments: { text } },
    } : {
      model: 'bge-small-zh-v1.5-q8-0', input: text,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.ok(response.ok, 'Embedding endpoint returned HTTP ' + response.status);
  const body = await response.text();
  const json = body.startsWith('{') ? JSON.parse(body) : body.split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6))).find((message) => message.id === id);
  const result = platform ? json?.result?.structuredContent : json?.data?.[0];
  assert.ok(result, 'Embedding response did not contain a result');
  if (platform) {
    assert.match(result.embeddingSpace, /^[0-9a-f]{64}$/);
    space ??= result.embeddingSpace;
    assert.equal(space, result.embeddingSpace);
  }
  const vector: number[] = result.embedding;
  assert.equal(vector.length, 512);
  assert.ok(vector.every(Number.isFinite));
  const norm = Math.hypot(...vector);
  assert.ok(norm > 0);
  latencies.push(performance.now() - start);
  return vector.map((value) => value / norm);
}

const vectors: number[][] = [];
for (const text of events.flat()) vectors.push(await embed(text, vectors.length + 1));
const cosine = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0);
function rank(variant: number) {
  const ranks = events.map((_, event) => {
    const query = vectors[event * 3];
    const pool = events.map((_, candidate) => {
      // Keep the hard negative in the query language in the cross-language test.
      const negativeVariant = variant === 2 && candidate !== event ? 1 : variant;
      return { candidate, score: cosine(query, vectors[candidate * 3 + negativeVariant]) };
    }).sort((a, b) => b.score - a.score);
    return pool.findIndex(({ candidate }) => candidate === event) + 1;
  });
  return { top1: ranks.filter((rank) => rank === 1).length, top3: ranks.filter((rank) => rank <= 3).length };
}

const sameLanguage = rank(1);
const mixedLanguage = rank(2);
latencies.sort((a, b) => a - b);
console.log(JSON.stringify({
  events: events.length, requests: vectors.length, dimensions: vectors[0].length,
  sameLanguage, mixedLanguage, p95Ms: Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1]),
}));
assert.ok(sameLanguage.top3 >= 11, 'Same-language top-3 recall is below the candidate gate');
