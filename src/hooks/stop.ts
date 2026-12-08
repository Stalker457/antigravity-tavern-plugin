/**
 * Stop Hook（极薄零依赖）。
 *
 * 职责：把 Antigravity 的原生最终回复（或取消/错误）一次性上报给 Bridge，
 * 由 Bridge 完成对 SillyTavern 的 `/v1/chat/completions` 回填。
 *
 * Phase 0 定案 4：`terminationReason === 'TERMINAL_CUSTOM_HOOK'` 必须立即忽略。
 *
 * Step 14-Fix 加固点：
 * 1. `pausedByMismatch === true` 只代表 UI 暂时暂停，绝不代表本轮没有回复；
 *    必须继续调用 `/complete`，由服务端按内存中的 `activeTurn` 判定 matched；
 * 2. `transcript.jsonl` 的 `truncated_fields` 命中 `content` 时优先从同目录
 *    `transcript_full.jsonl` 按 `step_index` 还原完整正文；
 * 3. Stop 触发瞬间 transcript 可能尚未 flush 完成，做短周期只读轮询
 *    （总耗时 < 600ms），且只重读发生变化的文件；
 * 4. 多 step / 空 PLANNER_RESPONSE / 工具调用重试场景下，只取「本轮」
 *    最后一个非空 PLANNER_RESPONSE，绝不拿上一轮旧回复；
 * 5. `/complete` 使用短于 hooks.json Stop timeout(30s) 的专用超时，
 *    失败诊断只写 stderr，stdout 始终保持单行 `{}` 协议输出。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  enqueuePendingCompletion,
  getHookSession,
  isAcpEngineModeActive,
  isDirectBypassInput,
  readHookConfig,
  readRuntimeInfo,
  readStdinJson,
  resolveBridgeHost,
  resolvePluginDataDir,
  writeStdoutJson,
  type RuntimeInfo,
} from './common.js';
import { isLatestTurnSystemKeepalive } from './transcript.js';

/** Antigravity 下发的 Stop 载荷（只声明本 Hook 关心的字段）。 */
interface StopPayload {
  conversationId?: string;
  /** 宿主 snake_case 别名，部分版本只下发该字段（与 PreInvocation 同口径）。 */
  conversation_id?: string;
  terminationReason?: string;
  /** 宿主 camelCase 别名。 */
  transcriptPath?: string;
  /** 宿主 snake_case 别名（官方字段名），部分版本只下发该字段。 */
  transcript_path?: string;
  /** 宿主是否仍在自动续跑；仅用于诊断，不改变回灌判定。 */
  continuationActive?: boolean;
  /** 宿主是否已完全空闲。 */
  fullyIdle?: boolean;
  /** 本轮用户输入原文（用于在 transcript 中定位本轮起点）。 */
  lastUserInput?: string;
  error?: unknown;
  [key: string]: unknown;
}

interface CompleteResponse {
  ok?: boolean;
  matched?: boolean;
  error?: string;
  /** Step 12B-InitModes：`!initp` 的面板 pill 回复被 Bridge 完整跳过。 */
  skipped?: boolean;
  reason?: string;
  /** 成功写回时的酒馆楼层索引（诊断用）。 */
  messageIndex?: number;
}

/* ------------------------------------------------------------------ *
 * 诊断日志（严禁写 stdout）
 * ------------------------------------------------------------------ */

/** 单行 stderr 诊断；任何异常都静默忽略，绝不影响 Hook 退出。 */
function logDiag(message: string): void {
  try {
    process.stderr.write(`[agy-tavern-stop] ${message}\n`);
  } catch {
    // stderr 不可写时静默忽略。
  }
}

function shortId(value: string): string {
  const text = String(value ?? '');
  if (!text) return 'none';
  return text.length <= 12 ? text : `${text.slice(0, 8)}…`;
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const value = error as { name?: unknown; message?: unknown };
    const name = String(value.name ?? 'Error');
    const message = String(value.message ?? '');
    return message ? `${name}: ${message}` : name;
  }
  return String(error ?? 'unknown');
}

/* ------------------------------------------------------------------ *
 * bridge-state 读取（含 pausedByMismatch）
 * ------------------------------------------------------------------ */

interface StopGate {
  enabled: boolean;
  pausedByMismatch: boolean;
}

