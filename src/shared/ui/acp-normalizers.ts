import {
  isUpdateMode,
} from '../remote-node-protocol.js';
import type {
  AcpVersionStatus,
} from '../protocol.js';
import {
  getCompiledStats,
  normalizePromptLayersConfig,
} from '../prompt-layers.js';
import type {
  AcpPromptLayersApiPayload,
  AcpPromptLayersChatScopeOption,
} from '../prompt-layers.js';
import {
  type AgyModelOption,
  type AgyModelsResponse,
  type BridgeEngineMode,
  type AcpUsageStats,
  type AcpContextUsage,
  type AcpContextBreakdown,
  type AcpUsageOverview,
  type AcpUsagePeriod,
  type AcpUsageLedgerRecord,
  type AcpUsageTrendBucket,
  type AcpUsageRankItem,
  type AcpUsageSummary,
  type OfficialQuotaWindow,
  type OfficialQuotaPool,
  type OfficialQuotaSnapshot,
  type AcpUsageDashboardResponse,
  type AcpAuthFlowState,
  type AcpAuthStatusResponse,
  type AcpRemoteNodePublicItem,
  type AcpNodesStateResponse,
  type AcpNodeTestResponse,
  type AcpPromptSegmentRole,
  type AcpPromptSegment,
  type AcpPromptTurn,
  type AcpPromptsResponse,
  type AcpSessionPolicy,
  type AcpAutoRefreshConfig,
  type AcpSessionRefreshHint,
  type AcpKeepAliveMode,
  type AcpKeepAliveConfig,
  type AcpCacheTtlSource,
  type AcpCacheFreshnessInfo,
  type AcpPreferencesResponse,
  type AcpKeepAliveNowRequest,
  type AcpKeepAliveNowResponse,
  type AcpLogLevel,
  type AcpLogCategory,
  type AcpDiagnosticLogEntry,
  type AcpLogsResponse,
  type AcpLogsClearResponse,
  type AcpLogsDebugResponse,
  type AcpTurnErrorEvent,
  type AcpPromptChunkedEvent,
  type ModelsUpdatedEvent,
  type BridgeRuntimeEnv,
  type BridgeReadinessStatus,
  type BridgeReadiness,
  type BridgeHealthInfo,
  type BridgePauseResponse,
  type BridgePluginStatusResponse,
  type EngineModeInfo,
} from './acp-types.js';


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

/** 缺省定期自动换新配置（双条件默认启用：25 轮 / 350K Token）。 */
export function createDefaultAcpAutoRefreshConfig(): AcpAutoRefreshConfig {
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
  const defaults = createDefaultAcpAutoRefreshConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }
  const source = raw as Record<string, unknown>;
  let byTurns = typeof source.byTurns === 'boolean' ? source.byTurns : defaults.byTurns;
  const byContext = typeof source.byContext === 'boolean' ? source.byContext : defaults.byContext;
  if (!byTurns && !byContext) byTurns = true;
  return {
    byTurns,
    maxTurns: clampAcpAutoRefreshTurns(source.maxTurns),
    byContext,
    maxContextTokens: clampAcpAutoRefreshContextTokens(source.maxContextTokens),
  };
}

/** 长对话保活模式白名单（顺序即 UI 展示顺序）。 */
export const ACP_KEEP_ALIVE_MODES: readonly AcpKeepAliveMode[] = Object.freeze([
  'off',
  'custom',
  'full_preset',
]);

/** 保活刷新间隔的合法下限（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MIN = 1;
/** 保活刷新间隔的合法上限（轮）。 */
export const ACP_KEEP_ALIVE_INTERVAL_MAX = 50;
/** 保活自定义文本的最大字符数。 */
export const ACP_KEEP_ALIVE_TEXT_MAX_LENGTH = 12_000;
/** 缺省保活刷新间隔（轮）。 */
export const ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS = 5;

/** 缺省保活配置（关闭，0 字节，绝不预填任何规则）。 */
export function createDefaultAcpKeepAliveConfig(): AcpKeepAliveConfig {
  return {
    mode: 'off',
    intervalTurns: ACP_KEEP_ALIVE_DEFAULT_INTERVAL_TURNS,
    customText: '',
  };
}

/** 严格归一化会话保鲜策略（白名单外一律回落 `'sticky'`）。 */
export function normalizeAcpSessionPolicy(raw: unknown): AcpSessionPolicy {
  if (typeof raw !== 'string') return 'sticky';
  const value = raw.trim().toLowerCase();
  return (ACP_SESSION_POLICIES as readonly string[]).includes(value)
    ? (value as AcpSessionPolicy)
    : 'sticky';
}

/** 严格归一化保活模式（白名单外一律回落 `'off'`）。 */
export function normalizeAcpKeepAliveMode(raw: unknown): AcpKeepAliveMode {
  if (typeof raw !== 'string') return 'off';
  const value = raw.trim().toLowerCase();
  return (ACP_KEEP_ALIVE_MODES as readonly string[]).includes(value)
    ? (value as AcpKeepAliveMode)
    : 'off';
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
    return createDefaultAcpKeepAliveConfig();
  }
  const source = raw as Record<string, unknown>;
  return {
    mode: normalizeAcpKeepAliveMode(source.mode),
    intervalTurns: clampAcpKeepAliveIntervalTurns(source.intervalTurns),
    customText:
      typeof source.customText === 'string'
        ? source.customText.slice(0, ACP_KEEP_ALIVE_TEXT_MAX_LENGTH)
        : '',
  };
}

/** 归一化会话保鲜提醒（reason / message 任一非法即整体回落 `null`）。 */
export function normalizeAcpSessionRefreshHint(
  raw: unknown,
): AcpSessionRefreshHint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const reason = source.reason;
  if (
    reason !== 'deep_divergence' &&
    reason !== 'swipe_noise' &&
    reason !== 'preset_switch' &&
    reason !== 'context_high' &&
    reason !== 'auto_refresh_context_exceeded'
  ) {
    return null;
  }
  const message = typeof source.message === 'string' ? source.message.trim() : '';
  if (!message) return null;
  const triggeredAt = Number(source.triggeredAt);
  if (!Number.isFinite(triggeredAt) || triggeredAt <= 0) return null;
  const hint: AcpSessionRefreshHint = {
    reason,
    message: message.slice(0, 400),
    triggeredAt: Math.trunc(triggeredAt),
  };
  const metric = Number(source.metric);
  if (Number.isFinite(metric) && metric >= 0) hint.metric = Math.trunc(metric);
  return hint;
}

/** 归一化方案 C 缓存保鲜估算（`lastTurnAt` 非法即整体回落 `null`）。 */
export function normalizeAcpCacheFreshness(
  raw: unknown,
): AcpCacheFreshnessInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const rawLastTurnAt = Number(source.lastTurnAt);
  if (!Number.isFinite(rawLastTurnAt) || rawLastTurnAt <= 0) return null;
  const rawTtl = source.estimatedTtlSec;
  const ttl = rawTtl === null || rawTtl === undefined ? null : Number(rawTtl);
  const estimatedTtlSec =
    ttl === null || !Number.isFinite(ttl) || ttl <= 0 ? null : Math.trunc(ttl);
  const rawSource = source.ttlSource;
  const ttlSource: AcpCacheTtlSource =
    rawSource === 'measured' || rawSource === 'reference' || rawSource === 'unknown'
      ? rawSource
      : estimatedTtlSec === null
        ? 'unknown'
        : 'reference';
  const sampleCount = Number(source.sampleCount);
  return {
    lastTurnAt: Math.trunc(rawLastTurnAt),
    estimatedTtlSec,
    ttlSource,
    sampleCount:
      Number.isFinite(sampleCount) && sampleCount > 0 ? Math.trunc(sampleCount) : 0,
  };
}

/* ------------------------------------------------------------------ *
 * 官方额度查询的**账号资格类**错误码（W4 后端已落地的脱敏枚举码）
 *
 * 由共享归一化模块统一维护，
 * 避免两个上层模块互相 import 形成 ESM 循环依赖。
 * ------------------------------------------------------------------ */

/** 当前 Google 账号未通过 Antigravity 资格核验。 */
export const OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE = 'OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE';
/** 尚未登录 Antigravity 账号（或登录态已失效）。 */
export const OFFICIAL_QUOTA_NOT_SIGNED_IN = 'OFFICIAL_QUOTA_NOT_SIGNED_IN';
/** 资格核验失败的用户可执行文案（零方位词、零原生对话框）。 */
export const ACP_QUOTA_NOT_ELIGIBLE_TEXT =
  '当前 Google 账号未通过 Antigravity 资格核验，请在浏览器完成验证或切换可用账号';
/** 未登录的用户可执行文案（明确指回控制中心的「网页登录」）。 */
export const ACP_QUOTA_NOT_SIGNED_IN_TEXT =
  '当前尚未登录 Antigravity 账号，请先点击「网页登录」';

/**
 * 把官方额度 `quota.error` 错误码翻成人类可读中文（纯函数，便于单测直调）。
 *
 * 映射优先级与后端分类顺序保持一致；**未命中的既有错误码文案保持原样**，
 * 其余未知代码统一回落 `获取失败（原始代码）`，绝不吞掉排障线索。
 */
