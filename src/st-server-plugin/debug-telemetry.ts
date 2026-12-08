/**
 * Bridge 调试遥测核心（Step 15）。
 *
 * 纯 `node:*` 零第三方依赖：`st-server-plugin` 有依赖纯度门禁，本文件
 * 只做内存聚合，绝不读写磁盘、绝不发网络请求。
 *
 * 硬约束（零敏感信息红线，与 `bridge-log.ts` 完全一致）：
 * - 绝不保存 `bridgeSecret` / Bearer 令牌 / `turnToken` / 用户输入 /
 *   模型回复正文 / 角色设定；
 * - 事件 `details` 只允许短字符串（<= 160 字符）、有限数字、布尔与 null；
 * - 事件 `summary` 严禁任何方位词（左侧 / 右侧 / 左边 / 右边 / 侧边栏 / 侧栏），
 *   统一使用「AGY」与「酒馆」表述。
 *
 * 内存结构：
 * - `turns`：回合记录环形缓冲（上限 100 条，最新在前）；
 * - `events`：结构化事件环形缓冲（上限 300 条，最新在前）；
 * - `conversationTokens`：按 `conversationId` 保存最新官方 Token 摘要。
 */
import type {
  BridgeDebugEvent,
  ConversationTokenSummary,
  DebugEventCategory,
  DebugEventLevel,
  TurnDebugOutcome,
  TurnDebugRecord,
  TurnTokenUsage,
  TurnTriggerSource,
} from '../shared/protocol.js';

/** 回合记录环形缓冲上限。 */
export const MAX_DEBUG_TURNS = 100;

/** 结构化事件环形缓冲上限。 */
export const MAX_DEBUG_EVENTS = 300;
/**
 * `conversationTokens` Map 的硬上限（P1-2）。
 *
 * 会话 ID 由浏览器 / 插件侧自由上报，长时间运行 + 反复切聊天会无界增长；
 * 超过上限时按插入顺序淘汰最旧条目（Map 保持插入序）。
 */
export const MAX_DEBUG_CONVERSATION_TOKENS = 200;

/** `details` 中单个字符串值的最大长度。 */
export const MAX_DETAIL_STRING_LENGTH = 160;

/** `summary` 文本的最大长度。 */
export const MAX_SUMMARY_LENGTH = 300;

/** `model` 字段的最大长度。 */
export const MAX_MODEL_NAME_LENGTH = 80;

/** 会话 ID / 角色名 / 聊天 ID 等标识符的最大长度。 */
const MAX_IDENTIFIER_LENGTH = 200;

/** 明确丢弃的敏感字段名（大小写不敏感，完全匹配，与 `bridge-log.ts` 对齐）。 */
const DROPPED_KEY_EXACT =
  /^(?:userinput|user_input|content|mes|message|secret|bridgesecret|bridge_secret|token|tokens|authorization|apikey|api_key|password|passwd|bearer|cookie|credential|credentials)$/i;

/** 高危子串：字段名里只要出现就必须丢弃。 */
const DROPPED_KEY_SUBSTRING =
  /(?:secret|password|passwd|authorization|api[_-]?key|bearer|cookie|credential)/i;

/** 以 token 结尾的字段名（turnToken / accessToken）一律丢弃。 */
const DROPPED_KEY_TOKEN_SUFFIX = /token$/i;

/** 单行 `Bearer <token>` 内联脱敏。 */
const INLINE_BEARER_RE = /(bearer\s+)[A-Za-z0-9._\-+/=]{4,}/gi;

/** 单行 `secret=xxx` / `password: xxx` 形态的内联脱敏。 */
const INLINE_KEY_VALUE_RE =
  /((?:secret|password|passwd|api[_-]?key|authorization|bridge[_-]?secret)\s*[=:]\s*)\S+/gi;

/** 控制字符（保留常见空白由后续压缩处理）。 */
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** 方位词红线（统一使用「AGY」与「酒馆」表述）。 */
const DIRECTION_WORDS = ['侧边栏', '左边', '右边', '左侧', '右侧', '侧栏'] as const;

