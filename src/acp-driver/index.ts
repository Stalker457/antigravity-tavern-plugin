/**
 * Antigravity ACP 驱动层统一出口（零第三方依赖）。
 *
 * 用法：
 * ```ts
 * import { AcpSessionManager } from './acp-driver/index.js';
 * const manager = new AcpSessionManager({ dataDir: pluginDataDir });
 * const result = await manager.promptStream({ chatKey, text, onContentDelta });
 * ```
 */
export * from './types.js';
export {
  AcpClient,
  ACP_CHILD_ENV_FLAG,
  ACP_CLIENT_INFO,
  ACP_ERROR_NOT_CONNECTED,
  ACP_ERROR_PROCESS_EXITED,
  AGY_OAUTH_TOKEN_FILE_NAME,
  DEFAULT_ACP_ABORT_GRACE_MS,
  DEFAULT_ACP_APP_DATA_DIR,
  DEFAULT_ACP_COMMAND,
  DEFAULT_ACP_PROMPT_TIMEOUT_MS,
  DEFAULT_ACP_REQUEST_TIMEOUT_MS,
  HEADLESS_CLI_APP_DATA_DIR,
  THIRD_PARTY_NOTICE_MARKER,
  buildPermissionDenial,
  extractSanitizedUpstreamCode,
  isThirdPartySystemNoticeChunk,
  parseCreatedSessionResult,
  parseSessionUpdateNotification,
  resolveDefaultAcpAppDataDirName,
} from './acp-client.js';
export {
  ACP_AGENTS_DIR_NAME,
  ACP_AGENTS_MD_FILE_NAME,
  ACP_AGENTS_MD_MAX_BYTES,
  ACP_DENY_TOOLS_SCRIPT_NAME,
  ACP_DENY_TOOLS_SCRIPT_SOURCE,
  ACP_HOOKS_FILE_NAME,
  ACP_MANAGED_SKILL_PREFIX,
  ACP_NARRATIVE_HOOK_NAME,
  ACP_PROMPT_LIBRARY_CHAT_PREFIX,
  ACP_PROMPT_LIBRARY_DIR_NAME,
  ACP_PROMPT_LIBRARY_GLOBAL_SCOPE,
  ACP_SKILL_FILE_NAME,
  ACP_SKILLS_DIR_NAME,
  ACP_TAIL_DISPATCH_DIRNAME,
  ACP_TAIL_DISPATCH_ID_PREFIX,
  ACP_TAIL_DISPATCH_MAX_AGE_MS,
  ACP_TAIL_HOOK_FILENAME,
  ACP_TAIL_HOOK_SCRIPT_SOURCE,
  ACP_TAIL_HOOK_TIMEOUT_SECONDS,
  ACP_WORKSPACE_DIR_NAME,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_MANDATORY_TOOLS,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND_WITH_ON_DEMAND_TOOLS,
  NARRATIVE_TOOL_DENY_REASON,
  resolveNarrativeSystemPromptGuardrail,
  buildAcpNarrativeHooksConfig,
  cleanupStaleTailDispatches,
  clearTailDispatch,
  clearWorkspaceManagedSkills,
  clearWorkspaceToolPromptScope,
  ensureAcpNarrativeWorkspace,
  ensureAcpWorkspaceGuard,
  ensureWorkspaceGuard,
  getTailDispatchDir,
  getTailDispatchFilePath,
  mergeAcpNarrativeHooksConfig,
  resolveManagedSkillsDir,
  resolvePromptLibraryDir,
  resolvePromptLibraryScopeDir,
  resolvePromptLibraryScopeDirName,
  sanitizeDispatchSessionId,
  syncWorkspaceAgentsMd,
  syncWorkspaceToolPrompts,
  writeTailDispatch,
  writeWorkspaceToolPromptFile,
} from './workspace-guard.js';
export type {
  AcpNarrativeHookEntry,
  AcpNarrativeHookGroup,
  AcpNarrativeHookSection,
  AcpNarrativeHooksConfig,
  AcpPreInvocationHookEntry,
  NarrativeToolGuardrailMode,
  SyncWorkspaceToolPromptsItem,
  SyncWorkspaceToolPromptsOptions,
  SyncWorkspaceToolPromptsResult,
} from './workspace-guard.js';
export type { ToolPromptReadPolicy } from '../shared/prompt-layers.js';
export {
  ACP_SESSIONS_FILE_NAME,
  ACP_SESSIONS_STORE_VERSION,
  AcpSessionManager,
  DEFAULT_ACP_MODEL_ID,
  composeNarrativeSystemPromptAppend,
  normalizeAcpChatKey,
} from './session-manager.js';
