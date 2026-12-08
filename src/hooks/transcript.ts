/**
 * transcript 解析（Phase 0 定案 7：按 step_index 截断重放）。
 *
 * 本文件只被 `stop.mjs` 打包，允许使用 node:path。
 * 严禁按行号全量拼接；严禁把 thinking / tool_calls 混入正文。
 */
import fs from 'node:fs';
import path from 'node:path';

/** transcript 单行记录（只声明本 Hook 关心的字段）。 */
export interface TranscriptRow {
  step_index?: number;
  type?: string;
  content?: unknown;
  thinking?: unknown;
  tool_calls?: unknown;
  truncated_fields?: unknown;
  [key: string]: unknown;
}

/** 带原始行号的记录。 */
interface IndexedRow {
  /** 0-based 行号（仅统计非空行）。 */
  lineIndex: number;
  row: TranscriptRow;
}

/** 提取结果。 */
export interface ExtractedAssistantReply {
  content: string;
  stepIndex: number;
  /** 是否从同目录 transcript_full.jsonl 还原。 */
  restoredFromFull: boolean;
}

const EMPTY_REPLY: ExtractedAssistantReply = {
  content: '',
  stepIndex: -1,
  restoredFromFull: false,
};

function parseJsonLine(line: string): TranscriptRow | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? (parsed as TranscriptRow) : null;
  } catch {
    return null;
  }
}

/** 解析 JSONL 原文：坏行 / 空行直接跳过，绝不因单行损坏导致整链失败。 */
function parseJsonlRows(raw: string): IndexedRow[] {
  const rows: IndexedRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = parseJsonLine(line);
    if (!row) continue;
    rows.push({ lineIndex: rows.length, row });
  }
  return rows;
}

/** 读取 JSONL 文件，坏行直接跳过，绝不因单行损坏导致整链失败。 */
function readJsonlRows(file: string): IndexedRow[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return parseJsonlRows(raw);
}

/** 仅提取纯文本 content；绝不读取 thinking / tool_calls。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const value = part as Record<string, unknown>;
          if (typeof value.text === 'string') return value.text;
          if (typeof value.content === 'string') return value.content;
        }
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object') {
    const value = content as Record<string, unknown>;
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  return '';
}

function truncatedFieldsOf(row: TranscriptRow): string[] {
  return Array.isArray(row.truncated_fields)
    ? row.truncated_fields.map((item) => String(item))
    : [];
}

/**
 * Phase 0 定案 7 的栈截断重放算法。
 *
 * - 同一 step_index 后写覆盖先写；
 * - 遇到 `step_index` 倒退时，先 `active.length = step_index` 截断被撤销的步骤；
 * - 只保留非负整数 step_index 的行。
 */
function replayByStepIndex(rows: IndexedRow[]): Array<TranscriptRow | undefined> {
  const active: Array<TranscriptRow | undefined> = [];
  for (const { row } of rows) {
    const stepIndex = row.step_index;
    if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0) {
      continue;
    }
    if (stepIndex < active.length) {
      active.length = stepIndex;
    }
    active[stepIndex] = row;
  }
  return active;
}

function isPlannerResponse(row: TranscriptRow | undefined): row is TranscriptRow {
  return !!row && row.type === 'PLANNER_RESPONSE';
}

/** 从重放后的有效轨迹中取最新一条 PLANNER_RESPONSE 的 content。 */
function latestPlannerReply(
  rows: IndexedRow[],
): { content: string; stepIndex: number; truncatedFields: string[] } | null {
  const replay = replayByStepIndex(rows);
  for (let index = replay.length - 1; index >= 0; index -= 1) {
    const row = replay[index];
    if (!isPlannerResponse(row)) continue;
    const content = contentToText(row.content);
    if (!content) continue;
    return {
      content,
      stepIndex: typeof row.step_index === 'number' ? row.step_index : index,
      truncatedFields: truncatedFieldsOf(row),
    };
  }
  return null;
}

/**
 * 提取最新一条 PLANNER_RESPONSE 的完整正文。
 *
 * 主路径：`transcriptPath` 已是 `transcript_full.jsonl` → 直接截断重放。
 * 回退路径：传入 `transcript.jsonl` 且目标行 `truncated_fields` 含 `content`
 *          → 定位同目录 `transcript_full.jsonl`，按 `step_index`（回退行号）取完整 content。
 */
