/**
 * ACP 三层提示词编排核心引擎（前后端共享，零第三方依赖、零 `node:*` 依赖）。
 *
 * 三层：
 * - `AGENTS.md`（Layer 0，最高优先级，UTF-8 硬上限 24,000 B）；
 * - `systemPrompt`（Layer 0 系统层，前置内置禁工具护栏后追加）；
 * - 尾部提醒（Layer N，支持锚点 / 全文引用与尾部独立条目）。
 *
 * 本模块只做纯数据编译、严格边界解析与防御性规范化，绝不读写磁盘、绝不
 * 输出提示词正文到任何日志。Node.js 18+ 与浏览器均可直接打包使用。
 */

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** `AGENTS.md` 精确 UTF-8 字节上限（24,000 B）。 */
export const AGENTS_MD_MAX_BYTES = 24000;

/** 尾部提醒「隔 N 轮」最小值。 */
export const TAIL_INTERVAL_MIN = 2;

/** 尾部提醒「隔 N 轮」最大值。 */
export const TAIL_INTERVAL_MAX = 50;

/** 尾部提醒「隔 N 轮」默认值。 */
export const TAIL_INTERVAL_DEFAULT = 5;

/* ------------------------------------------------------------------ *
 * 核心类型（与实施方案第二节逐字段对齐）
 * ------------------------------------------------------------------ */

/** 三个可独立编辑 / 直发的提示词分区。 */
export type PromptLayerSection = 'agents' | 'systemPrompt' | 'tail';

/** 单条提示词条目（头部条目或尾部独立条目）。 */
export interface PromptLayerItem {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
}

/** 尾部引用来源分区。 */
export type TailRefSource = 'agents' | 'systemPrompt';

/** 尾部引用样式：锚点（省字）或全文。 */
export type TailRefStyle = 'anchor' | 'full';

/** 尾部提醒触发模式。 */
export type TailTriggerMode = 'off' | 'every' | 'interval' | 'manual';

/** 尾部对某条头部提示词的引用。 */
export interface TailPromptRef {
  source: TailRefSource;
  itemId: string;
  style: TailRefStyle;
}

/** 某区存在编辑器无法识别的 Raw 内容时的逐字节直发快照。 */
export interface RawPassthroughBlock {
  raw: string;
  unrecognizedBytes: number;
  strayCount: number;
}

/** ACP 提示词编排持久化配置（`acp-prompt-layers.json`）。 */
export interface AcpPromptLayersConfig {
  version: 1;
  agents: PromptLayerItem[];
  systemPrompt: PromptLayerItem[];
  tail: {
    mode: TailTriggerMode;
    /** 2..50，默认 5。 */
    intervalTurns: number;
    /**
     * 尾部提醒触发时是否同时重灌酒馆完整静态预设，默认 `false`。
     *
     * 该开关只供服务端在每轮请求时从酒馆静态预设动态抽取内容，**不参与**
     * `compileTailSection` 的静态 XML 编译（见该函数文档）。
     */
    includeFullPreset: boolean;
    refs: TailPromptRef[];
    ownItems: PromptLayerItem[];
  };
  /** 各区独立：非 null 表示该区存在编辑器无法识别的 Raw 内容，按 raw 逐字节原样发给模型。 */
  rawPassthrough: {
    agents: RawPassthroughBlock | null;
    systemPrompt: RawPassthroughBlock | null;
    tail: RawPassthroughBlock | null;
  };
}

/** 编译后三区体积统计（供前端进度条 / 服务端硬校验共享）。 */
export interface AcpPromptLayersCompiledInfo {
  agentsBytes: number;
  systemPromptBytes: number;
  tailBytes: number;
  agentsMaxBytes: number;
}

/** 提示词编排作用域：全局默认 / 单个酒馆对话。 */
export type PromptLayersScope = 'global' | 'chat';

/** 单个酒馆对话的专属提示词覆盖项（持久化于 `acp-prompt-layers.json` 的 `chatOverrides`）。 */
export interface AcpPromptLayersChatOverride {
  config: AcpPromptLayersConfig;
  /** 展示用酒馆对话标题（可选，如 `角色名 · 聊天存档`）。 */
  label?: string;
  /** 最近更新时间戳（毫秒）。 */
  updatedAt: number;
}

/** 下拉框候选酒馆对话条目（由服务端汇总当前对话 + 已定制对话 + 历史对话）。 */
export interface AcpPromptLayersChatScopeOption {
  chatKey: string;
  label: string;
  /** 该对话是否已启用单独定制。 */
  hasOverride: boolean;
  /** 是否为酒馆当前正在打开的活跃对话。 */
  isActive: boolean;
  /** 该对话是否已建立活跃 ACP 会话（用于决定是否允许提示换新会话）。 */
  hasActiveSession: boolean;
}

/** 启用或重置单个酒馆对话专属提示词的请求体（`POST /ui/acp/prompt-layers/chat-override`）。 */
export interface AcpPromptLayersChatOverrideRequest {
  action: 'enable' | 'reset';
  chatKey: string;
  label?: string;
  /** `action === 'enable'` 时的初始内容来源：从全局默认复制（默认）或空白起步。 */
  copyFrom?: 'global' | 'empty';
}

