/**
 * 共享协议层：Launcher / Hooks / Bridge Server / UI Extension 的唯一类型契约。
 *
 * 注意：本文件仅含类型与纯数据定义，运行时零副作用，可被打包进任何入口。
 */

/** Launcher 对外暴露的运行态（绝不含 bridgeSecret 以外的敏感字段）。 */
export interface RuntimeInfo {
  /**
   * SillyTavern 实际端口。
   *
   * 本地托管时恒为回环端口；`remoteStUrl` 纯代理模式下是远端酒馆端口
   * （此时必须同时读取 {@link RuntimeInfo.stHost} 才能拼出完整目标）。
   */
  stPort: number;
  /**
   * SillyTavern 上游主机（可选，与 `hooks/common.ts` 的读取口径逐字对齐）。
   *
   * 缺省一律按严格回环 `127.0.0.1` 处理；只有 `remoteStUrl` 纯代理模式
   * 才会写入远端主机名，Hooks 据此把请求发往真实上游而不是本机回环。
   */
  stHost?: string;
  /** Sidecar（Launcher 自身）监听的回环端口。 */
  sidecarPort: number;
  /** Launcher 为 iframe 嵌套提供的本地 HTTP 透明代理端口（127.0.0.1）。 */
  stProxyPort?: number;
  /** 32 字节随机 hex（64 字符）本机通讯密钥，供 Bridge/Hooks 鉴权。 */
  bridgeSecret: string;
  /** Launcher 进程 PID。 */
  launcherPid: number;
  /** 由 Launcher 拉起的 SillyTavern 子进程 PID。 */
  stPid: number | null;
  /** ISO-8601 启动时刻。 */
  startedAt: string;
  /** 插件版本（与 plugin.json 对齐）。 */
  pluginVersion: string;
  /** 当前 SillyTavern 的 git commit（可选）。 */
  stCommit?: string;
}

/* ------------------------------------------------------------------ *
 * ACP 引擎模式（可选扩展，全部字段向后兼容）
 * ------------------------------------------------------------------ */

/**
 * Bridge 引擎模式。
 *
 * - `safe`：现有安全模式（Hooks 全量生效，本机 Launcher / Sidecar 托管）；
 * - `acp`：ACP 引擎模式（由 `agy acp` 子进程承载对话，Hooks 必须静默旁路）。
 *
 * 缺省（不写该字段）一律按 `safe` 处理，绝不改变任何既有行为。
 */
export type BridgeEngineMode = 'acp' | 'safe';

/**
 * 单次 ACP 会话的官方 Token 用量快照（脱敏，绝不含任何凭据）。
 *
 * 全部字段均为「本次调用」口径，由 ACP 引擎侧依据官方 usage 直接给出；
 * Bridge 只做展示与透传，绝不再做任何二次推算。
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
 * Phase B：ACP 用量账本 / 官方额度 / 控制台接口（全部脱敏，绝不含正文）
 * ------------------------------------------------------------------ */

/** ACP 上下文窗口占用快照（脱敏数值）。 */
export interface AcpContextUsage {
  used: number;
  size: number;
}

/** 上下文窗口构成拆分（总占用与容量来自 ACP 实测，各段按当轮酒馆消息权重对齐至 used）。 */
export interface AcpContextBreakdown {
  /** 前缀系统提示词（预设 / 角色卡）。 */
  prefixSystemTokens: number;
  /** 穿插内联系统块（深度世界书 / 作者注释 / 后置指令）。 */
  inlineSystemTokens: number;
  /** 用户消息。 */
  userTokens: number;
  /** 模型回复。 */
  assistantTokens: number;
  /** ACP 框架 / 缓存开销（ACP 实测 used 超出酒馆文本估算的部分）。 */
  frameworkOverheadTokens: number;
  /** 是否含文本权重估算成分。 */
  estimated: boolean;
}

/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜策略 / 长对话保活 / 缓存保鲜估算
 *（全部字段可选，100% 向后兼容 Safe Mode 与旧版客户端）
 * ------------------------------------------------------------------ */

/**
 * ACP 会话保鲜策略（三档互斥枚举）。
 *
 * - `sticky`（默认）：1:1 有状态增量，仅向前端推送温和提醒，绝不自动换新；
 * - `auto_clean`：平时同样走有状态增量，仅在命中实质脏改时于下一轮发送前
 *   自动 `session/close` + `session/new` 全量重建（`context_high` 永不自动换新）；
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
  /** mode === 'custom' 时由用户自填的保活提醒文本（上限 12000 字符，默认空串）。 */
  customText: string;
}

/** 缓存保鲜 TTL 的估算来源。 */
export type AcpCacheTtlSource = 'measured' | 'reference' | 'unknown';

/** 方案 C：本机账本自适应缓存保鲜估算（脱敏只读）。 */
export interface AcpCacheFreshnessInfo {
  /** 当前活跃会话最近一轮完成时间戳（ms）；未开始或刚换新时为 null。 */
  lastTurnAt: number | null;
  /** 估算的缓存保鲜秒数；未知模型且无实测样本时为 null。 */
  estimatedTtlSec: number | null;
  /** 估算来源：本机实测 / 模型族参考 / 未知。 */
  ttlSource: AcpCacheTtlSource;
  /** 参与标定的同会话相邻轮次样本数。 */
  sampleCount: number;
}

/** 状态栏「缓存命中率」悬浮卡片的轻量用量总览（本地账本聚合，零轮询）。 */
export interface AcpUsageOverview {
  /** 顶部主数值范围：优先当前会话累计，未命中时回落今日累计。 */
  scope: 'chat' | 'today';
  totalTokens: number;
  cachedReadTokens: number;
  newInputTokens: number;
  outputTokens: number;
  cacheHitRate: number | null;
  todayTotalTokens: number;
  monthTotalTokens: number;
}

/** 用量统计查询周期。 */
export type AcpUsagePeriod = 'today' | '7d' | '30d' | 'all';

/** 单轮 ACP 调用脱敏账本记录（严禁含正文、提示词、密钥或令牌）。 */
export interface AcpUsageLedgerRecord {
  id: number;
  ts: number;
  modelId: string;
  shortSessionId: string;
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
  /** 本轮发送模式（增量续接 / 全量重发）；旧账本缺失时为 undefined。 */
  turnMode?: 'incremental' | 'full';
  /** 本轮是否发生会话新建 / 换新 / 自动洗白 / 无状态重建；旧账本缺失时为 undefined。 */
  sessionRecreated?: boolean;
  /** 本轮是否在同会话内发生前缀改写（切预设 / 改旧楼分叉）；旧账本缺失时为 undefined。 */
  prefixChanged?: boolean;
}

/** 用量趋势图单个时间桶。 */
export interface AcpUsageTrendBucket {
  key: string;
  label: string;
  totalTokens: number;
  calls: number;
}

/** 模型 / 会话排行条目（不含费用列）。 */
export interface AcpUsageRankItem {
  key: string;
  label: string;
  totalTokens: number;
  calls: number;
  avgTokensPerSec: number | null;
  cacheHitRate: number | null;
}

/** 按周期聚合后的本地用量统计摘要（不含费用列）。 */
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

/** 官方 `agy -p "/usage"` 单周期额度窗口。 */
export interface OfficialQuotaWindow {
  remainingPercent: number;
  resetAt: string | null;
  /** `1970-01-01T00:00:00Z` 时为 true，表示该窗口未消耗/满额。 */
  unused: boolean;
}

/** 官方额度单个模型池（动态解析，不写死名称）。 */
export interface OfficialQuotaPool {
  pool: string;
  fiveHour: OfficialQuotaWindow | null;
  weekly: OfficialQuotaWindow | null;
}

/** 官方额度缓存快照。 */
export interface OfficialQuotaSnapshot {
  available: boolean;
  pools: OfficialQuotaPool[];
  fetchedAt: number | null;
  cooldownRemainingSec: number;
  error?: string;
}