export function extractLatestAssistantReply(
  transcriptPath: string | undefined | null,
): ExtractedAssistantReply {
  if (!transcriptPath) return EMPTY_REPLY;

  const compactRows = readJsonlRows(transcriptPath);
  if (compactRows.length === 0) return EMPTY_REPLY;

  const compactLatest = latestPlannerReply(compactRows);
  if (!compactLatest) return EMPTY_REPLY;

  const isCompactFile = path.basename(transcriptPath).toLowerCase() === 'transcript.jsonl';
  const needsFull =
    isCompactFile &&
    compactLatest.truncatedFields.some((field) => field === 'content');

  if (!needsFull) {
    return {
      content: compactLatest.content,
      stepIndex: compactLatest.stepIndex,
      restoredFromFull: false,
    };
  }

  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  if (path.resolve(fullPath) === path.resolve(transcriptPath)) return EMPTY_REPLY;

  const fullRows = readJsonlRows(fullPath);
  if (fullRows.length === 0) {
    return {
      content: compactLatest.content,
      stepIndex: compactLatest.stepIndex,
      restoredFromFull: false,
    };
  }

  // 优先按 step_index 定位（截断重放后同 step 的最新版本）。
  const fullReplay = replayByStepIndex(fullRows);
  const sameStep = fullReplay[compactLatest.stepIndex];
  if (isPlannerResponse(sameStep)) {
    const content = contentToText(sameStep.content);
    if (content) {
      return {
        content,
        stepIndex: compactLatest.stepIndex,
        restoredFromFull: true,
      };
    }
  }

  // 回退：按紧凑版目标行的原始行号定位同一行。
  const compactTarget = compactRows.find(
    ({ row }) =>
      row.type === 'PLANNER_RESPONSE' &&
      typeof row.step_index === 'number' &&
      row.step_index === compactLatest.stepIndex,
  );
  if (compactTarget) {
    const fallback = fullRows[compactTarget.lineIndex];
    if (isPlannerResponse(fallback?.row)) {
      const content = contentToText(fallback.row.content);
      if (content) {
        return {
          content,
          stepIndex: compactLatest.stepIndex,
          restoredFromFull: true,
        };
      }
    }
  }

  return {
    content: compactLatest.content,
    stepIndex: compactLatest.stepIndex,
    restoredFromFull: false,
  };
}

/* ------------------------------------------------------------------ *
 * Antigravity /compact CHECKPOINT 信号（Hook 侧只读透传）
 * ------------------------------------------------------------------ */

/** 一次 transcript 扫描得到的压缩信号。 */
export interface CompactionSignal {
  /**
   * 最新一条 `type === 'CHECKPOINT'` 行的唯一稳定标识：
   * 固定格式 `"${step_index}:${created_at}"`。
   *
   * 缺失任一官方字段（或字段非标量）时退回该行的文件行号，
   * 保证「只要存在 CHECKPOINT 就一定给出非空稳定 id」。
   */
  latestCompactionId: string;
  /** `transcript.jsonl` 中 `type === 'CHECKPOINT'` 的总条数（>= 0）。 */
  compactionCount: number;
}

/** 无任何 CHECKPOINT 时的空信号。 */
const EMPTY_COMPACTION_SIGNAL: CompactionSignal = {
  latestCompactionId: '',
  compactionCount: 0,
};

/** 把标量安全转成稳定标识片段（对象 / 数组 / 布尔一律忽略）。 */
function scalarKey(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * 从 transcript 原文提取 `CHECKPOINT` 信号（单次读盘的纯计算部分）。
 *
 * 语义与 {@link readCompactionSignal} 完全一致，供
 * {@link inspectPreInvocationTranscript} 与 `readCompactionSignal` 共用，
 * 避免同一个 `transcript.jsonl` 被读两遍。
 */
function compactionSignalFromRaw(raw: string): CompactionSignal {
  let count = 0;
  let latestLineIndex = -1;
  let latestStepKey = '';
  let latestCreatedKey = '';

  const lines = raw.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    if (!line || !line.includes('CHECKPOINT')) continue;
    const row = parseJsonLine(line);
    if (!row || row.type !== 'CHECKPOINT') continue;
    count += 1;
    latestLineIndex = lineIndex;
    latestStepKey = scalarKey(row.step_index);
    latestCreatedKey = scalarKey(row.created_at);
  }

  if (count === 0) return { ...EMPTY_COMPACTION_SIGNAL };

  // 稳定标识优先用官方字段；任一缺失时退回行号，确保绝不产出空串。
  const stepKey = latestStepKey || String(latestLineIndex);
  const createdKey = latestCreatedKey || String(latestLineIndex);
  return {
    latestCompactionId: `${stepKey}:${createdKey}`,
    compactionCount: count,
  };
}