/** 会话 ID 短横线展示长度。 */
const SHORT_ID_LENGTH = 8;

/* ------------------------------------------------------------------ *
 * 基础校验工具
 * ------------------------------------------------------------------ */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 有限非负整数；任何非 number 类型一律拒绝。 */
function finiteNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

/** 有限非负数字（允许小数）。 */
function finiteNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

/** 保留 1 位小数并收敛到 0..100。 */
function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

/** 压缩为单行短文本（去掉换行 / 控制字符 / 多余空白）。 */
function toSingleLine(value: unknown, maxLength: number): string {
  const text = String(value ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

/** 内联令牌脱敏（`Bearer xxx` / `secret=xxx`）。 */
function redactInlineSecrets(text: string): string {
  return text
    .replace(INLINE_BEARER_RE, '$1[redacted]')
    .replace(INLINE_KEY_VALUE_RE, '$1[redacted]');
}

/** 剔除方位词（红线兜底）。 */
export function stripDirectionWords(text: string): string {
  let result = String(text ?? '');
  for (const word of DIRECTION_WORDS) {
    result = result.split(word).join('');
  }
  return result.replace(/\s{2,}/g, ' ').trim();
}

/** 文本是否包含方位词（测试 / 断言用）。 */
export function containsDirectionWord(text: string): boolean {
  return DIRECTION_WORDS.some((word) => String(text ?? '').includes(word));
}

/** 会话 ID 短展示（前 8 位，足够关联同一次回合并避免完整 ID 泄漏）。 */
export function shortenId(value: unknown): string {
  const text = toSingleLine(value, MAX_IDENTIFIER_LENGTH);
  return text.length > SHORT_ID_LENGTH ? text.slice(0, SHORT_ID_LENGTH) : text;
}

/** 规范化标识符（会话 ID / 角色名 / 聊天 ID / 模型名）。 */
function sanitizeIdentifier(
  value: unknown,
  maxLength = MAX_IDENTIFIER_LENGTH,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = toSingleLine(value, maxLength);
  return text.length > 0 ? text : undefined;
}

/** 事件 / 回合摘要文案：单行、去方向词、内联脱敏、限长。 */
export function sanitizeSummaryText(
  value: unknown,
  maxLength = MAX_SUMMARY_LENGTH,
): string {
  const raw = toSingleLine(value, maxLength);
  const redacted = redactInlineSecrets(stripDirectionWords(raw));
  return redacted.length > maxLength ? redacted.slice(0, maxLength) : redacted;
}

/** 事件名：只保留 `[a-z0-9_.-]`，长度 <= 64。 */
function sanitizeEventName(value: unknown): string {
  return toSingleLine(value, 64)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '_')
    .replace(/_{2,}/g, '_')
    .slice(0, 64);
}

/* ------------------------------------------------------------------ *
 * Token 用量脱敏
 * ------------------------------------------------------------------ */

/**
 * 防御性校验 Stop Hook 上报的单回合 Token 用量。
 *
 * 只接受有限非负数字与 <= 80 字符的短字符串 `model`；任何脏对象 / 负数 /
 * `NaN` / 非字符串一律拒绝并返回 `undefined`，绝不信任原始载荷。
 * `cacheHitRatePercent` 缺失或非法时按 `cacheReadTokens / inputTokens`
 * 推导（保留 1 位小数，收敛到 0..100）。
 */
export function sanitizeTokenUsage(raw: unknown): TurnTokenUsage | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.source !== undefined && raw.source !== 'official_transcript') {
    return undefined;
  }

  const plannerSteps = finiteNonNegativeInteger(raw.plannerSteps);
  const inputTokens = finiteNonNegativeInteger(raw.inputTokens);
  const cacheReadTokens = finiteNonNegativeInteger(raw.cacheReadTokens);
  const outputTokens = finiteNonNegativeInteger(raw.outputTokens);
  const latestContextTokens = finiteNonNegativeInteger(raw.latestContextTokens);
  if (
    plannerSteps === null ||
    inputTokens === null ||
    cacheReadTokens === null ||
    outputTokens === null ||
    latestContextTokens === null
  ) {
    return undefined;
  }

  const reportedPercent = finiteNonNegativeNumber(raw.cacheHitRatePercent);
  const derivedPercent =
    inputTokens > 0 ? (cacheReadTokens / inputTokens) * 100 : 0;
  const cacheHitRatePercent = clampPercent(
    reportedPercent === null ? derivedPercent : reportedPercent,
  );

  const model = sanitizeIdentifier(raw.model, MAX_MODEL_NAME_LENGTH);
  return {
    source: 'official_transcript',
    ...(model ? { model } : {}),
    plannerSteps,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    latestContextTokens,
    cacheHitRatePercent,
  };
}

