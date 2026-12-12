/**
 * 同源 SSE + HTTP POST 客户端（严禁 WebSocket）。
 *
 * - EventSource 自动断线重连，浏览器会自动携带 `Last-Event-ID`；
 * - 所有事件 data 均为 `{ eventId, type, ts, payload }` 单行 JSON。
 */

import type { PresetSnapshot, StaleBindingNotice } from '../shared/protocol.js';
import {
  getCompiledStats,
  normalizePromptLayersConfig,
} from '../shared/prompt-layers.js';
import type {
  AcpPromptLayersApiPayload,
  AcpPromptLayersChatOverrideRequest,
  AcpPromptLayersChatScopeOption,
  AcpPromptLayersConfig,
  PromptLayersScope,
  ToolPromptSyncRequest,
  ToolPromptSyncResponse,
} from '../shared/prompt-layers.js';
import {
  effectivePayloadConversationId,
  isNavigationOnlyGlobalPayload,
  readConversationId,
} from './conversation-scope.js';

export type { PresetSnapshot, StaleBindingNotice };
export type { AcpPromptLayersApiPayload, AcpPromptLayersConfig };
export type {
  AcpPromptLayersChatOverrideRequest,
  AcpPromptLayersChatScopeOption,
  PromptLayersScope,
};

export const BRIDGE_API_BASE = '/api/plugins/agy-tavern-bridge';

/** 服务端推送的事件名。 */
export const BRIDGE_EVENTS = [
  'HELLO',
  'PREPARE_TURN',
  'TURN_COMPLETED',
  'TURN_ABORTED',
  'STATUS_UPDATE',
  'BACKGROUND_LLM_REJECTED',
  'HOOK_ALERT',
  /**
   * 引擎模式热切换广播（W1 服务端 `POST /ui/engine-mode` 成功即广播）。
   *
   * 前端收到后**只做一件事**：若目标模式与本页当前渲染的分支不一致，
   * 直接 `window.location.reload()` 干净进入目标分支（绝不半路热切换 UI）。
   */
  'ENGINE_MODE_CHANGED',
  /**
   * ACP 单轮请求失败广播（服务端已脱敏）。
   *
   * 前端收到后只弹一次包含**具体错误代码**的短提示，并把日志面板按需刷新
   * 交给「诊断日志」Tab 的手动刷新 / 按需加载，绝不因此启动任何轮询。
   */
  'ACP_TURN_ERROR',
  /**
   * 超长输入自动分片的提示广播。
   *
   * 后端触发自动分片即推送；前端收到后只弹一次非阻塞提示（分了几片、
   * 可能对首字等待与正文质量的影响），并把日志面板按需刷新交给
   * 「诊断日志」Tab 的手动刷新 / 按需加载，绝不因此启动任何轮询。
   */
  'ACP_PROMPT_CHUNKED',
  /**
   * 后台静默刷新发现可用模型列表发生变化时的推送广播。
   *
   * 仅在列表实际变更时推送（无变化时服务端静默不发）；前端收到后立即更新下拉列表
   * 并弹出短暂提示「模型列表已更新」。
   */
  'MODELS_UPDATED',
] as const;

export type BridgeEventName = (typeof BRIDGE_EVENTS)[number];

/**
 * 右侧当前打开的酒馆聊天对应的反向绑定归属（Step 13D）。
 *
 * 与 `src/shared/protocol.ts` 的 `ReverseChatBindingStatus` 结构等价：
 * - `none`：欢迎页 / 尚未观测到已打开聊天；
 * - `unbound`：当前聊天尚未被任何会话绑定；
 * - `matched_current`：当前聊天正绑定在当前左侧活跃会话上；
 * - `bound_other`：当前聊天已被其他会话绑定。
 */
export type ReverseChatBindingStatus =
  | 'none'
  | 'unbound'
  | 'matched_current'
  | 'bound_other';

/** 右侧当前聊天反向绑定摘要（Step 13D）。 */
export interface CurrentChatBindingSummary {
  status: ReverseChatBindingStatus;
  /** 当前左侧活跃会话完整 ID（tooltip 只截取前 8 位）。 */
  currentConversationId?: string;
  /** 绑定了当前右侧聊天的其他会话完整 ID 列表。 */
  otherConversationIds?: string[];
  /** 绑定了当前右侧聊天的其他会话总数。 */
  otherCount?: number;
}

/** SSE 事件信封。 */
export interface BridgeEventEnvelope<T = any> {
  eventId: number;
  type: BridgeEventName;
  ts: string;
  payload: T;
}

/**
 * 层数 / 装配模式状态字段（Step 12B）。
 *
 * 与并行维护的 `src/shared/protocol.ts` 结构等价，前端在此独立声明一份，
 * 避免并行开发期间产生编译顺序耦合。
 */
export interface BridgeLayerStatusFields {
  /** 当前会话累计层数。 */
  layerCount?: number;
  /** 最近一轮装配模式。 */
  lastMode?: 'full' | 'incremental';
  /** 是否已标记下轮强制全量（手动重同步 / `!sync`）。 */
  forceFullNextTurn?: boolean;
  /** 温和水位阈值（缺省 30 层）。 */
  waterlineThreshold?: number;
}

/**
 * 双向绑定状态字段（Step 13B）。
 *
 * 与 `src/shared/protocol.ts` 的 `StatusUpdatePayload` 对齐；独立 Edge 窗口
 * 依靠 `activeConversationId` 实时跟随左侧 Antigravity 会话，内置 Aux Pane
 * 则继续按 `conversationId` 做 `hostBound` 隔离。
 */
/**
 * 页面主控（leader）字段（Step 14-Fix）。
 *
 * 服务端可同时下发 `leaderClientId` 与 `isLeader`：
 * - `leaderClientId` 为空 / 缺失：没有明确主控（本页按主控处理，兼容旧服务端）；
 * - `isLeader` 显式下发时优先采信（claim 可能因生成中被延后，
 *   leaderClientId 尚未切换但本页确实不是主控）。
 */
export interface UiLeaderFields {
  leaderClientId?: string;
  isLeader?: boolean;
  leaderDeferred?: boolean;
  /**
   * 主控快照单调递增序号（Step 14-Fix3）。
   *
   * 服务端在 `/ui/config`、SSE `HELLO` / `STATUS_UPDATE`、心跳与 claim
   * 响应中下发；客户端据此丢弃迟到的旧 leader 快照，防止页面被乱序事件
   * 打回静默待机。
   */
  leaderEpoch?: number;
  /**
   * 主控页面当前是否可见（Step 14-Fix2）。
   *
   * 服务端在 `/ui/config`、`STATUS_UPDATE`、心跳与 claim 响应中下发；
   * 静默页据此判断「原主控已隐藏」时才允许自动接管，5:5 分屏下
   * 原主控仍可见则绝不抢权。
   */
  leaderVisible?: boolean;
  /**
   * Step 14-Fix8：全局单调递增的主控修订号。
   *
   * 服务端每次主控变更严格 +1；前端用它判断「本页失权后是否真有其它
   * clientId 上台」，从而只在确有外部接管时才允许接管重载。
   */
  leaderRevision?: number;
  /**
   * Step 14-Fix8：服务端记录的「其它 clientId 上台」修订号。
   *
   * 由服务端按 clientId 计算：0 表示本页失权以来从未有其它 clientId
   * 成为主控（例如仅仅因为后台节流导致租约过期），此时切回前台必须
   * 静默恢复主控，绝不重载页面。
   */
  leaderExternalRevision?: number;
  /** Step 14-Fix8：上述「其它 clientId 上台」的 clientId（空串 = 从未发生）。 */
  leaderExternalClientId?: string;
}

/** 前端本地 leader 快照（`applyLeaderFields` 归一化后）。 */
export interface UiLeaderState {
  leaderClientId: string;
  isLeader: boolean;
  leaderDeferred: boolean;
  /** 最近一次已应用的主控序号；旧服务端缺失时不带该字段。 */
  leaderEpoch?: number;
  /** 主控页面可见性；旧服务端缺失时保持 `undefined`（按可见处理）。 */
  leaderVisible?: boolean;
  /** Step 14-Fix8：全局主控修订号（旧服务端缺失时不带该字段）。 */
  leaderRevision?: number;
  /** Step 14-Fix8：其它 clientId 最近一次上台的修订号（0 = 从未发生）。 */
  leaderExternalRevision?: number;
  /** Step 14-Fix8：上述上台的 clientId；从未发生时保持 `undefined`。 */
  leaderExternalClientId?: string;
}

/**
 * Bridge 引擎模式（与 `src/shared/protocol.ts` 的 `BridgeEngineMode` 等价）。
 *
 * - `safe`：现有安全模式（Hooks 全量生效，锁定原生发送入口）；
 * - `acp`：ACP 引擎模式（官方 ACP 协议直连有状态会话，完全解锁原生直聊）。
 *
 * 缺省（不写 / 旧服务端未下发）一律按 `safe` 处理，绝不改变任何既有行为。
 */
export type BridgeEngineMode = 'acp' | 'safe';

/**
 * 单次 ACP 会话的官方 Token 用量快照（脱敏，绝不含任何凭据）。
 *
 * 与 `src/shared/protocol.ts` 的 `AcpUsageStats` 结构等价：前端在此独立
 * 声明一份，避免并行开发期间产生编译顺序耦合。
 */
export interface AcpUsageStats {
  /** 输入 Token 数（含缓存命中的输入）。 */
  inputTokens: number;
  /** 输出 Token 数。 */
  outputTokens: number;
  /** 缓存命中读取的 Token 数。 */
  cachedReadTokens: number;
  /** 写入缓存的 Token 数。 */
  cachedWriteTokens: number;
  /** 思考（thought）Token 数。 */
  thoughtTokens: number;
  /** 该次调用的 Token 总数。 */
  totalTokens: number;
}

/* ------------------------------------------------------------------ *
 * 「用量与控制台」弹窗契约（与 W1 / W2 / W3 服务端精确对齐）
 *
 * 红线：本文件的类型全部**独立声明**，绝不运行时依赖 shared/protocol.ts，
 * 保证并行开发期间不会出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/** 当前会话上下文占用（used / size 均为 Token 数）。 */
export interface AcpContextUsage {
  used: number;
  size: number;
}

/** 上下文窗口分段构成（总占用与容量取自 ACP 实测，各段对齐至 used）。 */
export interface AcpContextBreakdown {
  prefixSystemTokens: number;
  inlineSystemTokens: number;
  userTokens: number;
  assistantTokens: number;
  frameworkOverheadTokens: number;
  estimated: boolean;
}

/** 状态栏「缓存命中率」悬浮卡片的轻量用量总览。 */
export interface AcpUsageOverview {
  scope: 'chat' | 'today';
  totalTokens: number;
  cachedReadTokens: number;
  newInputTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  todayTotalTokens: number;
  monthTotalTokens: number;
}

/** 本地 ACP 用量统计周期。 */
export type AcpUsagePeriod = 'today' | '7d' | '30d' | 'all';

/** 单条 ACP 调用明细（已脱敏：绝不含正文与凭据）。 */
export interface AcpUsageLedgerRecord {
  id: number;
  ts: number;
  modelId: string;
  shortSessionId: string;
  /** 该次调用所属的完整 ACP 会话 ID（旧服务端 / 脱敏日志可能缺失）。 */
  sessionId?: string;
  chatLabel: string;
  inputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  ttftMs: number | null;
  generationMs: number | null;
  elapsedMs: number;
  tokensPerSec: number | null;
  contextUsed: number | null;
  contextSize: number | null;
  cacheHitRate: number | null;
}

/** 趋势图单个分桶（按小时 / 按天由 summary.trendGranularity 决定）。 */
export interface AcpUsageTrendBucket {
  key: string;
  label: string;
  totalTokens: number;
  calls: number;
}

/** 排行条目（模型排行 / 会话排行共用同一结构）。 */
export interface AcpUsageRankItem {
  key: string;
  label: string;
  totalTokens: number;
  calls: number;
  avgTokensPerSec: number | null;
  cacheHitRate: number | null;
}

/** 周期汇总（零美元费用字段）。 */
export interface AcpUsageSummary {
  period: AcpUsagePeriod;
  totalTokens: number;
  calls: number;
  inputTokens: number;
  newInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  outputWithThoughtTokens: number;
  cacheHitRate: number | null;
  newInputPercent: number;
  cachedReadPercent: number;
  outputPercent: number;
  trendGranularity: 'hour' | 'day';
  trend: AcpUsageTrendBucket[];
  peakBucket: AcpUsageTrendBucket | null;
  modelRanking: AcpUsageRankItem[];
  chatRanking: AcpUsageRankItem[];
}

/** 官方额度窗口（5 小时 / 每周）。 */
export interface OfficialQuotaWindow {
  remainingPercent: number;
  resetAt: string | null;
  unused: boolean;
}

/** 官方额度池（动态多池）。 */
export interface OfficialQuotaPool {
  pool: string;
  fiveHour: OfficialQuotaWindow | null;
  weekly: OfficialQuotaWindow | null;
}

/** 官方额度快照（仅人类手动点击「刷新额度」时更新，绝不后台轮询）。 */
export interface OfficialQuotaSnapshot {
  available: boolean;
  pools: OfficialQuotaPool[];
  fetchedAt: number | null;
  cooldownRemainingSec: number;
  error?: string;
}

/** `GET /ui/acp/usage?period=...` 响应体。 */
export interface AcpUsageDashboardResponse {
  ok: boolean;
  period: AcpUsagePeriod;
  contextUsage: AcpContextUsage | null;
  summary: AcpUsageSummary;
  records: AcpUsageLedgerRecord[];
  totalRecordCount: number;
  quota: OfficialQuotaSnapshot;
  /** 当前网页登录账号展示名（缺失 / 旧服务端为 undefined）。 */
  accountLabel?: string;
  /**
   * 是否已确认登录（#8；缺失 / 旧服务端为 undefined）。
   *
   * `accountLabel` 为空**不**等于未登录：缺省时按 `Boolean(accountLabel)` 推断。
   */
  authenticated?: boolean;
  /** 账号手动刷新冷却剩余秒数（缺失 / 旧服务端为 undefined）。 */
  accountCooldownRemainingSec?: number;
}

/** `POST /ui/acp/quota/refresh` 响应体。 */
export interface AcpQuotaRefreshResponse {
  ok: boolean;
  refreshed: boolean;
  cooldown: boolean;
  quota: OfficialQuotaSnapshot;
  /** 当前网页登录账号展示名（缺失 / 旧服务端为 undefined）。 */
  accountLabel?: string;
  /** 是否已确认登录（#8；缺失 / 旧服务端为 undefined，缺省按邮箱推断）。 */
  authenticated?: boolean;
  /** 账号手动刷新冷却剩余秒数（缺失 / 旧服务端为 undefined）。 */
  accountCooldownRemainingSec?: number;
}

/* ------------------------------------------------------------------ *
 * 「账号与网页登录」契约（前端 / 服务端逐字对齐）
 *
 * 红线：与既有用法一致，本段类型全部**独立声明**，绝不运行时依赖
 * shared/protocol.ts，保证并行开发期间不出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/** 网页登录流程状态。 */
export type AcpAuthFlowState =
  | 'idle'
  | 'starting'
  | 'waiting_code'
  | 'exchanging'
  | 'success'
  | 'error';

/** `/ui/acp/auth/*` 全部端点共用的响应体。 */
export interface AcpAuthStatusResponse {
  ok: boolean;
  state: AcpAuthFlowState;
  authUrl: string | null;
  accountLabel: string;
  message: string;
  expiresAt: number | null;
  busy: boolean;
  lastLoginAt: number | null;
  /**
   * 账号手动刷新（`POST /ui/acp/auth/refresh-account`）的本地冷却剩余秒数。
   *
   * 归一化为非负整数，缺省 / 脏值一律收口为 0（= 立即可点）。
   */
  accountCooldownRemainingSec: number;
  quota?: OfficialQuotaSnapshot;
  /**
   * 是否已确认登录（#8；缺失 / 旧服务端为 undefined）。
   *
   * `accountLabel === ''` 且本字段为 `true` 时必须展示「已登录（未读到邮箱）」，
   * 绝不回落成「未登录」；缺省时按 `Boolean(accountLabel)` 向后兼容推断。
   */
  authenticated?: boolean;
}

/* ------------------------------------------------------------------ *
 * 「提示词查看器」契约（前端 / 服务端精确对齐）
 *
 * 红线：与既有用法一致，本段类型全部**独立声明**，绝不运行时依赖
 * shared/protocol.ts，保证并行开发期间不出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/** 单段提示词的角色分类（决定徽章文案与配色）。 */
export type AcpPromptSegmentRole =
  | 'agy_system'
  | 'system'
  | 'user'
  | 'assistant'
  | 'preset_delta'
  | 'incremental'
  | 'sync'
  | 'prefill_hint'
  | 'notice';

/** 本轮实际发送给 ACP 的单个提示词分段（原文逐字保留）。 */
export interface AcpPromptSegment {
  id: string;
  role: AcpPromptSegmentRole;
  label: string;
  tokens: number;
  /** 原始内容：前端必须以 textContent 逐字渲染，绝不剥离任何 XML / HTML 标签。 */
  content: string;
}

/** 单轮 ACP 提示词与回复快照。 */
export interface AcpPromptTurn {
  turnNumber: number;
  mode: 'full' | 'incremental';
  /** 服务端记录的轮次时间（ISO 字符串或本地时间文本）。 */
  timestamp: string;
  model: string;
  /** 酒馆原始 Prompt 的估算 Token 数（无法估算时为 null）。 */
  rawStTokens: number | null;
  /** 本轮实发 Token 数。 */
  sentTokens: number;
  actualInputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  sentSegments: AcpPromptSegment[];
  thought: { id: string; tokens: number; content: string } | null;
  reply: { id: string; tokens: number; content: string } | null;
}

/** `GET /ui/acp/prompts` 响应体。 */
export interface AcpPromptsResponse {
  ok: boolean;
  engineMode: 'acp' | 'safe';
  sessionId: string | null;
  chatKey: string;
  model: string;
  contextUsedTokens: number | null;
  contextSizeTokens: number | null;
  totalSavedTokens: number;
  source: 'memory+transcript' | 'transcript' | 'memory' | 'empty';
  turns: AcpPromptTurn[];
  error?: string;
}

/* ------------------------------------------------------------------ *
 * Batch 2：「会话保鲜策略 / 长对话保活 / 方案 C 缓存保鲜」契约
 *
 * 红线：与既有用法一致，本段类型全部**独立声明**（逐字段对齐
 * `src/shared/protocol.ts`），绝不运行时依赖共享协议模块，
 * 保证并行开发期间不出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/**
 * ACP 会话保鲜策略（三档互斥枚举）。
 *
 * - `sticky`（默认）：1:1 有状态增量，仅推送温和提醒，绝不自动换新；
 * - `auto_clean`：平时同样走有状态增量，仅在命中实质脏改时自动全量重建；
 * - `stateless`（实验）：每一轮都先回收旧会话再新建并发全量 `messages`。
 */
export type AcpSessionPolicy = 'sticky' | 'auto_clean' | 'stateless';

/** 触达会话保鲜提醒的信号类别。 */
export type AcpSessionRefreshReason =
  | 'deep_divergence'
  | 'swipe_noise'
  | 'preset_switch'
  | 'context_high';

/** 会话保鲜提醒（纯本地文案，绝不含任何正文）。 */
export interface AcpSessionRefreshHint {
  reason: AcpSessionRefreshReason;
  /** 本地化短文案（零方位词、绝不含正文）。 */
  message: string;
  /** 首次检测到该信号的时间戳（ms）。 */
  triggeredAt: number;
  /** 可选附带计数（分歧深度 / 连续划卡次数 / 上下文占用 Token）。 */
  metric?: number;
}

/** 长对话预设保活三档。 */
export type AcpKeepAliveMode = 'off' | 'custom' | 'full_preset';

/** 长对话预设保活配置（持久化于 `bridge-config.json`）。 */
export interface AcpKeepAliveConfig {
  mode: AcpKeepAliveMode;
  /** 每隔 N 轮增量刷新一次（正整数，范围 1..50）。 */
  intervalTurns: number;
  /** `mode === 'custom'` 时由用户自填的保活提醒文本（上限 12000 字符）。 */
  customText: string;
}

/** 缓存保鲜 TTL 的估算来源。 */
export type AcpCacheTtlSource = 'measured' | 'reference' | 'unknown';

/** 方案 C：本机账本自适应缓存保鲜估算（脱敏只读）。 */
export interface AcpCacheFreshnessInfo {
  /** 当前活跃会话最近一轮完成时间戳（ms）；未开始或刚换新时为 `null`。 */
  lastTurnAt: number | null;
  /** 估算的缓存保鲜秒数；未知模型且无实测样本时为 `null`。 */
  estimatedTtlSec: number | null;
  /** 估算来源：本机实测 / 模型族参考 / 未知。 */
  ttlSource: AcpCacheTtlSource;
  /** 参与标定的同会话相邻轮次样本数。 */
  sampleCount: number;
}

/** 会话保鲜策略白名单（顺序即 UI 展示顺序）。 */
export const ACP_SESSION_POLICIES: readonly AcpSessionPolicy[] = Object.freeze([
  'sticky',
  'auto_clean',
  'stateless',
]);

/** 长对话保活模式白名单（顺序即 UI 展示顺序）。 */
export const ACP_KEEP_ALIVE_MODES: readonly AcpKeepAliveMode[] = Object.freeze([
  'off',
  'custom',
  'full_preset',
]);

/** 保活刷新间隔的合法下限（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MIN = 1;
/** 保活刷新间隔的合法上限（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MAX = 50;
/** 保活自定义文本的最大字符数。 */
export const ACP_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;
/** 缺省保活刷新间隔（轮）。 */
export const ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS = 5;

/** 缺省保活配置（关闭，0 字节，绝不预填任何规则）。 */
export function createDefaultAcpKeepAliveConfig(): AcpKeepAliveConfig {
  return {
    mode: 'off',
    intervalTurns: ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
    customText: '',
  };
}

/** 严格归一化会话保鲜策略（白名单外一律回落 `'sticky'`）。 */
export function normalizeAcpSessionPolicy(raw: unknown): AcpSessionPolicy {
  if (typeof raw !== 'string') return 'sticky';
  const value = raw.trim().toLowerCase();
  return (ACP_SESSION_POLICIES as readonly string[]).includes(value)
    ? (value as AcpSessionPolicy)
    : 'sticky';
}

/** 严格归一化保活模式（白名单外一律回落 `'off'`）。 */
export function normalizeAcpKeepAliveMode(raw: unknown): AcpKeepAliveMode {
  if (typeof raw !== 'string') return 'off';
  const value = raw.trim().toLowerCase();
  return (ACP_KEEP_ALIVE_MODES as readonly string[]).includes(value)
    ? (value as AcpKeepAliveMode)
    : 'off';
}

/** 把刷新间隔夹取到 `[1, 50]` 的整数（非法值回落默认 5）。 */
export function clampAcpKeepAliveIntervalTurns(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS;
  }
  return Math.min(
    ACP_KEEP_ALIVE_INTERVAL_MAX,
    Math.max(ACP_KEEP_ALIVE_INTERVAL_MIN, Math.trunc(numeric)),
  );
}

/** 防御式归一化保活配置（缺失 / 非法字段各自回落默认值）。 */
export function normalizeAcpKeepAliveConfig(raw: unknown): AcpKeepAliveConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultAcpKeepAliveConfig();
  }
  const source = raw as Record<string, unknown>;
  return {
    mode: normalizeAcpKeepAliveMode(source.mode),
    intervalTurns: clampAcpKeepAliveIntervalTurns(source.intervalTurns),
    customText:
      typeof source.customText === 'string'
        ? source.customText.slice(0, ACP_KEEP_ALIVE_TEXT_MAX_LENGTH)
        : '',
  };
}

/** 归一化会话保鲜提醒（reason / message 任一非法即整体回落 `null`）。 */
export function normalizeAcpSessionRefreshHint(
  raw: unknown,
): AcpSessionRefreshHint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const reason = source.reason;
  if (
    reason !== 'deep_divergence' &&
    reason !== 'swipe_noise' &&
    reason !== 'preset_switch' &&
    reason !== 'context_high'
  ) {
    return null;
  }
  const message = typeof source.message === 'string' ? source.message.trim() : '';
  if (!message) return null;
  const triggeredAt = Number(source.triggeredAt);
  if (!Number.isFinite(triggeredAt) || triggeredAt <= 0) return null;
  const hint: AcpSessionRefreshHint = {
    reason,
    message: message.slice(0, 400),
    triggeredAt: Math.trunc(triggeredAt),
  };
  const metric = Number(source.metric);
  if (Number.isFinite(metric) && metric >= 0) hint.metric = Math.trunc(metric);
  return hint;
}

/** 归一化方案 C 缓存保鲜估算（`lastTurnAt` 非法即整体回落 `null`）。 */
export function normalizeAcpCacheFreshness(
  raw: unknown,
): AcpCacheFreshnessInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const rawLastTurnAt = Number(source.lastTurnAt);
  if (!Number.isFinite(rawLastTurnAt) || rawLastTurnAt <= 0) return null;
  const rawTtl = source.estimatedTtlSec;
  const ttl = rawTtl === null || rawTtl === undefined ? null : Number(rawTtl);
  const estimatedTtlSec =
    ttl === null || !Number.isFinite(ttl) || ttl <= 0 ? null : Math.trunc(ttl);
  const rawSource = source.ttlSource;
  const ttlSource: AcpCacheTtlSource =
    rawSource === 'measured' || rawSource === 'reference' || rawSource === 'unknown'
      ? rawSource
      : estimatedTtlSec === null
        ? 'unknown'
        : 'reference';
  const sampleCount = Number(source.sampleCount);
  return {
    lastTurnAt: Math.trunc(rawLastTurnAt),
    estimatedTtlSec,
    ttlSource,
    sampleCount:
      Number.isFinite(sampleCount) && sampleCount > 0 ? Math.trunc(sampleCount) : 0,
  };
}

/** `POST /ui/acp/preferences` 的单次 Patch 载荷（三者任意子集）。 */
export interface AcpPreferencesPatch {
  compatAssistantPrefill?: boolean;
  acpSessionPolicy?: AcpSessionPolicy;
  acpKeepAlive?: AcpKeepAliveConfig;
}

/** `POST /ui/acp/preferences` 响应体（缺失字段保持请求值）。 */
export interface AcpPreferencesResponse {
  ok: boolean;
  compatAssistantPrefill: boolean;
  /** 归一化后的当前生效会话保鲜策略（缺省 `'sticky'`）。 */
  acpSessionPolicy: AcpSessionPolicy;
  /** 归一化后的当前生效保活配置（缺省整体关闭）。 */
  acpKeepAlive: AcpKeepAliveConfig;
  engineMode: 'acp' | 'safe';
  error?: string;
}

/**
 * `POST /ui/acp/keepalive-now` 请求体（⚡ 立刻保活）。
 *
 * 三种合法的调用形态：
 * - `{ chatKey }`：按服务端当前生效配置在下一轮立刻执行一次保活；
 * - `{ chatKey, cancel: true }`：取消已预约的一次性立刻保活；
 * - `{ chatKey, modeOverride: 'full_preset' }`：`off` 档下一次性的完整预设救援，
 *   **绝不改动**定期保活的持久化配置（依旧保持关闭）。
 */
export interface AcpKeepAliveNowRequest {
  /** 目标酒馆聊天键（空串 / 缺省时由服务端按当前活跃聊天处理）。 */
  chatKey?: string;
  /** 是否取消已预约的一次性立刻保活。 */
  cancel?: boolean;
  /** 仅本次请求生效的模式覆盖（绝不写回持久化配置）。 */
  modeOverride?: 'configured' | 'full_preset';
}

/**
 * `POST /ui/acp/keepalive-now` 响应体。
 *
 * - `pending === true`：已预约下一轮立刻保活；
 * - `pending === false`：已取消预约 / 本次未生效；
 * - `effectiveKind === null`：本次不会执行任何保活（例如 `custom` 文本为空）。
 */
export interface AcpKeepAliveNowResponse {
  ok: boolean;
  /** 是否处于「下一轮立刻保活」的预约态。 */
  pending: boolean;
  /** 本次预约实际要执行的保活种类（`null` = 不执行）。 */
  effectiveKind: AcpKeepAliveMode | null;
  /** 归一化后的目标聊天键（空串 = 由服务端按活跃聊天解析）。 */
  chatKey: string;
  /** 引擎模式回执（旧服务端缺失时按 `acp` 处理）。 */
  engineMode: 'acp' | 'safe';
  /** 失败原因（脱敏短文案，可能为空）。 */
  error?: string;
  /** 是否需要用户先补全自定义保活内容（`custom` 空文本阻断）。 */
  needsCustomText?: boolean;
  /** 服务端附带的可读提示（成功 / 取消 / 阻断时展示）。 */
  message?: string;
}

/* ------------------------------------------------------------------ *
 * 官方额度查询的**账号资格类**错误码（W4 后端已落地的脱敏枚举码）
 *
 * 放在 bridge-client（bootstrap 与 console-modal 共同的底层依赖模块）里，
 * 避免两个上层模块互相 import 形成 ESM 循环依赖。
 * ------------------------------------------------------------------ */

