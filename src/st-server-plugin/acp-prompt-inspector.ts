/**
 * ACP 提示词检视器（Worker A：Backend ACP Prompt Inspector）。
 *
 * 目标：为 GET /ui/acp/prompts 提供**逐回合**的结构化视图 ——
 * 「本轮到底往 ACP 发送了哪些分段（↑ 发送）」以及「ACP 实际回了什么
 * （↓ 回复：思维链 + 正文）」，并给出「原始酒馆 Token 估算」与
 * 「实际发送 / ACP 官方输入、缓存、输出 Token」的对照。
 *
 * 去重：agy acp 内部自动重试会在磁盘 transcript 里留下相邻、同内容、短时间窗
 * 的重复 USER_INPUT；本文件在磁盘解析与 RAM + 磁盘合并两个阶段都做保守去重，
 * 避免界面出现 rawSt: null 的幽灵轮次。
 *
 * 隐私红线（本文件的最高约束，任何改动都不得突破）：
 * 1. **绝不把 prompt / reply 正文写盘或写日志**：本文件既没有 logger，也没有任何
 *    持久化路径；唯一的落盘动作是**只读** agy acp 自己写的
 *    transcript_full.jsonl（我们的插件绝不改写它）；
 * 2. 运行期只保留一个极小的 RAM 环形缓冲（{@link AcpPromptTraceStore}）：
 *    每会话最多 {@link ACP_PROMPT_MAX_TRACE_TURNS} 回合、最多
 *    {@link ACP_PROMPT_MAX_TRACE_SESSIONS} 个会话（LRU 淘汰），进程退出即消失；
 * 3. sessionId 严格白名单（/^[a-zA-Z0-9_-]{8,128}$/），解析后的路径必须仍在
 *    <acpAppDataDir>/brain 之内，彻底杜绝路径穿越。
 *
 * 依赖纯度：仅 node:* 内置模块，零第三方依赖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_ACP_APP_DATA_DIR,
  resolveDefaultAcpAppDataDirName,
} from '../acp-driver/index.js';

/* ------------------------------------------------------------------ *
 * 对外线协议（前端 Worker B 逐字镜像，字段名 / 取值集合不得改动）
 * ------------------------------------------------------------------ */

/** 单个提示词分段的角色。 */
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

/** 一个提示词分段（content 为原文，绝不做任何摘要 / 截断）。 */
export interface AcpPromptSegment {
  id: string;
  role: AcpPromptSegmentRole;
  label: string;
  tokens: number;
  content: string;
}

/** 思维链 / 正文分段（tokens 为本地估算值，非官方计数）。 */
export interface AcpPromptThoughtOrReply {
  id: string;
  tokens: number;
  content: string;
}

/** 单个回合的完整检视数据。 */
export interface AcpPromptTurn {
  turnNumber: number;
  mode: 'full' | 'incremental';
  timestamp: string;
  model: string;
  /** 原始酒馆上下文（messages）的 Token 估算；磁盘历史无法还原时为 null。 */
  rawStTokens: number | null;
  /** 实际发送给 ACP 的 Token 估算（全部分段之和）。 */
  sentTokens: number;
  /** ACP 官方回报的输入 Token（无数据时 null）。 */
  actualInputTokens: number | null;
  /** ACP 官方回报的缓存读取 Token（无数据时 null）。 */
  cacheReadTokens: number | null;
  /** ACP 官方回报的输出 Token（无数据时 null）。 */
  outputTokens: number | null;
  /** ↑ 发送：本轮实际发送给 ACP 的结构化分段。 */
  sentSegments: AcpPromptSegment[];
  /** ↓ 回复：思维链（无则 null）。 */
  thought: AcpPromptThoughtOrReply | null;
  /** ↓ 回复：正文（无则 null）。 */
  reply: AcpPromptThoughtOrReply | null;
}

/** GET /ui/acp/prompts 的响应体。 */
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
 * 常量契约
 * ------------------------------------------------------------------ */

/** sessionId 唯一合法形态：8~128 位字母 / 数字 / 下划线 / 连字符。 */
export const ACP_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{8,128}$/;

/** 显式注入 ACP 数据目录的环境变量（优先级高于 bridge-config.json）。 */
export const ACP_APP_DATA_DIR_ENV = 'AGY_TAVERN_ACP_APP_DATA_DIR';

/**
 * ACP 数据目录的缺省名称（与 acp-client.ts 的 --app-data-dir 同源）。
 *
 * 直接取驱动层常量，绝不在这里再写字面量：实际解析一律走
 * resolveAcpAppDataDir()，避免出现「桌面端够用、无头 Linux 却读不到令牌」的
 * 第二份真相源。
 */
export const DEFAULT_ACP_APP_DATA_DIR_NAME = DEFAULT_ACP_APP_DATA_DIR;

/** 插件数据目录下的桥接配置文件（只读，用于解析 acpAppDataDir）。 */
export const ACP_PROMPT_BRIDGE_CONFIG_FILE_NAME = 'bridge-config.json';

/** ACP 侧的 brain 根目录名。 */
export const ACP_BRAIN_DIR_NAME = 'brain';

/** 逐回合日志的相对路径片段（brain/<sessionId>/...）。 */
export const ACP_TRANSCRIPT_RELATIVE_DIRS: readonly string[] = Object.freeze([
  '.system_generated',
  'logs',
]);

/** 逐回合日志文件名。 */
export const ACP_TRANSCRIPT_FILE_NAME = 'transcript_full.jsonl';

/** 每会话 RAM 环形缓冲的最大回合数。 */
export const ACP_PROMPT_MAX_TRACE_TURNS = 20;

/** RAM 环形缓冲最多保留的会话数（LRU 淘汰）。 */
export const ACP_PROMPT_MAX_TRACE_SESSIONS = 10;

/** 磁盘 transcript 单次最多解析的回合数（只保留最近的若干回合）。 */
export const ACP_PROMPT_MAX_TRANSCRIPT_TURNS = 200;

/** 解析 JSONL 时的单次读取块大小。 */
const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;

/**
 * 相邻重试步去重的时间窗（30 秒）。
 *
 * 只有在**相邻两轮**用户发送原文完全相同、时间戳合法且
 * `0 <= t2 - t1 <= RETRY_DEDUPE_WINDOW_MS` 时，才可能判定为 agy acp 内部
 * 自动重试留下的重复 USER_INPUT；超过该窗口一律视为两次真实发送。
 */
export const RETRY_DEDUPE_WINDOW_MS = 30_000;

/* ------------------------------------------------------------------ *
 * 会话 ID / 路径解析（严格穿越防御）
 * ------------------------------------------------------------------ */

/**
 * 校验 ACP sessionId 是否合法（唯一白名单）。
 *
 * 只接受 /^[a-zA-Z0-9_-]{8,128}$/：任何斜杠、反斜杠、双点、空白、空串与非 ASCII
 * 字符一律拒绝，从源头封死路径穿越。
 */
export function isValidAcpSessionId(raw: unknown): boolean {
  return typeof raw === 'string' && ACP_SESSION_ID_PATTERN.test(raw);
}

/** 读取 JSON 对象文件（缺失 / 损坏 / 非对象一律返回 null，绝不抛错）。 */
function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 解析 ACP 数据目录（acpAppDataDir）时接受的选项。 */
export interface AcpAppDataDirOptions {
  /** 显式指定的目录（最高优先级，主要供单测注入）。 */
  acpAppDataDir?: string | null;
  /** 插件数据目录（用于读取 bridge-config.json 的 acpAppDataDir）。 */
  pluginDataDir?: string | null;
  /** 用户主目录（便于单测隔离；为空或未传时回落到 os.homedir()）。 */
  homeDir?: string | null;
}

/** 取解析用的主目录：显式注入优先，缺省回落 os.homedir()（异常一律返回空串）。 */
function resolveHomeDir(homeDir: string | null | undefined): string {
  const explicit = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (explicit) return explicit;
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

/**
 * 归一化 ACP 数据目录取值。
 *
 * `agy acp --app-data-dir` 既接受短名（如 'antigravity-cli'），也接受绝对路径。
 * 短名（非绝对路径、不含 / 与 \、且不是 . / ..）一律解析到
 * `<homeDir>/.gemini/<name>`；其余（绝对路径或含分隔符的相对路径）原样返回，
 * 100% 兼容所有既有的绝对路径配置。
 */
function normalizeAcpAppDataDirPath(raw: string, homeDir: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (path.isAbsolute(value)) return value;
  if (value === '.' || value === '..') return value;
  if (value.includes('/') || value.includes('\\')) return value;
  const home = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!home) return value;
  return path.join(home, '.gemini', value);
}

/**
 * 解析 ACP 数据目录（唯一真相源）。
 *
 * 优先级（严格）：
 * 1. 显式 options.acpAppDataDir；
 * 2. process.env.AGY_TAVERN_ACP_APP_DATA_DIR；
 * 3. <pluginDataDir>/bridge-config.json 的 acpAppDataDir；
 * 4. <homeDir>/.gemini/<resolveDefaultAcpAppDataDirName(homeDir)>。
 *
 * 前三级一律经 normalizeAcpAppDataDirPath 归一化：短名（如 antigravity-cli）解析到
 * <homeDir>/.gemini/<name>，绝对路径 / 含分隔符的相对路径原样返回（100% 兼容）。
 * 任何异常一律回落到下一级，绝不抛错。
 */