export function formatOfficialQuotaErrorText(code: unknown): string {
  const raw = typeof code === 'string' ? code.trim() : '';
  if (!raw) return '获取官方剩余额度失败，请稍后重试';
  if (raw === 'OFFICIAL_QUOTA_UNPARSEABLE') return '官方额度输出格式暂无法解析，请更新 agy CLI 后重试';
  if (raw === 'OFFICIAL_QUOTA_UNSUPPORTED_APP_DATA_DIR') return '当前 agy CLI 版本不支持自定义目录查询额度，请升级 agy CLI';
  if (raw === OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE) return ACP_QUOTA_NOT_ELIGIBLE_TEXT;
  if (raw === OFFICIAL_QUOTA_NOT_SIGNED_IN) return ACP_QUOTA_NOT_SIGNED_IN_TEXT;
  if (raw === 'OFFICIAL_QUOTA_TIMEOUT') return '获取超时，请稍后点击状态栏额度胶囊重试';
  if (raw === 'OFFICIAL_QUOTA_UNAVAILABLE' || raw === 'ENOENT') return '未找到 agy CLI';
  if (raw === 'REMOTE_NODE_UNREACHABLE') return '无法连接远端节点，请检查节点连接后重试';
  if (raw === 'REMOTE_NODE_TIMEOUT') return '远端节点响应超时，请稍后重试';
  if (raw === 'OFFICIAL_QUOTA_EXIT_1') return '官方额度查询失败，请检查 agy 登录状态后重试';
  if (raw === 'OFFICIAL_QUOTA_FAILED') return '官方额度查询失败，请稍后重试';
  if (raw === 'OFFICIAL_QUOTA_ABORTED') return '官方额度查询已中断，请重新获取';
  if (raw === 'EACCES') return '无权执行 agy CLI，请检查文件权限';
  if (raw === 'EPERM') return '系统拒绝执行 agy CLI，请检查执行权限';
  if (raw === 'ETIMEDOUT') return '官方额度查询超时，请稍后重试';
  if (raw === 'NO_ACTIVE_NODE') return '当前没有可用节点，请先选择运行节点';
  return '获取失败（' + raw + '）';
}

/** 归一化 `GET /health` 中的 `readiness`（旧服务端缺失时返回 `undefined`）。 */
export function normalizeBridgeReadiness(value: unknown): BridgeReadiness | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : '';
  const status: BridgeReadinessStatus =
    rawStatus === 'ready' || rawStatus === 'needs-node' || rawStatus === 'degraded'
      ? rawStatus
      : raw.requiresNodeSetup === true
        ? 'needs-node'
        : 'ready';
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(item))
    : [];
  return {
    storageWritable: raw.storageWritable !== false,
    secretReady: raw.secretReady !== false,
    secretPersisted: raw.secretPersisted !== false,
    stSecretsReady: raw.stSecretsReady !== false,
    v1Ready: raw.v1Ready !== false,
    registryReady: raw.registryReady !== false,
    acpReady: raw.acpReady !== false,
    ...(typeof raw.activeNodeAvailable === 'boolean' ? { activeNodeAvailable: raw.activeNodeAvailable } : {}),
    requiresNodeSetup: raw.requiresNodeSetup === true || status === 'needs-node',
    status,
    reasons,
  };
}

/**
 * `GET /ui/acp/status` 的前端归一化视图（#10）。
 *
 * `bridgeV1Url` 是当前真实生效的 Bridge `/v1` 地址（后端环回监听器就绪时
 * 指向它，否则回落到 ST 自身端口）；缺失 / 脏值一律空串，由调用方忽略。
 */
function normalizeVersionStatus(raw: Record<string, unknown>): AcpVersionStatus {
  const mode = raw.updateMode;
  return {
    ...(typeof raw.agyCliUpdateRequired === 'boolean' ? { agyCliUpdateRequired: raw.agyCliUpdateRequired } : {}),
    ...(typeof raw.agyOutdated === 'boolean' ? { agyOutdated: raw.agyOutdated } : {}),
    ...(typeof raw.agyVersion === 'string' ? { agyVersion: raw.agyVersion.trim() } : {}),
    ...(typeof raw.minRecommendedAgyVersion === 'string'
      ? { minRecommendedAgyVersion: raw.minRecommendedAgyVersion.trim() } : {}),
    ...(typeof raw.pluginCommit === 'string' ? { pluginCommit: raw.pluginCommit.trim() } : {}),
    ...(typeof raw.installedVersion === 'string' && raw.installedVersion.trim()
      ? { installedVersion: raw.installedVersion.trim() } : {}),
    ...(typeof raw.installedCommit === 'string' && raw.installedCommit.trim()
      ? { installedCommit: raw.installedCommit.trim() } : {}),
    ...(typeof raw.restartRequired === 'boolean' ? { restartRequired: raw.restartRequired } : {}),
    ...(isUpdateMode(mode) ? { updateMode: mode } : {}),
  };
}

/** 归一化 `GET /ui/acp/status`：脏值 / 非对象一律安全收口，绝不抛错。 */
export function normalizeBridgePluginStatus(value: unknown): BridgePluginStatusResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const bridgeV1Url = typeof raw.bridgeV1Url === 'string' ? raw.bridgeV1Url.trim() : '';
  const engineMode = typeof raw.engineMode === 'string' ? raw.engineMode.trim() : '';
  return {
    ok: raw.ok === true,
    ...normalizeVersionStatus(raw),
    ...(typeof raw.activeNodeId === 'string' && raw.activeNodeId.trim() ? { activeNodeId: raw.activeNodeId.trim() } : {}),
    pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '',
    runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv),
    paused: raw.paused === true,
    ...(typeof raw.acpAvailable === 'boolean' ? { acpAvailable: raw.acpAvailable } : {}),
    ...(typeof raw.acpConnected === 'boolean' ? { acpConnected: raw.acpConnected } : {}),
    ...(engineMode ? { engineMode } : {}),
    ...(bridgeV1Url ? { bridgeV1Url } : {}),
    ...(typeof raw.dockerRemoteOnly === 'boolean' ? { dockerRemoteOnly: raw.dockerRemoteOnly } : {}),
    ...(typeof raw.canRestartService === 'boolean' ? { canRestartService: raw.canRestartService } : {}),
  };
}

/** 运行环境白名单（脏值一律收口为 `unknown`）。 */
const BRIDGE_RUNTIME_ENVS: readonly BridgeRuntimeEnv[] = [
  'docker',
  'linux',
  'windows',
  'macos',
];

/** 归一化运行环境原始值：只认白名单小写值，其余一律 `unknown`。 */
export function normalizeBridgeRuntimeEnv(value: unknown): BridgeRuntimeEnv {
  const raw = String(value ?? '').trim().toLowerCase();
  return BRIDGE_RUNTIME_ENVS.includes(raw as BridgeRuntimeEnv)
    ? (raw as BridgeRuntimeEnv)
    : 'unknown';
}

/**
 * 归一化 `GET /health` 响应。
 *
 * 旧服务端只回 `{ ok }`、字段漂移、响应体不是对象等情况一律安全收口，
 * 绝不向上抛错，也绝不让 `undefined` 漏进 UI 文案。
 */
export function normalizeBridgeHealthInfo(value: unknown): BridgeHealthInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, pluginVersion: '', runtimeEnv: 'unknown', paused: false };
  }
  const raw = value as Record<string, unknown>;
  const pluginVersion =
    typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '';
  const mode = typeof raw.mode === 'string' ? raw.mode.trim() : '';
  const commit = raw.commit ?? raw.pluginCommit;
  const readiness = normalizeBridgeReadiness(raw.readiness);
  return {
    // 严格布尔：只有服务端**明确**下发 true 才算健康。
    ok: raw.ok === true,
    pluginVersion,
    ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
    ...(typeof raw.agyVersion === 'string' ? { agyVersion: raw.agyVersion } : {}),
    ...(typeof raw.agyOutdated === 'boolean' ? { agyOutdated: raw.agyOutdated } : {}),
    ...(typeof commit === 'string' ? { commit } : {}),
    runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv),
    paused: raw.paused === true,
    ...(mode ? { mode } : {}),
    ...(readiness ? { readiness } : {}),
  };
}

/**
 * 归一化暂停 / 开启响应。
 *
 * `fallbackPaused` 是调用方期望落地的暂停态：旧服务端可能只回 `{ ok: true }`，
 * 此时以本地期望值兜底，避免 UI 状态「点了没变化」。
 */
export function normalizeBridgePauseResponse(
  value: unknown,
  fallbackPaused: boolean,
): BridgePauseResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, paused: fallbackPaused };
  }
  const raw = value as Record<string, unknown>;
  const pluginVersion =
    typeof raw.pluginVersion === 'string' ? raw.pluginVersion.trim() : '';
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    // 失败时由调用方回滚 UI：这里只如实转述服务端语义。
    ok: raw.ok === true,
    paused: typeof raw.paused === 'boolean' ? raw.paused : fallbackPaused,
    ...(pluginVersion ? { pluginVersion } : {}),
    ...('runtimeEnv' in raw
      ? { runtimeEnv: normalizeBridgeRuntimeEnv(raw.runtimeEnv) }
      : {}),
    ...(error ? { error } : {}),
  };
}

/** 归一化上下文占用（脏值 / 非正 size 一律收口为 null）。 */
export function normalizeAcpContextUsage(value: unknown): AcpContextUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const used = Number(raw.used);
  const size = Number(raw.size);
  if (!Number.isFinite(used) || !Number.isFinite(size)) return null;
  if (size <= 0) return null;
  return { used: Math.max(0, Math.trunc(used)), size: Math.trunc(size) };
}

/**
 * 归一化引擎模式原始值：只认 `'acp'`，其余（含缺失 / 大写 / 脏值）一律 `safe`。
 *
 * 首跳分叉的红线：任何一次失败都必须静默回落到安全模式，绝不误入 ACP。
 */
export function normalizeEngineMode(value: unknown): BridgeEngineMode {
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === 'acp' ? 'acp' : 'safe';
}

/** 归一化 `GET /ui/engine-mode` 响应（字段缺失 / 类型漂移一律安全收口）。 */
export function normalizeEngineModeResponse(value: unknown): EngineModeInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      engineMode: 'safe',
      lockedByEnv: false,
      acpAvailable: false,
      canRestartService: false,
    };
  }
  const raw = value as Record<string, unknown>;
  return {
    engineMode: normalizeEngineMode(raw.engineMode),
    lockedByEnv: raw.lockedByEnv === true,
    // 旧服务端未下发该字段时按「可用」处理，绝不让缺失字段阻断切换入口。
    acpAvailable: raw.acpAvailable === false ? false : true,
    // 重启服务是危险能力：旧服务端 / 远程端未明确声明时一律按不可用收口。
    canRestartService: Boolean(raw.canRestartService),
  };
}