/** 当前 Google 账号未通过 Antigravity 资格核验。 */
export const OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE = 'OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE';
/** 尚未登录 Antigravity 账号（或登录态已失效）。 */
export const OFFICIAL_QUOTA_NOT_SIGNED_IN = 'OFFICIAL_QUOTA_NOT_SIGNED_IN';
/** 资格核验失败的用户可执行文案（零方位词、零原生对话框）。 */
export const ACP_QUOTA_NOT_ELIGIBLE_TEXT =
  '当前 Google 账号未通过 Antigravity 资格核验，请在浏览器完成验证或切换可用账号';
/** 未登录的用户可执行文案（明确指回控制中心的「网页登录」）。 */
export const ACP_QUOTA_NOT_SIGNED_IN_TEXT =
  '当前尚未登录 Antigravity 账号，请先点击「网页登录」';

/**
 * 把官方额度 `quota.error` 错误码翻成人类可读中文（纯函数，便于单测直调）。
 *
 * 映射优先级与后端分类顺序保持一致；**未命中的既有错误码文案保持原样**，
 * 其余未知代码统一回落 `获取失败（原始代码）`，绝不吞掉排障线索。
 */
export function formatOfficialQuotaErrorText(code: unknown): string {
  const raw = typeof code === 'string' ? code.trim() : '';
  if (raw === OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE) return ACP_QUOTA_NOT_ELIGIBLE_TEXT;
  if (raw === OFFICIAL_QUOTA_NOT_SIGNED_IN) return ACP_QUOTA_NOT_SIGNED_IN_TEXT;
  if (raw === 'OFFICIAL_QUOTA_TIMEOUT') return '获取超时，请稍后点击状态栏额度胶囊重试';
  if (raw === 'OFFICIAL_QUOTA_UNAVAILABLE' || raw === 'ENOENT') return '未找到 agy CLI';
  return '获取失败（' + raw + '）';
}

/* ------------------------------------------------------------------ *
 * 「诊断日志」契约（前端 / 服务端精确对齐）
 *
 * 红线：与既有用法一致，本段类型全部**独立声明**，绝不运行时依赖
 * shared/protocol.ts，保证并行开发期间不出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/**
 * 诊断日志级别。
 *
 * `debug` 为 W5 新增的「Debug 详细诊断日志」级别：只有人类在控制中心
 * 显式开启开关后服务端才会产生该类条目，默认关闭时永远不会出现。
 */
export type AcpLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 诊断日志分类（决定紧凑分类标签文案）。 */
export type AcpLogCategory =
  | 'turn'
  | 'diff'
  | 'session'
  | 'quota'
  | 'auth'
  | 'guard'
  | 'error'
  | 'system';

/** 单条诊断日志（服务端已完成脱敏，前端只做展示与复制）。 */
export interface AcpDiagnosticLogEntry {
  id: number;
  ts: number;
  level: AcpLogLevel;
  category: AcpLogCategory;
  summary: string;
  /** 具体上游错误代码（如 `429 RESOURCE_EXHAUSTED`）。 */
  errorCode?: string;
  /** 该错误代码可能代表的中文含义（服务端内置说明）。 */
  errorExplanation?: string;
  /** 脱敏参数（仅标量：字符串 / 数字 / 布尔）。 */
  meta?: Record<string, string | number | boolean>;
}

/** `GET /ui/acp/logs` 响应体。 */
export interface AcpLogsResponse {
  ok: boolean;
  total: number;
  entries: AcpDiagnosticLogEntry[];
  /**
   * 服务端「Debug 详细诊断日志」开关的当前状态（W5 契约）。
   *
   * 旧服务端没有该字段时一律按 `false` 处理，绝不让前端开关显示成开启。
   */
  debugEnabled: boolean;
}

/** `POST /ui/acp/logs/clear` 响应体（清空**不改变** Debug 开关，如实回显）。 */
export interface AcpLogsClearResponse {
  ok: boolean;
  cleared: number;
  debugEnabled: boolean;
}

/** `POST /ui/acp/logs/debug` 响应体（切换「Debug 详细诊断日志」）。 */
export interface AcpLogsDebugResponse {
  ok: boolean;
  debugEnabled: boolean;
  /** 服务端下发的失败原因（仅用于内部判定，绝不直接渲染）。 */
  error?: string;
}

/** SSE `ACP_TURN_ERROR` 事件载荷（错误代码 + 可读说明，均为脱敏后文案）。 */
export interface AcpTurnErrorEvent {
  ts: number;
  errorCode: string;
  message: string;
  explanation: string;
  httpStatus: number;
  modelId?: string;
}

/**
 * SSE `ACP_PROMPT_CHUNKED` 事件载荷（超长输入自动分片提示）。
 *
 * 字段缺失 / 类型漂移一律收口为 0 与空串，由调用方回落到固定文案，
 * 绝不把 `undefined` 拼进用户可见的提示里。
 */
export interface AcpPromptChunkedEvent {
  /** 本轮输入总字节数。 */
  totalBytes: number;
  /** 本轮输入总 KB（服务端已取整，前端只做展示）。 */
  totalKb: number;
  /** 实际切分出的片数。 */
  chunkCount: number;
  /** 分片模式（服务端下发，缺省为空串）。 */
  mode: string;
  /** 服务端下发的可读提示文案（缺省为空串，由前端兜底）。 */
  message: string;
  /** 事件时间戳（毫秒；缺省为 0）。 */
  ts: number;
}

/** SSE `MODELS_UPDATED` 事件载荷（后台刷新发现模型列表变动时下发）。 */
export interface ModelsUpdatedEvent {
  models: AgyModelOption[];
  selectedModel: string;
  staleSelectedModel: boolean;
  fetchedAt: number;
}

/** `POST /ui/restart-service` 响应体。 */
export interface RestartServiceResponse {
  ok: boolean;
  restarting?: boolean;
  error?: string;
  message?: string;
}

/** 控制台局域网访问认证模式。 */
export type LanAccessAuthMode = 'password' | 'keep_password' | 'no_password';

/** `GET /ui/lan-access` 响应体（绝不含密码原文）。 */
export interface LanAccessStatusResponse {
  ok: boolean;
  supported: boolean;
  enabled: boolean;
  hasPassword: boolean;
  username: string;
  host: string;
  port: number;
  lanUrls: string[];
  loopbackClient: boolean;
  message?: string;
}

/** `POST /ui/lan-access` 请求载荷。 */
export interface LanAccessUpdateRequest {
  enabled: boolean;
  authMode?: LanAccessAuthMode;
  username?: string;
  password?: string;
  confirmNoPassword?: boolean;
}

/** `POST /ui/lan-access` 响应体。 */
export interface LanAccessUpdateResponse extends LanAccessStatusResponse {
  restarting?: boolean;
  error?: string;
}

/* ------------------------------------------------------------------ *
 * 「扩展程序菜单」契约（暂停 / 开启 / 版本自检）
 *
 * 红线：与既有用法一致，本段类型全部**独立声明**，绝不运行时依赖
 * shared/protocol.ts，保证并行开发期间不出现编译顺序耦合。
 * ------------------------------------------------------------------ */

/**
 * 后端运行环境（由服务端 `GET /health` 增量下发）。
 *
 * 任何无法识别 / 缺失 / 历史服务端未下发的值一律收口为 `unknown`，
 * 由 UI 渲染为「未知」，绝不让脏值漏进用户可见文案。
 */
export type BridgeRuntimeEnv = 'docker' | 'linux' | 'windows' | 'macos' | 'unknown';

/** 后端健康信息（`GET /health`）的前端归一化视图。 */
export interface BridgeHealthInfo {
  /** 服务端是否明确回报健康（`ok === true`）。 */
  ok: boolean;
  /** 后端插件版本（缺失 / 脏值一律空串，UI 显示「未连接」）。 */
  pluginVersion: string;
  /** 后端运行环境（缺失 / 脏值一律 `unknown`）。 */
  runtimeEnv: BridgeRuntimeEnv;
  /** 后端 ACP 子进程是否已暂停（缺失一律按未暂停）。 */
  paused: boolean;
  /** 服务端可选的补充模式标识（缺失时省略）。 */
  mode?: string;
}

/** `POST /ui/acp/pause` 与 `POST /ui/acp/resume` 的共用响应体。 */
export interface BridgePauseResponse {
  ok: boolean;
  /** 服务端落盘后的暂停态（缺失时回落到本地期望值）。 */
  paused: boolean;
  /** 后端插件版本（旧服务端不下发）。 */
  pluginVersion?: string;
  /** 后端运行环境（旧服务端不下发）。 */
  runtimeEnv?: BridgeRuntimeEnv;
  /** 失败原因（脱敏短文案）。 */
  error?: string;
}

/**
 * `GET /ui/acp/status` 的前端归一化视图（#10）。
 *
 * `bridgeV1Url` 是当前真实生效的 Bridge `/v1` 地址（后端环回监听器就绪时
 * 指向它，否则回落到 ST 自身端口）；缺失 / 脏值一律空串，由调用方忽略。
 */
export interface BridgePluginStatusResponse {
  ok: boolean;
  pluginVersion: string;
  runtimeEnv: BridgeRuntimeEnv;
  paused: boolean;
  acpAvailable?: boolean;
  acpConnected?: boolean;
  engineMode?: string;
  bridgeV1Url?: string;
}

/** 归一化 `GET /ui/acp/status`：脏值 / 非对象一律安全收口，绝不抛错。 */
export function normalizeBridgePluginStatus(value: unknown): BridgePluginStatusResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const bridgeV1Url = typeof raw.bridgeV1Url === 'string' ? raw.bridgeV1Url.trim() : '';
  const engineMode = typeof raw.engineMode === 'string' ? raw.engineMode.trim() : '';
  return {
    ok: raw.ok === true,
    pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '',
    runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv),
    paused: raw.paused === true,
    ...(typeof raw.acpAvailable === 'boolean' ? { acpAvailable: raw.acpAvailable } : {}),
    ...(typeof raw.acpConnected === 'boolean' ? { acpConnected: raw.acpConnected } : {}),
    ...(engineMode ? { engineMode } : {}),
    ...(bridgeV1Url ? { bridgeV1Url } : {}),
  };
}

/** 运行环境白名单（脏值一律收口为 `unknown`）。 */
const BRIDGE_RUNTIME_ENVS: readonly BridgeRuntimeEnv[] = [
  'docker',
  'linux',
  'windows',
  'macos',
];

/** 归一化运行环境原始值：只认白名单小写值，其余一律 `unknown`。 */
export function normalizeBridgeRuntimeEnv(value: unknown): BridgeRuntimeEnv {
  const raw = String(value ?? '').trim().toLowerCase();
  return BRIDGE_RUNTIME_ENVS.includes(raw as BridgeRuntimeEnv)
    ? (raw as BridgeRuntimeEnv)
    : 'unknown';
}

/**
 * 归一化 `GET /health` 响应。
 *
 * 旧服务端只回 `{ ok }`、字段漂移、响应体不是对象等情况一律安全收口，
 * 绝不向上抛错，也绝不让 `undefined` 漏进 UI 文案。
 */
export function normalizeBridgeHealthInfo(value: unknown): BridgeHealthInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, pluginVersion: '', runtimeEnv: 'unknown', paused: false };
  }
  const raw = value as Record<string, unknown>;
  const pluginVersion =
    typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '';
  const mode = typeof raw.mode === 'string' ? raw.mode.trim() : '';
  return {
    // 严格布尔：只有服务端**明确**下发 true 才算健康。
    ok: raw.ok === true,
    pluginVersion,
    runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv),
    paused: raw.paused === true,
    ...(mode ? { mode } : {}),
  };
}

/**
 * 归一化暂停 / 开启响应。
 *
 * `fallbackPaused` 是调用方期望落地的暂停态：旧服务端可能只回 `{ ok: true }`，
 * 此时以本地期望值兜底，避免 UI 状态「点了没变化」。
 */
export function normalizeBridgePauseResponse(
  value: unknown,
  fallbackPaused: boolean,
): BridgePauseResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, paused: fallbackPaused };
  }
  const raw = value as Record<string, unknown>;
  const pluginVersion =
    typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '';
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    // 失败时由调用方回滚 UI：这里只如实转述服务端语义。
    ok: raw.ok === true,
    paused: typeof raw.paused === 'boolean' ? raw.paused : fallbackPaused,
    ...(pluginVersion ? { pluginVersion } : {}),
    ...('runtimeEnv' in raw
      ? { runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv) }
      : {}),
    ...(error ? { error } : {}),
  };
}

/** 归一化上下文占用（脏值 / 非正 size 一律收口为 null）。 */
export function normalizeAcpContextUsage(value: unknown): AcpContextUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const used = Number(raw.used);
  const size = Number(raw.size);
  if (!Number.isFinite(used) || !Number.isFinite(size)) return null;
  if (size <= 0) return null;
  return { used: Math.max(0, Math.trunc(used)), size: Math.trunc(size) };
}

/**
 * `GET /ui/engine-mode` 响应体（W1 服务端契约）。
 *
 * 首跳分叉的唯一真相源：请求失败 / 字段缺失一律按 `safe` 处理。
 */
export interface EngineModeResponse {
  ok?: boolean;
  /** 当前引擎模式；缺失或非法值一律按 `safe` 处理。 */
  engineMode?: BridgeEngineMode;
  /** 是否被环境变量锁定（锁定时 UI 必须只读展示，不允许切换）。 */
  lockedByEnv?: boolean;
  /** ACP 子进程当前是否可用（不可用时禁止切到 ACP）。 */
  acpAvailable?: boolean;
  /**
   * 本机是否检测到可用的 Launcher（决定「重启服务」入口是否可用）。
   *
   * 远程 / 手机浏览器等无本机 Launcher 的场景恒为 false：前端据此禁用按钮并
   * 给出可读原因，绝不让用户点了没反应。
   */
  canRestartService?: boolean;
}

/** `POST /ui/engine-mode` 请求体（安全模式 → ACP 模式热切换）。 */
export interface SetEngineModeRequest {
  mode: BridgeEngineMode;
}

/** `POST /ui/engine-mode` 响应体（旧服务端可能只回 `ok`）。 */
export interface SetEngineModeResponse {
  ok: boolean;
  /** 服务端落盘后的引擎模式（缺失时回落到请求值）。 */
  engineMode: BridgeEngineMode;
  /** 切换前的引擎模式（缺失时省略）。 */
  previousMode?: BridgeEngineMode;
  /** 服务端是否真的发生了变更（幂等命中时为 false）。 */
  changed?: boolean;
  /** 失败原因（脱敏短文案）。 */
  error?: string;
}

/**
 * 归一化引擎模式原始值：只认 `'acp'`，其余（含缺失 / 大写 / 脏值）一律 `safe`。
 *
 * 首跳分叉的红线：任何一次失败都必须静默回落到安全模式，绝不误入 ACP。
 */
export function normalizeEngineMode(value: unknown): BridgeEngineMode {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'acp' ? 'acp' : 'safe';
}

/** `GET /ui/engine-mode` 的归一化结果。 */
export interface EngineModeInfo {
  engineMode: BridgeEngineMode;
  lockedByEnv: boolean;
  acpAvailable: boolean;
  /** 本机是否检测到可用的 Launcher（缺失一律按不可用收口）。 */
  canRestartService: boolean;
}

/** 归一化 `GET /ui/engine-mode` 响应（字段缺失 / 类型漂移一律安全收口）。 */
export function normalizeEngineModeResponse(value: unknown): EngineModeInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      engineMode: 'safe',
      lockedByEnv: false,
      acpAvailable: false,
      canRestartService: false,
    };
  }
  const raw = value as Record<string, unknown>;
  return {
    engineMode: normalizeEngineMode(raw.engineMode),
    lockedByEnv: raw.lockedByEnv === true,
    // 旧服务端未下发该字段时按「可用」处理，绝不让缺失字段阻断切换入口。
    acpAvailable: raw.acpAvailable === false ? false : true,
    // 重启服务是危险能力：旧服务端 / 远程端未明确声明时一律按不可用收口。
    canRestartService: Boolean(raw.canRestartService),
  };
}

/** 空提示词记录（旧服务端 / 请求失败时的安全兜底，绝不渲染半截数据）。 */
export function createEmptyAcpPromptsResponse(
  sessionId: string | null = null,
): AcpPromptsResponse {
  return {
    ok: false,
    engineMode: 'acp',
    sessionId,
    chatKey: '',
    model: '',
    contextUsedTokens: null,
    contextSizeTokens: null,
    totalSavedTokens: 0,
    source: 'empty',
    turns: [],
  };
}

const ACP_PROMPT_SEGMENT_ROLES: readonly AcpPromptSegmentRole[] = [
  'agy_system',
  'system',
  'user',
  'assistant',
  'preset_delta',
  'incremental',
  'sync',
  'prefill_hint',
  'notice',
];

/** 归一化单段提示词（id / content 缺失的脏段整段丢弃）。 */
function normalizeAcpPromptSegment(value: unknown): AcpPromptSegment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = String(raw.id ?? '').trim();
  if (!id) return null;
  const role = ACP_PROMPT_SEGMENT_ROLES.includes(raw.role as AcpPromptSegmentRole)
    ? (raw.role as AcpPromptSegmentRole)
    : 'notice';
  return {
    id,
    role,
    label: String(raw.label ?? '').trim(),
    tokens: safeNonNegativeInt(raw.tokens),
    content: typeof raw.content === 'string' ? raw.content : '',
  };
}

/** 归一化「思考 / 正文」条目（缺失或正文为空时为 null）。 */
function normalizeAcpPromptBlock(
  value: unknown,
): { id: string; tokens: number; content: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const content = typeof raw.content === 'string' ? raw.content : '';
  if (!content) return null;
  return {
    id: String(raw.id ?? '').trim(),
    tokens: safeNonNegativeInt(raw.tokens),
    content,
  };
}

/** 归一化单轮提示词快照（轮次非法时整轮丢弃）。 */
function normalizeAcpPromptTurn(value: unknown): AcpPromptTurn | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const turnNumber = Number(raw.turnNumber);
  if (!Number.isFinite(turnNumber) || turnNumber <= 0) return null;
  const segments = Array.isArray(raw.sentSegments)
    ? raw.sentSegments
        .map((item) => normalizeAcpPromptSegment(item))
        .filter((item): item is AcpPromptSegment => item !== null)
    : [];
  return {
    turnNumber: Math.trunc(turnNumber),
    mode: raw.mode === 'incremental' ? 'incremental' : 'full',
    timestamp: String(raw.timestamp ?? '').trim(),
    model: String(raw.model ?? '').trim(),
    rawStTokens: safeNullableNumber(raw.rawStTokens),
    sentTokens: safeNonNegativeInt(raw.sentTokens),
    actualInputTokens: safeNullableNumber(raw.actualInputTokens),
    cacheReadTokens: safeNullableNumber(raw.cacheReadTokens),
    outputTokens: safeNullableNumber(raw.outputTokens),
    sentSegments: segments,
    thought: normalizeAcpPromptBlock(raw.thought),
    reply: normalizeAcpPromptBlock(raw.reply),
  };
}

/**
 * 归一化 `GET /ui/acp/prompts` 响应。
 *
 * 旧服务端 404 / 字段漂移 / 网络异常一律收口为空记录（`source: 'empty'`），
 * 由弹窗渲染「当前会话暂无提示词记录」，绝不向上抛错。
 */
export function normalizeAcpPromptsResponse(
  value: unknown,
  sessionId: string | null = null,
): AcpPromptsResponse {
  const fallback = createEmptyAcpPromptsResponse(sessionId);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const raw = value as Record<string, unknown>;
  const turns = Array.isArray(raw.turns)
    ? raw.turns
        .map((item) => normalizeAcpPromptTurn(item))
        .filter((item): item is AcpPromptTurn => item !== null)
    : [];
  const source =
    raw.source === 'memory+transcript' ||
    raw.source === 'transcript' ||
    raw.source === 'memory'
      ? raw.source
      : 'empty';
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  const rawSessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  return {
    ok: raw.ok === true,
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    sessionId: rawSessionId || sessionId,
    chatKey: String(raw.chatKey ?? '').trim(),
    model: String(raw.model ?? '').trim(),
    contextUsedTokens: safeNullableNumber(raw.contextUsedTokens),
    contextSizeTokens: safeNullableNumber(raw.contextSizeTokens),
    totalSavedTokens: safeNonNegativeInt(raw.totalSavedTokens),
    source: turns.length > 0 ? source : 'empty',
    turns,
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 `POST /ui/acp/preferences` 响应（缺失字段保持请求值）。
 *
 * 向后兼容：`requested` 既接受旧签名的布尔（只关心 prefill），也接受
 * `{ compatAssistantPrefill?, acpSessionPolicy?, acpKeepAlive? }` 子集；
 * 服务端缺失的字段一律回落到调用方传入的期望值，绝不产生幻觉状态。
 */
export function normalizeAcpPreferencesResponse(
  value: unknown,
  requested:
    | boolean
    | {
        compatAssistantPrefill?: boolean;
        acpSessionPolicy?: AcpSessionPolicy;
        acpKeepAlive?: AcpKeepAliveConfig;
      } = false,
): AcpPreferencesResponse {
  const wanted = normalizePreferencesBaseline(requested);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, ...wanted, engineMode: 'acp' };
  }
  const raw = value as Record<string, unknown>;
  // 服务端错误体既可能是短串，也可能是 { message, type } 结构。
  const rawError = raw.error;
  const error =
    typeof rawError === 'string'
      ? rawError.trim()
      : String((rawError as { message?: unknown } | null)?.message ?? '').trim();
  return {
    ok: raw.ok === true,
    compatAssistantPrefill:
      typeof raw.compatAssistantPrefill === 'boolean'
        ? raw.compatAssistantPrefill
        : wanted.compatAssistantPrefill,
    acpSessionPolicy:
      raw.acpSessionPolicy === undefined
        ? wanted.acpSessionPolicy
        : normalizeAcpSessionPolicy(raw.acpSessionPolicy),
    acpKeepAlive:
      raw.acpKeepAlive === undefined
        ? wanted.acpKeepAlive
        : normalizeAcpKeepAliveConfig(raw.acpKeepAlive),
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 `POST /ui/acp/keepalive-now` 响应（⚡ 立刻保活）。
 *
 * 红线：旧服务端 404 / 网络异常 / 字段漂移一律收口为 `ok:false` +
 * `pending:false` 的安全快照，绝不向上抛错，也绝不留下幻觉预约态。
 */
export function normalizeAcpKeepAliveNowResponse(
  value: unknown,
  fallback: { chatKey?: string; pending?: boolean } = {},
): AcpKeepAliveNowResponse {
  const fallbackChatKey = String(fallback.chatKey ?? '').trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      pending: false,
      effectiveKind: null,
      chatKey: fallbackChatKey,
      engineMode: 'acp',
    };
  }
  const raw = value as Record<string, unknown>;
  const rawError = raw.error;
  const error =
    typeof rawError === 'string'
      ? rawError.trim()
      : String((rawError as { message?: unknown } | null)?.message ?? '').trim();
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  const chatKey =
    typeof raw.chatKey === 'string' ? raw.chatKey.trim() : fallbackChatKey;
  const ok = raw.ok === true;
  // pending 只在 ok === true 时才可信：失败响应绝不允许把预约态点亮。
  const pending = ok && raw.pending === true;
  const effectiveKind: AcpKeepAliveMode | null =
    raw.effectiveKind === 'custom' || raw.effectiveKind === 'full_preset'
      ? raw.effectiveKind
      : null;
  return {
    ok,
    pending,
    effectiveKind: ok ? effectiveKind : null,
    chatKey,
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    ...(error ? { error } : {}),
    ...(message ? { message } : {}),
    ...(raw.needsCustomText === true ? { needsCustomText: true } : {}),
  };
}

/** 立刻保活的请求体归一化（只保留契约内的键，脏值一律丢弃）。 */
export function normalizeAcpKeepAliveNowRequest(
  value: unknown,
): AcpKeepAliveNowRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const request: AcpKeepAliveNowRequest = {};
  const chatKey = typeof raw.chatKey === 'string' ? raw.chatKey.trim() : '';
  if (chatKey) request.chatKey = chatKey;
  if (raw.cancel === true) request.cancel = true;
  if (raw.modeOverride === 'full_preset' || raw.modeOverride === 'configured') {
    request.modeOverride = raw.modeOverride;
  }
  return request;
}

/* ------------------------------------------------------------------ *
 * 提示词编排（AcpPromptLayers）HTTP 契约
 * ------------------------------------------------------------------ */

/** 提示词编排写请求被拒时的结构化错误（`code` 为服务端脱敏枚举码）。 */
export class PromptLayersRequestError extends Error {
  /** 服务端返回的机器可读错误码（缺失时为空串）。 */
  readonly code: string;

  constructor(message: string, code = '') {
    super(message);
    this.name = 'PromptLayersRequestError';
    this.code = code;
  }
}

/** `AGENTS.md` 超出 24,000 B 的错误码（与共享引擎 / 服务端逐字对齐）。 */
export const PROMPT_LAYERS_AGENTS_TOO_LARGE = 'AGENTS_MD_TOO_LARGE';

/** 提示词编排接口的默认读超时（纯按需单次请求）。 */
const PROMPT_LAYERS_FETCH_TIMEOUT_MS = 10_000;
/** 提示词编排接口的默认写超时。 */
const PROMPT_LAYERS_SAVE_TIMEOUT_MS = 12_000;

/**
 * `fetchPromptLayers` 的可选作用域参数。
 *
 * 兼容红线：旧调用 `fetchPromptLayers()` / `fetchPromptLayers('chat-A')`
 * 必须逐字节保持原请求形态，对象形式才启用 `?scope=...&chatKey=...`。
 */
export interface PromptLayersFetchOptions {
  scope?: PromptLayersScope;
  chatKey?: string;
}

/**
 * `savePromptLayers` 的可选作用域参数。
 *
 * 兼容红线：旧的纯字符串 `chatKey` 仍只拼查询串、不改请求体，
 * 只有对象形式才把 `scope` / `chatKey` / `chatLabel` 写进请求体。
 */
export interface PromptLayersSaveOptions {
  scope?: PromptLayersScope;
  chatKey?: string;
  chatLabel?: string;
}

/**
 * 归一化单个酒馆对话的专属定制候选（防御缺省 / 脏字段 / 重复项）。
 *
 * 红线：绝不为脏条目伪造对话键；标题缺失时回落对话键本身，保证下拉框
 * 每一项都有可读文案（但绝不改写业务键）。
 */
function normalizeAcpPromptLayersChatScopes(
  value: readonly unknown[],
): AcpPromptLayersChatScopeOption[] {
  const result: AcpPromptLayersChatScopeOption[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const chatKey =
      typeof record.chatKey === 'string' ? record.chatKey.trim() : '';
    if (!chatKey || seen.has(chatKey)) continue;
    seen.add(chatKey);
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    result.push({
      chatKey,
      label: label || chatKey,
      hasOverride: record.hasOverride === true,
      isActive: record.isActive === true,
      hasActiveSession: record.hasActiveSession === true,
    });
  }
  return result;
}

/** 构造提示词编排读 / 写请求的查询串（`?scope=...&chatKey=...`，空值自动省略）。 */
function buildPromptLayersQuery(options: {
  scope?: PromptLayersScope;
  chatKey?: string;
}): string {
  const params: string[] = [];
  const scope =
    options.scope === 'chat'
      ? 'chat'
      : options.scope === 'global'
        ? 'global'
        : '';
  const chatKey =
    typeof options.chatKey === 'string' ? options.chatKey.trim() : '';
  if (scope) params.push('scope=' + encodeURIComponent(scope));
  if (chatKey) params.push('chatKey=' + encodeURIComponent(chatKey));
  return params.length > 0 ? '?' + params.join('&') : '';
}

/**
 * 归一化提示词编排载荷（`GET` / `PUT /ui/acp/prompt-layers` 共用）。
 *
 * 红线：
 * - 配置一律走共享引擎 `normalizePromptLayersConfig`，结构漂移按空配置收口，
 *   绝不让脏数据打断渲染；
 * - 体积统计缺失 / 不可信时由共享引擎就地重算，前后端口径恒一致；
 * - Wave 2 新增的会话作用域字段**只有服务端明确下发时才写入**：老服务端 /
 *   老 mock 的 `undefined` 语义必须完整保留，前端据此回落到传统单套可编辑模式。
 */
