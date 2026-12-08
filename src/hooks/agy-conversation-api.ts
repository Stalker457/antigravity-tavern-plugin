/**
 * PreInvocation Hook 侧的官方 `ConversationService` 入口（仓库内模块转发）。
 *
 * 实现完全复用 `src/shared/agy-conversation-api.ts`（纯 `node:http`、零第三方
 * 依赖、全部短超时且绝不 throw）。Hook 侧只通过本题述符导入，保持
 * 「只导入 `node:*` 与仓库内相对模块」的既有纯度契约不变。
 */
export {
  createConversation,
  fetchConversationTitle,
  fetchConversationTitleInfo,
  fetchConversationTitleInfoDetailed,
  isLsAuthOrConnError,
  listConversations,
  resolveConversationServiceEnv,
  updateConversationTitle,
  updateConversationTitleDetailed,
} from '../shared/agy-conversation-api.js';
export type {
  ConversationServiceCallOptions,
  ConversationServiceEnv,
  ConversationSummaryItem,
  ConversationTitleInfo,
  ConversationTitleSource,
  CreateConversationResult,
  FetchConversationTitleDetailedResult,
  ListConversationsResult,
  UpdateConversationTitleResult,
} from '../shared/agy-conversation-api.js';