/** 提示词编排 API 统一载荷（Wave 2 前后端共享，所有新增字段均可选以保持 100% 向后兼容）。 */
export interface AcpPromptLayersApiPayload {
  config: AcpPromptLayersConfig;
  compiled: AcpPromptLayersCompiledInfo;
  guardrailText: string;
  pendingManualTrigger: boolean;
  systemPromptNeedsSessionRefresh?: boolean;
  migratedFromLegacyKeepAlive?: boolean;
  /** 本次载荷对应的作用域（缺省按 `'global'` 处理）。 */
  scope?: PromptLayersScope;
  /** 当 `scope === 'chat'` 时的目标酒馆对话键（全局时为空串）。 */
  chatKey?: string;
  /** 目标对话是否已启用单独定制（全局时为 `false`）。 */
  hasOverride?: boolean;
  /** 目标对话是否已建立活跃 ACP 会话（大厅未进对话或首轮未发为 `false`）。 */
  hasActiveSession?: boolean;
  /** 酒馆当前正在打开的活跃对话键（大厅未进对话时为空串）。 */
  activeChatKey?: string;
  /** 下拉菜单候选会话列表（当前对话置顶 → 已定制 → 其余历史对话）。 */
  chatScopes?: AcpPromptLayersChatScopeOption[];
}

/** 保存提示词编排配置的请求体。 */
export interface SaveAcpPromptLayersRequest {
  config: AcpPromptLayersConfig;
  scope?: PromptLayersScope;
  chatKey?: string;
  chatLabel?: string;
}

/* ------------------------------------------------------------------ *
 * 辅助 DTO
 * ------------------------------------------------------------------ */

/** 三区结构化编译结果。 */
export interface PromptLayersCompiledSections {
  agents: string;
  systemPrompt: string;
  tail: string;
}

/** 头部 Raw 解析结果。 */
export interface PromptHeadParseResult {
  items: PromptLayerItem[];
  strayFragments: string[];
  strayCount: number;
  unrecognizedBytes: number;
}

/** 尾部 Raw 解析结果。 */
export interface PromptTailParseResult {
  refs: TailPromptRef[];
  ownItems: PromptLayerItem[];
  strayFragments: string[];
  strayCount: number;
  unrecognizedBytes: number;
}

/** 实时未识别检测结果。 */
export interface RawUnrecognizedInfo {
  hasUnrecognized: boolean;
  strayCount: number;
  unrecognizedBytes: number;
  strayFragments: string[];
}

/** `validatePromptLayersConfig` 的联合结果。 */
export type PromptLayersValidationResult =
  | { ok: true; agentsBytes: number }
  | {
      ok: false;
      code: 'AGENTS_MD_TOO_LARGE' | 'INVALID_CONFIG';
      message: string;
      agentsBytes: number;
      maxBytes: number;
    };

/** `applyRawEdits` 的三区 Raw 输入。 */
export interface AcpPromptLayersRawInputs {
  agents: string;
  systemPrompt: string;
  tail: string;
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

const textEncoder = new TextEncoder();

/** 计算文本的精确 UTF-8 字节数（浏览器 / Node 18+ 通用）。 */
export function utf8ByteLength(text: string): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return textEncoder.encode(text).length;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isTailRefSource(value: unknown): value is TailRefSource {
  return value === 'agents' || value === 'systemPrompt';
}

function isTailTriggerMode(value: unknown): value is TailTriggerMode {
  return value === 'off' || value === 'every' || value === 'interval' || value === 'manual';
}

/* ------------------------------------------------------------------ *
 * 标题 / 名称安全规范化
 * ------------------------------------------------------------------ */

/** 提示词标题规范化：CRLF → LF、去除首尾空白；空标题回落 `未命名`。 */
function canonicalPromptName(name: string): string {
  const normalized = readString(name).replace(/\r\n?/g, '\n').trim();
  return normalized;
}

function promptNameKey(name: string): string {
  return canonicalPromptName(name) || '未命名';
}

/** XML 属性中的标题安全转义，确保任意标题都不会破坏闭合解析。 */
function escapePromptTitle(name: string): string {
  return promptNameKey(name)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '&#10;');
}