export function normalizeAcpPromptLayersPayload(
  value: unknown,
): AcpPromptLayersApiPayload {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  // 红线：`config.tail.includeFullPreset`（布尔值，缺省 false）由共享引擎
  // 逐值保留，绝不在读取 / 保存归一化链路里被丢弃，供尾部提醒开关即时切换。
  const config = normalizePromptLayersConfig(raw.config);
  const scopeDir =
    typeof raw.promptLibraryScopeDir === 'string' && raw.promptLibraryScopeDir.trim()
      ? raw.promptLibraryScopeDir.trim()
      : undefined;
  const fallbackCompiled = getCompiledStats(config, scopeDir ? { scopeDir } : undefined);
  const rawCompiled =
    raw.compiled && typeof raw.compiled === 'object' && !Array.isArray(raw.compiled)
      ? (raw.compiled as Record<string, unknown>)
      : {};
  const readBytes = (key: string, fallback: number): number => {
    const numeric = Number(rawCompiled[key]);
    return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : fallback;
  };
  const maxBytes = readBytes('agentsMaxBytes', fallbackCompiled.agentsMaxBytes);
  const compiledPayload: AcpPromptLayersApiPayload['compiled'] = {
    agentsBytes: readBytes('agentsBytes', fallbackCompiled.agentsBytes),
    systemPromptBytes: readBytes('systemPromptBytes', fallbackCompiled.systemPromptBytes),
    tailBytes: readBytes('tailBytes', fallbackCompiled.tailBytes),
    agentsMaxBytes: maxBytes > 0 ? maxBytes : fallbackCompiled.agentsMaxBytes,
  };
  const rawCatalogBytes = Number(rawCompiled.toolPromptCatalogBytes);
  if (Number.isFinite(rawCatalogBytes) && rawCatalogBytes >= 0) {
    compiledPayload.toolPromptCatalogBytes = Math.trunc(rawCatalogBytes);
  } else if (typeof fallbackCompiled.toolPromptCatalogBytes === 'number') {
    compiledPayload.toolPromptCatalogBytes = fallbackCompiled.toolPromptCatalogBytes;
  }
  const rawEnabledCount = Number(rawCompiled.enabledToolPromptsCount);
  if (Number.isFinite(rawEnabledCount) && rawEnabledCount >= 0) {
    compiledPayload.enabledToolPromptsCount = Math.trunc(rawEnabledCount);
  } else if (typeof fallbackCompiled.enabledToolPromptsCount === 'number') {
    compiledPayload.enabledToolPromptsCount = fallbackCompiled.enabledToolPromptsCount;
  }
  const payload: AcpPromptLayersApiPayload = {
    config,
    compiled: compiledPayload,
    guardrailText: typeof raw.guardrailText === 'string' ? raw.guardrailText : '',
    pendingManualTrigger: raw.pendingManualTrigger === true,
    systemPromptNeedsSessionRefresh: raw.systemPromptNeedsSessionRefresh === true,
    migratedFromLegacyKeepAlive: raw.migratedFromLegacyKeepAlive === true,
  };
  // ---- Wave 2：会话作用域可选字段（缺省 = 老服务端，绝不凭空补 false）----
  if (raw.scope === 'chat' || raw.scope === 'global') payload.scope = raw.scope;
  if (typeof raw.chatKey === 'string') payload.chatKey = raw.chatKey.trim();
  if (typeof raw.hasOverride === 'boolean') payload.hasOverride = raw.hasOverride;
  if (typeof raw.hasActiveSession === 'boolean') {
    payload.hasActiveSession = raw.hasActiveSession;
  }
  if (typeof raw.activeChatKey === 'string') {
    payload.activeChatKey = raw.activeChatKey.trim();
  }
  if (Array.isArray(raw.chatScopes)) {
    payload.chatScopes = normalizeAcpPromptLayersChatScopes(raw.chatScopes);
  }
  if (scopeDir) {
    payload.promptLibraryScopeDir = scopeDir;
  }
  return payload;
}

/** 从错误响应体里挑出可读文案（绝不把英文机器码直接怼给用户）。 */
function readPromptLayersErrorMessage(
  body: Record<string, unknown> | null,
  fallback: string,
): { message: string; code: string } {
  const record = body ?? {};
  const code = typeof record.error === 'string' ? record.error.trim() : '';
  const rawMessage = typeof record.message === 'string' ? record.message.trim() : '';
  if (code === PROMPT_LAYERS_AGENTS_TOO_LARGE) {
    return {
      code,
      message:
        rawMessage ||
        'AGENTS.md 超出 24,000 B 上限，请精简后再保存',
    };
  }
  return { code, message: rawMessage || fallback };
}

/** 把「请求期望值」（布尔 / 子集对象）统一收口为完整偏好基线。 */
function normalizePreferencesBaseline(
  requested:
    | boolean
    | {
        compatAssistantPrefill?: boolean;
        acpSessionPolicy?: AcpSessionPolicy;
        acpKeepAlive?: AcpKeepAliveConfig;
      },
): {
  compatAssistantPrefill: boolean;
  acpSessionPolicy: AcpSessionPolicy;
  acpKeepAlive: AcpKeepAliveConfig;
} {
  if (requested === true || requested === false) {
    return {
      compatAssistantPrefill: requested,
      acpSessionPolicy: 'sticky',
      acpKeepAlive: createDefaultAcpKeepAliveConfig(),
    };
  }
  const source = requested && typeof requested === 'object' ? requested : {};
  return {
    compatAssistantPrefill: source.compatAssistantPrefill === true,
    acpSessionPolicy: normalizeAcpSessionPolicy(source.acpSessionPolicy),
    acpKeepAlive: normalizeAcpKeepAliveConfig(source.acpKeepAlive),
  };
}

/** 空额度快照（旧服务端 / 请求失败时的安全兜底，绝不渲染脏值）。 */
export function createEmptyQuotaSnapshot(): OfficialQuotaSnapshot {
  return { available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0 };
}

/** 空周期汇总（旧服务端 / 请求失败时的安全兜底，字段与契约逐项对齐）。 */
export function createEmptyAcpUsageSummary(
  period: AcpUsagePeriod = 'today',
): AcpUsageSummary {
  return {
    period,
    totalTokens: 0,
    calls: 0,
    inputTokens: 0,
    newInputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    outputWithThoughtTokens: 0,
    cacheHitRate: null,
    newInputPercent: 0,
    cachedReadPercent: 0,
    outputPercent: 0,
    trendGranularity: 'hour',
    trend: [],
    peakBucket: null,
    modelRanking: [],
    chatRanking: [],
  };
}

/** 安全取非负整数（缺失 / 非法 / 负数一律收口为 0）。 */
function safeNonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/** 安全取百分比（限定 0..100，非法值收口为 0）。 */
function safePercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(100, Math.max(0, numeric));
}

/** 安全取「可空数值」（缺失 / 非法一律 null，绝不用 0 冒充真实数据）。 */
function safeNullableNumber(value: unknown): number | null {
  const numeric = Number(value);
  return value === null || value === undefined || !Number.isFinite(numeric)
    ? null
    : numeric;
}

/** 归一化上下文窗口构成拆分（非法返回 null）。 */
export function normalizeAcpContextBreakdown(value: unknown): AcpContextBreakdown | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const prefixSystemTokens = safeNonNegativeInt(raw.prefixSystemTokens);
  const inlineSystemTokens = safeNonNegativeInt(raw.inlineSystemTokens);
  const userTokens = safeNonNegativeInt(raw.userTokens);
  const assistantTokens = safeNonNegativeInt(raw.assistantTokens);
  const frameworkOverheadTokens = safeNonNegativeInt(raw.frameworkOverheadTokens);
  return {
    prefixSystemTokens,
    inlineSystemTokens,
    userTokens,
    assistantTokens,
    frameworkOverheadTokens,
    estimated: raw.estimated !== false,
  };
}

/** 归一化状态栏「缓存命中率」悬浮卡片总览（非法返回 null）。 */
export function normalizeAcpUsageOverview(value: unknown): AcpUsageOverview | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const hit = safeNullableNumber(raw.cacheHitRate);
  return {
    scope: raw.scope === 'chat' ? 'chat' : 'today',
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    newInputTokens: safeNonNegativeInt(raw.newInputTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    cacheHitRate: hit !== null ? safePercent(hit) : null,
    todayTotalTokens: safeNonNegativeInt(raw.todayTotalTokens),
    monthTotalTokens: safeNonNegativeInt(raw.monthTotalTokens),
  };
}

/** 归一化官方额度窗口（脏值一律按「暂无数据」收口）。 */
export function normalizeOfficialQuotaWindow(value: unknown): OfficialQuotaWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const resetAt = typeof raw.resetAt === 'string' ? raw.resetAt.trim() : '';
  return {
    remainingPercent: safePercent(raw.remainingPercent),
    resetAt: resetAt || null,
    unused: raw.unused === true,
  };
}

/** 归一化官方额度快照（动态多池，脏池整项丢弃）。 */
export function normalizeOfficialQuotaSnapshot(value: unknown): OfficialQuotaSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyQuotaSnapshot();
  }
  const raw = value as Record<string, unknown>;
  const pools: OfficialQuotaPool[] = [];
  if (Array.isArray(raw.pools)) {
    for (const item of raw.pools) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const pool = item as Record<string, unknown>;
      pools.push({
        pool: String(pool.pool ?? '').trim() || '默认额度池',
        fiveHour: normalizeOfficialQuotaWindow(pool.fiveHour),
        weekly: normalizeOfficialQuotaWindow(pool.weekly),
      });
    }
  }
  const fetchedAt = safeNullableNumber(raw.fetchedAt);
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    available: raw.available === true,
    pools,
    fetchedAt: fetchedAt === null ? null : Math.trunc(fetchedAt),
    cooldownRemainingSec: safeNonNegativeInt(raw.cooldownRemainingSec),
    ...(error ? { error } : {}),
  };
}

/** 网页登录流程状态白名单（脏值一律收口为 idle）。 */
const ACP_AUTH_FLOW_STATES: ReadonlySet<string> = new Set([
  'idle',
  'starting',
  'waiting_code',
  'exchanging',
  'success',
  'error',
]);

/** 空认证状态（旧服务端 404 / 网络异常时的安全兜底，绝不渲染脏值）。 */
export function createEmptyAcpAuthStatus(): AcpAuthStatusResponse {
  return {
    ok: false,
    state: 'idle',
    authUrl: null,
    accountLabel: '',
    message: '',
    expiresAt: null,
    busy: false,
    lastLoginAt: null,
    accountCooldownRemainingSec: 0,
  };
}

/**
 * 归一化 `/ui/acp/auth/*` 响应。
 *
 * 字段缺失 / 类型漂移一律按安全值收口（`authUrl` 保持 null 由渲染层再校验），
 * 旧服务端 404 与网络异常由调用方传入 null，同样返回合法空状态、绝不抛错。
 */
export function normalizeAcpAuthStatusResponse(
  value: unknown,
): AcpAuthStatusResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyAcpAuthStatus();
  }
  const raw = value as Record<string, unknown>;
  const rawState = typeof raw.state === 'string' ? raw.state.trim() : '';
  const state = (ACP_AUTH_FLOW_STATES.has(rawState)
    ? rawState
    : 'idle') as AcpAuthFlowState;
  const authUrl = typeof raw.authUrl === 'string' ? raw.authUrl.trim() : '';
  const expiresAt = safeNullableNumber(raw.expiresAt);
  const lastLoginAt = safeNullableNumber(raw.lastLoginAt);
  const result: AcpAuthStatusResponse = {
    ok: raw.ok === true,
    state,
    authUrl: authUrl || null,
    accountLabel: typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '',
    message: typeof raw.message === 'string' ? raw.message.trim() : '',
    expiresAt: expiresAt === null ? null : Math.trunc(expiresAt),
    busy: raw.busy === true,
    lastLoginAt: lastLoginAt === null ? null : Math.trunc(lastLoginAt),
    accountCooldownRemainingSec: safeNonNegativeInt(raw.accountCooldownRemainingSec),
  };
  if ('quota' in raw && raw.quota) {
    result.quota = normalizeOfficialQuotaSnapshot(raw.quota);
  }
  // #8：显式布尔值优先；旧服务端缺失时按「有邮箱即已登录」向后兼容推断。
  result.authenticated =
    typeof raw.authenticated === 'boolean'
      ? raw.authenticated
      : Boolean(result.accountLabel);
  return result;
}

/**
 * 归一化「一次登录态响应」里的 `authenticated`（#8 / W8 U-10）。
 *
 * 硬规则（逐条不可回退）：
 * 1. 显式 `authenticated: true` → `true`（渲染「已登录（未读到邮箱）」）；
 * 2. 显式 `authenticated: false` → `false`（渲染「未登录」）；
 * 3. 缺失（`undefined`）时按向后兼容语义重新判定：
 *    - 邮箱非空 → `true`；
 *    - `state === 'success'`（登录流程刚成功、邮箱尚未探测到）→ `true`；
 *    - 本次额度确实可用（`quota.available === true`）→ `true`；
 *    - 其余一律 `false`（**绝不允许**沿用上一轮的 `true` 造成状态泄漏）。
 *
 * 这是「账号行 / 状态栏额度胶囊 tooltip」唯一判定源，保证两处文案逐字一致。
 */
export function resolveAuthStatusAuthenticated(status: {
  authenticated?: boolean;
  accountLabel?: string;
  state?: string;
  quota?: OfficialQuotaSnapshot | null;
} | null | undefined): boolean {
  if (!status || typeof status !== 'object') return false;
  if (typeof status.authenticated === 'boolean') return status.authenticated;
  if (String(status.accountLabel ?? '').trim()) return true;
  if (status.state === 'success') return true;
  if (status.quota?.available === true) return true;
  return false;
}

/**
 * 判定某份 ACP 登录态是否「已确认登录」（#8）。
 *
 * 优先级：显式 `authenticated` → 邮箱非空 → 额度可用 → `success` / `lastLoginAt`。
 * 前端两处展示（控制中心当前账号行 / 状态栏额度胶囊 tooltip）必须共用本函数，
 * 保证两处文案逐字一致。
 */
export function resolveAcpAuthenticated(status: {
  authenticated?: boolean;
  accountLabel?: string;
  state?: string;
  lastLoginAt?: number | null;
  quota?: OfficialQuotaSnapshot | null;
} | null | undefined): boolean {
  if (!status || typeof status !== 'object') return false;
  if (typeof status.authenticated === 'boolean') return status.authenticated;
  if (String(status.accountLabel ?? '').trim()) return true;
  if (status.quota?.available === true) return true;
  if (status.state === 'success') return true;
  return typeof status.lastLoginAt === 'number' && Number.isFinite(status.lastLoginAt);
}

/** 归一化单条调用明细（脏记录整条丢弃，绝不渲染半截数据）。 */
function normalizeAcpUsageLedgerRecord(value: unknown): AcpUsageLedgerRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = Number(raw.id);
  if (!Number.isFinite(id)) return null;
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  const tokensPerSec = safeNullableNumber(raw.tokensPerSec);
  return {
    id: Math.trunc(id),
    ts: safeNonNegativeInt(raw.ts),
    modelId: String(raw.modelId ?? '').trim(),
    shortSessionId: String(raw.shortSessionId ?? '').trim(),
    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? { sessionId: raw.sessionId.trim() }
      : {}),
    chatLabel: String(raw.chatLabel ?? '').trim(),
    inputTokens: safeNonNegativeInt(raw.inputTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: safeNonNegativeInt(raw.cachedWriteTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    thoughtTokens: safeNonNegativeInt(raw.thoughtTokens),
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    ttftMs: safeNullableNumber(raw.ttftMs),
    generationMs: safeNullableNumber(raw.generationMs),
    elapsedMs: safeNonNegativeInt(raw.elapsedMs),
    tokensPerSec: tokensPerSec === null ? null : Math.max(0, tokensPerSec),
    contextUsed: safeNullableNumber(raw.contextUsed),
    contextSize: safeNullableNumber(raw.contextSize),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
  };
}

/** 归一化趋势分桶。 */
function normalizeAcpUsageTrendBucket(value: unknown): AcpUsageTrendBucket | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const key = String(raw.key ?? '').trim();
  if (!key) return null;
  return {
    key,
    label: String(raw.label ?? '').trim() || key,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
  };
}

/** 归一化排行条目。 */
function normalizeAcpUsageRankItem(value: unknown): AcpUsageRankItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const key = String(raw.key ?? '').trim();
  if (!key) return null;
  const avg = safeNullableNumber(raw.avgTokensPerSec);
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  return {
    key,
    label: String(raw.label ?? '').trim() || key,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
    avgTokensPerSec: avg === null ? null : Math.max(0, avg),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
  };
}

/** 归一化周期汇总（缺失字段一律取安全空值）。 */
export function normalizeAcpUsageSummary(
  value: unknown,
  period: AcpUsagePeriod = 'today',
): AcpUsageSummary {
  const fallback = createEmptyAcpUsageSummary(period);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const raw = value as Record<string, unknown>;
  const trend = Array.isArray(raw.trend)
    ? raw.trend
        .map((item) => normalizeAcpUsageTrendBucket(item))
        .filter((item): item is AcpUsageTrendBucket => item !== null)
    : [];
  const peak = normalizeAcpUsageTrendBucket(raw.peakBucket);
  const modelRanking = Array.isArray(raw.modelRanking)
    ? raw.modelRanking
        .map((item) => normalizeAcpUsageRankItem(item))
        .filter((item): item is AcpUsageRankItem => item !== null)
    : [];
  const chatRanking = Array.isArray(raw.chatRanking)
    ? raw.chatRanking
        .map((item) => normalizeAcpUsageRankItem(item))
        .filter((item): item is AcpUsageRankItem => item !== null)
    : [];
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  return {
    period: raw.period === '7d' || raw.period === '30d' || raw.period === 'all'
      ? raw.period
      : raw.period === 'today'
        ? 'today'
        : period,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
    inputTokens: safeNonNegativeInt(raw.inputTokens),
    newInputTokens: safeNonNegativeInt(raw.newInputTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: safeNonNegativeInt(raw.cachedWriteTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    thoughtTokens: safeNonNegativeInt(raw.thoughtTokens),
    outputWithThoughtTokens: safeNonNegativeInt(raw.outputWithThoughtTokens),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
    newInputPercent: safePercent(raw.newInputPercent),
    cachedReadPercent: safePercent(raw.cachedReadPercent),
    outputPercent: safePercent(raw.outputPercent),
    trendGranularity: raw.trendGranularity === 'day' ? 'day' : 'hour',
    trend,
    peakBucket: peak,
    modelRanking,
    chatRanking,
  };
}

/** 归一化 `GET /ui/acp/usage` 响应（旧服务端 404 时返回空看板，绝不抛错）。 */
export function normalizeAcpUsageDashboardResponse(
  value: unknown,
  period: AcpUsagePeriod = 'today',
): AcpUsageDashboardResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      period,
      contextUsage: null,
      summary: createEmptyAcpUsageSummary(period),
      records: [],
      totalRecordCount: 0,
      quota: createEmptyQuotaSnapshot(),
    };
  }
  const raw = value as Record<string, unknown>;
  const records = Array.isArray(raw.records)
    ? raw.records
        .map((item) => normalizeAcpUsageLedgerRecord(item))
        .filter((item): item is AcpUsageLedgerRecord => item !== null)
    : [];
  const summary = normalizeAcpUsageSummary(raw.summary, period);
  const accountLabel = typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '';
  const quota = normalizeOfficialQuotaSnapshot(raw.quota);
  // #8：显式布尔值优先；旧服务端缺失时按「邮箱非空或额度可用」向后兼容推断。
  const authenticated =
    typeof raw.authenticated === 'boolean'
      ? raw.authenticated
      : Boolean(accountLabel) || quota.available === true;
  return {
    ok: raw.ok === true,
    period: summary.period,
    contextUsage: normalizeAcpContextUsage(raw.contextUsage),
    summary,
    records,
    totalRecordCount: safeNonNegativeInt(raw.totalRecordCount) || records.length,
    quota,
    ...(accountLabel ? { accountLabel } : {}),
    authenticated,
  };
}

/* ------------------------------------------------------------------ *
 * 诊断日志归一化（旧服务端 404 / 字段缺失一律安全降级为空列表）
 * ------------------------------------------------------------------ */

const ACP_LOG_LEVELS: readonly AcpLogLevel[] = ['debug', 'info', 'warn', 'error'];

const ACP_LOG_CATEGORIES: readonly AcpLogCategory[] = [
  'turn',
  'diff',
  'session',
  'quota',
  'auth',
  'guard',
  'error',
  'system',
];

/** 归一化日志级别：脏值一律按 `info` 收口，绝不丢弃整条日志。 */
export function normalizeAcpLogLevel(value: unknown): AcpLogLevel {
  return ACP_LOG_LEVELS.includes(value as AcpLogLevel)
    ? (value as AcpLogLevel)
    : 'info';
}

/** 归一化日志分类：脏值一律按 `system` 收口，绝不丢弃整条日志。 */
export function normalizeAcpLogCategory(value: unknown): AcpLogCategory {
  return ACP_LOG_CATEGORIES.includes(value as AcpLogCategory)
    ? (value as AcpLogCategory)
    : 'system';
}

/** 归一化脱敏参数：只保留标量，非法键值整项丢弃。 */
function normalizeAcpLogMeta(
  value: unknown,
): Record<string, string | number | boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const name = String(key).trim();
    if (!name) continue;
    if (typeof raw === 'string') {
      result[name] = raw;
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      result[name] = raw;
    } else if (typeof raw === 'boolean') {
      result[name] = raw;
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? result : null;
}

/** 归一化单条诊断日志（id 非数字且无摘要的脏条目整条丢弃）。 */
export function normalizeAcpDiagnosticLogEntry(
  value: unknown,
  index = 0,
): AcpDiagnosticLogEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const errorCode = typeof raw.errorCode === 'string' ? raw.errorCode.trim() : '';
  const errorExplanation =
    typeof raw.errorExplanation === 'string' ? raw.errorExplanation.trim() : '';
  const rawId = Number(raw.id);
  const id = Number.isFinite(rawId) ? Math.trunc(rawId) : index + 1;
  // 既无摘要又无错误代码：渲染出来只会是一行空白，直接丢弃。
  if (!summary && !errorCode) return null;
  const meta = normalizeAcpLogMeta(raw.meta);
  return {
    id,
    ts: safeNonNegativeInt(raw.ts),
    level: normalizeAcpLogLevel(raw.level),
    category: normalizeAcpLogCategory(raw.category),
    summary,
    ...(errorCode ? { errorCode } : {}),
    ...(errorExplanation ? { errorExplanation } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * 归一化 `GET /ui/acp/logs` 响应。
 *
 * 旧服务端返回 404 / 空体 / 字段漂移时一律安全降级为空列表，绝不抛错，
 * 也绝不把半截脏数据渲染进面板。
 */
export function normalizeAcpLogsResponse(value: unknown): AcpLogsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, total: 0, entries: [], debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  const entries = Array.isArray(raw.entries)
    ? raw.entries
        .map((item, index) => normalizeAcpDiagnosticLogEntry(item, index))
        .filter((item): item is AcpDiagnosticLogEntry => item !== null)
    : [];
  const declaredTotal = safeNonNegativeInt(raw.total);
  return {
    // 严格布尔：只有服务端**明确**下发 true 才算成功；`ok: 'true'` / `ok: 1` /
    // 字段缺失一律收口为 false，绝不让脏值把失败响应伪装成成功。
    ok: raw.ok === true,
    total: declaredTotal || entries.length,
    entries,
    // 旧服务端没有该字段：严格按 false 处理，绝不把「未知」渲染成「已开启」。
    debugEnabled: raw.debugEnabled === true,
  };
}

/** 归一化 `POST /ui/acp/logs/clear` 响应（失败一律收口为 `ok:false`）。 */
export function normalizeAcpLogsClearResponse(value: unknown): AcpLogsClearResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, cleared: 0, debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  return {
    ok: raw.ok === true,
    cleared: safeNonNegativeInt(raw.cleared),
    debugEnabled: raw.debugEnabled === true,
  };
}

/**
 * 归一化 `POST /ui/acp/logs/debug` 响应（失败一律收口为 `ok:false`）。
 *
 * `debugEnabled` 只认严格布尔：字段缺失 / 脏值一律回落 `false`，
 * 保证前端开关永远不会因一次异常响应而显示成「已开启」。
 */
export function normalizeAcpLogsDebugResponse(value: unknown): AcpLogsDebugResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    ok: raw.ok === true,
    debugEnabled: raw.debugEnabled === true,
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 SSE `ACP_TURN_ERROR` 事件载荷。
 *
 * 字段缺失 / 类型漂移一律收口为空串与 0，由调用方回落到固定文案，
 * 绝不把 `undefined` 拼进用户可见的提示里。
 */
export function normalizeAcpTurnErrorEvent(value: unknown): AcpTurnErrorEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ts: 0, errorCode: '', message: '', explanation: '', httpStatus: 0 };
  }
  const raw = value as Record<string, unknown>;
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  return {
    ts: safeNonNegativeInt(raw.ts),
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode.trim() : '',
    message: typeof raw.message === 'string' ? raw.message.trim() : '',
    explanation:
      typeof raw.explanation === 'string' ? raw.explanation.trim() : '',
    httpStatus: safeNonNegativeInt(raw.httpStatus),
    ...(modelId ? { modelId } : {}),
  };
}

/**
 * 归一化 SSE `ACP_PROMPT_CHUNKED` 事件载荷（超长输入自动分片提示）。
 *
 * 字段缺失 / 类型漂移一律收口为 0 与空串，由调用方回落到固定文案，
 * 绝不把 `undefined` 拼进用户可见的提示里。
 */
export function normalizeAcpPromptChunkedEvent(raw: unknown): AcpPromptChunkedEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { totalBytes: 0, totalKb: 0, chunkCount: 0, mode: '', message: '', ts: 0 };
  }
  const value = raw as Record<string, unknown>;
  return {
    totalBytes: safeNonNegativeInt(value.totalBytes),
    totalKb: safeNonNegativeInt(value.totalKb),
    chunkCount: safeNonNegativeInt(value.chunkCount),
    mode: typeof value.mode === 'string' ? value.mode.trim() : '',
    message: typeof value.message === 'string' ? value.message.trim() : '',
    ts: safeNonNegativeInt(value.ts),
  };
}

/** 归一化 SSE `MODELS_UPDATED` 事件载荷。 */
export function normalizeModelsUpdatedEvent(raw: unknown): ModelsUpdatedEvent {
  const normalized = normalizeModelsResponse(raw);
  return {
    models: normalized.models,
    selectedModel: normalized.selectedModel,
    staleSelectedModel: normalized.staleSelectedModel,
    fetchedAt: safeNonNegativeInt(normalized.fetchedAt),
  };
}

/**
 * `POST /ui/human-intent` 请求体（Worker 4，配合 Worker 3 严守合规红线）。
 *
 * 前端在人类真实发起生成前抢先把意图登记到服务端，服务端据此放行本轮真实
 * 调用、并以 0ms 拒绝所有后台静默扩展（自动总结 / 自动翻译 / 后台提取等）。
 */
export interface HumanIntentRequest {
  /** 当前酒馆聊天的唯一键（`角色名::聊天ID`，与心跳 `activeChat` 口径一致）。 */
  chatKey: string;
  /** 意图类型；`quiet` 表示后台静默扩展请求（服务端一律拦截）。 */
  type: 'normal' | 'regenerate' | 'swipe' | 'continue' | 'impersonate' | 'quiet';
  /** 是否为「划卡 / 并行重抽」意图。 */
  swiped?: boolean;
  /** 是否为「续写」意图。 */
  isContinue?: boolean;
  /** 是否为后台静默扩展请求（`true` 时服务端 0ms 拒绝）。 */
  quiet?: boolean;
  /** 本轮只读采集的活跃 OpenAI 预设摘要（仅 id / name / contentHash，不含正文）。 */
  presetSnapshot?: PresetSnapshot;
}

/** `POST /ui/fresh-session` 请求体（ACP 模式一键换新会话）。 */
export interface AcpFreshSessionRequest {
  /** 当前酒馆聊天的唯一键（`角色名::聊天ID`）。 */
  chatKey?: string;
  /** 角色名（聊天键缺失时的兜底身份）。 */
  charName?: string;
  /** 新会话锁定的模型 ID（空串 / 缺省跟随产品默认）。 */
  model?: string;
}

/** `POST /ui/fresh-session` 响应体（旧服务端可能只回 `ok`）。 */
export interface AcpFreshSessionResponse {
  ok: boolean;
  /** 新建 ACP 有状态会话 ID。 */
  sessionId?: string;
  /** 服务端预建的目标会话 ID（可选）。 */
  conversationId?: string;
  /** 失败原因（脱敏短文案）。 */
  message?: string;
}

/** `POST /ui/human-intent` 响应体（旧服务端可能只回 `ok`）。 */
export interface HumanIntentResponse {
  ok: boolean;
  /** 服务端登记的意图类型（缺失时省略）。 */
  type?: string;
  /** 失败原因（脱敏短码）。 */
  error?: string;
  /**
   * 一次性密签明文（`X-Agy-Turn-Ticket` 的唯一来源）。
   *
   * 安全红线：**绝不打 console、绝不落 localStorage、绝不复用到下一轮**，
   * 只允许在 `CHAT_COMPLETION_SETTINGS_READY` 现场写进当次请求的
   * `generate_data.custom_include_headers`。
   */
  ticketToken?: string;
}