/**
 * 只读扫描 transcript，提取 Antigravity `/compact`（手动或自动压缩）写入的
 * 官方 `CHECKPOINT` 标记。
 *
 * 红线（绝不能影响正常 `/prepare`）：
 * - 文件不存在 / 无权限 / 路径为空 → 返回空信号，绝不抛错；
 * - 任意坏行（JSON 截断、非对象、空行、重复键）→ 直接跳过，既不计数也不报错；
 * - `type` 必须**严格等于** `'CHECKPOINT'`（大小写敏感），绝不误伤正文；
 * - 先用廉价 `includes('CHECKPOINT')` 过滤，再逐行 JSON 解析，避免大文件
 *   全量解析拖慢 Hook 快路径。
 *
 * @param transcriptPath 宿主下发的 `transcript_path`。
 * @returns 无标记时 `latestCompactionId` 为空串、`compactionCount` 为 0。
 */
export function readCompactionSignal(
  transcriptPath: string | undefined | null,
): CompactionSignal {
  const file = String(transcriptPath ?? '').trim();
  if (!file) return { ...EMPTY_COMPACTION_SIGNAL };
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { ...EMPTY_COMPACTION_SIGNAL };
  }
  return compactionSignalFromRaw(raw);
}

/* ------------------------------------------------------------------ *
 * PreInvocation 触发步骤（系统唤醒零侵入识别）
 *
 * 背景：Antigravity 因队列 `<SYSTEM_MESSAGE>`（cache-keepalive 心跳 / 定时器 /
 * 后台通知）唤醒会话时，没有新的 `USER_INPUT` 步骤，但 `payload.lastUserInput`
 * 仍残留上一轮旧用户输入。绝不能因此误触发 `/prepare` 与酒馆数据库召回。
 *
 * 判定严格 fail-open：transcript 未刷盘 / 新对话 / 非整数步数一律按
 * 「不是系统唤醒」处理，绝不误杀真实用户消息。
 * ------------------------------------------------------------------ */

/** 一次 PreInvocation 的触发步骤信息。 */
export interface PreInvocationTriggerInfo {
  /** `step_index === initialNumSteps - 1` 的步骤是否已在 transcript 中落盘。 */
  hasStep: boolean;
  /** 落盘步骤的 `type` 字段（未落盘时为空串）。 */
  stepType: string;
  /** 是否确定为非用户发言的系统唤醒（保活心跳 / 定时器 / 后台通知等）。 */
  isSystemWakeup: boolean;
  /** Step 4：由本插件 Sidecar `agentapi send-message` 代发的人类消息正文。 */
  auxUserText?: string;
}

/** PreInvocation 单次读盘的完整检查结果。 */
export interface PreInvocationTranscriptInspection {
  /** 与 {@link readCompactionSignal} 语义完全一致的压缩信号。 */
  compaction: CompactionSignal;
  /** 触发步骤信息。 */
  trigger: PreInvocationTriggerInfo;
}

/**
 * 可安全视为「非用户发言」的步骤类型。
 *
 * 注意绝不包含 `USER_INPUT`（真实用户消息）与 `ERROR_MESSAGE`
 * （AGY 报错后的原生重试边界，必须按原逻辑走桥接）。
 */
const NON_USER_WAKEUP_STEP_TYPES: ReadonlySet<string> = new Set([
  'PLANNER_RESPONSE',
  'CHECKPOINT',
  'SYSTEM_MESSAGE',
  'GENERIC',
]);

const EMPTY_TRIGGER_INFO: PreInvocationTriggerInfo = {
  hasStep: false,
  stepType: '',
  isSystemWakeup: false,
};

/**
 * 单次 `fs.readFileSync` 同时提取压缩信号与触发步骤。
 *
 * 供 `pre-invocation.ts` 在调用 `/prepare` 前判断「本轮是否系统唤醒」，
 * 并直接复用同一份读取结果构造请求体，避免同一个 `transcript.jsonl`
 * 被读两遍磁盘。
 */