/**
 * 防御性校验 Stop Hook 直接上报的会话级 Token 摘要。
 *
 * 与 {@link sanitizeTokenUsage} 同样严格；`updatedAt` 非法时回落到当前时间，
 * 保证快照里的时间字段永远是可解析的 ISO-8601。
 */
export function sanitizeConversationTokens(
  raw: unknown,
  now = Date.now(),
): ConversationTokenSummary | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.source !== undefined && raw.source !== 'official_transcript') {
    return undefined;
  }

  const plannerSteps = finiteNonNegativeInteger(raw.plannerSteps);
  const totalInputTokens = finiteNonNegativeInteger(raw.totalInputTokens);
  const totalCacheReadTokens = finiteNonNegativeInteger(raw.totalCacheReadTokens);
  const totalOutputTokens = finiteNonNegativeInteger(raw.totalOutputTokens);
  const latestContextTokens = finiteNonNegativeInteger(raw.latestContextTokens);
  if (
    plannerSteps === null ||
    totalInputTokens === null ||
    totalCacheReadTokens === null ||
    totalOutputTokens === null ||
    latestContextTokens === null
  ) {
    return undefined;
  }

  const reportedPercent = finiteNonNegativeNumber(raw.cacheHitRatePercent);
  const derivedPercent =
    totalInputTokens > 0 ? (totalCacheReadTokens / totalInputTokens) * 100 : 0;
  const cacheHitRatePercent = clampPercent(
    reportedPercent === null ? derivedPercent : reportedPercent,
  );

  const parsedUpdatedAt = Date.parse(String(raw.updatedAt ?? ''));
  const updatedAt = Number.isFinite(parsedUpdatedAt)
    ? new Date(parsedUpdatedAt).toISOString()
    : new Date(now).toISOString();

  const model = sanitizeIdentifier(raw.model, MAX_MODEL_NAME_LENGTH);
  return {
    source: 'official_transcript',
    ...(model ? { model } : {}),
    plannerSteps,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    latestContextTokens,
    cacheHitRatePercent,
    updatedAt,
  };
}

/* ------------------------------------------------------------------ *
 * details 脱敏
 * ------------------------------------------------------------------ */

/** 该字段名是否属于零敏感红线（必须整条丢弃）。 */
export function isSensitiveDetailKey(key: string): boolean {
  const name = String(key ?? '').trim();
  if (!name) return true;
  if (DROPPED_KEY_EXACT.test(name)) return true;
  if (DROPPED_KEY_SUBSTRING.test(name)) return true;
  return DROPPED_KEY_TOKEN_SUFFIX.test(name);
}

/**
 * 复刻 `bridge-log.ts` 的零敏感信息红线：只允许短字符串（<= 160 字符）、
 * 有限数字、布尔与 null；敏感字段名一律整条丢弃，非标量值（对象 / 数组 /
 * 函数 / bigint）同样丢弃。空结果返回 `undefined`（不写 details 字段）。
 */