/** 空提示词记录（旧服务端 / 请求失败时的安全兜底，绝不渲染半截数据）。 */
export function createEmptyAcpPromptsResponse(
  sessionId: string | null = null,
): AcpPromptsResponse {
  return {
    ok: false,
    engineMode: 'acp',
    sessionId,
    chatKey: '',
    model: '',
    contextUsedTokens: null,
    contextSizeTokens: null,
    totalSavedTokens: 0,
    source: 'empty',
    turns: [],
  };
}

const ACP_PROMPT_SEGMENT_ROLES: readonly AcpPromptSegmentRole[] = [
  'agy_system',
  'system',
  'user',
  'assistant',
  'preset_delta',
  'incremental',
  'sync',
  'prefill_hint',
  'notice',
];

/** 归一化单段提示词（id / content 缺失的脏段整段丢弃）。 */
function normalizeAcpPromptSegment(value: unknown): AcpPromptSegment | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = String(raw.id ?? '').trim();
  if (!id) return null;
  const role = ACP_PROMPT_SEGMENT_ROLES.includes(raw.role as AcpPromptSegmentRole)
    ? (raw.role as AcpPromptSegmentRole)
    : 'notice';
  return {
    id,
    role,
    label: String(raw.label ?? '').trim(),
    tokens: safeNonNegativeInt(raw.tokens),
    content: typeof raw.content === 'string' ? raw.content : '',
  };
}

/** 归一化「思考 / 正文」条目（缺失或正文为空时为 null）。 */
function normalizeAcpPromptBlock(
  value: unknown,
): { id: string; tokens: number; content: string } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const content = typeof raw.content === 'string' ? raw.content : '';
  if (!content) return null;
  return {
    id: String(raw.id ?? '').trim(),
    tokens: safeNonNegativeInt(raw.tokens),
    content,
  };
}

/** 归一化单轮提示词快照（轮次非法时整轮丢弃）。 */
function normalizeAcpPromptTurn(value: unknown): AcpPromptTurn | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const turnNumber = Number(raw.turnNumber);
  if (!Number.isFinite(turnNumber) || turnNumber <= 0) return null;
  const segments = Array.isArray(raw.sentSegments)
    ? raw.sentSegments
        .map((item) => normalizeAcpPromptSegment(item))
        .filter((item): item is AcpPromptSegment => item !== null)
    : [];
  return {
    turnNumber: Math.trunc(turnNumber),
    ...(positiveInteger(raw.sourceTurnNumber) ? { sourceTurnNumber: raw.sourceTurnNumber } : {}),
    mode: raw.mode === 'incremental' ? 'incremental' : 'full',
    timestamp: String(raw.timestamp ?? '').trim(),
    model: String(raw.model ?? '').trim(),
    rawStTokens: safeNullableNumber(raw.rawStTokens),
    sentTokens: safeNonNegativeInt(raw.sentTokens),
    actualInputTokens: safeNullableNumber(raw.actualInputTokens),
    cacheReadTokens: safeNullableNumber(raw.cacheReadTokens),
    outputTokens: safeNullableNumber(raw.outputTokens),
    sentSegments: segments,
    thought: normalizeAcpPromptBlock(raw.thought),
    reply: normalizeAcpPromptBlock(raw.reply),
  };
}

/**
 * 归一化 `GET /ui/acp/prompts` 响应。
 *
 * 旧服务端 404 / 字段漂移 / 网络异常一律收口为空记录（`source: 'empty'`），
 * 由弹窗渲染「当前会话暂无提示词记录」，绝不向上抛错。
 */
export function normalizeAcpPromptsResponse(
  value: unknown,
  sessionId: string | null = null,
): AcpPromptsResponse {
  const fallback = createEmptyAcpPromptsResponse(sessionId);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const raw = value as Record<string, unknown>;
  const turns = Array.isArray(raw.turns)
    ? raw.turns
        .map((item) => normalizeAcpPromptTurn(item))
        .filter((item): item is AcpPromptTurn => item !== null)
    : [];
  const source =
    raw.source === 'memory+transcript' ||
    raw.source === 'transcript' ||
    raw.source === 'memory'
      ? raw.source
      : 'empty';
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  const rawSessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
  return {
    ok: raw.ok === true,
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    sessionId: rawSessionId || sessionId,
    ...(positiveInteger(raw.resolvedFocusTurnNumber)
      ? { resolvedFocusTurnNumber: raw.resolvedFocusTurnNumber } : {}),
    chatKey: String(raw.chatKey ?? '').trim(),
    model: String(raw.model ?? '').trim(),
    contextUsedTokens: safeNullableNumber(raw.contextUsedTokens),
    contextSizeTokens: safeNullableNumber(raw.contextSizeTokens),
    totalSavedTokens: safeNonNegativeInt(raw.totalSavedTokens),
    source: turns.length > 0 ? source : 'empty',
    turns,
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 `POST /ui/acp/preferences` 响应（缺失字段保持请求值）。
 *
 * 向后兼容：`requested` 既接受旧签名的布尔（只关心 prefill），也接受
 * `{ compatAssistantPrefill?, acpSessionPolicy?, acpKeepAlive? }` 子集；
 * 服务端缺失的字段一律回落到调用方传入的期望值，绝不产生幻觉状态。
 */
export function normalizeAcpPreferencesResponse(
  value: unknown,
  requested:
    | boolean
    | {
        compatAssistantPrefill?: boolean;
        acpSessionPolicy?: AcpSessionPolicy;
        acpAutoCleanOnDirty?: boolean;
        acpAutoRefresh?: AcpAutoRefreshConfig;
        acpKeepAlive?: AcpKeepAliveConfig;
      } = false,
): AcpPreferencesResponse {
  const wanted = normalizePreferencesBaseline(requested);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, ...wanted, engineMode: 'acp' };
  }
  const raw = value as Record<string, unknown>;
  // 服务端错误体既可能是短串，也可能是 { message, type } 结构。
  const rawError = raw.error;
  const error =
    typeof rawError === 'string'
      ? rawError.trim()
      : String((rawError as { message?: unknown } | null)?.message ?? '').trim();
  return {
    ok: raw.ok === true,
    compatAssistantPrefill:
      typeof raw.compatAssistantPrefill === 'boolean'
        ? raw.compatAssistantPrefill
        : wanted.compatAssistantPrefill,
    acpSessionPolicy:
      raw.acpSessionPolicy === undefined
        ? wanted.acpSessionPolicy
        : normalizeAcpSessionPolicy(raw.acpSessionPolicy),
    acpAutoCleanOnDirty:
      typeof raw.acpAutoCleanOnDirty === 'boolean'
        ? raw.acpAutoCleanOnDirty
        : wanted.acpAutoCleanOnDirty,
    acpAutoRefresh:
      raw.acpAutoRefresh === undefined
        ? wanted.acpAutoRefresh
        : normalizeAcpAutoRefreshConfig(raw.acpAutoRefresh),
    acpKeepAlive:
      raw.acpKeepAlive === undefined
        ? wanted.acpKeepAlive
        : normalizeAcpKeepAliveConfig(raw.acpKeepAlive),
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 `POST /ui/acp/keepalive-now` 响应（⚡ 立刻保活）。
 *
 * 红线：旧服务端 404 / 网络异常 / 字段漂移一律收口为 `ok:false` +
 * `pending:false` 的安全快照，绝不向上抛错，也绝不留下幻觉预约态。
 */
export function normalizeAcpKeepAliveNowResponse(
  value: unknown,
  fallback: { chatKey?: string; pending?: boolean } = {},
): AcpKeepAliveNowResponse {
  const fallbackChatKey = String(fallback.chatKey ?? '').trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      pending: false,
      effectiveKind: null,
      chatKey: fallbackChatKey,
      engineMode: 'acp',
    };
  }
  const raw = value as Record<string, unknown>;
  const rawError = raw.error;
  const error =
    typeof rawError === 'string'
      ? rawError.trim()
      : String((rawError as { message?: unknown } | null)?.message ?? '').trim();
  const message = typeof raw.message === 'string' ? raw.message.trim() : '';
  const chatKey =
    typeof raw.chatKey === 'string' ? raw.chatKey.trim() : fallbackChatKey;
  const ok = raw.ok === true;
  // pending 只在 ok === true 时才可信：失败响应绝不允许把预约态点亮。
  const pending = ok && raw.pending === true;
  const effectiveKind: AcpKeepAliveMode | null =
    raw.effectiveKind === 'custom' || raw.effectiveKind === 'full_preset'
      ? raw.effectiveKind
      : null;
  return {
    ok,
    pending,
    effectiveKind: ok ? effectiveKind : null,
    chatKey,
    engineMode: raw.engineMode === 'safe' ? 'safe' : 'acp',
    ...(error ? { error } : {}),
    ...(message ? { message } : {}),
    ...(raw.needsCustomText === true ? { needsCustomText: true } : {}),
  };
}

/** 立刻保活的请求体归一化（只保留契约内的键，脏值一律丢弃）。 */
export function normalizeAcpKeepAliveNowRequest(
  value: unknown,
): AcpKeepAliveNowRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const request: AcpKeepAliveNowRequest = {};
  const chatKey = typeof raw.chatKey === 'string' ? raw.chatKey.trim() : '';
  if (chatKey) request.chatKey = chatKey;
  if (raw.cancel === true) request.cancel = true;
  if (raw.modeOverride === 'full_preset' || raw.modeOverride === 'configured') {
    request.modeOverride = raw.modeOverride;
  }
  return request;
}