export function resolveAcpAppDataDir(options: AcpAppDataDirOptions = {}): string {
  const homeDir = resolveHomeDir(options.homeDir);

  const explicit =
    typeof options.acpAppDataDir === 'string' ? options.acpAppDataDir.trim() : '';
  if (explicit) return normalizeAcpAppDataDirPath(explicit, homeDir);

  const injected = String(process.env[ACP_APP_DATA_DIR_ENV] ?? '').trim();
  if (injected) return normalizeAcpAppDataDirPath(injected, homeDir);

  const pluginDataDir =
    typeof options.pluginDataDir === 'string' ? options.pluginDataDir.trim() : '';
  if (pluginDataDir) {
    const config = readJsonObjectSafe(
      path.join(pluginDataDir, ACP_PROMPT_BRIDGE_CONFIG_FILE_NAME),
    );
    const configured =
      typeof config?.acpAppDataDir === 'string' ? config.acpAppDataDir.trim() : '';
    if (configured) return normalizeAcpAppDataDirPath(configured, homeDir);
  }

  if (!homeDir) return DEFAULT_ACP_APP_DATA_DIR_NAME;
  return path.join(homeDir, '.gemini', resolveDefaultAcpAppDataDirName(homeDir));
}

/**
 * 判断目标路径是否严格位于根目录**之内**（绝不接受根目录本身 / 上级路径）。
 *
 * path.relative 在跨盘符（Windows）时会返回绝对路径，因此同时检查
 * path.isAbsolute；任何异常一律视为「不在之内」。
 */
