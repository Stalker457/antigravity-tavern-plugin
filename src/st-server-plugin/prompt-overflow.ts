/**
 * Prompt 46KB 截断防护：精确 UTF-8 字节预算 + 严格原顺序前缀内联 + 顺序分片落盘。
 *
 * 背景（Step 14-Fix8 / 顺序重排）：
 * - Antigravity 宿主会把 `PreInvocation` Hook 返回的 `systemMessage` 在约
 *   46,080 UTF-8 字节处**硬截断尾部**，导致大型世界书 + 预设（如 `图灵 4A`）
 *   后半段的 `<成文设定>`、`<面板规则 · 四选一>`、`<choices>`、`<build>`
 *   被整段砍掉；
 * - 本模块把最终注入的 `systemMessage` 严格收敛到 `<= 40,000` 字节：
 *   1. 未超限：原样返回，0 文件写入、0 目录创建；
 *   2. 超限：从原文索引 `0` 开始切出内联前缀（`prefixText`），
 *      其余内容 `remainderText = systemMessage.slice(prefixEndIdx)` 严格按
 *      原文先后顺序无损切分为 `chunk-1..N`，最后一片一直延续到原文最后一行；
 *      前缀之后紧跟 `<tavern_prompt_overflow>` 顺序读取指引。
 *
 * 硬约束：
 * - 全部字节计量必须使用 `Buffer.byteLength(str, 'utf8')`（中文 1 字符 = 3 字节），
 *   绝不用 `str.length` 估算；
 * - `prefixText + remainderText === systemMessage`，且
 *   `chunkBodies.join('') === remainderText`，一字不丢、顺序 100% 原样；
 * - 分片文件严格低于 AGY `read_file` 单次 800 行 / 46,080 字节限制，
 *   保证每个分片一次 `read_file` 就能 100% 读完；
 * - 只写 `<pluginDataDir>/prompt-overflow/<safeConvId>/` 一层目录，
 *   绝不触碰 `runtime.json` / `bridge-state.json` / `sillytavern/`；
 * - 分片路径 / 文件名契约与 `src/hooks/pre-tool-use.ts` 白名单 100% 对齐：
 *   `turn-<safeToken>-chunk-<i>.md`；
 * - 依赖纯度：只允许 `node:fs` / `node:path`（`dist/st-server-plugin/index.mjs`
 *   只允许导入 Node 内置模块）。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 最终内联 `systemMessage` 的字节上限（严格 < AGY 46,080 字节硬限）。 */
export const DEFAULT_MAX_INLINE_BYTES = 40_000;

/**
 * 历史兼容常量：旧策略的「开头保活预算」。
 *
 * 新策略改为严格原顺序前缀内联，该常量本身不再参与预算计算；保留导出仅为
 * 兼容既有调用方 / 测试对模块 API 的引用。
 */
export const DEFAULT_HEAD_BUDGET_BYTES = 4_500;

/**
 * 历史兼容常量：旧策略的「尾部保活预算」。
 *
 * 新策略不再做尾部内联（尾部内容全部落在最后一个分片里），该常量仅为兼容
 * 既有引用而保留。
 */
export const DEFAULT_TAIL_BUDGET_BYTES = 26_000;

/**
 * 单个分片**文件整体**（顶部注释头 + 正文）的字节上限。
 *
 * 取 42,000 而非贴着 46,080：为 `read_file` 的行号前缀（`${lineNo}: `，
 * 720 行最坏 3,600 字节）与宿主外壳留出余量，绝不触碰截断线。
 */
export const DEFAULT_CHUNK_MAX_BYTES = 42_000;

/** 单个分片**文件整体**的行数上限（严格 < `read_file` 800 行）。 */
export const DEFAULT_CHUNK_MAX_LINES = 720;

/** 中性溢出根目录名：`ctx-cache`（不含插件名或 tavern 字样）。 */
export const PROMPT_OVERFLOW_DIR_NAME = 'ctx-cache';

/** 内联分片读取指引的中性 Markdown 标题（已去 XML 指纹）。 */
export const OVERFLOW_NOTICE_TAG = '### Additional Context';

/** AGY `read_file` 单次真实硬限（仅用于文案说明，绝不作为切分上限）。 */
export const AGY_READ_FILE_LIMIT_BYTES = 46_080;

/** 分片文件顶部元信息行数（1 行极短注释 + 1 行空行，计入文件总行数）。 */
const CHUNK_HEADER_LINES = 2;

/**
 * 分片文件字节 / 行数的内部安全天花板（宿主 `read_file` 硬限）。
 *
 * 即便调用方显式传入更大的 `chunkMaxBytes` / `chunkMaxLines`（测试或异常
 * 配置），也必须夹到该天花板以内，保证「注释头 + 正文」永远读得完。
 */
const CHUNK_SAFE_MAX_BYTES = 44_000;
const CHUNK_SAFE_MAX_LINES = 760;

/** 预算收缩的最大迭代轮数（正常场景第一轮即通过）。 */
const BUDGET_FIT_ATTEMPTS = 12;

/** 预算增长的附加轮数（把前缀尽量撑到字节上限，正常场景 1 轮即收敛）。 */
const BUDGET_GROW_ATTEMPTS = 6;

/** 分片数超过该阈值时，增长阶段只做 1 次试算（保护性能，避免 O(片数²)）。 */
const GROW_SINGLE_SHOT_CHUNK_THRESHOLD = 1_000;

/**
 * 初次估算的指引块预留字节。
 *
 * 前缀预算初值取 `maxInlineBytes - 该值`，再按真实指引块大小迭代收缩。
 * 指引文案精简后 `full` 模式（含 4 条绝对路径）仅约 1.1 KB，预留 2,048 字节
 * 足以让首轮估算直接落在 37,952 字节附近，收缩迭代几乎一次都不触发。
 */
const INITIAL_NOTICE_RESERVE_BYTES = 2_048;

/** 每轮预算收缩的固定安全余量。 */
const BUDGET_STEP_MARGIN_BYTES = 256;

/** 增长前缀的最小剩余空间（不足则不增长）。 */
const MIN_PREFIX_GROW_ROOM_BYTES = 64;