/**
 * 归一化单个酒馆对话的专属定制候选（防御缺省 / 脏字段 / 重复项）。
 *
 * 红线：绝不为脏条目伪造对话键；标题缺失时回落对话键本身，保证下拉框
 * 每一项都有可读文案（但绝不改写业务键）。
 */
function normalizeAcpPromptLayersChatScopes(
  value: readonly unknown[],
): AcpPromptLayersChatScopeOption[] {
  const result: AcpPromptLayersChatScopeOption[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const chatKey =
      typeof record.chatKey === 'string' ? record.chatKey.trim() : '';
    if (!chatKey || seen.has(chatKey)) continue;
    seen.add(chatKey);
    const label = typeof record.label === 'string' ? record.label.trim() : '';
    result.push({
      chatKey,
      label: label || chatKey,
      hasOverride: record.hasOverride === true,
      isActive: record.isActive === true,
      hasActiveSession: record.hasActiveSession === true,
    });
  }
  return result;
}

/**
 * 归一化提示词编排载荷（`GET` / `PUT /ui/acp/prompt-layers` 共用）。
 *
 * 红线：
 * - 配置一律走共享引擎 `normalizePromptLayersConfig`，结构漂移按空配置收口，
 *   绝不让脏数据打断渲染；
 * - 体积统计缺失 / 不可信时由共享引擎就地重算，前后端口径恒一致；
 * - Wave 2 新增的会话作用域字段**只有服务端明确下发时才写入**：老服务端 /
 *   老 mock 的 `undefined` 语义必须完整保留，前端据此回落到传统单套可编辑模式。
 */
export function normalizeAcpPromptLayersPayload(
  value: unknown,
): AcpPromptLayersApiPayload {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  // 红线：`config.tail.includeFullPreset`（布尔值，缺省 false）由共享引擎
  // 逐值保留，绝不在读取 / 保存归一化链路里被丢弃，供尾部提醒开关即时切换。
  const config = normalizePromptLayersConfig(raw.config);
  const scopeDir =
    typeof raw.promptLibraryScopeDir === 'string' && raw.promptLibraryScopeDir.trim()
      ? raw.promptLibraryScopeDir.trim()
      : undefined;
  const fallbackCompiled = getCompiledStats(config, scopeDir ? { scopeDir } : undefined);
  const rawCompiled =
    raw.compiled && typeof raw.compiled === 'object' && !Array.isArray(raw.compiled)
      ? (raw.compiled as Record<string, unknown>)
      : {};
  const readBytes = (key: string, fallback: number): number => {
    const numeric = Number(rawCompiled[key]);
    return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : fallback;
  };
  const maxBytes = readBytes('agentsMaxBytes', fallbackCompiled.agentsMaxBytes);
  const compiledPayload: AcpPromptLayersApiPayload['compiled'] = {
    agentsBytes: readBytes('agentsBytes', fallbackCompiled.agentsBytes),
    systemPromptBytes: readBytes('systemPromptBytes', fallbackCompiled.systemPromptBytes),
    tailBytes: readBytes('tailBytes', fallbackCompiled.tailBytes),
    agentsMaxBytes: maxBytes > 0 ? maxBytes : fallbackCompiled.agentsMaxBytes,
  };
  const rawCatalogBytes = Number(rawCompiled.toolPromptCatalogBytes);
  if (Number.isFinite(rawCatalogBytes) && rawCatalogBytes >= 0) {
    compiledPayload.toolPromptCatalogBytes = Math.trunc(rawCatalogBytes);
  } else if (typeof fallbackCompiled.toolPromptCatalogBytes === 'number') {
    compiledPayload.toolPromptCatalogBytes = fallbackCompiled.toolPromptCatalogBytes;
  }
  const rawEnabledCount = Number(rawCompiled.enabledToolPromptsCount);
  if (Number.isFinite(rawEnabledCount) && rawEnabledCount >= 0) {
    compiledPayload.enabledToolPromptsCount = Math.trunc(rawEnabledCount);
  } else if (typeof fallbackCompiled.enabledToolPromptsCount === 'number') {
    compiledPayload.enabledToolPromptsCount = fallbackCompiled.enabledToolPromptsCount;
  }
  const payload: AcpPromptLayersApiPayload = {
    config,
    compiled: compiledPayload,
    guardrailText: typeof raw.guardrailText === 'string' ? raw.guardrailText : '',
    pendingManualTrigger: raw.pendingManualTrigger === true,
    systemPromptNeedsSessionRefresh: raw.systemPromptNeedsSessionRefresh === true,
    migratedFromLegacyKeepAlive: raw.migratedFromLegacyKeepAlive === true,
  };
  // ---- Wave 2：会话作用域可选字段（缺省 = 老服务端，绝不凭空补 false）----
  if (raw.scope === 'chat' || raw.scope === 'global') payload.scope = raw.scope;
  if (typeof raw.chatKey === 'string') payload.chatKey = raw.chatKey.trim();
  if (typeof raw.hasOverride === 'boolean') payload.hasOverride = raw.hasOverride;
  if (typeof raw.hasActiveSession === 'boolean') {
    payload.hasActiveSession = raw.hasActiveSession;
  }
  if (typeof raw.activeChatKey === 'string') {
    payload.activeChatKey = raw.activeChatKey.trim();
  }
  if (Array.isArray(raw.chatScopes)) {
    payload.chatScopes = normalizeAcpPromptLayersChatScopes(raw.chatScopes);
  }
  if (scopeDir) {
    payload.promptLibraryScopeDir = scopeDir;
  }
  return payload;
}

/** 把「请求期望值」（布尔 / 子集对象）统一收口为完整偏好基线。 */
export function normalizePreferencesBaseline(
  requested:
    | boolean
    | {
        compatAssistantPrefill?: boolean;
        acpSessionPolicy?: AcpSessionPolicy;
        acpAutoCleanOnDirty?: boolean;
        acpAutoRefresh?: AcpAutoRefreshConfig;
        acpKeepAlive?: AcpKeepAliveConfig;
      },
): {
  compatAssistantPrefill: boolean;
  acpSessionPolicy: AcpSessionPolicy;
  acpAutoCleanOnDirty: boolean;
  acpAutoRefresh: AcpAutoRefreshConfig;
  acpKeepAlive: AcpKeepAliveConfig;
} {
  if (requested === true || requested === false) {
    return {
      compatAssistantPrefill: requested,
      acpSessionPolicy: 'sticky',
      acpAutoCleanOnDirty: false,
      acpAutoRefresh: createDefaultAcpAutoRefreshConfig(),
      acpKeepAlive: createDefaultAcpKeepAliveConfig(),
    };
  }
  const source = requested && typeof requested === 'object' ? requested : {};
  return {
    compatAssistantPrefill: source.compatAssistantPrefill === true,
    acpSessionPolicy: normalizeAcpSessionPolicy(source.acpSessionPolicy),
    acpAutoCleanOnDirty: source.acpAutoCleanOnDirty === true,
    acpAutoRefresh: normalizeAcpAutoRefreshConfig(source.acpAutoRefresh),
    acpKeepAlive: normalizeAcpKeepAliveConfig(source.acpKeepAlive),
  };
}

/** 空额度快照（旧服务端 / 请求失败时的安全兜底，绝不渲染脏值）。 */
export function createEmptyQuotaSnapshot(): OfficialQuotaSnapshot {
  return { available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0 };
}

/** 空周期汇总（旧服务端 / 请求失败时的安全兜底，字段与契约逐项对齐）。 */
export function createEmptyAcpUsageSummary(
  period: AcpUsagePeriod = 'today',
): AcpUsageSummary {
  return {
    period,
    totalTokens: 0,
    calls: 0,
    inputTokens: 0,
    newInputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    outputWithThoughtTokens: 0,
    cacheHitRate: null,
    newInputPercent: 0,
    cachedReadPercent: 0,
    outputPercent: 0,
    trendGranularity: 'hour',
    trend: [],
    peakBucket: null,
    modelRanking: [],
    chatRanking: [],
  };
}

/** 安全取非负整数（缺失 / 非法 / 负数一律收口为 0）。 */
export function safeNonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/** 安全取百分比（限定 0..100，非法值收口为 0）。 */
function safePercent(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(100, Math.max(0, numeric));
}

/** 安全取「可空数值」（缺失 / 非法一律 null，绝不用 0 冒充真实数据）。 */
function safeNullableNumber(value: unknown): number | null {
  const numeric = Number(value);
  return value === null || value === undefined || !Number.isFinite(numeric)
    ? null
    : numeric;
}

/** 归一化上下文窗口构成拆分（非法返回 null）。 */
export function normalizeAcpContextBreakdown(value: unknown): AcpContextBreakdown | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const prefixSystemTokens = safeNonNegativeInt(raw.prefixSystemTokens);
  const inlineSystemTokens = safeNonNegativeInt(raw.inlineSystemTokens);
  const userTokens = safeNonNegativeInt(raw.userTokens);
  const assistantTokens = safeNonNegativeInt(raw.assistantTokens);
  const frameworkOverheadTokens = safeNonNegativeInt(raw.frameworkOverheadTokens);
  return {
    prefixSystemTokens,
    inlineSystemTokens,
    userTokens,
    assistantTokens,
    frameworkOverheadTokens,
    estimated: raw.estimated !== false,
  };
}

/** 归一化状态栏「缓存命中率」悬浮卡片总览（非法返回 null）。 */
export function normalizeAcpUsageOverview(value: unknown): AcpUsageOverview | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const hit = safeNullableNumber(raw.cacheHitRate);
  return {
    scope: raw.scope === 'chat' ? 'chat' : 'today',
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    newInputTokens: safeNonNegativeInt(raw.newInputTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    cacheHitRate: hit !== null ? safePercent(hit) : null,
    todayTotalTokens: safeNonNegativeInt(raw.todayTotalTokens),
    monthTotalTokens: safeNonNegativeInt(raw.monthTotalTokens),
  };
}

