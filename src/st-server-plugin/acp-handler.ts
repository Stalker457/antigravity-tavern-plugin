/**
 * ACP 正向真流式引擎（`engineMode = 'acp'`）。
 *
 * 职责（严格限定在 `src/st-server-plugin/` 内部，零第三方依赖）：
 * 1. **人类意图合规门禁**：`POST /ui/human-intent` 签发「单次有效、TTL 20 秒、
 *    256-bit 随机」的一次性密签，并把明文 `ticketToken` 原样回给**签发它的那个
 *    前端**；`quiet` / `dry_run` 只登记 3 秒短期拒绝标记，**绝不签票**
 *    （后台扩展 0ms 拒绝）；
 * 2. **正向白名单 + 逐包密签**：`/v1/chat/completions` 在 ACP 模式下**只认**
 *    请求头 `X-Agy-Turn-Ticket`（{@link ACP_TURN_TICKET_HEADER}），并按
 *    {@link HumanIntentGate.acquireByToken} 精确查表核销。**已彻底废除无记名
 *    公共票池与 180ms 盲等宽限期**：没有合法密签一律 0ms HTTP 403 +
 *    `background_extension_blocked`，绝不当后台推理代理，也绝不抢走他人的票；
 * 3. **Diff 增量装配**：复用 `prompt-flattener.ts` + `diff-engine.ts` 的
 *    `computeContextDiff` 口径（首轮全量 / 增量 Delta / 撤回软修正），
 *    ACP 实测支持 65KB+ 直发，**绝不触发 46KB 临时文件落盘**；
 * 4. **OpenAI 标准 SSE**：`reasoning_content`（思维链）+ `content`（正文）增量、
 *    首包 `role: 'assistant'`、首包前 10 秒一行 `: keepalive` 注释、结束包 +
 *    `[DONE]`，每帧写完立即 `res.flush?.()` 防 compression 中间件缓冲；
 * 5. **取消**：`AbortController` 只绑定 `res.on('close')` 且严格判断
 *    `res.writableEnded !== true`（**绝不**监听 `req.on('close')`，绝不把
 *    `res.destroyed` 当作正常收尾），用户点 ST 停止即 `session/cancel`；
 * 6. **基线与状态**：仅当回复非空且非异常中止时提交本轮 Diff 基线，并推送
 *    `STATUS_UPDATE`（缓存命中率 / 绑定的 `acpSessionId`）；`inFlight` 增减
 *    前后都广播一次，前端可实时显示 / 收起「ACP 生成中」。
 * 7. **基线跨进程存活**：Diff 基线连同 `acpSessionId` 原子落盘到
 *    `<dataDir>/acp-diff-state.json`。ST 重启后若成功 `session/resume`
 *    （同一 `sessionId`、`recreated: false`），必须继续走**增量** Diff，
 *    绝不再把 15K+ Token 的静态预设 / 角色卡 / 历史整包重灌一遍。
 *
 * 红线：绝不记录密钥、令牌或用户对话正文；所有失败一律降级为可读错误，
 * 绝不让异常穿透到宿主路由。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from '../shared/atomic-fs.js';
import { sanitizePromptSourceHints } from '../shared/protocol.js';
import { LOCAL_NODE_ID } from '../shared/remote-node-protocol.js';
import {
  ACP_AGENTS_MD_FILE_NAME,
  ACP_ERROR_INLINE_UPSTREAM,
  AcpProtocolError,
  DEFAULT_ACP_MODEL_ID,
  clearTailDispatch,
  createInlineUpstreamWarningStreamBuffer,
  detectInlineUpstreamErrorCode,
  normalizeAcpContextUsage,
  syncWorkspaceAgentsMd,
  writeTailDispatch,
  type AcpDriverStatus,
  type AcpModelInfo,
  type AcpPromptResult,
  type AcpSessionStatus,
  type AcpUsageStats,
  type AcpEnsureSessionOptions,
  type AcpEnsureSessionResult,
  type NarrativeToolGuardrailMode,
} from '../acp-driver/index.js';
import {
  TAIL_INTERVAL_DEFAULT,
  TAIL_INTERVAL_MAX,
  TAIL_INTERVAL_MIN,
  getEnabledToolPrompts,
  resolveToolPromptMode,
  resolveToolPromptReadPolicy,
  type AcpPromptLayersConfig,
  type PromptLayersCompiledSections,
} from '../shared/prompt-layers.js';
import type {
  AcpAutoRefreshConfig,
  AcpCacheFreshnessInfo,
  AcpContextBreakdown,
  AcpKeepAliveConfig,
  AcpSessionPolicy,
  AcpSessionRefreshHint,
  AcpSessionRefreshReason,
  AcpUsageOverview,
  AcpUsageStats as ProtocolUsageStats,
  BridgeEngineMode,
  ChatMessage,
  ConversationBridgeState,
  PresetSnapshot,
  PromptSourceHints,
  AcpVersionStatus,
  StatusUpdatePayload,
  AgyModelOption,
} from '../shared/protocol.js';
import {
  buildDiffPrompt,
  buildChatKey,
  buildLayerHistory,
  firstSwipeBaseline,
  precheckDialogueDepth,
  extractStaticPresetBlocksForKeepAlive,
  detectCorruptedFixedPrefixDuplication,
  normalizeBridgeState,
  normalizePresetSnapshot,
  type DiffPromptOptions,
  type DiffPromptResult,
} from './diff-engine.js';
import {
  escapeTavernTags,
  formatCoreReminder,
  formatPrefillHint,
  prepareTurn,
  type PreparedTurn,
  parsePromptMessages,
} from './prompt-flattener.js';
import {
  classifyAcpError,
  isAgyCliUpdateRequiredError,
  explainAcpErrorCode,
  type AcpDiagnosticDebugRecordInput,
  type AcpDiagnosticLog,
  type AcpDiagnosticLogRecordInput,
  type AcpErrorClassification,
  type AcpTurnErrorPayload,
} from './acp-diagnostic-log.js';
// 单轮 USER_INPUT 四级语义分片（纯 `node:*` 模块）：只在「整段文本已装配完成、
// 尚未写出 SSE 200 响应头」之间调用，既不改动 systemPrompt，也不触碰 Diff 基线。
import {
  ACP_PROMPT_TOO_LARGE_ERROR_CODE,
  ACP_PROMPT_TOO_LARGE_ERROR_TYPE,
  ACP_USER_INPUT_SAFE_CHUNK_BYTES,
  ACP_USER_INPUT_MAX_CHUNKS,
  planAcpPromptChunks,
  type AcpPromptChunkItem,
  type AcpPromptChunkedNotice,
  type AcpPromptChunkPlan,
} from './acp-prompt-chunker.js';
// 提示词检视器（纯 node:* 模块，绝不落盘任何 prompt / reply 正文）：
// 运行期只保留 RAM 环形缓冲，历史一律按需只读 agy acp 自己的 transcript。
import {
  AcpPromptTraceStore,
  enrichPromptsResponseWithLedger,
  type AcpPromptFocus,
  buildAcpPromptsResponse,
  countAcpTranscriptTurns,
  emptyAcpPromptsResponse,
  isValidAcpSessionId,
  createSentSegments,
  resolveAcpAppDataDir,
  resolveAcpTranscriptPath,
  type AcpPromptsResponse,
  type AcpPromptTurnTrace,
} from './acp-prompt-inspector.js';
import { estimatePromptTextTokens } from '../shared/token-estimator.js';
export { estimatePromptTextTokens };
// 账本由 Worker 2 落在 `./acp-usage-ledger.js`：这里只复用它的**脱敏纯函数**
// 与类型（运行时零副作用，绝不触发子进程与任何定时器），账本实例则由
// 控制器注入，便于单测替换成桩。
import {
  sanitizeChatLabel as sanitizeLedgerChatLabel,
  type AcpContextUsage,
  type AcpUsageLedger,
  type AcpLedgerChatIdentity,
  validIdentityPart,
} from './acp-usage-ledger.js';

export type { AcpContextUsage, AcpUsageLedger };

/* ------------------------------------------------------------------ *
 * 常量契约
 * ------------------------------------------------------------------ */

/** 单轮 USER_INPUT 体积守卫拒发时使用的 HTTP 状态码（OpenAI 兼容 400）。 */
export const ACP_PROMPT_TOO_LARGE_HTTP_STATUS = 400;

/** 取消占位结果（前置片被中断且驱动未回结果时的中性空回复）。 */
function buildCancelledPlaceholder(sessionId: string): AcpPromptResult {
  return {
    text: '',
    thought: '',
    stopReason: 'cancelled',
    sessionId,
    cancelled: true,
  };
}

/** 人类交互票据有效期：20 秒（单次有效）。 */
export const HUMAN_INTENT_TICKET_TTL_MS = 20_000;

/**
 * 一次性密签请求头（**小写读取名**）。
 *
 * 与 `src/st-ui-extension/acp-bootstrap.ts` 的 {@link ACP_TURN_TICKET_HEADER}
 * 逐字一致：前端在 `CHAT_COMPLETION_SETTINGS_READY` 现场签发一张票据并写进
 * 当次请求的 `custom_include_headers`，服务端只认这个头。
 */
export const ACP_TURN_TICKET_HEADER = 'x-agy-turn-ticket';

/** 一次性密签请求头（**写入 YAML 名**，与 SillyTavern 自定义头的大小写一致）。 */
export const ACP_TURN_TICKET_HEADER_NAME = 'X-Agy-Turn-Ticket';

/** 合法密签的形状（256-bit 十六进制 → 64 字符；放宽到 16~128 位兼容灰度）。 */
const TURN_TICKET_PATTERN = /^[a-f0-9]{16,128}$/i;

/** 短期拒绝标记窗口：3 秒内的后续请求一律直接判后台扩展。 */
export const HUMAN_INTENT_QUIET_WINDOW_MS = 3_000;

/**
 * 历史常量：无票据时最多异步等待人类意图的宽限期（毫秒）。
 *
 * **正向白名单 + 逐包密签升级后已彻底停用**：`/v1/chat/completions` 绝不再
 * 盲等任何票据，没有合法 `X-Agy-Turn-Ticket` 一律 0ms 拒绝。该常量仅为
 * 兼容既有外部引用而保留，门禁本体不再读取它。
 */
export const HUMAN_INTENT_GRACE_MS = 180;

/** 首包前的 SSE 保活间隔（毫秒）。 */
export const ACP_SSE_KEEPALIVE_MS = 10_000;

/** 拦截文案（与 UI 弹窗协议逐字一致）。 */
export const ACP_BACKGROUND_BLOCK_MESSAGE =
  '已拦截后台静默扩展请求：ACP 模式仅响应人类主动对话，严禁作为后台推理代理使用。';

/** 非流式 / 流式共用的稳定错误类型。 */
export const ACP_BACKGROUND_BLOCK_TYPE = 'background_extension_blocked';

/** ACP 模型列表探测的超时上限（毫秒）：兼容 NAS / 代理冷启动且不让 UI 无限阻塞。 */
export const ACP_MODELS_PROBE_TIMEOUT_MS = 15_000;

/**
 * SillyTavern Custom OpenAI 请求里恒定的桥接占位模型名。
 *
 * 与 `acp-mode-controller.ts` 的 `ACP_BRIDGE_MODEL` 逐字一致：它是 ST 侧
 * `Custom (OpenAI-compatible)` 端点写死的占位值，**绝不是合法 ACP 模型 ID**。
 * 一旦把它当 `requestedModel` 透传给 `agy acp`，`session/set_model` 会直接失败
 * （切换模型后 502、重启后 `session/resume` 必然失败重建），因此必须在引擎入口
 * 统一屏蔽，改用 `#agy-model-select` 里用户真正选中的全局模型。
 */
export const ACP_BRIDGE_PLACEHOLDER_MODEL = 'antigravity-gemini';

/**
 * 全部 ST/TT 桥接占位模型名集合（统一屏蔽，绝不透传给 `agy acp` 的 `session/set_model`）。
 *
 * - `'antigravity-gemini'`：当前 ST/TT 统一桥接占位名（`acp-mode-controller.ts` / `coordinator.ts` / `tt-bridge.ts`）；
 * - `'antigravity-bridge'`：历史版本兼容占位名（过渡期继续屏蔽，待旧版存量清零后移除）。
 */
const ACP_BRIDGE_PLACEHOLDER_MODELS = new Set<string>([
  ACP_BRIDGE_PLACEHOLDER_MODEL,
  'antigravity-bridge',
]);

/**
 * 用户选择「默认模型」（`model: ''`）时回落到的官方默认模型。
 *
 * 优先使用驱动层唯一真相源 `DEFAULT_ACP_MODEL_ID`，异常情况下退回字面量，
 * 保证「清空模型」永远能真正切回默认而不是残留上一轮旧模型。
 */
export const ACP_FALLBACK_DEFAULT_MODEL_ID =
  String(DEFAULT_ACP_MODEL_ID ?? '').trim() || 'gemini-4-neon-high';

/**
 * 判定一个模型 ID 是否「未覆盖模型」（空值 / 桥接占位名）。
 *
 * @param raw 外部传入的原始模型 ID。
 */
export function isPlaceholderModelId(raw: unknown): boolean {
  if (typeof raw !== 'string') return true;
  const value = raw.trim();
  if (!value) return true;
  return ACP_BRIDGE_PLACEHOLDER_MODELS.has(value.toLowerCase());
}

/* ------------------------------------------------------------------ *
 * Diff 基线持久化契约
 * ------------------------------------------------------------------ */

/** Diff 基线持久化文件名（位于 `<dataDir>/acp-diff-state.json`）。 */
export const ACP_DIFF_STATE_FILE_NAME = 'acp-diff-state.json';

/** Diff 基线持久化文件结构版本号。 */
export const ACP_DIFF_STATE_STORE_VERSION = 2;
const DIFF_STATE_SCOPE_SEP = '\u0000';

/**
 * 单个 `chatKey` 的持久化基线记录。
 *
 * `sessionId` 是这段基线**归属的 ACP 会话**：只有恢复出的会话 ID 与之逐字相同
 *（即进程重启后 `session/resume` 命中了同一个远端会话）才允许继续复用基线走
 * 增量 Diff；一旦会话被重建或换成了另一个 ID，这段基线立即作废并强制全量。
 */
export interface AcpDiffStateRecord {
  sessionId: string;
  state: ConversationBridgeState;
  /** 当前会话已完成的对话轮数（含划卡 / 重抽，非负整数；旧记录缺省回落 `state.turnLayers.length`）。 */
  sessionTurnCount?: number;
  /** Plan A 防死循环标记：新会话首轮结束即 >= maxContextTokens 时置位，暂停纯上下文阈值自动换新。 */
  contextFloorExceeded?: boolean;
}

/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜（脏度检测）与定期自动换新契约及纯函数
 * ------------------------------------------------------------------ */

/** `deep_divergence` 默认阈值：未匹配尾部 >= 4 条（约 2 轮以上的早期历史改动）。 */
export const ACP_FRESHNESS_DEEP_DIVERGENCE_THRESHOLD = 4;
/** `swipe_noise` 默认阈值：连续划卡 >= 4 次。 */
export const ACP_FRESHNESS_SWIPE_NOISE_THRESHOLD = 4;
/** `context_high` 比例阈值：`used / size >= 0.85`。 */
export const ACP_FRESHNESS_CONTEXT_RATIO = 0.85;
/** `context_high` 绝对水位阈值：`used >= 450_000` tokens（双阈值任一命中即提醒）。 */
export const ACP_FRESHNESS_CONTEXT_ABS_TOKENS = 450_000;

/** 定期自动换新默认值与合法范围（与 `acp-mode-controller.ts` 同口径）。 */
const AUTO_REFRESH_TURNS_MIN = 2;
const AUTO_REFRESH_TURNS_MAX = 200;
const AUTO_REFRESH_DEFAULT_TURNS = 25;
const AUTO_REFRESH_CONTEXT_MIN_TOKENS = 10_000;
const AUTO_REFRESH_CONTEXT_MAX_TOKENS = 1_000_000;
const AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS = 350_000;

/** 缺省定期自动换新配置（双条件默认启用：25 轮 / 350K Token）。 */
export function defaultAutoRefreshConfig(): AcpAutoRefreshConfig {
  return {
    byTurns: true,
    maxTurns: AUTO_REFRESH_DEFAULT_TURNS,
    byContext: true,
    maxContextTokens: AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS,
  };
}

/** 防御式归一化定期自动换新配置（两项同时为 false 时 fail-safe 回落 `byTurns: true`）。 */
export function normalizeAutoRefreshConfig(raw: unknown): AcpAutoRefreshConfig {
  const defaults = defaultAutoRefreshConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const source = raw as Record<string, unknown>;
  let byTurns = typeof source.byTurns === 'boolean' ? source.byTurns : defaults.byTurns;
  const byContext = typeof source.byContext === 'boolean' ? source.byContext : defaults.byContext;
  if (!byTurns && !byContext) byTurns = true;
  const rawTurns = Number(source.maxTurns);
  const maxTurns =
    Number.isFinite(rawTurns) && rawTurns > 0
      ? Math.min(AUTO_REFRESH_TURNS_MAX, Math.max(AUTO_REFRESH_TURNS_MIN, Math.trunc(rawTurns)))
      : AUTO_REFRESH_DEFAULT_TURNS;
  const rawTokens = Number(source.maxContextTokens);
  const maxContextTokens =
    Number.isFinite(rawTokens) && rawTokens > 0
      ? Math.min(
          AUTO_REFRESH_CONTEXT_MAX_TOKENS,
          Math.max(AUTO_REFRESH_CONTEXT_MIN_TOKENS, Math.trunc(rawTokens)),
        )
      : AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS;
  return { byTurns, maxTurns, byContext, maxContextTokens };
}

/** {@link evaluateAutoRefresh} 的入参。 */
export interface SessionAutoRefreshInput {
  policy: AcpSessionPolicy;
  config: AcpAutoRefreshConfig;
  completedTurns: number;
  contextUsage?: { used: number; size: number } | null;
  contextFloorExceeded?: boolean;
}

/** {@link evaluateAutoRefresh} 的返回值。 */
export interface SessionAutoRefreshVerdict {
  shouldRefresh: boolean;
  reason: 'turns' | 'context' | null;
  metric?: number;
  threshold?: number;
}

/**
 * 纯函数：评估「定期自动换新」是否应在下一轮发送前触发重建。
 *
 * 仅在 `policy === 'auto_refresh'` 时评估：
 * 1. 优先检查 `config.byTurns && completedTurns >= config.maxTurns`；
 * 2. 其次检查 `config.byContext && !contextFloorExceeded && contextUsage.used >= config.maxContextTokens`；
 * 3. 其余一律不触发。
 */
export function evaluateAutoRefresh(
  input: SessionAutoRefreshInput,
): SessionAutoRefreshVerdict {
  const source: SessionAutoRefreshInput =
    input && typeof input === 'object' ? input : ({} as SessionAutoRefreshInput);
  if (source.policy !== 'auto_refresh') {
    return { shouldRefresh: false, reason: null };
  }
  const config = normalizeAutoRefreshConfig(source.config);
  const completedTurns = Number.isFinite(Number(source.completedTurns))
    ? Math.max(0, Math.trunc(Number(source.completedTurns)))
    : 0;
  if (config.byTurns && completedTurns >= config.maxTurns) {
    return {
      shouldRefresh: true,
      reason: 'turns',
      metric: completedTurns,
      threshold: config.maxTurns,
    };
  }
  const used = source.contextUsage
    ? Math.max(0, Math.trunc(Number(source.contextUsage.used) || 0))
    : 0;
  if (
    config.byContext &&
    source.contextFloorExceeded !== true &&
    source.contextUsage &&
    used >= config.maxContextTokens
  ) {
    return {
      shouldRefresh: true,
      reason: 'context',
      metric: used,
      threshold: config.maxContextTokens,
    };
  }
  return { shouldRefresh: false, reason: null };
}

/** {@link evaluateSessionFreshness} 的入参。 */
export interface SessionFreshnessInput {
  /** 当前会话保鲜策略。 */
  policy: AcpSessionPolicy;
  /** 独立开关：命中实质脏改时是否自动洗白（可选；兼容旧调用传入 `policy: 'auto_clean'`）。 */
  autoCleanOnDirty?: boolean;
  /** 当前历史分歧深度（0 表示无分歧）。 */
  divergenceDepth?: number;
  /** 连续划卡次数（正常前进 / 换新后由调用方清零）。 */
  consecutiveSwipes?: number;
  /** 本轮前后快照是否整套预设切换。 */
  presetSwitched?: boolean;
  /** 当前上下文窗口占用（无数据时为 `null`）。 */
  contextUsage?: { used: number; size: number } | null;
  /** 防雪崩冷却锁：`true` 表示自动换新后尚未成功推进任何一轮正常对话。 */
  autoCleanLocked?: boolean;
  /** 时间戳（缺省 `Date.now()`，主要供单测注入）。 */
  now?: number;
}

/** {@link evaluateSessionFreshness} 的返回值。 */
export interface SessionFreshnessVerdict {
  /** 命中的提醒（无命中时恒为 `null`）。 */
  hint: AcpSessionRefreshHint | null;
  /** 是否应立即自动换新（非 `stateless` + `autoCleanOnDirty` + 实质脏改 + 非冷却锁）。 */
  shouldAutoClean: boolean;
}

/** 信号中文短文案（零方位词、零正文）。 */
function freshnessMessage(
  reason: AcpSessionRefreshReason,
  metric: number | undefined,
): string {
  switch (reason) {
    case 'preset_switch':
      return '检测到整套预设已切换，建议换新会话以保持上下文干净';
    case 'deep_divergence':
      return (
        '检测到较早历史被改动约' +
        String(Math.max(1, Math.round((metric ?? 0) / 2))) +
        '轮，建议换新会话以保持上下文干净'
      );
    case 'swipe_noise':
      return '已连续重抽 ' + String(metric ?? 0) + ' 次，建议换新会话以保持上下文干净';
    case 'auto_refresh_context_exceeded':
      return '当前单轮上下文已达到自动换新阈值，已暂停按上下文自动换新，建议调高阈值或缩减酒馆历史';
    case 'context_high':
    default:
      return '上下文占用已接近上限，建议先整理或压缩上下文，再手动换新会话';
  }
}

/**
 * 纯函数：评估当前会话的「脏度」，给出提醒与是否自动换新。
 *
 * 判定信号与默认阈值：
 * - `deep_divergence`：`divergenceDepth >= 4`；
 * - `swipe_noise`：`consecutiveSwipes >= 4`；
 * - `preset_switch`：`presetSwitched === true`；
 * - `context_high`：`contextUsage.size > 0` 且
 *   （`used / size >= 0.85` **或** `used >= 450_000`）。
 *
 * 优先级：`preset_switch` > `deep_divergence` > `swipe_noise` > `context_high`。
 *
 * `shouldAutoClean` 只在非 `stateless` 模式、`autoCleanOnDirty === true`、命中**前 3 类实质脏改**、
 * 且不在防雪崩冷却锁内时才为 `true`；`context_high` **永不**自动换新
 * （在 85% 水位全量重灌同一批历史只会白丢前缀缓存）。
 *
 * 本函数零 IO、零副作用、绝不触碰传输层。
 */
export function evaluateSessionFreshness(
  input: SessionFreshnessInput,
): SessionFreshnessVerdict {
  const source: SessionFreshnessInput =
    input && typeof input === 'object' ? input : ({} as SessionFreshnessInput);
  const rawPolicy = source.policy as unknown as string;
  const legacyAutoClean = rawPolicy === 'auto_clean';
  const policy: AcpSessionPolicy =
    rawPolicy === 'auto_refresh' || rawPolicy === 'stateless'
      ? (rawPolicy as AcpSessionPolicy)
      : 'sticky';
  const autoCleanEnabled =
    typeof source.autoCleanOnDirty === 'boolean'
      ? source.autoCleanOnDirty === true
      : legacyAutoClean;
  const now = Number.isFinite(Number(source.now))
    ? Math.trunc(Number(source.now))
    : Date.now();

  const divergenceDepth = Number.isFinite(Number(source.divergenceDepth))
    ? Math.max(0, Math.trunc(Number(source.divergenceDepth)))
    : 0;
  const consecutiveSwipes = Number.isFinite(Number(source.consecutiveSwipes))
    ? Math.max(0, Math.trunc(Number(source.consecutiveSwipes)))
    : 0;
  const presetSwitched = source.presetSwitched === true;
  const usage = source.contextUsage;
  const used = usage ? Math.max(0, Math.trunc(Number(usage.used) || 0)) : 0;
  const size = usage ? Math.max(0, Math.trunc(Number(usage.size) || 0)) : 0;
  const contextHigh =
    size > 0 &&
    (used / size >= ACP_FRESHNESS_CONTEXT_RATIO ||
      used >= ACP_FRESHNESS_CONTEXT_ABS_TOKENS);

  let reason: AcpSessionRefreshReason | null = null;
  let metric: number | undefined;
  if (presetSwitched) {
    reason = 'preset_switch';
  } else if (divergenceDepth >= ACP_FRESHNESS_DEEP_DIVERGENCE_THRESHOLD) {
    reason = 'deep_divergence';
    metric = divergenceDepth;
  } else if (consecutiveSwipes >= ACP_FRESHNESS_SWIPE_NOISE_THRESHOLD) {
    reason = 'swipe_noise';
    metric = consecutiveSwipes;
  } else if (contextHigh) {
    reason = 'context_high';
    metric = used;
  }

  if (!reason) return { hint: null, shouldAutoClean: false };

  const hint: AcpSessionRefreshHint = {
    reason,
    message: freshnessMessage(reason, metric),
    triggeredAt: now,
    ...(metric !== undefined && Number.isFinite(metric) ? { metric } : {}),
  };

  // `context_high` 永远只做温和提醒：自动换新会白丢前缀缓存却降不下占用。
  const substantive = reason !== 'context_high';
  const shouldAutoClean =
    policy !== 'stateless' &&
    autoCleanEnabled &&
    substantive &&
    source.autoCleanLocked !== true;

  return { hint, shouldAutoClean };
}

/* ------------------------------------------------------------------ *
 * Batch 2：长对话保活配置归一化（纯函数）
 * ------------------------------------------------------------------ */

/** 保活刷新间隔的合法范围（轮），与 `bridge-config.json` 的落盘口径一致。 */
export const ACP_KEEP_ALIVE_INTERVAL_MIN = 1;
export const ACP_KEEP_ALIVE_INTERVAL_MAX = 50;
/** 保活自定义文本的最大字符数。 */
export const ACP_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;
/** 缺省保活刷新间隔（轮）。 */
export const ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS = 5;

/** 缺省保活配置（关闭，0 字节）。 */
export function defaultKeepAliveConfig(): AcpKeepAliveConfig {
  return {
    mode: 'off',
    intervalTurns: ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
    customText: '',
  };
}

/**
 * 防御式归一化保活配置。
 *
 * - `mode` 只认 `off` / `custom` / `full_preset`，其余一律回落 `off`；
 * - `intervalTurns` 夹取到 `[1, 50]`（非法值回落 5）；
 * - `customText` 截断到 12000 字符。
 */
export function normalizeKeepAliveConfig(raw: unknown): AcpKeepAliveConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultKeepAliveConfig();
  }
  const source = raw as Record<string, unknown>;
  const mode: AcpKeepAliveConfig['mode'] =
    source.mode === 'custom' || source.mode === 'full_preset' ? source.mode : 'off';
  const numeric = Number(source.intervalTurns);
  const intervalTurns =
    Number.isFinite(numeric) && numeric > 0
      ? Math.min(ACP_KEEP_ALIVE_INTERVAL_MAX, Math.max(ACP_KEEP_ALIVE_INTERVAL_MIN, Math.trunc(numeric)))
      : ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS;
  const customText =
    typeof source.customText === 'string'
      ? source.customText.slice(0, ACP_KEEP_ALIVE_TEXT_MAX_LENGTH)
      : '';
  return { mode, intervalTurns, customText };
}

/* ------------------------------------------------------------------ *
 * 人类意图票据
 * ------------------------------------------------------------------ */

/** `POST /ui/human-intent` 的请求体（全部字段可选）。 */
export interface HumanIntentPayload {
  chatIdentity?: AcpLedgerChatIdentity;
  avatar?: string;
  groupId?: string | number;
  chatKey?: string;
  type?: string;
  characterName?: string;
  chatId?: string;
  swiped?: boolean;
  isContinue?: boolean;
  quiet?: boolean;
  /** 本轮只读采集的活跃 OpenAI 预设摘要（仅 id / name / contentHash，用于停用/切换预设自动声明）。 */
  presetSnapshot?: PresetSnapshot;
  promptSourceHints?: PromptSourceHints;
}

/** 单次有效的人类交互票据。 */
export interface HumanIntentTicket {
  chatIdentity?: AcpLedgerChatIdentity;
  /** 一次性凭据（绝不写日志、绝不回显正文）。 */
  token: string;
  /** 该次人类交互归属的酒馆聊天键（可为空串）。 */
  chatKey: string;
  /** 交互类型：`send` / `swipe` / `regenerate` / `continue` / ... */
  type: string;
  swiped: boolean;
  isContinue: boolean;
  /** 经防御性清洗后的活跃预设摘要（缺失时省略）。 */
  presetSnapshot?: PresetSnapshot;
  promptSourceHints?: PromptSourceHints;
  issuedAt: number;
  expiresAt: number;
}

/** 门禁判定结果。 */
export type HumanIntentVerdict =
  | { kind: 'ticket'; ticket: HumanIntentTicket }
  | { kind: 'quiet' }
  | { kind: 'missing' };

/** 票据签发结果（供路由直接回包）。 */
export interface HumanIntentIssueResult {
  ok: true;
  quiet: boolean;
  engineMode: BridgeEngineMode;
  /**
   * 一次性密签明文（仅签发响应当场下发一次）。
   *
   * 安全红线：**绝不**写入任何日志、错误响应或遥测；前端拿到后只写进当次
   * HTTP 请求的 `custom_include_headers`，绝不复用到下一轮。
   */
  ticketToken?: string;
  /** 签发成功时的票据脱敏快照（不含 token 之外的任何正文）。 */
  ticket?: {
    type: string;
    chatKey: string;
    swiped: boolean;
    isContinue: boolean;
    issuedAt: number;
    expiresAt: number;
    ttlMs: number;
  };
}

/** 需要转正的交互类型（会带额外中性提示）。 */
const SWIPE_TYPES = new Set(['swipe', 'regenerate', 'reroll']);
/** 明确判后台扩展的类型（0ms 拒绝）。 */
const QUIET_TYPES = new Set(['quiet', 'dry_run']);

/** Diff 基线持久化文件结构（`<dataDir>/acp-diff-state.json`）。 */
interface AcpDiffStateStore {
  version: number;
  updatedAt: number;
  /** `chatKey` -> 基线记录（兼容镜像：始终等于 `statesByNode['local']`）。 */
  states: Record<string, AcpDiffStateRecord>;
  /** v2 按节点隔离：`nodeId` -> (`chatKey` -> 基线记录)。 */
  statesByNode?: Record<string, Record<string, AcpDiffStateRecord>>;
}

/**
 * 解析基线落盘路径。
 *
 * 优先级：显式 `diffStateFile` > `dataDir`；两者皆缺 → 空串（纯内存语义）。
 * 任何异常都不抛出，最差退化为纯内存。
 */
function resolveDiffStateFile(options: AcpChatEngineOptions): string {
  const explicit = String(options?.diffStateFile ?? '').trim();
  if (explicit) return path.resolve(explicit);
  const dataDir = String(options?.dataDir ?? '').trim();
  if (!dataDir) return '';
  try {
    return path.join(path.resolve(dataDir), ACP_DIFF_STATE_FILE_NAME);
  } catch {
    return '';
  }
}

/**
 * 防御式归一化单条持久化记录：`sessionId` 非法 / 状态非对象一律丢弃。
 *
 * 状态本体复用 `normalizeBridgeState` 的会话级归一化口径（与
 * `bridge-state.json` 完全一致），绝不信任任何磁盘上的一手字段。
 */
function normalizeDiffStateRecord(raw: unknown): AcpDiffStateRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 256) return null;
  const rawState = record.state;
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) return null;
  const state = normalizeBridgeState({ conversations: { [`diff:${sessionId}`]: rawState } })
    .conversations?.[`diff:${sessionId}`];
  if (!state) return null;
  const out: AcpDiffStateRecord = { sessionId, state };
  const rawTurns = Number(record.sessionTurnCount);
  if (Number.isFinite(rawTurns) && rawTurns >= 0) {
    out.sessionTurnCount = Math.trunc(rawTurns);
  }
  if (record.contextFloorExceeded === true) {
    out.contextFloorExceeded = true;
  }
  return out;
}

/** 归一化会话键（去首尾空白、限长，非法一律空串）。 */
export function normalizeAcpChatKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > 256) return '';
  return value;
}

/** 归一化交互类型（小写、限长）。 */
function normalizeIntentType(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().slice(0, 64);
}

export function ledgerIdentity(input: HumanIntentPayload): AcpLedgerChatIdentity | undefined {
  const group = input.groupId !== undefined && input.groupId !== null && input.groupId !== '';
  if (group && typeof input.groupId !== 'string' && !Number.isSafeInteger(input.groupId)) return;
  const value = input.chatIdentity ?? {
    kind: group ? 'group' : 'character',
    ownerId: group ? String(input.groupId) : input.avatar,
    chatId: input.chatId,
  };
  if ((value.kind === 'character' || value.kind === 'group') &&
      validIdentityPart(value.ownerId) && validIdentityPart(value.chatId)) {
    return { kind: value.kind, ownerId: value.ownerId, chatId: value.chatId };
  }
}

/**
 * 人类意图门禁（正向白名单 + 逐包一次性密签）。
 *
 * 语义：
 * - `quiet === true` / `type === 'quiet'` / `type === 'dry_run'` → 只登记 3 秒
 *   短期拒绝标记并返回 `quiet: true`，**绝不签发任何票据**；
 * - 其余请求签发一张 {@link HUMAN_INTENT_TICKET_TTL_MS} 的 256-bit 单次密签，
 *   并把明文 `ticketToken` 只回给签发它的那个前端；
 * - `/v1/chat/completions` 只能凭请求头 `X-Agy-Turn-Ticket` 走
 *   {@link acquireByToken} 精确查表核销：**没有无记名票池、没有 FIFO 取票、
 *   没有 180ms 盲等宽限期**，伪造 / 过期 / 重放一律 0ms 拒绝。
 *
 * 全部状态仅内存，绝不落盘。票据明文绝不写日志。
 */