/** 转义标题的反向解码（只解一层，避免二次解码）。 */
function decodePromptTitle(raw: string): string {
  return readString(raw)
    .replace(/&#10;/g, '\n')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 锚点行中的标题规范化：换行折叠为空格、`」` 替换为 `】`，保证单行可解析。 */
function anchorTitle(name: string): string {
  return promptNameKey(name)
    .replace(/\r\n?|\n/g, ' ')
    .replace(/」/g, '】')
    .trim() || '未命名';
}

/* ------------------------------------------------------------------ *
 * 编译
 * ------------------------------------------------------------------ */

/** 编译单个 `<prompt>` 块。 */
function compilePromptBlock(name: string, content: string): string {
  return `<prompt name="${escapePromptTitle(name)}">\n${content.trim()}\n</prompt>`;
}

/** 编译头部区（`agents` / `systemPrompt`）；只包含启用且正文非空的条目。 */
export function compileHeadItems(items: PromptLayerItem[]): string {
  const source = Array.isArray(items) ? items : [];
  const blocks: string[] = [];
  for (const item of source) {
    if (!item || item.enabled !== true) continue;
    const content = readString(item.content);
    if (!content.trim()) continue;
    blocks.push(compilePromptBlock(readString(item.name), content));
  }
  return blocks.join('\n\n');
}

/** 格式化尾部锚点引用行（与解析器严格互逆）。 */
export function formatTailAnchorLine(source: TailRefSource, itemName: string): string {
  const tag = source === 'systemPrompt' ? 'systemPrompt' : 'AGENTS.md';
  return `- 严格执行上方 ${tag} 中的「${anchorTitle(itemName)}」`;
}

/** 编译尾部区：锚点引用块 → 全文引用块 → 尾部独立条目，块间以 `\n\n` 连接。 */
export function compileTailSection(config: AcpPromptLayersConfig): string {
  const agents = Array.isArray(config?.agents) ? config.agents : [];
  const systemPrompt = Array.isArray(config?.systemPrompt) ? config.systemPrompt : [];
  const tail = config?.tail;
  const refs = Array.isArray(tail?.refs) ? tail.refs : [];
  const ownItems = Array.isArray(tail?.ownItems) ? tail.ownItems : [];

  const byKey = new Map<string, PromptLayerItem>();
  for (const item of agents) {
    if (item && typeof item.id === 'string') byKey.set(`agents:${item.id}`, item);
  }
  for (const item of systemPrompt) {
    if (item && typeof item.id === 'string') byKey.set(`systemPrompt:${item.id}`, item);
  }

  const anchorLines: string[] = [];
  const fullBlocks: string[] = [];
  const seen = new Set<string>();

  for (const ref of refs) {
    if (!ref || !isTailRefSource(ref.source) || typeof ref.itemId !== 'string') continue;
    const key = `${ref.source}:${ref.itemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = byKey.get(key);
    if (!item || item.enabled !== true) continue;
    const content = readString(item.content);
    if (!content.trim()) continue;
    if (ref.style === 'full') {
      fullBlocks.push(compilePromptBlock(readString(item.name), content));
    } else {
      anchorLines.push(formatTailAnchorLine(ref.source, readString(item.name)));
    }
  }

  const parts: string[] = [];
  if (anchorLines.length > 0) {
    parts.push(`<tail-refs>\n${anchorLines.join('\n')}\n</tail-refs>`);
  }
  if (fullBlocks.length > 0) {
    parts.push(fullBlocks.join('\n\n'));
  }
  for (const item of ownItems) {
    if (!item || item.enabled !== true) continue;
    const content = readString(item.content);
    if (!content.trim()) continue;
    parts.push(compilePromptBlock(readString(item.name), content));
  }
  return parts.join('\n\n');
}

/** 三区结构化编译（完全忽略 `rawPassthrough`）。 */
export function compileStructuredSections(config: AcpPromptLayersConfig): PromptLayersCompiledSections {
  return {
    agents: compileHeadItems(Array.isArray(config?.agents) ? config.agents : []),
    systemPrompt: compileHeadItems(Array.isArray(config?.systemPrompt) ? config.systemPrompt : []),
    tail: compileTailSection(config),
  };
}

/** 读取实际生效的三区文本：存在 Raw 直通块时原样返回其 `raw`。 */
export function getEffectiveCompiled(config: AcpPromptLayersConfig): PromptLayersCompiledSections {
  const structured = compileStructuredSections(config);
  const rawPassthrough = config?.rawPassthrough;
  const result: PromptLayersCompiledSections = { ...structured };
  for (const section of ['agents', 'systemPrompt', 'tail'] as const) {
    const block = rawPassthrough?.[section];
    if (block && typeof block.raw === 'string') {
      result[section] = block.raw;
    }
  }
  return result;
}

/** 三区生效体积统计。 */
export function getCompiledStats(config: AcpPromptLayersConfig): AcpPromptLayersCompiledInfo {
  const compiled = getEffectiveCompiled(config);
  return {
    agentsBytes: utf8ByteLength(compiled.agents),
    systemPromptBytes: utf8ByteLength(compiled.systemPrompt),
    tailBytes: utf8ByteLength(compiled.tail),
    agentsMaxBytes: AGENTS_MD_MAX_BYTES,
  };
}

/* ------------------------------------------------------------------ *
 * 配置创建 / 规范化 / 校验 / 引用清理
 * ------------------------------------------------------------------ */

/** 创建全空配置（尾部默认关闭，间隔默认 5 轮）。 */
export function createEmptyPromptLayersConfig(): AcpPromptLayersConfig {
  return {
    version: 1,
    agents: [],
    systemPrompt: [],
    tail: {
      mode: 'off',
      intervalTurns: TAIL_INTERVAL_DEFAULT,
      includeFullPreset: false,
      refs: [],
      ownItems: [],
    },
    rawPassthrough: {
      agents: null,
      systemPrompt: null,
      tail: null,
    },
  };
}

function makeUniqueId(prefix: string, index: number, used: Set<string>): string {
  const base = `${prefix}-${String(index + 1)}`;
  let candidate = base;
  let suffix = 1;
  while (used.has(candidate)) {
    candidate = `${base}-${String(suffix)}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function normalizeIntervalTurns(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return TAIL_INTERVAL_DEFAULT;
  const truncated = Math.trunc(numeric);
  if (truncated < TAIL_INTERVAL_MIN) return TAIL_INTERVAL_MIN;
  if (truncated > TAIL_INTERVAL_MAX) return TAIL_INTERVAL_MAX;
  return truncated;
}

function normalizeCount(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(numeric));
}

function normalizeItems(
  input: unknown,
  prefix: string,
  usedIds: Set<string>,
): PromptLayerItem[] {
  const result: PromptLayerItem[] = [];
  for (const raw of readArray(input)) {
    const record = asRecord(raw);
    if (!record) continue;
    const name = readString(record.name);
    const content = readString(record.content);
    if (!name.trim() && !content.trim()) continue;
    const enabled = typeof record.enabled === 'boolean' ? record.enabled : true;
    const rawId = typeof record.id === 'string' ? record.id : '';
    const id = rawId.length > 0 && !usedIds.has(rawId)
      ? rawId
      : makeUniqueId(prefix, result.length, usedIds);
    usedIds.add(id);
    result.push({ id, name, content, enabled });
  }
  return result;
}

function normalizeRefs(
  input: unknown,
  headItems: Map<string, PromptLayerItem>,
): TailPromptRef[] {
  const result: TailPromptRef[] = [];
  const seen = new Set<string>();
  for (const raw of readArray(input)) {
    const record = asRecord(raw);
    if (!record || !isTailRefSource(record.source)) continue;
    const itemId = readString(record.itemId);
    if (!itemId) continue;
    const key = `${record.source}:${itemId}`;
    if (seen.has(key) || !headItems.has(key)) continue;
    seen.add(key);
    result.push({
      source: record.source,
      itemId,
      style: record.style === 'full' ? 'full' : 'anchor',
    });
  }
  return result;
}

function normalizeRawPassthroughBlock(value: unknown): RawPassthroughBlock | null {
  const record = asRecord(value);
  if (!record || typeof record.raw !== 'string' || record.raw.length === 0) return null;
  return {
    raw: record.raw,
    unrecognizedBytes: normalizeCount(record.unrecognizedBytes),
    strayCount: normalizeCount(record.strayCount),
  };
}

/**
 * 完整防御性规范化：修复缺省字段、clamp `intervalTurns` 到 `2..50`、
 * 去重并清理无效尾部引用、保证 `rawPassthrough` 结构合法。
 */
export function normalizePromptLayersConfig(input: unknown): AcpPromptLayersConfig {
  const record = asRecord(input);
  const agents = normalizeItems(record?.agents, 'ag', new Set<string>());
  const systemPrompt = normalizeItems(record?.systemPrompt, 'sp', new Set<string>());

  const headItems = new Map<string, PromptLayerItem>();
  for (const item of agents) headItems.set(`agents:${item.id}`, item);
  for (const item of systemPrompt) headItems.set(`systemPrompt:${item.id}`, item);

  const tail = asRecord(record?.tail);
  const tailMode = isTailTriggerMode(tail?.mode) ? tail.mode : 'off';
  const intervalTurns = normalizeIntervalTurns(tail?.intervalTurns);
  const refs = normalizeRefs(tail?.refs, headItems);
  const ownItems = normalizeItems(tail?.ownItems, 'tl', new Set<string>());

  const rawPassthrough = asRecord(record?.rawPassthrough);
  return {
    version: 1,
    agents,
    systemPrompt,
    tail: {
      mode: tailMode,
      intervalTurns,
      includeFullPreset: tail?.includeFullPreset === true,
      refs,
      ownItems,
    },
    rawPassthrough: {
      agents: normalizeRawPassthroughBlock(rawPassthrough?.agents),
      systemPrompt: normalizeRawPassthroughBlock(rawPassthrough?.systemPrompt),
      tail: normalizeRawPassthroughBlock(rawPassthrough?.tail),
    },
  };
}

/** 删除指向不存在头部条目的尾部引用，并顺带去重（停用但存在的条目保留）。 */
export function pruneDanglingTailRefs(config: AcpPromptLayersConfig): AcpPromptLayersConfig {
  const agents = Array.isArray(config?.agents) ? config.agents : [];
  const systemPrompt = Array.isArray(config?.systemPrompt) ? config.systemPrompt : [];
  const valid = new Set<string>();
  for (const item of agents) {
    if (item && typeof item.id === 'string') valid.add(`agents:${item.id}`);
  }
  for (const item of systemPrompt) {
    if (item && typeof item.id === 'string') valid.add(`systemPrompt:${item.id}`);
  }

  const refs: TailPromptRef[] = [];
  const seen = new Set<string>();
  const sourceRefs = Array.isArray(config?.tail?.refs) ? config.tail.refs : [];
  for (const ref of sourceRefs) {
    if (!ref || !isTailRefSource(ref.source) || typeof ref.itemId !== 'string') continue;
    const key = `${ref.source}:${ref.itemId}`;
    if (!valid.has(key) || seen.has(key)) continue;
    seen.add(key);
    refs.push({
      source: ref.source,
      itemId: ref.itemId,
      style: ref.style === 'full' ? 'full' : 'anchor',
    });
  }

  return {
    version: 1,
    agents: agents.map((item) => ({ ...item })),
    systemPrompt: systemPrompt.map((item) => ({ ...item })),
    tail: {
      mode: isTailTriggerMode(config?.tail?.mode) ? config.tail.mode : 'off',
      intervalTurns: normalizeIntervalTurns(config?.tail?.intervalTurns),
      includeFullPreset: config?.tail?.includeFullPreset === true,
      refs,
      ownItems: (Array.isArray(config?.tail?.ownItems) ? config.tail.ownItems : []).map((item) => ({
        ...item,
      })),
    },
    rawPassthrough: {
      agents: config?.rawPassthrough?.agents ? { ...config.rawPassthrough.agents } : null,
      systemPrompt: config?.rawPassthrough?.systemPrompt
        ? { ...config.rawPassthrough.systemPrompt }
        : null,
      tail: config?.rawPassthrough?.tail ? { ...config.rawPassthrough.tail } : null,
    },
  };
}

/** 丢弃某区 Raw 直通快照，恢复按结构化条目编译。 */
export function discardRawPassthrough(
  config: AcpPromptLayersConfig,
  section: PromptLayerSection,
): AcpPromptLayersConfig {
  const next = pruneDanglingTailRefs(config);
  next.rawPassthrough[section] = null;
  return next;
}

/** 防御性结构校验（只校验编译路径实际访问的字段）。 */
function isStructurallyValidConfig(config: unknown): config is AcpPromptLayersConfig {
  const record = asRecord(config);
  if (!record || record.version !== 1) return false;
  if (!Array.isArray(record.agents) || !Array.isArray(record.systemPrompt)) return false;

  const tail = asRecord(record.tail);
  if (!tail || !Array.isArray(tail.refs) || !Array.isArray(tail.ownItems)) return false;
  if (!isTailTriggerMode(tail.mode) || typeof tail.intervalTurns !== 'number') return false;

  const rawPassthrough = asRecord(record.rawPassthrough);
  if (!rawPassthrough) return false;
  for (const section of ['agents', 'systemPrompt', 'tail'] as const) {
    const block = rawPassthrough[section];
    if (block === null) continue;
    const blockRecord = asRecord(block);
    if (!blockRecord || typeof blockRecord.raw !== 'string') return false;
  }

  const validItem = (value: unknown): boolean => {
    const item = asRecord(value);
    return (
      !!item &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.content === 'string' &&
      typeof item.enabled === 'boolean'
    );
  };
  for (const item of record.agents) if (!validItem(item)) return false;
  for (const item of record.systemPrompt) if (!validItem(item)) return false;
  for (const item of tail.ownItems) if (!validItem(item)) return false;
  for (const ref of tail.refs) {
    const refRecord = asRecord(ref);
    if (
      !refRecord ||
      !isTailRefSource(refRecord.source) ||
      typeof refRecord.itemId !== 'string' ||
      (refRecord.style !== 'anchor' && refRecord.style !== 'full')
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 校验 `AGENTS.md` 生效 UTF-8 体积是否 <= 24,000 B。
 *
 * 错误消息只包含字节数与上限，严禁包含任何提示词正文。
 */
export function validatePromptLayersConfig(
  config: AcpPromptLayersConfig,
): PromptLayersValidationResult {
  if (!isStructurallyValidConfig(config)) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: '提示词配置结构无效，无法校验 AGENTS.md 体积。',
      agentsBytes: 0,
      maxBytes: AGENTS_MD_MAX_BYTES,
    };
  }
  const agentsBytes = utf8ByteLength(getEffectiveCompiled(config).agents);
  if (agentsBytes <= AGENTS_MD_MAX_BYTES) {
    return { ok: true, agentsBytes };
  }
  return {
    ok: false,
    code: 'AGENTS_MD_TOO_LARGE',
    message: `AGENTS.md 超出上限：当前 ${agentsBytes} B > ${AGENTS_MD_MAX_BYTES} B。`,
    agentsBytes,
    maxBytes: AGENTS_MD_MAX_BYTES,
  };
}

/* ------------------------------------------------------------------ *
 * 严格边界解析器
 * ------------------------------------------------------------------ */

interface PromptBlockScan {
  title: string;
  body: string;
}

interface TagOpening {
  start: number;
  end: number;
  kind: 'prompt' | 'tail-refs';
  titleRaw: string;
}

interface ClosingTag {
  start: number;
  end: number;
}

interface HeadScanResult {
  blocks: PromptBlockScan[];
  strays: string[];
}

type TailScanEvent =
  | { kind: 'stray'; text: string }
  | { kind: 'tail-refs'; lines: string[] }
  | { kind: 'prompt'; title: string; body: string };

function pushStray(list: string[], text: string): void {
  const trimmed = text.trim();
  if (trimmed) list.push(trimmed);
}

/**
 * 查找下一个带换行的开标签。
 *
 * 只把「开标签后紧跟换行」的标签视为候选块起点，避免把正文里的一行内
 * `<prompt ...>` 文本误当成新块。
 */
function findNextTagOpening(src: string, from: number, allowTailRefs: boolean): TagOpening | null {
  const re = allowTailRefs
    ? /<tail-refs>|<prompt\s+name="([^"\n]+)">/g
    : /<prompt\s+name="([^"\n]+)">/g;
  re.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = re.exec(src)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (!src.startsWith('\n', end) && !src.startsWith('\r\n', end)) continue;
    if (match[0] === '<tail-refs>') {
      return { start, end, kind: 'tail-refs', titleRaw: '' };
    }
    return { start, end, kind: 'prompt', titleRaw: match[1] ?? '' };
  }
  return null;
}

