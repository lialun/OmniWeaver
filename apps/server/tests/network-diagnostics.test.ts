import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkDiagnostics, networkDiagnosisMarkdown } from '../src/repair/network-diagnostics.ts';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';

const probe = (result: (url: string) => number | Error): HttpRequester => async (url) => {
  const value = result(url); if (value instanceof Error) throw value;
  return {status:value, url, headers:{},setCookies:[],body:Buffer.alloc(0)};
};
const failure = () => new Error('HTTP_TIMEOUT');
for (const [name, direct, proxy, expected] of [
  ['broken proxy', probe(()=>200), probe(failure), 'proxy_unavailable'],
  ['bad target on healthy routes', probe(u=>u.includes('target.example')?failure():200), probe(u=>u.includes('target.example')?failure():200), 'target_unreachable'],
  ['target reachable directly', probe(()=>200), probe(u=>u.includes('target.example')?failure():200), 'proxy_route_failed'],
  ['target needs proxy route', probe(u=>u.includes('target.example')?failure():200), probe(()=>200), 'direct_route_failed'],
  ['all routes failing', probe(failure), probe(failure), 'inconclusive'],
  ['http denial is not a dead proxy', probe(()=>403), probe(()=>403), 'target_http_error'],
  ['proxy controls denied is not proof of breakage', probe(()=>200), probe(()=>403), 'proxy_route_failed'],
  ['working target is not blocked merely because controls fail',probe(()=>200),probe(u=>u.includes('target.example')?200:failure()),'reachable'],
  ['platform policy is not a publisher outage', probe(u=>u.includes('target.example')?new Error('NETWORK_DENIED'):200), probe(u=>u.includes('target.example')?new Error('NETWORK_DENIED'):200), 'policy_blocked'],
] as const) test(`network comparisons distinguish ${name}`, async () => {
  const result = await createNetworkDiagnostics(async p=>p?proxy:direct)('https://target.example/feed',new AbortController().signal);
  assert.equal(result.conclusion,expected); assert.equal(result.probes.length,6);
  assert.match(networkDiagnosisMarkdown(result), /网络对照检查/);
});
test('network evidence omits credentials and response/error bodies, retains missing proxy and cancellation', async () => {
  const result = await createNetworkDiagnostics(async p=>p?undefined:probe(()=>new Error('secret credential in upstream exception')))('https://user:password@target.example/feed?token=private',new AbortController().signal);
  assert.equal(result.proxyConfigured,false); assert.equal(result.probes.length,3);
  assert.doesNotMatch(JSON.stringify(result), /password|private|secret credential|user:/);
  assert.match(networkDiagnosisMarkdown(result),/未配置代理/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(createNetworkDiagnostics(async()=>probe(()=>200))('https://target.example/',abort.signal));
});

test('HEAD avoids downloading large feeds, with GET fallback only when the server rejects HEAD',async()=>{
  const methods:string[]=[];
  const diagnose=createNetworkDiagnostics(async proxy=>proxy?undefined:async (url,options)=>{
    methods.push(options.method!);
    return {status:options.method==='HEAD'?405:200,url,headers:{},setCookies:[],body:Buffer.alloc(0)};
  });
  const result=await diagnose('https://target.example/feed',new AbortController().signal);
  assert.equal(methods.filter(m=>m==='HEAD').length,3);
  assert.equal(methods.filter(m=>m==='GET').length,3);
  assert.ok(result.probes.every(p=>p.method==='GET'&&p.status===200));
});