export interface UiBindingFields extends UiLeaderFields {
  /** 左侧当前活跃 Antigravity 会话 ID（空字符串表示设置页 / 无具体对话）。 */
  activeConversationId?: string;
  /** 左侧是否正处于 leaving 会话切换过渡窗（Step 13C）。 */
  switchingLeft?: boolean;
  /** 是否因左右会话不一致被自动暂停。 */
  pausedByMismatch?: boolean;
  /** 不一致暂停原因（纯文本，供 UI 展示）。 */
  mismatchReason?: string;
  /** 当前 Antigravity 会话已绑定的右侧角色名。 */
  boundCharacterName?: string;
  /** 当前 Antigravity 会话已绑定的右侧聊天 ID。 */
  boundChatId?: string;
  /** 右侧酒馆当前角色名（观测值，并非绑定值）。 */
  currentStCharacterName?: string;
  /** 右侧酒馆当前聊天 ID（观测值，并非绑定值）。 */
  currentStChatId?: string;
  /** 全局总开关是否开启（用于区分显式全局关闭与导航离开）。 */
  topLevelEnabled?: boolean;
  /** Step 13D：右侧当前打开聊天的反向绑定归属摘要。 */
  currentChatBinding?: CurrentChatBindingSummary;
  /**
   * 当前 Bridge 引擎模式（Worker 4；缺省按 `safe` 处理）。
   *
   * 旧版服务端绝不下发该字段，前端据此保持现有安全模式 UI 分支。
   */
  engineMode?: BridgeEngineMode;
  /** ACP 子进程当前是否已连接（安全模式下省略或恒为 `false`）。 */
  acpConnected?: boolean;
  /** 当前 ACP 会话 ID（无会话或安全模式下为 `null` / 省略）。 */
  acpSessionId?: string | null;
  /** 最近一次 ACP 调用的官方 Token 用量（无数据时为 `null` / 省略）。 */
  lastUsage?: AcpUsageStats | null;
  /**
   * 控制中心「兼容 assistant 续写预填」开关的实时状态。
   *
   * 缺省 / 旧服务端未下发时一律按 `false`（默认关闭）处理，
   * 绝不改变任何既有发送行为。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 当前 ACP 会话保鲜策略（缺省 / 旧服务端未下发时按 `'sticky'` 处理）。
   *
   * 只用于渲染状态栏「无状态」警示徽章与控制中心分段按钮，绝不改变发送行为。
   */
  acpSessionPolicy?: AcpSessionPolicy;
  /**
   * 当前待处理的会话保鲜提醒（无提醒时为 `null` / 省略）。
   *
   * 只用于给「✨ 换新会话」按钮加一枚温和提示圆点与原因 tooltip。
   */
  sessionRefreshHint?: AcpSessionRefreshHint | null;
  /** 当前长对话预设保活配置（省略时按默认 `off` 处理）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /**
   * 是否已预约「下一轮立刻保活」（⚡ 立刻保活按钮的预约态）。
   *
   * 缺省 / 旧服务端未下发时按 `false` 处理；`false ↔ true` 的任何变化
   * 都必须参与状态去重比对，绝不能被指纹合并吞掉。
   */
  keepAlivePendingOnce?: boolean;
  /** 方案 C 缓存保鲜估算（无数据时为 `null` / 省略）。 */
  cacheFreshness?: AcpCacheFreshnessInfo | null;
  /** 最近一次已缓存的官方剩余额度快照（只读透传，绝不触发自动刷新）。 */
  officialQuota?: OfficialQuotaSnapshot | null;
  /**
   * 当前绑定的 AGY 官方对话标题（`annotations.title` / `state.summary`）。
   *
   * 只用于展示：读不到时为空串，前端优雅降级为只展示 8 位短 ID。
   */
  boundConversationTitle?: string;
  /**
   * 本份快照是否来自局域网远程客户端视角。
   *
   * 为 true 时前端必须完全屏蔽「此聊天已绑其他 AGY」「未选中 AGY 对话」
   * 等本机专属提示，只展示该远程聊天自己的绑定状态。
   */
  remoteLan?: boolean;
  /** 会话模型 ID（空串 = 产品默认模型）；全局设置，缺失时保持旧值。 */
  selectedModel?: string;
  /** 服务端是否允许当前聊天下发建档请求；缺失时保持旧值。 */
  canCreateConversation?: boolean;
}

/** UI 侧完整绑定状态快照（供渲染回调与单测直接消费）。 */
export interface UiBindingState extends UiBindingFields, BridgeLayerStatusFields {
  enabled: boolean;
  activeConversationId: string;
  switchingLeft: boolean;
  pausedByMismatch: boolean;
  mismatchReason: string;
  boundCharacterName: string;
  boundChatId: string;
  currentStCharacterName: string;
  currentStChatId: string;
  /** Step 13D：右侧当前打开聊天的反向绑定归属摘要（可选，未观测时为 undefined）。 */
  currentChatBinding?: CurrentChatBindingSummary;
  /** 当前绑定的 AGY 官方对话标题（未绑定 / 读不到时为空串）。 */
  boundConversationTitle: string;
  /** 本份快照是否来自局域网远程客户端视角（缺省 / false 表示本机）。 */
  remoteLan: boolean;
  /** 新建 / 换新会话时使用的会话模型 ID（空串 = 跟随产品默认模型）。 */
  selectedModel: string;
  /**
   * 本次快照实际归属的 AGY 会话 ID（Step 14-Fix9）。
   *
   * 宿主面板在渲染前据此做最后一道串台过滤；空串表示全局广播。
   */
  payloadConversationId?: string;
  layerCount: number;
  forceFullNextTurn: boolean;
  /** 当前 Bridge 引擎模式（缺省 / 旧服务端未下发时按 `safe` 处理）。 */
  engineMode: BridgeEngineMode;
  /** ACP 子进程当前是否已连接（安全模式下恒为 `false`）。 */
  acpConnected: boolean;
  /** 当前 ACP 会话 ID（无会话 / 安全模式时为空串）。 */
  acpSessionId: string;
  /** 最近一次 ACP 调用的官方 Token 用量（无数据时为 `null`）。 */
  lastUsage: AcpUsageStats | null;
  /** 「兼容 assistant 续写预填」开关状态（缺省 / 旧服务端未下发时恒为 `false`）。 */
  compatAssistantPrefill: boolean;
  /** 当前 ACP 会话保鲜策略（缺省 / 旧服务端未下发时恒为 `'sticky'`）。 */
  acpSessionPolicy: AcpSessionPolicy;
  /** 当前待处理的会话保鲜提醒（无提醒时恒为 `null`）。 */
  sessionRefreshHint: AcpSessionRefreshHint | null;
  /** 当前长对话预设保活配置（缺省时整体关闭）。 */
  acpKeepAlive: AcpKeepAliveConfig;
  /** 是否已预约「下一轮立刻保活」（缺省时恒为 `false`）。 */
  keepAlivePendingOnce: boolean;
  /** 方案 C 缓存保鲜估算（无数据时恒为 `null`）。 */
  cacheFreshness: AcpCacheFreshnessInfo | null;
  /**
   * 当前窗口是否为独立 Edge / PWA 窗口（Step 13C）。
   *
   * 属于运行环境上下文而非服务端载荷：`getBindingState()` 会附带该字段，
   * 使 `formatBindingStatus(state)` 能直接区分「独立窗口 leaving 空窗期」
   * 与「内置面板普通关闭」，无需每个调用点重复传参。
   */
  standaloneWindow?: boolean;
}

/** 空绑定状态：所有身份字段均为空串，避免欢迎页残留上一位角色。 */
export function createEmptyUiBindingState(): UiBindingState {
  return {
    enabled: false,
    activeConversationId: '',
    switchingLeft: false,
    pausedByMismatch: false,
    mismatchReason: '',
    boundCharacterName: '',
    boundChatId: '',
    currentStCharacterName: '',
    currentStChatId: '',
    boundConversationTitle: '',
    remoteLan: false,
    selectedModel: '',
    engineMode: 'safe',
    acpConnected: false,
    acpSessionId: '',
    lastUsage: null,
    compatAssistantPrefill: false,
    acpSessionPolicy: 'sticky',
    sessionRefreshHint: null,
    acpKeepAlive: createDefaultAcpKeepAliveConfig(),
    keepAlivePendingOnce: false,
    cacheFreshness: null,
    layerCount: 0,
    lastMode: undefined,
    forceFullNextTurn: false,
    waterlineThreshold: undefined,
  };
}

/** `detectStandaloneWindow` 可注入的最小窗口形状。 */
export interface WindowLike {
  self?: unknown;
  top?: unknown;
}

/**
 * 判定当前页面是否为独立 Edge / PWA 窗口（Step 13B）。
 *
 * - 独立窗口 `window.self === window.top`，可跨旧 URL hash 实时跟随左侧会话；
 * - 内置 Aux Pane iframe 两者不同，必须继续按 `hostBound` 精确隔离；
 * - 无 `window`（Node 单测 / SSR）或跨域访问抛错时安全回落 `false`。
 */
export function detectStandaloneWindow(target?: WindowLike | null): boolean {
  let win: WindowLike | null | undefined = target;
  if (win === undefined) {
    try {
      win = typeof window !== 'undefined' ? (window as WindowLike) : null;
    } catch {
      win = null;
    }
  }
  if (!win) return false;
  try {
    return win.self === win.top;
  } catch {
    return false;
  }
}

/** `readTailSwipeState` 可接受的最小消息形状（单测 / 真实 ST context 通吃）。 */
export interface TailSwipeChatMessageLike {
  mes?: string;
  is_user?: boolean;
  is_system?: boolean;
  swipes?: unknown;
  swipe_id?: unknown;
}

/** `readTailSwipeState` 可接受的最小上下文形状（只读 `chat`）。 */
export interface TailSwipeContextLike {
  chat?: Array<TailSwipeChatMessageLike | Record<string, unknown>> | null;
}

/** 末尾助手楼层的并行 Swipe 状态快照。 */
export interface TailSwipeState {
  /** 末尾非 system 消息是否为助手楼层（开场白楼层也算助手）。 */
  tailIsAssistant: boolean;
  /** 末尾助手楼层的并行 swipe 总数（无 swipes 时为 `1`；非助手时为 `0`）。 */
  tailSwipeCount: number;
  /** 末尾助手楼层当前选中的 0-based `swipe_id`（已夹紧到合法区间）。 */
  tailSwipeIndex: number;
  /** 末尾非 system 消息在 `context.chat` 中的下标（未找到时为 `-1`）。 */
  mesIndex: number;
}

/** 空 swipe 状态（未找到末尾非 system 消息 / 末尾是用户消息）。 */
export function emptyTailSwipeState(): TailSwipeState {
  return {
    tailIsAssistant: false,
    tailSwipeCount: 0,
    tailSwipeIndex: 0,
    mesIndex: -1,
  };
}

/**
 * 读取末尾助手楼层的并行 Swipe 状态（纯函数，便于单测直调）。
 *
 * 心跳上报与 `shouldInterceptSwipeRight` 共用同一份判定：
 * - 倒序找 `context.chat` 中最后一条非 `is_system` 消息；
 * - 找不到或末尾是用户消息 → 非助手态（`tailSwipeCount = 0`）；
 * - 是助手消息 → `swipes` 长度（无则视为单版本 `1`）+ 夹紧后的 `swipe_id`。
 *
 * 绝不修改 `context` / `chat`，只返回只读快照。
 */
export function readTailSwipeState(
  context: TailSwipeContextLike | null | undefined,
): TailSwipeState {
  const chat = context?.chat;
  if (!Array.isArray(chat) || chat.length === 0) return emptyTailSwipeState();

  let mesIndex = -1;
  let tail: TailSwipeChatMessageLike | Record<string, unknown> | undefined;
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (!message || message.is_system === true) continue;
    mesIndex = index;
    tail = message;
    break;
  }
  if (!tail || mesIndex < 0) return emptyTailSwipeState();
  if (tail.is_user === true) return { ...emptyTailSwipeState(), mesIndex };

  const swipes = tail.swipes;
  const swipesLen =
    Array.isArray(swipes) && swipes.length > 0 ? swipes.length : 1;
  const rawId = tail.swipe_id;
  const swipeIdx =
    typeof rawId === 'number' && Number.isFinite(rawId) && rawId >= 0
      ? Math.min(Math.trunc(rawId), Math.max(0, swipesLen - 1))
      : 0;

  return {
    tailIsAssistant: true,
    tailSwipeCount: swipesLen,
    tailSwipeIndex: swipeIdx,
    mesIndex,
  };
}

export interface BridgeClientOptions {
  /** 显式覆盖独立窗口判定（单测注入）。 */
  standaloneWindow?: boolean;
  /** 构造注入的窗口对象，缺省读取浏览器 `window`。 */
  windowLike?: WindowLike | null;
}

export interface BridgeHelloPayload extends BridgeLayerStatusFields, UiBindingFields {
  enabled: boolean;
  conversationEnabled?: boolean;
  bridgeV1Url: string;
  bridgeModel: string;
  uiOnline: boolean;
  activeTurnState: 'idle' | 'awaiting_prompt' | 'awaiting_completion';
  conversationId?: string;
  /** 本份 HELLO 实际归属的 AGY 会话 ID（严格过滤依据）。 */
  payloadConversationId?: string;
  /** 失效绑定自动清理后的一次性提示。 */
  staleBindingNotice?: StaleBindingNotice;
  /** Step 2.2：通用预约开档槽位（未预约或已过期为 null）。 */
  pendingBind?: PendingBindSnapshot | null;
}

/** Step 2.2：一次性预约开档槽位快照。 */
export interface PendingBindSnapshot {
  chatId: string;
  charName: string;
  createdAt: number;
  expiresAt: number;
}

/** 会话模型下拉项（后端 `/ui/models` 的 `models` 数组元素）。 */
export interface AgyModelOption {
  id: string;
  label: string;
}

/**
 * `GET /ui/models` 响应体。
 *
 * - `available === false`：远端酒馆没有可用模型接口（例如远程无该产品），
 *   UI 必须静默回落到「默认模型 + 已保存值」，绝不抛错；
 * - `staleSelectedModel === true`：已保存的 `selectedModel` 不在当前 `models`
 *   列表中（模型已停用），UI 必须高亮告警并阻止静默发起建档。
 */
export interface AgyModelsResponse {
  ok: boolean;
  available: boolean;
  models: AgyModelOption[];
  selectedModel: string;
  staleSelectedModel: boolean;
  fetchedAt?: number;
  error?: string;
}

/** `POST /ui/model` 请求体。 */
export interface SaveModelRequest {
  /** 空串表示恢复「默认模型」。 */
  model: string;
}

/** `POST /ui/model` 响应体。 */
export interface SaveModelResponse {
  ok: boolean;
  selectedModel: string;
  staleSelectedModel?: boolean;
  error?: string;
}

/** `STATUS_UPDATE` 载荷（只声明 UI 关心的字段）。 */
export interface StatusUpdatePayload extends BridgeLayerStatusFields, UiBindingFields {
  /**
   * 服务端当前会话待触发的卡片暂存快照（只读回显）。
   *
   * 中途停止 / 取消未落层后服务端会自动恢复被 `!go` 消费的原始卡片，
   * 随状态一起下发的本字段用于让底栏捕获条立刻重新亮起。
   */
  pendingCardAction?: PendingCardActionSnapshot;
  enabled?: boolean;
  conversationId?: string;
  /** 本份状态快照实际归属的 AGY 会话 ID（严格过滤依据）。 */
  payloadConversationId?: string;
  conversationEnabled?: boolean;
  /** 服务端显式重绑（`!init` / `!on`）后的会话 ID。 */
  boundConversationId?: string;
  /** 失效绑定自动清理后的酒馆 UI 侧一次性提示。 */
  staleBindingNotice?: StaleBindingNotice;
  /** Step 2.2：通用预约开档槽位。 */
  pendingBind?: PendingBindSnapshot | null;
  /**
   * 当前会话上下文占用（极简外部状态栏的上下文百分比胶囊）。
   *
   * 随 HELLO / STATUS_UPDATE 推送，前端只做只读渲染 —— 绝不轮询。
   * null 表示当前没有可用的上下文快照（胶囊回落为「上下文 --」）。
   */
  contextUsage?: AcpContextUsage | null;
  /** 本机是否检测到可用的 Launcher（决定「重启服务」是否可用）。 */
  canRestartService?: boolean;
  /**
   * 是否已预约「下一轮立刻保活」（⚡ 立刻保活按钮的实时预约态）。
   *
   * HELLO / STATUS_UPDATE 均可能携带；下一轮发送完成后服务端推送 `false`
   * 即时复位按钮，前端只做只读渲染 —— 绝不轮询。
   */
  keepAlivePendingOnce?: boolean;
}

/** 手动一键重同步请求体。 */
export interface UiSyncRequest {
  conversationId?: string;
  clientId?: string;
}

/** `POST /ui/sync` 响应体（与 Worker 2 服务端契约对齐）。 */
export interface UiSyncResponse {
  ok: boolean;
  conversationId?: string;
  layerCount?: number;
  forceFullNextTurn?: boolean;
  message: string;
  error?: string;
}

export interface PrepareTurnPayload {
  conversationId: string;
  userInput: string;
  turnToken: string;
  mode: 'full' | 'incremental' | 'rewind';
  /**
   * 回退目标：浏览器 `context.chat` 的**原始**长度游标。
   *
   * 仅在 Antigravity 侧发生层回退（或上一回合被中止）时下发；UI 扩展在写入
   * 新用户消息之前把 `context.chat` 直接截断到该长度，1-to-N 插件楼层也完全兼容。
   */
  rollbackToChatLength?: number;
  /** 本轮回退弹出的层数（诊断用）。 */
  poppedLayers?: number;
  /**
   * 纯触发轮（Step 15）：前端只驱动原生 `generate`，绝不注入任何文本。
   *
   * 服务端在 `!go` 接力场景下发 `true`，前端把 `#send_textarea` 清空后直接
   * 调用 `context.generate('normal')`（回退 `#send_but.click()`），
   * 避免把 `!go` 本身写入酒馆聊天。
   */
  triggerOnly?: boolean;
  /**
   * 生成模式（Step 18）：缺省 / `'normal'` 为普通发送；`'swipe'` 为酒馆并行重抽。
   *
   * `'swipe'` 时前端**绝不删楼**、绝不写 `#send_textarea`：只按 ST 原生
   * `script.js` 的 `swipe()` 约定准备新 `swipes` 槽位并调用
   * `context.generate('swipe')`，效果与点击「重新生成」完全一致。
   */
  generateMode?: 'normal' | 'swipe';
}

/** 捕获到的待触发卡片动作类型（与 `POST /ui/pending-card-action` 对齐）。 */
export type PendingCardActionKind = 'textarea' | 'trigger';

/** 捕获来源：外部写入输入框 / 点发送被拦截 / 后台扩展直发被拦截。 */
export type PendingCardActionSource =
  | 'input'
  | 'send_intercept'
  | 'background_reject';

/**
 * 前端捕获快照（Step 15）。
 *
 * `text` 保留 `#send_textarea` 的完整原文（绝不清空原生输入框），
 * 让玩家连续点击多个行动选项时能自然拼接为最新全文。
 */
export interface PendingCardActionSnapshot {
  kind: PendingCardActionKind;
  source: PendingCardActionSource;
  text: string;
  capturedAt: number;
}

/** `POST /ui/pending-card-action` 请求体。 */
export interface PendingCardActionReport {
  action: 'set' | 'clear';
  kind?: PendingCardActionKind;
  source?: PendingCardActionSource;
  text?: string;
  capturedAt?: number;
  conversationId?: string;
  /**
   * 捕获时酒馆打开的角色名 / 聊天 ID（Step 17）。
   *
   * 服务端据此把暂存记到 `chat::<characterName>::<chatId>` 槽位，让行动选项
   * 跟着酒馆聊天走而不是跟着 AGY 会话走；未打开聊天时留空即可，
   * 旧服务端会自然忽略这两个字段。
   */
  characterName?: string;
  chatId?: string;
}

export interface TurnCompletedPayload {
  conversationId: string;
  assistantReply: string;
  stepIndex: number;
  turnToken?: string;
  /** 本轮执行面板所在的聊天 ID（供其它面板判断是否刷新）。 */
  chatId?: string;
  /** 本轮执行面板的角色名（chatId 缺失时的兜底判断）。 */
  characterName?: string;
  /**
   * 是否为「断联恢复」补推。
   *
   * 为 true 表示手机在生成途中锁屏 / 切后台 / 浏览器被杀重开，错失了正常
   * 写回；Bridge 在重连后重新补推历史回复，前端必须走对账补写路径并在
   * 写回完成后回传 ACK。
   */
  pendingRecovery?: boolean;
}

/** `POST /ui/writeback-ack` 请求体（阶段 ②）。 */
export interface WritebackAckPayload {
  conversationId: string;
  turnToken?: string;
  chatLengthAfter?: number;
  clientId?: string;
}

export interface TurnAbortedPayload {
  conversationId: string;
  reason: string;
}

/**
 * `BACKGROUND_LLM_REJECTED` 载荷。
 *
 * 酒馆后台扩展（自动总结 / 自动翻译 / 数据库后台提取等）在非对话回合静默
 * 调用主 API 时，Bridge 会以 HTTP 400 单向拦截，并通过 SSE 通知前端。
 * 为了不与并行维护的 `src/shared/protocol.ts` 产生编译顺序耦合，
 * 前端在此独立声明一份结构完全一致的类型。
 */
export interface BackgroundLlmRejectedPayload {
  reason: string;
  statusCode: number;
  path?: string;
  cooldownMs: number;
  rejectedCount: number;
  message: string;
}

/** `BridgeClient` 构造时可选的强类型事件回调。 */
export interface BridgeClientHandlers {
  onBackgroundLlmRejected?: (payload: BackgroundLlmRejectedPayload) => void;
  /**
   * 绑定状态变化回调（Step 13B）。
   *
   * HELLO / STATUS_UPDATE / `/ui/config` 吸收完成后触发；独立窗口在此拿到
   * 实时跟随的 `activeConversationId` 与暂停原因，UI 只需重渲染、绝不重连。
   */
  onBindingStateChange?: (state: UiBindingState) => void;
  /**
   * 右侧当前聊天反向绑定摘要变化回调（Step 13D）。
   *
   * 心跳 / `/ui/config` 这类「只刷新反向观测值」的响应只触发本回调，
   * 避免每 3 秒心跳重复重放整份开关 / 层数状态。
   */
  onCurrentChatBindingChange?: (
    binding: CurrentChatBindingSummary | undefined,
  ) => void;
  /**
   * 页面主控变化回调（Step 14-Fix）。
   *
   * `/ui/config`、SSE `HELLO` / `STATUS_UPDATE`、心跳响应与
   * `POST /ui/claim-leader` 的 leader 字段统一在这里收口；只在值真正变化时
   * 触发，UI 据此切换「静默待机 / 正常主控」布局。
   */
  onLeaderStateChange?: (state: UiLeaderState) => void;
  /**
   * 失效绑定自动清理提示（Step 14-Fix9）。
   *
   * STATUS_UPDATE / 心跳响应携带 `staleBindingNotice` 时触发；去重与
   * 作用域过滤由 UI 侧的 `StaleBindingNoticePresenter` 统一负责。
   */
  onStaleBindingNotice?: (notice: StaleBindingNotice) => void;
}

export interface BridgeUiConfig extends UiBindingFields {
  enabled: boolean;
  conversationEnabled?: boolean;
  uiOnline?: boolean;
  bridgeV1Url: string;
  bridgeModel: string;
  /** Bridge 写入的 Secret 条目 ID（供 Connection Profile 无损切换）。 */
  bridgeSecretId?: string;
  sseUrl?: string;
}


export interface AutoBindResponse {
  ok: boolean;
  bridgeV1Url: string;
  bridgeModel: string;
  /** Bridge 当前使用的 Secret 条目 ID。 */
  bridgeSecretId?: string;
  /** 自动切换前用户原本激活的 Secret 条目 ID。 */
  previousActiveSecretId?: string | null;
  error?: string;
}

/** `POST /ui/restore-api` 请求体（Worker A 契约）。 */
export interface RestoreApiRequest {
  /** 要还原到的用户 Secret 条目 ID；`null` 表示显式还原为无运行时 Secret。 */
  targetSecretId?: string | null;
  /** 是否同时移除 Bridge 写入的 Secret 条目。 */
  removeBridgeEntry?: boolean;
}

/** `POST /ui/restore-api` 响应体（Worker A 契约）。 */
export interface RestoreApiResponse {
  ok: boolean;
  restoredSecretId?: string | null;
  removedBridgeEntry?: boolean;
  error?: string;
}

export interface TracePayload {
  stage: string;
  clientId?: string;
  turnToken?: string;
  detail?: Record<string, unknown>;
}

export interface HeartbeatPayload {
  clientId?: string;
  conversationId?: string;
  hostBound?: boolean;
  characterName?: string;
  chatId?: string;
  avatar?: string;
  hasOpenChat?: boolean;
  visible?: boolean;
  /** 当前 `context.chat` 的原始长度（Step 11.6 兜底 / 观测）。 */
  chatLength?: number;
  generating?: boolean;
  apiConnected?: boolean;
  lastEventId?: number;
  /**
   * 酒馆前端是否已完成冷启动初始化（Step 16 稳定性修复）。
   *
   * `false` 表示 SillyTavern 刚热重启、前端仍在加载页 / 欢迎页或等待自动
   * 恢复聊天；服务端据此只记录在线状态，绝不对空心跳触发误暂停。
   * 缺省 / `true` 一律按已就绪处理。
   */
  appReady?: boolean;
  /** 当前面板是否为独立 Edge / PWA 窗口（Step 13B，客户端自动注入）。 */
  standaloneWindow?: boolean;
  /** 本次心跳是否顺带申请页面主控（Step 14-Fix）。 */
  claimLeader?: boolean;
  /**
   * 末尾非 system 消息是否为助手楼层（并行 Swipe 与 Case C 判定依据）。
   *
   * 仅在 `hasOpenChat === true` 时上报；欢迎页 / 无聊天时省略该字段。
   */
  tailIsAssistant?: boolean;
  /** 末尾助手楼层当前的并行 swipe 总数（无或非助手时省略 / 0）。 */
  tailSwipeCount?: number;
  /** 末尾助手楼层当前选中的 0-based `swipe_id`（无或非助手时省略 / 0）。 */
  tailSwipeIndex?: number;
}

/** `POST /ui/claim-leader` 请求体（Step 14-Fix2，与 Worker A 契约一致）。 */
export interface ClaimLeaderRequest {
  clientId: string;
  conversationId?: string;
  visible?: boolean;
  /**
   * 仅在原主控已隐藏时才允许接管（自动接管使用）。
   *
   * `true`：原主控仍可见时服务端返回 `reason: 'leader_visible'` 且不切主控；
   * `false`：用户显式点击「接管本页」，无论原主控可见性都申请接管。
   */
  onlyIfLeaderHidden?: boolean;
  /** 本次 claim 是否为「接管重载前声明」：服务端据此保留主控租约。 */
  reloading?: boolean;
  /** 重载期间主控租约保留时长（毫秒，Step 14-Fix3）。 */
  reloadHoldMs?: number;
}

/** `POST /ui/claim-leader` 响应体。 */
export interface ClaimLeaderResponse extends UiLeaderFields {
  ok: boolean;
  /** 服务端显式延后主控切换（如生成中），前端保持静默待机。 */
  deferred?: boolean;
  /** 未接管原因（如 `leader_visible` / `leader_busy`）。 */
  reason?: string;
}

/** `/ui/heartbeat` 响应中的 leader 字段。 */
export interface UiHeartbeatResponse extends UiLeaderFields {
  ok?: boolean;
  /** 本次心跳响应实际归属的 AGY 会话 ID（旧服务端可能只回 `conversationId`）。 */
  payloadConversationId?: string;
  conversationId?: string;
  /** 失效绑定自动清理后的一次性提示（按 conversationId 去重展示）。 */
  staleBindingNotice?: StaleBindingNotice;
  [key: string]: unknown;
}

/** `/ui/toggle` 响应（Step 13B 扩展显式重绑字段）。 */
export interface UiToggleResponse {
  ok: boolean;
  enabled: boolean;
  conversationId?: string;
  requiresInit?: boolean;
  /** 独立窗口左侧未选中具体对话：本地拦截，不发送无效开启请求。 */
  requiresActiveConversation?: boolean;
  pausedByMismatch?: boolean;
  rebound?: boolean;
  boundCharacterName?: string;
  boundChatId?: string;
  message?: string;
}

export type BridgeEventHandler = (
  payload: any,
  envelope: BridgeEventEnvelope,
) => void;

/* ------------------------------------------------------------------ *
 * SillyTavern CSRF / HTTP 错误分类（Fix #1）
 * ------------------------------------------------------------------ */

/** 酒馆安全校验使用的 CSRF 请求头名。 */
const BRIDGE_CSRF_HEADER_NAME = 'X-CSRF-Token';

/** 网络断连 / 超时的统一文案（既有行为保持不变）。 */
const BRIDGE_NETWORK_ERROR_TEXT = '无法连接 Bridge 服务';

/** 写请求被酒馆安全校验拦截时的专属文案。 */
const BRIDGE_CSRF_403_TEXT = '请求被酒馆安全校验拦截（HTTP 403），请刷新页面后重试';

/**
 * 模块级 CSRF 缓存。
 *
 * 优先使用 `readStCsrfToken()` 的实时值；只有读到空串时才回落到这里，
 * 避免每次写请求都重新解析 SillyTavern 上下文。
 */
let cachedCsrfToken = '';

/** 仅供单测：清空模块级 CSRF 缓存，避免用例之间互相污染。 */
export function resetCsrfTokenCacheForTest(): void {
  cachedCsrfToken = '';
}

/**
 * Bridge 返回非 2xx 且没有可接受 JSON 错误体时的结构化错误。
 *
 * 单独成类是为了让调用方能精准区分「403 / 其它 HTTP 异常」与「网络断连」，
 * 绝不把前者误报成「无法连接 Bridge 服务」。
 */
export class BridgeHttpError extends Error {
  /** 服务端返回的 HTTP 状态码。 */
  readonly status: number;

  constructor(status: number, path: string) {
    super('Bridge HTTP ' + status + ' ' + path);
    this.name = 'BridgeHttpError';
    this.status = status;
  }
}