/** 查找闭合标签；闭合标签前必须有换行（与编译格式严格互逆）。 */
function findClosingTag(src: string, from: number, tag: 'prompt' | 'tail-refs'): ClosingTag | null {
  const re = tag === 'prompt' ? /\r?\n<\/prompt>/g : /\r?\n<\/tail-refs>/g;
  re.lastIndex = from;
  const match = re.exec(src);
  if (!match) return null;
  return { start: match.index, end: match.index + match[0].length };
}

function bodyStartAfterNewline(src: string, openEnd: number): number {
  return openEnd + (src.startsWith('\r\n', openEnd) ? 2 : 1);
}

/** 扫描头部 Raw：返回合法 `<prompt>` 块与游离片段（保持原始出现顺序）。 */
function scanHeadRaw(raw: string): HeadScanResult {
  const src = readString(raw);
  const blocks: PromptBlockScan[] = [];
  const strays: string[] = [];
  let cursor = 0;

  while (cursor < src.length) {
    const open = findNextTagOpening(src, cursor, false);
    if (!open) {
      pushStray(strays, src.slice(cursor));
      break;
    }
    pushStray(strays, src.slice(cursor, open.start));

    const bodyStart = bodyStartAfterNewline(src, open.end);
    const close = findClosingTag(src, bodyStart, 'prompt');
    const nextOpen = findNextTagOpening(src, bodyStart, false);
    if (!close || (nextOpen && nextOpen.start < close.start)) {
      // 未闭合块：只吞到下一个开标签之前，绝不越界吞并相邻合法条目。
      const end = nextOpen ? nextOpen.start : src.length;
      pushStray(strays, src.slice(open.start, end));
      if (!nextOpen) break;
      cursor = nextOpen.start;
      continue;
    }

    const title = canonicalPromptName(decodePromptTitle(open.titleRaw));
    const body = src.slice(bodyStart, close.start).trim();
    if (!title || !body) {
      pushStray(strays, src.slice(open.start, close.end));
    } else {
      blocks.push({ title, body });
    }
    cursor = close.end;
  }

  return { blocks, strays };
}