export class HumanIntentGate {
  private readonly ticketTtlMs: number;
  private readonly quietWindowMs: number;
  private readonly now: () => number;

  /** 尚未被核销的票据（按签发顺序；只能凭 token 精确核销，绝不无记名出票）。 */
  private readonly tickets: HumanIntentTicket[] = [];
  /** 短期拒绝标记到期时刻（0 表示无标记）。 */
  private quietUntil = 0;

  constructor(
    options: {
      ticketTtlMs?: number;
      quietWindowMs?: number;
      /** 历史参数（宽限期已停用）：保留仅为不破坏既有外部构造签名。 */
      graceMs?: number;
      now?: () => number;
    } = {},
  ) {
    void options.graceMs;
    this.ticketTtlMs = Math.max(1, Math.trunc(Number(options.ticketTtlMs) || HUMAN_INTENT_TICKET_TTL_MS));
    this.quietWindowMs = Math.max(0, Math.trunc(Number(options.quietWindowMs) || HUMAN_INTENT_QUIET_WINDOW_MS));
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  /** 是否处于短期拒绝标记窗口内（0ms 判定，绝无等待）。 */
  isQuiet(): boolean {
    if (this.quietUntil <= 0) return false;
    if (this.now() >= this.quietUntil) {
      this.quietUntil = 0;
      return false;
    }
    return true;
  }

  /** 当前未被消费的有效票据数（诊断用，绝不泄露内容）。 */
  pendingTicketCount(): number {
    this.prune();
    return this.tickets.length;
  }

  /**
   * 签发一次性密签 / 登记短期拒绝标记。
   *
   * @returns 签发结果；`quiet` 分支不含任何票据，主对话分支在顶层带上
   *   `ticketToken`（**只回给签发它的那个前端，绝不写日志**）。
   */
  issue(payload: HumanIntentPayload | null | undefined): HumanIntentIssueResult {
    const source = payload && typeof payload === 'object' ? payload : {};
    const type = normalizeIntentType(source.type);
    const chatKey = normalizeAcpChatKey(source.chatKey);
    const issuedAt = this.now();

    if (source.quiet === true || QUIET_TYPES.has(type)) {
      this.quietUntil = issuedAt + this.quietWindowMs;
      // 只拒绝、不签票：后台静默扩展绝不允许污染票表。
      return { ok: true, quiet: true, engineMode: 'acp' };
    }

    const presetSnapshot = normalizePresetSnapshot(source.presetSnapshot);
    const promptSourceHints = sanitizePromptSourceHints(source.promptSourceHints);
    const chatIdentity = ledgerIdentity(source);
    const ticket: HumanIntentTicket = {
      ...(chatIdentity ? { chatIdentity } : {}),
      // 256-bit 随机密签：正向下发到签发它的前端，服务端只认逐字回传的同一串。
      token: crypto.randomBytes(32).toString('hex'),
      chatKey,
      type: type || 'send',
      swiped: source.swiped === true,
      isContinue: source.isContinue === true,
      ...(presetSnapshot ? { presetSnapshot } : {}),
      ...(promptSourceHints ? { promptSourceHints } : {}),
      issuedAt,
      expiresAt: issuedAt + this.ticketTtlMs,
    };
    // 新的真实人类意图必须立即解除陈旧的 quiet/dry_run 3 秒拒绝窗，
    // 避免扩展早先的 dryRun / quiet 误杀随后到达的人类主动对话。
    this.quietUntil = 0;
    this.prune();
    // 上限保护：极端风暴下绝不让内存无限增长。
    while (this.tickets.length >= 64) this.tickets.shift();
    this.tickets.push(ticket);
    return {
      ok: true,
      quiet: false,
      engineMode: 'acp',
      // 明文只此一次：绝不复用、绝不落日志。
      ticketToken: ticket.token,
      ticket: {
        type: ticket.type,
        chatKey: ticket.chatKey,
        swiped: ticket.swiped,
        isContinue: ticket.isContinue,
        issuedAt: ticket.issuedAt,
        expiresAt: ticket.expiresAt,
        ttlMs: this.ticketTtlMs,
      },
    };
  }

  /**
   * 按一次性密签精确查表核销（`/v1/chat/completions` 的唯一放行凭证）。
   *
   * 语义（正向白名单，**绝无无记名票池**）：
   * 1. 先 `prune()` 清理过期票据；
   * 2. 归一化后为空 / 形状非法 → **0ms 立即返回**，绝不等待、绝不消耗任何
   *    池内有效票据（同毫秒抢票攻击的数据库 / 外部请求在此被瞬间拒绝）；
   * 3. 逐张票据用 `crypto.timingSafeEqual`（先比长度）常量时间精确比对；
   * 4. 命中即**立即从票表删除**（单次消费，不可重放），并返回票据本体；
   * 5. 命中时**无条件放行**：即便 `quietUntil` 刚被某个并发后台静默插件置位，
   *    也不能让后台插件把真正的主对话给误杀；
   * 6. 未命中（伪造 / 过期 / 已被重放）同样 0ms 返回，绝不消耗其他有效票据。
   *
   * @param rawToken 请求头 `X-Agy-Turn-Ticket` 的原始值。
   */
  acquireByToken(rawToken: unknown): HumanIntentVerdict {
    this.prune();
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    // 无 Header / 形状非法 → 0ms 拒绝，绝不消耗池内任何有效票据。
    if (!token || !TURN_TICKET_PATTERN.test(token)) {
      return { kind: this.isQuiet() ? 'quiet' : 'missing' };
    }

    const wanted = Buffer.from(token, 'utf8');
    let picked = -1;
    for (let index = this.tickets.length - 1; index >= 0; index -= 1) {
      const ticket = this.tickets[index];
      if (!ticket) continue;
      const candidate = Buffer.from(ticket.token, 'utf8');
      // 先比长度（timingSafeEqual 要求等长），相同再常量时间比对。
      if (candidate.length !== wanted.length) continue;
      if (!crypto.timingSafeEqual(candidate, wanted)) continue;
      picked = index;
      break;
    }
    if (picked < 0) {
      return { kind: this.isQuiet() ? 'quiet' : 'missing' };
    }
    const ticket = this.tickets[picked];
    if (!ticket) return { kind: this.isQuiet() ? 'quiet' : 'missing' };
    // 单次消费：命中即刻核销，同一密签绝不允许被重放。
    this.tickets.splice(picked, 1);
    return { kind: 'ticket', ticket };
  }

  /**
   * 历史别名：`acquire` 已彻底切到 {@link acquireByToken}。
   *
   * @deprecated 无记名取票与盲等宽限期已废除，请改用 `acquireByToken`。
   */
  async acquire(tokenOrHint: unknown = ''): Promise<HumanIntentVerdict> {
    return this.acquireByToken(tokenOrHint);
  }

  /** 消费一张票据（单次有效）：返回是否确实命中。 */
  consume(token: string): boolean {
    return this.acquireByToken(token).kind === 'ticket';
  }

  /** 清空全部票据与标记（测试 / 会话重置）。 */
  reset(): void {
    this.tickets.length = 0;
    this.quietUntil = 0;
  }

  private prune(): void {
    const now = this.now();
    for (let index = this.tickets.length - 1; index >= 0; index -= 1) {
      const ticket = this.tickets[index];
      if (!ticket || ticket.expiresAt <= now) this.tickets.splice(index, 1);
    }
  }
}

/* ------------------------------------------------------------------ *
 * ACP 会话管理器最小契约（单测可注入桩）
 * ------------------------------------------------------------------ */

/** `AcpSessionManager` 中本引擎真正依赖的子集（结构化类型，便于注入桩）。 */
export interface AcpManagerLike {
  ensureSession(
    chatKey: string,
    requestedModel?: string,
    options?: AcpEnsureSessionOptions,
  ): Promise<AcpEnsureSessionResult>;
  promptStream(options: AcpEnsureSessionOptions & {
    chatKey: string;
    text: string;
    modelId?: string;
    abortSignal?: AbortSignal;
    onThoughtDelta?: (text: string) => void;
    onContentDelta?: (text: string) => void;
    onUsageUpdate?: (usage: { used: number; size: number }) => void;
  }): Promise<AcpPromptResult>;
  resetSession(chatKey: string, requestedModel?: string): Promise<void>;
  setGlobalModel(modelId: string): string;
  getSelectedModel(): string;
  getAvailableModels(forceRefresh?: boolean): Promise<AcpModelInfo[]>;
  getStatus(chatKey?: string): AcpDriverStatus;
  getActiveNodeId?(): string;
  isNodeBusy?(id: string): boolean;
  reloadIdleAcpDriver?(): Promise<void>;
  reconnect?(): Promise<void | boolean>;
  getActiveNodeName?(): string;
  getActiveNodeInfo?(): { id: string; name: string; type: 'local' | 'remote' };
  fetchTranscript?(sessionId: string): Promise<unknown>;
  pinActiveTargetForTurn?(): {
    nodeId: string;
    target: AcpManagerLike;
    release: () => void;
  };
}

/**
 * 三层提示词编排存储的最小契约（单测可注入桩）。
 *
 * 生产由 `AcpPromptLayersStore` 实现；引擎只用它读取「当前生效尾部文本」、
 * 判断手动触发预约并推进「隔 N 轮」计数。
 */
export interface AcpPromptLayersStoreLike {
  /**
   * 某个作用域的配置只读快照（调用方绝不修改）。
   *
   * 传入非空 `chatKey` 时返回该对话的生效配置（未定制即全局默认）；
   * **无参调用 100% 返回全局默认**（所有既有 Stub 无需改动）。
   */
  getConfig(chatKey?: string): AcpPromptLayersConfig;
  /**
   * 某个作用域的三区实际生效文本（含 Raw 直通）。
   *
   * 传入非空 `chatKey` 时按该对话的生效配置编译；无参等价于全局默认。
   */
  getEffectiveSections(chatKey?: string): PromptLayersCompiledSections;
  /** 可选：该 `chatKey` 是否已启用专属覆盖（缺失时按「未定制」处理）。 */
  hasChatOverride?(chatKey?: string): boolean;
  /** 隔离工作区绝对路径（`tail-dispatch` 位于其 `.agents` 下）。 */
  getWorkspaceDir(): string;
  /** 是否预约了「下一轮立刻投递尾部提醒」（传入 `chatKey` 时按对话隔离）。 */
  isPendingManualTrigger(chatKey?: string): boolean;
  /** 设置 / 清零一次性手动触发标记（传入 `chatKey` 时按对话隔离）。 */
  setPendingManualTrigger(pending: boolean, chatKey?: string): boolean;
  /** 距上次尾部投递的轮数（只读）。 */
  getTailTurnCount(chatKey: string): number;
  /** 推进轮次计数并返回新值。 */
  advanceTailTurn(chatKey: string): number;
  /** 清零某个 chatKey 的轮次计数。 */
  resetTailTurn(chatKey: string): void;
  /** 可选：清零全部计数。 */
  resetAllTailTurns?(): void;
  /** 可选：返回当前生效作用域的按需工具提示词落盘目录路径（用于并发串行键隔离）。 */
  getToolPromptScopeDir?(chatKey?: string): string;
  /** 可选：同步当前生效作用域的按需工具提示词文件（不覆写已同步的宏展开内容）。 */
  syncToolPromptFiles?(chatKey?: string): unknown;
}

/** 协调器为 ACP 引擎提供的广播出口（由 `BridgeCoordinator` 实现）。 */
export interface AcpEngineBridge {
  /** 广播一份含 ACP 字段的 `STATUS_UPDATE`。 */
  broadcastAcpStatus(chatKey?: string): void;
  /** 复用现有 `BACKGROUND_LLM_REJECTED` 弹窗协议广播后台扩展拦截。 */
  broadcastBackgroundRequestRejected(payload: AcpBackgroundRejectPayload): void;
  /** 广播一次脱敏的回合错误事件（含具体上游错误代码与含义）。 */
  broadcastTurnError?(payload: AcpTurnErrorPayload): void;
}

/** 后台扩展拦截广播载荷（`bg-reject-notice.ts` 直接消费）。 */
export interface AcpBackgroundRejectPayload {
  reason: string;
  statusCode: number;
  path: string;
  cooldownMs: number;
  rejectedCount: number;
  message: string;
}

/* ------------------------------------------------------------------ *
 * 引擎选项
 * ------------------------------------------------------------------ */

export interface AcpChatEngineOptions {
  /** ACP 会话管理器（生产为 `AcpSessionManager`，单测可注入桩）。 */
  manager: AcpManagerLike;
  /** 广播出口（缺省时静默，便于纯引擎单测）。 */
  bridge?: AcpEngineBridge | null;
  /** 人类意图门禁（缺省新建）。 */
  gate?: HumanIntentGate;
  /** 首包前保活间隔（毫秒，缺省 {@link ACP_SSE_KEEPALIVE_MS}）。 */
  keepAliveMs?: number;
  logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /**
   * 插件数据目录：配置后 Diff 基线跨进程落盘到
   * `<dataDir>/acp-diff-state.json`。
   *
   * 缺省（且未给 `diffStateFile`）时保持**纯内存**语义，既有单测与纯引擎
   * 用例绝不受影响。
   */
  dataDir?: string;
  /** 显式指定基线文件路径（优先于 `dataDir`，主要供测试隔离使用）。 */
  diffStateFile?: string;
  /**
   * 本地用量账本（可选注入）。
   *
   * 本地记账**只看官方真值**：每个成功回合按驱动返回的 `usage` 追加一条脱敏
   * 记录；绝不发起任何官方额度轮询，也绝不把正文 / 密钥写进账本。缺省时
   * 引擎退化为纯内存语义（既有单测不受影响）。
   */
  usageLedger?: AcpUsageLedger | null;
  /**
   * 上下文窗口占用实时回调（缺省静默）。
   *
   * 每次「used 或 size 发生变化」时回调一次，与 SSE 状态广播同源；
   * **绝不**由任何 `setInterval` 驱动。
   */
  onContextUsage?: (usage: AcpContextUsage) => void;
  /**
   * 兼容「末尾 assistant 预填」（可选，默认 `false`）。
   *
   * 生产由 `resolveCompatAssistantPrefill(pluginDataDir)` 从 `bridge-config.json`
   * 读取；缺省 `false` 时行为与旧版逐字节一致（零回归）。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 会话保鲜策略（可选，默认 `sticky`）。
   *
   * 生产由 `resolveAcpSessionPolicy(pluginDataDir)` 从 `bridge-config.json` 读取；
   * 缺省 `sticky` 时行为与旧版一致（只推送提醒，绝不自动换新）。
   */
  acpSessionPolicy?: AcpSessionPolicy | 'auto_clean';
  /** 独立开关：命中实质脏改时是否自动洗白（可选，默认 `false`）。 */
  acpAutoCleanOnDirty?: boolean;
  /** 定期自动换新配置（可选，默认双条件启用）。 */
  acpAutoRefresh?: AcpAutoRefreshConfig;
  /**
   * 长对话预设保活配置（可选，默认关闭）。
   *
   * 缺省 `{ mode: 'off' }` 时**零字节注入**，与旧版逐字节一致。
   */
  acpKeepAlive?: AcpKeepAliveConfig;
  /**
   * 三层提示词编排存储（可选）。
   *
   * 缺省（旧单测 / 纯引擎用例）时行为与历史版本**逐字节一致**：尾部提醒仅由
   * `acpKeepAlive` 直接拼进用户消息。注入后，三层编排的 `tail` 统一走
   * `PreInvocation` Hook（`tail-dispatch`）投递，绝不再重复拼进用户消息；
   * 旧 `custom` 保活文案由迁移后的尾部条目接管，`full_preset` 静态预设刷新
   * 仍按原有语义保留。
   */
  promptLayersStore?: AcpPromptLayersStoreLike | null;
  /**
   * 插件数据目录（可选）：与 {@link dataDir} 同源，用于解析 `bridge-config.json`
   * 里配置的 `acpAppDataDir`。
   *
   * 未显式传入时回落到 `options.dataDir`，保证 `resolveTranscriptPath` 与
   * `buildAcpPromptsResponse` 使用**完全相同**的目录（#15）。
   */
  pluginDataDir?: string;
  /**
   * ACP 数据目录（可选）：仅用于**只读**解析 `agy acp` 自己的
   * `brain/<sessionId>/.system_generated/logs/transcript_full.jsonl`。
   *
   * 空串 / 缺省时按「环境变量 → bridge-config.json → ~/.gemini/...」的优先级
   * 就地解析（唯一真相源 `resolveAcpAppDataDir`，见 {@link resolveTranscriptPath}）。
   */
  acpAppDataDir?: string;
  /** 内存环形诊断日志（可选注入，纯内存脱敏，缺省静默）。 */
  diagnosticLog?: AcpDiagnosticLog | null;
  /**
   * 账号登录态失效回调（可选，缺省静默）。
   *
   * 只在 classifyAcpError(error).errorType === 'acp_auth_required'（如
   * 401 UNAUTHENTICATED / AUTH_REQUIRED）时触发一次，供上层控制器联动清空
   * 账号登录缓存；内部 try/catch 保护，回调异常绝不影响原有错误返回。
   */
  onAuthInvalidated?: () => void;
  /**
   * 单轮 USER_INPUT 触发语义分片时的回调（可选，缺省静默）。
   *
   * 只在真的拆成 >= 2 片时触发一次；载荷**只含字节数 / 片数 / 模式与中性文案**，
   * 绝不含任何提示词正文。上层控制器据此广播 `ACP_PROMPT_CHUNKED` SSE 事件。
   * 回调异常一律吞掉，绝不影响回合。
   */
  onPromptChunked?: (notice: AcpPromptChunkedNotice) => void;
}

/** ACP 引擎状态快照（`/ui/status` 与 `STATUS_UPDATE` 共用）。 */
export interface AcpEngineStatusSnapshot {
  chatKey: string;
  engineMode: 'acp';
  acpConnected: boolean;
  acpSessionId: string | null;
  selectedModel: string;
  lastUsage: ProtocolUsageStats | null;
  /** 上下文窗口占用（无数据时恒为 `null`，绝不臆造百分比）。 */
  contextUsage: AcpContextUsage | null;
  busy: boolean;
  totalSessions: number;
  /** 兼容末尾 assistant 预填的总开关（默认 `false`）。 */
  compatAssistantPrefill: boolean;
  /** 当前会话保鲜策略（缺省 `sticky`）。 */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 独立开关：大改自动洗白（缺省 `false`）。 */
  acpAutoCleanOnDirty?: boolean;
  /** 定期自动换新配置（缺省双条件启用）。 */
  acpAutoRefresh?: AcpAutoRefreshConfig;
  /** 当前活跃对话在当前 ACP 会话内已完成的轮数（含划卡）。 */
  sessionTurnCount?: number;
  /** 当前待下发的会话保鲜提醒（无提醒时 `null`）。 */
  sessionRefreshHint?: AcpSessionRefreshHint | null;
  /** 当前长对话预设保活配置（缺省关闭）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /** 方案 C 缓存保鲜估算（无账本时仍返回结构化结果）。 */
  cacheFreshness?: AcpCacheFreshnessInfo | null;
  /** 当前活跃 `chatKey` 是否已预约「下一轮立刻保活」（纯内存一次性预约）。 */
  keepAlivePendingOnce?: boolean;
}

/** `/ui/status` 的 ACP 载荷。 */
export type AcpStatusPayload = Partial<StatusUpdatePayload> & {
  engineMode: 'acp';
  acpConnected: boolean;
  acpSessionId: string | null;
  lastUsage: ProtocolUsageStats | null;
  /** 上下文窗口占用（无数据时为 `null`）。 */
  contextUsage?: AcpContextUsage | null;
  /** 上下文窗口构成拆分（无数据时为 `null`）。 */
  contextBreakdown?: AcpContextBreakdown | null;
  /** 本地账本轻量总览（供状态栏缓存命中率悬浮卡片直读）。 */
  usageOverview?: AcpUsageOverview | null;
  /** 是否正在流式生成（前端据此禁用重复发送）。 */
  busy?: boolean;
  /** 兼容末尾 assistant 预填的总开关（默认 `false`）。 */
  compatAssistantPrefill?: boolean;
  /** 当前会话保鲜策略（缺省 `sticky`）。 */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 独立开关：大改自动洗白（缺省 `false`）。 */
  acpAutoCleanOnDirty?: boolean;
  /** 定期自动换新配置（缺省双条件启用）。 */
  acpAutoRefresh?: AcpAutoRefreshConfig;
  /** 当前活跃对话在当前 ACP 会话内已完成的轮数（含划卡）。 */
  sessionTurnCount?: number;
  /** 当前待下发的会话保鲜提醒（无提醒时为 `null`）。 */
  sessionRefreshHint?: AcpSessionRefreshHint | null;
  /** 当前长对话预设保活配置（缺省关闭）。 */
  acpKeepAlive?: AcpKeepAliveConfig;
  /** 方案 C 缓存保鲜估算（无数据时为 `null`）。 */
  cacheFreshness?: AcpCacheFreshnessInfo | null;
  /** 当前活跃 `chatKey` 是否已预约「下一轮立刻保活」（纯内存一次性预约）。 */
  keepAlivePendingOnce?: boolean;
};

/**
 * 「⚡ 立刻保活」预约的生效类型（纯内存，绝不落盘）。
 *
 * - `configured`：预约时刻持久化模式为 `custom` / `full_preset`，下一轮按**当时
 *   持久化配置的最新值**执行（预约后被改成空文本 → 跳过，绝不发空段）；
 * - `full_preset`：预约时刻持久化模式为 `off`（或调用方显式 `modeOverride`），
 *   下一轮按一次性 `full_preset` 完整静态预设刷新执行，**绝不改写持久化 `mode`**。
 */
export type AcpKeepAliveOnceKind = 'configured' | 'full_preset';

/** `POST /ui/acp/keepalive-now` 的成功回执。 */
export interface AcpKeepAliveNowSuccess {
  ok: true;
  /** 预约是否仍然待生效（`cancel: true` 后恒为 `false`）。 */
  pending: boolean;
  /** 本次预约实际生效的保活类型（取消时为 `null`）。 */
  effectiveKind: 'custom' | 'full_preset' | null;
  /** 预约归属的规范化聊天键。 */
  chatKey: string;
}

/** `POST /ui/acp/keepalive-now` 的失败回执（路由可直接映射为 HTTP 状态码）。 */
export interface AcpKeepAliveNowFailure {
  ok: false;
  statusCode: number;
  error: string;
  message: string;
}

/** `POST /ui/acp/keepalive-now` 的请求体（全部字段可选）。 */
export interface AcpKeepAliveNowOptions {
  chatKey?: string;
  cancel?: boolean;
  modeOverride?: 'configured' | 'full_preset';
}

/** 原始消息角色权重估算结果（未锚定至 ACP used 前的中间值）。 */
interface RawPromptComposition {
  prefixRaw: number;
  inlineRaw: number;
  userRaw: number;
  assistantRaw: number;
}

/**
 * 估算**原始酒馆 messages** 的总 Token（检视器的「原始 ST Token」）。
 *
 * 口径：逐条消息正文的 {@link estimatePromptTextTokens} + 每条的固定角色开销，
 * 外加本轮原生用户输入。它只用于「原始 vs 实际发送」的对照展示，**绝不是**官方
 * 计费口径（官方真值来自 ACP 回报的 usage）。
 */
export function estimateRawMessagesTokens(
  messages: readonly ChatMessage[] | undefined | null,
  lastUserInput = '',
): number {
  let total = 0;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      total += estimatePromptTextTokens(messageContentToText(message.content));
      // 每条消息的角色 / 分隔符固定开销（近似值，仅用于对照展示）。
      total += 4;
    }
  }
  const inputText = String(lastUserInput ?? '').trim();
  if (inputText && inputText !== extractLastUserInput(messages).trim()) {
    total += estimatePromptTextTokens(inputText);
  }
  return Math.max(0, Math.trunc(total));
}

/**
 * 判定一次 ACP 回合结果是否为「用户中断 / 上游取消」（P1-19）。
 *
 * 只有驱动**显式**回报 `cancelled === true` 或 `stopReason === 'cancelled'` 才算；
 * 例如 `stopReason === 'end_turn'` / `'max_tokens'` 仍然属于正常完成。
 */
export function isCancelledResult(result: AcpPromptResult | null | undefined): boolean {
  if (!result || typeof result !== 'object') return false;
  if (result.cancelled === true) return true;
  return String(result.stopReason ?? '').trim().toLowerCase() === 'cancelled';
}

/** 从酒馆当轮 OpenAI messages 提取 4 块真实文本的估算 Token。 */
function measurePromptComposition(
  messages: readonly ChatMessage[],
  lastUserInput: string,
): RawPromptComposition {
  const parsed = parsePromptMessages(messages as ChatMessage[], lastUserInput);
  let prefixRaw = 0;
  for (const block of parsed.prefixSystemBlocks) {
    prefixRaw += estimatePromptTextTokens(block);
  }
  let inlineRaw = 0;
  for (const block of parsed.inlineSystemBlocks) {
    inlineRaw += estimatePromptTextTokens(block);
  }
  let userRaw = 0;
  let assistantRaw = 0;
  for (const item of parsed.dialogueMessages) {
    const est = estimatePromptTextTokens(item.content);
    if (item.role === 'user') userRaw += est;
    else assistantRaw += est;
  }
  if (lastUserInput && !parsed.hadCoveredTailUser) {
    userRaw += estimatePromptTextTokens(lastUserInput);
  }
  return { prefixRaw, inlineRaw, userRaw, assistantRaw };
}

/**
 * 将酒馆消息角色构成严格对齐到 ACP 实测 `contextUsage.used`（纯函数）。
 *
 * - 若酒馆文本估算总和 <= ACP 实测 `used`：差值归入 `frameworkOverheadTokens`（ACP 系统框架与缓存开销），
 *   五项之和严格等于 `used`；
 * - 若估算总和 > `used`：按比例缩放到 `used` 并修正舍入尾差，五项之和依然严格等于 `used`。
 */
export function alignContextBreakdown(
  composition: RawPromptComposition | null,
  contextUsage: AcpContextUsage | null,
): AcpContextBreakdown | null {
  if (!contextUsage || contextUsage.size <= 0) return null;
  const used = Math.max(0, Math.trunc(contextUsage.used));
  if (!composition) {
    return {
      prefixSystemTokens: 0,
      inlineSystemTokens: 0,
      userTokens: 0,
      assistantTokens: 0,
      frameworkOverheadTokens: used,
      estimated: true,
    };
  }
  const raw = [
    Math.max(0, Math.trunc(composition.prefixRaw)),
    Math.max(0, Math.trunc(composition.inlineRaw)),
    Math.max(0, Math.trunc(composition.userRaw)),
    Math.max(0, Math.trunc(composition.assistantRaw)),
  ];
  const rawSum = raw[0]! + raw[1]! + raw[2]! + raw[3]!;
  if (rawSum <= 0) {
    return {
      prefixSystemTokens: 0,
      inlineSystemTokens: 0,
      userTokens: 0,
      assistantTokens: 0,
      frameworkOverheadTokens: used,
      estimated: true,
    };
  }
  if (rawSum <= used) {
    return {
      prefixSystemTokens: raw[0]!,
      inlineSystemTokens: raw[1]!,
      userTokens: raw[2]!,
      assistantTokens: raw[3]!,
      frameworkOverheadTokens: used - rawSum,
      estimated: true,
    };
  }
  const scaled = raw.map((val) => Math.round((val * used) / rawSum));
  const scaledSum = scaled[0]! + scaled[1]! + scaled[2]! + scaled[3]!;
  const diff = used - scaledSum;
  if (diff !== 0) {
    let maxIdx = 0;
    for (let i = 1; i < scaled.length; i += 1) {
      if (scaled[i]! > scaled[maxIdx]!) maxIdx = i;
    }
    scaled[maxIdx] = Math.max(0, scaled[maxIdx]! + diff);
  }
  return {
    prefixSystemTokens: scaled[0]!,
    inlineSystemTokens: scaled[1]!,
    userTokens: scaled[2]!,
    assistantTokens: scaled[3]!,
    frameworkOverheadTokens: 0,
    estimated: true,
  };
}

/** 单轮处理结果。 */
export type AcpCompletionOutcome =
  | { ok: true; streamed: boolean; chatKey: string; textLength: number }
  | { ok: false; reason: 'background_extension_blocked' | 'workspace_sync_failed'; statusCode: number };

/* ------------------------------------------------------------------ *
 * 引擎实现
 * ------------------------------------------------------------------ */

/** 取消息内容为纯文本（字符串或分段数组），绝不做任何改写。 */
function messageContentToText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        const record = part as Record<string, unknown>;
        if (typeof record.text === 'string') return record.text;
        if (typeof record.content === 'string') return record.content;
      }
      return '';
    })
    .join('')
    .trim();
}

/**
 * 该轮是否为「续写」（Continue）。
 *
 * 续写轮次绝不能把上一轮用户的旧发言再拼一次发给模型：`CONTINUE_NOTICE`
 * 之后必须只跟随模型的续写锚点，否则模型会误以为人类又重说了一遍。
 */
export function isContinueTurn(
  ticket: HumanIntentTicket | null | undefined,
): boolean {
  if (!ticket) return false;
  return ticket.isContinue === true || String(ticket.type ?? '') === 'continue';
}

/**
 * 从 OpenAI 消息数组里取本轮最后一条用户正文（绝不做任何改写）。
 *
 * @param messages SillyTavern 发来的 OpenAI 消息数组。
 * @param options.continue 续写轮次：末尾若是助手回复，则本轮无新人类输入。
 */
export function extractLastUserInput(
  messages: readonly ChatMessage[] | null | undefined,
  options: { continue?: boolean } = {},
): string {
  if (!Array.isArray(messages)) return '';
  if (options.continue === true && lastNonSystemRole(messages) === 'assistant') {
    // 续写轮：最后一条非 system 消息是助手旧回复，本轮**没有**新人类发言。
    return '';
  }
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (String(message.role ?? '') !== 'user') continue;
    return messageContentToText(message.content);
  }
  return '';
}

/** 最后一条非 `system` / `tool` 消息的角色（无此类消息时返回空串）。 */
export function lastNonSystemRole(
  messages: readonly ChatMessage[] | null | undefined,
): string {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role ?? '');
    if (!role || role === 'system' || role === 'tool') continue;
    return role;
  }
  return '';
}

/**
 * 大小写无关读取一次性密签请求头（`X-Agy-Turn-Ticket`）。
 *
 * Node.js 的 `req.headers` 键名恒为小写；单测桩可能保留原始大小写，因此这里
 * 统一按小写归一化查找。`string[]`（同名头重复下发）取首项。
 *
 * 安全红线：本函数**绝不**记录 / 回显原始值。
 */
export function readTurnTicketHeader(req: AcpRequestLike | null | undefined): string {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return '';
  let raw: unknown;
  for (const [name, value] of Object.entries(headers)) {
    if (String(name).trim().toLowerCase() !== ACP_TURN_TICKET_HEADER) continue;
    raw = value;
    break;
  }
  if (Array.isArray(raw)) raw = raw[0];
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 请求体是否携带 OpenAI 工具调用定义（`tools[]` / `functions[]`）。
 *
 * ACP 模式绝不代跑工具调用代理：带这类定义一律 0ms 拒绝，且**不消耗**票据。
 */
export function hasOpenAiToolDefinitions(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (Array.isArray(body.functions) && body.functions.length > 0) return true;
  return false;
}

/** 解析聊天键为 Diff 引擎需要的 `characterName` / `chatId` 二元组。 */
export function splitChatIdentity(chatKey: string): {
  characterName: string;
  chatId: string;
} {
  const value = normalizeAcpChatKey(chatKey);
  if (!value) return { characterName: '', chatId: '' };
  const index = value.indexOf('::');
  if (index < 0) return { characterName: value, chatId: '' };
  return {
    characterName: value.slice(0, index),
    chatId: value.slice(index + 2),
  };
}

/**
 * 确定本轮聊天键。
 *
 * 优先级：票据 `chatKey` → 票据 `chatId` → 请求体 `chatKey` / `chatId` →
 * `characterName` → 兜底 `default`。绝不因身份缺失而拒绝人类请求。
 */
export function resolveAcpChatKey(
  ticket: HumanIntentTicket | null,
  body: Record<string, any> | null | undefined,
): string {
  const source = body && typeof body === 'object' ? body : {};
  const candidates = [
    normalizeAcpChatKey(ticket?.chatKey),
    normalizeAcpChatKey(source.chatKey),
    normalizeAcpChatKey(source.chatId),
    normalizeAcpChatKey(source.characterName),
  ];
  for (const candidate of candidates) {
    if (candidate) return candidate;
  }
  return 'default';
}

/**
 * 驱动层用量 → 共享协议用量（全部字段显式化，缺失按 0 处理）。
 *
 * 驱动层字段全部可选（尽力而为），而 `StatusUpdatePayload.lastUsage` 要求六个
 * 数值全部存在；这里只做形状补齐，绝不二次推算任何 Token 数字。
 */
export function toProtocolUsage(
  usage: AcpUsageStats | null | undefined,
): ProtocolUsageStats | null {
  if (!usage) return null;
  const pick = (value: unknown): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  };
  return {
    inputTokens: pick(usage.inputTokens),
    outputTokens: pick(usage.outputTokens),
    cachedReadTokens: pick(usage.cachedReadTokens),
    cachedWriteTokens: pick(usage.cachedWriteTokens),
    thoughtTokens: pick(usage.thoughtTokens),
    totalTokens: pick(usage.totalTokens),
  };
}

/** OpenAI `usage` 投影（ACP 官方用量 → 标准字段，绝不二次推算）。 */
function projectUsage(usage: AcpUsageStats | undefined): Record<string, unknown> | undefined {
  if (!usage) return undefined;
  const prompt = Number(usage.inputTokens ?? 0) + Number(usage.cachedReadTokens ?? 0);
  const completion = Number(usage.outputTokens ?? 0) + Number(usage.thoughtTokens ?? 0);
  const total = Number.isFinite(Number(usage.totalTokens))
    ? Math.trunc(Number(usage.totalTokens))
    : prompt + completion;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    prompt_tokens_details: { cached_tokens: Math.trunc(Number(usage.cachedReadTokens ?? 0)) },
    ...(Number.isFinite(Number(usage.cachedWriteTokens))
      ? { cache_write_tokens: Math.trunc(Number(usage.cachedWriteTokens)) }
      : {}),
  };
}

