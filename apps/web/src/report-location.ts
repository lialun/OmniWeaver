export type ReportTab = 'overview' | 'receipts' | 'test';

export function reportLocation(hash = location.hash) {
  const match = /^#settings\/reports(?:\?(.*))?$/.exec(hash);
  if (!match) return undefined;
  const query = new URLSearchParams(match[1]);
  const tab = query.get('tab');
  return {
    endpointId: query.get('endpoint') || undefined,
    tab: tab === 'receipts' || tab === 'test' ? tab : ('overview' as ReportTab),
  };
}

export function reportHref(endpointId?: string, tab: ReportTab = 'overview') {
  const query = new URLSearchParams();
  if (endpointId) query.set('endpoint', endpointId);
  if (endpointId && tab !== 'overview') query.set('tab', tab);
  return '#settings/reports' + (query.size ? '?' + query.toString() : '');
}