/** 归一化官方额度窗口（脏值一律按「暂无数据」收口）。 */
export function normalizeOfficialQuotaWindow(value: unknown): OfficialQuotaWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const resetAt = typeof raw.resetAt === 'string' ? raw.resetAt.trim() : '';
  return {
    remainingPercent: safePercent(raw.remainingPercent),
    resetAt: resetAt || null,
    unused: raw.unused === true,
  };
}

/** 归一化官方额度快照（动态多池，脏池整项丢弃）。 */
export function normalizeOfficialQuotaSnapshot(value: unknown): OfficialQuotaSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyQuotaSnapshot();
  }
  const raw = value as Record<string, unknown>;
  const pools: OfficialQuotaPool[] = [];
  if (Array.isArray(raw.pools)) {
    for (const item of raw.pools) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const pool = item as Record<string, unknown>;
      pools.push({
        pool: String(pool.pool ?? '').trim() || '默认额度池',
        fiveHour: normalizeOfficialQuotaWindow(pool.fiveHour),
        weekly: normalizeOfficialQuotaWindow(pool.weekly),
      });
    }
  }
  const fetchedAt = safeNullableNumber(raw.fetchedAt);
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    available: raw.available === true,
    pools,
    fetchedAt: fetchedAt === null ? null : Math.trunc(fetchedAt),
    cooldownRemainingSec: safeNonNegativeInt(raw.cooldownRemainingSec),
    ...(error ? { error } : {}),
  };
}

/** 网页登录流程状态白名单（脏值一律收口为 idle）。 */
const ACP_AUTH_FLOW_STATES: ReadonlySet<string> = new Set([
  'idle',
  'starting',
  'waiting_code',
  'exchanging',
  'success',
  'error',
]);

/** 空认证状态（旧服务端 404 / 网络异常时的安全兜底，绝不渲染脏值）。 */
export function createEmptyAcpAuthStatus(): AcpAuthStatusResponse {
  return {
    ok: false,
    state: 'idle',
    authUrl: null,
    accountLabel: '',
    message: '',
    expiresAt: null,
    busy: false,
    lastLoginAt: null,
    accountCooldownRemainingSec: 0,
  };
}

/**
 * 归一化 `/ui/acp/auth/*` 响应。
 *
 * 字段缺失 / 类型漂移一律按安全值收口（`authUrl` 保持 null 由渲染层再校验），
 * 旧服务端 404 与网络异常由调用方传入 null，同样返回合法空状态、绝不抛错。
 */
export function normalizeAcpAuthStatusResponse(
  value: unknown,
): AcpAuthStatusResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyAcpAuthStatus();
  }
  const raw = value as Record<string, unknown>;
  const rawState = typeof raw.state === 'string' ? raw.state.trim() : '';
  const state = (ACP_AUTH_FLOW_STATES.has(rawState)
    ? rawState
    : 'idle') as AcpAuthFlowState;
  const authUrl = typeof raw.authUrl === 'string' ? raw.authUrl.trim() : '';
  const expiresAt = safeNullableNumber(raw.expiresAt);
  const lastLoginAt = safeNullableNumber(raw.lastLoginAt);
  const result: AcpAuthStatusResponse = {
    ...normalizeVersionStatus(raw),
    ok: raw.ok === true,
    state,
    authUrl: authUrl || null,
    accountLabel: typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '',
    message: typeof raw.message === 'string' ? raw.message.trim() : '',
    expiresAt: expiresAt === null ? null : Math.trunc(expiresAt),
    busy: raw.busy === true,
    lastLoginAt: lastLoginAt === null ? null : Math.trunc(lastLoginAt),
    accountCooldownRemainingSec: safeNonNegativeInt(raw.accountCooldownRemainingSec),
  };
  if ('quota' in raw && raw.quota) {
    result.quota = normalizeOfficialQuotaSnapshot(raw.quota);
  }
  // #8：显式布尔值优先；旧服务端缺失时按「有邮箱即已登录」向后兼容推断。
  result.authenticated =
    typeof raw.authenticated === 'boolean'
      ? raw.authenticated
      : Boolean(result.accountLabel);
  if (typeof raw.activeNodeId === 'string' && raw.activeNodeId.trim()) {
    result.activeNodeId = raw.activeNodeId.trim();
  }
  if (typeof raw.activeNodeName === 'string' && raw.activeNodeName.trim()) {
    result.activeNodeName = raw.activeNodeName.trim();
  }
  if (raw.activeNodeType === 'local' || raw.activeNodeType === 'remote') {
    result.activeNodeType = raw.activeNodeType;
  }
  if (typeof raw.remoteNodeCount === 'number' && Number.isFinite(raw.remoteNodeCount)) {
    result.remoteNodeCount = Math.max(0, Math.trunc(raw.remoteNodeCount));
  }
  if (typeof raw.localAgyAvailable === 'boolean') {
    result.localAgyAvailable = raw.localAgyAvailable;
  }
  if (typeof raw.noAvailableNodes === 'boolean') {
    result.noAvailableNodes = raw.noAvailableNodes;
  }
  if (raw.authMode === 'remote_web' || raw.authMode === 'local_web' || raw.authMode === 'remote_terminal') {
    result.authMode = raw.authMode;
  }
  const errObj =
    raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
      ? (raw.error as Record<string, unknown>)
      : null;
  const errorType =
    typeof errObj?.type === 'string' && errObj.type.trim()
      ? errObj.type.trim()
      : typeof raw.type === 'string' && raw.type.trim()
        ? raw.type.trim()
        : undefined;
  if (errorType) {
    result.errorType = errorType;
  }
  if (!result.message && typeof errObj?.message === 'string' && errObj.message.trim()) {
    result.message = errObj.message.trim();
  }
  return result;
}

/**
 * 归一化「一次登录态响应」里的 `authenticated`（#8 / W8 U-10）。
 *
 * 硬规则（逐条不可回退）：
 * 1. 显式 `authenticated: true` → `true`（渲染「已登录（未读到邮箱）」）；
 * 2. 显式 `authenticated: false` → `false`（渲染「未登录」）；
 * 3. 缺失（`undefined`）时按向后兼容语义重新判定：
 *    - 邮箱非空 → `true`；
 *    - `state === 'success'`（登录流程刚成功、邮箱尚未探测到）→ `true`；
 *    - 本次额度确实可用（`quota.available === true`）→ `true`；
 *    - 其余一律 `false`（**绝不允许**沿用上一轮的 `true` 造成状态泄漏）。
 *
 * 这是「账号行 / 状态栏额度胶囊 tooltip」唯一判定源，保证两处文案逐字一致。
 */
export function resolveAuthStatusAuthenticated(status: {
  authenticated?: boolean;
  accountLabel?: string;
  state?: string;
  quota?: OfficialQuotaSnapshot | null;
} | null | undefined): boolean {
  if (!status || typeof status !== 'object') return false;
  if (typeof status.authenticated === 'boolean') return status.authenticated;
  if (String(status.accountLabel ?? '').trim()) return true;
  if (status.state === 'success') return true;
  if (status.quota?.available === true) return true;
  return false;
}

/**
 * 判定某份 ACP 登录态是否「已确认登录」（#8）。
 *
 * 优先级：显式 `authenticated` → 邮箱非空 → 额度可用 → `success` / `lastLoginAt`。
 * 前端两处展示（控制中心当前账号行 / 状态栏额度胶囊 tooltip）必须共用本函数，
 * 保证两处文案逐字一致。
 */
export function resolveAcpAuthenticated(status: {
  authenticated?: boolean;
  accountLabel?: string;
  state?: string;
  lastLoginAt?: number | null;
  quota?: OfficialQuotaSnapshot | null;
} | null | undefined): boolean {
  if (!status || typeof status !== 'object') return false;
  if (typeof status.authenticated === 'boolean') return status.authenticated;
  if (String(status.accountLabel ?? '').trim()) return true;
  if (status.quota?.available === true) return true;
  if (status.state === 'success') return true;
  return typeof status.lastLoginAt === 'number' && Number.isFinite(status.lastLoginAt);
}

/** 归一化单条调用明细（脏记录整条丢弃，绝不渲染半截数据）。 */
export function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isUsageChatRef(value: unknown): value is string {
  return typeof value === 'string' && /^v1:[a-f0-9]{24}$/.test(value);
}

