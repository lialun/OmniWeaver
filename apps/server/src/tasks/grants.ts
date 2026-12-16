import type { TaskDefinition } from './contracts.ts';
import { CollectionError } from '@omniweaver/collector-engine';
import { workflowTools } from '../applications/workflow-tools.ts';
// Explicit node grants expose content, structured tables and scoped browser sessions.
// Credentials, platform administration and recursive job dispatch remain host-owned.
export const taskPlatformTools = [
  'task_questions_ask',
  'task_questions_get',
  'task_questions_list',
  ...Object.keys(workflowTools),
  'task_data_list',
  'task_data_get',
  'tables_contract',
  'tables_list',
  'tables_get',
  'tables_save',
  'table_rows_list',
  'table_rows_counts',
  'table_rows_aggregate',
  'table_rows_text_search',
  'text_embed',
  'text_language',
  'text_embedding_info',
  'table_rows_vector_search',
  'table_rows_get',
  'table_rows_apply',
  'table_rows_commit',
  'table_rows_revision',
  'table_rows_put',
  'table_rows_delete',
  'browser_session_open',
  'browser_session_close',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_evaluate',
  'browser_network_requests',
  'browser_network_request',
  'browser_close',
  'browser_navigate_back',
  'browser_find',
  'browser_tabs',
  'browser_select_option',
  'browser_console_messages',
  'browser_handle_dialog',
  'assets_get',
  'assets_image_fingerprint',
  'http_request',
];

export function validateTaskToolInputs(definition: TaskDefinition) {
  if (
    !definition.onCollection?.contentKinds.includes('document') &&
    definition.nodes.some((node) =>
      node.tools.some((name) => workflowTools[name]?.documentEvent),
    )
  )
    throw new CollectionError(
      'TASK_TRIGGER_INVALID',
      '该工具需要文档采集入库事件。',
    );
}