export function inspectPreInvocationTranscript(
  transcriptPath: string | undefined | null,
  initialNumSteps: number,
): PreInvocationTranscriptInspection {
  const empty: PreInvocationTranscriptInspection = {
    compaction: { ...EMPTY_COMPACTION_SIGNAL },
    trigger: { ...EMPTY_TRIGGER_INFO },
  };
  const file = String(transcriptPath ?? '').trim();
  if (!file) return empty;

  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return empty;
  }

  const compaction = compactionSignalFromRaw(raw);

  const steps = Number(initialNumSteps);
  if (!Number.isInteger(steps) || steps <= 1) {
    return { compaction, trigger: { ...EMPTY_TRIGGER_INFO } };
  }

  const replay = replayByStepIndex(parseJsonlRows(raw));
  const target = replay[steps - 1];
  if (!target) {
    return { compaction, trigger: { ...EMPTY_TRIGGER_INFO } };
  }

  const stepType = String(target.type ?? '');
  let isSystemWakeup = NON_USER_WAKEUP_STEP_TYPES.has(stepType);
  let auxUserText: string | undefined;
  if (stepType === 'SYSTEM_MESSAGE') {
    const extracted = extractAuxPaneSystemMessage(target);
    if (extracted) {
      isSystemWakeup = false;
      auxUserText = extracted;
    }
  }
  return {
    compaction,
    trigger: {
      hasStep: true,
      stepType,
      isSystemWakeup,
      ...(auxUserText ? { auxUserText } : {}),
    },
  };
}

/** `<SYSTEM_MESSAGE>` 闭合标签：正文提取必须在此截断，绝不允许带入正文。 */
const AUX_SYSTEM_MESSAGE_CLOSING = '</SYSTEM_MESSAGE>';

/**
 * 真实 `agentapi send-message` 落盘的 `<SYSTEM_MESSAGE>` 元数据特征。
 *
 * 实测格式（`--title` 不会写入 transcript）：
 * `[Message] timestamp=... sender=system priority=MESSAGE_PRIORITY_HIGH content=<正文>`
 */
const AUX_AGENTAPI_METADATA = [
  '[Message]',
  'sender=system',
  'priority=MESSAGE_PRIORITY_HIGH',
] as const;

/** 命中即判为系统通知（非人类输入）的片段，统一小写比较。 */
const AUX_NON_HUMAN_MARKERS = [
  '[notice]',
  '[cache-keepalive]',
  'task id "',
  'background command is still running',
  'all your subagents',
  'priority=message_priority_low',
] as const;

/** 正文开头命中这些前缀时同样视为系统通知。 */
const AUX_NON_HUMAN_PREFIXES = [
  '[notice]',
  '[cache-keepalive]',
  'task id "',
  'background command',
] as const;

/**
 * 从系统消息文本中提取 `content=` 之后的纯净正文。
 *
 * - 优先从第一个 `content=` 起截取；
 * - 在 `</SYSTEM_MESSAGE>` 闭合标签前结束，绝不把闭合标签带进正文；
 * - 无 `content=` 时回退到整段文本（兼容既有宿主 / 单测格式），同样剥离闭合标签。
 */
function extractAuxContentBody(text: string): string {
  const marker = /\bcontent=/.exec(text);
  const body = marker ? text.slice(marker.index + marker[0].length) : text;
  const closing = body.indexOf(AUX_SYSTEM_MESSAGE_CLOSING);
  return (closing >= 0 ? body.slice(0, closing) : body).trim();
}

/**
 * 识别由本插件 Aux Pane 代发的人类消息，并返回纯净正文。
 *
 * 支持两类正向识别：
 * 1. 既有 Aux Sidecar 标记（`--title="User Input"` 等），兼容未来宿主或单测；
 * 2. 真实 `agentapi send-message` 格式：`source=SYSTEM` + `[Message] sender=system
 *    priority=MESSAGE_PRIORITY_HIGH content=...`（`--title` 不落盘，只能靠正文特征）。
 *
 * 普通保活心跳、定时器、后台任务通知、低优先级消息仍严格返回 `null`
 * （维持 `isSystemWakeup = true`）。
 */