function normalizeAcpUsageLedgerRecord(value: unknown): AcpUsageLedgerRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = Number(raw.id);
  if (!Number.isFinite(id)) return null;
  const rawStep = Number(raw.stepNumber);
  const stepNumber =
    Number.isFinite(rawStep) && rawStep > 0 ? Math.trunc(rawStep) : undefined;
  const rawChatStep = Number(raw.chatStepNumber);
  const chatStepNumber =
    Number.isFinite(rawChatStep) && rawChatStep > 0 ? Math.trunc(rawChatStep) : undefined;
  const rawChatTotal = Number(raw.chatTotalCount);
  const chatTotalCount =
    Number.isFinite(rawChatTotal) && rawChatTotal > 0 ? Math.trunc(rawChatTotal) : undefined;
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  const tokensPerSec = safeNullableNumber(raw.tokensPerSec);
  return {
    id: Math.trunc(id),
    ...(isUsageChatRef(raw.chatRef) ? { chatRef: raw.chatRef } : {}),
    ...(positiveInteger(raw.sourceTurnNumber) ? { sourceTurnNumber: raw.sourceTurnNumber } : {}),
    ...(positiveInteger(raw.turnStartedAt) ? { turnStartedAt: raw.turnStartedAt } : {}),
    ...(Number.isFinite(raw.rawStTokens) ? { rawStTokens: safeNonNegativeInt(raw.rawStTokens) } : {}),
    ...(Number.isFinite(raw.estimatedSentTokens)
      ? { estimatedSentTokens: safeNonNegativeInt(raw.estimatedSentTokens) } : {}),
    ...(stepNumber !== undefined ? { stepNumber } : {}),
    ...(chatStepNumber !== undefined ? { chatStepNumber } : {}),
    ...(chatTotalCount !== undefined ? { chatTotalCount } : {}),
    ts: safeNonNegativeInt(raw.ts),
    modelId: String(raw.modelId ?? '').trim(),
    shortSessionId: String(raw.shortSessionId ?? '').trim(),
    ...(typeof raw.sessionId === 'string' && raw.sessionId.trim()
      ? { sessionId: raw.sessionId.trim() }
      : {}),
    chatLabel: String(raw.chatLabel ?? '').trim(),
    inputTokens: safeNonNegativeInt(raw.inputTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: safeNonNegativeInt(raw.cachedWriteTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    thoughtTokens: safeNonNegativeInt(raw.thoughtTokens),
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    ttftMs: safeNullableNumber(raw.ttftMs),
    generationMs: safeNullableNumber(raw.generationMs),
    elapsedMs: safeNonNegativeInt(raw.elapsedMs),
    tokensPerSec: tokensPerSec === null ? null : Math.max(0, tokensPerSec),
    contextUsed: safeNullableNumber(raw.contextUsed),
    contextSize: safeNullableNumber(raw.contextSize),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
    ...(typeof raw.nodeId === 'string' && raw.nodeId.trim()
      ? { nodeId: raw.nodeId.trim() }
      : {}),
    ...(typeof raw.nodeName === 'string' && raw.nodeName.trim()
      ? { nodeName: raw.nodeName.trim() }
      : {}),
  };
}

/** 归一化趋势分桶。 */
function normalizeAcpUsageTrendBucket(value: unknown): AcpUsageTrendBucket | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const key = String(raw.key ?? '').trim();
  if (!key) return null;
  return {
    key,
    label: String(raw.label ?? '').trim() || key,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
  };
}

/** 归一化排行条目。 */
function normalizeAcpUsageRankItem(value: unknown): AcpUsageRankItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const key = String(raw.key ?? '').trim();
  if (!key) return null;
  const avg = safeNullableNumber(raw.avgTokensPerSec);
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  return {
    key,
    label: String(raw.label ?? '').trim() || key,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
    avgTokensPerSec: avg === null ? null : Math.max(0, avg),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
  };
}

/** 归一化周期汇总（缺失字段一律取安全空值）。 */
export function normalizeAcpUsageSummary(
  value: unknown,
  period: AcpUsagePeriod = 'today',
): AcpUsageSummary {
  const fallback = createEmptyAcpUsageSummary(period);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  const raw = value as Record<string, unknown>;
  const trend = Array.isArray(raw.trend)
    ? raw.trend
        .map((item) => normalizeAcpUsageTrendBucket(item))
        .filter((item): item is AcpUsageTrendBucket => item !== null)
    : [];
  const peak = normalizeAcpUsageTrendBucket(raw.peakBucket);
  const modelRanking = Array.isArray(raw.modelRanking)
    ? raw.modelRanking
        .map((item) => normalizeAcpUsageRankItem(item))
        .filter((item): item is AcpUsageRankItem => item !== null)
    : [];
  const chatRanking = Array.isArray(raw.chatRanking)
    ? raw.chatRanking
        .map((item) => normalizeAcpUsageRankItem(item))
        .filter((item): item is AcpUsageRankItem => item !== null)
    : [];
  const cacheHitRate = safeNullableNumber(raw.cacheHitRate);
  return {
    period: raw.period === '7d' || raw.period === '30d' || raw.period === 'all'
      ? raw.period
      : raw.period === 'today'
        ? 'today'
        : period,
    totalTokens: safeNonNegativeInt(raw.totalTokens),
    calls: safeNonNegativeInt(raw.calls),
    inputTokens: safeNonNegativeInt(raw.inputTokens),
    newInputTokens: safeNonNegativeInt(raw.newInputTokens),
    cachedReadTokens: safeNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: safeNonNegativeInt(raw.cachedWriteTokens),
    outputTokens: safeNonNegativeInt(raw.outputTokens),
    thoughtTokens: safeNonNegativeInt(raw.thoughtTokens),
    outputWithThoughtTokens: safeNonNegativeInt(raw.outputWithThoughtTokens),
    cacheHitRate: cacheHitRate === null ? null : safePercent(cacheHitRate),
    newInputPercent: safePercent(raw.newInputPercent),
    cachedReadPercent: safePercent(raw.cachedReadPercent),
    outputPercent: safePercent(raw.outputPercent),
    trendGranularity: raw.trendGranularity === 'day' ? 'day' : 'hour',
    trend,
    peakBucket: peak,
    modelRanking,
    chatRanking,
  };
}

/** 归一化 `GET /ui/acp/usage` 响应（旧服务端 404 时返回空看板，绝不抛错）。 */
export function normalizeAcpUsageDashboardResponse(
  value: unknown,
  period: AcpUsagePeriod = 'today',
): AcpUsageDashboardResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      period,
      contextUsage: null,
      summary: createEmptyAcpUsageSummary(period),
      records: [],
      totalRecordCount: 0,
      quota: createEmptyQuotaSnapshot(),
    };
  }
  const raw = value as Record<string, unknown>;
  const records = Array.isArray(raw.records)
    ? raw.records
        .map((item) => normalizeAcpUsageLedgerRecord(item))
        .filter((item): item is AcpUsageLedgerRecord => item !== null)
    : [];
  const summary = normalizeAcpUsageSummary(raw.summary, period);
  const accountLabel = typeof raw.accountLabel === 'string' ? raw.accountLabel.trim() : '';
  const quota = normalizeOfficialQuotaSnapshot(raw.quota);
  // #8：显式布尔值优先；旧服务端缺失时按「邮箱非空或额度可用」向后兼容推断。
  const authenticated =
    typeof raw.authenticated === 'boolean'
      ? raw.authenticated
      : Boolean(accountLabel) || quota.available === true;
  return {
    ok: raw.ok === true,
    period: summary.period,
    contextUsage: normalizeAcpContextUsage(raw.contextUsage),
    summary,
    records,
    ...(Number.isFinite(raw.periodRecordCount)
      ? { periodRecordCount: safeNonNegativeInt(raw.periodRecordCount) } : {}),
    ...(Number.isFinite(raw.filteredRecordCount)
      ? { filteredRecordCount: safeNonNegativeInt(raw.filteredRecordCount) } : {}),
    ...(typeof raw.hasMore === 'boolean' ? { hasMore: raw.hasMore } : {}),
    ...(typeof raw.nextCursor === 'string' && /^\d+:\d+$/.test(raw.nextCursor)
      ? { nextCursor: raw.nextCursor } : {}),
    ...(Array.isArray(raw.chatOptions) ? {
      chatOptions: raw.chatOptions.flatMap(item => {
        if (typeof item?.chatLabel !== 'string') return [];
        return [{
          chatLabel: item.chatLabel.trim(),
          count: safeNonNegativeInt(item.count),
          ...(isUsageChatRef(item.chatRef) ? { chatRef: item.chatRef } : {}),
        }];
      }),
    } : {}),
    totalRecordCount: safeNonNegativeInt(raw.totalRecordCount) || records.length,
    quota,
    ...(accountLabel ? { accountLabel } : {}),
    authenticated,
    ...(typeof raw.nodeScope === 'string' && raw.nodeScope.trim()
      ? { nodeScope: raw.nodeScope.trim() }
      : {}),
    ...(typeof raw.activeNodeId === 'string' && raw.activeNodeId.trim()
      ? { activeNodeId: raw.activeNodeId.trim() }
      : {}),
  };
}

export function normalizeAcpRemoteNodePublicItem(value: unknown): AcpRemoteNodePublicItem | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  if (!id || !name || !endpoint) return null;
  const tlsCaPath = typeof raw.tlsCaPath === 'string' ? raw.tlsCaPath.trim() : '';
  return {
    id,
    name,
    endpoint,
    ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note.trim() } : {}),
    ...(typeof raw.lastKnownEmail === 'string' ? { lastKnownEmail: raw.lastKnownEmail } : {}),
    hasSecret: raw.hasSecret !== false,
    ...(tlsCaPath ? { tlsCaPath } : {}),
    ...(raw.allowInsecurePublicHttp === true ? { allowInsecurePublicHttp: true } : {}),
    createdAt: safeNonNegativeInt(raw.createdAt),
    updatedAt: safeNonNegativeInt(raw.updatedAt),
  };
}

export function createEmptyAcpNodesState(): AcpNodesStateResponse {
  return {
    ok: false,
    activeNodeId: 'local',
    activeNodeName: '本地节点',
    activeNodeType: 'local',
    localAvailable: true,
    noAvailableNodes: false,
    usageNodeScope: '__active__',
    remoteNodes: [],
  };
}