function isPathStrictlyInside(rootDir: string, targetPath: string): boolean {
  try {
    const root = path.resolve(rootDir);
    const target = path.resolve(targetPath);
    const relative = path.relative(root, target);
    if (!relative) return false;
    if (path.isAbsolute(relative)) return false;
    if (relative === '..' || relative.startsWith('..' + path.sep)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析某会话的 transcript_full.jsonl 绝对路径。
 *
 * 只有在 sessionId 合法**且**解析结果仍严格位于 <acpAppDataDir>/brain 之内时
 * 才返回路径，否则一律返回 null（绝不抛出、绝不半途返回拼接串）。
 */
export function resolveAcpTranscriptPath(
  acpAppDataDir: string,
  sessionId: string,
): string | null {
  if (!isValidAcpSessionId(sessionId)) return null;
  const dir = typeof acpAppDataDir === 'string' ? acpAppDataDir.trim() : '';
  if (!dir) return null;
  try {
    const brainDir = path.join(dir, ACP_BRAIN_DIR_NAME);
    const candidate = path.join(
      brainDir,
      sessionId,
      ...ACP_TRANSCRIPT_RELATIVE_DIRS,
      ACP_TRANSCRIPT_FILE_NAME,
    );
    return isPathStrictlyInside(brainDir, candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * 支持 8+ 位合法短前缀（如调用明细里的 `shortSessionId`）解析为磁盘上的完整会话 UUID。
 *
 * 精确匹配优先；若精确路径不存在，则仅扫描 `<acpAppDataDir>/brain` 的直接子目录，
 * 过滤通过 {@link isValidAcpSessionId} 白名单且拥有 `transcript_full.jsonl` 的匹配项，
 * 取最近修改的一条；找不到时原样返回入参（绝不引入路径穿越）。
 */
export function resolveAcpSessionIdPrefix(
  acpAppDataDir: string,
  sessionIdOrPrefix: string,
): string {
  if (!isValidAcpSessionId(sessionIdOrPrefix)) return '';
  const dir = typeof acpAppDataDir === 'string' ? acpAppDataDir.trim() : '';
  if (!dir) return sessionIdOrPrefix;
  const exact = resolveAcpTranscriptPath(dir, sessionIdOrPrefix);
  if (exact) {
    try {
      if (fs.existsSync(exact)) return sessionIdOrPrefix;
    } catch {
      // 忽略并继续尝试前缀匹配。
    }
  }
  try {
    const brainDir = path.join(dir, ACP_BRAIN_DIR_NAME);
    const entries = fs.readdirSync(brainDir);
    let bestId = '';
    let bestMtime = -1;
    for (const entry of entries) {
      if (!entry.startsWith(sessionIdOrPrefix)) continue;
      if (!isValidAcpSessionId(entry)) continue;
      const transcript = resolveAcpTranscriptPath(dir, entry);
      if (!transcript) continue;
      try {
        const stat = fs.statSync(transcript);
        if (!stat.isFile()) continue;
        if (stat.mtimeMs >= bestMtime) {
          bestMtime = stat.mtimeMs;
          bestId = entry;
        }
      } catch {
        // 无 transcript 文件的目录跳过。
      }
    }
    return bestId || sessionIdOrPrefix;
  } catch {
    return sessionIdOrPrefix;
  }
}

/* ------------------------------------------------------------------ *
 * 分段解析：composePromptText / prompt-flattener 输出的确定性还原
 * ------------------------------------------------------------------ */

/** 单个已知分区的渲染规格。 */
interface SectionSpec {
  role: AcpPromptSegmentRole;
  label: string;
}

/**
 * 我们**自己**会输出的全部顶层 Markdown 分区标题。
 *
 * 只有命中该白名单的标题行才会被当作分区边界：预设正文里常见的
 * 自定义 Markdown 标题（规则 / 设定 等）永远不受影响。
 */
const SECTION_SPECS: ReadonlyMap<string, SectionSpec> = new Map<string, SectionSpec>([
  ['Context', { role: 'system', label: 'system' }],
  ['Recent Dialogue', { role: 'user', label: 'user' }],
  ['Configuration Changes', { role: 'preset_delta', label: '预设变更' }],
  ['Updated Context', { role: 'incremental', label: '增量' }],
  ['Synced Dialogue', { role: 'sync', label: '历史同步' }],
  ['Key Notes', { role: 'system', label: 'system' }],
  ['Prefill Hint', { role: 'prefill_hint', label: '预填' }],
  ['Retried Input', { role: 'notice', label: '提示' }],
  ['Canonical Selection', { role: 'notice', label: '提示' }],
]);

/** 允许「尾随用户正文」挂在其后的分区（这些分区会被追加在我们正文之后）。 */
const TAIL_TRANSPARENT_HEADINGS: ReadonlySet<string> = new Set(['Prefill Hint']);

/**
 * 允许在**文本末尾**拆分尾随用户正文的分区。
 *
 * 这两个分区只承载「插件自己注入的中性声明 + 被重抽的用户台词」，绝不含预设
 * 正文，因此末尾多出来的语义块一定是用户输入。反之 `Context` / `Updated Context`
 * / `Key Notes` / `Configuration Changes` 里全是预设与角色卡正文：在那里猜「最后
 * 一块是用户输入」会把预设规则误标成 user，因此一律不拆（唯一例外：紧随其后就是
 * `### Prefill Hint` —— 那说明这一块确实是本轮用户正文）。
 */
const TAIL_SPLIT_HEADINGS: ReadonlySet<string> = new Set([
  'Retried Input',
  'Canonical Selection',
]);

/** 结构化条目列表型分区：内部按标记逐条拆分，绝不把尾块误判成用户正文。 */
const MARKER_LIST_HEADINGS: ReadonlySet<string> = new Set([
  'Recent Dialogue',
  'Synced Dialogue',
]);

/** 对话条目的固定前缀（与 formatDialogueAndNotes 逐字一致）。 */
const DIALOGUE_ENTRY_PATTERN = /^\[(User|Assistant|System Note)\] /;

/** 已知「非分区正文」的插件提示前缀（命中即归为 notice）。 */
const KNOWN_NOTICE_PREFIXES: readonly string[] = Object.freeze([
  'The human is regenerating',
  'The human is asking you to continue',
  'Generate a fresh alternative response',
]);

/** 该段文本是否为插件自造的中性提示（巧合率极高，仅做前缀匹配）。 */
function looksLikeNotice(text: string): boolean {
  const value = String(text ?? '').trimStart();
  if (!value) return false;
  return KNOWN_NOTICE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/** 去掉首尾「结构换行」（分区拼接用的双换行），正文其余字符逐字保留。 */
function trimStructuralNewlines(text: string): string {
  return String(text ?? '').replace(/^\n+/, '').replace(/\n+$/, '');
}

/** 按连续空行切块（保留块内换行，绝不改写内容）。 */
function splitBlocks(body: string): string[] {
  const text = trimStructuralNewlines(body);
  if (!text) return [];
  return text
    .split(/\n{2,}/)
    .map((block) => trimStructuralNewlines(block))
    .filter((block) => block.trim().length > 0);
}

/** 切分后的原始区段：heading 为 null 表示「首个已知标题之前的残余文本」。 */
interface RawSection {
  heading: string | null;
  body: string;
}

/**
 * 按已知顶层 Markdown 标题切分文本（只认白名单标题，且要求标题前有空行）。
 *
 * 规则：标题行必须是 "### " 加已知标题（整行精确匹配），且位于文本开头或前一
 * 字符序列为两个换行（我们自己的分区拼接口径）。这样预设正文里的同名标题
 * 不会被误当成分区边界。
 */
function splitKnownSections(raw: string): RawSection[] {
  const text = String(raw ?? '');
  if (!text) return [];

  // 第一遍：定位全部「已知标题行」的字符区间。
  const marks: Array<{ heading: string; start: number; end: number }> = [];
  const headingPattern = /^### ([^\n]*)$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingPattern.exec(text)) !== null) {
    const heading = String(match[1] ?? '').trim();
    if (!SECTION_SPECS.has(heading)) continue;
    const lineStart = match.index;
    if (lineStart > 0 && !text.startsWith('\n\n', lineStart - 2)) continue;
    marks.push({ heading, start: lineStart, end: lineStart + match[0].length });
  }
  if (marks.length === 0) return [{ heading: null, body: text }];

  // 第二遍：每个区段的正文 = 本标题行结束 → 下一个标题行开始（或文本末尾）。
  const sections: RawSection[] = [];
  const leading = text.slice(0, marks[0]!.start);
  if (leading.trim()) sections.push({ heading: null, body: leading });
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index]!;
    const bodyEnd = index + 1 < marks.length ? marks[index + 1]!.start : text.length;
    sections.push({ heading: mark.heading, body: text.slice(mark.end, bodyEnd) });
  }
  return sections;
}

/** 归一化换行：只折叠 CRLF / CR，其余逐字保留。 */
function normalizeNewlines(value: string): string {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 构造一个分段（正文为空时返回 null，绝不产生空占位）。 */
function makeSegment(
  id: string,
  role: AcpPromptSegmentRole,
  label: string,
  content: string,
  tokenEstimator: (text: string) => number,
): AcpPromptSegment | null {
  const text = String(content ?? '');
  if (!text.trim()) return null;
  let tokens = 0;
  try {
    tokens = Math.max(0, Math.trunc(Number(tokenEstimator(text)) || 0));
  } catch {
    tokens = 0;
  }
  return { id, role, label, tokens, content: text };
}

/** 一条已解析的对话条目。 */
interface DialogueEntry {
  role: 'user' | 'assistant' | 'system';
  label: 'user' | 'assistant' | 'system';
  content: string;
}

/**
 * 把 Recent Dialogue 正文拆成逐条对话。
 *
 * 规则：以 [User] / [Assistant] / [System Note] 开头的行为一条新条目，其后的
 * 所有行（含空行）原样归属该条目 —— **多段回复绝不会被截断**。首个标记之前的
 * 残余文本单独成条（绝不丢弃任何字符）。
 */
function parseDialogueEntries(body: string): DialogueEntry[] {
  const lines = trimStructuralNewlines(body).split('\n');
  const entries: Array<{ role: DialogueEntry['role']; lines: string[] }> = [];
  let current: { role: DialogueEntry['role']; lines: string[] } | null = null;
  for (const line of lines) {
    const matched = DIALOGUE_ENTRY_PATTERN.exec(line);
    if (matched) {
      const marker = matched[1];
      const role: DialogueEntry['role'] =
        marker === 'Assistant' ? 'assistant' : marker === 'System Note' ? 'system' : 'user';
      current = { role, lines: [line.slice(matched[0].length)] };
      entries.push(current);
      continue;
    }
    if (current) {
      current.lines.push(line);
      continue;
    }
    current = { role: 'system', lines: [line] };
    entries.push(current);
  }
  const result: DialogueEntry[] = [];
  for (const entry of entries) {
    const content = trimStructuralNewlines(entry.lines.join('\n'));
    if (!content.trim()) continue;
    result.push({ role: entry.role, label: entry.role, content });
  }
  return result;
}

/** parseAcpUserInputToSegments() 的结果。 */
export interface AcpParsedPromptInput {
  mode: 'full' | 'incremental';
  segments: AcpPromptSegment[];
}

/**
 * 把我们自己拼装的提示词原文**确定性**还原为结构化分段。
 *
 * 用途：ST 重启后磁盘上的 transcript_full.jsonl 只剩原始文本，本解析器让
 * 「↑ 发送」视图依旧可以按角色逐段展示（并在能判定时把尾随的用户正文单独拆出）。
 *
 * 判定口径（与 prompt-flattener.ts / diff-engine.ts 的输出严格对齐）：
 * - Context -> system；Recent Dialogue -> 逐条 user / assistant / system；
 * - Configuration Changes -> preset_delta；Updated Context -> incremental；
 * - Synced Dialogue -> sync；Key Notes -> system；Prefill Hint -> prefill_hint；
 * - Retried Input / Canonical Selection / 已知中性提示 -> notice；
 * - 无任何已知分区 -> 整段即本轮用户正文（user）；
 * - 有分区时，尾随用户正文的启发式拆分：仅对**非条目列表型**分区生效，且要求该
 *   分区至少有两个语义块（这样既能拆出用户正文，也绝不会把唯一的增量块误判成
 *   用户输入）。条目列表型分区（Recent Dialogue / Synced Dialogue）永远保留完整
 *   条目 —— 多段回复绝不被截断；运行期有 RAM 精确分段时**一律优先 RAM**。
 *
 * mode：命中 Context，或 turnNumber === 1 且没有 Updated Context 时判定为 full，
 * 否则 incremental。
 *
 * @param rawText 提示词原文（composePromptText 的输出）。
 * @param turnNumber 该回合的 1-based 序号（仅用于生成稳定 ID 与 mode 判定）。
 * @param tokenEstimator 纯文本 Token 估算器（由调用方注入，避免循环依赖）。
 */
export function parseAcpUserInputToSegments(
  rawText: string,
  turnNumber: number,
  tokenEstimator: (text: string) => number,
): AcpParsedPromptInput {
  const estimate = typeof tokenEstimator === 'function' ? tokenEstimator : () => 0;
  const turn =
    Number.isFinite(Number(turnNumber)) && Number(turnNumber) > 0
      ? Math.trunc(Number(turnNumber))
      : 1;
  const text = normalizeNewlines(rawText);
  if (!text.trim()) {
    return { mode: turn === 1 ? 'full' : 'incremental', segments: [] };
  }

  const rawSections = splitKnownSections(text);
  const headings = rawSections
    .map((section) => section.heading)
    .filter((heading): heading is string => typeof heading === 'string');
  const hasContext = headings.includes('Context');
  const hasIncremental = headings.includes('Updated Context');
  const mode: 'full' | 'incremental' =
    hasContext || (turn === 1 && !hasIncremental) ? 'full' : 'incremental';

  const segments: AcpPromptSegment[] = [];
  let seq = 0;
  const push = (role: AcpPromptSegmentRole, label: string, value: string): void => {
    const segment = makeSegment(
      'seg-' + String(turn) + '-' + String(seq),
      role,
      label,
      value,
      estimate,
    );
    if (!segment) return;
    seq += 1;
    segments.push(segment);
  };

  // 无任何已知分区：整段原文即本轮用户正文（或插件提示）。
  if (headings.length === 0) {
    const body = trimStructuralNewlines(text);
    if (looksLikeNotice(body)) push('notice', '提示', body);
    else push('user', 'user', body);
    return { mode, segments };
  }

  const lastIndex = rawSections.length - 1;
  for (let index = 0; index < rawSections.length; index += 1) {
    const section = rawSections[index]!;
    const heading = section.heading;
    if (!heading) {
      // 首个已知标题之前的残余文本：**绝不丢弃任何字符**。
      // 插件自造提示归 notice，其余一律按 system 承载（正常情况下这里是空串）。
      const body = trimStructuralNewlines(section.body);
      if (!body.trim()) continue;
      if (looksLikeNotice(body)) push('notice', '提示', body);
      else push('system', 'system', body);
      continue;
    }
    const spec = SECTION_SPECS.get(heading)!;
    if (heading === 'Recent Dialogue') {
      for (const entry of parseDialogueEntries(section.body)) {
        push(entry.role, entry.label, entry.content);
      }
      continue;
    }
    if (MARKER_LIST_HEADINGS.has(heading)) {
      push(spec.role, spec.label, trimStructuralNewlines(section.body));
      continue;
    }
    // 尾随用户正文：只有「紧随其后是 ### Prefill Hint」或「该分区本身就是只承载
    // 插件声明 / 被重抽用户台词的尾部文本」时才允许拆分，且至少要有两个语义块。
    // 预设正文分区（Context / Updated Context / Key Notes / ...）绝不拆分，
    // 否则会把预设规则误标成 user，比「并入 system」更具误导性。
    const nextSection = rawSections[index + 1];
    const followedOnlyByPrefill =
      !!nextSection &&
      typeof nextSection.heading === 'string' &&
      TAIL_TRANSPARENT_HEADINGS.has(nextSection.heading);
    const atTextTail =
      index === lastIndex ||
      (!!nextSection && nextSection.heading === null && !nextSection.body.trim());
    const canSplitTail =
      followedOnlyByPrefill || (atTextTail && TAIL_SPLIT_HEADINGS.has(heading));
    const blocks = splitBlocks(section.body);
    if (canSplitTail && blocks.length >= 2) {
      const tail = blocks[blocks.length - 1]!;
      const head = blocks.slice(0, -1);
      if (!looksLikeNotice(tail) && !DIALOGUE_ENTRY_PATTERN.test(tail)) {
        push(spec.role, spec.label, head.join('\n\n'));
        push('user', 'user', tail);
        continue;
      }
    }
    push(spec.role, spec.label, trimStructuralNewlines(section.body));
  }

  return { mode, segments };
}

/* ------------------------------------------------------------------ *
 * 磁盘 transcript 解析（只读）
 * ------------------------------------------------------------------ */

/** JSONL 字段的安全取值：字符串原样返回，其余返回空串。 */
function readStringField(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (Array.isArray(value)) {
      const collected: string[] = [];
      for (const item of value) {
        if (typeof item === 'string') collected.push(item);
        else if (item && typeof item === 'object') {
          const nested = item as Record<string, unknown>;
          if (typeof nested.text === 'string') collected.push(nested.text);
          else if (typeof nested.content === 'string') collected.push(nested.content);
        }
      }
      const joined = collected.join('');
      if (joined) return joined;
    }
  }
  return '';
}

/** 读一个可选的正数 Token 字段（缺失 / 非法一律 null）。 */
function readTokenField(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  const candidates: Array<Record<string, unknown>> = [record];
  const usage = record.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    candidates.push(usage as Record<string, unknown>);
  }
  for (const source of candidates) {
    for (const key of keys) {
      const raw = source[key];
      if (raw === null || raw === undefined || raw === '') continue;
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.trunc(parsed);
    }
  }
  return null;
}

/** 把任意时间字段归一化为 ISO 字符串（无法解析时原样返回，缺失返回空串）。 */
function normalizeTimestamp(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      // 秒级时间戳（10 位）自动按秒处理，避免出现 1970 年的错误时间。
      const ms = raw < 1e12 ? raw * 1000 : raw;
      const date = new Date(Math.trunc(ms));
      if (!Number.isNaN(date.getTime())) return date.toISOString();
      continue;
    }
    if (typeof raw === 'string') {
      const value = raw.trim();
      if (!value) continue;
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
      return value;
    }
  }
  return '';
}

/**
 * 逐行流式读取一个文本文件（UTF-8 多字节安全，绝不一次性载入整文件）。
 *
 * @returns 是否成功打开并读完（文件缺失 / 不可读时返回 false）。
 */
function readTextLines(filePath: string, onLine: (line: string) => void): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return false;
  }
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(TRANSCRIPT_READ_CHUNK_BYTES);
  let carry = '';
  try {
    for (;;) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      } catch {
        break;
      }
      if (bytesRead <= 0) break;
      carry += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex = carry.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = carry.slice(0, newlineIndex);
        carry = carry.slice(newlineIndex + 1);
        onLine(line);
        newlineIndex = carry.indexOf('\n');
      }
    }
    carry += decoder.end();
    if (carry.length > 0) onLine(carry);
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 关闭失败绝不影响只读语义。
    }
  }
}