export function sanitizeDetails(
  details: unknown,
): Record<string, string | number | boolean | null> | undefined {
  if (!isPlainRecord(details)) return undefined;
  const safe: Record<string, string | number | boolean | null> = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(details)) {
    if (count >= 40) break;
    const key = toSingleLine(rawKey, 60);
    if (!key || isSensitiveDetailKey(key)) continue;
    if (rawValue === null) {
      safe[key] = null;
      count += 1;
      continue;
    }
    if (typeof rawValue === 'boolean') {
      safe[key] = rawValue;
      count += 1;
      continue;
    }
    if (typeof rawValue === 'number') {
      if (!Number.isFinite(rawValue)) continue;
      safe[key] = rawValue;
      count += 1;
      continue;
    }
    if (typeof rawValue === 'string') {
      safe[key] = sanitizeSummaryText(rawValue, MAX_DETAIL_STRING_LENGTH);
      count += 1;
    }
  }
  return count > 0 ? safe : undefined;
}

/* ------------------------------------------------------------------ *
 * 遥测核心
 * ------------------------------------------------------------------ */

/** {@link BridgeDebugTelemetry.recordTurn} 的入参（全部经过防御性校验）。 */
export interface TurnDebugInput {
  conversationId: string;
  characterName?: string;
  chatId?: string;
  triggerSource: TurnTriggerSource;
  mode?: 'full' | 'incremental' | 'rewind';
  outcome: TurnDebugOutcome;
  errorReason?: string;
  startedAt: number;
  prepareMs?: number | null;
  modelMs?: number | null;
  writebackMs?: number | null;
  totalMs?: number;
  rawMessageCount?: number;
  rawPromptBytes?: number;
  injectedPromptBytes?: number;
  savedBytesPercent?: number;
  addedSystemBlocks?: number;
  skippedSystemBlocks?: number;
  overflowChunkCount?: number;
  overflowInlineBytes?: number;
  overflowTotalBytes?: number;
  overflowChunksRead?: number;
  replyChars?: number;
  replyBytes?: number;
  messageIndex?: number;
  stChatLengthBefore?: number;
  stChatLengthAfter?: number;
  rollbackToChatLength?: number;
  poppedLayers?: number;
  tokenUsage?: unknown;
}

/** {@link BridgeDebugTelemetry.recordEvent} 的入参。 */
export interface DebugEventInput {
  level: DebugEventLevel;
  category: DebugEventCategory;
  event: string;
  conversationId?: string;
  summary: string;
  details?: Record<string, unknown>;
}

const TURN_OUTCOMES: readonly TurnDebugOutcome[] = [
  'ok',
  'canceled',
  'error',
  'timeout',
  'aborted',
  'skipped',
];

const TURN_TRIGGERS: readonly TurnTriggerSource[] = [
  'normal',
  'card_go',
  'retry',
  'sync',
];

const EVENT_LEVELS: readonly DebugEventLevel[] = ['info', 'warn', 'error'];

const EVENT_CATEGORIES: readonly DebugEventCategory[] = [
  'turn',
  'gate',
  'binding',
  'client',
  'command',
  'overflow',
  'system',
];

function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const text = String(value ?? '').trim() as T;
  return allowed.includes(text) ? text : fallback;
}

function pickOptionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim() as T;
  return allowed.includes(text) ? text : undefined;
}

/**
 * 从原始输入中抽取合法的回合字段（只保留白名单字段）。
 *
 * 返回的对象可以直接合并进 {@link TurnDebugRecord}；任何脏值都被丢弃而不是
 * 写入非法内容。
 */