export const IMPERSONATE_NOTICE =
  'Write only the next message from the human player’s perspective. Do not reply as the assistant or continue the assistant’s narration.';

export interface OutboundSegment {
  role: 'system' | 'incremental' | 'sync' | 'user' | 'notice' | 'preset_tail' | 'prefill_hint';
  label: string;
  content: string;
  purpose?: 'swipe' | 'continue' | 'impersonate' | 'impersonate_draft_discard' | 'preset_tail';
}

function resolveTurnIntent(ticket: HumanIntentTicket): PreparedTurn['intent'] {
  if (ticket.type === 'impersonate') return 'impersonate';
  if (isContinueTurn(ticket)) return 'continue';
  if (ticket.type === 'regenerate') return 'regenerate';
  return SWIPE_TYPES.has(ticket.type) || ticket.swiped ? 'swipe' : 'normal';
}

interface PromptPlan {
  segments: OutboundSegment[];
  hasImpersonatePrompt: boolean;
  impersonateSource?: PreparedTurn['impersonateSource'] | 'fallback';
  presetTailCount: number;
}

/** 撤回 / 重生成的中性提示（绝不含任何插件自造人设与文风规则）。 */
const SWIPE_NOTICE =
  'The human is regenerating the previous reply. Produce a fresh alternative response to the current input.';
/** 续写的中性提示。 */
const CONTINUE_NOTICE =
  'The human is asking you to continue the narrative from where it stopped. Continue seamlessly.';

/**
 * ACP 正向真流式引擎。
 *
 * 一个实例服务全部 `chatKey`；Diff 基线按 `chatKey` 隔离保存在内存，
 * 换新档 / 会话重建时清空以强制首轮全量。
 */
export class AcpChatEngine {
  private readonly manager: AcpManagerLike;
  /** 可变广播出口：协调器构造完成后由 `attachBridge` 注入。 */
  private bridgeRef: AcpEngineBridge | null;
  private readonly logger: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  private readonly keepAliveMs: number;
  readonly gate: HumanIntentGate;

  /**
   * `chatKey` -> Diff 基线 + 归属会话 ID。
   *
   * 配置了 `dataDir` / `diffStateFile` 时同时落盘；否则退化为纯内存 Map，
   * 行为与旧版完全一致（既有单测不传目录即不受影响）。
   */
  private readonly pendingImpersonateDraft = new Map<string, boolean>();
  private readonly draftSessionIds = new Map<string, string>();
  private readonly diffStates = new Map<string, AcpDiffStateRecord>();
  /** 当前活跃酒馆聊天键（供 `/ui/status` 绑定展示）。 */
  private activeChatKey = '';
  private activeLedgerRef?: string;
  private readonly generatingRefs = new Map<symbol, string>();

  getProtectedLedgerRefs(): string[] {
    const refs = [...this.generatingRefs.values()];
    if (this.activeLedgerRef) refs.push(this.activeLedgerRef);
    return refs;
  }
  /** 正在流式生成的请求数（`busy` 判定）。 */
  private inFlight = 0;
  private readonly turnQueues = new Map<string, Promise<void>>();
  private readonly partialChunkDirty = new Map<string, string>();
  private readonly updateRequiredNodes = new Set<string>();
  private versionStatus: AcpVersionStatus = {};

  setVersionStatus(status: AcpVersionStatus): void {
    this.versionStatus = status;
  }

  isAgyCliUpdateRequired(nodeId = this.resolveActiveNodeId()): boolean {
    return this.updateRequiredNodes.has(nodeId);
  }

  clearAgyCliUpdateRequired(nodeId = this.resolveActiveNodeId()): void {
    this.updateRequiredNodes.delete(nodeId);
  }

  private observeDriverError(error: unknown, nodeId = this.resolveActiveNodeId()): void {
    if (isAgyCliUpdateRequiredError(error)) this.updateRequiredNodes.add(nodeId);
  }

  private readDriverStatus(chatKey?: string): AcpDriverStatus {
    try {
      return this.manager.getStatus(chatKey);
    } catch (error) {
      this.observeDriverError(error);
      throw error;
    }
  }

  isLocalBusy(): boolean {
    return this.manager.isNodeBusy?.(LOCAL_NODE_ID) ??
      (this.resolveActiveNodeId() === LOCAL_NODE_ID && this.isBusy());
  }

  async reloadIdleAcpDriver(): Promise<void> {
    if (this.isLocalBusy()) throw new Error('本地节点正在生成回复。');
    try {
      if (this.manager.reloadIdleAcpDriver) await this.manager.reloadIdleAcpDriver();
      else if (this.resolveActiveNodeId() === LOCAL_NODE_ID && this.manager.reconnect) {
        await this.manager.reconnect();
      } else return;
      this.clearAccountRuntimeState(LOCAL_NODE_ID);
    } catch (error) {
      this.observeDriverError(error, LOCAL_NODE_ID);
      throw error;
    }
  }
  /** 最近一次全局用量（跨会话兜底展示）。 */
  private lastGlobalUsage: ProtocolUsageStats | null = null;
  /**
   * 当前上下文窗口占用（唯一真相源）。
   *
   * 来源优先级：驱动 `usage_update` 推送（实时）→ 会话恢复时
   * `getSessionStatus(chatKey).lastContextUsage`（刷新页面立刻可见）。
   * 无数据时恒为 `null`，绝不臆造百分比。
   */
  private lastContextUsage: AcpContextUsage | null = null;
  /**
   * `chatKey` -> 最近一次上下文占用快照（`lastContextUsage`）归属的会话 ID。
   *
   * 体积守卫据此判定「已占用 Token 是否属于本轮同一个会话」：只有会话 ID 严格
   * 相同时才把 `used` 计入，杜绝用上一次会话的过时快照误拦正常增量轮。
   */
  private readonly lastContextSessionIdByChat = new Map<string, string>();
  /** 最近一轮酒馆消息角色构成（用于对齐到 ACP 实测 used 输出上下文拆分）。 */
  private lastPromptComposition: RawPromptComposition | null = null;
  /** 最近一次与 `lastContextUsage` 对齐的上下文构成拆分。 */
  private lastContextBreakdown: AcpContextBreakdown | null = null;
  /** 本地用量账本（缺省 `null` = 不记账，纯内存语义）。 */
  private readonly usageLedger: AcpUsageLedger | null;
  /** 上下文占用实时回调（仅在与上次不同且确实变化时触发）。 */
  private readonly onContextUsage:
    | ((usage: AcpContextUsage) => void)
    | null;
  /** 基线落盘路径（空串 = 纯内存语义，绝不触碰磁盘）。 */
  private readonly diffStateFile: string;

  /**
   * 兼容「末尾 assistant 预填」总开关（默认 `false`）。
   *
   * `false` 时 `parsePromptMessages` / `buildDiffPrompt` 完全不进入预填分支，
   * 行为与旧版逐字节一致；`true` 时才剥离末尾 assistant 并改以
   * `### Prefill Hint` 追加到提示词尾部（且续写轮永不生效）。
   */
  private compatAssistantPrefill = false;

  /* ---------------- Batch 2：会话保鲜与长对话保活 ---------------- */

  /** 当前会话保鲜策略（缺省 `sticky` = 100% 旧行为）。 */
  private sessionPolicy: AcpSessionPolicy = 'sticky';

  /** 独立开关：命中实质脏改时自动洗白（缺省 `false`）。 */
  private autoCleanOnDirty = false;

  /** 定期自动换新配置（缺省双条件启用：25 轮 / 350K Token）。 */
  private autoRefreshConfig: AcpAutoRefreshConfig = defaultAutoRefreshConfig();

  /** `chatKey` -> 该对话最近一次实测的上下文窗口占用（避免多对话串用全局 `lastContextUsage`）。 */
  private readonly lastContextUsageByChat = new Map<string, AcpContextUsage>();

  /** 当前长对话预设保活配置（缺省关闭 = 零字节注入）。 */
  private keepAliveConfig: AcpKeepAliveConfig = {
    mode: 'off',
    intervalTurns: 5,
    customText: '',
  };

  /**
   * 三层提示词编排存储（缺省 `null` = 100% 旧行为）。
   *
   * 注入后：尾部提醒改由 `tail-dispatch` + `PreInvocation` Hook 投递，
   * 旧 `custom` 保活文案绝不重复拼进用户消息。
   */
  private promptLayersStore: AcpPromptLayersStoreLike | null = null;

  /**
   * 按节点和对话记录会话创建时的系统提示词与工具护栏（仅内存）。
   * 恢复旧会话时若无记录，则以首次恢复时的生效配置为基线。
   */
  private readonly appliedSystemPromptByChat = new Map<string, {
    sessionId: string;
    systemPrompt: string;
    toolGuardrailMode?: NarrativeToolGuardrailMode;
  }>();

  /**
   * 上一次成功同步到磁盘的 `AGENTS.md` 指纹（`workspaceDir + '\0' + agentsText`）。
   *
   * 内容一致时**零写盘**；同时会核对磁盘真实状态，防止被外部删除 / 改写后
   * 仍然误判为「已同步」。`null` 表示缓存无效，下次必须强制核对。
   */
  private lastSyncedAgentsKey: string | null = null;

  /**
   * 按「内容」判定的 `AGENTS.md` 在途批次（极轻量串行锁）。
   *
   * - `count === 0`：无任何在途回合，直接放行并成为新批次持有者；
   * - `text === desiredAgents`：与在途批次**内容完全一致**，零排队共享同一批；
   * - 否则（不同 `AGENTS.md` 并发）：等待前一批全部结束（`count` 归零）后再切换，
   *   彻底杜绝两个不同内容互相踩踏同一份 `AGENTS.md`。
   */
  private activeAgentsInFlight: {
    text: string;
    count: number;
    waiters: Array<() => void>;
  } = { text: '', count: 0, waiters: [] };

  /**
   * 会话被重建 / 换新后的回调（供控制器清零 `systemPromptNeedsSessionRefresh`）。
   *
   * 纯内存回调，绝不抛错、绝不写日志。
   */
  private sessionRebuiltHandler: (() => void) | null = null;

  /**
   * `chatKey` -> 连续划卡次数。
   *
   * 收到 swipe / regenerate 票据时 `+1`；正常前进（send / continue）或换新会话
   * 时清零。**纯内存 Map，绝不落盘**。
   */
  private readonly consecutiveSwipesByChat = new Map<string, number>();

  /** `chatKey` -> 当前待下发的会话保鲜提醒（无提醒时不缺席）。 */
  private readonly sessionRefreshHintByChat = new Map<string, AcpSessionRefreshHint>();

  /**
   * `chatKey` -> 自动换新冷却锁标记。
   *
   * 语义：某 `chatKey` 执行过一次 `auto_clean` 自动换新后置位；**至少**需要成功
   * 推进 1 轮正常对话才允许再次自动换新（防止特殊预设导致每轮死循环重建）。
   */
  private readonly autoCleanLockByChat = new Set<string>();

  /**
   * `chatKey` -> 距上一次保活刷新的增量轮数。
   *
   * 只在 `diff.mode === 'incremental'` 且成功提交基线时推进 / 清零。
   */
  private readonly incrementalTurnsSinceKeepAliveByChat = new Map<string, number>();

  /**
   * `chatKey` -> 「⚡ 立刻保活」一次性预约。
   *
   * 纯内存 Map，**绝不落盘**：`true` 表示已预约下一轮立刻保活。
   * 只在 `commitBaseline()` 正常提交基线时消费；用户取消 / 报错中止一律保留，
   * 下次发送继续生效。换新会话时与其它运行期状态一起清空。
   */
  private readonly forceKeepAliveOnceByChat = new Map<string, AcpKeepAliveOnceKind>();

  /**
   * `chatKey` -> 当前会话最近一轮**成功完成**的时间戳（ms）。
   *
   * 驱动 `cacheFreshness.lastTurnAt`；换新会话时立刻清零（回到 `null`）。
   */
  private readonly lastTurnCompletedAtByChat = new Map<string, number>();

  /**
   * 被手动换新（`handleFreshSession`）显式清空过的 `chatKey` 集合。
   *
   * **纯内存哨兵，绝不落盘**：该 `chatKey` 在换新后必须严格保持
   * `cacheFreshness.lastTurnAt === null`，绝不允许从本地账本回填上一档会话的
   * 旧时间戳；只有下一轮新对话真正完成（`afterTurnCommitted`）才解除哨兵。
   */
  private readonly freshlyClearedChats = new Set<string>();

  /** 提示词检视器的运行期轨迹（**纯内存环形缓冲，绝不落盘 / 绝不写日志**）。 */
  private readonly promptTraceStores = new Map<string, AcpPromptTraceStore>();

  private getPromptTraceStore(nodeId: string, createIfMissing = false) {
    const id = nodeId.trim() || LOCAL_NODE_ID;
    let store = this.promptTraceStores.get(id);
    if (!store && createIfMissing) {
      store = new AcpPromptTraceStore();
      this.promptTraceStores.set(id, store);
    }
    return store;
  }

  /** 兼容旧的本机诊断接口。 */
  get promptTraceStore(): AcpPromptTraceStore {
    return this.getPromptTraceStore(LOCAL_NODE_ID, true)!;
  }

  /**
   * ACP 数据目录（仅用于只读解析 `agy acp` 自己的 transcript_full.jsonl）。
   *
   * 空串表示按「环境变量 → bridge-config.json → 缺省目录」就地解析。
   */
  private readonly acpAppDataDir: string;

  /**
   * 插件数据目录（用于解析 `bridge-config.json` 的 `acpAppDataDir`）。
   *
   * 优先取 `options.pluginDataDir`，缺省回退 `options.dataDir`：这样
   * `resolveTranscriptPath` 与 `buildAcpPromptsResponse` 用的是同一份目录，
   * 绝不会出现「检视端点读得到、绝对轮号算不出」的第二套真相源（#15）。
   */
  private readonly pluginDataDir: string;

  /** 内存环形诊断日志（缺省 null = 静默）。 */
  private readonly diagnosticLog: AcpDiagnosticLog | null;

  /**
   * 账号登录态失效回调（缺省 null = 静默）。
   *
   * 只在错误被分类为 `acp_auth_required` 时触发；供上层控制器联动清空账号
   * 登录缓存。回调异常一律吞掉，绝不影响原有错误返回。
   */
  private readonly onAuthInvalidated: (() => void) | null;

  /**
   * 单轮 USER_INPUT 语义分片回调（缺省 null = 静默）。
   *
   * 只在真正拆成 >= 2 片时触发一次；载荷绝不含任何提示词正文。
   */
  private readonly onPromptChunked: ((notice: AcpPromptChunkedNotice) => void) | null;

  constructor(options: AcpChatEngineOptions) {
    if (!options || !options.manager) {
      throw new TypeError('AcpChatEngine 需要合法的 manager');
    }
    this.manager = options.manager;
    this.bridgeRef = options.bridge ?? null;
    this.keepAliveMs = Math.max(
      10,
      Math.trunc(Number(options.keepAliveMs) || ACP_SSE_KEEPALIVE_MS),
    );
    this.logger =
      typeof options.logger === 'function' ? options.logger : () => {};
    this.gate = options.gate ?? new HumanIntentGate();
    this.usageLedger = options.usageLedger ?? null;
    this.diagnosticLog = options.diagnosticLog ?? null;
    this.onContextUsage =
      typeof options.onContextUsage === 'function'
        ? options.onContextUsage
        : null;
    this.onAuthInvalidated =
      typeof options.onAuthInvalidated === 'function'
        ? options.onAuthInvalidated
        : null;
    this.onPromptChunked =
      typeof options.onPromptChunked === 'function'
        ? options.onPromptChunked
        : null;
    this.diffStateFile = resolveDiffStateFile(options);
    this.compatAssistantPrefill = options.compatAssistantPrefill === true;
    // Batch 2：策略与保活配置缺省即为「sticky / off」，兼容旧 `auto_clean` 无缝映射。
    const rawPolicyOption = options.acpSessionPolicy;
    const legacyAutoClean =
      typeof rawPolicyOption === 'string' &&
      rawPolicyOption.trim().toLowerCase() === 'auto_clean';
    this.sessionPolicy =
      rawPolicyOption === 'auto_refresh' || rawPolicyOption === 'stateless'
        ? (rawPolicyOption as AcpSessionPolicy)
        : 'sticky';
    this.autoCleanOnDirty =
      typeof options.acpAutoCleanOnDirty === 'boolean'
        ? options.acpAutoCleanOnDirty === true
        : legacyAutoClean;
    this.autoRefreshConfig = normalizeAutoRefreshConfig(options.acpAutoRefresh);
    this.keepAliveConfig = normalizeKeepAliveConfig(options.acpKeepAlive);
    this.promptLayersStore = options.promptLayersStore ?? null;
    this.acpAppDataDir =
      typeof options.acpAppDataDir === 'string' ? options.acpAppDataDir.trim() : '';
    const explicitPluginDataDir =
      typeof options.pluginDataDir === 'string' ? options.pluginDataDir.trim() : '';
    this.pluginDataDir =
      explicitPluginDataDir ||
      (typeof options.dataDir === 'string' ? options.dataDir.trim() : '');
    if (this.diffStateFile) this.loadDiffStates();
  }

  /* ---------------- 会话 / 状态 ---------------- */

  /** 绑定广播出口（生产在协调器构造完成后调用；缺省时纯引擎静默）。 */
  attachBridge(bridge: AcpEngineBridge | null): void {
    this.bridgeRef = bridge;
  }

  /**
   * 注入 / 替换三层提示词编排存储（可传 `null` 恢复 100% 旧行为）。
   *
   * 幂等：控制器构造完成后调用一次即可；替换本身绝不触碰磁盘。
   */
  attachPromptLayersStore(store: AcpPromptLayersStoreLike | null): void {
    this.promptLayersStore = store ?? null;
  }

  /** 当前注入的提示词编排存储（未注入时为 `null`）。 */
  getPromptLayersStore(): AcpPromptLayersStoreLike | null {
    return this.promptLayersStore;
  }

  /**
   * 该 `chatKey` 是否**确实存在活跃 ACP 会话**（`session/new` 已建档或已恢复）。
   *
   * 判据（任一成立即为真）：
   * 1. 会话管理器实时状态里存在合法非空 `sessionId`；
   * 2. 跨进程恢复的 Diff 基线里存在合法非空 `sessionId`（`session/resume` 可用）；
   *
   * 刚被手动换新 / 无状态回收（`freshlyClearedChats`）的 `chatKey` 恒为 `false`，
   * 大厅（空 `chatKey`）同样恒为 `false`：绝不把「还没发过首轮」误判成有会话。
   */
  /** 当前活跃节点 ID（缺省回落 `local`，绝不抛错）。 */
  private resolveActiveNodeId(): string {
    try {
      if (typeof this.manager.getActiveNodeId === 'function') {
        const id = String(this.manager.getActiveNodeId() ?? '').trim();
        if (id) return id;
      }
      if (typeof this.manager.getActiveNodeInfo === 'function') {
        const id = String(this.manager.getActiveNodeInfo()?.id ?? '').trim();
        if (id) return id;
      }
    } catch {
      // 忽略驱动读取异常，安全回落 local。
    }
    return LOCAL_NODE_ID;
  }

  /** 当前活跃节点名称（缺省回落 `本地节点` 或节点 ID）。 */
  private resolveActiveNodeName(nodeId?: string): string {
    try {
      if (typeof this.manager.getActiveNodeName === 'function') {
        const name = String(this.manager.getActiveNodeName() ?? '').trim();
        if (name) return name;
      }
      if (typeof this.manager.getActiveNodeInfo === 'function') {
        const name = String(this.manager.getActiveNodeInfo()?.name ?? '').trim();
        if (name) return name;
      }
    } catch {
      // 忽略驱动读取异常。
    }
    const resolvedId = String(nodeId ?? '').trim() || this.resolveActiveNodeId();
    return resolvedId === LOCAL_NODE_ID ? '本地节点' : resolvedId;
  }

  /** 将 `(nodeId, chatKey)` 组合成隔离复合键（`local` 保持裸 `chatKey` 以兼容白盒单测，远端节点带节点前缀，杜绝跨节点状态串扰）。 */
  private scopeKey(chatKey: string, nodeId?: string): string {
    const resolvedNode = String(nodeId ?? '').trim() || this.resolveActiveNodeId();
    if (resolvedNode === LOCAL_NODE_ID) return chatKey;
    return `${resolvedNode}${DIFF_STATE_SCOPE_SEP}${chatKey}`;
  }

  /** 拆分复合键为 `{ nodeId, chatKey }`（未含分隔符时归入 `local`）。 */
  private splitScopeKey(scopedKey: string): { nodeId: string; chatKey: string } {
    const idx = scopedKey.indexOf(DIFF_STATE_SCOPE_SEP);
    if (idx <= 0) {
      return { nodeId: LOCAL_NODE_ID, chatKey: scopedKey };
    }
    return {
      nodeId: scopedKey.slice(0, idx) || LOCAL_NODE_ID,
      chatKey: scopedKey.slice(idx + DIFF_STATE_SCOPE_SEP.length),
    };
  }

  hasActiveSessionForChat(chatKey: string): boolean {
    return !!this.activeSessionIdForChat(chatKey);
  }

  private activeSessionIdForChat(chatKey: string): string {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return '';
    const sk = this.scopeKey(key);
    // 刚被手动换新 / 无状态回收：严格视为「没有活跃会话」，绝不误亮刷新提示。
    if (this.freshlyClearedChats.has(sk)) return '';
    // 1) 会话管理器实时状态是**权威证据**：只要驱动确实绑定了非空 sessionId
    //    就代表该对话已经建过档（`session/new` 已真实发生）。
    try {
      const status = this.readDriverStatus(key);
      const live = String(status?.session?.sessionId ?? '').trim();
      if (live.length > 0) return live;
    } catch {
      // 驱动不可用：继续看跨进程恢复的 Diff 基线。
    }
    // 2) 服务重启早期驱动尚未建会话，但磁盘基线里恢复了合法会话 ID：
    //    同属「该对话已有可恢复的 ACP 会话」。
    const stored = String(this.diffStates.get(sk)?.sessionId ?? '').trim();
    return isValidAcpSessionId(stored) ? stored : '';
  }

  /** 该 `chatKey` 建档时真正下发的 `systemPrompt` 快照（无记录时 `null`）。 */
  getAppliedSystemPromptForChat(chatKey: string): string | null {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return null;
    const applied = this.appliedSystemPromptByChat.get(this.scopeKey(key));
    return applied?.systemPrompt ?? null;
  }

  /**
   * 精确判定「当前生效 `systemPrompt` 是否需要换新会话才会生效」。
   *
   * 红线（彻底消除未进对话 / 未发首轮误提示）：
   * - 该 `chatKey` **没有**活跃 ACP 会话 → 恒 `false`；
   * - 从未记录过建档基线（`applied === null`）→ 恒 `false`；
   * - 否则仅在「当前生效值 !== 建档快照」时为 `true`。
   */
  needsSystemPromptRefreshForChat(
    chatKey: string,
    currentEffectiveSystemPrompt: string,
    currentToolGuardrailMode?: NarrativeToolGuardrailMode,
  ): boolean {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return false;
    const applied = this.appliedSystemPromptByChat.get(this.scopeKey(key));
    if (!applied?.sessionId || applied.sessionId !== this.activeSessionIdForChat(key)) return false;
    return currentEffectiveSystemPrompt !== applied.systemPrompt || (
      currentToolGuardrailMode !== undefined && applied.toolGuardrailMode !== undefined &&
      currentToolGuardrailMode !== applied.toolGuardrailMode
    );
  }

  /**
   * 作废 `AGENTS.md` 同步缓存（外部改写配置后由控制器调用）。
   *
   * 只清指纹、**绝不写盘**：下一次回合开始前会强制核对磁盘真实状态并按需重同步。
   */
  invalidateAgentsSyncCache(): void {
    this.lastSyncedAgentsKey = null;
  }

  /** 某 `chatKey` 当前生效的 `AGENTS.md` 文本（未注入 store / 异常时为空串）。 */
  private resolveDesiredAgentsForChat(chatKey: string): string {
    const store = this.promptLayersStore;
    if (!store) return '';
    try {
      return String(store.getEffectiveSections(chatKey)?.agents ?? '');
    } catch {
      return '';
    }
  }

  /**
   * 计算本轮工作区磁盘同步串行键（覆盖 `AGENTS.md` + 工具提示词模式 / 作用域 / 已启用 ID 列表）。
   *
   * 绝不含任何工具提示词正文，仅用元信息区分不同 Plan C / 技能集，防止两个拥有相同
   * 433 B `AGENTS.md` 但启用不同原生 Skill 的对话在 `.agents/skills/` 上互相踩踏；
   * 相同指纹的并发回合仍保持零等待共享槽位。
   */
  private resolveAgentsSyncSlotKey(chatKey: string, desiredAgents: string): string {
    const store = this.promptLayersStore;
    if (!store) return desiredAgents;
    try {
      const config = store.getConfig(chatKey);
      const mode = resolveToolPromptMode(config?.toolPromptMode);
      const readPolicy = resolveToolPromptReadPolicy(config?.toolPromptReadPolicy);
      const enabledIds = getEnabledToolPrompts(config?.toolPrompts)
        .map((item) => item.id)
        .sort()
        .join(',');
      const scopeDir =
        typeof store.getToolPromptScopeDir === 'function'
          ? String(store.getToolPromptScopeDir(chatKey) ?? '')
          : typeof store.hasChatOverride === 'function' && store.hasChatOverride(chatKey)
            ? 'chat:' + chatKey
            : 'global';
      return (
        desiredAgents +
        '\u0000' +
        mode + (mode === 'native_skill' ? ':' + chatKey : '') +
        '\u0000' +
        readPolicy +
        '\u0000' +
        scopeDir +
        '\u0000' +
        enabledIds
      );
    } catch {
      return desiredAgents;
    }
  }

  /** 某 `chatKey` 当前生效的 `systemPrompt` 文本（未注入 store / 异常时为空串）。 */
  private resolveDesiredSystemPromptForChat(chatKey: string): string {
    const store = this.promptLayersStore;
    if (!store) return '';
    try {
      return String(store.getEffectiveSections(chatKey)?.systemPrompt ?? '');
    } catch {
      return '';
    }
  }

  /**
   * 某 `chatKey` 当前生效的工具提示词护栏模式：
   * - 未启用任何工具提示词（0 条）→ `'none'`（保持原样 3 行严格禁工具护栏）；
   * - 已启用 >= 1 条工具提示词 → 按当前读取策略返回 `'always'` 或 `'on_demand'`，
   *   消除 `systemPrompt.append` 禁令与 `AGENTS.md` / 原生 `<skills>` 的左右互搏。
   */
  private resolveDesiredToolGuardrailModeForChat(chatKey: string): NarrativeToolGuardrailMode {
    const store = this.promptLayersStore;
    if (!store) return 'none';
    try {
      const config = store.getConfig(chatKey);
      const enabled = getEnabledToolPrompts(config?.toolPrompts);
      if (enabled.length === 0) return 'none';
      return resolveToolPromptReadPolicy(config?.toolPromptReadPolicy);
    } catch {
      return 'none';
    }
  }

  /**
   * 取得一轮的 `AGENTS.md` 串行槽位（按内容判定，绝不无脑排队）。
   *
   * - 无在途批次 → 立刻成为持有者（零等待）；
   * - 与在途批次内容完全一致 → 共享同一批（零等待，计数 +1）；
   * - 内容不同 → 挂起等待，前一批全部结束后重新竞争，直到成为持有者。
   *
   * @returns 幂等的释放函数（**必须**在该轮真正结束的 `finally` 中调用）。
   */
  private async acquireAgentsSyncSlot(desiredAgents: string): Promise<() => void> {
    const state = this.activeAgentsInFlight;
    for (;;) {
      if (state.count === 0) {
        state.text = desiredAgents;
        state.count = 1;
        return () => this.releaseAgentsSyncSlot();
      }
      if (state.text === desiredAgents) {
        state.count += 1;
        return () => this.releaseAgentsSyncSlot();
      }
      await new Promise<void>((resolve) => {
        state.waiters.push(resolve);
      });
    }
  }

  /** 释放在途槽位：计数归零后唤醒全部等待者重新竞争。 */
  private releaseAgentsSyncSlot(): void {
    const state = this.activeAgentsInFlight;
    state.count = Math.max(0, state.count - 1);
    if (state.count > 0) return;
    state.text = '';
    const waiters = state.waiters.splice(0, state.waiters.length);
    for (const wake of waiters) {
      try {
        wake();
      } catch {
        // 唤醒失败绝不阻断收尾。
      }
    }
  }

  /**
   * 把某对话生效的 `AGENTS.md` 同步到工作区（内容比对缓存，内容不变零写盘）。
   *
   * 同步失败时中止本轮，避免沿用其他对话的工作区。
   */
  private syncAgentsMdForChat(workspaceDir: string, agentsText: string): void {
    if (!workspaceDir) return;
    const desired = typeof agentsText === 'string' ? agentsText : '';
    const fingerprint = workspaceDir + '\u0000' + desired;
    // 1) 内容指纹命中 + 磁盘存在性一致 → **零 IO 零写盘**直接返回。
    if (
      this.lastSyncedAgentsKey === fingerprint &&
      this.agentsMdPresenceMatches(workspaceDir, desired)
    ) {
      return;
    }
    // 2) 指纹失效（切换对话 / 外部改写 / 缓存作废）但磁盘内容已经一致 →
    //    只刷新指纹，绝不重复写盘。
    if (this.agentsMdMatchesDisk(workspaceDir, desired)) {
      this.lastSyncedAgentsKey = fingerprint;
      return;
    }
    // 3) 真正需要切换：原子写入（空内容 = 物理删除）。
    try {
      syncWorkspaceAgentsMd(workspaceDir, desired);
      this.lastSyncedAgentsKey = fingerprint;
    } catch (error) {
      // 只回显错误码，绝不回显任何提示词正文 / 未脱敏路径。
      this.lastSyncedAgentsKey = null;
      throw error;
    }
  }

  /** 磁盘上的 `AGENTS.md` 存在性是否与期望一致（空内容 = 文件必须不存在）。 */
  private agentsMdPresenceMatches(workspaceDir: string, desired: string): boolean {
    try {
      const exists = fs.existsSync(path.join(workspaceDir, ACP_AGENTS_MD_FILE_NAME));
      return desired.trim().length === 0 ? !exists : exists;
    } catch {
      return false;
    }
  }

  /** 磁盘上的 `AGENTS.md` 是否与期望内容完全一致（防止外部删除 / 改写）。 */
  private agentsMdMatchesDisk(workspaceDir: string, desired: string): boolean {
    const file = path.join(workspaceDir, ACP_AGENTS_MD_FILE_NAME);
    try {
      if (desired.trim().length === 0) return !fs.existsSync(file);
      if (!fs.existsSync(file)) return false;
      return fs.readFileSync(file, 'utf8') === desired;
    } catch {
      return false;
    }
  }

  /** 注册「会话已重建 / 换新」回调（控制器据此清零刷新提示）。 */
  setSessionRebuiltHandler(handler: (() => void) | null): void {
    this.sessionRebuiltHandler = typeof handler === 'function' ? handler : null;
  }