/** `GET /ui/acp/usage` 响应体。 */
export interface AcpUsageDashboardResponse {
  ok: boolean;
  period: AcpUsagePeriod;
  contextUsage: AcpContextUsage | null;
  summary: AcpUsageSummary;
  records: AcpUsageLedgerRecord[];
  totalRecordCount: number;
  quota: OfficialQuotaSnapshot;
  /**
   * 当前登录账号的**真实谷歌邮箱**（非敏感纯展示字符串，可为空串）。
   *
   * 来源：官方 `agy` 启动横幅自动探测（Windows ConPTY / Linux·macOS 伪终端），
   * 只缓存在服务端内存里，**绝不读取任何凭据文件**；空串代表「未登录」或
   * 「本次未探测到」。向后兼容的可选字段：旧版前端忽略即可。
   */
  accountLabel?: string;
  /**
   * 是否已确认登录（#8）。
   *
   * `accountLabel` 为空并不等于未登录：官方横幅有时读不到邮箱，但登录态
   * 依然完全有效。前端必须按本字段区分「已登录（未读到邮箱）」与「未登录」。
   * 缺省时（旧服务端）按 `Boolean(accountLabel)` 向后兼容推断。
   */
  authenticated?: boolean;
  /** 账号手动刷新剩余冷却秒数（`0` = 可立即刷新）。 */
  accountCooldownRemainingSec?: number;
}

/** `POST /ui/acp/quota/refresh` 响应体。 */
export interface AcpQuotaRefreshResponse {
  ok: boolean;
  refreshed: boolean;
  cooldown: boolean;
  quota: OfficialQuotaSnapshot;
  /** 当前登录账号的真实谷歌邮箱（非敏感纯展示字符串，向后兼容可选字段）。 */
  accountLabel?: string;
  /** 账号手动刷新剩余冷却秒数（`0` = 可立即刷新）。 */
  accountCooldownRemainingSec?: number;
}

/**
 * 官方网页登录（`agy acp --login`）流程状态机。
 *
 * - `idle`：无进行中的登录子进程；
 * - `starting`：子进程已拉起，正在等待官方吐出 OAuth 授权链接；
 * - `waiting_code`：已拿到授权链接，等待用户回填授权码；
 * - `exchanging`：授权码已写入子进程 stdin，等待其退出；
 * - `success`：登录成功（子进程退出码 0）；
 * - `error`：登录失败 / 超时（绝不含任何授权码或凭据正文）。
 */
export type AcpAuthFlowState =
  | 'idle'
  | 'starting'
  | 'waiting_code'
  | 'exchanging'
  | 'success'
  | 'error';

/**
 * `/ui/acp/auth/*` 系列端点的统一响应体。
 *
 * 隐私红线：`authUrl` 只可能是官方 `https://accounts.google.com/` 授权链接
 * （**绝不包含**用户提交的授权码 / 回调网址）；`message` 恒为脱敏简体中文提示。
 */
export interface AcpAuthStatusResponse {
  ok: boolean;
  state: AcpAuthFlowState;
  authUrl: string | null;
  /**
   * 当前登录账号的**真实谷歌邮箱**（可为空串）。
   *
   * 空串严格代表「未登录」或「尚未探测到」；该字段**不再承载任何手动备注**，
   * 恒由官方 `agy` 启动横幅自动探测得到（只存内存，绝不读取凭据文件）。
   */
  accountLabel: string;
  /**
   * 账号手动刷新剩余冷却秒数（`0` = 可立即刷新）。
   *
   * 服务端 60 秒冷却：冷却窗口内 `POST /ui/acp/auth/refresh-account` 绝不拉起
   * 任何子进程，只回当前缓存邮箱 + 该剩余秒数。
   */
  accountCooldownRemainingSec: number;
  message: string;
  expiresAt: number | null;
  busy: boolean;
  lastLoginAt: number | null;
  quota?: OfficialQuotaSnapshot;
  /**
   * 是否已确认登录（#8）。
   *
   * 判定依据（满足任一即为 `true`）：账号邮箱非空 / 登录流程 `success` 或
   * `lastLoginAt` 非空且最近没有明确退登 / 官方额度快照可用 / 模型列表可用
   * 且非空。仅当全部不成立时才是 `false`（真正未登录）。
   *
   * 缺省（旧服务端）时前端按 `Boolean(accountLabel)` 向后兼容推断。
   */
  authenticated?: boolean;
}

/** `POST /ui/restart-service` 响应体。 */
export interface RestartServiceResponse {
  ok: boolean;
  restarting?: boolean;
  error?: string;
  message?: string;
}

/**
 * `bridge-config.json` 中的 ACP 可选配置片段（全部字段可选）。
 *
 * 红线：既有 `bridgeSecret` / `stPort` / `stHost` / `remoteStUrl` /
 * `bypassPrefixes` 等字段的读写口径完全不变；本接口只声明 ACP 新增项，
 * 读取方必须把缺失字段按「安全模式默认值」处理。
 */
export interface BridgeConfig {
  /** 引擎模式（缺省 `safe`）。 */
  engineMode?: BridgeEngineMode;
  /** ACP 子进程使用的应用数据目录（缺省见 `ACP_APP_DATA_DIR_DEFAULT`）。 */
  acpAppDataDir?: string;
  /** 自定义 ACP 可执行文件（缺省由引擎自动探测）。 */
  acpCommand?: string;
  /** 传给 ACP 可执行文件的附加参数。 */
  acpArgs?: string[];
  /**
   * 当前账号展示标签（**非敏感纯展示字符串**，缺省空串）。
   *
   * 红线：绝不允许写入任何授权码 / 回调网址 / 令牌片段；写入前必须过滤控制字符
   * 并截断至 {@link ACP_ACCOUNT_LABEL_MAX_LENGTH} 长度。
   */
  acpAccountLabel?: string;
}

/** 酒馆模式总开关与每会话投影状态的持久化结构。 */
export interface BridgeState {
  /** 顶层聚合：存在任何显式开启的会话时为 true；绝不用于单会话判定。 */
  enabled: boolean;
  /**
   * @deprecated Step 11.5 起永久停用。
   *
   * 仅为兼容旧版 `bridge-state.json` 保留字段；读取与写入恒为 `false`，
   * 任何自动认领逻辑都已删除。
   */
  pendingNewConversationEnabled?: boolean;
  /** ISO-8601 最近更新时间。 */
  updatedAt: string;
  /** 按 conversationId 索引的会话 Diff 快照与绑定信息。 */
  conversations?: Record<string, ConversationBridgeState>;
  /**
   * 尚未收到前端写回确认的回复暂存（阶段 ②，按 conversationId 索引）。
   *
   * 手机在生成途中锁屏 / 切后台 / 浏览器被杀重开时，TURN_COMPLETED 可能
   * 从未送达前端；Bridge 在这里留下轻量暂存，重连 SSE 或唤醒心跳后按
   * 「角色卡 + 聊天 ID」严格匹配后自动补推，写回成功即删除。
   */
  pendingWritebacks?: Record<string, PendingWritebackEntry>;
  /**
   * 全局记住的默认模型 ID（新建会话时锁定模型与思考强度）。
   *
   * 空串表示「跟随 Antigravity 默认」；缺省该字段的旧版文件按空串处理。
   */
  selectedModel?: string;
}

/**
 * 官方 `agy models` 拉取到的一个可选模型（脱敏，绝不含任何凭据）。
 */
export interface AgyModelOption {
  /** 官方模型 ID，如 `gemini-4-neon-low`。 */
  id: string;
  /** 展示名（官方输出缺失时回落为 `id`）。 */
  label: string;
}

/**
 * 模型列表接口的统一响应契约（Launcher `/_launcher/models` 与
 * Server Plugin `/ui/models` 共用，前端逐字段比对）。
 */
export interface AgyModelsResponse {
  ok: boolean;
  /** 本次是否真的拿到了可用模型列表（CLI 不可用时为 false）。 */
  available: boolean;
  models: AgyModelOption[];
  /** 当前持久化的默认模型 ID（`''` 表示跟随默认）。 */
  selectedModel: string;
  /**
   * 持久化的 `selectedModel` 已不在最新可用列表中（模型被停用 / 下线）。
   *
   * 前端据此提醒用户重选，避免停用模型静默回落到高消耗档位。
   */
  staleSelectedModel: boolean;
  /** 列表拉取时刻（毫秒时间戳）。 */
  fetchedAt?: number;
  /** 脱敏错误码 / 错误摘要（绝不包含环境变量或密钥）。 */
  error?: string;
}

/**
 * 一条「已生成但尚未确认写回酒馆」的回复暂存（阶段 ②）。
 *
 * 轻量持久化到 bridge-state.json：只保留重新构造 TURN_COMPLETED 所需的
 * 最小字段，并带明确过期时间，到期后一律丢弃。
 */