function pickTurnFields(
  raw: Record<string, unknown>,
): Partial<TurnDebugRecord> {
  const fields: Partial<TurnDebugRecord> = {};

  const mode = pickOptionalEnum(raw.mode, ['full', 'incremental', 'rewind'] as const);
  if (mode) fields.mode = mode;

  const errorReason = sanitizeSummaryText(raw.errorReason, MAX_DETAIL_STRING_LENGTH);
  if (errorReason) fields.errorReason = errorReason;

  const characterName = sanitizeIdentifier(raw.characterName, 120);
  if (characterName) fields.characterName = characterName;

  const chatId = sanitizeIdentifier(raw.chatId, 160);
  if (chatId) fields.chatId = chatId;

  const prepareMs = finiteNonNegativeNumber(raw.prepareMs);
  if (prepareMs !== null) fields.prepareMs = Math.trunc(prepareMs);

  const modelMs = finiteNonNegativeNumber(raw.modelMs);
  if (modelMs !== null) fields.modelMs = Math.trunc(modelMs);

  const writebackMs = finiteNonNegativeNumber(raw.writebackMs);
  if (writebackMs !== null) fields.writebackMs = Math.trunc(writebackMs);

  const totalMs = finiteNonNegativeNumber(raw.totalMs);
  if (totalMs !== null) fields.totalMs = Math.trunc(totalMs);

  const integerFields: Array<
    | 'rawMessageCount'
    | 'rawPromptBytes'
    | 'injectedPromptBytes'
    | 'addedSystemBlocks'
    | 'skippedSystemBlocks'
    | 'overflowChunkCount'
    | 'overflowInlineBytes'
    | 'overflowTotalBytes'
    | 'overflowChunksRead'
    | 'replyChars'
    | 'replyBytes'
    | 'messageIndex'
    | 'stChatLengthBefore'
    | 'stChatLengthAfter'
    | 'rollbackToChatLength'
    | 'poppedLayers'
  > = [
    'rawMessageCount',
    'rawPromptBytes',
    'injectedPromptBytes',
    'addedSystemBlocks',
    'skippedSystemBlocks',
    'overflowChunkCount',
    'overflowInlineBytes',
    'overflowTotalBytes',
    'overflowChunksRead',
    'replyChars',
    'replyBytes',
    'messageIndex',
    'stChatLengthBefore',
    'stChatLengthAfter',
    'rollbackToChatLength',
    'poppedLayers',
  ];
  for (const key of integerFields) {
    const value = finiteNonNegativeInteger(raw[key]);
    if (value !== null) fields[key] = value;
  }

  const savedBytesPercent = finiteNonNegativeNumber(raw.savedBytesPercent);
  if (savedBytesPercent !== null) {
    fields.savedBytesPercent = clampPercent(savedBytesPercent);
  }

  const tokenUsage = sanitizeTokenUsage(raw.tokenUsage);
  if (tokenUsage) fields.tokenUsage = tokenUsage;

  return fields;
}

/** 深拷贝回合记录（含 tokenUsage），绝不把内部引用交给调用方。 */
function cloneTurnRecord(record: TurnDebugRecord): TurnDebugRecord {
  return {
    ...record,
    ...(record.tokenUsage ? { tokenUsage: { ...record.tokenUsage } } : {}),
  };
}

/** 深拷贝事件（含 details）。 */
function cloneEvent(event: BridgeDebugEvent): BridgeDebugEvent {
  return {
    ...event,
    ...(event.details ? { details: { ...event.details } } : {}),
  };
}

/** 深拷贝会话 Token 摘要。 */
function cloneTokenSummary(
  summary: ConversationTokenSummary,
): ConversationTokenSummary {
  return { ...summary };
}

/**
 * Bridge 调试遥测内存聚合器。
 *
 * 单线程事件循环内使用，无需额外加锁；所有方法都是同步且幂等的纯内存操作，
 * 绝不落盘、绝不抛异常（异常输入一律静默丢弃）。
 */
export class BridgeDebugTelemetry {
  /** 进程启动时刻（用于 `uptimeMs`）。 */
  private readonly startedAt = Date.now();
  private turnSeq = 0;
  private eventSeq = 0;
  /** 回合记录环形缓冲（最新在前）。 */
  private readonly turns: TurnDebugRecord[] = [];
  /** 事件环形缓冲（最新在前）。 */
  private readonly events: BridgeDebugEvent[] = [];
  /** 按会话保存的最新官方 Token 摘要（硬上限 {@link MAX_DEBUG_CONVERSATION_TOKENS}）。 */
  private readonly conversationTokens = new Map<
    string,
    ConversationTokenSummary
  >();

