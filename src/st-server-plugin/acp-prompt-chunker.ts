/**
 * ACP 单轮 USER_INPUT 四级语义分片模块（纯 `node:*`，零第三方依赖）。
 *
 * 背景：底层 `agy` 对单条 USER_INPUT 存在 192,000 字节硬截断。一旦首轮全量
 * 或极端超大增量轮越过这条线，尾部 `<build>` / `<成文设定>` / `<choices>`
 * 之类**规则区**会被静默砍掉，表现为「模型忽然不守格式」且没有任何报错。
 *
 * 本模块只做一件事：把**已经装配完成的整段 USER_INPUT 文本**按精确 UTF-8
 * 字节数切分为若干有序分片，并给出可直接发送的引导语包装。它**不修改**
 * `systemPrompt.append`，也不理解任何业务语义，只保证两条硬不变量：
 *
 * 1. `chunks.map((c) => c.rawBody).join('')` 与原文本**逐字节同序无丢失**；
 * 2. 每一片 `Buffer.byteLength(chunk.framedText, 'utf8') <= maxChunkBytes`。
 *
 * 四级切分优先级（绝对保序，100% 原始顺序）：
 * 1. **完整分区 / 完整条目**：顶级 `### ` 分区 + 内部 `[Assistant]` /
 *    `[User]` / `[System Note]` 条目；无角色标记的分区退回空行段落。
 *    只要单个原子单元放得下，就整块装入同一片，绝不在预设块中间劈断；
 * 2. **单个超大块**：按 XML 闭合标签边界（`</tag>\n`）或空行段落切分；
 * 3. **单段仍超大**：按单换行或句末标点（`。！？.!?`）切分；
 * 4. **极端兜底**：按合法 Unicode 码点切分，绝不切碎多字节中文或代理对。
 *
 * 红线：绝不记录、绝不回显任何提示词正文；调用方只允许持久化字节数与片数。
 */

import { Buffer } from 'node:buffer';

/* ------------------------------------------------------------------ *
 * 常量契约
 * ------------------------------------------------------------------ */

/** 底层单条 USER_INPUT 的硬截断上限（字节，实测值）。 */
export const ACP_USER_INPUT_HARD_LIMIT_BYTES = 192_000;

/**
 * 单片的精确 UTF-8 字节安全上限。
 *
 * 距 {@link ACP_USER_INPUT_HARD_LIMIT_BYTES} 预留 12,000 B 缓冲：即便底层在
 * 计数口径上存在细微偏差（换行归一化、BOM、包装层追加），也绝不会真的触到
 * 192,000 B 硬线。
 */
export const ACP_USER_INPUT_SAFE_CHUNK_BYTES = 180_000;

/** 安全分片数上限：6 片 ≈ 1.08 MB。 */
export const ACP_USER_INPUT_MAX_CHUNKS = 6;

/** 上下文窗口硬占用比例：估算总量超过窗口的 85% 即拒绝发送。 */
export const ACP_CONTEXT_WINDOW_HARD_RATIO = 0.85;

/**
 * Token 估算的每 Token 字节数（保守值）。
 *
 * 中文在 UTF-8 下约 3 B / 字且通常 1 字 ≈ 1 Token，取 2.6 会**高估**
 * 中文 Token 数、低估剩余空间，从而在窗口边缘提前拦截而不是静默爆窗。
 */
export const ACP_ESTIMATED_BYTES_PER_TOKEN = 2.6;

/** 本轮输入超过安全上限时的脱敏错误码。 */
export const ACP_PROMPT_TOO_LARGE_ERROR_CODE = 'ACP_PROMPT_TOO_LARGE';

/** 本轮输入超过安全上限时的 OpenAI 兼容 `error.type`。 */
export const ACP_PROMPT_TOO_LARGE_ERROR_TYPE = 'acp_prompt_too_large';

/* ------------------------------------------------------------------ *
 * 类型契约
 * ------------------------------------------------------------------ */