export function normalizeAcpNodesStateResponse(value: unknown): AcpNodesStateResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return createEmptyAcpNodesState();
  }
  const top = value as Record<string, unknown>;
  const stateObj =
    top.state && typeof top.state === 'object' && !Array.isArray(top.state)
      ? (top.state as Record<string, unknown>)
      : top;
  const localNode =
    stateObj.localNode && typeof stateObj.localNode === 'object' && !Array.isArray(stateObj.localNode)
      ? (stateObj.localNode as Record<string, unknown>)
      : null;
  const localAvailable =
    typeof stateObj.localAvailable === 'boolean'
      ? stateObj.localAvailable
      : typeof stateObj.localAgyAvailable === 'boolean'
        ? stateObj.localAgyAvailable
        : typeof localNode?.available === 'boolean'
          ? localNode.available
          : true;
  const localUnavailableReason =
    typeof stateObj.localUnavailableReason === 'string' && stateObj.localUnavailableReason.trim()
      ? stateObj.localUnavailableReason.trim()
      : typeof localNode?.reason === 'string' && localNode.reason.trim()
        ? localNode.reason.trim()
        : undefined;
  const remoteNodes = Array.isArray(stateObj.remoteNodes)
    ? stateObj.remoteNodes
        .map((item) => normalizeAcpRemoteNodePublicItem(item))
        .filter((item): item is AcpRemoteNodePublicItem => item !== null)
    : [];
  const hasActiveNodeId = typeof stateObj.activeNodeId === 'string';
  const activeNodeId = hasActiveNodeId
    ? (stateObj.activeNodeId as string).trim()
    : 'local';
  const activeNodeType: 'local' | 'remote' =
    activeNodeId !== '' &&
    (stateObj.activeNodeType === 'remote' ||
      (activeNodeId !== 'local' && stateObj.activeNodeType !== 'local'))
      ? 'remote'
      : 'local';
  const activeNodeName =
    typeof stateObj.activeNodeName === 'string' && stateObj.activeNodeName.trim()
      ? stateObj.activeNodeName.trim()
      : activeNodeId === ''
        ? '未选择节点'
        : activeNodeType === 'local'
          ? '本地节点'
          : remoteNodes.find((item) => item.id === activeNodeId)?.name || activeNodeId;
  const activeNodeAvailable =
    typeof stateObj.activeNodeAvailable === 'boolean'
      ? stateObj.activeNodeAvailable
      : activeNodeId === ''
        ? false
        : activeNodeId === 'local'
          ? localAvailable
          : remoteNodes.some((item) => item.id === activeNodeId);
  const usageNodeScope =
    typeof stateObj.usageNodeScope === 'string' && stateObj.usageNodeScope.trim()
      ? stateObj.usageNodeScope.trim()
      : '__active__';
  const noAvailableNodes =
    typeof stateObj.noAvailableNodes === 'boolean'
      ? stateObj.noAvailableNodes
      : !localAvailable && remoteNodes.length === 0;
  const clientInstanceId =
    typeof stateObj.clientInstanceId === 'string' && stateObj.clientInstanceId.trim()
      ? stateObj.clientInstanceId.trim()
      : undefined;
  const errObj =
    top.error && typeof top.error === 'object' && !Array.isArray(top.error)
      ? (top.error as Record<string, unknown>)
      : null;
  const errorType =
    typeof errObj?.type === 'string' && errObj.type.trim()
      ? errObj.type.trim()
      : typeof top.type === 'string' && top.type.trim()
        ? top.type.trim()
        : undefined;
  const errorCode =
    typeof errObj?.code === 'string' && errObj.code.trim()
      ? errObj.code.trim()
      : typeof top.code === 'string' && top.code.trim()
        ? top.code.trim()
        : undefined;
  const errorMessage =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : typeof top.message === 'string' && top.message.trim()
        ? top.message.trim()
        : typeof top.error === 'string' && top.error.trim()
          ? top.error.trim()
          : undefined;
  return {
    ok: top.ok === true,
    ...(typeof top.savedNodeId === 'string' ? { savedNodeId: top.savedNodeId.trim() } : {}),
    ...(typeof top.activated === 'boolean' ? { activated: top.activated } : {}),
    activeNodeId,
    activeNodeName,
    activeNodeType,
    activeNodeAvailable,
    localAvailable,
    ...(typeof localNode?.accountEmail === 'string' ? { localAccountEmail: localNode.accountEmail } : {}),
    ...(localUnavailableReason ? { localUnavailableReason } : {}),
    noAvailableNodes,
    usageNodeScope,
    remoteNodes,
    ...(clientInstanceId ? { clientInstanceId } : {}),
    ...(top.ok === true
      ? {}
      : {
          ...(errorType ? { errorType } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(errorMessage ? { error: errorMessage } : {}),
        }),
  };
}

export function normalizeAcpNodeTestResponse(value: unknown): AcpNodeTestResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      reachable: false,
      errorCode: 'REMOTE_NODE_UNREACHABLE',
      error: '无法连接运行节点。',
    };
  }
  const raw = value as Record<string, unknown>;
  const health =
    raw.health && typeof raw.health === 'object' && !Array.isArray(raw.health)
      ? (raw.health as Record<string, unknown>)
      : null;
  const details =
    raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details)
      ? (raw.details as Record<string, unknown>)
      : null;
  const ok = raw.ok === true;
  const reachable = typeof raw.reachable === 'boolean' ? raw.reachable : ok;
  const latencyRaw = Number(raw.latencyMs);
  const latencyMs = Number.isFinite(latencyRaw) && latencyRaw >= 0 ? Math.trunc(latencyRaw) : undefined;
  const protocolVersionRaw = Number(raw.protocolVersion ?? health?.protocolVersion ?? details?.remoteProtocol);
  const protocolVersion = Number.isFinite(protocolVersionRaw) && protocolVersionRaw > 0
    ? Math.trunc(protocolVersionRaw)
    : undefined;
  const minClientProtocolRaw = Number(raw.minClientProtocol ?? health?.minClientProtocol ?? details?.minClientProtocol);
  const minClientProtocol = Number.isFinite(minClientProtocolRaw) && minClientProtocolRaw > 0
    ? Math.trunc(minClientProtocolRaw)
    : undefined;
  const localProtocolRaw = Number(raw.localProtocolVersion ?? details?.localProtocol);
  const localProtocolVersion = Number.isFinite(localProtocolRaw) && localProtocolRaw > 0
    ? Math.trunc(localProtocolRaw)
    : undefined;
  const updateMode = raw.updateMode ?? health?.updateMode;
  const platform = raw.platform ?? health?.platform;
  const bootId = raw.bootId ?? health?.bootId;
  const commit = raw.commit ?? health?.commit;
  const agyVersion = raw.agyVersion ?? health?.agyVersion;
  const agyOutdated = raw.agyOutdated ?? health?.agyOutdated;
  const pluginVersion = raw.pluginVersion ?? health?.pluginVersion;
  const nodeVersion =
    typeof raw.nodeVersion === 'string' && raw.nodeVersion.trim()
      ? raw.nodeVersion.trim()
      : typeof health?.nodeVersion === 'string' && health.nodeVersion.trim()
        ? health.nodeVersion.trim()
        : typeof details?.remoteNodeVersion === 'string' && details.remoteNodeVersion.trim()
          ? details.remoteNodeVersion.trim()
          : undefined;
  const rawAuthState = raw.authState ?? health?.authState;
  const authState: 'authenticated' | 'unauthenticated' | 'unknown' | undefined =
    rawAuthState === 'authenticated' || rawAuthState === 'unauthenticated' || rawAuthState === 'unknown'
      ? rawAuthState
      : undefined;
  const agyAvailable =
    typeof raw.agyAvailable === 'boolean'
      ? raw.agyAvailable
      : typeof health?.agyAvailable === 'boolean'
        ? health.agyAvailable
        : undefined;
  const errorCode =
    typeof raw.errorCode === 'string' && raw.errorCode.trim()
      ? raw.errorCode.trim()
      : typeof raw.code === 'string' && raw.code.trim()
        ? raw.code.trim()
        : typeof raw.error === 'string' && /^[A-Z0-9_]+$/.test(raw.error.trim())
          ? raw.error.trim()
          : undefined;
  const errorMessage =
    typeof raw.message === 'string' && raw.message.trim()
      ? raw.message.trim()
      : typeof raw.error === 'string' && raw.error.trim()
        ? raw.error.trim()
        : undefined;
  const explanation =
    typeof raw.explanation === 'string' && raw.explanation.trim()
      ? raw.explanation.trim()
      : undefined;
  return {
    ok,
    reachable,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(minClientProtocol !== undefined ? { minClientProtocol } : {}),
    ...(localProtocolVersion !== undefined ? { localProtocolVersion } : {}),
    ...(typeof pluginVersion === 'string' && pluginVersion.trim() ? { pluginVersion: pluginVersion.trim() } : {}),
    ...(nodeVersion ? { nodeVersion } : {}),
    ...(isUpdateMode(updateMode) ? { updateMode } : {}),
    ...(platform === 'linux' || platform === 'win32' || platform === 'darwin' ||
      platform === 'other' ? { platform } : {}),
    ...(typeof bootId === 'string' && bootId.trim() ? { bootId: bootId.trim() } : {}),
    ...(typeof commit === 'string' ? { commit } : {}),
    ...(typeof agyVersion === 'string' ? { agyVersion } : {}),
    ...(typeof agyOutdated === 'boolean' ? { agyOutdated } : {}),
    ...(authState ? { authState } : {}),
    ...(typeof health?.accountEmail === 'string' ? { accountEmail: health.accountEmail } : {}),
    ...(agyAvailable !== undefined ? { agyAvailable } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(explanation ? { explanation } : {}),
  };
}

/* ------------------------------------------------------------------ *
 * 诊断日志归一化（旧服务端 404 / 字段缺失一律安全降级为空列表）
 * ------------------------------------------------------------------ */

const ACP_LOG_LEVELS: readonly AcpLogLevel[] = ['debug', 'info', 'warn', 'error'];

const ACP_LOG_CATEGORIES: readonly AcpLogCategory[] = [
  'turn',
  'diff',
  'session',
  'quota',
  'auth',
  'guard',
  'error',
  'system',
];

/** 归一化日志级别：脏值一律按 `info` 收口，绝不丢弃整条日志。 */
export function normalizeAcpLogLevel(value: unknown): AcpLogLevel {
  return ACP_LOG_LEVELS.includes(value as AcpLogLevel)
    ? (value as AcpLogLevel)
    : 'info';
}

