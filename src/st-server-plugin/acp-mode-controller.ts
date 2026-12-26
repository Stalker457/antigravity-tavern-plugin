/**
 * ACP 独立模式控制器（engineMode = 'acp'）—— Task W1 洁净双支路核心。
 *
 * 设计红线：
 * 1. **完全独立于 Safe Mode**：本文件完全不依赖安全模式协调器，也绝不触碰
 *    'enabled' / 'pausedByMismatch' / 'leader-standby' 等安全模式状态机；
 * 2. 内部组合 'AcpSessionManager' + 'AcpChatEngine' + **独立 SSE 客户端池**
 *    （含 25 秒 ': keep-alive' 心跳），与安全模式 SSE 池物理隔离；
 * 3. 拥有干净的 HELLO / STATUS_UPDATE / BACKGROUND_LLM_REJECTED /
 *    ENGINE_MODE_CHANGED 广播；
 * 4. 模式解析与持久化（resolveInitialEngineMode / persistEngineMode）
 *    同样落在本文件：**唯一真相源**，缺省 'acp'（P1-1：ACP 是默认形态，
 *    显式 'safe' 时 100% 走安全模式链路，热切换始终可用）。
 *
 * 依赖纯度：仅 node:* 与本地相对模块，零第三方依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from '../shared/atomic-fs.js';
import {
  AcpSessionManager,
  DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
  cleanupStaleTailDispatches,
  ensureAcpNarrativeWorkspace,
  resolveAcpCliDirConfig,
  syncWorkspaceAgentsMd,
  type NarrativeToolGuardrailMode,
} from '../acp-driver/index.js';
import {
  getEnabledToolPrompts,
  resolveToolPromptReadPolicy,
} from '../shared/prompt-layers.js';
import {
  AcpPromptLayersStore,
  createAcpPromptLayersStore,
  type AcpPromptLayersStoreError,
} from './acp-prompt-layers-store.js';
import {
  AGENTS_MD_MAX_BYTES,
  createEmptyPromptLayersConfig,
  getCompiledStats,
  type AcpPromptLayersApiPayload,
  type AcpPromptLayersChatScopeOption,
  type AcpPromptLayersConfig,
  type PromptLayersCompiledSections,
  type PromptLayersScope,
} from '../shared/prompt-layers.js';
import type {
  AcpAutoRefreshConfig,
  AcpCacheFreshnessInfo,
  AcpContextBreakdown,
  AcpKeepAliveConfig,
  AcpKeepAliveMode,
  AcpSessionPolicy,
  AcpSessionRefreshHint,
  AcpUsageOverview,
  BridgeEngineMode,
  OfficialQuotaSnapshot,
  AcpChatExistence,
  StatusUpdatePayload,
} from '../shared/protocol.js';
import {
  createAcpUsageLedger,
  OFFICIAL_QUOTA_AUTO_COOLDOWN_MS,
  type AcpContextUsage,
  type AcpQuotaRefreshResponse,
  type AcpUsageDashboardResponse,
  type AcpUsageLedger,
  type AcpUsageLedgerOptions,
  type AcpUsageNodeFilterOptions,
  validIdentityPart,
} from './acp-usage-ledger.js';
import {
  AcpChatEngine,
  HumanIntentGate,
  normalizeAcpChatKey,
  splitChatIdentity,
  ledgerIdentity,
  type AcpBackgroundRejectPayload,
  type AcpEngineBridge,
  type AcpFallbackModels,
  type AcpManagerLike,
  type AcpModelsPayload,
  type AcpRequestLike,
  type AcpResponseLike,
  type AcpStatusPayload,
  type HumanIntentIssueResult,
  type HumanIntentPayload,
} from './acp-handler.js';
import {
  emptyAcpPromptsResponse,
  latestPromptModel,
  enrichPromptsResponseWithLedger,
  mergeRemotePromptTurns,
  type AcpPromptFocus,
  isValidAcpSessionId,
  type AcpPromptsResponse,
} from './acp-prompt-inspector.js';
import type { AcpPromptChunkedNotice } from './acp-prompt-chunker.js';
import {
  AcpDiagnosticLog,
  type AcpTurnErrorPayload,
} from './acp-diagnostic-log.js';
import {
  AcpNodeRegistry,
  AcpNodeRouter,
  type AcpNodesPublicState,
  type ActiveNodeInfo,
} from './acp-node-registry.js';

/* ------------------------------------------------------------------ *
 * 常量契约
 * ------------------------------------------------------------------ */

/** 插件 ID（与入口 info.id 严格一致）。 */
const PLUGIN_ID = 'agy-tavern-bridge';

/** Bridge v1 基础路径（与 Safe Mode 完全一致）。 */
const BRIDGE_V1_PATH = '/api/plugins/' + PLUGIN_ID + '/v1';

/** ACP 模式使用的 OpenAI 兼容模型名（与入口 BRIDGE_MODEL 及 /v1/models 统一）。 */
export const ACP_BRIDGE_MODEL = 'antigravity-gemini';

/** ACP SSE 客户端池心跳间隔（25 秒，与任务书契约逐字一致）。 */
export const ACP_MODE_SSE_KEEPALIVE_MS = 25_000;

/**
 * SSE 客户端「连续背压」容忍上限（P2-13）。
 *
 * 'res.write()' 连续这么多次返回 'false' 且期间没有任何 'drain'，说明对端
 * 早已不再读取（半开断连 / 手机休眠）：主动清理该连接，防止事件在内存里
 * 无限堆积。阈值刻意留足余量，正常的慢网络客户端绝不会被误杀。
 */
export const ACP_SSE_MAX_BACKPRESSURE = 64;

/** 'bridge-config.json' 文件名（模式持久化的唯一落盘位置）。 */
export const BRIDGE_CONFIG_FILE_NAME = 'bridge-config.json';

/** ACP 会话记录文件名（懒创建控制器时据此判定是否需要继承模型）。 */
export const ACP_SESSIONS_FILE_NAME = 'acp-sessions.json';

/** Safe Mode 的状态文件名（模型继承来源）。 */
export const BRIDGE_STATE_FILE_NAME = 'bridge-state.json';

/** 引擎模式切换的 SSE 事件名。 */
export const ENGINE_MODE_CHANGED_EVENT = 'ENGINE_MODE_CHANGED';

/** 引擎模式切换载荷（Safe / ACP 两侧 SSE 逐字一致）。 */
export interface EngineModeChangedPayload {
  engineMode: BridgeEngineMode;
  previousMode: BridgeEngineMode;
}

/* ------------------------------------------------------------------ *
 * 模式解析与持久化（唯一真相源）
 * ------------------------------------------------------------------ */

/** 严格归一化引擎模式：只认 'acp' / 'safe'，其余一律视为未配置。 */
export function normalizeEngineMode(raw: unknown): BridgeEngineMode | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  if (value === 'acp' || value === 'safe') return value;
  return '';
}

/** 读取 JSON 对象文件（缺失 / 损坏 / 非对象一律返回 null，绝不抛错）。 */
function readJsonObject(filePath: string, createIfMissing = false): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (createIfMissing && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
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

// 仅 ENOENT 可新建。自举与所有配置写入口共享同一读改写保护。
export function readBridgeConfigForMerge(target: string): Record<string, unknown> | null {
  return readJsonObject(target, true);
}

export function mergeBridgeConfig(target: string, fields: Record<string, unknown>): boolean {
  const existing = readBridgeConfigForMerge(target);
  if (!existing) return false;
  // 自举期间其他进程已补齐密钥时，不允许用本轮随机值覆盖。
  if (fields.bridgeSecret && existing.bridgeSecret && existing.bridgeSecret !== fields.bridgeSecret) return false;
  try {
    writeJsonAtomicSync(target, { ...existing, ...fields }, { mode: 0o600, pretty: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析启动时的引擎模式（唯一真相源）。
 *
 * 优先级（严格）：
 * 1. process.env.AGY_TAVERN_ENGINE_MODE（合法 'acp' / 'safe'）；
 * 2. <pluginDataDir>/bridge-config.json 的 engineMode（合法值）；
 * 3. **缺省 'acp'**（P1-1 Option A：ACP 是默认形态）。
 *
 * 缺省 'acp' 绝不牺牲热切换：`POST /ui/engine-mode` 仍可随时切到 'safe'，
 * 且显式 'safe'（环境变量或配置文件）永远是安全模式链路的最高优先判定。
 * 非法值一律视为未配置，绝不让脏配置把引擎降级成意外形态。
 */
export function resolveInitialEngineMode(pluginDataDir: string): BridgeEngineMode {
  const injected = normalizeEngineMode(process.env.AGY_TAVERN_ENGINE_MODE);
  if (injected) return injected;
  const dir = String(pluginDataDir ?? '').trim();
  if (dir) {
    const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
    const configured = normalizeEngineMode(config?.engineMode);
    if (configured) return configured;
  }
  return 'acp';
}

/**
 * 原子持久化引擎模式到 <pluginDataDir>/bridge-config.json。
 *
 * 保留文件内既有其它字段（remoteStUrl / acpAppDataDir / bridgeSecret 等），
 * 只覆盖 engineMode；写入采用 '*.tmp' + renameSync 原子落盘，绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功（目录不可写时返回 false，由调用方决定是否回滚）。
 */
export function persistEngineMode(
  pluginDataDir: string,
  mode: BridgeEngineMode,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  const next = normalizeEngineMode(mode);
  if (!dir || !next) return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const payload = { engineMode: next };
  return mergeBridgeConfig(target, payload);
}

/* ------------------------------------------------------------------ *
 * 兼容 assistant 预填偏好（bridge-config.json）
 * ------------------------------------------------------------------ */

/** `bridge-config.json` 中「兼容末尾 assistant 预填」的字段名。 */
export const COMPAT_ASSISTANT_PREFILL_KEY = 'compatAssistantPrefill';

/**
 * 从 `<pluginDataDir>/bridge-config.json` 解析 `compatAssistantPrefill`。
 *
 * 语义（严格 fail-safe）：
 * - 只有**显式布尔 `true`** 才开启；
 * - 缺失 / 非布尔 / 文件损坏 / 目录缺失一律返回 `false`（默认关闭 = 100% 旧行为）。
 */
export function resolveCompatAssistantPrefill(pluginDataDir: string): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return config?.[COMPAT_ASSISTANT_PREFILL_KEY] === true;
}

/**
 * 原子持久化 `compatAssistantPrefill` 到 `<pluginDataDir>/bridge-config.json`。
 *
 * 硬约束：
 * 1. **保留文件内既有全部字段**（engineMode / remoteStUrl / acpAppDataDir /
 *    bridgeSecret 等），只覆盖 `compatAssistantPrefill`；
 * 2. Windows 安全原子写：唯一 `.tmp`（含 pid + 时间 + 随机数）→ `renameSync`，
 *    目标被短暂占用时回退 `copyFileSync` 覆盖，`.tmp` 恒在 `finally` 清理；
 * 3. 任何异常只返回 `false`，绝不抛出、绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功。
 */
export function persistCompatAssistantPrefill(
  pluginDataDir: string,
  enabled: boolean,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const payload = { [COMPAT_ASSISTANT_PREFILL_KEY]: enabled === true };
  return mergeBridgeConfig(target, payload);
}

/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜策略 / 长对话保活偏好（bridge-config.json）
 * ------------------------------------------------------------------ */

/** `bridge-config.json` 中「ACP 会话保鲜策略」的字段名。 */
export const ACP_SESSION_POLICY_KEY = 'acpSessionPolicy';
/** `bridge-config.json` 中「大改自动洗白」独立开关的字段名。 */
export const ACP_AUTO_CLEAN_ON_DIRTY_KEY = 'acpAutoCleanOnDirty';
/** `bridge-config.json` 中「定期自动换新配置」的字段名。 */
export const ACP_AUTO_REFRESH_KEY = 'acpAutoRefresh';
/** `bridge-config.json` 中「长对话预设保活」的字段名。 */
export const ACP_KEEP_ALIVE_KEY = 'acpKeepAlive';
/** 会话保鲜策略白名单（顺序即 UI 展示顺序）。 */
export const ACP_SESSION_POLICIES: readonly AcpSessionPolicy[] = Object.freeze([
  'sticky',
  'auto_refresh',
  'stateless',
]);
/** 定期自动换新：轮数触发的合法范围与默认值。 */
export const ACP_AUTO_REFRESH_TURNS_MIN = 2;
export const ACP_AUTO_REFRESH_TURNS_MAX = 200;
export const ACP_AUTO_REFRESH_DEFAULT_TURNS = 25;
/** 定期自动换新：上下文 Token 阈值的合法范围与默认值。 */
export const ACP_AUTO_REFRESH_CONTEXT_MIN_TOKENS = 10_000;
export const ACP_AUTO_REFRESH_CONTEXT_MAX_TOKENS = 1_000_000;
export const ACP_AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS = 350_000;
/** 长对话保活模式白名单。 */
export const ACP_KEEP_ALIVE_MODES: readonly AcpKeepAliveMode[] = Object.freeze([
  'off',
  'custom',
  'full_preset',
]);
/** 保活刷新间隔的合法范围（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MIN = 1;
export const ACP_KEEP_ALIVE_INTERVAL_MAX = 50;
/** 保活自定义文本的最大字符数。 */
export const ACP_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;
/** 缺省保活刷新间隔（轮）。 */
export const ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS = 5;

/** 缺省定期自动换新配置（双条件默认启用：25 轮 / 350K Token）。 */
export function defaultAcpAutoRefreshConfig(): AcpAutoRefreshConfig {
  return {
    byTurns: true,
    maxTurns: ACP_AUTO_REFRESH_DEFAULT_TURNS,
    byContext: true,
    maxContextTokens: ACP_AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS,
  };
}

/** 把自动换新轮数夹取到 `[2, 200]` 的整数（非法值回落默认 25）。 */
export function clampAcpAutoRefreshTurns(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return ACP_AUTO_REFRESH_DEFAULT_TURNS;
  }
  return Math.min(
    ACP_AUTO_REFRESH_TURNS_MAX,
    Math.max(ACP_AUTO_REFRESH_TURNS_MIN, Math.trunc(numeric)),
  );
}

/** 把自动换新上下文阈值夹取到 `[10_000, 1_000_000]` 的整数（非法值回落默认 350_000）。 */
export function clampAcpAutoRefreshContextTokens(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return ACP_AUTO_REFRESH_DEFAULT_CONTEXT_TOKENS;
  }
  return Math.min(
    ACP_AUTO_REFRESH_CONTEXT_MAX_TOKENS,
    Math.max(ACP_AUTO_REFRESH_CONTEXT_MIN_TOKENS, Math.trunc(numeric)),
  );
}

/** 防御式归一化定期自动换新配置（两项同时为 false 时 fail-safe 回落 `byTurns: true`）。 */
export function normalizeAcpAutoRefreshConfig(raw: unknown): AcpAutoRefreshConfig {
  const defaults = defaultAcpAutoRefreshConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const source = raw as Record<string, unknown>;
  let byTurns = typeof source.byTurns === 'boolean' ? source.byTurns : defaults.byTurns;
  const byContext = typeof source.byContext === 'boolean' ? source.byContext : defaults.byContext;
  if (!byTurns && !byContext) {
    byTurns = true;
  }
  return {
    byTurns,
    maxTurns: clampAcpAutoRefreshTurns(source.maxTurns),
    byContext,
    maxContextTokens: clampAcpAutoRefreshContextTokens(source.maxContextTokens),
  };
}

/** 缺省保活配置（关闭，0 字节）。 */
export function defaultAcpKeepAliveConfig(): AcpKeepAliveConfig {
  return {
    mode: 'off',
    intervalTurns: ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
    customText: '',
  };
}

/**
 * 严格归一化会话保鲜策略（白名单外一律返回空串，由调用方 fail-safe 回落）。
 *
 * @param raw 任意来源的原始值（磁盘 / 请求体）。
 */
export function normalizeAcpSessionPolicy(raw: unknown): AcpSessionPolicy | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  return (ACP_SESSION_POLICIES as readonly string[]).includes(value)
    ? (value as AcpSessionPolicy)
    : '';
}

/** 判断原始值是否为历史遗留的 `'auto_clean'` 策略值（用于无缝迁移）。 */
function isLegacyAutoCleanPolicy(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'auto_clean';
}

/** 严格归一化保活模式（白名单外返回空串）。 */
export function normalizeAcpKeepAliveMode(raw: unknown): AcpKeepAliveMode | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  return (ACP_KEEP_ALIVE_MODES as readonly string[]).includes(value)
    ? (value as AcpKeepAliveMode)
    : '';
}

/** 把刷新间隔夹取到 `[1, 50]` 的整数（非法值回落默认 5）。 */
export function clampAcpKeepAliveIntervalTurns(raw: unknown): number {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS;
  }
  return Math.min(
    ACP_KEEP_ALIVE_INTERVAL_MAX,
    Math.max(ACP_KEEP_ALIVE_INTERVAL_MIN, Math.trunc(numeric)),
  );
}