export function extractAuxPaneSystemMessage(
  row: Record<string, unknown>,
): string | null {
  const text = contentToText(row.content);
  if (!text) return null;
  if (INJECTED_SECTION_MARKERS.some((marker) => text.includes(marker))) {
    return null;
  }

  const lower = text.toLowerCase();
  if (AUX_NON_HUMAN_MARKERS.some((marker) => lower.includes(marker))) {
    return null;
  }

  let rawRow = '';
  try {
    rawRow = JSON.stringify(row);
  } catch {
    rawRow = text;
  }

  // 规则 1：既有 Aux Sidecar 标记（保留并按大小写不敏感扩展）。
  const isFromAuxSidecar =
    rawRow.includes('antigravity-tavern-plugin/tavern') ||
    rawRow.includes('"messageTitle":"User Input"') ||
    text.includes('title="User Input"') ||
    text.includes('title=User Input') ||
    /^\[Message\][^\n]*User Input/i.test(text);

  // 规则 2：真实 `agentapi send-message` 格式；`source` 缺失时同样兼容。
  const source = String(row.source ?? '').trim().toUpperCase();
  const isAgentApiSystemMessage =
    (source === 'SYSTEM' || source === '') &&
    lower.includes('content=') &&
    AUX_AGENTAPI_METADATA.every((token) => lower.includes(token.toLowerCase()));

  if (!isFromAuxSidecar && !isAgentApiSystemMessage) return null;

  const extracted = extractAuxContentBody(text);
  if (!extracted) return null;

  const extractedLower = extracted.toLowerCase();
  if (AUX_NON_HUMAN_PREFIXES.some((prefix) => extractedLower.startsWith(prefix))) {
    return null;
  }
  return extracted;
}

/** 轻量包装：只取触发步骤信息（便于单测直接调用）。 */
export function inspectPreInvocationTrigger(
  transcriptPath: string | undefined | null,
  initialNumSteps: number,
): PreInvocationTriggerInfo {
  return inspectPreInvocationTranscript(transcriptPath, initialNumSteps).trigger;
}

/** 中性注入分段标记（用于识别本轮确实经过桥接注入）。 */
const INJECTED_SECTION_MARKERS = [
  '### Context',
  '### Recent Dialogue',
  '### Updated Context',
  '### Synced Dialogue',
  '### Key Notes',
  '### Configuration Changes',
  '### Retried Input',
  '### Additional Context',
] as const;

/**
 * 本轮是否由系统队列（匹配用户配置的 `bypassPrefixes`）唤醒且未经过桥接注入。
 *
 * 供 `stop.ts` 做收尾双保险：纯旁路/保活系统回合直接跳过 `/complete`，绝不写楼层。
 * Step 2.1 起不再硬编码 `[cache-keepalive]` 或 `<tavern_`，完全由 `bypassPrefixes` 驱动。
 */
export function isLatestTurnSystemKeepalive(
  transcriptPath: string | undefined | null,
  bypassPrefixes?: readonly string[],
): boolean {
  const prefixes = Array.isArray(bypassPrefixes)
    ? bypassPrefixes.map((p) => String(p ?? '').trim().toLowerCase()).filter(Boolean)
    : [];
  if (prefixes.length === 0) return false;

  const file = String(transcriptPath ?? '').trim();
  if (!file) return false;

  const rows = readJsonlRows(file);
  if (rows.length === 0) return false;

  const replay = replayByStepIndex(rows);
  let index = replay.length - 1;

  // 跳过连续的尾部 PLANNER_RESPONSE。
  while (index >= 0 && replay[index]?.type === 'PLANNER_RESPONSE') {
    index -= 1;
  }

  let sawBypass = false;
  for (; index >= 0; index -= 1) {
    const row = replay[index];
    if (!row) continue;
    const type = String(row.type ?? '');
    // 上一轮边界：绝不继续向前误读更早的历史。
    if (type === 'PLANNER_RESPONSE' || type === 'CHECKPOINT') break;
    // 真实用户回合：必须保留 /complete。
    if (type === 'USER_INPUT') return false;
    if (type !== 'SYSTEM_MESSAGE') continue;
    const text = contentToText(row.content);
    // 已注入桥接上下文：属于真实对话回合。
    if (INJECTED_SECTION_MARKERS.some((marker) => text.includes(marker))) {
      return false;
    }
    const lower = text.toLowerCase();
    if (prefixes.some((prefix) => lower.includes(prefix))) {
      sawBypass = true;
    }
  }
  return sawBypass;
}