/**
 * 会话子目录名清洗（Worker 1 / Worker 2 共用契约，逐字稳定）。
 *
 * 只保留 `[a-zA-Z0-9_-]`，其余一律替换为 `_`；空串回退 `default`。
 */
export function sanitizeConversationDir(conversationId: string): string {
  const cleaned = String(conversationId ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'default';
}

/**
 * 显式传入的 `chunkToken` 清洗：只保留文件名安全字符，最多 40 位。
 *
 * 超过 40 位时改用固定前缀摘要，保证文件名长度可预测（超长文件名在
 * Windows 上极易触发 MAX_PATH 失败）。空串回退 {@link sanitizeTurnToken}。
 */
function sanitizeChunkToken(value: string): string {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
  if (cleaned) return cleaned;
  return sanitizeTurnToken('');
}

/**
 * 分片文件名 token 清洗（默认由 `turnToken` 推导）：只保留 `[a-zA-Z0-9_-]`，
 * 最多 16 位。
 *
 * 空串（turnToken 缺失 / 全是非法字符）时用 base36 时间戳兜底，
 * 保证同一会话的多轮分片文件名不会互相覆盖。
 */
export function sanitizeTurnToken(turnToken: string): string {
  const cleaned = String(turnToken ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 16);
  if (cleaned) return cleaned;
  const fallback = Date.now().toString(36).replace(/[^a-z0-9]/g, '').slice(0, 16);
  return fallback || 'turn';
}

/**
 * 单个待落盘分片（`deferDiskWrite: true` 时由外部调用方在 AGY 宿主机写入）。
 *
 * `fileName` 与 `content` 的契约与 ST 本机落盘分支逐字节一致：文件名严格匹配
 * `turn-<safeToken>-chunk-<n>.md`，内容为「顶部元信息注释头 + 正文」。
 */
export interface OverflowChunkFile {
  /** 严格匹配 `turn-<safeToken>-chunk-<n>.md` 的单层文件名。 */
  fileName: string;
  /** 写入分片文件的完整内容（含顶部元信息注释头与正文）。 */
  content: string;
}

/* ------------------------------------------------------------------ *
 * 路径视角与容器等价判定（供容器解耦 / Wave 2 Coordinator 复用）
 * ------------------------------------------------------------------ */

/** 末尾路径分隔符（`/` 与 `\\` 都会被剥掉）。 */
const TRAILING_SEPARATOR_RE = /[/\\]+$/;

/** 形如 Windows 盘符路径的归一化前缀（`C:/`）。 */
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:\//;

/** 该路径是否以 POSIX 根 `/` 开头（即 AGY / Linux 宿主机视角）。 */
function isPosixAbsolutePath(value: string): boolean {
  return value.startsWith('/');
}

/** 该路径是否是 Windows 盘符绝对路径（`C:\\...` / `C:/...`）。 */
function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value);
}

/**
 * 面向目标宿主的路径拼接：绝不把一个平台的路径风格混入另一个平台。
 *
 * - POSIX 绝对路径（`/` 开头）→ 一律 `path.posix.join`：即便当前 Node 进程
 *   运行在 Windows 上，也绝不产生反斜杠；
 * - Windows 盘符路径（`C:\\...` / `C:/`）→ 保持 `path.win32` 原有行为；
 * - 其它（相对路径）→ 使用本机平台语义，与既有 `path.join` 行为一致。
 */
function joinHostPath(targetDir: string, ...segments: string[]): string {
  const base = String(targetDir ?? '');
  const parts = segments.map((segment) => String(segment ?? ''));
  if (isPosixAbsolutePath(base)) return path.posix.join(base, ...parts);
  if (isWindowsDrivePath(base)) return path.win32.join(base, ...parts);
  return path.join(base, ...parts);
}

/** 分片路径的原生展示 / 读取口径（Windows 上把 `/` 折叠为 `\\`）。 */
function nativeHostPath(value: string): string {
  return process.platform === 'win32' ? path.win32.normalize(value) : value;
}

/**
 * 跨平台取末段文件名：`/` 与 `\\` 都识别。
 *
 * 指引块降级到「仅文件名」列举时使用，保证 POSIX 宿主路径在 Windows 进程里
 * 也不会被 `path.basename`（只认 `\\`）误判成整条路径。
 */
function basenameOfHostPath(value: string): string {
  const text = String(value ?? '').replace(/[\\/]+$/, '');
  const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  return index >= 0 ? text.slice(index + 1) : text;
}

/**
 * 轻量路径对比纯函数：两侧 PLUGIN_DATA 是否指向同一个插件数据目录。
 *
 * 规则：去除首尾空白与末尾 `/` / `\\`，把 `\\` 归一化为 `/` 后比较；
 * 任一侧看起来像 Windows 盘符路径（`/^[a-zA-Z]:\//`）则忽略大小写，否则
 * 大小写敏感；任一为空（缺省）返回 `true`（缺省不触发跨容器模式）。
 */