/** 归一化日志分类：脏值一律按 `system` 收口，绝不丢弃整条日志。 */
export function normalizeAcpLogCategory(value: unknown): AcpLogCategory {
  return ACP_LOG_CATEGORIES.includes(value as AcpLogCategory)
    ? (value as AcpLogCategory)
    : 'system';
}

/** 归一化脱敏参数：只保留标量，非法键值整项丢弃。 */
function normalizeAcpLogMeta(
  value: unknown,
): Record<string, string | number | boolean> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const name = String(key).trim();
    if (!name) continue;
    if (typeof raw === 'string') {
      result[name] = raw;
    } else if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      result[name] = raw;
    } else if (typeof raw === 'boolean') {
      result[name] = raw;
    } else {
      continue;
    }
    count += 1;
  }
  return count > 0 ? result : null;
}

/** 归一化单条诊断日志（id 非数字且无摘要的脏条目整条丢弃）。 */
export function normalizeAcpDiagnosticLogEntry(
  value: unknown,
  index = 0,
): AcpDiagnosticLogEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const errorCode = typeof raw.errorCode === 'string' ? raw.errorCode.trim() : '';
  const errorExplanation =
    typeof raw.errorExplanation === 'string' ? raw.errorExplanation.trim() : '';
  const rawId = Number(raw.id);
  const id = Number.isFinite(rawId) ? Math.trunc(rawId) : index + 1;
  // 既无摘要又无错误代码：渲染出来只会是一行空白，直接丢弃。
  if (!summary && !errorCode) return null;
  const meta = normalizeAcpLogMeta(raw.meta);
  return {
    id,
    ts: safeNonNegativeInt(raw.ts),
    level: normalizeAcpLogLevel(raw.level),
    category: normalizeAcpLogCategory(raw.category),
    summary,
    ...(errorCode ? { errorCode } : {}),
    ...(errorExplanation ? { errorExplanation } : {}),
    ...(meta ? { meta } : {}),
  };
}

/**
 * 归一化 `GET /ui/acp/logs` 响应。
 *
 * 旧服务端返回 404 / 空体 / 字段漂移时一律安全降级为空列表，绝不抛错，
 * 也绝不把半截脏数据渲染进面板。
 */
export function normalizeAcpLogsResponse(value: unknown): AcpLogsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, total: 0, entries: [], debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  const entries = Array.isArray(raw.entries)
    ? raw.entries
        .map((item, index) => normalizeAcpDiagnosticLogEntry(item, index))
        .filter((item): item is AcpDiagnosticLogEntry => item !== null)
    : [];
  const declaredTotal = safeNonNegativeInt(raw.total);
  return {
    // 严格布尔：只有服务端**明确**下发 true 才算成功；`ok: 'true'` / `ok: 1` /
    // 字段缺失一律收口为 false，绝不让脏值把失败响应伪装成成功。
    ok: raw.ok === true,
    total: declaredTotal || entries.length,
    entries,
    // 旧服务端没有该字段：严格按 false 处理，绝不把「未知」渲染成「已开启」。
    debugEnabled: raw.debugEnabled === true,
  };
}

/** 归一化 `POST /ui/acp/logs/clear` 响应（失败一律收口为 `ok:false`）。 */
export function normalizeAcpLogsClearResponse(value: unknown): AcpLogsClearResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, cleared: 0, debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  return {
    ok: raw.ok === true,
    cleared: safeNonNegativeInt(raw.cleared),
    debugEnabled: raw.debugEnabled === true,
  };
}

/**
 * 归一化 `POST /ui/acp/logs/debug` 响应（失败一律收口为 `ok:false`）。
 *
 * `debugEnabled` 只认严格布尔：字段缺失 / 脏值一律回落 `false`，
 * 保证前端开关永远不会因一次异常响应而显示成「已开启」。
 */
export function normalizeAcpLogsDebugResponse(value: unknown): AcpLogsDebugResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, debugEnabled: false };
  }
  const raw = value as Record<string, unknown>;
  const error = typeof raw.error === 'string' ? raw.error.trim() : '';
  return {
    ok: raw.ok === true,
    debugEnabled: raw.debugEnabled === true,
    ...(error ? { error } : {}),
  };
}

/**
 * 归一化 SSE `ACP_TURN_ERROR` 事件载荷。
 *
 * 字段缺失 / 类型漂移一律收口为空串与 0，由调用方回落到固定文案，
 * 绝不把 `undefined` 拼进用户可见的提示里。
 */
export function normalizeAcpTurnErrorEvent(value: unknown): AcpTurnErrorEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ts: 0, errorCode: '', message: '', explanation: '', httpStatus: 0 };
  }
  const raw = value as Record<string, unknown>;
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  return {
    ts: safeNonNegativeInt(raw.ts),
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode.trim() : '',
    message: typeof raw.message === 'string' ? raw.message.trim() : '',
    explanation:
      typeof raw.explanation === 'string' ? raw.explanation.trim() : '',
    httpStatus: safeNonNegativeInt(raw.httpStatus),
    ...(modelId ? { modelId } : {}),
  };
}

/**
 * 归一化 SSE `ACP_PROMPT_CHUNKED` 事件载荷（超长输入自动分片提示）。
 *
 * 字段缺失 / 类型漂移一律收口为 0 与空串，由调用方回落到固定文案，
 * 绝不把 `undefined` 拼进用户可见的提示里。
 */
export function normalizeAcpPromptChunkedEvent(raw: unknown): AcpPromptChunkedEvent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { totalBytes: 0, totalKb: 0, chunkCount: 0, mode: '', message: '', ts: 0 };
  }
  const value = raw as Record<string, unknown>;
  return {
    totalBytes: safeNonNegativeInt(value.totalBytes),
    totalKb: safeNonNegativeInt(value.totalKb),
    chunkCount: safeNonNegativeInt(value.chunkCount),
    mode: typeof value.mode === 'string' ? value.mode.trim() : '',
    message: typeof value.message === 'string' ? value.message.trim() : '',
    ts: safeNonNegativeInt(value.ts),
  };
}

/** 归一化 SSE `MODELS_UPDATED` 事件载荷。 */
export function normalizeModelsUpdatedEvent(raw: unknown): ModelsUpdatedEvent {
  const normalized = normalizeModelsResponse(raw);
  return {
    models: normalized.models,
    selectedModel: normalized.selectedModel,
    staleSelectedModel: normalized.staleSelectedModel,
    fetchedAt: safeNonNegativeInt(normalized.fetchedAt),
  };
}


/** 安全取非负整数（缺失 / 非法值一律按 0 处理，绝不抛错）。 */
function nonNegativeTokenCount(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/**
 * 归一化 ACP 用量快照（字段缺失 / 类型漂移一律按 0 收口）。
 *
 * 无可识别字段时返回 `undefined`（调用方保持旧值），显式 `null` 则在
 * `applyBindingPayload` 内被严格写入以清空旧数字。
 */
export function normalizeAcpUsageStats(
  value: unknown,
): AcpUsageStats | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const keys = [
    'inputTokens',
    'outputTokens',
    'cachedReadTokens',
    'cachedWriteTokens',
    'thoughtTokens',
    'totalTokens',
  ] as const;
  if (!keys.some((key) => key in raw)) return undefined;
  return {
    inputTokens: nonNegativeTokenCount(raw.inputTokens),
    outputTokens: nonNegativeTokenCount(raw.outputTokens),
    cachedReadTokens: nonNegativeTokenCount(raw.cachedReadTokens),
    cachedWriteTokens: nonNegativeTokenCount(raw.cachedWriteTokens),
    thoughtTokens: nonNegativeTokenCount(raw.thoughtTokens),
    totalTokens: nonNegativeTokenCount(raw.totalTokens),
  };
}

/**
 * 归一化 `GET /ui/models` 响应。
 *
 * 字段缺失 / 类型漂移时按安全值收口：`available: false` + 空模型列表，
 * 由状态栏据此退出加载态并给出可读的「暂不可用」占位，绝不抛错。
 */
export function normalizeModelsResponse(value: unknown): AgyModelsResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      available: false,
      models: [],
      selectedModel: '',
      staleSelectedModel: false,
    };
  }
  const raw = value as Record<string, unknown>;
  const models: AgyModelOption[] = [];
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) continue;
      const label =
        typeof entry.label === 'string' && entry.label.trim()
          ? entry.label.trim()
          : id;
      if (models.some((model) => model.id === id)) continue;
      models.push({ id, label });
    }
  }
  const selectedModel =
    typeof raw.selectedModel === 'string' ? raw.selectedModel.trim() : '';
  const staleFromServer = raw.staleSelectedModel === true;
  // 兼容字段漂移：显式 boolean 优先；缺失时以「是否真的下发了模型列表」判定。
  const available =
    typeof raw.available === 'boolean' ? raw.available : models.length > 0;
  return {
    ok: raw.ok === true,
    available,
    models,
    selectedModel,
    // 双保险：服务端未显式声明时也按「已保存值不在列表中」自行判定。
    staleSelectedModel:
      selectedModel.length > 0 &&
      (staleFromServer ||
        (available &&
          models.length > 0 &&
          !models.some((model) => model.id === selectedModel))),
    ...(Number.isFinite(Number(raw.fetchedAt))
      ? { fetchedAt: Math.trunc(Number(raw.fetchedAt)) }
      : {}),
    ...(typeof raw.error === 'string' && raw.error.trim()
      ? { error: raw.error.trim() }
      : {}),
  };
}

/** 按真实剩余冷却秒数格式化额度冷却提示（最少 1 秒，供状态栏 Toast 与控制台滚动倒计时共用）。 */
export function formatQuotaCooldownHint(seconds: unknown, fallbackSec = 30): string {
  const raw = Number(seconds);
  const fb = Number.isFinite(fallbackSec) && fallbackSec > 0 ? Math.max(1, Math.trunc(fallbackSec)) : 30;
  const sec = Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.ceil(raw)) : fb;
  return `${sec}秒后可再次查询`;
}