  /**
   * 写入 Token 摘要并执行硬上限淘汰（P1-2）。
   *
   * 已存在的 key 必须先删除再写入，否则 Map 的插入序不会更新，
   * 「最旧条目」会变成「最早出现的 key」而非「最久未更新」。
   */
  private storeConversationTokens(
    cid: string,
    summary: ConversationTokenSummary,
  ): void {
    this.conversationTokens.delete(cid);
    this.conversationTokens.set(cid, summary);
    while (this.conversationTokens.size > MAX_DEBUG_CONVERSATION_TOKENS) {
      const oldest = this.conversationTokens.keys().next();
      if (oldest.done) break;
      this.conversationTokens.delete(oldest.value);
    }
  }

  /** 进程启动至今的毫秒数。 */
  getUptimeMs(now = Date.now()): number {
    return Math.max(0, Math.trunc(now - this.startedAt));
  }

  /**
   * 记录一条回合调试记录并返回落库结果（最新记录位于数组第 0 位）。
   *
   * 超过 {@link MAX_DEBUG_TURNS} 条时自动淘汰最旧记录。
   */
  recordTurn(input: TurnDebugInput): TurnDebugRecord {
    const raw = isPlainRecord(input) ? (input as Record<string, unknown>) : {};
    const conversationId = sanitizeIdentifier(raw.conversationId) ?? '';
    const startedAtMs = finiteNonNegativeInteger(raw.startedAt) ?? Date.now();
    const now = Date.now();
    const fields = pickTurnFields(raw);

    this.turnSeq += 1;
    const record: TurnDebugRecord = {
      id: this.turnSeq,
      conversationId,
      shortConversationId: shortenId(conversationId),
      triggerSource: pickEnum(raw.triggerSource, TURN_TRIGGERS, 'normal'),
      outcome: pickEnum(raw.outcome, TURN_OUTCOMES, 'ok'),
      startedAt: startedAtMs,
      startedAtIso: new Date(startedAtMs).toISOString(),
      prepareMs: null,
      modelMs: null,
      writebackMs: null,
      totalMs: Math.max(0, Math.trunc(now - startedAtMs)),
      ...fields,
    };

    this.turns.unshift(record);
    while (this.turns.length > MAX_DEBUG_TURNS) {
      this.turns.pop();
    }
    return cloneTurnRecord(record);
  }

  /**
   * 就地更新已落库的回合记录（例如稍后回填 `stChatLengthAfter`）。
   *
   * 只接受白名单字段并同样执行脱敏；记录已被环形缓冲淘汰时返回 `false`。
   */
  updateTurn(id: number, patch: Partial<TurnDebugRecord>): boolean {
    const targetId = finiteNonNegativeInteger(id);
    if (targetId === null) return false;
    if (!isPlainRecord(patch)) return false;
    const record = this.turns.find((item) => item.id === targetId);
    if (!record) return false;
    const fields = pickTurnFields(patch as Record<string, unknown>);
    Object.assign(record, fields);
    return true;
  }

  /**
   * 记录一条结构化桥接事件并返回落库结果（最新事件位于数组第 0 位）。
   *
   * 超过 {@link MAX_DEBUG_EVENTS} 条时自动淘汰最旧事件。
   */
  recordEvent(input: DebugEventInput): BridgeDebugEvent {
    const raw = isPlainRecord(input) ? (input as Record<string, unknown>) : {};
    const conversationId = sanitizeIdentifier(raw.conversationId) ?? '';
    const now = Date.now();
    const details = sanitizeDetails(raw.details);

    this.eventSeq += 1;
    const event: BridgeDebugEvent = {
      id: this.eventSeq,
      ts: new Date(now).toISOString(),
      at: now,
      level: pickEnum(raw.level, EVENT_LEVELS, 'info'),
      category: pickEnum(raw.category, EVENT_CATEGORIES, 'system'),
      event: sanitizeEventName(raw.event) || 'unknown',
      ...(conversationId ? { conversationId } : {}),
      ...(conversationId ? { shortConversationId: shortenId(conversationId) } : {}),
      summary: sanitizeSummaryText(raw.summary),
      ...(details ? { details } : {}),
    };

    this.events.unshift(event);
    while (this.events.length > MAX_DEBUG_EVENTS) {
      this.events.pop();
    }
    return cloneEvent(event);
  }