/** 轻量路径拼接（避免为了读状态加载 node:path）。 */
function joinPluginDataPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]+$/, '')}/${file}`;
}

/**
 * 读取当前会话的 Stop 门禁。
 *
 * 与 Server Plugin 的会话开关语义保持一致（只看 `conversations[cid]`），
 * 但额外读取 `pausedByMismatch`：自动暂停只是 UI 侧状态，回合仍可能
 * 处于 `awaiting_completion`，必须让 `/complete` 去服务端做最终判定。
 */
function readStopGate(
  pluginDataDir: string,
  conversationId: string,
): StopGate & { lastTurnToken: string } {
  if (!conversationId) {
    return { enabled: false, pausedByMismatch: false, lastTurnToken: '' };
  }
  const session = getHookSession(pluginDataDir, conversationId);
  if (!session) {
    return { enabled: false, pausedByMismatch: false, lastTurnToken: '' };
  }
  return {
    enabled: session.mode === 'bridge',
    pausedByMismatch: session.pausedByMismatch === true,
    lastTurnToken: String(session.lastTurnToken ?? '').trim(),
  };
}

/* ------------------------------------------------------------------ *
 * transcript 解析
 * ------------------------------------------------------------------ */

export interface TranscriptRow {
  step_index?: number;
  type?: string;
  content?: unknown;
  truncated_fields?: unknown;
  [key: string]: unknown;
}

interface JsonlSnapshot {
  rows: TranscriptRow[];
  exists: boolean;
  mtimeMs: number;
  size: number;
}

/** 单次 Stop 生命周期内的只读缓存：文件未变化时绝不重复读取大文件。 */
class TranscriptReader {
  private readonly cache = new Map<
    string,
    { mtimeMs: number; size: number; rows: TranscriptRow[] }
  >();

  read(file: string): JsonlSnapshot {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) {
        return { rows: [], exists: false, mtimeMs: 0, size: 0 };
      }
      const cached = this.cache.get(file);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        return {
          rows: cached.rows,
          exists: true,
          mtimeMs: cached.mtimeMs,
          size: cached.size,
        };
      }
      const rows = parseJsonl(fs.readFileSync(file, 'utf8'));
      this.cache.set(file, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        rows,
      });
      return {
        rows,
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
    } catch {
      return { rows: [], exists: false, mtimeMs: 0, size: 0 };
    }
  }
}

function parseJsonl(raw: string): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as TranscriptRow);
      }
    } catch {
      // Stop 触发瞬间末行可能只写了一半；跳过坏行，下一次轮询会重读。
    }
  }
  return rows;
}

/**
 * Phase 0 定案 7：按 step_index 截断重放。
 *
 * - 同一 step 后写覆盖先写；
 * - step_index 倒退时截断被撤销的步骤；
 * - 只接受非负整数 step_index。
 */
function replayByStepIndex(
  rows: readonly TranscriptRow[],
): Array<TranscriptRow | undefined> {
  const active: Array<TranscriptRow | undefined> = [];
  for (const row of rows) {
    const stepIndex = row.step_index;
    if (
      typeof stepIndex !== 'number' ||
      !Number.isInteger(stepIndex) ||
      stepIndex < 0
    ) {
      continue;
    }
    if (stepIndex < active.length) active.length = stepIndex;
    active[stepIndex] = row;
  }
  return active;
}

/** 仅提取纯文本 content；绝不混入 thinking / tool_calls。 */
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
  const raw = row.truncated_fields;
  if (Array.isArray(raw)) return raw.map((item) => String(item));
  if (typeof raw === 'string') return [raw];
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => value === true)
      .map(([key]) => key);
  }
  return [];
}

function isPlannerResponse(
  row: TranscriptRow | undefined,
): row is TranscriptRow {
  return !!row && row.type === 'PLANNER_RESPONSE';
}

/** transcript 中可能出现的用户输入行类型（用于识别「本轮」起点）。 */
function isUserInputRow(row: TranscriptRow): boolean {
  const type = String(row.type ?? '').toUpperCase();
  if (!type || type.includes('CANCEL') || type.includes('ERROR')) return false;
  return type.includes('USER') || type === 'PLANNER_REQUEST';
}

function normalizeInputText(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

/**
 * 通过 Stop 载荷中的 `lastUserInput` 定位本轮起点 step。
 *
 * 只在明确是用户输入类型的行上做匹配，避免把工具输出里的引用误判为用户消息。
 * 找不到时返回 -1，退回「最后一个非空 PLANNER_RESPONSE」策略。
 */
function findTurnStartStep(
  actives: Array<Array<TranscriptRow | undefined>>,
  lastUserInput: string,
): number {
  const wanted = normalizeInputText(lastUserInput);
  if (!wanted) return -1;

  let best = -1;
  for (const active of actives) {
    for (let index = 0; index < active.length; index += 1) {
      const row = active[index];
      if (!row || !isUserInputRow(row)) continue;
      const text = normalizeInputText(contentToText(row.content));
      if (!text) continue;
      const matched =
        text === wanted ||
        (wanted.length >= 8 &&
          text.length <= wanted.length + 2048 &&
          text.endsWith(wanted));
      if (matched && index > best) best = index;
    }
  }
  return best;
}

/** 两个 step 之间是否存在用户输入行（跨轮边界保护）。 */
function hasUserBoundaryBetween(
  actives: Array<Array<TranscriptRow | undefined>>,
  fromExclusive: number,
  toInclusive: number,
): boolean {
  for (const active of actives) {
    const end = Math.min(toInclusive, active.length - 1);
    for (let index = fromExclusive + 1; index <= end; index += 1) {
      const row = active[index];
      if (row && isUserInputRow(row)) return true;
    }
  }
  return false;
}

interface PlannerCandidate {
  content: string;
  truncated: boolean;
  fromFull: boolean;
}

/**
 * 取指定 step 上最可信的 PLANNER_RESPONSE 正文。
 *
 * 优先非截断内容（`transcript_full.jsonl`），其次更长的内容；同一 step
 * 在 compact / full 两份文件中的版本可能不同，绝不能简单取先读到的那份。
 */
function plannerAtStep(
  sources: Array<{ active: Array<TranscriptRow | undefined>; fromFull: boolean }>,
  stepIndex: number,
): PlannerCandidate | null {
  let best: PlannerCandidate | null = null;
  for (const source of sources) {
    const row = source.active[stepIndex];
    if (!isPlannerResponse(row)) continue;
    const content = contentToText(row.content);
    const candidate: PlannerCandidate = {
      content,
      truncated: truncatedFieldsOf(row).includes('content'),
      fromFull: source.fromFull,
    };
    if (!best) {
      best = candidate;
      continue;
    }
    const bestScore =
      (best.content.length > 0 ? 4 : 0) +
      (best.truncated ? 0 : 2) +
      (best.fromFull ? 1 : 0);
    const candidateScore =
      (candidate.content.length > 0 ? 4 : 0) +
      (candidate.truncated ? 0 : 2) +
      (candidate.fromFull ? 1 : 0);
    if (
      candidateScore > bestScore ||
      (candidateScore === bestScore &&
        candidate.content.length > best.content.length)
    ) {
      best = candidate;
    }
  }
  return best;
}

interface StopReply {
  content: string;
  stepIndex: number;
  /**
   * 本轮 USER_INPUT 起点 step；未定位到时为 -1（token 统计复用）。
   *
   * 同时作为 `/complete` 的 `turnStartStepIndex` 上报：用户手动撤回若干步后
   * 再从面板续聊 / 重抽时，`/prepare` 阶段读到的磁盘步数可能滞后，服务端
   * 用该值校准栈顶层 `initialNumSteps` 层锚点。
   */
  turnStartStep: number;
  /** 最新 PLANNER_RESPONSE 所在 step（可能高于实际选中的回复 step）。 */
  latestStepIndex: number;
  restoredFromFull: boolean;
  truncated: boolean;
  /** 最新 PLANNER_RESPONSE 为空：说明本轮可能仍在落盘，需要短轮询等待。 */
  latestPlannerEmpty: boolean;
  found: boolean;
  needsWait: boolean;
}

const EMPTY_REPLY: StopReply = {
  content: '',
  stepIndex: -1,
  turnStartStep: -1,
  latestStepIndex: -1,
  restoredFromFull: false,
  truncated: false,
  latestPlannerEmpty: false,
  found: false,
  needsWait: true,
};

/** 单次快照提取（不做任何等待）。 */
function extractReplyOnce(
  reader: TranscriptReader,
  transcriptPath: string,
  lastUserInput: string,
): StopReply {
  if (!transcriptPath) return EMPTY_REPLY;

  const primaryIsFull =
    path.basename(transcriptPath).toLowerCase() === 'transcript_full.jsonl';
  const fullPath = path.join(
    path.dirname(transcriptPath),
    'transcript_full.jsonl',
  );
  const sameFile = path.resolve(fullPath) === path.resolve(transcriptPath);

  const primarySnapshot = reader.read(transcriptPath);
  // 主路径已直指 transcript_full.jsonl 时无需再读 compact 副本（正常实机路径）；
  // 仅当宿主回退到 transcript.jsonl 时才并行读取 full 以便还原截断正文。
  const fullSnapshot =
    sameFile || primaryIsFull ? null : reader.read(fullPath);

  if (
    (!primarySnapshot.exists || primarySnapshot.rows.length === 0) &&
    (!fullSnapshot || !fullSnapshot.exists || fullSnapshot.rows.length === 0)
  ) {
    return EMPTY_REPLY;
  }

  const sources: Array<{
    active: Array<TranscriptRow | undefined>;
    fromFull: boolean;
  }> = [{ active: replayByStepIndex(primarySnapshot.rows), fromFull: primaryIsFull }];
  if (fullSnapshot && fullSnapshot.rows.length > 0) {
    sources.push({
      active: replayByStepIndex(fullSnapshot.rows),
      fromFull: true,
    });
  }

  const actives = sources.map((source) => source.active);
  const inputAnchorExpected = normalizeInputText(lastUserInput).length > 0;
  const turnStartStep = findTurnStartStep(actives, lastUserInput);
  // 载荷带了本轮用户输入、但 transcript 中还没出现该用户行：
  // 说明本轮落盘尚未开始，必须多等一段时间，避免把上一轮回复当成本轮回复。
  const inputAnchorMissing = inputAnchorExpected && turnStartStep < 0;

  // 先确定两份文件中最新 PLANNER_RESPONSE 的最大 step。
  let latestStepIndex = -1;
  for (const source of sources) {
    for (let index = source.active.length - 1; index >= 0; index -= 1) {
      if (isPlannerResponse(source.active[index])) {
        if (index > latestStepIndex) latestStepIndex = index;
        break;
      }
    }
  }

  // 有 lastUserInput 锚点且最新回复仍停留在上一轮 → 本轮尚未落盘。
  if (turnStartStep >= 0 && latestStepIndex <= turnStartStep) {
    return {
      ...EMPTY_REPLY,
      turnStartStep,
      latestStepIndex,
      latestPlannerEmpty: latestStepIndex >= 0,
    };
  }

  if (latestStepIndex < 0) return { ...EMPTY_REPLY, turnStartStep };

  const latest = plannerAtStep(sources, latestStepIndex);
  const latestContent = latest ? latest.content : '';
  if (latestContent.length > 0) {
    return {
      content: latestContent,
      stepIndex: latestStepIndex,
      turnStartStep,
      latestStepIndex,
      restoredFromFull: !!latest && latest.fromFull && !primaryIsFull,
      truncated: !!latest && latest.truncated,
      latestPlannerEmpty: false,
      found: true,
      needsWait: (!!latest && latest.truncated) || inputAnchorMissing,
    };
  }

  // 最新一条 PLANNER_RESPONSE 为空（工具调用 / 流式占位 / 重试中）：
  // 允许回退到本轮更早的非空回复，但必须跨过用户输入边界检查。
  const candidateSteps: number[] = [];
  for (const source of sources) {
    for (let index = source.active.length - 1; index >= 0; index -= 1) {
      if (!isPlannerResponse(source.active[index])) continue;
      if (index < latestStepIndex && !candidateSteps.includes(index)) {
        candidateSteps.push(index);
      }
    }
  }
  candidateSteps.sort((left, right) => right - left);

  for (const stepIndex of candidateSteps) {
    if (turnStartStep >= 0 && stepIndex <= turnStartStep) break;
    if (hasUserBoundaryBetween(actives, stepIndex, latestStepIndex)) continue;
    const candidate = plannerAtStep(sources, stepIndex);
    if (!candidate || candidate.content.length === 0) continue;
    return {
      content: candidate.content,
      stepIndex,
      turnStartStep,
      latestStepIndex,
      restoredFromFull: candidate.fromFull && !primaryIsFull,
      truncated: candidate.truncated,
      latestPlannerEmpty: true,
      found: true,
      // 最新 step 为空时仍要等待：它可能马上被补全为真正的最终回复。
      needsWait: true,
    };
  }

  return {
    ...EMPTY_REPLY,
    turnStartStep,
    latestStepIndex,
    latestPlannerEmpty: true,
  };
}

/** 短轮询时间点（累计 0 / 150 / 300 / 520ms），只重读发生变化的文件。 */
const SETTLE_DELAYS_MS = [0, 150, 300, 520] as const;

/**
 * 完整回复至少稳定观察 300ms 才发送。
 *
 * Stop 触发时 transcript 可能刚写完最后一行但同轮仍有后续 step 落盘；
 * 300ms 足以覆盖常见的 flush 抖动，同时远低于 30s 宿主超时。
 */
const STABLE_OBSERVE_MS = 300;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 带落盘竞态等待的回复提取。
 *
 * - 最新 PLANNER_RESPONSE 为空 / 被截断且 full 尚未跟上 → 继续轮询；
 * - 已拿到完整回复时，再观察一个间隔确认内容稳定，避免把半截流式文本送出；
 * - 总耗时上限约 520ms，远小于 Stop Hook 的 30s 超时。
 */
async function extractReplyWithRetry(
  transcriptPath: string,
  lastUserInput: string,
): Promise<StopReply> {
  if (!transcriptPath) return EMPTY_REPLY;
  const reader = new TranscriptReader();
  let previous: StopReply | null = null;
  let result: StopReply = EMPTY_REPLY;
  let elapsed = 0;

  for (const delayMs of SETTLE_DELAYS_MS) {
    if (delayMs > elapsed) {
      await delay(delayMs - elapsed);
      elapsed = delayMs;
    }
    result = extractReplyOnce(reader, transcriptPath, lastUserInput);
    const stable =
      !!previous &&
      previous.content === result.content &&
      previous.stepIndex === result.stepIndex &&
      previous.latestStepIndex === result.latestStepIndex;
    if (
      result.found &&
      !result.needsWait &&
      stable &&
      delayMs >= STABLE_OBSERVE_MS
    ) {
      return result;
    }
    previous = result;
  }

  return result;
}

/* ------------------------------------------------------------------ *
 * 官方 Token 用量提取（transcript.jsonl）
 *
 * Antigravity 的 PLANNER_RESPONSE 行会落盘 `input_tokens`（非缓存新增输入）、
 * `cache_read_tokens`（缓存命中读取）、`output_tokens`（真实输出）与 `model`。
 * 本模块只在既有 `replayByStepIndex()` 有效轨迹上汇总，绝不重复累加同一
 * step_index；所有字段均防御性处理，任何异常都返回空统计，绝不影响 Stop
 * 的原有退出路径与 stdout 单行 `{}` 协议。
 *
 * 安全红线：只提取数字 / model / 时间戳，绝不读取或上报 `thinking` 正文。
 * ------------------------------------------------------------------ */

export interface TurnTokenUsage {
  source: 'official_transcript';
  model?: string;
  plannerSteps: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  latestContextTokens: number;
  cacheHitRatePercent: number;
}

export interface ConversationTokenSummary {
  source: 'official_transcript';
  model?: string;
  plannerSteps: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalOutputTokens: number;
  latestContextTokens: number;
  cacheHitRatePercent: number;
  updatedAt: string;
}

/** 一次 Stop 可上报的官方 token 统计（两份都可能是 undefined）。 */
export interface TranscriptTokenStats {
  tokenUsage?: TurnTokenUsage;
  conversationTokens?: ConversationTokenSummary;
}

/** 纯函数输入：有效轨迹原始行 + 本轮定位信息。 */
export interface TranscriptTokenInput {
  /** 主 transcript（通常是 `transcript.jsonl`，也可能直接是 full）。 */
  transcriptRows?: readonly TranscriptRow[];
  /** `transcriptRows` 的别名，便于调用方直接传 `{ rows }`。 */
  rows?: readonly TranscriptRow[];
  /** 同目录 `transcript_full.jsonl`；缺失时仅用主 transcript。 */
  fullRows?: readonly TranscriptRow[];
  /** 本轮 `USER_INPUT` 起点 step；未定位到时为 -1。 */
  turnStartStep?: number;
  /** 本轮最终回复所在 step；未找到时为 -1。 */
  replyStepIndex?: number;
  /** 未提供 `turnStartStep` 时用于定位本轮起点的用户输入原文。 */
  lastUserInput?: string;
}

/** 单个有效 PLANNER_RESPONSE step 的 token 样本。 */
interface TokenSample {
  stepIndex: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model?: string;
  createdAt?: string;
}

const TOKEN_FIELDS = [
  'input_tokens',
  'cache_read_tokens',
  'output_tokens',
] as const;

const TOKEN_META_FIELDS = ['model', 'created_at'] as const;

/** 严格 token 判定：有限非负数字，字符串数字一律视为无效。 */
function isValidTokenNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function tokenNumber(value: unknown): number {
  return isValidTokenNumber(value) ? value : 0;
}

function normalizeStepIndex(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : -1;
}

/** 截断 model 至 <= 80 字符；空白字符串视为缺失。 */
function normalizeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const model = value.trim();
  if (!model) return undefined;
  return model.length <= 80 ? model : model.slice(0, 80);
}

function normalizeCreatedAt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const createdAt = value.trim();
  return createdAt ? createdAt : undefined;
}

/**
 * 同一 step 在两份 transcript 中的行合并。
 *
 * 只在 type 一致时补齐 base 缺失的 token / model / created_at 字段，
 * 绝不覆盖已有值，也绝不合并 content / thinking（避免把不同版本正文混入）。
 */
function mergeTranscriptRow(
  base: TranscriptRow,
  extra: TranscriptRow,
): TranscriptRow {
  const merged: TranscriptRow = { ...base };
  for (const field of TOKEN_FIELDS) {
    if (!isValidTokenNumber(base[field]) && isValidTokenNumber(extra[field])) {
      merged[field] = extra[field];
    }
  }
  for (const field of TOKEN_META_FIELDS) {
    const current = merged[field];
    const currentEmpty = typeof current !== 'string' || current.trim() === '';
    const candidate = extra[field];
    if (
      currentEmpty &&
      typeof candidate === 'string' &&
      candidate.trim() !== ''
    ) {
      merged[field] = candidate;
    }
  }
  return merged;
}

/** 一行是否带有至少一个有效 token 字段（必须是 PLANNER_RESPONSE）。 */
function hasTokenFields(row: TranscriptRow): boolean {
  return (
    row.type === 'PLANNER_RESPONSE' &&
    (isValidTokenNumber(row.input_tokens) ||
      isValidTokenNumber(row.cache_read_tokens) ||
      isValidTokenNumber(row.output_tokens))
  );
}

/**
 * 重放主 / full 两份 transcript 并按 step_index 对齐成单一有效轨迹。
 *
 * 每个 step 至多产出一行，因此统计时天然不会对同一 step_index 重复累加；
 * step_index 倒退时的截断语义完全由 `replayByStepIndex()` 决定。
 */
function mergeTranscriptRows(
  sources: ReadonlyArray<readonly TranscriptRow[] | undefined>,
): Array<TranscriptRow | undefined> {
  const replays = sources.map((rows) =>
    Array.isArray(rows) ? replayByStepIndex(rows) : [],
  );
  let length = 0;
  for (const active of replays) {
    if (active.length > length) length = active.length;
  }

  const merged: Array<TranscriptRow | undefined> = new Array(length);
  for (let step = 0; step < length; step += 1) {
    let base: TranscriptRow | undefined;
    for (const active of replays) {
      const row = active[step];
      if (row) {
        base = row;
        break;
      }
    }
    if (!base) continue;

    let result = base;
    for (const active of replays) {
      const row = active[step];
      if (!row || row === base) continue;
      // 只在 type 完全一致时合并：类型冲突（异常 transcript）时以主文件为准，
      // 绝不把 USER_INPUT 行替换成 PLANNER_RESPONSE，避免丢失轮次边界。
      if (String(row.type ?? '') !== String(base.type ?? '')) continue;
      // 主文件该步缺 token 而副本有：整体以带 token 的行作为基底，
      // 再补齐模型 / 时间戳（同一 step 仍只产出一条样本）。
      if (!hasTokenFields(result) && hasTokenFields(row)) result = row;
      result = mergeTranscriptRow(result, row);
    }
    merged[step] = result;
  }
  return merged;
}

/** 把一行有效轨迹转为 token 样本；无任何有效 token 字段时返回 null。 */
function toTokenSample(
  row: TranscriptRow,
  stepIndex: number,
): TokenSample | null {
  if (row.type !== 'PLANNER_RESPONSE') return null;
  const hasToken =
    isValidTokenNumber(row.input_tokens) ||
    isValidTokenNumber(row.cache_read_tokens) ||
    isValidTokenNumber(row.output_tokens);
  if (!hasToken) return null;

  return {
    stepIndex,
    inputTokens: tokenNumber(row.input_tokens),
    cacheReadTokens: tokenNumber(row.cache_read_tokens),
    outputTokens: tokenNumber(row.output_tokens),
    model: normalizeModel(row.model),
    createdAt: normalizeCreatedAt(row.created_at),
  };
}

/** 汇总 token 样本的三项合计、末步上下文与缓存命中率（保留 1 位小数）。 */
function summarizeSamples(samples: readonly TokenSample[]): {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  latestContextTokens: number;
  cacheHitRatePercent: number;
} {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  for (const sample of samples) {
    inputTokens += sample.inputTokens;
    cacheReadTokens += sample.cacheReadTokens;
    outputTokens += sample.outputTokens;
  }
  const last = samples[samples.length - 1];
  const latestContextTokens = last
    ? last.inputTokens + last.cacheReadTokens
    : 0;
  const totalInput = inputTokens + cacheReadTokens;
  const cacheHitRatePercent =
    totalInput > 0
      ? Math.round((cacheReadTokens / totalInput) * 1000) / 10
      : 0;
  return {
    inputTokens,
    cacheReadTokens,
    outputTokens,
    latestContextTokens,
    cacheHitRatePercent,
  };
}

/** 命中样本中最后一条非空 model（末步缺失时回退到更早的有效步）。 */
function lastModelOf(samples: readonly TokenSample[]): string | undefined {
  for (let index = samples.length - 1; index >= 0; index -= 1) {
    const model = samples[index]?.model;
    if (model) return model;
  }
  return undefined;
}

/**
 * 判定本轮范围。
 *
 * - `turnStartStep >= 0`：取起点之后、且未跨过新用户边界的全部有效步
 *   （覆盖到本轮最后一个有效 PLANNER_RESPONSE，包含溢出分片的中间步）；
 * - `turnStartStep < 0 && replyStepIndex >= 0`：从回复 step 向前扫描，
 *   直到上一条用户输入为止；
 * - 两者都缺失：只取有效轨迹最后一条含 token 的 PLANNER_RESPONSE。
 */
function collectTurnSamples(
  samples: readonly TokenSample[],
  trajectory: readonly (TranscriptRow | undefined)[],
  turnStartStep: number,
  replyStepIndex: number,
): TokenSample[] {
  if (samples.length === 0) return [];
  const byStep = new Map<number, TokenSample>();
  for (const sample of samples) byStep.set(sample.stepIndex, sample);

  if (turnStartStep >= 0) {
    const result: TokenSample[] = [];
    for (let step = turnStartStep + 1; step < trajectory.length; step += 1) {
      const row = trajectory[step];
      // 遇到下一条用户输入即代表本轮结束，绝不跨轮累加。
      if (row && isUserInputRow(row)) break;
      const sample = byStep.get(step);
      if (sample) result.push(sample);
    }
    return result;
  }

  if (replyStepIndex >= 0) {
    let lowerBound = 0;
    for (let step = replyStepIndex - 1; step >= 0; step -= 1) {
      const row = trajectory[step];
      if (row && isUserInputRow(row)) {
        lowerBound = step + 1;
        break;
      }
    }
    const result: TokenSample[] = [];
    for (let step = lowerBound; step <= replyStepIndex; step += 1) {
      const sample = byStep.get(step);
      if (sample) result.push(sample);
    }
    return result;
  }

  const last = samples[samples.length - 1];
  return last ? [last] : [];
}

/**
 * 纯函数：从 transcript 有效轨迹提取本轮与整会话的官方 token 用量。
 *
 * 所有输入都是可选的；无 token 字段、旧版 transcript、异常输入均安全返回
 * `{}`，调用方无需要额外判空（只检查返回对象上的两个可选字段）。
 */
export function extractTranscriptTokenStats(
  input: TranscriptTokenInput = {},
): TranscriptTokenStats {
  try {
    const primaryRows = input.transcriptRows ?? input.rows;
    const trajectory = mergeTranscriptRows([primaryRows, input.fullRows]);

    const samples: TokenSample[] = [];
    for (let step = 0; step < trajectory.length; step += 1) {
      const row = trajectory[step];
      if (!row) continue;
      const sample = toTokenSample(row, step);
      if (sample) samples.push(sample);
    }
    if (samples.length === 0) return {};

    // 未显式给出 turnStartStep 时，允许按 lastUserInput 在有效轨迹中定位。
    let turnStartStep = normalizeStepIndex(input.turnStartStep);
    if (turnStartStep < 0 && input.lastUserInput) {
      turnStartStep = findTurnStartStep([trajectory], input.lastUserInput);
    }
    const replyStepIndex = normalizeStepIndex(input.replyStepIndex);

    const conversationTokens: ConversationTokenSummary = {
      source: 'official_transcript',
      plannerSteps: samples.length,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      latestContextTokens: 0,
      cacheHitRatePercent: 0,
      updatedAt: new Date().toISOString(),
    };
    const conversationSummary = summarizeSamples(samples);
    conversationTokens.totalInputTokens = conversationSummary.inputTokens;
    conversationTokens.totalCacheReadTokens = conversationSummary.cacheReadTokens;
    conversationTokens.totalOutputTokens = conversationSummary.outputTokens;
    conversationTokens.latestContextTokens =
      conversationSummary.latestContextTokens;
    conversationTokens.cacheHitRatePercent =
      conversationSummary.cacheHitRatePercent;
    const conversationModel = lastModelOf(samples);
    if (conversationModel) conversationTokens.model = conversationModel;
    const conversationLast = samples[samples.length - 1];
    conversationTokens.updatedAt =
      conversationLast?.createdAt ?? new Date().toISOString();

    const turnSamples = collectTurnSamples(
      samples,
      trajectory,
      turnStartStep,
      replyStepIndex,
    );
    let tokenUsage: TurnTokenUsage | undefined;
    if (turnSamples.length > 0) {
      const turnSummary = summarizeSamples(turnSamples);
      const turnModel = lastModelOf(turnSamples);
      tokenUsage = {
        source: 'official_transcript',
        plannerSteps: turnSamples.length,
        inputTokens: turnSummary.inputTokens,
        cacheReadTokens: turnSummary.cacheReadTokens,
        outputTokens: turnSummary.outputTokens,
        latestContextTokens: turnSummary.latestContextTokens,
        cacheHitRatePercent: turnSummary.cacheHitRatePercent,
      };
      if (turnModel) tokenUsage.model = turnModel;
    }

    return { tokenUsage, conversationTokens };
  } catch {
    // 统计失败绝不影响 Stop 的回灌与退出路径。
    return {};
  }
}

/**
 * 按 transcript 路径读取快照并提取 token 统计（防御性包装）。
 *
 * 与回复提取共用同一个 `TranscriptReader`（文件未变化时只做 stat），
 * 并允许传入轮询末尾已读到的快照，避免同一次 Stop 重复解析大文件。
 */
function extractTokenStatsFromTranscript(
  reader: TranscriptReader,
  transcriptPath: string,
  turnStartStep: number,
  replyStepIndex: number,
  lastUserInput = '',
  primaryAlreadyRead?: JsonlSnapshot,
): TranscriptTokenStats {
  try {
    if (!transcriptPath) return {};

    const primaryIsFull =
      path.basename(transcriptPath).toLowerCase() === 'transcript_full.jsonl';
    const fullPath = path.join(
      path.dirname(transcriptPath),
      'transcript_full.jsonl',
    );
    const sameFile = path.resolve(fullPath) === path.resolve(transcriptPath);

    const primarySnapshot = primaryAlreadyRead ?? reader.read(transcriptPath);
    const fullSnapshot =
      sameFile || primaryIsFull ? null : reader.read(fullPath);

    return extractTranscriptTokenStats({
      transcriptRows: primarySnapshot.exists ? primarySnapshot.rows : undefined,
      fullRows:
        fullSnapshot && fullSnapshot.exists ? fullSnapshot.rows : undefined,
      turnStartStep,
      replyStepIndex,
      lastUserInput,
    });
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ *
 * 本轮提示词溢出分片「实际读取」统计（Item 5 精准兜底）
 *
 * 背景：`PreToolUse` 的白名单放行只发生在 Hook 本地，宿主不会回报工具结果；
 * 服务端 `/tool-check` 与 `activeTurn` 的时序 / 路径归一任何一环出问题，
 * 调试面板的 `overflowChunksRead` 就会永久停在 0。因此 `Stop` 必须在解析
 * 本轮 transcript 时独立统计，并随 `/complete` 一并回传。
 *
 * 红线：
 * - 只统计**本轮**（`USER_INPUT` 起点之后，遇到下一条用户输入立即停止），
 *   绝不把上一轮的分片读取串算进来；
 * - 同一分片重复读取必须去重（按归一化路径 / 文件名）；
 * - Windows 路径大小写与正反斜杠差异必须归一为同一个分片；
 * - 只读取工具调用的目标路径字符串，绝不读取分片正文、绝不发网络请求。
 * ------------------------------------------------------------------ */

/** 允许计入的只读工具名（与 `pre-tool-use.ts` 白名单严格一致）。 */
const OVERFLOW_READ_TOOL_NAMES = new Set(['read_file', 'default_api:read_file']);

/** 中性分片文件名：`ctx-<token>-<n>.md`（大小写不敏感）。 */
const OVERFLOW_CHUNK_NAME_RE = /^ctx-[a-zA-Z0-9_-]+-\d+\.md$/i;

/** 工具调用参数里的目标路径候选键（与 PreToolUse 提取顺序完全一致）。 */
const OVERFLOW_PATH_KEYS = ['Path', 'path', 'AbsolutePath'] as const;

/** 宽松读取对象字段（数组 / null / 原始值一律视为不存在）。 */
function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** 从任意值里提取第一个非空字符串（`string` 或 `string[]`）。 */
function firstText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return '';
}

/**
 * 从工具调用参数中提取目标路径。
 *
 * 兼容 `Path` / `path` / `AbsolutePath` 与历史 `file_path` 等写法。
 */
function toolTargetPathOf(args: unknown): string {
  const record = asPlainRecord(args);
  if (!record) return '';
  for (const key of OVERFLOW_PATH_KEYS) {
    const value = firstText(record[key]);
    if (value) return value;
  }
  for (const key of ['file_path', 'filePath', 'TargetFile', 'target_file']) {
    const value = firstText(record[key]);
    if (value) return value;
  }
  return '';
}

/**
 * 判定某个目标路径是否属于本会话的提示词溢出分片，返回归一化分片键。
 *
 * 归一化严格按「会话目录名 + 分片文件名（小写）」两段拼接，因此：
 * - 正斜杠 / 反斜杠 / 盘符大小写差异都归一到同一个键；
 * - 只接受恰好落在 `prompt-overflow/<sessionDir>/` 下一层的分片文件；
 * - 非分片命名（`secret.txt`、子目录、目录穿越）一律返回空串。
 */
export function normalizeOverflowChunkKey(
  rawPath: unknown,
  sessionDir?: string,
): string {
  if (typeof rawPath !== 'string') return '';
  const candidate = rawPath.trim();
  if (!candidate || candidate.includes('\0')) return '';
  const normalized = candidate.replace(/\\/g, '/');
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2) return '';
  if (segments.some((segment) => segment === '..')) return '';
  const fileName = segments[segments.length - 1] ?? '';
  if (!OVERFLOW_CHUNK_NAME_RE.test(fileName)) return '';
  const parentDir = segments[segments.length - 2] ?? '';
  if (!parentDir || parentDir === '.') return '';
  const expectedDir = String(sessionDir ?? '').trim();
  if (expectedDir && parentDir !== expectedDir) return '';
  return `${expectedDir || parentDir}/${fileName.toLowerCase()}`;
}

/**
 * 从一行 transcript 中提取「被读取的溢出分片」候选路径列表。
 *
 * 兼容以下真实落盘形态（任一命中即计入）：
 * - `type: 'TOOL_CALL'` + `tool_calls: [{ name, args }]` / `toolCalls`；
 * - `type: 'PLANNER_RESPONSE'` + 同名 `tool_calls` 数组（部分版本合并落盘）；
 * - 单条 `{ name, args }` / `{ name, arguments }` 形状的工具调用行。
 */
export function overflowReadPathsOfRow(row: TranscriptRow): string[] {
  if (!row) return [];
  const paths: string[] = [];
  const pushEntry = (value: unknown): void => {
    const call = asPlainRecord(value);
    if (!call) return;
    const name = firstText(call.name ?? call.tool_name ?? call.toolName);
    if (!OVERFLOW_READ_TOOL_NAMES.has(name)) return;
    const args =
      call.args ??
      call.arguments ??
      call.input ??
      call.parameters ??
      call.parameters_json;
    const target = toolTargetPathOf(args);
    if (target) paths.push(target);
  };

  for (const field of ['tool_calls', 'toolCalls'] as const) {
    const raw = row[field];
    if (Array.isArray(raw)) {
      for (const entry of raw) pushEntry(entry);
    } else if (raw && typeof raw === 'object') {
      pushEntry(raw);
    }
  }

  // 单条工具调用行：顶层直接带 `name` + `args` / `arguments`。
  if (String(row.type ?? '').toUpperCase().includes('TOOL')) {
    pushEntry(row);
    const nested = asPlainRecord(row.tool_call ?? row.toolCall);
    if (nested) pushEntry(nested);
  }

  return paths;
}

/** `extractTurnOverflowChunksRead` 的纯函数输入。 */
export interface TurnOverflowReadInput {
  /** 主 transcript 原始行（通常是 `transcript.jsonl`，也可能是 full）。 */
  transcriptRows?: readonly TranscriptRow[];
  /** `transcriptRows` 的别名，便于直接传 `{ rows }`。 */
  rows?: readonly TranscriptRow[];
  /** 同目录 `transcript_full.jsonl`；缺失时仅用主 transcript。 */
  fullRows?: readonly TranscriptRow[];
  /** 本轮 `USER_INPUT` 起点 step；未定位到时为 -1。 */
  turnStartStep?: number;
  /** 未提供 `turnStartStep` 时用于定位本轮起点的用户输入原文。 */
  lastUserInput?: string;
  /** 本会话的净化目录名；缺省时按路径中实际的父目录名归一去重。 */
  sessionDir?: string;
}

/**
 * 纯函数：统计本轮实际调用 `read_file` 读取的提示词溢出分片数。
 *
 * - 只在**本轮范围**内统计（`USER_INPUT` 起点之后、下一条用户输入之前）；
 * - 同一分片重复读取严格去重（Windows 大小写 / 斜杠差异归一）；
 * - 任何异常输入都安全返回 0，绝不抛错、绝不影响 Stop 的主链路。
 */
export function extractTurnOverflowChunksRead(
  input: TurnOverflowReadInput = {},
): number {
  try {
    const primaryRows = input.transcriptRows ?? input.rows;
    // 主 / full 两份文件必须**分别**扫描：`transcript.jsonl` 的
    // `tool_calls` 可能被截断为空，而 `transcript_full.jsonl` 保留完整参数；
    // 合并轨迹只会保留其中一条，会漏计。去重由规范化键统一保证。
    const sources: Array<readonly TranscriptRow[]> = [];
    if (Array.isArray(primaryRows)) sources.push(primaryRows);
    if (Array.isArray(input.fullRows)) sources.push(input.fullRows);
    if (sources.length === 0) return 0;
    const replays = sources.map((rows) => replayByStepIndex(rows));

    let turnStartStep = normalizeStepIndex(input.turnStartStep);
    if (turnStartStep < 0 && input.lastUserInput) {
      turnStartStep = findTurnStartStep(replays, input.lastUserInput);
    }

    const keys = new Set<string>();
    const looseKeys = new Set<string>();
    const remember = (rawPath: string): void => {
      const key = normalizeOverflowChunkKey(rawPath, input.sessionDir);
      if (!key) return;
      (turnStartStep >= 0 ? keys : looseKeys).add(key);
    };

    if (turnStartStep < 0) {
      // 无法定位本轮起点时不做任何跨轮推断：只有全份 transcript 恰好出现
      // 唯一一个分片才可信，否则宁可少报（可靠来源仍是 `/prepare` 侧）。
      for (const active of replays) {
        for (const row of active) {
          if (!row) continue;
          for (const rawPath of overflowReadPathsOfRow(row)) remember(rawPath);
        }
      }
      return looseKeys.size === 1 ? 1 : 0;
    }

    for (const active of replays) {
      for (let step = turnStartStep + 1; step < active.length; step += 1) {
        const row = active[step];
        if (!row) continue;
        // 本轮起点之后遇到下一条用户输入即代表本轮结束，绝不跨轮累加。
        if (isUserInputRow(row)) break;
        for (const rawPath of overflowReadPathsOfRow(row)) remember(rawPath);
      }
    }
    return keys.size;
  } catch {
    return 0;
  }
}

/** 会话目录净化（与 `prompt-overflow.ts` / `pre-tool-use.ts` 逐字一致）。 */
function sanitizeOverflowSessionDir(conversationId: string): string {
  const cleaned = String(conversationId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'default';
}

/**
 * 按 transcript 路径统计本轮溢出分片读取数（防御性包装）。
 *
 * 与 token 统计共用同一份快照读取逻辑：文件未变化时只做一次 stat，
 * 任何异常都静默返回 0，绝不阻塞 Stop 的 `/complete` 上报。
 */
function extractOverflowChunksReadFromTranscript(
  reader: TranscriptReader,
  transcriptPath: string,
  turnStartStep: number,
  lastUserInput: string,
  sessionDir: string,
): number {
  try {
    if (!transcriptPath) return 0;
    const primaryIsFull =
      path.basename(transcriptPath).toLowerCase() === 'transcript_full.jsonl';
    const fullPath = path.join(
      path.dirname(transcriptPath),
      'transcript_full.jsonl',
    );
    const sameFile = path.resolve(fullPath) === path.resolve(transcriptPath);

    const primarySnapshot = reader.read(transcriptPath);
    const fullSnapshot =
      sameFile || primaryIsFull ? null : reader.read(fullPath);
    if (
      (!primarySnapshot.exists || primarySnapshot.rows.length === 0) &&
      (!fullSnapshot || !fullSnapshot.exists || fullSnapshot.rows.length === 0)
    ) {
      return 0;
    }

    return extractTurnOverflowChunksRead({
      transcriptRows: primarySnapshot.exists ? primarySnapshot.rows : undefined,
      fullRows:
        fullSnapshot && fullSnapshot.exists ? fullSnapshot.rows : undefined,
      turnStartStep,
      lastUserInput,
      sessionDir,
    });
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------ *
 * /complete 请求
 * ------------------------------------------------------------------ */

/**
 * Step 2.3：退避重试超时预算。
 * 单次 5s，最多 4 次（首次 + 1s / 2s / 4s 退避），最坏 4*5s + 7s = 27s < 30s 宿主超时。
 */
const COMPLETE_TIMEOUT_MS = 5_000;

/** 退避重试间隔序列（1s → 2s → 4s；单测可通过 AGY_TAVERN_STOP_BACKOFF_MS 覆写）。 */
function resolveCompleteBackoffMs(): number[] {
  const override = String(process.env.AGY_TAVERN_STOP_BACKOFF_MS ?? '').trim();
  if (override) {
    const parsed = override
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    if (parsed.length > 0) return parsed;
  }
  return [1_000, 2_000, 4_000];
}

interface CompletePostResult {
  response: CompleteResponse | null;
  error: string;
  elapsedMs: number;
}

async function postComplete(
  runtime: RuntimeInfo,
  body: Record<string, unknown>,
): Promise<CompletePostResult> {
  const startedAt = Date.now();
  // 默认严格回环；只有显式 stHost（bridge-config / 环境变量）才改写目标主机。
  const url = `http://${resolveBridgeHost(runtime)}:${runtime.stPort}/api/plugins/agy-tavern-bridge/complete`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bridge-secret': runtime.bridgeSecret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(COMPLETE_TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) {
      return {
        response: null,
        error: `http_${response.status}${raw ? ` body=${raw.slice(0, 160)}` : ''}`,
        elapsedMs: Date.now() - startedAt,
      };
    }
    try {
      return {
        response: JSON.parse(raw) as CompleteResponse,
        error: '',
        elapsedMs: Date.now() - startedAt,
      };
    } catch {
      return {
        response: null,
        error: 'invalid_json_response',
        elapsedMs: Date.now() - startedAt,
      };
    }
  } catch (error) {
    return {
      response: null,
      error: describeError(error),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  // ACP 隔离守卫（必须在读取 stdin 之前）：
  // 1. `AGY_TAVERN_ACP_CHILD === '1'`（键名与 `src/shared/constants.ts` 的
  //    `ACP_CHILD_ENV_KEY` 逐字一致，刻意用字面量以维持 Hook 依赖纯度）；
  // 2. ACP 引擎模式（`bridge-config.json` 的 `"engineMode": "acp"` 或环境变量
  //    `AGY_TAVERN_ENGINE_MODE=acp`）：桌面端日常对话必须与本 Hook 100% 隔离。
  // 命中即退出码 0 + stdout 严格 0 字节，绝不向 `agy acp` 子进程的输出流写入
  // 单行 `{}` 协议，避免自激冲突。
  if (
    process.env.AGY_TAVERN_ACP_CHILD === '1' ||
    isAcpEngineModeActive()
  ) {
    return;
  }

  const payload = readStdinJson<StopPayload>();
  const terminationReason = String(payload.terminationReason ?? '');

  // 定案 4：自定义 Hook 阻断产生的 Stop 必须静默忽略。
  if (terminationReason === 'TERMINAL_CUSTOM_HOOK') {
    writeStdoutJson({});
    return;
  }

  const pluginDataDir = resolvePluginDataDir();

  // 显式旁路：默认 `!agy` 与用户配置的 `bypassPrefixes` 直通 AGY。
  const lastUserInput = String(payload.lastUserInput ?? '');
  if (isDirectBypassInput(lastUserInput)) {
    writeStdoutJson({});
    return;
  }
  const hookConfig = readHookConfig(pluginDataDir);
  if (
    hookConfig.bypassPrefixes.length > 0 &&
    isDirectBypassInput(lastUserInput, hookConfig.bypassPrefixes)
  ) {
    writeStdoutJson({});
    return;
  }

  // P1-3：宿主存在两套字段名（camelCase / snake_case），必须同时兜底；
  // 空串与纯空白一律按缺失处理（与原 trim 语义完全一致）。
  const conversationId = String(
    payload.conversationId ?? payload.conversation_id ?? '',
  ).trim();
  const gate = readStopGate(pluginDataDir, conversationId);

  // 非桥接会话（明确关闭且非自动暂停）保持零网络、零 runtime 读取的快速退出。
  // 自动暂停只影响 UI 展示，服务端内存中的 activeTurn 仍可能等待回填，
  // 绝不能因为 `enabled === false` 就静默丢弃本轮回复。
  if (!gate.enabled && !gate.pausedByMismatch) {
    writeStdoutJson({});
    return;
  }

  const isAbort =
    terminationReason === 'USER_CANCELED' || terminationReason === 'ERROR';
  // P1-3：同上；缺失 snake_case 兜底时整条 transcript 解析链路会静默失效。
  const transcriptPath = String(
    payload.transcriptPath ?? payload.transcript_path ?? '',
  ).trim();

  // 收尾双保险：系统队列 `[cache-keepalive]` 唤醒、且本轮未注入任何酒馆
  // 提示词时，`/complete` 必须零网络跳过。检查放在 paused 诊断日志之前，
  // 保证保活回合不产生任何多余日志。
  if (
    !isAbort &&
    transcriptPath &&
    isLatestTurnSystemKeepalive(transcriptPath, hookConfig.bypassPrefixes)
  ) {
    writeStdoutJson({});
    return;
  }

  if (gate.pausedByMismatch && !gate.enabled) {
    logDiag(
      `gate pausedByMismatch conversation=${shortId(conversationId)} -> attempting /complete (server decides matched)`,
    );
  }

  const runtime = readRuntimeInfo(pluginDataDir);
  if (!runtime) {
    logDiag(
      `runtime missing conversation=${shortId(conversationId)}; reply cannot be delivered`,
    );
    writeStdoutJson({});
    return;
  }

  let extracted: StopReply = EMPTY_REPLY;
  if (!isAbort) {
    extracted = await extractReplyWithRetry(transcriptPath, lastUserInput);
    if (!extracted.found) {
      logDiag(
        `transcript reply not found conversation=${shortId(conversationId)} step=${extracted.stepIndex} latestStep=${extracted.latestStepIndex} path=${path.basename(transcriptPath) || 'none'}`,
      );
    } else if (extracted.truncated) {
      logDiag(
        `transcript content truncated conversation=${shortId(conversationId)} step=${extracted.stepIndex} len=${extracted.content.length}; full transcript not ready`,
      );
    } else if (extracted.restoredFromFull) {
      logDiag(
        `transcript restored from full conversation=${shortId(conversationId)} step=${extracted.stepIndex} len=${extracted.content.length}`,
      );
    }
  }

  // 官方精确 token 用量：取消 / 错误路径只要 transcript 已落盘也尝试提取。
  // 只做一次 stat + 读取，任何异常都在内部静默忽略。
  const tokenStats: TranscriptTokenStats = transcriptPath
    ? extractTokenStatsFromTranscript(
        new TranscriptReader(),
        transcriptPath,
        extracted.turnStartStep,
        extracted.found ? extracted.stepIndex : extracted.latestStepIndex,
        lastUserInput,
      )
    : {};

  // Item 5 兜底：本轮模型实际 read_file 读取的溢出分片数。
  // 与 token 统计共用同一个只读 reader（文件未变化时只做 stat），
  // 任何异常都静默返回 0，绝不阻塞 /complete 上报。
  const overflowChunksRead =
    transcriptPath && conversationId
      ? extractOverflowChunksReadFromTranscript(
          new TranscriptReader(),
          transcriptPath,
          extracted.turnStartStep,
          lastUserInput,
          sanitizeOverflowSessionDir(conversationId),
        )
      : 0;

  const requestBody: Record<string, unknown> = {
    conversationId,
    terminationReason,
    assistantReply: extracted.content,
    stepIndex: extracted.stepIndex,
    secret: runtime.bridgeSecret,
  };
  // 本轮真实起始步数：从最新回复的 `step_index` 往前找到的最近一条发起本轮的
  // 输入步（`USER_INPUT` / `SYSTEM_MESSAGE`）。服务端用该值校准手动撤回后的
  // 层锚点，确保后续任意深度撤回都精确落位；未定位到时整字段省略（100% 兼容）。
  if (
    typeof extracted.turnStartStep === 'number' &&
    Number.isInteger(extracted.turnStartStep) &&
    extracted.turnStartStep >= 0
  ) {
    requestBody.turnStartStepIndex = extracted.turnStartStep;
  }
  if (gate.lastTurnToken) requestBody.turnToken = gate.lastTurnToken;
  if (tokenStats.tokenUsage) requestBody.tokenUsage = tokenStats.tokenUsage;
  if (tokenStats.conversationTokens) {
    requestBody.conversationTokens = tokenStats.conversationTokens;
  }
  if (overflowChunksRead > 0) {
    requestBody.overflowChunksRead = overflowChunksRead;
  }

  // Step 2.3：指数退避重试（1s → 2s → 4s）；全部失败则原子落盘到本机补传队列。
  const backoffs = resolveCompleteBackoffMs();
  let posted = await postComplete(runtime, requestBody);
  let attempt = 1;
  for (const waitMs of backoffs) {
    if (posted.response) break;
    logDiag(
      `complete transport failed conversation=${shortId(conversationId)} attempt=${attempt} elapsedMs=${posted.elapsedMs} error=${posted.error} retryInMs=${waitMs}`,
    );
    await delay(waitMs);
    attempt += 1;
    posted = await postComplete(runtime, requestBody);
  }

  if (!posted.response) {
    logDiag(
      `complete transport failed conversation=${shortId(conversationId)} attempt=${attempt} elapsedMs=${posted.elapsedMs} error=${posted.error} replyLen=${extracted.content.length}; enqueued pending-completions`,
    );
    enqueuePendingCompletion(pluginDataDir, {
      conversationId,
      terminationReason,
      assistantReply: extracted.content,
      stepIndex: extracted.stepIndex,
      ...(gate.lastTurnToken ? { turnToken: gate.lastTurnToken } : {}),
      ...(tokenStats.tokenUsage ? { tokenUsage: tokenStats.tokenUsage } : {}),
      ...(tokenStats.conversationTokens
        ? { conversationTokens: tokenStats.conversationTokens }
        : {}),
      ...(overflowChunksRead > 0 ? { overflowChunksRead } : {}),
      queuedAt: Date.now(),
    });
  } else {
    const response = posted.response;
    if (response.skipped) {
      logDiag(
        `complete skipped conversation=${shortId(conversationId)} reason=${response.reason ?? 'unknown'} replyLen=${extracted.content.length}`,
      );
    } else if (response.matched !== true) {
      logDiag(
        `complete not matched conversation=${shortId(conversationId)} ok=${String(response.ok)} error=${response.error ?? 'none'} step=${extracted.stepIndex} replyLen=${extracted.content.length} elapsedMs=${posted.elapsedMs}`,
      );
    } else {
      logDiag(
        `complete delivered conversation=${shortId(conversationId)} step=${extracted.stepIndex} replyLen=${extracted.content.length} elapsedMs=${posted.elapsedMs}`,
      );
    }
  }

  // Stop Hook 的 stdout 协议：始终只输出单行合法 JSON。
  writeStdoutJson({});
}

/**
 * 是否由宿主直接执行本文件（而非被单测 `import`）。
 *
 * 原行为 100% 保留：任何部署文件名（`stop.mjs` / `stop.js` / 自定义名）
 * 都会执行 CLI。唯一例外是单测打包产物（`*.test.mjs` / `*.test.js`），
 * 它们通过 `import` 直接调用纯提取函数，若此时误执行 `main()` 会读取
 * 空 stdin 并污染 stdout。
 */
function isDirectHookRun(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    const base = path.basename(entry).toLowerCase();
    // 部署产物名一律按 CLI 运行（子进程可能继承测试运行器的环境变量，
    // 因此必须先按入口文件名放行，绝不能让 `main()` 被误判跳过）。
    if (base === 'stop.mjs' || base === 'stop.js' || base === 'stop.cjs') {
      return true;
    }
    // 测试运行器（vitest）下 `process.argv[1]` 是框架入口而非 Hook 产物；
    // 此处必须提前返回，否则 `main()` 会同步读取 fd 0 并永久阻塞。
    if (
      process.env.VITEST ||
      process.env.VITEST_POOL_ID ||
      process.env.VITEST_WORKER_ID
    ) {
      return false;
    }
    return !base.includes('.test.');
  } catch {
    return true;
  }
}

if (isDirectHookRun()) {
  main().catch((error: unknown) => {
    logDiag(`unhandled error: ${describeError(error)}`);
    writeStdoutJson({});
  });
}