/** transcript 中的回合类型（大小写不敏感）。 */
const TRANSCRIPT_USER_INPUT = 'USER_INPUT';
const TRANSCRIPT_SYSTEM_MESSAGE = 'SYSTEM_MESSAGE';
const TRANSCRIPT_PLANNER_RESPONSE = 'PLANNER_RESPONSE';

/** transcript 解析过程中的可变回合。 */
interface MutableTranscriptTurn {
  turnNumber: number;
  timestamp: string;
  model: string;
  mode: 'full' | 'incremental';
  systemSegments: AcpPromptSegment[];
  sentSegments: AcpPromptSegment[];
  thought: string;
  reply: string;
  actualInputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  /**
   * 该轮 USER_INPUT 的原文（仅折叠换行 + trim，绝不改写正文）。
   *
   * 只用于相邻重试步判重，绝不写盘 / 写日志，也绝不进入对外线协议。
   */
  sendText: string;
  /** 该轮 USER_INPUT 记录时间（毫秒）；用于「相邻重试步」的时间窗判定。 */
  inputTimestampMs: number | null;
}

/**
 * 带内部去重元数据的回合记录。
 *
 * {@link AcpPromptTurn} 是对外线协议，字段集合不得改动；发送原文 / 内存轨迹
 * 标记 / USER_INPUT 时间只保存在这个内部包装里，响应装配完成后即丢弃。
 */
interface AcpPromptTurnRecord {
  turn: AcpPromptTurn;
  /** 用户发送原文（规范化后）；空串表示无法判定，一律不参与去重。 */
  sendText: string;
  /** USER_INPUT 记录时间（毫秒）；缺失时回退到 turn.timestamp。 */
  inputTimestampMs: number | null;
  /** 该回合是否携带运行期 RAM 轨迹（用于识别 rawSt 缺失的幽灵重复项）。 */
  fromMemory: boolean;
}

/** 规范化用于比较的发送原文：只折叠换行与首尾空白，绝不改写内部字符。 */
function normalizeDedupeSendText(value: string): string {
  return normalizeNewlines(String(value ?? '')).trim();
}