export function arePluginDataDirsEquivalent(
  a: string | undefined,
  b: string | undefined,
): boolean {
  const left = normalizePluginDataDirForCompare(a);
  const right = normalizePluginDataDirForCompare(b);
  if (left === null || right === null) return true;
  if (WINDOWS_DRIVE_PREFIX_RE.test(left) || WINDOWS_DRIVE_PREFIX_RE.test(right)) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

/** 归一化用于比较的目录串；空值返回 `null`。 */
function normalizePluginDataDirForCompare(value: string | undefined): string | null {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
  const trimmed = text.replace(TRAILING_SEPARATOR_RE, '');
  return trimmed.length > 0 ? trimmed : null;
}

/** {@link applyPromptOverflowIfNeeded} 的入参。 */
export interface PromptOverflowInput {
  /** 酒馆本轮装配出的最终系统提示词。 */
  systemMessage: string;
  /** `<PLUGIN_DATA>`（ST 本机写盘目录）。 */
  pluginDataDir: string;
  /**
   * 可选：宿主机视角的数据目录路径（用于构造指引块路径）。
   */
  targetPluginDataDir?: string;
  /**
   * 可选：宿主机中性溢出缓存根目录（如 `/tmp/ctx-cache` 或用户配置目录）。
   *
   * 传入时直接拼接 `<targetOverflowBaseDir>/<safeConvId>`，不再额外嵌套
   * `ctx-cache` 子目录；缺省时回退到 `<effectiveTargetDir>/ctx-cache/<safeConvId>`。
   */
  targetOverflowBaseDir?: string;
  /**
   * 可选，默认 `false`。
   *
   * 为 `true` 时**不在 ST 本机写磁盘 / 不创建目录**，而是把全部待落盘分片
   * （含完整注释头 + 正文）收集进返回值的 `overflowChunks`，交给外部调用方
   * （`PreInvocation` Hook）在 AGY 宿主机落盘。
   */
  deferDiskWrite?: boolean;
  /** 当前 Antigravity 会话 ID（决定分片子目录）。 */
  conversationId: string;
  /** 本轮令牌（决定分片文件名 token）。 */
  turnToken: string;
  /** 覆写：最终内联字节上限。 */
  maxInlineBytes?: number;
  /**
   * 历史兼容：显式传入时作为内联前缀预算的硬上限。
   *
   * 新策略以严格原顺序前缀为主，不传时前缀预算完全由 `maxInlineBytes` 与
   * 指引块真实字节数自动求解。
   */
  headBudgetBytes?: number;
  /** 历史兼容：新策略不再做尾部内联，传入值被忽略。 */
  tailBudgetBytes?: number;
  /** 覆写：单分片字节上限。 */
  chunkMaxBytes?: number;
  /** 覆写：单分片行数上限。 */
  chunkMaxLines?: number;
  /** 覆写：分片文件名 token（测试用，默认由 turnToken 清洗）。 */
  chunkToken?: string;
}

/** {@link applyPromptOverflowIfNeeded} 的返回值。 */
export interface PromptOverflowResult {
  /** 最终注入给 `PreInvocation` 的 `systemMessage`（严格 <= maxInlineBytes）。 */
  systemMessage: string;
  /** 是否发生了溢出分片。 */
  overflowed: boolean;
  /** 原始提示词总字节数。 */
  totalBytes: number;
  /** 最终内联字节数。 */
  inlineBytes: number;
  /** 被切出并落盘的剩余内容字节数。 */
  overflowBytes: number;
  /**
   * 本轮分片文件路径（按序号升序）。
   *
   * 构造口径为 `(targetPluginDataDir || pluginDataDir)`；缺省新参数时与既有
   * 实现的绝对路径逐字符一致。
   */
  chunkPaths: string[];
  /** 内联的开头前缀正文（严格是原文从索引 0 开始的前缀）。 */
  headText: string;
  /** 历史兼容字段：新策略不做尾部内联，恒为空字符串。 */
  tailText: string;
  /**
   * 分片目录路径（未溢出时为空字符串）。
   *
   * 与 {@link PromptOverflowResult.chunkPaths} 同口径：缺省新参数时为绝对路径，
   * POSIX 宿主路径一律使用正斜杠拼接。
   */
  chunkDir: string;
  /**
   * 待落盘分片（含完整注释头 + 正文）。
   *
   * 仅当 `deferDiskWrite === true` 且 `overflowed === true` 时返回非空数组；
   * 其余场景省略该字段，保证与旧结果对象结构 100% 兼容。
   */
  overflowChunks?: OverflowChunkFile[];
}

/** 单轮分片输出计划（尚未落盘）。 */
interface OverflowPlan {
  /** 内联开头前缀（严格是原文前缀）。 */
  headText: string;
  /** 剩余内容（= 原文切片，全部落到分片里）。 */
  middleText: string;
  chunkNames: string[];
  chunkBodies: string[];
  chunkPaths: string[];
  notice: string;
  overflowBytes: number;
  inlineMessage: string;
  inlineBytes: number;
}

/**
 * 指引块的分片列举强度（逐级降级）：
 * 完整路径 → 仅文件名 → 仅命名模板 → 极简（仅目录 + 顺序要求）。
 */
type NoticeListing = 'full' | 'compact' | 'count' | 'minimal';

/* ------------------------------------------------------------------ *
 * 基础工具：UTF-8 精确计量与安全字符边界
 * ------------------------------------------------------------------ */

/** UTF-8 精确字节数（中文 1 字符 = 3 字节，绝不用 length 估算）。 */
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 读取 `index` 处的完整 code point（代理对整体读取，绝不劈断）。 */
function codePointAt(text: string, index: number): number {
  return text.codePointAt(index) ?? 0;
}

/** 该 code point 在 UTF-8 下的字节数。 */
function utf8LengthOfCodePoint(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** 该 code point 占用的 UTF-16 码元数（BMP 1 / 增补平面 2）。 */
function codeUnitSpan(codePoint: number): number {
  return codePoint > 0xffff ? 2 : 1;
}

/** 正整数归一化。 */
function positiveInt(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : fallback;
}

/** 预算归一化：允许 0（完全放弃前缀），并夹到 `[0, max]`。 */
function clampBudget(value: unknown, fallback: number, max: number): number {
  const numeric = Number(value);
  const resolved =
    Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : fallback;
  return Math.max(0, Math.min(resolved, Math.max(0, max)));
}

/**
 * 从**头部**按 UTF-8 字节上限安全截断（绝不劈断代理对）。
 *
 * 只在最后的兜底分支使用，正常路径一律走「换行边界切点」。
 */
function truncateHeadToBytes(text: string, byteLimit: number): string {
  if (byteLimit <= 0) return '';
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = codePointAt(text, index);
    const size = utf8LengthOfCodePoint(codePoint);
    if (bytes + size > byteLimit) break;
    bytes += size;
    index += codeUnitSpan(codePoint);
  }
  return text.slice(0, index);
}

/* ------------------------------------------------------------------ *
 * 严格原顺序前缀切点
 * ------------------------------------------------------------------ */

/**
 * 从原文索引 `0` 开始，取值不超过 `budgetBytes` 的切点，并回退到安全边界。
 *
 * 优先级：`\n\n` 段落边界（回退 <= 10%）→ `\n` 行边界（回退 <= 25%）→
 * 完整 UTF-8 code point 边界。回退窗口内找不到换行时宁可不回退，避免为了
 * 一个遥远的空行而大幅牺牲内联前缀的覆盖范围（剩余内容仍会 100% 落盘）。
 */
function prefixEndIndex(text: string, budgetBytes: number): number {
  if (budgetBytes <= 0) return 0;
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = codePointAt(text, index);
    const size = utf8LengthOfCodePoint(codePoint);
    if (bytes + size > budgetBytes) break;
    bytes += size;
    index += codeUnitSpan(codePoint);
  }
  return snapHeadBoundary(text, index);
}