export interface PendingWritebackEntry {
  /** 归属的 Antigravity 会话 ID（与键一致，便于单条记录独立传播）。 */
  conversationId: string;
  /** 本轮一次性令牌，供前端 ACK 精确匹配（可为空串）。 */
  turnToken: string;
  /** 待补写的助手回复正文。 */
  assistantReply: string;
  /** 该回复对应的 transcript step_index（缺失为 -1）。 */
  stepIndex: number;
  /** 本轮执行面板的聊天 ID（严格匹配的首选依据）。 */
  chatId: string;
  /** 本轮执行面板的角色名（聊天 ID 缺失时的兜底依据）。 */
  characterName: string;
  /** 登记时刻（毫秒时间戳）。 */
  createdAt: number;
  /** 过期时刻（毫秒时间戳），到期后自动丢弃，绝不无限期补写。 */
  expiresAt: number;
  /** 最近一次补推时刻（毫秒时间戳），用于 5 秒节流防刷屏。 */
  lastDeliveredAt: number;
}

/** 分层快照中保存的一条非 system 对话。 */
export interface TurnLayerDialogue {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * 按 `initialNumSteps` 索引的单层快照（1 层 = 1 个酒馆回合）。
 *
 * 回退时只弹出 `initialNumSteps >= 当前步数` 的层，因此：
 * - 角色卡所在的首个 `full` 层只要早于当前楼层就永远保留；
 * - 被弹出层注入的世界书 / 数据库召回哈希随之释放，下一轮会重新增量注入。
 *
 * 层栈不设 2～3 层上限，完整保留任意深度历史；回退到第 K 层时只需弹出
 * `initialNumSteps >= 当前步数` 的后缀，即可精确恢复第 K 层之前的全部状态。
 */
export interface TurnLayerSnapshot {
  /** 本层 `/prepare` 时的 Antigravity initialNumSteps。 */
  initialNumSteps: number;
  /** 存活栈内 1-based 层号（回退弹出后自动重新编号）。 */
  turnNumber: number;
  /** 本层是全量（角色卡 / 开场白）还是增量注入。 */
  mode: 'full' | 'incremental';
  /** 本层新增注入的 system 段落哈希与 `line:` 行级哈希。 */
  addedSystemHashes: string[];
  /**
   * 栈底基础对话（仅首层写入）。
   *
   * 即第 1 层对话开始前酒馆已有的历史（角色开场白等）。后续层一律为空，
   * 避免按层累加导致 `bridge-state.json` 体积 O(N²)。
   */
  baseDialogue: TurnLayerDialogue[];
  /**
   * 本层新增的对话（用户消息 + 助手回复）。
   *
   * 任意第 K 层的完整历史 = 首层 `baseDialogue` + 前 K 层 `dialogueAdded` 依次拼接，
   * 因此既不截断到 6 条，也不重复存储历史。
   */
  dialogueAdded: TurnLayerDialogue[];
  /**
   * 本层开始前浏览器上报的**原始** `context.chat.length` 游标。
   *
   * Step 11.6 起绝不再用 `/v1/chat/completions` 的 `priorDialogue.length`
   * 充当该值：酒馆插件可能插入 1-to-N 个额外楼层（数据库召回等），
   * 且 `max_context` 滑动窗口会从提示词里裁掉最早消息。
   */
  stChatLengthBefore: number;
  /**
   * 本层完成后浏览器上报的原始 `context.chat.length`。
   *
   * 正常情况下由 `turn_completed_chat_length` 追踪回填；缺失时仅作
   * `stChatLengthBefore + 2` 的保守估计，绝不用于回退主路径。
   */
  stChatLengthAfter: number;
  /** 本层 `/prepare` 时的用户输入（已做 XML 标签转义，便于诊断）。 */
  userInput?: string;
  /** 本层执行时的活跃 OpenAI 预设快照（用于跨轮无感检测预设停用/修改/切换，回退时随层栈自动回滚）。 */
  presetSnapshot?: PresetSnapshot;
  /**
   * 本层若由 `!go` 人物卡接力触发，保存消费前的原始卡片捕获内容
   * （不含 `!go` 后的补充文本）。事后在 AGY 撤回该楼层并重发 `!go` 时，
   * 按 `initialNumSteps` 精确命中被撤回层即可自动还原继续接力。
   */
  cardAction?: {
    kind: PendingCardAction['kind'];
    text: string;
    source: PendingCardAction['source'];
  };
  /**
   * 本层已执行过的并行 Swipe（重抽/划卡）次数（缺省 / 0 表示正常单次生成）。
   *
   * 用于在下一轮继续对话时：
   * 1. 即便玩家停留在最新一版，也附带极短定稿声明防止同轮废弃草稿串戏；
   * 2. 当玩家手动撤回最新一版并在酒馆切回旧版（如 2/3）继续对话时，
   *    识别为选定历史分支，绝不误删酒馆楼层，而是补回所选版本正文与增量哈希。
   */
  swipeCount?: number;
}

/** 单个活跃 OpenAI 预设条目摘要（只读采集，不含正文内容）。 */
export interface PresetEntrySummary {
  /** ST 预设条目唯一标识符（`prompt.identifier`）。 */
  id: string;
  /** 预设条目展示名称（`prompt.name`）。 */
  name: string;
  /** 条目正文空白归一化后的轻量内容哈希（用于判断内容是否发生改动）。 */
  contentHash: string;
}

/** 当前回合的活跃 OpenAI 预设快照（只读采集，仅含启用中的非 marker 预设条目）。 */
export interface PresetSnapshot {
  /** 当前预设名称（`oai_settings.preset_settings_openai`）。 */
  presetName: string;
  /** 当前启用的非 marker 非空预设条目清单（按生效顺序）。 */
  entries: PresetEntrySummary[];
}

/** 绑定失效自动清理后的一次性双向提示。 */
export interface StaleBindingNotice {
  /** 被清理绑定的 AGY 会话 ID。 */
  conversationId: string;
  /** 失效原因：酒馆聊天文件不存在 | AGY 会话不存在。 */
  reason: 'chat_missing' | 'conversation_missing';
  /** 原绑定的角色名（如有）。 */
  characterName?: string;
  /** 原绑定的酒馆聊天 ID（如有）。 */
  chatId?: string;
  /** 清理时间戳（毫秒，供前端去重只提示一次）。 */
  clearedAt: number;
  /** 面向用户的纯文本提示（严禁方位词）。 */
  message: string;
  /** AGY 侧是否尚未展示该提示（消费后置 false）。 */
  pendingForAgy?: boolean;
}

/**
 * 单个 Antigravity 会话在 Bridge 侧的投影/Diff 状态。
 *
 * 兼容性：旧版 `bridge-state.json` 中可能不含本结构字段；读取方必须按缺省值
 * 处理（缺失 `injectedSystemHashes` 时回落模式 A 全量注入）。
 */
export interface ConversationBridgeState {
  /** 当前角色卡名称（用于检测角色切换与重开面板恢复）。 */
  characterName: string;
  /** 当前聊天记录 ID（用于检测聊天切换与重开面板恢复）。 */
  chatId: string;
  /** 当前角色卡头像文件名（重开面板恢复的兜底身份）。 */
  avatar?: string;
  /** 该 Antigravity 会话是否启用桥接（缺省视为关闭，仅显式 true 才启用）。 */
  enabled?: boolean;
  /**
   * 是否因左右会话身份不一致被自动暂停（Step 13B）。
   *
   * - `true`：酒馆聊天与已绑定 `chatKey` 不一致，自动暂停；切回原聊天可自动恢复；
   * - `false` / 缺失：普通开关态。用户主动关闭（`!off` / UI 点关）必须清除本标记，
   *   之后绝不自动恢复。
   *
   * `PreInvocation` Hook 依然只读取 `enabled` 布尔值，本字段仅用于状态机恢复。
   */
  pausedByMismatch?: boolean;
  /** `${characterName}::${chatId}`，会话身份键。 */
  chatKey: string;
  /** 已注入过的 system 段落 sha256 前 16 位（预设/角色卡/世界书/作者注释）。 */
  injectedSystemHashes: string[];
  /** 该会话累计完成的回合数。 */
  totalTurns: number;
  /** 距上次全量注入（含防遗忘刷新）经过的回合数。 */
  turnsSinceRefresh: number;
  /** 最近一次模式 A 全量注入对应的回合号。 */
  lastFullInjectTurn: number;
  /** 最近一次 `PreInvocation` 上报的 transcript 步数锚点。 */
  lastInitialNumSteps: number;
  /**
   * 按层快照栈（自旧到新）。
   *
   * 缺省/空数组时按旧版扁平哈希逻辑处理；一旦非空，`injectedSystemHashes`
   * 必须严格等于各存活层 `addedSystemHashes` 的去重并集。
   */
  turnLayers?: TurnLayerSnapshot[];
  /**
   * 被中止回合的原始 `context.chat.length` 游标（Step 11.6）。
   *
   * 当回合在 `/v1/chat/completions` 之后、`/complete` 提交之前被中止时，
   * 酒馆可能已经写入用户消息与插件召回楼层，但 Bridge 没有对应层快照。
   * 下一次 `/prepare` 必须先把酒馆截断回该游标，避免半成品楼层残留。
   */
  pendingRollbackChatLength?: number;
  /**
   * `!sync` 标记：下一轮强制按 full 模式重新装配最新预设/角色卡/世界书。
   *
   * 绝不丢失 `turnLayers` 回退游标；下一轮 `/v1/chat/completions` 提交
   * 新层后必须清除该标记（省略或 false）。
   */
  forceFullNextTurn?: boolean;
  /** 失效绑定自动清理后待双向展示的一次性提示。 */
  staleBindingNotice?: StaleBindingNotice;
  /**
   * 该 AGY 会话当前绑定的对话标题（官方 `annotations.title` 优先，
   * 回落 `state.summary`）。
   *
   * 只用于展示（酒馆顶部状态条 tooltip 与浮窗面板），绝不参与任何绑定判定；
   * 读不到时保持缺省，前端优雅降级为只展示短 ID。
   */
  conversationTitle?: string;
  /**
   * 已完成自动改名的绑定键（`${characterName}::${chatId}`）。
   *
   * 用于保证「每个绑定关系只自动改名一次」：首次绑定 / 显式重绑到另一张
   * 角色卡时写入当前 chatKey，之后的聊天、心跳、重启都不会再次改名，
   * 绝不覆盖用户事后在 AGY / Remote 里手动设置的标题。
   */
  autoRenamedForChatKey?: string;
  /** ISO-8601 最近更新时间。 */
  updatedAt: string;
}

/** @deprecated Phase 2 起统一使用 {@link ConversationBridgeState}。 */
export type BridgeConversationState = ConversationBridgeState;

/* ------------------------------------------------------------------ *
 * Hook ↔ Bridge 协议
 * ------------------------------------------------------------------ */

/** PreInvocation Hook 上报给 Bridge 的请求。 */
export interface PrepareRequest {
  conversationId: string;
  lastUserInput: string;
  invocationNum: number;
  initialNumSteps: number;
  transcriptPath: string;
  /** 32 字节 hex 本机密钥。 */
  secret: string;
  /**
   * Hook 侧解析出的 `<PLUGIN_DATA>`（可选）。
   *
   * 仅用于判定「宿主机与容器挂载路径是否等价」：两者不等价时服务端把提示词
   * 分片改由 Hook 在宿主机落盘，避免把容器路径写进宿主机文件系统。
   */
  hookPluginDataDir?: string;
  /** Hook 侧解析出的中性溢出缓存根目录（可选；传入时统一由 Hook 在宿主机落盘）。 */
  hookOverflowCacheDir?: string;
  /** 官方对话标题（可选；缺失时请求体与旧版逐字节一致）。 */
  conversationTitle?: string;
  /** 标题来源：用户手动注解（`annotation`）/ 模型摘要（`summary`）/ 无。 */
  conversationTitleSource?: string;
  /** 官方是否已有用户手动写入的标题（为 true 时永不复写）。 */
  conversationHasAnnotation?: boolean;
  /**
   * 无头改名能力宣告（可选）。
   *
   * `hasLsEnv` 表示 Hook 进程是否具备官方 `ANTIGRAVITY_LS_ADDRESS` &
   * `ANTIGRAVITY_CSRF_TOKEN`；`scriptPath` 为固定改名脚本的绝对路径。
   */
  headlessRename?: { hasLsEnv: boolean; scriptPath?: string };
  /**
   * 并行 Swipe 重抽标记（Aux Pane 点 `>` 或「重新生成」时由 Launcher 透传）。
   *
   * 为 `'swipe'` 且酒馆末尾是助手楼层时：绝不删酒馆楼层，而是保留原版本
   * 为 `1/N`、新增并行槽位并触发酒馆原生 `Generate('swipe')`。
   */
  retryMode?: 'swipe';
  /** 可选：发送瞬间酒馆末尾助手楼层的总 swipe 数（用于 Case C 识别）。 */
  tailSwipeCount?: number;
  /** 可选：发送瞬间酒馆末尾助手楼层当前选中的 0-based swipe 索引。 */
  tailSwipeIndex?: number;
}

export type PrepareAction = 'passthrough' | 'inject' | 'block';

/** Bridge 返回给 PreInvocation Hook 的行动指令。 */
export interface PrepareResponse {
  action: PrepareAction;
  /** action=inject 时注入的系统消息文本。 */
  systemMessage?: string;
  /** action=block 时展示给用户的提示文案（严格纯文本，零 Token 渲染）。 */
  message?: string;
  /**
   * action=block 时的用户可见文案，供旧版 Hook 向后兼容。
   *
   * Step 12B 起与 `message` 一样只包含纯文本：绝不使用 `**`、Markdown 链接或
   * `sidecar://`，避免零 Token 明文渲染泄漏原始标记。
   */
  userMarkdown?: string;
  /** 本轮签发的一次性令牌（用于门禁 /v1/chat/completions）。 */
  turnToken?: string;
  /**
   * 容器分片落盘载荷（与 `systemMessage` 正交）。
   *
   * 只有当 Hook 上报的 `hookPluginDataDir` 与服务端 `pluginDataDir` 指向不同
   * 挂载路径（宿主机 ≠ 容器）时才下发：此时服务端不写本机磁盘，改由 Hook 在
   * 宿主机 `<PLUGIN_DATA>/prompt-overflow/<safeConvId>/` 落盘。
   */
  overflowChunks?: Array<{ fileName: string; content: string }>;
  /**
   * Launcher 尚未就绪时仍需补做的官方对话改名（Hook 兜底通道）。
   *
   * 只有当前绑定的 AGY 会话存在「待改名」内存标记时才下发；Hook 在自身
   * 环境存在官方 `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN` 时
   * 以 400ms 短超时调用 `UpdateConversation` 完成兜底，失败静默忽略。
   */
  pendingRenameTitle?: string;
  /** Step 2.4：服务端宣告该会话是否属于已开启的桥接会话（供 Hook 更新 hook-sessions.json）。 */
  bridgeSession?: boolean;
  /** Step 2.4：该会话是否处于不一致自动暂停态。 */
  pausedByMismatch?: boolean;
}

/* ------------------------------------------------------------------ *
 * Step 15：AGY 官方精确 Token 用量（Stop Hook /complete 上报）
 * ------------------------------------------------------------------ */

/**
 * 单回合官方精确 Token 用量（来自 AGY 官方 transcript，绝不自行估算）。
 *
 * 全部数值均为「该回合」口径，由 Stop Hook 从 transcript 逐条累加得出；
 * Bridge 只做防御性校验与展示，绝不再做任何二次推算。
 */
export interface TurnTokenUsage {
  /** 唯一可信来源标记（官方 transcript 解析）。 */
  source: 'official_transcript';
  /** 模型名（可选，<= 80 字符）。 */
  model?: string;
  /** 本回合 planner 步数。 */
  plannerSteps: number;
  /** 本回合输入 Token 总数（含缓存命中的输入）。 */
  inputTokens: number;
  /** 本回合缓存命中读取的 Token 数。 */
  cacheReadTokens: number;
  /** 本回合输出 Token 数。 */
  outputTokens: number;
  /** 本回合最后一次调用的上下文 Token 数（即最新上下文水位）。 */
  latestContextTokens: number;
  /** 缓存命中率百分比（0..100，保留 1 位小数）。 */
  cacheHitRatePercent: number;
}

/** 单会话累计 Token 摘要（Stop Hook 直接上报，或由回合用量增量累加）。 */
export interface ConversationTokenSummary {
  source: 'official_transcript';
  model?: string;
  /** 该会话累计 planner 步数。 */
  plannerSteps: number;
  /** 该会话累计输入 Token（含缓存命中的输入）。 */
  totalInputTokens: number;
  /** 该会话累计缓存命中读取的 Token。 */
  totalCacheReadTokens: number;
  /** 该会话累计输出 Token。 */
  totalOutputTokens: number;
  /** 最近一次调用的上下文 Token 水位。 */
  latestContextTokens: number;
  /** 会话级缓存命中率百分比（0..100，保留 1 位小数）。 */
  cacheHitRatePercent: number;
  /** ISO-8601 最近更新时间。 */
  updatedAt: string;
}

/** Stop Hook 上报给 Bridge 的完成态。 */
export interface CompleteRequest {
  conversationId: string;
  /** NO_TOOL_CALL | USER_CANCELED | ERROR | TERMINAL_CUSTOM_HOOK ... */
  terminationReason: string;
  /** 从 transcript_full.jsonl 还原的完整 AI 正文。 */
  assistantReply: string;
  /** 该回复对应的 transcript step_index。 */
  stepIndex: number;
  secret: string;
  /** Step 15：本回合官方精确 Token 用量（可选，缺失时不影响主链路）。 */
  tokenUsage?: TurnTokenUsage;
  /** Step 15：该会话当前累计 Token 摘要（可选，优先于回合用量）。 */
  conversationTokens?: ConversationTokenSummary;
  /** Step 2.3：本轮一次性令牌（用于 /complete 严格幂等去重）。 */
  turnToken?: string;
  /**
   * 本轮在官方 transcript 中真实落盘的起始 `step_index`（Stop Hook 实测）。
   *
   * 当用户在 AGY 对话区手动撤回后再从 Aux Pane 续聊/重抽时，`/prepare` 阶段
   * 读到的磁盘步数可能滞后；`/complete` 用该值校准栈顶层 `initialNumSteps`，
   * 确保后续任意深度撤回锚点保持准确。
   */
  turnStartStepIndex?: number;
}

/** Bridge 返回给 Stop Hook 的确认结果。 */
export interface CompleteResponse {
  ok: boolean;
  /** 本次回复对应的酒馆消息序号（用于 UI 侧定位）。 */
  messageIndex?: number;
  /** 失败时的可读原因。 */
  error?: string;
  /**
   * Step 12B-InitModes：本回合被完整跳过（`!initp` 的一次性面板 pill 回复）。
   *
   * `skipped=true` 时 Bridge 未向 SillyTavern 推送任何消息、未新增层快照，
   * Stop Hook 只需静默退出。
   */
  skipped?: boolean;
  /** 跳过原因（当前为 `initp_pane_prompt`）。 */
  reason?: string;
  /** Step 2.3：命中已结算 turnToken 的幂等重复提交。 */
  duplicate?: boolean;
}

/** PreToolUse Hook 上报给 Bridge 的工具校验请求。 */
export interface ToolCheckRequest {
  conversationId: string;
  toolName: string;
  secret: string;
}

/** PreToolUse 决策：放行（空 stdout）或拦截（deny）。 */
export interface ToolCheckResponse {
  decision: 'allow' | 'deny';
  reason?: string;
}

/* ------------------------------------------------------------------ *
 * Bridge Server ↔ UI Extension（同源 SSE + HTTP POST）
 * ------------------------------------------------------------------ */

/** Bridge 推送给前端扩展的 SSE 事件名。 */
export type BridgeSseEventType =
  | 'HELLO'
  | 'PREPARE_TURN'
  | 'TURN_COMPLETED'
  | 'TURN_ABORTED'
  | 'STATUS_UPDATE'
  | 'BACKGROUND_LLM_REJECTED';

/**
 * `BACKGROUND_LLM_REJECTED` 载荷（红线 #4 UX）。
 *
 * 酒馆后台扩展（自动总结 / 自动翻译 / 数据库提取等）在非对话回合静默调用
 * 主 API 时，Bridge 仍严格返回 HTTP 400，并通过 SSE 以 60 秒冷却节流通知前端。
 */
export interface BackgroundLlmRejectedPayload {
  reason: string;
  statusCode: number;
  path?: string;
  cooldownMs: number;
  rejectedCount: number;
  message: string;
}

/** SSE 事件统一包裹结构（`event:` 名即 type，`data:` 为 JSON）。 */
export interface BridgeSseEvent<T = unknown> {
  type: BridgeSseEventType;
  /** 自增事件 ID，用于断线续传（Last-Event-ID）。 */
  eventId: number;
  /** ISO-8601 时间戳。 */
  ts: string;
  payload: T;
}

/** PREPARE_TURN 载荷：要求前端写入用户消息并发起原生 Generate。 */
export interface PrepareTurnPayload {
  conversationId: string;
  userInput: string;
  turnToken: string;
  /** 全量重建（模式 A）或增量（模式 B/C）。 */
  mode: 'full' | 'incremental' | 'rewind';
  /**
   * 回退目标：浏览器 `context.chat` 的**原始**长度游标。
   *
   * 仅当 Antigravity 侧发生层回退（或上一回合被中止）时下发：UI 扩展在写入
   * 新用户消息之前把 `context.chat` 直接 `splice` 到该长度。该值是 1-to-N
   * 插件楼层（数据库召回等）也完全兼容的真实游标，绝不按非 system 对话数换算。
   * 缺省 / 非有限值表示本轮不回退。
   */
  rollbackToChatLength?: number;
  /** 本轮回退弹出的层数（诊断用）。 */
  poppedLayers?: number;
  /**
   * 为 true 时前端不向 `#send_textarea` 注入 `userInput`，
   * 直接以当前 `chat[]` 尾部触发原生 Generate（直发型卡片 `!go` 接力）。
   */
  triggerOnly?: boolean;
  /**
   * 生成模式：缺省 / `'normal'` 为普通发送；`'swipe'` 为酒馆并行重抽（保留现有
   * `swipes` 历史并新增并行槽位，调用 `context.generate('swipe')`，绝不删楼）。
   */
  generateMode?: 'normal' | 'swipe';
}

/* ------------------------------------------------------------------ *
 * 人物卡意图暂存（`!go` 接力）
 * ------------------------------------------------------------------ */

/** 人物卡意图类型：写入输入框草稿 / 直发原生 Generate。 */
export type PendingCardActionKind = 'textarea' | 'trigger';

/** 意图捕获来源（仅用于诊断，绝不携带正文日志）。 */
export type PendingCardActionSource =
  | 'input'
  | 'send_intercept'
  | 'background_reject';

/**
 * 内存中暂存的人物卡操作意图（绝不落盘、绝不写入 runtime.json）。
 *
 * 前端在劫持输入框 / 拦截发送 / 检测到直发型卡片时通过回环
 * `POST /ui/pending-card-action` 上报；用户在 AGY 输入框发送 `!go` 后由
 * 协调器消费并接力生成。
 */
export interface PendingCardAction {
  kind: PendingCardActionKind;
  source: PendingCardActionSource;
  /** 捕获到的草稿正文；`trigger` 直发型通常为空字符串。 */
  text: string;
  /** 捕获时刻（毫秒时间戳）。 */
  capturedAt: number;
}

/** TURN_COMPLETED 载荷：把 Antigravity 的完整回复推回酒馆。 */
export interface TurnCompletedPayload {
  conversationId: string;
  assistantReply: string;
  stepIndex: number;
  /** 本轮执行面板的聊天 ID（供其它面板按需刷新）。 */
  chatId?: string;
  /** 本轮执行面板的角色名（chatId 缺失时的兜底判断）。 */
  characterName?: string;
  /**
   * 是否为「断联恢复」补推（阶段 ②）。
   *
   * 为 true 表示这不是一次常规回合完成，而是前端错失写回后由 Bridge 重新
   * 补推的历史回复：前端必须走对账补写路径（而不是当作新回合），并在写回
   * 完成后回传 ACK。
   */
  pendingRecovery?: boolean;
}

/** UI 写回确认（POST /ui/writeback-ack，阶段 ②）。 */
export interface WritebackAckPayload {
  /** 归属的 Antigravity 会话 ID（必填）。 */
  conversationId: string;
  /** 可选：本轮一次性令牌，命中时按令牌二次校验。 */
  turnToken?: string;
  /** 可选：写回完成后浏览器 context.chat 的真实长度。 */
  chatLengthAfter?: number;
  /** 可选：上报面板的 clientId（仅诊断用）。 */
  clientId?: string;
}

/** TURN_ABORTED 载荷：通知前端撤回占位并停止生成。 */
export interface TurnAbortedPayload {
  conversationId: string;
  reason: string;
}

/**
 * 酒馆当前打开的酒馆聊天对应的反向绑定归属摘要（Step 13D）。
 *
 * - `none`：酒馆停在欢迎页或尚未观测到已打开的聊天；
 * - `unbound`：酒馆当前聊天尚未被任何会话绑定；
 * - `matched_current`：酒馆当前聊天正绑定在当前活跃会话上；
 * - `bound_other`：酒馆当前聊天已被其他会话绑定，与当前活跃会话不一致。
 */
export type ReverseChatBindingStatus =
  | 'none'
  | 'unbound'
  | 'matched_current'
  | 'bound_other';

/** 酒馆当前聊天的反向绑定归属摘要（Step 13D）。 */
export interface CurrentChatBindingSummary {
  status: ReverseChatBindingStatus;
  /** 当前活跃会话完整 ID（前端 tooltip 截取前 8 位展示）。 */
  currentConversationId?: string;
  /** 绑定了酒馆当前聊天的其他会话完整 ID 列表（按 updatedAt 降序）。 */
  otherConversationIds?: string[];
  /** 绑定了酒馆当前聊天的其他会话总数。 */
  otherCount?: number;
}

/**
 * STATUS_UPDATE 载荷：会话开关与层栈水位指标。
 *
 * `layerCount` / `lastMode` / `forceFullNextTurn` / `waterlineThreshold`
 * 供酒馆顶部状态条实时展示当前会话的同步进度（Step 12B）。
 */
export interface StatusUpdatePayload {
  enabled: boolean;
  conversationEnabled?: boolean;
  conversationId?: string;
  /** 仅服务端显式重绑（!init / !on）时下发。 */
  boundConversationId?: string;
  topLevelEnabled?: boolean;
  uiOnline?: boolean;
  activeTurnState?: 'idle' | 'awaiting_prompt' | 'awaiting_completion';
  /** 当前活跃 Antigravity 会话 ID（Step 13B 双向绑定）。 */
  activeConversationId?: string;
  /**
   * Antigravity 侧是否正处于 `leaving` 会话切换过渡窗（Step 13C）。
   *
   * 旧会话已离开、新 `GET` 尚未到达时，独立窗口据此展示「同步 Antigravity 会话中…」
   * 而不是误报「Antigravity 未选中对话」。
   */
  switchingLeft?: boolean;
  /** 当前活跃 Antigravity 会话已绑定的酒馆角色名。 */
  boundCharacterName?: string;
  /** 当前活跃 Antigravity 会话已绑定的酒馆聊天 ID。 */
  boundChatId?: string;
  /** Step 13D：酒馆当前打开聊天的反向绑定归属摘要。 */
  currentChatBinding?: CurrentChatBindingSummary;
  /** 是否因左右会话不一致被自动暂停。 */
  pausedByMismatch?: boolean;
  /** 不一致暂停原因（纯文本，供 UI 展示）。 */
  mismatchReason?: string;
  /** 酒馆当前角色名（观测值，并非绑定值）。 */
  currentStCharacterName?: string;
  /** 酒馆当前聊天 ID（观测值，并非绑定值）。 */
  currentStChatId?: string;
  /** 当前会话层栈长度（`turnLayers.length`，旧状态回落 `totalTurns`）。 */
  layerCount?: number;
  /** 栈顶层的装配模式（无层时不传）。 */
  lastMode?: 'full' | 'incremental';
  /** 下一轮是否将强制全量重同步（`!sync` / 面板「🔄 重同步」）。 */
  forceFullNextTurn?: boolean;
  /** 温和水位提醒阈值（默认 30 层）。 */
  waterlineThreshold?: number;
  /** 本条状态快照实际归属的 AGY 会话 ID（供前端严格过滤，防止多会话串台）。 */
  payloadConversationId?: string;
  /** 失效绑定自动清理后的酒馆 UI 侧一次性提示（按 clearedAt 去重）。 */
  staleBindingNotice?: StaleBindingNotice;
  /**
   * 当前会话待触发的卡片暂存快照（只读回显，绝不含 `!go` 后的补充文本）。
   *
   * 中途停止 / 取消未落层后自动恢复时会随状态一起下发，酒馆底部输入区的捕获条
   * 据此可以立刻重新亮起；没有暂存时省略该字段。
   */
  pendingCardAction?: PendingCardAction;
  /**
   * 当前绑定的 AGY 对话标题（官方 `annotations.title` / `state.summary`）。
   *
   * 只用于展示：未绑定或读不到标题时为空串，前端优雅降级为只展示短 ID。
   */
  boundConversationTitle?: string;
  /**
   * 本份快照是否来自局域网远程客户端视角。
   *
   * 为 true 时前端必须完全屏蔽「此聊天已绑其他 AGY」「未选中 AGY 对话」等
   * 本机专属提示，只按该远程客户端当前打开的酒馆聊天展示绑定状态。
   */
  remoteLan?: boolean;
  /** Step 2.2：通用预约开档槽位（Arm Next Session），未预约或过期时为 null。 */
  pendingBind?: PendingBindSlot | null;
  /**
   * 全局记住的默认模型 ID（`''` 表示跟随 Antigravity 默认）。
   *
   * 新建会话时该模型会被透传给 `CreateConversation` 锁定模型与思考强度。
   */
  selectedModel?: string;
  /**
   * 当前运行形态是否支持「新建会话」。
   *
   * 桌面 Launcher 代理可用或 CLI `cli-ls-creds.json` 有效时为 `true`；
   * 两条通道都不可用时前端必须禁用「✨ 换新会话」，绝不假性放行。
   */
  canCreateConversation?: boolean;
  /**
   * 当前 Bridge 引擎模式（可选，缺省按 `safe` 处理）。
   *
   * 旧版服务端绝不下发该字段，前端据此保持现有安全模式 UI 分支。
   */
  engineMode?: BridgeEngineMode;
  /** ACP 子进程当前是否已连接（可选；安全模式下省略或恒为 `false`）。 */
  acpConnected?: boolean;
  /** 当前 ACP 会话 ID（可选；无会话或安全模式下为 `null` / 省略）。 */
  acpSessionId?: string | null;
  /** 最近一次 ACP 调用的官方 Token 用量（可选；无数据时为 `null` / 省略）。 */
  lastUsage?: AcpUsageStats | null;
  /** 最近一次 ACP 上下文窗口占用（可选；无数据时为 `null` / 省略）。 */
  contextUsage?: AcpContextUsage | null;
  /** 最近一次 ACP 上下文窗口分段构成（可选；无数据时为 `null` / 省略）。 */
  contextBreakdown?: AcpContextBreakdown | null;
  /** 状态栏「缓存命中率」悬浮卡片的本地账本总览（纯缓存聚合，绝不触发轮询）。 */
  usageOverview?: AcpUsageOverview | null;
  /** 最近一次已缓存的官方剩余额度快照（纯缓存透传，绝不触发轮询）。 */
  officialQuota?: OfficialQuotaSnapshot | null;
  /** 当前环境是否支持通过本机 Launcher 一键重启服务。 */
  canRestartService?: boolean;
  /** 当前 ACP 会话保鲜策略（可选；旧版服务端省略时前端按 `sticky` 处理）。 */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 当前待处理的会话保鲜提醒（可选；无提醒时为 `null` / 省略）。 */
  sessionRefreshHint?: AcpSessionRefreshHint | null;
  /** 当前长对话预设保活配置（可选；省略时前端按默认 `off` 处理）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /** 方案 C 缓存保鲜估算（可选；无数据时为 `null` / 省略）。 */
  cacheFreshness?: AcpCacheFreshnessInfo | null;
  /**
   * 当前活跃 `chatKey` 是否已预约「下一轮立刻保活」（可选；缺省等同 `false`）。
   *
   * 纯内存一次性预约：`true` 表示下一轮增量发送会无视 `intervalTurns` 立刻刷新
   * 一次保活分段，并在成功提交基线后自动消费归零；取消 / 报错中止时保留。
   * 该预约**绝不落盘**，也绝不触发任何后台静默发送。
   */
  keepAlivePendingOnce?: boolean;
}

/** Step 2.2：一次性预约开档槽位（5 分钟 TTL，仅认领 initialNumSteps <= 1 的新会话）。 */
export interface PendingBindSlot {
  /** 目标酒馆聊天 ID。 */
  chatId: string;
  /** 目标酒馆角色名。 */
  charName: string;
  /** 预约创建时间戳（毫秒）。 */
  createdAt: number;
  /** 预约过期时间戳（毫秒）。 */
  expiresAt: number;
}

/**
 * 状态快照载荷历史命名别名（Step 13C）。
 *
 * 与 {@link StatusUpdatePayload} 完全一致，供旧文档 / 调用方按
 * `BridgeStatusPayload` 引用时保持类型兼容。
 */
export type BridgeStatusPayload = StatusUpdatePayload;

/** UI 心跳（UI → Bridge，HTTP POST JSON）。 */
export interface UiHeartbeatPayload {
  conversationId?: string;
  /** 该面板是否由宿主 iframe URL 显式绑定 conversationId。 */
  hostBound?: boolean;
  /** 当前角色卡名称（用于持久化会话绑定）。 */
  characterName?: string;
  /** 当前聊天记录 ID（用于持久化会话绑定）。 */
  chatId?: string;
  /** 当前角色卡头像（用于重开面板恢复的兜底身份）。 */
  avatar?: string;
  /** 当前面板是否已打开角色/群聊。 */
  hasOpenChat?: boolean;
  /** 当前面板是否可见。 */
  visible?: boolean;
  /** 当前 `context.chat` 的原始长度（层回退 / 滑动窗口免疫兜底）。 */
  chatLength?: number;
  /** 最近一次确认收到的事件 ID。 */
  lastEventId?: number;
  /** 当前是否正在生成。 */
  generating?: boolean;
  /** ST 是否已通过 Connect 探测连上 Bridge API。 */
  apiConnected?: boolean;
  /** 末尾非 system 消息是否为助手楼层（并行 Swipe 与 Case C 判定依据）。 */
  tailIsAssistant?: boolean;
  /** 末尾助手楼层当前的并行 swipe 总数（无或非助手时省略 / 0）。 */
  tailSwipeCount?: number;
  /** 末尾助手楼层当前选中的 0-based `swipe_id`（无或非助手时省略 / 0）。 */
  tailSwipeIndex?: number;
  /**
   * 当前面板是否为独立 Edge/PWA 窗口（Step 13B）。
   *
   * 独立窗口可在 Antigravity 切换会话后直接服务当前活跃会话，即使连接时的 URL hash
   * 仍是旧会话 ID；内置 Aux Pane 的 `hostBound` 精确匹配优先级不受影响。
   */
  standaloneWindow?: boolean;
  /**
   * 酒馆前端是否已完成冷启动初始化（Step 16 稳定性修复）。
   *
   * - 缺省（旧客户端 / 旧服务端）或 `true`：视为已就绪，服务端照常执行
   *   绑定一致性对账（玩家真正手动退出聊天 / 切换角色时仍毫秒级精准暂停）；
   * - 显式 `false`：SillyTavern 刚被热重启（冷启动），前端仍可能在加载页
   *   或欢迎页，此时的心跳绝不能触发 `right_switch` 误暂停。
   *
   * 现场证据：热重启后 UI 扩展比 SillyTavern `APP_READY` 早约 900ms 发出
   * 首条空心跳（`current=(unbound)`），服务端立即把 `enabled=true` 的会话
   * 改成 `enabled=false, pausedByMismatch=true`，页面停在欢迎页并跳过自动恢复。
   */
  appReady?: boolean;
}

/** UI 总开关消息（UI → Bridge）。 */
export interface UiTogglePayload {
  enabled: boolean;
  /** 按 Antigravity 会话隔离开关；缺省时回退到协调器当前活跃会话。 */
  conversationId?: string;
  /** 上报来源面板（仅日志/诊断用）。 */
  clientId?: string;
  /** 用户手动点开：按酒馆当前聊天显式重绑（Step 13B）。 */
  forceRebind?: boolean;
  /** 酒馆当前角色名（显式重绑时优先于在线 UI 上报值）。 */
  characterName?: string;
  /** 酒馆当前聊天记录 ID（显式重绑时优先于在线 UI 上报值）。 */
  chatId?: string;
  /** 酒馆当前角色卡头像（重绑兜底身份）。 */
  avatar?: string;
}

/** 酒馆界面「🔄 重同步」请求（UI → Bridge，`POST /ui/sync`）。 */
export interface UiSyncPayload {
  conversationId?: string;
  clientId?: string;
}

/** 酒馆界面「🔄 重同步」响应。 */
export interface UiSyncResponse {
  ok: boolean;
  conversationId?: string;
  layerCount?: number;
  forceFullNextTurn?: boolean;
  message: string;
  error?: string;
}

/** UI 上报的生成错误（UI → Bridge）。 */
export interface UiTurnErrorPayload {
  conversationId: string;
  message: string;
  /** 是否可重试。 */
  retryable?: boolean;
}

/* ------------------------------------------------------------------ *
 * OpenAI 兼容最小聊天补全类型
 * ------------------------------------------------------------------ */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
}

