/**
 * Launcher 调试日志：后端只读探针 + 前端抽屉 ES Module 源码。
 *
 * 红线：
 * 1. 绝不读取 / 返回 transcript 的 `content` / `thinking` / `tool_calls` 等正文；
 *    只提取 `step_index` / `type` / `model` / `input_tokens` / `cache_read_tokens` /
 *    `output_tokens` / `created_at` 七个纯元数据字段。
 * 2. 绝不向浏览器下发 `bridgeSecret`；本文件不接触任何密钥。
 * 3. 全部用户可见文案只使用「AGY」「酒馆」，严禁方位词。
 * 4. 抽屉是独立 DOM 覆盖层，绝不触碰 `#tavern-frame`，关闭即停止轮询。
 */
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * 日志尾部读取（只读、零副作用）
 * ------------------------------------------------------------------ */

/** `launcher.log` 尾部默认读取字节数。 */
export const DEBUG_LOG_DEFAULT_MAX_BYTES = 32 * 1024;
/** `launcher.log` 尾部默认返回行数。 */
export const DEBUG_LOG_DEFAULT_MAX_LINES = 200;
/** 单次读取的硬上限，防止极端参数拖垮 Launcher。 */
const DEBUG_LOG_HARD_MAX_BYTES = 512 * 1024;
const DEBUG_LOG_HARD_MAX_LINES = 2_000;
/** transcript 单文件读取上限（超出只取尾部，保证内存可控）。 */
export const DEBUG_TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;
/** transcript 单行长度上限（超长行直接跳过，绝不解析巨型正文）。 */
const DEBUG_TRANSCRIPT_MAX_LINE_BYTES = 1024 * 1024;

/** 会话 ID 严格白名单：仅字母数字、下划线、连字符，长度 4~128（防路径穿越）。 */
export const CONVERSATION_ID_PATTERN = /^[a-zA-Z0-9_-]{4,128}$/;

/** `readLogTail` 的返回结构。 */
export interface LogTailResult {
  /** 原始文件绝对路径（供诊断展示）。 */
  path: string;
  /** 尾部日志行（自旧到新）。 */
  lines: string[];
  /** 是否因为截断而丢弃了更早的内容。 */
  truncated: boolean;
  /** 文件总字节数。 */
  totalBytes: number;
  /** 本次读取生效的增量基线字节偏移（0 表示读取完整尾部）。 */
  sinceByte: number;
}

/** `readLogTail` 的可选参数。 */
export interface LogTailOptions {
  /** 单次最多读取的字节数。 */
  maxBytes?: number;
  /** 最多返回的行数。 */
  maxLines?: number;
  /** 增量基线字节偏移：只返回该偏移之后写入的新增内容（0 表示读取完整尾部）。 */
  sinceByte?: number;
}