/** 解析时间戳为毫秒；空串 / 非法值一律 null（绝不猜测时间）。 */
function parseTimestampMs(value: string): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 文本是否包含有效内容（纯空白不算）。 */
function hasNonBlankText(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 该回合是否已有有效回复正文。 */
function hasReplyBody(turn: AcpPromptTurn): boolean {
  return hasNonBlankText(turn.reply?.content);
}

/** 选择内容更完整的思维链 / 正文（绝不把非空内容替换成空内容）。 */
function pickRicherThoughtOrReply(
  first: AcpPromptThoughtOrReply | null,
  second: AcpPromptThoughtOrReply | null,
): AcpPromptThoughtOrReply | null {
  const left = first && hasNonBlankText(first.content) ? first : null;
  const right = second && hasNonBlankText(second.content) ? second : null;
  if (!left) return right;
  if (!right) return left;
  return right.content.length >= left.content.length ? right : left;
}

/** 该回合的重试参考时间：优先 USER_INPUT 时间，缺失时回退展示时间戳。 */
function retryReferenceTimestampMs(record: AcpPromptTurnRecord): number | null {
  if (record.inputTimestampMs !== null) return record.inputTimestampMs;
  return parseTimestampMs(record.turn.timestamp);
}

/** 计算一组分段的总 Token（估算器异常产生的脏值按 0 处理）。 */
function sumSegmentTokens(segments: readonly AcpPromptSegment[]): number {
  let total = 0;
  for (const segment of segments) total += Math.max(0, Math.trunc(Number(segment.tokens) || 0));
  return total;
}

/** 分段完整度：优先总 Token，其次总字符数，最后分段条数。 */
function segmentRichness(turn: AcpPromptTurn): number {
  let tokens = 0;
  let chars = 0;
  for (const segment of turn.sentSegments) {
    tokens += Math.max(0, Math.trunc(Number(segment.tokens) || 0));
    chars += String(segment.content ?? '').length;
  }
  return tokens * 1_000_000 + chars * 1_000 + turn.sentSegments.length;
}

/**
 * 判断相邻两轮是否属于同一次用户发送的内部重试步。
 *
 * 判定边界（必须**同时**满足，宁可不合并也绝不误伤）：
 * 1. 两轮 USER_INPUT 原文规范化后完全相同且非空；
 * 2. 两轮均有合法时间戳，且 `0 <= t2 - t1 <= RETRY_DEDUPE_WINDOW_MS`；
 * 3. 至少命中一个重试特征：
 *    - 特征 1：前一轮没有有效回复正文（空回复 / 中间失败态），后一轮是
 *      成功回复或同一重试链的下一次尝试；
 *    - 特征 2（仅内存 + 磁盘合并阶段）：其中一轮是缺失 RAM 统计的幽灵
 *      重复项（rawSt 缺失且没有有效回复正文），相邻另一轮携带完整内存轨迹。
 *
 * 额外防误伤：
 * - 两条都有完整 AI 正文回复 -> 绝不合并；
 * - 两条都来自独立 RAM 轨迹 -> 说明插件真实发送了两次，绝不合并。
 */
function shouldMergeRetrySteps(
  first: AcpPromptTurnRecord,
  second: AcpPromptTurnRecord,
  allowMemoryGhost: boolean,
): boolean {
  const firstText = normalizeDedupeSendText(first.sendText);
  const secondText = normalizeDedupeSendText(second.sendText);
  if (!firstText || !secondText || firstText !== secondText) return false;

  const firstTime = retryReferenceTimestampMs(first);
  const secondTime = retryReferenceTimestampMs(second);
  if (firstTime === null || secondTime === null) return false;
  const delta = secondTime - firstTime;
  if (!Number.isFinite(delta) || delta < 0 || delta > RETRY_DEDUPE_WINDOW_MS) return false;

  // 防误伤：两条都有完整 AI 正文回复，是两次独立的正常对话，绝不合并。
  if (hasReplyBody(first.turn) && hasReplyBody(second.turn)) return false;

  // 防误伤：两条都携带独立 RAM 轨迹，说明插件真实发送了两次，绝不合并。
  if (first.fromMemory && second.fromMemory) return false;

  // 特征 1：前一条没有有效回复正文（后一条有回复或仍是重试尝试均可）。
  if (!hasReplyBody(first.turn)) return true;

  // 特征 2：恰好一侧有 RAM 统计，另一侧是缺统计的幽灵重复项，且幽灵项
  // 没有有效回复正文（有正文的独立轮次绝不当作幽灵吞掉）。
  if (allowMemoryGhost && first.fromMemory !== second.fromMemory) {
    const ghost = first.fromMemory ? second : first;
    if (!hasReplyBody(ghost.turn)) return true;
  }
  return false;
}

/** 合并相邻两轮重试步，保留信息更完整的一侧（正文 / 统计 / 时间戳）。 */
function mergeRetryStepRecords(
  first: AcpPromptTurnRecord,
  second: AcpPromptTurnRecord,
): AcpPromptTurnRecord {
  const firstHasReply = hasReplyBody(first.turn);
  const secondHasReply = hasReplyBody(second.turn);
  // 成功侧：优先取有正文的一侧；两边都无正文时取最后一次尝试。
  const success = secondHasReply ? second : firstHasReply ? first : second;
  const alternate = success === first ? second : first;

  // 发送分段：RAM 精确分段优先；同来源时取更完整的一侧（绝不丢统计）。
  let sentSource: AcpPromptTurnRecord;
  if (first.fromMemory !== second.fromMemory) {
    const memorySide = first.fromMemory ? first : second;
    const diskSide = first.fromMemory ? second : first;
    // RAM 分段为空时绝不吞掉磁盘解析出的完整分段。
    sentSource = memorySide.turn.sentSegments.length > 0 ? memorySide : diskSide;
  } else {
    sentSource =
      segmentRichness(second.turn) >= segmentRichness(first.turn) ? second : first;
  }
  const sentAlternate = sentSource === first ? second : first;

  let sentSegments = sentSource.turn.sentSegments.map((segment) => ({ ...segment }));
  // 合并另一侧独有的 AGY 系统消息（通常只挂在重试链的第一条 USER_INPUT 上）。
  const missingAgy = sentAlternate.turn.sentSegments.filter(
    (segment) =>
      segment.role === 'agy_system' &&
      !sentSegments.some(
        (existing) =>
          existing.role === 'agy_system' && existing.content === segment.content,
      ),
  );
  let injectedTokens = 0;
  if (!sentSegments.some((segment) => segment.role === 'agy_system') && missingAgy.length > 0) {
    for (const segment of missingAgy) {
      injectedTokens += Math.max(0, Math.trunc(Number(segment.tokens) || 0));
    }
    sentSegments = [...missingAgy.map((segment) => ({ ...segment })), ...sentSegments];
  }

  let sentTokens = Math.max(0, Math.trunc(Number(sentSource.turn.sentTokens) || 0));
  if (sentTokens <= 0) sentTokens = sumSegmentTokens(sentSource.turn.sentSegments);
  sentTokens += injectedTokens;

  // 逐字段挑选非空统计：成功侧优先，缺失时才回落到另一侧。
  const pickToken = (
    key: 'actualInputTokens' | 'cacheReadTokens' | 'outputTokens',
  ): number | null => success.turn[key] ?? alternate.turn[key] ?? null;
  const rawStTokens =
    (first.fromMemory && first.turn.rawStTokens !== null
      ? first.turn.rawStTokens
      : second.fromMemory && second.turn.rawStTokens !== null
        ? second.turn.rawStTokens
        : (first.turn.rawStTokens ?? second.turn.rawStTokens));

  return {
    turn: {
      // 最终统一重编号；这里先保留首次尝试的轮号，保持数组顺序稳定。
      turnNumber: first.turn.turnNumber,
      mode: success.turn.mode,
      // 最终成功的时间戳（若成功侧缺失则回落到另一侧）。
      timestamp: success.turn.timestamp || alternate.turn.timestamp,
      model: success.turn.model || alternate.turn.model,
      rawStTokens,
      sentTokens,
      actualInputTokens: pickToken('actualInputTokens'),
      cacheReadTokens: pickToken('cacheReadTokens'),
      outputTokens: pickToken('outputTokens'),
      sentSegments,
      thought: pickRicherThoughtOrReply(first.turn.thought, second.turn.thought),
      reply: pickRicherThoughtOrReply(first.turn.reply, second.turn.reply),
    },
    sendText: first.sendText || second.sendText,
    // 取重试链最近一次的 USER_INPUT 时间，支持三次以上的连续重试。
    inputTimestampMs: second.inputTimestampMs ?? first.inputTimestampMs,
    fromMemory: first.fromMemory || second.fromMemory,
  };
}

/**
 * 对相邻回合执行短窗口重试步去重，并把轮次编号重算为连续的 1, 2, 3...
 *
 * @param allowMemoryGhost 是否启用「RAM 统计幽灵项」特征（仅在内存 + 磁盘
 *   合并阶段启用；纯磁盘解析只看特征 1）。
 */
function dedupeAdjacentRetrySteps(
  records: AcpPromptTurnRecord[],
  allowMemoryGhost: boolean,
): AcpPromptTurnRecord[] {
  const merged: AcpPromptTurnRecord[] = [];
  for (const record of records) {
    const previous = merged.length > 0 ? merged[merged.length - 1]! : null;
    if (previous && shouldMergeRetrySteps(previous, record, allowMemoryGhost)) {
      merged[merged.length - 1] = mergeRetryStepRecords(previous, record);
      continue;
    }
    merged.push(record);
  }
  for (let index = 0; index < merged.length; index += 1) {
    merged[index]!.turn.turnNumber = index + 1;
  }
  return merged;
}

/** 估算一段文本的 Token（估算器异常一律按 0 处理）。 */
function safeEstimate(tokenEstimator: (text: string) => number, text: string): number {
  try {
    const value = Number(tokenEstimator(text));
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  } catch {
    return 0;
  }
}

/**
 * 只读解析 agy acp 自己的 transcript_full.jsonl，按回合重组。
 *
 * 语义：
 * - USER_INPUT 开启新回合（turnNumber = 1, 2, ...，绝对序号）；
 * - SYSTEM_MESSAGE（非空正文）作为 agy_system 分段插到该回合 sentSegments
 *   **最前面**，让用户一眼看到 AGY 注入的系统消息；没有该记录时绝不添加空占位；
 * - PLANNER_RESPONSE：捕获 thinking / content / model / created_at 与
 *   input_tokens / cache_read_tokens / output_tokens；同回合多条时思维链与正文以
 *   空行追加，输入 / 缓存取最新一条，输出累加。
 *
 * 安全：坏行 / 非 JSON 行一律跳过；文件缺失或不可读时返回空数组，绝不抛错。
 * 只保留最近 {@link ACP_PROMPT_MAX_TRANSCRIPT_TURNS} 个回合，控制响应体积。
 *
 * 去重：相邻两条 USER_INPUT 若发送原文完全相同、USER_INPUT 时间戳落在
 * {@link RETRY_DEDUPE_WINDOW_MS} 窗口内，且前一条没有有效回复正文，则判定为
 * agy acp 内部自动重试步，合并为一轮并重算连续轮次编号。
 */
function readAcpTranscriptRecords(
  transcriptPath: string,
  tokenEstimator: (text: string) => number,
): AcpPromptTurnRecord[] {
  const filePath = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (!filePath) return [];
  const estimate = typeof tokenEstimator === 'function' ? tokenEstimator : () => 0;

  const turns: MutableTranscriptTurn[] = [];
  /** 尚未开启回合时收到的 AGY 系统消息：挂到紧随其后的第一个回合。 */
  let pendingSystem: string[] = [];
  let current: MutableTranscriptTurn | null = null;

  const flushCurrent = (): void => {
    if (!current) return;
    const segments = [...current.systemSegments, ...current.sentSegments];
    turns.push({
      turnNumber: current.turnNumber,
      timestamp: current.timestamp,
      model: current.model,
      mode: current.mode,
      systemSegments: [],
      sentSegments: segments,
      thought: trimStructuralNewlines(current.thought),
      reply: trimStructuralNewlines(current.reply),
      actualInputTokens: current.actualInputTokens,
      cacheReadTokens: current.cacheReadTokens,
      outputTokens: current.outputTokens,
      sendText: current.sendText,
      inputTimestampMs: current.inputTimestampMs,
    });
    current = null;
  };

  const opened = readTextLines(filePath, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 坏行（写入中断 / 非 JSONL 内容）一律跳过，绝不影响其它回合。
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const type = String(record.type ?? '').trim().toUpperCase();

    if (type === TRANSCRIPT_USER_INPUT) {
      flushCurrent();
      const inputText = normalizeNewlines(
        readStringField(record, ['content', 'text', 'message', 'user_input']),
      );
      const inputTimestamp = normalizeTimestamp(record, [
        'created_at',
        'createdAt',
        'timestamp',
        'ts',
      ]);
      const parsedInput = parseAcpUserInputToSegments(
        inputText,
        turns.length + 1,
        estimate,
      );
      const turn: MutableTranscriptTurn = {
        turnNumber: turns.length + 1,
        timestamp: inputTimestamp,
        model: readStringField(record, ['model', 'modelId', 'model_id']),
        mode: parsedInput.mode,
        systemSegments: [],
        sentSegments: parsedInput.segments,
        thought: '',
        reply: '',
        actualInputTokens: null,
        cacheReadTokens: null,
        outputTokens: null,
        sendText: normalizeDedupeSendText(inputText),
        inputTimestampMs: parseTimestampMs(inputTimestamp),
      };
      if (pendingSystem.length > 0) {
        let seq = 0;
        for (const body of pendingSystem) {
          const segment = makeSegment(
            'agy-' + String(turn.turnNumber) + '-' + String(seq),
            'agy_system',
            'AGY system',
            body,
            estimate,
          );
          seq += 1;
          if (segment) turn.systemSegments.push(segment);
        }
        pendingSystem = [];
      }
      current = turn;
      return;
    }

    if (type === TRANSCRIPT_SYSTEM_MESSAGE) {
      const body = trimStructuralNewlines(
        normalizeNewlines(readStringField(record, ['content', 'text', 'message'])),
      );
      if (!body.trim()) return;
      if (!current) {
        pendingSystem.push(body);
        return;
      }
      const segment = makeSegment(
        'agy-' + String(current.turnNumber) + '-' + String(current.systemSegments.length),
        'agy_system',
        'AGY system',
        body,
        estimate,
      );
      if (segment) current.systemSegments.push(segment);
      return;
    }

    if (type === TRANSCRIPT_PLANNER_RESPONSE) {
      if (!current) return;
      const thinking = normalizeNewlines(
        readStringField(record, ['thinking', 'thought', 'reasoning_content', 'reasoning']),
      );
      const content = normalizeNewlines(readStringField(record, ['content', 'text', 'message']));
      if (thinking.trim()) {
        current.thought = current.thought
          ? current.thought + '\n\n' + trimStructuralNewlines(thinking)
          : trimStructuralNewlines(thinking);
      }
      if (content.trim()) {
        current.reply = current.reply
          ? current.reply + '\n\n' + trimStructuralNewlines(content)
          : trimStructuralNewlines(content);
      }
      const usedModel = readStringField(record, ['model', 'modelId', 'model_id']);
      if (usedModel) current.model = usedModel;
      const stamp = normalizeTimestamp(record, ['created_at', 'createdAt', 'timestamp', 'ts']);
      if (stamp) current.timestamp = stamp;
      const inputTokens = readTokenField(record, ['input_tokens', 'inputTokens']);
      if (inputTokens !== null) current.actualInputTokens = inputTokens;
      const cacheRead = readTokenField(record, [
        'cache_read_tokens',
        'cachedReadTokens',
        'cacheReadTokens',
      ]);
      if (cacheRead !== null) current.cacheReadTokens = cacheRead;
      const outputTokens = readTokenField(record, ['output_tokens', 'outputTokens']);
      if (outputTokens !== null) {
        current.outputTokens = Math.max(0, current.outputTokens ?? 0) + outputTokens;
      }
    }
  });

  if (!opened) return [];
  flushCurrent();

  const records: AcpPromptTurnRecord[] = [];
  for (const turn of turns) {
    const sentTokens = sumSegmentTokens(turn.sentSegments);
    const thoughtText = String(turn.thought ?? '');
    const replyText = String(turn.reply ?? '');
    records.push({
      turn: {
        turnNumber: turn.turnNumber,
        mode: turn.mode === 'full' ? 'full' : 'incremental',
        timestamp: turn.timestamp,
        model: turn.model,
        // 磁盘历史无法还原原始酒馆 messages：恒为 null，绝不臆造。
        rawStTokens: null,
        sentTokens,
        actualInputTokens: turn.actualInputTokens,
        cacheReadTokens: turn.cacheReadTokens,
        outputTokens: turn.outputTokens,
        sentSegments: turn.sentSegments,
        thought: thoughtText
          ? {
              id: 'thought-' + String(turn.turnNumber),
              tokens: safeEstimate(estimate, thoughtText),
              content: thoughtText,
            }
          : null,
        reply: replyText
          ? {
              id: 'reply-' + String(turn.turnNumber),
              tokens: safeEstimate(estimate, replyText),
              content: replyText,
            }
          : null,
      },
      sendText: turn.sendText,
      inputTimestampMs: turn.inputTimestampMs,
      fromMemory: false,
    });
  }

  // 磁盘 transcript 内部的相邻重试步去重（只启用特征 1，不臆造内存统计）。
  const deduped = dedupeAdjacentRetrySteps(records, false);
  if (deduped.length <= ACP_PROMPT_MAX_TRANSCRIPT_TURNS) return deduped;
  return deduped.slice(deduped.length - ACP_PROMPT_MAX_TRANSCRIPT_TURNS);
}