/** 扫描尾部 Raw：把 `<tail-refs>`、`<prompt>`、游离文本按出现顺序切成事件。 */
function scanTailRaw(raw: string): TailScanEvent[] {
  const src = readString(raw);
  const events: TailScanEvent[] = [];
  let cursor = 0;

  while (cursor < src.length) {
    const open = findNextTagOpening(src, cursor, true);
    if (!open) {
      const gap = src.slice(cursor).trim();
      if (gap) events.push({ kind: 'stray', text: gap });
      break;
    }
    const gap = src.slice(cursor, open.start).trim();
    if (gap) events.push({ kind: 'stray', text: gap });

    const bodyStart = bodyStartAfterNewline(src, open.end);
    if (open.kind === 'prompt') {
      const close = findClosingTag(src, bodyStart, 'prompt');
      const nextOpen = findNextTagOpening(src, bodyStart, true);
      if (!close || (nextOpen && nextOpen.start < close.start)) {
        const end = nextOpen ? nextOpen.start : src.length;
        const fragment = src.slice(open.start, end).trim();
        if (fragment) events.push({ kind: 'stray', text: fragment });
        if (!nextOpen) break;
        cursor = nextOpen.start;
        continue;
      }
      const title = canonicalPromptName(decodePromptTitle(open.titleRaw));
      const body = src.slice(bodyStart, close.start).trim();
      if (!title || !body) {
        const fragment = src.slice(open.start, close.end).trim();
        if (fragment) events.push({ kind: 'stray', text: fragment });
      } else {
        events.push({ kind: 'prompt', title, body });
      }
      cursor = close.end;
      continue;
    }

    // `<tail-refs>` 区块
    const close = findClosingTag(src, bodyStart, 'tail-refs');
    const nextOpen = findNextTagOpening(src, bodyStart, true);
    if (!close || (nextOpen && nextOpen.start < close.start)) {
      const end = nextOpen ? nextOpen.start : src.length;
      const fragment = src.slice(open.start, end).trim();
      if (fragment) events.push({ kind: 'stray', text: fragment });
      if (!nextOpen) break;
      cursor = nextOpen.start;
      continue;
    }
    const body = src.slice(bodyStart, close.start);
    const lines = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) {
      const fragment = src.slice(open.start, close.end).trim();
      if (fragment) events.push({ kind: 'stray', text: fragment });
    } else {
      events.push({ kind: 'tail-refs', lines });
    }
    cursor = close.end;
  }

  return events;
}