/**
 * 前缀切点的最大回退比例：`\n\n` 段落边界最多回退 10%，单换行边界最多 25%。
 *
 * 旧策略两级共用 40%（~14 KB）回退窗口，在大段「单换行」列表场景下会把前缀
 * 从 ~38 KB 一路回退到 28.8 KB，白白浪费约 11 KB 的内联空间。收紧后
 * `\n\n` 最多让出约 3.8 KB，单换行最多让出约 9.5 KB。
 */
const HEAD_BLANK_BACKOFF_RATIO = 0.1;
const HEAD_LINE_BACKOFF_RATIO = 0.25;

/**
 * 把前缀切点回退到安全换行边界（优先 `\n\n`，退而 `\n`），**绝不越过切点**。
 *
 * `lastIndexOf` 的起始位置分别取 `index - 2` / `index - 1`，保证命中位置加
 * 结束符长度后仍 `<= index`，因此返回值对应的 UTF-8 字节数一定 <= 预算。
 * 两个边界都找不到时保留 `index` 本身（完整 code point 边界，绝不劈断代理对）。
 */
function snapHeadBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const blankBackoff = Math.floor(index * HEAD_BLANK_BACKOFF_RATIO);
  const nearestBlank = text.lastIndexOf('\n\n', Math.max(0, index - 2));
  if (nearestBlank >= 0) {
    const end = nearestBlank + 2;
    if (end <= index && index - end <= blankBackoff) return end;
  }
  const lineBackoff = Math.floor(index * HEAD_LINE_BACKOFF_RATIO);
  const nearestLine = text.lastIndexOf('\n', Math.max(0, index - 1));
  if (nearestLine >= 0) {
    const end = nearestLine + 1;
    if (end <= index && index - end <= lineBackoff) return end;
  }
  return index;
}

/* ------------------------------------------------------------------ *
 * 顺序无损切分
 * ------------------------------------------------------------------ */

/** 统计文本行数（与 `read_file` 的口径一致：换行符计数 + 1）。 */
export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x0a) lines += 1;
  }
  return lines;
}

/**
 * 把剩余文本从前往后按 `<= maxBytes` 且 `<= maxLines` 切分为连续无损片段。
 *
 * 优先在 `\n\n` 段落边界封片，退而 `\n` 行边界；遇到超长单行（无换行）
 * 时按 UTF-8 code point 边界硬切，绝不劈断代理对，也绝不产生空片 / 死循环。
 */
function planChunkSpans(
  text: string,
  maxBytes: number,
  maxLines: number,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (text.length === 0) return spans;
  const byteLimit = Math.max(1, Math.trunc(maxBytes));
  const lineLimit = Math.max(1, Math.trunc(maxLines));
  let cursor = 0;
  while (cursor < text.length) {
    const span = nextChunkSpan(text, cursor, byteLimit, lineLimit);
    spans.push(span);
    cursor = span.end;
  }
  return spans;
}

/** 计算起点 `start` 之后的下一个完整分片区间。 */
function nextChunkSpan(
  text: string,
  start: number,
  byteLimit: number,
  lineLimit: number,
): { start: number; end: number } {
  let bytes = 0;
  let lines = 1;
  let index = start;
  let lastBlankEnd = -1;
  let lastLineEnd = -1;

  while (index < text.length) {
    const codePoint = codePointAt(text, index);
    const size = utf8LengthOfCodePoint(codePoint);
    if (bytes + size > byteLimit) break;
    if (codePoint === 0x0a && lines + 1 > lineLimit) break;
    bytes += size;
    index += codeUnitSpan(codePoint);
    if (codePoint === 0x0a) {
      lines += 1;
      lastLineEnd = index;
      if (index >= 2 && text.charCodeAt(index - 2) === 0x0a) {
        lastBlankEnd = index;
      }
    }
  }

  if (index >= text.length) return { start, end: text.length };

  let end = index;
  // 分片同样收紧段落边界的回退：`\n\n` 最多让出 15%，单换行仍保持 35%，
  // 避免为了对齐一个遥远空行而浪费 10+ KB 的分片容量。
  const spanLength = end - start;
  const blankBackoff = Math.floor(spanLength * 0.15);
  const lineBackoff = Math.floor(spanLength * 0.35);
  if (lastBlankEnd > start && end - lastBlankEnd <= blankBackoff) {
    end = lastBlankEnd;
  } else if (lastLineEnd > start && end - lastLineEnd <= lineBackoff) {
    end = lastLineEnd;
  }
  if (end <= start) {
    // 极端兜底（超长单行 / 预算极小）：至少推进一个完整 code point。
    end = start + codeUnitSpan(codePointAt(text, start));
  }
  return { start, end: Math.min(end, text.length) };
}

/** 中性分片文件名：`ctx-<safeToken>-<index>.md`（index 从 1 开始）。 */
function buildChunkFileName(safeToken: string, index: number): string {
  return `ctx-${safeToken}-${index}.md`;
}

/**
 * 分片文件顶部**一行**极短中性元信息注释（固定以空行结束，正文从第 3 行开始）。
 *
 * 头部永远以 `\n\n` 结尾，因此 `raw.slice(raw.indexOf('\n\n') + 2)`
 * 可以无歧义地剥离出与原文逐字符一致的正文。
 */
function buildChunkHeader(index: number, total: number, isLast: boolean): string {
  const suffix = isLast ? ' (FINAL)' : '';
  return `<!-- Part ${index}/${total}${suffix} -->\n\n`;
}

/* ------------------------------------------------------------------ *
 * 内联分片读取指引
 * ------------------------------------------------------------------ */

