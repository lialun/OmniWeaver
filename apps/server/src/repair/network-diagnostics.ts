import { textPrefix } from '@omniweaver/runtime';
import type { HttpRequester } from '@omniweaver/collector-sdk/host';

export interface NetworkProbe {
  route: 'direct' | 'proxy';
  target: 'source' | 'control';
  url: string;
  method?: 'HEAD' | 'GET';
  status?: number;
  error?: string;
  elapsedMs: number;
}
export interface NetworkDiagnosis {
  checkedAt: string;
  conclusion: 'proxy_unavailable' | 'proxy_route_failed' | 'direct_route_failed' | 'target_unreachable' | 'target_http_error' | 'policy_blocked' | 'reachable' | 'inconclusive';
  proxyConfigured: boolean;
  probes: NetworkProbe[];
}
const controls = ['https://example.com/', 'https://www.wikipedia.org/'];
const knownErrors = /^(?:HTTP_[A-Z_]+|NETWORK_DENIED|DNS_FAILED|PROXY_[A-Z_]+|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/;

/** Anonymous comparisons use the same validated broker as collection. No route changes or credentials. */
export function createNetworkDiagnostics(requester: (proxy: boolean) => Promise<HttpRequester | undefined>) {
  return async (url: string, signal: AbortSignal): Promise<NetworkDiagnosis> => {
    const direct = await requester(false), proxy = await requester(true);
    const probes = await Promise.all(([['direct', direct], ['proxy', proxy]] as const).flatMap(([route, request]) =>
      request ? [url, ...controls].map(async (address, index): Promise<NetworkProbe> => {
        const started = Date.now();
        const safe = new URL(address); safe.username = ''; safe.password = ''; safe.search = ''; safe.hash = '';
        const result: NetworkProbe = { route, target: index === 0 ? 'source' : 'control', url: safe.href, elapsedMs: 0 };
        try {
          const bounded = AbortSignal.any([signal, AbortSignal.timeout(9000)]);
          result.method = 'HEAD';
          let response = await request(address, { method: 'HEAD', maxBytes: 128 * 1024, timeoutMs: 8000 }, bounded);
          if ([405, 501].includes(response.status)) {
            result.method = 'GET';
            response = await request(address, { method: 'GET', maxBytes: 128 * 1024, timeoutMs: 8000 }, bounded);
          }
          result.status = response.status;
        } catch (error) {
          const value = (error && typeof error === 'object' ? error : {}) as { code?: string; message?: string; cause?: { code?: string } };
          result.error = [value.cause?.code, value.code, value.message].find(code => typeof code === 'string' && knownErrors.test(code)) ?? 'HTTP_FAILED';
        }
        result.elapsedMs = Date.now() - started;
        return result;
      }) : [],
    ));
    signal.throwIfAborted();
    const healthy = (p: NetworkProbe) => p.status !== undefined && p.status >= 200 && p.status < 400;
    const source = probes.filter(p => p.target === 'source');
    const d = source.find(p => p.route === 'direct'), p = source.find(p => p.route === 'proxy');
    const dc = probes.filter(p => p.target === 'control' && p.route === 'direct');
    const pc = probes.filter(p => p.target === 'control' && p.route === 'proxy');
    let conclusion: NetworkDiagnosis['conclusion'] = 'inconclusive';
    // Independent controls must work directly and fail via the proxy before blaming the proxy.
    if (proxy && p && !healthy(p) && dc.length === 2 && pc.length === 2 && dc.every(healthy) && pc.every(x => x.error || x.status === 407)) conclusion = 'proxy_unavailable';
    else if (d && healthy(d) && p && !healthy(p)) conclusion = 'proxy_route_failed';
    else if (p && healthy(p) && d && !healthy(d)) conclusion = 'direct_route_failed';
    else if (source.some(healthy)) conclusion = 'reachable';
    else if (source.some(x => x.status !== undefined)) conclusion = 'target_http_error';
    else if (source.some(x => x.error === 'NETWORK_DENIED')) conclusion = 'policy_blocked';
    else if (source.length && source.every(x => !/LIMIT|TOO_LARGE/.test(x.error ?? '')) && dc.some(healthy) && (!proxy || pc.some(healthy))) conclusion = 'target_unreachable';
    return { checkedAt: new Date().toISOString(), conclusion, proxyConfigured: !!proxy, probes };
  };
}

export function networkDiagnosisMarkdown(result: NetworkDiagnosis, english = false): string {
  const labels: Record<NetworkDiagnosis['conclusion'], string> = {
    proxy_unavailable: '平台代理当前不可用：两个无关测试站均可直连，但通过代理均失败。先修复代理服务、认证或出口，再重试来源；本次不应归咎于原站。',
    proxy_route_failed: '目标可直连，但当前代理线路访问失败。代理对该目标的出口、区域或访问策略需要检查，不能认定整个代理已坏。',
    direct_route_failed: '目标通过代理可达，直连失败。应验证并使用可用代理线路，无需先改解析代码。',
    target_unreachable: '通用出网正常，但目标在已测试线路均不可达。仍不能据此证明全球宕机；下一步检查目标域名解析、TLS、主页与具体入口，并查找官方状态或迁移证据。',
    target_http_error: '目标返回了 HTTP 错误。应按具体状态区分认证/风控、路径迁移、限流与上游故障；不能把 HTTP 错误直接当成代理断网。',
    policy_blocked: '平台网络策略拒绝了目标访问。先检查域名解析及平台允许的访问范围，不能认定原站宕机；不要绕过访问策略。',
    reachable: '至少一条线路可访问目标入口。继续检查响应内容、数据接口、正文或资源，不应将故障概括为整个原站不可访问。',
    inconclusive: '网络证据不足：测试站和目标的结果不能支持单一归因。需要交叉检查解析、代理出口和浏览器；暂不宣称原站或代理已损坏。',
  };
  const en: Record<NetworkDiagnosis['conclusion'], string> = {
    proxy_unavailable:'The configured proxy route is unavailable in these tests: both controls work directly and fail via the proxy. Check the proxy service, authentication and exit before blaming the publisher.',
    proxy_route_failed:'The target works directly and fails via the proxy. Investigate target-specific exit or regional policy; this does not prove a global proxy outage.',
    direct_route_failed:'The target works via the proxy and fails directly. Verify the working route before changing parsing code.',
    target_unreachable:'Controls work but the target is unreachable on tested routes. This is not proof of a global outage. Inspect DNS, TLS, root versus entry and official migration/status evidence.',
    target_http_error:'The target returned HTTP errors. Distinguish authentication, rate limiting, missing paths and upstream errors from transport failure.',
    policy_blocked:'The platform network policy denied access. Inspect DNS and allowed access scope; do not bypass policy or infer a publisher outage.',
    reachable:'At least one route can reach the target. Inspect content, data endpoints and resources rather than declaring the whole site inaccessible.',
    inconclusive:'Evidence does not isolate a cause. Cross-check routing, DNS and browser access; do not declare a site or proxy outage.',
  };
    const lines = result.probes.map(p => `| ${p.target === 'source' ? (english?'Target':'目标入口') : (english?'Control':'对照站')} ${textPrefix(p.url.replaceAll('|', '%7C'), 200)} | ${p.route === 'proxy' ? (english?'Proxy':'平台代理') : (english?'Direct':'直连')} | ${p.method??'GET'} ${p.status !== undefined ? `HTTP ${p.status}` : p.error} | ${p.elapsedMs} ms |`);
  if (english) return `## Network comparison\n\n${en[result.conclusion]}\n\nChecked: ${result.checkedAt}. ${result.proxyConfigured?'Direct and configured-proxy routes compared.':'No proxy configured; only direct access was tested.'}\n\n| Target | Route | Result | Time |\n| --- | --- | --- | --- |\n${lines.join('\n')}\n\nThese are platform HTTP observations, not proof of browser or global availability.`;
  return `## 网络对照检查\n\n${labels[result.conclusion]}\n\n检查时间：${result.checkedAt}。${result.proxyConfigured ? '已比较直连与平台代理。' : '平台未配置代理，仅验证直连，不推断代理结果。'}\n\n| 检查对象 | 线路 | 结果 | 耗时 |\n| --- | --- | --- | --- |\n${lines.join('\n')}\n\n以上是当前平台 HTTP 路径的连接检查，不代表浏览器、GET 正文完整性或所有地区的可达性；优先 HEAD，服务不支持时再使用有界 GET。`;
}