/** 按标题查找头部条目（默认只取首条）。 */
function findHeadItemByTitle(
  config: AcpPromptLayersConfig,
  source: TailRefSource,
  title: string,
  useAnchorTitle: boolean,
): { source: TailRefSource; item: PromptLayerItem } | null {
  const agents = Array.isArray(config?.agents) ? config.agents : [];
  const systemPrompt = Array.isArray(config?.systemPrompt) ? config.systemPrompt : [];
  const preferred = source === 'agents' ? agents : systemPrompt;
  const otherSource: TailRefSource = source === 'agents' ? 'systemPrompt' : 'agents';
  const other = otherSource === 'agents' ? agents : systemPrompt;
  const compare = (item: PromptLayerItem): boolean =>
    useAnchorTitle
      ? anchorTitle(readString(item.name)) === title
      : promptNameKey(readString(item.name)) === title;

  for (const item of Array.isArray(preferred) ? preferred : []) {
    if (item && compare(item)) return { source, item };
  }
  for (const item of Array.isArray(other) ? other : []) {
    if (item && compare(item)) return { source: otherSource, item };
  }
  return null;
}

/** 按「标题 + 正文」查找头部条目（全文引用还原）。 */
function findHeadItemByTitleAndBody(
  config: AcpPromptLayersConfig,
  title: string,
  body: string,
): { source: TailRefSource; item: PromptLayerItem } | null {
  const sources: TailRefSource[] = ['agents', 'systemPrompt'];
  for (const source of sources) {
    const list =
      source === 'agents'
        ? Array.isArray(config?.agents)
          ? config.agents
          : []
        : Array.isArray(config?.systemPrompt)
          ? config.systemPrompt
          : [];
    for (const item of list) {
      if (
        item &&
        promptNameKey(readString(item.name)) === title &&
        readString(item.content).trim() === body
      ) {
        return { source, item };
      }
    }
  }
  return null;
}

