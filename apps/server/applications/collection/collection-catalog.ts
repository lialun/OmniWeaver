import type { Input, Decision } from '@omniweaver/policy';

// Health is counted over the filtered catalog before pagination.
export default function catalog({ states }: Input): Decision {
  return {
    failing: states.map(
      ({ status }) => status === 'failed' || status === 'interrupted',
    ),
    searchFields: ['name', 'url'],
    order: 'stored',
  };
}