/**
 * 只读解析 agy acp 自己的 transcript_full.jsonl（对外线协议形态）。
 *
 * @see readAcpTranscriptRecords 内部会先做相邻短窗口重试步去重。
 */
export function readAcpTranscriptTurns(
  transcriptPath: string,
  tokenEstimator: (text: string) => number,
): AcpPromptTurn[] {
  return readAcpTranscriptRecords(transcriptPath, tokenEstimator).map(
    (record) => record.turn,
  );
}

/**
 * 只读统计某会话磁盘 transcript 的**有效回合数**（用于 RAM 轨迹对齐绝对回合号）。
 *
 * 语义：与 {@link readAcpTranscriptRecords} 的重试步去重口径保持一致 —— 相邻两条
 * USER_INPUT 发送原文完全相同、时间差落在 {@link RETRY_DEDUPE_WINDOW_MS} 内且前
 * 一条没有有效回复正文时，视为 agy acp 内部自动重试步，只计 1 轮。这样重试发生后
 * 后续 RAM 轨迹的绝对轮号仍与磁盘去重后的轮号严格对齐。
 *
 * 文件缺失 / 不可读时返回 0，绝不抛错。流式解析，正文仅在内存中保留相邻一条用于
 * 判重（绝不落盘、绝不写日志），调用结束即释放。
 */
export function countAcpTranscriptTurns(transcriptPath: string): number {
  const filePath = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (!filePath) return 0;
  let count = 0;
  let hasLast = false;
  let lastText = '';
  let lastInputMs: number | null = null;
  /** 上一轮最终可用时间（USER_INPUT 缺失时间戳时回退到 PLANNER_RESPONSE 时间）。 */
  let lastTurnTimestampMs: number | null = null;
  let lastHadReply = false;
  readTextLines(filePath, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const upper = trimmed.toUpperCase();
    // 快速跳过与轮次判定无关的行（大小写不敏感，避免漏掉小写 type）。
    if (!upper.includes(TRANSCRIPT_USER_INPUT) && !upper.includes(TRANSCRIPT_PLANNER_RESPONSE)) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 坏行直接跳过。
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const type = String(record.type ?? '').trim().toUpperCase();

    if (type === TRANSCRIPT_USER_INPUT) {
      const inputText = normalizeDedupeSendText(
        readStringField(record, ['content', 'text', 'message', 'user_input']),
      );
      const inputMs = parseTimestampMs(
        normalizeTimestamp(record, ['created_at', 'createdAt', 'timestamp', 'ts']),
      );
      const lastReferenceMs = lastInputMs ?? lastTurnTimestampMs;
      const delta =
        hasLast && lastReferenceMs !== null && inputMs !== null
          ? inputMs - lastReferenceMs
          : null;
      const isRetryStep =
        hasLast &&
        lastText.length > 0 &&
        inputText.length > 0 &&
        inputText === lastText &&
        delta !== null &&
        delta >= 0 &&
        delta <= RETRY_DEDUPE_WINDOW_MS &&
        !lastHadReply;
      if (isRetryStep) {
        // 合并到上一轮：不增加计数，链尾更新为本次尝试。
        lastText = inputText;
        lastInputMs = inputMs;
        lastTurnTimestampMs = inputMs;
        lastHadReply = false;
        return;
      }
      count += 1;
      hasLast = true;
      lastText = inputText;
      lastInputMs = inputMs;
      lastTurnTimestampMs = inputMs;
      lastHadReply = false;
      return;
    }

    if (type === TRANSCRIPT_PLANNER_RESPONSE) {
      if (!hasLast) return;
      const content = normalizeNewlines(
        readStringField(record, ['content', 'text', 'message']),
      );
      if (content.trim()) lastHadReply = true;
      const stampMs = parseTimestampMs(
        normalizeTimestamp(record, ['created_at', 'createdAt', 'timestamp', 'ts']),
      );
      if (stampMs !== null) lastTurnTimestampMs = stampMs;
    }
  });
  return count;
}