/** 在既有 `full` 引用中按「标题 + 正文」查找，优先保持原引用来源不变。 */
function findExistingFullRefHead(
  config: AcpPromptLayersConfig,
  title: string,
  body: string,
): { source: TailRefSource; item: PromptLayerItem } | null {
  const refs = Array.isArray(config?.tail?.refs) ? config.tail.refs : [];
  for (const ref of refs) {
    if (!ref || ref.style !== 'full' || !isTailRefSource(ref.source)) continue;
    const list =
      ref.source === 'agents'
        ? Array.isArray(config?.agents)
          ? config.agents
          : []
        : Array.isArray(config?.systemPrompt)
          ? config.systemPrompt
          : [];
    for (const item of list) {
      if (
        item &&
        item.id === ref.itemId &&
        promptNameKey(readString(item.name)) === title &&
        readString(item.content).trim() === body
      ) {
        return { source: ref.source, item };
      }
    }
  }
  return null;
}

function buildEnabledNameQueue(
  items: PromptLayerItem[],
  useAnchorTitleForName: boolean,
): Map<string, PromptLayerItem[]> {
  const queue = new Map<string, PromptLayerItem[]>();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.enabled !== true) continue;
    const key = useAnchorTitleForName
      ? anchorTitle(readString(item.name))
      : promptNameKey(readString(item.name));
    const list = queue.get(key);
    if (list) list.push(item);
    else queue.set(key, [item]);
  }
  return queue;
}

function shiftReusableId(
  queue: Map<string, PromptLayerItem[]>,
  key: string,
  usedIds: Set<string>,
  assignedIds: Set<string>,
  prefix: string,
  index: number,
): { id: string } {
  const list = queue.get(key);
  const candidate = list && list.length > 0 ? list.shift() : null;
  if (candidate && !assignedIds.has(candidate.id)) {
    assignedIds.add(candidate.id);
    return { id: candidate.id };
  }
  const id = makeUniqueId(prefix, index, usedIds);
  assignedIds.add(id);
  return { id };
}

/**
 * 严格解析头部 Raw。
 *
 * - 合法 `<prompt>` 块 → `enabled: true` 条目，按标题顺序尽量复用原 id；
 * - 原 `enabled: false` 停用条目完整保留（追加在已识别条目之后）；
 * - 闭合块外任何非空白文本 / 未闭合块 / 空块 → `strayFragments`。
 */
export function parseHeadRaw(
  raw: string,
  existingItems: PromptLayerItem[] = [],
): PromptHeadParseResult {
  const existing = Array.isArray(existingItems) ? existingItems : [];
  const disabledItems = existing
    .filter((item) => item && item.enabled === false)
    .map((item) => ({ ...item }));

  const usedIds = new Set<string>();
  for (const item of existing) {
    if (item && typeof item.id === 'string') usedIds.add(item.id);
  }
  const assignedIds = new Set<string>();
  const queue = buildEnabledNameQueue(existing, false);

  const { blocks, strays } = scanHeadRaw(raw);
  const items: PromptLayerItem[] = [];
  let index = 0;
  for (const block of blocks) {
    const reused = shiftReusableId(
      queue,
      promptNameKey(block.title),
      usedIds,
      assignedIds,
      'pl',
      index,
    );
    items.push({
      id: reused.id,
      name: block.title,
      content: block.body,
      enabled: true,
    });
    index += 1;
  }

  return {
    items: [...items, ...disabledItems],
    strayFragments: strays,
    strayCount: strays.length,
    unrecognizedBytes: strays.reduce((sum, fragment) => sum + utf8ByteLength(fragment), 0),
  };
}

/**
 * 严格解析尾部 Raw。
 *
 * - `<tail-refs>` 内的合法锚点行 → `anchor` 引用，无法匹配的行单独记为游离片段；
 * - `<prompt>` 块按「标题 + 正文」还原为 `full` 引用，否则作为尾部独立条目；
 * - 原 `enabled: false` 的尾部独立条目完整保留；
 * - 闭合块外任何非空白文本 / 未闭合块 / 空块 → `strayFragments`。
 */
