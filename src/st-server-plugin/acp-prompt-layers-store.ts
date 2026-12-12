/**
 * ACP 三层提示词编排持久化存储（`<pluginDataDir>/acp-prompt-layers.json`）。
 *
 * 职责：
 * 1. 读取 / 规范化 / 内存缓存 `AcpPromptLayersConfig`，并以同目录临时文件 +
 *    `0o600` + `renameSync` 的方式原子落盘；
 * 2. 首次加载（文件尚不存在）时从 `bridge-config.json` 的旧 `acpKeepAlive`
 *    无损迁移：非空 `customText` → 一条启用中的尾部独立条目，旧模式 / 间隔
 *    合理映射到 `tail.mode` / `tail.intervalTurns`（clamp 到 `2..50`）；
 *    旧 `full_preset` 额外置 `tail.includeFullPreset = true`（方案 1A：完整
 *    预设重灌彻底归口到「提示词编排 → 尾部提醒」，触发周期与原保活完全一致）；
 * 3. 保存前用共享纯函数做 `24,000 B` UTF-8 硬校验，超限抛出只含字节数的
 *    结构化错误（`code: 'AGENTS_MD_TOO_LARGE'`）。
 *
 * 安全红线：本模块**绝不**向任何 logger / console / 错误消息输出提示词正文，
 * 日志只允许出现字节数、条目数、触发模式与状态码。
 *
 * 依赖纯度：仅 `node:fs` / `node:path` 与本地相对路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENTS_MD_MAX_BYTES,
  TAIL_INTERVAL_DEFAULT,
  TAIL_INTERVAL_MAX,
  TAIL_INTERVAL_MIN,
  createEmptyPromptLayersConfig,
  getCompiledStats,
  getEffectiveCompiled,
  getEnabledToolPrompts,
  normalizePromptLayersConfig,
  resolveToolPromptMode,
  resolveToolPromptReadPolicy,
  validatePromptLayersConfig,
  type AcpPromptLayersApiPayload,
  type AcpPromptLayersChatOverride,
  type AcpPromptLayersChatScopeOption,
  type AcpPromptLayersCompiledInfo,
  type AcpPromptLayersConfig,
  type PromptLayersCompiledSections,
  type PromptLayersScope,
  type ToolPromptSyncRequest,
} from '../shared/prompt-layers.js';
import type { AcpKeepAliveConfig } from '../shared/protocol.js';
import { writeJsonAtomicSync } from '../shared/atomic-fs.js';
import {
  ACP_WORKSPACE_DIR_NAME,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
  clearWorkspaceToolPromptScope,
  resolvePromptLibraryScopeDir,
  syncWorkspaceToolPrompts,
  writeWorkspaceToolPromptFile,
  type SyncWorkspaceToolPromptsResult,
} from '../acp-driver/workspace-guard.js';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 提示词编排持久化文件名。 */
export const ACP_PROMPT_LAYERS_FILE_NAME = 'acp-prompt-layers.json';

/** 持久化文件结构版本号。 */
export const ACP_PROMPT_LAYERS_FILE_VERSION = 1;

/** 存储结构版本号别名（与文件版本同值，便于外部按「store」语义引用）。 */
export const ACP_PROMPT_LAYERS_STORE_VERSION = ACP_PROMPT_LAYERS_FILE_VERSION;

/** `AGENTS.md` 生效 UTF-8 体积硬上限（24,000 B）。 */
export const ACP_PROMPT_LAYERS_MAX_BYTES = AGENTS_MD_MAX_BYTES;

/** 旧 `acpKeepAlive.customText` 迁移后的尾部条目名称。 */
export const LEGACY_KEEP_ALIVE_ITEM_NAME = '长对话预设保活';

/** 旧保活条目使用的稳定 ID（重复迁移也绝不产生第二条）。 */
export const LEGACY_KEEP_ALIVE_ITEM_ID = 'tail-legacy-keepalive';

/** 旧 `acpKeepAlive` 在 `bridge-config.json` 中的字段名。 */
const LEGACY_KEEP_ALIVE_KEY = 'acpKeepAlive';

/** `bridge-config.json` 文件名。 */
const BRIDGE_CONFIG_FILE_NAME = 'bridge-config.json';

/** 旧 `acpKeepAlive.customText` 的最大字符数（与既有控制中心口径一致）。 */
const LEGACY_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;

/** 读取旧保活自定义文案并截断到既有上限（绝不因脏配置撑爆新文件）。 */
function readLegacyKeepAliveText(raw: unknown): string {
  return typeof raw === 'string' ? raw.slice(0, LEGACY_KEEP_ALIVE_TEXT_MAX_LENGTH) : '';
}

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 存储层结构化错误码（HTTP 路由据此映射 400 / 500）。 */
export type AcpPromptLayersStoreErrorCode =
  | 'AGENTS_MD_TOO_LARGE'
  | 'INVALID_CONFIG'
  | 'PROMPT_LAYERS_PERSIST_FAILED';

/** 存储层结构化错误：消息只含字节数 / 上限，绝不含任何提示词正文。 */
export class AcpPromptLayersStoreError extends Error {
  readonly code: AcpPromptLayersStoreErrorCode;
  readonly agentsBytes: number;
  readonly maxBytes: number;

  constructor(input: {
    code: AcpPromptLayersStoreErrorCode;
    message: string;
    agentsBytes?: number;
    maxBytes?: number;
  }) {
    super(input.message);
    this.name = 'AcpPromptLayersStoreError';
    this.code = input.code;
    this.agentsBytes = normalizeCount(input.agentsBytes);
    this.maxBytes =
      input.maxBytes && Number.isFinite(input.maxBytes) && input.maxBytes > 0
        ? Math.trunc(input.maxBytes)
        : ACP_PROMPT_LAYERS_MAX_BYTES;
  }
}

/** 存储构造选项。 */
export interface AcpPromptLayersStoreOptions {
  /** 插件数据目录（`acp-prompt-layers.json` 所在目录）。 */
  pluginDataDir: string;
  /**
   * 旧 `acpKeepAlive` 配置（来自 `bridge-config.json`）。
   *
   * 显式传 `null` 表示禁用迁移；缺省（不传该字段）时由本模块自行只读解析
   * `<pluginDataDir>/bridge-config.json`。
   */
  legacyKeepAlive?: AcpKeepAliveConfig | null;
  /** 工作区目录覆盖（缺省 `<pluginDataDir>/acp-workspace`，仅测试注入）。 */
  workspaceDir?: string;
  /** 日志出口（缺省静默；**绝不允许输出正文**）。 */
  logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** 时钟（仅测试注入）。 */
  now?: () => number;
}

/** `save()` 的成功回执。 */
export interface AcpPromptLayersSaveResult {
  /** 规范化后的新配置。 */
  config: AcpPromptLayersConfig;
  /** 三区生效体积统计。 */
  compiled: AcpPromptLayersCompiledInfo;
  /** 三区生效文本（含 Raw 直通）。 */
  sections: PromptLayersCompiledSections;
  /** 保存前实际生效的 systemPrompt 文本（不含内置护栏）。 */
  previousEffectiveSystemPrompt: string;
  /** 保存后实际生效的 systemPrompt 文本（不含内置护栏）。 */
  nextEffectiveSystemPrompt: string;
}