/** 把请求异常翻译成人类可读文案（403 / 其它 HTTP / 网络断连分别处理）。 */
export function formatBridgeRequestError(error: unknown): string {
  if (error instanceof BridgeHttpError) {
    if (error.status === 403) return BRIDGE_CSRF_403_TEXT;
    if (error.status >= 400) {
      return 'Bridge 服务返回异常（HTTP ' + error.status + '）';
    }
  }
  return BRIDGE_NETWORK_ERROR_TEXT;
}

/** 大小写不敏感读取请求头值（兼容 Headers 实例 / 普通对象 / 键值数组）。 */
function readHeaderValue(headers: unknown, name: string): string {
  if (!headers) return '';
  const wanted = name.toLowerCase();
  try {
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        if (String(pair[0]).toLowerCase() === wanted) {
          return typeof pair[1] === 'string' ? pair[1].trim() : '';
        }
      }
      return '';
    }
    const candidate = headers as {
      get?: (key: string) => unknown;
    };
    if (typeof candidate.get === 'function') {
      const value = candidate.get(name);
      return typeof value === 'string' ? value.trim() : '';
    }
    if (typeof headers === 'object') {
      for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (key.toLowerCase() !== wanted) continue;
        return typeof value === 'string' ? value.trim() : '';
      }
    }
  } catch {
    // 畸形 headers：按缺失处理，绝不因读取失败打断请求。
  }
  return '';
}

/**
 * 从 SillyTavern 上下文安全读取当前 CSRF token（缺失 / 异常一律空串）。
 *
 * 只做只读探测，绝不在这里发起任何网络请求。
 */
export function readStCsrfToken(): string {
  try {
    const st = (globalThis as { SillyTavern?: any }).SillyTavern;
    const headers = st?.getContext?.()?.getRequestHeaders?.();
    if (!headers || typeof headers !== 'object') return '';
    return readHeaderValue(headers, BRIDGE_CSRF_HEADER_NAME);
  } catch {
    return '';
  }
}

/** 把任意 HeadersInit 归一化为普通键值对象（保留调用方自定义头）。 */
function normalizeRequestHeaders(headers: RequestInit['headers']): Record<string, string> {
  const merged: Record<string, string> = {};
  if (!headers) return merged;
  try {
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        merged[String(pair[0])] = String(pair[1]);
      }
      return merged;
    }
    const candidate = headers as {
      forEach?: (callback: (value: unknown, key: unknown) => void) => void;
      get?: unknown;
    };
    if (typeof candidate.forEach === 'function' && typeof candidate.get === 'function') {
      candidate.forEach((value, key) => {
        merged[String(key)] = String(value);
      });
      return merged;
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (value === undefined || value === null) continue;
      merged[key] = String(value);
    }
  } catch {
    // 畸形 headers：退化为空对象，绝不因为一次坏头导致请求崩掉。
  }
  return merged;
}

/** 错误响应体的单次读取结果（文本 + 可选的合法 JSON 对象）。 */
interface BridgeErrorBody {
  text: string;
  json: Record<string, unknown> | null;
  /** 响应体是否为合法 JSON 对象。 */
  isJson: boolean;
}

/**
 * 读取一次错误响应体。
 *
 * 优先 `clone()` 后读文本，绝不消费调用方后续还要读取的原始响应体；
 * 没有 `clone` 时才退回 `json()` 并缓存解析结果。
 */
async function readBridgeErrorBody(response: unknown): Promise<BridgeErrorBody> {
  if (!response || typeof response !== 'object') {
    return { text: '', json: null, isJson: false };
  }
  const raw = response as {
    clone?: () => unknown;
    text?: () => Promise<unknown>;
    json?: () => Promise<unknown>;
  };
  let text = '';
  try {
    const source =
      typeof raw.clone === 'function' ? (raw.clone() as typeof raw) : raw;
    if (source && typeof source.text === 'function') {
      text = String((await source.text()) ?? '');
    }
  } catch {
    text = '';
  }
  let json: Record<string, unknown> | null = null;
  let isJson = false;
  if (!text && typeof raw.json === 'function') {
    try {
      const value = await raw.json();
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        json = value as Record<string, unknown>;
        isJson = true;
        text = JSON.stringify(value) ?? '';
      }
    } catch {
      json = null;
      isJson = false;
    }
  }
  if (text && !isJson) {
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        json = value as Record<string, unknown>;
        isJson = true;
      }
    } catch {
      // 纯文本 / HTML：isJson 保持 false，交给 CSRF 判定分支处理。
    }
  }
  return { text, json, isJson };
}

/**
 * 判断一个 403 响应是否属于酒馆 CSRF 安全校验拦截。
 *
 * - 正文明确提到 csrf / ForbiddenError → 一律视为安全校验拦截；
 * - 非 JSON（HTML / 纯文本）→ 视为安全校验拦截；
 * - 合法 JSON 且带插件业务字段（ok / error / message）→ 业务错误，绝不刷新 token。
 */
function looksLikeCsrfRejection(body: BridgeErrorBody): boolean {
  const text = body.text || '';
  if (/csrf/i.test(text) || /ForbiddenError/i.test(text)) return true;
  if (!body.isJson) return true;
  const raw = body.json ?? {};
  const hasPluginField =
    typeof raw.ok === 'boolean' ||
    typeof raw.error === 'string' ||
    typeof raw.message === 'string';
  return !hasPluginField;
}

/**
 * 主动刷新一次 SillyTavern CSRF token（短超时，失败一律空串）。
 *
 * 绝不抛出任何异常：刷新失败时由调用方干净回落到 403 错误路径。
 */
async function fetchFreshCsrfToken(timeoutMs: number): Promise<string> {
  const budget =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(Math.trunc(timeoutMs), 5_000)
      : 5_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  try {
    controller = new AbortController();
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Abort 失败时仍由短超时兜底。
      }
    }, budget);
  } catch {
    controller = null;
  }
  try {
    const response = await fetch('/csrf-token', {
      method: 'GET',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response || response.ok !== true) return '';
    const payload = (await response.json()) as { token?: unknown } | null;
    return typeof payload?.token === 'string' ? payload.token.trim() : '';
  } catch {
    return '';
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** 判断请求方法是否属于「写请求」（需要透传 CSRF token）。 */
function isMutatingMethod(method: unknown): boolean {
  const normalized = String(method ?? '').trim().toUpperCase();
  return normalized !== '' && normalized !== 'GET' && normalized !== 'HEAD';
}

/**
 * 组装单次 fetch 的 headers。
 *
 * 写请求自动透传酒馆 CSRF 头：调用方已显式提供（大小写不敏感）时一律尊重，
 * 否则优先实时读取、再回落模块级缓存；两者皆空时绝不预先探测 `/csrf-token`。
 */
function buildRequestHeaders(
  init: RequestInit | undefined,
  method: string,
  overrideToken: string,
): Record<string, string> {
  const headers = normalizeRequestHeaders(init?.headers);
  headers['content-type'] = headers['content-type'] ?? 'application/json';
  if (!isMutatingMethod(method)) return headers;
  // 大小写不敏感地剔除同名的旧 token（重试时必须以新 token 覆盖旧值）。
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === BRIDGE_CSRF_HEADER_NAME.toLowerCase()) delete headers[key];
  }
  // 调用方显式提供的头优先；重试时以刷新到的新 token 覆盖。
  const callerToken = readHeaderValue(init?.headers, BRIDGE_CSRF_HEADER_NAME);
  const token = overrideToken || callerToken || readStCsrfToken() || cachedCsrfToken;
  if (!token) return headers;
  headers[BRIDGE_CSRF_HEADER_NAME] = token;
  return headers;
}

/**
 * 单次请求实现（支持 403 时刷新一次 CSRF token 并原样重试一次）。
 *
 * 红线：
 * - 只有非 GET / HEAD 请求才可能在 403 时重试，且最多一次；
 * - `/csrf-token` 刷新失败绝不抛出未捕获异常，一律干净回落到 403 错误路径；
 * - 网络断连 / 超时保持原有异常语义与文案，绝不影响既有点击链路。
 */
async function requestJson<T>(
  path: string,
  init?: RequestInit,
  options: {
    acceptErrorBody?: boolean;
    /** 请求超时（毫秒）；缺失 / 非正数时不启用 AbortController。 */
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : 0;
  const method = String(init?.method ?? 'GET');
  const mutating = isMutatingMethod(method);
  let sentToken = '';
  let retried = false;
  for (;;) {
    let abortTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let requestInit = init;
    if (timeoutMs > 0) {
      try {
        controller = new AbortController();
        requestInit = { ...init, signal: controller.signal };
        abortTimer = setTimeout(() => {
          try {
            controller?.abort();
          } catch {
            // Abort 失败时仍由底层的网络超时兜底。
          }
        }, timeoutMs);
      } catch {
        // 极老 WebView 没有 AbortController：保持无超时的旧行为。
        controller = null;
        requestInit = init;
        if (abortTimer !== null) {
          clearTimeout(abortTimer);
          abortTimer = null;
        }
      }
    }

    const headers = buildRequestHeaders(init, method, sentToken);
    const attachedToken = readHeaderValue(headers, BRIDGE_CSRF_HEADER_NAME);
    if (attachedToken) sentToken = attachedToken;

    try {
      const response = await fetch(`${BRIDGE_API_BASE}${path}`, {
        cache: 'no-store',
        ...requestInit,
        headers,
      });
      if (!response.ok) {
        // 错误响应体只读一次：同一响应绝不重复消费（无 clone 的宿主同样安全）。
        let errorBody: BridgeErrorBody | null = null;
        const readOnce = async (): Promise<BridgeErrorBody> => {
          if (!errorBody) errorBody = await readBridgeErrorBody(response);
          return errorBody;
        };
        // 写请求被酒馆安全校验拦截：刷新一次 token 后原样重试一次。
        if (mutating && response.status === 403 && !retried) {
          if (looksLikeCsrfRejection(await readOnce())) {
            const fresh = await fetchFreshCsrfToken(timeoutMs);
            if (fresh && (fresh !== sentToken || !sentToken)) {
              cachedCsrfToken = fresh;
              sentToken = fresh;
              retried = true;
              continue;
            }
          }
        }
        // 业务型 4xx（如 /ui/sync 未绑定 / 未开启）同样携带合法 JSON，
        // 由调用方归一化后展示服务端可读 message，绝不误报为网络故障。
        if (options.acceptErrorBody === true) {
          const body = await readOnce();
          if (body.isJson) return body.json as T;
        }
        throw new BridgeHttpError(response.status, path);
      }
      return (await response.json()) as T;
    } finally {
      if (abortTimer !== null) clearTimeout(abortTimer);
    }
  }
}

/**
 * 归一化 `/ui/sync` 响应，保证 UI 侧始终拿到完整的 `UiSyncResponse`。
 *
 * 服务端字段缺失 / 类型漂移时按安全值收口，绝不把异常抛给按钮点击链路。
 */
function normalizeUiSyncResponse(value: unknown): UiSyncResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'Bridge 返回了无法识别的响应' };
  }
  const raw = value as Record<string, unknown>;
  const ok = raw.ok === true;
  const rawMessage = typeof raw.message === 'string' ? raw.message.trim() : '';
  const message =
    rawMessage ||
    (ok ? '已标记下轮全量重同步' : '重同步失败，请稍后重试');

  const result: UiSyncResponse = { ok, message };
  if (typeof raw.conversationId === 'string' && raw.conversationId.trim()) {
    result.conversationId = raw.conversationId.trim();
  }
  const layerCount = Number(raw.layerCount);
  if (Number.isFinite(layerCount) && layerCount >= 0) {
    result.layerCount = Math.trunc(layerCount);
  }
  if (typeof raw.forceFullNextTurn === 'boolean') {
    result.forceFullNextTurn = raw.forceFullNextTurn;
  }
  if (typeof raw.error === 'string' && raw.error.trim()) {
    result.error = raw.error.trim();
  }
  return result;
}

/**
 * 归一化 `GET /ui/models` 响应。
 *
 * 字段缺失 / 类型漂移时按安全值收口：`available: false` + 空模型列表，
 * 由状态栏据此退出加载态并给出可读的「暂不可用」占位，绝不抛错。
 */
function normalizeModelsResponse(value: unknown): AgyModelsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      available: false,
      models: [],
      selectedModel: '',
      staleSelectedModel: false,
    };
  }
  const raw = value as Record<string, unknown>;
  const models: AgyModelOption[] = [];
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) continue;
      const label =
        typeof entry.label === 'string' && entry.label.trim()
          ? entry.label.trim()
          : id;
      if (models.some((model) => model.id === id)) continue;
      models.push({ id, label });
    }
  }
  const selectedModel =
    typeof raw.selectedModel === 'string' ? raw.selectedModel.trim() : '';
  const staleFromServer = raw.staleSelectedModel === true;
  // 兼容字段漂移：显式 boolean 优先；缺失时以「是否真的下发了模型列表」判定。
  const available =
    typeof raw.available === 'boolean' ? raw.available : models.length > 0;
  return {
    ok: raw.ok === true,
    available,
    models,
    selectedModel,
    // 双保险：服务端未显式声明时也按「已保存值不在列表中」自行判定。
    staleSelectedModel:
      selectedModel.length > 0 &&
      (staleFromServer ||
        (available &&
          models.length > 0 &&
          !models.some((model) => model.id === selectedModel))),
    ...(Number.isFinite(Number(raw.fetchedAt))
      ? { fetchedAt: Math.trunc(Number(raw.fetchedAt)) }
      : {}),
    ...(typeof raw.error === 'string' && raw.error.trim()
      ? { error: raw.error.trim() }
      : {}),
  };
}

/**
 * 归一化服务端下发的层指标 / 绑定字段（Step 13B）。
 *
 * 仅接受合法类型，缺失字段保持原值；会话切换时由调用方先重置整份快照，
 * 避免旧会话的绑定角色 / 层数残留到新会话。
 */
function normalizeLayerMode(value: unknown): 'full' | 'incremental' | undefined {
  return value === 'full' || value === 'incremental' ? value : undefined;
}

/**
 * 归一化服务端下发的反向聊天绑定摘要（Step 13D）。
 *
 * @returns
 * - `undefined`：字段缺失 / 结构非法，调用方保留旧值（心跳局部更新不得误清空）；
 * - `null`：服务端显式下发 `null`，调用方清除旧值；
 * - 对象：结构合法的摘要。
 */
function normalizeCurrentChatBinding(
  value: unknown,
): CurrentChatBindingSummary | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const status = raw.status;
  if (
    status !== 'none' &&
    status !== 'unbound' &&
    status !== 'matched_current' &&
    status !== 'bound_other'
  ) {
    return undefined;
  }

  const result: CurrentChatBindingSummary = { status };
  if (typeof raw.currentConversationId === 'string') {
    const currentConversationId = raw.currentConversationId.trim();
    if (currentConversationId) result.currentConversationId = currentConversationId;
  }
  if (Array.isArray(raw.otherConversationIds)) {
    const otherConversationIds = raw.otherConversationIds
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter(Boolean);
    if (otherConversationIds.length > 0) {
      result.otherConversationIds = otherConversationIds;
    }
  }
  const otherCount = Number(raw.otherCount);
  if (Number.isFinite(otherCount) && otherCount >= 0) {
    result.otherCount = Math.trunc(otherCount);
  }
  return result;
}

function currentChatBindingsEqual(
  left: CurrentChatBindingSummary | undefined,
  right: CurrentChatBindingSummary | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.status !== right.status) return false;
  if ((left.currentConversationId ?? '') !== (right.currentConversationId ?? '')) {
    return false;
  }
  if ((left.otherCount ?? -1) !== (right.otherCount ?? -1)) return false;
  const leftIds = left.otherConversationIds ?? [];
  const rightIds = right.otherConversationIds ?? [];
  return (
    leftIds.length === rightIds.length &&
    leftIds.every((id, index) => id === rightIds[index])
  );
}


/** 安全取非负整数（缺失 / 非法值一律按 0 处理，绝不抛错）。 */
function nonNegativeTokenCount(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/**
 * 归一化 ACP 用量快照（字段缺失 / 类型漂移一律按 0 收口）。
 *
 * 无可识别字段时返回 `undefined`（调用方保持旧值），显式 `null` 则在
 * `applyBindingPayload` 内被严格写入以清空旧数字。
 */
export function normalizeAcpUsageStats(
  value: unknown,
): AcpUsageStats | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const keys = [
    'inputTokens',
    'outputTokens',
    'cachedReadTokens',
    'cachedWriteTokens',
    'thoughtTokens',
    'totalTokens',
  ] as const;
  if (!keys.some((key) => key in raw)) return undefined;
  return {
    inputTokens: nonNegativeTokenCount(raw.inputTokens),
    outputTokens: nonNegativeTokenCount(raw.outputTokens),
    cachedReadTokens: nonNegativeTokenCount(raw.cachedReadTokens),
    cachedWriteTokens: nonNegativeTokenCount(raw.cachedWriteTokens),
    thoughtTokens: nonNegativeTokenCount(raw.thoughtTokens),
    totalTokens: nonNegativeTokenCount(raw.totalTokens),
  };
}

/** 用量快照逐字段比较（两者皆为 `null` 时视为相等）。 */
function acpUsageEquals(
  left: AcpUsageStats | null | undefined,
  right: AcpUsageStats | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null);
  return (
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.cachedReadTokens === right.cachedReadTokens &&
    left.cachedWriteTokens === right.cachedWriteTokens &&
    left.thoughtTokens === right.thoughtTokens &&
    left.totalTokens === right.totalTokens
  );
}

function applyBindingPayload(
  current: UiBindingState,
  payload: Record<string, unknown>,
  options: { applyStatus: boolean; applySwitchingLeft?: boolean },
): UiBindingState {
  const next: UiBindingState = { ...current };

  if (typeof payload.topLevelEnabled === 'boolean') {
    next.topLevelEnabled = payload.topLevelEnabled;
  }

  // `switchingLeft` 仅作用于可自由跟随的独立窗口；内置面板永不因外部导航进入过渡窗。
  if (
    options.applySwitchingLeft !== false &&
    typeof payload.switchingLeft === 'boolean'
  ) {
    next.switchingLeft = payload.switchingLeft;
  }

  if (options.applyStatus) {
    const rawEnabled =
      typeof payload.enabled === 'boolean'
        ? payload.enabled
        : typeof payload.conversationEnabled === 'boolean'
          ? payload.conversationEnabled
          : undefined;
    if (rawEnabled !== undefined) next.enabled = rawEnabled;

    if (typeof payload.pausedByMismatch === 'boolean') {
      next.pausedByMismatch = payload.pausedByMismatch;
      if (!payload.pausedByMismatch) next.mismatchReason = '';
    }
    // Step 13D-Fix2：显式空串同样严格写入，绝不让上一会话的暂停原因残留。
    if (typeof payload.mismatchReason === 'string') {
      next.mismatchReason = payload.mismatchReason.trim();
    }

    // Step 13D-Fix2：会话切换 / 关闭时必须能清空旧绑定身份。
    // 服务端明确下发空串时如实写入空串，绝不用 truthy 回退保旧值。
    const boundCharacterName = payload.boundCharacterName;
    if (typeof boundCharacterName === 'string') {
      next.boundCharacterName = boundCharacterName.trim();
    }
    const boundChatId = payload.boundChatId;
    if (typeof boundChatId === 'string') {
      next.boundChatId = boundChatId.trim();
    }
    const boundConversationTitle = payload.boundConversationTitle;
    if (typeof boundConversationTitle === 'string') {
      next.boundConversationTitle = boundConversationTitle.trim();
    }
    if (typeof payload.remoteLan === 'boolean') {
      next.remoteLan = payload.remoteLan;
    }
    // 局域网远程视角明确「当前没有绑定会话」：必须连同标题一起清空，
    // 绝不让上一段绑定的对话名残留在未绑定的手机页面上。
    if (next.remoteLan === true && next.activeConversationId === '') {
      next.boundCharacterName = '';
      next.boundChatId = '';
      next.boundConversationTitle = '';
      next.enabled = false;
    }

    const layerCount = Number(payload.layerCount);
    if (Number.isFinite(layerCount) && layerCount >= 0) {
      next.layerCount = Math.trunc(layerCount);
    } else if (next.enabled === false) {
      // 与 `mergeLayerStatus` 的服务端全局关闭语义保持一致：
      // 未携带层指标时彻底清空旧会话层数，绝不让徽标残留。
      next.layerCount = 0;
      next.lastMode = undefined;
      next.forceFullNextTurn = false;
      next.waterlineThreshold = undefined;
    }

    const lastMode = normalizeLayerMode(payload.lastMode);
    if (lastMode) next.lastMode = lastMode;

    if (typeof payload.forceFullNextTurn === 'boolean') {
      next.forceFullNextTurn = payload.forceFullNextTurn;
    }

    const threshold = Number(payload.waterlineThreshold);
    if (Number.isFinite(threshold) && threshold > 0) {
      next.waterlineThreshold = Math.trunc(threshold);
    }
  }

  // 会话模型 / 建档能力位属于全局设置而非会话级状态：即使本次快照不属于
  // 当前跟随会话也照常吸收，保证多页签的下拉菜单选中值与按钮显隐始终一致。
  if (typeof payload.selectedModel === 'string') {
    next.selectedModel = payload.selectedModel.trim();
  }
  if (typeof payload.canCreateConversation === 'boolean') {
    next.canCreateConversation = payload.canCreateConversation;
  }

  // 引擎模式（Worker 4）：全局设置而非会话级状态，缺失时保持旧值，
  // 旧服务端绝不下发该字段 → 永远停在 `safe`，安全模式零回归。
  if (payload.engineMode === 'acp' || payload.engineMode === 'safe') {
    next.engineMode = payload.engineMode;
  }
  if (typeof payload.acpConnected === 'boolean') {
    next.acpConnected = payload.acpConnected;
  }
  if (typeof payload.acpSessionId === 'string') {
    next.acpSessionId = payload.acpSessionId.trim();
  } else if (payload.acpSessionId === null) {
    next.acpSessionId = '';
  }
  // 用量快照属于「本次调用」口径，显式 null 同样严格写入（清空旧数字）。
  if (payload.lastUsage === null) {
    next.lastUsage = null;
  } else {
    const usage = normalizeAcpUsageStats(payload.lastUsage);
    if (usage) next.lastUsage = usage;
  }
  // 控制中心开关：只在服务端明确下发布尔值时吸收，缺失时保持旧值
  // （旧服务端绝不下发该字段 → 永远停在默认关闭）。
  if (typeof payload.compatAssistantPrefill === 'boolean') {
    next.compatAssistantPrefill = payload.compatAssistantPrefill;
  }

  // Batch 2：会话保鲜策略 / 保鲜提醒 / 长对话保活 / 方案 C 缓存保鲜。
  // 四者全部只在服务端**显式下发**时吸收，缺失时保持旧值（旧服务端零回归）；
  // 显式 `null` 严格写入 `null`（提醒已消除 / 缓存无样本时必须即时清零）。
  if (payload.acpSessionPolicy !== undefined) {
    next.acpSessionPolicy = normalizeAcpSessionPolicy(payload.acpSessionPolicy);
  }
  if ('sessionRefreshHint' in payload) {
    next.sessionRefreshHint =
      payload.sessionRefreshHint === null
        ? null
        : (normalizeAcpSessionRefreshHint(payload.sessionRefreshHint) ?? null);
  }
  if (payload.acpKeepAlive !== undefined && payload.acpKeepAlive !== null) {
    next.acpKeepAlive = normalizeAcpKeepAliveConfig(payload.acpKeepAlive);
  }
  // ⚡ 立刻保活的预约态：只在服务端**显式下发布尔值**时吸收，缺失时保持旧值
  // （旧服务端零回归）；false ↔ true 的任何翻转都必须即时触发 UI 更新。
  if (typeof payload.keepAlivePendingOnce === 'boolean') {
    next.keepAlivePendingOnce = payload.keepAlivePendingOnce;
  }
  if ('cacheFreshness' in payload) {
    next.cacheFreshness =
      payload.cacheFreshness === null
        ? null
        : (normalizeAcpCacheFreshness(payload.cacheFreshness) ?? null);
  }

  // 观测值始终吸收：暂停态 tooltip 需要展示右侧当前聊天，与开关归属无关。
  if (typeof payload.currentStCharacterName === 'string') {
    next.currentStCharacterName = payload.currentStCharacterName.trim();
  }
  if (typeof payload.currentStChatId === 'string') {
    next.currentStChatId = payload.currentStChatId.trim();
  }

  // Step 13D：反向聊天归属同样是右侧观测值，开关隔离不影响它。
  if ('currentChatBinding' in payload) {
    const summary = normalizeCurrentChatBinding(payload.currentChatBinding);
    if (summary === null) {
      delete next.currentChatBinding;
    } else if (summary !== undefined) {
      next.currentChatBinding = summary;
    }
  }

  return next;
}

/** 会话保鲜提醒逐字段比较（两者皆为 `null` 时视为相等）。 */
function sessionRefreshHintsEqual(
  left: AcpSessionRefreshHint | null | undefined,
  right: AcpSessionRefreshHint | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null);
  return (
    left.reason === right.reason &&
    left.message === right.message &&
    left.triggeredAt === right.triggeredAt &&
    (left.metric ?? null) === (right.metric ?? null)
  );
}

/** 保活配置逐字段比较（缺失按默认关闭配置比较）。 */
function acpKeepAliveConfigsEqual(
  left: AcpKeepAliveConfig | null | undefined,
  right: AcpKeepAliveConfig | null | undefined,
): boolean {
  const a = normalizeAcpKeepAliveConfig(left);
  const b = normalizeAcpKeepAliveConfig(right);
  return (
    a.mode === b.mode &&
    a.intervalTurns === b.intervalTurns &&
    a.customText === b.customText
  );
}

/** 缓存保鲜估算逐字段比较（两者皆为 `null` 时视为相等）。 */
function cacheFreshnessEquals(
  left: AcpCacheFreshnessInfo | null | undefined,
  right: AcpCacheFreshnessInfo | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null);
  return (
    left.lastTurnAt === right.lastTurnAt &&
    left.estimatedTtlSec === right.estimatedTtlSec &&
    left.ttlSource === right.ttlSource &&
    left.sampleCount === right.sampleCount
  );
}

function bindingStatesEqual(left: UiBindingState, right: UiBindingState): boolean {
  return (
    left.enabled === right.enabled &&
    left.activeConversationId === right.activeConversationId &&
    left.switchingLeft === right.switchingLeft &&
    left.pausedByMismatch === right.pausedByMismatch &&
    left.mismatchReason === right.mismatchReason &&
    left.boundCharacterName === right.boundCharacterName &&
    left.boundChatId === right.boundChatId &&
    left.boundConversationTitle === right.boundConversationTitle &&
    left.remoteLan === right.remoteLan &&
    left.selectedModel === right.selectedModel &&
    left.canCreateConversation === right.canCreateConversation &&
    left.engineMode === right.engineMode &&
    left.acpConnected === right.acpConnected &&
    left.acpSessionId === right.acpSessionId &&
    left.compatAssistantPrefill === right.compatAssistantPrefill &&
    left.acpSessionPolicy === right.acpSessionPolicy &&
    sessionRefreshHintsEqual(left.sessionRefreshHint, right.sessionRefreshHint) &&
    acpKeepAliveConfigsEqual(left.acpKeepAlive, right.acpKeepAlive) &&
    // ⚡ 立刻保活的预约态（false ↔ true）必须参与去重比对，
    // 否则「已预约 / 已取消」的即时变化会被指纹合并整份吞掉。
    (left.keepAlivePendingOnce === true) === (right.keepAlivePendingOnce === true) &&
    cacheFreshnessEquals(left.cacheFreshness, right.cacheFreshness) &&
    acpUsageEquals(left.lastUsage, right.lastUsage) &&
    left.topLevelEnabled === right.topLevelEnabled &&
    left.currentStCharacterName === right.currentStCharacterName &&
    left.currentStChatId === right.currentStChatId &&
    (left.payloadConversationId ?? '') === (right.payloadConversationId ?? '') &&
    currentChatBindingsEqual(left.currentChatBinding, right.currentChatBinding) &&
    left.layerCount === right.layerCount &&
    left.lastMode === right.lastMode &&
    left.forceFullNextTurn === right.forceFullNextTurn &&
    left.waterlineThreshold === right.waterlineThreshold
  );
}

/** Bridge 客户端。 */
export class BridgeClient {
  private source: EventSource | null = null;
  private readonly handlers = new Map<string, Set<BridgeEventHandler>>();
  private readonly clientHandlers: BridgeClientHandlers;
  /** 最近一次 `connect()` 上报的页面标识，供 `/ui/sync` 等 POST 复用。 */
  private metaClientId = '';
  /** Step 14-Fix：当前页面主控状态（缺省无 leader → 本页按主控处理）。 */
  private leaderClientId = '';
  private leaderIsSelf = true;
  private leaderDeferred = false;
  /** Step 14-Fix2：主控页面可见性（undefined = 旧服务端未下发，按可见处理）。 */
  private leaderVisible: boolean | undefined = undefined;
  /** Step 14-Fix3：最近一次已应用的主控快照序号（0 = 尚未收到）。 */
  private lastAppliedLeaderEpoch = 0;
  /** Step 14-Fix8：全局主控修订号（0 = 旧服务端未下发）。 */
  private leaderRevision = 0;
  /** Step 14-Fix8：其它 clientId 最近一次上台的修订号（0 = 从未发生）。 */
  private leaderExternalRevision = 0;
  /** Step 14-Fix8：上述上台的 clientId（空串 = 从未发生）。 */
  private leaderExternalClientId = '';
  /** 当前已应用的主控序号；缺失 / 0 时状态快照不携带该字段。 */
  private leaderEpoch = 0;
  /** 当前窗口服务的目标会话；独立窗口下随 `activeConversationId` 实时更新。 */
  private conversationId = '';
  /** 当前面板是否为独立 Edge / PWA 窗口（Step 13B）。 */
  private readonly standaloneWindow: boolean;
  /** 最近一次服务端下发的完整绑定状态。 */
  private bindingState: UiBindingState = createEmptyUiBindingState();
  /** 最近一次 HELLO / STATUS_UPDATE 的服务端时间与本地接收时间（Step 13B-PaintTrace）。 */
  private lastServerEventTsMs = 0;
  private lastServerEventReceivedAt = 0;
  /** `sendHeartbeatNow` 的 30ms 微防抖定时器与待发送载荷。 */
  private heartbeatNowTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHeartbeat: HeartbeatPayload | null = null;

