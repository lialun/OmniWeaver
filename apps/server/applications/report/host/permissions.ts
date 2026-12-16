// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: {
    prepare: {
      report_endpoints_save: {
        containers: [],
        fields: { name: 200, description: 4000 },
      },
    },
  },
  groups: {
    reports: [
      'report_endpoints_list',
      'report_endpoints_get',
      'report_endpoints_save',
      'report_endpoints_delete',
      'report_endpoints_sample',
      'report_receipts_list',
      'report_receipts_retry',
      'report_receipts_reprocess',
    ],
  },
};