/** 酒馆前端发往 Bridge 的最小聊天补全请求（仅取契约必需字段）。 */
export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  /** 由外层门禁校验的一次性 turnToken。 */
  turn_token?: string;
}

/** 非流式响应体（流式时走 SSE delta）。 */
export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: ChatMessage;
    finish_reason: string;
  }>;
}

/* ------------------------------------------------------------------ *
 * Step 15：Bridge 调试遥测（分段耗时 / Diff 省流 / 溢出 / Token / 事件流）
 * ------------------------------------------------------------------ */

/** 单回合最终结果分类（诊断用，绝不含正文）。 */
export type TurnDebugOutcome =
  | 'ok'
  | 'canceled'
  | 'error'
  | 'timeout'
  | 'aborted'
  | 'skipped';

/** 回合触发来源（诊断用）。 */
export type TurnTriggerSource = 'normal' | 'card_go' | 'retry' | 'sync';

/**
 * 单回合调试记录（内存环形缓冲，上限 100 条）。
 *
 * 红线：绝不包含用户输入、模型回复正文、角色设定、密钥或任何完整令牌；
 * 只允许耗时、字节数、计数、短 ID、模式与结局分类。
 */
export interface TurnDebugRecord {
  /** 自增记录号（Bridge 进程内单调递增）。 */
  id: number;
  conversationId: string;
  shortConversationId: string;
  characterName?: string;
  chatId?: string;
  triggerSource: TurnTriggerSource;
  mode?: 'full' | 'incremental' | 'rewind';
  outcome: TurnDebugOutcome;
  errorReason?: string;
  /** 回合开始（`/prepare` 分配活跃槽位）的毫秒时间戳。 */
  startedAt: number;
  startedAtIso: string;
  /** 准备 / 装配耗时（`promptReceivedAt - startedAt`）。 */
  prepareMs: number | null;
  /** 模型生成耗时（`completeReceivedAt - promptReceivedAt`）。 */
  modelMs: number | null;
  /** 回写耗时（`writebackDoneAt - completeReceivedAt`）。 */
  writebackMs: number | null;
  /** 总耗时（`now - startedAt`）。 */
  totalMs: number;
  /** 酒馆本轮传入的消息条数。 */
  rawMessageCount?: number;
  /** 酒馆原始提示词 UTF-8 字节数。 */
  rawPromptBytes?: number;
  /** 最终注入的 `systemMessage` UTF-8 字节数。 */
  injectedPromptBytes?: number;
  /** Diff 省流百分比（0..100，保留 1 位小数）。 */
  savedBytesPercent?: number;
  /** 本轮新增注入的 system 段落数。 */
  addedSystemBlocks?: number;
  /** 本轮跳过的既有 system 段落数。 */
  skippedSystemBlocks?: number;
  /** 提示词溢出分片总数（未溢出为 0）。 */
  overflowChunkCount?: number;
  /** 溢出时内联字节数。 */
  overflowInlineBytes?: number;
  /** 溢出前提示词总字节数。 */
  overflowTotalBytes?: number;
  /** 本轮已被 `PreToolUse` 放行读取的溢出分片数。 */
  overflowChunksRead?: number;
  /** 回复字符数。 */
  replyChars?: number;
  /** 回复 UTF-8 字节数。 */
  replyBytes?: number;
  /** 回复对应的酒馆消息序号。 */
  messageIndex?: number;
  /** 回合开始前的酒馆 `context.chat.length`。 */
  stChatLengthBefore?: number;
  /** 回合完成后的酒馆 `context.chat.length`（可被追踪回填）。 */
  stChatLengthAfter?: number;
  /** 本轮要求酒馆回退到的聊天长度游标。 */
  rollbackToChatLength?: number;
  /** 本轮回退弹出的层数。 */
  poppedLayers?: number;
  /** 官方精确 Token 用量（Stop Hook 上报）。 */
  tokenUsage?: TurnTokenUsage;
}

