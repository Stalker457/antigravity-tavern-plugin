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

/** 单条按需工具提示词 UTF-8 字节预警阈值（为 read_file 46,080 B 硬截断留足余量）。 */
export const TOOL_PROMPT_WARN_MAX_BYTES = 42_000;

/** 单条按需工具提示词行数预警阈值（为 read_file 800 行硬截断留足余量）。 */
export const TOOL_PROMPT_WARN_MAX_LINES = 720;

/** `AGENTS.md` 尾部静态工具目录的固定注释标记。 */
export const TOOL_PROMPT_CATALOG_MARKER = '<!-- tool-prompt-library -->';

/** 原生 Skill 目录前缀（仅管理本前缀目录，绝不碰用户自建 skill）。 */
export const TOOL_PROMPT_NATIVE_SKILL_PREFIX = 'agy-tp-';

/** 原生 Skill / SKILL.md 封装使用的标准文件名。 */
export const TOOL_PROMPT_SKILL_FILE_NAME = 'SKILL.md';

/** 前端无真实宿主机绝对路径时的确定性目录路径占位前缀（用于字节数估算与无参校验）。 */
export const DEFAULT_TOOL_PROMPT_CATALOG_SCOPE_DIR = '/acp-workspace/prompt-library/global';

/**
 * 按需工具提示词的暴露模式（代价与遵从度逐级递增）：
 * - `'standard'`（默认，方案 A）：`AGENTS.md` 静态目录 + `prompt-library/<scope>/<id>.md`
 * - `'skill_format'`（方案 B）：`AGENTS.md` 静态目录 + `prompt-library/<scope>/<id>/SKILL.md`（带标准 YAML 头）
 * - `'native_skill'`（方案 C）：写入 `.agents/skills/agy-tp-<id>/SKILL.md`，由宿主原生 `<skills>` 发现，不占 `AGENTS.md` 额度
 */
export type ToolPromptExposureMode = 'standard' | 'skill_format' | 'native_skill';

/**
 * 工具提示词的读取策略：
 * - `'always'`（默认）：强制读取（会话首次未读时必须先调用 `read_file` 读完全文，已读不重读）；
 * - `'on_demand'`：按需读取（仅在当前剧情或回复任务相关时调用 `read_file` 读取）。
 */
export type ToolPromptReadPolicy = 'always' | 'on_demand';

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

/** 单条按需工具提示词的来源类型。 */
export type ToolPromptSourceKind = 'custom' | 'active_preset' | 'preset_json';

/** 单条按需工具提示词的来源元数据（仅用于 UI 展示与去重识别）。 */
export interface ToolPromptSourceMeta {
  kind: ToolPromptSourceKind;
  presetName?: string;
  presetIdentifier?: string;
}

/** 单条按需工具提示词（持久化保存原始模板正文）。 */
export interface ToolPromptItem {
  /** 稳定安全 ID（仅 `[a-zA-Z0-9_-]`，同步落盘文件名 `<id>.md`）。 */
  id: string;
  /** 条目标题（用于列表展示与 AGENTS.md 目录）。 */
  name: string;
  /** 触发说明 / 简介（告知模型何时调用 read_file 读取；空时回退按标题判断）。 */
  description: string;
  /** 原始提示词模板正文（不因前端宏展开而被覆写）。 */
  content: string;
  /** 是否启用（关闭时从工作区物理移除对应 .md 文件且不进入 AGENTS.md 目录）。 */
  enabled: boolean;
  /** 来源元数据（可选，仅用于 UI 展示与去重识别）。 */
  source?: ToolPromptSourceMeta;
}

/** 单条工具提示词体积与截断预警度量。 */
export interface ToolPromptTextMetrics {
  bytes: number;
  lines: number;
  exceedsBytes: boolean;
  exceedsLines: boolean;
  exceedsWarning: boolean;
}

/** 编译 / 校验工具目录时的可选路径上下文。 */
export interface ToolPromptCompileOptions {
  /** 当前作用域落盘目录绝对路径（如 `<workspaceDir>/prompt-library/global`）。 */
  scopeDir?: string;
}

/** 前端临发包宏展开同步单条目载荷。 */
export interface ToolPromptSyncItem {
  id: string;
  content: string;
}

/** `POST /ui/acp/prompt-layers/tool-prompts/sync` 请求体。 */
export interface ToolPromptSyncRequest {
  scope?: PromptLayersScope;
  chatKey?: string;
  items: ToolPromptSyncItem[];
}