/**
 * 磁盘文件结构：配置字段平铺在顶层（与实施方案第二节逐字段对齐），
 * 追加 `updatedAt` / `migratedFromLegacyKeepAlive` 两个元数据字段，以及
 * **可选**的 `chatOverrides`（按酒馆对话的专属覆盖；为空时绝不写入，
 * 保持旧文件格式干净、100% 向后兼容）。
 */
type StoredPromptLayersFile = AcpPromptLayersConfig & {
  updatedAt: number;
  migratedFromLegacyKeepAlive: boolean;
  chatOverrides?: Record<string, AcpPromptLayersChatOverride>;
};

/** 单个对话覆盖项的可选标签硬上限（纯展示用，绝不含正文）。 */
const CHAT_OVERRIDE_LABEL_MAX_LENGTH = 120;

/** 归一化对话覆盖项的展示标签（去空白 / 限长，空串表示不写该字段）。 */
function normalizeChatOverrideLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, CHAT_OVERRIDE_LABEL_MAX_LENGTH);
}

/**
 * 防御式归一化磁盘上的一条对话覆盖项。
 *
 * - 结构非法 / 配置无法规范化 / 体积超限 → 返回 `null`（调用方直接跳过，
 *   绝不因为某一条脏数据让整个存储启动失败）；
 * - `updatedAt` 非法 → 回落当前时钟（只影响展示排序，不影响正确性）。
 */
function normalizeStoredChatOverride(
  raw: unknown,
  now: () => number,
  scopeDir?: string,
): AcpPromptLayersChatOverride | null {
  if (!isPlainObject(raw)) return null;
  const configRaw = isPlainObject(raw.config) ? raw.config : raw;
  let config: AcpPromptLayersConfig;
  try {
    config = normalizePromptLayersConfig(configRaw);
  } catch {
    return null;
  }
  // 体积校验失败（含手工改坏的超限文件）同样跳过：绝不让坏覆盖项污染运行期。
  if (!validatePromptLayersConfig(config, scopeDir ? { scopeDir } : undefined).ok) return null;
  const updatedRaw = Number(raw.updatedAt);
  const updatedAt =
    Number.isFinite(updatedRaw) && updatedRaw > 0 ? Math.trunc(updatedRaw) : now();
  const label = normalizeChatOverrideLabel(raw.label);
  return {
    config,
    ...(label ? { label } : {}),
    updatedAt,
  };
}

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCount(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(numeric));
}

/** 深拷贝纯 JSON 配置，杜绝外部修改污染内存缓存。 */
function clonePromptLayersConfig(config: AcpPromptLayersConfig): AcpPromptLayersConfig {
  return JSON.parse(JSON.stringify(config)) as AcpPromptLayersConfig;
}

/** 把 `intervalTurns` clamp 到共享常量区间 `2..50`。 */
function clampTailInterval(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return TAIL_INTERVAL_DEFAULT;
  const truncated = Math.trunc(numeric);
  if (truncated < TAIL_INTERVAL_MIN) return TAIL_INTERVAL_MIN;
  if (truncated > TAIL_INTERVAL_MAX) return TAIL_INTERVAL_MAX;
  return truncated;
}

/** 兼容 `PUT` 同时接受 `{ config }` 与直接传 `AcpPromptLayersConfig`。 */
function unwrapConfigInput(raw: unknown): unknown {
  if (isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'config')) {
    return raw.config;
  }
  return raw;
}

/** 只读解析 `bridge-config.json` 中的旧 `acpKeepAlive`（缺失 / 损坏一律 null）。 */
function readLegacyKeepAliveFromBridgeConfig(dir: string): AcpKeepAliveConfig | null {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(dir, BRIDGE_CONFIG_FILE_NAME), 'utf8'),
    );
    if (!isPlainObject(parsed)) return null;
    const raw = parsed[LEGACY_KEEP_ALIVE_KEY];
    if (!isPlainObject(raw)) return null;
    const mode: AcpKeepAliveConfig['mode'] =
      raw.mode === 'custom' || raw.mode === 'full_preset' ? raw.mode : 'off';
    return {
      mode,
      intervalTurns: clampTailInterval(raw.intervalTurns),
      customText: readLegacyKeepAliveText(raw.customText),
    };
  } catch {
    return null;
  }
}

/**
 * 构造旧 `acpKeepAlive` 的无损迁移结果。
 *
 * 映射规则：
 * - `custom` / `full_preset` → `interval`（旧配置本身就是「隔 N 轮刷新」）；
 * - `off` → `off`（若存在非空 `customText` 仍原样保留为条目，绝不静默丢弃）；
 * - `intervalTurns` 统一 clamp 到 `2..50`；
 * - 旧 `full_preset` → `tail.includeFullPreset = true`（完整静态预设重灌的
 *   唯一真相源，绝不再由旧 `acpKeepAlive` 直接驱动）；
 * - 非空 `customText` → 一条 `tail.ownItems` 条目（旧 `full_preset` 迁移时
 *   置 `enabled: false`：正文无损保留，但绝不重新变成注入内容）。
 *
 * @returns 仅在旧配置确实包含可迁移内容时返回结果（默认关闭配置恒返回 null）。
 */
export function buildLegacyKeepAliveMigration(
  legacy: AcpKeepAliveConfig | null | undefined,
): AcpPromptLayersConfig | null {
  if (!legacy || typeof legacy !== 'object') return null;
  const mode: AcpKeepAliveConfig['mode'] =
    legacy.mode === 'custom' || legacy.mode === 'full_preset' ? legacy.mode : 'off';
  const customText = readLegacyKeepAliveText(legacy.customText);
  const hasText = customText.trim().length > 0;
  // 默认关闭且没有自定义文案 = 没有任何可迁移内容（绝不凭空落盘）。
  if (mode === 'off' && !hasText) return null;

  const config = createEmptyPromptLayersConfig();
  config.tail.mode = mode === 'off' ? 'off' : 'interval';
  config.tail.intervalTurns = clampTailInterval(legacy.intervalTurns);
  // 方案 1A：旧 `full_preset` 的「重灌完整静态预设」语义完整迁移到
  // `tail.includeFullPreset`，触发周期仍是旧 `intervalTurns`（clamp 后）。
  config.tail.includeFullPreset = mode === 'full_preset';
  if (hasText) {
    config.tail.ownItems.push({
      id: LEGACY_KEEP_ALIVE_ITEM_ID,
      name: LEGACY_KEEP_ALIVE_ITEM_NAME,
      content: customText,
      // 旧 `full_preset` 语义**从不**注入 `customText`：正文无损保留为停用条目，
      // 绝不因为迁移而凭空多出一段旧文案投递。
      enabled: mode !== 'full_preset',
    });
  }
  return config;
}