/** 调试事件级别。 */
export type DebugEventLevel = 'info' | 'warn' | 'error';

/** 调试事件类别。 */
export type DebugEventCategory =
  | 'turn'
  | 'gate'
  | 'binding'
  | 'client'
  | 'command'
  | 'overflow'
  | 'system';

/**
 * 结构化桥接事件（内存环形缓冲，上限 300 条）。
 *
 * `summary` / `details` 必须经过脱敏：绝不允许出现密钥、令牌、正文或用户输入。
 */
export interface BridgeDebugEvent {
  /** 自增事件号（Bridge 进程内单调递增）。 */
  id: number;
  /** ISO-8601 时间戳。 */
  ts: string;
  /** 毫秒时间戳。 */
  at: number;
  level: DebugEventLevel;
  category: DebugEventCategory;
  /** 稳定事件名（如 `background_llm_rejected`）。 */
  event: string;
  conversationId?: string;
  shortConversationId?: string;
  summary: string;
  details?: Record<string, string | number | boolean | null>;
}

/** 调试快照中的在线客户端摘要（`clientId` 已截短为 8 位）。 */
export interface DebugClientSummary {
  clientId: string;
  conversationId?: string;
  hostKind?: 'panel' | 'external' | 'unknown';
  isLeader: boolean;
  visible?: boolean;
  characterName?: string;
  chatId?: string;
}