  constructor(
    clientHandlers: BridgeClientHandlers = {},
    options: BridgeClientOptions = {},
  ) {
    this.clientHandlers = clientHandlers;
    this.standaloneWindow =
      typeof options.standaloneWindow === 'boolean'
        ? options.standaloneWindow
        : detectStandaloneWindow(options.windowLike);
  }

  on(event: string, handler: BridgeEventHandler): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  private emit(event: string, payload: any, envelope: BridgeEventEnvelope): void {
    const set = this.handlers.get(event);
    if (set) {
      for (const handler of [...set]) {
        try {
          handler(payload, envelope);
        } catch (error) {
          console.error('[agy-tavern-bridge] event handler failed', error);
        }
      }
    }

    if (event === 'BACKGROUND_LLM_REJECTED') {
      this.notifyBackgroundLlmRejected(payload);
    }
  }

  /**
   * 触发强类型后台拦截回调。
   *
   * 载荷缺失或回调自身抛错时静默容错，绝不影响 SSE 主链路。
   */
  private notifyBackgroundLlmRejected(payload: unknown): void {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const callback = this.clientHandlers.onBackgroundLlmRejected;
    if (typeof callback !== 'function') return;
    try {
      callback(payload as BackgroundLlmRejectedPayload);
    } catch {
      // 前端提示异常绝不影响事件分发与后续回合。
    }
  }

  /**
   * 触发绑定状态回调（独立窗口实时跟随 / 内置面板隔离共用）。
   *
   * 回调自身抛错绝不影响 SSE 主链路与后续回合。
   */
  private notifyBindingStateChange(): void {
    const callback = this.clientHandlers.onBindingStateChange;
    if (typeof callback !== 'function') return;
    try {
      callback({ ...this.bindingState });
    } catch {
      // 渲染异常绝不影响事件分发。
    }
  }

  /**
   * 单独通知反向聊天归属变化（Step 13D）。
   *
   * 心跳响应只携带反向观测值，不应让 UI 重放整份开关 / 层数状态；
   * 回调自身抛错同样绝不影响 SSE 主链路。
   */
  private notifyCurrentChatBindingChange(): void {
    const callback = this.clientHandlers.onCurrentChatBindingChange;
    if (typeof callback !== 'function') return;
    try {
      callback(
        this.bindingState.currentChatBinding
          ? { ...this.bindingState.currentChatBinding }
          : undefined,
      );
    } catch {
      // 渲染异常绝不影响事件分发。
    }
  }

  /** 触发页面主控变化回调；回调异常绝不影响 SSE / 心跳主链路。 */
  private notifyLeaderStateChange(): void {
    const callback = this.clientHandlers.onLeaderStateChange;
    if (typeof callback !== 'function') return;
    try {
      callback(this.getLeaderState());
    } catch {
      // 渲染异常绝不影响事件分发。
    }
  }

  /**
   * 转发失效绑定清理提示（Step 14-Fix9）。
   *
   * 只做结构判空与回调隔离；是否适用于当前面板 / 是否已展示由 UI 侧
   * presenter 决定，确保同一条提示跨 STATUS_UPDATE 与心跳只出现一次。
   */
  private notifyStaleBindingNotice(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const callback = this.clientHandlers.onStaleBindingNotice;
    if (typeof callback !== 'function') return;
    try {
      callback(value as StaleBindingNotice);
    } catch {
      // 提示展示异常绝不影响 SSE / 心跳主链路。
    }
  }

  /**
   * 吸收任意响应 / SSE 载荷中的 leader 字段（Step 14-Fix）。
   *
   * 兼容三种服务端形态：
   * 1. 同时下发 `leaderClientId` 与 `isLeader`：显式 `isLeader` 优先；
   * 2. 只下发 `leaderClientId`：按 `!leaderClientId || === myClientId` 计算；
   * 3. 旧服务端完全没有 leader 字段：保持“本页是主控”，零行为变化。
   *
   * Step 14-Fix3：带有限正数 `leaderEpoch` 的快照严格单调应用，
   * 迟到的旧快照整份丢弃，绝不把已接管页面打回静默待机。
   */
  private applyLeaderFields(source: unknown): void {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return;
    const raw = source as Record<string, unknown>;
    let changed = false;

    const rawEpoch = Number(raw.leaderEpoch);
    const epoch =
      Number.isFinite(rawEpoch) && rawEpoch > 0 ? Math.trunc(rawEpoch) : 0;
    if (epoch > 0 && epoch < this.lastAppliedLeaderEpoch) {
      // 乱序 / 重放快照：直接丢弃，连可见性字段也不采纳。
      return;
    }
    if (epoch > this.lastAppliedLeaderEpoch) {
      this.lastAppliedLeaderEpoch = epoch;
    }
    if (epoch > 0 && epoch !== this.leaderEpoch) {
      this.leaderEpoch = epoch;
      changed = true;
    }

    const hasLeaderClientId = typeof raw.leaderClientId === 'string';
    if (hasLeaderClientId) {
      const nextLeader = String(raw.leaderClientId).trim();
      if (nextLeader !== this.leaderClientId) {
        this.leaderClientId = nextLeader;
        changed = true;
      }
    }

    let nextIsLeader = this.leaderIsSelf;
    if (typeof raw.isLeader === 'boolean') {
      nextIsLeader = raw.isLeader;
    } else if (hasLeaderClientId) {
      nextIsLeader =
        !this.leaderClientId || this.leaderClientId === this.metaClientId;
    }
    if (nextIsLeader !== this.leaderIsSelf) {
      this.leaderIsSelf = nextIsLeader;
      changed = true;
    }
    // 成为主控后，旧的延后标记自动失效。
    if (nextIsLeader && this.leaderDeferred) {
      this.leaderDeferred = false;
      changed = true;
    }

    const deferred =
      typeof raw.leaderDeferred === 'boolean'
        ? raw.leaderDeferred
        : raw.deferred === true;
    if (deferred !== this.leaderDeferred) {
      this.leaderDeferred = deferred;
      changed = true;
    }

    // Step 14-Fix2：主控可见性同步透出；缺失字段保留旧值（旧服务端兼容）。
    if (typeof raw.leaderVisible === 'boolean') {
      if (raw.leaderVisible !== this.leaderVisible) {
        this.leaderVisible = raw.leaderVisible;
        changed = true;
      }
    }

    // Step 14-Fix8：主控修订号只增不减。前端据此判断「本页失权后是否真有
    // 其它 clientId 上台」：没有其它 clientId 时切回前台必须静默恢复主控，
    // 绝不因为后台节流导致的租约过期而重载页面。
    const rawRevision = Number(raw.leaderRevision);
    if (Number.isFinite(rawRevision) && rawRevision > 0) {
      const revision = Math.trunc(rawRevision);
      if (revision > this.leaderRevision) {
        this.leaderRevision = revision;
        changed = true;
      }
    }
    const rawExternalRevision = Number(raw.leaderExternalRevision);
    if (Number.isFinite(rawExternalRevision) && rawExternalRevision > 0) {
      const externalRevision = Math.trunc(rawExternalRevision);
      if (externalRevision > this.leaderExternalRevision) {
        this.leaderExternalRevision = externalRevision;
        changed = true;
      }
    }
    if (typeof raw.leaderExternalClientId === 'string') {
      const externalClientId = raw.leaderExternalClientId.trim();
      if (externalClientId && externalClientId !== this.leaderExternalClientId) {
        this.leaderExternalClientId = externalClientId;
        changed = true;
      }
    }

    if (changed) this.notifyLeaderStateChange();
  }

  /**
   * 吸收心跳 / `/ui/config` 响应中的 `currentChatBinding`（Step 13D）。
   *
   * 字段缺失或非法时保留旧值，避免旧版服务端 / 局部响应把底栏误清空。
   */
  private applyCurrentChatBinding(value: unknown): void {
    const summary = normalizeCurrentChatBinding(value);
    if (summary === undefined) return;

    if (summary === null) {
      if (this.bindingState.currentChatBinding === undefined) return;
      const next = { ...this.bindingState };
      delete next.currentChatBinding;
      this.bindingState = next;
      this.notifyCurrentChatBindingChange();
      return;
    }

    if (currentChatBindingsEqual(this.bindingState.currentChatBinding, summary)) {
      return;
    }
    this.bindingState = { ...this.bindingState, currentChatBinding: summary };
    this.notifyCurrentChatBindingChange();
  }

  /**
   * 心跳响应是否属于当前面板 / 当前请求会话（Step 14-Fix9）。
   *
   * - 宿主面板：响应实际归属 ID 必须为空（全局）或等于本面板会话；
   * - 独立窗口：还必须与本次请求会话一致，避免迟到的旧响应把暂停态 /
   *   绑定身份闪回其它会话。
   *
   * leader 等页面级字段不受此限制，仍由 `applyLeaderFields` 无条件吸收。
   */
  private isResponseScopedToPanel(
    response: Record<string, unknown>,
    requestedConversationId?: string,
  ): boolean {
    const effective = effectivePayloadConversationId(response);
    if (!effective) return true;
    const own = this.conversationId.trim();

    if (!this.standaloneWindow) {
      return own.length === 0 || effective === own;
    }

    const requested = readConversationId(requestedConversationId);
    if (requested && effective !== requested) return false;
    if (own && effective !== own) return false;
    return true;
  }

  /**
   * Step 13D-Fix：心跳响应带回最新绑定身份时同步本地状态（前端双保险）。
   *
   * 服务端首次心跳绑定后即使 SSE 广播迟到 / 丢失，心跳响应里的
   * `boundCharacterName` / `boundChatId` 也必须立刻驱动顶栏重绘。
   * 只接受属于当前活跃会话的响应，避免其它会话身份串台。
   */
  private syncHeartbeatBindingIdentity(
    response: Record<string, unknown>,
    requestedConversationId?: string,
  ): void {
    // Step 14-Fix9：先按实际归属会话过滤，绝不让另一个 AGY 会话的
    // 心跳身份覆盖本面板（宿主 iframe 尤其关键）。
    if (!this.isResponseScopedToPanel(response, requestedConversationId)) {
      return;
    }
    const hasName = typeof response.boundCharacterName === 'string';
    const hasChatId = typeof response.boundChatId === 'string';
    const hasTitle = typeof response.boundConversationTitle === 'string';
    const hasRemoteLan = typeof response.remoteLan === 'boolean';
    // 远程视角的标题 / 远程标记同样只来自服务端心跳响应，必须随身份一起吸收。
    if (hasRemoteLan || hasTitle) {
      const remoteLan = hasRemoteLan ? response.remoteLan === true : undefined;
      const title = hasTitle
        ? String(response.boundConversationTitle).trim()
        : undefined;
      const nextRemoteLan = remoteLan ?? this.bindingState.remoteLan;
      const nextTitle = title ?? this.bindingState.boundConversationTitle;
      if (
        nextRemoteLan !== this.bindingState.remoteLan ||
        nextTitle !== this.bindingState.boundConversationTitle
      ) {
        this.bindingState = {
          ...this.bindingState,
          remoteLan: nextRemoteLan,
          boundConversationTitle: nextTitle,
        };
        this.notifyBindingStateChange();
      }
    }
    if (!hasName && !hasChatId) return;

    const hasResponseActive =
      typeof response.activeConversationId === 'string';
    const responseActiveId = hasResponseActive
      ? String(response.activeConversationId).trim()
      : '';
    // Step 13D-Fix2：带 `activeConversationId` 的响应必须严格归属于当前会话；
    // 空串表示服务端尚未观测到活跃会话，绝不能拿它改写当前面板身份。
    if (hasResponseActive) {
      if (
        !responseActiveId ||
        (responseActiveId !== this.bindingState.activeConversationId &&
          responseActiveId !== this.conversationId)
      ) {
        return;
      }
    } else if (
      (!hasName || String(response.boundCharacterName).trim() === '') &&
      (!hasChatId || String(response.boundChatId).trim() === '')
    ) {
      // 无 active 字段的旧服务端：只接受非空身份作为双保险，
      // 绝不把「缺上下文的空身份」误当成清空指令。
      return;
    }

    const nextName = hasName
      ? String(response.boundCharacterName).trim()
      : this.bindingState.boundCharacterName;
    const nextChatId = hasChatId
      ? String(response.boundChatId).trim()
      : this.bindingState.boundChatId;
    if (
      nextName === this.bindingState.boundCharacterName &&
      nextChatId === this.bindingState.boundChatId
    ) {
      return;
    }

    const effective = effectivePayloadConversationId(response);
    this.bindingState = {
      ...this.bindingState,
      boundCharacterName: nextName,
      boundChatId: nextChatId,
      // 远程视角明确定位到具体会话时顺带刷新一次官方对话标题。
      ...(hasTitle && typeof response.boundConversationTitle === 'string'
        ? { boundConversationTitle: String(response.boundConversationTitle).trim() }
        : {}),
      ...(effective ? { payloadConversationId: effective } : {}),
    };
    this.notifyBindingStateChange();
  }

  /** 当前窗口服务的会话 ID（独立窗口会实时跟随左侧活跃会话）。 */
  getConversationId(): string {
    return this.conversationId;
  }

  /** 当前面板是否为独立 Edge / PWA 窗口。 */
  isStandaloneWindow(): boolean {
    return this.standaloneWindow;
  }

  /** 最近一次服务端绑定状态快照（只读副本，附带当前窗口类型）。 */
  getBindingState(): UiBindingState {
    return {
      ...this.bindingState,
      standaloneWindow: this.standaloneWindow,
      leaderClientId: this.leaderClientId,
      isLeader: this.leaderIsSelf,
      leaderDeferred: this.leaderDeferred,
      ...(this.leaderEpoch > 0 ? { leaderEpoch: this.leaderEpoch } : {}),
      ...(typeof this.leaderVisible === 'boolean'
        ? { leaderVisible: this.leaderVisible }
        : {}),
    };
  }

  /** 当前页面主控状态快照（Step 14-Fix）。 */
  getLeaderState(): UiLeaderState {
    return {
      leaderClientId: this.leaderClientId,
      isLeader: this.leaderIsSelf,
      leaderDeferred: this.leaderDeferred,
      ...(this.leaderEpoch > 0 ? { leaderEpoch: this.leaderEpoch } : {}),
      ...(typeof this.leaderVisible === 'boolean'
        ? { leaderVisible: this.leaderVisible }
        : {}),
      // Step 14-Fix8：修订号是「是否真的被外部接管」的唯一判据。
      // 与 leaderEpoch / leaderVisible 一致：缺省不携带该字段，
      // 前端判定器按「只增不减」吸收，缺省等价于「从未发生」。
      ...(this.leaderRevision > 0
        ? { leaderRevision: this.leaderRevision }
        : {}),
      ...(this.leaderExternalRevision > 0
        ? { leaderExternalRevision: this.leaderExternalRevision }
        : {}),
      ...(this.leaderExternalClientId
        ? { leaderExternalClientId: this.leaderExternalClientId }
        : {}),
    };
  }

  /**
   * 最近一次 HELLO / STATUS_UPDATE 的毫秒时间（Step 13B-PaintTrace）。
   *
   * 服务端时间取自 SSE 信封 `ts`，本地接收时间在 `applyServerPayload` 之前
   * 记录，确保 `onBindingStateChange` 回调内就能读到本次事件的精确耗时。
   */
  getLastStatusTiming(): { serverTsMs: number; receivedAt: number } {
    return {
      serverTsMs: this.lastServerEventTsMs,
      receivedAt: this.lastServerEventReceivedAt,
    };
  }

  /** 同步服务端显式重绑（`!init` / `!on`）后的会话 ID。 */
  adoptConversationId(conversationId: string): void {
    this.conversationId = String(conversationId ?? '').trim();
  }

  /**
   * 清空右侧当前聊天的反向归属缓存（Step 13D）。
   *
   * 右侧切换聊天的瞬间调用：旧摘要立刻失效并通知 UI 隐藏；随后心跳即使返回
   * 与旧值相同的 `unbound`，也会重新通知一次，避免底栏卡在隐藏态。
   */
  resetCurrentChatBinding(): void {
    if (this.bindingState.currentChatBinding === undefined) return;
    const next = { ...this.bindingState };
    delete next.currentChatBinding;
    this.bindingState = next;
    this.notifyCurrentChatBindingChange();
  }

  /**
   * 吸收 HELLO / STATUS_UPDATE / `/ui/config` 载荷（Step 13B）。
   *
   * 会话跟随规则：
   * - 独立窗口：只要 `activeConversationId` 是字符串（含空串设置页）就更新
   *   当前目标会话，并在后续心跳 / toggle 中复用，**绝不重建 SSE 或刷新页面**；
   * - 内置 Aux Pane：继续按 `conversationId` / `boundConversationId` 精确隔离，
   *   其它会话的 `STATUS_UPDATE` 一律忽略，避免串台。
   *
   * @returns 是否吸收了本次载荷。
   */
  applyServerPayload(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return false;
    }
    const raw = payload as Record<string, unknown>;
    // Step 14-Fix：leader 是页面级字段，先于会话过滤吸收，保证静默待机
    // 不会因为旧 hash / 其它会话广播而错过主控变更。
    this.applyLeaderFields(raw);
    // Step 14-Fix9：失效绑定清理提示同样先于会话过滤转发；是否展示由
    // UI 侧按面板作用域二次判定（conversation_missing 属于全局清理）。
    this.notifyStaleBindingNotice(raw.staleBindingNotice);
    const rawActive = raw.activeConversationId;
    const hasActive = typeof rawActive === 'string';
    const active = hasActive ? String(rawActive).trim() : '';
    const payloadConversationId = effectivePayloadConversationId(raw);
    const boundConversationId = readConversationId(raw.boundConversationId);

    // 独立窗口只有在明确携带 activeConversationId 时才允许跨会话跟随；
    // 没有该字段的普通广播仍按本连接会话过滤。
    const followsActive = this.standaloneWindow && hasActive;
    if (!followsActive) {
      const own = this.conversationId.trim();
      const globalBroadcast = payloadConversationId.length === 0;
      if (own.length > 0) {
        // Step 14-Fix9：已绑定面板只接受全局广播或本会话快照。
        // `boundConversationId` 不再拥有绕过权：另一个会话的显式重绑
        // 绝不能把本面板的 URL hash / 暂停态改写成别的会话。
        if (!globalBroadcast && payloadConversationId !== own) {
          return false;
        }
        // 已绑定的内置面板绝不吸收他人的 `leaving` / 空白导航空广播。
        if (globalBroadcast && isNavigationOnlyGlobalPayload(raw)) {
          return false;
        }
      } else if (!globalBroadcast && !boundConversationId) {
        // 仅「尚未绑定」的面板允许凭 boundConversationId 完成首次绑定。
        return false;
      }
    }

    const previous = this.bindingState;
    const activeChanged =
      hasActive && active !== previous.activeConversationId;
    // Step 13D-Fix2：仅独立窗口下跨会话 / 置空 / leaving 过渡窗才清零会话级字段；
    // 内置面板拥有固定 `hostConversationId`，其它会话切换绝不能把本面板绑定清零。
    const resetSession =
      this.standaloneWindow &&
      (activeChanged ||
        (hasActive && active === '') ||
        raw.switchingLeft === true);
    const next: UiBindingState = resetSession
      ? {
          // 左侧切换会话只重置左侧绑定状态；右侧当前聊天没有变化，
          // 反向归属观测必须保留，避免底栏在 3 秒心跳前无故消失（Step 13D）。
          ...createEmptyUiBindingState(),
          ...(previous.currentChatBinding
            ? { currentChatBinding: previous.currentChatBinding }
            : {}),
          // 会话模型是全局设置而非会话级状态：切会话绝不清空已保存的选择。
          selectedModel: previous.selectedModel,
        }
      : { ...previous };

    if (hasActive) {
      next.activeConversationId = active;
      if (this.standaloneWindow) {
        // 空串同样覆盖：左侧处于设置页 / 空白页时按钮必须熄灭。
        this.conversationId = active;
      }
    }
    // 记录本次实际归属，宿主面板渲染前据此做最后一道串台过滤。
    next.payloadConversationId = payloadConversationId;

    // 状态字段只应用到「当前跟随会话」；其它会话的开关广播绝不串台。
    // Step 13D-Fix2：仅独立窗口在明确携带空 `activeConversationId` 时才清空会话字段；
    // 内置面板自己的心跳响应即使带着全局 `activeConversationId === ''`，
    // 也不得清空本会话自己的绑定与开关态。
    const emptyActive =
      this.standaloneWindow && hasActive && active.length === 0;
    const statusForFollowedConversation = this.standaloneWindow
      ? emptyActive
        ? payloadConversationId.length === 0
        : hasActive
          ? !payloadConversationId || payloadConversationId === active
          : !payloadConversationId || payloadConversationId === this.conversationId
      : true;
    const effectivePayload = emptyActive
      ? {
          ...raw,
          pausedByMismatch: false,
          mismatchReason: '',
          boundCharacterName: '',
          boundChatId: '',
          boundConversationTitle: '',
        }
      : raw;
    const applied = applyBindingPayload(next, effectivePayload, {
      applyStatus: statusForFollowedConversation,
      applySwitchingLeft: this.standaloneWindow,
    });