/* ------------------------------------------------------------------ *
 * RAM 环形缓冲（绝不落盘）
 * ------------------------------------------------------------------ */

/** 运行期单回合轨迹（仅内存，进程退出即消失）。 */
export interface AcpPromptTurnTrace {
  sessionId: string;
  chatKey: string;
  turnNumber: number;
  mode: 'full' | 'incremental';
  timestamp: string;
  model: string;
  rawStTokens: number | null;
  sentTokens: number;
  sentSegments: AcpPromptSegment[];
  /** 本轮实际发送的完整正文（只存在于内存，绝不落盘 / 绝不写日志）。 */
  promptText: string;
  thought: AcpPromptThoughtOrReply | null;
  reply: AcpPromptThoughtOrReply | null;
  actualInputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
}

/**
 * 运行期轨迹环形缓冲（**纯内存，绝不持久化**）。
 *
 * - 每会话最多 {@link ACP_PROMPT_MAX_TRACE_TURNS} 回合（超出丢弃最旧）；
 * - 最多 {@link ACP_PROMPT_MAX_TRACE_SESSIONS} 个会话（LRU 淘汰）；
 * - 任何方法都绝不写盘、绝不写日志。
 */
export class AcpPromptTraceStore {
  private readonly sessions = new Map<string, AcpPromptTurnTrace[]>();

  /** 记录一回合轨迹（同会话超限时丢弃最旧；会话数超限时 LRU 淘汰）。 */
  recordTurn(trace: AcpPromptTurnTrace): void {
    if (!trace || typeof trace !== 'object') return;
    const sessionId = typeof trace.sessionId === 'string' ? trace.sessionId.trim() : '';
    if (!sessionId) return;
    const turnNumber =
      Number.isFinite(Number(trace.turnNumber)) && Number(trace.turnNumber) > 0
        ? Math.trunc(Number(trace.turnNumber))
        : 1;
    const entry: AcpPromptTurnTrace = {
      sessionId,
      chatKey: String(trace.chatKey ?? ''),
      turnNumber,
      mode: trace.mode === 'incremental' ? 'incremental' : 'full',
      timestamp: String(trace.timestamp ?? ''),
      model: String(trace.model ?? ''),
      rawStTokens:
        trace.rawStTokens === null || trace.rawStTokens === undefined
          ? null
          : Math.max(0, Math.trunc(Number(trace.rawStTokens) || 0)),
      sentTokens: Math.max(0, Math.trunc(Number(trace.sentTokens) || 0)),
      sentSegments: Array.isArray(trace.sentSegments)
        ? trace.sentSegments.map((segment) => ({ ...segment }))
        : [],
      promptText: String(trace.promptText ?? ''),
      thought: trace.thought ? { ...trace.thought } : null,
      reply: trace.reply ? { ...trace.reply } : null,
      actualInputTokens: normalizeOptionalToken(trace.actualInputTokens),
      cacheReadTokens: normalizeOptionalToken(trace.cacheReadTokens),
      outputTokens: normalizeOptionalToken(trace.outputTokens),
    };
    const existing = this.sessions.get(sessionId);
    const list = existing ? [...existing, entry] : [entry];
    // 环形缓冲：超过上限时丢弃最旧回合。
    const trimmed =
      list.length > ACP_PROMPT_MAX_TRACE_TURNS
        ? list.slice(list.length - ACP_PROMPT_MAX_TRACE_TURNS)
        : list;
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, trimmed);
    // LRU 淘汰：Map 的插入顺序即访问顺序。
    while (this.sessions.size > ACP_PROMPT_MAX_TRACE_SESSIONS) {
      const oldest = this.sessions.keys().next();
      if (oldest.done === true) break;
      this.sessions.delete(oldest.value);
    }
  }

  /**
   * 读取某会话的全部轨迹（**深拷贝**，绝不让调用方改坏内部状态）。
   *
   * 读取本身视为一次 LRU 访问：刷新该会话在淘汰队列中的位置。
   */
  getSessionTraces(sessionId: string): AcpPromptTurnTrace[] {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return [];
    const list = this.sessions.get(key);
    if (!list) return [];
    // 读取即视为一次访问：刷新 LRU 位置。
    this.sessions.delete(key);
    this.sessions.set(key, list);
    return list.map((trace) => ({
      ...trace,
      sentSegments: trace.sentSegments.map((segment) => ({ ...segment })),
      thought: trace.thought ? { ...trace.thought } : null,
      reply: trace.reply ? { ...trace.reply } : null,
    }));
  }

  /**
   * 按精确 ID 或合法短前缀（如 8 位 shortSessionId）在 RAM 中查找完整会话 ID。
   */
  findSessionIdByPrefix(sessionIdOrPrefix: string): string | null {
    const key = typeof sessionIdOrPrefix === 'string' ? sessionIdOrPrefix.trim() : '';
    if (!key) return null;
    if (this.sessions.has(key)) return key;
    const ids = [...this.sessions.keys()];
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      const candidate = ids[index]!;
      if (candidate.startsWith(key)) return candidate;
    }
    return null;
  }

  /**
   * 最近一个有轨迹的会话 ID。
   *
   * @param chatKey 非空时只在匹配该聊天键的会话里挑选。
   */
  getLatestSessionId(chatKey?: string): string | null {
    const key = typeof chatKey === 'string' ? chatKey.trim() : '';
    const ids = [...this.sessions.keys()];
    for (let index = ids.length - 1; index >= 0; index -= 1) {
      const sessionId = ids[index]!;
      if (!key) return sessionId;
      const list = this.sessions.get(sessionId);
      const lastTrace = list && list.length > 0 ? list[list.length - 1] : undefined;
      if (lastTrace && lastTrace.chatKey === key) return sessionId;
    }
    return null;
  }

  /** 当前保留的会话数（诊断 / 单测断言）。 */
  getSessionCount(): number {
    return this.sessions.size;
  }

  /** 清空某会话的轨迹（换新档时调用）。 */
  clearSession(sessionId: string): boolean {
    const key = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!key) return false;
    return this.sessions.delete(key);
  }

  /** 清空全部轨迹（clearUsage / 退出时调用）。 */
  clearAll(): void {
    this.sessions.clear();
  }
}

/** 可选 Token 字段归一化（缺失 / 非法一律 null）。 */
function normalizeOptionalToken(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.trunc(parsed);
}

/* ------------------------------------------------------------------ *
 * 响应装配
 * ------------------------------------------------------------------ */

/** buildAcpPromptsResponse() 的入参。 */
export interface AcpPromptsBuildOptions {
  /** 当前引擎模式（安全模式下同样可以按 sessionId 读取磁盘历史）。 */
  engineMode: 'acp' | 'safe';
  /** 目标 ACP 会话 ID（非法 / 缺失时不做任何磁盘读取）。 */
  sessionId?: string | null;
  /** 目标酒馆聊天键（用于在 RAM 里定位最近会话）。 */
  chatKey?: string | null;
  /** ACP 数据目录（缺省按 resolveAcpAppDataDir 解析）。 */
  acpAppDataDir?: string | null;
  /** 插件数据目录（用于读取 bridge-config.json 的 acpAppDataDir）。 */
  pluginDataDir?: string | null;
  /** 显式指定 transcript 路径（优先于自动解析，主要供单测注入）。 */
  transcriptPath?: string | null;
  /** 运行期内存轨迹（可选）。 */
  traceStore?: AcpPromptTraceStore | null;
  /** 当前真实生效的模型（缺省取最后一个回合的模型）。 */
  model?: string | null;
  /** 上下文窗口占用（无数据时 null）。 */
  contextUsedTokens?: number | null;
  contextSizeTokens?: number | null;
  /** 纯文本 Token 估算器（必须注入，避免与 acp-handler.ts 形成循环依赖）。 */
  tokenEstimator: (text: string) => number;
  /** 需要透传给前端的错误码（绝不包含任何正文）。 */
  error?: string;
}

/** 把 RAM 轨迹投影为线协议回合。 */
function turnFromTrace(trace: AcpPromptTurnTrace): AcpPromptTurn {
  return {
    turnNumber: trace.turnNumber,
    mode: trace.mode,
    timestamp: trace.timestamp,
    model: trace.model,
    rawStTokens: trace.rawStTokens,
    sentTokens: trace.sentTokens,
    actualInputTokens: trace.actualInputTokens,
    cacheReadTokens: trace.cacheReadTokens,
    outputTokens: trace.outputTokens,
    sentSegments: trace.sentSegments.map((segment) => ({ ...segment })),
    thought: trace.thought ? { ...trace.thought } : null,
    reply: trace.reply ? { ...trace.reply } : null,
  };
}

/** 取两个时间戳中较晚的一个（非法时间回落到非空值，绝不产生空时间戳）。 */
function pickLaterTimestamp(first: string, second: string): string {
  const firstMs = parseTimestampMs(first);
  const secondMs = parseTimestampMs(second);
  if (firstMs !== null && secondMs !== null) {
    return secondMs >= firstMs ? second : first;
  }
  return first || second;
}