/** 调试快照中的会话摘要。 */
export interface DebugConversationSummary {
  conversationId: string;
  shortConversationId: string;
  enabled: boolean;
  pausedByMismatch: boolean;
  characterName?: string;
  chatId?: string;
  totalTurns: number;
  layerCount: number;
  layerWaterline: number;
  forceFullNextTurn: boolean;
  tokenSummary?: ConversationTokenSummary;
  updatedAt?: string;
}

/** `GET /debug/telemetry` 的完整遥测快照。 */
export interface DebugTelemetrySnapshot {
  generatedAt: string;
  uptimeMs: number;
  activeAgyConversationId: string;
  activeTurnState: 'idle' | 'awaiting_prompt' | 'awaiting_completion';
  activeTurnConversationId?: string;
  activeTurnElapsedMs?: number;
  backgroundRejectedTotal: number;
  clients: DebugClientSummary[];
  conversations: DebugConversationSummary[];
  turns: TurnDebugRecord[];
  events: BridgeDebugEvent[];
}

/* ------------------------------------------------------------------ *
 * 控制中心「诊断日志」契约（W5：默认关闭的 Debug 详细诊断日志）
 * ------------------------------------------------------------------ */

/**
 * 诊断日志级别。
 *
 * `debug` 级别**只在用户显式开启「Debug 详细诊断日志」时**才会出现；开关
 * 默认恒为关闭，因此常规运行下日志环缓冲里绝不会出现任何 `debug` 条目。
 */