    if (!bindingStatesEqual(applied, previous)) {
      this.bindingState = applied;
      this.notifyBindingStateChange();
    }
    return true;
  }

  /** 建立同源 SSE 连接（幂等）；元数据用于服务端单主节点选举。 */
  connect(meta?: {
    clientId?: string;
    conversationId?: string;
    hostBound?: boolean;
  }): void {
    if (meta?.clientId) {
      this.metaClientId = String(meta.clientId);
      // 若 leader 字段早于 connect 到达，这里按新 clientId 重新计算一次。
      const nextIsSelf =
        !this.leaderClientId || this.leaderClientId === this.metaClientId;
      if (nextIsSelf !== this.leaderIsSelf) {
        this.leaderIsSelf = nextIsSelf;
        this.notifyLeaderStateChange();
      }
    }
    if (meta?.conversationId !== undefined) {
      this.conversationId = String(meta.conversationId ?? '').trim();
    }
    if (this.source) return;

    const params = new URLSearchParams();
    if (meta?.clientId) params.set('clientId', meta.clientId);
    if (meta?.conversationId) params.set('conversationId', meta.conversationId);
    if (meta?.hostBound === true) params.set('hostBound', '1');
    // Step 13C：建连第一毫秒就声明窗口类型（0=内置面板，1=独立窗口）。
    params.set('standalone', this.standaloneWindow ? '1' : '0');
    if (this.standaloneWindow) params.set('standaloneWindow', '1');
    const query = params.toString();
    // 构造本身也可能抛错（EventSource 未定义 / 受限 WebView 禁用长连接 /
    // URL 非法）。绝不能把未捕获异常抛给调用方——那会直接中断 boot 主链路，
    // 让状态栏与整个 ACP 前端一起白屏。这里统一降级为一次 `_error`。
    let source: EventSource | null = null;
    try {
      source = new EventSource(
        `${BRIDGE_API_BASE}/events${query ? `?${query}` : ''}`,
      );
    } catch (error) {
      console.warn('[agy-tavern-bridge] SSE 建连失败', error);
      this.emit('_error', null, {
        eventId: 0,
        type: 'STATUS_UPDATE',
        ts: new Date().toISOString(),
        payload: null,
      });
      return;
    }
    if (!source) return;
    this.source = source;

    source.onopen = () => {
      const envelope: BridgeEventEnvelope = {
        eventId: 0,
        type: 'STATUS_UPDATE',
        ts: new Date().toISOString(),
        payload: null,
      };
      this.emit('_open', null, envelope);
    };

    source.onerror = () => {
      const envelope: BridgeEventEnvelope = {
        eventId: 0,
        type: 'STATUS_UPDATE',
        ts: new Date().toISOString(),
        payload: null,
      };
      this.emit('_error', null, envelope);
    };

    for (const eventName of BRIDGE_EVENTS) {
      source.addEventListener(eventName, (event: MessageEvent) => {
        try {
          const envelope = JSON.parse(String(event.data)) as BridgeEventEnvelope;
          if (!envelope || typeof envelope !== 'object') return;
          // HELLO / STATUS_UPDATE 先更新跟随会话与绑定状态，再交给 UI 渲染；
          // 整个过程只改内存，绝不断线重连或刷新页面（零闪烁）。
          if (envelope.type === 'HELLO' || envelope.type === 'STATUS_UPDATE') {
            // Step 13B-PaintTrace：必须在 applyServerPayload 之前记录，
            // 保证 onBindingStateChange 回调内立即能读到本次事件的精确时间。
            const receivedAt = Date.now();
            const serverTsMs = Date.parse(String(envelope.ts ?? ''));
            this.lastServerEventTsMs = Number.isFinite(serverTsMs) ? serverTsMs : 0;
            this.lastServerEventReceivedAt = receivedAt;
            this.applyServerPayload(envelope.payload);
          }
          this.emit(envelope.type, envelope.payload, envelope);
        } catch (error) {
          console.warn('[agy-tavern-bridge] bad SSE payload', error);
        }
      });
    }
  }

  /**
   * 当前 SSE 长连接是否处于 OPEN（阶段 ②：前台唤醒立即心跳的前置校验）。
   *
   * 只读取 `EventSource.readyState`，绝不主动重连或发请求。
   */
  isSseOpen(): boolean {
    const source = this.source as unknown as {
      readyState?: number;
      OPEN?: number;
    } | null;
    if (!source) return false;
    const openState =
      typeof source.OPEN === 'number' ? source.OPEN : 1;
    return source.readyState === openState;
  }

  close(): void {
    if (this.heartbeatNowTimer !== null) {
      clearTimeout(this.heartbeatNowTimer);
      this.heartbeatNowTimer = null;
      this.pendingHeartbeat = null;
    }
    try {
      this.source?.close();
    } catch {
      // 忽略。
    }
    this.source = null;
  }

  async getConfig(conversationId?: string): Promise<BridgeUiConfig> {
    const wanted = String(conversationId ?? '').trim();
    const params = new URLSearchParams();
    if (wanted) params.set('conversationId', wanted);
    // Step 14-Fix8：带上本页 clientId，服务端据此下发「本页视角」的
    // leaderExternalRevision（是否真有其它 clientId 上台过）。
    if (this.metaClientId) params.set('clientId', this.metaClientId);
    const query = params.toString() ? `?${params.toString()}` : '';
    const config = await requestJson<BridgeUiConfig>(`/ui/config${query}`);
    // Step 14-Fix：首屏 / 恢复可见时同步页面主控状态。
    this.applyLeaderFields(config);
    // ACP 模式：无论独立窗口还是 Aux Pane，首屏 `/ui/config` 均立即把引擎模式
    // 吸收进内部快照，避免紧随其后的局部状态推送把前端重置回 `safe`。
    if (config.engineMode === 'acp' || config.engineMode === 'safe') {
      const next = { ...this.bindingState, engineMode: config.engineMode };
      if (typeof config.acpConnected === 'boolean') next.acpConnected = config.acpConnected;
      if (typeof config.acpSessionId === 'string') next.acpSessionId = config.acpSessionId.trim();
      else if (config.acpSessionId === null) next.acpSessionId = '';
      if (config.lastUsage && typeof config.lastUsage === 'object') {
        next.lastUsage = config.lastUsage;
      } else if (config.lastUsage === null) {
        next.lastUsage = null;
      }
      this.bindingState = next;
    }
    // Step 13D：`/ui/config` 始终携带当前右侧聊天的反向归属；
    // 即使本次只用于读取 Bridge URL，也立即刷新底栏（0 延迟）。
    this.applyCurrentChatBinding(config.currentChatBinding);
    // `/ui/config` 也携带 activeConversationId：独立窗口按明确会话查询时同步跟随。
    // 无参查询（ensureBridgeReady / prepare 联检）只用于读取 Bridge URL，绝不
    // 覆盖当前绑定状态，避免把「最近绑定会话」的开关误套到当前面板上。
    if (this.standaloneWindow && wanted) {
      const hasActive =
        typeof config.activeConversationId === 'string';
      const active = hasActive
        ? String(config.activeConversationId).trim()
        : '';
      if (!hasActive) {
        // Step 13D-Fix2：响应压根没携带 `activeConversationId` 时绝不把它
        // 误覆写成空串（否则会把刚同步的会话身份 / 绑定提示整体抹掉）。
        this.applyServerPayload(config);
      } else if (active && active !== wanted) {
        // 查询的是旧 hash 会话、左侧已切到新会话：只跟随目标，不套用旧开关；
        // 调用方随后会用 active 重新查询一次完整配置。
        this.applyServerPayload({ activeConversationId: active });
      } else {
        this.applyServerPayload(config);
      }
    }
    return config;
  }

  /**
   * 拉取最新 `/ui/config`（Step 13C）。
   *
   * 与 {@link getConfig} 同义；独立窗口在 `leaving` 空窗期点「开启桥接」时
   * 用它复核左侧是否已上报新的 `activeConversationId`。
   */
  async fetchConfig(conversationId?: string): Promise<BridgeUiConfig> {
    return this.getConfig(conversationId);
  }

  async heartbeat(
    payload: HeartbeatPayload,
  ): Promise<UiHeartbeatResponse> {
    const response = await requestJson<UiHeartbeatResponse>('/ui/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        // 独立 Edge 窗口与内置 Aux Pane 的唯一身份区分（Step 13B）。
        standaloneWindow: this.standaloneWindow,
      }),
    });
    // Step 14-Fix：心跳响应携带 leaderClientId / isLeader / leaderDeferred。
    this.applyLeaderFields(response);
    // Step 14-Fix9：清理提示先转发（去重由 UI 侧 presenter 统一负责）。
    this.notifyStaleBindingNotice(response.staleBindingNotice);
    // Step 14-Fix9：会话级字段只接受与本次请求 / 当前面板一致的响应；
    // leader 等页面级字段已在上面无条件吸收。
    const requestedConversationId =
      readConversationId(payload.conversationId) || this.conversationId;
    if (this.isResponseScopedToPanel(response, requestedConversationId)) {
      // Step 13D：心跳响应携带右侧当前聊天的反向归属。即使左侧会话未开启、
      // 右侧在酒馆里切换聊天，底栏也能在 3 秒内（事件触发时 30ms 内）刷新。
      // Step 13D-Fix：同时吸收首次绑定后的 boundCharacterName / boundChatId，
      // 以心跳响应兜底 SSE 广播，避免顶栏卡在「待选择聊天」。
      this.syncHeartbeatBindingIdentity(response, requestedConversationId);
      this.applyCurrentChatBinding(response.currentChatBinding);
    }
    return response;
  }

  /**
   * 主动申请页面主控（Step 14-Fix）。
   *
   * `POST /ui/claim-leader` 是 Worker A 的新增接口；旧服务端返回 404 时由
   * 调用方决定静默忽略，本方法保持与其它 POST 一致的抛错语义。
   *
   * Step 14-Fix3：默认 5s AbortController 超时，避免请求挂起导致
   * `reloadingForTakeover` 永久冻结写盘；重载前可用更短超时声明
   * `reloading` / `reloadHoldMs`。
   */
  async claimLeader(
    payload: ClaimLeaderRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<ClaimLeaderResponse> {
    const clientId = String(payload.clientId ?? '').trim();
    if (clientId) this.metaClientId = clientId;
    const rawReloadHold = Number(payload.reloadHoldMs);
    const body: ClaimLeaderRequest = {
      clientId,
      ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
      ...(typeof payload.visible === 'boolean' ? { visible: payload.visible } : {}),
      ...(typeof payload.onlyIfLeaderHidden === 'boolean'
        ? { onlyIfLeaderHidden: payload.onlyIfLeaderHidden }
        : {}),
      ...(typeof payload.reloading === 'boolean'
        ? { reloading: payload.reloading }
        : {}),
      ...(Number.isFinite(rawReloadHold) && rawReloadHold >= 0
        ? { reloadHoldMs: Math.trunc(rawReloadHold) }
        : {}),
    };
    const rawTimeout = Number(options.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : 5_000;
    const response = await requestJson<ClaimLeaderResponse>(
      '/ui/claim-leader',
      {
        method: 'POST',
        body: JSON.stringify(body),
        // 重载声明需要在页面导航后仍尽可能送达；失败也绝不阻塞 reload。
        ...(body.reloading === true ? { keepalive: true } : {}),
      },
      { timeoutMs },
    );
    // `deferred` 也归一化为 leaderDeferred：生成中被服务端延后时保持静默待机。
    this.applyLeaderFields(response);
    return response;
  }

  /**
   * 即时心跳（Step 13B）：`CHAT_CHANGED` / `APP_READY` 等事件调用。
   *
   * 30ms 微防抖保证同一 tick 只发一次；载荷由调用方在事件触发时按最新 ST
   * 上下文构造。网络异常静默吞掉，绝不阻塞原生聊天切换。
   */
  sendHeartbeatNow(payload: HeartbeatPayload, delayMs = 30): void {
    this.pendingHeartbeat = payload;
    if (this.heartbeatNowTimer !== null) return;
    const rawDelay = Number(delayMs);
    const delay = Number.isFinite(rawDelay) ? Math.max(0, Math.trunc(rawDelay)) : 30;
    this.heartbeatNowTimer = setTimeout(() => {
      this.heartbeatNowTimer = null;
      const next = this.pendingHeartbeat;
      this.pendingHeartbeat = null;
      if (!next) return;
      void this.heartbeat(next).catch(() => {
        // 即时心跳失败交给 3 秒定时心跳与 SSE 重连兜底。
      });
    }, delay);
  }

  /**
   * 手动切换开关（Step 13B）。
   *
   * - 独立窗口目标会话 = 当前跟随的 `activeConversationId`；
   *   左侧处于设置页 / 空白页时本地阻止无效开启，绝不发请求；
   * - 向 `/ui/toggle` 附带右侧最新角色 / 聊天 / 头像（欢迎页传空串），
   *   开启时固定 `forceRebind: true`，让服务端明确这是用户主动重绑。
   */
  async setEnabled(
    enabled: boolean,
    options: {
      conversationId?: string;
      clientId?: string;
      characterName?: string;
      chatId?: string;
      avatar?: string;
    } = {},
  ): Promise<UiToggleResponse> {
    const targetConversationId = String(
      options.conversationId ?? this.conversationId,
    ).trim();

    if (enabled && this.standaloneWindow && !targetConversationId) {
      return {
        ok: false,
        enabled: false,
        requiresActiveConversation: true,
        message: '请先在 AGY 选中具体对话，再开启桥接',
      };
    }

    const body: Record<string, unknown> = {
      enabled,
      // 欢迎页明确传空串，服务端据此清空旧绑定而不是误用上一位角色。
      characterName: String(options.characterName ?? ''),
      chatId: String(options.chatId ?? ''),
      avatar: String(options.avatar ?? ''),
      ...(targetConversationId ? { conversationId: targetConversationId } : {}),
      ...(options.clientId ? { clientId: options.clientId } : {}),
      ...(enabled ? { forceRebind: true } : {}),
    };
    return requestJson<UiToggleResponse>('/ui/toggle', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * 兼容旧调用形态的三参数切换入口。
   *
   * 新代码应使用 {@link setEnabled} 以携带角色 / 聊天身份与显式重绑语义。
   */
  toggle(
    enabled: boolean,
    conversationId?: string,
    clientId?: string,
  ): Promise<UiToggleResponse> {
    return this.setEnabled(enabled, { conversationId, clientId });
  }

  /**
   * 手动一键重同步（Step 12B）：标记下轮全量装配，不占用左侧 Antigravity 楼层。
   *
   * 网络失败 / 非 2xx / 畸形响应一律安全降级为 `{ ok: false }`，
   * 绝不向按钮点击链路抛出未捕获异常。
   */
  async requestSync(conversationId: string): Promise<UiSyncResponse> {
    const cid = String(conversationId ?? '').trim();
    const body: UiSyncRequest = {
      ...(cid ? { conversationId: cid } : {}),
      ...(this.metaClientId ? { clientId: this.metaClientId } : {}),
    };
    try {
      const response = await requestJson<unknown>(
        '/ui/sync',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
        { acceptErrorBody: true },
      );
      return normalizeUiSyncResponse(response);
    } catch (error) {
      return { ok: false, message: formatBridgeRequestError(error) };
    }
  }

  /**
   * Step 2.2 + Step 3：一键开新档（优先预建预绑，不可用时自动降级预约 pendingBind）。
   *
   * `freshSession: true` 表示「换新会话」：为同一酒馆聊天创建一个全新干净的
   * AGY 会话并自动切换绑定（0 模型消耗），旧的已绑定会话原样保留。
   * `sourceConversationId` 仅在换新会话时透传，供服务端定位被替换的旧会话。
   * 两者均未传入时请求体与旧版逐字节一致。
   */
  async armNextSession(params: {
    chatId: string;
    charName: string;
    preferCreate?: boolean;
    freshSession?: boolean;
    sourceConversationId?: string;
    /**
     * 新建 / 换新会话时使用的会话模型 ID（可选）。
     *
     * 仅透传当前有效（未失效）的模型；空串 / 缺失时请求体与旧版逐字节一致。
     */
    model?: string;
  }): Promise<{
    ok: boolean;
    mode?: 'created' | 'pending_bind';
    conversationId?: string;
    title?: string;
    pendingBind: PendingBindSnapshot | null;
    message?: string;
  }> {
    try {
      const response = await requestJson<{
        ok?: boolean;
        mode?: 'created' | 'pending_bind';
        conversationId?: string;
        title?: string;
        pendingBind?: PendingBindSnapshot | null;
        message?: string;
      }>(
        '/arm-next-session',
        {
          method: 'POST',
          body: JSON.stringify({
            chatId: String(params.chatId ?? '').trim(),
            charName: String(params.charName ?? '').trim(),
            ...(params.preferCreate === false ? { preferCreate: false } : {}),
            // 换新会话：未传时请求体与旧版逐字节一致（既有契约零影响）。
            ...(params.freshSession === true ? { freshSession: true } : {}),
            ...(String(params.sourceConversationId ?? '').trim()
              ? { sourceConversationId: String(params.sourceConversationId ?? '').trim() }
              : {}),
            // 会话模型：空串 = 跟随默认模型，同样不附带该字段（旧契约零影响）。
            ...(String(params.model ?? '').trim()
              ? { model: String(params.model ?? '').trim() }
              : {}),
          }),
        },
        { acceptErrorBody: true },
      );
      return {
        ok: response?.ok === true,
        ...(response?.mode ? { mode: response.mode } : {}),
        ...(typeof response?.conversationId === 'string'
          ? { conversationId: response.conversationId }
          : {}),
        ...(typeof response?.title === 'string' ? { title: response.title } : {}),
        pendingBind: response?.pendingBind ?? null,
        ...(typeof response?.message === 'string' ? { message: response.message } : {}),
      };
    } catch (error) {
      return { ok: false, pendingBind: null, message: formatBridgeRequestError(error) };
    }
  }

  /** Step 3：拉取官方会话列表（供选择绑定空白会话）。 */
  async listLsConversations(): Promise<{
    ok: boolean;
    available: boolean;
    conversations: Array<{
      conversationId: string;
      title: string;
      isBlank: boolean;
      numSteps: number;
    }>;
  }> {
    try {
      const response = await requestJson<{
        ok?: boolean;
        available?: boolean;
        conversations?: Array<{
          conversationId: string;
          title: string;
          isBlank: boolean;
          numSteps: number;
        }>;
      }>('/ui/ls-conversations', { method: 'GET' });
      return {
        ok: response?.ok === true,
        available: response?.available === true,
        conversations: Array.isArray(response?.conversations) ? response.conversations : [],
      };
    } catch {
      return { ok: false, available: false, conversations: [] };
    }
  }

  /** Step 3：绑定面板选中的已有/空白 AGY 会话到当前酒馆聊天。 */
  async bindExistingConversation(params: {
    conversationId: string;
    chatId: string;
    charName: string;
  }): Promise<{ ok: boolean; conversationId?: string; message?: string }> {
    try {
      const response = await requestJson<{
        ok?: boolean;
        conversationId?: string;
        message?: string;
      }>(
        '/ui/bind-conversation',
        {
          method: 'POST',
          body: JSON.stringify(params),
        },
        { acceptErrorBody: true },
      );
      return {
        ok: response?.ok === true,
        ...(typeof response?.conversationId === 'string'
          ? { conversationId: response.conversationId }
          : {}),
        ...(typeof response?.message === 'string' ? { message: response.message } : {}),
      };
    } catch (error) {
      return { ok: false, message: formatBridgeRequestError(error) };
    }
  }

  /**
   * 拉取可用会话模型列表（`GET /ui/models`）。
   *
   * 红线：任何网络 / 解析异常都在此静默收口为 `available: false`，
   * 绝不让下拉菜单的加载失败打断状态栏主链路。
   *
   * @param options.refresh 为 true 时请求后端强制刷新一次模型缓存。
   */
  async listModels(options: { refresh?: boolean } = {}): Promise<AgyModelsResponse> {
    const query = options.refresh === true ? '?refresh=1' : '';
    try {
      const response = await requestJson<AgyModelsResponse>(
        `/ui/models${query}`,
        { method: 'GET' },
      );
      return normalizeModelsResponse(response);
    } catch {
      return {
        ok: false,
        available: false,
        models: [],
        selectedModel: '',
        staleSelectedModel: false,
      };
    }
  }

  /**
   * 保存全局「新建会话默认模型」（`POST /ui/model`）。
   *
   * 请求体固定为 `{ model }`；空串表示恢复产品默认模型。
   */
  async saveModel(model: string): Promise<SaveModelResponse> {
    const body: SaveModelRequest = { model: String(model ?? '').trim() };
    try {
      const response = await requestJson<{
        ok?: boolean;
        selectedModel?: string;
        staleSelectedModel?: boolean;
        error?: string;
      }>(
        '/ui/model',
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true },
      );
      const selectedModel =
        typeof response?.selectedModel === 'string'
          ? response.selectedModel.trim()
          : body.model;
      return {
        ok: response?.ok === true,
        selectedModel,
        ...(typeof response?.staleSelectedModel === 'boolean'
          ? { staleSelectedModel: response.staleSelectedModel }
          : {}),
        ...(typeof response?.error === 'string' && response.error.trim()
          ? { error: response.error.trim() }
          : {}),
      };
    } catch (error) {
      return { ok: false, selectedModel: body.model, error: formatBridgeRequestError(error) };
    }
  }

  /** Step 2.2：取消预约开档。 */
  async disarmNextSession(): Promise<{ ok: boolean; pendingBind: null }> {
    try {
      const response = await requestJson<{ ok?: boolean }>('/arm-next-session', {
        method: 'DELETE',
      });
      return { ok: response?.ok === true, pendingBind: null };
    } catch {
      return { ok: false, pendingBind: null };
    }
  }

  /**
   * ACP 模式一键换新会话（Worker 4：`POST /ui/fresh-session`）。
   *
   * 为当前酒馆聊天重置 / 重建一个全新干净的 ACP 有状态会话（0 模型消耗），
   * 全三端可用且**完全不需要** `AuxPaneBridge`：桌面 Aux Pane、本机独立
   * 大屏浏览器、NAS / 手机远程浏览器走同一条链路。
   *
   * 红线：旧服务端 404 / 网络抖动一律静默收口为 `ok: false`，绝不抛错。
   */
  async freshAcpSession(
    payload: { chatKey?: string; charName?: string; model?: string } = {},
  ): Promise<AcpFreshSessionResponse> {
    const body: AcpFreshSessionRequest = {};
    const chatKey = String(payload?.chatKey ?? '').trim();
    if (chatKey) body.chatKey = chatKey;
    const charName = String(payload?.charName ?? '').trim();
    if (charName) body.charName = charName;
    const model = String(payload?.model ?? '').trim();
    if (model) body.model = model;
    try {
      const response = await requestJson<{
        ok?: boolean;
        sessionId?: string | null;
        conversationId?: string;
        message?: string;
        error?: string;
      }>(
        '/ui/fresh-session',
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs: 15_000 },
      );
      const message = String(response?.message ?? response?.error ?? '').trim();
      return {
        ok: response?.ok === true,
        ...(typeof response?.sessionId === 'string' && response.sessionId.trim()
          ? { sessionId: response.sessionId.trim() }
          : {}),
        ...(typeof response?.conversationId === 'string' &&
        response.conversationId.trim()
          ? { conversationId: response.conversationId.trim() }
          : {}),
        ...(message ? { message } : {}),
      };
    } catch (error) {
      return { ok: false, message: formatBridgeRequestError(error) };
    }
  }

  /**
   * 人类意图预登记（Worker 4：`POST /ui/human-intent`）。
   *
   * 配合 Worker 3 严守合规红线：人类真实发起生成前先把意图登记到服务端，
   * 服务端据此放行本轮真实调用，并以 0ms 拒绝后台静默扩展
   * （自动总结 / 自动翻译 / 后台提取等），保护账号合规。
   *
   * 红线：
   * - 只发送聊天键 + 意图分类，**零正文、零凭据、零模型输出**；
   * - 纯旁路能力：网络 / 解析 / 旧服务端 404 一律静默收口为 `ok: false`，
   *   绝不影响酒馆原生发送链路（真流式输出绝不因登记失败而中断）。
   */
  async postHumanIntent(
    payload: HumanIntentRequest,
  ): Promise<HumanIntentResponse> {
    const chatKey = String(payload?.chatKey ?? '').trim();
    const type = payload?.type;
    const allowed: HumanIntentRequest['type'][] = [
      'normal',
      'regenerate',
      'swipe',
      'continue',
      'impersonate',
      'quiet',
    ];
    if (!type || !allowed.includes(type)) {
      return { ok: false, error: 'invalid_type' };
    }
    const body: HumanIntentRequest = { chatKey, type };
    if (payload.swiped === true) body.swiped = true;
    if (payload.isContinue === true) body.isContinue = true;
    if (payload.quiet === true) body.quiet = true;
    if (
      payload.quiet !== true &&
      type !== 'quiet' &&
      payload.presetSnapshot &&
      typeof payload.presetSnapshot === 'object'
    ) {
      body.presetSnapshot = payload.presetSnapshot;
    }
    try {
      const response = await requestJson<{
        ok?: boolean;
        type?: string;
        error?: string;
        ticketToken?: string;
      }>(
        '/ui/human-intent',
        { method: 'POST', body: JSON.stringify(body) },
        // 旧服务端返回 404 / 业务 4xx 时同样读取响应体，绝不误判为网络故障。
        { acceptErrorBody: true, timeoutMs: 4_000 },
      );
      // 一次性密签：只在签发响应当场透传，绝不打 console、绝不缓存复用。
      const ticketToken =
        typeof response?.ticketToken === 'string' ? response.ticketToken.trim() : '';
      return {
        ok: response?.ok === true,
        ...(typeof response?.type === 'string' ? { type: response.type } : {}),
        ...(typeof response?.error === 'string' && response.error.trim()
          ? { error: response.error.trim() }
          : {}),
        ...(ticketToken ? { ticketToken } : {}),
      };
    } catch {
      return { ok: false, error: 'request_failed' };
    }
  }

  /**
   * 读取当前引擎模式（`GET /ui/engine-mode`）。
   *
   * 首跳分叉的唯一真相源：**任何失败都必须静默回落 `safe`**，绝不让
   * 网络抖动 / 旧服务端 404 把页面误推进 ACP 分支。
   */
  /**
   * 同步当前活跃酒馆聊天（POST /ui/active-chat，ACP 模式专用）。
   *
   * 让服务端 /ui/status 返回对应会话状态；纯旁路能力，任何失败静默收口，
   * 绝不影响原生直聊链路。
   */
  async postActiveChat(payload: {
    chatKey: string;
    chatId?: string;
    characterName?: string;
  }): Promise<{ ok: boolean; engineMode: BridgeEngineMode; chatKey: string }> {
    const body: Record<string, string> = {};
    const chatKey = String(payload?.chatKey ?? '').trim();
    if (chatKey) body.chatKey = chatKey;
    const chatId = String(payload?.chatId ?? '').trim();
    if (chatId) body.chatId = chatId;
    const characterName = String(payload?.characterName ?? '').trim();
    if (characterName) body.characterName = characterName;
    if (!chatKey && !characterName) {
      return { ok: false, engineMode: 'acp', chatKey: '' };
    }
    try {
      const response = await requestJson<{
        ok?: boolean;
        engineMode?: string;
        chatKey?: string;
      }>(
        '/ui/active-chat',
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs: 4_000 },
      );
      return {
        ok: response?.ok === true,
        engineMode: normalizeEngineMode(response?.engineMode ?? 'acp'),
        chatKey: String(response?.chatKey ?? chatKey),
      };
    } catch {
      return { ok: false, engineMode: 'acp', chatKey };
    }
  }

  async getEngineMode(): Promise<EngineModeInfo> {
    try {
      const response = await requestJson<EngineModeResponse>(
        '/ui/engine-mode',
        { method: 'GET' },
        // 旧服务端 404 同样读取响应体：交由归一化统一回落 safe。
        { acceptErrorBody: true, timeoutMs: 4_000 },
      );
      return normalizeEngineModeResponse(response);
    } catch {
      return {
        engineMode: 'safe',
        lockedByEnv: false,
        acpAvailable: false,
        canRestartService: false,
      };
    }
  }

  /**
   * 热切换引擎模式（`POST /ui/engine-mode`，请求体固定 `{ mode }`）。
   *
   * 成功调用方必须 `window.location.reload()` 干净进入目标分支；
   * 失败一律静默收口为 `ok: false` + 可读文案，绝不抛错打断状态栏。
   */
  async setEngineMode(mode: BridgeEngineMode): Promise<SetEngineModeResponse> {
    const target: BridgeEngineMode = normalizeEngineMode(mode);
    const body: SetEngineModeRequest = { mode: target };
    try {
      const response = await requestJson<{
        ok?: boolean;
        engineMode?: string;
        previousMode?: string;
        changed?: boolean;
        error?: string | { message?: string };
      }>(
        '/ui/engine-mode',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      const rawError = response?.error;
      const message =
        typeof rawError === 'string'
          ? rawError.trim()
          : String((rawError as { message?: unknown })?.message ?? '').trim();
      return {
        ok: response?.ok === true,
        engineMode: normalizeEngineMode(response?.engineMode ?? target),
        ...(response?.previousMode === 'acp' || response?.previousMode === 'safe'
          ? { previousMode: response.previousMode }
          : {}),
        ...(typeof response?.changed === 'boolean' ? { changed: response.changed } : {}),
        ...(message ? { error: message } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        engineMode: target,
        error: formatBridgeRequestError(error),
      };
    }
  }

  /**
   * 读取 ACP 用量看板（`GET /ui/acp/usage?period=...`）。
   *
   * 红线：**纯按需单次请求** —— 只在打开弹窗、切换 Tab、切换周期或人类手动
   * 点击「刷新」时调用，绝不做任何 setInterval 后台轮询。
   */
  async getAcpUsageDashboard(
    period: AcpUsagePeriod = 'today',
  ): Promise<AcpUsageDashboardResponse> {
    const wanted: AcpUsagePeriod =
      period === '7d' || period === '30d' || period === 'all' ? period : 'today';
    try {
      const response = await requestJson<unknown>(
        `/ui/acp/usage?period=${wanted}`,
        { method: 'GET' },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      return normalizeAcpUsageDashboardResponse(response, wanted);
    } catch {
      return normalizeAcpUsageDashboardResponse(null, wanted);
    }
  }

  /**
   * 读取某会话的 ACP 提示词记录（`GET /ui/acp/prompts`）。
   *
   * 红线：**纯按需单次请求** —— 只在人类打开提示词查看器或手动点击「刷新」
   * 时调用，绝不做任何后台轮询；失败一律静默收口为空记录，绝不抛错打断阅读。
   */
  async getAcpPrompts(
    options: { sessionId?: string; chatKey?: string } = {},
  ): Promise<AcpPromptsResponse> {
    const params: string[] = [];
    const sessionId = String(options?.sessionId ?? '').trim();
    if (sessionId) params.push('sessionId=' + encodeURIComponent(sessionId));
    const chatKey = String(options?.chatKey ?? '').trim();
    if (chatKey) params.push('chatKey=' + encodeURIComponent(chatKey));
    const query = params.length > 0 ? '?' + params.join('&') : '';
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/prompts' + query,
        { method: 'GET' },
        // 旧服务端 404 同样读取响应体：交由归一化统一回落空记录。
        { acceptErrorBody: true, timeoutMs: 12_000 },
      );
      return normalizeAcpPromptsResponse(response, sessionId || null);
    } catch {
      return normalizeAcpPromptsResponse(null, sessionId || null);
    }
  }

  /**
   * 保存 ACP 偏好（`POST /ui/acp/preferences`，**Patch 语义**）。
   *
   * 100% 向后兼容旧签名：
   * - `setAcpPreferences({ compatAssistantPrefill })`（旧的唯一字段写法）；
   * - `setAcpPreferences(true)`（更早的纯布尔写法）；
   * 同时支持传入任意子集 `{ compatAssistantPrefill?, acpSessionPolicy?,
   * acpKeepAlive? }` —— 只有调用方**显式传入**的键才会出现在请求体里，
   * 绝不因为本方法而顺手覆盖另外两项。
   *
   * 失败一律静默收口为可读文案，由调用方回滚本地状态并给出轻提示。
   */
  async setAcpPreferences(
    payload:
      | boolean
      | {
          compatAssistantPrefill?: boolean;
          acpSessionPolicy?: AcpSessionPolicy;
          acpKeepAlive?: AcpKeepAliveConfig;
        },
  ): Promise<AcpPreferencesResponse> {
    const patch: AcpPreferencesPatch = {};
    if (typeof payload === 'boolean') {
      patch.compatAssistantPrefill = payload;
    } else if (payload && typeof payload === 'object') {
      if (typeof payload.compatAssistantPrefill === 'boolean') {
        patch.compatAssistantPrefill = payload.compatAssistantPrefill;
      }
      if (payload.acpSessionPolicy !== undefined) {
        patch.acpSessionPolicy = normalizeAcpSessionPolicy(payload.acpSessionPolicy);
      }
      if (payload.acpKeepAlive !== undefined) {
        patch.acpKeepAlive = normalizeAcpKeepAliveConfig(payload.acpKeepAlive);
      }
    }
    const expected = normalizePreferencesBaseline({
      compatAssistantPrefill: patch.compatAssistantPrefill,
      acpSessionPolicy: patch.acpSessionPolicy,
      acpKeepAlive: patch.acpKeepAlive,
    });
    const next: AcpPreferencesResponse = {
      ok: false,
      ...expected,
      engineMode: 'acp',
    };
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/preferences',
        {
          method: 'POST',
          body: JSON.stringify({ ...patch }),
        },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      const normalized = normalizeAcpPreferencesResponse(response, expected);
      // Patch 语义：请求里没有的键，响应也缺省时必须保持「无变化」，
      // 而不是被回落成默认值（否则控制台开关会被无端重置）。
      return {
        ...normalized,
        acpSessionPolicy:
          patch.acpSessionPolicy !== undefined
            ? normalized.acpSessionPolicy
            : normalizeAcpSessionPolicy(normalized.acpSessionPolicy),
        acpKeepAlive:
          patch.acpKeepAlive !== undefined
            ? normalized.acpKeepAlive
            : normalizeAcpKeepAliveConfig(normalized.acpKeepAlive),
      };
    } catch (error) {
      return { ...next, error: formatBridgeRequestError(error) };
    }
  }

  /**
   * 读取提示词编排配置（`GET /ui/acp/prompt-layers`）。
   *
   * 红线：
   * - **纯按需单次请求**：只在首次切到「提示词编排」页签或人类点「重试」时调用，
   *   绝不做任何后台轮询；
   * - 失败一律抛 {@link PromptLayersRequestError}（含可读中文文案），由调用方
   *   渲染「加载失败 + 重试」，绝不静默冒充「全部留空」；
   * - 100% 兼容旧传参：纯字符串 `chatKey` 只拼 `?chatKey=...`；
   *   对象形式才拼 `?scope=...&chatKey=...`（全局默认不传查询串）。
   */
  async fetchPromptLayers(
    options?: string | PromptLayersFetchOptions,
  ): Promise<AcpPromptLayersApiPayload> {
    const normalized: PromptLayersFetchOptions =
      typeof options === 'string'
        ? { chatKey: options.trim() }
        : options && typeof options === 'object'
          ? { scope: options.scope, chatKey: options.chatKey }
          : {};
    const query = buildPromptLayersQuery(normalized);
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/prompt-layers' + query,
        { method: 'GET' },
        { acceptErrorBody: true, timeoutMs: PROMPT_LAYERS_FETCH_TIMEOUT_MS },
      );
      const record =
        response && typeof response === 'object' && !Array.isArray(response)
          ? (response as Record<string, unknown>)
          : null;
      if (record && record.ok === false) {
        const { message } = readPromptLayersErrorMessage(
          record,
          '提示词编排读取失败，请稍后重试',
        );
        throw new PromptLayersRequestError(message);
      }
      return normalizeAcpPromptLayersPayload(record);
    } catch (error) {
      if (error instanceof PromptLayersRequestError) throw error;
      throw new PromptLayersRequestError(formatBridgeRequestError(error));
    }
  }

  /**
   * 保存提示词编排配置（`PUT /ui/acp/prompt-layers`，请求体固定 `{ config }`）。
   *
   * 红线：
   * - 请求体只带归一化后的配置（以及显式的会话作用域），绝不夹带任何
   *   账号 / 凭据字段；
   * - 服务端以 400 拒绝（如 `AGENTS_MD_TOO_LARGE`）时抛出可读中文错误，
   *   由调用方回滚本地乐观更新并给出状态提示，绝不静默吞掉一次保存失败；
   * - 100% 兼容旧传参：纯字符串 `chatKey` 仍**只拼查询串**、请求体保持
   *   `{ config }` 不变（既有单测逐字节断言请求体）。
   */
  async savePromptLayers(
    config: AcpPromptLayersConfig,
    options?: string | PromptLayersSaveOptions,
  ): Promise<AcpPromptLayersApiPayload> {
    const normalizedConfig = normalizePromptLayersConfig(config);
    let body: Record<string, unknown> = { config: normalizedConfig };
    let query = '';
    if (typeof options === 'string') {
      // 旧调用形态：仅查询串带 chatKey，请求体绝不夹带作用域字段。
      query = buildPromptLayersQuery({ chatKey: options });
    } else if (options && typeof options === 'object') {
      const chatKey =
        typeof options.chatKey === 'string' ? options.chatKey.trim() : '';
      if (options.scope === 'chat') {
        body = { config: normalizedConfig, scope: 'chat', chatKey };
        const chatLabel =
          typeof options.chatLabel === 'string' ? options.chatLabel.trim() : '';
        if (chatLabel) body.chatLabel = chatLabel;
        query = buildPromptLayersQuery({ scope: 'chat', chatKey });
      } else if (options.scope === 'global') {
        body = { config: normalizedConfig, scope: 'global' };
        query = buildPromptLayersQuery({ scope: 'global' });
      } else {
        query = buildPromptLayersQuery({ chatKey });
      }
    }
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/prompt-layers' + query,
        { method: 'PUT', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs: PROMPT_LAYERS_SAVE_TIMEOUT_MS },
      );
      const record =
        response && typeof response === 'object' && !Array.isArray(response)
          ? (response as Record<string, unknown>)
          : null;
      if (!record) {
        throw new PromptLayersRequestError(
          '提示词保存失败，服务端返回了无法识别的响应',
        );
      }
      const errorCode = typeof record.error === 'string' ? record.error.trim() : '';
      if (record.ok === false || errorCode) {
        const { message, code } = readPromptLayersErrorMessage(
          record,
          '提示词保存失败，请稍后重试',
        );
        throw new PromptLayersRequestError(message, code);
      }
      return normalizeAcpPromptLayersPayload(record);
    } catch (error) {
      if (error instanceof PromptLayersRequestError) throw error;
      throw new PromptLayersRequestError(formatBridgeRequestError(error));
    }
  }

  /**
   * 开启 / 恢复单个酒馆对话的专属提示词定制
   * （`POST /ui/acp/prompt-layers/chat-override`）。
   *
   * 红线：
   * - 复用 `requestJson` + `acceptErrorBody`，写请求自动透传酒馆 CSRF 头；
   * - 服务端明确拒绝（`ok: false` / `error` 码）时抛可读中文
   *   {@link PromptLayersRequestError}，由调用方就地提示并保持原状态，
   *   绝不让界面与后端分叉；
   * - 成功返回归一化后的完整载荷（含最新 `chatScopes` / `hasOverride`）。
   */
  async updatePromptLayersChatOverride(
    request: AcpPromptLayersChatOverrideRequest,
  ): Promise<AcpPromptLayersApiPayload> {
    const chatKey =
      request && typeof request.chatKey === 'string' ? request.chatKey.trim() : '';
    const action =
      request?.action === 'reset'
        ? 'reset'
        : request?.action === 'enable'
          ? 'enable'
          : null;
    if (!chatKey) {
      throw new PromptLayersRequestError('对话定制失败，缺少目标对话');
    }
    if (!action) {
      throw new PromptLayersRequestError(
        '对话定制失败，action 只支持 enable / reset',
      );
    }
    const body: AcpPromptLayersChatOverrideRequest = { action, chatKey };
    const chatLabel =
      request && typeof request.label === 'string' ? request.label.trim() : '';
    if (chatLabel) body.label = chatLabel;
    if (action === 'enable') {
      body.copyFrom = request?.copyFrom === 'empty' ? 'empty' : 'global';
    }
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/prompt-layers/chat-override',
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs: PROMPT_LAYERS_SAVE_TIMEOUT_MS },
      );
      const record =
        response && typeof response === 'object' && !Array.isArray(response)
          ? (response as Record<string, unknown>)
          : null;
      if (!record) {
        throw new PromptLayersRequestError(
          '对话定制失败，服务端返回了无法识别的响应',
        );
      }
      const errorCode = typeof record.error === 'string' ? record.error.trim() : '';
      if (record.ok === false || errorCode) {
        const { message, code } = readPromptLayersErrorMessage(
          record,
          '对话定制失败，请稍后重试',
        );
        throw new PromptLayersRequestError(message, code);
      }
      return normalizeAcpPromptLayersPayload(record);
    } catch (error) {
      if (error instanceof PromptLayersRequestError) throw error;
      throw new PromptLayersRequestError(formatBridgeRequestError(error));
    }
  }

  /**
   * 前端临发包宏展开同步（`POST /ui/acp/prompt-layers/tool-prompts/sync`）。
   *
   * 只更新当前生效作用域中已启用白名单条目的磁盘 `.md` 文件，
   * 绝不触碰 `AGENTS.md` 与持久化模板。
   */
  async syncAcpToolPrompts(
    request: ToolPromptSyncRequest,
  ): Promise<ToolPromptSyncResponse> {
    const items = Array.isArray(request?.items) ? request.items : [];
    const body: ToolPromptSyncRequest = {
      scope: request?.scope === 'chat' ? 'chat' : 'global',
      ...(typeof request?.chatKey === 'string' && request.chatKey.trim()
        ? { chatKey: request.chatKey.trim() }
        : {}),
      items,
    };
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/prompt-layers/tool-prompts/sync',
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs: PROMPT_LAYERS_SAVE_TIMEOUT_MS },
      );
      const record =
        response && typeof response === 'object' && !Array.isArray(response)
          ? (response as Record<string, unknown>)
          : null;
      if (!record) {
        throw new PromptLayersRequestError('工具提示词同步失败，服务端返回了无法识别的响应');
      }
      const errorCode = typeof record.error === 'string' ? record.error.trim() : '';
      if (record.ok === false || errorCode) {
        const { message, code } = readPromptLayersErrorMessage(
          record,
          '工具提示词同步失败，请稍后重试',
        );
        throw new PromptLayersRequestError(message, code);
      }
      const updatedRaw = Number(record.updatedCount);
      return {
        ok: true,
        updatedCount:
          Number.isFinite(updatedRaw) && updatedRaw >= 0 ? Math.trunc(updatedRaw) : 0,
      };
    } catch (error) {
      if (error instanceof PromptLayersRequestError) throw error;
      throw new PromptLayersRequestError(formatBridgeRequestError(error));
    }
  }

  /**
   * 尾部提醒「⚡ 下轮触发」：复用既有 `POST /ui/acp/keepalive-now` 触发链路。
   *
   * 支持预约与取消（传 `{ cancel: true }`）；成功只回报
   * `pendingManualTrigger`，本地预约态仍由服务端回执唯一决定，绝不自造预约。
   */
  async triggerPromptLayersTail(
    options: { cancel?: boolean; chatKey?: string } = {},
  ): Promise<{
    ok: boolean;
    pendingManualTrigger?: boolean;
    error?: string;
  }> {
    const payload: AcpKeepAliveNowRequest = {};
    if (options.cancel === true) payload.cancel = true;
    if (typeof options.chatKey === 'string' && options.chatKey.trim()) {
      payload.chatKey = options.chatKey.trim();
    }
    const response = await this.triggerAcpKeepAliveNow(payload);
    if (response.ok !== true) {
      return {
        ok: false,
        ...(typeof response.error === 'string' && response.error.trim()
          ? { error: response.error.trim() }
          : {}),
      };
    }
    return { ok: true, pendingManualTrigger: response.pending === true };
  }

  /**
   * ⚡ 立刻保活（`POST /ui/acp/keepalive-now`）。
   *
   * 三态契约：
   * - 普通预约：`{ chatKey }`（`off` 档可附带 `modeOverride: 'full_preset'`）；
   * - 取消预约：`{ chatKey, cancel: true }`；
   * - 校验失败（`custom` 空文本）：服务端 400 回 `keepalive_custom_text_empty`。
   *
   * 红线：
   * - 复用 `requestJson`，写请求自动透传酒馆 CSRF 头；
   * - 任何失败都收口为可读文案，绝不向上抛未捕获异常；
   * - 本方法**绝不修改**本地预约态，状态一律由 SSE 推送与调用方回执决定。
   */
  async triggerAcpKeepAliveNow(
    payload: AcpKeepAliveNowRequest = {},
  ): Promise<AcpKeepAliveNowResponse> {
    const request = normalizeAcpKeepAliveNowRequest(payload);
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/keepalive-now',
        {
          method: 'POST',
          body: JSON.stringify({ ...request }),
        },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      return normalizeAcpKeepAliveNowResponse(response, {
        chatKey: request.chatKey ?? '',
        pending: request.cancel === true ? false : true,
      });
    } catch (error) {
      return {
        ok: false,
        pending: false,
        effectiveKind: null,
        chatKey: request.chatKey ?? '',
        engineMode: 'acp',
        error: formatBridgeRequestError(error),
      };
    }
  }

  /**
   * 手动刷新官方剩余额度（`POST /ui/acp/quota/refresh`）。
   *
   * 红线：只有人类真实点击「刷新额度」才会走到这里；服务端冷却期内返回
   * `cooldown: true` 与剩余秒数，前端只做倒计时文本更新，绝不重试。
   */
  async refreshAcpQuota(): Promise<AcpQuotaRefreshResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/quota/refresh',
        { method: 'POST', body: JSON.stringify({}) },
        { acceptErrorBody: true, timeoutMs: 35_000 },
      );
      const accountLabel =
        typeof response?.accountLabel === 'string' ? response.accountLabel.trim() : '';
      const accountCooldown = safeNonNegativeInt(response?.accountCooldownRemainingSec);
      const quota = normalizeOfficialQuotaSnapshot(response?.quota);
      return {
        ok: response?.ok === true,
        refreshed: response?.refreshed === true,
        cooldown: response?.cooldown === true,
        quota,
        // #8：显式布尔值优先；旧服务端缺失时按「邮箱非空或额度可用」推断。
        authenticated:
          typeof response?.authenticated === 'boolean'
            ? response.authenticated
            : Boolean(accountLabel) || quota.available === true,
        ...(accountLabel ? { accountLabel } : {}),
        ...(accountCooldown > 0 ? { accountCooldownRemainingSec: accountCooldown } : {}),
      };
    } catch {
      return {
        ok: false,
        refreshed: false,
        cooldown: false,
        quota: createEmptyQuotaSnapshot(),
      };
    }
  }

  /**
   * 读取网页登录状态（`GET /ui/acp/auth/status`）。
   *
   * 红线：**纯按需单次请求** —— 只在打开控制台或人类点击登录按钮时调用，
   * 绝不做任何 setInterval 后台轮询；失败一律静默收口为空状态，绝不抛错。
   */
  async getAcpAuthStatus(): Promise<AcpAuthStatusResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/auth/status',
        { method: 'GET' },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      return normalizeAcpAuthStatusResponse(response);
    } catch {
      return createEmptyAcpAuthStatus();
    }
  }

  /**
   * 发起一次网页登录（`POST /ui/acp/auth/start`）。
   *
   * 成功时返回带 `authUrl` 的 `waiting_code` 状态，由 UI 渲染「打开 Google 登录」
   * 与「复制链接」两个入口；失败一律收口为可读 message，绝不抛出未捕获异常。
   */
  async startAcpWebLogin(): Promise<AcpAuthStatusResponse> {
    return this.requestAcpAuthStatus('/ui/acp/auth/start', {}, 15_000);
  }

  /**
   * 提交授权码或完整回调网址（`POST /ui/acp/auth/submit`）。
   *
   * 请求体固定为 `{ code }`；服务端完成换取令牌并自动重连 ACP 后返回
   * 最新账号与额度快照；请求体恒为 `{ code }`，绝不附带任何展示标签字段。
   */
  async submitAcpWebLogin(code: string): Promise<AcpAuthStatusResponse> {
    return this.requestAcpAuthStatus(
      '/ui/acp/auth/submit',
      { code: String(code ?? '').trim() },
      60_000,
    );
  }

  /** 取消进行中的网页登录（`POST /ui/acp/auth/cancel`）。 */
  async cancelAcpWebLogin(): Promise<AcpAuthStatusResponse> {
    return this.requestAcpAuthStatus('/ui/acp/auth/cancel', {}, 10_000);
  }

  /**
   * 手动刷新一次当前登录账号（`POST /ui/acp/auth/refresh-account`）。
   *
   * 红线：只有人类真实点击账号旁的小刷新图标才会走到这里；服务端在 60 秒
   * 冷却期内回 `accountCooldownRemainingSec`，前端只做本地倒计时文案，
   * 绝不重试、绝不后台轮询。异常一律静默降级为合法空状态。
   */
  async refreshAcpAccount(): Promise<AcpAuthStatusResponse> {
    return this.requestAcpAuthStatus('/ui/acp/auth/refresh-account', {}, 30_000);
  }

  /**
   * 桌面端在 Antigravity 客户端切号后零重启重载 ACP 并刷新额度
   * （`POST /ui/acp/auth/reconnect`）。
   */
  async reconnectAcpAuth(): Promise<AcpAuthStatusResponse> {
    return this.requestAcpAuthStatus('/ui/acp/auth/reconnect', {}, 60_000);
  }

  /**
   * `/ui/acp/auth/*` 共用请求基座。
   *
   * 统一走同源路径、统一读取错误响应体、统一静默降级：
   * 任何网络 / 序列化异常都不会冒泡到按钮点击链路。
   */
  private async requestAcpAuthStatus(
    path: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<AcpAuthStatusResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        path,
        { method: 'POST', body: JSON.stringify(body) },
        { acceptErrorBody: true, timeoutMs },
      );
      return normalizeAcpAuthStatusResponse(response);
    } catch (error) {
      return {
        ...createEmptyAcpAuthStatus(),
        message: formatBridgeRequestError(error),
      };
    }
  }

  /**
   * 读取脱敏运行日志（`GET /ui/acp/logs`，可选 `level` / `limit`）。
   *
   * 红线：**纯按需单次请求** —— 只在人类切到「诊断日志」Tab、点击「刷新」或
   * 清空后刷新空态时调用，绝不做任何 setInterval 后台轮询；旧服务端 404 /
   * 字段缺失一律安全降级为空列表，绝不抛错打断阅读。
   */
  async getAcpLogs(opts: {
    level?: 'all' | 'warn' | 'error' | 'debug';
    limit?: number;
  } = {}): Promise<AcpLogsResponse> {
    const params: string[] = [];
    const level =
      opts?.level === 'warn' || opts?.level === 'error' || opts?.level === 'debug'
        ? opts.level
        : 'all';
    if (level !== 'all') params.push('level=' + level);
    const rawLimit = Number(opts?.limit);
    if (Number.isFinite(rawLimit) && rawLimit > 0) {
      params.push('limit=' + Math.min(1_000, Math.trunc(rawLimit)));
    }
    const query = params.length > 0 ? '?' + params.join('&') : '';
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/logs' + query,
        { method: 'GET' },
        // 旧服务端 404 同样读取响应体：交由归一化统一回落空列表。
        { acceptErrorBody: true, timeoutMs: 10_000 },
      );
      return normalizeAcpLogsResponse(response);
    } catch {
      return normalizeAcpLogsResponse(null);
    }
  }

  /**
   * 清空服务端诊断日志（`POST /ui/acp/logs/clear`）。
   *
   * 前端不做二次确认弹窗：人类点击「清空」即视为确认，失败静默收口为
   * `ok:false`，由调用方给一次性轻提示并保持列表原样。
   */
  async clearAcpLogs(): Promise<AcpLogsClearResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/logs/clear',
        { method: 'POST', body: JSON.stringify({}) },
        { acceptErrorBody: true, timeoutMs: 10_000 },
      );
      return normalizeAcpLogsClearResponse(response);
    } catch {
      return { ok: false, cleared: 0, debugEnabled: false };
    }
  }

  /**
   * 切换「Debug 详细诊断日志」开关（`POST /ui/acp/logs/debug`）。
   *
   * 红线：
   * - `enabled` 必须是**严格布尔**：脏值一律本地拦截，绝不让服务端去猜意图；
   * - 走统一的 `requestJson` 写请求封装，**自动透传酒馆 CSRF 头**（`X-CSRF-Token`），
   *   绝不允许裸 fetch 绕过安全校验；
   * - 纯内存切换、单次请求，绝不做任何重试循环或后台轮询；
   * - 失败一律收口为 `ok:false`，由调用方回滚开关并给出一次性轻提示。
   */
  async setAcpDiagnosticDebug(enabled: boolean): Promise<AcpLogsDebugResponse> {
    if (typeof enabled !== 'boolean') {
      return { ok: false, debugEnabled: false, error: 'enabled must be a boolean.' };
    }
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/logs/debug',
        { method: 'POST', body: JSON.stringify({ enabled }) },
        { acceptErrorBody: true, timeoutMs: 10_000 },
      );
      return normalizeAcpLogsDebugResponse(response);
    } catch {
      return { ok: false, debugEnabled: false };
    }
  }

  /** 清空本地 ACP 统计（`POST /ui/acp/usage/clear`，人类二次确认后才会调用）。 */
  async clearAcpUsage(): Promise<{ ok: boolean }> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/acp/usage/clear',
        { method: 'POST', body: JSON.stringify({}) },
        { acceptErrorBody: true, timeoutMs: 8_000 },
      );
      return { ok: response?.ok === true };
    } catch {
      return { ok: false };
    }
  }

  /**
   * 重启 Bridge 服务（`POST /ui/restart-service`）。
   *
   * 只有本机 Launcher 可用（`canRestartService === true`）且人类完成二次
   * 确认时才会被调用；失败一律静默收口为可读文案，绝不抛错。
   */
  async restartService(): Promise<RestartServiceResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/restart-service',
        { method: 'POST', body: JSON.stringify({}) },
        { acceptErrorBody: true, timeoutMs: 15_000 },
      );
      const message = String(response?.message ?? response?.error ?? '').trim();
      return {
        ok: response?.ok === true,
        restarting: response?.restarting === true,
        ...(message ? { message } : {}),
      };
    } catch (error) {
      return { ok: false, message: formatBridgeRequestError(error) };
    }
  }

  /** 查询本机托管 SillyTavern 的局域网访问状态（`GET /ui/lan-access`）。 */
  async getLanAccessStatus(): Promise<LanAccessStatusResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/lan-access',
        { method: 'GET' },
        { acceptErrorBody: true, timeoutMs: 6_000 },
      );
      return {
        ok: response?.ok === true,
        supported: response?.supported === true,
        enabled: response?.enabled === true,
        hasPassword: response?.hasPassword === true,
        username:
          typeof response?.username === 'string' && response.username.trim()
            ? response.username.trim()
            : 'user',
        host: typeof response?.host === 'string' ? response.host : '127.0.0.1',
        port: Number.isFinite(Number(response?.port)) ? Number(response.port) : 0,
        lanUrls: Array.isArray(response?.lanUrls)
          ? response.lanUrls.filter((item): item is string => typeof item === 'string')
          : [],
        loopbackClient: response?.loopbackClient !== false,
        ...(typeof response?.message === 'string' && response.message.trim()
          ? { message: response.message.trim() }
          : {}),
      };
    } catch (error) {
      return {
        ok: false,
        supported: false,
        enabled: false,
        hasPassword: false,
        username: 'user',
        host: '127.0.0.1',
        port: 0,
        lanUrls: [],
        loopbackClient: true,
        message: formatBridgeRequestError(error),
      };
    }
  }

  /** 切换本机托管 SillyTavern 的局域网访问并触发热重启（`POST /ui/lan-access`）。 */
  async setLanAccess(payload: LanAccessUpdateRequest): Promise<LanAccessUpdateResponse> {
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/lan-access',
        { method: 'POST', body: JSON.stringify(payload ?? {}) },
        { acceptErrorBody: true, timeoutMs: 15_000 },
      );
      const message = String(response?.message ?? '').trim();
      const error = String(response?.error ?? '').trim();
      return {
        ok: response?.ok === true,
        supported: response?.supported === true,
        enabled: response?.enabled === true,
        hasPassword: response?.hasPassword === true,
        username:
          typeof response?.username === 'string' && response.username.trim()
            ? response.username.trim()
            : 'user',
        host: typeof response?.host === 'string' ? response.host : '127.0.0.1',
        port: Number.isFinite(Number(response?.port)) ? Number(response.port) : 0,
        lanUrls: Array.isArray(response?.lanUrls)
          ? response.lanUrls.filter((item): item is string => typeof item === 'string')
          : [],
        loopbackClient: response?.loopbackClient !== false,
        restarting: response?.restarting === true,
        ...(error ? { error } : {}),
        ...(message ? { message } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        supported: false,
        enabled: false,
        hasPassword: false,
        username: 'user',
        host: '127.0.0.1',
        port: 0,
        lanUrls: [],
        loopbackClient: true,
        message: formatBridgeRequestError(error),
      };
    }
  }

  /**
   * 上报脱敏阶段追踪（诊断用）。
   *
   * 追踪是纯旁路能力：任何网络/序列化异常都在此静默吞掉，绝不影响主流程。
   */
  async trace(payload: TracePayload): Promise<void> {
    try {
      await requestJson('/ui/trace', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    } catch {
      // 追踪失败绝不影响主流程。
    }
  }

  /**
   * 上报「本楼回复已写回酒馆」确认（阶段 ②）。
   *
   * 纯旁路能力：网络抖动 / 旧服务端 404 一律静默吞错返回 `false`，
   * 绝不向写回链路抛异常；服务端收到后立刻清除 `pendingWritebacks`。
   */
  async sendWritebackAck(payload: WritebackAckPayload): Promise<boolean> {
    const conversationId = String(payload?.conversationId ?? '').trim();
    if (!conversationId) return false;
    const body: WritebackAckPayload = { conversationId };
    const turnToken = String(payload?.turnToken ?? '').trim();
    if (turnToken) body.turnToken = turnToken;
    const chatLengthAfter = Number(payload?.chatLengthAfter);
    if (Number.isFinite(chatLengthAfter) && chatLengthAfter > 0) {
      body.chatLengthAfter = Math.trunc(chatLengthAfter);
    }
    const clientId = String(payload?.clientId ?? '').trim();
    if (clientId) body.clientId = clientId;
    try {
      const response = await requestJson<Record<string, unknown>>(
        '/ui/writeback-ack',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
        { acceptErrorBody: true, timeoutMs: 4_000 },
      );
      return response?.ok === true;
    } catch {
      return false;
    }
  }

  turnError(payload: {
    clientId?: string;
    conversationId: string;
    message: string;
    turnToken?: string;
    retryable?: boolean;
  }): Promise<Record<string, unknown>> {
    return requestJson('/ui/turn-error', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  autoBind(): Promise<AutoBindResponse> {
    return requestJson<AutoBindResponse>('/ui/auto-bind', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  /**
   * 读取扩展程序菜单的轻量只读快照（`GET /ui/acp/status`）。
   *
   * #10：响应可选的 `bridgeV1Url` 是当前**真实生效**的 Bridge `/v1` 地址，
   * 前端据此把旧插件端口 `custom_url` 无缝对齐到新端口。
   *
   * 宽容契约：旧服务端 404 / 网络异常一律返回 `null`，绝不抛未捕获异常。
   */
  async getAcpPluginStatus(): Promise<BridgePluginStatusResponse | null> {
    try {
      const raw = await requestJson<Record<string, unknown>>(
        '/ui/acp/status',
        { method: 'GET' },
        { timeoutMs: 6_000 },
      );
      return normalizeBridgePluginStatus(raw);
    } catch {
      return null;
    }
  }

  /* ---------------- 扩展程序菜单：暂停 / 开启 / 健康自检 ---------------- */

  /**
   * 读取后端健康信息（`GET /health`）。
   *
   * 契约：**宽容解析、绝不抛未捕获异常**。旧服务端 404、网络不可达、响应体
   * 不是合法 JSON 等情况一律返回 `null`，由 UI 明确提示「无法连接后端插件」，
   * 绝不把异常漏进按钮点击链路。
   */
  async fetchHealthInfo(): Promise<BridgeHealthInfo | null> {
    try {
      const raw = await requestJson<unknown>(
        '/health',
        // 健康检查是只读旁路探测：禁用缓存，绝不复用陈旧结果。
        { method: 'GET' },
        { timeoutMs: 6_000 },
      );
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      return normalizeBridgeHealthInfo(raw);
    } catch {
      return null;
    }
  }

  /**
   * 暂停后端 ACP 子进程（`POST /ui/acp/pause`）。
   *
   * 与 `/ui/acp/resume` 共用同一份响应契约；网络异常 / 旧服务端 404 一律
   * 收口为 `ok: false`，调用方据此回滚 UI 并给出可读提示。
   */
  async pauseBridge(): Promise<BridgePauseResponse> {
    return this.postPauseToggle('/ui/acp/pause', true);
  }

  /** 开启（恢复）后端 ACP 子进程（`POST /ui/acp/resume`）。 */
  async resumeBridge(): Promise<BridgePauseResponse> {
    return this.postPauseToggle('/ui/acp/resume', false);
  }

  /** 暂停 / 开启的统一请求实现（失败一律收口，绝不抛错）。 */
  private async postPauseToggle(
    path: string,
    fallbackPaused: boolean,
  ): Promise<BridgePauseResponse> {
    try {
      const raw = await requestJson<unknown>(
        path,
        { method: 'POST', body: JSON.stringify({}) },
        // 业务型 4xx 同样携带合法 JSON：读取错误体后由归一化收口为 ok:false。
        { acceptErrorBody: true, timeoutMs: 15_000 },
      );
      return normalizeBridgePauseResponse(raw, fallbackPaused);
    } catch (error) {
      // 保留原有 ok / paused 语义（网络异常时响应形状逐字段不变）；
      // 只有真正的 HTTP 异常才附带可读文案，避免把 403 / 5xx 误报成网络断连。
      return {
        ok: false,
        paused: fallbackPaused,
        ...(error instanceof BridgeHttpError
          ? { error: formatBridgeRequestError(error) }
          : {}),
      };
    }
  }

  /**
   * 还原用户原 API 运行时配置（Worker A：`POST /ui/restore-api`）。
   *
   * 服务端路由与 `/ui/auto-bind` / `/ui/config` / `/ui/toggle` 统一挂在 `/ui`
   * 前缀下，直接请求该路径，绝不先试错再回退（避免浏览器控制台 404 噪声）。
   * 只发送 Secret 条目 ID / 是否移除 Bridge 条目，绝不下发任何密钥明文。
   * 网络或业务失败由调用方决定是否降级，本方法保持与其它 API 一致的抛错语义。
   */
  async restoreApi(
    options: RestoreApiRequest = {},
  ): Promise<RestoreApiResponse> {
    const body: RestoreApiRequest = {};
    if (options.targetSecretId !== undefined) {
      body.targetSecretId = options.targetSecretId;
    }
    if (options.removeBridgeEntry !== undefined) {
      body.removeBridgeEntry = options.removeBridgeEntry;
    }
    const init: RequestInit = {
      method: 'POST',
      body: JSON.stringify(body),
    };
    // 与服务端 `router.post('/ui/restore-api', ...)` 严格一致，单次直达。
    return await requestJson<RestoreApiResponse>('/ui/restore-api', init);
  }

  /**
   * 上报前端捕获的待触发卡片动作（Step 15）。
   *
   * 纯旁路能力：`POST /ui/pending-card-action` 失败 / 旧服务端 404 / 网络抖动
   * 一律静默吞错返回 `false`，绝不向 UI 捕获链路抛异常，也绝不阻塞发送。
   *
   * @returns 服务端确认成功时为 `true`。
   */
  async reportPendingCardAction(
    payload: PendingCardActionReport,
  ): Promise<boolean> {
    try {
      const action = payload?.action === 'clear' ? 'clear' : 'set';
      const body: PendingCardActionReport = { action };
      if (
        action === 'set' &&
        (payload.kind === 'textarea' || payload.kind === 'trigger')
      ) {
        body.kind = payload.kind;
        if (
          payload.source === 'input' ||
          payload.source === 'send_intercept' ||
          payload.source === 'background_reject'
        ) {
          body.source = payload.source;
        }
        if (typeof payload.text === 'string') body.text = payload.text;
        const capturedAt = Number(payload.capturedAt);
        if (Number.isFinite(capturedAt) && capturedAt > 0) {
          body.capturedAt = Math.trunc(capturedAt);
        }
      }
      const conversationId = String(payload?.conversationId ?? '').trim();
      if (conversationId) body.conversationId = conversationId;
      // Step 17：透传酒馆聊天身份，服务端据此按 `chatKey` 维度暂存，
      // 支持跨 AGY 会话接力；空值不上送，保持与旧服务端的兼容。
      const characterName = String(payload?.characterName ?? '').trim();
      if (characterName) body.characterName = characterName;
      const chatId = String(payload?.chatId ?? '').trim();
      if (chatId) body.chatId = chatId;

      const response = await requestJson<Record<string, unknown>>(
        '/ui/pending-card-action',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
        // 旧服务端返回 404 / 业务 4xx 时同样读取响应体，绝不误判为网络故障。
        { acceptErrorBody: true, timeoutMs: 4_000 },
      );
      return response?.ok === true;
    } catch {
      return false;
    }
  }
}