/** 防御式归一化保活配置（缺失 / 非法字段各自回落默认值）。 */
export function normalizeAcpKeepAliveConfig(raw: unknown): AcpKeepAliveConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultAcpKeepAliveConfig();
  }
  const source = raw as Record<string, unknown>;
  const mode = normalizeAcpKeepAliveMode(source.mode);
  const customText =
    typeof source.customText === 'string'
      ? source.customText.slice(0, ACP_KEEP_ALIVE_TEXT_MAX_LENGTH)
      : '';
  return {
    mode: mode || 'off',
    intervalTurns: clampAcpKeepAliveIntervalTurns(source.intervalTurns),
    customText,
  };
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析会话保鲜策略（缺省 `sticky`，旧 `auto_clean` 无缝回落 `sticky`）。 */
export function resolveAcpSessionPolicy(pluginDataDir: string): AcpSessionPolicy {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return 'sticky';
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  const raw = config?.[ACP_SESSION_POLICY_KEY];
  if (isLegacyAutoCleanPolicy(raw)) return 'sticky';
  return normalizeAcpSessionPolicy(raw) || 'sticky';
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析「大改自动洗白」独立开关（兼容旧 `auto_clean` 无缝升级为 `true`）。 */
export function resolveAcpAutoCleanOnDirty(pluginDataDir: string): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  if (typeof config?.[ACP_AUTO_CLEAN_ON_DIRTY_KEY] === 'boolean') {
    return config[ACP_AUTO_CLEAN_ON_DIRTY_KEY] === true;
  }
  if (isLegacyAutoCleanPolicy(config?.[ACP_SESSION_POLICY_KEY])) {
    return true;
  }
  return false;
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析定期自动换新配置（缺省双条件启用）。 */
export function resolveAcpAutoRefreshConfig(pluginDataDir: string): AcpAutoRefreshConfig {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return defaultAcpAutoRefreshConfig();
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return normalizeAcpAutoRefreshConfig(config?.[ACP_AUTO_REFRESH_KEY]);
}

/** 从 `<pluginDataDir>/bridge-config.json` 解析保活配置（缺省关闭）。 */
export function resolveAcpKeepAliveConfig(pluginDataDir: string): AcpKeepAliveConfig {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return defaultAcpKeepAliveConfig();
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return normalizeAcpKeepAliveConfig(config?.[ACP_KEEP_ALIVE_KEY]);
}

/** `POST /ui/acp/preferences` 的单次 Patch 载荷（任意非空子集）。 */
export interface AcpPreferencesPatch {
  compatAssistantPrefill?: boolean;
  acpSessionPolicy?: AcpSessionPolicy;
  acpAutoCleanOnDirty?: boolean;
  acpAutoRefresh?: AcpAutoRefreshConfig;
  acpKeepAlive?: AcpKeepAliveConfig;
}

/** Patch 校验结果。 */
export type AcpPreferencesValidation =
  | { ok: true; patch: AcpPreferencesPatch }
  | { ok: false; message: string };

/**
 * 严格校验 `POST /ui/acp/preferences` 的 Patch 载荷（纯函数，零副作用）。
 *
 * 语义（100% 向后兼容旧的请求与旧版 `auto_clean` 值）：
 * 1. 五个字段**至少**传 1 个，全空 → 校验失败（路由层回 400 `invalid_preference`）；
 * 2. `compatAssistantPrefill` / `acpAutoCleanOnDirty` 必须是布尔；
 * 3. `acpSessionPolicy` 必须命中白名单（兼容旧客户端 `auto_clean` 自动映射为 `sticky` + `acpAutoCleanOnDirty: true`）；
 * 4. `acpAutoRefresh` 必须是对象，且 `byTurns` 与 `byContext` 至少一项为 `true`；
 * 5. `acpKeepAlive` 必须是对象：`mode` 命中白名单、`intervalTurns` 为有限数值、`customText` 为字符串。
 */
export function validateAcpPreferencesPatch(body: unknown): AcpPreferencesValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'preferences payload must be a JSON object.' };
  }
  const source = body as Record<string, unknown>;
  const hasPrefill = Object.prototype.hasOwnProperty.call(
    source,
    COMPAT_ASSISTANT_PREFILL_KEY,
  );
  const hasPolicy = Object.prototype.hasOwnProperty.call(source, ACP_SESSION_POLICY_KEY);
  const hasAutoClean = Object.prototype.hasOwnProperty.call(
    source,
    ACP_AUTO_CLEAN_ON_DIRTY_KEY,
  );
  const hasAutoRefresh = Object.prototype.hasOwnProperty.call(source, ACP_AUTO_REFRESH_KEY);
  const hasKeepAlive = Object.prototype.hasOwnProperty.call(source, ACP_KEEP_ALIVE_KEY);
  if (!hasPrefill && !hasPolicy && !hasAutoClean && !hasAutoRefresh && !hasKeepAlive) {
    return {
      ok: false,
      message:
        'at least one of compatAssistantPrefill / acpSessionPolicy / acpAutoCleanOnDirty / acpAutoRefresh / acpKeepAlive is required.',
    };
  }
  const patch: AcpPreferencesPatch = {};
  if (hasPrefill) {
    const raw = source[COMPAT_ASSISTANT_PREFILL_KEY];
    if (typeof raw !== 'boolean') {
      return { ok: false, message: 'compatAssistantPrefill must be a boolean.' };
    }
    patch.compatAssistantPrefill = raw;
  }
  if (hasPolicy) {
    const raw = source[ACP_SESSION_POLICY_KEY];
    if (isLegacyAutoCleanPolicy(raw)) {
      patch.acpSessionPolicy = 'sticky';
      if (!hasAutoClean) {
        patch.acpAutoCleanOnDirty = true;
      }
    } else {
      const policy = normalizeAcpSessionPolicy(raw);
      if (!policy) {
        return {
          ok: false,
          message:
            'acpSessionPolicy must be one of: ' + ACP_SESSION_POLICIES.join(' / ') + '.',
        };
      }
      patch.acpSessionPolicy = policy;
    }
  }
  if (hasAutoClean) {
    const raw = source[ACP_AUTO_CLEAN_ON_DIRTY_KEY];
    if (typeof raw !== 'boolean') {
      return { ok: false, message: 'acpAutoCleanOnDirty must be a boolean.' };
    }
    patch.acpAutoCleanOnDirty = raw;
  }
  if (hasAutoRefresh) {
    const raw = source[ACP_AUTO_REFRESH_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, message: 'acpAutoRefresh must be a JSON object.' };
    }
    const arSource = raw as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(arSource, 'byTurns') &&
      typeof arSource.byTurns !== 'boolean'
    ) {
      return { ok: false, message: 'acpAutoRefresh.byTurns must be a boolean.' };
    }
    if (
      Object.prototype.hasOwnProperty.call(arSource, 'byContext') &&
      typeof arSource.byContext !== 'boolean'
    ) {
      return { ok: false, message: 'acpAutoRefresh.byContext must be a boolean.' };
    }
    if (
      Object.prototype.hasOwnProperty.call(arSource, 'maxTurns') &&
      (typeof arSource.maxTurns !== 'number' || !Number.isFinite(arSource.maxTurns))
    ) {
      return { ok: false, message: 'acpAutoRefresh.maxTurns must be a finite number.' };
    }
    if (
      Object.prototype.hasOwnProperty.call(arSource, 'maxContextTokens') &&
      (typeof arSource.maxContextTokens !== 'number' ||
        !Number.isFinite(arSource.maxContextTokens))
    ) {
      return {
        ok: false,
        message: 'acpAutoRefresh.maxContextTokens must be a finite number.',
      };
    }
    const defaults = defaultAcpAutoRefreshConfig();
    const effectiveByTurns =
      typeof arSource.byTurns === 'boolean' ? arSource.byTurns : defaults.byTurns;
    const effectiveByContext =
      typeof arSource.byContext === 'boolean' ? arSource.byContext : defaults.byContext;
    if (!effectiveByTurns && !effectiveByContext) {
      return {
        ok: false,
        message: 'acpAutoRefresh must enable at least one of byTurns or byContext.',
      };
    }
    patch.acpAutoRefresh = normalizeAcpAutoRefreshConfig(arSource);
  }
  if (hasKeepAlive) {
    const raw = source[ACP_KEEP_ALIVE_KEY];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, message: 'acpKeepAlive must be a JSON object.' };
    }
    const keepAliveSource = raw as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(keepAliveSource, 'mode')) {
      if (!normalizeAcpKeepAliveMode(keepAliveSource.mode)) {
        return {
          ok: false,
          message:
            'acpKeepAlive.mode must be one of: ' + ACP_KEEP_ALIVE_MODES.join(' / ') + '.',
        };
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(keepAliveSource, 'intervalTurns') &&
      (typeof keepAliveSource.intervalTurns !== 'number' ||
        !Number.isFinite(keepAliveSource.intervalTurns))
    ) {
      return { ok: false, message: 'acpKeepAlive.intervalTurns must be a number.' };
    }
    if (
      Object.prototype.hasOwnProperty.call(keepAliveSource, 'customText') &&
      typeof keepAliveSource.customText !== 'string'
    ) {
      return { ok: false, message: 'acpKeepAlive.customText must be a string.' };
    }
    patch.acpKeepAlive = normalizeAcpKeepAliveConfig(keepAliveSource);
  }
  return { ok: true, patch };
}

/**
 * 原子持久化一次 ACP 偏好 Patch 到 `<pluginDataDir>/bridge-config.json`。
 *
 * 硬约束（与 {@link persistCompatAssistantPrefill} / {@link persistEngineMode} 同构）：
 * 1. **保留文件内既有全部字段**（engineMode / bridgeSecret / acpPaused / ...）；
 * 2. Windows 安全原子写：唯一 `.tmp`（含 pid + 时间 + 随机数）→ `renameSync`，
 *    目标被短暂占用时回退 `copyFileSync` 覆盖，`.tmp` 恒在 `finally` 清理；
 * 3. 任何异常只返回 `false`，绝不抛出、绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功。
 */
export function persistAcpPreferences(
  pluginDataDir: string,
  patch: AcpPreferencesPatch,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir || !patch || typeof patch !== 'object') return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const payload: Record<string, unknown> = {};
  if (typeof patch.compatAssistantPrefill === 'boolean') {
    payload[COMPAT_ASSISTANT_PREFILL_KEY] = patch.compatAssistantPrefill;
  }
  if (patch.acpSessionPolicy) {
    payload[ACP_SESSION_POLICY_KEY] =
      normalizeAcpSessionPolicy(patch.acpSessionPolicy) || 'sticky';
  }
  if (typeof patch.acpAutoCleanOnDirty === 'boolean') {
    payload[ACP_AUTO_CLEAN_ON_DIRTY_KEY] = patch.acpAutoCleanOnDirty;
  }
  if (patch.acpAutoRefresh) {
    payload[ACP_AUTO_REFRESH_KEY] = normalizeAcpAutoRefreshConfig(patch.acpAutoRefresh);
  }
  if (patch.acpKeepAlive) {
    payload[ACP_KEEP_ALIVE_KEY] = normalizeAcpKeepAliveConfig(patch.acpKeepAlive);
  }
  return mergeBridgeConfig(target, payload);
}

/* ------------------------------------------------------------------ *
 * SSE 客户端池（独立于 Safe Mode）
 * ------------------------------------------------------------------ */

/** 本控制器使用的最小请求形状（在 AcpRequestLike 之上补 body）。 */
export interface AcpModeRequestLike extends AcpRequestLike {
  body?: Record<string, any>;
}

/** 本控制器使用的最小响应形状（与 BridgeResponseLike 同构子集）。 */
export interface AcpSseResponseLike extends AcpResponseLike {
  flush?: () => void;
}

interface AcpSseClient {
  id: number;
  res: AcpSseResponseLike;
  keepAlive: ReturnType<typeof setInterval>;
  /** 连续背压次数（res.write() 返回 false 且尚未 drain 时累加）。 */
  backpressure: number;
  /** 解绑 res / req 上全部监听（dropClient 收尾时调用，绝不留悬挂监听）。 */
  detach?: () => void;
}

/** SSE 事件兑现结构（'event:' 名即 type，'data:' 为单行 JSON）。 */
interface AcpSseEvent {
  eventId: number;
  type: string;
  ts: string;
  payload: unknown;
}

/* ------------------------------------------------------------------ *
 * 控制器选项
 * ------------------------------------------------------------------ */

export interface AcpModeControllerOptions {
  /** 插件数据目录（bridge-config.json / acp-sessions.json 所在目录）。 */
  pluginDataDir: string;
  /** 已就绪的 ACP 引擎（单测注入桩；缺省按 manager 新建）。 */
  engine?: AcpChatEngine;
  /** 已就绪的会话管理器（engine 缺省时使用）。 */
  manager?: AcpManagerLike;
  /** 人类意图门禁（缺省新建）。 */
  humanIntentGate?: HumanIntentGate;
  /** Bridge 稳定 UUID 提供者（/ui/config 只暴露 UUID，绝不暴露密钥）。 */
  resolveBridgeSecretId?: () => string;
  /**
   * 对外暴露的 `/v1` 端口提供者（可选）。
   *
   * `index.ts` 注入 {@link resolveEffectiveV1Port}：当「仅回环的 `/v1` 监听器」
   * 处于 listening 状态时，`bridgeV1Url` 必须指向它而不是 ST 自身端口
   * （#10：酒馆默认开启 CSRF 时，ST 自身的插件路由会被自家 CSRF 中间件拦 403）。
   * 缺省返回 `0`（= 沿用调用方给的 ST 端口，100% 旧行为）。
   */
  resolveV1Port?: (fallbackPort: number) => number;
  /**
   * 建档能力判定提供者（可选）。
   *
   * ACP 模式不提供 AGY 建档能力，缺省恒为 `false`；调用方可注入真实判定，
   * 但绝不允许控制器凭空谎报。状态载荷始终显式下发该 boolean。
   */
  canCreateConversation?: () => boolean;
  canRestartService?: () => boolean;
  /** 日志出口（缺省静默）。 */
  logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** 上游对话链路明确命中登录失效（401 / -32000）时的联动回调（可选）。 */
  onAuthInvalidated?: () => void;
  /**
   * 本地用量账本（可选注入）。
   *
   * 生产由 `index.ts` 统一持有并注入同一实例，保证「安全模式 / ACP 模式」都能
   * 读到同一份持久化账本；缺省时本控制器按 `pluginDataDir` 自建一份。
   */
  usageLedger?: AcpUsageLedger;
  /** 官方额度 CLI 执行器（仅单测注入；缺省走账本自己的真实实现）。 */
  execUsageCli?: AcpUsageLedgerOptions['execUsageCli'];
  /**
   * 兼容末尾 assistant 预填（可选）。
   *
   * 缺省时按 {@link resolveCompatAssistantPrefill} 从 `bridge-config.json`
   * 读取（**缺省 `false`**）；显式传入时以调用方为准（主要供单测注入）。
   */
  compatAssistantPrefill?: boolean;
  /**
   * 会话保鲜策略（可选）。
   *
   * 缺省时按 {@link resolveAcpSessionPolicy} 从 `bridge-config.json` 读取
   * （**缺省 `sticky`**）；显式传入时以调用方为准（主要供单测注入）。
   */
  acpSessionPolicy?: AcpSessionPolicy;
  /** 独立开关：命中实质脏改时是否自动洗白（缺省从 bridge-config.json 读取，再缺省 `false`）。 */
  acpAutoCleanOnDirty?: boolean;
  /** 定期自动换新配置（缺省从 bridge-config.json 读取，再缺省双条件启用）。 */
  acpAutoRefresh?: AcpAutoRefreshConfig;
  /**
   * 长对话预设保活配置（可选）。
   *
   * 缺省时按 {@link resolveAcpKeepAliveConfig} 从 `bridge-config.json` 读取
   * （**缺省 `{ mode: 'off', intervalTurns: 5, customText: '' }`**）。
   */
  acpKeepAlive?: AcpKeepAliveConfig;
  /**
   * 三层提示词编排存储（可选）。
   *
   * 显式传 `null` 表示禁用（100% 旧行为）；缺省时按 `pluginDataDir` 自建，
   * 并自动完成旧 `acpKeepAlive` 的一次性无损迁移。
   */
  promptLayersStore?: AcpPromptLayersStore | null;
  /** ACP 数据目录（仅用于只读解析 transcript，可选；主要供单测注入）。 */
  acpAppDataDir?: string;
  /** 内存环形诊断日志（可选注入；缺省自建一份，绝不落盘）。 */
  diagnosticLog?: AcpDiagnosticLog;
  /** 运行节点注册表（可选注入；用于本地/远端手动切换与状态聚合）。 */
  nodeRegistry?: AcpNodeRegistry | null;
  getAccountSnapshot?: () => Record<string, unknown>;
  /** 运行节点路由器（可选注入；与 nodeRegistry 配套使用）。 */
  nodeRouter?: AcpNodeRouter | null;
}

/* ------------------------------------------------------------------ *
 * 控制器实现
 * ------------------------------------------------------------------ */

interface RemoteQuotaAttempt {
  at: number;
  quota?: OfficialQuotaSnapshot;
  accountLabel?: string;
}

function cacheableRemoteQuota(quota?: OfficialQuotaSnapshot): OfficialQuotaSnapshot | undefined {
  if (quota?.available !== true || quota.error || !Array.isArray(quota.pools)) return undefined;
  return {
    available: true, pools: quota.pools, fetchedAt: quota.fetchedAt ?? null, cooldownRemainingSec: 0,
  };
}

export function normalizeRemoteQuotaRefresh(
  result: Partial<AcpQuotaRefreshResponse> | null,
): AcpQuotaRefreshResponse {
  const quota = result?.quota ?? {
    available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0,
  };
  const cooldown = result?.cooldown === true;
  const usable = quota.available === true && !quota.error;
  const ok = usable && (cooldown ? result?.ok !== false : result?.ok === true);
  const refreshed = ok && !cooldown && result?.refreshed !== false;
  return { ok, refreshed, cooldown, quota };
}

/**
 * ACP 独立模式控制器。
 *
 * 一个实例服务全部 chatKey；dispose() 必须清理 SSE 心跳定时器并关闭
 * AcpSessionManager（销毁 'agy acp' 子进程），切换回安全模式时由调用方在
 * 广播 ENGINE_MODE_CHANGED 之后立即调用。
 */
export class AcpModeController {
  readonly engine: AcpChatEngine;
  /**
   * 本地用量账本（与引擎共享同一实例）。
   *
   * 安全模式下同样可读：账本是纯粹的持久化文件 + 按需 CLI 刷新，
   * 绝不依赖任何 ACP 子进程存活。
   */
  readonly usageLedger: AcpUsageLedger;
  /** 内存环形诊断日志（与引擎共享同一实例，供 `/ui/acp/logs` 读取）。 */
  readonly diagnosticLog: AcpDiagnosticLog;
  /** 插件数据目录（`bridge-config.json` 所在目录，偏好持久化使用）。 */
  private readonly pluginDataDir: string;
  /**
   * 兼容末尾 assistant 预填的当前值（与引擎保持同一真相源）。
   *
   * 引擎由外部注入时读引擎的实时值，否则用构造期解析出的值。
   */
  private compatPrefill = false;
  /** 会话保鲜策略的当前值（缺省 `sticky`）。 */
  private sessionPolicy: AcpSessionPolicy = 'sticky';
  /** 独立开关：大改自动洗白（缺省 `false`）。 */
  private autoCleanOnDirty = false;
  /** 定期自动换新配置的当前值（缺省双条件启用）。 */
  private autoRefresh: AcpAutoRefreshConfig = defaultAcpAutoRefreshConfig();
  /** 长对话预设保活配置的当前值（缺省关闭）。 */
  private keepAlive: AcpKeepAliveConfig = defaultAcpKeepAliveConfig();
  /**
   * 三层提示词编排存储（`null` = 未启用 / 显式禁用，100% 旧行为）。
   *
   * 生产由 `index.ts` 注入同一实例；直接构造控制器时按 `pluginDataDir` 自建。
   */
  private readonly promptLayersStore: AcpPromptLayersStore | null;
  /** 当前活跃会话使用的 `systemPrompt` 与最新配置不一致（需刷新会话才生效）。 */
  private systemPromptNeedsSessionRefresh = false;
  /** 当前活跃会话实际生效的 `systemPrompt` 基线（用于精确判定是否需要刷新）。 */
  private promptLayersSessionBaseline = '';
  private promptLayersGuardrailBaseline: NarrativeToolGuardrailMode = 'none';
  /** 是否已完成首次应用（首次应用绝不误报「需要刷新」）。 */
  private promptLayersInitialized = false;
  private readonly manager: AcpManagerLike | null;
  private readonly getAccountSnapshot: AcpModeControllerOptions['getAccountSnapshot'];
  private readonly nodeRegistry: AcpNodeRegistry | null;
  private readonly nodeRouter: AcpNodeRouter | null;
  private modelSwitchSequence = 0;
  /** 当前活跃远端节点的最近一次按需官方额度快照（切节点时立即清空，绝不跨节点混用）。 */
  private remoteQuotaSnapshot: OfficialQuotaSnapshot | null = null;
  private remoteQuotaCooldownUntilMs = 0;
  /** 当前活跃远端节点最近一次发起官方额度刷新的本机时间戳（毫秒，含失败，切节点/登出时清零）。 */
  private remoteQuotaLastAttemptAt = 0;
  /** 当前活跃远端节点最近一次成功刷新官方额度的本机时间戳（毫秒，绝不混用远端时钟）。 */
  private remoteQuotaLastSuccessAt = 0;
  /** 当前活跃远端节点飞行中的额度刷新 Promise（同节点同代际并发单飞去重）。 */
  private remoteQuotaInFlight: {
    sequence: number;
    targetId: string;
    promise: Promise<AcpQuotaRefreshResponse>;
  } | null = null;
  private readonly resolveBridgeSecretId: () => string;
  /** 对外暴露的 `/v1` 端口提供者（缺省恒 `0` = 沿用 ST 端口）。 */
  private readonly resolveV1Port: (fallbackPort: number) => number;
  private readonly canRestartService: () => boolean;
  private readonly canCreateConversation: () => boolean;
  private readonly logger: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** 独立 SSE 客户端池（与 Safe Mode 的池物理隔离）。 */
  private readonly clients = new Set<AcpSseClient>();
  private clientSeq = 0;
  private eventSeq = 0;
  /** 最近一次脱敏的回合错误事件（仅内存，含单调递增 seq；供无 SSE 的 TT 端在回合后同步）。 */
  private turnErrorSeq = 0;
  private lastTurnError: (AcpTurnErrorPayload & { seq: number }) | null = null;
  private disposed = false;