/** `sinceByte` 规范化：非有限值 / 负数一律按 0 处理，其余向下取整。 */
function normalizeSinceByte(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.floor(num);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * 读取文本文件末尾若干字节，并返回最后 `maxLines` 行。
 *
 * - 仅使用 `fs.openSync` + `fs.readSync`，绝不把整个大文件读进内存；
 * - 文件不存在 / 无权限 / 读取失败一律安全返回空结果（`totalBytes: 0`）；
 * - 若从文件中间开始读取，首个残缺行会被丢弃并标记 `truncated: true`；
 * - `sinceByte > 0` 时只返回该基线之后写入的新增内容：
 *   - `totalBytes === sinceByte`（清屏后尚无新日志）→ 空行集且不标记截断；
 *   - `totalBytes < sinceByte`（文件被外部截断 / 轮转重建）→ 回退到正常尾部读取，
 *     避免清屏后永久看不到日志；
 *   - 读取起点恰好等于 `sinceByte` 时首行紧接基线，属于完整新行，必须保留。
 */
export function readLogTail(
  filePath: string,
  options: LogTailOptions = {},
): LogTailResult {
  const target = typeof filePath === 'string' ? filePath : '';
  const sinceByte = normalizeSinceByte(options.sinceByte);
  const empty: LogTailResult = {
    path: target,
    lines: [],
    truncated: false,
    totalBytes: 0,
    sinceByte,
  };
  if (!target) return empty;

  const maxBytes = clampInteger(
    options.maxBytes,
    DEBUG_LOG_DEFAULT_MAX_BYTES,
    1,
    DEBUG_LOG_HARD_MAX_BYTES,
  );
  const maxLines = clampInteger(
    options.maxLines,
    DEBUG_LOG_DEFAULT_MAX_LINES,
    1,
    DEBUG_LOG_HARD_MAX_LINES,
  );

  let fd: number | null = null;
  try {
    fd = fs.openSync(target, 'r');
    const totalBytes = fs.fstatSync(fd).size;
    if (totalBytes <= 0) {
      return { path: target, lines: [], truncated: false, totalBytes: 0, sinceByte };
    }

    // 清屏基线恰好等于文件末尾：尚未写入任何新日志，直接返回空增量。
    if (sinceByte > 0 && totalBytes === sinceByte) {
      return { path: target, lines: [], truncated: false, totalBytes, sinceByte };
    }

    // totalBytes < sinceByte 说明文件被外部截断 / 轮转重建：回退到正常尾部读取。
    const incremental = sinceByte > 0 && totalBytes > sinceByte;
    const startOffset = Math.max(incremental ? sinceByte : 0, totalBytes - maxBytes);
    const readLength = totalBytes - startOffset;
    const buffer = Buffer.allocUnsafe(readLength);
    let filled = 0;
    while (filled < readLength) {
      const read = fs.readSync(fd, buffer, filled, readLength - filled, startOffset + filled);
      if (read <= 0) break;
      filled += read;
    }
    if (filled <= 0) {
      return { path: target, lines: [], truncated: false, totalBytes, sinceByte };
    }

    let text = buffer.subarray(0, filled).toString('utf8');
    let truncated = false;
    // 只有从「新内容中间」截断起读才丢弃残缺首行；
    // startOffset === sinceByte 时首行紧接清屏基线，属于完整新行，绝不可误丢。
    const startsMidFile = startOffset > 0 && (!incremental || startOffset > sinceByte);
    if (startsMidFile) {
      truncated = true;
      const newlineIndex = text.indexOf('\n');
      text = newlineIndex >= 0 ? text.slice(newlineIndex + 1) : '';
    }

    const allLines = text.split(/\r?\n/);
    while (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
    if (allLines.length > maxLines) {
      truncated = true;
      allLines.splice(0, allLines.length - maxLines);
    }
    return { path: target, lines: allLines, truncated, totalBytes, sinceByte };
  } catch {
    // 文件不存在 / 被占用 / 无权限：安全返回空结果，绝不抛出。
    return empty;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * transcript 纯元数据回补（官方精确 Token）
 * ------------------------------------------------------------------ */

/**
 * 单会话 Token 汇总（结构严格匹配 `ConversationTokenSummary`）。
 *
 * 仅含官方 transcript 中可直接读取的计数，绝无模型正文。
 */
export interface ConversationTokenSummary {
  /** 数据来源标记，固定为 `official_transcript`。 */
  source: 'official_transcript';
  /** 末步模型名（≤ 80 字符）。 */
  model?: string;
  /** 有效 PLANNER_RESPONSE 步数。 */
  plannerSteps: number;
  /** 累计新增输入 Token。 */
  totalInputTokens: number;
  /** 累计缓存命中 Token。 */
  totalCacheReadTokens: number;
  /** 累计输出 Token。 */
  totalOutputTokens: number;
  /** 末步上下文窗口占用（输入 + 缓存）。 */
  latestContextTokens: number;
  /** 缓存命中率（0~100，保留 1 位小数）。 */
  cacheHitRatePercent: number;
  /** 末步时间戳（缺失时取当前 ISO 时间）。 */
  updatedAt: string;
}

/** 一行 transcript 的纯元数据投影：绝不保留任何正文键。 */
interface TranscriptMetaRow {
  stepIndex: number;
  type: string;
  model?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  createdAt?: string;
}

const MODEL_MAX_LENGTH = 80;
const UPDATED_AT_MAX_LENGTH = 40;
const TOKEN_CONTAINERS = [
  'usage',
  'tokens',
  'token_usage',
  'tokenUsage',
  'token',
  'metrics',
  'stats',
  'metadata',
] as const;
const INPUT_KEYS = ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens'] as const;
const INPUT_KEYS_NESTED = [...INPUT_KEYS, 'input'] as const;
const CACHE_KEYS = [
  'cache_read_tokens',
  'cacheReadTokens',
  'cache_read_input_tokens',
  'cacheReadInputTokens',
  'cached_tokens',
  'cachedTokens',
] as const;
const CACHE_KEYS_NESTED = [...CACHE_KEYS, 'cache', 'cache_read', 'cacheRead'] as const;
const OUTPUT_KEYS = ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens'] as const;
const OUTPUT_KEYS_NESTED = [...OUTPUT_KEYS, 'output'] as const;

function readFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readIndexField(row: Record<string, unknown>): number | null {
  const direct = readFiniteNumber(row.step_index ?? row.stepIndex ?? row.index);
  if (direct === null) return null;
  const value = Math.floor(direct);
  return value >= 0 ? value : null;
}

function readTokenValue(
  row: Record<string, unknown>,
  directKeys: readonly string[],
  nestedKeys: readonly string[],
): number | undefined {
  for (const key of directKeys) {
    const direct = readFiniteNumber(row[key]);
    if (direct !== null) return direct;
  }
  for (const containerName of TOKEN_CONTAINERS) {
    const container = row[containerName];
    if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
    const record = container as Record<string, unknown>;
    for (const key of nestedKeys) {
      const nested = readFiniteNumber(record[key]);
      if (nested !== null) return nested;
    }
  }
  return undefined;
}

function readTextField(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function readTimestamp(row: Record<string, unknown>): string | undefined {
  const direct = row.created_at ?? row.createdAt ?? row.timestamp ?? row.time;
  if (typeof direct === 'string') return readTextField(direct, UPDATED_AT_MAX_LENGTH);
  const numeric = readFiniteNumber(direct);
  if (numeric === null) return undefined;
  // 兼容秒级与毫秒级时间戳。
  const millis = numeric > 1e12 ? numeric : numeric * 1000;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * 把一行 JSON 投影成纯元数据；解析失败或缺少步号一律返回 `null`。
 *
 * 投影后只保留 7 个字段，正文（content / thinking / tool_calls 等）在
 * 离开本函数前就被彻底丢弃。
 */
function projectTranscriptRow(line: string): TranscriptMetaRow | null {
  if (!line || line.length > DEBUG_TRANSCRIPT_MAX_LINE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  const stepIndex = readIndexField(row);
  if (stepIndex === null) return null;
  const type = readTextField(row.type, 64);
  if (!type) return null;
  return {
    stepIndex,
    type,
    model: readTextField(row.model ?? row.modelName ?? row.model_name, MODEL_MAX_LENGTH),
    inputTokens: readTokenValue(row, INPUT_KEYS, INPUT_KEYS_NESTED),
    cacheReadTokens: readTokenValue(row, CACHE_KEYS, CACHE_KEYS_NESTED),
    outputTokens: readTokenValue(row, OUTPUT_KEYS, OUTPUT_KEYS_NESTED),
    createdAt: readTimestamp(row),
  };
}

/** 只读文件的有效文本；超大文件仅取尾部，首个残缺行丢弃。 */
function readTextTail(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const totalBytes = fs.fstatSync(fd).size;
    if (totalBytes <= 0) return '';
    const readLength = Math.min(maxBytes, totalBytes);
    const startOffset = totalBytes - readLength;
    const buffer = Buffer.allocUnsafe(readLength);
    let filled = 0;
    while (filled < readLength) {
      const read = fs.readSync(fd, buffer, filled, readLength - filled, startOffset + filled);
      if (read <= 0) break;
      filled += read;
    }
    if (filled <= 0) return '';
    const text = buffer.subarray(0, filled).toString('utf8');
    if (startOffset <= 0) return text;
    const newlineIndex = text.indexOf('\n');
    return newlineIndex >= 0 ? text.slice(newlineIndex + 1) : '';
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}

/** 会话 ID 白名单校验（防路径穿越）。 */
export function isSafeConversationId(value: unknown): boolean {
  return typeof value === 'string' && CONVERSATION_ID_PATTERN.test(value);
}

/**
 * 只读扫描 `brain/<cid>/.system_generated/logs/transcript.jsonl`，汇总官方精确 Token。
 *
 * - `pluginDataDir` 形如 `<appDataDir>/plugin_data/<pluginId>`，
 *   因此 Antigravity 根目录为 `path.resolve(pluginDataDir, '..', '..')`；
 * - 单测可通过 `options.antigravityRoot` 直接注入根目录；
 * - 按 `step_index` 截断重放：出现更小的步号即视为回退，丢弃其后旧步；
 * - 无任何有效 Token 字段时返回 `null`（绝不用 0 冒充真实数据）。
 */
export function readTranscriptTokenSummary(
  pluginDataDir: string,
  conversationId: string,
  options: { antigravityRoot?: string; maxBytes?: number } = {},
): ConversationTokenSummary | null {
  if (!isSafeConversationId(conversationId)) return null;
  const dataDir = typeof pluginDataDir === 'string' ? pluginDataDir.trim() : '';
  if (!dataDir) return null;

  const root =
    typeof options.antigravityRoot === 'string' && options.antigravityRoot.trim()
      ? path.resolve(options.antigravityRoot)
      : path.resolve(dataDir, '..', '..');
  const transcriptPath = path.join(
    root,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );

  const maxBytes = clampInteger(
    options.maxBytes,
    DEBUG_TRANSCRIPT_MAX_BYTES,
    1024,
    DEBUG_TRANSCRIPT_MAX_BYTES,
  );
  const text = readTextTail(transcriptPath, maxBytes);
  if (!text) return null;

  // 按 step_index 截断重放：stepIndex < active.length 表示回退，丢弃其后所有旧步。
  const active: (TranscriptMetaRow | null)[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = projectTranscriptRow(trimmed);
    if (!row) continue;
    if (row.stepIndex < active.length) active.length = row.stepIndex;
    active[row.stepIndex] = row;
  }

  let plannerSteps = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let lastRow: TranscriptMetaRow | null = null;
  for (const row of active) {
    if (!row) continue;
    if (row.type.toUpperCase() !== 'PLANNER_RESPONSE') continue;
    if (
      row.inputTokens === undefined &&
      row.cacheReadTokens === undefined &&
      row.outputTokens === undefined
    ) {
      continue;
    }
    plannerSteps += 1;
    totalInputTokens += row.inputTokens ?? 0;
    totalCacheReadTokens += row.cacheReadTokens ?? 0;
    totalOutputTokens += row.outputTokens ?? 0;
    lastRow = row;
  }
  if (!lastRow || plannerSteps === 0) return null;

  const latestInput = lastRow.inputTokens ?? 0;
  const latestCache = lastRow.cacheReadTokens ?? 0;
  const latestContextTokens = latestInput + latestCache;
  const rateDenominator = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatePercent =
    rateDenominator > 0
      ? Math.round((totalCacheReadTokens / rateDenominator) * 1000) / 10
      : 0;

  const summary: ConversationTokenSummary = {
    source: 'official_transcript',
    plannerSteps,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    latestContextTokens,
    cacheHitRatePercent,
    updatedAt: lastRow.createdAt ?? new Date().toISOString(),
  };
  if (lastRow.model) summary.model = lastRow.model;
  return summary;
}


/* ------------------------------------------------------------------ *
 * 调试日志抽屉前端（外置 ES Module，绝不进入壳页体积预算）
 * ------------------------------------------------------------------ */

/**
 * 调试日志抽屉的**唯一**公共主体（与加载方式无关）。
 *
 * 设计约束：
 * - 独立覆盖层 DOM（\`z-index: 9999\`，距顶 30px 下拉），绝不触碰面板内的酒馆 iframe；
 * - 关闭抽屉只隐藏节点并停止轮询，绝不销毁任何宿主节点；
 * - 所有动态文本一律走 \`textContent\` / \`createTextNode\`，不可信数据永不进入 \`innerHTML\`；
 * - 文案只使用「AGY」「酒馆」，严禁方位词；
 * - 主体**不含**任何 `import` / `export`，两种包装由它在运行时拼装，
 *   从根本上杜绝 ES Module 版与经典脚本版之间的代码漂移。
 */
const DEBUG_UI_BODY_SOURCE = String.raw`/* AGY Tavern 调试日志抽屉 — 共享主体（由 Launcher 动态下发） */

const REFRESH_MS = 1200;
const TAIL_LINES = 200;
const ROOT_ID = 'agy-debug-root';
const STYLE_ID = 'agy-debug-style';
const LF = String.fromCharCode(10);
const TURNS = 'turns', EVENTS = 'events', LOGS = 'logs';

const state = {
  open: false,
  root: null,
  refs: {},
  timer: null,
  inflight: false,
  pendingFull: false,
  live: true,
  revision: '',
  rawLogSinceByte: 0,
  adoptLogBaseline: false,
  scope: 'current',
  conversationId: '',
  activeTab: TURNS,
  level: 'all',
  eventKeyword: '',
  logKeyword: '',
  newestTop: false,
  expanded: {},
  data: null,
  error: '',
  updatedAt: ''
};

/* ---------------- 基础工具（全部零 innerHTML） ---------------- */

function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

function pick(obj, keys, dflt) {
  if (obj && typeof obj === 'object') {
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        var value = obj[key];
        if (value !== undefined && value !== null) return value;
      }
    }
  }
  return dflt;
}

function toNum(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    var parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function hasNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function firstNum(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (var i = 0; i < keys.length; i++) {
    var raw = obj[keys[i]];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '') {
      var parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function oneLine(value) {
  return String(value === undefined || value === null ? '' : value)
    .split(LF).join(' ')
    .split(String.fromCharCode(13)).join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortId(value) {
  var raw = typeof value === 'string' ? value.trim() : '';
  return raw ? raw.slice(0, 8) : '(none)';
}

function fmtTokens(value) {
  var num = toNum(value);
  if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
  if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
  return String(Math.round(num));
}

function fmtNumber(value) {
  var num = Math.round(toNum(value));
  return String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtBytes(value) {
  var num = toNum(value);
  if (num >= 1048576) return (num / 1048576).toFixed(1) + ' MB';
  if (num >= 1024) return (num / 1024).toFixed(1) + ' KB';
  return Math.round(num) + ' B';
}

function fmtDuration(value) {
  var ms = toNum(value);
  if (ms >= 1000) return (ms / 1000).toFixed(1) + 's';
  return Math.round(ms) + 'ms';
}

function fmtRate(value) {
  var num = toNum(value);
  return (Math.round(num * 10) / 10).toFixed(1) + '%';
}

function pad2(value) {
  return value < 10 ? '0' + value : String(value);
}

function hhmmss(value) {
  var date = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    date = new Date(value > 100000000000 ? value : value * 1000);
  } else if (typeof value === 'string' && value.trim() !== '') {
    date = new Date(value);
  }
  if (!date || Number.isNaN(date.getTime())) return '--:--:--';
  return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
}

function badge(text, cls) {
  return el('span', 'agd-badge ' + (cls || 'agd-b-gray'), text);
}

function safeText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch (err) {
    return String(value);
  }
}

var SENSITIVE_KEY = /token|secret|key|auth|password/i;
/* 计量字段：键名以 Tokens 结尾（inputTokens / outputTokens / cachedReadTokens /
   totalTokens …）。它们是数字，必须原样放行，否则调试面板永远只显示 ***。 */
var TOKEN_METRIC_KEY = /tokens$/i;

function sanitizeDetails(details) {
  if (!details || typeof details !== 'object') return [];
  var pairs = [];
  var keys = Object.keys(details);
  for (var i = 0; i < keys.length && i < 24; i++) {
    var key = keys[i];
    var raw = details[key];
    var value;
    /* P1-6：仅当「值为 number」且「键名以 tokens 结尾」时放行计量字段；
       真实凭证（token / accessToken / refreshToken …）都是字符串，仍被遮蔽。 */
    if (
      typeof raw === 'number' &&
      Number.isFinite(raw) &&
      TOKEN_METRIC_KEY.test(key)
    ) {
      value = safeText(raw);
    } else if (SENSITIVE_KEY.test(key)) {
      value = '***';
    } else if (raw && typeof raw === 'object') {
      value = safeText(raw);
    } else {
      value = safeText(raw);
    }
    if (value.length > 160) value = value.slice(0, 160) + '…';
    pairs.push([key, value]);
  }
  return pairs;
}

/* ---------------- 数据归一化（对 Bridge 结构高度容错） ---------------- */

/* 从 DebugTelemetrySnapshot 中取出目标会话摘要（conversations 为数组）。 */
function conversationOf(telemetry, cid) {
  var list = arrayField(telemetry, ['conversations', 'sessions']);
  if (list.length === 0) return null;
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object') continue;
    var itemId = String(pick(item, ['conversationId', 'cid', 'id'], '') || '');
    if (!cid || itemId === cid) return item;
  }
  return cid ? null : (list[0] || null);
}

function sessionOf(telemetry, cid) {
  var pools = [
    telemetry.sessions,
    telemetry.conversations,
    telemetry.byConversation,
    telemetry.sessionMap,
    telemetry.byCid
  ];
  for (var i = 0; i < pools.length; i++) {
    var pool = pools[i];
    if (!pool || typeof pool !== 'object') continue;
    if (Array.isArray(pool)) {
      for (var j = 0; j < pool.length; j++) {
        var item = pool[j];
        if (!item || typeof item !== 'object') continue;
        var itemId = String(pick(item, ['conversationId', 'cid', 'id'], '') || '');
        if (!cid || itemId === cid) return item;
      }
      continue;
    }
    if (cid && pool[cid] && typeof pool[cid] === 'object') return pool[cid];
    var keys = Object.keys(pool);
    if (!cid && keys.length > 0 && pool[keys[0]] && typeof pool[keys[0]] === 'object') {
      return pool[keys[0]];
    }
  }
  if (telemetry.session && typeof telemetry.session === 'object') return telemetry.session;
  if (telemetry.current && typeof telemetry.current === 'object') return telemetry.current;
  var markers = ['turns', 'events', 'tokenSummary', 'binding', 'runtime'];
  for (var k = 0; k < markers.length; k++) {
    if (telemetry[markers[k]] !== undefined) return telemetry;
  }
  return {};
}

function arrayField(obj, names) {
  if (!obj || typeof obj !== 'object') return [];
  for (var i = 0; i < names.length; i++) {
    var value = obj[names[i]];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value.items)) return value.items;
  }
  return [];
}

function turnKey(turn, index) {
  var id = pick(turn, ['id', 'turnId', 'turnToken', 'step'], null);
  return id ? String(id) : 'i' + index;
}

function turnTime(turn) {
  return pick(turn, ['at', 'time', 'timestamp', 'startedAt', 'createdAt', 'ts'], '');
}

// 触发来源：Bridge 为 normal | card_go | retry | sync。
function turnTrigger(turn) {
  var raw = String(pick(turn, ['triggerSource', 'trigger', 'intent'], '')).toLowerCase();
  if (raw.indexOf('retry') >= 0) return ['!retry', 'agd-b-purple'];
  if (raw.indexOf('sync') >= 0) return ['!sync', 'agd-b-blue'];
  if (raw.indexOf('go') >= 0) return ['!go', 'agd-b-amber'];
  return ['普通', 'agd-b-gray'];
}

// 注入模式：Bridge 为 full | incremental | rewind。
function turnMode(turn) {
  var raw = String(pick(turn, ['mode', 'injectMode'], '')).toLowerCase();
  if (raw.indexOf('rewind') >= 0 || raw.indexOf('rollback') >= 0 || raw.indexOf('fallback') >= 0) {
    return ['回退', 'agd-b-amber'];
  }
  if (raw.indexOf('incremental') >= 0) return ['增量', 'agd-b-blue'];
  return ['全量', 'agd-b-green'];
}

// 结局：Bridge 为 ok | canceled | error | timeout | aborted | skipped。
function turnStatus(turn) {
  var raw = String(pick(turn, ['outcome', 'status', 'result'], '')).toLowerCase();
  var floor = firstNum(turn, ['messageIndex', 'floor', 'turnNumber']);
  var floorTag = floor !== null ? ' #' + Math.round(floor) : '';
  if (raw.indexOf('cancel') >= 0 || raw.indexOf('abort') >= 0) return ['取消', 'agd-b-amber'];
  if (raw.indexOf('timeout') >= 0) return ['超时', 'agd-b-red'];
  if (raw.indexOf('error') >= 0 || raw.indexOf('fail') >= 0) return ['异常', 'agd-b-red'];
  if (raw.indexOf('skip') >= 0) return ['跳过', 'agd-b-gray'];
  return ['成功' + floorTag, 'agd-b-green'];
}

function tokenSummaryOf(session, data) {
  var summary = pick(session, ['tokenSummary', 'tokens', 'tokenUsage', 'usage'], null);
  if (summary && typeof summary === 'object') return { summary: summary, fallback: false };
  var fallback = data && data.transcriptFallbackTokens;
  if (fallback && typeof fallback === 'object') return { summary: fallback, fallback: true };
  return { summary: null, fallback: false };
}

function turnTokens(turn) {
  var usage = pick(turn, ['tokenUsage', 'tokens', 'usage', 'tokenSummary'], null);
  return usage && typeof usage === 'object' ? usage : null;
}

function turnInjection(turn) {
  var inject = pick(turn, ['injection', 'prompt', 'diff', 'inject'], null);
  return inject && typeof inject === 'object' ? inject : null;
}

/* ---------------- 样式 ---------------- */

var CSS = [
  '[hidden]{display:none!important}',
  '.agd-ov{position:fixed;top:30px;left:0;right:0;bottom:0;z-index:9999;display:flex;align-items:stretch;justify-content:center;padding:12px;background:rgba(2,6,23,.72);color:#e2e8f0;font-family:"Segoe UI",system-ui,-apple-system,sans-serif}',
  '.agd{width:100%;max-width:1220px;display:flex;flex-direction:column;min-height:0;border-radius:14px;overflow:hidden;background:linear-gradient(180deg,#101a2c,#0a1120);border:1px solid #263a58;box-shadow:0 26px 70px rgba(0,0,0,.62)}',
  '.agd-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;background:#0e1930;border-bottom:1px solid #1f2f47}',
  '.agd-brand{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:650;letter-spacing:.2px;white-space:nowrap}',
  '.agd-dot{width:8px;height:8px;border-radius:50%;background:#22d3ee;box-shadow:0 0 0 3px rgba(34,211,238,.16);animation:agdPulse 1.8s infinite}',
  '@keyframes agdPulse{0%,100%{opacity:1}50%{opacity:.32}}',
  '.agd-grow{flex:1 1 auto}',
  '.agd-seg{display:inline-flex;border:1px solid #2b4468;border-radius:8px;overflow:hidden}',
  '.agd-seg button{height:26px;padding:0 11px;border:0;background:#111e33;color:#9fb3cf;font-size:12px;cursor:pointer}',
  '.agd-seg button.on{background:#1d4ed8;color:#ffffff}',
  '.agd-btn{height:26px;padding:0 11px;border:1px solid #2b4468;border-radius:8px;background:#132140;color:#dbeafe;font-size:12px;cursor:pointer;transition:background .15s,border-color .15s}',
  '.agd-btn:hover{background:#1b2f57;border-color:#3b6db5}',
  '.agd-btn.pri{background:#2563eb;border-color:#3b82f6;color:#ffffff}',
  '.agd-btn.pri:hover{background:#1d4ed8}',
  '.agd-btn.danger{border-color:#7f1d1d;color:#fca5a5}',
  '.agd-btn.danger:hover{background:#3f1d1d}',
  '.agd-btn.ok{background:#065f46;border-color:#10b981;color:#d1fae5}',
  '.agd-btn.live{min-width:84px;text-align:center;font-variant-numeric:tabular-nums}',
  '.agd-btn:disabled{opacity:.55;cursor:default}',
  '.agd-cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding:12px 14px}',
  '.agd-card{min-height:86px;padding:9px 12px;border-radius:11px;background:#0d1728;border:1px solid #1f2f47;display:flex;flex-direction:column;gap:6px}',
  '.agd-card h4{margin:0;font-size:11px;font-weight:600;color:#7f9ac0;letter-spacing:.5px}',
  '.agd-kv{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;font-size:12px;color:#c7d6ea}',
  '.agd-big{font-size:17px;font-weight:700;color:#e8f1ff;font-variant-numeric:tabular-nums}',
  '.agd-sub{font-size:11px;color:#7f9ac0}',
  '.agd-badge{padding:1px 8px;border-radius:999px;font-size:11px;border:1px solid transparent;white-space:nowrap}',
  '.agd-b-green{background:rgba(16,185,129,.16);border-color:rgba(16,185,129,.5);color:#6ee7b7}',
  '.agd-b-amber{background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.5);color:#fcd34d}',
  '.agd-b-red{background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.5);color:#fca5a5}',
  '.agd-b-gray{background:rgba(148,163,184,.14);border-color:rgba(148,163,184,.35);color:#cbd5e1}',
  '.agd-b-blue{background:rgba(59,130,246,.18);border-color:rgba(59,130,246,.5);color:#93c5fd}',
  '.agd-b-purple{background:rgba(168,85,247,.18);border-color:rgba(168,85,247,.5);color:#d8b4fe}',
  '.agd-tabs{display:flex;gap:4px;padding:0 14px;border-bottom:1px solid #1f2f47;background:#0b1526;flex-wrap:wrap}',
  '.agd-tab{height:34px;padding:0 14px;border:0;border-bottom:2px solid transparent;background:transparent;color:#8ea6c6;font-size:13px;cursor:pointer}',
  '.agd-tab.on{color:#93c5fd;border-bottom-color:#3b82f6;background:rgba(59,130,246,.08)}',
  '.agd-body{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 14px;display:flex;flex-direction:column}',
  '.agd-pane{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}',
  '.agd-tool{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}',
  '.agd-in{height:26px;padding:0 9px;border:1px solid #2b4468;border-radius:8px;background:#0b1526;color:#dbeafe;font-size:12px;outline:none;min-width:190px}',
  '.agd-in:focus{border-color:#3b82f6}',
  '.agd-list{flex:1 1 auto;min-height:0;overflow:auto}',
  '.agd-turn{border:1px solid #1f2f47;border-radius:11px;background:#0c1626;padding:9px 12px;margin-bottom:8px;transition:border-color .15s}',
  '.agd-turn:hover{border-color:#2f4a70}',
  '.agd-turn-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#b6c8de}',
  '.agd-mono{font-family:Consolas,"Cascadia Mono",monospace;font-variant-numeric:tabular-nums}',
  '.agd-dur{display:flex;align-items:center;gap:9px;margin-top:7px;flex-wrap:wrap}',
  '.agd-bar{display:flex;height:6px;flex:1 1 140px;max-width:280px;border-radius:999px;overflow:hidden;background:#16233a}',
  '.agd-bar i{display:block;height:100%}',
  '.agd-seg-a{background:#38bdf8}',
  '.agd-seg-b{background:#a855f7}',
  '.agd-seg-c{background:#34d399}',
  '.agd-line{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:#9fb3cf;margin-top:5px}',
  '.agd-warn{color:#fbbf24}',
  '.agd-err{color:#fca5a5}',
  '.agd-det{margin-top:8px;padding:8px 10px;border-radius:8px;background:#08101d;border:1px solid #1c2b41}',
  '.agd-pre{margin:0;font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px;line-height:1.55;color:#9fd3ff;white-space:pre-wrap;word-break:break-word}',
  '.agd-ev{display:flex;gap:8px;align-items:flex-start;padding:7px 10px;border-radius:9px;border:1px solid #1b2a3f;background:#0b1524;margin-bottom:6px;font-size:12px}',
  '.agd-ev.hot{border-color:#b45309;background:rgba(180,83,9,.14)}',
  '.agd-ev-time{color:#7f9ac0;font-variant-numeric:tabular-nums;min-width:58px}',
  '.agd-ev-name{color:#dbeafe;font-weight:600}',
  '.agd-ev-sum{color:#9fb3cf;word-break:break-word}',
  '.agd-kvbox{margin-top:5px;display:flex;gap:6px;flex-wrap:wrap;width:100%}',
  '.agd-kvpair{font-size:11px;color:#8ea6c6;background:#0f1c30;border:1px solid #1e2f47;border-radius:6px;padding:1px 6px}',
  '.agd-term{flex:1 1 auto;margin:0;min-height:220px;overflow:auto;padding:10px 12px;border-radius:10px;background:#060d17;border:1px solid #16233a;font-family:Consolas,"Cascadia Mono",monospace;font-size:11.5px;line-height:1.6;color:#a9c8e8;white-space:pre-wrap;word-break:break-word}',
  '.agd-empty{padding:26px 10px;text-align:center;color:#64809f;font-size:13px}',
  '.agd-click{cursor:pointer}',
  '@media(max-width:980px){.agd-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}'
].join('');

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  var style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

/* ---------------- 骨架 ---------------- */

function ensureShell() {
  if (state.root && document.body.contains(state.root)) return state.root;
  injectStyle();

  var root = el('div', 'agd-ov');
  root.id = ROOT_ID;
  root.hidden = true;

  var drawer = el('section', 'agd');

  /* 顶部操作栏 */
  var head = el('header', 'agd-head');
  var brand = el('div', 'agd-brand');
  brand.appendChild(el('span', 'agd-dot'));
  brand.appendChild(el('span', null, 'AGY Tavern 调试日志'));
  head.appendChild(brand);
  head.appendChild(el('div', 'agd-grow'));

  var seg = el('div', 'agd-seg');
  var btnCurrent = el('button', null, '当前会话');
  var btnAll = el('button', null, '全部会话');
  btnCurrent.type = 'button';
  btnAll.type = 'button';
  btnCurrent.onclick = function () { state.scope = 'current'; syncScope(); refresh(); };
  btnAll.onclick = function () { state.scope = 'all'; syncScope(); refresh(); };
  seg.appendChild(btnCurrent);
  seg.appendChild(btnAll);
  head.appendChild(seg);

  /* 实时更新 / 已暂停：只有新条目才刷新，点击即暂停自动更新。 */
  var btnLive = el('button', 'agd-btn live ok', '实时更新 ●');
  btnLive.type = 'button';
  btnLive.title = '有新条目时自动更新，点击暂停';
  btnLive.onclick = function () { setLive(!state.live); };
  head.appendChild(btnLive);

  var btnRefresh = el('button', 'agd-btn pri', '刷新');
  btnRefresh.type = 'button';
  btnRefresh.title = '立即拉取完整调试数据';
  btnRefresh.onclick = function () { refresh(); };
  head.appendChild(btnRefresh);

  var btnCopy = el('button', 'agd-btn', '复制报告');
  btnCopy.type = 'button';
  btnCopy.onclick = function () { copyReport(btnCopy); };
  head.appendChild(btnCopy);

  var btnClear = el('button', 'agd-btn danger', '清空');
  btnClear.type = 'button';
  btnClear.onclick = function () { clearBuffers(btnClear); };
  head.appendChild(btnClear);

  var btnClose = el('button', 'agd-btn', '关闭');
  btnClose.type = 'button';
  btnClose.onclick = function () { closeDebugDrawer(); };
  head.appendChild(btnClose);

  drawer.appendChild(head);

  /* 4 张实时概览卡 */
  var cards = el('div', 'agd-cards');
  var cardBind = buildCard('会话与绑定');
  var cardModel = buildCard('模型与上下文');
  var cardTokens = buildCard('会话累计 Token');
  var cardRuntime = buildCard('客户端与运行态');
  cards.appendChild(cardBind.root);
  cards.appendChild(cardModel.root);
  cards.appendChild(cardTokens.root);
  cards.appendChild(cardRuntime.root);
  drawer.appendChild(cards);

  /* 3 个主标签页 */
  var tabs = el('nav', 'agd-tabs');
  var tabTurns = el('button', 'agd-tab', '回合明细 (0)');
  var tabEvents = el('button', 'agd-tab', '事件流 (0)');
  var tabLogs = el('button', 'agd-tab', '原始日志 (0行)');
  tabTurns.type = tabEvents.type = tabLogs.type = 'button';
  tabTurns.onclick = function () { setTab(TURNS); };
  tabEvents.onclick = function () { setTab(EVENTS); };
  tabLogs.onclick = function () { setTab(LOGS); };
  tabs.appendChild(tabTurns);
  tabs.appendChild(tabEvents);
  tabs.appendChild(tabLogs);
  drawer.appendChild(tabs);

  var body = el('div', 'agd-body');

  /* Tab 1：回合明细 */
  var paneTurns = el('div', 'agd-pane');
  var listTurns = el('div', 'agd-list');
  paneTurns.appendChild(listTurns);

  /* Tab 2：事件流 */
  var paneEvents = el('div', 'agd-pane');
  var toolEvents = el('div', 'agd-tool');
  var levelSeg = el('div', 'agd-seg');
  var levelButtons = {};
  var levels = [['all', '全部'], ['INFO', 'INFO'], ['WARN', 'WARN'], ['ERROR', 'ERROR']];
  for (var li = 0; li < levels.length; li++) {
    (function (code, label) {
      var button = el('button', null, label);
      button.type = 'button';
      button.onclick = function () {
        state.level = code;
        syncLevels();
        renderEvents(state.data);
      };
      levelSeg.appendChild(button);
      levelButtons[code] = button;
    })(levels[li][0], levels[li][1]);
  }
  toolEvents.appendChild(levelSeg);
  var evFilter = document.createElement('input');
  evFilter.className = 'agd-in';
  evFilter.type = 'search';
  evFilter.placeholder = '关键字过滤事件…';
  evFilter.oninput = function () {
    state.eventKeyword = evFilter.value;
    renderEvents(state.data);
  };
  toolEvents.appendChild(evFilter);
  paneEvents.appendChild(toolEvents);
  var listEvents = el('div', 'agd-list');
  paneEvents.appendChild(listEvents);

  /* Tab 3：原始日志 */
  var paneLogs = el('div', 'agd-pane');
  var toolLogs = el('div', 'agd-tool');
  var logFilter = document.createElement('input');
  logFilter.className = 'agd-in';
  logFilter.type = 'search';
  logFilter.placeholder = '过滤 launcher.log 关键字…';
  logFilter.oninput = function () {
    state.logKeyword = logFilter.value;
    renderLogs(state.data);
  };
  toolLogs.appendChild(logFilter);
  var btnOrder = el('button', 'agd-btn', '自动滚到底部');
  btnOrder.type = 'button';
  btnOrder.onclick = function () {
    state.newestTop = !state.newestTop;
    btnOrder.textContent = state.newestTop ? '最新在顶' : '自动滚到底部';
    renderLogs(state.data, true);
  };
  toolLogs.appendChild(btnOrder);
  /* 清屏后恢复查看完整磁盘尾部日志。 */
  var btnHistory = el('button', 'agd-btn', '显示历史');
  btnHistory.type = 'button';
  btnHistory.title = '查看完整的 launcher.log 尾部记录';
  btnHistory.hidden = true;
  btnHistory.onclick = function () { showLogHistory(); };
  toolLogs.appendChild(btnHistory);
  var logMeta = el('span', 'agd-sub');
  toolLogs.appendChild(logMeta);
  paneLogs.appendChild(toolLogs);
  var term = el('pre', 'agd-term');
  paneLogs.appendChild(term);

  body.appendChild(paneTurns);
  body.appendChild(paneEvents);
  body.appendChild(paneLogs);
  drawer.appendChild(body);

  root.appendChild(drawer);
  document.body.appendChild(root);

  state.root = root;
  state.refs = {
    cardBind: cardBind,
    cardModel: cardModel,
    cardTokens: cardTokens,
    cardRuntime: cardRuntime,
    tabTurns: tabTurns,
    tabEvents: tabEvents,
    tabLogs: tabLogs,
    paneTurns: paneTurns,
    paneEvents: paneEvents,
    paneLogs: paneLogs,
    listTurns: listTurns,
    listEvents: listEvents,
    term: term,
    logMeta: logMeta,
    levelButtons: levelButtons,
    btnCurrent: btnCurrent,
    btnAll: btnAll,
    btnLive: btnLive,
    btnHistory: btnHistory,
    btnOrder: btnOrder
  };

  setTab(state.activeTab);
  syncScope();
  syncLevels();
  syncLive();
  syncHistoryButton();
  return root;
}

function buildCard(title) {
  var root = el('div', 'agd-card');
  root.appendChild(el('h4', null, title));
  var body = el('div', 'agd-kv');
  root.appendChild(body);
  return { root: root, body: body };
}

function setTab(tab) {
  state.activeTab = tab;
  var refs = state.refs;
  if (!refs.paneTurns) return;
  refs.paneTurns.hidden = tab !== TURNS;
  refs.paneEvents.hidden = tab !== EVENTS;
  refs.paneLogs.hidden = tab !== LOGS;
  refs.tabTurns.className = 'agd-tab' + (tab === TURNS ? ' on' : '');
  refs.tabEvents.className = 'agd-tab' + (tab === EVENTS ? ' on' : '');
  refs.tabLogs.className = 'agd-tab' + (tab === LOGS ? ' on' : '');
}

function syncScope() {
  var refs = state.refs;
  if (!refs.btnCurrent) return;
  refs.btnCurrent.className = state.scope === 'current' ? 'on' : '';
  refs.btnAll.className = state.scope === 'all' ? 'on' : '';
}

function syncLevels() {
  var refs = state.refs;
  if (!refs.levelButtons) return;
  var keys = Object.keys(refs.levelButtons);
  for (var i = 0; i < keys.length; i++) {
    refs.levelButtons[keys[i]].className = state.level === keys[i] ? 'on' : '';
  }
}

/* 实时开关的视觉与停表：开启为绿色高亮，暂停为普通态。 */
function syncLive() {
  var refs = state.refs;
  if (!refs.btnLive) return;
  refs.btnLive.textContent = state.live ? '实时更新 ●' : '已暂停';
  refs.btnLive.className = state.live ? 'agd-btn live ok' : 'agd-btn live';
  refs.btnLive.title = state.live
    ? '有新条目时自动更新，点击暂停'
    : '已停止自动更新，点击恢复实时';
}

function setLive(value) {
  state.live = value === true;
  syncLive();
  if (state.live) startTimer();
  else stopTimer();
}

/* 「显示历史」仅在有清屏基线时可见。 */
function syncHistoryButton() {
  var refs = state.refs;
  if (!refs.btnHistory) return;
  refs.btnHistory.hidden = !(state.rawLogSinceByte > 0);
}

/* ---------------- 轮询 ---------------- */

function startTimer() {
  stopTimer();
  if (!state.open || !state.live) return;
  state.timer = setInterval(function () {
    if (state.open && state.live) refresh(true);
  }, REFRESH_MS);
}

function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/* 拼装请求地址：清屏基线始终带上，实时轮询额外带状态指纹做条件短路。 */
function requestUrl(useRevision) {
  var cid = state.scope === 'current' ? state.conversationId : '';
  var url = '/_launcher/debug-data?tail=' + TAIL_LINES;
  if (cid) url += '&cid=' + encodeURIComponent(cid);
  if (state.rawLogSinceByte > 0) url += '&sinceByte=' + state.rawLogSinceByte;
  if (useRevision === true && state.revision) {
    url += '&ifRevision=' + encodeURIComponent(state.revision);
  }
  return url;
}

/* 单次调试数据请求的硬超时（毫秒）。 */
var REFRESH_TIMEOUT_MS = 5000;

/**
 * 拉取调试数据。
 *
 * - 手动刷新 / 切换会话范围：不带 ifRevision，强制拉完整数据；
 * - 实时轮询：带上 ifRevision，命中 unchanged 时**绝不**调用 renderAll()，
 *   零 DOM 变动（不打断文字选中、不闪屏、不跳滚动条）。
 */
function refresh(background) {
  var silent = background === true;
  if (state.inflight) {
    // 后台轮询让位；手动刷新排队到本次请求结束后补一次完整拉取。
    if (!silent) state.pendingFull = true;
    return;
  }
  state.inflight = true;
  var url = requestUrl(silent);
  /* P1-6：单次请求 5s 硬超时。没有它时一次挂死（服务端无响应 / 网络黑洞）
     会让 state.inflight 永久为 true，此后所有轮询与手动刷新全部静默失效。 */
  var controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  var done = false;
  var finish = function () {
    /* 幂等：定时器兜底与 Promise 回调可能都会调用，绝不能重复触发补拉。 */
    if (done) return;
    done = true;
    clearTimeout(timer);
    state.inflight = false;
    if (state.pendingFull === true) {
      state.pendingFull = false;
      refresh();
    }
  };
  var timer = setTimeout(function () {
    if (controller) {
      try {
        controller.abort();
      } catch (err) {
        /* 忽略：abort 失败也要解除 inflight。 */
      }
    }
    /* 兜底：即便运行环境不支持 AbortSignal，也必须释放 inflight，
       否则后续所有轮询与手动刷新都会被永久阻塞。 */
    finish();
  }, REFRESH_TIMEOUT_MS);
  try {
    var init = { cache: 'no-store' };
    if (controller) init.signal = controller.signal;
    var fetchFn =
      window.sidecar && typeof window.sidecar.fetch === 'function'
        ? window.sidecar.fetch
        : fetch;
    fetchFn(url, init)
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (json) {
        if (json && json.unchanged === true) {
          /* 条件短路命中：状态没变化，直接返回，不重建任何 DOM。 */
          if (json.revision) state.revision = safeText(json.revision);
          state.error = '';
          finish();
          return;
        }
        if (json && typeof json === 'object') {
          state.data = json;
          state.revision = safeText(json.revision || '');
          state.error = '';
          state.updatedAt = safeText(json.generatedAt || '');
          if (state.adoptLogBaseline === true) {
            state.adoptLogBaseline = false;
            if (state.rawLogSinceByte <= 0) {
              var totalBytes = Math.floor(toNum(pick(json.rawLog, ['totalBytes'], 0)));
              if (totalBytes > 0) {
                /* 清屏时还没拿到文件大小：用新响应的 totalBytes 补设基线，避免旧日志回显。 */
                state.rawLogSinceByte = totalBytes;
                clearLocalBuffers();
              }
            }
          }
        } else {
          state.error = '调试数据接口返回异常';
        }
        renderAll();
        finish();
      })
      .catch(function (err) {
        var message = '无法获取调试数据：' + (err && err.message ? err.message : String(err));
        /* 无论是否需要重绘，都必须在 finally 中释放 inflight 并清掉超时定时器。 */
        try {
          if (silent && state.error === message) return;
          state.error = message;
          renderAll();
        } finally {
          finish();
        }
      });
  } catch (err) {
    state.error = '无法获取调试数据：' + String(err);
    renderAll();
    finish();
  }
}

/* ---------------- 渲染 ---------------- */

function renderAll() {
  if (!state.root) return;
  renderCards(state.data);
  renderTurns(state.data);
  renderEvents(state.data);
  renderLogs(state.data);
}

function metaLine(parent, text, cls) {
  parent.appendChild(el('span', cls || 'agd-sub', text));
}

function renderCards(data) {
  var refs = state.refs;
  if (!refs.cardBind) return;
  var telemetry = (data && data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
  var cid = state.conversationId || safeText(pick(data, ['requestedConversationId'], ''));
  var session = conversationOf(telemetry, cid) || sessionOf(telemetry, cid);
  if (!session || typeof session !== 'object') session = {};
  var binding = pick(session, ['binding'], session);
  if (!binding || typeof binding !== 'object') binding = {};
  var launcher = (data && data.launcher && typeof data.launcher === 'object') ? data.launcher : {};
  var reachable = !(data && data.bridgeReachable === false);

  /* 卡 1：会话与绑定 */
  clear(refs.cardBind.body);
  refs.cardBind.body.appendChild(el('span', 'agd-big agd-mono', shortId(cid)));
  var stateBadge;
  if (!reachable) stateBadge = badge('未连接', 'agd-b-gray');
  else if (pick(binding, ['pausedByMismatch', 'paused'], false) === true) stateBadge = badge('自动暂停', 'agd-b-amber');
  else if (pick(binding, ['enabled'], false) === true) stateBadge = badge('已启用', 'agd-b-green');
  else stateBadge = badge('未启用', 'agd-b-gray');
  refs.cardBind.body.appendChild(stateBadge);
  var character = safeText(pick(binding, ['characterName', 'character'], ''));
  var chatId = safeText(pick(binding, ['chatId', 'chat'], ''));
  refs.cardBind.body.appendChild(el('span', 'agd-sub', (character || '未绑定角色') + ' / ' + (chatId ? chatId.slice(0, 14) : '无聊天 ID')));
  var turnCount = firstNum(session, ['totalTurns']);
  if (turnCount !== null) {
    refs.cardBind.body.appendChild(el('span', 'agd-sub', '累计 ' + fmtNumber(turnCount) + ' 轮'));
  }

  /* 卡 2：模型与上下文 */
  var tokens = tokenSummaryOf(session, data);
  var summary = tokens.summary || {};
  clear(refs.cardModel.body);
  var model = safeText(pick(summary, ['model', 'modelName'], ''));
  refs.cardModel.body.appendChild(el('span', 'agd-big', model || '等待模型'));
  refs.cardModel.body.appendChild(el('span', 'agd-sub', '上下文 ' + fmtTokens(pick(summary, ['latestContextTokens', 'contextTokens'], 0))));
  refs.cardModel.body.appendChild(el('span', 'agd-sub', '缓存命中 ' + fmtRate(pick(summary, ['cacheHitRatePercent', 'cacheHitRate'], 0))));

  /* 卡 3：会话累计 Token */
  clear(refs.cardTokens.body);
  if (summary && Object.keys(summary).length > 0) {
    var steps = firstNum(summary, ['plannerSteps', 'steps']);
    var label = tokens.fallback ? '官方精确 · transcript 回补' : '官方精确';
    refs.cardTokens.body.appendChild(el('span', 'agd-sub', label));
    var line = el('span', 'agd-line');
    line.appendChild(el('span', 'agd-mono', '新增输入 ' + fmtTokens(pick(summary, ['totalInputTokens'], 0))));
    line.appendChild(el('span', 'agd-mono', '缓存命中 ' + fmtTokens(pick(summary, ['totalCacheReadTokens'], 0))));
    line.appendChild(el('span', 'agd-mono', '输出 ' + fmtTokens(pick(summary, ['totalOutputTokens'], 0))));
    refs.cardTokens.body.appendChild(line);
    if (steps !== null && steps > 1) {
      refs.cardTokens.body.appendChild(badge(steps + '步', 'agd-b-blue'));
    }
  } else {
    refs.cardTokens.body.appendChild(el('span', 'agd-sub', '等待首轮完成'));
    refs.cardTokens.body.appendChild(el('span', 'agd-big', '--'));
  }

  /* 卡 4：客户端与运行态 */
  var clients = arrayField(telemetry, ['clients', 'onlineClients']);
  var clientCount = clients.length;
  var leaderText = '无在线客户端';
  for (var ci = 0; ci < clients.length; ci++) {
    var client = clients[ci];
    if (!client || typeof client !== 'object' || client.isLeader !== true) continue;
    leaderText = client.hostKind === 'external' ? '外部浏览器' : '面板内';
    break;
  }
  var rejected = firstNum(telemetry, ['backgroundRejectedTotal', 'backgroundRejected', 'backgroundLlmRejected']) || 0;
  var turnState = safeText(pick(telemetry, ['activeTurnState'], ''));
  var turnText = turnState === 'awaiting_prompt' ? '等待生成'
    : (turnState === 'awaiting_completion' ? '等待回写' : '空闲');
  var elapsed = firstNum(telemetry, ['activeTurnElapsedMs']);
  if (elapsed !== null && turnState !== 'idle' && turnState !== '') {
    turnText += ' ' + fmtDuration(elapsed);
  }
  clear(refs.cardRuntime.body);
  refs.cardRuntime.body.appendChild(el('span', 'agd-big', clientCount + ' 客户端'));
  refs.cardRuntime.body.appendChild(el('span', 'agd-sub', '主控：' + leaderText));
  var rtLine = el('span', 'agd-line');
  rtLine.appendChild(el('span', 'agd-mono', '拦截 ' + fmtNumber(rejected)));
  rtLine.appendChild(el('span', 'agd-mono', '回合 ' + turnText));
  rtLine.appendChild(el('span', 'agd-mono', 'ST ' + (toNum(launcher.stPort) || 0)));
  refs.cardRuntime.body.appendChild(rtLine);

  if (state.error) {
    refs.cardRuntime.body.appendChild(el('span', 'agd-sub agd-err', state.error));
  }
}

function renderTurns(data) {
  var refs = state.refs;
  if (!refs.listTurns) return;
  var telemetry = (data && data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
  var cid = state.conversationId || safeText(pick(data, ['requestedConversationId'], ''));
  var session = conversationOf(telemetry, cid) || {};
  var turns = arrayField(telemetry, ['turns', 'turnDetails', 'recentTurns']);
  if (turns.length === 0) turns = arrayField(session, ['turns', 'turnDetails', 'recentTurns', 'turnLog']);
  if (state.scope !== 'all' && cid) {
    var scoped = [];
    for (var ti = 0; ti < turns.length; ti++) {
      var turnItem = turns[ti];
      if (!turnItem || typeof turnItem !== 'object') continue;
      var turnCid = String(pick(turnItem, ['conversationId', 'cid'], '') || '');
      if (!turnCid || turnCid === cid) scoped.push(turnItem);
    }
    turns = scoped;
  }
  refs.tabTurns.textContent = '回合明细 (' + turns.length + ')';
  clear(refs.listTurns);
  if (turns.length === 0) {
    refs.listTurns.appendChild(el('div', 'agd-empty', '暂无回合记录。发送一轮消息后即可看到装配 / 生成 / 回写的分段耗时。'));
    return;
  }
  var ordered = turns.slice().reverse();
  for (var i = 0; i < ordered.length; i++) {
    refs.listTurns.appendChild(buildTurn(ordered[i], i));
  }
}

function buildTurn(turn, index) {
  if (!turn || typeof turn !== 'object') turn = {};
  var key = turnKey(turn, index);
  var card = el('div', 'agd-turn');
  var top = el('div', 'agd-turn-top');
  top.appendChild(el('span', 'agd-mono', hhmmss(turnTime(turn))));
  var trigger = turnTrigger(turn);
  top.appendChild(badge(trigger[0], trigger[1]));
  var mode = turnMode(turn);
  top.appendChild(badge(mode[0], mode[1]));
  var status = turnStatus(turn);
  top.appendChild(badge(status[0], status[1]));

  var totalMs = firstNum(turn, ['totalMs', 'durationMs']);
  var prepMs = firstNum(turn, ['prepareMs']);
  var genMs = firstNum(turn, ['modelMs', 'generateMs']);
  var commitMs = firstNum(turn, ['writebackMs', 'commitMs']);
  if (totalMs === null) {
    var sum = (prepMs || 0) + (genMs || 0) + (commitMs || 0);
    totalMs = sum > 0 ? sum : null;
  }
  top.appendChild(el('span', 'agd-grow'));
  top.appendChild(el('span', 'agd-mono', totalMs === null ? '总计 --' : '总计 ' + fmtDuration(totalMs)));
  card.appendChild(top);

  /* 耗时条：装配 / 生成 / 回写 */
  var dur = el('div', 'agd-dur');
  var bar = el('span', 'agd-bar');
  var parts = [prepMs || 0, genMs || 0, commitMs || 0];
  var barSum = parts[0] + parts[1] + parts[2];
  var segs = ['agd-seg-a', 'agd-seg-b', 'agd-seg-c'];
  for (var si = 0; si < 3; si++) {
    var seg = el('i', segs[si]);
    seg.style.width = barSum > 0 ? (parts[si] / barSum * 100).toFixed(2) + '%' : '33.33%';
    bar.appendChild(seg);
  }
  dur.appendChild(bar);
  var prepText = el('span', 'agd-sub', '装配 ' + fmtDuration(prepMs || 0));
  if (prepMs !== null && prepMs > 3000) prepText.className = 'agd-sub agd-warn';
  dur.appendChild(prepText);
  dur.appendChild(el('span', 'agd-sub', '· 生成 ' + fmtDuration(genMs || 0)));
  dur.appendChild(el('span', 'agd-sub', '· 回写 ' + fmtDuration(commitMs || 0)));
  card.appendChild(dur);

  /* 精确 Token 行 */
  var usage = turnTokens(turn);
  var tokenLine = el('div', 'agd-line');
  if (usage) {
    tokenLine.appendChild(el('span', 'agd-mono', '输入 +' + fmtTokens(pick(usage, ['inputTokens', 'input'], 0))));
    tokenLine.appendChild(el('span', 'agd-mono', '缓存 ' + fmtTokens(pick(usage, ['cacheReadTokens', 'cacheRead', 'cachedTokens'], 0)) +
      ' (' + fmtRate(pick(usage, ['cacheHitRatePercent', 'cacheHitRate'], 0)) + ')'));
    tokenLine.appendChild(el('span', 'agd-mono', '输出 ' + fmtTokens(pick(usage, ['outputTokens', 'output'], 0))));
    tokenLine.appendChild(el('span', 'agd-mono', '上下文 ' + fmtTokens(pick(usage, ['latestContextTokens', 'contextTokens'], 0))));
    var usageModel = safeText(pick(usage, ['model', 'modelName'], ''));
    if (usageModel) tokenLine.appendChild(el('span', 'agd-sub', usageModel));
    var usageSteps = firstNum(usage, ['plannerSteps', 'steps']);
    if (usageSteps !== null && usageSteps > 1) tokenLine.appendChild(badge(usageSteps + '步', 'agd-b-blue'));
  } else {
    tokenLine.appendChild(el('span', 'agd-sub', '无模型记账'));
  }
  card.appendChild(tokenLine);

  /* 酒馆注入行：TurnDebugRecord 的扁平字段（无嵌套 injection 对象）。 */
  var injectLine = el('div', 'agd-line');
  var rawBytes = firstNum(turn, ['rawPromptBytes', 'rawBytes']);
  var injectedBytes = firstNum(turn, ['injectedPromptBytes', 'injectedBytes']);
  if (rawBytes !== null || injectedBytes !== null) {
    var savePercent = firstNum(turn, ['savedBytesPercent']);
    if (savePercent === null && rawBytes !== null && rawBytes > 0 && injectedBytes !== null) {
      savePercent = 100 - injectedBytes / rawBytes * 100;
    }
    injectLine.appendChild(el('span', 'agd-mono',
      '原始 ' + fmtBytes(rawBytes || 0) + ' → 注入 ' + fmtBytes(injectedBytes || 0) +
      (savePercent === null ? '' : ' (省 ' + fmtRate(savePercent) + ')')));
  }
  var systemAdded = firstNum(turn, ['addedSystemBlocks', 'systemAdded']);
  var systemSkipped = firstNum(turn, ['skippedSystemBlocks', 'systemSkipped']);
  if (systemAdded !== null || systemSkipped !== null) {
    injectLine.appendChild(el('span', 'agd-mono', 'System +' + (systemAdded || 0) + ' / 跳过 ' + (systemSkipped || 0)));
  }
  var floorBefore = firstNum(turn, ['stChatLengthBefore', 'floorBefore']);
  var floorAfter = firstNum(turn, ['stChatLengthAfter', 'floorAfter']);
  if (floorBefore !== null || floorAfter !== null) {
    injectLine.appendChild(el('span', 'agd-mono', '楼层 ' + (floorBefore || 0) + '→' + (floorAfter || 0)));
  }
  var overflowParts = firstNum(turn, ['overflowChunkCount', 'overflowSlices']);
  if (overflowParts !== null && overflowParts > 0) {
    var overflowRead = firstNum(turn, ['overflowChunksRead', 'overflowReadSlices']);
    injectLine.appendChild(el('span', 'agd-mono', '溢出 ' + overflowParts + '片' +
      (overflowRead === null ? '' : ' (已读 ' + overflowRead + ')')));
  }
  if (injectLine.childNodes.length > 0) card.appendChild(injectLine);

  /* 展开详细字段对照 */
  var detail = el('div', 'agd-det');
  detail.hidden = state.expanded[key] !== true;
  var pre = el('pre', 'agd-pre');
  var dump;
  try {
    dump = JSON.stringify({
      triggerSource: pick(turn, ['triggerSource'], trigger[0]),
      mode: pick(turn, ['mode'], mode[0]),
      outcome: pick(turn, ['outcome'], status[0]),
      totalMs: totalMs,
      prepareMs: prepMs,
      modelMs: genMs,
      writebackMs: commitMs,
      rawPromptBytes: rawBytes,
      injectedPromptBytes: injectedBytes,
      savedBytesPercent: firstNum(turn, ['savedBytesPercent']),
      addedSystemBlocks: systemAdded,
      skippedSystemBlocks: systemSkipped,
      overflowChunkCount: overflowParts,
      overflowChunksRead: firstNum(turn, ['overflowChunksRead']),
      stChatLengthBefore: floorBefore,
      stChatLengthAfter: floorAfter,
      tokenUsage: usage
    }, null, 2);
  } catch (err) {
    dump = String(err);
  }
  pre.textContent = dump;
  detail.appendChild(pre);
  card.appendChild(detail);

  var toggle = el('button', 'agd-btn', state.expanded[key] ? '收起详情' : '展开详情');
  toggle.type = 'button';
  toggle.style.marginTop = '8px';
  toggle.onclick = function () {
    state.expanded[key] = !state.expanded[key];
    detail.hidden = state.expanded[key] !== true;
    toggle.textContent = state.expanded[key] ? '收起详情' : '展开详情';
  };
  card.appendChild(toggle);
  return card;
}

function eventLevel(event) {
  var raw = String(pick(event, ['level', 'severity', 'lvl'], 'INFO')).toUpperCase();
  if (raw.indexOf('ERR') >= 0 || raw.indexOf('FATAL') >= 0) return 'ERROR';
  if (raw.indexOf('WARN') >= 0) return 'WARN';
  return 'INFO';
}

function eventCategory(event) {
  var raw = String(pick(event, ['category', 'kind', 'type', 'channel'], '')).toLowerCase();
  var name = String(pick(event, ['event', 'name'], '')).toUpperCase();
  if (name.indexOf('BACKGROUND_LLM_REJECTED') >= 0) return ['门禁拦截', 'agd-b-red'];
  if (name.indexOf('REJECT') >= 0 || raw.indexOf('gate') >= 0) return ['门禁拦截', 'agd-b-red'];
  if (raw.indexOf('bind') >= 0 || name.indexOf('BIND') >= 0 || raw.indexOf('pause') >= 0) return ['绑定', 'agd-b-green'];
  if (raw.indexOf('client') >= 0 || name.indexOf('CLIENT') >= 0 || name.indexOf('LEADER') >= 0) return ['客户端', 'agd-b-blue'];
  if (raw.indexOf('command') >= 0 || name.indexOf('COMMAND') >= 0) return ['指令', 'agd-b-purple'];
  if (raw.indexOf('overflow') >= 0 || name.indexOf('OVERFLOW') >= 0) return ['溢出', 'agd-b-amber'];
  return ['回合', 'agd-b-gray'];
}

function renderEvents(data) {
  var refs = state.refs;
  if (!refs.listEvents) return;
  var telemetry = (data && data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
  var cid = state.conversationId || safeText(pick(data, ['requestedConversationId'], ''));
  var session = conversationOf(telemetry, cid) || {};
  var events = arrayField(telemetry, ['events', 'bridgeEvents', 'eventStream']);
  if (events.length === 0) events = arrayField(session, ['events', 'bridgeEvents', 'eventStream']);
  if (state.scope !== 'all' && cid) {
    var scopedEvents = [];
    for (var ei = 0; ei < events.length; ei++) {
      var evItem = events[ei];
      if (!evItem || typeof evItem !== 'object') continue;
      var evCid = String(pick(evItem, ['conversationId', 'cid'], '') || '');
      if (!evCid || evCid === cid) scopedEvents.push(evItem);
    }
    events = scopedEvents;
  }
  refs.tabEvents.textContent = '事件流 (' + events.length + ')';

  var keyword = state.eventKeyword.trim().toLowerCase();
  var filtered = [];
  for (var i = 0; i < events.length; i++) {
    var event = events[i];
    if (!event || typeof event !== 'object') continue;
    var level = eventLevel(event);
    if (state.level !== 'all' && level !== state.level) continue;
    if (keyword) {
      var haystack = (safeText(pick(event, ['event', 'name'], '')) + ' ' +
        safeText(pick(event, ['summary', 'message'], '')) + ' ' +
        safeText(pick(event, ['details'], ''))).toLowerCase();
      if (haystack.indexOf(keyword) < 0) continue;
    }
    filtered.push(event);
  }

  clear(refs.listEvents);
  if (filtered.length === 0) {
    refs.listEvents.appendChild(el('div', 'agd-empty', events.length === 0
      ? '暂无桥接事件。门禁拦截、绑定/暂停/清理、主控变更与指令都会实时出现在这里。'
      : '没有符合当前过滤条件的事件。'));
    return;
  }
  var ordered = filtered.slice().reverse();
  for (var j = 0; j < ordered.length; j++) {
    refs.listEvents.appendChild(buildEvent(ordered[j]));
  }
}

function isRejectedEvent(event) {
  return String(pick(event, ['event', 'name'], '')).toUpperCase().indexOf('BACKGROUND_LLM_REJECTED') >= 0;
}

function buildEvent(event) {
  var name = safeText(pick(event, ['event', 'name'], 'UNKNOWN'));
  var level = eventLevel(event);
  var row = el('div', 'agd-ev' + (isRejectedEvent(event) ? ' hot' : ''));
  row.appendChild(el('span', 'agd-ev-time agd-mono', hhmmss(pick(event, ['at', 'time', 'timestamp', 'ts'], ''))));
  var levelCls = level === 'ERROR' ? 'agd-b-red' : (level === 'WARN' ? 'agd-b-amber' : 'agd-b-blue');
  row.appendChild(badge(level, levelCls));
  var category = eventCategory(event);
  row.appendChild(badge(category[0], category[1]));

  var main = el('div', 'agd-grow');
  main.appendChild(el('span', 'agd-ev-name', name));
  var summaryText = safeText(pick(event, ['summary', 'message', 'detail'], ''));
  if (summaryText) {
    main.appendChild(el('span', 'agd-ev-sum', ' ' + oneLine(summaryText).slice(0, 240)));
  }
  var pairs = sanitizeDetails(pick(event, ['details', 'meta', 'data'], null));
  if (pairs.length > 0) {
    var box = el('div', 'agd-kvbox');
    for (var i = 0; i < pairs.length; i++) {
      var pair = el('span', 'agd-kvpair');
      pair.appendChild(el('span', null, pairs[i][0] + ': '));
      pair.appendChild(el('b', null, pairs[i][1]));
      box.appendChild(pair);
    }
    main.appendChild(box);
  }
  row.appendChild(main);
  return row;
}

function renderLogs(data, forceScroll) {
  var refs = state.refs;
  if (!refs.term) return;
  var rawLog = (data && data.rawLog && typeof data.rawLog === 'object') ? data.rawLog : {};
  var lines = Array.isArray(rawLog.lines) ? rawLog.lines : [];
  refs.tabLogs.textContent = '原始日志 (' + lines.length + '行)';
  var keyword = state.logKeyword.trim().toLowerCase();
  var filtered = [];
  for (var i = 0; i < lines.length; i++) {
    var line = safeText(lines[i]);
    if (keyword && line.toLowerCase().indexOf(keyword) < 0) continue;
    filtered.push(line);
  }

  var joined = state.newestTop ? filtered.slice().reverse().join(LF) : filtered.join(LF);
  var term = refs.term;
  /* 更新前先判定用户是否还在底部，避免把正在往上翻历史的用户强行拉走。 */
  var nearBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 40;
  var emptyText = (lines.length === 0 && state.rawLogSinceByte > 0)
    ? '已清空当前日志视图，等待新日志写入…（点击上方「显示历史」可查看完整记录）'
    : '暂无 launcher.log 内容。';
  term.textContent = joined || (lines.length === 0 ? emptyText : '没有匹配的日志行。');
  refs.logMeta.textContent = (rawLog.path ? safeText(rawLog.path) : '') +
    (rawLog.truncated ? ' · 已截断' : '') +
    (rawLog.totalBytes ? ' · ' + fmtBytes(rawLog.totalBytes) : '') +
    (state.rawLogSinceByte > 0 ? ' · 仅显示清屏后新增' : '');
  syncHistoryButton();

  if (state.newestTop) {
    /* 最新在顶：只有切换顺序按钮时才滚回顶部，后台更新绝不打断阅读。 */
    if (forceScroll === true) term.scrollTop = 0;
  } else if (forceScroll === true || nearBottom || state.lastLogRender !== true) {
    term.scrollTop = term.scrollHeight;
  }
  state.lastLogRender = true;
}

/* ---------------- 报告 / 清空 ---------------- */

var TURN_TIME_KEYS = ['at', 'time', 'timestamp', 'startedAt', 'createdAt', 'ts'];
var EVENT_TIME_KEYS = ['at', 'time', 'timestamp', 'ts'];

/* 读取一条记录的毫秒时间戳；无法解析时返回 null。 */
function timeOf(item, keys) {
  var raw = pick(item, keys, null);
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 100000000000 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    var parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/* 判定数组是否「最新在前」：无时间戳时按 Bridge 契约（倒序最新在前）处理。 */
function isNewestFirst(list, keys) {
  if (!Array.isArray(list) || list.length < 2) return true;
  var headTime = null;
  var tailTime = null;
  for (var i = 0; i < list.length; i++) {
    var headValue = timeOf(list[i], keys);
    if (headValue !== null) { headTime = headValue; break; }
  }
  for (var j = list.length - 1; j >= 0; j--) {
    var tailValue = timeOf(list[j], keys);
    if (tailValue !== null) { tailTime = tailValue; break; }
  }
  if (headTime === null || tailTime === null) return true;
  return headTime >= tailTime;
}

/**
 * 取「最新 limit 条」并按自旧到新返回。
 *
 * Bridge 的 turns / events 均为倒序最新在前，旧实现用 slice(-N) 反而取到最旧的记录。
 * 这里先按时间戳判定真实方向，再统一取最新 N 条，正序 / 倒序入参都不会取错。
 */
function latestItems(list, limit, keys) {
  if (!Array.isArray(list) || list.length === 0 || limit <= 0) return [];
  var head = isNewestFirst(list, keys) ? list : list.slice().reverse();
  return head.slice(0, limit).reverse();
}

function buildReport() {
  var data = state.data || {};
  var telemetry = (data.telemetry && typeof data.telemetry === 'object') ? data.telemetry : {};
  var cid = state.conversationId || safeText(pick(data, ['requestedConversationId'], ''));
  var session = conversationOf(telemetry, cid) || sessionOf(telemetry, cid) || {};
  var launcher = (data.launcher && typeof data.launcher === 'object') ? data.launcher : {};
  var tokens = tokenSummaryOf(session, data);
  var summary = tokens.summary || {};
  var turns = arrayField(telemetry, ['turns', 'turnDetails', 'recentTurns']);
  if (turns.length === 0) turns = arrayField(session, ['turns', 'turnDetails', 'recentTurns']);
  if (cid) {
    turns = turns.filter(function (item) {
      var itemCid = String(pick(item, ['conversationId', 'cid'], '') || '');
      return !itemCid || itemCid === cid;
    });
  }
  var events = arrayField(telemetry, ['events', 'bridgeEvents', 'eventStream']);
  if (events.length === 0) events = arrayField(session, ['events', 'bridgeEvents', 'eventStream']);
  if (cid) {
    events = events.filter(function (item) {
      var itemCid = String(pick(item, ['conversationId', 'cid'], '') || '');
      return !itemCid || itemCid === cid;
    });
  }
  var rawLog = (data.rawLog && typeof data.rawLog === 'object') ? data.rawLog : {};
  var logLines = Array.isArray(rawLog.lines) ? rawLog.lines : [];
  var binding = pick(session, ['binding'], session);
  if (!binding || typeof binding !== 'object') binding = {};

  var lines = [];
  lines.push('# AGY Tavern 调试报告');
  lines.push('');
  lines.push('- 生成时间: ' + new Date().toISOString());
  lines.push('- 会话: ' + (cid ? shortId(cid) : '(全部)'));
  lines.push('- 桥接可达: ' + (data.bridgeReachable === false ? '否' : '是'));
  if (data.bridgeError) lines.push('- 桥接错误: ' + oneLine(data.bridgeError).slice(0, 160));
  lines.push('- Launcher 状态: ' + safeText(launcher.state || 'unknown'));
  lines.push('- ST 就绪: ' + (launcher.stReady === true ? '是' : '否'));
  lines.push('- ST 端口: ' + (toNum(launcher.stPort) || 0));
  lines.push('- 绑定: ' + (pick(binding, ['enabled'], false) === true ? '已启用' : '未启用') +
    (pick(binding, ['pausedByMismatch'], false) === true ? '（自动暂停）' : ''));
  lines.push('- 在线客户端: ' + arrayField(telemetry, ['clients']).length +
    ' / 门禁拦截: ' + fmtNumber(firstNum(telemetry, ['backgroundRejectedTotal']) || 0) +
    ' / 活跃回合: ' + safeText(pick(telemetry, ['activeTurnState'], 'idle')));
  lines.push('');
  lines.push('## Token 汇总（官方精确）');
  if (summary && Object.keys(summary).length > 0) {
    lines.push('- 来源: ' + (tokens.fallback ? 'transcript 回补' : safeText(summary.source || 'bridge')));
    lines.push('- 模型: ' + safeText(pick(summary, ['model'], '(未知)')));
    lines.push('- 上下文: ' + fmtTokens(pick(summary, ['latestContextTokens'], 0)));
    lines.push('- 缓存命中率: ' + fmtRate(pick(summary, ['cacheHitRatePercent'], 0)));
    lines.push('- 累计输入: ' + fmtNumber(pick(summary, ['totalInputTokens'], 0)) +
      ' / 缓存命中: ' + fmtNumber(pick(summary, ['totalCacheReadTokens'], 0)) +
      ' / 输出: ' + fmtNumber(pick(summary, ['totalOutputTokens'], 0)));
    lines.push('- 步数: ' + fmtNumber(pick(summary, ['plannerSteps'], 0)));
  } else {
    lines.push('- 等待首轮完成');
  }
  lines.push('');
  lines.push('## 最近 10 轮明细');
  if (turns.length === 0) lines.push('- 暂无回合');
  var recentTurns = latestItems(turns, 10, TURN_TIME_KEYS);
  for (var i = 0; i < recentTurns.length; i++) {
    var turn = recentTurns[i] || {};
    var trigger = turnTrigger(turn);
    var mode = turnMode(turn);
    var status = turnStatus(turn);
    var usage = turnTokens(turn) || {};
    lines.push('- ' + hhmmss(turnTime(turn)) + ' ' + trigger[0] + ' ' + mode[0] + ' ' + status[0] +
      ' · 总计 ' + fmtDuration(firstNum(turn, ['totalMs', 'durationMs']) || 0) +
      '（装配 ' + fmtDuration(firstNum(turn, ['prepareMs']) || 0) +
      ' / 生成 ' + fmtDuration(firstNum(turn, ['modelMs', 'generateMs']) || 0) +
      ' / 回写 ' + fmtDuration(firstNum(turn, ['writebackMs', 'commitMs']) || 0) + '）' +
      ' · 输入 +' + fmtTokens(pick(usage, ['inputTokens'], 0)) +
      ' · 缓存 ' + fmtTokens(pick(usage, ['cacheReadTokens'], 0)) +
      ' (' + fmtRate(pick(usage, ['cacheHitRatePercent'], 0)) + ')' +
      ' · 输出 ' + fmtTokens(pick(usage, ['outputTokens'], 0)));
  }
  lines.push('');
  lines.push('## 最近 20 条事件');
  if (events.length === 0) lines.push('- 暂无事件');
  var recentEvents = latestItems(events, 20, EVENT_TIME_KEYS);
  for (var j = 0; j < recentEvents.length; j++) {
    var event = recentEvents[j] || {};
    var category = eventCategory(event);
    lines.push('- ' + hhmmss(pick(event, ['at', 'time', 'timestamp'], '')) + ' ' +
      eventLevel(event) + ' [' + category[0] + '] ' +
      safeText(pick(event, ['event', 'name'], 'UNKNOWN')) + ' ' +
      oneLine(safeText(pick(event, ['summary', 'message'], ''))).slice(0, 160));
  }
  lines.push('');
  lines.push('## launcher.log 尾部（最近 20 行）');
  var tail = logLines.slice(-20);
  for (var k = 0; k < tail.length; k++) lines.push('- ' + oneLine(safeText(tail[k])).slice(0, 220));
  if (tail.length === 0) lines.push('- 暂无日志');
  return lines.join(LF);
}

function copyReport(button) {
  var text = buildReport();
  var done = function () {
    button.textContent = '已复制';
    button.className = 'agd-btn ok';
    setTimeout(function () {
      button.textContent = '复制报告';
      button.className = 'agd-btn';
    }, 1400);
  };
  var fallback = function () {
    var area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); } catch (err) { /* 忽略 */ }
    document.body.removeChild(area);
    done();
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
      return;
    }
  } catch (err) { /* 回退 */ }
  fallback();
}

/* 浅拷贝记录，供乐观清屏时构造替换对象（绝不就地修改后端返回体）。 */
function copyRecord(source) {
  var out = {};
  if (!source || typeof source !== 'object') return out;
  var keys = Object.keys(source);
  for (var i = 0; i < keys.length; i++) out[keys[i]] = source[keys[i]];
  return out;
}

/* 清掉会话条目里内嵌的 turns / events。 */
function stripLogItems(list) {
  if (!Array.isArray(list)) return list;
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item !== 'object') { out.push(item); continue; }
    var copy = copyRecord(item);
    if (Array.isArray(copy.turns)) copy.turns = [];
    if (Array.isArray(copy.events)) copy.events = [];
    out.push(copy);
  }
  return out;
}

/* 乐观清屏：立即清空三页展示，不等后端返回，也绝不删除磁盘 launcher.log。 */
function clearLocalBuffers() {
  state.revision = '';
  var data = state.data;
  if (!data || typeof data !== 'object') {
    state.data = { ok: true, telemetry: { turns: [], events: [] }, rawLog: { lines: [] } };
    return;
  }
  var next = copyRecord(data);
  var telemetry = copyRecord(data.telemetry);
  telemetry.turns = [];
  telemetry.events = [];
  telemetry.conversations = stripLogItems(telemetry.conversations);
  telemetry.sessions = stripLogItems(telemetry.sessions);
  next.telemetry = telemetry;
  var rawLog = copyRecord(data.rawLog);
  rawLog.lines = [];
  next.rawLog = rawLog;
  state.data = next;
}

/* 恢复完整磁盘尾部日志：清掉清屏基线并强制刷新。 */
function showLogHistory() {
  state.rawLogSinceByte = 0;
  state.adoptLogBaseline = false;
  state.revision = '';
  syncHistoryButton();
  refresh();
}

/**
 * 三页统一清屏：回合明细 + 事件流 + 原始日志。
 *
 * 1. 先把当前 launcher.log 字节数记为增量基线（磁盘文件绝不删除）；
 * 2. 立即乐观清空三页并重置状态指纹；
 * 3. 清空 Bridge 内存缓冲，成功后按新基线强制拉取一次。
 */
function clearBuffers(button) {
  button.disabled = true;
  var baseline = 0;
  if (state.data && state.data.rawLog && typeof state.data.rawLog === 'object') {
    baseline = Math.floor(toNum(state.data.rawLog.totalBytes));
  }
  state.rawLogSinceByte = baseline > 0 ? baseline : 0;
  /* 清屏时还没拿到过文件大小：等下一次响应再用 rawLog.totalBytes 补设基线。 */
  state.adoptLogBaseline = state.rawLogSinceByte <= 0;
  clearLocalBuffers();
  syncHistoryButton();
  renderAll();
  var restore = function (label) {
    button.textContent = label;
    setTimeout(function () {
      button.textContent = '清空';
      button.disabled = false;
    }, 1200);
  };
  var fetchFn =
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch
      : fetch;
  fetchFn('/_launcher/debug-clear', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (json) {
      restore(json && json.cleared ? '已清空' : '已尝试');
      refresh();
    })
    .catch(function () {
      restore('失败');
      refresh();
    });
}

/* ---------------- 对外 API ---------------- */

function openDebugDrawer(options) {
  var opts = options && typeof options === 'object' ? options : {};
  var cid = typeof opts.conversationId === 'string' ? opts.conversationId : '';
  if (!cid) {
    try {
      cid = new URLSearchParams(window.location.search || '').get('conversationId') || '';
    } catch (err) {
      cid = '';
    }
  }
  state.conversationId = cid || '';
  /* 向后兼容旧调用：autoRefresh:false 等价于暂停实时更新。 */
  if (opts.autoRefresh === false) {
    state.live = false;
  } else if (opts.autoRefresh === true) {
    state.live = true;
  }
  ensureShell();
  syncLive();
  syncHistoryButton();
  state.root.hidden = false;
  state.open = true;
  syncScope();
  setTab(state.activeTab);
  renderAll();
  refresh();
  startTimer();
  return state.root;
}

function closeDebugDrawer() {
  stopTimer();
  state.pendingFull = false;
  state.open = false;
  state.lastLogRender = false;
  if (state.root) state.root.hidden = true;
}

function toggleDebugDrawer(options) {
  if (state.open) {
    closeDebugDrawer();
    return false;
  }
  openDebugDrawer(options);
  return true;
}

if (typeof document !== 'undefined' && !window.__agyDebugKeyBound) {
  window.__agyDebugKeyBound = true;
  document.addEventListener('keydown', function (event) {
    if (!state.open) return;
    if (event.key === 'Escape' || event.key === 'Esc') {
      event.preventDefault();
      closeDebugDrawer();
    }
  });
}

/* 对外 API 出口：两种包装（ES Module / 经典脚本）都从这里取同一份实现。 */
globalThis.__agyDebugApi = {
  toggleDebugDrawer: toggleDebugDrawer,
  openDebugDrawer: openDebugDrawer,
  closeDebugDrawer: closeDebugDrawer,
  /* 排障 / 单测入口：纯函数，绝不影响抽屉渲染行为。 */
  sanitizeDetails: sanitizeDetails,
  refreshState: state
};
`;

/* ------------------------------------------------------------------ *
 * 两种包装：共享同一份主体，杜绝双份代码漂移
 * ------------------------------------------------------------------ */

/** 统一出口：把主体登记的 API 暴露成宿主可读的全局名。 */
const DEBUG_UI_API_TAIL = [
  'var __api = globalThis.__agyDebugApi;',
  'globalThis.__agyDebugUi = __api;',
  'if (typeof window !== "undefined") window.__agyDebugUi = __api;',
  'globalThis.__agyDebugSanitizeDetails = __api.sanitizeDetails;',
  'globalThis.__agyDebugState = __api.refreshState;',
].join('\n');

function buildDebugUiSource(header: string, apiPrologue: string): string {
  return ['/* ' + header + ' */', apiPrologue, DEBUG_UI_BODY_SOURCE, DEBUG_UI_API_TAIL, ''].join('\n');
}

/** ES Module 版的导出收尾：主体被 IIFE 包裹，此处只做别名导出，绝不与内部 function 重名。 */
const DEBUG_UI_MODULE_EXPORTS = [
  'export const toggleDebugDrawer = __agyDebug.toggleDebugDrawer;',
  'export const openDebugDrawer = __agyDebug.openDebugDrawer;',
  'export const closeDebugDrawer = __agyDebug.closeDebugDrawer;',
].join('\n');

/** ES Module 版在模块顶层声明转发变量，由主体 IIFE 结束时赋值。 */
const DEBUG_UI_MODULE_PRELUDE = 'var __agyDebug;';

/* 下方两个常量的实参必须保持单行，包装格式才不会引入多余空白。 */

/**
 * ES Module 版抽屉源码（`<script type="module">` / 动态 `import()`）。
 *
 * 主体被 IIFE 包进函数作用域，因此内部的 `openDebugDrawer` 等函数名
 * 不会与末尾的 `export const` 同名绑定冲突。
 *
 * 仅在宿主允许 ES Module 时可用；Electron `plugin://` 会直接拒绝，
 * 因此壳页默认走 {@link DEBUG_UI_SCRIPT_SOURCE}。
 */
export const DEBUG_UI_MODULE_SOURCE = buildDebugUiSource(
  'AGY Tavern 调试日志 — 懒加载 ES Module（由 Launcher 动态下发）',
  DEBUG_UI_MODULE_PRELUDE + '\n(function () {',
) + '__agyDebug = globalThis.__agyDebugApi;\n})();\n' + DEBUG_UI_MODULE_EXPORTS + '\n';

/**
 * 经典脚本版抽屉源码（`<script src="/_launcher/debug-ui.js">`，**绝不带** `type="module"`）。
 *
 * Electron `plugin://` 协议原生拒绝一切 ES Module，但经典脚本可正常加载执行；
 * 本包装零 `import` / `export`，执行后把三个 API 挂到
 * `window.__agyDebugUi` / `globalThis.__agyDebugUi`，供壳页直接调用。
 */
export const DEBUG_UI_SCRIPT_SOURCE = buildDebugUiSource(
  'AGY Tavern 调试日志 — 经典脚本（由 Launcher 动态下发）',
  "(function () {'use strict';",
) + '})();\n';