/** `POST /ui/acp/prompt-layers/tool-prompts/sync` 响应体。 */
export interface ToolPromptSyncResponse {
  ok: boolean;
  updatedCount: number;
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
  /** 第 4 区：按需工具提示词（read_file 只读白名单，持久化保存原始模板正文）。 */
  toolPrompts?: ToolPromptItem[];
  /**
   * 第 4 区暴露模式（缺省或 `'standard'` 为默认方案 A；仅非默认值时持久化，保持旧配置向后兼容）。
   */
  toolPromptMode?: ToolPromptExposureMode;
  /**
   * 第 4 区读取策略（缺省或 `'always'` 为默认强制必读；仅 `'on_demand'` 时持久化，保持旧配置向后兼容）。
   */
  toolPromptReadPolicy?: ToolPromptReadPolicy;
}

/** 编译后三区体积统计（供前端进度条 / 服务端硬校验共享）。 */
export interface AcpPromptLayersCompiledInfo {
  agentsBytes: number;
  systemPromptBytes: number;
  tailBytes: number;
  agentsMaxBytes: number;
  /** 仅当存在 >= 1 条已启用工具提示词时出现：纯静态目录占用的 UTF-8 字节数。 */
  toolPromptCatalogBytes?: number;
  /** 仅当存在 >= 1 条已启用工具提示词时出现：已启用且非空的工具提示词条目数。 */
  enabledToolPromptsCount?: number;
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
  /** 当前作用域工具提示词落盘目录绝对路径（可选，供前端精确估算 AGENTS.md 目录字节）。 */
  promptLibraryScopeDir?: string;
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

/* ------------------------------------------------------------------ *
 * 第 4 区：按需工具提示词（read_file）纯函数
 * ------------------------------------------------------------------ */

const TOOL_PROMPT_SAFE_ID_MAX_LEN = 80;

function isToolPromptSourceKind(value: unknown): value is ToolPromptSourceKind {
  return value === 'custom' || value === 'active_preset' || value === 'preset_json';
}

/** 归一化按需工具提示词暴露模式（缺省/非法一律回落 `'standard'`）。 */
export function resolveToolPromptMode(value: unknown): ToolPromptExposureMode {
  if (value === 'skill_format' || value === 'native_skill') return value;
  return 'standard';
}

/** 归一化工具提示词读取策略（仅 `'on_demand'` 返回按需读取，其余含缺省/非法值一律返回 `'always'` 默认强制读取）。 */
export function resolveToolPromptReadPolicy(raw: unknown): ToolPromptReadPolicy {
  return raw === 'on_demand' ? 'on_demand' : 'always';
}

/**
 * 清洗单条工具提示词的安全 ID：仅允许 `[a-zA-Z0-9_-]`，并在 `used` 集合内去重。
 */
export function sanitizeToolPromptId(
  rawId: unknown,
  index = 0,
  used?: Set<string>,
): string {
  const cleaned = readString(rawId)
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, TOOL_PROMPT_SAFE_ID_MAX_LEN);
  const base = cleaned || `tp-${String(index + 1)}`;
  if (!used) return base;
  let candidate = base;
  let suffix = 1;
  while (used.has(candidate)) {
    const tail = `-${String(suffix)}`;
    candidate = base.slice(0, Math.max(1, TOOL_PROMPT_SAFE_ID_MAX_LEN - tail.length)) + tail;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

/** 度量单条工具提示词正文的 UTF-8 字节数、行数及截断预警状态。 */
export function measureToolPromptText(content: string): ToolPromptTextMetrics {
  const text = readString(content);
  const bytes = utf8ByteLength(text);
  const lines = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length;
  const exceedsBytes = bytes > TOOL_PROMPT_WARN_MAX_BYTES;
  const exceedsLines = lines > TOOL_PROMPT_WARN_MAX_LINES;
  return {
    bytes,
    lines,
    exceedsBytes,
    exceedsLines,
    exceedsWarning: exceedsBytes || exceedsLines,
  };
}

function normalizeToolPromptSource(raw: unknown): ToolPromptSourceMeta | undefined {
  const record = asRecord(raw);
  if (!record || !isToolPromptSourceKind(record.kind)) return undefined;
  const presetName = readString(record.presetName).trim().slice(0, 120);
  const presetIdentifier = readString(record.presetIdentifier).trim().slice(0, 120);
  return {
    kind: record.kind,
    ...(presetName ? { presetName } : {}),
    ...(presetIdentifier ? { presetIdentifier } : {}),
  };
}

/** 规范化按需工具提示词列表：文件名安全 ID 清洗 + 去重 + 过滤全空条目。 */
export function normalizeToolPromptItems(input: unknown): ToolPromptItem[] {
  const result: ToolPromptItem[] = [];
  const usedIds = new Set<string>();
  for (const raw of readArray(input)) {
    const record = asRecord(raw);
    if (!record) continue;
    const name = readString(record.name);
    const description = readString(record.description);
    const content = readString(record.content);
    if (!name.trim() && !content.trim()) continue;
    const enabled = typeof record.enabled === 'boolean' ? record.enabled : true;
    const id = sanitizeToolPromptId(record.id, result.length, usedIds);
    const source = normalizeToolPromptSource(record.source);
    result.push({
      id,
      name,
      description,
      content,
      enabled,
      ...(source ? { source } : {}),
    });
  }
  return result;
}

/** 筛选当前已启用且正文非空的工具提示词条目。 */
export function getEnabledToolPrompts(items: ToolPromptItem[] | undefined): ToolPromptItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const enabled: ToolPromptItem[] = [];
  for (const item of items) {
    if (!item || item.enabled !== true) continue;
    if (readString(item.content).trim().length === 0) continue;
    enabled.push(item);
  }
  return enabled;
}

/** 跨平台纯字符串拼接目录与多段路径（零 node:path 依赖）。 */
function joinScopeDirPath(scopeDir: string, ...segments: string[]): string {
  const raw = readString(scopeDir).trim() || DEFAULT_TOOL_PROMPT_CATALOG_SCOPE_DIR;
  const useBackslash = raw.includes('\\') && !raw.includes('/');
  const sep = useBackslash ? '\\' : '/';
  const trimmed = raw.replace(/[\\/]+$/, '');
  const cleanSegments = segments.filter((seg) => seg.length > 0);
  if (cleanSegments.length === 0) return trimmed;
  return trimmed + sep + cleanSegments.join(sep);
}

function collapseCatalogInline(text: string): string {
  return readString(text).replace(/\r\n?|\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 将单条按需工具提示词封装为确定性的标准 `SKILL.md` 文档（带 YAML frontmatter）。
 *
 * 100% 静态：绝不写入时间戳、版本号或哈希，保证前缀/文件稳定。
 */
export function formatToolPromptSkillDocument(
  item: { id: string; name?: string; description?: string; content: string },
  options?: { skillNamePrefix?: string; readPolicy?: ToolPromptReadPolicy },
): string {
  const safeId = sanitizeToolPromptId(item.id);
  const prefix = typeof options?.skillNamePrefix === 'string' ? options.skillNamePrefix : '';
  const skillName = prefix + safeId;
  const title = collapseCatalogInline(item.name ?? '') || safeId;
  const desc = collapseCatalogInline(item.description ?? '');
  const resolvedPolicy = resolveToolPromptReadPolicy(options?.readPolicy);
  const description =
    resolvedPolicy === 'always'
      ? desc
        ? `${title}：【必读】${desc}`
        : `${title}：【必读】若当前会话尚未读取本 SKILL.md，开始回复或创作前必须先调用 read_file 读取全文并严格遵循。`
      : desc
        ? `${title}：${desc}`
        : `${title}：当当前剧情或回复任务与本规范相关时，请先读取并严格遵循本 SKILL.md。`;
  const body = readString(item.content).replace(/\r\n?/g, '\n').trim();
  return [
    '---',
    `name: ${JSON.stringify(skillName)}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

/**
 * 编译 `AGENTS.md` 尾部纯静态工具目录 / 授权声明（确定性输出，绝不含版本号/哈希/时间戳/计数）。
 *
 * - 启用条目为 0 时返回空串，确保 `AGENTS.md` 与既有版本逐字节一致；
 * - `native_skill`（方案 C）不列任何条目目录（由宿主原生 `.agents/skills/` 发现），
 *   仅输出一段固定长度的纯静态只读例外授权（恒定字节、不随条目数增长），
 *   防止 `systemPrompt` 的禁工具护栏与原生 `<skills>` 冲突导致拒读或思考卡顿。
 */
export function compileToolPromptCatalog(
  items: ToolPromptItem[] | undefined,
  scopeDir?: string,
  mode?: ToolPromptExposureMode,
  readPolicy?: ToolPromptReadPolicy,
): string {
  const enabled = getEnabledToolPrompts(items);
  if (enabled.length === 0) return '';
  const resolvedMode = resolveToolPromptMode(mode);
  const resolvedPolicy = resolveToolPromptReadPolicy(readPolicy);
  if (resolvedMode === 'native_skill') {
    if (resolvedPolicy === 'always') {
      return [
        TOOL_PROMPT_CATALOG_MARKER,
        '## 必读只读 Skill 例外',
        '',
        '说明：本会话仍严格禁止调用写入、编辑、终端、网络及其他一切外部工具；**唯一例外**是本会话已加载的 `agy-tp-*` 只读 Skill。**强制执行要求**：若当前会话上下文中尚未读取全部已加载的 `agy-tp-*` Skill 的 `SKILL.md`，**必须在输出任何正文之前**先调用 `read_file` 读取全部对应 `SKILL.md`（可一次性并行读取多条），读完后再直接按规范输出叙事正文；同一会话内已读取过的无需重复读取，不要在回复中提及文件或工具调用过程。',
      ].join('\n');
    }
    return [
      TOOL_PROMPT_CATALOG_MARKER,
      '## 按需只读 Skill 例外',
      '',
      '说明：本会话仍严格禁止调用写入、编辑、终端、网络及其他一切外部工具；**唯一例外**是当当前剧情或回复任务与已加载的只读 Skill 相关时，允许调用 `read_file` 读取对应 `SKILL.md`（可按需一次性并行读取多条，读取后直接输出叙事正文，不要在回复中提及文件或工具调用过程）。',
    ].join('\n');
  }
  const baseDir =
    typeof scopeDir === 'string' && scopeDir.trim().length > 0
      ? scopeDir.trim()
      : DEFAULT_TOOL_PROMPT_CATALOG_SCOPE_DIR;
  const usedIds = new Set<string>();
  const lines: string[] =
    resolvedPolicy === 'always'
      ? [
          TOOL_PROMPT_CATALOG_MARKER,
          '## 必读创作规范（只读工具例外）',
          '',
          '说明：本会话仍严格禁止调用写入、编辑、终端、网络及其他一切外部工具；**唯一例外**是下方列出的必读只读规范文件。**强制执行要求**：若当前会话上下文中尚未读取下方全部文件，**必须在输出任何正文之前**先调用 `read_file` 读取下方列出的全部绝对路径（可一次性并行读取多条），读完后再直接按规范输出叙事正文；同一会话内已读取过的文件无需重复读取，不要在回复中提及文件或工具调用过程：',
          '',
        ]
      : [
          TOOL_PROMPT_CATALOG_MARKER,
          '## 按需参考提示词（只读工具例外）',
          '',
          '说明：本会话仍严格禁止调用写入、编辑、终端、网络及其他一切外部工具；**唯一例外**是当当前剧情或回复任务明确需要下方某条参考规则/资料时，允许调用 `read_file` 读取下方列出的只读文件绝对路径（可按需一次性并行读取多条，读取后直接输出叙事正文，不要在回复中提及文件或工具调用过程）：',
          '',
        ];
  for (let i = 0; i < enabled.length; i += 1) {
    const item = enabled[i]!;
    const safeId = sanitizeToolPromptId(item.id, i, usedIds);
    const title = collapseCatalogInline(item.name) || safeId;
    const desc = collapseCatalogInline(item.description);
    const absPath =
      resolvedMode === 'skill_format'
        ? joinScopeDirPath(baseDir, safeId, TOOL_PROMPT_SKILL_FILE_NAME)
        : joinScopeDirPath(baseDir, safeId + '.md');
    const metaPart =
      resolvedPolicy === 'always'
        ? desc
          ? `说明：${desc}`
          : '必读规范'
        : desc
          ? `触发条件：${desc}`
          : '触发条件：按标题判断';
    lines.push(`- **${title}**（${metaPart}）→ \`${absPath}\``);
  }
  return lines.join('\n');
}

/**
 * 将生效 `AGENTS.md` 文本与纯静态工具目录拼接。
 *
 * 启用条目为 0 时原样返回 `agentsText`（逐字节不变）。
 */
export function compileAgentsWithToolCatalog(
  agentsText: string,
  toolPrompts: ToolPromptItem[] | undefined,
  scopeDir?: string,
  mode?: ToolPromptExposureMode,
  readPolicy?: ToolPromptReadPolicy,
): string {
  const base = readString(agentsText);
  const catalog = compileToolPromptCatalog(toolPrompts, scopeDir, mode, readPolicy);
  if (!catalog) return base;
  if (base.trim().length === 0) return catalog;
  return base.replace(/\s+$/, '') + '\n\n' + catalog;
}

/** 读取实际生效的三区文本：存在 Raw 直通块时原样返回其 `raw`；有启用工具条目时按暴露模式与读取策略自动拼接静态目录。 */
export function getEffectiveCompiled(
  config: AcpPromptLayersConfig,
  options?: ToolPromptCompileOptions,
): PromptLayersCompiledSections {
  const structured = compileStructuredSections(config);
  const rawPassthrough = config?.rawPassthrough;
  const result: PromptLayersCompiledSections = { ...structured };
  for (const section of ['agents', 'systemPrompt', 'tail'] as const) {
    const block = rawPassthrough?.[section];
    if (block && typeof block.raw === 'string') {
      result[section] = block.raw;
    }
  }
  result.agents = compileAgentsWithToolCatalog(
    result.agents,
    config?.toolPrompts,
    options?.scopeDir,
    config?.toolPromptMode,
    config?.toolPromptReadPolicy,
  );
  return result;
}

/** 三区生效体积统计（`agentsBytes` 已含静态工具目录字节数）。 */
export function getCompiledStats(
  config: AcpPromptLayersConfig,
  options?: ToolPromptCompileOptions,
): AcpPromptLayersCompiledInfo {
  const compiled = getEffectiveCompiled(config, options);
  const enabledTools = getEnabledToolPrompts(config?.toolPrompts);
  const stats: AcpPromptLayersCompiledInfo = {
    agentsBytes: utf8ByteLength(compiled.agents),
    systemPromptBytes: utf8ByteLength(compiled.systemPrompt),
    tailBytes: utf8ByteLength(compiled.tail),
    agentsMaxBytes: AGENTS_MD_MAX_BYTES,
  };
  if (enabledTools.length > 0) {
    stats.toolPromptCatalogBytes = utf8ByteLength(
      compileToolPromptCatalog(
        enabledTools,
        options?.scopeDir,
        config?.toolPromptMode,
        config?.toolPromptReadPolicy,
      ),
    );
    stats.enabledToolPromptsCount = enabledTools.length;
  }
  return stats;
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
    toolPrompts: [],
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
  const toolPrompts = normalizeToolPromptItems(record?.toolPrompts);
  const toolPromptMode = resolveToolPromptMode(record?.toolPromptMode);
  const toolPromptReadPolicy = resolveToolPromptReadPolicy(record?.toolPromptReadPolicy);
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
    toolPrompts,
    ...(toolPromptMode !== 'standard' ? { toolPromptMode } : {}),
    ...(toolPromptReadPolicy !== 'always' ? { toolPromptReadPolicy } : {}),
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
    toolPrompts: normalizeToolPromptItems(config?.toolPrompts),
    ...(resolveToolPromptMode(config?.toolPromptMode) !== 'standard'
      ? { toolPromptMode: resolveToolPromptMode(config?.toolPromptMode) }
      : {}),
    ...(resolveToolPromptReadPolicy(config?.toolPromptReadPolicy) !== 'always'
      ? { toolPromptReadPolicy: resolveToolPromptReadPolicy(config?.toolPromptReadPolicy) }
      : {}),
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
  if (record.toolPrompts !== undefined) {
    if (!Array.isArray(record.toolPrompts)) return false;
    for (const item of record.toolPrompts) {
      const tp = asRecord(item);
      if (
        !tp ||
        typeof tp.id !== 'string' ||
        typeof tp.name !== 'string' ||
        typeof tp.description !== 'string' ||
        typeof tp.content !== 'string' ||
        typeof tp.enabled !== 'boolean'
      ) {
        return false;
      }
    }
  }
  if (
    record.toolPromptMode !== undefined &&
    record.toolPromptMode !== 'standard' &&
    record.toolPromptMode !== 'skill_format' &&
    record.toolPromptMode !== 'native_skill'
  ) {
    return false;
  }
  if (
    record.toolPromptReadPolicy !== undefined &&
    record.toolPromptReadPolicy !== 'always' &&
    record.toolPromptReadPolicy !== 'on_demand'
  ) {
    return false;
  }
  return true;
}

/**
 * 校验 `AGENTS.md` 生效 UTF-8 体积是否 <= 24,000 B（含静态工具目录）。
 *
 * 错误消息只包含字节数与上限，严禁包含任何提示词正文。
 */
export function validatePromptLayersConfig(
  config: AcpPromptLayersConfig,
  options?: ToolPromptCompileOptions,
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
  const agentsBytes = utf8ByteLength(getEffectiveCompiled(config, options).agents);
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
    toolPrompts: normalizeToolPromptItems(config?.toolPrompts),
    ...(resolveToolPromptMode(config?.toolPromptMode) !== 'standard'
      ? { toolPromptMode: resolveToolPromptMode(config?.toolPromptMode) }
      : {}),
    ...(resolveToolPromptReadPolicy(config?.toolPromptReadPolicy) !== 'always'
      ? { toolPromptReadPolicy: resolveToolPromptReadPolicy(config?.toolPromptReadPolicy) }
      : {}),
  };
}
