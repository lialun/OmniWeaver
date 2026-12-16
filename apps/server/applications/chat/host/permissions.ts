// Static server permissions. Never accepted from an application release.
export const permissions = {
  limits: { paged: ['conversations_list', 'conversations_get'] },
  groups: {
    records: [
      'conversations_list',
      'conversations_get',
      'conversations_delete',
    ],
  },
};

export const errors = [
  {
    code: 'CONVERSATION_BUSY',
    message:
      'Another request is active in this conversation; await its result.',
    recoverable: true,
  },
];