  constructor(options: AcpModeControllerOptions) {
    if (!options || !options.pluginDataDir) {
      throw new TypeError('AcpModeController 需要合法的 pluginDataDir');
    }
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};
    this.pluginDataDir = String(options.pluginDataDir).trim();
    this.resolveBridgeSecretId =
      typeof options.resolveBridgeSecretId === 'function'
        ? options.resolveBridgeSecretId
        : () => '';
    this.resolveV1Port =
      typeof options.resolveV1Port === 'function' ? options.resolveV1Port : () => 0;
    this.canRestartService = options.canRestartService ?? (() => false);
    this.canCreateConversation =
      typeof options.canCreateConversation === 'function'
        ? options.canCreateConversation
        : () => false;
    this.usageLedger =
      options.usageLedger ??
      createAcpUsageLedger({
        dataDir: String(options.pluginDataDir).trim(),
        ...(typeof options.execUsageCli === 'function'
          ? { execUsageCli: options.execUsageCli }
          : {}),
        // 账本日志是单参数字符串：包一层再对齐控制器的四段式日志出口。
        ...(typeof options.logger === 'function'
          ? { logger: (message: string) => options.logger!('warn', String(message ?? '')) }
          : {}),
      });
    this.diagnosticLog = options.diagnosticLog ?? new AcpDiagnosticLog();
    // 兼容预填：显式注入优先，否则从 bridge-config.json 读取（缺省关闭）。
    const compatPrefill =
      typeof options.compatAssistantPrefill === 'boolean'
        ? options.compatAssistantPrefill
        : resolveCompatAssistantPrefill(String(options.pluginDataDir).trim());
    // 会话保鲜策略 / 独立洗白开关 / 定期换新 / 保活配置：同样「显式注入优先，否则读盘」。
    const rawPolicyOption = options.acpSessionPolicy as unknown;
    const sessionPolicy: AcpSessionPolicy = isLegacyAutoCleanPolicy(rawPolicyOption)
      ? 'sticky'
      : normalizeAcpSessionPolicy(rawPolicyOption) ||
        resolveAcpSessionPolicy(String(options.pluginDataDir).trim());
    const autoCleanOnDirty =
      typeof options.acpAutoCleanOnDirty === 'boolean'
        ? options.acpAutoCleanOnDirty
        : isLegacyAutoCleanPolicy(rawPolicyOption)
          ? true
          : resolveAcpAutoCleanOnDirty(String(options.pluginDataDir).trim());
    const autoRefresh = options.acpAutoRefresh
      ? normalizeAcpAutoRefreshConfig(options.acpAutoRefresh)
      : resolveAcpAutoRefreshConfig(String(options.pluginDataDir).trim());
    const keepAlive = options.acpKeepAlive
      ? normalizeAcpKeepAliveConfig(options.acpKeepAlive)
      : resolveAcpKeepAliveConfig(String(options.pluginDataDir).trim());
    // 三层提示词编排存储：显式注入优先；`null` 表示完全禁用；缺省按目录自建
    // （首次加载时会自动完成旧 `acpKeepAlive` 的一次性无损迁移）。
    this.promptLayersStore =
      options.promptLayersStore === null
        ? null
        : options.promptLayersStore ??
          createAcpPromptLayersStore({
            pluginDataDir: String(options.pluginDataDir).trim(),
            legacyKeepAlive: keepAlive,
            logger: (level, message) => this.log(level, message),
          });
    const acpAppDataDir =
      typeof options.acpAppDataDir === 'string' ? options.acpAppDataDir.trim() : '';
    const engine =
      options.engine ??
      (options.manager
        ? new AcpChatEngine({
            manager: options.manager,
            gate: options.humanIntentGate,
            // Diff 基线必须跨进程存活：ST 重启后命中同一 `sessionId` 的
            // `session/resume` 直接走增量，绝不再重灌整包静态预设。
            // 外部注入的 engine 自带配置，绝不覆盖。
            dataDir: String(options.pluginDataDir).trim(),
            // #15：显式传入插件数据目录，保证引擎解析 `bridge-config.json` 里的
            // `acpAppDataDir` 时与 `buildAcpPromptsResponse` 用的是同一份目录；
            // 否则未显式配置 acpAppDataDir 时 transcript 恒解析失败、绝对轮号恒为 1。
            pluginDataDir: String(options.pluginDataDir).trim(),
            // 账本统一在这里注入（生产唯一装配点）：引擎负责按回合记账，
            // 控制器负责把账本暴露给 /ui/acp/usage 等只读端点。
            usageLedger: this.usageLedger,
            diagnosticLog: this.diagnosticLog,
            compatAssistantPrefill: compatPrefill,
            acpSessionPolicy: sessionPolicy,
            acpAutoCleanOnDirty: autoCleanOnDirty,
            acpAutoRefresh: autoRefresh,
            acpKeepAlive: keepAlive,
            promptLayersStore: this.promptLayersStore,
            ...(acpAppDataDir ? { acpAppDataDir } : {}),
            ...(typeof options.onAuthInvalidated === 'function'
              ? { onAuthInvalidated: options.onAuthInvalidated }
              : {}),
            // 单轮 USER_INPUT 触发语义分片时立刻广播 ACP_PROMPT_CHUNKED，
            // 让前端弹一次明确 Toast（载荷只含字节数 / 片数，绝不含正文）。
            onPromptChunked: (notice: AcpPromptChunkedNotice) =>
              this.broadcastPromptChunked(notice),
            ...(typeof options.logger === 'function' ? { logger: options.logger } : {}),
          })
        : null);
    if (!engine) {
      throw new TypeError('AcpModeController 需要合法的 engine 或 manager');
    }
    this.engine = engine;
    // 外部注入的 engine 自带配置：以引擎实时值为准，避免控制器与引擎说谎不一致。
    this.compatPrefill =
      typeof options.engine === 'object' && options.engine
        ? typeof options.engine.getCompatAssistantPrefill === 'function'
          ? options.engine.getCompatAssistantPrefill() === true
          : compatPrefill
        : compatPrefill;
    // 会话保鲜策略 / 独立洗白开关 / 定期换新 / 保活配置同样以引擎实时值为准（外部注入引擎自带配置）。
    this.sessionPolicy =
      typeof options.engine === 'object' && options.engine
        ? normalizeAcpSessionPolicy(options.engine.getSessionPolicy?.()) || sessionPolicy
        : sessionPolicy;
    this.autoCleanOnDirty =
      typeof options.engine === 'object' && options.engine
        ? typeof options.engine.getAutoCleanOnDirty === 'function'
          ? options.engine.getAutoCleanOnDirty() === true
          : autoCleanOnDirty
        : autoCleanOnDirty;
    this.autoRefresh =
      typeof options.engine === 'object' && options.engine
        ? normalizeAcpAutoRefreshConfig(options.engine.getAutoRefreshConfig?.() ?? autoRefresh)
        : autoRefresh;
    this.keepAlive =
      typeof options.engine === 'object' && options.engine
        ? normalizeAcpKeepAliveConfig(options.engine.getKeepAliveConfig?.() ?? keepAlive)
        : keepAlive;
    this.manager = options.manager ?? null;
    this.nodeRouter =
      options.nodeRouter ??
      (options.manager instanceof AcpNodeRouter ? options.manager : null);
    this.getAccountSnapshot = options.getAccountSnapshot;
    this.nodeRegistry = options.nodeRegistry ?? this.nodeRouter?.registry ?? null;
    if (this.nodeRouter) {
      this.nodeRouter.setBusyChecker(() => {
        try {
          return this.engine.isBusy();
        } catch {
          return false;
        }
      });
    }
    if (this.nodeRegistry) {
      for (const secret of this.nodeRegistry.getAllSecrets()) {
        this.diagnosticLog.registerRedactedLiteral(secret);
      }
    }
    // 三层编排：把存储挂到（可能是外部注入的）引擎，并注册会话重建回调。
    if (this.promptLayersStore) {
      try {
        this.engine.attachPromptLayersStore(this.promptLayersStore);
      } catch {
        // 引擎不支持注入时静默降级（尾部提醒退化为不投递，绝不影响回合）。
      }
      try {
        this.engine.setSessionRebuiltHandler(() => this.markPromptLayersSessionRefreshed());
      } catch {
        // 同上：回调注册失败绝不影响控制器可用性。
      }
      this.initializePromptLayers();
    }
    // 引擎的广播出口指向本控制器自己的 SSE 池（绝不经过安全模式协调器）。
    const bridge: AcpEngineBridge = {
      broadcastAcpStatus: (chatKey) => this.broadcastStatus(chatKey),
      broadcastBackgroundRequestRejected: (payload) =>
        this.broadcastBackgroundRejected(payload),
      broadcastTurnError: (payload) => this.broadcastTurnError(payload),
    };
    try {
      this.engine.attachBridge(bridge);
    } catch {
      // 引擎不接受注入时静默降级（广播缺失绝不影响回合）。
    }
  }

  /** 活跃及生成中的聊天不参与自动归档。 */
  protectedLedgerRefs(): Set<string> {
    const refs = new Set(this.engine.getProtectedLedgerRefs());
    const key = this.getActiveChatKey();
    const { characterName, chatId } = splitChatIdentity(key);
    if (!refs.size) {
      for (const kind of ['character', 'group'] as const) {
        const ref = this.usageLedger.chatRefFor({ kind, ownerId: characterName, chatId });
        if (ref) refs.add(ref);
      }
    }
    const session = this.safeSnapshot(key).acpSessionId;
    const node = this.nodeRouter?.getActiveNodeId() ?? this.nodeRegistry?.getActiveNodeId() ?? 'local';
    if (session) {
      for (const row of this.usageLedger.getSessionRecords(node, session)) {
        if (row.chatRef) refs.add(row.chatRef);
      }
    }
    return refs;
  }

  getActiveChatKey(): string {
    try {
      return this.engine.getActiveChatKey();
    } catch {
      return '';
    }
  }

  /** 当前 SSE 客户端数量（诊断 / 单测断言）。 */
  getSseClientCount(): number {
    return this.clients.size;
  }

  /** 控制器是否已 dispose（幂等判定）。 */
  isDisposed(): boolean {
    return this.disposed === true;
  }

  /* ---------------- 用量账本（安全 / ACP 双模式通用） ---------------- */

  /** 当前上下文窗口占用（无 ACP 引擎 / 无数据时恒为 `null`）。 */
  getContextUsage(): AcpContextUsage | null {
    try {
      return this.engine.getContextUsage() ?? null;
    } catch {
      return null;
    }
  }

  /** 当前上下文窗口构成拆分（无数据时恒为 `null`）。 */
  getContextBreakdown(): AcpContextBreakdown | null {
    try {
      return this.engine.getContextBreakdown?.() ?? null;
    } catch {
      return null;
    }
  }

  /** 状态栏「缓存命中率」悬浮卡片的本地账本轻量总览（纯缓存读取）。 */
  getUsageOverview(chatKey?: string, sessionId?: string | null): AcpUsageOverview | null {
    try {
      if (typeof this.usageLedger.getUsageOverview !== 'function') return null;
      const key = normalizeAcpChatKey(chatKey) || this.getActiveChatKey();
      const idx = key.indexOf('::');
      const chatLabel = idx >= 0 ? key.slice(0, idx) : key;
      const activeNodeId = this.nodeRegistry?.getActiveNodeId();
      const nodeScope = this.nodeRegistry?.getUsageNodeScope();
      return this.usageLedger.getUsageOverview({
        sessionId: String(sessionId ?? ''),
        chatLabel,
        ...(nodeScope ? { nodeScope } : {}),
        ...(activeNodeId ? { activeNodeId } : {}),
      });
    } catch {
      return null;
    }
  }

  /**
   * `GET /ui/acp/usage`：本地用量看板。
   *
   * 无论当前是安全模式还是 ACP 模式都能读：账本是持久化文件，安全模式下
   * 只是 `contextUsage` 恒为 `null`。绝不发起任何网络 / 子进程调用。
   */
  getUsageDashboard(periodRaw: unknown, nodeScopeRaw?: string, page?: AcpUsageNodeFilterOptions): AcpUsageDashboardResponse {
    const explicitScope = typeof nodeScopeRaw === 'string' ? nodeScopeRaw.trim() : '';
    const activeNodeId = this.nodeRegistry?.getActiveNodeId();
    const persistedScope = this.nodeRegistry?.getUsageNodeScope();
    const effectiveScope = explicitScope || persistedScope;
    const filterOptions =
      effectiveScope || activeNodeId
        ? {
            ...(effectiveScope ? { nodeScope: effectiveScope } : {}),
            ...(activeNodeId ? { activeNodeId } : {}),
          }
        : undefined;
    const dashboard = this.usageLedger.getDashboard(
      periodRaw,
      this.getContextUsage(),
      { ...page, ...filterOptions },
    );
    if (this.nodeRouter?.isActiveRemote()) {
      return {
        ...dashboard,
        quota: this.getActiveOfficialQuotaSnapshot(),
      };
    }
    return dashboard;
  }

  /* ---------------- 运行节点路由与手动切换 ---------------- */

  /** 当前注入的运行节点注册表（无则 `null`）。 */
  getNodeRegistry(): AcpNodeRegistry | null {
    return this.nodeRegistry;
  }

  /** 当前注入的运行节点路由器（无则 `null`）。 */
  getNodeRouter(): AcpNodeRouter | null {
    return this.nodeRouter;
  }

  /** 读取当前节点脱敏公开状态（绝不含 secret）。 */
  getNodesPublicState(): AcpNodesPublicState | null {
    return this.nodeRegistry ? this.nodeRegistry.toPublicState() : null;
  }

  // 持久化失败时仍使用内存冷却。
  private remoteQuotaAttempt(
    targetId: string, now: number, action: 'read' | 'record' | 'clear', success?: RemoteQuotaAttempt,
  ): number {
    const file = path.join(this.pluginDataDir, 'acp-remote-quota-cooldown.json');
    const data = readJsonObject(file);
    const nodes = new Map<string, RemoteQuotaAttempt>();
    if (data?.v === 1 && data.nodes && typeof data.nodes === 'object' && !Array.isArray(data.nodes)) {
      for (const [id, value] of Object.entries(data.nodes)) {
        const entry: RemoteQuotaAttempt = typeof value === 'number' ? { at: value } : value;
        const at = entry?.at;
        if (!Number.isFinite(at) || at <= 0 || at > now || now - at >= OFFICIAL_QUOTA_AUTO_COOLDOWN_MS) continue;
        const quota = cacheableRemoteQuota(entry.quota);
        const accountLabel = typeof entry.accountLabel === 'string' ? entry.accountLabel.trim() : '';
        nodes.set(id, quota ? { at, quota, accountLabel } : { at });
      }
    }
    const previous = nodes.get(targetId);
    const accountLabel = this.getActiveRemoteAccountLabel().trim();
    const matches = !previous?.accountLabel || !accountLabel || previous.accountLabel === accountLabel;
    if (action === 'read') {
      if (!this.remoteQuotaSnapshot && matches && previous?.quota) {
        this.remoteQuotaSnapshot = previous.quota;
      }
      return previous?.at ?? 0;
    }
    if (action === 'clear') {
      nodes.delete(targetId);
    } else {
      const quota = cacheableRemoteQuota(success?.quota);
      const at = success?.at ?? now;
      if (at > now || now - at >= OFFICIAL_QUOTA_AUTO_COOLDOWN_MS) return 0;
      // 查询失败时保留同账号尚未过期的快照，冷却从本次尝试开始。
      nodes.set(targetId, quota ? { at, quota, accountLabel }
        : { ...(matches ? previous : undefined), at });
    }
    const recent = [...nodes].sort(([a, left], [b, right]) =>
      right.at - left.at || Number(b === targetId) - Number(a === targetId),
    ).slice(0, 64);
    try {
      writeJsonAtomicSync(file, { v: 1, nodes: Object.fromEntries(recent) }, { mode: 0o600 });
    } catch { /* best effort */ }
    return nodes.get(targetId)?.at ?? 0;
  }

  /** 清空活跃远端节点额度缓存与持久化冷却（节点切换、编辑、登出或换号时调用），同时令在途旧额度刷新失效。 */
  clearActiveRemoteQuotaCache(): void {
    if (this.nodeRouter?.isActiveRemote()) {
      this.remoteQuotaAttempt(this.nodeRouter.getActiveNodeId(), Date.now(), 'clear');
    }
    this.modelSwitchSequence += 1;
    this.remoteQuotaSnapshot = null;
    this.remoteQuotaCooldownUntilMs = 0;
    this.remoteQuotaLastAttemptAt = 0;
    this.remoteQuotaLastSuccessAt = 0;
    this.remoteQuotaInFlight = null;
  }

  clearAccountRuntimeState(nodeId?: string): void {
    this.lastTurnError = null;
    this.engine.clearAccountRuntimeState(nodeId);
  }

  /** 仅回收本机 ACP 子进程（忽略当前活跃是否为远端，供本机登出/换号锁定目标使用）。 */
  async reconnectLocalAcp(): Promise<boolean> {
    if (this.disposed) return false;
    try {
      await this.engine.reloadIdleAcpDriver();
      try {
        this.broadcastStatus();
      } catch {
        // 广播异常绝不影响回收结果。
      }
      return true;
    } catch (error) {
      this.log('warn', '本机 ACP 回收失败 code=' + describeControllerErrorCode(error));
      return false;
    }
  }

  /** 当前活跃远端节点的最近一次账号展示标签（仅展示用途）。 */
  getActiveRemoteAccountLabel(): string {
    const active = this.nodeRegistry?.getActiveNodeInfo();
    return active?.type === 'remote' ? this.nodeRegistry?.getRemoteNode(active.id)?.lastKnownEmail ?? '' : '';
  }

  /**
   * 获取当前活跃节点的官方额度快照：
   * - 活跃为远端节点时，仅返回该远端节点按需刷新得到的缓存（绝不混用本机账本额度）；
   * - 活跃为本机节点时，返回本机账本快照。
   */
  getActiveOfficialQuotaSnapshot(): OfficialQuotaSnapshot {
    if (this.nodeRouter?.isActiveRemote()) {
      if (!this.remoteQuotaSnapshot) {
        this.remoteQuotaAttempt(this.nodeRouter.getActiveNodeId(), Date.now(), 'read');
      }
      const snapshot = this.remoteQuotaSnapshot;
      if (!snapshot) return { available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0 };
      const remaining = Math.ceil((this.remoteQuotaCooldownUntilMs - Date.now()) / 1000);
      return {
        ...snapshot,
        cooldownRemainingSec: remaining > 0 && remaining <= snapshot.cooldownRemainingSec ? remaining : 0,
      };
    }
    return this.usageLedger.getQuotaSnapshot();
  }

  /**
   * 严格纯手动切换当前活跃运行节点。
   * 若当前正在生成，抛出 409 `REMOTE_NODE_SWITCH_BUSY`；切完立刻清空远端额度缓存、
   * 写一条脱敏 info 诊断日志，并广播 `STATUS_UPDATE` 与异步刷新 `MODELS_UPDATED`。
   */
  switchActiveNode(nodeId: string): {
    previousNodeId: string;
    activeNode: ActiveNodeInfo;
    changed: boolean;
  } {
    if (!this.nodeRouter) {
      throw new Error('当前控制器未启用运行节点路由器。');
    }
    let busy = false;
    try {
      busy = this.engine.isBusy() === true;
    } catch {
      busy = false;
    }
    const result = this.nodeRouter.switchActiveNode(nodeId, { busy });
    this.onNodeSwitchCommitted(result);
    return result;
  }

  /** 新增并启用与显式切换都在持久化成功后调用，避免二次写盘。 */
  onNodeSwitchCommitted(result: ReturnType<AcpNodeRouter['switchActiveNode']>): void {
    if (result.changed) {
      this.clearActiveRemoteQuotaCache();
      try {
        this.diagnosticLog.record({
          level: 'info',
          category: 'session',
          summary: `已手动切换运行节点: ${result.previousNodeId} -> ${result.activeNode.id} (${result.activeNode.type})`,
          meta: {
            previousNodeId: result.previousNodeId,
            activeNodeId: result.activeNode.id,
            activeNodeType: result.activeNode.type,
          },
        });
      } catch {
        // 日志异常绝不影响切换。
      }
      this.broadcastStatus();
      // 异步按需拉取新活跃节点的模型列表并推送 MODELS_UPDATED（单次，绝不轮询）。
      const sequence = ++this.modelSwitchSequence;
      const targetId = result.activeNode.id;
      void this.engine
        .listModels({ refresh: true })
        .then((payload) => {
          if (sequence !== this.modelSwitchSequence || this.nodeRouter?.getActiveNodeId() !== targetId) return;
          if (payload.available && Array.isArray(payload.models) && payload.models.length > 0) {
            this.broadcastModelsUpdated(payload.models, payload.fetchedAt);
          }
        })
        .catch(() => {
          // 拉取失败静默降级，用户可在界面手动刷新。
        });
    }
  }

  /** 构造向后兼容的可选节点状态字段（仅在存在注册表时附带）。 */
  private buildNodeStatusFields(): Record<string, unknown> {
    if (!this.nodeRegistry) return {};
    const state = this.nodeRegistry.toPublicState();
    const active = this.nodeRegistry.getActiveNodeInfo();
    return {
      activeNodeId: active.id,
      activeNodeName: active.name,
      activeNodeType: active.type,
      localAgyAvailable: state.localAgyAvailable,
      noAvailableNodes: state.noAvailableNodes,
      remoteNodeCount: state.remoteNodes.length,
    };
  }

  /**
   * `POST /ui/acp/quota/refresh`：按需拉取一次官方额度。
   *
   * 严格仅查询**当前活跃节点**（活跃远端节点走 `POST /node/v1/quota/refresh`，
   * 活跃本机节点走本机账本 CLI），绝不轮询非活跃节点。
   */
  async refreshOfficialQuota(options?: {
    bypassCooldown?: boolean;
    minIntervalMs?: number;
  }): Promise<AcpQuotaRefreshResponse> {
    if (this.nodeRouter?.isActiveRemote()) {
      const sequence = this.modelSwitchSequence;
      const targetId = this.nodeRouter.getActiveNodeId();
      const stillActive = () => sequence === this.modelSwitchSequence && this.nodeRouter?.getActiveNodeId() === targetId;

      // 同节点同代际并发请求复用同一个飞行中 Promise，避免多页签 / 重连并发重复打远端。
      if (
        this.remoteQuotaInFlight &&
        this.remoteQuotaInFlight.sequence === sequence &&
        this.remoteQuotaInFlight.targetId === targetId
      ) {
        return this.remoteQuotaInFlight.promise;
      }

      const now = Date.now();
      const persistedAt = this.remoteQuotaAttempt(targetId, now, 'read');
      // 自动刷新冷却校验：严格仅使用 ST 本机时钟，绝不混用远端节点的 fetchedAt
      // （远端时钟略快于宿主机时会导致 elapsed < 0 进而绕过 15 分钟冷却）。
      if (options?.bypassCooldown !== true) {
        const customMinInterval =
          typeof options?.minIntervalMs === 'number' &&
          Number.isFinite(options.minIntervalMs) &&
          options.minIntervalMs > 0
            ? options.minIntervalMs
            : null;
        if (customMinInterval !== null) {
          const validAt = (at: number) => Number.isFinite(at) && at > 0 && at <= now ? at : 0;
          const lastBaseline = Math.max(
            validAt(this.remoteQuotaLastAttemptAt),
            validAt(this.remoteQuotaLastSuccessAt),
            validAt(persistedAt),
          );
          if (lastBaseline > 0) {
            const elapsed = now - lastBaseline;
            if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < customMinInterval) {
              return {
                ok: true,
                refreshed: false,
                cooldown: true,
                quota: this.getActiveOfficialQuotaSnapshot(),
                accountLabel: this.getActiveRemoteAccountLabel(),
              };
            }
          }
        }
      }

      // 发起远端查询前即记录尝试时间：无论成败都进入自动刷新冷却，杜绝离线/异常重连死循环。
      const attemptAt = now;
      this.remoteQuotaLastAttemptAt = attemptAt;
      this.remoteQuotaAttempt(targetId, attemptAt, 'record');
      const router = this.nodeRouter;
      const task = (async (): Promise<AcpQuotaRefreshResponse> => {
        try {
          const remoteResult = await router.refreshActiveRemoteQuota();
          const result = normalizeRemoteQuotaRefresh(remoteResult);
          if (stillActive()) {
            const hadAvailableQuota = this.remoteQuotaSnapshot?.available === true && !this.remoteQuotaSnapshot.error;
            const newlyHydrated = !hadAvailableQuota && result.quota.available === true && !result.quota.error;
            this.remoteQuotaSnapshot = result.quota;
            const sec = Math.max(0, Math.trunc(Number(result.quota.cooldownRemainingSec) || 0));
            const now = Date.now();
            if (result.ok && result.quota.available && !result.quota.error) {
              this.remoteQuotaAttempt(targetId, now, 'record', { at: attemptAt, quota: result.quota });
            }
            this.remoteQuotaCooldownUntilMs = sec > 0 ? now + sec * 1000 : 0;
            if (result.ok && (result.refreshed || newlyHydrated)) {
              this.remoteQuotaLastSuccessAt = now;
              this.broadcastStatus();
            }
            if (result.ok && !result.cooldown && result.quota?.available === true &&
                router.getStatus().availableModels.length === 0) {
              void router.getAvailableModels(false).then(models => {
                if (!this.disposed && stillActive() && models.length > 0) {
                  this.broadcastModelsUpdated(models.map(m => ({ id: m.modelId, label: m.name })), Date.now());
                }
              }).catch(() => {});
            }
          }
          return {
            ...result,
            accountLabel: this.getActiveRemoteAccountLabel(),
          };
        } catch (error) {
          const code = describeControllerErrorCode(error);
          const previous = stillActive() ? this.remoteQuotaSnapshot : null;
          const failedQuota: OfficialQuotaSnapshot = {
            available: previous?.available === true,
            pools: previous?.pools
              ? previous.pools.map((pool) => ({
                  pool: pool.pool,
                  fiveHour: pool.fiveHour ? { ...pool.fiveHour } : null,
                  weekly: pool.weekly ? { ...pool.weekly } : null,
                }))
              : [],
            fetchedAt: previous?.fetchedAt ?? null,
            cooldownRemainingSec: 0,
            error: code,
          };
          if (stillActive()) {
            this.remoteQuotaSnapshot = failedQuota;
            this.remoteQuotaCooldownUntilMs = 0;
          }
          return {
            ok: false,
            refreshed: false,
            cooldown: false,
            quota: failedQuota,
          };
        }
      })();

      const entry = { sequence, targetId, promise: task };
      this.remoteQuotaInFlight = entry;
      const settle = (): void => {
        if (this.remoteQuotaInFlight === entry) this.remoteQuotaInFlight = null;
      };
      task.then(settle, settle);
      return task;
    }
    const result = await this.usageLedger.refreshOfficialQuota(options);
    if (result.refreshed) {
      this.broadcastStatus();
    }
    return result;
  }

  /**
   * 回收并重连当前活跃运行端（**绝不销毁控制器**）。
   *
   * - 活跃为远端节点：调用远端 `POST /node/v1/reconnect`；
   * - 活跃为本机节点：回收并重连本机 `agy acp --stdio` 子进程。
   *
   * 无论重连成败都广播一次状态；异常一律吞掉。
   */
  async reconnectAcp(): Promise<boolean> {
    if (this.disposed) return false;
    let reconnected = false;
    if (this.nodeRouter?.isActiveRemote()) {
      try {
        const nodeId = this.nodeRouter.getActiveNodeId();
        reconnected = (await this.nodeRouter.reconnect()) === true;
        if (reconnected) this.clearAccountRuntimeState(nodeId);
      } catch (error) {
        this.log('warn', '远端 ACP 重连失败 code=' + describeControllerErrorCode(error));
      }
    } else {
      const engine = this.engine as AcpChatEngine & { reconnect?: () => Promise<boolean> };
      if (typeof engine.reconnect === 'function') {
        try {
          reconnected = (await engine.reconnect()) === true;
        } catch (error) {
          this.log('warn', 'ACP 重连失败 code=' + describeControllerErrorCode(error));
        }
      }
    }
    try {
      this.broadcastStatus();
    } catch {
      // 广播异常绝不影响重连结果。
    }
    return reconnected;
  }

  /** `POST /ui/acp/usage/clear`：清空本地账本（幂等，异常一律吞掉）。 */
  clearUsageLedger(): void {
    try {
      this.usageLedger.clear();
    } catch {
      // 清理失败绝不影响端点返回。
    }
    // 清空账本 = 用户要求「全部清零」：运行期提示词检视轨迹同样一并清空
    // （只清 RAM，绝不触碰任何磁盘文件）。
    try {
      this.engine.clearPromptTrace();
    } catch {
      // 同上：清理失败绝不影响端点返回。
    }
    this.broadcastStatus();
  }

  /* ---------------- 提示词检视 / 偏好（ACP 模式） ---------------- */

  /**
   * `GET /ui/acp/prompts`：逐回合提示词检视（ACP 模式）。
   *
   * 纯只读：RAM 轨迹 + `agy acp` 自己的 transcript（只读），绝不写盘、绝不写日志。
   */
  getPrompts(query?: AcpPromptFocus & { sessionId?: string; chatKey?: string; nodeId?: string }): AcpPromptsResponse {
    try {
      return this.engine.handleGetPrompts(query, this.usageLedger);
    } catch {
      return emptyAcpPromptsResponse({
        engineMode: 'acp',
        sessionId: query?.sessionId ?? null,
        chatKey: query?.chatKey ?? null,
      });
    }
  }

  /** Pin the read to one node even if the active node changes during fetch. */
  async getPromptsAsync(query?: AcpPromptFocus & {
    sessionId?: string;
    chatKey?: string;
    nodeId?: string;
  }): Promise<AcpPromptsResponse> {
    const nodeId = query?.nodeId?.trim() || this.nodeRouter?.getActiveNodeId() || 'local';
    const base = this.getPrompts({ ...query, nodeId });
    if (nodeId === 'local' || !this.nodeRouter || !base.sessionId) return base;
    const target = base.sessionId;
    if (!isValidAcpSessionId(target)) return base;
    try {
      const remote = await this.nodeRouter.fetchActiveRemoteTranscript(target, nodeId);
      if (!remote?.ok || !remote.found || !Array.isArray(remote.turns) ||
          !isValidAcpSessionId(remote.sessionId) || !remote.sessionId.startsWith(target)) {
        return base;
      }
      const resolved = remote.sessionId === target
        ? base
        : this.getPrompts({ ...query, nodeId, sessionId: remote.sessionId });
      const turns = mergeRemotePromptTurns(remote.turns as AcpPromptsResponse['turns'], resolved.turns);
      return enrichPromptsResponseWithLedger({
        ...resolved,
        sessionId: remote.sessionId,
        model: resolved.model || latestPromptModel(turns),
        source: resolved.turns.length ? 'memory+transcript' : 'transcript',
        turns,
      }, this.usageLedger.getSessionRecords(nodeId, remote.sessionId), query);
    } catch {
      return base;
    }
  }

  /** `GET /ui/acp/prompts` 的 HTTP 处理器（ACP 模式）。 */
  handleGetPrompts(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const sessionId = readQueryValue(req, 'sessionId');
    const chatKey = readQueryValue(req, 'chatKey');
    const nodeId = readQueryValue(req, 'nodeId');
    const query = {
      focusRecordId: Number(readQueryValue(req, 'focusRecordId')) || undefined,
      focusTurnNumber: Number(readQueryValue(req, 'focusTurnNumber')) || undefined,
      ...(nodeId ? { nodeId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(chatKey ? { chatKey } : {}),
    };
    if (nodeId ? nodeId !== 'local' : this.nodeRouter?.isActiveRemote()) {
      void this.getPromptsAsync(query)
        .then((payload) => this.writeJson(res, 200, payload))
        .catch(() => this.writeJson(res, 200, this.getPrompts(query)));
      return;
    }
    this.writeJson(res, 200, this.getPrompts(query));
  }

  /* ---------------- 三层提示词编排（AGENTS.md / systemPrompt / 尾部提醒） ---------------- */

  /** 当前注入的提示词编排存储（未启用时为 `null`）。 */
  getPromptLayersStore(): AcpPromptLayersStore | null {
    return this.promptLayersStore;
  }

  /** 当前持久化的三层配置（未启用时返回全空配置）。 */
  getPromptLayersConfig(): AcpPromptLayersConfig {
    const store = this.promptLayersStore;
    if (!store) return createEmptyPromptLayersConfig();
    try {
      return store.getConfig();
    } catch {
      return createEmptyPromptLayersConfig();
    }
  }

  /** 当前活跃会话是否需要刷新才能让新 `systemPrompt` 生效。 */
  getSystemPromptNeedsSessionRefresh(): boolean {
    return this.systemPromptNeedsSessionRefresh === true;
  }

  /** 从 GET / PUT 请求的 query / URL / body 中读取可选 `chatKey`（用于按对话查询预约态）。 */
  private readPromptLayersChatKey(req?: AcpModeRequestLike): string {
    if (!req) return '';
    const query = (req as { query?: Record<string, unknown> }).query;
    const fromQuery = query && typeof query.chatKey === 'string' ? query.chatKey.trim() : '';
    if (fromQuery) return normalizeAcpChatKey(fromQuery);
    const url = typeof (req as { url?: unknown }).url === 'string' ? (req as { url?: string }).url : '';
    if (url && url.includes('?')) {
      try {
        const parsed = new URL(url, 'http://localhost');
        const fromUrl = parsed.searchParams.get('chatKey') ?? '';
        if (fromUrl.trim()) return normalizeAcpChatKey(fromUrl);
      } catch {
        // URL 无法解析时回落 body。
      }
    }
    const body = readBody(req);
    if (typeof body.chatKey === 'string' && body.chatKey.trim()) {
      return normalizeAcpChatKey(body.chatKey);
    }
    return '';
  }

  /**
   * 从请求的 query / URL / body 中读取可选作用域（`global` / `chat`）。
   *
   * 缺省一律按 `global` 处理（100% 向后兼容旧前端与旧单测）。
   */
  private readPromptLayersScope(req?: AcpModeRequestLike): PromptLayersScope {
    if (!req) return 'global';
    const query = (req as { query?: Record<string, unknown> }).query;
    const fromQuery = query && typeof query.scope === 'string' ? query.scope.trim() : '';
    if (fromQuery === 'chat') return 'chat';
    if (fromQuery === 'global') return 'global';
    const url = typeof (req as { url?: unknown }).url === 'string' ? (req as { url?: string }).url : '';
    if (url && url.includes('?')) {
      try {
        const parsed = new URL(url, 'http://localhost');
        if ((parsed.searchParams.get('scope') ?? '').trim() === 'chat') return 'chat';
      } catch {
        // URL 无法解析时回落 body。
      }
    }
    const body = readBody(req);
    if (typeof body.scope === 'string' && body.scope.trim() === 'chat') return 'chat';
    return 'global';
  }

  /** 读取请求体中的可选对话展示标签（纯展示元数据，绝不含正文）。 */
  private readPromptLayersChatLabel(req?: AcpModeRequestLike): string {
    if (!req) return '';
    const body = readBody(req);
    return typeof body.chatLabel === 'string' ? body.chatLabel.trim().slice(0, 120) : '';
  }

  /** 某 `chatKey` 是否已建立活跃 ACP 会话（大厅 / 首轮未发恒为 `false`）。 */
  private hasActiveSession(chatKey: string): boolean {
    const key = normalizeAcpChatKey(chatKey);
    if (!key) return false;
    const engine = this.engine as AcpChatEngine & {
      hasActiveSessionForChat?: (chatKey: string) => boolean;
    };
    if (typeof engine.hasActiveSessionForChat === 'function') {
      try {
        return engine.hasActiveSessionForChat(key) === true;
      } catch {
        return false;
      }
    }
    // 极简 stub engine：退化为状态快照里的真实会话 ID 判定。
    try {
      const snapshot = this.safeSnapshot(key);
      return Boolean(String(snapshot?.acpSessionId ?? '').trim());
    } catch {
      return false;
    }
  }

  /** 某作用域当前生效的 `systemPrompt`（读取异常时为空串）。 */
  private safeEffectiveToolGuardrailMode(chatKey?: string): NarrativeToolGuardrailMode {
    try {
      const config = this.promptLayersStore?.getConfig(chatKey || undefined);
      return getEnabledToolPrompts(config?.toolPrompts).length
        ? resolveToolPromptReadPolicy(config?.toolPromptReadPolicy)
        : 'none';
    } catch {
      return 'none';
    }
  }

  private safeEffectiveSystemPrompt(chatKey?: string): string {
    const store = this.promptLayersStore;
    if (!store) return '';
    try {
      return String(store.getEffectiveSections(chatKey || undefined)?.systemPrompt ?? '');
    } catch {
      return '';
    }
  }

  /**
   * 精准判定「当前是否需要换新会话才能让 `systemPrompt` 生效」。
   *
   * 红线（问题 1 的根治）：
   * - 酒馆大厅（无活跃对话）/ 当前对话没有活跃 ACP 会话 / 还没发首轮 → `false`；
   * - 活跃对话已启用专属定制时，改全局默认不影响它 → `false`；
   * - 否则交给引擎按「建档快照 !== 当前生效值」精确比较。
   *
   * 旧版引擎缺少逐会话查询时，比较控制器保存的系统提示词和工具护栏基线。
   */
  private computeSystemPromptNeedsRefresh(
    scope: PromptLayersScope,
    chatKey: string,
    activeChatKey: string,
  ): boolean {
    const key = scope === 'chat' ? chatKey : activeChatKey;
    if (!key) return false;
    if (scope !== 'chat' && this.promptLayersStore?.hasChatOverride?.(key)) return false;
    const systemPrompt = this.safeEffectiveSystemPrompt(key);
    const mode = this.safeEffectiveToolGuardrailMode(key);
    if (typeof this.engine.needsSystemPromptRefreshForChat === 'function') {
      return this.engine.needsSystemPromptRefreshForChat(key, systemPrompt, mode) === true;
    }
    return this.promptLayersInitialized && this.hasActiveSession(key) && (
      systemPrompt !== this.promptLayersSessionBaseline || mode !== this.promptLayersGuardrailBaseline
    );
  }

  /**
   * 构造下拉菜单候选对话列表（当前对话置顶 → 已定制 → 其余历史对话）。
   *
   * 三个来源按 `normalizeAcpChatKey` 去重：
   * 1. 酒馆当前活跃对话（`isActive: true`，永远排最前）；
   * 2. `store.listChatOverrides()`（所有已单独定制的对话）；
   * 3. 本地用量账本里的历史对话标签（与「调用明细」下拉框同源）。
   *
   * 每项附带 `hasActiveSession`（是否已建立活跃 ACP 会话）。**绝不包含正文**。
   */
  buildChatScopeOptions(): AcpPromptLayersChatScopeOption[] {
    const store = this.promptLayersStore;
    const options = new Map<string, AcpPromptLayersChatScopeOption>();
    const activeChat = normalizeAcpChatKey(this.getActiveChatKey());
    const knownKeys = new Set<string>();

    const push = (input: {
      chatKey: string;
      label?: string;
      hasOverride: boolean;
      isActive: boolean;
    }): void => {
      const key = normalizeAcpChatKey(input.chatKey);
      if (!key || options.has(key)) return;
      options.set(key, {
        chatKey: key,
        label: String(input.label ?? '').trim().slice(0, 120) || key,
        hasOverride: input.hasOverride === true,
        isActive: input.isActive === true,
        hasActiveSession: this.hasActiveSession(key),
      });
      knownKeys.add(key);
    };

    // 1) 当前活跃对话（占位符 / 空串一律跳过）。
    if (activeChat && !isPlaceholderChatKey(activeChat)) {
      let hasOverride = false;
      try {
        hasOverride = store ? store.hasChatOverride(activeChat) === true : false;
      } catch {
        hasOverride = false;
      }
      push({ chatKey: activeChat, label: activeChat, hasOverride, isActive: true });
    }

    // 2) 已单独定制的对话（`updatedAt` 倒序）。
    if (store) {
      try {
        for (const entry of store.listChatOverrides()) {
          push({
            chatKey: entry.chatKey,
            label: entry.label || entry.chatKey,
            hasOverride: true,
            isActive: normalizeAcpChatKey(entry.chatKey) === activeChat,
          });
        }
      } catch {
        // 读取失败绝不影响其它来源。
      }
    }

    // 注意：不再把用量账本里脱敏截断过的纯角色名 `chatLabel` 塞进候选列表，
    // 避免同角色多存档无法区分、或在大厅定制后的 key 与真实 `角色名::存档名` 对不上号；
    // 酒馆全部真实对话列表由前端直接从 SillyTavern `/api/chats/recent` 拉取并合并展示。

    const list = Array.from(options.values());
    // 排序：isActive 置顶 → hasOverride 优先 → 其余保持原有出现顺序（稳定排序）。
    return list.sort((left, right) => {
      if (left.isActive !== right.isActive) return left.isActive ? -1 : 1;
      if (left.hasOverride !== right.hasOverride) return left.hasOverride ? -1 : 1;
      return 0;
    });
  }

  /**
   * 账本里的历史对话标签（去重、保持出现顺序）。
   *
   * 与「调用明细」下拉框取的是**同一份** `chatLabel`（账本公开只读接口），
   * 绝不含任何对话正文。
   */
  private collectLedgerChatLabels(): string[] {
    const ledger = this.usageLedger as
      | (AcpUsageLedger & { getRecords?: () => Array<{ chatLabel?: unknown }> })
      | null;
    if (!ledger) return [];
    let records: Array<{ chatLabel?: unknown }> = [];
    try {
      records =
        typeof ledger.getRecords === 'function'
          ? ledger.getRecords()
          : (this.usageLedger.getDashboard('all', null).records ?? []);
    } catch {
      return [];
    }
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const record of records) {
      const label = String(record?.chatLabel ?? '').trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      labels.push(label);
    }
    return labels;
  }

  /**
   * 构造 `GET/PUT /ui/acp/prompt-layers` 的统一载荷（与前端 Worker 4 严格对齐）。
   *
   * 兼容两种调用方式：
   * - `getPromptLayersPayload('角色::存档')`（历史签名，按全局作用域 + 该 chatKey）；
   * - `getPromptLayersPayload({ scope: 'chat', chatKey })`（新作用域签名）。
   */
  getPromptLayersPayload(
    target?: string | { scope?: PromptLayersScope; chatKey?: string },
  ): AcpPromptLayersApiPayload {
    const input = typeof target === 'string' ? { chatKey: target } : (target ?? {});
    const scope: PromptLayersScope = input.scope === 'chat' ? 'chat' : 'global';
    const chatKey = normalizeAcpChatKey(input.chatKey);
    const activeChatKey = normalizeAcpChatKey(this.getActiveChatKey());
    const needsRefresh = this.computeSystemPromptNeedsRefresh(scope, chatKey, activeChatKey);
    const store = this.promptLayersStore;
    if (store) {
      try {
        return store.buildApiPayload({
          scope,
          ...(chatKey ? { chatKey } : {}),
          systemPromptNeedsSessionRefresh: needsRefresh,
          hasActiveSession: this.hasActiveSession(scope === 'chat' ? chatKey : activeChatKey),
          activeChatKey,
          chatScopes: this.buildChatScopeOptions(),
        });
      } catch {
        // 存储读取异常绝不阻断端点：退化为全空载荷（绝不携带任何正文日志）。
      }
    }
    const empty = createEmptyPromptLayersConfig();
    return {
      config: empty,
      compiled: getCompiledStats(empty),
      guardrailText: DEFAULT_NARRATIVE_SYSTEM_PROMPT_APPEND,
      pendingManualTrigger: false,
      systemPromptNeedsSessionRefresh: needsRefresh,
      migratedFromLegacyKeepAlive: false,
      scope,
      chatKey: scope === 'chat' ? chatKey : '',
      hasOverride: false,
      hasActiveSession: this.hasActiveSession(scope === 'chat' ? chatKey : activeChatKey),
      activeChatKey,
      chatScopes: this.buildChatScopeOptions(),
    };
  }

  /**
   * 把当前持久化的三层配置应用到运行期：
   * 1. 同步 `<workspace>/AGENTS.md`（留空时物理删除）；
   * 2. 更新会话管理器的 `customSystemPromptAppend`（内置护栏恒前置）；
   * 3. 精确维护 `systemPromptNeedsSessionRefresh`（相对当前活跃会话基线）。
   *
   * 全程异常安全：任一联动失败只记脱敏错误码，绝不影响 PUT 回执。
   */
  applyPromptLayersConfig(input?: {
    previousEffectiveSystemPrompt?: string;
    initial?: boolean;
    /** 目标对话（缺省取当前活跃对话；空串表示按全局默认联动）。 */
    chatKey?: string;
  }): void {
    const store = this.promptLayersStore;
    if (!store) return;
    const chatKey =
      normalizeAcpChatKey(input?.chatKey) || normalizeAcpChatKey(this.getActiveChatKey());
    let sections: PromptLayersCompiledSections;
    try {
      // 按作用域取生效值：定制对话用它的专属配置，其余走全局默认。
      sections = store.getEffectiveSections(chatKey || undefined);
    } catch {
      return;
    }

    // 1) Layer 0 顶部规则：AGENTS.md（空则物理删除，绝不写空文件）。
    // 外部改写后必须让引擎的「已同步指纹」失效，下一回合才会强制核对磁盘状态。
    this.invalidateAgentsSyncCache();
    if (!this.engine.isBusy?.()) {
      try {
        syncWorkspaceAgentsMd(store.getWorkspaceDir(), sections.agents);
      } catch (error) {
        this.log('warn', 'AGENTS.md 同步失败 code=' + describeControllerErrorCode(error));
      }
    }

    // 2) Layer 0 系统层：恒由会话管理器前置内置禁工具护栏（启用工具提示词时自动豁免白名单 read_file）。
    const desiredToolGuardrailMode = this.safeEffectiveToolGuardrailMode(chatKey);
    try {
      const engine = this.engine as AcpChatEngine & {
        setToolGuardrailMode?: (mode: NarrativeToolGuardrailMode) => boolean;
      };
      if (typeof engine.setToolGuardrailMode === 'function') {
        engine.setToolGuardrailMode(desiredToolGuardrailMode);
      } else {
        const manager = this.manager as
          | (AcpManagerLike & { setToolGuardrailMode?: (mode: NarrativeToolGuardrailMode) => void })
          | null;
        manager?.setToolGuardrailMode?.(desiredToolGuardrailMode);
      }
    } catch {
      // 降级静默处理。
    }
    let applied = false;
    try {
      const engine = this.engine as AcpChatEngine & {
        setCustomSystemPromptAppend?: (text: string) => boolean;
      };
      if (typeof engine.setCustomSystemPromptAppend === 'function') {
        applied = engine.setCustomSystemPromptAppend(sections.systemPrompt) === true;
      }
    } catch {
      applied = false;
    }
    if (!applied) {
      const manager = this.manager as
        | (AcpManagerLike & { setCustomSystemPromptAppend?: (text: string) => void })
        | null;
      if (manager && typeof manager.setCustomSystemPromptAppend === 'function') {
        try {
          manager.setCustomSystemPromptAppend(sections.systemPrompt);
        } catch {
          // 会话管理器拒绝更新时静默降级：配置已落盘，下次新建会话仍会生效。
        }
      }
    }

    // 3) 刷新标记：只有相对「当前活跃会话实际生效值」发生变化才置位。
    if (input?.initial === true) {
      this.promptLayersSessionBaseline = sections.systemPrompt;
      this.promptLayersGuardrailBaseline = desiredToolGuardrailMode;
      this.systemPromptNeedsSessionRefresh = false;
      this.promptLayersInitialized = true;
      return;
    }
    const baseline = this.promptLayersInitialized
      ? this.promptLayersSessionBaseline
      : typeof input?.previousEffectiveSystemPrompt === 'string'
        ? input.previousEffectiveSystemPrompt
        : sections.systemPrompt;
    if (!this.promptLayersInitialized) this.promptLayersGuardrailBaseline = desiredToolGuardrailMode;
    this.promptLayersSessionBaseline = baseline;
    this.promptLayersInitialized = true;
    this.systemPromptNeedsSessionRefresh = sections.systemPrompt !== baseline ||
      desiredToolGuardrailMode !== this.promptLayersGuardrailBaseline;
  }

  /**
   * `GET /ui/acp/prompt-layers`：三层配置 + 编译体积 + 手动触发 / 刷新标记。
   *
   * 支持 `?scope=global|chat&chatKey=...`：
   * - `scope=chat` 且 `chatKey` 非空 → 返回该对话生效配置 + 专属定制标记 +
   *   按该对话**精确计算**的刷新提示；
   * - 未传 / `scope=global` → 返回全局默认配置，并按**当前活跃对话**精确
   *   计算刷新提示（大厅 / 未建档 / 已单独定制一律 `false`）。
   */
  /**
   * `GET /ui/acp/st-chats`：只读枚举当前酒馆用户的真实聊天存档元数据（文件名 + 目录名 + mtime）。
   *
   * 隐私与性能红线：
   * - 仅执行 `readdirSync` / `statSync`，**绝不打开或读取任何 `.jsonl` 对话正文**；
   * - 前端结合 `SillyTavern.getContext().characters` 把 `avatar` 精确映射为真实 `characterName`
   *   并拼出 `characterName::chatId`，保证与发送消息时的 `chatKey` 100% 一致；
   * - 无 `req.user.directories` 时优雅返回空列表。
   */
  handleGetStChats(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const dirs = (
      req as {
        user?: {
          directories?: {
            characters?: unknown;
            chats?: unknown;
            groups?: unknown;
            groupChats?: unknown;
          };
        };
      }
    )?.user?.directories;
    const chatsDir = typeof dirs?.chats === 'string' ? dirs.chats.trim() : '';
    const groupsDir = typeof dirs?.groups === 'string' ? dirs.groups.trim() : '';
    const groupChatsDir = typeof dirs?.groupChats === 'string' ? dirs.groupChats.trim() : '';
    const collected: Array<{
      file_name: string;
      avatar?: string;
      group?: string;
      mtime: number;
    }> = [];

    if (chatsDir && fs.existsSync(chatsDir)) {
      try {
        const entries = fs.readdirSync(chatsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const folderName = entry.name;
          if (!folderName || folderName === 'undefined') continue;
          const folderPath = path.join(chatsDir, folderName);
          let files: string[] = [];
          try {
            files = fs.readdirSync(folderPath);
          } catch {
            continue;
          }
          for (const file of files) {
            if (!file.toLowerCase().endsWith('.jsonl')) continue;
            try {
              const stat = fs.statSync(path.join(folderPath, file));
              if (!stat.isFile()) continue;
              collected.push({
                file_name: file,
                avatar: folderName + '.png',
                mtime: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0,
              });
            } catch {
              // 单个文件不可读直接跳过。
            }
          }
        }
      } catch {
        // 目录读取异常静默降级为空。
      }
    }

    if (groupsDir && groupChatsDir && fs.existsSync(groupsDir) && fs.existsSync(groupChatsDir)) {
      try {
        const groupFiles = fs.readdirSync(groupsDir);
        for (const gf of groupFiles) {
          if (!gf.toLowerCase().endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(groupsDir, gf), 'utf8')) as {
              id?: unknown;
              chats?: unknown;
            };
            const groupId = raw?.id !== undefined && raw?.id !== null ? String(raw.id).trim() : '';
            if (!groupId || !Array.isArray(raw?.chats)) continue;
            for (const chatId of raw.chats) {
              const name = String(chatId ?? '').trim();
              if (!name) continue;
              const fileName = name.toLowerCase().endsWith('.jsonl') ? name : name + '.jsonl';
              const fullPath = path.join(groupChatsDir, fileName);
              if (!fs.existsSync(fullPath)) continue;
              const stat = fs.statSync(fullPath);
              if (!stat.isFile()) continue;
              collected.push({
                file_name: fileName,
                group: groupId,
                mtime: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0,
              });
            }
          } catch {
            // 单个群组元数据解析失败跳过。
          }
        }
      } catch {
        // 群组目录不可读静默降级。
      }
    }

    collected.sort((a, b) => b.mtime - a.mtime);
    this.writeJson(res, 200, { ok: true, chats: collected.slice(0, 80) });
  }

  /**
   * `GET /ui/acp/prompt-layers`：三层配置 + 编译体积 + 手动触发 / 刷新标记。
   */
  handleGetPromptLayers(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const scope = this.readPromptLayersScope(req);
    const chatKey = this.readPromptLayersChatKey(req);
    this.writeJson(
      res,
      200,
      this.getPromptLayersPayload({
        scope,
        ...(chatKey ? { chatKey } : {}),
      }),
    );
  }

  /**
   * `PUT /ui/acp/prompt-layers`：持久化 → 同步工作区 → 更新 systemPrompt。
   *
   * 语义：
   * 1. 接受 `{ config }`（宽容兼容直接传 `AcpPromptLayersConfig`）；
   * 2. `AGENTS.md` 生效体积超过 24,000 B → HTTP 400 `AGENTS_MD_TOO_LARGE`
   *    （响应体只含字节数，绝不含任何提示词正文）；
   * 3. 写盘失败 → HTTP 500 `PROMPT_LAYERS_PERSIST_FAILED`（运行时配置不变）；
   * 4. 成功 → HTTP 200 回完整 `AcpPromptLayersApiPayload` + `ok: true`。
   */
  handleSetPromptLayers(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const store = this.promptLayersStore;
    if (!store) {
      this.writeJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_UNAVAILABLE',
        message: '提示词编排存储未启用。',
      });
      return;
    }
    // 宽容兼容 `{ config }` 与直接传 `AcpPromptLayersConfig`；数组 / 标量原样
    // 交给存储层做结构校验（绝不被 `readBody` 静默改写成空对象）。
    const rawBody = (req as { body?: unknown })?.body;
    const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
    const input =
      !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'config')
        ? (body as Record<string, unknown>).config
        : body;
    const scope = this.readPromptLayersScope(req);
    const targetChatKey = this.readPromptLayersChatKey(req);
    const targetChatLabel = this.readPromptLayersChatLabel(req);
    const chatScope = scope === 'chat' && Boolean(targetChatKey);
    let saved;
    try {
      saved = chatScope
        ? store.save(input, {
            scope: 'chat',
            chatKey: targetChatKey,
            ...(targetChatLabel ? { label: targetChatLabel } : {}),
          })
        : store.save(input);
    } catch (error) {
      const described = describePromptLayersStoreError(error);
      if (described?.code === 'AGENTS_MD_TOO_LARGE') {
        this.writeJson(res, 400, {
          ok: false,
          error: 'AGENTS_MD_TOO_LARGE',
          message: described.message,
          agentsBytes: described.agentsBytes,
          maxBytes: described.maxBytes || AGENTS_MD_MAX_BYTES,
        });
        return;
      }
      if (described?.code === 'INVALID_CONFIG') {
        this.writeJson(res, 400, {
          ok: false,
          error: 'INVALID_CONFIG',
          message: described.message,
        });
        return;
      }
      this.log('warn', 'prompt layers save failed');
      this.writeJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_PERSIST_FAILED',
        message: '提示词编排配置写入失败。',
      });
      return;
    }
    // 运行期联动：只有「全局保存」或「保存的正是当前活跃对话」才允许改动
    // 工作区 `AGENTS.md` 与 `customSystemPromptAppend`（绝不串台到别的对话）。
    // 大厅（无活跃对话）时保存某个对话的专属配置同样不触碰工作区文件：
    // 那一轮真正发送前会按回合 chatKey 精准热切换。
    const activeChatKey = normalizeAcpChatKey(this.getActiveChatKey());
    const shouldApplyRuntime =
      !chatScope || (Boolean(activeChatKey) && targetChatKey === activeChatKey);
    if (shouldApplyRuntime) {
      this.invalidateAgentsSyncCache();
      this.applyPromptLayersConfig({
        previousEffectiveSystemPrompt: saved.previousEffectiveSystemPrompt,
        ...(chatScope && targetChatKey ? { chatKey: targetChatKey } : {}),
      });
    }
    this.writeJson(res, 200, {
      ok: true,
      ...this.getPromptLayersPayload({
        scope,
        ...(targetChatKey ? { chatKey: targetChatKey } : {}),
      }),
    });
  }

  /**
   * `POST /ui/acp/prompt-layers/chat-override`：开启 / 重置某个酒馆对话的专属提示词。
   *
   * 请求体：`{ action: 'enable' | 'reset', chatKey, label?, copyFrom?: 'global' | 'empty' }`
   *
   * - `enable`：从全局默认复制（缺省）或空白起步，写入该对话的专属覆盖；
   * - `reset`：删除该对话的专属覆盖，恢复跟随全局默认；
   * - 成功后按该对话返回完整 `AcpPromptLayersApiPayload`（`scope: 'chat'`）；
   * - 仅当目标对话就是当前活跃对话（或当前无活跃对话）时才联动磁盘
   *   `AGENTS.md` 与运行期 `customSystemPromptAppend`，绝不串台。
   *
   * 隐私红线：错误响应只含结构化错误码与字节数，**绝不含任何提示词正文**。
   */
  handlePromptLayersChatOverride(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const store = this.promptLayersStore;
    if (!store) {
      this.writeJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_UNAVAILABLE',
        message: '提示词编排存储未启用。',
      });
      return;
    }
    const body = readBody(req);
    const chatKey = normalizeAcpChatKey(
      typeof body.chatKey === 'string' ? body.chatKey : this.readPromptLayersChatKey(req),
    );
    if (!chatKey) {
      this.writeJson(res, 400, {
        ok: false,
        error: 'INVALID_CHAT_KEY',
        message: '需要合法的 chatKey。',
      });
      return;
    }
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (action !== 'enable' && action !== 'reset') {
      this.writeJson(res, 400, {
        ok: false,
        error: 'INVALID_ACTION',
        message: 'action 只支持 enable / reset。',
      });
      return;
    }
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
    let previousEffectiveSystemPrompt = '';
    try {
      if (action === 'enable') {
        const copyFrom = body.copyFrom === 'empty' ? 'empty' : 'global';
        const saved = store.enableChatOverride(chatKey, {
          copyFrom,
          ...(label ? { label } : {}),
        });
        previousEffectiveSystemPrompt = saved.previousEffectiveSystemPrompt;
      } else {
        const reset = store.resetChatOverride(chatKey);
        previousEffectiveSystemPrompt = reset.previousEffectiveSystemPrompt;
      }
    } catch (error) {
      const described = describePromptLayersStoreError(error);
      if (described?.code === 'AGENTS_MD_TOO_LARGE') {
        this.writeJson(res, 400, {
          ok: false,
          error: 'AGENTS_MD_TOO_LARGE',
          message: described.message,
          agentsBytes: described.agentsBytes,
          maxBytes: described.maxBytes || AGENTS_MD_MAX_BYTES,
        });
        return;
      }
      if (described?.code === 'INVALID_CONFIG') {
        this.writeJson(res, 400, {
          ok: false,
          error: 'INVALID_CONFIG',
          message: described.message,
        });
        return;
      }
      this.log('warn', 'prompt layers chat override failed');
      this.writeJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_PERSIST_FAILED',
        message: '提示词编排配置写入失败。',
      });
      return;
    }

    // 运行期联动：只有目标对话就是当前活跃对话时才允许改动工作区文件
    // （大厅里没有任何会话需要刷新，下一轮发送前会按回合 chatKey 精准热切换）。
    const activeChatKey = normalizeAcpChatKey(this.getActiveChatKey());
    if (activeChatKey && chatKey === activeChatKey) {
      this.invalidateAgentsSyncCache();
      this.applyPromptLayersConfig({
        ...(previousEffectiveSystemPrompt
          ? { previousEffectiveSystemPrompt }
          : {}),
        ...(chatKey ? { chatKey } : {}),
      });
    }
    this.writeJson(res, 200, {
      ok: true,
      ...this.getPromptLayersPayload({ scope: 'chat', chatKey }),
    });
  }

  /**
   * `POST /ui/acp/prompt-layers/tool-prompts/sync`：前端临发包宏展开同步。
   *
   * 只原子更新已启用白名单条目的 `.md` 文件，绝不触碰 `AGENTS.md` 与持久化模板。
   */
  handleSyncToolPrompts(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const store = this.promptLayersStore;
    if (!store) {
      this.writeJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_UNAVAILABLE',
        message: '提示词编排存储未启用。',
      });
      return;
    }
    const body = readBody(req);
    const scope = body.scope === 'chat' ? 'chat' : 'global';
    const chatKey = normalizeAcpChatKey(
      typeof body.chatKey === 'string' ? body.chatKey : this.readPromptLayersChatKey(req),
    );
    const items = Array.isArray(body.items) ? body.items : null;
    if (!items) {
      this.writeJson(res, 400, {
        ok: false,
        error: 'INVALID_CONFIG',
        message: '缺少有效的 items 数组。',
      });
      return;
    }
    try {
      const result = store.syncToolPromptsExpanded({
        scope,
        ...(chatKey ? { chatKey } : {}),
        items: items as Array<{ id: string; content: string }>,
      });
      this.writeJson(res, 200, {
        ok: true,
        updatedCount: result.updatedCount,
      });
    } catch (error) {
      const described = describePromptLayersStoreError(error);
      if (described?.code === 'INVALID_CONFIG') {
        this.writeJson(res, 400, {
          ok: false,
          error: 'INVALID_CONFIG',
          message: described.message,
        });
        return;
      }
      this.log('warn', 'tool prompt sync failed code=' + describeControllerErrorCode(error));
      this.writeJson(res, 500, {
        ok: false,
        error: 'TOOL_PROMPT_SYNC_FAILED',
        message: '工具提示词同步失败。',
      });
    }
  }

  /**
   * `POST /ui/acp/prompt-layers/trigger-tail`：预约或取消「下一轮立刻投递尾部提醒」。
   *
   * 传 `{ cancel: true }` 或 `{ pending: false }` 时取消预约；否则登记一次性预约。
   * 传 `chatKey` 时按对话严格隔离；若当前尾部无任何可发内容且未开启完整预设重灌，
   * 直接返回 400 `tail_content_empty`，绝不挂起潜伏预约。
   */
  handleTriggerTail(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const store = this.promptLayersStore;
    if (!store) {
      this.writeJson(res, 409, {
        ok: false,
        error: 'acp_unavailable',
        message: '当前未启用提示词编排，暂不支持触发尾部提醒。',
      });
      return;
    }
    const body = readBody(req);
    const rawChatKey = typeof body.chatKey === 'string' ? body.chatKey.trim() : '';
    const chatKey = rawChatKey ? normalizeAcpChatKey(rawChatKey) : '';
    const shouldCancel = body.cancel === true || body.pending === false;
    if (shouldCancel) {
      store.setPendingManualTrigger(false, chatKey || undefined);
      try {
        this.engine.requestKeepAliveNow({
          ...(chatKey ? { chatKey } : {}),
          cancel: true,
        });
      } catch {
        // 引擎旧保活槽清理失败不阻塞取消预约。
      }
      this.writeJson(res, 200, {
        ok: true,
        pendingManualTrigger: false,
        ...(chatKey ? { chatKey } : {}),
      });
      return;
    }
    if (!this.promptLayersTailHasContent(chatKey || undefined)) {
      store.setPendingManualTrigger(false, chatKey || undefined);
      this.writeJson(res, 400, {
        ok: false,
        error: 'tail_content_empty',
        pendingManualTrigger: false,
        message: '当前尾部没有可发送的内容，请先添加条目、勾选引用或开启完整预设重灌后再预约。',
      });
      return;
    }
    store.setPendingManualTrigger(true, chatKey || undefined);
    this.writeJson(res, 200, {
      ok: true,
      pendingManualTrigger: true,
      ...(chatKey ? { chatKey } : {}),
    });
  }

  /**
   * 把旧 `acpKeepAlive` 的显式变更同步到三层尾部（老控制中心兼容）。
   *
   * 只更新 / 禁用迁移条目，绝不动用户新建的其它尾部条目；同步失败只记
   * 脱敏错误码，绝不影响旧偏好本身的保存回执。
   */
  private syncLegacyKeepAliveToPromptLayers(): void {
    const store = this.promptLayersStore;
    if (!store) return;
    try {
      const saved = store.syncLegacyKeepAlive(this.keepAlive);
      if (saved) {
        this.applyPromptLayersConfig({
          previousEffectiveSystemPrompt: saved.previousEffectiveSystemPrompt,
        });
      }
    } catch (error) {
      this.log(
        'warn',
        'legacy keepalive sync to prompt layers failed code=' +
          describeControllerErrorCode(error),
      );
    }
  }

  /** 让引擎的 `AGENTS.md` 同步指纹失效（外部改写配置后必须调用）。 */
  private invalidateAgentsSyncCache(): void {
    try {
      const engine = this.engine as AcpChatEngine & {
        invalidateAgentsSyncCache?: () => void;
      };
      if (typeof engine.invalidateAgentsSyncCache === 'function') {
        engine.invalidateAgentsSyncCache();
      }
    } catch {
      // 引擎不支持 / 抛错时静默降级：下一回合仍会按内容指纹核对。
    }
  }

  /** 会话已按最新配置重建：把基线对齐到当前生效值并清零刷新标记。 */
  private markPromptLayersSessionRefreshed(): void {
    const store = this.promptLayersStore;
    if (store) {
      try {
        const key = normalizeAcpChatKey(this.getActiveChatKey()) || undefined;
        this.promptLayersSessionBaseline = store.getEffectiveSections(key).systemPrompt;
        this.promptLayersGuardrailBaseline = this.safeEffectiveToolGuardrailMode(key);
      } catch {
        // 读取失败时保留旧基线：宁可多提示刷新，绝不误报已生效。
      }
    }
    this.systemPromptNeedsSessionRefresh = false;
    this.promptLayersInitialized = true;
  }

  /**
   * 启动 / 热切换时应用三层配置：先清理遗留过期 tail-dispatch，再全量联动。
   *
   * 绝不在启动路径抛出任何异常（工作区不可写只记脱敏错误码）。
   */
  private initializePromptLayers(): void {
    const store = this.promptLayersStore;
    if (!store) return;
    try {
      cleanupStaleTailDispatches(store.getWorkspaceDir());
    } catch {
      // 过期清理失败绝不影响启动。
    }
    this.applyPromptLayersConfig({ initial: true });
  }

  /** 当前「兼容末尾 assistant 预填」开关。 */
  getCompatAssistantPrefill(): boolean {
    try {
      if (typeof this.engine.getCompatAssistantPrefill === 'function') {
        this.compatPrefill = this.engine.getCompatAssistantPrefill() === true;
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return this.compatPrefill === true;
  }

  /**
   * 设置「兼容末尾 assistant 预填」开关（运行期内存态）。
   *
   * 只在本控制器的引擎上生效；持久化由 `persistAcpPreferences` 统一负责，
   * 由 `handleSetPreferences` 在写盘成功后调用本方法。
   *
   * @returns 规范化后的最终开关值。
   */
  setCompatAssistantPrefill(enabled: boolean): boolean {
    try {
      this.compatPrefill = this.engine.setCompatAssistantPrefill(enabled === true) === true;
    } catch {
      this.compatPrefill = enabled === true;
    }
    return this.compatPrefill;
  }

  /** 当前会话保鲜策略（缺省 `sticky`）。 */
  getSessionPolicy(): AcpSessionPolicy {
    try {
      const live = normalizeAcpSessionPolicy(this.engine.getSessionPolicy?.());
      if (live) this.sessionPolicy = live;
    } catch {
      // 读取失败保持上一次已知值。
    }
    return this.sessionPolicy;
  }

  /**
   * 设置会话保鲜策略（运行期内存态）。
   *
   * 只改内存并广播一次状态；持久化由 {@link persistAcpPreferences} 负责。
   */
  setSessionPolicy(policy: AcpSessionPolicy): AcpSessionPolicy {
    const next = normalizeAcpSessionPolicy(policy) || 'sticky';
    try {
      this.sessionPolicy = normalizeAcpSessionPolicy(this.engine.setSessionPolicy?.(next)) || next;
    } catch {
      this.sessionPolicy = next;
    }
    this.broadcastStatus(this.getActiveChatKey());
    return this.sessionPolicy;
  }

  /** 当前「大改自动洗白」独立开关（缺省 `false`）。 */
  getAutoCleanOnDirty(): boolean {
    try {
      if (typeof this.engine.getAutoCleanOnDirty === 'function') {
        this.autoCleanOnDirty = this.engine.getAutoCleanOnDirty() === true;
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return this.autoCleanOnDirty === true;
  }

  /** 设置「大改自动洗白」独立开关（运行期内存态）。 */
  setAutoCleanOnDirty(enabled: boolean): boolean {
    const next = enabled === true;
    try {
      if (typeof this.engine.setAutoCleanOnDirty === 'function') {
        this.autoCleanOnDirty = this.engine.setAutoCleanOnDirty(next) === true;
      } else {
        this.autoCleanOnDirty = next;
      }
    } catch {
      this.autoCleanOnDirty = next;
    }
    this.broadcastStatus(this.getActiveChatKey());
    return this.autoCleanOnDirty === true;
  }

  /** 当前定期自动换新配置（缺省双条件启用）。 */
  getAutoRefreshConfig(): AcpAutoRefreshConfig {
    try {
      if (typeof this.engine.getAutoRefreshConfig === 'function') {
        this.autoRefresh = normalizeAcpAutoRefreshConfig(this.engine.getAutoRefreshConfig());
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return { ...this.autoRefresh };
  }

  /** 设置定期自动换新配置（运行期内存态）。 */
  setAutoRefreshConfig(config: AcpAutoRefreshConfig): AcpAutoRefreshConfig {
    const next = normalizeAcpAutoRefreshConfig(config);
    try {
      this.autoRefresh = normalizeAcpAutoRefreshConfig(
        this.engine.setAutoRefreshConfig?.(next) ?? next,
      );
    } catch {
      this.autoRefresh = next;
    }
    this.broadcastStatus(this.getActiveChatKey());
    return { ...this.autoRefresh };
  }

  /** 当前会话在当前 ACP 会话内已完成的轮数（含划卡；未开始或刚换新为 `0`）。 */
  getSessionTurnCount(chatKey?: string): number {
    try {
      if (typeof this.engine.getSessionTurnCount === 'function') {
        return Math.max(0, Math.trunc(Number(this.engine.getSessionTurnCount(chatKey)) || 0));
      }
      return 0;
    } catch {
      return 0;
    }
  }

  /** 当前长对话预设保活配置（缺省关闭）。 */
  getKeepAliveConfig(): AcpKeepAliveConfig {
    try {
      if (typeof this.engine.getKeepAliveConfig === 'function') {
        this.keepAlive = normalizeAcpKeepAliveConfig(this.engine.getKeepAliveConfig());
      }
    } catch {
      // 读取失败保持上一次已知值。
    }
    return { ...this.keepAlive };
  }

  /**
   * 设置长对话预设保活配置（运行期内存态）。
   *
   * 只改内存并广播一次状态；持久化由 {@link persistAcpPreferences} 负责。
   */
  setKeepAliveConfig(config: AcpKeepAliveConfig, options: { skipLegacyKeepAliveSync?: boolean } = {}): AcpKeepAliveConfig {
    const next = normalizeAcpKeepAliveConfig(config);
    try {
      this.keepAlive = normalizeAcpKeepAliveConfig(
        this.engine.setKeepAliveConfig?.(next) ?? next,
      );
    } catch {
      this.keepAlive = next;
    }
    // 老控制中心仍可修改 `acpKeepAlive`：把显式变更同步进三层尾部，
    // 保证「融合既有长对话预设保活」在旧 UI 上也真实生效（绝不重复注入）。
    if (!options.skipLegacyKeepAliveSync) this.syncLegacyKeepAliveToPromptLayers();
    this.broadcastStatus(this.getActiveChatKey());
    return { ...this.keepAlive };
  }

  /* ---------------- 诊断日志（「Debug 详细诊断日志」开关） ---------------- */

  /**
   * 当前「Debug 详细诊断日志」开关状态（**默认恒为 `false`**）。
   *
   * 纯内存只读，绝不落盘、绝不触发任何子进程或定时任务。
   */
  getDebugLogEnabled(): boolean {
    try {
      return this.diagnosticLog.isDebugEnabled() === true;
    } catch {
      return false;
    }
  }

  /**
   * 切换「Debug 详细诊断日志」开关（`POST /ui/acp/logs/debug`）。
   *
   * 语义：
   * 1. 纯内存切换，**绝不落盘**：进程重启后必然回到关闭；
   * 2. 关闭时所有 `recordDebug` 立即 return，连工厂函数都不执行（真·零开销）；
   * 3. 切换本身由日志器记一条简洁 `info` 留痕，这里不再重复记录；
   * 4. 异常一律吞掉并返回切换前的状态，绝不让端点抛 500。
   *
   * @returns 切换**之后**的真实开关状态。
   */
  setDebugLogEnabled(enabled: boolean): boolean {
    try {
      return this.diagnosticLog.setDebugEnabled(enabled === true) === true;
    } catch {
      return this.getDebugLogEnabled();
    }
  }

  /** 当前待下发的会话保鲜提醒（无提醒时为 `null`）。 */
  getSessionRefreshHint(chatKey?: string): AcpSessionRefreshHint | null {
    try {
      return this.engine.getSessionRefreshHint?.(chatKey) ?? null;
    } catch {
      return null;
    }
  }

  /** 某个 `chatKey` 是否已预约「下一轮立刻保活」（纯内存一次性预约）。 */
  getKeepAlivePendingOnce(chatKey?: string): boolean {
    try {
      return this.engine.getKeepAlivePendingOnce?.(chatKey) === true;
    } catch {
      return false;
    }
  }

  /**
   * 方案 C 缓存保鲜估算（只读，零 IO）。
   *
   * 无账本 / 无数据时同样返回结构化结果（`ttlSource: 'unknown'`），绝不抛错。
   */
  getCacheFreshness(chatKey?: string): AcpCacheFreshnessInfo | null {
    try {
      if (typeof this.engine.getCacheFreshness === 'function') {
        return this.engine.getCacheFreshness(chatKey);
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * `POST /ui/acp/preferences`：更新 ACP 偏好（**Patch 语义**）。
   *
   * 语义（100% 向后兼容旧的「只传 compatAssistantPrefill」请求）：
   * 1. 接受 `compatAssistantPrefill?` / `acpSessionPolicy?` / `acpKeepAlive?`
   *    任意子集；三者全空或类型 / 白名单非法 → HTTP 400 `invalid_preference`；
   * 2. 先原子写盘（保留 `bridge-config.json` 其余全部字段），写盘成功才更新
   *    运行期引擎，保证「磁盘与内存永远一致」；
   * 3. 写盘失败 → HTTP 500 `preferences_persist_failed` 且**不**改运行时；
   * 4. 成功 → 200 回完整当前生效偏好，并广播一次状态。
   */
  handleSetPreferences(
    req: AcpModeRequestLike, res: AcpResponseLike, options: { skipLegacyKeepAliveSync?: boolean } = {},
  ): void {
    const validated = validateAcpPreferencesPatch(readBody(req));
    if (!validated.ok) {
      this.writeJson(res, 400, {
        ok: false,
        engineMode: 'acp',
        error: {
          message: validated.message,
          type: 'invalid_preference',
        },
      });
      return;
    }
    const patch = validated.patch;
    const persisted = persistAcpPreferences(
      String(this.pluginDataDir ?? '').trim(),
      patch,
    );
    if (!persisted) {
      this.writeJson(res, 500, {
        ok: false,
        engineMode: 'acp',
        error: {
          message: 'failed to persist preferences.',
          type: 'preferences_persist_failed',
        },
      });
      return;
    }
    if (typeof patch.compatAssistantPrefill === 'boolean') {
      this.setCompatAssistantPrefill(patch.compatAssistantPrefill);
    }
    if (patch.acpSessionPolicy) this.setSessionPolicy(patch.acpSessionPolicy);
    if (typeof patch.acpAutoCleanOnDirty === 'boolean') {
      this.setAutoCleanOnDirty(patch.acpAutoCleanOnDirty);
    }
    if (patch.acpAutoRefresh) this.setAutoRefreshConfig(patch.acpAutoRefresh);
    if (patch.acpKeepAlive) this.setKeepAliveConfig(patch.acpKeepAlive, options);
    // 逐字段 setter 已各广播一次；这里只回执完整当前生效偏好。
    this.writeJson(res, 200, {
      ok: true,
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      acpSessionPolicy: this.getSessionPolicy(),
      acpAutoCleanOnDirty: this.getAutoCleanOnDirty(),
      acpAutoRefresh: this.getAutoRefreshConfig(),
      acpKeepAlive: this.getKeepAliveConfig(),
      engineMode: 'acp',
    });
  }

  /**
   * `POST /ui/acp/keepalive-now`：预约 / 取消「⚡ 立刻保活」。
   *
   * 语义（与引擎 `requestKeepAliveNow` 完全一致，本方法只做 HTTP 映射）：
   * 1. 校验失败（`custom` 模式下 `customText` 为空）→ HTTP 400
   *    `{ ok: false, error: 'keepalive_custom_text_empty', message } `；
   * 2. 成功 → 立刻广播一次状态（`keepAlivePendingOnce` 随即下发），
   *    HTTP 200 回 `{ ok, pending, effectiveKind, chatKey, engineMode: 'acp' }`。
   *
   * 方案 1A：注入 `promptLayersStore` 后，`promptLayers.tail` 是尾部提醒与
   * 完整预设保活的唯一真相源。只要 tail 确有可投递内容（静态文本非空或
   * `includeFullPreset === true`），旧接口同样必须能预约下轮 —— 旧 `custom`
   * 空文本校验被桥接为一次性 `full_preset` 预约（引擎侧只登记预约态，真正
   * 的投递 / 重灌仍由 tail 状态机裁决）。
   *
   * 红线：预约是**纯内存**的一次性标记，绝不落盘、绝不后台静默发送任何消息。
   */
  handleKeepAliveNow(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const rawChatKey = typeof body.chatKey === 'string' ? body.chatKey.trim() : '';
    const explicitChatKey = rawChatKey ? normalizeAcpChatKey(rawChatKey) : '';
    const request = {
      ...(typeof body.chatKey === 'string' ? { chatKey: body.chatKey } : {}),
      ...(body.cancel === true ? { cancel: true } : {}),
      ...(body.modeOverride === 'full_preset' || body.modeOverride === 'configured'
        ? { modeOverride: body.modeOverride }
        : {}),
    };
    if (
      body.cancel !== true &&
      this.promptLayersStore &&
      body.modeOverride !== 'full_preset' &&
      this.keepAlive.mode !== 'custom' &&
      !this.promptLayersTailHasContent(explicitChatKey || undefined)
    ) {
      this.promptLayersStore.setPendingManualTrigger(
        false,
        explicitChatKey || undefined,
      );
      this.writeJson(res, 400, {
        ok: false,
        engineMode: 'acp',
        error: 'tail_content_empty',
        pending: false,
        message:
          '当前尾部没有可发送的内容，请先添加条目、勾选引用或开启完整预设重灌后再预约。',
      });
      return;
    }
    let result = this.engine.requestKeepAliveNow(request);
    if (result.ok !== true && this.promptLayersTailHasContent(explicitChatKey || undefined)) {
      const bridged = this.engine.requestKeepAliveNow({
        ...request,
        modeOverride: 'full_preset',
      });
      if (bridged.ok === true) result = bridged;
    }
    if (result.ok !== true) {
      this.writeJson(res, result.statusCode, {
        ok: false,
        engineMode: 'acp',
        error: result.error,
        message: result.message,
      });
      return;
    }
    // 预约状态必须立刻下发，前端按钮才有即时反馈（无需等下一轮生成）。
    this.broadcastStatus(result.chatKey);
    // 旧接口 100% 兼容（响应字段逐字不变），同时按对话维度同步三层尾部提醒预约态。
    if (this.promptLayersStore) {
      this.promptLayersStore.setPendingManualTrigger(
        result.pending === true,
        explicitChatKey || undefined,
      );
    }
    // 方案 1A：`effectiveKind` 以 tail 真相源为准 —— 只有 `includeFullPreset`
    // 才会在下一轮重灌完整静态预设，绝不向旧 UI 谎报。
    const effectiveKind =
      result.pending === true &&
      this.promptLayersFullPresetEnabled(explicitChatKey || undefined) === true
        ? ('full_preset' as const)
        : result.effectiveKind;
    this.writeJson(res, 200, {
      ok: true,
      pending: result.pending,
      effectiveKind,
      chatKey: result.chatKey,
      engineMode: 'acp',
    });
  }

  /**
   * 方案 1A：某作用域的 `promptLayers.tail` 是否确有可投递内容（静态文本 /
   * 完整预设）。
   *
   * 传入 `chatKey` 时按该对话的生效配置判定：**绝不允许**因为全局尾部为空
   * 就把「对话 A 明明有专属尾部」的预约请求误拦成 400。
   */
  private promptLayersTailHasContent(chatKey?: string): boolean {
    const store = this.promptLayersStore;
    if (!store) return false;
    try {
      const key = normalizeAcpChatKey(chatKey) || normalizeAcpChatKey(this.getActiveChatKey());
      const config = store.getConfig(key || undefined);
      const tailText = String(store.getEffectiveSections(key || undefined)?.tail ?? '');
      return config?.tail?.includeFullPreset === true || tailText.trim().length > 0;
    } catch {
      return false;
    }
  }

  /**
   * 方案 1A：某作用域的 `tail.includeFullPreset` 是否真的打开
   * （完整预设重灌的唯一真相源）。
   */
  private promptLayersFullPresetEnabled(chatKey?: string): boolean {
    const store = this.promptLayersStore;
    if (!store) return false;
    try {
      const key = normalizeAcpChatKey(chatKey) || normalizeAcpChatKey(this.getActiveChatKey());
      return store.getConfig(key || undefined)?.tail?.includeFullPreset === true;
    } catch {
      return false;
    }
  }

  /* ---------------- SSE 通道 ---------------- */

  /**
   * 挂载一个 ACP SSE 客户端：立即推送干净的 HELLO，随后按 25 秒心跳保活。
   *
   * HELLO 载荷严格只含 ACP 字段，绝不混入安全模式的
   * pausedByMismatch / leaderClientId / pendingBind 等状态机字段。
   */
  attachSseClient(req: AcpModeRequestLike, res: AcpSseResponseLike): void {
    if (this.disposed) return;
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
    } catch {
      return;
    }
    const nextId = this.clientSeq + 1;
    this.clientSeq = nextId;
    const client: AcpSseClient = {
      id: nextId,
      res,
      backpressure: 0,
      keepAlive: setInterval(() => {
        if (res.writableEnded === true || res.destroyed === true) {
          this.dropClient(client);
          return;
        }
        // keep-alive 本身也是「对端是否还在读」的探针：连续背压超限由
        // writeSse 内部统一清理，这里只需保证异常被兜住。
        try {
          this.writeSse(res, ': keep-alive\n\n', client);
        } catch {
          this.dropClient(client);
        }
      }, ACP_MODE_SSE_KEEPALIVE_MS),
    };
    client.keepAlive.unref?.();
    this.clients.add(client);

    // P1-9：客户端半开断连时，向 SSE 响应写帧会触发响应流自身的 'error' 事件；
    // 若无人监听，Node 会把它升级为进程级 uncaughtException 直接打挂宿主。
    // 监听必须**在写第一帧之前**挂好，否则 HELLO 阶段出错仍会漏网。
    // cleanup 本身幂等（dropClient 内部先 delete 再收尾），重复调用绝无副作用。
    const cleanup = (): void => this.dropClient(client);
    const bind = (target: unknown, event: string): void => {
      try {
        (target as { on?: (name: string, listener: () => void) => unknown })?.on?.(
          event,
          cleanup,
        );
      } catch {
        // 测试桩不接受监听时静默降级。
      }
    };
    bind(res, 'error');
    bind(res, 'close');
    bind(req, 'close');
    client.detach = () => {
      for (const [target, event] of [
        [res, 'error'],
        [res, 'close'],
        [req, 'close'],
      ] as const) {
        try {
          (
            target as { removeListener?: (name: string, listener: () => void) => unknown }
          )?.removeListener?.(event, cleanup);
        } catch {
          // 清理失败绝不影响收尾。
        }
      }
    };

    // HELLO 只发给当前客户端，且绝不写入任何安全模式字段。
    try {
      this.writeSse(client.res, this.formatEvent(this.allocateEvent('HELLO', this.buildHelloPayload())), client);
    } catch {
      this.dropClient(client);
      return;
    }
  }

  /** 向 ACP SSE 池广播 STATUS_UPDATE（chatKey 缺省为当前活跃键）。 */
  broadcastStatus(chatKey?: string): void {
    if (this.disposed) return;
    const key = normalizeAcpChatKey(chatKey) || this.getActiveChatKey();
    this.broadcast('STATUS_UPDATE', this.buildStatusPayload(key));
  }

  /** 向 ACP SSE 池广播 BACKGROUND_LLM_REJECTED（复用弹窗协议）。 */
  broadcastBackgroundRejected(payload: AcpBackgroundRejectPayload): void {
    if (this.disposed) return;
    this.broadcast('BACKGROUND_LLM_REJECTED', {
      reason: String(payload?.reason ?? 'background_extension_blocked'),
      statusCode: Number.isFinite(Number(payload?.statusCode))
        ? Math.trunc(Number(payload.statusCode))
        : 403,
      path: String(payload?.path ?? '/v1/chat/completions'),
      cooldownMs: Number.isFinite(Number(payload?.cooldownMs))
        ? Math.trunc(Number(payload.cooldownMs))
        : 60_000,
      rejectedCount: Number.isFinite(Number(payload?.rejectedCount))
        ? Math.trunc(Number(payload.rejectedCount))
        : 0,
      message: String(payload?.message ?? ''),
    });
  }

  /** 读取当前控制器最近一次脱敏回合错误（仅内存副本，绝不落盘）。 */
  getLastTurnError(): (AcpTurnErrorPayload & { seq: number }) | null {
    return this.lastTurnError ? { ...this.lastTurnError } : null;
  }

  /** 读取当前控制器的单调递增回合错误序号（未出错时为 0；切号不归零）。 */
  getLastTurnErrorSeq(): number {
    return this.turnErrorSeq;
  }

  /** 向 ACP SSE 池广播 ACP_TURN_ERROR（含具体脱敏错误码与解释，供前端及时提示）。 */
  broadcastTurnError(payload: AcpTurnErrorPayload): void {
    if (this.disposed) return;
    const normalized: AcpTurnErrorPayload = {
      ts: Number.isFinite(Number(payload?.ts)) ? Math.trunc(Number(payload.ts)) : Date.now(),
      errorCode: String(payload?.errorCode ?? 'UNKNOWN').slice(0, 80),
      message: String(payload?.message ?? '').slice(0, 240),
      explanation: String(payload?.explanation ?? '').slice(0, 400),
      httpStatus: Number.isFinite(Number(payload?.httpStatus))
        ? Math.trunc(Number(payload.httpStatus))
        : 502,
      ...(payload?.modelId ? { modelId: String(payload.modelId).slice(0, 128) } : {}),
    };
    this.turnErrorSeq += 1;
    this.lastTurnError = { ...normalized, seq: this.turnErrorSeq };
    this.broadcast('ACP_TURN_ERROR', normalized);
  }

  /**
   * 向 ACP SSE 池广播 `ACP_PROMPT_CHUNKED`（本轮输入已被语义分片）。
   *
   * 载荷只含字节数 / 片数 / 模式与中性中文提示，**绝不含任何提示词正文**；
   * 前端据此弹一次明确 Toast，避免用户以为插件把长输入悄悄丢了。
   */
  broadcastPromptChunked(notice: AcpPromptChunkedNotice): void {
    if (this.disposed) return;
    this.broadcast('ACP_PROMPT_CHUNKED', {
      totalBytes: Number.isFinite(Number(notice?.totalBytes))
        ? Math.max(0, Math.trunc(Number(notice.totalBytes)))
        : 0,
      totalKb: Number.isFinite(Number(notice?.totalKb))
        ? Math.max(0, Math.trunc(Number(notice.totalKb)))
        : 0,
      chunkCount: Number.isFinite(Number(notice?.chunkCount))
        ? Math.max(0, Math.trunc(Number(notice.chunkCount)))
        : 0,
      mode: String(notice?.mode ?? 'unknown').slice(0, 32),
      message: String(notice?.message ?? '').slice(0, 400),
      ts: Number.isFinite(Number(notice?.ts)) ? Math.trunc(Number(notice.ts)) : Date.now(),
    });
  }

  /** 广播 `MODELS_UPDATED`（仅在后台静默刷新发现模型列表真正变化时推送）。 */
  broadcastModelsUpdated(
    models: ReadonlyArray<{ id: string; label: string }>,
    fetchedAt: number = Date.now(),
  ): void {
    if (!Array.isArray(models) || models.length === 0) return;
    const selectedModel = String(this.engine.buildStatusFields(undefined, false).selectedModel ?? '').trim();
    const staleSelectedModel =
      selectedModel.length > 0 && !models.some((item) => item.id === selectedModel);
    this.broadcast('MODELS_UPDATED', {
      models: models.map((item) => ({ id: item.id, label: item.label })),
      selectedModel,
      staleSelectedModel,
      fetchedAt: Number.isFinite(fetchedAt) && fetchedAt > 0 ? Math.trunc(fetchedAt) : Date.now(),
    });
  }

  /**
   * 向 ACP SSE 池广播 ENGINE_MODE_CHANGED。
   *
   * 载荷与安全模式侧逐字一致：{ engineMode, previousMode }。
   */
  broadcastEngineModeChanged(
    nextMode: BridgeEngineMode,
    previousMode: BridgeEngineMode,
  ): void {
    this.broadcast(ENGINE_MODE_CHANGED_EVENT, {
      engineMode: nextMode,
      previousMode,
    });
  }

  /* ---------------- HTTP 处理 ---------------- */

  /** GET /ui/config：干净的 ACP 配置（零安全模式字段）。 */
  handleUiConfig(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
    localPort?: number,
  ): void {
    void req;
    const snapshot = this.safeSnapshot(this.getActiveChatKey());
    const stPort =
      Number.isInteger(localPort) && Number(localPort) > 0 ? Number(localPort) : 0;
    // #10：环回 `/v1` 监听器就绪时必须指向它（ST 自身路由会被 ST 的 CSRF 拦截）。
    const resolvedV1Port = this.resolveV1Port(stPort);
    const port = resolvedV1Port > 0 ? resolvedV1Port : stPort;
    let bridgeSecretId = '';
    try {
      bridgeSecretId = String(this.resolveBridgeSecretId() ?? '').trim();
    } catch {
      bridgeSecretId = '';
    }
    this.writeJson(res, 200, {
      ok: true,
      engineMode: 'acp',
      enabled: true,
      conversationEnabled: true,
      bridgeV1Url: 'http://127.0.0.1:' + String(port) + BRIDGE_V1_PATH,
      bridgeModel: ACP_BRIDGE_MODEL,
      bridgeSecretId,
      sseUrl: '/api/plugins/' + PLUGIN_ID + '/events',
      acpConnected: snapshot.acpConnected,
      acpSessionId: snapshot.acpSessionId,
      // 与 acpSessionId 严格同源：无会话时同为 null，绝不下发空串。
      activeConversationId: snapshot.acpSessionId,
      selectedModel: snapshot.selectedModel,
      lastUsage: snapshot.lastUsage,
      // 与 /ui/status 同源：无数据时为 null，前端不显示百分比胶囊。
      contextUsage: snapshot.contextUsage,
      contextBreakdown: this.getContextBreakdown(),
      usageOverview: this.getUsageOverview(this.getActiveChatKey(), snapshot.acpSessionId),
      officialQuota: this.getActiveOfficialQuotaSnapshot(),
      busy: snapshot.busy,
      activeChatKey: this.getActiveChatKey(),
      // 兼容预填总开关：前端据此回显设置项，无需额外请求。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      ...this.buildBatch2Fields(this.getActiveChatKey()),
      ...this.buildNodeStatusFields(),
      ...this.getAccountSnapshot?.(),
    });
  }

  /** GET /ui/status + GET /status：ACP 状态载荷（与 STATUS_UPDATE 同一构造器）。 */
  handleStatus(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const chatKey =
      readQueryValue(req, 'chatKey') ||
      readQueryValue(req, 'conversationId') ||
      '';
    this.writeJson(res, 200, this.buildStatusPayload(chatKey));
  }

  /** GET /ui/models：优先 ACP 真实列表，为空时如实不可用（绝不触达安全模式）。 */
  async handleListModels(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
    fallback?: () => Promise<AcpFallbackModels | null>,
  ): Promise<AcpModelsPayload> {
    const refresh = readQueryValue(req, 'refresh');
    const isRemote = this.nodeRouter?.isActiveRemote() === true;
    const sequence = this.modelSwitchSequence;
    const targetId = this.nodeRouter?.getActiveNodeId() ?? '';
    const payload = await this.engine.listModels({
      refresh: refresh === '1' || refresh === 'true',
      allowLazyProbe: isRemote,
      onLateModelsResolved: isRemote ? (models, fetchedAt) => {
        if (!this.disposed && sequence === this.modelSwitchSequence &&
            this.nodeRouter?.getActiveNodeId() === targetId && models.length > 0) {
          this.broadcastModelsUpdated(models, fetchedAt);
        }
      } : undefined,
      ...(typeof fallback === 'function' ? { fallback } : {}),
    });
    this.writeJson(res, 200, {
      ok: payload.ok,
      available: payload.available,
      models: payload.models,
      selectedModel: payload.selectedModel,
      staleSelectedModel: payload.staleSelectedModel,
      fetchedAt: payload.fetchedAt,
      ...(payload.error ? { error: payload.error } : {}),
      engineMode: 'acp',
    });
    return payload;
  }

  /** POST /ui/model：写入 ACP 全局模型并广播状态。 */
  handleSetModel(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const result = this.engine.handleSetModel(readBody(req));
    this.broadcastStatus(this.getActiveChatKey());
    this.writeJson(res, 200, result);
  }

  /** POST /ui/fresh-session 与 POST /fresh-session：换新档（resetSession）。 */
  async handleFreshSession(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
  ): Promise<void> {
    const result = await this.engine.handleFreshSession(readBody(req));
    // 会话已重建：新会话必然携带最新 systemPrompt，刷新提示立即清零。
    if (result.ok === true) this.markPromptLayersSessionRefreshed();
    this.writeJson(res, result.ok ? 200 : 400, result);
  }

  /**
   * POST /ui/active-chat：同步当前活跃酒馆聊天键。
   *
   * 切换对话 = `AGENTS.md` 需要按新对话重切：
   * 1. 立刻作废引擎的内容同步指纹；
   * 2. 当前无在途生成时按新对话同步一次 `AGENTS.md`（有在途请求时交给下一轮
   *    的发送前热切换，绝不与正在发送的回合抢同一份文件）。
   */
  handleActiveChat(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const chatKey = normalizeAcpChatKey(
      body.chatKey ?? buildChatKeySafe(body.characterName, body.chatId),
    );
    const active = this.engine.setActiveChatKey(chatKey, ledgerIdentity(body));
    const store = this.promptLayersStore;
    if (store && active) {
      this.invalidateAgentsSyncCache();
      let busy = false;
      try {
        busy = this.engine.isBusy(active) === true;
      } catch {
        busy = false;
      }
      if (!busy) {
        try {
          syncWorkspaceAgentsMd(
            store.getWorkspaceDir(),
            store.getEffectiveSections(active).agents,
          );
        } catch (error) {
          // 只记脱敏错误码，绝不回显任何提示词正文。
          this.log('warn', 'AGENTS.md 切换同步失败 code=' + describeControllerErrorCode(error));
        }
      }
    }
    this.broadcastStatus(active);
    this.writeJson(res, 200, { ok: true, engineMode: 'acp', chatKey: active });
  }

  /**
   * POST /ui/sync：强制下一轮全量重同步（ACP 侧只同步活跃聊天键并广播状态）。
   *
   * ACP 模式不维护安全模式的层栈锚点，因此只做「活跃键跟随」这一必要动作。
   */
  handleUiSync(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const body = readBody(req);
    const nextKey = normalizeAcpChatKey(
      body.chatKey ?? body.chatId ?? body.characterName,
    );
    const active = nextKey ? this.engine.setActiveChatKey(nextKey) : this.getActiveChatKey();
    this.broadcastStatus(active);
    this.writeJson(res, 200, { ok: true, engineMode: 'acp', chatKey: active });
  }

  /** POST /ui/human-intent：签发人类意图票据（ACP 唯一放行凭证）。 */
  handleHumanIntent(req: AcpModeRequestLike, res: AcpResponseLike): void {
    const result: HumanIntentIssueResult = this.engine.handleHumanIntent(
      readBody(req) as HumanIntentPayload,
    );
    this.writeJson(res, 200, result);
  }

  /**
   * POST /v1/chat/completions：完整正向真流式。
   *
   * 引擎内部完成「人类意图门禁 → Diff 装配 → ACP 真流式 → 基线提交」全流程，
   * 并自行写出 HTTP 403 / SSE / JSON 响应；本方法只做转发并吞掉一切异常。
   */
  async handleChatCompletions(
    req: AcpModeRequestLike,
    res: AcpResponseLike,
  ): Promise<void> {
    try {
      await this.engine.handleChatCompletions(readBody(req), res, req);
    } catch {
      try {
        if (res.writableEnded !== true && res.destroyed !== true) {
          this.writeJson(res, 502, {
            error: { message: 'acp_prompt_failed', type: 'acp_prompt_failed' },
          });
        }
      } catch {
        // 连接已断开：静默收口。
      }
    }
  }

  /* ---------------- 载荷构造 ---------------- */

  /** 干净的 ACP HELLO 载荷（绝不含任何安全模式字段）。 */
  buildHelloPayload(): Record<string, unknown> {
    const snapshot = this.safeSnapshot('');
    return {
      canRestartService: this.canRestartService(),
      engineMode: 'acp',
      enabled: true,
      acpConnected: snapshot.acpConnected,
      acpSessionId: snapshot.acpSessionId,
      activeConversationId: snapshot.acpSessionId,
      selectedModel: snapshot.selectedModel,
      lastUsage: snapshot.lastUsage,
      // HELLO 必须首屏就带上上下文占用、账本总览与缓存额度，刷新页面立刻可见。
      contextUsage: snapshot.contextUsage,
      contextBreakdown: this.getContextBreakdown(),
      usageOverview: this.getUsageOverview(this.getActiveChatKey(), snapshot.acpSessionId),
      officialQuota: this.getActiveOfficialQuotaSnapshot(),
      busy: snapshot.busy,
      activeChatKey: this.getActiveChatKey(),
      // 兼容预填总开关：HELLO 首屏即可回显设置项。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      ...this.buildBatch2Fields(this.getActiveChatKey()),
      ...this.buildNodeStatusFields(),
      ...this.getAccountSnapshot?.(),
    };
  }

  /** 干净的 ACP 状态载荷（/ui/status 与 STATUS_UPDATE 共用）。 */
  buildStatusPayload(chatKeyHint?: string): AcpStatusPayload & Record<string, unknown> {
    let capability = false;
    try {
      capability = this.canCreateConversation() === true;
    } catch {
      capability = false;
    }
    const fields = this.engine.buildStatusFields(chatKeyHint, capability);
    return {
      ok: true,
      ...fields,
      officialQuota: this.getActiveOfficialQuotaSnapshot(),
      // 兼容预填总开关（与 /ui/config 同一真相源）。
      compatAssistantPrefill: this.getCompatAssistantPrefill(),
      // 上下文窗口占用：无数据时恒为 null（前端据此隐藏百分比胶囊）。
      contextUsage: this.getContextUsage(),
      // 与 acpSessionId 严格同源：无会话时同为 null，绝不自相矛盾。
      activeConversationId:
        (fields.acpSessionId as string | null | undefined) ?? null,
      engineMode: 'acp',
      enabled: true,
      conversationEnabled: true,
      ...this.buildBatch2Fields(chatKeyHint),
      ...this.buildNodeStatusFields(),
      ...this.getAccountSnapshot?.(),
    } as AcpStatusPayload & Record<string, unknown>;
  }

  /**
   * Batch 2 统一状态字段（HELLO / STATUS_UPDATE / /ui/config / /ui/status 共用）。
   *
   * 全部为只读透传，绝不触发任何 IO、子进程或定时器。
   */
  private buildBatch2Fields(chatKey?: string): {
    acpSessionPolicy: AcpSessionPolicy;
    acpAutoCleanOnDirty: boolean;
    acpAutoRefresh: AcpAutoRefreshConfig;
    sessionTurnCount: number;
    sessionRefreshHint: AcpSessionRefreshHint | null;
    acpKeepAlive: AcpKeepAliveConfig;
    cacheFreshness: AcpCacheFreshnessInfo | null;
    keepAlivePendingOnce: boolean;
  } {
    return {
      acpSessionPolicy: this.getSessionPolicy(),
      acpAutoCleanOnDirty: this.getAutoCleanOnDirty(),
      acpAutoRefresh: this.getAutoRefreshConfig(),
      sessionTurnCount: this.getSessionTurnCount(chatKey),
      sessionRefreshHint: this.getSessionRefreshHint(chatKey),
      acpKeepAlive: this.getKeepAliveConfig(),
      cacheFreshness: this.getCacheFreshness(chatKey),
      keepAlivePendingOnce: this.getKeepAlivePendingOnce(chatKey),
    };
  }

  /* ---------------- 生命周期 ---------------- */

  /**
   * 销毁控制器：先清理全部 SSE 心跳定时器，再关闭 AcpSessionManager
   * （'agy acp' 子进程与 ACP SSE 连接随之终止）。
   *
   * 幂等：重复调用绝不做第二次清理；清理异常一律吞掉。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const client of [...this.clients]) {
      try {
        clearInterval(client.keepAlive);
      } catch {
        // 忽略。
      }
      try {
        if (client.res.writableEnded !== true) client.res.end();
      } catch {
        // 忽略。
      }
      this.clients.delete(client);
    }
    const manager = this.manager as unknown as
      | { dispose?: () => Promise<void> | void }
      | null;
    if (manager && typeof manager.dispose === 'function') {
      try {
        await manager.dispose();
      } catch {
        this.log('warn', 'acp manager dispose failed');
      }
    }
    this.log('info', 'acp mode controller disposed');
  }

  /* ---------------- 内部实现 ---------------- */

  private safeSnapshot(chatKey: string): {
    acpConnected: boolean;
    acpSessionId: string | null;
    selectedModel: string;
    lastUsage: AcpStatusPayload['lastUsage'];
    contextUsage: AcpContextUsage | null;
    busy: boolean;
  } {
    try {
      const raw = this.engine.getStatusSnapshot(chatKey);
      return {
        acpConnected: raw.acpConnected === true,
        acpSessionId: raw.acpSessionId ?? null,
        selectedModel: String(raw.selectedModel ?? ''),
        lastUsage: raw.lastUsage ?? null,
        contextUsage: this.getContextUsage(),
        busy: raw.busy === true,
      };
    } catch {
      return {
        acpConnected: false,
        acpSessionId: null,
        selectedModel: '',
        lastUsage: null,
        contextUsage: null,
        busy: false,
      };
    }
  }

  private allocateEvent(type: string, payload: unknown): AcpSseEvent {
    this.eventSeq += 1;
    return { eventId: this.eventSeq, type, ts: new Date().toISOString(), payload };
  }

  private formatEvent(event: AcpSseEvent): string {
    return (
      'id: ' +
      String(event.eventId) +
      '\nevent: ' +
      event.type +
      '\ndata: ' +
      JSON.stringify(event) +
      '\n\n'
    );
  }

  private broadcast(type: string, payload: unknown): void {
    if (this.disposed || this.clients.size === 0) return;
    const frame = this.formatEvent(this.allocateEvent(type, payload));
    for (const client of [...this.clients]) {
      try {
        this.writeSse(client.res, frame, client);
      } catch {
        this.dropClient(client);
      }
    }
  }

  /**
   * 写一帧 SSE，并做**背压保护**（P2-13）。
   *
   * 语义：
   * 1. 响应已结束 / 已销毁 → 立即返回，绝不向死连接写帧；
   * 2. 'res.write()' 返回 'false' 表示内核发送缓冲已满（客户端读得很慢或
   *    半开断连）：累加背压计数，连续超过 'ACP_SSE_MAX_BACKPRESSURE' 次即
   *    主动清理该客户端，绝不把事件堆在内存里无限膨胀；
   * 3. 'drain' 事件到来即归零，正常慢客户端绝不被误杀。
   */
  private writeSse(res: AcpSseResponseLike, chunk: string, client?: AcpSseClient): void {
    if (res.writableEnded === true || res.destroyed === true) {
      if (client) this.dropClient(client);
      return;
    }
    const accepted = res.write(chunk);
    try {
      res.flush?.();
    } catch {
      // 连接已结束：忽略。
    }
    if (!client) return;
    if (accepted === false) {
      client.backpressure += 1;
      if (client.backpressure >= ACP_SSE_MAX_BACKPRESSURE) {
        this.dropClient(client);
        return;
      }
      try {
        (
          res as { once?: (event: string, listener: () => void) => unknown }
        )?.once?.('drain', () => {
          client.backpressure = 0;
        });
      } catch {
        // 测试桩不支持 once 时忽略：背压计数会在 keepAlive 恢复后自然归零。
      }
      return;
    }
    client.backpressure = 0;
  }

  private dropClient(client: AcpSseClient): void {
    if (!this.clients.delete(client)) return;
    try {
      clearInterval(client.keepAlive);
    } catch {
      // 忽略。
    }
    try {
      client.detach?.();
    } catch {
      // 解绑失败绝不影响收尾。
    }
    client.backpressure = 0;
  }

  private writeJson(res: AcpResponseLike, statusCode: number, payload: unknown): void {
    try {
      if (res.writableEnded === true || res.destroyed === true) return;
      const statusFn = res.status;
      const jsonFn = res.json;
      if (typeof statusFn === 'function' && typeof jsonFn === 'function') {
        const withStatus = statusFn.call(res, statusCode) ?? res;
        jsonFn.call(withStatus, payload);
        return;
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      res.write(JSON.stringify(payload));
      res.end();
    } catch {
      // 连接已断开：静默跳过。
    }
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // 日志出口异常绝不影响协议流程。
    }
  }
}

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

/** 只提取结构化存储错误码 / 字节数，绝不回显任何提示词正文。 */
function describePromptLayersStoreError(error: unknown): {
  code: AcpPromptLayersStoreError['code'];
  message: string;
  agentsBytes: number;
  maxBytes: number;
} | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  const code = record.code;
  if (
    code !== 'AGENTS_MD_TOO_LARGE' &&
    code !== 'INVALID_CONFIG' &&
    code !== 'PROMPT_LAYERS_PERSIST_FAILED'
  ) {
    return null;
  }
  const agentsBytes = Number(record.agentsBytes);
  const maxBytes = Number(record.maxBytes);
  return {
    code,
    message:
      typeof record.message === 'string' && record.message.length > 0
        ? record.message.slice(0, 240)
        : '提示词配置校验失败。',
    agentsBytes:
      Number.isFinite(agentsBytes) && agentsBytes > 0 ? Math.trunc(agentsBytes) : 0,
    maxBytes:
      Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : AGENTS_MD_MAX_BYTES,
  };
}

/** 仅保留可脱敏的错误码 / 名称，绝不回显错误正文（控制器内部日志专用）。 */
function describeControllerErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'UNKNOWN';
}

/** 读取请求体（非对象一律返回空对象，绝不抛错）。 */
function readBody(req: AcpModeRequestLike): Record<string, any> {
  const body = req?.body;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, any>)
    : {};
}

/** 读取可选 query 参数（URL 不可解析时返回空串）。 */
function readQueryValue(req: AcpRequestLike, name: string): string {
  try {
    const url = new URL(String(req.url ?? ''), 'http://127.0.0.1');
    return (url.searchParams.get(name) ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 明显的占位 / 无效聊天键（绝不作为候选项展示给用户）。
 *
 * 只做保守白名单式过滤：空串、`default`、`unknown` 以及只剩分隔符的脏键。
 */
function isPlaceholderChatKey(chatKey: unknown): boolean {
  const key = normalizeAcpChatKey(chatKey);
  if (!key) return true;
  const lowered = key.toLowerCase();
  if (lowered === 'default' || lowered === 'unknown' || lowered === 'null' || lowered === 'undefined') {
    return true;
  }
  return key.replace(/[:\s]/g, '').length === 0;
}

/** 由角色名 + 聊天 ID 构造酒馆聊天键（全空时返回空串）。 */
function buildChatKeySafe(characterName: unknown, chatId: unknown): string {
  const name = String(characterName ?? '').trim();
  const id = String(chatId ?? '').trim();
  if (name && id) return name + '::' + id;
  return name || id;
}

/* ------------------------------------------------------------------ *
 * 会话管理器装配（懒创建 ACP 控制器时使用）
 * ------------------------------------------------------------------ */

/** bridge-config.json 中的 ACP 子进程配置片段（全部字段可选）。 */
export interface AcpRuntimeConfig {
  acpAppDataDir?: string;
  acpCommand?: string;
  acpArgs?: string[];
}

/** 读取 bridge-config.json 的 ACP 片段（缺失一律返回空对象，绝不抛错）。 */
export function readAcpRuntimeConfig(pluginDataDir: string): AcpRuntimeConfig {
  const config = readJsonObject(
    path.join(String(pluginDataDir ?? '').trim(), BRIDGE_CONFIG_FILE_NAME),
  );
  if (!config) return {};
  const result: AcpRuntimeConfig = {};
  const appDataDir = String(config.acpAppDataDir ?? '').trim();
  if (appDataDir) result.acpAppDataDir = appDataDir;
  const command = String(config.acpCommand ?? '').trim();
  if (command) result.acpCommand = command;
  if (Array.isArray(config.acpArgs)) {
    const args = config.acpArgs
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length > 0);
    if (args.length > 0) result.acpArgs = args;
  }
  return result;
}

/**
 * 懒创建独立的 ACP 模式控制器（生产唯一入口）。
 *
 * 模型继承：
 * - <pluginDataDir>/acp-sessions.json 尚不存在时，自动从
 *   <pluginDataDir>/bridge-state.json 的 selectedModel 继承用户原有已选模型，
 *   让 safe → acp 切换后模型选择器绝不回弹；
 * - acp-sessions.json 已存在时一律以该文件为权威（绝不覆盖用户已有选择）。
 */
export function createAcpModeController(
  pluginDataDir: string,
  options: {
    logger?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
    manager?: AcpSessionManager | AcpManagerLike;
    engine?: AcpChatEngine;
    humanIntentGate?: HumanIntentGate;
    resolveBridgeSecretId?: () => string;
    /** 对外暴露的 `/v1` 端口提供者（生产注入 resolveEffectiveV1Port）。 */
    resolveV1Port?: (fallbackPort: number) => number;
    canCreateConversation?: () => boolean;
    canRestartService?: () => boolean;
    /** 复用外部持有的账本实例（生产由 index.ts 注入同一份）。 */
    usageLedger?: AcpUsageLedger;
    /** 复用外部持有的内存诊断日志实例（生产由 index.ts 注入同一份）。 */
    diagnosticLog?: AcpDiagnosticLog;
    /** 官方额度 CLI 执行器（仅单测注入）。 */
    execUsageCli?: AcpUsageLedgerOptions['execUsageCli'];
    /** 兼容末尾 assistant 预填（缺省从 bridge-config.json 读取）。 */
    compatAssistantPrefill?: boolean;
    /** 会话保鲜策略（缺省从 bridge-config.json 读取，再缺省 `sticky`）。 */
    acpSessionPolicy?: AcpSessionPolicy;
    /** 独立开关：大改自动洗白（缺省从 bridge-config.json 读取，再缺省 `false`）。 */
    acpAutoCleanOnDirty?: boolean;
    /** 定期自动换新配置（缺省从 bridge-config.json 读取，再缺省双条件启用）。 */
    acpAutoRefresh?: AcpAutoRefreshConfig;
    /** 长对话预设保活配置（缺省从 bridge-config.json 读取，再缺省关闭）。 */
    acpKeepAlive?: AcpKeepAliveConfig;
    /** 三层提示词编排存储（生产由 index.ts 注入同一实例）。 */
    promptLayersStore?: AcpPromptLayersStore | null;
    /** ACP 数据目录（仅只读解析 transcript，可选）。 */
    acpAppDataDir?: string;
    /** 上游对话链路明确命中登录失效（401 / -32000）时的联动回调（可选）。 */
    onAuthInvalidated?: () => void;
    /** 复用外部持有的运行节点注册表（生产由 index.ts 注入同一份）。 */
    nodeRegistry?: AcpNodeRegistry | null;
    getAccountSnapshot?: () => Record<string, unknown>;
    /** 复用外部持有的运行节点路由器（可选；缺省自动创建）。 */
    nodeRouter?: AcpNodeRouter | null;
    /** 本机 agy 可用性探测函数（单测可注入模拟无本机 agy 场景）。 */
    probeLocalAgy?: () => boolean;
  } = {},
): AcpModeController {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) throw new TypeError('createAcpModeController 需要合法的 pluginDataDir');
  const acpConfig = readAcpRuntimeConfig(dir);
  // `AcpSessionManager` 只读 `clientOptions.{appDataDir, geminiDir, command, args}`：
  // 绝不能把三项平铺在顶层（那样参数会被静默丢弃，子进程仍走默认命令）。
  const acpClientOptions: Record<string, unknown> = {};
  const cliDir = resolveAcpCliDirConfig({ appDataDir: acpConfig.acpAppDataDir });
  if (cliDir.appDataDir) acpClientOptions.appDataDir = cliDir.appDataDir;
  if (cliDir.geminiDir) acpClientOptions.geminiDir = cliDir.geminiDir;
  if (acpConfig.acpCommand) acpClientOptions.command = acpConfig.acpCommand;
  if (acpConfig.acpArgs) acpClientOptions.args = acpConfig.acpArgs;

  let nodeRegistry: AcpNodeRegistry | null = options.nodeRegistry ?? null;
  let nodeRouter: AcpNodeRouter | null = options.nodeRouter ?? null;
  let manager: AcpSessionManager | AcpManagerLike;

  if (options.manager) {
    manager = options.manager;
    if (!nodeRouter && manager instanceof AcpNodeRouter) {
      nodeRouter = manager;
    }
    if (!nodeRegistry && nodeRouter) {
      nodeRegistry = nodeRouter.registry;
    }
  } else if (nodeRouter) {
    manager = nodeRouter;
    if (!nodeRegistry) {
      nodeRegistry = nodeRouter.registry;
    }
  } else {
    if (!nodeRegistry) {
      nodeRegistry = new AcpNodeRegistry({
        dataDir: dir,
        acpCommand: acpConfig.acpCommand,
        ...(typeof options.probeLocalAgy === 'function'
          ? { probeLocalAgy: options.probeLocalAgy }
          : {}),
        ...(options.diagnosticLog
          ? {
              onSecretsChanged: (secrets) => {
                for (const s of secrets) {
                  options.diagnosticLog!.registerRedactedLiteral(s);
                }
              },
            }
          : {}),
      });
    }
    const createLocalManager = () => new AcpSessionManager({
      dataDir: dir,
      ...(Object.keys(acpClientOptions).length > 0 ? { clientOptions: acpClientOptions } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    let workspaceDir: string | undefined;
    try {
      workspaceDir =
        options.promptLayersStore?.getWorkspaceDir() || ensureAcpNarrativeWorkspace(dir);
    } catch {
      workspaceDir = undefined;
    }
    nodeRouter = new AcpNodeRouter({
      registry: nodeRegistry,
      createLocalManager,
      localManager: nodeRegistry.isLocalAgyAvailable() ? createLocalManager() : null,
      dataDir: dir,
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(options.promptLayersStore
        ? {
            resolvePromptLibraryScopes: (chatKey?: string) => {
              const scopeDir = options.promptLayersStore!.getToolPromptScopeDir(chatKey);
              const name = path.basename(scopeDir);
              return name ? [name] : [];
            },
          }
        : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    });
    manager = nodeRouter;
  }

  if (!options.engine && !fs.existsSync(path.join(dir, ACP_SESSIONS_FILE_NAME))) {
    // 仅当 ACP 侧从无持久化记录时才继承安全模式的已选模型。
    const prevState = readJsonObject(path.join(dir, BRIDGE_STATE_FILE_NAME));
    const inherited =
      typeof prevState?.selectedModel === 'string'
        ? String(prevState.selectedModel).trim()
        : '';
    const setter = (manager as unknown as { setGlobalModel?: (id: string) => string })
      .setGlobalModel;
    if (inherited && typeof setter === 'function') {
      try {
        setter.call(manager, inherited);
      } catch {
        // 模型非法 / 驱动拒绝：静默保持驱动默认值。
      }
    }
  }
  return new AcpModeController({
    pluginDataDir: dir,
    manager,
    ...(nodeRegistry ? { nodeRegistry } : {}),
    ...(options.getAccountSnapshot ? { getAccountSnapshot: options.getAccountSnapshot } : {}),
    ...(nodeRouter ? { nodeRouter } : {}),
    ...(options.engine ? { engine: options.engine } : {}),
    ...(options.humanIntentGate ? { humanIntentGate: options.humanIntentGate } : {}),
    ...(options.resolveBridgeSecretId
      ? { resolveBridgeSecretId: options.resolveBridgeSecretId }
      : {}),
    ...(options.resolveV1Port ? { resolveV1Port: options.resolveV1Port } : {}),
    ...(options.canRestartService ? { canRestartService: options.canRestartService } : {}),
    ...(options.canCreateConversation
      ? { canCreateConversation: options.canCreateConversation }
      : {}),
    ...(options.usageLedger ? { usageLedger: options.usageLedger } : {}),
    ...(options.diagnosticLog ? { diagnosticLog: options.diagnosticLog } : {}),
    ...(options.execUsageCli ? { execUsageCli: options.execUsageCli } : {}),
    ...(typeof options.compatAssistantPrefill === 'boolean'
      ? { compatAssistantPrefill: options.compatAssistantPrefill }
      : {}),
    ...(options.acpSessionPolicy ? { acpSessionPolicy: options.acpSessionPolicy } : {}),
    ...(typeof options.acpAutoCleanOnDirty === 'boolean'
      ? { acpAutoCleanOnDirty: options.acpAutoCleanOnDirty }
      : {}),
    ...(options.acpAutoRefresh ? { acpAutoRefresh: options.acpAutoRefresh } : {}),
    ...(options.acpKeepAlive ? { acpKeepAlive: options.acpKeepAlive } : {}),
    ...(options.promptLayersStore !== undefined
      ? { promptLayersStore: options.promptLayersStore }
      : {}),
    ...(options.acpAppDataDir ? { acpAppDataDir: options.acpAppDataDir } : {}),
    ...(typeof options.onAuthInvalidated === 'function'
      ? { onAuthInvalidated: options.onAuthInvalidated }
      : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
}

/** 未使用类型占位（保持类型导入与既有实现同构，避免悬空导出）。 */
export type AcpModeStatusPayload = StatusUpdatePayload & AcpStatusPayload;

/** 完整性核验与最近聊天列表分离。任何目录边界或元数据异常均禁止推断缺失。 */
export function checkLedgerChatExistence(
  ledger: AcpUsageLedger,
  refs: readonly string[],
  directories: unknown,
  protectedRefs: ReadonlySet<string> = new Set(),
  busy = false,
): Record<string, AcpChatExistence> {
  const live = new Set<string>();
  const result: Record<string, AcpChatExistence> = Object.create(null);
  let complete = false;
  try {
    const dirs = directories as Record<string, unknown>;
    const roots = new Set<string>();
    function root(name: string): string {
      const value = dirs[name];
      if (typeof value !== 'string' || !path.isAbsolute(value) ||
          value.split(/[/\\]/).includes('..')) throw new Error();
      const dir = path.resolve(value);
      if (dir === path.parse(dir).root || fs.lstatSync(dir).isSymbolicLink() ||
          path.relative(dir, fs.realpathSync(dir)) || roots.has(dir)) throw new Error();
      roots.add(dir);
      return dir;
    }
    function entries(dir: string) {
      return fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
        const file = path.join(dir, entry.name);
        if (!validIdentityPart(entry.name) || path.dirname(file) !== dir ||
            entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw new Error();
        return { name: entry.name, file, directory: entry.isDirectory() };
      });
    }
    function add(kind: 'character' | 'group', ownerId: string, chatId: string) {
      const ref = ledger.chatRefFor({ kind, ownerId, chatId });
      if (!ref) throw new Error();
      live.add(ref);
    }
    const chats = root('chats');
    const characters = root('characters');
    const groups = root('groups');
    const groupChats = root('groupChats');
    if (new Set([...roots].map(dir => path.dirname(dir))).size !== 1) throw new Error();
    if (!ledger.chatRefFor({ kind: 'character', ownerId: 'probe', chatId: 'probe' })) throw new Error();
    const avatars = new Map<string, string>();
    for (const entry of entries(characters)) {
      if (!entry.directory && /\.png$/i.test(entry.name)) {
        avatars.set(entry.name.slice(0, -4), entry.name);
      }
    }
    for (const folder of entries(chats)) {
      if (!folder.directory) {
        if (/\.jsonl$/i.test(folder.name)) throw new Error();
        continue;
      }
      for (const item of entries(folder.file)) {
        if (item.directory) throw new Error();
        if (!/\.jsonl$/i.test(item.name)) continue;
        add('character', avatars.get(folder.name) ?? folder.name, item.name);
      }
    }
    const files = new Set<string>();
    for (const item of entries(groupChats)) {
      if (item.directory) throw new Error();
      if (/\.jsonl$/i.test(item.name)) files.add(item.name.slice(0, -6).trim().normalize());
    }
    const assigned = new Set<string>();
    for (const item of entries(groups)) {
      if (item.directory) throw new Error();
      if (!/\.json$/i.test(item.name)) continue;
      const group = JSON.parse(fs.readFileSync(item.file, 'utf8'));
      if (typeof group?.id === 'number' && !Number.isSafeInteger(group.id)) throw new Error();
      const id = typeof group?.id === 'number' ? String(group.id) : group?.id;
      if (!validIdentityPart(id) || !Array.isArray(group.chats)) throw new Error();
      for (const raw of group.chats) {
        if (!validIdentityPart(raw)) throw new Error();
        const chat = raw.trim().normalize().replace(/\.jsonl$/i, '');
        if (!validIdentityPart(chat)) throw new Error();
        if (files.has(chat)) {
          add('group', id, raw);
          assigned.add(chat);
        }
      }
    }
    complete = files.size === assigned.size;
  } catch {
    // 不回传路径，也不使用不完整扫描作删除依据。
  }
  for (const ref of refs) {
    result[ref] = protectedRefs.has(ref) || (complete && live.has(ref)) ? 'exists'
      : complete && !busy ? 'missing' : 'unknown';
  }
  return result;
}