  /**
   * 动态更新工具提示词护栏放行模式（仅当会话管理器支持时生效）。
   */
  setToolGuardrailMode(mode: NarrativeToolGuardrailMode): boolean {
    const manager = this.manager as AcpManagerLike & {
      setToolGuardrailMode?: (value: NarrativeToolGuardrailMode) => void;
    };
    if (typeof manager.setToolGuardrailMode !== 'function') return false;
    try {
      manager.setToolGuardrailMode(mode);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 动态更新自定义 `systemPrompt` 追加（恒由会话管理器前置内置护栏）。
   *
   * @returns 会话管理器是否真的支持该能力。
   */
  setCustomSystemPromptAppend(text: string): boolean {
    const manager = this.manager as AcpManagerLike & {
      setCustomSystemPromptAppend?: (value: string) => void;
    };
    if (typeof manager.setCustomSystemPromptAppend !== 'function') return false;
    try {
      manager.setCustomSystemPromptAppend(typeof text === 'string' ? text : '');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 设置当前活跃聊天键（`POST /ui/active-chat` / 人类意图自动跟随）。
   *
   * 切换聊天 / 恢复会话时同步该会话的 `lastContextUsage`：刷新页面后外部状态栏
   * 的上下文百分比胶囊必须**立刻**有值，而不是等到下一轮生成才出现。
   */
  setActiveChatKey(chatKey: string, identity?: AcpLedgerChatIdentity): string {
    const key = this.applyActiveChatKey(chatKey);
    if (key && identity) this.activeLedgerRef = this.usageLedger?.chatRefFor?.(identity);
    if (key) this.syncContextUsageFromSession(key);
    return this.activeChatKey;
  }

  /** 当前上下文窗口占用（`null` 表示暂无数据）。 */
  getContextUsage(): AcpContextUsage | null {
    return this.lastContextUsage;
  }

  /** 当前上下文窗口构成拆分（`null` 表示暂无数据）。 */
  getContextBreakdown(): AcpContextBreakdown | null {
    return this.lastContextBreakdown;
  }

  /**
   * 只写入活跃聊天键（**不**同步会话占用）。
   *
   * `freshSession` 必须用它：换新档后刚清零的占用绝不能被会话记录里的旧值
   * 重新灌回来。
   */
  private applyActiveChatKey(chatKey: string): string {
    const key = normalizeAcpChatKey(chatKey);
    if (key && key !== this.activeChatKey) {
      this.activeChatKey = key;
      this.activeLedgerRef = undefined;
    }
    return this.activeChatKey;
  }

  /** 当前活跃聊天键。 */
  getActiveChatKey(): string {
    return this.activeChatKey;
  }

  /** 该 `chatKey` 是否正在流式生成。 */
  isBusy(chatKey?: string): boolean {
    if (this.inFlight > 0 || this.activeAgentsInFlight.count > 0) return true;
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey;
    if (!key) return false;
    try {
      return this.readDriverStatus(key).session?.busy === true;
    } catch {
      return false;
    }
  }

  private invalidateLostSession(error: unknown, chatKey: string, nodeId: string): void {
    const code = (error as { code?: string })?.code;
    if (code === 'REMOTE_NODE_SESSION_LOST' || code === 'ACP_SESSION_LOST') {
      this.resetDiffBaseline(chatKey, nodeId);
    }
  }

  /** 清空指定 `chatKey` 的 Diff 基线（换新档 / 会话重建时强制首轮全量）。 */
  resetDiffBaseline(chatKey: string, nodeId?: string): boolean {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return false;
    const sk = this.scopeKey(key, nodeId);
    this.pendingImpersonateDraft.delete(sk);
    this.draftSessionIds.delete(sk);
    const removed = this.diffStates.delete(sk);
    // 只有真的删除成功才落盘：避免空转写盘，也避免无意义的时间戳抖动。
    if (removed) this.persistDiffStates();
    return removed;
  }

  /**
   * 清空全部 Diff 基线。
   *
   * 注意：**刻意不清空**手动换新哨兵 `freshlyClearedChats` —— 换新后的严格归零
   * 语义必须一直保留到该 `chatKey` 下一轮新对话真正完成（由
   * `afterTurnCommitted` 解除），清基线绝不能让它悄悄恢复成旧会话的时间戳。
   */
  clearAllDiffBaselines(): void {
    const hadAny = this.diffStates.size > 0;
    this.pendingImpersonateDraft.clear();
    this.draftSessionIds.clear();
    this.diffStates.clear();
    if (hadAny) this.persistDiffStates();
  }

  /** 引擎状态快照（纯内存读取，无需任何 I/O）。 */
  getStatusSnapshot(chatKeyHint?: string): AcpEngineStatusSnapshot {
    const key = normalizeAcpChatKey(chatKeyHint) || this.activeChatKey;
    let status: AcpDriverStatus | null = null;
    try {
      status = this.readDriverStatus(key);
    } catch {
      status = null;
    }
    const session: AcpSessionStatus | null = status?.session ?? null;
    return {
      chatKey: key,
      engineMode: 'acp',
      acpConnected: status?.connected === true,
      acpSessionId: session?.sessionId ?? null,
      contextUsage: this.lastContextUsage,
      // 绝不对前端撒谎：ACP 状态永远上报**真实生效**的模型 ID。
      // 用户选「默认模型」时也不再回显空串，否则选择器会先跳到「默认模型」
      // 再被下一轮真实模型覆盖，表现为可见的回弹跳动。
      selectedModel: status?.selectedModel || this.safeSelectedModel(),
      lastUsage: toProtocolUsage(session?.lastUsage) ?? this.lastGlobalUsage,
      busy: this.inFlight > 0 || session?.busy === true,
      totalSessions: Math.max(0, Number(status?.totalSessions) || 0),
      compatAssistantPrefill: this.compatAssistantPrefill === true,
      acpSessionPolicy: this.sessionPolicy,
      acpAutoCleanOnDirty: this.autoCleanOnDirty === true,
      acpAutoRefresh: { ...this.autoRefreshConfig },
      sessionTurnCount: this.getSessionTurnCount(key),
      sessionRefreshHint: this.getSessionRefreshHint(key),
      acpKeepAlive: { ...this.keepAliveConfig },
      cacheFreshness: this.getCacheFreshness(key),
      keepAlivePendingOnce: this.getKeepAlivePendingOnce(key),
    };
  }

  /* ---------------- 兼容预填开关 ---------------- */

  /** 当前是否开启「兼容末尾 assistant 预填」（默认 `false`）。 */
  getCompatAssistantPrefill(): boolean {
    return this.compatAssistantPrefill === true;
  }

  /**
   * 设置「兼容末尾 assistant 预填」开关。
   *
   * 只改运行时内存态（持久化由 `persistCompatAssistantPrefill` 负责），
   * 并立即广播一次状态，让所有已连接的 UI 同步到最新开关。
   *
   * @returns 规范化后的最终开关值（非布尔输入一律按 `false` 处理）。
   */
  setCompatAssistantPrefill(enabled: boolean): boolean {
    this.compatAssistantPrefill = enabled === true;
    this.broadcastStatus(this.activeChatKey);
    return this.compatAssistantPrefill;
  }

  /* ---------------- Batch 2：会话保鲜策略 / 保活配置 ---------------- */

  /** 当前会话保鲜策略（缺省 `sticky`）。 */
  getSessionPolicy(): AcpSessionPolicy {
    return this.sessionPolicy;
  }

  /**
   * 设置会话保鲜策略（运行期内存态）。
   *
   * 只改内存并广播一次状态；持久化由控制器的 `persistAcpPreferences` 负责。
   *
   * @returns 规范化后的最终策略（非法值回落 `sticky`）。
   */
  setSessionPolicy(policy: AcpSessionPolicy): AcpSessionPolicy {
    const raw = policy as unknown as string;
    this.sessionPolicy =
      raw === 'auto_refresh' || raw === 'stateless' ? (raw as AcpSessionPolicy) : 'sticky';
    // 切离定期自动换新模式时清理残留的「首轮上下文超阈值」提示，避免过时红点留在其他模式。
    if (this.sessionPolicy !== 'auto_refresh') {
      for (const [key, hint] of this.sessionRefreshHintByChat.entries()) {
        if (hint.reason === 'auto_refresh_context_exceeded') {
          this.sessionRefreshHintByChat.delete(key);
        }
      }
    }
    this.broadcastStatus(this.activeChatKey);
    return this.sessionPolicy;
  }

  /** 当前「大改自动洗白」独立开关（缺省 `false`）。 */
  getAutoCleanOnDirty(): boolean {
    return this.autoCleanOnDirty === true;
  }

  /** 设置「大改自动洗白」独立开关（运行期内存态）。 */
  setAutoCleanOnDirty(enabled: boolean): boolean {
    this.autoCleanOnDirty = enabled === true;
    this.broadcastStatus(this.activeChatKey);
    return this.autoCleanOnDirty;
  }

  /** 当前定期自动换新配置（缺省双条件启用）。 */
  getAutoRefreshConfig(): AcpAutoRefreshConfig {
    return { ...this.autoRefreshConfig };
  }

  /**
   * 设置定期自动换新配置（运行期内存态）。
   *
   * 当用户调高 `maxContextTokens` 或关闭 `byContext` 时，自动解除受影响对话的
   * `contextFloorExceeded` 哨兵并清理 `auto_refresh_context_exceeded` 提示。
   */
  setAutoRefreshConfig(config: AcpAutoRefreshConfig): AcpAutoRefreshConfig {
    this.autoRefreshConfig = normalizeAutoRefreshConfig(config);
    let dirty = false;
    for (const [scopedKey, record] of this.diffStates.entries()) {
      if (record.contextFloorExceeded !== true) continue;
      const { nodeId, chatKey: parsedChatKey } = this.splitScopeKey(scopedKey);
      const usage = this.resolveContextUsageForChat(parsedChatKey, nodeId);
      if (
        !this.autoRefreshConfig.byContext ||
        !usage ||
        usage.used < this.autoRefreshConfig.maxContextTokens
      ) {
        delete record.contextFloorExceeded;
        dirty = true;
        if (this.sessionRefreshHintByChat.get(scopedKey)?.reason === 'auto_refresh_context_exceeded') {
          this.sessionRefreshHintByChat.delete(scopedKey);
        }
      }
    }
    if (dirty) this.persistDiffStates();
    this.broadcastStatus(this.activeChatKey);
    return { ...this.autoRefreshConfig };
  }

  /** 当前会话在当前 ACP 会话内已完成的轮数（含划卡；旧记录回落 `turnLayers.length`）。 */
  getSessionTurnCount(chatKey?: string, nodeId?: string): number {
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey;
    if (!key) return 0;
    const record = this.diffStates.get(this.scopeKey(key, nodeId));
    if (!record) return 0;
    if (
      typeof record.sessionTurnCount === 'number' &&
      Number.isFinite(record.sessionTurnCount) &&
      record.sessionTurnCount >= 0
    ) {
      return Math.trunc(record.sessionTurnCount);
    }
    return Array.isArray(record.state?.turnLayers) ? record.state.turnLayers.length : 0;
  }

  /** 按 `(nodeId, chatKey)` 隔离读取上下文窗口占用，绝不将其他对话或节点的占用串用到当前对话。 */
  private resolveContextUsageForChat(chatKey: string, nodeId?: string, sessionId = ''): AcpContextUsage | null {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return null;
    const targetNodeId = String(nodeId ?? '').trim() || this.resolveActiveNodeId();
    const sk = this.scopeKey(key, targetNodeId);
    const perChat = this.lastContextUsageByChat.get(sk);
    const storedSessionId = sessionId || this.diffStates.get(sk)?.sessionId || '';
    const owner = this.lastContextSessionIdByChat.get(sk);
    if (perChat && (!storedSessionId || owner === storedSessionId)) return perChat;
    if (targetNodeId === this.resolveActiveNodeId()) {
      try {
        const status = this.readDriverStatus(key);
        const fromManager = normalizeAcpContextUsage(status?.session?.lastContextUsage);
        if (fromManager && (!storedSessionId || status?.session?.sessionId === storedSessionId)) return fromManager;
      } catch {
        // 忽略驱动读取失败，走兜底。
      }
      // 仅在尚未记录过任何按 chatKey 隔离的占用（如白盒单测直接注入 lastContextUsage）
      // 且当前活跃对话就是 key 时才回落全局快照，彻底杜绝真实多对话串用。
      if (
        nodeId === undefined &&
        this.lastContextUsage &&
        this.lastContextUsageByChat.size === 0 &&
        this.lastContextSessionIdByChat.size === 0 &&
        this.activeChatKey === key
      ) {
        return this.lastContextUsage;
      }
    }
    return null;
  }

  /**
   * 统一的回合前会话重建辅助方法（供 `stateless`、`auto_refresh`、`acpAutoCleanOnDirty` 复用）。
   *
   * @returns `resetSession` 是否成功执行（关闭失败仍作废基线，下一轮走全量重建）。
   */
  private async resetSessionBeforeTurn(
    chatKey: string,
    modelForRequest?: string,
  ): Promise<boolean> {
    let resetApplied = false;
    try {
      await this.manager.resetSession(chatKey, modelForRequest);
      resetApplied = true;
    } catch (error) {
      this.observeDriverError(error);
      resetApplied = false;
    }
    const sk = this.scopeKey(chatKey);
    this.appliedSystemPromptByChat.delete(sk);
    this.resetDiffBaseline(chatKey);
    this.resetFreshnessRuntimeState(chatKey);
    this.resetTailTurnForChat(chatKey);
    this.notifySessionRebuilt();
    this.freshlyClearedChats.add(sk);
    this.lastContextUsageByChat.delete(sk);
    this.lastContextSessionIdByChat.delete(sk);
    this.lastContextUsage = null;
    this.lastPromptComposition = null;
    this.lastContextBreakdown = null;
    return resetApplied;
  }

  /** 当前长对话预设保活配置（缺省关闭）。 */
  getKeepAliveConfig(): AcpKeepAliveConfig {
    return { ...this.keepAliveConfig };
  }

  /**
   * 设置长对话预设保活配置（运行期内存态）。
   *
   * @returns 规范化后的最终配置（全部字段夹取到合法范围）。
   */
  setKeepAliveConfig(config: AcpKeepAliveConfig): AcpKeepAliveConfig {
    this.keepAliveConfig = normalizeKeepAliveConfig(config);
    this.broadcastStatus(this.activeChatKey);
    return { ...this.keepAliveConfig };
  }

  /** 某个 `chatKey` 当前待下发的会话保鲜提醒（无提醒时 `null`）。 */
  getSessionRefreshHint(chatKey?: string): AcpSessionRefreshHint | null {
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey;
    if (!key) return null;
    const hint = this.sessionRefreshHintByChat.get(this.scopeKey(key));
    return hint ? { ...hint } : null;
  }

  /** 连续划卡计数（诊断 / 单测只读）。 */
  getConsecutiveSwipes(chatKey?: string): number {
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey;
    if (!key) return 0;
    return Math.max(0, Math.trunc(this.consecutiveSwipesByChat.get(this.scopeKey(key)) ?? 0));
  }

  /**
   * 方案 C：缓存保鲜估算（只读，零 IO）。
   *
   * `lastTurnAt` 取值严格按以下优先级：
   * 1. 内存真相源 `lastTurnCompletedAtByChat`（本轮进程内完成的最近一回合）；
   * 2. 内存缺失且该 `chatKey` 仍有已绑定 / 已恢复的有效 ACP 会话时，从内存已加载
   *    的本地账本回填该会话最后一轮完成时间（容器 / 服务重启后刷新页面即可见，
   *    绝不需要等下一轮对话完成）；
   * 3. 其余情况一律 `null`（从未建过会话、或用户刚手动「✨ 换新会话」必须保持
   *    隐藏）。
   *
   * 无账本时仍返回结构化结果（模型族参考值 / 未知），绝不抛错。
   */
  getCacheFreshness(chatKey?: string): AcpCacheFreshnessInfo | null {
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey;
    const lastTurnAt = this.resolveLastTurnAt(key);
    const modelId = this.safeSelectedModel() || ACP_FALLBACK_DEFAULT_MODEL_ID;
    try {
      if (this.usageLedger && typeof this.usageLedger.getCacheFreshness === 'function') {
        return this.usageLedger.getCacheFreshness(modelId, lastTurnAt);
      }
    } catch {
      // 账本异常一律降级为静默：绝不因估算失败影响回合。
    }
    return {
      lastTurnAt,
      estimatedTtlSec: null,
      ttlSource: 'unknown',
      sampleCount: 0,
    };
  }

  /**
   * 解析某 `chatKey` 当前应上报的 `cacheFreshness.lastTurnAt`（只读，零 IO）。
   *
   * 优先级：内存真相源 → 已绑定 / 已恢复会话的账本回填 → null。手动换新哨兵
   * 命中时**直接返回 null**，绝不从旧账本把上一档会话的旧时间戳捡回来。
   *
   * @param chatKey 已归一化的目标聊天键（空串表示当前无活跃会话）。
   */
  private resolveLastTurnAt(chatKey: string): number | null {
    const key = normalizeAcpChatKey(chatKey) || this.resolveRestoredChatKey();
    if (!key) return null;
    const sk = this.scopeKey(key);
    const inMemory = this.lastTurnCompletedAtByChat.get(sk);
    if (typeof inMemory === 'number' && Number.isFinite(inMemory) && inMemory > 0) {
      return Math.trunc(inMemory);
    }
    // 手动换新后哨兵未解除：严格隐藏，绝不从旧账本回填。
    if (this.freshlyClearedChats.has(sk)) return null;
    return this.resolveLedgerLastTurnAt(key);
  }

  /**
   * 重启初期的活跃聊天键兜底：仅当「当前没有任何活跃聊天键」且当前活跃节点的
   * `diffStates` 恰好恢复出**唯一一个**会话时，才用该键回填。
   *
   * 多条恢复记录时无法判定用户当下打开的是哪一个，**绝不猜测**（保持 `null`）。
   */
  private resolveRestoredChatKey(): string {
    const activeNodeId = this.resolveActiveNodeId();
    let matched = '';
    let count = 0;
    for (const scopedKey of this.diffStates.keys()) {
      const parsed = this.splitScopeKey(scopedKey);
      if (parsed.nodeId !== activeNodeId) continue;
      count += 1;
      if (count > 1) return '';
      matched = parsed.chatKey;
    }
    return count === 1 ? normalizeAcpChatKey(matched) : '';
  }

  /**
   * 只读解析某 `chatKey` 当前**已绑定或已恢复**的 ACP 会话 ID。
   *
   * 与 `resolveActiveSessionId` 的区别：这里只认「驱动实时状态」与「Diff 基线里
   * 恢复出的会话 ID」两个强证据，**绝不**回落到提示词检视器的运行期轨迹 ——
   * 后者可能是上一个已被换新掉的会话，会污染 freshness 判定。
   *
   * @param chatKey 已归一化的目标聊天键。
   */
  private resolveBoundSessionId(chatKey: string): string {
    if (!chatKey) return '';
    try {
      const status = this.readDriverStatus(chatKey);
      const live = String(status?.session?.sessionId ?? '').trim();
      if (isValidAcpSessionId(live)) return live;
    } catch {
      // 驱动不可用：继续看 Diff 基线（重启初期驱动尚未建立会话属正常路径）。
    }
    const stored = String(this.diffStates.get(this.scopeKey(chatKey))?.sessionId ?? '').trim();
    return isValidAcpSessionId(stored) ? stored : '';
  }

  /**
   * 从内存已加载的本地账本回填某 `chatKey` 会话最后一轮完成时间（零 IO）。
   *
   * 容器 / 服务重启后内存 `lastTurnCompletedAtByChat` 为空，此时只要有已恢复的
   * 会话 ID 就能从账本取回最后一轮 ts，避免状态栏「距上轮 Xm」胶囊暂时消失。
   * 无账本 / 无会话 / 账本无该会话记录时一律 `null`，绝不臆造。
   *
   * @param chatKey 已归一化的目标聊天键。
   */
  private resolveLedgerLastTurnAt(chatKey: string): number | null {
    const ledger = this.usageLedger;
    if (!ledger || typeof ledger.getSessionLastTurnAt !== 'function') return null;
    const sessionId = this.resolveBoundSessionId(chatKey);
    if (!sessionId) return null;
    try {
      const ts = ledger.getSessionLastTurnAt(sessionId);
      return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? Math.trunc(ts) : null;
    } catch {
      // 账本异常一律降级为静默：绝不因回填失败影响状态查询。
      return null;
    }
  }

  /**
   * 某个 `chatKey` 是否已预约「下一轮立刻保活」。
   *
   * 键解析口径与 {@link requestKeepAliveNow} / {@link resolveAcpChatKey} **完全一致**
   * （缺省回落当前活跃 `chatKey`，再回落 `'default'`）：这样「预约」与「查询」永远
   * 命中同一个槽位，绝不会出现「预约成功但状态里恒为 false」的分歧。
   *
   * @param chatKey 目标聊天键；缺省解析当前活跃 `chatKey`。
   */
  getKeepAlivePendingOnce(chatKey?: string): boolean {
    const key = normalizeAcpChatKey(chatKey) || this.activeChatKey || 'default';
    return this.forceKeepAliveOnceByChat.has(this.scopeKey(key));
  }

  /**
   * `POST /ui/acp/keepalive-now`：预约 / 取消「下一轮立刻保活」。
   *
   * 语义（纯内存，**绝不落盘、绝不后台静默发送**）：
   * 1. 解析目标 `chatKey`（优先请求传入值，回落当前活跃会话 / `'default'`）；
   * 2. `cancel === true` → 删除预约并返回 `pending: false`；
   * 3. `modeOverride === 'full_preset'` → 预约一次性完整静态预设刷新；
   * 4. 持久化 `mode === 'custom'` 且 `customText` 为空 → 400
   *    `keepalive_custom_text_empty`（**绝不预约空段**）；
   * 5. 持久化 `mode === 'custom'` / `'full_preset'` → 预约 `'configured'`
   *    （下一轮按**当时的**持久化配置执行）；
   * 6. 持久化 `mode === 'off'` → 单次即时救援，预约 `'full_preset'`，
   *    **绝不改写持久化的 `mode: 'off'`**。
   */
  requestKeepAliveNow(
    options?: AcpKeepAliveNowOptions | null,
  ): AcpKeepAliveNowSuccess | AcpKeepAliveNowFailure {
    const source = options && typeof options === 'object' ? options : {};
    const targetChatKey =
      normalizeAcpChatKey(source.chatKey) || this.activeChatKey || 'default';
    const sk = this.scopeKey(targetChatKey);
    if (source.cancel === true) {
      this.forceKeepAliveOnceByChat.delete(sk);
      return { ok: true, pending: false, effectiveKind: null, chatKey: targetChatKey };
    }
    const keepAlive = this.keepAliveConfig;
    if (source.modeOverride === 'full_preset') {
      this.forceKeepAliveOnceByChat.set(sk, 'full_preset');
      return {
        ok: true,
        pending: true,
        effectiveKind: 'full_preset',
        chatKey: targetChatKey,
      };
    }
    if (keepAlive.mode === 'custom') {
      if (!String(keepAlive.customText ?? '').trim()) {
        // 绝不预约空段：让前端先把自定义保活内容填好再来一次。
        this.forceKeepAliveOnceByChat.delete(sk);
        return {
          ok: false,
          statusCode: 400,
          error: 'keepalive_custom_text_empty',
          message: '请先填写自定义保活内容后再点立刻保活。',
        };
      }
      this.forceKeepAliveOnceByChat.set(sk, 'configured');
      return { ok: true, pending: true, effectiveKind: 'custom', chatKey: targetChatKey };
    }
    if (keepAlive.mode === 'full_preset') {
      this.forceKeepAliveOnceByChat.set(sk, 'configured');
      return {
        ok: true,
        pending: true,
        effectiveKind: 'full_preset',
        chatKey: targetChatKey,
      };
    }
    // 持久化 `off` 同样允许单次即时救援：预约一次性 full_preset，
    // **绝不**顺手把持久化配置改成 full_preset（否则用户关掉的开关会被悄悄打开）。
    this.forceKeepAliveOnceByChat.set(sk, 'full_preset');
    return { ok: true, pending: true, effectiveKind: 'full_preset', chatKey: targetChatKey };
  }

  /**
   * 清空某个 `chatKey` 的全部会话保鲜运行期状态（换新 / stateless 轮次）。
   *
   * 注意：**刻意不在这里删「⚡ 立刻保活」预约**。本方法同时服务 `stateless` /
   * `auto_clean` 的轮内清理，而预约必须「成功提交基线才算兑现」—— 那些轮次
   * 已被取消 / 报错时预约必须原样保留到下一轮。手动换新会话的清理由
   * `handleFreshSession` 显式完成。
   */
  private resetFreshnessRuntimeState(chatKey: string): void {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return;
    const sk = this.scopeKey(key);
    this.consecutiveSwipesByChat.delete(sk);
    this.sessionRefreshHintByChat.delete(sk);
    this.incrementalTurnsSinceKeepAliveByChat.delete(sk);
    this.lastTurnCompletedAtByChat.delete(sk);
  }

  /** `GET /ui/status` 的 ACP 附加字段（`canCreateConversation` 由调用方判定）。 */
  buildStatusFields(
    chatKeyHint?: string,
    canCreateConversation?: boolean,
  ): AcpStatusPayload {
    const snapshot = this.getStatusSnapshot(chatKeyHint);
    const identity = splitChatIdentity(snapshot.chatKey);
    return {
      engineMode: 'acp',
      enabled: true,
      ...this.versionStatus,
      agyCliUpdateRequired: this.isAgyCliUpdateRequired(),
      acpConnected: snapshot.acpConnected,
      acpSessionId: snapshot.acpSessionId,
      activeConversationId: snapshot.acpSessionId ?? '',
      selectedModel: snapshot.selectedModel,
      lastUsage: snapshot.lastUsage,
      // 上下文窗口占用：无数据时恒为 null，前端据此显示占位环。
      contextUsage: this.lastContextUsage,
      contextBreakdown: this.lastContextBreakdown,
      // 本地账本轻量总览与官方额度缓存（纯缓存读取，绝不触发 CLI）。
      ...(this.usageLedger && typeof this.usageLedger.getUsageOverview === 'function'
        ? {
            usageOverview: this.usageLedger.getUsageOverview({
              sessionId: snapshot.acpSessionId ?? '',
              chatLabel: toChatLabel(snapshot.chatKey || identity.characterName),
            }),
          }
        : {}),
      ...(this.usageLedger && typeof this.usageLedger.getQuotaSnapshot === 'function'
        ? { officialQuota: this.usageLedger.getQuotaSnapshot() }
        : {}),
      // 绝不对前端撒谎：ACP 模式不提供 AGY 建档能力，如实透传协调器判定值
      //（缺省保持安全模式的 `false`，由调用方显式覆盖）。
      ...(typeof canCreateConversation === 'boolean'
        ? { canCreateConversation }
        : {}),
      busy: snapshot.busy,
      // 兼容预填开关随状态一起下发：前端刷新后无需额外请求即可回显。
      compatAssistantPrefill: this.compatAssistantPrefill === true,
      // Batch 2：会话保鲜策略、提醒、保活配置与缓存保鲜估算（全部只读透传）。
      acpSessionPolicy: this.sessionPolicy,
      acpAutoCleanOnDirty: this.autoCleanOnDirty === true,
      acpAutoRefresh: { ...this.autoRefreshConfig },
      sessionTurnCount: this.getSessionTurnCount(snapshot.chatKey),
      sessionRefreshHint: this.getSessionRefreshHint(snapshot.chatKey),
      acpKeepAlive: { ...this.keepAliveConfig },
      cacheFreshness: this.getCacheFreshness(snapshot.chatKey),
      keepAlivePendingOnce: this.getKeepAlivePendingOnce(snapshot.chatKey),
    };
  }

  /* ---------------- 人类意图 ---------------- */

  /** `POST /ui/human-intent`：签发票据 / 登记短期拒绝标记。 */
  handleHumanIntent(payload: HumanIntentPayload | null | undefined): HumanIntentIssueResult {
    const result = this.gate.issue(payload);
    const chatKey = normalizeAcpChatKey(payload?.chatKey);
    if (!result.quiet && chatKey) {
      this.setActiveChatKey(chatKey, ledgerIdentity(payload ?? {}));
    }
    return result;
  }

  /* ---------------- 模型 ---------------- */

  /**
   * `GET /ui/models`：优先 ACP 真实列表，为空时回退调用方的既有实现。
   *
   * 绝不 throw；ACP 探测带超时上限，绝不让 UI 挂起。
   */
  async listModels(options: {
    refresh?: boolean;
    allowLazyProbe?: boolean;
    onLateModelsResolved?: (models: AgyModelOption[], fetchedAt: number) => void;
    fallback?: () => Promise<AcpFallbackModels | null>;
  } = {}): Promise<AcpModelsPayload> {
    const selectedModel = this.safeSelectedModel();
    let acpModels: AcpModelInfo[] = [];
    try {
      // Local reads use the session snapshot unless explicitly refreshed.
      // Only remote nodes opt into a lazy probe on a cache miss.
      const inMemory = this.readDriverStatus().availableModels;
      acpModels = Array.isArray(inMemory) ? inMemory : [];
      if (acpModels.length === 0 && (options.refresh === true || options.allowLazyProbe === true)) {
        const probePromise = this.manager.getAvailableModels(options.refresh === true);
        const timedOut = Symbol('models-timeout');
        const result = await this.withTimeout<AcpModelInfo[] | typeof timedOut>(
          probePromise, ACP_MODELS_PROBE_TIMEOUT_MS, timedOut,
        );
        const onLate = options.onLateModelsResolved;
        if (result !== timedOut) {
          acpModels = result;
        } else if (typeof onLate === 'function') {
          void probePromise.then((models) => {
            if (Array.isArray(models) && models.length > 0) {
              onLate(models.map(m => ({ id: m.modelId, label: m.name })), Date.now());
            }
          }).catch(() => {});
        }
      }
    } catch (error) {
      this.observeDriverError(error);
      acpModels = [];
    }
    if (acpModels.length > 0) {
      return {
        ok: true,
        available: true,
        models: acpModels.map((model) => ({ id: model.modelId, label: model.name })),
        selectedModel,
        staleSelectedModel:
          selectedModel.length > 0 &&
          !acpModels.some((model) => model.modelId === selectedModel),
        fetchedAt: Date.now(),
        engineMode: 'acp',
      };
    }
    let fallback: AcpFallbackModels | null = null;
    if (typeof options.fallback === 'function') {
      try {
        fallback = await options.fallback();
      } catch {
        fallback = null;
      }
    }
    const models = Array.isArray(fallback?.models) ? fallback!.models : [];
    return {
      ok: fallback?.ok === true,
      available: fallback?.available === true,
      models,
      selectedModel,
      staleSelectedModel:
        selectedModel.length > 0 && models.length > 0
          ? !models.some((model) => model.id === selectedModel)
          : false,
      fetchedAt: Number.isFinite(Number(fallback?.fetchedAt))
        ? Math.trunc(Number(fallback!.fetchedAt))
        : Date.now(),
      ...(fallback?.error ? { error: String(fallback.error) } : {}),
      engineMode: 'acp',
    };
  }

  /**
   * `POST /ui/model`：校验并写入 ACP 全局模型，同时返回标准字段。
   *
   * 语义（修复「默认模型」幻影回弹）：
   * - 具体模型 ID：写入驱动全局模型；被驱动拒绝时显式回 `rejected: true`，
   *   并如实回显当前**仍然生效**的模型；
   * - 空串（`model: ''`，前端「默认模型」选项）：**安全 no-op**，保留当前真实
   *   生效模型并原样回显。绝不返回空串，也绝不悄悄改写驱动全局模型去落一个
   *   硬编码兜底模型 —— 那样选择器会先跳到「默认模型」再被下一轮真实模型
   *   覆盖，表现为肉眼可见的回弹跳动。
   *
   * 非法值一律被拒绝写入（绝不落脏值）。
   */
  handleSetModel(payload: Record<string, any> | null | undefined): {
    ok: boolean;
    selectedModel: string;
    staleSelectedModel: boolean;
    rejected?: boolean;
    engineMode: 'acp';
  } {
    const source = payload && typeof payload === 'object' ? payload : {};
    const raw = typeof source.model === 'string' ? source.model.trim() : '';
    const chatKey = normalizeAcpChatKey(source.chatKey) || this.activeChatKey;
    // 缺省即「当前真实模型」：空串走 no-op 分支时天然保留它，绝不回显空串。
    let selectedModel = this.safeSelectedModel();
    let rejected = false;
    if (raw) {
      let applied;
      try {
        applied = this.manager.setGlobalModel(raw);
      } catch (error) {
        this.observeDriverError(error);
        throw error;
      }
      if (applied) {
        selectedModel = applied;
        this.recordDiagnostic({
          level: 'info',
          category: 'session',
          summary: '已切换默认模型为 ' + applied,
          meta: { model: applied },
        });
      } else {
        rejected = true;
        // 非法值被拒绝时如实回显当前生效模型，绝不落脏值。
        selectedModel = this.safeSelectedModel();
      }
    }
    if (chatKey) this.setActiveChatKey(chatKey);
    return {
      ok: true,
      selectedModel,
      staleSelectedModel: false,
      ...(rejected ? { rejected: true } : {}),
      engineMode: 'acp',
    };
  }

  /**
   * `POST /ui/fresh-session`：换新档。
   *
   * 调用 `resetSession` 并清空该 `chatKey` 的 Diff 快照，下一轮强制首轮全量。
   */
  async handleFreshSession(
    payload: Record<string, any> | null | undefined,
  ): Promise<{
    ok: boolean;
    reset: boolean;
    engineMode: 'acp';
    model: string;
    chatKey: string;
    error?: string;
  }> {
    const source = payload && typeof payload === 'object' ? payload : {};
    const chatKey = normalizeAcpChatKey(source.chatKey) || this.activeChatKey || 'default';
    const nodeId = this.resolveActiveNodeId();
    const requested = typeof source.model === 'string' ? source.model.trim() : '';
    try {
      await this.manager.resetSession(chatKey, requested || undefined);
      const sk = this.scopeKey(chatKey, nodeId);
      // 换新会话 = 旧建档快照作废：该对话回到「未建档」状态（刷新提示必须清零）。
      this.appliedSystemPromptByChat.delete(sk);
      this.resetDiffBaseline(chatKey, nodeId);
      // 换新档 = 全新上下文：该会话的运行期检视轨迹必须一并清空，
      // 绝不让上一档的提示词 / 回复正文残留在 RAM 里。
      this.clearPromptTraceForChatKey(chatKey, nodeId);
      // 换新档 = 全新上下文：上一档的占用必须立刻清零，并广播一次，
      // 让状态栏的上下文百分比胶囊立即消失（绝不显示上一档的陈旧数字）。
      this.lastContextUsageByChat.delete(sk);
      this.lastContextSessionIdByChat.delete(sk);
      this.lastContextUsage = null;
      this.lastPromptComposition = null;
      this.lastContextBreakdown = null;
      // Batch 2：换新档 = 全新上下文，该 chatKey 的全部会话保鲜运行期状态必须
      // 立刻归零（cacheFreshness.lastTurnAt 回到 null、sessionRefreshHint 清空）。
      this.resetFreshnessRuntimeState(chatKey);
      // 三层编排：换新后新会话将按当前 systemPrompt 创建，尾部轮次归零。
      this.resetTailTurnForChat(chatKey);
      this.notifySessionRebuilt();
      // 手动换新的严格归零：置位纯内存哨兵，保证「已清空的 chatKey」绝不会从旧
      // 账本回填上一档会话的旧 lastTurnAt，直到下一轮新对话真正完成。
      this.freshlyClearedChats.add(sk);
      this.autoCleanLockByChat.delete(sk);
      // Manual fresh session 作废该 chatKey 的「⚡ 立刻保活」预约：旧上下文的
      // 预约绝不允许挂到刚建好的干净会话上（与 incrementalTurnsSinceKeepAlive
      // 的清理口径完全一致）。
      this.forceKeepAliveOnceByChat.delete(sk);
      // 注意：这里走内部赋值，绝不复用 `setActiveChatKey()`——后者会把刚清空的
      // 占用从会话记录里再同步回来，等于换新档后仍显示旧百分比。
      this.applyActiveChatKey(chatKey);
      this.broadcastStatus(chatKey);
      this.recordDiagnostic({
        level: 'info',
        category: 'session',
        summary: '已手动换新会话',
        meta: { model: requested || this.safeSelectedModel() },
      });
      return {
        ok: true,
        reset: true,
        engineMode: 'acp',
        model: requested || this.safeSelectedModel(),
        chatKey,
      };
    } catch (error) {
      this.log('warn', 'fresh session failed');
      const classified = this.recordAndClassifyError(error, requested || this.safeSelectedModel(), {
        stage: 'fresh_session',
      });
      return {
        ok: false,
        reset: false,
        engineMode: 'acp',
        model: requested || this.safeSelectedModel(),
        chatKey,
        error: classified.errorCode,
      };
    }
  }

  /* ---------------- /v1/chat/completions ---------------- */

  /**
   * 处理一次 OpenAI 兼容的对话请求。
   *
   * 正向白名单 + 逐包一次性密签硬门禁（ToS 红线）：
   * 1. 请求体带 `tools[]` / `functions[]`（OpenAI 工具调用代理）→ 0ms 403，
   *    且**不消耗**任何票据（ACP 模式绝不代跑工具调用）；
   * 2. 请求头 `X-Agy-Turn-Ticket` 缺失 / 伪造 / 过期 / 重放 → 0ms 403；
   * 3. 只有恰好命中一张未过期密签时才放行，并在命中瞬间核销（单次消费）。
   *
   * 绝不触碰 ACP 子进程，也绝不盲等任何票据。
   */
  async handleChatCompletions(
    body: Record<string, any> | null | undefined,
    res: AcpResponseLike,
    req: AcpRequestLike,
  ): Promise<AcpCompletionOutcome> {
    const source = body && typeof body === 'object' ? body : {};
    const messages = Array.isArray(source.messages)
      ? (source.messages as ChatMessage[])
      : [];
    const requestedModel =
      typeof source.model === 'string' ? source.model.trim() : '';
    const isStreamRequested = source.stream === true;
    /**
     * 详细诊断计时基准（**开关关闭时恒为 `0`**，连 `Date.now()` 都不调用）。
     *
     * 红线：关闭状态下这一整段绝无任何对象拼装、计时或正则开销。
     */
    const debugStartedAt = this.debugClock();

    // ---- 额外防线：OpenAI 工具调用代理一律 0ms 拒绝（不消耗票据） ----
    if (hasOpenAiToolDefinitions(source)) {
      this.recordDebug(() => ({
        category: 'turn',
        summary: '请求携带 OpenAI 工具定义，已按合规红线 0ms 拒绝',
        errorCode: ACP_BACKGROUND_BLOCK_TYPE,
        meta: {
          stage: 'request_entry',
          msgCount: messages.length,
          streamed: isStreamRequested,
          ticket: 'rejected',
          reason: 'openai_tools_blocked',
          ms: this.debugElapsed(debugStartedAt),
        },
      }));
      this.blockBackgroundRequest(res, 'missing');
      return {
        ok: false,
        reason: ACP_BACKGROUND_BLOCK_TYPE as 'background_extension_blocked',
        statusCode: 403,
      };
    }

    // ---- 合规硬门禁：只认逐包一次性密签 ----
    const verdict = this.gate.acquireByToken(readTurnTicketHeader(req));
    if (verdict.kind !== 'ticket') {
      this.recordDebug(() => ({
        category: 'guard',
        summary: '人类意图票据校验未通过，请求已按后台扩展拦截',
        errorCode: ACP_BACKGROUND_BLOCK_TYPE,
        meta: {
          stage: 'ticket_verify',
          msgCount: messages.length,
          streamed: isStreamRequested,
          ticket: 'rejected',
          reason: verdict.kind === 'quiet' ? 'quiet_window' : 'ticket_missing',
          ms: this.debugElapsed(debugStartedAt),
        },
      }));
      this.blockBackgroundRequest(res, verdict.kind);
      return {
        ok: false,
        reason: ACP_BACKGROUND_BLOCK_TYPE as 'background_extension_blocked',
        statusCode: 403,
      };
    }
    const ticket = verdict.ticket;
    const chatKey = resolveAcpChatKey(ticket, source);
    this.setActiveChatKey(chatKey);
    // 请求进入 + 票据校验通过（只记短哈希 / 条数 / 流式开关，绝无正文）。
    this.recordDebug(() => ({
      category: 'turn',
      summary: '收到 /v1/chat/completions 请求且人类意图票据校验通过',
      meta: {
        stage: 'request_entry',
        chatKey: this.debugChatKeyTag(chatKey),
        msgCount: messages.length,
        streamed: isStreamRequested,
        ticket: 'ok',
        intent: String(ticket.type ?? '').slice(0, 24) || 'unknown',
      },
    }));

    // ---- 会话与 Diff ----
    const identity = splitChatIdentity(chatKey);
    const characterName = identity.characterName || chatKey;
    const chatId = identity.chatId;
    // 续写轮：末尾若是助手旧回复，本轮没有新人类发言，绝不重发上一轮用户台词。
    const intent = resolveTurnIntent(ticket);
    const drafting = intent === 'impersonate';
    const isContinue = intent === 'continue';
    const isSwipeTurn = intent === 'swipe' || intent === 'regenerate';
    const preserveAssistantHistory = isContinue || drafting;
    const preparedTurn = prepareTurn(messages, {
      intent,
      promptSourceHints: ticket.promptSourceHints, dedupeCurrentInput: true,
      compatAssistantPrefill: this.compatAssistantPrefill, isContinue: preserveAssistantHistory,
    });
    const lastUserInput = drafting ? '' : preparedTurn.currentInput;

    // ---- 模型解析：屏蔽 ST 桥接占位名，让 UI 选择的模型真正生效 ----
    const effectiveModel = this.resolveEffectiveModel(requestedModel);
    const modelForRequest = effectiveModel || undefined;

    // ---- Batch 2：会话保鲜「预检 → 条件洗白 → ensureSession → buildDiff」 ----
    // 红线：绝不能先 ensureSession 恢复旧会话再立刻 resetSession 关掉它（白跑一次
    // `session/resume` RPC）。因此所有脏度判定都在触碰传输层之前完成。
    const turnNodeId = this.resolveActiveNodeId();
    const scopedChatKey = this.scopeKey(chatKey, turnNodeId);
    const abortController = new AbortController();
    const detach = this.bindAbort(res, req, abortController);
    const clientClosed = () => abortController.signal.aborted || res.writableEnded || res.destroyed === true;
    // 每个聊天独立排队，等待期间也监听断连。票据已经逐包校验并消费。
    const previousTurn = this.turnQueues.get(scopedChatKey);
    let releaseTurn!: () => void;
    const pending = new Promise<void>(resolve => { releaseTurn = resolve; });
    this.turnQueues.set(scopedChatKey, pending);
    try {
    if (previousTurn) await previousTurn;
    if (clientClosed()) return { ok: true, streamed: isStreamRequested, chatKey, textLength: 0 };
    if (turnNodeId !== this.resolveActiveNodeId()) {
      this.writeJson(res, 409, { error: { message: '运行节点已切换，请重新发送。' } });
      return { ok: true, streamed: isStreamRequested, chatKey, textLength: 0 };
    }
    // 划卡计数：收到 swipe / regenerate 票据时 +1；正常前进 / 续写 / 换新时清零。
    if (isSwipeTurn) {
      this.consecutiveSwipesByChat.set(
        scopedChatKey,
        Math.max(0, Math.trunc(this.consecutiveSwipesByChat.get(scopedChatKey) ?? 0)) + 1,
      );
    } else if (!drafting) {
      this.consecutiveSwipesByChat.delete(scopedChatKey);
    }
    const consecutiveSwipes = Math.max(
      0,
      Math.trunc(this.consecutiveSwipesByChat.get(scopedChatKey) ?? 0),
    );
    const sessionPolicy = this.sessionPolicy;
    const keepAlive = this.keepAliveConfig;
    /** 本轮是否在 ensureSession 之前执行过条件洗白（stateless / auto_refresh / autoCleanOnDirty）。 */
    let preTurnReset = false;
    /** 本轮是否由 `autoCleanOnDirty` 自动换新触发（决定冷却锁在本轮结束后是否保留）。 */
    let autoCleanedThisTurn = false;
    if (sessionPolicy === 'stateless') {
      // 每轮无状态：回收上一轮临时会话 → 清空 Diff 基线 → 下一轮 ensureSession
      // 必然 `session/new` 并发完整 messages（保留真流式正文 / 思维链 / 打断）。
      await this.resetSessionBeforeTurn(chatKey, modelForRequest);
      this.autoCleanLockByChat.delete(scopedChatKey);
      preTurnReset = true;
      this.recordDiagnostic({
        level: 'info',
        category: 'session',
        summary: '每轮无状态：已回收上一轮 ACP 会话并清空 Diff 基线，本轮全量直发',
        meta: {
          model: effectiveModel || this.safeSelectedModel(),
          ...(isSwipeTurn ? { swipe: true } : {}),
        },
      });
    } else if (this.diffStates.has(scopedChatKey)) {
      let autoRefreshed = false;
      if (sessionPolicy === 'auto_refresh') {
        const currentRecord = this.diffStates.get(scopedChatKey);
        const verdict = evaluateAutoRefresh({
          policy: sessionPolicy,
          config: this.autoRefreshConfig,
          completedTurns: this.getSessionTurnCount(chatKey),
          contextUsage: this.resolveContextUsageForChat(chatKey),
          contextFloorExceeded: currentRecord?.contextFloorExceeded === true,
        });
        if (verdict.shouldRefresh) {
          const oldSessionId = String(currentRecord?.sessionId ?? '');
          const resetApplied = await this.resetSessionBeforeTurn(chatKey, modelForRequest);
          this.autoCleanLockByChat.delete(scopedChatKey);
          preTurnReset = true;
          autoRefreshed = true;
          const summary =
            verdict.reason === 'turns'
              ? '定期自动换新：达到 ' +
                String(verdict.metric ?? 0) +
                ' 轮（阈值 ' +
                String(verdict.threshold ?? 0) +
                ' 轮），已重建 ACP 会话并全量重同步'
              : '定期自动换新：上下文达到 ' +
                String(Math.round((verdict.metric ?? 0) / 1000)) +
                'K（阈值 ' +
                String(Math.round((verdict.threshold ?? 0) / 1000)) +
                'K），已重建 ACP 会话并全量重同步';
          this.recordDiagnostic({
            level: 'info',
            category: 'session',
            summary,
            meta: {
              reason: verdict.reason ?? 'unknown',
              ...(verdict.metric !== undefined ? { metric: verdict.metric } : {}),
              ...(verdict.threshold !== undefined ? { threshold: verdict.threshold } : {}),
              ...(oldSessionId ? { from: oldSessionId.slice(0, 12) } : {}),
              ...(resetApplied ? {} : { closeFailed: true }),
            },
          });
        }
      }
      if (!drafting && !autoRefreshed && this.autoCleanOnDirty === true) {
        // 轻量预检：只用内存 diffStates + presetSnapshot + consecutiveSwipes，
        // **绝不触碰 ACP 传输层**。
        const presetSwitched = this.resolvePresetSwitchedForPrecheck(
          chatKey,
          ticket.presetSnapshot,
        );
        const precheck = evaluateSessionFreshness({
          policy: sessionPolicy,
          autoCleanOnDirty: true,
          divergenceDepth: this.resolveDivergenceDepthForPrecheck(
            messages,
            lastUserInput,
            chatKey,
            isSwipeTurn,
            preserveAssistantHistory, preparedTurn, turnNodeId,
          ),
          consecutiveSwipes,
          presetSwitched,
          contextUsage: this.resolveContextUsageForChat(chatKey),
          autoCleanLocked: this.autoCleanLockByChat.has(scopedChatKey),
          now: Date.now(),
        });
        if (precheck.shouldAutoClean) {
          const oldSessionId = String(this.diffStates.get(scopedChatKey)?.sessionId ?? '');
          const resetApplied = await this.resetSessionBeforeTurn(chatKey, modelForRequest);
          // 防雪崩冷却锁：至少成功推进 1 轮正常对话后才允许再次自动换新。
          // 锁在本轮结束后仍然保留（本轮就是换新那一轮），由下一轮的正常推进解除。
          this.autoCleanLockByChat.add(scopedChatKey);
          preTurnReset = true;
          autoCleanedThisTurn = true;
          this.recordDiagnostic({
            level: 'info',
            category: 'session',
            summary:
              '大改自动洗白：命中' +
              (precheck.hint ? ' ' + precheck.hint.reason : '') +
              '，已重建 ACP 会话并全量重同步',
            meta: {
              reason: precheck.hint?.reason ?? 'unknown',
              ...(precheck.hint?.metric !== undefined ? { metric: precheck.hint.metric } : {}),
              ...(oldSessionId ? { from: oldSessionId.slice(0, 12) } : {}),
              ...(resetApplied ? {} : { closeFailed: true }),
            },
          });
        }
      }
    }

    let recreated = false;
    /** 本轮真正绑定的 ACP 会话 ID（提交基线时随记录一起落盘）。 */
    let ensuredSessionId = '';
    let compactMatchedNeighbors = false;
    /** 详细诊断：会话准备（`session/new | session/resume`）耗时起点。 */
    const debugSessionStart = this.debugClock();
    /** 详细诊断：本轮会话来源（`new` / `resume`），由 driven 结果如实给出。 */
    let debugSessionMode = 'unknown';
    /**
     * 本轮持有的 `AGENTS.md` 与按需工具提示词磁盘同步串行槽位释放函数。
     *
     * 红线：在 `ensureSession`（`session/new`）之前取得并同步磁盘，确保 `agy acp` 建档
     * 扫描 `.agents/skills/<id>/SKILL.md` 与 `AGENTS.md` 时看到的已是本对话的最终状态；
     * 外层 `finally` 保证所有路径（`ensureSession` 抛错、`chunkPlan.status === 'rejected'`
     * 返回 400、正常结束、用户取消、未知异常）都只释放一次，绝不让锁永久悬挂。
     */
    let releaseAgentsSlot: (() => void) | null = null;
    const releaseAgentsSlotOnce = (): void => {
      if (!releaseAgentsSlot) return;
      const release = releaseAgentsSlot;
      releaseAgentsSlot = null;
      try {
        release();
      } catch {
        // 释放异常绝不影响回合收尾。
      }
    };
    let pinnedTurn: { nodeId: string; target: AcpManagerLike; release: () => void } | null = null;
    let turnTarget: AcpManagerLike = this.manager;
    const releasePinnedTurnOnce = (): void => {
      if (!pinnedTurn) return;
      const release = pinnedTurn.release;
      pinnedTurn = null;
      try {
        release();
      } catch {
        // 释放异常绝不影响回合收尾。
      }
    };

    try {
      // ---- 建档前同步 `<workspace>/AGENTS.md` 与按需工具提示词（含 Plan C 原生 Skill） ----
      if (this.promptLayersStore) {
        try {
          const store = this.promptLayersStore;
          const workspace = String(store.getWorkspaceDir() ?? '');
          if (workspace) {
            // A queued chat may have changed modes while another turn owned the workspace.
            let desiredAgents = this.resolveDesiredAgentsForChat(chatKey);
            for (;;) {
              const slotKey = this.resolveAgentsSyncSlotKey(chatKey, desiredAgents);
              releaseAgentsSlot = await this.acquireAgentsSyncSlot(slotKey);
              desiredAgents = this.resolveDesiredAgentsForChat(chatKey);
              if (slotKey === this.resolveAgentsSyncSlotKey(chatKey, desiredAgents)) break;
              releaseAgentsSlotOnce();
            }
            this.syncAgentsMdForChat(workspace, desiredAgents);
            store.syncToolPromptFiles?.(chatKey);
          }
        } catch (error) {
          this.log('warn', 'workspace sync failed code=' + describeErrorCode(error));
          this.writeJson(res, 500, { error: { message: '工作区同步失败，请重新发送。' } });
          return { ok: false, reason: 'workspace_sync_failed', statusCode: 500 };
        }
      }

    const sessionOptions = Object.freeze({
      systemPromptAppend: this.resolveDesiredSystemPromptForChat(chatKey),
      toolGuardrailMode: this.resolveDesiredToolGuardrailModeForChat(chatKey),
    });
    try {
      if (typeof this.manager.pinActiveTargetForTurn === 'function') {
        pinnedTurn = this.manager.pinActiveTargetForTurn();
      }
      if (pinnedTurn && pinnedTurn.nodeId !== turnNodeId) {
        throw new Error('运行节点已切换，请重新发送。');
      }
      turnTarget = pinnedTurn?.target ?? this.manager;
      const ensured = await turnTarget.ensureSession(chatKey, modelForRequest, sessionOptions);
      ensuredSessionId = String(ensured?.sessionId ?? '').trim();
      debugSessionMode = ensured?.resumed === true ? 'resume' : 'new';
      const storedSessionId = this.diffStates.get(scopedChatKey)?.sessionId ||
        this.draftSessionIds.get(scopedChatKey) || '';
      // 只有两种情况必须作废基线并强制全量：
      // 1. 会话被重建（`recreated === true`）；
      // 2. 恢复出的会话 ID 与基线归属的会话**不是同一个**。
      //
      // 反之（同一 sessionId 的 `session/resume`，`recreated === false`）必须继续
      // 复用跨进程恢复的基线走增量，绝不重灌 15K+ Token 的静态预设。
      compactMatchedNeighbors = storedSessionId.length > 0 && storedSessionId === ensuredSessionId &&
        ensured.recreated === false && ensured.resumed === false && !preTurnReset &&
        !this.partialChunkDirty.has(scopedChatKey) && intent === 'normal';
      const sessionChanged =
        storedSessionId.length > 0 &&
        ensuredSessionId.length > 0 &&
        storedSessionId !== ensuredSessionId;
      // On restart, seed unknown session settings from the first resumed turn.
      if (this.promptLayersStore && (ensured.recreated || sessionChanged ||
          this.appliedSystemPromptByChat.get(scopedChatKey)?.sessionId !== ensuredSessionId)) {
        this.appliedSystemPromptByChat.set(scopedChatKey, {
          sessionId: ensuredSessionId,
          systemPrompt: sessionOptions.systemPromptAppend,
          toolGuardrailMode: sessionOptions.toolGuardrailMode,
        });
      }
      if (ensured.recreated === true || sessionChanged) {
        this.resetDiffBaseline(chatKey, turnNodeId);
        recreated = true;
        // 会话被重建 / 换成了另一个 ID = 全新上下文：基线已作废，旧账本时间戳同样
        // 绝不回填（本轮成功提交基线后由 afterTurnCommitted 解除哨兵）。
        this.freshlyClearedChats.add(scopedChatKey);
        // 会话被重建 = 全新上下文：上一档的占用必须立即失效。
        this.lastContextUsageByChat.delete(scopedChatKey);
        this.lastContextSessionIdByChat.delete(scopedChatKey);
        this.lastContextUsage = null;
        this.lastPromptComposition = null;
        this.lastContextBreakdown = null;
        // 会话重建 = 新会话已按当前生效 systemPrompt 创建：尾部轮次归零。
        this.resetTailTurnForChat(chatKey);
        this.notifySessionRebuilt();
      } else {
        // 同一 `session/resume`（ST 重启 / 刷新页面）：立刻把持久化的占用同步
        // 回来，外部状态栏的上下文百分比胶囊首屏即可见，无需等下一轮生成。
        this.syncContextUsageFromSession(chatKey, turnNodeId, turnTarget, ensuredSessionId);
      }
    } catch (error) {
      this.invalidateLostSession(error, chatKey, turnNodeId);
      this.log('warn', 'ensureSession failed');
      const classified = this.recordAndClassifyError(
        error,
        effectiveModel || this.safeSelectedModel() || 'acp',
        { stage: 'ensure_session' },
        true,
      );
      if (classified.errorType === 'acp_auth_required' &&
          String((error as Record<string, unknown>)?.code ?? '') !== ACP_ERROR_INLINE_UPSTREAM) {
        this.notifyAuthInvalidated();
      }
      this.writeError(
        res,
        classified.httpStatus,
        classified.errorType,
        classified.userMessage,
        classified.errorCode,
      );
      this.recordDebug(() => ({
        category: 'session',
        summary: '会话准备失败：session/new | session/resume 未完成，本轮已如实报错',
        errorCode: classified.errorCode,
        meta: {
          stage: 'session_prepare',
          sessionMode: debugSessionMode,
          model: effectiveModel || this.safeSelectedModel() || 'acp',
          ms: this.debugElapsed(debugSessionStart),
          httpStatus: classified.httpStatus,
        },
      }));
      return {
        ok: false,
        reason: ACP_BACKGROUND_BLOCK_TYPE as 'background_extension_blocked',
        statusCode: classified.httpStatus,
      };
    }
    // 会话准备完成（只记来源模式 / 短会话 ID / 生效模型 / 耗时，绝无正文）。
    const debugSessionMs = this.debugElapsed(debugSessionStart);
    this.recordDebug(() => ({
      category: 'session',
      summary:
        '会话准备完成（' +
        (debugSessionMode === 'resume' ? 'session/resume' : 'session/new') +
        ' · 耗时 ' +
        String(debugSessionMs) +
        'ms）',
      meta: {
        stage: 'session_prepare',
        sessionMode: debugSessionMode,
        session: this.debugSessionTag(ensuredSessionId),
        model: effectiveModel || this.safeSelectedModel() || 'acp',
        ms: debugSessionMs,
        ...(recreated ? { recreated: true } : {}),
      },
    }));

    // Swipe / 划卡**绝不**重灌全量上下文：只有会话真被重建时才强制全量，
    // 否则连续划卡会把 60KB 提示词反复灌入同一会话，既撑爆上下文又破坏 Prefix Cache。
    // Batch 2：本轮已执行 stateless / 自动洗白时同样必然是全量（会话刚被换新）。
    let diff: DiffPromptResult;
    try {
      diff = this.buildDiff(messages, lastUserInput, chatKey, characterName, chatId,
        recreated || preTurnReset, ticket.presetSnapshot, preserveAssistantHistory, isSwipeTurn, turnNodeId, preparedTurn,
        compactMatchedNeighbors);
    } catch {
      this.log('warn', 'diff assembly failed');
      this.writeError(res, 500, 'prompt_assembly_failed', '提示词装配失败，本轮未发送。', 'PROMPT_ASSEMBLY_FAILED');
      return { ok: false, reason: ACP_BACKGROUND_BLOCK_TYPE as 'background_extension_blocked', statusCode: 500 };
    }
    try {
      this.lastPromptComposition = measurePromptComposition(messages, lastUserInput);
      if (this.lastContextUsage) {
        this.lastContextBreakdown = alignContextBreakdown(
          this.lastPromptComposition,
          this.lastContextUsage,
        );
      }
    } catch {
      // 上下文拆分失败绝不影响主对话链路。
    }
    // ---- Batch 2：会话保鲜提醒落库（sticky / auto_refresh 命中提醒） ----
    // 自动换新轮次不保留提醒（会话已是干净的）；若已存在 Plan A 的
    // `auto_refresh_context_exceeded` 提示则保留不被覆盖；其余命中一律写入并在
    // 本轮结束时随 broadcastStatus 下发。`context_high` 在任何策略下都只做温和提醒。
    if (!autoCleanedThisTurn && !preTurnReset) {
      if (
        this.sessionRefreshHintByChat.get(scopedChatKey)?.reason !==
        'auto_refresh_context_exceeded'
      ) {
        const presentHint = evaluateSessionFreshness({
          policy: sessionPolicy,
          autoCleanOnDirty: this.autoCleanOnDirty,
          divergenceDepth: Number(diff?.stats?.divergenceDepth ?? 0),
          consecutiveSwipes,
          presetSwitched: diff?.stats?.presetSwitched === true,
          contextUsage: this.resolveContextUsageForChat(chatKey),
          autoCleanLocked: true,
          now: Date.now(),
        });
        if (presentHint.hint) {
          // 同一原因且已存在提醒时保留首次触发时间（triggeredAt 恒为「首次检测」）。
          const previous = this.sessionRefreshHintByChat.get(scopedChatKey);
          this.sessionRefreshHintByChat.set(
            scopedChatKey,
            previous && previous.reason === presentHint.hint.reason
              ? { ...presentHint.hint, triggeredAt: previous.triggeredAt }
              : presentHint.hint,
          );
        } else {
          this.sessionRefreshHintByChat.delete(scopedChatKey);
        }
      }
    } else {
      this.sessionRefreshHintByChat.delete(scopedChatKey);
    }

    // ---- Batch 2：长对话预设保活装配（仅增量轮次生效） ----
    // `full` 轮与 `stateless` 轮本来就发完整预设，绝不重复加；`off` 恒 0 字节。
    // 「⚡ 立刻保活」预约只读内存：它只改变**本轮人类真实触发**的装配内容，
    // 绝不产生任何后台静默请求（严守 HumanIntentGate）。
    const forcedKeepAliveKind: AcpKeepAliveOnceKind | null =
      this.forceKeepAliveOnceByChat.get(scopedChatKey) ?? null;
    // ---- 方案 1A：`promptLayers.tail` 是尾部提醒与完整预设保活的唯一真相源 ----
    // 注入 `promptLayersStore` 后，本轮是否触发**只**由 `promptLayers.tail` 的
    // 触发状态机决定（`off` / `every` / `interval` / `manual` +
    // `pendingManualTrigger`），并同时驱动两条互不重叠的投递：
    // 1. 非空静态尾部文本 → `PreInvocation` Hook（`tail-dispatch`，写后 finally 清理）；
    // 2. `tail.includeFullPreset === true` → 增量回合重灌酒馆原生静态预设 + 角色卡。
    //
    // 位置红线：必须在 `buildKeepAlivePlan` 之前判定 —— 否则「静态尾部为空、
    // 但需要重灌完整预设」的触发轮会被误判成「无内容」而漏灌。本方法只做纯
    // 内存计数 / 预约判定，绝不读写任何提示词正文。
    const tailDispatchPlan = this.planTailDispatch(chatKey);
    const storeManaged = this.promptLayersStore !== null;
    // 三层编排注入时：旧 `full_preset` 的静态预设刷新语义已全部归口到
    // `tail.includeFullPreset`，**绝不**再因 `bridge-config.json` 的残留配置
    // 擅自重灌完整预设。旧 `custom` 仅在尾部为空时保留兜底（迁移尚未发生 /
    // 用户只改了老控制中心），且因为尾部为空绝不会重复注入。
    //
    // 未注入 store 时保持既有 `acpKeepAlive` 行为 100% 不变（零回归）。
    const hasStoreTailText = this.hasStoreTailText(chatKey);
    const legacyKeepAliveForTurn: AcpKeepAliveConfig = storeManaged
      ? {
          ...keepAlive,
          mode: hasStoreTailText
            ? 'off'
            : keepAlive.mode === 'custom'
              ? 'custom'
              : 'off',
          customText: hasStoreTailText ? '' : keepAlive.customText,
        }
      : keepAlive;
    const legacyForcedKind: AcpKeepAliveOnceKind | null = storeManaged
      ? forcedKeepAliveKind
      : !hasStoreTailText
        ? forcedKeepAliveKind
        : forcedKeepAliveKind === 'full_preset' ||
            (forcedKeepAliveKind === 'configured' && keepAlive.mode === 'full_preset')
          ? 'full_preset'
          : null;
    const includeFullPresetThisTurn = tailDispatchPlan?.includeFullPreset === true;
    const keepAlivePlan = this.buildKeepAlivePlan({
      chatKey, preparedTurn,
      messages,
      lastUserInput,
      diff,
      keepAlive: legacyKeepAliveForTurn,
      isSwipeTurn,
      isContinue,
      forcedKind: legacyForcedKind,
      storeManaged,
      includeFullPreset: includeFullPresetThisTurn,
    });
    const keepAliveText = keepAlivePlan ? keepAlivePlan.text : '';
    if (keepAlivePlan?.forced && keepAliveText.length > 0) {
      // 脱敏诊断：只记模式 / 预约类型 / 是否真的注入了段落，**绝不含 customText**。
      // 只在本轮真的执行了刷新时记录；预约后自定义文本被清空而跳过时不写。
      this.recordDiagnostic({
        level: 'info',
        category: 'turn',
        summary: '已按「立刻保活」预约执行本次保活刷新',
        meta: {
          mode: keepAlive.mode,
          forced: forcedKeepAliveKind ?? 'configured',
          diffMode: diff?.mode ?? 'unknown',
        },
      });
    }
    if (includeFullPresetThisTurn && keepAliveText.length > 0 && !keepAlivePlan?.forced) {
      // 方案 1A 脱敏诊断：只记触发来源 / 模式 / 字节数，绝不含任何预设正文。
      this.recordDiagnostic({
        level: 'info',
        category: 'turn',
        summary: '已按尾部触发周期重灌酒馆静态预设',
        meta: {
          mode: 'full_preset',
          manual: tailDispatchPlan?.manual === true,
          bytes: Buffer.byteLength(keepAliveText, 'utf8'),
          diffMode: diff?.mode ?? 'unknown',
        },
      });
    }
    if (clientClosed()) return { ok: true, streamed: isStreamRequested, chatKey, textLength: 0 };
    const recovery = this.partialChunkDirty.get(scopedChatKey) === ensuredSessionId
      ? '未完成回合的分片与回执均已作废，请忽略其内容，仅按本轮完整输入继续。' : '';
    const plan = this.composePromptPlan(diff, lastUserInput, ticket, keepAliveText, preparedTurn,
      this.pendingImpersonateDraft.has(scopedChatKey), recovery);
    const promptText = plan.segments.map(s => s.content).join('\n\n') || 'continue';
    const chatIdentity = ticket.chatIdentity ?? ledgerIdentity(source as HumanIntentPayload);
    const promptTrace = this.buildPromptTrace({
      nodeId: turnNodeId, messages, promptText, diff, lastUserInput, chatKey, plan,
      sessionId: ensuredSessionId, model: effectiveModel || this.safeSelectedModel(),
    });

    // ---- 单轮 USER_INPUT 体积守卫 + 四级语义分片 ----
    // 位置红线：必须在 buildDiffPrompt 装配出最终 promptText 之后、**在写出流式
    // 200 text/event-stream 响应头之前**完成判定。这样「超限拒发」才能返回干净的
    // HTTP 400 JSON（而不是先开 SSE 再补错误帧），也绝不会调用上游 promptStream
    // 或推进任何 Diff 基线。
    const chunkPlan = this.planPromptChunksForTurn({
      nodeId: turnNodeId,
      promptText,
      diffMode: diff?.mode === 'incremental' ? 'incremental' : 'full',
      recreated,
      chatKey,
      ensuredSessionId,
    });
    if (chunkPlan.status === 'chunked') {
      promptTrace.chunkCount = chunkPlan.chunks.length;
      promptTrace.chunkIndices = chunkPlan.chunks.map((_, index) => index + 1);
    }
    // 会话准备与模型应用完成（diff 模式 / 分片数 / 最终生效模型，一次性可对照）。
    this.recordDebug(() => {
      const chunkSummary = this.describeChunkPlan(chunkPlan);
      return {
        category: 'diff',
        summary:
          '本轮提示词装配完成（' +
          (diff?.mode === 'incremental' ? '增量' : '全量') +
          ' · ' +
          String(chunkSummary.chunkCount) +
          ' 片）',
        meta: {
          stage: 'session_prepare',
          sessionMode: debugSessionMode,
          session: this.debugSessionTag(ensuredSessionId),
          model: effectiveModel || this.safeSelectedModel() || 'acp',
          ms: debugSessionMs,
          diffMode: diff?.mode === 'incremental' ? 'incremental' : 'full',
          ...diff.stats.alignment,
          chunkCount: chunkSummary.chunkCount,
          chunkMode: chunkSummary.chunkMode,
          ...(isSwipeTurn ? { swipe: true } : {}),
          ...(isContinue ? { continue: true } : {}),
        },
      };
    });
    if (chunkPlan.status === 'rejected') {
      this.recordDiagnostic({
        level: 'error',
        category: 'turn',
        errorCode: ACP_PROMPT_TOO_LARGE_ERROR_CODE,
        summary: chunkPlan.message,
        meta: {
          totalBytes: chunkPlan.totalBytes,
          estimatedTokens: chunkPlan.estimatedTokens,
          reason: chunkPlan.reason,
        },
      });
      this.recordDebug(() => ({
        category: 'guard',
        summary: '本轮输入体积超限，已在发送前直接拒发（HTTP 400）',
        errorCode: ACP_PROMPT_TOO_LARGE_ERROR_CODE,
        meta: {
          stage: 'chunk_plan',
          totalBytes: chunkPlan.totalBytes,
          estimatedTokens: chunkPlan.estimatedTokens,
          reason: chunkPlan.reason,
          diffMode: diff?.mode === 'incremental' ? 'incremental' : 'full',
        },
      }));
      this.broadcastPromptTooLarge(
        chunkPlan,
        effectiveModel || this.safeSelectedModel() || 'acp',
      );
      this.writeError(
        res,
        ACP_PROMPT_TOO_LARGE_HTTP_STATUS,
        ACP_PROMPT_TOO_LARGE_ERROR_TYPE,
        chunkPlan.message,
        ACP_PROMPT_TOO_LARGE_ERROR_CODE,
      );
      return {
        ok: false,
        reason: ACP_BACKGROUND_BLOCK_TYPE as 'background_extension_blocked',
        statusCode: ACP_PROMPT_TOO_LARGE_HTTP_STATUS,
      };
    }
    if (chunkPlan.status === 'chunked') {
      // 脱敏诊断：只记字节数 / 片数 / 模式，**绝不含任何提示词正文**。
      this.recordDiagnostic({
        level: 'warn',
        category: 'turn',
        summary: chunkPlan.noticeMessage,
        meta: {
          totalBytes: chunkPlan.totalBytes,
          chunkCount: chunkPlan.chunkCount,
          mode: diff?.mode === 'incremental' ? 'incremental' : 'full',
        },
      });
      this.notifyPromptChunked({
        totalBytes: chunkPlan.totalBytes,
        totalKb: Math.max(0, Math.ceil(chunkPlan.totalBytes / 1024)),
        chunkCount: chunkPlan.chunkCount,
        mode: diff?.mode === 'incremental' ? 'incremental' : 'full',
        message: chunkPlan.noticeMessage,
        ts: Date.now(),
      });
    }

    // ---- 流式 / 非流式 ----
    const isStream = source.stream === true;
    const includeUsage = source.stream_options?.include_usage === true;
    const id = 'chatcmpl-acp-' + crypto.randomBytes(8).toString('hex');
    const created = Math.floor(Date.now() / 1000);
    const modelId = effectiveModel || this.safeSelectedModel() || 'acp';
    /** 本层自测的回合总耗时：驱动未回填 `elapsedMs` 时用它回落。 */
    const turnStartedAt = Date.now();
    const measureElapsed = (): number => Math.max(0, Date.now() - turnStartedAt);

    /** 详细诊断：`session/prompt` 发出时刻（开关关闭时恒为 `0`）。 */
    const debugPromptSentAt = this.debugClock();
    /** 详细诊断：首字时刻（`0` = 尚未收到首个有效增量，绝不以推测值填充）。 */
    let debugFirstChunkAt = 0;
    /** 详细诊断：首个有效增量是否已经记录过（只记第一次）。 */
    const markFirstChunk = (kind: 'content' | 'thought'): void => {
      if (debugFirstChunkAt) return;
      if (!debugPromptSentAt) return;
      debugFirstChunkAt = Date.now();
      this.recordDebug(() => ({
        category: 'turn',
        summary: '收到首个有效增量（ttft ' + String(this.debugElapsed(debugPromptSentAt, debugFirstChunkAt)) + 'ms）',
        meta: {
          stage: 'first_chunk',
          ttftMs: this.debugElapsed(debugPromptSentAt, debugFirstChunkAt),
          first: kind,
          streamed: isStream,
          model: modelId,
        },
      }));
    };
    /** 详细诊断：回合收口（成功 / 取消 / 异常三条路径共用的唯一出口）。 */
    const recordDebugTurnEnd = (input: {
      stopReason: string;
      errorCode?: string;
      httpStatus?: number;
      generatedText?: string;
    }): void => {
      if (!debugPromptSentAt) return;
      const endedAt = Date.now();
      const generationMs =
        input.generatedText !== undefined && input.generatedText.length === 0 && !debugFirstChunkAt
          ? 0
          : this.debugElapsed(debugFirstChunkAt || debugPromptSentAt, endedAt);
      const ttftMs = debugFirstChunkAt ? this.debugElapsed(debugPromptSentAt, debugFirstChunkAt) : 0;
      const elapsedMs = this.debugElapsed(debugPromptSentAt, endedAt);
      const stopReason = String(input.stopReason ?? '').slice(0, 32) || 'unknown';
      const errorCode = String(input.errorCode ?? '').slice(0, 80);
      this.recordDebug(() => ({
        category: errorCode ? 'error' : 'turn',
        summary:
          '本轮会话收口（' +
          stopReason +
          ' · ttft ' +
          String(ttftMs) +
          'ms · 总耗时 ' +
          String(elapsedMs) +
          'ms）',
        ...(errorCode ? { errorCode } : {}),
        meta: {
          stage: 'turn_end',
          stopReason,
          ttftMs,
          generationMs,
          elapsedMs,
          streamed: isStream,
          model: modelId,
          ...(errorCode ? { outcome: 'error' } : { outcome: 'ok' }),
          ...(input.httpStatus ? { httpStatus: input.httpStatus } : {}),
        },
      }));
    };

    // ---- 三层尾部提醒：本轮是否触发只由 `tail.mode` / `pendingManualTrigger` 决定 ----
    // 判定已在 `buildKeepAlivePlan` 之前完成（同一份 `tailDispatchPlan` 同时驱动
    // 完整预设重灌）；真正的写入放在下方 try 内、`session/prompt` 之前，
    // finally 无条件清理。
    let tailDispatchWorkspace = '';

    const generation = Symbol();
    const ledgerRef = chatIdentity && this.usageLedger?.chatRefFor?.(chatIdentity);
    if (ledgerRef) {
      this.generatingRefs.set(generation, ledgerRef);
      if (this.activeChatKey === chatKey) this.activeLedgerRef = ledgerRef;
    }
    this.inFlight += 1;
    // 立刻广播 busy=true，让前端即时显示「ACP 生成中」。
    this.broadcastStatus(chatKey);
    let keepAliveTimer: NodeJS.Timeout | null = null;
    let wroteAny = false;
    // `session/prompt` 真实发出的那一刻（详细诊断专用埋点，关闭时零开销）。
    this.recordDebug(() => {
      const chunkSummary = this.describeChunkPlan(chunkPlan);
      return {
        category: 'turn',
        summary: 'session/prompt 已发出，等待首个有效增量',
        meta: {
          stage: 'prompt_sent',
          session: this.debugSessionTag(ensuredSessionId),
          model: modelId,
          diffMode: diff?.mode === 'incremental' ? 'incremental' : 'full',
          ...diff.stats.alignment,
          chunkCount: chunkSummary.chunkCount,
          chunkMode: chunkSummary.chunkMode,
          streamed: isStream,
          msgCount: messages.length,
        },
      };
    });
    const stopKeepAlive = (): void => {
      if (!keepAliveTimer) return;
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    };

    const finishTurn = (result: AcpPromptResult) => {
      if (!this.commitBaseline(chatKey, diff, result, recreated, ensuredSessionId, ticket, turnNodeId)) return;
      this.partialChunkDirty.delete(scopedChatKey);
      if (drafting) return;
      const consumeManual = tailDispatchPlan?.manual === true &&
        (!!tailDispatchWorkspace || (tailDispatchPlan.includeFullPreset && !tailDispatchPlan.text.trim()));
      this.afterTurnCommitted(chatKey, diff, keepAlivePlan, consecutiveSwipes, isSwipeTurn,
        autoCleanedThisTurn, forcedKeepAliveKind, consumeManual, turnNodeId);
    };
    try {
      // 红线：`session/prompt` 之前写入本轮尾部提醒；触发后由 finally 无条件清理，
      // 多聊天并发按 sessionId 隔离，绝不串台。
      //
      // 方案 1A：`tailDispatchPlan` 非空只代表「本轮按 tail 状态机触发」；静态尾部
      // 文本为空时（仅 `includeFullPreset` 打开）绝不写入空投递文件，完整预设重灌
      // 已通过 `buildKeepAlivePlan` 拼进本轮用户消息。
      if (tailDispatchPlan && tailDispatchPlan.text.trim().length > 0) {
        const store = this.promptLayersStore;
        try {
          const workspace = store ? String(store.getWorkspaceDir() ?? '') : '';
          if (store && ensuredSessionId && workspace) {
            writeTailDispatch(workspace, ensuredSessionId, tailDispatchPlan.text);
            tailDispatchWorkspace = workspace;
            // 脱敏诊断：只记模式 / 是否手动 / 字节数，**绝不含任何正文**。
            this.recordDiagnostic({
              level: 'info',
              category: 'turn',
              summary: '已为下一轮写入尾部提醒投递（PreInvocation）',
              meta: {
                mode: tailDispatchPlan.mode,
                manual: tailDispatchPlan.manual,
                bytes: tailDispatchPlan.bytes,
              },
            });
          }
        } catch (error) {
          // 只回显错误码：绝不把投递文本或路径正文写进任何日志。
          this.log('warn', 'tail dispatch write failed code=' + describeErrorCode(error));
          tailDispatchWorkspace = '';
        }
      }

      if (isStream) {
        this.writeSseHeaders(res);
        // 首包前保活：模型思考首字节前每 10 秒写一行 SSE 注释。
        keepAliveTimer = setInterval(() => {
          if (res.writableEnded || res.destroyed === true) return;
          try {
            this.writeSseChunk(res, ': keepalive\n\n');
          } catch {
            // 断连由 close 监听统一收口。
          }
        }, this.keepAliveMs);
        keepAliveTimer.unref?.();

        const writeDelta = (delta: Record<string, unknown>): void => {
          if (res.writableEnded || res.destroyed === true) return;
          stopKeepAlive();
          // 首个增量必须携带 `role: 'assistant'`，前端据此初始化消息气泡。
          const payload = !wroteAny ? { role: 'assistant', ...delta } : delta;
          wroteAny = true;
          this.writeSseChunk(
            res,
            'data: ' +
              JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                created,
                model: modelId,
                choices: [{ index: 0, delta: payload, finish_reason: null }],
              }) +
              '\n\n',
          );
        };

        let usage: AcpUsageStats | undefined;
        // 分片感知发送：前置片绝不挂 `onContentDelta` / `onThoughtDelta`，
        // 因此模型回的「已收到」绝不会漏进酒馆聊天框。
        const sendOutcome = await this.sendPlannedPrompt({
          target: turnTarget,
          sessionOptions,
          expectedSessionId: ensuredSessionId,
          plan: chunkPlan,
          scopedChatKey,
          promptText,
          chatKey,
          modelId: modelForRequest,
          abortSignal: abortController.signal,
          onThoughtDelta: (chunk) => {
            const text = String(chunk ?? '');
            if (!text) return;
            markFirstChunk('thought');
            writeDelta({ reasoning_content: text });
          },
          onContentDelta: (chunk) => {
            const text = String(chunk ?? '');
            if (!text) return;
            markFirstChunk('content');
            writeDelta({ content: text });
          },
          // 上下文窗口实时广播：驱动每收到一次 `usage_update` 就回调一次。
          // 由 `applyContextUsage` 统一去抖（仅 used / size 真的变化才广播），
          // **绝不存在任何 `setInterval` 轮询**。
          onUsageUpdate: (next: { used: number; size: number }) => {
            this.applyContextUsage(next, ensuredSessionId, chatKey, turnNodeId);
          },
        });
        if (sendOutcome.cancelled) {
          // 前置片期间用户点了停止：立刻收尾，绝不发后续片、绝不推进基线。
          // 前置片的「已收到」回执绝不写入检视轨迹（这里只落空回复）。
          stopKeepAlive();
          this.handleCancelledResult({
            res,
            diff,
            result: buildCancelledPlaceholder(ensuredSessionId),
            chatKey,
            streamed: true,
          });
          return { ok: true, streamed: true, chatKey, textLength: 0 };
        }
        const result = sendOutcome.result!;
        usage = result.usage;
        // 回合结束时驱动未回推 `usage_update`，但结果里带回了上下文占用。
        this.applyContextUsage(result.contextUsage, ensuredSessionId, chatKey, turnNodeId);
        stopKeepAlive();

        // P1-19：上游以 `stopReason === 'cancelled'` 返回 = 本轮被中断 / 取消。
        // 绝不能把残缺内容按正常完成落账，也绝不能下发 `finish_reason: 'stop'`
        // 让酒馆误以为这是一条完整成功回复。
        if (isCancelledResult(result)) {
          recordDebugTurnEnd({
            stopReason: String(result?.stopReason ?? 'cancelled') || 'cancelled',
            generatedText: String(result?.text ?? ''),
          });
          this.handleCancelledResult({ res, diff, result, chatKey, streamed: true });
          return { ok: true, streamed: true, chatKey, textLength: 0 };
        }

        this.recordPromptTrace(promptTrace, result, ensuredSessionId, turnNodeId);
        this.clearAgyCliUpdateRequired(pinnedTurn?.nodeId);
        if (clientClosed()) {
          recordDebugTurnEnd({
            stopReason: String(result?.stopReason ?? '') || 'client_closed',
            generatedText: String(result?.text ?? ''),
          });
          return { ok: true, streamed: true, chatKey, textLength: 0 };
        }
        const stopChunk: Record<string, unknown> = {
          id,
          object: 'chat.completion.chunk',
          created,
          model: modelId,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        };
        if (includeUsage && usage) stopChunk.usage = projectUsage(usage);
        this.writeSseChunk(res, 'data: ' + JSON.stringify(stopChunk) + '\n\n');
        this.writeSseChunk(res, 'data: [DONE]\n\n');
        res.end();

        finishTurn(result);
        const elapsedMs = measureElapsed();
        this.appendUsageLedger({
          nodeId: turnNodeId,
          chatIdentity, promptTrace,
          chatKey,
          result,
          modelId,
          elapsedMs,
          sessionId: ensuredSessionId,
          turnMode: diff.mode,
          sessionRecreated: recreated || preTurnReset,
          prefixChanged: diff.stats.prefixChanged,
        });
        this.recordTurnSuccessLog(modelId, diff, result, elapsedMs, ensuredSessionId, true);
        recordDebugTurnEnd({
          stopReason: String(result?.stopReason ?? '') || 'end_turn',
          generatedText: String(result?.text ?? ''),
        });
        return { ok: true, streamed: true, chatKey, textLength: result.text.length };
      }

      // 分片感知发送（非流式）：非最终片同样不挂任何增量回调。
      const sendOutcome = await this.sendPlannedPrompt({
        target: turnTarget,
        sessionOptions,
        expectedSessionId: ensuredSessionId,
        plan: chunkPlan,
        scopedChatKey,
        promptText,
        chatKey,
        modelId: modelForRequest,
        abortSignal: abortController.signal,
        onUsageUpdate: (next: { used: number; size: number }) => {
          this.applyContextUsage(next, ensuredSessionId, chatKey, turnNodeId);
        },
      });
      if (sendOutcome.cancelled) {
        recordDebugTurnEnd({ stopReason: 'cancelled', generatedText: '' });
        // 前置片被中断：如实回一行中性空回复（绝不伪造正文、绝不写检视轨迹）。
        this.handleCancelledResult({
          res,
          diff,
          result: buildCancelledPlaceholder(ensuredSessionId),
          chatKey,
          streamed: false,
        });
        return { ok: true, streamed: false, chatKey, textLength: 0 };
      }
      const result = sendOutcome.result!;
      this.applyContextUsage(result.contextUsage, ensuredSessionId, chatKey, turnNodeId);
      // P1-19：中断 / 取消轮次绝不推进 Diff 基线、绝不记「对话完成」成功日志。
      if (isCancelledResult(result)) {
        if (!abortController.signal.aborted) {
          this.recordDiagnostic({
            level: 'warn',
            category: 'turn',
            summary: '本轮生成已被上游取消，残缺内容未计入完整回复',
            errorCode: 'ACP_TURN_CANCELLED',
            meta: { model: modelId, streamed: false },
          });
        }
        recordDebugTurnEnd({
          stopReason: String(result?.stopReason ?? 'cancelled') || 'cancelled',
          generatedText: String(result?.text ?? ''),
          ...(abortController.signal.aborted ? {} : { errorCode: 'ACP_TURN_CANCELLED' }),
        });
        this.handleCancelledResult({ res, diff, result, chatKey, streamed: false });
        return { ok: true, streamed: false, chatKey, textLength: 0 };
      }
      this.recordPromptTrace(promptTrace, result, ensuredSessionId, turnNodeId);
      this.clearAgyCliUpdateRequired(pinnedTurn?.nodeId);
      if (clientClosed()) return { ok: true, streamed: false, chatKey, textLength: 0 };
      finishTurn(result);
      const elapsedMs = measureElapsed();
      this.appendUsageLedger({
        nodeId: turnNodeId,
        chatIdentity, promptTrace,
        chatKey,
        result,
        modelId,
        elapsedMs,
        sessionId: ensuredSessionId,
        turnMode: diff.mode,
        sessionRecreated: recreated || preTurnReset,
        prefixChanged: diff.stats.prefixChanged,
      });
      this.recordTurnSuccessLog(modelId, diff, result, elapsedMs, ensuredSessionId, false);
      recordDebugTurnEnd({
        stopReason: String(result?.stopReason ?? '') || 'end_turn',
        generatedText: String(result?.text ?? ''),
      });
      if (res.writableEnded || res.destroyed === true) {
        return { ok: true, streamed: false, chatKey, textLength: 0 };
      }
      const payload: Record<string, unknown> = {
        id,
        object: 'chat.completion',
        created,
        model: modelId,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: result.text,
              ...(result.thought ? { reasoning_content: result.thought } : {}),
            },
            finish_reason: 'stop',
          },
        ],
      };
      const projected = projectUsage(result.usage);
      if (projected) payload.usage = projected;
      this.writeJson(res, 200, payload);
      return { ok: true, streamed: false, chatKey, textLength: result.text.length };
    } catch (error) {
      stopKeepAlive();
      this.invalidateLostSession(error, chatKey, turnNodeId);
      const cancelled =
        abortController.signal.aborted === true ||
        String((error as Record<string, unknown>)?.code ?? '') === 'ACP_CANCELLED';
      if (cancelled) this.observeDriverError(error, pinnedTurn?.nodeId);
      let classified: AcpErrorClassification | null = null;
      if (!cancelled) {
        classified = this.recordAndClassifyError(
          error,
          modelId,
          {
            stage: 'prompt_stream',
            streamed: isStream,
            wroteAny,
            session: ensuredSessionId ? ensuredSessionId.slice(0, 12) : '',
          },
          true,
        );
        this.log('warn', 'promptStream failed ' + classified.errorCode);
        if (classified.errorType === 'acp_auth_required' &&
            String((error as Record<string, unknown>)?.code ?? '') !== ACP_ERROR_INLINE_UPSTREAM) {
          this.notifyAuthInvalidated();
        }
      }
      if (isStream && !res.writableEnded && res.destroyed !== true) {
        try {
          if (!cancelled && classified) {
            // P1-8：无论是「首字前失败」还是「已吐出部分文本后中途失败」，都必须
            // 补写一帧标准 OpenAI 兼容 error 帧 —— 否则酒馆会把半截文本静默当成
            // 完整回复落账（用户永远看不到真实错误码）。
            // 首字前（wroteAny=false）与中途（wroteAny=true）走完全相同的帧格式。
            this.writeSseChunk(
              res,
              'data: ' +
                JSON.stringify({
                  error: {
                    message: classified.userMessage,
                    type: classified.errorType,
                    code: classified.errorCode,
                  },
                }) +
                '\n\n',
            );
          }
          // 错误帧之后仍正常收尾：补 [DONE] 再 end，绝不让客户端挂在半开连接上。
          this.writeSseChunk(res, 'data: [DONE]\n\n');
          res.end();
        } catch {
          // 已断连。
        }
      } else if (!cancelled && classified) {
        this.writeError(
          res,
          classified.httpStatus,
          classified.errorType,
          classified.userMessage,
          classified.errorCode,
        );
      }
      // 回合收口（异常 / 取消）：只记脱敏错误码与耗时，绝不含异常原文。
      recordDebugTurnEnd({
        stopReason: cancelled ? 'cancelled' : 'error',
        generatedText: '',
        ...(classified && !cancelled
          ? { errorCode: classified.errorCode, httpStatus: classified.httpStatus }
          : {}),
      });
      return { ok: true, streamed: isStream, chatKey, textLength: 0 };
    } finally {
      stopKeepAlive();
      // 三层尾部提醒：正常结束 / 取消 / 超时 / 异常一律精准清理本会话投递文件。
      if (this.promptLayersStore && ensuredSessionId) {
        try {
          const workspace =
            tailDispatchWorkspace || String(this.promptLayersStore.getWorkspaceDir() ?? '');
          if (workspace) clearTailDispatch(workspace, ensuredSessionId);
        } catch {
          // 清理失败绝不影响回合收尾（文件最多留到下次启动的过期清理）。
        }
      }
      // 先回退计数再广播，确保正常结束 / 取消 / 出错三条路径都会让前端收到
      // busy=false（并顺带带上最新 lastUsage / acpSessionId）。
      this.generatingRefs.delete(generation);
      this.inFlight = Math.max(0, this.inFlight - 1);
      this.broadcastStatus(chatKey);
    }
    } finally {
      // 释放本轮锁定的运行节点与 `AGENTS.md` 槽位：覆盖建档失败、超限拒发与正常/取消/异常全部路径。
      releasePinnedTurnOnce();
      releaseAgentsSlotOnce();
    }
    } finally {
      detach();
      releaseTurn();
      if (this.turnQueues.get(scopedChatKey) === pending) this.turnQueues.delete(scopedChatKey);
    }
  }

  /* ---------------- 内部：USER_INPUT 体积守卫与语义分片发送 ---------------- */

  /**
   * 为本轮装配好的整段 USER_INPUT 生成发送计划（纯内存，绝不触碰传输层）。
   *
   * `currentContextUsedTokens` 口径（关键：不能因过时快照误拦正常增量轮）：
   * - 仅重建会话时清零，旧会话全量同步仍占用窗口；
   * - 只有「本轮 ensuredSessionId 与最近一次上下文占用快照归属的会话**完全相同**」时，
   *   才把 `lastContextUsage.used` 计入（增量轮加上已有上下文不会静默爆窗）；
   * - 会话 ID 未知 / 不匹配 / 快照缺失 → 一律按 `0` 计，绝不凭空拦截。
   *
   * 规划异常时仅允许安全大小以内的单发。
   */
  private planPromptChunksForTurn(input: {
    promptText: string;
    diffMode: 'full' | 'incremental';
    recreated: boolean;
    chatKey: string;
    ensuredSessionId: string;
    nodeId?: string;
  }): AcpPromptChunkPlan {
    const promptText = String(input.promptText ?? '');
    try {
      const sk = this.scopeKey(input.chatKey, input.nodeId);
      const sessionId = input.ensuredSessionId?.trim();
      const usage = !input.recreated && sessionId && this.lastContextSessionIdByChat.get(sk) === sessionId
        ? this.lastContextUsageByChat.get(sk) : undefined;
      const currentContextUsedTokens = usage?.used ?? 0;
      const contextSizeTokens = usage?.size ?? 0;
      return planAcpPromptChunks(promptText, {
        ...(contextSizeTokens > 0 ? { contextSizeTokens } : {}),
        ...(currentContextUsedTokens > 0 ? { currentContextUsedTokens } : {}),
      });
    } catch {
      const totalBytes = Buffer.byteLength(promptText, 'utf8');
      if (totalBytes > ACP_USER_INPUT_SAFE_CHUNK_BYTES) {
        return {
          status: 'rejected',
          reason: 'too_many_chunks',
          totalBytes,
          estimatedTokens: 0,
          maxChunks: ACP_USER_INPUT_MAX_CHUNKS,
          message: '本轮输入过长，无法安全分片，请缩短后重试。',
        };
      }
      return {
        status: 'single',
        totalBytes,
        estimatedTokens: 0,
        text: promptText,
      };
    }
  }

  /**
   * 按计划发送本轮提示词（流式与非流式共用唯一出口）。
   *
   * 分片语义（`plan.status === 'chunked'`）：
   * 1. 依次发送前置片 `0 .. N-2`，**绝不挂 `onContentDelta` / `onThoughtDelta`**
   *    —— 模型回的「已收到」必须留在黑盒里，绝不能漏进酒馆聊天框；
   * 2. 每片结束后检查 `abortSignal.aborted` 与 `isCancelledResult`，一旦中断立即
   *    返回取消结果，**绝不再发后续片**；
   * 3. 最后一片正常挂上思考 / 正文 / 占用回调，真实回复照常流式或一次性返回。
   *
   * 非分片（`single`）路径与旧实现逐字节一致：单次 `promptStream`。
   */
  private async sendPlannedPrompt(input: {
    sessionOptions: {
      readonly systemPromptAppend: string;
      readonly toolGuardrailMode: NarrativeToolGuardrailMode;
    };
    target?: AcpManagerLike;
    expectedSessionId?: string;
    plan: AcpPromptChunkPlan;
    scopedChatKey?: string;
    promptText: string;
    chatKey: string;
    modelId?: string;
    abortSignal?: AbortSignal;
    onThoughtDelta?: (text: string) => void;
    onContentDelta?: (text: string) => void;
    onUsageUpdate?: (usage: { used: number; size: number }) => void;
  }): Promise<{ cancelled: boolean; result: AcpPromptResult | null }> {
    const target = input.target ?? this.manager;
    let expectedSessionId = input.expectedSessionId;
    const chunks: AcpPromptChunkItem[] =
      input.plan.status === 'chunked' ? input.plan.chunks : [];
    // 每次 `await` 之后都必须重新读取中断状态（signal 可能随时翻转），
    // 因此统一走这个函数出口，绝不缓存布尔快照。
    const isAborted = (): boolean => input.abortSignal?.aborted === true;
    const throwIfInlineUpstreamError = (candidate: AcpPromptResult): void => {
      if (isCancelledResult(candidate)) return;
      const inlineUpstreamCode = detectInlineUpstreamErrorCode(
        candidate.text,
        candidate.thought,
        candidate.usage,
      );
      if (inlineUpstreamCode) {
        throw new AcpProtocolError(
          'ACP 上游内联错误 (' + inlineUpstreamCode + ') · session/prompt',
          ACP_ERROR_INLINE_UPSTREAM,
          { upstreamCode: inlineUpstreamCode },
        );
      }
    };
    // 旧版远程节点会先转发正文再返回结果。单片与最终片都必须在合并 usage 前校验。
    const promptVisibleChunk = async (text: string): Promise<AcpPromptResult> => {
      const stream = createInlineUpstreamWarningStreamBuffer(input);
      try {
        const result = await target.promptStream({
          ...input.sessionOptions,
          expectedSessionId,
          chatKey: input.chatKey,
          text,
          modelId: input.modelId,
          switchModel: false,
          abortSignal: input.abortSignal,
          ...(input.onThoughtDelta ? { onThoughtDelta: stream.onThoughtDelta } : {}),
          ...(input.onContentDelta ? { onContentDelta: stream.onContentDelta } : {}),
          ...(input.onUsageUpdate ? { onUsageUpdate: input.onUsageUpdate } : {}),
        });
        throwIfInlineUpstreamError(result);
        if (!isAborted() && !isCancelledResult(result)) stream.flush();
        return result;
      } finally {
        stream.discard();
      }
    };
    if (isAborted()) return { cancelled: true, result: null };
    if (chunks.length === 0) {
      if (input.plan.status !== 'single' ||
          Buffer.byteLength(input.promptText, 'utf8') > ACP_USER_INPUT_SAFE_CHUNK_BYTES) {
        throw Object.assign(new Error('本轮输入无法安全发送，请缩短后重试。'), {
          code: ACP_PROMPT_TOO_LARGE_ERROR_CODE,
        });
      }
      const result = await promptVisibleChunk(input.promptText);
      return { cancelled: false, result };
    }

    let usage: AcpUsageStats | undefined;
    const accumulate = (part?: AcpUsageStats) => {
      if (!part) return;
      for (const key of ['inputTokens', 'cachedReadTokens', 'cachedWriteTokens',
        'outputTokens', 'thoughtTokens', 'totalTokens'] as const) {
        const value = part[key];
        if (value === undefined || !Number.isFinite(value) || value < 0) continue;
        usage ??= {};
        usage[key] = (usage[key] ?? 0) + value;
      }
    };
    for (let index = 0; index < chunks.length - 1; index += 1) {
      if (isAborted()) {
        return { cancelled: true, result: null };
      }
      // 仅在首片真正即将发出时登记脏标记；只有成功提交完整回合才解除重对齐标记。
      if (index === 0 && input.scopedChatKey) {
        this.partialChunkDirty.set(input.scopedChatKey, expectedSessionId ?? '');
      }
      const preResult = await target.promptStream({
        ...input.sessionOptions,
        expectedSessionId,
        chatKey: input.chatKey,
        text: chunks[index]!.framedText,
        modelId: input.modelId,
        switchModel: false,
        abortSignal: input.abortSignal,
        // 红线：刻意不传 onContentDelta / onThoughtDelta。
      });
      // 必须在 accumulate 之前校验：前置片命中内联告警时立刻失败，绝不继续白等后续分片。
      throwIfInlineUpstreamError(preResult);
      accumulate(preResult.usage);
      expectedSessionId ||= preResult.sessionId;
      if (isAborted() || isCancelledResult(preResult)) {
        // 刻意**丢弃**前置片结果：它只可能是「已收到」之类的占位回执，
        // 绝不能进入检视轨迹，更不能被误当成这一轮的真实回复。
        return { cancelled: true, result: null };
      }
    }

    // ---- 最终片：正常挂上全部回调，把真实回复交给酒馆 ----
    if (isAborted()) {
      return { cancelled: true, result: null };
    }
    const finalChunk = chunks[chunks.length - 1]!;
    const result = await promptVisibleChunk(finalChunk.framedText);
    accumulate(result.usage);
    return { cancelled: false, result: { ...result, usage } };
  }

  /**
   * 广播「本轮输入已被拒发」的回合错误（脱敏，绝不含正文）。
   *
   * 与 `recordAndClassifyError` 走同一条 `ACP_TURN_ERROR` 通道，只是错误码 /
   * 类型 / HTTP 状态由体积守卫直接给出（不是上游异常，无需再做分类）。
   */
  private broadcastPromptTooLarge(plan: AcpPromptChunkPlan, modelId: string): void {
    if (plan.status !== 'rejected') return;
    if (!this.bridgeRef || typeof this.bridgeRef.broadcastTurnError !== 'function') return;
    try {
      this.bridgeRef.broadcastTurnError({
        ts: Date.now(),
        errorCode: ACP_PROMPT_TOO_LARGE_ERROR_CODE,
        message: plan.message,
        explanation: explainAcpErrorCode(ACP_PROMPT_TOO_LARGE_ERROR_CODE),
        httpStatus: ACP_PROMPT_TOO_LARGE_HTTP_STATUS,
        ...(modelId ? { modelId } : {}),
      });
    } catch {
      // 广播异常绝不影响拒绝本身。
    }
  }

  /** 分片触发回调（缺省静默，异常一律吞掉，绝不影响回合）。 */
  private notifyPromptChunked(notice: AcpPromptChunkedNotice): void {
    if (!this.onPromptChunked) return;
    try {
      this.onPromptChunked(notice);
    } catch {
      // 外部回调异常绝不影响回合。
    }
  }

  /* ---------------- 内部：会话保鲜预检（纯内存，不触碰传输层） ---------------- */

  /**
   * 预检：本轮前后快照是否为「整套预设名称切换」（不触碰传输层）。
   *
   * 只读最新存活层的 `presetSnapshot` 与本轮票据快照的 `presetName`；
   * 任一侧缺失 / 为空一律判定为「未切换」（绝不臆造脏改）。
   */
  private resolvePresetSwitchedForPrecheck(
    chatKey: string,
    current: PresetSnapshot | undefined,
  ): boolean {
    const currentName = String(current?.presetName ?? '').trim();
    if (!currentName) return false;
    const layers = this.diffStates.get(this.scopeKey(chatKey))?.state?.turnLayers ?? [];
    let previousName = '';
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const name = String(layers[index]?.presetSnapshot?.presetName ?? '').trim();
      if (!name) continue;
      previousName = name;
      break;
    }
    if (!previousName) return false;
    return previousName !== currentName;
  }

  /**
   * 预检：历史分歧深度（只读内存基线 + 本轮 messages，绝不触碰传输层）。
   *
   * 与正式装配复用相同的解析结果、历史拆分和物理下标对齐。
   * 任何异常都返回 0：预检失败绝不能阻断正常对话。
   */
  private resolveDivergenceDepthForPrecheck(
    messages: readonly ChatMessage[],
    lastUserInput: string,
    chatKey: string,
    isSwipeTurn = false,
    isContinue = false,
    preparedTurn?: PreparedTurn,
    nodeId?: string,
  ): number {
    const state = this.diffStates.get(this.scopeKey(chatKey, nodeId))?.state;
    if (!state) return 0;
    const layers = Array.isArray(state.turnLayers) ? state.turnLayers : [];
    if (layers.length === 0) return 0;
    // 重 roll / 划卡轮：buildDiffPrompt 会在装配时把栈顶那张**即将被替换**的
    // 并行草稿层弹出，因此预检基线必须同步改用 `layers.slice(0, -1)` 计算，
    // 否则预检拿「含旧草稿」的全量历史去比「酒馆已替换后的历史」，会把每
    // 一次连续重 roll 都误判为 deep_divergence 并触发 auto_clean 自动换新。
    const baselineLayers = !isSwipeTurn ? layers : layers.length === 1
      ? [firstSwipeBaseline(layers[0]!)] : layers.slice(0, -1);
    try {
      return precheckDialogueDepth(baselineLayers, preparedTurn ?? prepareTurn(messages, {
        lastUserInputOverride: lastUserInput, isContinue, dedupeCurrentInput: true,
        compatAssistantPrefill: this.compatAssistantPrefill,
      }));
    } catch {
      return 0;
    }
  }

  /* ---------------- 内部：长对话预设保活装配 ---------------- */

  /**
   * 装配本轮的保活分段（纯内存，绝不写日志、绝不落盘）。
   *
   * 常规生效条件（全部满足）：
   * 1. `diff.mode === 'incremental'` —— `full` 轮本来就有完整预设，绝不重复加；
   * 2. `keepAlive.mode !== 'off'`；
   * 3. 距上次保活刷新的增量轮数 + 1 达到 `keepAlive.intervalTurns`。
   *
   * 「⚡ 立刻保活」预约（`forcedKind` 非空）时**无视 `intervalTurns`** 立刻触发：
   * - `'full_preset'` → 一次性完整静态预设刷新（即便持久化模式是 `off` 也照发，
   *   这正是一次性救援的语义，且**绝不改写**持久化配置）；
   * - `'configured'` → 按**当时最新**的持久化配置执行：`custom`（空文本一律跳过，
   *   绝不发空段）或 `full_preset`；预约后被改成 `off` 时兜底发一次
   *   `full_preset`（与预约语义一致，优先保证「不发空段」）。
   *
   * `custom` 模式只透传用户自填文本（转义酒馆标签后包进 `### Key Notes`）；
   * `full_preset` 模式重灌酒馆原生静态预设 + 角色卡（**绝不含历史对话与动态
   * NAI 召回与 Markdown 数据表**）。
   *
   * 方案 1A：注入 `promptLayersStore`（`storeManaged`）后，完整预设重灌的
   * **唯一真相源**是 `tail.includeFullPreset`（`includeFullPreset` 入参）；
   * 旧 `acpKeepAlive.mode === 'full_preset'` 预约只用于如实消费预约态，绝不
   * 再擅自重灌完整预设。
   *
   * 红线：`customText` 绝不进入任何日志 / 诊断记录。
   */
  private buildKeepAlivePlan(input: {
    preparedTurn?: PreparedTurn;
    chatKey: string;
    messages: readonly ChatMessage[];
    lastUserInput: string;
    diff: DiffPromptResult;
    keepAlive: AcpKeepAliveConfig;
    isSwipeTurn: boolean;
    isContinue: boolean;
    forcedKind?: AcpKeepAliveOnceKind | null;
    /** 方案 1A：是否由 `promptLayers.tail` 接管完整预设重灌（注入 store 时恒 true）。 */
    storeManaged?: boolean;
    /** 方案 1A：本轮 tail 触发状态机是否命中 `tail.includeFullPreset`。 */
    includeFullPreset?: boolean;
  }): { text: string; nextCount: number; reset: boolean; forced: boolean } | null {
    try {
      const keepAlive = input.keepAlive;
      // `full` 首轮 / `stateless` 轮本来就发完整预设，绝不重复叠加第二份。
      if (input.diff?.mode !== 'incremental') return null;
      const forcedKind = input.forcedKind ?? null;
      const storeManaged = input.storeManaged === true;
      // 注入 store 后，完整预设重灌只能由 `tail.includeFullPreset` 打开。
      const includeFullPreset = storeManaged && input.includeFullPreset === true;
      // 无预约且无完整预设触发时保持旧语义：`off` 恒 0 字节，且绝不推进计数器。
      if (!forcedKind && !includeFullPreset && (!keepAlive || keepAlive.mode === 'off')) {
        return null;
      }
      const interval = Math.max(
        ACP_KEEP_ALIVE_INTERVAL_MIN,
        Math.min(
          ACP_KEEP_ALIVE_INTERVAL_MAX,
          Math.trunc(Number(keepAlive.intervalTurns) || ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS),
        ),
      );
      const previous = Math.max(
        0,
        Math.trunc(this.incrementalTurnsSinceKeepAliveByChat.get(this.scopeKey(input.chatKey)) ?? 0),
      );
      const nextCount = previous + 1;
      // 预约 / 完整预设触发存在时无视刷新间隔，本轮立刻触发一次。
      if (!forcedKind && !includeFullPreset && nextCount < interval) {
        return { text: '', nextCount, reset: false, forced: false };
      }

      const buildFullPreset = (): string => {
        // full_preset：只重灌酒馆原生静态预设 + 角色卡（剔除历史 / 动态召回 / 表格）。
        const blocks = extractStaticPresetBlocksForKeepAlive(
          input.messages,
          input.lastUserInput,
          {
            compatAssistantPrefill: this.compatAssistantPrefill === true,
            isContinue: input.isContinue === true,
            preparedTurn: input.preparedTurn,
          },
        );
        if (blocks.length === 0) return '';
        return formatCoreReminder(blocks) ?? '';
      };

      // 判定本次真正使用的模式：尾部触发 > 预约语义 > 常规模式。
      // - 尾部 `includeFullPreset` → 完整静态预设刷新（方案 1A 唯一真相源）；
      // - 预约 `full_preset` → 非 store 模式的一次性完整刷新（无视持久化 `off`）；
      // - 预约 `configured` → 按当时最新持久化配置；被改成 `off` 时兜底
      //   `full_preset`（仅非 store 模式，与旧语义逐字节一致）；
      // - 注入 store 后，旧 `full_preset` 预约一律不再重灌，只如实消费预约态。
      const effectiveMode: AcpKeepAliveConfig['mode'] = includeFullPreset
        ? 'full_preset'
        : forcedKind
          ? forcedKind === 'full_preset'
            ? storeManaged
              ? 'off'
              : 'full_preset'
            : keepAlive.mode === 'custom'
              ? 'custom'
              : storeManaged
                ? 'off'
                : 'full_preset'
          : keepAlive.mode;
      if (effectiveMode === 'off') {
        if (!forcedKind) return null;
        // 预约已兑现但没有可注入内容：如实回报「本轮未注入」，由调用方在成功
        // 提交基线时消费预约（绝不发空段、也绝不无限重试）。
        return { text: '', nextCount, reset: false, forced: true };
      }

      if (effectiveMode === 'custom') {
        const content = String(keepAlive.customText ?? '').trim();
        // 用户没填文本时绝不注入任何自造规则（恒 0 字节），也绝不推进计数。
        if (!content) {
          if (!forcedKind) return null;
          // 预约后又被改成空文本：跳过空段，但仍如实回报「本轮未注入」，
          // 由调用方在成功提交基线时消费预约（绝不发空段、也不无限重试）。
          return { text: '', nextCount, reset: false, forced: true };
        }
        const text = formatCoreReminder([escapeTavernTags(content)]);
        if (!text) {
          if (!forcedKind) return null;
          return { text: '', nextCount, reset: false, forced: true };
        }
        return { text, nextCount, reset: true, forced: forcedKind !== null };
      }

      const text = buildFullPreset();
      if (!text) {
        if (!forcedKind) return null;
        return { text: '', nextCount, reset: false, forced: true };
      }
      return { text, nextCount, reset: true, forced: forcedKind !== null };
    } catch {
      // 保活装配失败绝不影响主对话链路。
      return null;
    }
  }

  /* ---------------- 内部：三层尾部提醒（PreInvocation 投递） ---------------- */

  /**
   * 计算本轮 tail 触发状态（纯内存，绝不触碰磁盘）。
   *
   * 方案 1A：注入 `promptLayersStore` 后，这是尾部提醒与完整预设保活的
   * **唯一触发状态机**：
   * - 静态尾部文本与 `tail.includeFullPreset` 均为空 → 不触发（`off` / `manual`
   *   无预约时顺带清零该聊天键的轮次计数）；
   * - `pendingManualTrigger` → 无视模式立刻触发（消费由调用方在写入 / 重灌
   *   成功后执行）；
   * - `every` → 每轮触发；`interval` → 距上次触发达到 `intervalTurns` 轮触发；
   * - `off` / `manual`（无预约）→ 不触发，并清零该聊天键的轮次计数。
   *
   * 静态尾部文本为空但 `includeFullPreset === true` 时**依然推进状态机**：
   * 完整预设重灌绝不能因为尾部文本为空而被跳过。
   *
   * @returns 本轮触发元数据（文本可能为空）；不触发时返回 `null`。
   */
  private planTailDispatch(chatKey: string): {
    text: string;
    manual: boolean;
    mode: string;
    bytes: number;
    /** 本轮 tail 是否开启了完整预设重灌（`tail.includeFullPreset`）。 */
    includeFullPreset: boolean;
  } | null {
    const store = this.promptLayersStore;
    if (!store) return null;
    let config: AcpPromptLayersConfig;
    let sections: PromptLayersCompiledSections;
    try {
      // 按对话精准读取：`tail.mode` / `intervalTurns` / `includeFullPreset` /
      // 引用与正文全部取该 `chatKey` 的生效配置（未定制时即全局默认）。
      config = store.getConfig(chatKey);
      sections = store.getEffectiveSections(chatKey);
    } catch {
      return null;
    }
    const text = String(sections?.tail ?? '');
    const includeFullPreset = config?.tail?.includeFullPreset === true;
    const hasTailText = text.trim().length > 0;
    const manual = store.isPendingManualTrigger(chatKey) === true;
    const mode = config?.tail?.mode;

    // 没有任何可注入内容：不发空投递，且自动清掉该对话潜伏的手动预约，避免日后补内容时意外触发。
    if (!hasTailText && !includeFullPreset) {
      if (manual) {
        try {
          store.setPendingManualTrigger(false, chatKey);
        } catch {
          // 清零失败绝不阻断本轮。
        }
      }
      if (!manual && (mode === 'off' || mode === 'manual')) {
        this.resetTailTurnForChat(chatKey);
      }
      return null;
    }
    if (!manual && (mode === 'off' || mode === 'manual')) {
      this.resetTailTurnForChat(chatKey);
      return null;
    }

    let count = 0;
    try {
      count = store.advanceTailTurn(chatKey);
    } catch {
      count = 1;
    }
    const interval = Math.max(
      TAIL_INTERVAL_MIN,
      Math.min(
        TAIL_INTERVAL_MAX,
        Math.trunc(Number(config?.tail?.intervalTurns) || TAIL_INTERVAL_DEFAULT),
      ),
    );
    const triggered = manual || mode === 'every' || (mode === 'interval' && count >= interval);
    if (!triggered) return null;
    this.resetTailTurnForChat(chatKey);
    return {
      text,
      manual,
      mode: String(mode ?? 'interval'),
      bytes: Buffer.byteLength(text, 'utf8'),
      includeFullPreset,
    };
  }

  /**
   * 三层编排在某作用域是否存在非空生效尾部文本（纯内存，异常安全）。
   *
   * 传入 `chatKey` 时按该对话的生效配置判定（未定制即全局默认）。
   */
  private hasStoreTailText(chatKey?: string): boolean {
    const store = this.promptLayersStore;
    if (!store) return false;
    try {
      return String(store.getEffectiveSections(chatKey)?.tail ?? '').trim().length > 0;
    } catch {
      return false;
    }
  }

  /** 清零某个 `chatKey` 的尾部轮次计数（会话重建 / 换新时调用）。 */
  private resetTailTurnForChat(chatKey: string): void {
    const store = this.promptLayersStore;
    if (!store) return;
    try {
      store.resetTailTurn(chatKey);
    } catch {
      // 计数清零失败绝不影响主链路。
    }
  }

  /** 通知上层「会话已重建 / 换新」（异常一律吞掉）。 */
  private notifySessionRebuilt(): void {
    const handler = this.sessionRebuiltHandler;
    if (!handler) return;
    try {
      handler();
    } catch {
      // 回调异常绝不影响会话创建。
    }
  }

  /**
   * 回合成功提交基线后的 Bookkeeping（**绝不写任何正文**）。
   *
   * 1. 记录 `lastTurnCompletedAt` 驱动 `cacheFreshness.lastTurnAt`；
   * 2. 保活计数：本轮真的注入了保活分段 → 清零；否则写入 `nextCount`；
   * 3. 「⚡ 立刻保活」预约：**仅在本方法（即成功提交基线后）才消费**并归零计数器；
   *    取消 / 报错中止路径根本走不到这里，预约因此天然保留到下一轮；
   * 4. 方案 1A：静态尾部为空、仅由 `tail.includeFullPreset` 驱动的完整预设重灌
   *    同样在本方法消费 `pendingManualTrigger`（重灌已拼进本轮用户消息并成功提交，
   *    写盘失败路径绝不会走到这里）；
   * 5. 正常前进（非划卡）解除自动洗白冷却锁；划卡不解锁（避免划卡风暴反复重建）。
   */
  private afterTurnCommitted(
    chatKey: string,
    diff: DiffPromptResult,
    keepAlivePlan: { text: string; nextCount: number; reset: boolean } | null,
    consecutiveSwipes: number,
    isSwipeTurn: boolean,
    autoCleanedThisTurn = false,
    forcedKind: AcpKeepAliveOnceKind | null = null,
    consumeTailManualPending = false,
    nodeId?: string,
  ): void {
    try {
      const sk = this.scopeKey(chatKey, nodeId);
      this.lastTurnCompletedAtByChat.set(sk, Date.now());
      // 新对话真正完成 → 换新哨兵解除，该 chatKey 恢复正常的保鲜计时。
      this.freshlyClearedChats.delete(sk);
      if (diff?.mode === 'incremental' && keepAlivePlan) {
        if (keepAlivePlan.reset) {
          this.incrementalTurnsSinceKeepAliveByChat.delete(sk);
        } else {
          this.incrementalTurnsSinceKeepAliveByChat.set(sk, keepAlivePlan.nextCount);
        }
      }
      // 预约消费：本轮增量真的完成并提交基线后再删除，且计数器归零。
      // `full` 首轮 / `stateless` 轮本身已发完整预设（绝不重复叠加两份），
      // 但同样算「预约已兑现」，必须照常消费并归零。
      if (forcedKind) {
        this.forceKeepAliveOnceByChat.delete(sk);
        this.incrementalTurnsSinceKeepAliveByChat.set(sk, 0);
      }
      // 手动预约仅在投递成功且基线已提交时消费。
      if (consumeTailManualPending && this.promptLayersStore) {
        try {
          this.promptLayersStore.setPendingManualTrigger(false, chatKey);
        } catch {
          // 消费失败绝不影响回合。
        }
      }
      // 防雪崩冷却锁：本轮**就是**自动换新那一轮时锁必须保留，至少要再成功推进
      // 1 轮正常对话（非划卡）才允许解除，避免特殊预设导致每轮死循环重建。
      if (autoCleanedThisTurn) return;
      if (!isSwipeTurn || consecutiveSwipes <= 0) {
        this.autoCleanLockByChat.delete(sk);
      }
    } catch {
      // Bookkeeping 异常绝不影响回合。
    }
  }

  /* ---------------- 内部：Diff 基线持久化 ---------------- */

  /**
   * 读取 `<dataDir>/acp-diff-state.json`（防御式解析，绝不抛错）。
   *
   * 语义：缺文件 / 损坏文件 / 非对象 / 版本不符 / 单据非法，一律降级为「空基线」
   * 并记一条**脱敏**告警，绝不让半截状态污染首个回合。
   */
  private loadDiffStates(): void {
    if (!this.diffStateFile) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.diffStateFile, 'utf8');
    } catch {
      // 首次启动：文件尚不存在即正常路径，无需任何告警。
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.log('warn', 'Diff 基线文件损坏，已按空基线启动');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.log('warn', 'Diff 基线文件结构非法，已按空基线启动');
      return;
    }
    const store = parsed as Record<string, unknown>;
    const version = Number(store.version);
    if (Number.isFinite(version) && Math.trunc(version) > ACP_DIFF_STATE_STORE_VERSION) {
      // 未来版本的文件不猜测语义：直接按空基线启动，本轮自动重灌一次全量。
      this.log('warn', 'Diff 基线文件版本过新，已按空基线启动');
      return;
    }
    const rawStatesByNode = store.statesByNode;
    if (rawStatesByNode && typeof rawStatesByNode === 'object' && !Array.isArray(rawStatesByNode)) {
      for (const [rawNodeId, rawBucket] of Object.entries(rawStatesByNode as Record<string, unknown>)) {
        const nodeId = String(rawNodeId ?? '').trim() || LOCAL_NODE_ID;
        if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue;
        for (const [rawKey, rawRecord] of Object.entries(rawBucket as Record<string, unknown>)) {
          const key = normalizeAcpChatKey(rawKey);
          if (!key) continue;
          const record = normalizeDiffStateRecord(rawRecord);
          if (!record) continue;
          this.diffStates.set(this.scopeKey(key, nodeId), record);
        }
      }
    }
    const records = store.states;
    if (records && typeof records === 'object' && !Array.isArray(records)) {
      for (const [rawKey, rawRecord] of Object.entries(records as Record<string, unknown>)) {
        const key = normalizeAcpChatKey(rawKey);
        if (!key) continue;
        const sk = this.scopeKey(key, LOCAL_NODE_ID);
        if (this.diffStates.has(sk)) continue;
        const record = normalizeDiffStateRecord(rawRecord);
        if (!record) continue;
        this.diffStates.set(sk, record);
      }
    }
  }

  /**
   * 原子落盘全部 Diff 基线（未配置目录时纯内存，绝不触碰磁盘）。
   *
   * 红线：**绝不先删除目标再 rename**。临时文件名为
   * `<target>.<pid>.<ts>.<rand>.tmp`，`renameSync` 失败（Windows 目标被占用）
   * 时回退 `copyFileSync`，临时文件恒在 `finally` 清理。
   */
  private persistDiffStates(): void {
    if (!this.diffStateFile) return;
    const statesByNode: Record<string, Record<string, AcpDiffStateRecord>> = {};
    const entries: Array<{ nodeId: string; chatKey: string; record: AcpDiffStateRecord }> = [];
    for (const [scopedKey, record] of this.diffStates.entries()) {
      if (!record || !record.sessionId) continue;
      const { nodeId, chatKey } = this.splitScopeKey(scopedKey);
      if (!chatKey) continue;
      entries.push({ nodeId, chatKey, record });
    }
    entries.sort((a, b) => {
      if (a.nodeId !== b.nodeId) return a.nodeId.localeCompare(b.nodeId);
      return a.chatKey.localeCompare(b.chatKey);
    });
    for (const item of entries) {
      let bucket = statesByNode[item.nodeId];
      if (!bucket) {
        bucket = {};
        statesByNode[item.nodeId] = bucket;
      }
      bucket[item.chatKey] = item.record;
    }
    const localBucket = statesByNode[LOCAL_NODE_ID] ? { ...statesByNode[LOCAL_NODE_ID] } : {};
    const data: AcpDiffStateStore = {
      version: ACP_DIFF_STATE_STORE_VERSION,
      updatedAt: Date.now(),
      states: localBucket,
      statesByNode,
    };
    try {
      writeJsonAtomicSync(this.diffStateFile, data, {
        mode: 0o600,
        pretty: false,
      });
    } catch (error) {
      this.log('warn', 'Diff 基线写入失败 code=' + describeErrorCode(error));
    }
  }

  /* ---------------- 内部：Diff 与基线 ---------------- */

  /**
   * 只读规范化层栈步数（**绝不改写原对象**）。
   *
   * 旧版 `acp-handler.ts` 一直传 `initialNumSteps = 0`，因此存量
   * `acp-diff-state.json` 里多个 `turnLayers` 的 `initialNumSteps` 可能全为 `0`。
   * 一旦直接拿全 `0` 的层栈去算回退（例如重 roll 传 `rollbackSteps = 0`），
   * `computeTurnRollback()` 会把所有层全部弹出并退回 `full` 重建。
   *
   * 这里按索引顺序把「非严格递增」的步数规范化为 `1, 2, ..., N`，并同步
   * `lastInitialNumSteps = N`，保证回退锚点严格单调、弹出层数精确可控。
   * 已经严格递增的层栈原样返回（零行为变化）。
   */
  private normalizeTurnLayerSteps(
    state: ConversationBridgeState | undefined,
  ): ConversationBridgeState | undefined {
    const layers = Array.isArray(state?.turnLayers) ? state.turnLayers : [];
    if (!state || layers.length === 0) return state;
    let strictlyIncreasing = true;
    for (let index = 1; index < layers.length; index += 1) {
      const previous = Math.trunc(Number(layers[index - 1]?.initialNumSteps) || 0);
      const current = Math.trunc(Number(layers[index]?.initialNumSteps) || 0);
      if (current <= previous) {
        strictlyIncreasing = false;
        break;
      }
    }
    if (strictlyIncreasing) return state;
    // 旧持久化基线：按索引重排为 `1..N`，绝不把 0 当合法回退锚点。
    const normalizedLayers = layers.map((layer, index) => ({
      ...layer,
      initialNumSteps: index + 1,
      turnNumber: index + 1,
    }));
    return {
      ...state,
      turnLayers: normalizedLayers,
      lastInitialNumSteps: normalizedLayers.length,
    };
  }

  /**
   * 装配本轮注入文本（首轮全量 / 增量 Delta / 撤回软修正）。
   *
   * 并行 Swipe（重 roll / 划卡）语义：必须显式把栈顶那张**即将被替换**的旧
   * 草稿层弹出（`rollbackSteps = topLayer.initialNumSteps`），否则连续重 roll
   * 会把废弃草稿层不断堆进 `turnLayers`，进而误触发多余的历史同步与假分歧。
   */
  private buildDiff(
    messages: readonly ChatMessage[],
    lastUserInput: string,
    chatKey: string,
    characterName: string,
    chatId: string,
    forceFull: boolean,
    presetSnapshot?: PresetSnapshot,
    isContinue = false,
    isSwipeTurn = false,
    nodeId?: string,
    preparedTurn?: PreparedTurn,
    compactMatchedNeighbors = false,
  ): DiffPromptResult {
    // 跨进程恢复的基线与内存基线同源：都只取 `state`，绝不在此处降级全量。
    const rawState = this.diffStates.get(this.scopeKey(chatKey, nodeId))?.state;
    // 旧持久化基线兼容：只读规范化（绝不破坏原对象），保证回退锚点严格递增。
    const corrupt = !!preparedTurn && preparedTurn.fixedPrefixLength >= 2 && !!rawState?.turnLayers &&
      detectCorruptedFixedPrefixDuplication(buildLayerHistory(rawState.turnLayers), preparedTurn.fixedPrefixLength);
    if (corrupt) {
      this.log('warn', 'fixed prefix duplication detected; rebuilding story baseline');
      forceFull = true;
    }
    const state = corrupt ? undefined : this.normalizeTurnLayerSteps(rawState);
    const options: DiffPromptOptions = { isContinue, preparedTurn, compactMatchedNeighbors };
    if (forceFull) options.forceFull = true;
    if (presetSnapshot) options.presetSnapshot = presetSnapshot;
    // 兼容预填：只在开关打开时显式传入，关掉时与旧版调用完全一致（零回归）。
    if (this.compatAssistantPrefill === true) {
      options.compatAssistantPrefill = true;
    }
    const effectiveLayers = Array.isArray(state?.turnLayers) ? state.turnLayers : [];
    const topLayer =
      effectiveLayers.length > 0 ? effectiveLayers[effectiveLayers.length - 1] : null;
    const topSteps = Math.max(
      0,
      Math.trunc(Number(topLayer?.initialNumSteps) || 0),
    );
    // 首层划卡沿用原开场和静态哈希，在同一物理锚点替换草稿。
    const singleLayerSwipe = isSwipeTurn && !forceFull && effectiveLayers.length === 1;
    // 强制全量（会话刚重建 / 换新档）：本来就要重灌完整上下文，绝不叠加
    // 并行 Swipe 语义，改由 forceFull 直接驱动全量重建。
    //
    // 其余重 roll 轮次必须显式走并行 Swipe：本方法的 forceFull 并不会让
    // buildDiffPrompt 跳过层栈回退（回退与模式判定相互独立），若此时不传
    // 并行参数，废弃草稿层就会重新堆积。
    const parallelSwipe =
      isSwipeTurn === true && !forceFull && !singleLayerSwipe && topLayer !== null;
    let initialNumSteps = 1;
    if (singleLayerSwipe) {
      initialNumSteps = topSteps;
      options.replaceFirstLayerInPlace = true;
    } else if (parallelSwipe) {
      // 被重 roll 的旧草稿层占据的那一步：新生成的替换层写回同一步数，
      // 因此连续重 roll 2 次、3 次、N 次每次都只精准替换栈顶那 1 层。
      initialNumSteps = topSteps;
      options.isParallelSwipe = true;
      // 精准弹出栈顶 1 层（此分支下栈里至少有 2 层，弹出后必有存活层）。
      options.rollbackSteps = topSteps;
      options.previousSwipeCount = Math.max(
        0,
        Math.trunc(Number(topLayer?.swipeCount) || 0),
      );
    } else {
      // 正常前进轮：严格递增 1 步，`computeTurnRollback` 因此弹出 0 层。
      initialNumSteps = topLayer ? topSteps + 1 : 1;
    }
    return buildDiffPrompt(messages, lastUserInput, state, characterName, chatId, initialNumSteps, options);
  }

  /**
   * 拼装最终发给 ACP 的正文。
   *
   * ACP 实测支持 65KB+ 直发，因此**绝不触发 46KB 临时文件落盘**：这里只做
   * 分区拼接，按酒馆原序把收底放在用户正文两侧。
   *
   * 兼容预填（{@link DiffPromptResult.trailingAssistantPrefill}）非空时，把
   * `### Prefill Hint` 追加在**用户正文之后**（末尾）：模型因此先看到人类真实
   * 发言，再看到预设要求的起始前缀 / 格式提示。
   */
  private composePromptPlan(
    diff: Pick<DiffPromptResult, 'systemMessage' | 'trailingAssistantPrefill' | 'userInputDelivered' |
      'presetTailBeforeInput' | 'presetTailAfterInput'>,
    lastUserInput: string, ticket: HumanIntentTicket, keepAliveText = '', prepared?: PreparedTurn,
    pendingDraft = false, recovery = '',
  ): PromptPlan {
    const segments: OutboundSegment[] = [];
    const add = (role: OutboundSegment['role'], label: string, content: string, purpose?: OutboundSegment['purpose']) => {
      if (content) segments.push({ role, label, content, ...(purpose ? { purpose } : {}) });
    };
    const tails = (texts?: string[]) => {
      for (const text of texts ?? []) add('preset_tail', '预设收底', '[User]\n' + text, 'preset_tail');
    };
    add('notice', '回合重对齐', recovery);
    const context = diff.systemMessage?.trim() ?? '';
    for (const part of context.split(/\n\n(?=### (?:Updated Context|Synced Dialogue|Context|Key Notes)\n)/)) {
      if (part.startsWith('### Synced Dialogue\n')) add('sync', '历史同步', part);
      else if (part.startsWith('### Updated Context\n')) add('incremental', '增量', part);
      else add('system', 'system', part);
    }
    const notes = keepAliveText.trim();
    const intent = resolveTurnIntent(ticket);
    const drafting = intent === 'impersonate';
    const plan: PromptPlan = { segments, hasImpersonatePrompt: drafting,
      presetTailCount: (diff.presetTailBeforeInput?.length ?? 0) + (diff.presetTailAfterInput?.length ?? 0) };
    if (drafting) {
      add('system', '保活提醒', notes);
      tails(diff.presetTailBeforeInput);
      tails(diff.presetTailAfterInput);
      plan.impersonateSource = prepared?.impersonateSource ?? 'fallback';
      add('notice', '帮答指令', prepared?.impersonateInstruction || IMPERSONATE_NOTICE, 'impersonate');
      return plan;
    }
    const continuing = intent === 'continue';
    const swipe = intent === 'swipe' || intent === 'regenerate';
    if (swipe) add('notice', '提示', SWIPE_NOTICE, 'swipe');
    if (pendingDraft && !swipe && !continuing) {
      add('notice', '草稿作废', 'Discard the player draft. Use only the player’s submitted message.', 'impersonate_draft_discard');
    }
    tails(diff.presetTailBeforeInput);
    if (continuing) add('notice', '提示', CONTINUE_NOTICE, 'continue');
    else if (!diff.userInputDelivered) add('user', 'user', lastUserInput.trim());
    tails(diff.presetTailAfterInput);
    add('system', '保活提醒', notes);
    const prefix = diff.trailingAssistantPrefill?.trim();
    if (prefix) {
      add('notice', '预填提示', formatPrefillHint(prefix).slice(0, -prefix.length).trimEnd());
      add('prefill_hint', '预填', prefix);
    }
    if (!segments.length) add('notice', '提示', 'continue');
    return plan;
  }

  private composePromptText(...args: Parameters<AcpChatEngine['composePromptPlan']>): string {
    return this.composePromptPlan(...args).segments.map(s => s.content).join('\n\n') || 'continue';
  }

  /**
   * 提交本轮 Diff 基线。
   *
   * 红线：仅当回复非空且非异常中止时才提交，绝不让半成品污染哈希基线。
   */
  private commitBaseline(
    chatKey: string,
    diff: DiffPromptResult,
    result: AcpPromptResult,
    recreated: boolean,
    ensuredSessionId = '',
    ticket?: HumanIntentTicket,
    nodeId?: string,
  ): boolean {
    const text = String(result?.text ?? '');
    const cancelled = result?.cancelled === true || result?.stopReason === 'cancelled';
    if (cancelled || !text.trim()) {
      // 异常中止 / 空回复：绝不推进基线，下一轮仍按原锚点重新装配。
      return false;
    }
    // 故事、系统哈希与层栈作为一个原子快照提交。会话用量独立记账。
    const intent = ticket ? resolveTurnIntent(ticket) : 'normal';
    const commitStory = intent !== 'impersonate';
    const nextState = diff.nextState;
    const layers = nextState.turnLayers;
    const topLayer = layers && layers.length > 0 ? layers[layers.length - 1] : null;
    if (commitStory && topLayer && layers) {
      if (intent === 'continue') {
        const history = buildLayerHistory(layers);
        const previous = history.at(-1);
        if (previous?.role === 'assistant') {
          (topLayer.dialogueCorrections ??= []).push({
            startIndex: history.length - 1, deleteCount: 1, reason: 'continue',
            insert: [{ role: 'assistant', content: previous.content + escapeTavernTags(text.trimEnd()) }],
          });
        }
        topLayer.stChatLengthAfter = topLayer.stChatLengthBefore;
      } else {
        topLayer.dialogueAdded.push({ role: 'assistant', content: escapeTavernTags(text.trim()) });
      }
    }
    // 基线与归属会话 ID 一起落盘：进程重启后只有命中同一 `sessionId` 才允许
    // 继续增量（详见 `handleChatCompletions` 的 `sessionChanged` 判定）。
    const sessionId =
      String(result?.sessionId ?? '').trim() || String(ensuredSessionId ?? '').trim();
    const sk = this.scopeKey(chatKey, nodeId);
    const prevRecord = this.diffStates.get(sk);
    if (!commitStory && prevRecord && (recreated || (sessionId && prevRecord.sessionId && prevRecord.sessionId !== sessionId))) {
      this.resetDiffBaseline(chatKey, nodeId);
    }
    const sameSession =
      !recreated &&
      !!prevRecord &&
      (!prevRecord.sessionId || !sessionId || prevRecord.sessionId === sessionId);
    const prevTurnCount = sameSession ? this.getSessionTurnCount(chatKey, nodeId) : 0;
    const nextTurnCount = prevTurnCount + 1;
    let contextFloorExceeded = sameSession && prevRecord?.contextFloorExceeded === true;
    const finalContextUsage =
      normalizeAcpContextUsage(result?.contextUsage) ?? this.resolveContextUsageForChat(chatKey, nodeId, sessionId);
    if (finalContextUsage) {
      this.lastContextUsageByChat.set(sk, finalContextUsage);
      if (sessionId) this.lastContextSessionIdByChat.set(sk, sessionId);
    }
    if (
      this.sessionPolicy === 'auto_refresh' &&
      this.autoRefreshConfig.byContext &&
      finalContextUsage
    ) {
      if (
        nextTurnCount === 1 &&
        finalContextUsage.used >= this.autoRefreshConfig.maxContextTokens
      ) {
        contextFloorExceeded = true;
        this.sessionRefreshHintByChat.set(sk, {
          reason: 'auto_refresh_context_exceeded',
          message: freshnessMessage('auto_refresh_context_exceeded', finalContextUsage.used),
          triggeredAt: Date.now(),
          metric: finalContextUsage.used,
        });
        this.recordDiagnostic({
          level: 'warn',
          category: 'session',
          summary: '定期自动换新：新会话首轮上下文已达阈值，已暂停按上下文自动换新',
          meta: {
            used: finalContextUsage.used,
            threshold: this.autoRefreshConfig.maxContextTokens,
          },
        });
      } else if (finalContextUsage.used < this.autoRefreshConfig.maxContextTokens) {
        contextFloorExceeded = false;
        if (
          this.sessionRefreshHintByChat.get(sk)?.reason ===
          'auto_refresh_context_exceeded'
        ) {
          this.sessionRefreshHintByChat.delete(sk);
        }
      }
    }
    if (commitStory) {
      this.pendingImpersonateDraft.delete(sk);
      this.draftSessionIds.delete(sk);
      this.diffStates.set(sk, {
        sessionId, state: nextState, sessionTurnCount: nextTurnCount,
        ...(contextFloorExceeded ? { contextFloorExceeded: true } : {}),
      });
      this.persistDiffStates();
    } else {
      this.pendingImpersonateDraft.set(sk, true);
      this.draftSessionIds.set(sk, sessionId);
    }
    const usage = toProtocolUsage(result?.usage);
    if (usage) this.lastGlobalUsage = usage;
    // 本轮回复完成后把精确回复 Token（优先取 ACP 实测 outputTokens）并入助手段，重新对齐。
    if (this.lastPromptComposition && this.lastContextUsage) {
      const replyTokens =
        usage && usage.outputTokens > 0
          ? usage.outputTokens
          : estimatePromptTextTokens(text);
      this.lastPromptComposition = {
        ...this.lastPromptComposition,
        assistantRaw: this.lastPromptComposition.assistantRaw + replyTokens,
      };
      this.lastContextBreakdown = alignContextBreakdown(
        this.lastPromptComposition,
        this.lastContextUsage,
      );
    }
    this.broadcastStatus(chatKey);
    return true;
  }

  /* ---------------- 提示词检视器（纯内存，绝不落盘） ---------------- */

  /** 发送轨迹只在内存保留，直接复用投递计划。 */
  private buildPromptTrace(input: {
    nodeId: string;
    messages: readonly ChatMessage[];
    promptText: string;
    diff: DiffPromptResult;
    lastUserInput: string;
    chatKey: string;
    sessionId: string;
    model: string;
    plan: PromptPlan;
  }): AcpPromptTurnTrace {
    const timestamp = new Date().toISOString();
    const sessionId = input.sessionId;
    const promptText = String(input.promptText ?? '');
    // 原始酒馆 messages 的 Token 估算（与「实际发送」形成直观对照）。
    let rawStTokens: number | null = null;
    try {
      const estimate = estimateRawMessagesTokens(input.messages, input.lastUserInput);
      if (Number.isSafeInteger(estimate) && estimate >= 0) rawStTokens = estimate;
    } catch {
      rawStTokens = null;
    }
    // 绝对回合号：以磁盘 transcript 已记录的 USER_INPUT 条数为基准 + 1，
    // 这样「进程重启后继续同一个 ACP 会话」的回合号依然连续。
    const absoluteTurn = this.resolveAbsoluteTurnNumber(sessionId, input.nodeId);
    const { segments: outbound, ...metadata } = input.plan;
    const segments = createSentSegments(outbound, absoluteTurn, estimatePromptTextTokens);
    let sentTokens = 0;
    for (const segment of segments) sentTokens += Math.max(0, segment.tokens);
    return {
      sessionId,
      chatKey: input.chatKey,
      ...metadata,
      turnNumber: absoluteTurn,
      mode: input.diff?.mode === 'incremental' ? 'incremental' : 'full',
      timestamp,
      model: String(input.model ?? ''),
      rawStTokens,
      sentTokens,
      sentSegments: segments,
      promptText,
      thought: null,
      reply: null,
      actualInputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
    };
  }

  /**
   * 本轮绝对回合号（**磁盘 transcript 与 RAM 轨迹取大** + 1）。
   *
   * 1. `diskCount`：磁盘 transcript 已记录的有效回合数，保证「进程重启后继续
   *    同一个 ACP 会话」的轮号依然连续；
   * 2. `ramMaxTurn`：RAM 环形缓冲里该会话的最大轮号，保证 transcript 尚未落盘
   *    （或纯内存单测模式）时轮号仍严格递增 `1, 2, 3...`。
   *
   * #15 根因：旧实现解析不到 transcript 时直接返回 `1`，导致每一轮都写进
   * 「第 1 轮」，检视器合并后被最新一轮反复覆写。这里改为两路取大后 +1，
   * 任何一路有数据都能单调前进。异常一律按 0 处理，绝不抛错。
   */
  private resolveAbsoluteTurnNumber(sessionId: string, nodeId: string): number {
    const transcriptPath = nodeId === LOCAL_NODE_ID ? this.resolveTranscriptPath(sessionId) : '';
    let diskCount = 0;
    if (transcriptPath) {
      try {
        diskCount = Math.max(0, countAcpTranscriptTurns(transcriptPath, true));
      } catch {
        diskCount = 0;
      }
    }
    let ramMaxTurn = 0;
    try {
      ramMaxTurn = (this.getPromptTraceStore(nodeId)?.getSessionTraces(sessionId) ?? [])
        .reduce((max, item) => Math.max(max, item.turnNumber), 0);
    } catch {
      ramMaxTurn = 0;
    }
    // 远端重启后本机没有 transcript，沿用该节点完整会话已确认的来源轮次。
    if (nodeId !== LOCAL_NODE_ID && !ramMaxTurn) {
      const history = this.usageLedger?.getSessionRecords?.(nodeId, sessionId) ?? [];
      for (const row of history) {
        if (row.sessionRef) ramMaxTurn = Math.max(ramMaxTurn, row.sourceTurnNumber ?? 0);
      }
    }
    return Math.max(diskCount, ramMaxTurn) + 1;
  }

  /**
   * 解析某会话的 transcript 绝对路径（非法 sessionId 一律返回空串）。
   *
   * #15 根因：旧实现把可能为空的 `this.acpAppDataDir` 裸传给
   * `resolveAcpTranscriptPath()`，未显式配置 `acpAppDataDir` 时恒返回 `null`
   * → 绝对轮号恒为 `1`。这里改为复用唯一真相源 `resolveAcpAppDataDir()`，
   * 与 `buildAcpPromptsResponse` 的解析口径逐字一致。
   */
  private resolveTranscriptPath(sessionId: string): string {
    if (!isValidAcpSessionId(sessionId)) return '';
    try {
      const appDataDir = resolveAcpAppDataDir({
        acpAppDataDir: this.acpAppDataDir || null,
        pluginDataDir: this.pluginDataDir || null,
      });
      return resolveAcpTranscriptPath(appDataDir, sessionId) ?? '';
    } catch {
      return '';
    }
  }

  /**
   * 把 ACP 官方回复并入本轮轨迹并写入 RAM 环形缓冲。
   *
   * 红线：只写内存，绝不落盘、绝不写日志；promptText 也绝不会进入任何日志或
   * 状态广播，只存在于内存轨迹里供检视端点读取。
   */
  private recordPromptTrace(
    trace: AcpPromptTurnTrace,
    result: AcpPromptResult | null | undefined,
    fallbackSessionId: string,
    nodeId: string,
  ): void {
    try {
      const replyText = String(result?.text ?? '').trim();
      const thoughtText = String(result?.thought ?? '').trim();
      const usage = result?.usage;
      const pick = (value: unknown): number | null => {
        if (value === null || value === undefined || value === '') return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
      };
      const resolvedSessionId =
        String(result?.sessionId ?? '').trim() ||
        String(trace.sessionId ?? '').trim() ||
        String(fallbackSessionId ?? '').trim();
      this.getPromptTraceStore(nodeId, true)!.recordTurn({
        ...trace,
        sessionId: resolvedSessionId || 'unknown-session',
        model: String(result?.modelId ?? '').trim() || trace.model,
        thought: thoughtText
          ? {
              id: 'thought-' + String(trace.turnNumber),
              tokens: estimatePromptTextTokens(thoughtText),
              content: thoughtText,
            }
          : null,
        reply: replyText
          ? {
              id: 'reply-' + String(trace.turnNumber),
              tokens: estimatePromptTextTokens(replyText),
              content: replyText,
            }
          : null,
        actualInputTokens: pick(usage?.inputTokens),
        cacheReadTokens: pick(usage?.cachedReadTokens),
        outputTokens: pick(usage?.outputTokens),
      });
    } catch {
      // 检视轨迹失败绝不影响主对话链路。
    }
  }

  /** 清空某聊天键对应的运行期检视轨迹（换新档时调用）。 */
  private clearPromptTraceForChatKey(chatKey: string, nodeId = this.resolveActiveNodeId()): void {
    const key = chatKey.trim();
    const store = this.getPromptTraceStore(nodeId);
    if (!key || !store) return;
    for (let id = store.getLatestSessionId(key); id; id = store.getLatestSessionId(key)) {
      store.clearSession(id);
    }
  }

  /**
   * 回收并重连底层 `agy acp --stdio` 子进程（**绝不销毁引擎**）。
   *
   * 用途：官方网页登录换号成功后，让新账号在下一轮对话立刻生效。
   *
   * 语义：
   * 1. 管理器支持 `reconnect()` 时透传调用（清空加载标记 + 回收子进程）；
   * 2. 同时清空**纯内存**上下文占用 / 提示词轨迹，避免状态栏继续显示旧账号的数字；
   * 3. 任何异常都只返回 `false`：重连失败绝不影响后续按需懒启动。
   *
   * @returns 是否确实完成了主动重连。
   */
  async reconnect(): Promise<boolean> {
    const nodeId = this.resolveActiveNodeId();
    const manager = this.manager;
    if (typeof manager.reconnect !== 'function') return false;
    try {
      await manager.reconnect();
    } catch (error) {
      this.observeDriverError(error);
      this.log('warn', '会话管理器重连失败 code=' + describeErrorCode(error));
      return false;
    }
    this.clearAccountRuntimeState(nodeId);
    this.inFlight = 0;
    return true;
  }

  clearPromptTrace(nodeId?: string): void {
    if (nodeId === undefined) this.promptTraceStores.clear();
    else this.promptTraceStores.delete(nodeId.trim() || LOCAL_NODE_ID);
  }

  /** 清理账号运行态，保留历史 transcript 与用量账本。 */
  clearAccountRuntimeState(nodeId = LOCAL_NODE_ID): void {
    const target = nodeId.trim() || LOCAL_NODE_ID;
    this.clearPromptTrace(target);
    const previousCount = this.diffStates.size;
    for (const map of [this.lastContextUsageByChat, this.lastContextSessionIdByChat,
      this.appliedSystemPromptByChat, this.pendingImpersonateDraft, this.draftSessionIds, this.diffStates]) {
      for (const key of map.keys()) {
        if (this.splitScopeKey(key).nodeId === target) map.delete(key);
      }
    }
    if (this.diffStates.size !== previousCount) this.persistDiffStates();
    if (target === this.resolveActiveNodeId()) {
      this.lastContextUsage = null;
      this.lastContextBreakdown = null;
      this.lastPromptComposition = null;
    }
  }

  /**
   * GET /ui/acp/prompts：逐回合提示词检视。
   *
   * 数据来源：运行期 RAM 轨迹（精确）+ agy acp 自己的 transcript（全历史，
   * **只读**）。本方法绝不写盘、绝不写日志、绝不发起任何网络 / 子进程调用。
   *
   * @param query.sessionId 目标 ACP 会话 ID（可选，严格白名单校验）。
   * @param query.chatKey 目标酒馆聊天键（可选，用于在 RAM 里定位最近会话）。
   */
  handleGetPrompts(
    query?: AcpPromptFocus & { sessionId?: string; chatKey?: string; nodeId?: string },
    ledger = this.usageLedger,
  ): AcpPromptsResponse {
    const raw = typeof query?.sessionId === 'string' ? query.sessionId.trim() : '';
    const chatKey = normalizeAcpChatKey(query?.chatKey) || this.activeChatKey;
    const activeNode = this.resolveActiveNodeId();
    const nodeId = query?.nodeId?.trim() || activeNode;
    const bound = nodeId === activeNode ? this.resolveBoundSessionId(chatKey) : '';
    const sessionId = isValidAcpSessionId(raw)
      ? raw
      : bound || this.resolveActiveSessionId(chatKey, nodeId);
    const local = nodeId === LOCAL_NODE_ID;
    try {
      const base = buildAcpPromptsResponse({
        engineMode: 'acp',
        sessionId: sessionId || null,
        chatKey,
        acpAppDataDir: this.acpAppDataDir,
        pluginDataDir: this.pluginDataDir,
        memoryOnly: !local,
        boundSessionId: local ? bound : undefined,
        traceStore: this.getPromptTraceStore(nodeId) ?? null,
        model: '',
        contextUsedTokens: null,
        contextSizeTokens: null,
        tokenEstimator: estimatePromptTextTokens,
      });
      const response = enrichPromptsResponseWithLedger(base,
        ledger?.getSessionRecords?.(nodeId, base.sessionId ?? '') ?? [], query);
      if (!bound || response.sessionId !== bound) return response;

      const sk = this.scopeKey(chatKey, nodeId);
      let usage = this.lastContextSessionIdByChat.get(sk) === bound
        ? this.lastContextUsageByChat.get(sk) : null;
      if (!usage) {
        try {
          const session = this.readDriverStatus(chatKey)?.session;
          if (session?.sessionId === bound) usage = normalizeAcpContextUsage(session.lastContextUsage);
        } catch {
          // Keep the transcript even when driver status is unavailable.
        }
      }
      return {
        ...response,
        model: this.safeSelectedModel() || response.model,
        contextUsedTokens: usage?.used ?? null,
        contextSizeTokens: usage?.size ?? null,
      };
    } catch {
      return emptyAcpPromptsResponse({
        engineMode: 'acp',
        sessionId: sessionId || null,
        chatKey,
      });
    }
  }

  /** 当前活跃聊天键对应的 ACP 会话 ID（无会话时返回空串）。 */
  private resolveActiveSessionId(chatKey: string, nodeId: string): string {
    const key = normalizeAcpChatKey(chatKey);
    const stored = this.diffStates.get(this.scopeKey(key, nodeId))?.sessionId ?? '';
    if (isValidAcpSessionId(stored)) return stored;
    return this.getPromptTraceStore(nodeId)?.getLatestSessionId(key || undefined) ?? '';
  }

  /* ---------------- 内部：HTTP ---------------- */

  /**
   * 绑定客户端断连 → 取消 ACP 提问；返回解绑函数。
   *
   * 真实 Node.js `node:http` 实测语义（本机验证）：
   * 1. `req.on('close')` 在**请求体读完**时就会触发（此时 `res.writableEnded=false`
   *    且 `res.destroyed=false`），监听它会把每个正常请求都误判成断连并误杀；
   * 2. 客户端点「停止」断开 socket 时，`res.on('close')` 触发瞬间
   *    `res.writableEnded=false` 但 **`res.destroyed=true`**，因此绝不能把
   *    `res.destroyed === true` 当作「正常写完」跳过，否则 100% 吞掉真实停止事件。
   *
   * 结论：只监听 `res.on('close')`，且仅以 `res.writableEnded === true` 判定正常收尾。
   */
  private bindAbort(
    res: AcpResponseLike,
    req: AcpRequestLike,
    controller: AbortController,
  ): () => void {
    void req;
    const onClose = (): void => {
      // 严格区分「用户点停止」与「正常写完」：只有响应未结束才是真断连。
      if (res.writableEnded === true) return;
      if (!controller.signal.aborted) controller.abort();
    };
    let bound = false;
    try {
      res.on?.('close', onClose);
      bound = true;
    } catch {
      bound = false;
    }
    return () => {
      if (!bound) return;
      try {
        res.removeListener?.('close', onClose);
      } catch {
        // 忽略。
      }
    };
  }

  /**
   * 写一帧 SSE 并立即刷新。
   *
   * Express 的 `compression` 中间件会把小分片缓冲到阈值后才真正下发，
   * 导致流式输出卡成一次性返回；每帧写完都 `res.flush?.()` 强制刷出。
   */
  private writeSseChunk(res: AcpResponseLike, chunk: string): void {
    res.write(chunk);
    try {
      res.flush?.();
    } catch {
      // 压缩中间件缺失 / 已断连：刷新失败绝不影响协议帧本身。
    }
  }

  private writeSseHeaders(res: AcpResponseLike): void {
    if (res.writableEnded === true || res.destroyed === true) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
  }

  /** 后台扩展拦截：HTTP 403 + 复用 `bg-reject-notice.ts` 弹窗协议广播。 */
  private blockBackgroundRequest(res: AcpResponseLike, reason: 'quiet' | 'missing'): void {
    this.log('info', 'background request blocked reason=' + reason);
    this.recordDiagnostic({
      level: 'warn',
      category: 'guard',
      summary:
        reason === 'quiet'
          ? '已拦截后台静默扩展请求（quiet 标记）'
          : '已拦截未携带人类票据的后台扩展请求',
      errorCode: '403 BACKGROUND_EXTENSION_BLOCKED',
      meta: { reason, httpStatus: 403 },
    });
    if (this.bridgeRef) {
      try {
        this.bridgeRef.broadcastBackgroundRequestRejected({
          reason:
            reason === 'quiet' ? 'background_extension_quiet' : 'background_extension_blocked',
          statusCode: 403,
          path: '/v1/chat/completions',
          cooldownMs: 60_000,
          rejectedCount: 0,
          message: ACP_BACKGROUND_BLOCK_MESSAGE,
        });
      } catch {
        // 广播异常绝不影响拒绝本身。
      }
    }
    this.writeError(res, 403, ACP_BACKGROUND_BLOCK_TYPE, ACP_BACKGROUND_BLOCK_MESSAGE);
  }

  private writeError(
    res: AcpResponseLike,
    statusCode: number,
    type: string,
    message: string,
    code?: string,
  ): void {
    if (res.writableEnded === true || res.destroyed === true) return;
    this.writeJson(res, statusCode, {
      error: { message, type, code: code || type },
    });
  }

  /** 安全写入内存诊断日志（无注入或异常时静默，绝不影响主链路）。 */
  private recordDiagnostic(input: AcpDiagnosticLogRecordInput): void {
    if (!this.diagnosticLog) return;
    try {
      this.diagnosticLog.record(input);
    } catch {
      // 诊断日志异常绝不影响主链路。
    }
  }

  /**
   * 写入一条 `debug` 级详细诊断（**默认关闭时真·零开销**）。
   *
   * 红线：
   * 1. 必须先判 {@link AcpDiagnosticLog.isDebugEnabled}，开关关闭时**连工厂
   *    函数都不调用** —— 对象拼装、字符串拼接与脱敏正则全部不执行；
   * 2. 因此所有调用点必须传**工厂函数**（`() => ({ ... })`），绝不能传裸对象；
   * 3. 任何异常一律吞掉，绝不穿透到对话主链路。
   */
  private recordDebug(input: () => AcpDiagnosticDebugRecordInput | null): void {
    const log = this.diagnosticLog;
    if (!log) return;
    try {
      if (!log.isDebugEnabled()) return;
      log.recordDebug(input);
    } catch {
      // 详细诊断异常绝不影响主链路。
    }
  }

  /**
   * 生成对话键的**短哈希**（`chatKey` 的脱敏标签）。
   *
   * 红线：详细诊断绝不允许回显角色名 / 聊天 ID 原文，只给一个稳定、
   * 不可逆、跨轮可对照的 8 位短哈希。
   */
  private debugChatKeyTag(chatKey: string): string {
    const key = String(chatKey ?? '').trim();
    if (!key) return '(none)';
    try {
      return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
    } catch {
      // 哈希不可用时只回中性占位，绝不回显原文。
      return '(hidden)';
    }
  }

  /** 会话 ID 的短标识（只截前 12 位，供跨轮对照，绝不含凭据）。 */
  private debugSessionTag(sessionId: string): string {
    const value = String(sessionId ?? '').trim();
    return value ? value.slice(0, 12) : '';
  }

  /**
   * 发送计划的分片摘要（分片数 + 模式），供会话准备阶段的详细诊断使用。
   *
   * 红线：只输出数字与固定枚举，**绝不包含任何分片正文**。
   */
  private describeChunkPlan(plan: AcpPromptChunkPlan | null): {
    chunkCount: number;
    chunkMode: string;
    totalBytes: number;
  } {
    if (!plan) return { chunkCount: 1, chunkMode: 'single', totalBytes: 0 };
    if (plan.status === 'chunked') {
      return {
        chunkCount: plan.chunkCount,
        chunkMode: 'chunked',
        totalBytes: plan.totalBytes,
      };
    }
    if (plan.status === 'rejected') {
      return { chunkCount: 0, chunkMode: 'rejected', totalBytes: plan.totalBytes };
    }
    return { chunkCount: 1, chunkMode: 'single', totalBytes: plan.totalBytes };
  }

  /**
   * 详细诊断专用时钟：**开关关闭时恒返回 `0`**，连 `Date.now()` 都不调用。
   *
   * 调用方据此判断是否为 `0`（未计时），从而在关闭状态下不产生任何计时开销。
   */
  private debugClock(): number {
    try {
      return this.diagnosticLog?.isDebugEnabled() === true ? Date.now() : 0;
    } catch {
      return 0;
    }
  }

  /** 两个详细诊断时间戳的毫秒差（任一为 0 时返回 `0`，绝不伪造耗时）。 */
  private debugElapsed(from: number, to = Date.now()): number {
    if (!from) return 0;
    return Math.max(0, Math.trunc(to - from));
  }

  /**
   * 统一处理「上游以 cancelled 收尾」的回合（P1-19）。
   *
   * 语义：
   * 1. **绝不**提交 Diff 基线（残缺回复绝不允许污染哈希锚点）；
   * 2. **绝不**记「对话完成」成功日志，也绝不把残缺文本当成完整成功回复；
   * 3. 流式：补 `finish_reason: 'stop'` + `[DONE]` 正常收尾（酒馆侧表现为用户
   *    主动停止，不需要错误弹窗）；非流式：如实回一行中性 JSON，`content` 为空。
   *
   * 红线：用户主动点「停止」是预期路径，**绝不**广播 `ACP_TURN_ERROR`。
   */
  private handleCancelledResult(input: {
    res: AcpResponseLike;
    diff: DiffPromptResult;
    result: AcpPromptResult;
    chatKey: string;
    streamed: boolean;
  }): void {
    void input.diff;
    if (input.streamed) {
      if (input.res.writableEnded || input.res.destroyed === true) return;
      try {
        this.writeSseChunk(
          input.res,
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-acp-cancelled',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: String(input.result?.modelId ?? '').trim() || this.safeSelectedModel() || 'acp',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            }) +
            '\n\n',
        );
        this.writeSseChunk(input.res, 'data: [DONE]\n\n');
        input.res.end();
      } catch {
        // 已断连。
      }
      return;
    }
    if (input.res.writableEnded || input.res.destroyed === true) return;
    this.writeJson(input.res, 200, {
      id: 'chatcmpl-acp-cancelled',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: String(input.result?.modelId ?? '').trim() || this.safeSelectedModel() || 'acp',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '' },
          finish_reason: 'stop',
        },
      ],
      cancelled: true,
    });
  }

  /**
   * 账号登录态失效联动（**绝不抛出**）。
   *
   * 只在错误被分类为 `acp_auth_required`（如 `401 UNAUTHENTICATED`）时由
   * 调用方触发：上抛给控制器清空账号登录缓存，避免继续用失效凭据重试。
   * 回调自身异常一律吞掉，绝不影响原来的错误返回链路。
   */
  private notifyAuthInvalidated(): void {
    try {
      this.onAuthInvalidated?.();
    } catch {
      // 上层联动失败绝不影响错误返回本身。
    }
  }

  /** 对异常进行脱敏分类、写入诊断日志，并按需广播 `ACP_TURN_ERROR`。 */
  private recordAndClassifyError(
    error: unknown,
    modelId: string,
    extraMeta: Record<string, unknown> = {},
    broadcast = false,
  ): AcpErrorClassification {
    this.observeDriverError(error);
    const classified = classifyAcpError(error);
    this.recordDiagnostic({
      level: 'error',
      category: 'error',
      summary: classified.userMessage,
      errorCode: classified.errorCode,
      errorExplanation: classified.explanation,
      meta: {
        model: modelId,
        httpStatus: classified.httpStatus,
        ...(classified.rpcCode !== undefined ? { rpcCode: classified.rpcCode } : {}),
        ...extraMeta,
      },
    });
    if (broadcast && this.bridgeRef && typeof this.bridgeRef.broadcastTurnError === 'function') {
      try {
        this.bridgeRef.broadcastTurnError({
          ts: Date.now(),
          errorCode: classified.errorCode,
          message: classified.userMessage,
          explanation: classified.explanation,
          httpStatus: classified.httpStatus,
          ...(modelId ? { modelId } : {}),
        });
      } catch {
        // 广播异常绝不影响错误返回本身。
      }
    }
    return classified;
  }

  /** 回合成功后记录一条脱敏可观测日志（不含任何正文）。 */
  private recordTurnSuccessLog(
    modelId: string,
    diff: DiffPromptResult,
    result: AcpPromptResult,
    elapsedMs: number,
    sessionId: string,
    streamed: boolean,
  ): void {
    const inputTokens = Math.max(0, Math.trunc(Number(result.usage?.inputTokens) || 0));
    const cachedReadTokens = Math.max(0, Math.trunc(Number(result.usage?.cachedReadTokens) || 0));
    const outputTokens = Math.max(0, Math.trunc(Number(result.usage?.outputTokens) || 0));
    const modeLabel = diff.mode === 'incremental' ? '增量' : '全量';
    const elapsedSec = (Math.max(0, elapsedMs) / 1000).toFixed(1) + 's';
    const summary =
      '对话完成（' +
      modelId +
      ' · ' +
      modeLabel +
      ' · 耗时 ' +
      elapsedSec +
      ' · 输出 ' +
      String(outputTokens) +
      ' toks）';
    this.recordDiagnostic({
      level: 'info',
      category: 'turn',
      summary,
      meta: {
        model: modelId,
        mode: diff.mode,
        streamed,
        elapsedMs: Math.max(0, Math.trunc(elapsedMs)),
        ...(inputTokens > 0 ? { inputTokens } : {}),
        ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
        ...(outputTokens > 0 ? { outputTokens } : {}),
        ...(sessionId ? { session: sessionId.slice(0, 12) } : {}),
      },
    });
  }

  private writeJson(res: AcpResponseLike, statusCode: number, payload: unknown): void {
    try {
      if (res.writableEnded === true || res.destroyed === true) return;
      const statusFn = res.status;
      const jsonFn = res.json;
      if (typeof statusFn === 'function' && typeof jsonFn === 'function') {
        const withStatus = statusFn.call(res, statusCode) ?? res;
        jsonFn.call(withStatus, payload);
        return;
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.write(JSON.stringify(payload));
      res.end();
    } catch {
      // 连接已断开：静默跳过。
    }
  }

  /* ---------------- 内部：上下文占用与本地记账 ---------------- */

  /**
   * 从会话记录同步上下文占用（会话恢复 / 切换聊天 / 首次绑定时调用）。
   *
   * 只认驱动持久化的 `lastContextUsage`；缺失时**保持原值不变**（绝不把已有
   * 的实时数值冲成 null）。
   */
  private syncContextUsageFromSession(
    chatKey: string, nodeId?: string, target = this.manager, sessionId = '',
  ): void {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return;
    let status: AcpDriverStatus | null = null;
    try {
      status = target.getStatus(key);
    } catch {
      status = null;
    }
    const restored = normalizeAcpContextUsage(status?.session?.lastContextUsage);
    if (!restored) return;
    const sk = this.scopeKey(key, nodeId);
    const owner = status?.session?.sessionId?.trim();
    if (sessionId && owner !== sessionId) return;
    if (owner) {
      this.lastContextUsageByChat.set(sk, restored);
      this.lastContextSessionIdByChat.set(sk, owner);
    }
    if (
      this.lastContextUsage &&
      this.lastContextUsage.used === restored.used &&
      this.lastContextUsage.size === restored.size
    ) {
      return;
    }
    this.lastContextUsage = restored;
    this.lastContextBreakdown = alignContextBreakdown(this.lastPromptComposition, restored);
    this.notifyContextUsage(restored);
  }

  /**
   * 应用一次实时上下文占用（驱动 `usage_update` 推送 / 回合结果）。
   *
   * 防高频抖动：**仅当** `used` 或 `size` 真的变化时才更新状态并广播一次；
   * 绝不为此启动任何轮询定时器。
   */
  private applyContextUsage(raw: unknown, sessionId = '', chatKey = '', nodeId?: string): void {
    const usage = normalizeAcpContextUsage(raw);
    if (!usage) return;
    // 记录占用快照归属的会话：体积守卫只认「同一会话」的已占用 Token。
    const owner = String(sessionId ?? '').trim();
    const ownerChat = normalizeAcpChatKey(chatKey) || normalizeAcpChatKey(this.activeChatKey);
    if (ownerChat) {
      const sk = this.scopeKey(ownerChat, nodeId);
      this.lastContextUsageByChat.set(sk, usage);
      if (owner) this.lastContextSessionIdByChat.set(sk, owner);
      else this.lastContextSessionIdByChat.delete(sk);
    }
    const previous = this.lastContextUsage;
    const nextBreakdown = alignContextBreakdown(this.lastPromptComposition, usage);
    const sameUsage =
      previous && previous.used === usage.used && previous.size === usage.size;
    if (sameUsage && this.lastContextBreakdown) return;
    this.lastContextUsage = usage;
    this.lastContextBreakdown = nextBreakdown;
    this.notifyContextUsage(usage);
  }

  /** 上下文占用变化后的统一出口：外部回调 + SSE 状态广播。 */
  private notifyContextUsage(usage: AcpContextUsage): void {
    if (this.onContextUsage) {
      try {
        this.onContextUsage(usage);
      } catch {
        // 外部回调异常绝不影响回合。
      }
    }
    this.broadcastStatus(this.activeChatKey);
  }

  /**
   * 追加一条脱敏账本记录（只记官方真值，绝不记正文 / 密钥）。
   *
   * 语义：
   * - 取消 / 空回复且无任何用量时**不记账**（绝不给用户在面板上留一条空记录）；
   * - `ttftMs` / `generationMs` 优先取驱动回填值，缺失写 `null`；
   * - `elapsedMs` 驱动未回填时用本层测量的回合总耗时回落。
   */
  private appendUsageLedger(input: {
    chatIdentity?: AcpLedgerChatIdentity;
    promptTrace: AcpPromptTurnTrace;
    nodeId?: string;
    chatKey: string;
    result: AcpPromptResult;
    modelId: string;
    elapsedMs: number;
    sessionId: string;
    turnMode?: 'incremental' | 'full';
    sessionRecreated?: boolean;
    prefixChanged?: boolean;
  }): void {
    const ledger = this.usageLedger;
    if (!ledger) return;
    const result = input.result;
    if (!result || typeof result !== 'object') return;
    const usage = result.usage;
    const cancelled =
      result.cancelled === true || String(result.stopReason ?? '') === 'cancelled';
    const hasUsage =
      !!usage &&
      [
        usage.inputTokens,
        usage.cachedReadTokens,
        usage.cachedWriteTokens,
        usage.outputTokens,
        usage.thoughtTokens,
        usage.totalTokens,
      ].some((value) => Number(value) > 0);
    if (!hasUsage && cancelled) return;
    if (!hasUsage && !String(result.text ?? '').trim()) return;

    const pick = (value: unknown): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
    };
    const timeOrNull = (value: unknown): number | null => {
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
    };
    const identity = splitChatIdentity(input.chatKey);
    const sessionId =
      String(result.sessionId ?? '').trim() ||
      String(input.sessionId ?? '').trim();
    try {
      const activeNodeId = String(input.nodeId ?? '').trim() || this.resolveActiveNodeId();
      const contextUsage = normalizeAcpContextUsage(result.contextUsage)
        ?? this.resolveContextUsageForChat(input.chatKey, activeNodeId, sessionId);
      const activeNodeName = this.resolveActiveNodeName(activeNodeId);
      ledger.append({
        chatIdentity: input.chatIdentity,
        rawStTokens: input.promptTrace.rawStTokens,
        estimatedSentTokens: input.promptTrace.sentTokens,
        sourceTurnNumber: input.promptTrace.turnNumber,
        turnStartedAt: Date.parse(input.promptTrace.timestamp),
        ts: Date.now(),
        modelId: String(result.modelId ?? '').trim() || input.modelId,
        sessionId,
        chatLabel: toChatLabel(input.chatKey || identity.characterName),
        nodeId: activeNodeId,
        ...(activeNodeName ? { nodeName: activeNodeName } : {}),
        inputTokens: pick(usage?.inputTokens),
        cachedReadTokens: pick(usage?.cachedReadTokens),
        cachedWriteTokens: pick(usage?.cachedWriteTokens),
        outputTokens: pick(usage?.outputTokens),
        thoughtTokens: pick(usage?.thoughtTokens),
        totalTokens: pick(usage?.totalTokens),
        ttftMs: timeOrNull(result.ttftMs),
        generationMs: timeOrNull(result.generationMs),
        elapsedMs: timeOrNull(result.elapsedMs) ?? input.elapsedMs,
        contextUsed: contextUsage ? contextUsage.used : null,
        contextSize: contextUsage ? contextUsage.size : null,
        ...(input.turnMode === 'incremental' || input.turnMode === 'full'
          ? { turnMode: input.turnMode }
          : {}),
        ...(input.sessionRecreated === true ? { sessionRecreated: true } : {}),
        ...(input.prefixChanged === true ? { prefixChanged: true } : {}),
      });
    } catch {
      // 记账失败绝不影响回合（账本异常一律降级为静默）。
    }
  }

  /* ---------------- 内部工具 ---------------- */

  private broadcastStatus(chatKey: string): void {
    if (!this.bridgeRef) return;
    try {
      this.bridgeRef.broadcastAcpStatus(chatKey);
    } catch {
      // 广播失败绝不影响回合。
    }
  }

  /**
   * 当前真实生效的全局模型。
   *
   * 只读驱动真相源，绝不再被任何「跟随默认模型」开关遮蔽成空串：ACP 侧
   * 永远有一个真实生效的模型 ID，空串会让前端选择器出现幻影回弹。
   */
  private safeSelectedModel(): string {
    try {
      return String(this.manager.getSelectedModel() ?? '');
    } catch (error) {
      this.observeDriverError(error);
      return '';
    }
  }

  /**
   * 解析本轮**真正发给 ACP** 的模型 ID。
   *
   * 规则（修复 ST 桥接占位名污染的核心）：
   * 1. `rawModel` 为空 / 等于 ST/TT 桥接占位名（`antigravity-gemini` / 历史 `antigravity-bridge`）→ 视为**未覆盖
   *    模型**，一律改用用户在 `#agy-model-select` 选中的全局模型；
   * 2. 外部显式指定了真实模型 ID → 原样沿用。
   *
   * 这里**绝不**改写 `manager` 的全局模型：回合内静默重置全局模型正是「默认
   * 模型」幻影回弹的根因（UI 先看到空串，下一轮又被硬编码兜底模型顶掉）。
   * 这样首次建会话、中途在 UI 切模型、重启后 `session/resume` 三条路径都会
   * `ensureSession` 到用户真正选择的模型上。
   */
  private resolveEffectiveModel(rawModel: string): string {
    if (isPlaceholderModelId(rawModel)) {
      return this.safeSelectedModel() || ACP_FALLBACK_DEFAULT_MODEL_ID;
    }
    return rawModel.trim();
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // 日志出口异常绝不影响协议流程。
    }
  }
}

