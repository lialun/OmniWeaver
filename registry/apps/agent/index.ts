export type {
  ChatTier,
  EmbedInputType,
  EmbedOutput,
  EmbeddingCalibration,
  EmbeddingInfo,
  ModelKind,
  ResolvedModelWindow,
  SlotName,
} from './src/catalog.ts';

export { calibrate_embedding, embed, embedding_info } from './src/embedding.ts';

export {
  complete,
  delete_model,
  discover_models,
  get_route,
  list_models,
  list_routes,
  model_info,
  probe_model,
  reset_routes,
  save_model,
  save_route,
  select_slot,
  usage_summary,
} from './src/gateway.ts';

export {
  append_channel_result,
  chat_send,
  checkSessionSkillGate,
  consumer_controls,
  delete_conversation,
  discover,
  emit_tool_progress,
  get_messages,
  invoke,
  is_run_active,
  list_channels,
  list_conversations,
  markSessionSkillRead,
  object_settings,
  open_channel_thread,
  package_copilot_dispatch,
  packages_ai_consumer,
  packages_channel,
  packages_tool_ui,
  read_skill,
  resolveToolUiCards,
  type AgentChannelDescriptor,
} from './src/assistant.ts';