/**
 * 防御式解析磁盘文件：优先信封格式，其次兼容直接平铺的 `AcpPromptLayersConfig`。
 *
 * `chatOverrides` 原样透出（未做归一化），由 {@link normalizeStoredChatOverride}
 * 逐条防御式处理；缺省 / 非法一律按空对象处理。
 */
function parseStoredFile(raw: string): {
  config: unknown;
  migrated: boolean;
  chatOverrides: unknown;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const migrated = parsed.migratedFromLegacyKeepAlive === true;
  const chatOverrides = parsed.chatOverrides;
  // 兼容历史 / 手工信封格式（`{ config: AcpPromptLayersConfig }`）。
  if (isPlainObject(parsed.config)) {
    return { config: parsed.config, migrated, chatOverrides };
  }
  // 标准格式：配置字段平铺在顶层。
  if (parsed.version === 1 && (Array.isArray(parsed.agents) || isPlainObject(parsed.tail))) {
    return { config: parsed, migrated, chatOverrides };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 存储实现
 * ------------------------------------------------------------------ */

/**
 * 提示词编排配置存储。
 *
 * 一个实例服务一个 `pluginDataDir`；内存缓存是唯一运行时真相源，磁盘写入
 * 恒为 `0o600` 原子替换。所有公开方法都不会把提示词正文写进任何日志。
 */
export class AcpPromptLayersStore {
  private readonly pluginDataDir: string;
  private readonly filePath: string;
  private readonly workspaceDir: string;
  private readonly logger:
    | ((level: 'debug' | 'info' | 'warn' | 'error', message: string) => void)
    | null;
  private readonly now: () => number;

  private config: AcpPromptLayersConfig = createEmptyPromptLayersConfig();
  /**
   * 按酒馆单个对话（`chatKey`）保存的专属提示词覆盖项。
   *
   * 键一律经 `normalizeChatKey` 归一化；**纯内存 Map 是运行期唯一真相源**，
   * 落盘时仅在非空时写入 `chatOverrides` 对象（空时完全省略该字段，旧文件
   * 格式保持干净）。全局默认配置始终保存在 {@link config}。
   */
  private readonly chatOverrides = new Map<string, AcpPromptLayersChatOverride>();
  private migratedFromLegacyKeepAlive = false;
  /**
   * 一次性手动触发预约集合（纯内存，绝不落盘）。
   *
   * 传了 `chatKey` 时按对话严格隔离，绝不跨对话抢消费；未传 `chatKey` 的旧调用
   * 落到内部兜底键 `__global__`，保证老单测与单聊场景向后兼容。
   */
  private readonly pendingManualChats = new Set<string>();
  /** `chatKey` -> 距上次尾部投递的轮数（纯内存，绝不落盘）。 */
  private readonly tailTurnsByChat = new Map<string, number>();
  /**
   * 按作用域缓存前端临发包同步过来的宏展开后内容（纯内存，绝不落盘到 JSON）。
   *
   * 键：`'global'` 或 `'chat:<chatKey>'`；值：`Map<safeId, expandedContent>`。
   * 这样每轮 `handleChatCompletion` 触发 `syncToolPromptFiles` 时不会用未展开的
   * 原始模板覆写掉刚刚同步的宏展开 `.md`；当 `save()` 修改某条原始模板或停用该条目时，
   * 会自动失效该条目的展开缓存并用新模板重新同步磁盘。
   */
  private readonly expandedToolPromptsByScope = new Map<string, Map<string, string>>();

  constructor(options: AcpPromptLayersStoreOptions) {
    const dir = String(options?.pluginDataDir ?? '').trim();
    if (!dir) {
      throw new TypeError('AcpPromptLayersStore 需要合法的 pluginDataDir');
    }
    this.pluginDataDir = path.resolve(dir);
    this.filePath = path.join(this.pluginDataDir, ACP_PROMPT_LAYERS_FILE_NAME);
    const workspace =
      typeof options?.workspaceDir === 'string' ? options.workspaceDir.trim() : '';
    this.workspaceDir = workspace
      ? path.resolve(workspace)
      : path.join(this.pluginDataDir, ACP_WORKSPACE_DIR_NAME);
    this.logger = typeof options?.logger === 'function' ? options.logger : null;
    this.now = typeof options?.now === 'function' ? options.now : () => Date.now();

    const loaded = this.loadFromDisk();
    if (!loaded) {
      const legacy = Object.prototype.hasOwnProperty.call(options ?? {}, 'legacyKeepAlive')
        ? options.legacyKeepAlive
        : readLegacyKeepAliveFromBridgeConfig(this.pluginDataDir);
      const migrated = buildLegacyKeepAliveMigration(legacy ?? null);
      if (migrated) {
        this.config = normalizePromptLayersConfig(migrated);
        this.migratedFromLegacyKeepAlive = true;
        try {
          this.persistConfig(this.config);
        } catch {
          // 目录不可写时绝不阻断启动：内存态照常生效，下一次 save 再尝试落盘。
          this.log('warn', '旧 acpKeepAlive 迁移落盘失败，已保留内存态');
        }
        this.log(
          'info',
          '已从旧 acpKeepAlive 迁移尾部提醒 tailItems=' +
            String(this.config.tail.ownItems.length) +
            ' mode=' +
            this.config.tail.mode +
            ' interval=' +
            String(this.config.tail.intervalTurns) +
            ' includeFullPreset=' +
            String(this.config.tail.includeFullPreset === true),
        );
      }
    }
  }

  /* ---------------- 路径 ---------------- */

  /** 插件数据目录（绝对路径）。 */
  getPluginDataDir(): string {
    return this.pluginDataDir;
  }

  /** `acp-prompt-layers.json` 绝对路径。 */
  getFilePath(): string {
    return this.filePath;
  }

  /** ACP 隔离工作区绝对路径（`<pluginDataDir>/acp-workspace`）。 */
  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  /* ---------------- 配置读写 ---------------- */

  /**
   * 某个作用域生效配置的深拷贝（外部修改绝不污染内存缓存）。
   *
   * - 传入非空 `chatKey` 且该对话有专属覆盖 → 返回覆盖项配置；
   * - 其余情况（未传 / 未定制）→ 返回全局默认配置。
   *
   * **无参调用 100% 等价于全局默认**（历史调用方零回归）。
   */
  getConfig(chatKey?: string): AcpPromptLayersConfig {
    const key = this.resolveOptionalChatKey(chatKey);
    const override = key ? this.chatOverrides.get(key) : undefined;
    return clonePromptLayersConfig(override ? override.config : this.config);
  }

  /** 全局默认配置的深拷贝（无论传什么永远返回全局默认）。 */
  getGlobalConfig(): AcpPromptLayersConfig {
    return clonePromptLayersConfig(this.config);
  }

  /** 某个 `chatKey` 是否存在专属覆盖（空串 / 未定制恒为 `false`）。 */
  hasChatOverride(chatKey?: string): boolean {
    const key = this.resolveOptionalChatKey(chatKey);
    return key ? this.chatOverrides.has(key) : false;
  }

  /** 列出全部已定制的对话（按 `updatedAt` 倒序，纯展示元数据，绝不含正文）。 */
  listChatOverrides(): Array<{ chatKey: string; label: string; updatedAt: number }> {
    const entries: Array<{ chatKey: string; label: string; updatedAt: number }> = [];
    for (const [chatKey, entry] of this.chatOverrides) {
      entries.push({
        chatKey,
        label: normalizeChatOverrideLabel(entry?.label) || chatKey,
        updatedAt:
          Number.isFinite(Number(entry?.updatedAt)) && Number(entry?.updatedAt) > 0
            ? Math.trunc(Number(entry.updatedAt))
            : 0,
      });
    }
    entries.sort((left, right) => right.updatedAt - left.updatedAt || left.chatKey.localeCompare(right.chatKey));
    return entries;
  }

  /** 解析某个 chatKey 实际生效的作用域、真实落盘目录与内存缓存键。 */
  private resolveEffectiveToolScope(chatKey?: string): {
    scope: PromptLayersScope;
    chatKey: string;
    scopeDir: string;
    cacheKey: string;
  } {
    const key = this.resolveOptionalChatKey(chatKey);
    if (key && this.chatOverrides.has(key)) {
      return {
        scope: 'chat',
        chatKey: key,
        scopeDir: resolvePromptLibraryScopeDir(this.workspaceDir, 'chat', key),
        cacheKey: 'chat:' + key,
      };
    }
    return {
      scope: 'global',
      chatKey: '',
      scopeDir: resolvePromptLibraryScopeDir(this.workspaceDir, 'global'),
      cacheKey: 'global',
    };
  }

  /** 某个作用域按需工具提示词的真实宿主机落盘目录绝对路径。 */
  getToolPromptScopeDir(chatKey?: string): string {
    return this.resolveEffectiveToolScope(chatKey).scopeDir;
  }

  /** 某个作用域的三区实际生效文本（含 Raw 直通与 AGENTS.md 尾部纯静态工具目录）。 */
  getEffectiveSections(chatKey?: string): PromptLayersCompiledSections {
    const scopeInfo = this.resolveEffectiveToolScope(chatKey);
    return getEffectiveCompiled(this.getConfig(chatKey), { scopeDir: scopeInfo.scopeDir });
  }

  /** 某个作用域的最终 AGENTS.md 文本（已按需追加静态工具目录）。 */
  getEffectiveAgentsWithTools(chatKey?: string): string {
    return this.getEffectiveSections(chatKey).agents;
  }

  /** 某个作用域的三区生效体积统计（agentsBytes 已含静态工具目录字节）。 */
  getCompiledInfo(chatKey?: string): AcpPromptLayersCompiledInfo {
    const scopeInfo = this.resolveEffectiveToolScope(chatKey);
    return getCompiledStats(this.getConfig(chatKey), { scopeDir: scopeInfo.scopeDir });
  }

  /**
   * 同步某个作用域的按需工具提示词 `.md` 文件到工作区 `prompt-library/<scopeDir>/`。
   *
   * - 优先保留内存中已由前端临发包同步的宏展开内容，绝不盲目用未展开模板覆写；
   * - 可选传入 `expandedOverrides` 更新部分条目的宏展开内容；
   * - 已关闭 / 已删除的条目立即物理移除。
   */
  syncToolPromptFiles(
    chatKey?: string,
    expandedOverrides?: Map<string, string> | Record<string, string>,
    forceOverwriteIds?: ReadonlySet<string>,
  ): SyncWorkspaceToolPromptsResult {
    const scopeInfo = this.resolveEffectiveToolScope(chatKey);
    const config = this.getConfig(chatKey);
    const mode = resolveToolPromptMode(config.toolPromptMode);
    const readPolicy = resolveToolPromptReadPolicy(config.toolPromptReadPolicy);
    const enabledItems = getEnabledToolPrompts(config.toolPrompts);

    let scopeCache = this.expandedToolPromptsByScope.get(scopeInfo.cacheKey);
    if (expandedOverrides) {
      if (!scopeCache) {
        scopeCache = new Map<string, string>();
        this.expandedToolPromptsByScope.set(scopeInfo.cacheKey, scopeCache);
      }
      const isMap = expandedOverrides instanceof Map;
      for (const item of enabledItems) {
        const value = isMap
          ? expandedOverrides.get(item.id)
          : expandedOverrides[item.id];
        if (typeof value === 'string' && value.trim().length > 0) {
          scopeCache.set(item.id, value);
        }
      }
    }

    const preserveExistingIds = new Set<string>();
    const itemsToWrite = enabledItems.map((item) => {
      const cached = scopeCache?.get(item.id);
      if (cached === undefined && !forceOverwriteIds?.has(item.id)) {
        // 服务端重启后内存展开缓存为空：若磁盘上已存在该文件（上次宏展开落盘），
        // 保留磁盘内容不盲目用未展开模板覆写；若文件缺失、模板或模式变更则强制写入。
        preserveExistingIds.add(item.id);
      }
      return {
        id: item.id,
        name: item.name,
        description: item.description,
        content: cached ?? item.content,
      };
    });

    return syncWorkspaceToolPrompts(
      this.workspaceDir,
      scopeInfo.scope,
      itemsToWrite,
      scopeInfo.chatKey || undefined,
      {
        mode,
        readPolicy,
        cleanNativeSkills: true,
        ...(preserveExistingIds.size > 0 ? { preserveExistingIds } : {}),
      },
    );
  }

  /**
   * 处理前端临发包宏展开同步请求（`POST /ui/acp/prompt-layers/tool-prompts/sync`）。
   *
   * 红线：
   * - 只接受当前生效作用域配置中已存在且 `enabled === true` 的 `id`（非白名单 ID 立即拒绝）；
   * - 只原子更新 `<workspaceDir>/prompt-library/<scopeDir>/<id>.md`；
   * - 绝不触碰 `AGENTS.md`，绝不修改 `acp-prompt-layers.json` 原始模板。
   */
  syncToolPromptsExpanded(input: ToolPromptSyncRequest): {
    ok: true;
    updatedCount: number;
    scopeDir: string;
  } {
    if (!isPlainObject(input) || !Array.isArray(input.items)) {
      throw new AcpPromptLayersStoreError({
        code: 'INVALID_CONFIG',
        message: '工具提示词同步载荷无效：缺少 items 数组。',
        agentsBytes: 0,
        maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
      });
    }
    const reqChatKey = this.resolveOptionalChatKey(input.chatKey);
    const scopeInfo = this.resolveEffectiveToolScope(reqChatKey || undefined);
    const effectiveConfig = this.getConfig(reqChatKey || undefined);
    const mode = resolveToolPromptMode(effectiveConfig.toolPromptMode);
    const readPolicy = resolveToolPromptReadPolicy(effectiveConfig.toolPromptReadPolicy);
    const enabledItems = getEnabledToolPrompts(effectiveConfig.toolPrompts);
    const enabledById = new Map(enabledItems.map((item) => [item.id, item] as const));

    const validated: Array<{ id: string; content: string }> = [];
    for (const rawItem of input.items) {
      if (!isPlainObject(rawItem)) {
        throw new AcpPromptLayersStoreError({
          code: 'INVALID_CONFIG',
          message: '工具提示词同步条目格式无效。',
          agentsBytes: 0,
          maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
        });
      }
      const id = typeof rawItem.id === 'string' ? rawItem.id.trim() : '';
      const content = typeof rawItem.content === 'string' ? rawItem.content : '';
      if (!id || !enabledById.has(id)) {
        throw new AcpPromptLayersStoreError({
          code: 'INVALID_CONFIG',
          message: '工具提示词同步被拒绝：包含未启用或不在白名单内的条目 ID。',
          agentsBytes: 0,
          maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
        });
      }
      if (content.trim().length === 0) continue;
      validated.push({ id, content });
    }

    let scopeCache = this.expandedToolPromptsByScope.get(scopeInfo.cacheKey);
    if (!scopeCache) {
      scopeCache = new Map<string, string>();
      this.expandedToolPromptsByScope.set(scopeInfo.cacheKey, scopeCache);
    }

    let updatedCount = 0;
    for (const entry of validated) {
      const meta = enabledById.get(entry.id);
      scopeCache.set(entry.id, entry.content);
      const written = writeWorkspaceToolPromptFile(
        this.workspaceDir,
        scopeInfo.scope,
        entry.id,
        entry.content,
        scopeInfo.chatKey || undefined,
        {
          mode,
          readPolicy,
          ...(meta ? { name: meta.name, description: meta.description } : {}),
        },
      );
      if (written) updatedCount += 1;
    }

    return {
      ok: true,
      updatedCount,
      scopeDir: scopeInfo.scopeDir,
    };
  }

  /** 保存变更某作用域配置后，按原始模板/元数据/模式差异清理失效缓存，并返回需强制重写磁盘的条目 ID 集合。 */
  private invalidateChangedToolPromptExpandedCache(
    cacheKey: string,
    previousConfig: AcpPromptLayersConfig,
    nextConfig: AcpPromptLayersConfig,
  ): Set<string> {
    const prevMode = resolveToolPromptMode(previousConfig.toolPromptMode);
    const nextMode = resolveToolPromptMode(nextConfig.toolPromptMode);
    const modeChanged = prevMode !== nextMode;
    const prevReadPolicy = resolveToolPromptReadPolicy(previousConfig.toolPromptReadPolicy);
    const nextReadPolicy = resolveToolPromptReadPolicy(nextConfig.toolPromptReadPolicy);
    const readPolicyChanged = prevReadPolicy !== nextReadPolicy;

    const prevById = new Map<
      string,
      { content: string; name: string; description: string }
    >();
    for (const item of previousConfig.toolPrompts ?? []) {
      prevById.set(item.id, {
        content: item.content,
        name: item.name,
        description: item.description,
      });
    }
    const nextEnabledById = new Map<string, string>();
    const changedIds = new Set<string>();
    for (const item of getEnabledToolPrompts(nextConfig.toolPrompts)) {
      nextEnabledById.set(item.id, item.content);
      const prev = prevById.get(item.id);
      if (
        modeChanged ||
        readPolicyChanged ||
        !prev ||
        prev.content !== item.content ||
        (nextMode !== 'standard' &&
          (prev.name !== item.name || prev.description !== item.description))
      ) {
        changedIds.add(item.id);
      }
    }
    const cache = this.expandedToolPromptsByScope.get(cacheKey);
    if (cache && cache.size > 0) {
      for (const id of Array.from(cache.keys())) {
        const nextContent = nextEnabledById.get(id);
        const prev = prevById.get(id);
        if (nextContent === undefined || !prev || prev.content !== nextContent) {
          cache.delete(id);
        }
      }
      if (cache.size === 0) {
        this.expandedToolPromptsByScope.delete(cacheKey);
      }
    }
    return changedIds;
  }

  /** 是否由旧 `acpKeepAlive` 迁移而来（落盘标记，跨重启保持）。 */
  hasMigratedFromLegacyKeepAlive(): boolean {
    return this.migratedFromLegacyKeepAlive === true;
  }

  /** 同 {@link hasMigratedFromLegacyKeepAlive}（API 字段同名别名）。 */
  getMigratedFromLegacyKeepAlive(): boolean {
    return this.hasMigratedFromLegacyKeepAlive();
  }

  /**
   * 保存配置（先规范化 → 再做 `24,000 B` 硬校验 → 原子落盘）。
   *
   * 作用域：
   * - `options.scope === 'chat'` 且 `options.chatKey` 非空 → 写入该对话的专属
   *   覆盖项（`chatOverrides`），**绝不清空其它对话的覆盖项**；
   * - 否则写入全局默认配置（与历史行为逐字节一致），同样**绝不清空**
   *   已有的 `chatOverrides`。
   *
   * 无参调用 100% 等价于旧的「保存全局默认」。
   *
   * @throws {AcpPromptLayersStoreError} 超限 / 非法结构 / 写盘失败。
   */
  save(
    rawInput: unknown,
    options?: { scope?: PromptLayersScope; chatKey?: string; label?: string },
  ): AcpPromptLayersSaveResult {
    const input = unwrapConfigInput(rawInput);
    if (!isPlainObject(input)) {
      throw new AcpPromptLayersStoreError({
        code: 'INVALID_CONFIG',
        message: '提示词配置必须是 JSON 对象。',
        agentsBytes: 0,
        maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
      });
    }
    const normalized = normalizePromptLayersConfig(input);
    const chatKey = this.resolveOptionalChatKey(options?.chatKey);
    const isChatScope = options?.scope === 'chat' && Boolean(chatKey);
    const targetScopeDir = isChatScope
      ? resolvePromptLibraryScopeDir(this.workspaceDir, 'chat', chatKey)
      : resolvePromptLibraryScopeDir(this.workspaceDir, 'global');

    const validation = validatePromptLayersConfig(normalized, { scopeDir: targetScopeDir });
    if (!validation.ok) {
      throw new AcpPromptLayersStoreError({
        code: validation.code === 'AGENTS_MD_TOO_LARGE' ? 'AGENTS_MD_TOO_LARGE' : 'INVALID_CONFIG',
        message: validation.message,
        agentsBytes: validation.agentsBytes,
        maxBytes: validation.maxBytes,
      });
    }

    if (isChatScope) {
      // 保存前该对话的生效值（未定制时即全局默认），供控制器精确判定刷新。
      const previousConfig = this.getConfig(chatKey);
      const previousSections = this.getEffectiveSections(chatKey);
      const previousEntry = this.chatOverrides.get(chatKey);
      const label =
        normalizeChatOverrideLabel(options?.label) || normalizeChatOverrideLabel(previousEntry?.label);
      this.chatOverrides.set(chatKey, {
        config: normalized,
        ...(label ? { label } : {}),
        updatedAt: this.now(),
      });
      try {
        this.persistConfig(this.config);
      } catch {
        // 写盘失败：内存态必须回滚，绝不让「未落盘」的覆盖项悄悄生效。
        if (previousEntry) this.chatOverrides.set(chatKey, previousEntry);
        else this.chatOverrides.delete(chatKey);
        throw new AcpPromptLayersStoreError({
          code: 'PROMPT_LAYERS_PERSIST_FAILED',
          message: '提示词编排配置写入失败。',
          agentsBytes: validation.agentsBytes,
          maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
        });
      }
      const changedToolIds = this.invalidateChangedToolPromptExpandedCache(
        'chat:' + chatKey,
        previousConfig,
        normalized,
      );
      try {
        this.syncToolPromptFiles(chatKey, undefined, changedToolIds);
      } catch {
        this.log('warn', 'chat tool prompt library sync failed');
      }
      const nextSections = getEffectiveCompiled(normalized, { scopeDir: targetScopeDir });
      return {
        config: clonePromptLayersConfig(normalized),
        compiled: getCompiledStats(normalized, { scopeDir: targetScopeDir }),
        sections: nextSections,
        previousEffectiveSystemPrompt: previousSections.systemPrompt,
        nextEffectiveSystemPrompt: nextSections.systemPrompt,
      };
    }

    const previousGlobal = this.config;
    const previousSections = getEffectiveCompiled(this.config, { scopeDir: targetScopeDir });
    try {
      this.persistConfig(normalized);
    } catch {
      throw new AcpPromptLayersStoreError({
        code: 'PROMPT_LAYERS_PERSIST_FAILED',
        message: '提示词编排配置写入失败。',
        agentsBytes: validation.agentsBytes,
        maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
      });
    }
    this.config = normalized;
    const changedToolIds = this.invalidateChangedToolPromptExpandedCache(
      'global',
      previousGlobal,
      normalized,
    );
    try {
      this.syncToolPromptFiles(undefined, undefined, changedToolIds);
    } catch {
      this.log('warn', 'global tool prompt library sync failed');
    }
    const nextSections = getEffectiveCompiled(this.config, { scopeDir: targetScopeDir });
    return {
      config: clonePromptLayersConfig(this.config),
      compiled: getCompiledStats(this.config, { scopeDir: targetScopeDir }),
      sections: nextSections,
      previousEffectiveSystemPrompt: previousSections.systemPrompt,
      nextEffectiveSystemPrompt: nextSections.systemPrompt,
    };
  }

  /**
   * 为某个酒馆对话开启（或按需重建）专属覆盖。
   *
   * - 校验 `chatKey` 非空（空串 → `INVALID_CONFIG`，绝不落到全局桶）；
   * - `copyFrom === 'empty'` → 空白配置起步；缺省 `'global'` → 深拷贝全局默认；
   * - 该对话**已有**覆盖且未显式要求复制来源时，保留现状并只回执当前生效值
   *   （重复点击「开启」绝不悄悄清掉用户已编辑的内容）；
   * - 落盘失败抛 `PROMPT_LAYERS_PERSIST_FAILED`（内存态已回滚）。
   */
  enableChatOverride(
    chatKey: string,
    options?: { copyFrom?: 'global' | 'empty'; label?: string },
  ): AcpPromptLayersSaveResult {
    const key = this.resolveOptionalChatKey(chatKey);
    if (!key) {
      throw new AcpPromptLayersStoreError({
        code: 'INVALID_CONFIG',
        message: '需要合法的 chatKey 才能开启对话专属提示词。',
        agentsBytes: 0,
        maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
      });
    }
    const existing = this.chatOverrides.get(key);
    const copyFrom = options?.copyFrom === 'empty' ? 'empty' : options?.copyFrom === 'global' ? 'global' : '';
    const label = normalizeChatOverrideLabel(options?.label);
    if (existing && !copyFrom) {
      const chatScopeDir = resolvePromptLibraryScopeDir(this.workspaceDir, 'chat', key);
      const sections = getEffectiveCompiled(existing.config, { scopeDir: chatScopeDir });
      return {
        config: clonePromptLayersConfig(existing.config),
        compiled: getCompiledStats(existing.config, { scopeDir: chatScopeDir }),
        sections,
        previousEffectiveSystemPrompt: sections.systemPrompt,
        nextEffectiveSystemPrompt: sections.systemPrompt,
      };
    }
    const base =
      copyFrom === 'empty' ? createEmptyPromptLayersConfig() : this.getGlobalConfig();
    return this.save(base, {
      scope: 'chat',
      chatKey: key,
      ...(label ? { label } : {}),
    });
  }

  /**
   * 删除某个酒馆对话的专属覆盖（恢复跟随全局默认）。
   *
   * @returns `removed` 表示是否确实删除了覆盖项；`previousEffectiveSystemPrompt`
   *   是删除前该对话的生效 `systemPrompt`（未定制时为全局默认，绝不臆造）。
   */
  resetChatOverride(chatKey: string): {
    removed: boolean;
    previousEffectiveSystemPrompt: string;
  } {
    const key = this.resolveOptionalChatKey(chatKey);
    if (!key) return { removed: false, previousEffectiveSystemPrompt: '' };
    const existing = this.chatOverrides.get(key);
    if (!existing) {
      return {
        removed: false,
        previousEffectiveSystemPrompt: getEffectiveCompiled(this.config).systemPrompt,
      };
    }
    const previousEffectiveSystemPrompt = getEffectiveCompiled(existing.config).systemPrompt;
    this.chatOverrides.delete(key);
    try {
      this.persistConfig(this.config);
    } catch {
      // 写盘失败：内存态回滚，避免「重启后覆盖项复活」的诡异不一致。
      this.chatOverrides.set(key, existing);
      throw new AcpPromptLayersStoreError({
        code: 'PROMPT_LAYERS_PERSIST_FAILED',
        message: '提示词编排配置写入失败。',
        agentsBytes: getCompiledStats(existing.config).agentsBytes,
        maxBytes: ACP_PROMPT_LAYERS_MAX_BYTES,
      });
    }
    this.expandedToolPromptsByScope.delete('chat:' + key);
    try {
      clearWorkspaceToolPromptScope(this.workspaceDir, 'chat', key);
    } catch {
      this.log('warn', 'reset chat tool prompt library cleanup failed');
    }
    return { removed: true, previousEffectiveSystemPrompt };
  }

  /**
   * 把旧 `acpKeepAlive` 的**显式变更**同步到尾部配置（老控制中心向后兼容）。
   *
   * 契约：
   * - 只更新 / 禁用迁移条目（稳定 ID 或名称命中），绝不动用户新建的其它条目；
   * - `custom` + 非空文案 → 启用条目并映射为 `interval`（clamp `2..50`），
   *   同时关闭 `includeFullPreset`（自定义文案绝不重灌完整静态预设）；
   * - `full_preset` → `tail.mode = 'interval'` + `tail.includeFullPreset = true`
   *   （方案 1A：完整预设重灌的唯一真相源）；
   * - `off` → `tail.mode = 'off'` + `tail.includeFullPreset = false`；
   * - `full_preset` / `off` / `custom` 空文案 → 仅禁用迁移条目，保留正文；
   * - 无任何变化时不写盘、不返回结果（避免无意义抖动）。
   *
   * @returns 确实发生变更并成功落盘时的保存回执；否则 `null`。
   * @throws {AcpPromptLayersStoreError} 与 {@link save} 同口径（超限 / 写盘失败）。
   */
  syncLegacyKeepAlive(
    legacy: AcpKeepAliveConfig | null | undefined,
  ): AcpPromptLayersSaveResult | null {
    if (!legacy || typeof legacy !== 'object') return null;
    const mode: AcpKeepAliveConfig['mode'] =
      legacy.mode === 'custom' || legacy.mode === 'full_preset' ? legacy.mode : 'off';
    const customText = readLegacyKeepAliveText(legacy.customText);
    const hasText = customText.trim().length > 0;
    const config = this.getConfig();
    const items = config.tail.ownItems;
    const index = items.findIndex(
      (item) => item.id === LEGACY_KEEP_ALIVE_ITEM_ID || item.name === LEGACY_KEEP_ALIVE_ITEM_NAME,
    );
    let changed = false;

    if (mode === 'custom' && hasText) {
      if (index >= 0) {
        const existing = items[index]!;
        if (existing.content !== customText || existing.enabled !== true) {
          items[index] = { ...existing, content: customText, enabled: true };
          changed = true;
        }
      } else {
        items.push({
          id: LEGACY_KEEP_ALIVE_ITEM_ID,
          name: LEGACY_KEEP_ALIVE_ITEM_NAME,
          content: customText,
          enabled: true,
        });
        changed = true;
      }
      const interval = clampTailInterval(legacy.intervalTurns);
      if (config.tail.mode !== 'interval' || config.tail.intervalTurns !== interval) {
        config.tail.mode = 'interval';
        config.tail.intervalTurns = interval;
        changed = true;
      }
      // custom 只透传用户自填文案，绝不重灌完整静态预设。
      if (config.tail.includeFullPreset !== false) {
        config.tail.includeFullPreset = false;
        changed = true;
      }
    } else {
      if (index >= 0 && items[index]!.enabled) {
        // custom 空文案 / full_preset / off：旧自定义文案不再注入，但正文绝不删除。
        items[index] = { ...items[index]!, enabled: false };
        changed = true;
      }
      // 方案 1A：旧 `full_preset` / `off` 的显式变更必须同步完整预设开关，
      // 保证「提示词编排 → 尾部提醒」始终是完整预设重灌的唯一真相源。
      if (mode === 'full_preset') {
        const interval = clampTailInterval(legacy.intervalTurns);
        if (config.tail.mode !== 'interval') {
          config.tail.mode = 'interval';
          changed = true;
        }
        if (config.tail.intervalTurns !== interval) {
          config.tail.intervalTurns = interval;
          changed = true;
        }
        if (config.tail.includeFullPreset !== true) {
          config.tail.includeFullPreset = true;
          changed = true;
        }
      } else if (mode === 'off') {
        if (config.tail.mode !== 'off') {
          config.tail.mode = 'off';
          changed = true;
        }
        if (config.tail.includeFullPreset !== false) {
          config.tail.includeFullPreset = false;
          changed = true;
        }
      } else if (config.tail.includeFullPreset !== false) {
        // custom + 空文案：旧控制中心明确表达「不注入」，完整预设同样必须关闭。
        config.tail.includeFullPreset = false;
        changed = true;
      }
    }

    if (!changed) return null;
    return this.save(config);
  }

  /**
   * 同 {@link syncLegacyKeepAlive}（旧接口别名，语义逐字节一致）。
   *
   * 供 Wave 2 之后的新调用方按「从旧保活同步」命名引用；老调用方继续使用
   * {@link syncLegacyKeepAlive} 即可，两条入口共用同一实现。
   */
  syncFromLegacyKeepAlive(
    legacy: AcpKeepAliveConfig | null | undefined,
  ): AcpPromptLayersSaveResult | null {
    return this.syncLegacyKeepAlive(legacy);
  }

  /** 重新从磁盘加载（仅测试 / 诊断使用；损坏 / 缺失文件按空配置处理）。 */
  reload(): AcpPromptLayersConfig {
    this.config = createEmptyPromptLayersConfig();
    this.chatOverrides.clear();
    this.expandedToolPromptsByScope.clear();
    this.migratedFromLegacyKeepAlive = false;
    this.loadFromDisk();
    return this.getConfig();
  }

  /* ---------------- 触发状态（纯内存） ---------------- */

  /** 归一化可选 `chatKey`；空串表示未指定对话（用于旧接口兜底兼容）。 */
  private resolveOptionalChatKey(chatKey?: string | null): string {
    if (typeof chatKey !== 'string') return '';
    const trimmed = chatKey.trim();
    return trimmed ? normalizeChatKey(trimmed) : '';
  }

  /**
   * 当前是否预约了「下一轮立刻投递尾部提醒」。
   *
   * - 传入非空 `chatKey`：仅检查该对话自身的预约（或旧式全局兜底预约），绝不跨对话串台；
   * - 未传 `chatKey`：只要存在任一未消费预约即返回 `true`（兼容老接口/单测）。
   */
  isPendingManualTrigger(chatKey?: string): boolean {
    const key = this.resolveOptionalChatKey(chatKey);
    if (!key) return this.pendingManualChats.size > 0;
    return this.pendingManualChats.has(key) || this.pendingManualChats.has('__global__');
  }

  /** API 字段同名别名。 */
  getPendingManualTrigger(chatKey?: string): boolean {
    return this.isPendingManualTrigger(chatKey);
  }

  /**
   * 设置 / 清零一次性手动触发标记；返回设置后该作用域的值。
   *
   * - `pending === true`：按 `chatKey` 登记（未传则登记到全局兜底键）；
   * - `pending !== true`：传入 `chatKey` 时清掉该对话预约与全局兜底键；未传时清空全部预约。
   */
  setPendingManualTrigger(pending: unknown, chatKey?: string): boolean {
    const key = this.resolveOptionalChatKey(chatKey);
    if (pending === true) {
      this.pendingManualChats.add(key || '__global__');
      return true;
    }
    if (key) {
      this.pendingManualChats.delete(key);
      this.pendingManualChats.delete('__global__');
    } else {
      this.pendingManualChats.clear();
    }
    return false;
  }

  /** 消费一次性手动触发标记；返回本次是否确实处于待触发状态。 */
  consumePendingManualTrigger(chatKey?: string): boolean {
    const had = this.isPendingManualTrigger(chatKey);
    if (had) this.setPendingManualTrigger(false, chatKey);
    return had;
  }

  /** 某个 `chatKey` 距上次尾部投递的轮数（只读）。 */
  getTailTurnCount(chatKey: string): number {
    return Math.max(0, Math.trunc(this.tailTurnsByChat.get(normalizeChatKey(chatKey)) ?? 0));
  }

  /** 推进 `chatKey` 的轮次计数并返回新值（纯内存，绝不落盘）。 */
  advanceTailTurn(chatKey: string): number {
    const key = normalizeChatKey(chatKey);
    const next = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.max(0, Math.trunc(this.tailTurnsByChat.get(key) ?? 0)) + 1,
    );
    this.tailTurnsByChat.set(key, next);
    return next;
  }

  /** 清零某个 `chatKey` 的轮次计数。 */
  resetTailTurn(chatKey: string): void {
    this.tailTurnsByChat.delete(normalizeChatKey(chatKey));
  }

  /** 清零全部 chatKey 的轮次计数（会话管理器重连 / 诊断用）。 */
  resetAllTailTurns(): void {
    this.tailTurnsByChat.clear();
  }

  /* ---------------- API 载荷 ---------------- */

  /**
   * 构造 `GET/PUT /ui/acp/prompt-layers` 的统一载荷。
   *
   * - `extra.scope === 'chat'` 且 `extra.chatKey` 非空 → 该对话的生效配置
   *   （未定制时即全局默认预览）、`hasOverride`、按该对话查询的预约态；
   * - 否则 → 全局默认配置 + `hasOverride: false`；
   *   **向后兼容**：即便 `scope` 不是 `'chat'`，只要传了 `extra.chatKey`，
   *   预约态仍按该 `chatKey` 查询（旧接口语义逐字保留）。
   *
   * `systemPromptNeedsSessionRefresh` / `hasActiveSession` / `activeChatKey` /
   * `chatScopes` 全部由控制器注入；其余字段来自本存储。
   */
  buildApiPayload(extra?: {
    scope?: PromptLayersScope;
    chatKey?: string;
    systemPromptNeedsSessionRefresh?: boolean;
    hasActiveSession?: boolean;
    activeChatKey?: string;
    chatScopes?: AcpPromptLayersChatScopeOption[];
  }): AcpPromptLayersApiPayload {
    const passthrough: Pick<
      AcpPromptLayersApiPayload,
      'hasActiveSession' | 'activeChatKey' | 'chatScopes'
    > = {};
    if (typeof extra?.hasActiveSession === 'boolean') {
      passthrough.hasActiveSession = extra.hasActiveSession;
    }
    if (typeof extra?.activeChatKey === 'string') passthrough.activeChatKey = extra.activeChatKey;
    if (Array.isArray(extra?.chatScopes)) passthrough.chatScopes = extra.chatScopes;

    const scopeKey = this.resolveOptionalChatKey(extra?.chatKey);
    if (extra?.scope === 'chat' && scopeKey) {
      return {
        config: this.getConfig(scopeKey),
        compiled: this.getCompiledInfo(scopeKey),
        guardrailText: DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
        pendingManualTrigger: this.isPendingManualTrigger(scopeKey),
        systemPromptNeedsSessionRefresh: extra?.systemPromptNeedsSessionRefresh === true,
        migratedFromLegacyKeepAlive: this.migratedFromLegacyKeepAlive === true,
        scope: 'chat',
        chatKey: scopeKey,
        hasOverride: this.hasChatOverride(scopeKey),
        promptLibraryScopeDir: this.getToolPromptScopeDir(scopeKey),
        ...passthrough,
      };
    }
    const globalScopeDir = resolvePromptLibraryScopeDir(this.workspaceDir, 'global');
    return {
      config: this.getGlobalConfig(),
      compiled: getCompiledStats(this.config, { scopeDir: globalScopeDir }),
      guardrailText: DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
      pendingManualTrigger: this.isPendingManualTrigger(extra?.chatKey),
      systemPromptNeedsSessionRefresh: extra?.systemPromptNeedsSessionRefresh === true,
      migratedFromLegacyKeepAlive: this.migratedFromLegacyKeepAlive === true,
      scope: 'global',
      chatKey: '',
      hasOverride: false,
      promptLibraryScopeDir: globalScopeDir,
      ...passthrough,
    };
  }

  /* ---------------- 内部 ---------------- */

  /**
   * 从磁盘加载配置。
   *
   * @returns 文件是否存在（存在但损坏同样视为「已存在」，绝不触发旧配置迁移）。
   */
  private loadFromDisk(): boolean {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return false;
    }
    const parsed = parseStoredFile(raw);
    if (!parsed) {
      this.log('warn', '提示词编排配置文件损坏，已按空配置启动');
      return true;
    }
    this.config = normalizePromptLayersConfig(parsed.config);
    this.migratedFromLegacyKeepAlive = parsed.migrated;
    this.chatOverrides.clear();
    if (isPlainObject(parsed.chatOverrides)) {
      let skipped = 0;
      for (const [rawKey, rawEntry] of Object.entries(parsed.chatOverrides)) {
        const key = normalizeChatKey(rawKey);
        // 空键 / 超长键一律跳过：绝不把脏键名灌进运行期 Map。
        if (!key || key.length > 256) {
          skipped += 1;
          continue;
        }
        const chatScopeDir = resolvePromptLibraryScopeDir(this.workspaceDir, 'chat', key);
        const entry = normalizeStoredChatOverride(rawEntry, this.now, chatScopeDir);
        if (!entry) {
          skipped += 1;
          continue;
        }
        this.chatOverrides.set(key, entry);
      }
      // 只记数量，**绝不输出任何提示词正文 / 对话标签**。
      this.log(
        'info',
        '已加载对话专属提示词 chatOverrides=' +
          String(this.chatOverrides.size) +
          (skipped > 0 ? ' skipped=' + String(skipped) : ''),
      );
    }
    return true;
  }

  /**
   * 原子写入平铺配置 + 元数据（`0o600`，绝不产生半截 JSON）。
   *
   * `chatOverrides` 仅在非空时写入（空时完全省略，旧文件格式保持干净）；
   * 键按字典序序列化，保证同一份内存态产生逐字节稳定的磁盘内容。
   */
  private persistConfig(config: AcpPromptLayersConfig): void {
    const payload: StoredPromptLayersFile = {
      ...config,
      updatedAt: this.now(),
      migratedFromLegacyKeepAlive: this.migratedFromLegacyKeepAlive === true,
    };
    if (this.chatOverrides.size > 0) {
      const overrides: Record<string, AcpPromptLayersChatOverride> = {};
      for (const key of Array.from(this.chatOverrides.keys()).sort()) {
        const entry = this.chatOverrides.get(key);
        if (!entry) continue;
        overrides[key] = {
          config: clonePromptLayersConfig(entry.config),
          ...(normalizeChatOverrideLabel(entry.label)
            ? { label: normalizeChatOverrideLabel(entry.label) }
            : {}),
          updatedAt:
            Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0
              ? Math.trunc(Number(entry.updatedAt))
              : this.now(),
        };
      }
      payload.chatOverrides = overrides;
    }
    writeJsonAtomicSync(this.filePath, payload, { mode: 0o600, pretty: true });
  }

  /** 日志出口：消息已由调用方保证不含任何正文。 */
  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    if (!this.logger) return;
    try {
      this.logger(level, message);
    } catch {
      // 日志出口异常绝不影响存储主流程。
    }
  }
}

/** 归一化触发计数使用的聊天键（空串表示全局桶）。 */
function normalizeChatKey(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 工厂：与仓库其它 `createXxx` 习惯保持一致。 */
export function createAcpPromptLayersStore(
  options: AcpPromptLayersStoreOptions,
): AcpPromptLayersStore {
  return new AcpPromptLayersStore(options);
}
