/**
 * 三模式 Diff 增量引擎（Phase 2：模式 A 全量 / 模式 B 增量；模式 C 预留）。
 *
 * 核心契约：
 * - 按 `conversationId` 隔离状态（状态由 Coordinator 负责持久化到 bridge-state.json）；
 * - 段落级 sha256（前 16 位 hex）去重，只向模型注入新增或变更的 system 段落；
 * - 模式 B 绝不重复历史对话，也绝不重复已注入的角色卡；
 * - **默认不做**定期自动重灌（`DEFAULT_REFRESH_INTERVAL_TURNS = 0`）：用户随时可用
 *   `!sync` 手动全量重同步；调用方显式传入正整数 `refreshIntervalTurns` 时，才在
 *   到达该间隔后用 `<tavern_core_reminder>` 刷新核心人设/规则（仍不灌入历史对话）；
 * - 预设条目发生停用 / 更新 / 整套切换时，用 `<tavern_preset_delta>` 输出极简覆盖
 *   声明，让模型先知道哪些旧规则已作废，再读本轮增量；无变化时 0 字节；
 * - **100% 只搬运酒馆预设原生提示词**：绝不追加插件自造的输出规则，避免与
 *   预设的 Main Prompt / Post-History Instructions 形成三重提示词冲突。
 */
import crypto from 'node:crypto';
import type {
  BridgeState,
  ChatMessage,
  ConversationBridgeState,
  PendingCardActionKind,
  PendingCardActionSource,
  PresetEntrySummary,
  PresetSnapshot,
  StaleBindingNotice,
  TurnLayerDialogue,
  TurnLayerSnapshot,
} from '../shared/protocol.js';
import {
  collapseExcessBlankLines,
  escapeTavernTags,
  extractUserInputTagCore,
  formatCanonicalSelectionNotice,
  formatCoreReminder,
  formatDialogueAndNotes,
  formatIncrementalUpdate,
  formatPresetDelta,
  formatRecentContextSync,
  formatSystemContext,
  isExpandedTailUserMessage,
  parsePromptMessages,
  splitSemanticBlocks,
  type ParsePromptMessagesOptions,
} from './prompt-flattener.js';

/**
 * 默认防遗忘刷新间隔（回合）。
 *
 * `0` 表示**默认关闭**定期自动重灌 `<tavern_core_reminder>`：大型预设（图灵 4A
 * + NAI 数据库 + ST 正则）的核心规则动辄上百 KB，第 20 轮突然整块重灌只会无谓
 * 撑爆上下文。用户随时仍可用 `!sync` 手动全量重同步；调用方也可显式传入正整数
 * `refreshIntervalTurns` 恢复定期刷新。
 */
export const DEFAULT_REFRESH_INTERVAL_TURNS = 0;

/**
 * 默认每会话最多保留的哈希数（段落哈希 + 排序块哈希 + 长行哈希 + 短行哈希）。
 *
 * 20,000 足以覆盖 400K~500K+ tokens 长会话的全程：首轮预设哈希绝不会在中途
 * 因截断而被淘汰，从而彻底杜绝「同一段静态规则每隔若干轮被重新注入」。
 */
export const DEFAULT_MAX_STORED_HASHES = 20_000;

/**
 * 失效绑定提示（chat_missing）在启动巡检中的最大保留时长（24 小时）。
 *
 * 提示本身用于「聊天被删除后的一次性双向通知」；超过该窗口的历史提示
 * 已无展示价值，启动时统一清理，避免旧提示永久驻留桥接状态文件。
 */
export const STALE_BINDING_NOTICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 纯回退（酒馆历史未分叉）时 `<tavern_recent_context_sync>` 携带的尾部对话条数。
 *
 * 回退到第 K 层时只需让模型看到「从哪里续写」，因此取最近若干条即可；
 * 真实分叉（编辑/划卡/删除）则从最早分歧点开始全量同步，绝不截断。
 */
const ROLLBACK_SYNC_WINDOW = 6;

/** 哈希截断长度（16 位 hex，紧凑且防碰撞）。 */
const HASH_HEX_LENGTH = 16;

/**
 * 全量模式下允许并入系统哈希基线的 `user` 对话消息最小长度（字符）。
 *
 * 酒馆后处理会把预设后半段静态规则合并进一条超长 user 消息；只有这类
 * 「显然不是玩家日常发言」的长消息才参与基线，普通短对话绝不进入。
 */
const FULL_MODE_DIALOGUE_HASH_MIN_LENGTH = 400;

/** 行级哈希前缀与语义行最小长度（避免短分隔符误命中）。 */
const LINE_HASH_PREFIX = 'line:';
const MIN_LINE_HASH_LENGTH = 20;

export interface DiffPromptOptions {
  /** 强制模式 A 全量注入（用户编辑/撤回/切换角色时由上层触发）。 */
  forceFull?: boolean;
  /**
   * 防遗忘刷新间隔（回合）。
   *
   * 不传或传 `0` → 关闭定期自动重灌 `<tavern_core_reminder>`（默认）；
   * 显式传入正整数（如 `20` / `5`）→ 到达该轮数时照常刷新。
   */
  refreshIntervalTurns?: number;
  /** 每会话最多保留的哈希数，默认 {@link DEFAULT_MAX_STORED_HASHES}。 */
  maxStoredHashes?: number;
  /**
   * 本轮开始前浏览器上报的**原始** `context.chat.length`（Step 11.6 权威游标）。
   *
   * 优先于存活层 `stChatLengthAfter` 与 `priorDialogue.length`，因此 1-to-N
   * 插件楼层与 `max_context` 滑动窗口都不会再污染层快照。
   */
  stChatLengthBefore?: number;
  /** 本轮完成后浏览器上报的原始 `context.chat.length`（可选）。 */
  stChatLengthAfter?: number;
  /**
   * 用于层栈回退比较的步数（`!retry` 场景专用）。
   *
   * 缺省等于 `initialNumSteps`。`!retry` 场景 B（用户未手动撤回）需要把
   * 栈顶旧层干净弹出，因此传入 `topLayer.initialNumSteps`；而新层快照仍
   * 记录本轮真实的 `initialNumSteps`，保证后续撤回锚点单调准确。
   */
  rollbackSteps?: number;
  /** 本轮前端只读采集的活跃 OpenAI 预设快照（用于无感检测预设停用/微调/切换）。 */
  presetSnapshot?: PresetSnapshot;
  /**
   * 并行 Swipe 重抽（酒馆里保留原楼层为 `1/N`、把新回复写到 `N/N`）。
   *
   * 为 `true` 时：
   * - 先按 {@link DiffPromptOptions.rollbackSteps}（外部传入
   *   `topLayer.initialNumSteps`）把栈顶旧层弹出，从而自动释放该层新增的
   *   `addedSystemHashes` —— 否则「手动撤回后点 `>`」会丢掉本轮世界书 /
   *   角色卡增量；若是第 1 层被重抽则自动回落 `full` 重建；
   * - 新栈顶层写入 `swipeCount = max(1, previousSwipeCount + 1)`；
   * - `rollbackToChatLength` 强制为 `null`：酒馆楼层总数根本没增加，
   *   绝不允许下发任何截断指令。
   */
  isParallelSwipe?: boolean;
  /** 上一版并行 Swipe 次数（`topLayer.swipeCount`，缺省按 0）。 */
  previousSwipeCount?: number;
  /**
   * 情况 C：AGY 撤回了栈顶层，但玩家在酒馆里选中了该轮的历史版本
   * （如 `2/3`）继续发下一句。
   *
   * 为 `true` 时**绝不删楼**（`rollbackToChatLength = null`），并且即便
   * `divergence === -1` 也要把 `priorDialogue` 末尾对应对话同步进
   * `<tavern_recent_context_sync>`，同时释放栈顶层的增量哈希。
   */
  preserveSwipedTopLayer?: boolean;
  /**
   * 兼容「末尾 assistant 预填」（可选，默认 `false`）。
   *
   * 为 `true` 时把末尾的 assistant 预填从历史视图里剥离，并原样透出到
   * {@link DiffPromptResult.trailingAssistantPrefill}，由调用方以
   * `### Prefill Hint` 的形式追加到提示词尾部 —— 它**绝不**进入
   * `dialogueAdded` / `turnLayers`，因此不会让下一轮的历史对齐多出一条。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 本轮是否为「续写」（Continue）。
   *
   * 续写轮末尾的 assistant 消息是上一轮真实回复（酒馆里确实存在），
   * 因此 {@link DiffPromptOptions.compatAssistantPrefill} 对续写轮一律不生效。
   */
  isContinue?: boolean;
}

export interface DiffPromptStats {
  totalInputMessages: number;
  prefixSystemSegments: number;
  inlineSystemSegments: number;
  dialogueCount: number;
  /** 本轮实际写入 `<tavern_incremental_update>` 的段落数（模式 A 为全量段落数）。 */
  newSegmentsInjected: number;
  /** 本轮是否触发 `<tavern_core_reminder>` 防遗忘刷新。 */
  refreshedCore: boolean;
  /** 最终注入文本长度（UTF-16 code units）。 */
  promptLength: number;
  /** 本轮回退弹出的层数（0 表示正常前进）。 */
  poppedLayers: number;
  /** 本轮要求酒馆截断到的对话条数（null 表示无需回退）。 */
  rollbackToChatLength: number | null;
  /** 写入 `<tavern_recent_context_sync>` 的对话条数。 */
  syncedDialogueCount: number;
  /**
   * 本轮是否检测到活跃预设发生变化（停用 / 更新 / 新增 / 整套切换）。
   *
   * 仅当预设快照前后两轮均可比较时才可能为 `true`；无变化时保持缺省/`false`，
   * 且**绝不**产生任何额外输出。
   */
  presetChanged?: boolean;
  /**
   * 只读观测：本轮检测到的历史分歧深度（会话保鲜判定用）。
   *
   * 口径：由 `computeDialogueDivergenceDepth(baselineHistory, historyPriorDialogue)`
   * 按真实尾部受影响消息数折算（至少 1），无分歧恒为 `0`。
   * **绝不改变任何既有 Diff 拼接输出与哈希逻辑**。
   */
  divergenceDepth?: number;
  /**
   * 只读观测：本轮前后快照是否为「整套预设名称切换」。
   *
   * 严格等于 `presetDiff.presetSwitched`（单条条目开关微调不算切换）。
   */
  presetSwitched?: boolean;
}

export interface DiffPromptResult {
  mode: 'full' | 'incremental';
  systemMessage: string;
  nextState: ConversationBridgeState;
  stats: DiffPromptStats;
  /**
   * 被兼容预填剥离的末尾 assistant 正文（仅在非空时出现）。
   *
   * 它**绝不**参与 `dialogueAdded` / `turnLayers` / 哈希基线；调用方把它以
   * `### Prefill Hint` 追加到提示词尾部即可让模型看到预设要求的起始格式。
   */
  trailingAssistantPrefill?: string;
}

/** 单轮层栈回退计划（`/prepare` 与 diff 引擎共用，纯函数）。 */
export interface TurnRollbackPlan {
  /** 被弹出的层（`initialNumSteps >= 当前步数`，自旧到新）。 */
  poppedLayers: TurnLayerSnapshot[];
  /** 继续存活的层（`initialNumSteps < 当前步数`，自旧到新）。 */
  survivingLayers: TurnLayerSnapshot[];
  /** 酒馆应截断到的对话条数；null 表示无需截断。 */
  rollbackToChatLength: number | null;
}

/** 段落哈希：空白归一化后取 sha256 前 16 位 hex。 */
export function hashBlock(block: string): string {
  const normalized = block.replace(/\s+/g, ' ').trim();
  return crypto
    .createHash('sha256')
    .update(normalized, 'utf8')
    .digest('hex')
    .slice(0, HASH_HEX_LENGTH);
}

/** 会话身份键。 */
export function buildChatKey(characterName: string, chatId: string): string {
  return `${characterName.trim()}::${chatId.trim()}`;
}

/**
 * 会话持久化投影（Diff 快照 + 角色绑定 + 开关）。
 *
 * `bridge-state.json` 的 `conversations[cid]` 同时承担三件事：
 * - Diff 增量状态（哈希、回合数）；
 * - 重开面板时恢复的角色卡 / 聊天 ID；
 * - 该 Antigravity 会话独立的桥接开关。
 */
export interface ConversationPromptState extends ConversationBridgeState {
  characterName: string;
  chatId: string;
  /** 角色卡头像文件名（重开面板恢复的兜底身份）。 */
  avatar?: string;
  /** 该会话是否启用桥接；缺省视为关闭，仅显式 true 才启用。 */
  enabled?: boolean;
}

/** 兼容读取的原始状态形状（旧文件可能缺字段）。 */
export interface BridgePersistentStateLike {
  enabled: boolean;
  updatedAt: string;
  /** @deprecated Step 11.5 起永久停用，读取后恒为 false。 */
  pendingNewConversationEnabled?: boolean;
  conversations?: Record<string, ConversationPromptState>;
}

function finiteNonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.trunc(parsed);
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 保守读取失效绑定提示（Step 14-Fix9）。
 *
 * 只接受结构完整的条目；缺失 / 损坏一律丢弃，绝不让旧文件复活脏数据。
 * `pendingForAgy` 仅显式布尔值保留，缺省视为已消费。
 */
function normalizeStaleBindingNotice(
  value: unknown,
): StaleBindingNotice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const conversationId = optionalTrimmedString(raw.conversationId);
  const reason =
    raw.reason === 'chat_missing'
      ? 'chat_missing'
      : raw.reason === 'conversation_missing'
        ? 'conversation_missing'
        : undefined;
  if (!conversationId || !reason) return undefined;
  const clearedAtRaw = Number(raw.clearedAt);
  const clearedAt =
    Number.isFinite(clearedAtRaw) && clearedAtRaw > 0
      ? Math.trunc(clearedAtRaw)
      : 0;
  const notice: StaleBindingNotice = {
    conversationId,
    reason,
    clearedAt,
    message: optionalTrimmedString(raw.message) ?? '',
  };
  const characterName = optionalTrimmedString(raw.characterName);
  if (characterName) notice.characterName = characterName;
  const chatId = optionalTrimmedString(raw.chatId);
  if (chatId) notice.chatId = chatId;
  if (typeof raw.pendingForAgy === 'boolean') {
    notice.pendingForAgy = raw.pendingForAgy;
  }
  return notice;
}
/**
 * 兼容读取 `bridge-state.json`。
 *
 * 旧版本只有顶层 `enabled`，没有 `conversations[*].enabled` 与
 * `pendingNewConversationEnabled`；读取时必须保留全部 Diff 字段，
 * 同时把未知/损坏条目安全降级，绝不让心跳写盘覆盖已注入哈希。
 *
 * Step 11.5：`pendingNewConversationEnabled` 永久停用，读取后一律为 `false`。
 */