/** 拼接「前缀 + 指引」：必要时补一个换行分隔，绝不吞掉任何正文字节。 */
function joinPrefixNotice(prefixText: string, notice: string): string {
  if (!notice) return prefixText;
  if (!prefixText) return notice;
  return prefixText.endsWith('\n') ? `${prefixText}${notice}` : `${prefixText}\n${notice}`;
}

/** 构造前缀之后的中性顺序读取指引（无 XML 外壳、无插件名或方向词）。 */
function buildOverflowNotice(params: {
  totalBytes: number;
  maxInlineBytes: number;
  prefixBytes: number;
  overflowBytes: number;
  chunkCount: number;
  chunkDir: string;
  chunkPaths: readonly string[];
  chunkToken: string;
  listing: NoticeListing;
}): string {
  const {
    totalBytes,
    prefixBytes,
    overflowBytes,
    chunkCount,
    chunkDir,
    chunkPaths,
    chunkToken,
    listing,
  } = params;

  if (listing === 'minimal') {
    return [
      OVERFLOW_NOTICE_TAG,
      `目录：${chunkDir}`,
      `请按 1 → ${chunkCount} 顺序并行调用 read_file 读取全部 ${chunkCount} 个 ctx-${chunkToken}-<i>.md 文件（共 ${overflowBytes} 字节，第 ${chunkCount} 个含末尾规则与最新上下文），读完后按完整顺序直接输出纯文本回复，不在正文中提及读取过程。`,
    ].join('\n');
  }

  const listingLines: string[] = [];
  if (listing === 'full') {
    for (const chunkPath of chunkPaths) listingLines.push(`- ${chunkPath}`);
  } else if (listing === 'compact') {
    listingLines.push(`目录：${chunkDir}`);
    listingLines.push(
      `文件（按 1 → ${chunkCount} 顺序）：${chunkPaths
        .map((chunkPath) => basenameOfHostPath(chunkPath))
        .join(', ')}`,
    );
  } else {
    listingLines.push(`目录：${chunkDir}`);
    listingLines.push(
      `文件：ctx-${chunkToken}-1.md → ctx-${chunkToken}-${chunkCount}.md（共 ${chunkCount} 个）`,
    );
  }

  return [
    OVERFLOW_NOTICE_TAG,
    `完整上下文共 ${totalBytes} 字节，前 ${prefixBytes} 字节已在上方，其余 ${overflowBytes} 字节按顺序保存在以下 ${chunkCount} 个文件中：`,
    ...listingLines,
    `请在同一轮按 1 → ${chunkCount} 顺序并行调用 read_file 读取上述全部 ${chunkCount} 个文件（第 ${chunkCount} 个含末尾规则与最新上下文），读完后按完整顺序直接输出纯文本回复，不在正文中提及读取过程。`,
  ].join('\n');
}

