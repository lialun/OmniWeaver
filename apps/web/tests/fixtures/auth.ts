// A single installed site with one fixture account. Tests for multiple accounts
// provide the full site response explicitly.
export function accountSite(account: {
  driverKey: string;
  label: string;
  methods: unknown[];
  defaultMethod?: string | null;
  [key: string]: unknown;
}) {
  return {
    key: account.driverKey,
    name: account.label,
    methods: account.methods,
    defaultMethod: account.defaultMethod ?? null,
    canLogin: true,
    unboundSourceCount: 0,
    accounts: [{ sourceIds: [], credentials: [], ...account }],
  };
}