/**
 * 三模式 Diff 装配入口（首轮全量 / 增量 Delta / 撤回软修正）。
 *
 * 薄封装 `diff-engine.ts` 的 `buildDiffPrompt`，把「本轮基线状态 + 是否强制全量」
 * 收敛成一个稳定契约，供 ACP 引擎与单测直接调用；**绝不改写任何 Diff 语义**。
 *
 * @param messages SillyTavern 后端构造的 OpenAI 消息数组。
 * @param lastUserInput 本轮人类真实输入（用于剥离末尾重复 user 消息）。
 * @param state 该 `chatKey` 的上一轮基线（缺失即首轮全量）。
 * @param forceFull 显式强制全量（会话重建 / 划卡 / 换新档）。
 */
export function computeContextDiff(
  messages: readonly ChatMessage[] | null | undefined,
  lastUserInput: string,
  state: ConversationBridgeState | undefined,
  forceFull = false,
): DiffPromptResult {
  const identity = splitChatIdentity(String(state?.chatKey ?? ''));
  return buildDiffPrompt(
    messages,
    lastUserInput,
    state,
    String(state?.characterName ?? identity.characterName),
    String(state?.chatId ?? identity.chatId),
    0,
    forceFull ? { forceFull: true } : {},
  );
}

/** 回退模型列表形状（与 `AgyModelsResponse` 兼容的子集）。 */
export interface AcpFallbackModels {
  ok?: boolean;
  available?: boolean;
  models: Array<{ id: string; label: string }>;
  fetchedAt?: number;
  error?: string;
}