  /**
   * 更新会话级 Token 摘要。
   *
   * 优先采用 Stop Hook 直接上报的 `conversationTokens`；仅有单回合
   * `tokenUsage` 时按增量累加，并同步刷新 `latestContextTokens` 与
   * `cacheHitRatePercent`。两者都不合法时返回 `undefined` 且不改动内存。
   */
  updateConversationTokens(
    conversationId: string,
    summary: unknown,
    fallbackTurnUsage?: unknown,
  ): ConversationTokenSummary | undefined {
    const cid = sanitizeIdentifier(conversationId);
    if (!cid) return undefined;

    const now = Date.now();
    const direct = sanitizeConversationTokens(summary, now);
    if (direct) {
      this.storeConversationTokens(cid, direct);
      return cloneTokenSummary(direct);
    }

    const usage = sanitizeTokenUsage(fallbackTurnUsage);
    if (!usage) return undefined;

    const previous = this.conversationTokens.get(cid);
    const plannerSteps = (previous?.plannerSteps ?? 0) + usage.plannerSteps;
    const totalInputTokens = (previous?.totalInputTokens ?? 0) + usage.inputTokens;
    const totalCacheReadTokens =
      (previous?.totalCacheReadTokens ?? 0) + usage.cacheReadTokens;
    const totalOutputTokens =
      (previous?.totalOutputTokens ?? 0) + usage.outputTokens;
    const derivedPercent =
      totalInputTokens > 0 ? (totalCacheReadTokens / totalInputTokens) * 100 : 0;
    const model = usage.model ?? previous?.model;

    const merged: ConversationTokenSummary = {
      source: 'official_transcript',
      ...(model ? { model } : {}),
      plannerSteps,
      totalInputTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      latestContextTokens: usage.latestContextTokens,
      cacheHitRatePercent: clampPercent(derivedPercent),
      updatedAt: new Date(now).toISOString(),
    };
    this.storeConversationTokens(cid, merged);
    return cloneTokenSummary(merged);
  }

  /** 读取指定会话的最新 Token 摘要（深拷贝，缺失时返回 `undefined`）。 */
  getConversationTokenSummary(
    conversationId: string,
  ): ConversationTokenSummary | undefined {
    const cid = sanitizeIdentifier(conversationId);
    if (!cid) return undefined;
    const summary = this.conversationTokens.get(cid);
    return summary ? cloneTokenSummary(summary) : undefined;
  }

  /** 已记录过 Token 摘要的会话 ID 列表（自旧到新）。 */
  getConversationIdsWithTokens(): string[] {
    return [...this.conversationTokens.keys()];
  }

  /** 读取回合记录（最新在前）；传会话 ID 时按会话精确过滤。 */
  getTurns(conversationId?: string): TurnDebugRecord[] {
    const cid = sanitizeIdentifier(conversationId);
    const source = cid
      ? this.turns.filter((turn) => turn.conversationId === cid)
      : this.turns;
    return source.map(cloneTurnRecord);
  }

  /** 读取事件（最新在前）；传会话 ID 时按会话精确过滤。 */
  getEvents(conversationId?: string): BridgeDebugEvent[] {
    const cid = sanitizeIdentifier(conversationId);
    const source = cid
      ? this.events.filter((event) => event.conversationId === cid)
      : this.events;
    return source.map(cloneEvent);
  }

  /** 当前保存的回合记录条数。 */
  countTurns(): number {
    return this.turns.length;
  }

  /** 当前保存的事件条数。 */
  countEvents(): number {
    return this.events.length;
  }

  /**
   * 清空内存遥测。
   *
   * 默认只清空 `turns` / `events`，保留会话 Token 摘要与活跃绑定；
   * `includeConversationTokens: true` 时一并清空 Token 摘要。
   */
  clear(options: { includeConversationTokens?: boolean } = {}): void {
    this.turns.length = 0;
    this.events.length = 0;
    if (options.includeConversationTokens === true) {
      this.conversationTokens.clear();
    }
  }
}