/** 一片已装配好的发送单元。 */
export interface AcpPromptChunkItem {
  /** 0 基序号（发送顺序）。 */
  index: number;
  /** 总片数（>= 2）。 */
  total: number;
  /** 未包装的原始正文片段（拼接后与原文本逐字节一致）。 */
  rawBody: string;
  /** 已包装中性分片引导语的最终发送文本。 */
  framedText: string;
  /** `rawBody` 的 UTF-8 字节数。 */
  rawBytes: number;
  /** `framedText` 的 UTF-8 字节数（恒 <= maxChunkBytes）。 */
  framedBytes: number;
  /** 是否为最后一片（只有最后一片才承载真实正文回复）。 */
  isFinal: boolean;
}

/** 分片触发时广播给前端的脱敏提示载荷。 */
export interface AcpPromptChunkedNotice {
  totalBytes: number;
  totalKb: number;
  chunkCount: number;
  /** 本轮 Diff 模式（`full` / `incremental`）。 */
  mode: string;
  message: string;
  ts: number;
}

/** 本轮输入的发送计划（三态：原样单发 / 语义分片 / 直接拒发）。 */
export type AcpPromptChunkPlan =
  | {
      status: 'single';
      totalBytes: number;
      estimatedTokens: number;
      text: string;
    }
  | {
      status: 'chunked';
      totalBytes: number;
      estimatedTokens: number;
      chunkCount: number;
      chunks: AcpPromptChunkItem[];
      noticeMessage: string;
    }
  | {
      status: 'rejected';
      reason: 'too_many_chunks' | 'context_window_exceeded';
      totalBytes: number;
      estimatedTokens: number;
      maxChunks: number;
      requiredChunks?: number;
      contextSizeTokens?: number;
      message: string;
    };

/** {@link planAcpPromptChunks} 的可选参数。 */
export interface AcpPromptChunkOptions {
  /** 单片字节上限（缺省 {@link ACP_USER_INPUT_SAFE_CHUNK_BYTES}）。 */
  maxChunkBytes?: number;
  /** 分片数上限（缺省 {@link ACP_USER_INPUT_MAX_CHUNKS}）。 */
  maxChunks?: number;
  /** 模型上下文窗口容量（Token，正数才生效）。 */
  contextSizeTokens?: number;
  /** 当前会话已占用 Token（新会话按 0 计）。 */
  currentContextUsedTokens?: number;
}

/* ------------------------------------------------------------------ *
 * 基础工具（纯函数，零副作用）
 * ------------------------------------------------------------------ */