/** `/ui/models` 的 ACP 响应。 */
export interface AcpModelsPayload {
  ok: boolean;
  available: boolean;
  models: Array<{ id: string; label: string }>;
  selectedModel: string;
  staleSelectedModel: boolean;
  fetchedAt: number;
  error?: string;
  engineMode: 'acp';
}

/** 最小请求 / 响应形状（与 `BridgeRequestLike` / `BridgeResponseLike` 同构）。 */
export interface AcpRequestLike {
  on?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
  headers?: Record<string, unknown>;
  url?: string;
  socket?: { localPort?: number; remoteAddress?: string };
}

export interface AcpResponseLike {
  writableEnded: boolean;
  destroyed?: boolean;
  writeHead(statusCode: number, headers: Record<string, string>): unknown;
  flushHeaders?(): void;
  /** Express `compression` 中间件的强制刷新出口（缺失时静默跳过）。 */
  flush?(): void;
  write(chunk: string): boolean;
  end(chunk?: string): unknown;
  status?(code: number): AcpResponseLike;
  json?(payload: unknown): unknown;
  on?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
}

/**
 * 把聊天身份脱敏成可直接展示的短标签（**绝不**包含任何对话正文 / 密钥 / 自定义文件名）。
 *
 * 两段式脱敏：
 * 1. 先提取 `::` 之前的角色名；仅当 `::` 之后包含 SillyTavern 标准纯数字日期时间
 *    （`YYYY-MM-DD@HHhMMm...`）时，才额外抽出纯数字 `MM-DD HH:MM` 拼成
 *    `角色名 · MM-DD HH:MM`，让同角色卡的不同聊天存档在用量明细里可一眼区分，
 *    同时绝不带入任何自定义聊天名、剧情词或密钥；
 * 2. 委托账本模块的唯一脱敏实现（剔除疑似密钥片段并按最大长度截断，超长角色名优先
 *    收缩前缀以保住时间后缀）。
 */