export type AcpDiagnosticLevel = 'debug' | 'info' | 'warn' | 'error';

/** 诊断日志分类（决定控制台紧凑分类标签文案）。 */
export type AcpDiagnosticCategory =
  | 'turn'
  | 'diff'
  | 'session'
  | 'quota'
  | 'auth'
  | 'guard'
  | 'error'
  | 'system';

/**
 * 单条诊断日志（**服务端已完成严格脱敏**，前端只做展示与复制）。
 *
 * 红线：绝不包含用户 / 角色对话正文、系统提示词、自定义保活词、Bearer /
 * Bridge 密钥、CSRF Token、OAuth 凭据或本机用户目录绝对路径。
 */
export interface AcpDiagnosticEntry {
  /** 进程内单调递增序号。 */
  id: number;
  /** 毫秒时间戳。 */
  ts: number;
  level: AcpDiagnosticLevel;
  category: AcpDiagnosticCategory;
  /** 脱敏后的简短可读中文摘要。 */
  summary: string;
  /** 具体上游错误代码（非报错条目省略）。 */
  errorCode?: string;
  /** 该错误代码可能代表的中文含义（服务端内置词典）。 */
  errorExplanation?: string;
  /** 可选脱敏结构化标量参数（如 model / httpStatus / rpcCode / ttftMs）。 */
  meta?: Record<string, string | number | boolean>;
}