/** 精确 UTF-8 字节数（唯一计数口径）。 */
function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 正整数字段归一化（非法 / 缺省一律回落）。 */
function positiveInt(raw: unknown, fallback: number): number {
  const value = Math.trunc(Number(raw));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 非负整数字段归一化（非法 / 缺省一律按 0）。 */
function nonNegativeInt(raw: unknown): number {
  const value = Math.trunc(Number(raw));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 字节数 → 便于展示的整 KB。 */
function toKb(bytes: number): number {
  return Math.max(0, Math.round(Math.max(0, bytes) / 1024));
}

/* ------------------------------------------------------------------ *
 * 分片引导语（中性文案：不含品牌名、不含任何方向词）
 * ------------------------------------------------------------------ */

/**
 * 前置片引导语（`k < N`）。
 *
 * 明确要求模型**只回「已收到」**：前置片的回复一律不进酒馆聊天框，
 * 因此任何实质性输出都只会被丢弃并浪费首字等待。
 */
function buildLeadingFrame(index1: number, total: number): string {
  return (
    '[上下文分片 ' +
    String(index1) +
    '/' +
    String(total) +
    '] 以下为本轮输入的第 ' +
    String(index1) +
    '/' +
    String(total) +
    ' 部分，后续还有剩余内容。请先记住全部内容，仅回复「已收到」，不要提前开始正文创作或解释。\n\n'
  );
}

/** 最终片引导语（`k === N`）。 */
function buildFinalFrame(total: number): string {
  return (
    '[上下文分片 ' +
    String(total) +
    '/' +
    String(total) +
    ' · 最后部分] 以上前置分片与以下内容共同构成完整的本轮输入，请结合全部内容直接完成回复。\n\n'
  );
}

/** 按序号包装一片正文（最后一片使用最终片引导语）。 */
function frameChunkBody(index1: number, total: number, rawBody: string): string {
  const head = index1 < total ? buildLeadingFrame(index1, total) : buildFinalFrame(total);
  return head + rawBody;
}

/**
 * 分片头尾模板的字节预留量（按最大片数与最大序号取最坏情况 + 64 B 余量）。
 *
 * 硬不变量由此保证：`bodyBudgetBytes = maxChunkBytes - reserve` 之后，
 * 任何一片「引导语 + 正文」都不可能越过 `maxChunkBytes`。
 */
function computeFramingReserve(maxChunks: number): number {
  const upper = Math.max(1, Math.trunc(maxChunks) || 1);
  let worst = utf8Bytes(buildFinalFrame(upper));
  for (let index = 1; index <= upper; index += 1) {
    worst = Math.max(worst, utf8Bytes(buildLeadingFrame(index, upper)));
  }
  return worst + 64;
}

/* ------------------------------------------------------------------ *
 * 四级语义切分
 * ------------------------------------------------------------------ */

/** 第 1 级：顶级 `### ` 分区边界（分隔符留在**前一段**尾部，拼接即还原）。 */
const SECTION_HEADING_RE = /\n\n(?=### )/g;

/** 第 1 级：内部消息 / 规则条目边界。 */
const DIALOGUE_ENTRY_RE = /\n\n(?=\[(?:Assistant|User|System Note)\])/g;

/** 第 1 级（无角色标记时）：空行段落边界。 */
const PARAGRAPH_RE = /\n{2,}/g;

/** 第 2 级：XML 闭合标签边界。 */
const XML_CLOSE_TAG_RE = /<\/[A-Za-z0-9_\-\u4e00-\u9fff]+>[ \t]*\n/g;

/** 第 3 级：单换行。 */
const LINE_BREAK_RE = /\n/g;

/** 第 3 级：句末标点。 */
const SENTENCE_END_RE = /[。！？.!?]+/g;

/**
 * 按正则边界切分，且**保留原有分隔符**（分隔符归属前一段）。
 *
 * 不变量：`splitKeepSeparators(t, re).join('') === t`（逐字节）。
 * 零宽匹配（纯 lookahead）也被安全处理，绝不会死循环。
 */
function splitKeepSeparators(text: string, pattern: RegExp): string[] {
  if (!text) return [];
  const parts: string[] = [];
  const re = new RegExp(
    pattern.source,
    pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g',
  );
  let last = 0;
  let guard = 0;
  let match: RegExpExecArray | null = re.exec(text);
  while (match && guard <= text.length + 1) {
    guard += 1;
    const width = match[0].length;
    const boundary = match.index + width;
    if (width === 0) {
      // 纯 lookahead：手工推进，避免浏览器 / Node 的零宽匹配不前进。
      re.lastIndex = match.index + 1;
    }
    if (boundary > last && boundary < text.length) {
      parts.push(text.slice(last, boundary));
      last = boundary;
    }
    match = re.exec(text);
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.filter((part) => part.length > 0);
}

/**
 * 第 4 级兜底：按合法 Unicode 码点切分。
 *
 * 用 `for...of` 迭代字符串（按码点而非 UTF-16 码元），因此 4 字节 emoji 与
 * 代理对绝不会被劈成两半；中文 3 字节字符同理。
 */
function splitByCodePoints(text: string, budget: number): string[] {
  const out: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const codePoint of text) {
    const bytes = utf8Bytes(codePoint);
    if (current && currentBytes + bytes > budget) {
      out.push(current);
      current = '';
      currentBytes = 0;
    }
    current += codePoint;
    currentBytes += bytes;
  }
  if (current) out.push(current);
  return out;
}

/**
 * 把单个超大块按第 2 / 3 / 4 级逐级细化到 `budget` bytes 以内。
 *
 * `startLevel` 从 0 起：0 = XML 闭合标签，1 = 空行段落，2 = 单换行与句末标点。
 * 任何一级都没有可切边界时，直接降到第 4 级码点切分。
 */
function splitOversized(text: string, budget: number, startLevel = 0): string[] {
  const levelPatterns: readonly RegExp[][] = [
    [XML_CLOSE_TAG_RE],
    [PARAGRAPH_RE],
    [LINE_BREAK_RE, SENTENCE_END_RE],
  ];
  for (let level = startLevel; level < levelPatterns.length; level += 1) {
    for (const pattern of levelPatterns[level]!) {
      const parts = splitKeepSeparators(text, pattern);
      if (parts.length <= 1) continue;
      const out: string[] = [];
      for (const part of parts) {
        if (utf8Bytes(part) <= budget) {
          out.push(part);
        } else {
          // 同一级切完仍超限：继续下一级，绝不在本级硬切字节。
          out.push(...splitOversized(part, budget, level + 1));
        }
      }
      return out;
    }
  }
  return splitByCodePoints(text, budget);
}

/**
 * 第 1 级：把整段文本切成有序原子单元（保序、无损）。
 *
 * 顺序：顶级 `### ` 分区 → 内部角色条目 → 无角色标记时退回空行段落。
 * 因此一个 `[System Note]` 只要自身放得下，就恒为不可分割的原子单元。
 */
function splitLevelOne(text: string): string[] {
  const atoms: string[] = [];
  for (const section of splitKeepSeparators(text, SECTION_HEADING_RE)) {
    const entries = splitKeepSeparators(section, DIALOGUE_ENTRY_RE);
    if (entries.length > 1) {
      atoms.push(...entries);
      continue;
    }
    atoms.push(...splitKeepSeparators(section, PARAGRAPH_RE));
  }
  return atoms;
}

/** 把整段文本展开为「每块都 <= budget」的有序原子序列。 */
function buildAtoms(text: string, budget: number): string[] {
  const out: string[] = [];
  for (const atom of splitLevelOne(text)) {
    if (utf8Bytes(atom) <= budget) {
      out.push(atom);
    } else {
      out.push(...splitOversized(atom, budget, 0));
    }
  }
  return out;
}

/**
 * 尾重（前轻后重）贪心装片：从末尾原子向前装满每一片，再还原原始先后顺序。
 *
 * 优势：
 * - 100% 保持原文本前后顺序、四级语义边界与最小总片数不变；
 * - 让最早的前置片尽量小、最后一片尽量大，即使上游在冷启动首轮偶发未命中缓存，
 *   也能显著减少前置片被重复按未命中输入计费的 Token 损失（2 片可止损 ~60%，3+ 片更多）。
 */
function packAtoms(atoms: readonly string[], budget: number): string[] {
  const reversedChunks: string[] = [];
  let currentParts: string[] = [];
  let currentBytes = 0;
  for (let i = atoms.length - 1; i >= 0; i -= 1) {
    const atom = atoms[i]!;
    const bytes = utf8Bytes(atom);
    if (currentParts.length > 0 && currentBytes + bytes > budget) {
      currentParts.reverse();
      reversedChunks.push(currentParts.join(''));
      currentParts = [];
      currentBytes = 0;
    }
    currentParts.push(atom);
    currentBytes += bytes;
  }
  if (currentParts.length > 0) {
    currentParts.reverse();
    reversedChunks.push(currentParts.join(''));
  }
  reversedChunks.reverse();
  return reversedChunks;
}

/* ------------------------------------------------------------------ *
 * 计划生成
 * ------------------------------------------------------------------ */

function buildChunkedNoticeMessage(input: {
  totalKb: number;
  chunkCount: number;
}): string {
  return (
    '本轮输入共 ' +
    String(input.totalKb) +
    ' KB，超过底层单轮 192 KB 限制，已按语义边界自动分 ' +
    String(input.chunkCount) +
    ' 片送入以防止规则被截断；超大输入分片会略微增加首字等待，且可能影响正文生成质量，建议适度控制单次输入体积。'
  );
}

function buildTooManyChunksMessage(input: {
  totalKb: number;
  requiredChunks: number;
  maxChunks: number;
  maxChunkBytes: number;
}): string {
  const safeKb = toKb(input.maxChunks * input.maxChunkBytes);
  return (
    '本轮输入共 ' +
    String(input.totalKb) +
    ' KB，按单轮安全上限需要 ' +
    String(input.requiredChunks) +
    ' 片才能完整送入，超过安全分片上限（最多 ' +
    String(input.maxChunks) +
    ' 片，约 ' +
    String(safeKb) +
    ' KB）。为避免模型静默截断尾部规则，本次已拒绝发送；建议调低酒馆上下文上限、把大文件拆分后分批发送，或精简世界书 / 数据库表后重试。'
  );
}

function buildContextWindowMessage(input: {
  totalKb: number;
  estimatedTokens: number;
  currentUsedTokens: number;
  contextSizeTokens: number;
  limitTokens: number;
}): string {
  return (
    '本轮输入共 ' +
    String(input.totalKb) +
    ' KB（估算 ' +
    String(input.estimatedTokens) +
    ' tokens），加上当前会话已占用的 ' +
    String(input.currentUsedTokens) +
    ' tokens 后会超过模型上下文窗口的安全上限（窗口 ' +
    String(input.contextSizeTokens) +
    ' tokens，安全上限 ' +
    String(input.limitTokens) +
    ' tokens）。为避免上下文被静默截断，本次已拒绝发送；建议调低酒馆上下文上限、点击「换新会话」开启全新上下文，或精简世界书 / 大文件后重试。'
  );
}

/**
 * 规划本轮的 USER_INPUT 发送方式。
 *
 * 严格顺序：上下文窗口守卫 → 单发直通 → 四级语义分片 → 分片数守卫。
 *
 * @param promptText 已装配完成的整段 USER_INPUT 文本。
 * @param options 覆盖项（单片上限 / 片数上限 / 模型窗口 / 已占用 Token）。
 */
export function planAcpPromptChunks(
  promptText: string,
  options: AcpPromptChunkOptions = {},
): AcpPromptChunkPlan {
  const text = typeof promptText === 'string' ? promptText : String(promptText ?? '');
  const totalBytes = utf8Bytes(text);
  const estimatedTokens = Math.ceil(totalBytes / ACP_ESTIMATED_BYTES_PER_TOKEN);
  const requestedMaxChunkBytes = positiveInt(
    options?.maxChunkBytes,
    ACP_USER_INPUT_SAFE_CHUNK_BYTES,
  );
  // 任何覆写值都绝不允许越过底层硬截断线（192,000 B）。
  const maxChunkBytes = Math.max(
    1024,
    Math.min(requestedMaxChunkBytes, ACP_USER_INPUT_HARD_LIMIT_BYTES),
  );
  const maxChunks = Math.max(1, positiveInt(options?.maxChunks, ACP_USER_INPUT_MAX_CHUNKS));
  const contextSizeTokens = nonNegativeInt(options?.contextSizeTokens);
  const currentUsedTokens = nonNegativeInt(options?.currentContextUsedTokens);

  // ---- 守卫 1：模型上下文窗口（在写 SSE 200 头之前就要拦下来） ----
  if (contextSizeTokens > 0) {
    const limitTokens = Math.floor(contextSizeTokens * ACP_CONTEXT_WINDOW_HARD_RATIO);
    if (currentUsedTokens + estimatedTokens > limitTokens) {
      return {
        status: 'rejected',
        reason: 'context_window_exceeded',
        totalBytes,
        estimatedTokens,
        maxChunks,
        contextSizeTokens,
        message: buildContextWindowMessage({
          totalKb: toKb(totalBytes),
          estimatedTokens,
          currentUsedTokens,
          contextSizeTokens,
          limitTokens,
        }),
      };
    }
  }

  // ---- 未超限：逐字节原样返回，零额外包装 ----
  if (totalBytes <= maxChunkBytes) {
    return { status: 'single', totalBytes, estimatedTokens, text };
  }

  // ---- 四级语义分片 ----
  const framingReserve = computeFramingReserve(maxChunks);
  let bodyBudget = Math.max(1024, maxChunkBytes - framingReserve);
  const totalKb = toKb(totalBytes);
  let rawChunks = packAtoms(buildAtoms(text, bodyBudget), bodyBudget);

  // 防御：极少数超长单行 / 超大码点串可能让估算偏差，重算一次预算直到硬不变量成立。
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let worstFramed = 0;
    for (let index = 1; index <= rawChunks.length; index += 1) {
      worstFramed = Math.max(
        worstFramed,
        utf8Bytes(frameChunkBody(index, rawChunks.length, rawChunks[index - 1]!)),
      );
    }
    if (worstFramed <= maxChunkBytes) break;
    bodyBudget = Math.max(1024, bodyBudget - (worstFramed - maxChunkBytes) - 64);
    rawChunks = packAtoms(buildAtoms(text, bodyBudget), bodyBudget);
  }

  // ---- 守卫 2：分片数上限（绝不无限制放大单轮请求数） ----
  if (rawChunks.length > maxChunks) {
    return {
      status: 'rejected',
      reason: 'too_many_chunks',
      totalBytes,
      estimatedTokens,
      maxChunks,
      requiredChunks: rawChunks.length,
      message: buildTooManyChunksMessage({
        totalKb,
        requiredChunks: rawChunks.length,
        maxChunks,
        maxChunkBytes,
      }),
    };
  }

  const total = rawChunks.length;
  const chunks: AcpPromptChunkItem[] = rawChunks.map((rawBody, index) => {
    const index1 = index + 1;
    const framedText = frameChunkBody(index1, total, rawBody);
    return {
      index,
      total,
      rawBody,
      framedText,
      rawBytes: utf8Bytes(rawBody),
      framedBytes: utf8Bytes(framedText),
      isFinal: index1 === total,
    };
  });

  return {
    status: 'chunked',
    totalBytes,
    estimatedTokens,
    chunkCount: total,
    chunks,
    noticeMessage: buildChunkedNoticeMessage({ totalKb, chunkCount: total }),
  };
}

/**
 * 校验一份分片计划是否满足两条硬不变量（供单测与防御性自检复用）。
 *
 * @returns 违规说明数组；空数组表示完全合规。
 */
export function verifyAcpPromptChunkPlan(
  plan: AcpPromptChunkPlan,
  originalText: string,
  maxChunkBytes = ACP_USER_INPUT_SAFE_CHUNK_BYTES,
): string[] {
  const issues: string[] = [];
  if (plan.status !== 'chunked') return issues;
  const joined = plan.chunks.map((chunk) => chunk.rawBody).join('');
  if (joined !== originalText) issues.push('分片正文拼接后与原文本不一致（存在丢失或错序）');
  if (plan.chunks.length !== plan.chunkCount) issues.push('chunkCount 与实际片数不一致');
  for (const chunk of plan.chunks) {
    if (chunk.framedBytes > maxChunkBytes) {
      issues.push('第 ' + String(chunk.index + 1) + ' 片超限：' + String(chunk.framedBytes) + ' B');
    }
    if (utf8Bytes(chunk.framedText) !== chunk.framedBytes) {
      issues.push('第 ' + String(chunk.index + 1) + ' 片 framedBytes 记账偏差');
    }
    if (chunk.isFinal !== (chunk.index === plan.chunks.length - 1)) {
      issues.push('第 ' + String(chunk.index + 1) + ' 片 isFinal 标记错误');
    }
  }
  return issues;
}