export function toChatLabel(raw: unknown): string {
  const collapsed = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  const separator = collapsed.indexOf('::');
  const rawName = separator >= 0 ? collapsed.slice(0, separator).trim() : collapsed;
  const rawSuffix = separator >= 0 ? collapsed.slice(separator + 2).trim() : '';
  const timeMatch = rawSuffix.match(
    /(?:^|[^\d])(\d{4})-(\d{2})-(\d{2})@(\d{2})h(\d{2})m(?:\d{2}s(?:\d+ms)?)?(?:$|[^\w-])/,
  );
  const timeTag = timeMatch
    ? `${timeMatch[2]}-${timeMatch[3]} ${timeMatch[4]}:${timeMatch[5]}`
    : '';
  try {
    const safeName = sanitizeLedgerChatLabel(rawName);
    if (!timeTag || safeName === '未命名会话') return safeName;
    const suffix = ` · ${timeTag}`;
    const maxNameLen = Math.max(1, 48 - suffix.length);
    const trimmedName = safeName.slice(0, maxNameLen).trim();
    return sanitizeLedgerChatLabel(trimmedName + suffix);
  } catch {
    return '未命名会话';
  }
}

/** 仅保留可脱敏的错误码 / 名称，绝不回显错误正文。 */
function describeErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'UNKNOWN';
}