/**
 * 用 RAM 精确值覆盖磁盘解析值；RAM 缺失的字段才回落到磁盘。
 *
 * 时间戳例外：RAM 记录的是发送时间，磁盘可能在 PLANNER_RESPONSE 上记录最终
 * 回复时间，因此取较晚者，保证重试合并后保留「最终成功的时间戳」。
 */
function mergeTurn(disk: AcpPromptTurn, memory: AcpPromptTurn): AcpPromptTurn {
  return {
    turnNumber: memory.turnNumber,
    mode: memory.mode,
    // 发送时间（RAM）与最终回复时间（磁盘）取较晚者，保留最终成功时间。
    timestamp: pickLaterTimestamp(memory.timestamp, disk.timestamp),
    model: memory.model || disk.model,
    rawStTokens: memory.rawStTokens,
    sentTokens: memory.sentTokens > 0 ? memory.sentTokens : disk.sentTokens,
    actualInputTokens: memory.actualInputTokens ?? disk.actualInputTokens,
    cacheReadTokens: memory.cacheReadTokens ?? disk.cacheReadTokens,
    outputTokens: memory.outputTokens ?? disk.outputTokens,
    // RAM 是一字不差的实际发送内容：非空即优先；为空才回落磁盘解析结果。
    sentSegments:
      memory.sentSegments.length > 0 ? memory.sentSegments : disk.sentSegments,
    thought: memory.thought ?? disk.thought,
    reply: memory.reply ?? disk.reply,
  };
}

/** 合并磁盘记录与同号 RAM 记录，同时保留内部去重元数据。 */
function mergeDiskAndMemoryRecord(
  disk: AcpPromptTurnRecord,
  memory: AcpPromptTurnRecord,
): AcpPromptTurnRecord {
  return {
    turn: mergeTurn(disk.turn, memory.turn),
    // RAM 的 promptText 是实际发送原文；缺失时才回落到磁盘原文。
    sendText: memory.sendText || disk.sendText,
    inputTimestampMs: memory.inputTimestampMs ?? disk.inputTimestampMs,
    fromMemory: true,
  };
}

/**
 * 装配 GET /ui/acp/prompts 响应。
 *
 * 合并策略（磁盘 = 全历史，RAM = 运行期精确真值）：
 * 1. 先以磁盘 transcript 的逐回合解析结果为底稿（解析时已做相邻短窗口重试步
 *    去重）；
 * 2. 再按**回合号**用 RAM 轨迹覆盖同号回合（sentSegments / rawStTokens / mode
 *    以 RAM 为准；ACP 官方 Token 与回复在 RAM 缺失时才回落磁盘）；
 * 3. 合并后再次做一次跨来源相邻重试步去重：RAM 绝对轮号与磁盘历史可能错位，
 *    仍可能留下 rawSt: null 的幽灵重复项，这里一并消除并重算连续轮次编号；
 * 4. transcript 文件尚未落盘（会话刚建立）时，整份数据直接来自 RAM；
 * 5. 两者皆空 -> source 为 empty 且 turns 为空数组。
 *
 * totalSavedTokens 只在 rawStTokens 非 null 的回合上累加
 * max(0, rawStTokens - sentTokens)。
 */
export function buildAcpPromptsResponse(options: AcpPromptsBuildOptions): AcpPromptsResponse {
  const request =
    options && typeof options === 'object' ? options : ({} as AcpPromptsBuildOptions);
  const engineMode: 'acp' | 'safe' = request.engineMode === 'safe' ? 'safe' : 'acp';
  const chatKey = typeof request.chatKey === 'string' ? request.chatKey.trim() : '';
  const rawSessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
  const sessionId = isValidAcpSessionId(rawSessionId) ? rawSessionId : null;

  const base: AcpPromptsResponse = {
    ok: true,
    engineMode,
    sessionId,
    chatKey,
    model: typeof request.model === 'string' ? request.model.trim() : '',
    contextUsedTokens: normalizeOptionalToken(request.contextUsedTokens),
    contextSizeTokens: normalizeOptionalToken(request.contextSizeTokens),
    totalSavedTokens: 0,
    source: 'empty',
    turns: [],
  };
  if (request.error) base.error = String(request.error);

  // ---- 解析完整 sessionId（兼容调用明细传入的 8 位 shortSessionId 前缀） ----
  const store = request.traceStore ?? null;
  let resolvedSessionId = sessionId;
  const appDataDir =
    typeof request.transcriptPath === 'string' && request.transcriptPath.trim()
      ? ''
      : resolveAcpAppDataDir({
          acpAppDataDir: request.acpAppDataDir ?? null,
          pluginDataDir: request.pluginDataDir ?? null,
        });
  if (resolvedSessionId) {
    const matchedRam = store?.findSessionIdByPrefix(resolvedSessionId) ?? null;
    if (matchedRam) {
      resolvedSessionId = matchedRam;
    } else if (appDataDir) {
      const matchedDisk = resolveAcpSessionIdPrefix(appDataDir, resolvedSessionId);
      if (matchedDisk) resolvedSessionId = matchedDisk;
    }
  }

  // ---- RAM 轨迹 ----------------------------------------------------
  let memoryTraces: AcpPromptTurnTrace[] = [];
  if (store) {
    if (resolvedSessionId) {
      memoryTraces = store.getSessionTraces(resolvedSessionId);
    } else {
      const fallbackId = store.getLatestSessionId(chatKey || undefined);
      if (fallbackId) {
        resolvedSessionId = fallbackId;
        memoryTraces = store.getSessionTraces(fallbackId);
      }
    }
  }

  // ---- 磁盘 transcript（只读） --------------------------------------
  let transcriptPath = '';
  if (typeof request.transcriptPath === 'string' && request.transcriptPath.trim()) {
    transcriptPath = request.transcriptPath.trim();
  } else if (resolvedSessionId && appDataDir) {
    transcriptPath = resolveAcpTranscriptPath(appDataDir, resolvedSessionId) ?? '';
  }
  let diskRecords: AcpPromptTurnRecord[] = [];
  if (transcriptPath) {
    try {
      diskRecords = readAcpTranscriptRecords(transcriptPath, request.tokenEstimator);
    } catch {
      diskRecords = [];
    }
  }

  // ---- 合并 --------------------------------------------------------
  // 先按回合号把 RAM 精确轨迹覆盖到磁盘记录上，再对相邻回合做一次跨来源
  // 重试步去重：磁盘已经去过重，但 RAM 绝对轮号与磁盘历史可能错位，仍可能
  // 留下 rawSt: null 的幽灵重复项，这里一并消除。
  const merged = new Map<number, AcpPromptTurnRecord>();
  for (const record of diskRecords) merged.set(record.turn.turnNumber, record);
  for (const trace of memoryTraces) {
    const memoryTurn = turnFromTrace(trace);
    const memoryRecord: AcpPromptTurnRecord = {
      turn: memoryTurn,
      sendText: normalizeDedupeSendText(trace.promptText),
      inputTimestampMs: parseTimestampMs(trace.timestamp),
      fromMemory: true,
    };
    const diskRecord = merged.get(memoryTurn.turnNumber);
    merged.set(
      memoryTurn.turnNumber,
      diskRecord ? mergeDiskAndMemoryRecord(diskRecord, memoryRecord) : memoryRecord,
    );
  }
  const ordered = [...merged.values()].sort(
    (left, right) => left.turn.turnNumber - right.turn.turnNumber,
  );
  const turns = dedupeAdjacentRetrySteps(ordered, true).map((record) => record.turn);

  const hasMemory = memoryTraces.length > 0;
  const hasDisk = diskRecords.length > 0;
  const source: AcpPromptsResponse['source'] =
    hasMemory && hasDisk
      ? 'memory+transcript'
      : hasDisk
        ? 'transcript'
        : hasMemory
          ? 'memory'
          : 'empty';

  let totalSavedTokens = 0;
  for (const turn of turns) {
    if (turn.rawStTokens === null) continue;
    totalSavedTokens += Math.max(0, turn.rawStTokens - turn.sentTokens);
  }

  const model =
    base.model ||
    [...turns].reverse().reduce<string>((found, turn) => found || turn.model, '');

  return {
    ...base,
    sessionId: resolvedSessionId,
    model,
    totalSavedTokens,
    source,
    turns,
  };
}

/** 安全模式下 GET /ui/acp/prompts 的空响应（前端可直接渲染空态）。 */
export function emptyAcpPromptsResponse(
  options: {
    engineMode?: 'acp' | 'safe';
    sessionId?: string | null;
    chatKey?: string | null;
    error?: string;
  } = {},
): AcpPromptsResponse {
  const engineMode: 'acp' | 'safe' = options.engineMode === 'acp' ? 'acp' : 'safe';
  const rawSessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  return {
    ok: true,
    engineMode,
    sessionId: isValidAcpSessionId(rawSessionId) ? rawSessionId : null,
    chatKey: typeof options.chatKey === 'string' ? options.chatKey.trim() : '',
    model: '',
    contextUsedTokens: null,
    contextSizeTokens: null,
    totalSavedTokens: 0,
    source: 'empty',
    turns: [],
    ...(options.error ? { error: String(options.error) } : {}),
  };
}