export function parseTailRaw(raw: string, config: AcpPromptLayersConfig): PromptTailParseResult {
  const safeConfig = config;
  const ownItems = Array.isArray(safeConfig?.tail?.ownItems) ? safeConfig.tail.ownItems : [];
  const disabledOwn = ownItems
    .filter((item) => item && item.enabled === false)
    .map((item) => ({ ...item }));

  const usedIds = new Set<string>();
  for (const item of ownItems) {
    if (item && typeof item.id === 'string') usedIds.add(item.id);
  }
  const assignedIds = new Set<string>();
  const ownQueue = buildEnabledNameQueue(ownItems, false);

  const refs: TailPromptRef[] = [];
  const seenRefs = new Set<string>();
  const pushRef = (source: TailRefSource, itemId: string, style: TailRefStyle): void => {
    const key = `${source}:${itemId}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    refs.push({ source, itemId, style });
  };

  const parsedOwn: PromptLayerItem[] = [];
  const strays: string[] = [];
  let ownIndex = 0;

  for (const event of scanTailRaw(raw)) {
    if (event.kind === 'stray') {
      strays.push(event.text);
      continue;
    }

    if (event.kind === 'tail-refs') {
      for (const line of event.lines) {
        const match = /^-\s*严格执行上方\s+(AGENTS\.md|systemPrompt)\s+中的「([^」]+)」$/.exec(line);
        if (!match) {
          strays.push(line);
          continue;
        }
        const preferredSource: TailRefSource =
          match[1] === 'systemPrompt' ? 'systemPrompt' : 'agents';
        const title = match[2]?.trim() ?? '';
        const found = findHeadItemByTitle(safeConfig, preferredSource, title, true);
        if (!found) {
          strays.push(line);
          continue;
        }
        pushRef(found.source, found.item.id, 'anchor');
      }
      continue;
    }

    // `<prompt>` 块：先匹配既有 full 引用，再匹配头部「标题 + 正文」。
    const matched =
      findExistingFullRefHead(safeConfig, event.title, event.body) ??
      findHeadItemByTitleAndBody(safeConfig, event.title, event.body);
    if (matched) {
      pushRef(matched.source, matched.item.id, 'full');
      continue;
    }

    const reused = shiftReusableId(
      ownQueue,
      promptNameKey(event.title),
      usedIds,
      assignedIds,
      'tl',
      ownIndex,
    );
    parsedOwn.push({
      id: reused.id,
      name: event.title,
      content: event.body,
      enabled: true,
    });
    ownIndex += 1;
  }

  return {
    refs,
    ownItems: [...parsedOwn, ...disabledOwn],
    strayFragments: strays,
    strayCount: strays.length,
    unrecognizedBytes: strays.reduce((sum, fragment) => sum + utf8ByteLength(fragment), 0),
  };
}

/** 实时检测某区 Raw 是否存在编辑器无法识别的内容。 */
export function detectRawUnrecognized(
  section: PromptLayerSection,
  raw: string,
  config: AcpPromptLayersConfig,
): RawUnrecognizedInfo {
  if (section === 'agents') {
    const result = parseHeadRaw(raw, config?.agents ?? []);
    return {
      hasUnrecognized: result.strayCount > 0,
      strayCount: result.strayCount,
      unrecognizedBytes: result.unrecognizedBytes,
      strayFragments: result.strayFragments,
    };
  }
  if (section === 'systemPrompt') {
    const result = parseHeadRaw(raw, config?.systemPrompt ?? []);
    return {
      hasUnrecognized: result.strayCount > 0,
      strayCount: result.strayCount,
      unrecognizedBytes: result.unrecognizedBytes,
      strayFragments: result.strayFragments,
    };
  }
  const result = parseTailRaw(raw, config);
  return {
    hasUnrecognized: result.strayCount > 0,
    strayCount: result.strayCount,
    unrecognizedBytes: result.unrecognizedBytes,
    strayFragments: result.strayFragments,
  };
}

function passthroughOrNull(
  raw: string,
  result: { strayCount: number; unrecognizedBytes: number },
): RawPassthroughBlock | null {
  if (result.strayCount <= 0) return null;
  return {
    raw,
    unrecognizedBytes: result.unrecognizedBytes,
    strayCount: result.strayCount,
  };
}

/**
 * 应用三区 Raw 编辑（每区独立判定）：
 *
 * - 无游离片段 → 清空该区 `rawPassthrough`，并全量同步结构化数据；
 * - 有游离片段 → 保留 Raw 直通块，同时仍把已识别的合法条目同步回结构化数据。
 */
export function applyRawEdits(
  config: AcpPromptLayersConfig,
  rawInputs: AcpPromptLayersRawInputs,
): AcpPromptLayersConfig {
  const agentsRaw = readString(rawInputs?.agents);
  const systemPromptRaw = readString(rawInputs?.systemPrompt);
  const tailRaw = readString(rawInputs?.tail);

  const agentsResult = parseHeadRaw(agentsRaw, config?.agents ?? []);
  const systemPromptResult = parseHeadRaw(systemPromptRaw, config?.systemPrompt ?? []);

  const staged: AcpPromptLayersConfig = {
    version: 1,
    agents: agentsResult.items,
    systemPrompt: systemPromptResult.items,
    tail: {
      mode: isTailTriggerMode(config?.tail?.mode) ? config.tail.mode : 'off',
      intervalTurns: normalizeIntervalTurns(config?.tail?.intervalTurns),
      includeFullPreset: config?.tail?.includeFullPreset === true,
      // 保留既有 full 引用，供 parseTailRaw 在标题重名时还原原来源；
      // 最终 refs 仍完全以本次 Raw 解析结果为准。
      refs: Array.isArray(config?.tail?.refs)
        ? config.tail.refs.map((ref) => ({ ...ref }))
        : [],
      ownItems: Array.isArray(config?.tail?.ownItems) ? config.tail.ownItems : [],
    },
    rawPassthrough: {
      agents: null,
      systemPrompt: null,
      tail: null,
    },
  };

  const tailResult = parseTailRaw(tailRaw, staged);

  return {
    version: 1,
    agents: agentsResult.items,
    systemPrompt: systemPromptResult.items,
    tail: {
      mode: staged.tail.mode,
      intervalTurns: staged.tail.intervalTurns,
      includeFullPreset: staged.tail.includeFullPreset,
      refs: tailResult.refs,
      ownItems: tailResult.ownItems,
    },
    rawPassthrough: {
      agents: passthroughOrNull(agentsRaw, agentsResult),
      systemPrompt: passthroughOrNull(systemPromptRaw, systemPromptResult),
      tail: passthroughOrNull(tailRaw, tailResult),
    },
  };
}