export function normalizeBridgeState(raw: unknown): BridgeState {
  const fallback: BridgeState = {
    enabled: false,
    pendingNewConversationEnabled: false,
    updatedAt: new Date().toISOString(),
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback;

  const value = raw as Record<string, unknown>;
  const conversations: Record<string, ConversationPromptState> = {};
  const rawConversations = value.conversations;
  if (rawConversations && typeof rawConversations === 'object' && !Array.isArray(rawConversations)) {
    for (const [conversationId, item] of Object.entries(
      rawConversations as Record<string, unknown>,
    )) {
      if (!conversationId || !item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const conv = item as Record<string, unknown>;
      const characterName = String(conv.characterName ?? '');
      const chatId = String(conv.chatId ?? '');
      const next: ConversationPromptState = {
        characterName,
        chatId,
        chatKey: String(conv.chatKey ?? buildChatKey(characterName, chatId)),
        injectedSystemHashes: normalizeStoredHashes(conv.injectedSystemHashes),
        totalTurns: finiteNonNegativeInteger(conv.totalTurns),
        turnsSinceRefresh: finiteNonNegativeInteger(conv.turnsSinceRefresh),
        lastFullInjectTurn: finiteNonNegativeInteger(conv.lastFullInjectTurn),
        lastInitialNumSteps: finiteNonNegativeInteger(conv.lastInitialNumSteps),
        updatedAt:
          typeof conv.updatedAt === 'string' && conv.updatedAt.length > 0
            ? conv.updatedAt
            : new Date().toISOString(),
      };
      const avatar = optionalTrimmedString(conv.avatar);
      if (avatar) next.avatar = avatar;
      // 官方 AGY 对话标题与自动改名去重键：只做原样透传（旧文件缺省即忽略），
      // 任何脏值一律丢弃，绝不参与绑定 / 开关判定。
      const conversationTitle = optionalTrimmedString(conv.conversationTitle);
      if (conversationTitle) next.conversationTitle = conversationTitle;
      const autoRenamedForChatKey = optionalTrimmedString(
        conv.autoRenamedForChatKey,
      );
      if (autoRenamedForChatKey) {
        next.autoRenamedForChatKey = autoRenamedForChatKey;
      }
      if (typeof conv.enabled === 'boolean') next.enabled = conv.enabled;
      // Step 13B：仅显式 true 才视为「不一致自动暂停」；false / 缺失一律省略，
      // 保证用户主动关闭后绝不被旧文件误恢复。
      if (conv.pausedByMismatch === true) next.pausedByMismatch = true;
      const pendingRollback = Number(conv.pendingRollbackChatLength);
      if (Number.isFinite(pendingRollback) && pendingRollback >= 0) {
        next.pendingRollbackChatLength = Math.trunc(pendingRollback);
      }
      // `!sync` 标记只在显式 true 时保留；false / 缺失一律视为未标记。
      if (conv.forceFullNextTurn === true) next.forceFullNextTurn = true;
      const turnLayers = normalizeTurnLayers(conv.turnLayers);
      if (turnLayers !== undefined) next.turnLayers = turnLayers;
      // Step 14-Fix9：失效绑定提示必须跨进程重启保留，否则 AGY 侧的一次性
      // 提示与 UI 通知会在 ST 重启后静默丢失。
      const staleBindingNotice = normalizeStaleBindingNotice(
        conv.staleBindingNotice,
      );
      // Step 15-Fix10：历史文件里可能同时残留「已重绑到新聊天」的有效 chatId
      // 与旧聊天的 chat_missing 提示。提示的 chatId 与当前绑定不一致即说明
      // 用户早已重绑，必须直接丢弃，绝不能让旧提示跨聊天复活。
      // 注意：这里绝不使用 Date.now() 做 24 小时过期判定（纯函数必须可测），
      // 过期清理统一放在启动巡检的显式 nowMs 清理方法中执行。
      const currentChatId = chatId.trim();
      const noticeChatId = String(staleBindingNotice?.chatId ?? '').trim();
      const noticeStaleForCurrentChat =
        !!staleBindingNotice &&
        currentChatId.length > 0 &&
        noticeChatId.length > 0 &&
        noticeChatId !== currentChatId;
      if (staleBindingNotice && !noticeStaleForCurrentChat) {
        next.staleBindingNotice = staleBindingNotice;
      }
      conversations[conversationId] = next;
    }
  }

  const anyEnabled = Object.values(conversations).some(
    (conv) => conv.enabled === true,
  );
  return {
    // 顶层只是聚合观测值：存在任何显式开启的会话即为 true。
    // 它绝不参与单会话开关判定，也不兼容旧版全局开启。
    enabled: anyEnabled,
    pendingNewConversationEnabled: false,
    updatedAt:
      typeof value.updatedAt === 'string' && value.updatedAt.length > 0
        ? value.updatedAt
        : new Date().toISOString(),
    conversations: Object.keys(conversations).length > 0 ? conversations : undefined,
  };
}

/** 顶层 `enabled` 聚合同步：仅由显式开启的会话决定；pending 永久为 false。 */
export function syncBridgeStateEnabled(state: BridgeState): boolean {
  state.pendingNewConversationEnabled = false;
  const anyEnabled = Object.values(state.conversations ?? {}).some(
    (conv) => conv?.enabled === true,
  );
  state.enabled = anyEnabled;
  return state.enabled;
}

/**
 * 判定某个 Antigravity 会话是否启用桥接。
 *
 * Step 11.5 严格规则（与 Hook 侧共享）：
 * 1. `conversationId` 必须是非空字符串；
 * 2. 仅 `state.conversations[conversationId].enabled === true` 才返回 true；
 * 3. 绝不使用 `pendingNewConversationEnabled`、顶层 `enabled` 或
 *    `initialNumSteps` 猜测/认领未知会话。
 *
 * 第三个参数仅为兼容旧调用签名保留，完全忽略。
 */
export function isConversationBridgeEnabled(
  state: Pick<
    BridgeState,
    'enabled' | 'pendingNewConversationEnabled' | 'conversations'
  > | null | undefined,
  conversationId?: string | null,
  _initialNumSteps?: number,
): boolean {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return false;
  return state?.conversations?.[cid]?.enabled === true;
}

/**
 * 会话当前持有的聊天绑定键（唯一口径，Coordinator 与启动自愈共用）。
 *
 * 优先按 `characterName + chatId` 现场计算，确保旧版文件即使 `chatKey`
 * 缺失 / 过期也不会误判为未绑定；两者任一为空时才回落到持久化的
 * `chatKey`，并继续把历史遗留的 `"::"` 视为「待首次绑定」。
 */
export function resolveBoundChatKey(
  conversation:
    | Pick<ConversationBridgeState, 'characterName' | 'chatId' | 'chatKey'>
    | null
    | undefined,
): string {
  if (!conversation) return '';
  const characterName = String(conversation.characterName ?? '').trim();
  const chatId = String(conversation.chatId ?? '').trim();
  if (characterName && chatId) return buildChatKey(characterName, chatId);
  const stored = String(conversation.chatKey ?? '').trim();
  return stored && stored !== '::' ? stored : '';
}

/** 读取会话 `updatedAt` 的毫秒时间戳；缺失 / 非法一律视为最旧（0）。 */
function conversationUpdatedAtMs(value: unknown): number {
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface ChatBindingDedupeResult {
  chatKey: string;
  winnerConversationId: string;
  clearedConversationIds: string[];
}

/**
 * 启动自愈：清理「同一酒馆聊天被多个 AGY 会话同时持有」的历史脏绑定。
 *
 * 纯函数：不读写磁盘、不调用 `Date.now()`，只原地修正传入的 state。
 *
 * 保留唯一胜出者的优先级（严格稳定）：
 * 1. `enabled === true`；
 * 2. 同等条件下 `updatedAt` 更新者；
 * 3. 仍相同则按 `conversationId` 字典序（升序）选择。
 *
 * 其余冲突会话清空绑定（含层栈 / 哈希 / 回退锚点），`enabled = false`、
 * `pausedByMismatch = false`，避免残留脏层栈继续参与后续回合。
 *
 * 说明：只处理「至少存在一个 enabled=true 持有者」的冲突组。全部为
 * 历史关闭态的重复绑定属于只读历史提示数据（UI 的 bound_other 归属
 * 提示依赖它），不构成运行期双持有，启动时保持原样。
 *
 * @returns 每个被去重的 chatKey 及其胜出者 / 被清空者（供日志与遥测）。
 */
export function dedupeChatBindings(
  state: BridgeState | null | undefined,
): ChatBindingDedupeResult[] {
  const conversations = state?.conversations;
  if (!conversations) return [];

  const groups = new Map<
    string,
    Array<{ conversationId: string; conversation: ConversationPromptState }>
  >();
  for (const [conversationId, item] of Object.entries(conversations)) {
    if (!item || typeof item !== 'object') continue;
    const conversation = item as ConversationPromptState;
    const chatKey = resolveBoundChatKey(conversation);
    if (!chatKey) continue;
    const group = groups.get(chatKey);
    if (group) group.push({ conversationId, conversation });
    else groups.set(chatKey, [{ conversationId, conversation }]);
  }

  const results: ChatBindingDedupeResult[] = [];
  for (const [chatKey, entries] of groups) {
    if (entries.length <= 1) continue;
    if (!entries.some(({ conversation }) => conversation.enabled === true)) {
      continue;
    }
    const ranked = [...entries].sort((left, right) => {
      const enabledDiff =
        Number(right.conversation.enabled === true) -
        Number(left.conversation.enabled === true);
      if (enabledDiff !== 0) return enabledDiff;
      const updatedDiff =
        conversationUpdatedAtMs(right.conversation.updatedAt) -
        conversationUpdatedAtMs(left.conversation.updatedAt);
      if (updatedDiff !== 0) return updatedDiff;
      return left.conversationId < right.conversationId
        ? -1
        : left.conversationId > right.conversationId
          ? 1
          : 0;
    });
    const winner = ranked[0]!;
    const clearedConversationIds: string[] = [];
    for (const loser of ranked.slice(1)) {
      resetConversationBindingProjection(loser.conversation);
      clearedConversationIds.push(loser.conversationId);
    }
    results.push({
      chatKey,
      winnerConversationId: winner.conversationId,
      clearedConversationIds,
    });
  }
  return results;
}

/** 清空单个会话的绑定投影（与 Coordinator 的失效绑定清理保持同一口径）。 */
function resetConversationBindingProjection(
  conversation: ConversationPromptState,
): void {
  conversation.characterName = '';
  conversation.chatId = '';
  conversation.chatKey = '';
  conversation.avatar = undefined;
  conversation.enabled = false;
  conversation.pausedByMismatch = false;
  conversation.turnLayers = [];
  conversation.injectedSystemHashes = [];
  conversation.totalTurns = 0;
  conversation.turnsSinceRefresh = 0;
  conversation.lastFullInjectTurn = 0;
  conversation.pendingRollbackChatLength = undefined;
  conversation.forceFullNextTurn = false;
}

/**
 * 启动巡检：清理超过 {@link STALE_BINDING_NOTICE_MAX_AGE_MS} 的 chat_missing 提示。
 *
 * 显式传入 `nowMs` 以保证可测试；`normalizeBridgeState` 绝不在此做时间判定。
 *
 * @returns 被清理提示的会话 ID 列表（供日志与保存判定）。
 */
export function clearExpiredStaleBindingNotices(
  state: BridgeState | null | undefined,
  nowMs: number = Date.now(),
  maxAgeMs: number = STALE_BINDING_NOTICE_MAX_AGE_MS,
): string[] {
  const conversations = state?.conversations;
  if (!conversations) return [];
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return [];
  const maxAge = Number.isFinite(maxAgeMs) && maxAgeMs >= 0
    ? maxAgeMs
    : STALE_BINDING_NOTICE_MAX_AGE_MS;
  const cleared: string[] = [];
  for (const [conversationId, item] of Object.entries(conversations)) {
    if (!item || typeof item !== 'object') continue;
    const conversation = item as ConversationPromptState;
    const notice = conversation.staleBindingNotice;
    if (!notice || notice.reason !== 'chat_missing') continue;
    const clearedAt = Number(notice.clearedAt);
    if (!Number.isFinite(clearedAt)) continue;
    if (now - clearedAt <= maxAge) continue;
    delete conversation.staleBindingNotice;
    cleared.push(conversationId);
  }
  return cleared;
}

/** 排序块哈希前缀（顺序无关的语义行指纹）。 */
const SORTED_BLOCK_HASH_PREFIX = 'sorted:';

/**
 * 纯标点 / 分隔符行（`---`、`===`、`***`、`___` 等）判定。
 *
 * 这类行不含任何语言文字，既不该进哈希，也不该被当成「有意义的短行」注入。
 */
function isPunctuationOnlyLine(line: string): boolean {
  if (!line) return true;
  return !/[\p{L}\p{N}]/u.test(line);
}

/** 纯闭合 XML 标签行（如 `</foo>`、`</bar baz>`）。 */
function isClosingTagOnlyLine(line: string): boolean {
  return /^<\/[^<>]*>$/.test(line);
}

/**
 * 提取块内「有意义」的行（供短行微调识别与顺序无关哈希使用）。
 *
 * 过滤规则：空行 / 纯标点分隔符 / 纯闭合 XML 标签，且去除空白后至少包含
 * 2 个文字或数字字符（CJK 与 `[A-Za-z0-9]` 均计入）。
 */
export function extractMeaningfulLines(block: string): string[] {
  const source = typeof block === 'string' ? block : '';
  if (!source) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || seen.has(line)) continue;
    if (isPunctuationOnlyLine(line) || isClosingTagOnlyLine(line)) continue;
    const compact = line.replace(/\s+/g, '');
    const wordChars = compact.match(/[\p{L}\p{N}]/gu);
    if (!wordChars || wordChars.length < 2) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

/**
 * 顺序无关的排序块哈希：`sorted:` 前缀 + 去重排序后的有意义行拼接再取
 * {@link hashBlock}。行序被 ST 随机打乱时该哈希保持恒定。
 *
 * @param lines 有意义行（`extractMeaningfulLines` 的结果）；无有效行时返回空串。
 */
export function sortedBlockHash(lines: readonly string[]): string {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  const ordered = [...new Set(lines.map((line) => String(line ?? '').trim()))]
    .filter((line) => line.length > 0)
    .sort();
  if (ordered.length === 0) return '';
  return `${SORTED_BLOCK_HASH_PREFIX}${hashBlock(ordered.join('\n'))}`;
}

/** 多行块的顺序无关哈希（每块一个取值；无有意义行时为空串）。 */
function blockSortedHash(block: string): string {
  return sortedBlockHash(extractMeaningfulLines(block));
}

/**
 * 短行的**归一化**哈希（与 {@link lineHash} 同一口径）：酒馆正则可能给历史
 * 楼层套壳或加粗，同一句 `字数：3000` 在不同轮次会呈现为 `**字数：3000**` 或
 * `＞字数：3000＜`。这里先剥掉首尾的 Markdown / 尖括号修饰符再取哈希，
 * 保证「只是被套了壳」的短行不会被误判成新增内容。
 */
function shortLineHash(line: string): string {
  const text = String(line ?? '').trim();
  if (!text) return '';
  let core = text;
  for (let round = 0; round < 3; round += 1) {
    const stripped = core
      .replace(/^[\s*_~`>]+/, '')
      .replace(/[\s*_~`<]+$/, '')
      .trim();
    if (stripped === core) break;
    core = stripped;
  }
  return lineHash(core || text);
}

/** 短行是否可直接作为「标题 / 锚点」行使用（如 `# 规则`、`<rules>`）。 */
function looksLikeHeadingLine(line: string): boolean {
  const text = String(line ?? '').trim();
  if (!text) return false;
  return /^#{1,6}\s/.test(text) || /^<[^<>/][^<>]*>$/.test(text);
}

/** 合并哈希并保持稳定顺序（只去重，不做截断）。 */
function dedupeHashes(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/** 提取多行块中长度 >= 20 的非空语义行（已去除首尾空白）。 */
function extractLongLines(block: string): string[] {
  if (!block.includes('\n')) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length < MIN_LINE_HASH_LENGTH || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

/** 单行长文本的带前缀哈希。 */
function lineHash(line: string): string {
  return `${LINE_HASH_PREFIX}${hashBlock(line)}`;
}

/** Markdown 表格行判定：以 `|` 开头并以 `|` 结尾。 */
function isMarkdownTableRow(line: string): boolean {
  const text = String(line ?? '').trim();
  return text.length >= 2 && text.startsWith('|') && text.endsWith('|');
}

/** Markdown 表格分隔行判定：形如 `|---|---|` 的纯标点行。 */
function isMarkdownTableSeparatorRow(line: string): boolean {
  const text = String(line ?? '').trim();
  if (!isMarkdownTableRow(text)) return false;
  return isPunctuationOnlyLine(text.replace(/-/g, ''));
}

/**
 * 判定一个语义块是否承载 Markdown 表格。
 *
 * 至少要有 1 条表格分隔行或 2 条表格行，才视为「真实表格」。单条含 `|` 的
 * 普通句子绝不会被误判。
 */
function isMarkdownTableBlock(block: string): boolean {
  let rows = 0;
  for (const rawLine of String(block ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (isMarkdownTableSeparatorRow(line)) return true;
    if (isMarkdownTableRow(line)) rows += 1;
    if (rows >= 2) return true;
  }
  return false;
}

/**
 * 提取表格块的 1 行表头锚点（形如 `| 姓名 | 性别/年龄 | ... |`）。
 *
 * 该行让模型一眼看出本次变更属于哪张表；调用方仍须自行做「未注入过」判定，
 * 且绝不下发任何未变更的数据行与分隔符行。无表头（表格直接以数据行开头，
 * 或首行就是分隔行）时返回 `undefined`。
 */
function extractTableAnchor(block: string): string | undefined {
  const lines = String(block ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (const line of lines) {
    if (!isMarkdownTableRow(line)) continue;
    if (isMarkdownTableSeparatorRow(line)) return undefined;
    return line;
  }
  return undefined;
}

/**
 * 块内**全部**有意义行的归一化哈希（长行按原文哈希，短行按归一化哈希）。
 *
 * 全量模式必须把短行也记入基线，否则第 2 轮会把第 1 轮已发过的短行当成
 * 「新增短行」再发一遍。
 */
function meaningfulLineHashesForBlock(block: string): string[] {
  const result: string[] = [];
  for (const line of extractMeaningfulLines(block)) {
    result.push(
      line.length < MIN_LINE_HASH_LENGTH ? shortLineHash(line) : lineHash(line),
    );
  }
  return result;
}

function isBlankChatKey(key: string): boolean {
  return !key || key === '::';
}

function positiveInteger(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(1, Math.trunc(parsed));
}

/** 是否为「显式传入的 0」（`null` / `undefined` / 空串 / 布尔不算）。 */
function isExplicitZero(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  if (typeof value === 'boolean') return false;
  return Number(value) === 0;
}

/** 显式传入的正整数（`>= 1`）；其余一律 `null`。 */
function explicitPositiveInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  return Math.max(1, Math.trunc(parsed));
}

/**
 * 归一化防遗忘刷新间隔（回合）。
 *
 * 语义（与旧 API 100% 兼容）：
 * - 显式传入正整数（`20` / `5`）→ 原样返回，照常触发 `<tavern_core_reminder>`；
 * - 未传 / `0` / 非法值 → 返回 `0`，即关闭定期自动重灌；
 * - `fallback` 同样为 `0`（默认值）时不可能凭空开启刷新。
 *
 * 负数、`NaN`、`Infinity`、布尔与空串一律按「未显式传入」处理，绝不抛错。
 */
export function normalizeRefreshInterval(
  value: unknown,
  fallback: number,
): number {
  const explicit = explicitPositiveInteger(value);
  if (explicit !== null) return explicit;
  // 显式传入 0（含 '0'）→ 明确关闭自动刷新，绝不被 fallback 复活。
  if (isExplicitZero(value)) return 0;
  const base = Number(fallback);
  if (!Number.isFinite(base) || base < 1) return 0;
  return Math.max(1, Math.trunc(base));
}

function normalizeInitialNumSteps(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.trunc(parsed);
}

function normalizeStoredHashes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
}

/** 兼容读取持久化的对话快照（只保留 user/assistant 与非空正文）。 */
function normalizeDialogue(value: unknown): TurnLayerDialogue[] {
  if (!Array.isArray(value)) return [];
  const result: TurnLayerDialogue[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const role = entry.role === 'assistant' ? 'assistant' : entry.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (!content) continue;
    result.push({ role, content });
  }
  return result;
}

/**
 * 防御性清洗单个预设条目摘要（只保留 `id` / `name` / `contentHash` 三个字符串）。
 *
 * `id` 与 `contentHash` 都为空时该条目无法参与任何比对，直接丢弃。
 */
function normalizePresetEntry(value: unknown): PresetEntrySummary | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const id = optionalTrimmedString(entry.id) ?? '';
  const name = optionalTrimmedString(entry.name) ?? '';
  const contentHash = optionalTrimmedString(entry.contentHash) ?? '';
  if (!id && !contentHash) return null;
  return { id, name, contentHash };
}

/**
 * 防御性清洗预设快照。
 *
 * 缺失 / 非对象 / 既无预设名又无有效条目时返回 `undefined`（调用方直接省略该
 * 字段），保证旧版 `bridge-state.json`（完全没有该字段）100% 向后兼容。
 */
export function normalizePresetSnapshot(
  value: unknown,
): PresetSnapshot | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const presetName = optionalTrimmedString(raw.presetName) ?? '';
  const entries: PresetEntrySummary[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      const entry = normalizePresetEntry(item);
      if (!entry) continue;
      if (entry.id) {
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
      }
      entries.push(entry);
    }
  }
  if (!presetName && entries.length === 0) return undefined;
  return { presetName, entries };
}

/** 预设快照差异（停用 / 更新 / 新增 / 整套切换）。 */
export interface PresetSnapshotDiff {
  /** 前后两轮的预设名称都非空且不同 → 整套预设被切换。 */
  presetSwitched: boolean;
  /** 上一轮的预设名称（清洗后，可能为空串）。 */
  prevPresetName: string;
  /** 本轮的预设名称（清洗后，可能为空串）。 */
  currPresetName: string;
  /** 上一轮存在、本轮已不存在的条目展示名（按 `name || id`，已去重）。 */
  disabledEntries: string[];
  /** 同一个 `id` 但 `contentHash` 发生变化的条目展示名（已去重）。 */
  modifiedEntries: string[];
  /** 本轮新增（上一轮不存在）的条目展示名（已去重）。 */
  addedEntries: string[];
}

/** 条目展示名：优先 `name`，回退 `id`。 */
function presetEntryLabel(entry: PresetEntrySummary): string {
  const name = String(entry.name ?? '').trim();
  if (name) return name;
  return String(entry.id ?? '').trim();
}

/** 按 `id`（缺 `id` 时回退展示名）建立索引，同键仅保留首个条目。 */
function indexPresetEntries(
  entries: readonly PresetEntrySummary[],
): Map<string, PresetEntrySummary> {
  const index = new Map<string, PresetEntrySummary>();
  for (const entry of entries) {
    const key = presetEntryKey(entry);
    if (!key || index.has(key)) continue;
    index.set(key, entry);
  }
  return index;
}

/** 条目比对键：`id` 优先，缺失时回退展示名。 */
function presetEntryKey(entry: PresetEntrySummary): string {
  const id = String(entry.id ?? '').trim();
  if (id) return `id:${id}`;
  const label = presetEntryLabel(entry);
  return label ? `name:${label}` : '';
}

/**
 * 计算两个预设快照之间的差异（纯函数，供单元测试直接调用）。
 *
 * 判定口径：
 * - `presetSwitched`：双方 `presetName` 非空且不同；
 * - `disabledEntries`：上一轮存在（按 `id`，缺 `id` 时按展示名）但本轮已不存在；
 * - `modifiedEntries`：同一个 `id` 但 `contentHash` 不同；
 * - `addedEntries`：本轮新增的条目。
 */
export function diffPresetSnapshots(
  prev: PresetSnapshot | null | undefined,
  curr: PresetSnapshot | null | undefined,
): PresetSnapshotDiff {
  const previous = normalizePresetSnapshot(prev);
  const current = normalizePresetSnapshot(curr);
  if (!previous || !current) {
    return {
      presetSwitched: false,
      prevPresetName: '',
      currPresetName: '',
      disabledEntries: [],
      modifiedEntries: [],
      addedEntries: [],
    };
  }
  const prevName = String(previous.presetName ?? '').trim();
  const currName = String(current.presetName ?? '').trim();
  const presetSwitched = !!prevName && !!currName && prevName !== currName;
  const prevIndex = indexPresetEntries(previous.entries);
  const currIndex = indexPresetEntries(current.entries);
  const disabledEntries: string[] = [];
  const modifiedEntries: string[] = [];
  const addedEntries: string[] = [];
  const pushUnique = (target: string[], label: string): void => {
    if (!label || target.includes(label)) return;
    target.push(label);
  };
  for (const [key, entry] of prevIndex) {
    const next = currIndex.get(key);
    if (!next) {
      pushUnique(disabledEntries, presetEntryLabel(entry));
      continue;
    }
    if (String(entry.contentHash ?? '') !== String(next.contentHash ?? '')) {
      pushUnique(modifiedEntries, presetEntryLabel(next) || presetEntryLabel(entry));
    }
  }
  for (const [key, entry] of currIndex) {
    if (prevIndex.has(key)) continue;
    pushUnique(addedEntries, presetEntryLabel(entry));
  }
  return {
    presetSwitched,
    prevPresetName: prevName,
    currPresetName: currName,
    disabledEntries,
    modifiedEntries,
    addedEntries,
  };
}

/** 差异是否真的包含任何变化。 */
function presetDiffHasChanges(diff: PresetSnapshotDiff): boolean {
  return (
    diff.presetSwitched ||
    diff.disabledEntries.length > 0 ||
    diff.modifiedEntries.length > 0 ||
    diff.addedEntries.length > 0
  );
}

/**
 * 生成极简中文覆盖声明（每类一行，无变化时为空数组）。
 *
 * 绝不含方位词，也绝不复述预设正文：只声明「哪些旧规则已作废 / 已更新」，
 * 让模型先知道旧内容失效，再读本轮新增的增量内容。
 */
export function buildPresetDeltaLines(diff: PresetSnapshotDiff): string[] {
  const lines: string[] = [];
  if (diff.presetSwitched) {
    lines.push(
      `配置已切换（${diff.prevPresetName} → ${diff.currPresetName}）：原配置独有条款作废，本轮起以当前配置与以下更新内容为准。`,
    );
  }
  if (diff.disabledEntries.length > 0) {
    lines.push(
      `以下规则条目已停用/移除，本轮起不再执行：${diff.disabledEntries.join('、')}`,
    );
  }
  if (diff.modifiedEntries.length > 0) {
    lines.push(
      `以下规则条目已更新，请以本轮最新增量内容为准覆盖此前旧版本：${diff.modifiedEntries.join('、')}`,
    );
  }
  return lines;
}

/**
 * 兼容读取 `turnLayers` 层栈。
 *
 * 旧文件没有该字段时返回 `undefined`（保持旧版扁平哈希语义）；一旦存在，
 * 则严格按 `initialNumSteps` 升序重排并重新编号，保证「存活层并集」可复算。
 */
/** 合法的 `PendingCardActionKind` 取值集合（与共享协议严格一致）。 */
const LAYER_CARD_ACTION_KINDS: ReadonlySet<string> = new Set(['textarea', 'trigger']);

/** 合法的 `PendingCardActionSource` 取值集合（与共享协议严格一致）。 */
const LAYER_CARD_ACTION_SOURCES: ReadonlySet<string> = new Set([
  'input',
  'send_intercept',
  'background_reject',
]);

/**
 * 兼容读取层快照里的 `cardAction`（`!go` 撤回还原用的原始卡片捕获）。
 *
 * 只接受 `kind` / `source` 为合法枚举、`text` 为字符串的完整条目；任何缺失
 * 或脏值一律返回 `undefined`（省略该字段），完全向后兼容旧 `bridge-state.json`。
 */
export function normalizeLayerCardAction(
  value: unknown,
): TurnLayerSnapshot['cardAction'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const kind = String(record.kind ?? '').trim();
  if (!LAYER_CARD_ACTION_KINDS.has(kind)) return undefined;
  const source = String(record.source ?? '').trim();
  if (!LAYER_CARD_ACTION_SOURCES.has(source)) return undefined;
  if (typeof record.text !== 'string') return undefined;
  return {
    kind: kind as PendingCardActionKind,
    text: record.text,
    source: source as PendingCardActionSource,
  };
}

function normalizeTurnLayers(value: unknown): TurnLayerSnapshot[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const layers: TurnLayerSnapshot[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const layer = item as Record<string, unknown>;
    const mode = layer.mode === 'incremental' ? 'incremental' : 'full';
    const baseDialogue = normalizeDialogue(layer.baseDialogue);
    const dialogueAdded = normalizeDialogue(layer.dialogueAdded);
    const userInput =
      typeof layer.userInput === 'string' && layer.userInput.length > 0
        ? layer.userInput
        : undefined;
    // Step 11.6：以浏览器上报的原始 chat 游标为准，绝不能再用 baseDialogue
    // 长度反向抬高（否则 1-to-N 插件楼层 / max_context 会互相污染）。
    const rawBefore = Number(layer.stChatLengthBefore);
    const stChatLengthBefore =
      Number.isFinite(rawBefore) && rawBefore >= 0
        ? Math.trunc(rawBefore)
        : baseDialogue.length;
    const rawAfter = Number(layer.stChatLengthAfter);
    // 预设快照：缺失 / 损坏一律省略，100% 兼容旧版 `bridge-state.json`。
    const presetSnapshot = normalizePresetSnapshot(layer.presetSnapshot);
    // `!go` 撤回还原锚点：缺失 / 非法一律省略，绝不污染无法识别的旧数据。
    const cardAction = normalizeLayerCardAction(layer.cardAction);
    // 并行 Swipe 次数：只有合法正整数才保留，避免给无重抽层平白写入
    // `"swipeCount": 0` 污染 `bridge-state.json` 体积。
    const swipeCount = finiteNonNegativeInteger(layer.swipeCount);
    layers.push({
      initialNumSteps: finiteNonNegativeInteger(layer.initialNumSteps),
      turnNumber: 0,
      mode,
      addedSystemHashes: normalizeStoredHashes(layer.addedSystemHashes),
      baseDialogue,
      dialogueAdded,
      stChatLengthBefore,
      stChatLengthAfter:
        Number.isFinite(rawAfter) && rawAfter >= stChatLengthBefore
          ? Math.trunc(rawAfter)
          : stChatLengthBefore + 2,
      ...(userInput ? { userInput } : {}),
      ...(presetSnapshot ? { presetSnapshot } : {}),
      ...(cardAction ? { cardAction } : {}),
      ...(swipeCount > 0 ? { swipeCount } : {}),
    });
  }
  return layers.length > 0 ? renumberLayers(layers) : [];
}

/** 按 `initialNumSteps` 升序重排并写入 1-based `turnNumber`。 */
export function renumberLayers(
  layers: readonly TurnLayerSnapshot[],
): TurnLayerSnapshot[] {
  return [...layers]
    .sort((left, right) => left.initialNumSteps - right.initialNumSteps)
    .map((layer, index) => ({ ...layer, turnNumber: index + 1 }));
}

/** 存活层 `addedSystemHashes` 的去重并集（旧→新顺序，保持稳定）。 */
export function unionLayerHashes(
  layers: readonly TurnLayerSnapshot[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const layer of layers) {
    for (const hash of layer.addedSystemHashes) {
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      result.push(hash);
    }
  }
  return result;
}

/**
 * 重建某一层栈的**完整**对话历史（不截断到 6 条）。
 *
 * 结构：栈底首层 `baseDialogue` + 逐层 `dialogueAdded` 顺序拼接。
 * 因为每层只存增量，`bridge-state.json` 体积随回合数线性增长（O(N)）。
 */
export function buildLayerHistory(
  layers: readonly TurnLayerSnapshot[],
): TurnLayerDialogue[] {
  const ordered = renumberLayers(layers);
  const history: TurnLayerDialogue[] = [];
  for (const layer of ordered) {
    history.push(...layer.baseDialogue, ...layer.dialogueAdded);
  }
  return history;
}

/**
 * 计算本轮层栈回退计划（纯函数，`/prepare` 与 diff 引擎共用）。
 *
 * 弹出规则：`initialNumSteps > 0` 时，凡 `layer.initialNumSteps >= 当前步数`
 * 的层都属于被回退的分支后缀。回退到第 1 层（首个对话层）时全部弹出，
 * 上层的 `full` 角色卡随之重建。
 */
export function computeTurnRollback(
  layers: readonly TurnLayerSnapshot[] | undefined | null,
  initialNumSteps: number,
): TurnRollbackPlan {
  const all = Array.isArray(layers) ? renumberLayers(layers) : [];
  const current = normalizeInitialNumSteps(initialNumSteps);
  if (all.length === 0 || current <= 0) {
    return { poppedLayers: [], survivingLayers: all, rollbackToChatLength: null };
  }

  const poppedLayers = all.filter((layer) => layer.initialNumSteps >= current);
  if (poppedLayers.length === 0) {
    return { poppedLayers: [], survivingLayers: all, rollbackToChatLength: null };
  }

  const survivingLayers = all.filter((layer) => layer.initialNumSteps < current);
  const firstPopped = poppedLayers[0];
  const lastSurvivor = survivingLayers[survivingLayers.length - 1];
  // Step 11.6：回退目标必须是「最早被弹出层开始前」浏览器上报的真实
  // `context.chat.length` 游标。它天然包含了存活层期间插件追加的全部
  // 1-to-N 楼层（数据库召回等），绝不能退化为 `lastSurvivor.stChatLengthAfter`。
  //
  // P0-1：**0 绝不是合法观测游标**。旧版升级时 buildLegacyBaseLayer() 合成的占位层
  // 只有哈希锚点、没有真实楼层游标（硬写 0）。若把 0 当作权威游标往下发，前端会
  // 直接 chat.splice(0) 清空含开场白在内的整条聊天并落盘，用户全部对话永久丢失。
  // 因此只有 > 0 的游标才算有效观测值。
  const checkpoint = Number(firstPopped?.stChatLengthBefore);
  const survivorFallback = Number(lastSurvivor?.stChatLengthAfter);
  const target =
    Number.isFinite(checkpoint) && checkpoint > 0
      ? Math.trunc(checkpoint)
      : Number.isFinite(survivorFallback) && survivorFallback > 0
        ? Math.trunc(survivorFallback)
        : null;
  return {
    poppedLayers,
    survivingLayers,
    // 两者均无有效观测游标时返回 null（不截断），回退只作用于层栈与提示词。
    rollbackToChatLength: target === null ? null : Math.max(0, target),
  };
}

/* ------------------------------------------------------------------ *
 * Step 12A：`!sync` / `!retry` 纯函数
 * ------------------------------------------------------------------ */

/**
 * `!sync`：标记下一轮强制全量重同步（纯函数，不修改入参）。
 *
 * **关键不变量**：完整保留 `turnLayers` 的每一层及其回退游标（`initialNumSteps`、
 * `stChatLengthBefore/After`、`baseDialogue`、`dialogueAdded`、`userInput` 等），
 * 只清空顶层 `injectedSystemHashes` 与各层 `addedSystemHashes`，使下一轮 full
 * 重新注入最新预设/角色卡/世界书。绝不清空/截断层栈，否则会破坏既有楼层锚点。
 */
export function markConversationForceSync(
  existingState: ConversationBridgeState | undefined,
  nowIso?: string,
): ConversationBridgeState | undefined {
  if (!existingState) return undefined;
  const layers = Array.isArray(existingState.turnLayers)
    ? existingState.turnLayers.map((layer) => ({
        ...layer,
        addedSystemHashes: [],
      }))
    : undefined;
  return {
    ...existingState,
    injectedSystemHashes: [],
    turnsSinceRefresh: 0,
    forceFullNextTurn: true,
    ...(layers !== undefined ? { turnLayers: layers } : {}),
    updatedAt:
      typeof nowIso === 'string' && nowIso.length > 0
        ? nowIso
        : new Date().toISOString(),
  };
}

/** `!retry` 目标解析成功结果。 */
export interface RetryTargetSuccess {
  ok: true;
  /** 被重抽轮的原用户台词（已转义，绝不包含 `"!retry"`）。 */
  userInput: string;
  /** 酒馆应截断到的原始 `context.chat.length`。 */
  rollbackToChatLength: number;
  /** 需要弹出的层数（场景 A 为被撤回的后缀，场景 B 固定为 1）。 */
  poppedLayersCount: number;
  /** 计算层回退时使用的步数（场景 A 为当前步数，场景 B 为栈顶旧层步数）。 */
  effectiveRollbackSteps: number;
  /** 被重抽层的 1-based 层号（诊断用）。 */
  retriedTurnNumber: number;
}

/** `!retry` 目标解析结果。 */
export type RetryTargetResult =
  | RetryTargetSuccess
  | { ok: false; reason: 'no_previous_turn' };

/** 提取层内用户输入：优先 `userInput`，否则取最后一条 user 对话。 */
function extractLayerUserInput(layer: TurnLayerSnapshot): string | undefined {
  const direct =
    typeof layer.userInput === 'string' ? layer.userInput.trim() : '';
  if (direct) return direct;
  const dialogue = Array.isArray(layer.dialogueAdded) ? layer.dialogueAdded : [];
  for (let index = dialogue.length - 1; index >= 0; index -= 1) {
    const entry = dialogue[index];
    if (!entry || entry.role !== 'user') continue;
    const content = String(entry.content ?? '').trim();
    if (content) return content;
  }
  return undefined;
}

function nonNegativeChatLength(value: unknown): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.trunc(raw);
}

/**
 * 解析 `!retry` 的重抽目标（纯函数）。
 *
 * - 场景 A：用户已在 Antigravity 点过撤回，`computeTurnRollback` 会弹出后缀层，
 *   目标即最早被弹出的那一轮，回退游标取该层 `stChatLengthBefore`；
 * - 场景 B：用户未撤回、直接在新楼层输入 `!retry`，目标为栈顶最近一轮；
 *   此时 `effectiveRollbackSteps = topLayer.initialNumSteps`，让新生成轮次能
 *   干净替换旧栈顶层（若是第 1 层被重抽则自动回落 full 模式）；
 * - 场景 C：无历史层或提取不到非空用户台词 → `no_previous_turn`。
 */
export function resolveRetryTarget(
  existingState: ConversationBridgeState | undefined,
  currentInitialNumSteps: number,
): RetryTargetResult {
  const layers = Array.isArray(existingState?.turnLayers)
    ? renumberLayers(existingState.turnLayers)
    : [];
  if (layers.length === 0) {
    return { ok: false, reason: 'no_previous_turn' };
  }

  const current = normalizeInitialNumSteps(currentInitialNumSteps);
  const plan = computeTurnRollback(layers, current);

  // 场景 A：先手动撤回，再发 !retry。
  if (plan.poppedLayers.length > 0) {
    const target = plan.poppedLayers[0];
    if (!target) return { ok: false, reason: 'no_previous_turn' };
    const userInput = extractLayerUserInput(target);
    if (!userInput) return { ok: false, reason: 'no_previous_turn' };
    return {
      ok: true,
      userInput,
      rollbackToChatLength: nonNegativeChatLength(target.stChatLengthBefore),
      poppedLayersCount: plan.poppedLayers.length,
      effectiveRollbackSteps: current,
      retriedTurnNumber: target.turnNumber,
    };
  }

  // 场景 B：未撤回，直接重抽栈顶最近一轮。
  const target = layers[layers.length - 1];
  if (!target) return { ok: false, reason: 'no_previous_turn' };
  const userInput = extractLayerUserInput(target);
  if (!userInput) return { ok: false, reason: 'no_previous_turn' };
  const effectiveRollbackSteps = normalizeInitialNumSteps(target.initialNumSteps);
  return {
    ok: true,
    userInput,
    rollbackToChatLength: nonNegativeChatLength(target.stChatLengthBefore),
    poppedLayersCount: 1,
    effectiveRollbackSteps:
      effectiveRollbackSteps > 0 ? effectiveRollbackSteps : current,
    retriedTurnNumber: target.turnNumber,
  };
}

/** 比较用归一化：折叠空白并裁剪首尾空白。 */
function normalizeForDialogueCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 常见「非剧情正文」成对标签块（思维链 / 面板 / 选项 / 状态栏 / 变量分析）。
 *
 * 口径来自真实「图灵 + NAI」形态：期望回复（ACP 原始输出）含
 * `<build>` / `<time>` / `<now_plot>` / `<UpdateVariable><Analysis>` /
 * `<critique>` / `<choices>`，而酒馆正则清洗后的历史只剥掉
 * `<build>` / `<Analysis>` / `<critique>` / `<choices>`，正文与
 * `<time>` / `<now_plot>` / `<JSONPatch>` 原样保留。
 *
 * `analysis` 大小写不敏感（正则带 `i`）：同时覆盖 `<Analysis>` 与
 * `<analysis>`，避免「变量分析块只在历史侧被剥离」造成每轮假分叉。
 */
const NON_STORY_XML_BLOCK_TAGS =
  'build|thinking|thought|critique|choices|status|analysis';

/**
 * 剥离常见的思考 / 面板 XML 块后再做空白归一化。
 *
 * 酒馆预设正则经常在发送前移除 `<build>` / `<critique>` / `<choices>` /
 * `<status>` / `<Analysis>` 等中间块，使同一楼层在提示词里只剩正文。层栈
 * 保留的是原始全文，两者直接比对会误判分叉；剥离后再比才能对齐。
 */
export function stripNonStoryXmlBlocks(value: string): string {
  const source = typeof value === 'string' ? value : '';
  const pattern = new RegExp(
    `<(${NON_STORY_XML_BLOCK_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1>`,
    'gi',
  );
  return normalizeForDialogueCompare(source.replace(pattern, ' '));
}

/**
 * 两段核心 / 全文的「前缀或子串」容忍匹配。
 *
 * @param minShorterLength 较短者最小长度；双方都有 `<User_Input>` 核心时传 0，
 *   仅一方有核心、与另一方全文比对时传 8（避免一句话里的短词误命中）。
 */
function coreMatchesOther(
  core: string,
  other: string,
  minShorterLength = 0,
): boolean {
  if (!core || !other) return false;
  if (core === other) return true;
  const [shorter, longer] = core.length <= other.length ? [core, other] : [other, core];
  if (shorter.length < minShorterLength) return false;
  if (shorter.length / longer.length < 0.85) return false;
  return longer.startsWith(shorter) || longer.includes(shorter);
}

/**
 * 判断两条对话是否视为同一条（容忍酒馆侧后处理差异）。
 *
 * 酒馆在拼装提示词时会执行宏替换 / 正则 / 状态栏清洗，因此模型实际看到的
 * 正文常与 Bridge 记录的原文不同。按以下顺序判定，任一命中即视为同一条：
 * 1. **精确匹配**：归一化后完全相等；
 * 2. **前缀匹配**：一方是另一方前缀且长度比 >= 0.8（尾部状态栏等微调）；
 * 3. **NAI `<User_Input>` 核心对齐**：双方都有核心时只比核心（核心不一致即
 *    真实改动 → 分叉）；仅一方有核心时把核心与另一方全文比对；
 * 4. **原样连续子串**：较短者 >= 40 字、比例 >= 0.45 且被较长者完整包含
 *    （ST 正则剥掉头部 `<build>` 与尾部 `<choices>` 的典型形态）；
 * 5. **中间非正文块剥离**：剥掉 `<critique>` 等成对块后双方一致 / 高度包含。
 *
 * 正文被真正编辑、划卡换回复、用户改动输入核心时，上述规则全部不命中，
 * 从而保证真实分叉 100% 被检测到。
 */
export function dialogueContentMatches(left: string, right: string): boolean {
  const a = normalizeForDialogueCompare(left);
  const b = normalizeForDialogueCompare(right);
  // 规则 1：精确匹配。
  if (a === b) return true;
  if (!a || !b) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];

  // 规则 2：既有前缀匹配（尾部落差视为后处理）。
  if (shorter.length / longer.length >= 0.8 && longer.startsWith(shorter)) {
    return true;
  }

  // 规则 3：NAI `<User_Input>` 核心对齐。
  const coreA = extractUserInputTagCore(a);
  const coreB = extractUserInputTagCore(b);
  if (coreA && coreB) {
    // 双方都有核心：只认可比核心；核心不一致说明用户真的改了输入，必须分叉。
    return coreMatchesOther(coreA, coreB);
  }
  if (coreA || coreB) {
    const core = coreA ?? coreB;
    const other = coreA ? b : a;
    if (core && coreMatchesOther(core, other, 8)) return true;
  }

  // 规则 4：ST 正则头尾剥离后的原样连续子串。
  if (
    shorter.length >= 40 &&
    shorter.length / longer.length >= 0.45 &&
    longer.includes(shorter)
  ) {
    return true;
  }

  // 规则 5：中间非正文标签块被剥离后的兜底对齐。
  const strippedA = stripNonStoryXmlBlocks(a);
  const strippedB = stripNonStoryXmlBlocks(b);
  if (strippedA !== a || strippedB !== b) {
    if (strippedA.length >= 40 && strippedB.length >= 40) {
      if (strippedA === strippedB) return true;
      const [sShorter, sLonger] =
        strippedA.length <= strippedB.length
          ? [strippedA, strippedB]
          : [strippedB, strippedA];
      if (
        sShorter.length / sLonger.length >= 0.8 &&
        sLonger.includes(sShorter)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * {@link findHiddenUserWindowAlignment} 的对齐事实（只读观测，绝不参与拼接）。
 */
interface HiddenUserWindowAlignment {
  /** 与 {@link findDialogueDivergence} 完全一致的结论：`-1` 或滑窗内分歧下标。 */
  divergence: number;
  /** 标准后缀对齐起点（`expectedAssistants.length - right.length`）。 */
  offset: number;
  /** 窗口首条助手楼层对齐到的 `expectedAssistants` 下标。 */
  start: number;
  /** 自 `start` 起逐条一致的助手楼层数（窗口内连续匹配长度）。 */
  matched: number;
  /**
   * 对齐来源，仅供只读分歧深度折算：
   * - `suffix`：标准后缀对齐（含窗口内尾部改动）；
   * - `earlier`：窗口在 assistant 子序列里命中更早位置；
   * - `rewritten`：窗口内首条助手楼层就完全不命中（整段被替换）。
   */
  mode: 'suffix' | 'earlier' | 'rewritten';
}

/**
 * 在 assistant 子序列上定位滑窗位置，返回 {@link HiddenUserWindowAlignment}。
 *
 * 本函数只做只读对齐，既供 {@link alignHiddenUserSuffix} 产出
 * `findDialogueDivergence` 的返回下标，也供
 * {@link computeDialogueDivergenceDepth} 还原「真实尾部受影响条数」。
 * 两处共用同一套匹配器与同一套分支顺序，结论绝不打架。
 *
 * @param left 期望历史（层栈重建的完整历史）。
 * @param right 实际历史（本轮提示词里的历史视图，全部为 assistant）。
 * @param matchesAt 与 {@link dialogueContentMatches} 完全一致的逐条比较器。
 * @returns 对齐事实；`null` 表示本分支不适用（交回既有滑窗逻辑）。
 */
function findHiddenUserWindowAlignment(
  left: readonly TurnLayerDialogue[],
  right: readonly TurnLayerDialogue[],
  matchesAt: (
    a: TurnLayerDialogue | undefined,
    b: TurnLayerDialogue | undefined,
  ) => boolean,
): HiddenUserWindowAlignment | null {
  if (right.length === 0 || right.length >= left.length) return null;
  if (!right.every((item) => item.role === 'assistant')) return null;
  if (!left.some((item) => item.role === 'user')) return null;
  const expectedAssistants = left.filter((item) => item.role === 'assistant');
  // 助手楼层不够多时与「尾删」无差别，交回既有逻辑，绝不臆造对齐。
  if (expectedAssistants.length < right.length) return null;

  const offset = expectedAssistants.length - right.length;
  /** 从 `expectedAssistants[start]` 起逐条对齐，返回首个分歧下标或全对齐。 */
  const alignAt = (start: number): number => {
    for (let index = 0; index < right.length; index += 1) {
      if (!matchesAt(expectedAssistants[start + index], right[index])) return index;
    }
    return right.length;
  };

  // a) 标准后缀对齐：只丢了最早的若干条助手楼层 → 正常前进。
  const suffixMatch = alignAt(offset);
  if (suffixMatch === right.length) {
    return {
      divergence: -1,
      offset,
      start: offset,
      matched: right.length,
      mode: 'suffix',
    };
  }
  if (suffixMatch > 0) {
    return {
      divergence: suffixMatch,
      offset,
      start: offset,
      matched: suffixMatch,
      mode: 'suffix',
    };
  }

  // b) 首条助手回复在期望历史里更早的位置出现：仍是滑动窗口，
  //    但窗口内若有不一致，返回窗口内下标。
  for (let start = 0; start < offset; start += 1) {
    if (!matchesAt(expectedAssistants[start], right[0])) continue;
    const matched = alignAt(start);
    // 窗口内全部一致，但没有覆盖到 expectedAssistants 末尾：ST 删除了尾部楼层。
    if (matched === right.length) {
      return {
        divergence: Math.max(0, right.length - 2),
        offset,
        start,
        matched,
        mode: 'earlier',
      };
    }
    return { divergence: matched, offset, start, matched, mode: 'earlier' };
  }

  // c) 全部不命中：正文已被整体改写 / 划卡替换成另一段回复 → 必须判分叉。
  return {
    divergence: alignAt(0),
    offset,
    start: 0,
    matched: 0,
    mode: 'rewritten',
  };
}

/**
 * 酒馆滑窗隐藏全部历史 `user` 楼层时，返回滑窗内首个分歧下标。
 *
 * 语义与 {@link findDialogueDivergence} 的滑窗分支完全一致，实现委托给
 * {@link findHiddenUserWindowAlignment}（该函数同时提供分歧深度所需的对齐事实）。
 *
 * @param left 期望历史（层栈重建的完整历史）。
 * @param right 实际历史（本轮提示词里的历史视图，全部为 assistant）。
 * @param matchesAt 与 {@link dialogueContentMatches} 完全一致的逐条比较器。
 * @returns 分歧下标；`null` 表示本分支不适用（调用方继续既有尾删逻辑）。
 */
function alignHiddenUserSuffix(
  left: readonly TurnLayerDialogue[],
  right: readonly TurnLayerDialogue[],
  matchesAt: (
    a: TurnLayerDialogue | undefined,
    b: TurnLayerDialogue | undefined,
  ) => boolean,
): number | null {
  const alignment = findHiddenUserWindowAlignment(left, right, matchesAt);
  return alignment === null ? null : alignment.divergence;
}

/**
 * 逐条比较两条历史楼层：角色与正文都判定为同一条时才相等。
 *
 * 与 {@link findDialogueDivergence} 内部使用的比较器完全一致（正文口径委托
 * {@link dialogueContentMatches}，容忍酒馆侧正则 / 宏替换造成的表层差异）。
 */
function dialogueEntriesMatch(
  a: TurnLayerDialogue | undefined,
  b: TurnLayerDialogue | undefined,
): boolean {
  return !!a && !!b && a.role === b.role && dialogueContentMatches(a.content, b.content);
}

/**
 * 比较期望历史与实际历史，返回首个分歧下标；完全一致时返回 -1。
 *
 * 期望历史覆盖全部存活层，因此酒馆侧任意深度的编辑 / 划卡 / 删除都能被发现。
 *
 * Step 11.6：酒馆 `max_context` 达到上限后会从 `/v1/chat/completions` 提示词
 * **前端**滑出最早消息，此时 `actual` 是 `expected` 的后缀（tail）。这属于正常
 * 滑动窗口，绝不能再报「分歧」并每轮灌入 4KB 同步块：
 * - 后缀完全对齐 → `-1`；
 * - 后缀内某条被编辑 → 返回该条在 `actual` 中的下标；
 * - 尾部被删除（`startIdx + actual.length < expected.length`）→ 返回
 *   `max(0, actual.length - 2)`，让新的尾部重新同步。
 *
 * #13：酒馆预设 / 数据库正则把历史 `user` 楼层整体隐藏、`actual` 只剩连续
 * `assistant` 后缀时，上述原始下标对齐会逐轮错位并误报分叉。这种情况交由
 * {@link alignHiddenUserSuffix} 在 assistant 子序列上对齐（详见其文档）。
 */
export function findDialogueDivergence(
  expected: readonly TurnLayerDialogue[] | undefined | null,
  actual: readonly TurnLayerDialogue[] | undefined | null,
): number {
  const left = Array.isArray(expected) ? expected : [];
  const right = Array.isArray(actual) ? actual : [];

  if (left.length === 0 || right.length === 0) {
    return left.length === right.length ? -1 : Math.min(left.length, right.length);
  }

  /** 与 {@link dialogueContentMatches} 完全一致的逐条比较（角色 + 正文）。 */
  const matchesAt = dialogueEntriesMatch;

  /** 从 `left[start]` 起逐条对齐，返回首个分歧下标或 `right.length`（全对齐）。 */
  const alignedAt = (start: number): number => {
    for (let index = 0; index < right.length; index += 1) {
      if (!matchesAt(left[start + index], right[index])) return index;
    }
    return right.length;
  };

  // ---- 滑动窗口：实际历史比期望历史短 ------------------------------
  if (right.length < left.length) {
    const offset = left.length - right.length;

    // 1) 标准后缀对齐：只丢了最前面 `offset` 条 → 正常前进。
    const suffixMatch = alignedAt(offset);
    if (suffixMatch === right.length) return -1;

    // 2) 酒馆滑窗隐藏了全部历史 `user` 楼层：`actual` 只剩连续的 assistant
    //    后缀（预设 / 数据库正则把旧 user 楼层隐藏或收编）。
    //    期望历史里 user 与 assistant 交替，按原始下标做后续任何对齐都必然
    //    错位（逐轮误报分叉、反复重灌 `### Synced Dialogue`），因此这里改用
    //    **assistant 子序列**并按与标准滑窗完全一致的语义给出结论。
    //    仅在「`actual` 全为 assistant 且期望历史混有 user」时生效；其余所有
    //    同时含 user 与 assistant 的形态（含全部既有单测）一律走下面原逻辑。
    const hiddenUserDivergence = alignHiddenUserSuffix(left, right, matchesAt);
    if (hiddenUserDivergence !== null) return hiddenUserDivergence;

    if (suffixMatch > 0) return suffixMatch;

    // 3) 首条消息在期望历史中更早的位置出现：仍视为滑动窗口，
    //    但窗口内若有不一致，返回窗口内下标。
    for (let start = 0; start < offset; start += 1) {
      if (!matchesAt(left[start], right[0])) continue;
      const matched = alignedAt(start);
      if (matched > 0) {
        // 窗口内全部一致，但没有覆盖到期望历史末尾：ST 侧删除了尾部消息。
        if (matched === right.length) return Math.max(0, right.length - 2);
        return matched;
      }
    }

    // 4) 尾部被删除：前缀全部一致，但没有覆盖到期望历史的末尾。
    for (let index = 0; index < right.length; index += 1) {
      const a = left[index];
      const b = right[index];
      if (!a || !b) return index;
      if (a.role !== b.role) return index;
      if (!dialogueContentMatches(a.content, b.content)) return index;
    }
    return Math.max(0, right.length - 2);
  }

  // ---- 等长 / 实际更长：逐条比较 ------------------------------------
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) return index;
    if (a.role !== b.role) return index;
    if (!dialogueContentMatches(a.content, b.content)) return index;
  }
  return left.length === right.length ? -1 : limit;
}

/**
 * 计算只读的「历史分歧深度」（会话保鲜判定用）。
 *
 * `findDialogueDivergence` 在滑窗分支返回的是 **`actual`（滑窗）内的下标**，
 * 直接拿 `expected.length - div` 会把「重 roll 最新 1 轮」误算成整段历史的深度
 * 分歧（例如 `expected` 40 条、滑窗 2 条助手、`div = 0` → 误报 40）。本函数
 * 按**真实尾部受影响条数**折算，绝不改变 {@link findDialogueDivergence} 的返回值、
 * 也不参与任何 Diff 拼接 / 哈希逻辑。
 *
 * 口径：
 * - 无分歧（`div === -1`）→ `0`；
 * - 完整历史对齐（等长 / 实际更长 / 从下标 0 对齐）→ 既有语义
 *   `max(1, expected.length - div)`；
 * - 隐藏 `user` 滑窗 → 在 assistant 子序列上还原对齐起点，
 *   深度 = `(被丢弃助手楼层数 + 窗口内未匹配助手楼层数) * 2`；
 * - 普通滑窗 → 只统计对齐起点之后真正未匹配的尾部条数（至少 `1`）。
 *
 * @param expected 期望历史（层栈重建的完整历史）。
 * @param actual 实际历史（本轮提示词里的历史视图）。
 * @returns 非负整数分歧深度；无分歧恒为 `0`。
 */
export function computeDialogueDivergenceDepth(
  expected: readonly TurnLayerDialogue[] | undefined | null,
  actual: readonly TurnLayerDialogue[] | undefined | null,
): number {
  const left = Array.isArray(expected) ? expected : [];
  const right = Array.isArray(actual) ? actual : [];
  if (left.length === 0) return 0;
  const divergence = findDialogueDivergence(left, right);
  if (divergence < 0) return 0;
  if (right.length === 0) {
    return Math.max(1, left.length - divergence);
  }
  // 完整历史对齐：`div` 就是 `expected` 内的真实分歧下标，沿用既有语义。
  if (right.length >= left.length) {
    return Math.max(1, left.length - divergence);
  }

  /** 从 `left[start]` 起逐条对齐，返回首个分歧下标或 `right.length`（全对齐）。 */
  const alignedAt = (start: number): number => {
    for (let index = 0; index < right.length; index += 1) {
      if (!dialogueEntriesMatch(left[start + index], right[index])) return index;
    }
    return right.length;
  };
  const offset = left.length - right.length;

  /** 尾部真实未匹配条数：自对齐起点 `start` 起未覆盖到的期望历史长度。 */
  const tailDepth = (start: number, matched: number): number =>
    // 尾部被删除 / 改写时 `matched` 可能已覆盖到 `left` 末尾，此时至少记 1。
    Math.max(1, left.length - start - matched);

  // 隐藏 `user` 滑窗：`findDialogueDivergence` 在「后缀全对齐」之外优先走本分支，
  // 因此这里必须先按 assistant 子序列还原对齐起点，再折算受影响助手楼梯数。
  const suffixMatch = alignedAt(offset);
  const hiddenUser = findHiddenUserWindowAlignment(left, right, dialogueEntriesMatch);
  if (hiddenUser && hiddenUser.divergence !== -1) {
    // 整段滑窗完全不命中（所有助手楼层都被替换）→ 按窗口自身规模兜底。
    if (hiddenUser.mode === 'rewritten') {
      return Math.max(1, right.length * 2);
    }
    // 早期助手楼层被丢弃（重 roll / 回溯删除）时窗口会前移：真实受影响助手
    // 楼梯数 = 丢弃数 + 窗口内未匹配数；窗口内尾部改动则丢弃数为 0。
    // 丢弃数只能在 assistant 子序列坐标里计算，绝不能直接用原始历史长度差。
    const dropped = Math.max(0, hiddenUser.offset - hiddenUser.start);
    return Math.max(1, (dropped + right.length - hiddenUser.matched) * 2);
  }
  // 隐藏 `user` 滑窗但尾部完全对齐（正常前进）：即便标准后缀对齐因角色错位而
  // 返回非 -1，也绝不把它算成分歧深度。
  if (hiddenUser) return 0;

  // 普通滑窗的标准后缀对齐命中（含窗口内尾部改动）：`findDialogueDivergence`
  // 在隐藏 `user` 分支不适用时按该下标返回，这里沿用同一口径。
  if (suffixMatch > 0) return tailDepth(offset, suffixMatch);

  // 普通滑窗：首条消息命中更早位置时，按该起点之后真正未匹配的尾部条数计算。
  for (let start = 0; start < offset; start += 1) {
    if (!dialogueEntriesMatch(left[start], right[0])) continue;
    return tailDepth(start, alignedAt(start));
  }

  // 兜底：无法定位对齐起点时沿用既有「未匹配尾部长度」口径。
  return Math.max(1, left.length - divergence);
}

/**
 * 遗留扁平状态升级：把已有哈希折叠为合成基础层。
 *
 * 升级前的 `bridge-state.json` 没有 `turnLayers`，只有一坨扁平
 * `injectedSystemHashes`。把这些哈希挂到步数更小的合成 `full` 层上，
 * 升级后的首轮即可保持增量语义，同时回退时仍能保住角色卡。
 */
function buildLegacyBaseLayer(
  conversationState: ConversationBridgeState | undefined,
  normalizedSteps: number,
): TurnLayerSnapshot | null {
  const hashes = normalizeStoredHashes(conversationState?.injectedSystemHashes);
  if (hashes.length === 0) return null;
  const lastSteps = normalizeInitialNumSteps(conversationState?.lastInitialNumSteps);
  const baseSteps =
    lastSteps > 0 && (normalizedSteps === 0 || lastSteps < normalizedSteps)
      ? lastSteps
      : Math.max(0, normalizedSteps - 1);
  return {
    initialNumSteps: baseSteps,
    turnNumber: 1,
    mode: 'full',
    addedSystemHashes: hashes,
    baseDialogue: [],
    dialogueAdded: [],
    // P0-1：合成层没有真实楼层游标，这里只能是占位值 0；computeTurnRollback
    // 明确把 `<= 0` 视为"未观测"，绝不据此下发截断指令。
    stChatLengthBefore: 0,
    stChatLengthAfter: 0,
  };
}

/**
 * 构造 `<tavern_recent_context_sync>` 内容（无分叉时返回空数组）。
 *
 * 触发场景：
 * 1. Antigravity 侧回退（`poppedLayers > 0`）：同步酒馆存活历史，给出续写起点；
 * 2. 酒馆侧在任意深度编辑/划卡/删除：从最早分歧点全量同步到末尾。
 *
 * 正常前进且历史完全一致时返回空数组，绝不重复灌历史对话。
 */
function buildRecentContextSync(
  priorDialogue: readonly TurnLayerDialogue[],
  expectedHistory: readonly TurnLayerDialogue[],
  poppedLayers: readonly TurnLayerSnapshot[],
  options: {
    /**
     * 情况 B / C：即便 `divergence === -1` 也要同步尾部对话。
     *
     * 玩家选了历史版本（`2/3`）或 AGY 撤回了栈顶层时，`priorDialogue` 与
     * 存活层期望历史可能完全一致（`transcript.jsonl` 尚未截断），但本轮必须
     * 明确把「所选版本正文」作为唯一基准重新声明。
     */
    forceTailSync?: boolean;
  } = {},
): TurnLayerDialogue[] {
  if (priorDialogue.length === 0) return [];
  const divergence =
    expectedHistory.length > 0
      ? findDialogueDivergence(expectedHistory, priorDialogue)
      : -1;
  const rolledBack = poppedLayers.length > 0;

  if (!rolledBack && divergence === -1) {
    if (options.forceTailSync !== true) return [];
    // 强制尾部同步：只取最近若干条，绝不像真实分叉那样全量重灌。
    return priorDialogue.slice(
      Math.max(0, priorDialogue.length - ROLLBACK_SYNC_WINDOW),
    );
  }
  if (divergence !== -1) {
    const start = Math.max(0, divergence - 1);
    return priorDialogue.slice(start);
  }

  // 纯回退：酒馆历史仍与存活层一致，只需给出续写起点。
  return priorDialogue.slice(Math.max(0, priorDialogue.length - ROLLBACK_SYNC_WINDOW));
}

/**
 * 去重并截断，但**优先保留 `priority`**（段落哈希 / 排序块哈希 / 行哈希）。
 *
 * 只有 `priority` 全部收下且仍有余额时，才按顺序补入 `secondary`。因此即便
 * 调用方显式传入很小的 `maxStoredHashes`，最早的段落哈希也绝不会被后面的行
 * 哈希挤掉，第 2 轮不会因为截断而重复注入首轮静态预设。
 */
function mergeHashes(
  priority: readonly string[],
  secondary: readonly string[],
  maxStoredHashes: number,
): string[] {
  const limit = Math.max(0, Math.trunc(maxStoredHashes));
  const result = dedupeHashes(priority).slice(0, limit);
  if (result.length >= limit) return result;
  const seen = new Set(result);
  for (const hash of secondary) {
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    result.push(hash);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * 预测本轮模式（供 `PREPARE_TURN` 提前告知 UI）。
 *
 * 与 {@link buildDiffPrompt} 使用完全相同的判定条件，保证预告与实际一致：
 * - 层栈存在时，存活层为空（回退到第 1 层）必然全量；
 * - 旧版扁平状态（无层栈）保持原逻辑：无哈希即全量。
 */
export function predictDiffMode(
  conversationState: ConversationBridgeState | undefined,
  characterName: string,
  chatId: string,
  forceFull = false,
  initialNumSteps = 0,
): 'full' | 'incremental' {
  if (forceFull || conversationState?.forceFullNextTurn === true) return 'full';
  if (!conversationState) return 'full';

  const layers = conversationState.turnLayers;
  const hasLayers = Array.isArray(layers) && layers.length > 0;
  if (hasLayers) {
    const plan = computeTurnRollback(layers, initialNumSteps);
    if (plan.survivingLayers.length === 0) return 'full';
  } else {
    if (normalizeStoredHashes(conversationState.injectedSystemHashes).length === 0) {
      return 'full';
    }
    // 旧版扁平状态：步数回退同样必须全量重建（96fbcd50 现场根因）。
    const organized = normalizeInitialNumSteps(initialNumSteps);
    const previousSteps = normalizeInitialNumSteps(
      conversationState.lastInitialNumSteps,
    );
    if (organized > 0 && previousSteps > 0 && organized <= previousSteps) {
      return 'full';
    }
  }

  const previousKey = String(conversationState.chatKey ?? '').trim();
  const nextKey = buildChatKey(characterName, chatId);
  if (
    !isBlankChatKey(previousKey) &&
    !isBlankChatKey(nextKey) &&
    previousKey !== nextKey
  ) {
    return 'full';
  }
  return 'incremental';
}

/**
 * 模式 C（Phase 3）撤回接口预留。
 *
 * 清空指定会话的已注入哈希并重置刷新计数，使下一轮自动回落模式 A 全量注入。
 * Phase 3 的编辑/划卡/撤回可直接复用该入口，无需改动引擎内部逻辑。
 */
export function rewindConversationState(
  conversationState: ConversationBridgeState | undefined,
): ConversationBridgeState | undefined {
  if (!conversationState) return undefined;
  return {
    ...conversationState,
    injectedSystemHashes: [],
    turnLayers: [],
    turnsSinceRefresh: 0,
    lastFullInjectTurn: 0,
    totalTurns: 0,
    forceFullNextTurn: false,
    updatedAt: new Date().toISOString(),
  };
}

/** 读取消息数组长度（非法输入按 0 处理）。 */
function inputMessageCount(messages: readonly ChatMessage[] | undefined | null): number {
  return Array.isArray(messages) ? messages.length : 0;
}

/**
 * 构建本轮注入提示词。
 *
 * 层栈语义（Step 11.3）：
 * - 先按 `initialNumSteps` 弹出被回退的层后缀（任意深度）；
 * - `injectedSystemHashes` 严格等于存活层 `addedSystemHashes` 的并集，
 *   因此被弹出层注入的世界书 / 数据库召回会在本层重新注入；
 * - 存活层为空（回退到第 1 层）时强制 `full`，重建角色卡与开场白；
 * - 酒馆历史与存活层期望历史发生分歧时输出 `<tavern_recent_context_sync>`。
 *
 * @param messages SillyTavern 发往 Bridge 的 OpenAI 消息数组。
 * @param lastUserInput Antigravity 原生用户输入（用于剥离末尾重复 user 消息）。
 * @param conversationState 该 `conversationId` 的上一轮状态（缺失/空哈希 → 模式 A）。
 * @param characterName UI 心跳上报的当前角色名。
 * @param chatId UI 心跳上报的当前聊天 ID。
 * @param initialNumSteps `PreInvocation` 上报的 transcript 步数锚点。
 */
export function buildDiffPrompt(
  messages: readonly ChatMessage[] | undefined | null,
  lastUserInput: string,
  conversationState: ConversationBridgeState | undefined,
  characterName: string,
  chatId: string,
  initialNumSteps: number,
  options: DiffPromptOptions = {},
): DiffPromptResult {
  const parsed = parsePromptMessages(messages, lastUserInput, {
    compatAssistantPrefill: options.compatAssistantPrefill,
    isContinue: options.isContinue,
  });
  const totalInputMessages = inputMessageCount(messages);
  const maxStoredHashes = positiveInteger(
    options.maxStoredHashes,
    DEFAULT_MAX_STORED_HASHES,
  );
  // 需求 D：默认（不传或传 0）**关闭**定期自动重灌 `<tavern_core_reminder>`；
  // 显式传入正整数时照常按该间隔刷新。
  const refreshIntervalTurns = normalizeRefreshInterval(
    options.refreshIntervalTurns,
    DEFAULT_REFRESH_INTERVAL_TURNS,
  );
  const normalizedName = characterName.trim();
  const normalizedChatId = chatId.trim();
  const chatKey = buildChatKey(normalizedName, normalizedChatId);
  const normalizedSteps = normalizeInitialNumSteps(initialNumSteps);

  // ---- 层栈回退（任意深度） ----------------------------------------
  // 切换角色 / 聊天（chatKey 变化）必须彻底丢弃旧层栈，否则旧角色卡哈希会污染新会话。
  const previousChatKey = String(conversationState?.chatKey ?? '').trim();
  const nextChatKey = buildChatKey(characterName.trim(), chatId.trim());
  const identityChanged =
    !isBlankChatKey(previousChatKey) &&
    !isBlankChatKey(nextChatKey) &&
    previousChatKey !== nextChatKey;

  const existingLayers = identityChanged
    ? []
    : Array.isArray(conversationState?.turnLayers)
      ? conversationState.turnLayers
      : [];

  // 旧版扁平状态兼容：层栈为空但步数回退时，重置全部增量锚点。
  const legacyRewind =
    existingLayers.length === 0 &&
    normalizedSteps > 0 &&
    (conversationState?.lastInitialNumSteps ?? 0) > 0 &&
    normalizedSteps <= (conversationState?.lastInitialNumSteps ?? 0);

  // 升级路径：扁平哈希折叠为合成基础层，保证升级后首轮仍是增量。
  const legacyBaseLayer =
    existingLayers.length === 0 && !legacyRewind
      ? buildLegacyBaseLayer(conversationState, normalizedSteps)
      : null;
  const effectiveLayers = legacyBaseLayer
    ? [legacyBaseLayer]
    : existingLayers;

  // 并行 Swipe（酒馆里保留原楼层为 `1/N`、把新回复写到 `N/N`）：
  // 必须显式借助 `rollbackSteps`（外部传入 `topLayer.initialNumSteps`）把栈顶
  // 旧层弹出 —— 这样该层新增的 `addedSystemHashes`（本轮世界书 / 数据库召回）
  // 会自动释放并在新层重新下发，而存活层的静态预设哈希绝不重复灌。
  // 若被重抽的正是第 1 层，存活层为空 → 自动回落 `full` 重建角色卡。
  const isParallelSwipe = options.isParallelSwipe === true;
  // 情况 C：AGY 撤回了栈顶层，但玩家在酒馆选中了历史 swipe 继续发下一句。
  const preserveSwipedTopLayer = options.preserveSwipedTopLayer === true;

  // `!retry` 场景 B 需要按栈顶旧层的步数弹出，而新层快照仍记录本轮真实步数，
  // 保证后续撤回锚点单调准确（见 DiffPromptOptions.rollbackSteps）。
  const rollbackSteps = isParallelSwipe
    ? normalizeInitialNumSteps(options.rollbackSteps ?? normalizedSteps)
    : options.rollbackSteps !== undefined
      ? normalizeInitialNumSteps(options.rollbackSteps)
      : normalizedSteps;
  const forceFull =
    options.forceFull === true || conversationState?.forceFullNextTurn === true;

  const plan = computeTurnRollback(effectiveLayers, rollbackSteps);
  const poppedLayers = plan.poppedLayers;
  const survivingLayers = plan.survivingLayers;
  // 并行 Swipe / 情况 C 绝不删楼：酒馆楼层总数没有增加（或玩家已选定历史版本），
  // 这两种模式下永远不下发截断目标。
  const rollbackToChatLength =
    isParallelSwipe || preserveSwipedTopLayer ? null : plan.rollbackToChatLength;
  // 情况 C 的栈顶层被弹出后仍然「代表玩家选中的历史版本」，必须单独持有引用。
  const preservedTopLayer =
    preserveSwipedTopLayer && poppedLayers.length > 0
      ? poppedLayers[0] ?? null
      : null;
  // 并行 Swipe 的新栈顶层：在上一版基础上 +1（首版按 1 计），
  // 供下一轮继续判定情况 A / B / C。
  const nextSwipeCount = Math.max(
    1,
    finiteNonNegativeInteger(options.previousSwipeCount) + 1,
  );

  // 需求 E：本轮活跃预设快照（清洗后可能为 undefined，旧版调用方无需传参）。
  const currentPreset = normalizePresetSnapshot(options.presetSnapshot);

  // 并行 Swipe：旧版层已被本轮弹出，若它恰好是第 1 层则存活层为空、引擎本就
  // 自动回落 `full`；但 `predictDiffMode` 会按「步数回退」再判一次，
  // 这里必须显式传入弹出后的存活状态，避免出现预告与实际不一致。
  const predictedFromState: ConversationBridgeState | undefined = isParallelSwipe
    ? {
        ...(conversationState ?? {
          characterName: normalizedName,
          chatId: normalizedChatId,
          chatKey,
          injectedSystemHashes: [],
          totalTurns: 0,
          turnsSinceRefresh: 0,
          lastFullInjectTurn: 0,
          lastInitialNumSteps: 0,
          updatedAt: new Date().toISOString(),
        }),
        turnLayers: survivingLayers,
        lastInitialNumSteps: normalizeInitialNumSteps(
          survivingLayers[survivingLayers.length - 1]?.initialNumSteps ?? 0,
        ),
      }
    : conversationState;
  const mode = predictDiffMode(
    predictedFromState,
    normalizedName,
    normalizedChatId,
    forceFull || legacyRewind,
    rollbackSteps,
  );

  // 酒馆侧本轮之前的完整对话（已剥离末尾与原生输入重复 / 已被尾部块覆盖的 user 消息）。
  const priorDialogue: TurnLayerDialogue[] = parsed.dialogueMessages.map(
    (message) => ({ role: message.role, content: message.content }),
  );

  // NAI 召回可能把本轮用户输入扩写成上万字，而预设没有 <latest_human_message>
  // 之类的尾部块把它覆盖掉。此时这条消息会留在对话末尾：若直接当作历史，
  // 既会比 baselineHistory 多一条而误触发 <tavern_recent_context_sync>，
  // 又会在首层同时进入 baseDialogue 与 dialogueAdded。这里把它精准拆出来：
  // - 历史对齐只用 historyPriorDialogue（不含本轮扩写）；
  // - 本轮层快照 / 增量注入仍原样记录该正文（下轮对齐才不会假分叉）。
  let expandedTailUser: string | undefined;
  let historyPriorDialogue = priorDialogue;
  if (
    !parsed.hadDuplicateTailUser &&
    !parsed.hadCoveredTailUser &&
    priorDialogue.length > 0
  ) {
    const lastPrior = priorDialogue[priorDialogue.length - 1];
    if (
      lastPrior &&
      lastPrior.role === 'user' &&
      isExpandedTailUserMessage(lastPrior.content, lastUserInput)
    ) {
      expandedTailUser = lastPrior.content;
      historyPriorDialogue = priorDialogue.slice(0, -1);
    }
  }

  // 兼容预填：被剥离的末尾 assistant 正文只透传给调用方（提示词尾部），
  // **绝不**进入 `dialogueAdded` / `baseDialogue` / 哈希基线，
  // 否则下一轮的历史对齐会稳定多出一条并触发 `### Synced Dialogue` 抖动。
  const trailingAssistantPrefill = parsed.trailingAssistantPrefill;

  // 本层用户输入以酒馆实际写入的正文为准（转义后与下轮快照完全一致）。
  // 三种来源都必须原样回填：酒馆聊天里存的就是这段正文，层快照少一个字都会
  // 让下一轮的历史对齐检测误判为「酒馆侧分叉」并灌入整块同步提示词。
  const currentUserContent =
    expandedTailUser ??
    parsed.duplicateTailUserContent ??
    parsed.coveredTailUserContent ??
    escapeTavernTags(String(lastUserInput ?? '').trim());
  let dialogueAdded: TurnLayerDialogue[] = currentUserContent
    ? [{ role: 'user', content: currentUserContent }]
    : [];

  // 首层记录栈底历史（开场白等）；后续层只记本层增量，避免重复与 O(N²) 体积。
  // 首层还必须防止同一条消息被双记：strict / None 模式下本轮用户消息可能没被
  // isDuplicateUserMessage 剥离，若栈底末尾与 currentUserContent 判定为同一条，
  // 就只保留在 dialogueAdded，避免层历史出现两条一模一样的 user 楼层。
  let baseDialogue: TurnLayerDialogue[] =
    survivingLayers.length === 0 ? historyPriorDialogue : [];
  if (survivingLayers.length === 0 && expandedTailUser) {
    // 首层：这条扩写消息本身就位于酒馆历史末尾，直接作为栈底历史完整保留，
    // 整层历史里只出现一次即可，绝不再重复写入 dialogueAdded。
    // currentUserContent 仍会写入层快照的 userInput，保证 !retry 能取回本轮台词。
    baseDialogue = priorDialogue.slice();
    dialogueAdded = [];
  } else if (
    survivingLayers.length === 0 &&
    currentUserContent &&
    baseDialogue.length > 0
  ) {
    const lastBase = baseDialogue[baseDialogue.length - 1];
    if (
      lastBase &&
      lastBase.role === 'user' &&
      dialogueContentMatches(lastBase.content, currentUserContent)
    ) {
      baseDialogue = baseDialogue.slice(0, -1);
    }
  }

  // 基线历史 = 存活层的完整历史（截至上一层助手回复）。
  // `priorDialogue` 应与它逐条一致；任何差异都代表酒馆侧分叉。
  const baselineHistory = buildLayerHistory(survivingLayers);

  // Step 11.6：本层开始前的原始 chat 游标。
  // 1) 浏览器 `calling_generate` 追踪（最准确，含全部插件楼层）；
  // 2) 存活层 `stChatLengthAfter` 与 `priorDialogue.length` 取大，
  //    绝不让 `max_context` 截断后的较短提示词把游标反向缩小。
  const previousSurvivor = survivingLayers[survivingLayers.length - 1];
  const reportedBefore = Number(options.stChatLengthBefore);
  const stChatLengthBefore =
    Number.isFinite(reportedBefore) && reportedBefore >= 0
      ? Math.trunc(reportedBefore)
      : previousSurvivor
        ? Math.max(previousSurvivor.stChatLengthAfter, priorDialogue.length)
        : priorDialogue.length;
  const reportedAfter = Number(options.stChatLengthAfter);
  const stChatLengthAfter =
    Number.isFinite(reportedAfter) && reportedAfter >= stChatLengthBefore
      ? Math.trunc(reportedAfter)
      : stChatLengthBefore + 2;

  /* ---- 情况 A / B / C：下一轮续聊防串戏 ---- */
  // 「上一轮」在层栈里对应的层：正常前进时是存活层栈顶；情况 C 时该层已被
  // 本轮弹出，落点为 `preservedTopLayer`（即 `poppedLayers[0]`）。
  // 并行 Swipe 属于「同一轮再次生成」，不存在续聊串戏问题，故不参与本判定。
  const previousTopLayer = isParallelSwipe
    ? null
    : preserveSwipedTopLayer
      ? preservedTopLayer
      : survivingLayers.length > 0
        ? survivingLayers[survivingLayers.length - 1] ?? null
        : null;
  const previousTopSwipeCount = Math.max(
    0,
    Number(previousTopLayer?.swipeCount) || 0,
  );
  // 并行 Swipe / 情况 C 下，栈顶层就是「玩家刚刚重抽 / 选定的那一轮」，
  // 此时它已被本轮弹出；否则它仍在 `survivingLayers` 末尾。
  const previousDialogueDivergence = findDialogueDivergence(
    baselineHistory,
    historyPriorDialogue,
  );
  // 情况 B：玩家在酒馆里切回了该轮的历史版本（`2/3`、`2/5`），导致历史
  // 对齐命中栈顶层；或情况 C 的 `preserveSwipedTopLayer`。
  const selectedHistoricalDraft =
    !isParallelSwipe &&
    (preserveSwipedTopLayer ||
      (!!previousTopLayer &&
        previousTopSwipeCount > 0 &&
        previousDialogueDivergence !== -1));
  // 情况 B 且栈顶层**仍在**存活层里：必须把该层独有哈希排除出已知基线，
  // 让「第 3 轮首次触发的世界书增量」在本轮自动补回（静态预设绝不重复灌）。
  // 并行 Swipe / 情况 C 时该层已被弹出，`survivingLayers` 的并集天然释放。
  const releaseSurvivingTopLayerHashes =
    selectedHistoricalDraft &&
    !preserveSwipedTopLayer &&
    survivingLayers.length > 0 &&
    previousDialogueDivergence !== -1;
  // 情况 A：无分叉、玩家就停留在最新版 `N/N`，但该轮确实抽过并行卡。
  const canonicalSelectionOnly =
    !isParallelSwipe &&
    !selectedHistoricalDraft &&
    previousTopSwipeCount > 0;

  // 历史对齐必须使用「去掉本轮扩写用户消息」的视图；否则会稳定多出一条，
  // 每轮都倒出上一楼并触发假分叉。
  const syncMessages = buildRecentContextSync(
    historyPriorDialogue,
    baselineHistory,
    isParallelSwipe || preserveSwipedTopLayer ? [] : poppedLayers,
    { forceTailSync: selectedHistoricalDraft },
  );
  // 情况 B / C：明确声明「此前同轮其它草稿已作废，以当前对齐对话为唯一基准」。
  const recentSync = formatRecentContextSync(
    syncMessages,
    selectedHistoricalDraft
      ? '以下为当前已对齐的剧情对话（按时间顺序，截止到本轮用户消息之前）。同一轮此前生成的其它备选草稿均已作废，请仅以本段对话作为唯一剧情基准继续叙事，不要复述这些内容。'
      : undefined,
  );
  // 情况 A：不重复灌原文，只用一句极短定稿声明阻断模型被同轮废弃草稿串戏。
  const canonicalSelectionNotice = canonicalSelectionOnly
    ? formatCanonicalSelectionNotice()
    : '';
  // ---- 需求 E：无感预设变更自动声明（观测点提前到分支之前） ----------------
  // 取存活层中最近一个带 `presetSnapshot` 的层作为上一次观测点；四类变化全无
  // 时输出 0 字节（此时系统提示词长度与此前完全一致）。这里提前到模式分支之前
  // 只是为了让 `baseStats` 能读到只读观测字段，绝不改变任何既有输出。
  let prevPreset: PresetSnapshot | undefined;
  for (let index = survivingLayers.length - 1; index >= 0; index -= 1) {
    const candidate = survivingLayers[index]?.presetSnapshot;
    if (!candidate) continue;
    prevPreset = candidate;
    break;
  }
  const presetDiff =
    prevPreset && currentPreset
      ? diffPresetSnapshots(prevPreset, currentPreset)
      : null;

  // Batch 2 只读观测：会话保鲜判定需要「历史分歧深度」，但**绝不改变**任何
  // 既有 Diff 拼接输出与哈希逻辑。
  // 口径：#16 起改由 computeDialogueDivergenceDepth 统一折算——滑窗分支返回的
  // 是窗口内下标，绝不能直接拿 baselineHistory.length 去减（否则重 roll 最新
  // 1 轮会被误算成整段历史的深度分歧）。无分歧恒为 0。
  const divergenceDepth = computeDialogueDivergenceDepth(
    baselineHistory,
    historyPriorDialogue,
  );
  const presetSwitched = presetDiff ? presetDiff.presetSwitched === true : false;
  const baseStats = {
    totalInputMessages,
    prefixSystemSegments: parsed.prefixSystemBlocks.length,
    inlineSystemSegments: parsed.inlineSystemBlocks.length,
    dialogueCount: parsed.dialogueMessages.length,
    poppedLayers: poppedLayers.length,
    rollbackToChatLength,
    syncedDialogueCount: syncMessages.length,
    divergenceDepth,
    presetSwitched,
  };

  if (mode === 'full') {
    const allBlocks = [
      ...parsed.prefixSystemBlocks,
      ...parsed.inlineSystemBlocks,
    ];
    // 需求 A：酒馆后处理会把预设后半段静态规则并进一条超长 `role: 'user'`
    // 对话消息（实测 ~19,562 字符）。第 2 轮这些规则会回到
    // `inlineSystemBlocks`，若首轮不计入基线就会被整块重复注入。
    // 只收「较长」的用户消息：普通短句绝不进入系统哈希基线，避免用户日后
    // 复述同一句话时误把某个 system 段落判定为已注入。
    const dialogueDerivedBlocks = parsed.dialogueMessages
      .filter(
        (message) =>
          message.role === 'user' &&
          message.content.length >= FULL_MODE_DIALOGUE_HASH_MIN_LENGTH,
      )
      .flatMap((message) => splitSemanticBlocks(message.content));
    const hashSourceBlocks = [...allBlocks, ...dialogueDerivedBlocks];
    // 需求 C：段落哈希 / 排序块哈希**优先**保留，行哈希只在有余量时补充，
    // 截断时绝不把首轮最早的段落哈希挤掉。
    const paragraphHashes = dedupeHashes(allBlocks.map(hashBlock));
    const sortedHashes = dedupeHashes(
      hashSourceBlocks.map((block) => blockSortedHash(block)).filter(Boolean),
    );
    // 行哈希必须与增量模式**逐行同源**（含超长 user 消息派生的块），否则第 2 轮
    // 一旦把同一批行移进 system（或反之），未变更的行就会被当成新增内容重发。
    const hashSourceRows = hashSourceBlocks.flatMap((block) =>
      block.split(/\r?\n/).map((line) => line.trim()),
    );
    const paragraphAndSorted = dedupeHashes([
      ...paragraphHashes,
      ...sortedHashes,
    ]);
    const lineHashesList = dedupeHashes([
      ...hashSourceRows
        .filter((line) => line.length >= MIN_LINE_HASH_LENGTH)
        .map((line) => lineHash(line)),
      ...hashSourceRows
        .filter(
          (line) =>
            line.length > 0 &&
            line.length < MIN_LINE_HASH_LENGTH &&
            !isPunctuationOnlyLine(line) &&
            !isClosingTagOnlyLine(line),
        )
        .map((line) => shortLineHash(line))
        .filter(Boolean),
    ]);
    const uniqueHashes = mergeHashes(
      paragraphAndSorted,
      lineHashesList,
      maxStoredHashes,
    );
    const layer: TurnLayerSnapshot = {
      initialNumSteps: normalizedSteps,
      turnNumber: survivingLayers.length + 1,
      mode: 'full',
      addedSystemHashes: uniqueHashes,
      baseDialogue,
      dialogueAdded,
      stChatLengthBefore,
      stChatLengthAfter,
      ...(currentUserContent ? { userInput: currentUserContent } : {}),
      ...(currentPreset ? { presetSnapshot: currentPreset } : {}),
      ...(isParallelSwipe ? { swipeCount: nextSwipeCount } : {}),
    };
    const baseHashes = unionLayerHashes(survivingLayers);
    const nextLayers = renumberLayers([...survivingLayers, layer]);
    const stackStats = layerStackStats(nextLayers);
    const nextState: ConversationBridgeState = {
      characterName: normalizedName,
      chatId: normalizedChatId,
      chatKey,
      // 全量层重建角色卡，但存活层的哈希仍需保留（否则下轮会重复注入）。
      // 段落 / 排序块哈希继续享有最高保留优先级。
      injectedSystemHashes: mergeHashes(
        baseHashes,
        uniqueHashes,
        maxStoredHashes,
      ),
      totalTurns: stackStats.totalTurns,
      turnsSinceRefresh: stackStats.turnsSinceRefresh,
      lastFullInjectTurn: stackStats.lastFullInjectTurn,
      lastInitialNumSteps: normalizedSteps,
      turnLayers: nextLayers,
      updatedAt: new Date().toISOString(),
    };

    const sections: string[] = [];
    // 完全剥离后既无 system 块也无历史对话：交由上层 passthrough。
    if (
      parsed.prefixSystemBlocks.length > 0 ||
      parsed.inlineSystemBlocks.length > 0 ||
      parsed.orderedEntries.length > 0
    ) {
      const systemContext = formatSystemContext(parsed.prefixSystemBlocks);
      if (systemContext) sections.push(systemContext);
      const dialogue = formatDialogueAndNotes(parsed.orderedEntries);
      if (dialogue) sections.push(dialogue);
      // 全量模式已完整携带酒馆当前对话，绝不重复输出同步块。
      // Step 11.4：绝不追加 `<tavern_output_rules>`，100% 使用酒馆预设原生提示词。
    }
    // 情况 A：上一轮抽过并行卡且玩家停在最新版 —— 全量重建同样需要一句
    // 极短定稿声明，避免模型把提示词里的旧草稿当成并行分支继续写。
    if (canonicalSelectionNotice) sections.push(canonicalSelectionNotice);
    // 只收敛「连续多余空行」与行尾水平空白，正文语义与哈希口径完全不变。
    const systemMessage = collapseExcessBlankLines(sections.join('\n\n'));

    return {
      mode: 'full',
      systemMessage,
      nextState,
      stats: {
        ...baseStats,
        newSegmentsInjected: paragraphHashes.length,
        refreshedCore: false,
        promptLength: systemMessage.length,
      },
      // 兼容预填只在提示词尾部以 `### Prefill Hint` 出现，绝不进入层快照。
      ...(trailingAssistantPrefill ? { trailingAssistantPrefill } : {}),
    };
  }

  // ---- 模式 B：增量 -------------------------------------------------
  // 基线哈希严格来自存活层并集；被弹出层的世界书召回因此自动释放。
  //
  // Step 18：情况 B 且栈顶层仍在存活层里时，必须额外释放该层独有哈希 ——
  // 那些世界书 / 数据库召回属于被玩家切走的旧版本，本轮要重新下发；
  // 已知哈希基线因此改用 `survivingLayers.slice(0, -1)` 的并集计算，
  // 第 1~2 层的静态预设哈希仍然完整保留，绝不重复灌。
  const hashBaselineLayers = releaseSurvivingTopLayerHashes
    ? survivingLayers.slice(0, -1)
    : survivingLayers;
  const previousHashes =
    effectiveLayers.length > 0
      ? unionLayerHashes(hashBaselineLayers)
      : normalizeStoredHashes(conversationState?.injectedSystemHashes);
  const knownHashes = new Set(previousHashes);
  const addedThisRound = new Set<string>();
  const newBlocks: string[] = [];
  const newHashes: string[] = [];

  /** 段内单行是否已注入过（长行与短行使用不同口径的哈希）。 */
  const isKnownLine = (line: string): boolean => {
    const hash =
      line.length >= MIN_LINE_HASH_LENGTH ? lineHash(line) : shortLineHash(line);
    return knownHashes.has(hash) || addedThisRound.has(hash);
  };

  /**
   * 逐行判定：该行**既未注入过、也不是纯表格分隔符**才允许下发。
   *
   * `|---|---|` 这类纯标点分隔行不含任何语义，单独下发只是噪声；行内必须至少
   * 含一个文字或数字字符才放行。
   */
  const isNovelMeaningfulLine = (line: string): boolean => {
    if (!line) return false;
    if (isPunctuationOnlyLine(line)) return false;
    return !isKnownLine(line);
  };

  /** 记录一个哈希（同时进入本轮集合与层快照）。 */
  const rememberHash = (hash: string): void => {
    if (!hash) return;
    newHashes.push(hash);
    addedThisRound.add(hash);
  };

  for (const block of [
    ...parsed.prefixSystemBlocks,
    ...parsed.inlineSystemBlocks,
  ]) {
    const blockHash = hashBlock(block);
    // 快路径：整块未变化。
    if (knownHashes.has(blockHash) || addedThisRound.has(blockHash)) continue;

    const sortedHash = blockSortedHash(block);
    // 顺序无关命中：所有有意义行与已注入内容完全一致，只是被 ST 随机打乱了
    // 行序 → 整块 0 字节跳过。
    if (
      sortedHash &&
      (knownHashes.has(sortedHash) || addedThisRound.has(sortedHash))
    ) {
      continue;
    }

    const longLines = extractLongLines(block);
    // 含长行、或整块承载 Markdown 表格时一律逐行 diff：短行微调
    // （`字数：3000` → `字数：5000`）与状态表单行变更都必须只下发真正变化的
    // 那一行，绝不把整张表（含大量未变更行）重新发一遍。
    if (longLines.length >= 1 || isMarkdownTableBlock(block)) {
      const novelLongLines = longLines.filter((line) => isNovelMeaningfulLine(line));
      const novelShortLines = extractMeaningfulLines(block).filter(
        (line) => line.length < MIN_LINE_HASH_LENGTH && isNovelMeaningfulLine(line),
      );

      if (novelLongLines.length === 0 && novelShortLines.length === 0) continue;

      const novelSet = new Set<string>([...novelLongLines, ...novelShortLines]);
      // 表格块：额外保留 1 行表头锚点，让模型一眼看出变更属于哪张表。
      const tableAnchor = isMarkdownTableBlock(block)
        ? extractTableAnchor(block)
        : undefined;
      const orderedLines = block.split(/\r?\n/).map((line) => line.trim());
      const emitted = new Set<string>();
      const outputLines: string[] = [];
      for (let index = 0; index < orderedLines.length; index += 1) {
        const line = orderedLines[index];
        if (!line) continue;
        if (novelSet.has(line)) {
          if (!emitted.has(line)) {
            emitted.add(line);
            outputLines.push(line);
          }
          continue;
        }
        if (emitted.has(line) || isKnownLine(line) || isPunctuationOnlyLine(line)) {
          continue;
        }
        // 表格表头行：整块只保留这一行，且必须从未注入过。
        if (tableAnchor !== undefined && line === tableAnchor) {
          emitted.add(line);
          outputLines.push(line);
          continue;
        }
        // 紧接在新行之前的标题行（`# ...` / `<...>`）作为 1 行上下文锚点：
        // 仅在它本身从未注入过时才附带，绝不重复搬运整块。
        const nextLine = orderedLines[index + 1];
        if (!nextLine || !novelSet.has(nextLine) || !looksLikeHeadingLine(line)) {
          continue;
        }
        emitted.add(line);
        outputLines.push(line);
      }

      if (outputLines.length === 0) continue;
      newBlocks.push(outputLines.join('\n'));
      rememberHash(blockHash);
      if (sortedHash) rememberHash(sortedHash);
      for (const line of novelLongLines) rememberHash(lineHash(line));
      for (const line of novelShortLines) rememberHash(shortLineHash(line));
      // 上下文锚点（表头 / 标题行）同样计入基线，下一轮才不会重复下发。
      for (const line of outputLines) {
        if (novelSet.has(line)) continue;
        rememberHash(
          line.length >= MIN_LINE_HASH_LENGTH ? lineHash(line) : shortLineHash(line),
        );
      }
      continue;
    }

    // 单行新块或没有长行的短块：整块下发，并记录块哈希、排序块哈希与**全部**
    // 有意义行（含短行）的行哈希 —— 下一轮只要这块一字未改就整块跳过。
    newBlocks.push(block);
    rememberHash(blockHash);
    if (sortedHash) rememberHash(sortedHash);
    for (const hash of meaningfulLineHashesForBlock(block)) rememberHash(hash);
    for (const line of block.split(/\r?\n/).map((value) => value.trim())) {
      if (line.length < MIN_LINE_HASH_LENGTH) continue;
      rememberHash(lineHash(line));
    }
  }

  // 未被尾部 system 块覆盖的 NAI 扩写当前轮用户消息：增量模式必须把这份正文
  // 交给模型（它是本轮唯一的用户输入），并用哈希避免与已注入段落重复。
  if (expandedTailUser) {
    const expandedHash = hashBlock(expandedTailUser);
    if (!knownHashes.has(expandedHash) && !addedThisRound.has(expandedHash)) {
      newBlocks.push(expandedTailUser);
      newHashes.push(expandedHash);
      addedThisRound.add(expandedHash);
    }
  }

  // 刷新计数从存活层推导（回退后必须整体回拨，不能沿用旧计数器）。
  const survivingStats = layerStackStats(survivingLayers);
  const turnsSinceRefreshBase = survivingStats.turnsSinceRefresh;

  // ---- 需求 E：无感预设变更自动声明 --------------------------------
  // `prevPreset` / `presetDiff` 已在模式分支之前算好（供只读观测字段复用）。
  const presetChanged = presetDiff ? presetDiffHasChanges(presetDiff) : false;
  const presetDelta = presetDiff
    ? formatPresetDelta(buildPresetDeltaLines(presetDiff))
    : '';

  let refreshedCore = false;
  const sections: string[] = [];

  // 先声明哪些旧规则已停用/更新，再读本轮新规则。
  if (presetDelta) sections.push(presetDelta);

  if (newBlocks.length > 0) {
    sections.push(formatIncrementalUpdate(newBlocks));
  }

  // `refreshIntervalTurns === 0` 表示默认关闭定期自动重灌。
  if (refreshIntervalTurns > 0 && turnsSinceRefreshBase + 1 >= refreshIntervalTurns) {
    refreshedCore = true;
    const coreReminder = formatCoreReminder(parsed.prefixSystemBlocks);
    if (coreReminder) sections.push(coreReminder);
  }

  if (recentSync) sections.push(recentSync);
  // 情况 A：同轮并行草稿已存在但玩家停在最新版 —— 只用一句极短定稿声明防串戏。
  if (canonicalSelectionNotice) sections.push(canonicalSelectionNotice);

  // Step 11.4：正常前进且无新增段落 / 无回退 / 无核心刷新时，此处自然为 `''`。
  // 绝不追加 `<tavern_output_rules>`，整轮注入 0 字节，由 Coordinator 放行。
  // 只收敛「连续多余空行」与行尾水平空白，正文语义与哈希口径完全不变。
  const systemMessage = collapseExcessBlankLines(sections.join('\n\n'));

  const layer: TurnLayerSnapshot = {
    initialNumSteps: normalizedSteps,
    turnNumber: survivingLayers.length + 1,
    mode: 'incremental',
    addedSystemHashes: newHashes,
    baseDialogue,
    dialogueAdded,
    stChatLengthBefore,
    stChatLengthAfter,
    ...(currentUserContent ? { userInput: currentUserContent } : {}),
    ...(currentPreset ? { presetSnapshot: currentPreset } : {}),
    ...(isParallelSwipe ? { swipeCount: nextSwipeCount } : {}),
  };
  const nextLayers = renumberLayers([...survivingLayers, layer]);
  const stackStats = layerStackStats(nextLayers);
  const nextState: ConversationBridgeState = {
    characterName: normalizedName,
    chatId: normalizedChatId,
    chatKey,
    injectedSystemHashes: unionLayerHashes(nextLayers),
    totalTurns: stackStats.totalTurns,
    turnsSinceRefresh: stackStats.turnsSinceRefresh,
    lastFullInjectTurn: stackStats.lastFullInjectTurn,
    lastInitialNumSteps: normalizedSteps,
    turnLayers: nextLayers,
    updatedAt: new Date().toISOString(),
  };

  return {
    mode: 'incremental',
    systemMessage,
    nextState,
    stats: {
      ...baseStats,
      newSegmentsInjected: newBlocks.length,
      refreshedCore,
      promptLength: systemMessage.length,
      presetChanged,
    },
    // 同上：预填只透传给调用方，绝不污染 `dialogueAdded` / `turnLayers`。
    ...(trailingAssistantPrefill ? { trailingAssistantPrefill } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * Batch 2：长对话预设保活（静态预设块提取，只读纯函数）
 * ------------------------------------------------------------------ */

/**
 * 动态召回标签（大小写不敏感）：命中即视为「本轮临时召回」，绝不进入保活快照。
 *
 * 这些标签承载的是 NAI 数据库 / 世界书按轮注入的动态内容，逐轮都在变；
 * 若被当作「静态预设」周期性重灌，只会污染上下文并白烧 Token。
 */
const DYNAMIC_RECALL_TAG_PATTERN =
  /<(latest_human_message|latest_user_message|user_input|nai|recall|supplement)\b[^>]*>/i;

/**
 * 只读提取「酒馆原生静态预设 + 角色卡」段落，供长对话保活周期性重灌。
 *
 * 语义（**绝不改变任何既有 Diff 行为**，纯只读）：
 * 1. 复用 {@link parsePromptMessages} 得到与 Diff 引擎**逐字同源**的分段视图；
 * 2. 全部收录 `prefixSystemBlocks`（Main Prompt / 角色卡 / 作者注释等静态规则）；
 * 3. 从 `inlineSystemBlocks` 中只保留静态块，剔除：
 *    - 含动态召回标签的块（见 {@link DYNAMIC_RECALL_TAG_PATTERN}）；
 *    - Markdown 表格块（表格由增量 Diff 逐行同步，整块重灌会重复吐数据行）；
 * 4. 去重后按原顺序返回。
 *
 * 红线：**绝不包含任何历史对话**（`dialogueMessages` 完全不参与），
 * 也绝不含任何动态召回内容。
 *
 * @param messages SillyTavern 后端构造的 OpenAI 消息数组。
 * @param lastUserInput 本轮人类真实输入（仅用于末尾 user 消息去重判定）。
 * @param options 与 `parsePromptMessages` 完全一致的兼容开关（可选）。
 * @returns 静态规则 / 角色卡段落数组（无内容时为空数组）。
 */
export function extractStaticPresetBlocksForKeepAlive(
  messages: readonly ChatMessage[] | undefined | null,
  lastUserInput: string,
  options?: ParsePromptMessagesOptions,
): string[] {
  const parsed = parsePromptMessages(messages, lastUserInput, options);
  const collected: string[] = [...parsed.prefixSystemBlocks];
  for (const block of parsed.inlineSystemBlocks) {
    const text = String(block ?? '').trim();
    if (!text) continue;
    // 动态召回（NAI 数据库 / 世界书按轮注入）绝不进入保活快照。
    if (DYNAMIC_RECALL_TAG_PATTERN.test(text)) continue;
    // Markdown 数据表由增量 Diff 逐行同步，整块重灌只会重复搬运旧行。
    if (isMarkdownTableBlock(text)) continue;
    collected.push(block);
  }
  // 去重（保持首次出现顺序）：预设里常见同一段规则被 ST 重复拼进多个 system 消息。
  const seen = new Set<string>();
  const result: string[] = [];
  for (const block of collected) {
    const text = String(block ?? '');
    if (!text.trim()) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    result.push(text);
  }
  return result;
}

/**
 * 层栈统计：总层数 / 最近一次全量层号 / 距全量注入的回合数。
 *
 * 回退后必须从存活层重新推导，绝不能沿用单调递增的旧计数器，
 * 否则 `!status`、防遗忘刷新间隔都会与实际栈深度脱节。
 */
function layerStackStats(layers: readonly TurnLayerSnapshot[]): {
  totalTurns: number;
  lastFullInjectTurn: number;
  turnsSinceRefresh: number;
} {
  const ordered = renumberLayers(layers);
  let lastFull = 0;
  for (const layer of ordered) {
    if (layer.mode === 'full') lastFull = layer.turnNumber;
  }
  const totalTurns = ordered.length;
  return {
    totalTurns,
    lastFullInjectTurn: lastFull,
    turnsSinceRefresh: Math.max(0, totalTurns - lastFull),
  };
}