/**
 * `GET /ui/acp/logs` 响应体。
 *
 * 全部字段向后兼容：旧客户端忽略 `debugEnabled` 即可；旧服务端不下发该字段时
 * 前端必须按 `false`（开关关闭）处理。
 */
export interface AcpDiagnosticLogResponse {
  ok: boolean;
  /** 按级别过滤后的条目总数（可能大于 `entries.length`）。 */
  total: number;
  entries: AcpDiagnosticEntry[];
  /**
   * 「Debug 详细诊断日志」开关的**当前**状态（纯内存，进程重启后恒为 `false`）。
   *
   * 缺省（旧服务端）一律按 `false` 处理。
   */
  debugEnabled?: boolean;
}

/** `POST /ui/acp/logs/clear` 响应体。 */
export interface AcpDiagnosticLogClearResponse {
  ok: boolean;
  /** 本次实际清空的条目数（幂等，重复调用为 0）。 */
  cleared: number;
  /** 清空**不改变**开关状态：如实回显当前 Debug 开关。 */
  debugEnabled?: boolean;
}

/** `POST /ui/acp/logs/debug` 请求体。 */
export interface AcpDiagnosticDebugToggleRequest {
  /** `true` = 开启详细诊断日志；`false` = 立刻关闭并停止记录。 */
  enabled: boolean;
}

/** `POST /ui/acp/logs/debug` 响应体。 */
export interface AcpDiagnosticDebugToggleResponse {
  ok: boolean;
  /** 切换**之后**的真实开关状态（失败时为切换前的状态）。 */
  debugEnabled: boolean;
  /** 失败时的简短中文原因（成功时省略）。 */
  error?: string;
}

/* ------------------------------------------------------------------ *
 * ACP 三层提示词编排（共享核心引擎：类型与常量的统一出口）
 *
 * 具体编译 / 解析 / 规范化纯函数位于 `./prompt-layers.ts`，前后端均可直接
 * 从本文件导入相关类型与常量，避免出现两套重复契约。
 * ------------------------------------------------------------------ */

export {
  AGENTS_MD_MAX_BYTES,
  TAIL_INTERVAL_DEFAULT,
  TAIL_INTERVAL_MAX,
  TAIL_INTERVAL_MIN,
} from './prompt-layers.js';

export type {
  AcpPromptLayersApiPayload,
  AcpPromptLayersChatOverride,
  AcpPromptLayersChatOverrideRequest,
  AcpPromptLayersChatScopeOption,
  AcpPromptLayersCompiledInfo,
  AcpPromptLayersConfig,
  AcpPromptLayersRawInputs,
  PromptHeadParseResult,
  PromptLayerItem,
  PromptLayerSection,
  PromptLayersCompiledSections,
  PromptLayersScope,
  PromptLayersValidationResult,
  PromptTailParseResult,
  RawPassthroughBlock,
  RawUnrecognizedInfo,
  SaveAcpPromptLayersRequest,
  TailPromptRef,
  TailRefSource,
  TailRefStyle,
  TailTriggerMode,
} from './prompt-layers.js';