/** 降级指引（分片不可用时使用，绝不列出任何无效路径）。 */
function buildDegradedNotice(
  totalBytes: number,
  maxInlineBytes: number,
  prefixBytes: number,
  missingBytes: number,
): string {
  return [
    OVERFLOW_NOTICE_TAG,
    `完整上下文共 ${totalBytes} 字节，超出单次注入上限 ${maxInlineBytes} 字节；上方已保留前 ${prefixBytes} 字节，其余 ${missingBytes} 字节本轮未能附加为可读文件。`,
    '请严格依据已提供内容作答，不要编造未保留的设定。',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * 落盘
 * ------------------------------------------------------------------ */

/**
 * 清理该会话目录下上一轮的 `turn-*.md` 旧分片。
 *
 * 只删文件名匹配 `turn-*.md` 的文件，绝不触碰 `runtime.json` /
 * `bridge-state.json` / `sillytavern/` 或任何其它后缀。
 */
function cleanupOldTurnChunks(chunkDir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(chunkDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^(?:ctx|turn)-.*\.md$/.test(entry)) continue;
    try {
      fs.rmSync(path.join(chunkDir, entry), { force: true });
    } catch {
      // 单个旧分片清理失败不影响本轮写入。
    }
  }
}

/**
 * 同步写入本轮全部分片（先清理旧 `turn-*.md`）。
 *
 * 任一写入失败时回滚已写文件并返回空数组，由调用方走优雅降级分支，
 * 绝不让主链路（`/prepare` 放行）崩溃。
 */
function writeChunkFiles(
  chunkDir: string,
  chunkNames: readonly string[],
  chunkBodies: readonly string[],
): string[] {
  try {
    fs.mkdirSync(chunkDir, { recursive: true });
  } catch {
    return [];
  }
  cleanupOldTurnChunks(chunkDir);
  const written: string[] = [];
  for (let index = 0; index < chunkNames.length; index += 1) {
    const fileName = chunkNames[index] ?? '';
    const body = chunkBodies[index] ?? '';
    if (!fileName) continue;
    const filePath = path.join(chunkDir, fileName);
    try {
      fs.writeFileSync(filePath, body, 'utf8');
      written.push(filePath);
    } catch {
      for (const done of written) {
        try {
          fs.rmSync(done, { force: true });
        } catch {
          // 忽略回滚失败。
        }
      }
      return [];
    }
  }
  return written;
}

/* ------------------------------------------------------------------ *
 * 内联消息硬不变量收敛
 * ------------------------------------------------------------------ */

/**
 * 最后一次硬不变量收敛：保证结果严格 `<= maxInlineBytes` 字节。
 *
 * 优先保留前缀（模型先读到原文开头），指引块本身绝不截断到非法状态：
 * 只有连指引块都放不下时才退化为「纯指引块前缀」。
 */
function fitPrefixAndNotice(
  prefixText: string,
  notice: string,
  maxInlineBytes: number,
): string {
  const full = joinPrefixNotice(prefixText, notice);
  if (utf8Bytes(full) <= maxInlineBytes) return full;
  const noticeBytes = utf8Bytes(notice);
  if (noticeBytes >= maxInlineBytes) return truncateHeadToBytes(notice, maxInlineBytes);

  const separator = prefixText && !prefixText.endsWith('\n') ? '\n' : '';
  const room = Math.max(0, maxInlineBytes - noticeBytes - utf8Bytes(separator));
  const clipped = truncateHeadToBytes(prefixText, room);
  const fitted = clipped ? `${clipped}${separator}${notice}` : notice;
  if (utf8Bytes(fitted) <= maxInlineBytes) return fitted;

  // 理论上不可达；硬不变量绝对优先。
  return truncateHeadToBytes(notice, maxInlineBytes);
}

/* ------------------------------------------------------------------ *
 * 单轮计划构造
 * ------------------------------------------------------------------ */

/**
 * 在给定前缀预算下构造一版「严格原顺序前缀 + 顺序分片」计划。
 *
 * 该函数只做纯计算，不落盘；`prefixBudget` 越小 → 前缀越短 → 剩余内容越多
 * → 分片数与指引块越大，因此调用方必须迭代求解预算。
 */
function buildSequentialPlan(params: {
  systemMessage: string;
  maxInlineBytes: number;
  prefixBudget: number;
  contentMaxBytes: number;
  contentMaxLines: number;
  chunkDir: string;
  /**
   * 分片路径拼接策略。
   *
   * 缺省使用本机 `path.join`（与既有实现逐字符一致）；当分片目录位于另一个
   * 容器视角（如 Windows 进程 + POSIX 宿主路径）时，由调用方注入
   * {@link joinHostPath}，保证指引块里的 `chunkPaths` 全部是合法 POSIX 路径。
   */
  joinChunkPath?: (chunkDir: string, fileName: string) => string;
  safeToken: string;
  totalBytes: number;
  listing: NoticeListing;
}): OverflowPlan {
  const {
    systemMessage,
    maxInlineBytes,
    prefixBudget,
    contentMaxBytes,
    contentMaxLines,
    chunkDir,
    joinChunkPath,
    safeToken,
    totalBytes,
    listing,
  } = params;

  const prefixEnd = prefixEndIndex(systemMessage, prefixBudget);
  const headText = systemMessage.slice(0, prefixEnd);
  const middleText = systemMessage.slice(prefixEnd);
  const spans = planChunkSpans(middleText, contentMaxBytes, contentMaxLines);
  const chunkNames = spans.map((_span, index) => buildChunkFileName(safeToken, index + 1));
  const chunkPaths = chunkNames.map((name) =>
    joinChunkPath ? joinChunkPath(chunkDir, name) : path.join(chunkDir, name),
  );
  const chunkBodies = spans.map((span) => middleText.slice(span.start, span.end));
  const overflowBytes = utf8Bytes(middleText);
  const notice =
    spans.length === 0
      ? ''
      : buildOverflowNotice({
          totalBytes,
          maxInlineBytes,
          prefixBytes: utf8Bytes(headText),
          overflowBytes,
          chunkCount: spans.length,
          chunkDir,
          chunkPaths,
          chunkToken: safeToken,
          listing,
        });
  const inlineMessage = joinPrefixNotice(headText, notice);
  return {
    headText,
    middleText,
    chunkNames,
    chunkBodies,
    chunkPaths,
    notice,
    overflowBytes,
    inlineMessage,
    inlineBytes: utf8Bytes(inlineMessage),
  };
}

/**
 * 在给定列举强度下求解满足字节上限的前缀预算。
 *
 * 第一轮按 `maxInlineBytes - INITIAL_NOTICE_RESERVE_BYTES` 估算；若真实指引块
 * 更大则按超出量迭代收缩（前缀变短 → 分片变多 → 指引块变大，单调收敛）；
 * 成功后若有剩余空间再把前缀尽量撑大，绝不越过 `maxInlineBytes`。
 */
function tryBuildPlan(params: {
  systemMessage: string;
  maxInlineBytes: number;
  prefixBudgetCap: number;
  contentMaxBytes: number;
  contentMaxLines: number;
  chunkDir: string;
  /** 可选：注入跨平台分片路径拼接策略（缺省走本机 `path.join`）。 */
  joinChunkPath?: (chunkDir: string, fileName: string) => string;
  safeToken: string;
  totalBytes: number;
  listing: NoticeListing;
}): OverflowPlan | null {
  const { maxInlineBytes, prefixBudgetCap } = params;
  let prefixBudget = Math.max(
    0,
    Math.min(prefixBudgetCap, maxInlineBytes - INITIAL_NOTICE_RESERVE_BYTES),
  );
  let best: OverflowPlan | null = null;
  let bestBudget = prefixBudget;

  for (let attempt = 0; attempt < BUDGET_FIT_ATTEMPTS; attempt += 1) {
    const plan = buildSequentialPlan({ ...params, prefixBudget });
    if (plan.inlineBytes <= maxInlineBytes) {
      best = plan;
      bestBudget = prefixBudget;
      break;
    }
    if (prefixBudget <= 0) return null;
    const excess = plan.inlineBytes - maxInlineBytes;
    const shrink = Math.max(BUDGET_STEP_MARGIN_BYTES, excess + BUDGET_STEP_MARGIN_BYTES);
    const nextBudget = prefixBudget > shrink ? prefixBudget - shrink : 0;
    if (nextBudget === prefixBudget) return null;
    prefixBudget = nextBudget;
  }

  if (!best) return null;

  // 把前缀尽量撑到上限：扣掉 1 字节分隔符预留，因此绝不会越过硬上限。
  // 分片极多时每次试算都要全量重切，增长窗口收敛为 1 次以保护性能；
  // 正常分片数下若一次大步增长刚好越界（分片边界对齐会带来 ±1 片抖动），
  // 则折半重试，直到最小增长窗口。
  const growAttempts =
    best.chunkNames.length <= GROW_SINGLE_SHOT_CHUNK_THRESHOLD
      ? BUDGET_GROW_ATTEMPTS
      : 1;
  let growRoom = maxInlineBytes - best.inlineBytes - 1;
  for (let attempt = 0; attempt < growAttempts; attempt += 1) {
    if (growRoom < MIN_PREFIX_GROW_ROOM_BYTES) break;
    const candidateBudget = Math.min(prefixBudgetCap, bestBudget + growRoom);
    if (candidateBudget <= bestBudget) break;
    const candidate = buildSequentialPlan({ ...params, prefixBudget: candidateBudget });
    if (candidate.inlineBytes <= maxInlineBytes && candidate.inlineBytes > best.inlineBytes) {
      best = candidate;
      bestBudget = candidateBudget;
      growRoom = maxInlineBytes - best.inlineBytes - 1;
      continue;
    }
    growRoom = Math.floor(growRoom / 2);
  }

  return best;
}

/**
 * 构造「前缀 + 降级指引」的内联消息（落盘不可用 / 极端预算时的优雅降级）。
 *
 * 前缀预算按降级指引真实字节数迭代收缩，**绝不抛异常**，并保证
 * `Buffer.byteLength(result.systemMessage, 'utf8') <= maxInlineBytes`。
 */
function buildDegradedInline(params: {
  systemMessage: string;
  totalBytes: number;
  maxInlineBytes: number;
}): { systemMessage: string; headText: string; inlineBytes: number; overflowBytes: number } {
  const { systemMessage, totalBytes, maxInlineBytes } = params;
  let prefixBudget = Math.max(0, maxInlineBytes - INITIAL_NOTICE_RESERVE_BYTES);

  for (let attempt = 0; attempt < BUDGET_FIT_ATTEMPTS; attempt += 1) {
    const prefixEnd = prefixEndIndex(systemMessage, prefixBudget);
    const headText = systemMessage.slice(0, prefixEnd);
    const notice = buildDegradedNotice(
      totalBytes,
      maxInlineBytes,
      utf8Bytes(headText),
      Math.max(0, totalBytes - utf8Bytes(headText)),
    );
    const inlineMessage = joinPrefixNotice(headText, notice);
    const inlineBytes = utf8Bytes(inlineMessage);
    if (inlineBytes <= maxInlineBytes) {
      return {
        systemMessage: inlineMessage,
        headText,
        inlineBytes,
        overflowBytes: Math.max(0, totalBytes - utf8Bytes(headText)),
      };
    }
    if (prefixBudget <= 0) break;
    const excess = inlineBytes - maxInlineBytes;
    const shrink = Math.max(BUDGET_STEP_MARGIN_BYTES, excess + BUDGET_STEP_MARGIN_BYTES);
    prefixBudget = prefixBudget > shrink ? prefixBudget - shrink : 0;
  }

  // 连降级说明都放不下（理论上不可达）：只保留说明本身的前缀，硬不变量优先。
  const notice = buildDegradedNotice(totalBytes, maxInlineBytes, 0, totalBytes);
  const fitted = truncateHeadToBytes(notice, maxInlineBytes);
  return {
    systemMessage: fitted,
    headText: '',
    inlineBytes: utf8Bytes(fitted),
    overflowBytes: totalBytes,
  };
}

/* ------------------------------------------------------------------ *
 * 主入口
 * ------------------------------------------------------------------ */

/**
 * 按需对最终 `systemMessage` 施加「字节预算 + 严格原顺序前缀 + 顺序分片」保护。
 *
 * - `<= maxInlineBytes`：原样返回，**0 目录创建、0 文件写入、0 工具调用**；
 * - 超限：从索引 `0` 开始切出 `prefixText`，剩余内容严格按原文顺序无损切分
 *   为 `chunk-1..N` 并落盘，把 `<tavern_prompt_overflow>` 顺序读取指引紧跟在
 *   前缀之后；若指引块过大则自动收缩前缀预算（必要时收缩到 `prefixText = ''`），
 *   并逐级降级指引（完整路径 → 仅文件名 → 命名模板 → 极简），最终
 *   **硬不变量：`Buffer.byteLength(result.systemMessage, 'utf8') <= maxInlineBytes`**。
 *
 * 可选扩展（缺省时行为与返回值与既有实现完全一致）：
 * - `targetPluginDataDir`：AGY 宿主机视角的 `PLUGIN_DATA`；仅影响
 *   `chunkDir` / `chunkPaths` 与指引块路径，POSIX 路径一律正斜杠拼接；
 * - `deferDiskWrite`：不在 ST 本机写盘 / 建目录，改由 `overflowChunks`
 *   返回全部分片内容（含注释头），交给外部调用方在 AGY 宿主机落盘。
 */
export function applyPromptOverflowIfNeeded(
  input: PromptOverflowInput,
): PromptOverflowResult {
  const systemMessage =
    typeof input.systemMessage === 'string' ? input.systemMessage : '';
  const totalBytes = utf8Bytes(systemMessage);
  const maxInlineBytes = positiveInt(input.maxInlineBytes, DEFAULT_MAX_INLINE_BYTES);

  // ---- 未超限：完全原样透传，绝不创建任何目录或文件 ----
  if (totalBytes <= maxInlineBytes) {
    return {
      systemMessage,
      overflowed: false,
      totalBytes,
      inlineBytes: totalBytes,
      overflowBytes: 0,
      chunkPaths: [],
      headText: systemMessage,
      tailText: '',
      chunkDir: '',
    };
  }

  // 分片上限夹取：默认 42,000 B / 720 行，且任何覆写值都绝不允许越过
  // 宿主 `read_file` 的安全天花板（44,000 B / 760 行）。
  const chunkMaxBytes = Math.min(
    positiveInt(input.chunkMaxBytes, DEFAULT_CHUNK_MAX_BYTES),
    CHUNK_SAFE_MAX_BYTES,
  );
  const chunkMaxLines = Math.min(
    positiveInt(input.chunkMaxLines, DEFAULT_CHUNK_MAX_LINES),
    CHUNK_SAFE_MAX_LINES,
  );
  // 历史兼容：显式传入 `headBudgetBytes` 时把它当作前缀预算硬上限。
  const prefixBudgetCap =
    input.headBudgetBytes === undefined
      ? maxInlineBytes
      : clampBudget(input.headBudgetBytes, maxInlineBytes, maxInlineBytes);

  const safeConvId = sanitizeConversationDir(input.conversationId);
  const safeToken =
    input.chunkToken === undefined
      ? sanitizeTurnToken(input.turnToken)
      : sanitizeChunkToken(input.chunkToken);

  // 容器解耦：`pluginDataDir` 恒为 ST 本机写盘目录；`targetOverflowBaseDir` 优先
  // 用于中性宿主机缓存目录（直接拼接 `<base>/<safeConvId>`），其次 `targetPluginDataDir`。
  const localPluginDataDir = String(input.pluginDataDir ?? '');
  const targetOverflowBaseDir = String(input.targetOverflowBaseDir ?? '').trim();
  const targetPluginDataDir = String(input.targetPluginDataDir ?? '').trim();
  const effectiveTargetDir =
    targetPluginDataDir.length > 0 ? targetPluginDataDir : localPluginDataDir;
  const crossContainer =
    targetOverflowBaseDir.length > 0 ||
    !arePluginDataDirsEquivalent(effectiveTargetDir, localPluginDataDir);
  const deferDiskWrite = input.deferDiskWrite === true;
  const useHostJoin = deferDiskWrite || crossContainer;
  const joinChunkPath = (dir: string, fileName: string): string =>
    useHostJoin ? joinHostPath(dir, fileName) : path.join(dir, fileName);
  const chunkDir = targetOverflowBaseDir
    ? joinHostPath(targetOverflowBaseDir, safeConvId)
    : useHostJoin
      ? joinHostPath(effectiveTargetDir, PROMPT_OVERFLOW_DIR_NAME, safeConvId)
      : path.join(effectiveTargetDir, PROMPT_OVERFLOW_DIR_NAME, safeConvId);
  const localChunkDir = path.join(
    localPluginDataDir,
    PROMPT_OVERFLOW_DIR_NAME,
    safeConvId,
  );

  // 分片元信息头开销：按最坏情况（最大分片序号 + FINAL 后缀）精确计算，
  // 保证「头部 + 正文」整体仍严格 <= chunkMaxBytes 且 <= chunkMaxLines。
  const headerReserveBytes = Math.max(
    utf8Bytes(buildChunkHeader(999_999, 999_999, false)),
    utf8Bytes(buildChunkHeader(999_999, 999_999, true)),
  );
  const contentMaxBytes = Math.max(16, chunkMaxBytes - headerReserveBytes);
  const contentMaxLines = Math.max(1, chunkMaxLines - CHUNK_HEADER_LINES);

  // ---- 依次尝试：完整路径 → 仅文件名 → 仅命名模板 → 极简 ----
  let plan: OverflowPlan | null = null;
  for (const listing of ['full', 'compact', 'count', 'minimal'] as const) {
    plan = tryBuildPlan({
      systemMessage,
      maxInlineBytes,
      prefixBudgetCap,
      contentMaxBytes,
      contentMaxLines,
      chunkDir,
      joinChunkPath,
      safeToken,
      totalBytes,
      listing,
    });
    if (plan) break;
  }

  // ---- 极端兜底：所有列举强度都放不下时，只在预算内保留前缀 + 降级说明 ----
  if (!plan) {
    const degraded = buildDegradedInline({ systemMessage, totalBytes, maxInlineBytes });
    return {
      systemMessage: degraded.systemMessage,
      overflowed: true,
      totalBytes,
      inlineBytes: degraded.inlineBytes,
      overflowBytes: degraded.overflowBytes,
      chunkPaths: [],
      headText: degraded.headText,
      tailText: '',
      chunkDir,
    };
  }

  // ---- 落盘：`deferDiskWrite` 时只收集分片内容，绝不触碰本机磁盘 ----
  let chunkPaths: string[] = [];
  // 延迟落盘时由外部调用方（PreInvocation Hook）在 AGY 宿主机写盘；本机分支下
  // 该变量保持 `undefined`，返回值结构与旧实现完全一致。
  let overflowChunks: OverflowChunkFile[] | undefined;
  if (plan.chunkNames.length > 0) {
    const chunkTotal = plan.chunkNames.length;
    const bodies = plan.chunkBodies.map((body, index) => {
      const isLast = index + 1 === chunkTotal;
      const header = buildChunkHeader(index + 1, chunkTotal, isLast);
      return `${header}${body}`;
    });
    if (deferDiskWrite) {
      // 完全跳过 mkdir / 旧分片清理 / 写入，交由外部调用方在 AGY 宿主机落盘。
      overflowChunks = plan.chunkNames.map((fileName, index) => ({
        fileName,
        content: bodies[index] ?? '',
      }));
      chunkPaths = plan.chunkPaths.slice();
    } else {
      chunkPaths = writeChunkFiles(localChunkDir, plan.chunkNames, bodies).map(
        nativeHostPath,
      );
    }
  }

  // 落盘失败（仅非延迟模式可能出现）：保持字节上限，退化为「前缀 + 降级说明」。
  if (!deferDiskWrite && plan.chunkNames.length > 0 && chunkPaths.length === 0) {
    const degraded = buildDegradedInline({ systemMessage, totalBytes, maxInlineBytes });
    return {
      systemMessage: degraded.systemMessage,
      overflowed: true,
      totalBytes,
      inlineBytes: degraded.inlineBytes,
      overflowBytes: degraded.overflowBytes,
      chunkPaths: [],
      headText: degraded.headText,
      tailText: '',
      chunkDir,
    };
  }

  // ---- 硬不变量兜底：正常路径下 `plan.inlineBytes` 已 <= 上限，这里只做防御 ----
  if (plan.inlineBytes > maxInlineBytes) {
    const fitted = fitPrefixAndNotice(plan.headText, plan.notice, maxInlineBytes);
    return {
      systemMessage: fitted,
      overflowed: true,
      totalBytes,
      inlineBytes: utf8Bytes(fitted),
      overflowBytes: plan.overflowBytes,
      chunkPaths,
      headText: fitted.startsWith(plan.headText) ? plan.headText : '',
      tailText: '',
      chunkDir,
      ...(overflowChunks ? { overflowChunks } : {}),
    };
  }

  return {
    systemMessage: plan.inlineMessage,
    overflowed: true,
    totalBytes,
    inlineBytes: plan.inlineBytes,
    overflowBytes: plan.overflowBytes,
    chunkPaths,
    headText: plan.headText,
    tailText: '',
    chunkDir,
    ...(overflowChunks ? { overflowChunks } : {}),
  };
}
