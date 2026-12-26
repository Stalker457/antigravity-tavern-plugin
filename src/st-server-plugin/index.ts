/**
 * Antigravity Tavern Bridge —— SillyTavern 官方 Server Plugin 入口。
 *
 * 导出官方规范：`info` / `init(router)` / `exit()`。
 * 所有路由强制回环，`/prepare` 与 `/complete` 强制 `x-bridge-secret`，
 * `/v1/chat/completions` 强制 Bearer 单次令牌门禁。
 *
 * 红线：本文件绝不包含任何从酒馆反向触发 Antigravity 的代码。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGY_PLUGIN_VERSION, PLUGIN_COMMIT, MIN_RECOMMENDED_AGY_VERSION, compareSemver, isAgyVersionOutdated,
} from '../shared/version.js';
import {
  checkRemoteRepoLatest, detectUpdateMode, getUpdateState, normalizeRuntimePlatform,
  probeAgyVersion, readBuildMeta, runAgyCliUpgrade, runLocalPluginUpdate, scheduleSelfRestart, UpdateError,
} from '../shared/update-core.js';
import type { RemoteNodeAuthState, SystemUpdateStatusResponse } from '../shared/remote-node-protocol.js';
import {
  BRIDGE_MODEL,
  BRIDGE_V1_PATH,
  DEFAULT_CARD_ACTION_KEY,
  DEFAULT_UI_WAIT_TIMEOUT_MS,
  GATE_CLOSED_MESSAGE,
  BridgeCoordinator,
  buildTavernOpenUrl,
  type BridgeRequestLike,
  type BridgeResponseLike,
  type CoordinatorOptions,
  type CurrentStPresence,
} from './coordinator.js';
import {
  bridgeLog,
  bridgeUiLog,
  previewText,
  shortId,
  CALLING_GENERATE_TRACE_LIMIT_BYTES,
  sanitizeTraceBody,
} from './bridge-log.js';
import { buildChatKey } from './diff-engine.js';
import { estimatePromptTextTokens } from '../shared/token-estimator.js';
import { normalizeAcpChatKey, ledgerIdentity, splitChatIdentity } from './acp-handler.js';
import {
  AcpModeController,
  BRIDGE_CONFIG_FILE_NAME,
  createAcpModeController,
  normalizeEngineMode,
  mergeBridgeConfig,
  readBridgeConfigForMerge,
  persistAcpPreferences,
  normalizeRemoteQuotaRefresh,
  ACP_BRIDGE_MODEL,
  persistEngineMode,
  readAcpRuntimeConfig,
  resolveAcpAutoCleanOnDirty,
  resolveAcpAutoRefreshConfig,
  resolveAcpKeepAliveConfig,
  resolveAcpSessionPolicy,
  resolveCompatAssistantPrefill,
  resolveInitialEngineMode,
  validateAcpPreferencesPatch,
  checkLedgerChatExistence,
} from './acp-mode-controller.js';
import {
  buildAcpPromptsResponse,
  enrichPromptsResponseWithLedger,
  type AcpPromptFocus,
  emptyAcpPromptsResponse,
  isValidAcpSessionId,
  type AcpPromptsResponse,
} from './acp-prompt-inspector.js';
import { AcpDiagnosticLog } from './acp-diagnostic-log.js';
import {
  displayEmail,
  AcpNodeRegistry,
  AcpNodeRegistryError,
  AcpNodeRouter,
} from './acp-node-registry.js';
import { sanitizePromptSourceHints } from '../shared/protocol.js';
import { allowsRemoteWebLogin, LOCAL_NODE_ID } from '../shared/remote-node-protocol.js';

const REMOTE_NODE_AUTH_LOCAL_ONLY = 'REMOTE_NODE_AUTH_LOCAL_ONLY';
import {
  AcpPromptLayersStore,
  createAcpPromptLayersStore,
} from './acp-prompt-layers-store.js';
import {
  HEADLESS_CLI_APP_DATA_DIR,
  LEGACY_ACP_GEMINI_DIR,
  hasAgyAuthFile,
  isSameFilesystemPath,
  resolveAcpCliDirConfig,
  resolveAcpGeminiRootDir,
  resolveDefaultAcpAppDataDirName,
  syncWorkspaceAgentsMd,
} from '../acp-driver/index.js';
import type {
  AgyModelsResponse,
  BridgeEngineMode,
  OfficialQuotaSnapshot,
  PendingCardActionKind,
  PendingCardActionSource,
  StatusUpdatePayload,
} from '../shared/protocol.js';
import type {
  ConversationSummaryItem,
  ConversationTitleInfo,
} from '../shared/agy-conversation-api.js';
import {
  createAgyModelsSwrCache,
  fetchAvailableAgyModels,
  normalizeAgyModelId,
  type AgyModelsSwrCache,
} from '../shared/agy-models.js';
import {
  readBridgeSecretMeta,
  restoreUserApiKey,
  syncBridgeApiKey,
} from './secrets-writer.js';
import {
  createAcpUsageLedger,
  execOfficialQuotaCli,
  type ExecOfficialQuotaCliOptions,
  isLedgerChatRef,
  isLedgerLegacyLabel,
  normalizeUsagePeriod,
  OFFICIAL_QUOTA_AUTO_COOLDOWN_MS,
  type AcpQuotaRefreshResponse,
  type AcpUsageDashboardResponse,
  type AcpUsageLedger,
} from './acp-usage-ledger.js';
import {
  ACP_AUTH_MESSAGES,
  extractAuthUrl,
  createAcpAuthManager,
  type AcpAuthChangedOutcome,
  type AcpAuthManager,
} from './acp-auth-manager.js';
import {
  isV1LoopbackExplicitlyDisabled,
  isV1LoopbackExplicitlyEnabled,
  resolveV1LoopbackPortFromEnv,
  startV1LoopbackServer,
  type V1LoopbackHandle,
} from './v1-loopback-server.js';

/** 供 Hook / 测试复用的独立酒馆窗口 URL 构造器（永远使用 hash）。 */
export { buildTavernOpenUrl };

/** 官方插件清单（字段必须齐全）。 */
export const info = {
  id: 'agy-tavern-bridge',
  name: 'Antigravity Tavern Bridge',
  description:
    'Local token-gated one-way bridge between Antigravity Hooks and SillyTavern.',
};

const PLUGIN_ID = 'antigravity-tavern-plugin';
const PLUGIN_VERSION = AGY_PLUGIN_VERSION;

/**
 * 对外暴露的桥接插件版本号（`GET /health` / `GET /ui/acp/status` 与暂停 / 恢复
 * 回执共用，前端「扩展程序」菜单直接展示）。
 *
 * 与内部历史常量 {@link PLUGIN_VERSION} 同值：后者保持原样（既有单测对它零感知），
 * 对外契约单独具名，避免两个用途互相牵制；均由构建期从 `package.json#version` 单点注入。
 */
export const BRIDGE_PLUGIN_VERSION = AGY_PLUGIN_VERSION;

/** Launcher 本机回环代理端点：官方对话标题读写（唯一合法通道）。 */
const LAUNCHER_CONVERSATION_TITLE_PATH = '/_launcher/conversation-title';

/** Launcher 本机回环代理端点：新建会话可选模型列表。 */
const LAUNCHER_MODELS_PATH = '/_launcher/models';

/** 标题读写的短超时：绝不阻塞心跳 / 状态广播。 */
const LAUNCHER_TITLE_TIMEOUT_MS = 1_500;

/** 模型列表拉取超时（需容纳一次 `agy models` 子进程，故比标题宽松）。 */
const LAUNCHER_MODELS_TIMEOUT_MS = 26_000;

/** 无桌面 Launcher 时本机直连 CLI 的模型列表 SWR 后台刷新周期（10 分钟；到期后 0ms 返回旧缓存并后台静默更新）。 */
const LOCAL_AGY_MODELS_CACHE_TTL_MS = 600_000;

/**
 * 本插件 JSON 请求体上限（Step 12B：20MB）。
 *
 * 真实酒馆的巨型预设 + 世界书 + 数据库召回 + 长对话可能远超 Express 默认
 * 100KB；该上限同时对 ST 全局已解析的 `req.body` 与原始流式读取生效。
 * Server Plugin 严禁引入第三方包，因此这里只使用 Node 原生流。
 */
export const MAX_JSON_BODY_BYTES = 20 * 1024 * 1024;

/**
 * 环回 `/v1` 监听器的请求体上限（50MB）。
 *
 * 酒馆 prompt（巨型预设 + 世界书 + 数据库召回）可达数 MB，因此比 Express 层的
 * 20MB 更宽松；超限一律 413 JSON，非法 JSON 一律 400 JSON。
 */
export const V1_LOOPBACK_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** 最小 Express Router 形状。 */
interface RouterLike {
  use(handler: (req: any, res: any, next: () => void) => void): void;
  get(path: string, handler: (req: any, res: any) => void): void;
  post(path: string, handler: (req: any, res: any) => void): void;
  put?(path: string, handler: (req: any, res: any) => void): void;
  delete?(path: string, handler: (req: any, res: any) => void): void;
}

let coordinator: LeaderAwareBridgeCoordinator | null = null;
let bridgeSecret = '';

/**
 * 网页端「暂停 / 恢复」的模块级暂停态（`POST /ui/acp/pause` 与 `/resume`）。
 *
 * 语义：
 * 1. `init()` 时从 `<PLUGIN_DATA>/bridge-config.json` 的 `acpPaused` 恢复初值；
 * 2. 暂停期间 `/v1/chat/completions` 直接 503 `bridge_paused`，**绝不**重新拉起
 *    `agy acp --stdio` 子进程；
 * 3. 只影响生成链路：登录态、用量账本、会话文件一律原样保留。
 */
let bridgePaused = false;
/** 当前 secrets.json 中 bridge 条目的稳定 UUID（内存缓存，exit 时清空）。 */
let bridgeSecretId = '';

/* ------------------------------------------------------------------ *
 * 引擎模式运行时状态（洁净双支路）
 * ------------------------------------------------------------------ */

/**
 * 当前生效的引擎模式。
 *
 * `init()` 之前 / `exit()` 之后固定为 `'safe'`（未初始化态）；`init()` 内由
 * `resolveInitialEngineMode()` 解析：`AGY_TAVERN_ENGINE_MODE` →
 * `bridge-config.json.engineMode` → **缺省 `'acp'`**（P1-1）。
 */
let activeMode: BridgeEngineMode = 'safe';

/**
 * 独立的 ACP 模式控制器。
 *
 * - `null`：安全模式（或尚未执行 `safe → acp` 热切换）；
 * - 非空：ACP 模式，且 `activeMode === 'acp'` 恒成立。
 *
 * 该实例**完全独立**于 {@link coordinator}：拥有自己的 `AcpSessionManager`、
 * `AcpChatEngine` 与 SSE 客户端池，绝不与安全模式状态机共享任何内存。
 */
let acpController: AcpModeController | null = null;

/** 本次进程的插件数据目录（`init` 时解析，供模式持久化与懒创建控制器使用）。 */
let pluginDataDirRef = '';

/**
 * 三层提示词编排存储单例（安全 / ACP 双模式共享同一实例）。
 *
 * - 安全模式：只读 / 只落盘，绝不构造任何 ACP 对象；
 * - ACP 模式：同一实例注入 `AcpModeController`，运行期联动与持久化完全同源；
 * - `exit()` 时复位，重跑 `init()` 的进程绝不携带上一轮内存缓存。
 */
let promptLayersStoreRef: AcpPromptLayersStore | null = null;

/**
 * 取当前进程的三层提示词编排存储（懒创建，首次加载自动迁移旧保活）。
 *
 * 目录切换（单测重跑 init）时自动重建；同一目录恒复用同一实例。
 */
function getPromptLayersStore(): AcpPromptLayersStore {
  const dir = pluginDataDirRef;
  if (promptLayersStoreRef && promptLayersStoreRef.getPluginDataDir() === dir) {
    return promptLayersStoreRef;
  }
  promptLayersStoreRef = createAcpPromptLayersStore({
    pluginDataDir: dir,
    logger: (level, message) => bridgeLog('prompt-layers[' + level + '] ' + message),
  });
  return promptLayersStoreRef;
}

/**
 * 本地用量账本单例（**安全模式与 ACP 模式共享同一份持久化账本**）。
 *
 * 红线：账本绝不注册任何定时器；官方额度只会在用户显式点击
 * `POST /ui/acp/quota/refresh` 时按需拉取一次（账本内部冷却去重）。
 */
let usageLedgerRef: AcpUsageLedger | null = null;

/** ACP 内存环形诊断日志（纯内存、上限 200 条、严格脱敏、绝不落盘）。 */
const acpDiagnosticLog = new AcpDiagnosticLog();

function recordQuotaRefresh(refreshed: AcpQuotaRefreshResponse, nodeId?: string): void {
  const available = refreshed.quota?.available === true;
  const pools = refreshed.quota?.pools?.length ?? 0;
  const meta = { available, pools, ...(nodeId ? { nodeId } : {}) };
  if (refreshed.cooldown === true) {
    acpDiagnosticLog.record({ level: 'info', category: 'quota', summary: '冷却期返回缓存快照', meta });
  } else if (refreshed.ok === true && refreshed.refreshed === true && available) {
    acpDiagnosticLog.record({ level: 'info', category: 'quota', summary: '已刷新官方剩余额度', meta });
  } else {
    acpDiagnosticLog.record({
      level: 'warn', category: 'quota', summary: '官方剩余额度查询失败或暂无可用数据',
      errorCode: String(refreshed.quota?.error ?? '').trim() || 'ACP_QUOTA_UNAVAILABLE',
      meta,
    });
  }
}

/**
 * 官方网页登录控制器单例（双模式通用：安全模式下同样可读可改备注）。
 *
 * 红线：该控制器只负责「官方 agy acp --login」网页登录与账号展示标签，
 * 绝不读取 / 解析任何凭据文件，也绝不把授权码写盘 / 写日志 / 回显。
 */
let authManagerRef: AcpAuthManager | null = null;
/** 运行节点注册表单例（跨 Safe / ACP 模式共享，exit() 时复位）。 */
let nodeRegistryRef: AcpNodeRegistry | null = null;
/** 独立运行节点路由器（仅在 ACP 控制器未启用时兜底，用于节点测试/切换/远端额度刷新）。 */
let nodeRouterRef: AcpNodeRouter | null = null;
/** 单测专用：覆盖本机 agy 可用性探测函数（生产恒为 null）。 */
let localAgyProbeOverride: (() => boolean) | null = null;

/** 最近一次成功重启的触发时间（3 秒防重复触发节流）。 */
let lastRestartTriggeredAt = 0;

function dockerRemoteOnly(): boolean {
  return process.env.AGY_TAVERN_DOCKER_REMOTE_ONLY === '1';
}

function serviceManager(dir: string) {
  if (process.env.AGY_TAVERN_DOCKER === '1' && process.env.AGY_TAVERN_DOCKER_RESTARTABLE === '0') return null;
  if (canRestartLocalService(dir)) return 'launcher';
  if (process.env.AGY_TAVERN_DOCKER === '1') return 'docker';
  if (process.platform === 'linux' && process.env.INVOCATION_ID) return 'systemd';
  return null;
}

/** 重启触发的去重窗口（毫秒）。 */
const RESTART_SERVICE_THROTTLE_MS = 3_000;

/** Launcher 重启端点的请求超时（毫秒）。 */
const LAUNCHER_RELOAD_TIMEOUT_MS = 5_000;

/** 本机 Launcher 的重启路径。 */
const LAUNCHER_RELOAD_PATH = '/_launcher/reload-st';

/** 本机 Launcher 的局域网访问开关路径。 */
const LAUNCHER_LAN_ACCESS_PATH = '/_launcher/lan-access';

/** Launcher 局域网配置读写超时（毫秒）。 */
const LAUNCHER_LAN_ACCESS_TIMEOUT_MS = 5_000;

/** `POST /ui/acp/auth/submit` 请求体中的授权码字段名。 */
const ACP_AUTH_CODE_KEY = 'code';

/**
 * 可覆写的 Launcher 依赖（仅测试挂钩使用）。
 *
 * 生产默认恒为真实实现：这里只是把「解析端口」与「触发重启」抽成可替换的函数，
 * 便于单测在不启动真实 Launcher 的前提下验证成功 / 降级两条路径。
 */
let launcherPortOverride: number | null = null;
let launcherReloadOverride:
  | ((port: number, extra: Record<string, unknown>) => Promise<Record<string, unknown>>)
  | null = null;

/**
 * 可覆写的账号邮箱探测器（仅测试挂钩）。
 *
 * 生产恒为 `null`（走真实 PTY 探测）。单测注入一个「慢探测」桩即可在不拉起任何
 * 真实子进程的前提下，证明只读端点绝不阻塞等待探测完成。
 */
let accountProbeOverride: (() => Promise<string>) | null = null;

/**
 * 可覆写的模型列表代理（仅测试挂钩）。
 *
 * 生产恒为 `null`（真实 Launcher 回环代理 / 本机 `agy models`）。单测注入一个
 * 「如实失败」的桩即可验证错误脱敏，而无需真的去 spawn 任何 CLI。
 */
let modelsFetchOverride:
  | ((options: { refresh?: boolean }) => Promise<AgyModelsResponse | null>)
  | null = null;

/**
 * 仅回环的 `/v1` 监听器实例（#10）。
 *
 * 只有它真正处于 listening 状态时，`bridgeV1Url` 才会指向它；否则一律回落到
 * 既有「ST 自身端口 + 插件路由」口径（历史单测与真实 CSRF 关闭场景零回归）。
 */
let v1LoopbackRef: V1LoopbackHandle | null = null;

/** 单测挂钩：强制覆写 `bridgeV1Url` 的端口来源（`null` = 走真实运行时）。 */
let v1PortOverride: number | null = null;

/** 单测挂钩：强制覆写「当前是否已确认登录」（`null` = 走真实判定）。 */
let authenticatedOverride: boolean | null = null;

/** 每次查询重新解析 ACP 目录。桌面端共享系统凭据时沿用官方 CLI 默认参数。 */
export function resolveStLocalUsageCliOptions(
  pluginDataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ExecOfficialQuotaCliOptions | undefined {
  const cliDir = resolveAcpCliDirConfig({
    appDataDir: readAcpRuntimeConfig(pluginDataDir).acpAppDataDir, env, platform,
  });
  const root = resolveAcpGeminiRootDir({ geminiDir: cliDir.geminiDir, env, platform });
  const appDataDir = cliDir.appDataDir ?? resolveDefaultAcpAppDataDirName(undefined, platform, root.rootPath);
  const fullPath = path.resolve(root.rootPath, appDataDir);
  const legacy = resolveAcpGeminiRootDir({ geminiDir: LEGACY_ACP_GEMINI_DIR, env, platform });
  if (isSameFilesystemPath(fullPath, path.join(legacy.rootPath, HEADLESS_CLI_APP_DATA_DIR), platform)) {
    return undefined;
  }
  if (!cliDir.appDataDir && platform !== 'linux' && !hasAgyAuthFile(fullPath, platform)) return undefined;
  return { appDataDir, ...(!root.isLegacy && root.rootPath ? { geminiDir: root.rootPath } : {}) };
}

/**
 * 获取（或懒创建）跨模式共享的账本单例。
 *
 * @returns 账本实例（未初始化 / 构造失败时返回 `null`，绝不抛错）。
 */
function ensureUsageLedger(): AcpUsageLedger | null {
  if (usageLedgerRef) return usageLedgerRef;
  const dir = String(pluginDataDirRef ?? '').trim();
  if (!dir) return null;
  try {
    usageLedgerRef = createAcpUsageLedger({
      dataDir: dir,
      logger: (message: string) => bridgeLog('acp-usage ' + String(message ?? '')),
      // 单测 / 显式禁用环境：绝不拉起真实 `agy -p "/usage"` 子进程，额度查询
      // 如实收敛为脱敏失败（随后的「疑似外部退登」账号探测同样被禁用环境
      // 短路成空串 —— 全程零真实子进程）。
      execUsageCli: isAcpDisabledByEnv() ? unavailableUsageCli : () => {
        const options = resolveStLocalUsageCliOptions(dir);
        return options ? execOfficialQuotaCli(options) : execOfficialQuotaCli();
      },
    });
    return usageLedgerRef;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp usage ledger init failed: ' + previewText(message));
    usageLedgerRef = null;
    return null;
  }
}

/**
 * 单测 / 显式禁用环境下的登录子进程工厂：恒抛错，绝不拉起真实 CLI。
 *
 * `AcpAuthManager` 对每个候选命令都做了 try/catch 平滑降级，因此该桩会让
 * 登录流程如实收敛为「未找到官方 CLI」的脱敏错误，而绝不会真的 spawn。
 */
const unavailableLoginSpawn = (() => {
  throw new Error('acp login spawn disabled by env');
}) as unknown as never;

/**
 * 单测 / 显式禁用环境下的官方额度 CLI 执行器：恒抛错，绝不拉起真实子进程。
 *
 * 账本对执行器异常做了完整兜底（只更新脱敏错误码，绝不覆盖既有缓存），
 * 因此该桩只会让额度刷新如实收敛为「不可用」，绝不会真的 spawn。
 */
const unavailableUsageCli = (): Promise<string> =>
  Promise.reject(new Error('official quota cli disabled by env'));

/**
 * 获取（或懒创建）官方网页登录控制器单例。
 *
 * 红线：
 * - 构造绝不拉起任何子进程、绝不读取任何凭据文件；
 * - 只有显式 `POST /ui/acp/auth/start` 才会拉起一次 `agy acp --login`。
 *
 * @returns 控制器实例（未初始化 / 构造失败时返回 `null`，绝不抛错）。
 */
function ensureAuthManager(): AcpAuthManager | null {
  if (authManagerRef) return authManagerRef;
  const dir = String(pluginDataDirRef ?? '').trim();
  if (!dir) return null;
  try {
    authManagerRef = createAcpAuthManager({
      pluginDataDir: dir,
      logger: (message: string) => bridgeLog('acp-auth ' + String(message ?? '')),
      // 登录成功 / 手动重连：回收旧子进程 + 强刷一次官方额度。
      onAuthChanged: () => handleAuthChanged(),
      // 退出登录成功：立即清空本机模型/额度缓存 + 回收旧子进程 + 广播未登录。
      onLoggedOut: () => handleLocalLoggedOut(),
      getQuotaSnapshot: () => currentQuotaSnapshot(),
      // 单测 / 显式禁用环境：登录子进程工厂恒抛错 → 控制器如实降级为
      // 「未找到官方 CLI」，**绝不**在测试进程里拉起真实 agy acp --login。
      ...(isAcpDisabledByEnv() ? { spawnLogin: unavailableLoginSpawn } : {}),
      // 单测挂钩：注入后**绝不**拉起真实子进程，可完全隔离地验证「不阻塞」契约。
      ...(accountProbeOverride ? { probeAccountEmail: accountProbeOverride } : {}),
      // #8：模型列表可用同样是「已登录」的强证据（只读、零副作用）。
      hasAvailableModels: () => hasCachedAvailableModels(),
    });
    return authManagerRef;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp auth manager init failed: ' + previewText(message));
    authManagerRef = null;
    return null;
  }
}

/**
 * 最近一次成功拉取到的模型列表是否真实可用（#8 只读回读，零副作用）。
 *
 * 只认 `index.ts` 自己的 10 分钟内存缓存：**绝不**在此触发任何 CLI / 网络调用。
 */
let cachedModelsSnapshot: AgyModelsResponse | null = null;
/** 本机磁盘持久化 + Stale-While-Revalidate 模型缓存控制器（exit() 时释放）。 */
let localModelsSwrRef: AgyModelsSwrCache | null = null;
/** 本机模型缓存代际号：登出 / 换号递增，防止在途旧请求把旧账号模型回写进缓存。 */
let localModelCacheGeneration = 0;
/** 本机退出登录进行中门禁：阻止登出关键窗口内开启新的本机生成回合。 */
let localAuthMutating = false;

/** 清空本机全部 4 层模型缓存（内存快照 + SWR 内存/磁盘 + Coordinator）。 */
function invalidateLocalModelCaches(): void {
  localModelCacheGeneration += 1;
  cachedModelsSnapshot = null;
  try {
    localModelsSwrRef?.clear();
  } catch {
    // 清理异常绝不影响主流程。
  }
  try {
    coordinator?.clearModelsCache();
  } catch {
    // 同上。
  }
}

function hasCachedAvailableModels(): boolean {
  const cached = cachedModelsSnapshot;
  if (!cached) return false;
  return cached.available === true && Array.isArray(cached.models) && cached.models.length > 0;
}

/**
 * 组装「当前真实生效的 Bridge `/v1` 基础 URL」（#10）。
 *
 * 唯一真相源是 {@link resolveEffectiveV1Port}：环回 `/v1` 监听器就绪时它是
 * 那个端口，否则回落到 ST 自身端口；两者都拿不到时返回空串（前端忽略该字段）。
 */
function resolveBridgeV1UrlForUi(): string {
  try {
    const port = resolveEffectiveV1Port(0);
    if (!(port > 0)) return '';
    return 'http://127.0.0.1:' + String(port) + BRIDGE_V1_PATH;
  } catch {
    return '';
  }
}

/** 只读当前官方额度快照（账本缺失时返回 `null`，绝不抛错）。 */
function currentQuotaSnapshot(): OfficialQuotaSnapshot | null {
  try {
    const ledger = ensureUsageLedger();
    if (ledger) return ledger.getQuotaSnapshot();
  } catch {
    // 账本读取失败时静默降级：状态响应只是不带额度快照。
  }
  return null;
}

/**
 * 官方网页登录成功 / 手动重连后的统一收口。
 *
 * 时序（严格）：
 * 1. ACP 分支活跃 → 回收并重连后台 `agy acp --stdio` 子进程（绝不销毁控制器）；
 * 2. 当前仍启用本机时强刷一次官方额度（`bypassCooldown: true`），让新号秒级生效；
 * 3. 把最新额度快照回传给登录控制器，由其带回 `/ui/acp/auth/*` 响应。
 *
 * 任何异常只记脱敏日志：登录本身已成功，绝不因重连 / 刷新失败而回滚。
 */
async function handleAuthChanged(): Promise<AcpAuthChangedOutcome> {
  // 换号 / 重连前先清空旧账号模型与额度缓存，防止新号在额度刷新失败时继承旧号残留。
  invalidateLocalModelCaches();
  try {
    ensureUsageLedger()?.clearQuotaSnapshot();
  } catch {
    // 清理失败绝不影响后续重连。
  }
  let reconnected = false;
  if (isAcpBranchActive()) {
    try {
      reconnected = await acpController!.reconnectLocalAcp();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bridgeLog('acp reconnect failed: ' + previewText(message));
    }
  }
  if (!canUseLocalAgy()) return { reconnected, quota: null };
  let quota: OfficialQuotaSnapshot | null = null;
  try {
    const ledger = ensureUsageLedger();
    if (ledger) {
      // 强刷官方额度：**仅登录成功 / 人类显式点击重连**才会走到这里，
      // 且本次绕过 60s 冷却 —— 新号额度必须秒级出现在响应里。
      if (isAcpDisabledByEnv()) {
        // 单测 / 显式禁用环境：绝不拉起任何真实额度 CLI，只回缓存快照。
        quota = ledger.getQuotaSnapshot();
      } else {
        const result = await ledger.refreshOfficialQuota({ bypassCooldown: true });
        quota = result.quota;
        if (result.refreshed && quota.available && canUseLocalAgy() && isAcpBranchActive()) {
          acpController?.broadcastStatus();
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('official quota refresh after login failed: ' + previewText(message));
  }
  if (!canUseLocalAgy()) return { reconnected, quota: null };
  if (!quota) quota = currentQuotaSnapshot();
  return { reconnected, quota };
}

/**
 * 本机退出登录成功后的统一收口：
 * 1. 立即同步清空 4 层模型缓存与官方额度快照（绝不清空历史 Token 账本）；
 * 2. 仅回收本机 `agy acp --stdio` 子进程（不影响已切换的远端节点）；
 * 3. 若本机仍为当前活跃节点，向所有在线前端广播未登录状态。
 */
async function handleLocalLoggedOut(): Promise<void> {
  invalidateLocalModelCaches();
  try {
    ensureUsageLedger()?.clearQuotaSnapshot();
  } catch {
    // 清理失败绝不掩盖官方登出成功。
  }
  if (isAcpBranchActive()) {
    try {
      await acpController!.reconnectLocalAcp();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bridgeLog('acp reconnect after logout failed: ' + previewText(message));
    }
    if (!getActiveRemoteNodeInfo()) {
      try {
        acpController!.broadcastStatus();
      } catch {
        // 忽略广播异常。
      }
    }
  }
}

/**
 * 是否禁用真实 ACP 子进程（单测 / 无子进程环境）。
 *
 * 兼容仓库既有的 esbuild + `node --test` 打包链路（产物名形如 `*.test.mjs`）：
 * 单元测试进程**永远**不允许拉起真实 `agy acp` 子进程，避免污染宿主并挂起测试。
 */
const underUnitTest =
  /\.test\.(mjs|js|cjs|ts)$/i.test(String(process.argv[1] ?? '')) ||
  process.env.VITEST === 'true' ||
  !!process.env.VITEST_POOL_ID ||
  !!process.env.VITEST_WORKER_ID;

/**
 * ACP 子进程是否被显式禁用（`AGY_TAVERN_ACP_DISABLE=1` 或单测环境）。
 *
 * 显式 `'0'` 是唯一能让单测进程验证完整热切换链路的逃生舱（生产不会设置
 * 该变量）；它仍然只构造纯内存的 `AcpSessionManager`，绝不主动拉起子进程。
 */
function isAcpDisabledByEnv(): boolean {
  const raw = String(process.env.AGY_TAVERN_ACP_DISABLE ?? '').trim();
  if (raw === '1') return true;
  if (raw === '0') return false;
  return underUnitTest;
}

/** 是否处于 ACP 分支（`activeMode === 'acp'` 且控制器已就绪）。 */
function isAcpBranchActive(): boolean {
  return activeMode === 'acp' && acpController !== null;
}

/**
 * 获取（或懒创建）运行节点注册表单例。
 *
 * 自动把所有远端节点密钥注册进 `acpDiagnosticLog` 动态脱敏器，
 * 保证任何错误日志/状态响应绝不泄露明文密钥。
 */
function ensureNodeRegistry(): AcpNodeRegistry | null {
  if (nodeRegistryRef) return nodeRegistryRef;
  const dir = String(pluginDataDirRef ?? '').trim();
  if (!dir) return null;
  try {
    nodeRegistryRef = new AcpNodeRegistry({
      acpCommand: readAcpRuntimeConfig(dir).acpCommand,
      dataDir: dir,
      probeLocalAgy: dockerRemoteOnly() ? () => false :
        localAgyProbeOverride ?? (isAcpDisabledByEnv() ? () => false : undefined),
      onSecretsChanged: (secrets) => {
        for (const s of secrets) {
          acpDiagnosticLog.registerRedactedLiteral(s);
        }
      },
    });
    for (const secret of nodeRegistryRef.getAllSecrets()) {
      acpDiagnosticLog.registerRedactedLiteral(secret);
    }
    return nodeRegistryRef;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp node registry init failed: ' + previewText(message));
    nodeRegistryRef = null;
    return null;
  }
}

/**
 * 获取当前活跃的运行节点路由器：
 * - ACP 控制器已就绪时直接复用其持有的路由器（共享连接缓存与忙碌状态）；
 * - 否则懒建独立路由器，保证 Safe Mode 或测试环境下 `/ui/acp/nodes/*` 完整可用。
 */
function ensureNodeRouter(): AcpNodeRouter | null {
  const controllerRouter = acpController?.getNodeRouter() ?? null;
  if (controllerRouter) return controllerRouter;
  if (nodeRouterRef) return nodeRouterRef;
  const registry = ensureNodeRegistry();
  if (!registry) return null;
  nodeRouterRef = new AcpNodeRouter({
    registry,
    localManager: null,
    logger: (level, message) => bridgeLog('acp-node[' + level + '] ' + message),
  });
  return nodeRouterRef;
}

/** 若当前活跃运行节点为远端节点，返回其公开元信息；否则返回 null。 */
function getActiveRemoteNodeInfo(): { id: string; name: string; type: 'remote' } | null {
  const registry = ensureNodeRegistry();
  if (!registry) return null;
  const active = registry.getActiveNodeInfo();
  if (active.type === 'remote') {
    return { id: active.id, name: active.name, type: 'remote' };
  }
  return null;
}

function canUseLocalAgy(): boolean {
  return !dockerRemoteOnly() && nodeRegistryRef?.getActiveNodeId() === LOCAL_NODE_ID &&
    nodeRegistryRef.isLocalAgyAvailable();
}

/** 单测专用：注入本机 agy 可用性探测桩，避免测试进程探测真实宿主机命令。 */
export function setLocalAgyProbeOverrideForTesting(probe: (() => boolean) | null): void {
  localAgyProbeOverride = typeof probe === 'function' ? probe : null;
}

/**
 * 懒创建 ACP 控制器（`safe → acp` 热切换的唯一装配入口）。
 *
 * 模型继承由 `createAcpModeController` 统一完成：`acp-sessions.json` 尚不存在时
 * 从 `bridge-state.json` 的 `selectedModel` 继承用户原有已选模型。
 *
 * @returns 是否成功就绪（子进程被禁用 / 装配失败时返回 false）。
 */
function ensureAcpController(): boolean {
  if (acpController) return true;
  if (isAcpDisabledByEnv()) {
    bridgeLog('acp controller skipped reason=disabled_by_env');
    return false;
  }
  try {
    const nodeRegistry = ensureNodeRegistry();
    if (!nodeRegistry) return false;
    // 账本跨模式共享同一实例：切回安全模式后仍能读到历史账本。
    const usageLedger = ensureUsageLedger();
    // ACP 数据目录与 AcpSessionManager 使用完全同一个来源（bridge-config.json 的
    // acpAppDataDir）：提示词检视器据此只读解析 transcript_full.jsonl。
    const acpAppDataDir = readAcpRuntimeConfig(pluginDataDirRef).acpAppDataDir ?? '';
    acpController = createAcpModeController(pluginDataDirRef, {
      getAccountSnapshot: () => buildAccountSnapshotFields(),
      logger: (level, message) => bridgeLog('acp[' + level + '] ' + message),
      canRestartService: () => !!serviceManager(pluginDataDirRef),
      resolveBridgeSecretId: () => bridgeSecretId,
      // 建档能力始终以安全模式既有判定为准，绝不让 ACP 模式谎报能力。
      canCreateConversation: () =>
        coordinator?.hasCreateConversationCapability() === true,
      // 兼容预填：缺省从 bridge-config.json 读取（缺省 false = 100% 旧行为）。
      compatAssistantPrefill: resolveCompatAssistantPrefill(pluginDataDirRef),
      // Batch 2：会话保鲜策略与长对话保活配置（缺省 sticky / off = 100% 旧行为）。
      //
      // 方案 1A：`acpKeepAlive` 仅作为旧控制中心的兼容回执 / 空尾部兜底保留；
      // 注入 `promptLayersStore` 后，尾部提醒与完整预设重灌的唯一真相源是
      // `acp-prompt-layers.json` 的 `tail.mode` / `tail.includeFullPreset`
      //（旧 `full_preset` 已在存储首次加载时无损迁移）。
      acpSessionPolicy: resolveAcpSessionPolicy(pluginDataDirRef),
      acpAutoCleanOnDirty: resolveAcpAutoCleanOnDirty(pluginDataDirRef),
      acpAutoRefresh: resolveAcpAutoRefreshConfig(pluginDataDirRef),
      acpKeepAlive: resolveAcpKeepAliveConfig(pluginDataDirRef),
      // 三层提示词编排：与安全模式 /ui 路由共享同一存储实例（唯一真相源）。
      promptLayersStore: getPromptLayersStore(),
      diagnosticLog: acpDiagnosticLog,
      // 运行节点注册表：跨模式与 /ui/acp/nodes* 共享同一实例。
      nodeRegistry,
      ...(localAgyProbeOverride ? { probeLocalAgy: localAgyProbeOverride } : {}),
      // #10：环回 `/v1` 监听器就绪后，ACP 的 `/ui/config` 同样指向它。
      resolveV1Port: (fallbackPort: number) => resolveEffectiveV1Port(fallbackPort),
      // 登录掉线联动：对话遇到 401 / -32000 登录失效时，立刻清空磁盘与内存账号缓存并广播最新状态。
      onAuthInvalidated: () => {
        try {
          const remote = getActiveRemoteNodeInfo();
          if (remote) {
            ensureNodeRegistry()?.rememberAccount(remote.id, '', 'unauthenticated');
            acpController?.broadcastStatus();
            return;
          }
          const cleared = authManagerRef?.invalidateAuthCache() === true;
          if (cleared) acpController?.broadcastStatus();
        } catch {
          // 联动清理异常绝不阻断主链路。
        }
      },
      ...(acpAppDataDir ? { acpAppDataDir } : {}),
      ...(usageLedger ? { usageLedger } : {}),
    });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp controller init failed: ' + previewText(message));
    acpController = null;
    return false;
  }
}

/**
 * 销毁 ACP 控制器：立即 `dispose()` 关闭 `agy acp` 子进程与 ACP SSE 连接。
 *
 * 幂等，且异常一律吞掉（退出 / 热切换路径绝不抛错）。
 */
async function disposeAcpController(): Promise<void> {
  const controller = acpController;
  acpController = null;
  if (!controller) return;
  try {
    await controller.dispose();
  } catch {
    // 销毁失败绝不阻断模式切换。
  }
}

/* ------------------------------------------------------------------ *
 * 路径与环境解析
 * ------------------------------------------------------------------ */

/**
 * 解析唯一共享数据根目录（与 Hooks / Launcher 完全一致）。
 *
 * 显式路径优先。安装登记文件和空目录不能遮蔽旧 CLI 的运行状态。
 */
export function resolvePluginDataDir(home = os.homedir(), env = process.env): string {
  const injected = env.AGY_TAVERN_PLUGIN_DATA?.trim() || env.PLUGIN_DATA?.trim();
  if (injected) return path.resolve(injected);
  const root = (name: string) => path.join(home, '.gemini', name, 'plugin_data', PLUGIN_ID);
  const desktop = root('antigravity');
  const cli = root('antigravity-cli');
  const hasRuntime = (dir: string) =>
    [BRIDGE_CONFIG_FILE_NAME, 'acp-nodes.json', 'runtime.json'].some(file => {
      try {
        return fs.statSync(path.join(dir, file)).isFile();
      } catch {
        return false;
      }
    });
  return !hasRuntime(desktop) && hasRuntime(cli) ? cli : desktop;
}

/* ------------------------------------------------------------------ *
 * ACP 引擎模式判定（唯一真相源：acp-mode-controller.ts）
 * ------------------------------------------------------------------ */

/**
 * 解析真实运行时的引擎模式（兼容导出，等价于 {@link resolveInitialEngineMode}）。
 *
 * 优先级：`AGY_TAVERN_ENGINE_MODE` → `bridge-config.json.engineMode` →
 * **缺省 `'acp'`**（P1-1：ACP 是默认形态，显式 `'safe'` 时 100% 走安全链路）。
 * 实现与持久化全部收敛在 `acp-mode-controller.ts`，本文件不再保留第二份解析逻辑。
 */
export function resolveEngineMode(pluginDataDir: string): BridgeEngineMode {
  return resolveInitialEngineMode(pluginDataDir);
}

/** `bridge-config.json` 中的 ACP 子进程配置片段（全部字段可选）。 */
export type { AcpRuntimeConfig } from './acp-mode-controller.js';

/** 读取 `bridge-config.json` 的 ACP 片段（转发到唯一真相源）。 */
export { readAcpRuntimeConfig };

/** 目录是否存在（任何异常一律视为不存在）。 */
function pathExistsAsDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/** 读取运行时目录下的 JSON 文件（缺失 / 损坏一律返回 `null`）。 */
function readPluginDataJson(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 目录是否存在且其下确有 `default-user` 子目录（酒馆真实 `data/` 的强特征）。
 *
 * 只认「目录 + default-user」这一对同时成立：空目录 / 仅同名文件一律不算命中，
 * 避免把任意路径误判成酒馆数据根。任何异常一律视为不命中。
 */
function looksLikeTavernDataDir(candidate: string): boolean {
  const dir = String(candidate ?? '').trim();
  if (!dir) return false;
  if (!pathExistsAsDirectory(dir)) return false;
  return pathExistsAsDirectory(path.join(dir, 'default-user'));
}

/**
 * 解析本插件源码文件所在目录（独立 ST / Docker 自动探测使用）。
 *
 * 兼容三级形态：
 * 1. 生产：`<stRoot>/plugins/agy-tavern-bridge/index.mjs` → 上两级即 ST 根目录；
 * 2. 单测：esbuild 打包产物 `dist/tests/*.test.mjs` 内联本模块，此时
 *    `import.meta.url` 指向测试产物，探测同样只是**只读存在性检查**：
 *    仓库根没有 `data/default-user`，因此绝不会误命中；
 * 3. 任何解析失败一律返回空串（调用方直接跳过该候选）。
 */
function resolvePluginFileDir(): string {
  try {
    const metaUrl = typeof import.meta?.url === 'string' ? import.meta.url : '';
    if (!metaUrl) return '';
    return path.dirname(fileURLToPath(metaUrl));
  } catch {
    return '';
  }
}

/** `resolveTavernDataDir` 的可注入探测输入（仅单测使用）。 */
export interface TavernDataDirProbe {
  /** 覆写「当前工作目录」（缺省 `process.cwd()`）。 */
  cwd?: string;
  /** 覆写「插件文件所在目录」；显式 `null` 表示模拟无法解析（跳过该候选）。 */
  pluginFileDir?: string | null;
  globalDataRoot?: string | null;
  commandLineDataRoot?: string | null;
  launcherManaged?: boolean;
}

/** ST 暴露的 dataRoot 优先于推测路径。无法确认时返回空串，禁止相对 cwd 写密钥。 */
export function resolveTavernDataDir(
  pluginDataDir: string,
  probe: TavernDataDirProbe = {},
): string {
  const globals = globalThis as { DATA_ROOT?: unknown; COMMAND_LINE_ARGS?: { dataRoot?: unknown } };
  const cwd = probe.cwd?.trim() || process.cwd();
  const roots = [
    probe.globalDataRoot === undefined ? globals.DATA_ROOT : probe.globalDataRoot,
    probe.commandLineDataRoot === undefined ? globals.COMMAND_LINE_ARGS?.dataRoot : probe.commandLineDataRoot,
  ];
  const root = roots.find((value): value is string => typeof value === 'string' && !!value.trim());
  const injected = process.env.AGY_TAVERN_ST_DATA_DIR?.trim();
  if (injected) {
    if (root && path.resolve(injected) !== path.resolve(cwd, root)) {
      bridgeLog('ST data root differs from explicit override; using override');
    }
    return path.resolve(injected);
  }
  if (root) return path.resolve(cwd, root);

  const pluginFileDir =
    probe.pluginFileDir === null
      ? ''
      : typeof probe.pluginFileDir === 'string'
        ? probe.pluginFileDir.trim()
        : resolvePluginFileDir();
  const candidates: string[] = [
    path.resolve(cwd, 'data'),
    ...(pluginFileDir ? [path.resolve(pluginFileDir, '..', '..', 'data')] : []),
  ];
  for (const candidate of candidates) {
    if (looksLikeTavernDataDir(candidate)) return candidate;
  }

  const launcherPort = Number(process.env.AGY_TAVERN_LAUNCHER_PORT);
  const managed = probe.launcherManaged ?? (
    (Number.isInteger(launcherPort) && launcherPort > 0 && launcherPort <= 65535) ||
    readPluginDataJson(path.join(pluginDataDir, 'runtime.json'))?.stPid === process.pid
  );
  return managed ? path.join(pluginDataDir, 'tavern-data') : '';
}

/**
 * 解析无在线前端时 `/prepare` 的短等时长（毫秒）。
 *
 * 默认 {@link DEFAULT_UI_WAIT_TIMEOUT_MS}（30 秒）；环境变量
 * `AGY_TAVERN_UI_WAIT_TIMEOUT_MS` 可覆盖（`0` 表示关闭短等，立即返回原有
 * 无面板提示）。任何非法值一律回落到默认值，绝不产生挂起风险。
 */
function resolveUiWaitTimeoutMs(): number {
  const raw = String(process.env.AGY_TAVERN_UI_WAIT_TIMEOUT_MS ?? '').trim();
  if (!raw) return DEFAULT_UI_WAIT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_UI_WAIT_TIMEOUT_MS;
  return Math.trunc(parsed);
}

/**
 * 解析本机桥接密钥（三级优先级，与 Hooks 的读取口径保持一致）：
 *
 * 1. `AGY_TAVERN_BRIDGE_SECRET`（CLI / 容器 / 测试显式注入）；
 * 2. `<PLUGIN_DATA>/runtime.json`（桌面 Launcher 写入）；
 * 3. `<PLUGIN_DATA>/bridge-config.json`（外部 / Docker SillyTavern 部署，
 *    由 `scripts/export-st-bundle.mjs` 生成，字段与 Hooks 读取的完全一致）。
 *
 * 未配置返回空串。配置不可读时返回 null，本轮禁止自动回写。
 */
function resolveBridgeSecret(pluginDataDir: string): string | null {
  const injected = process.env.AGY_TAVERN_BRIDGE_SECRET?.trim();
  if (injected) return injected;
  const runtime = readPluginDataJson(path.join(pluginDataDir, 'runtime.json'));
  if (typeof runtime?.bridgeSecret === 'string' && runtime.bridgeSecret.trim()) return runtime.bridgeSecret;
  const config = readBridgeConfigForMerge(path.join(pluginDataDir, BRIDGE_CONFIG_FILE_NAME));
  if (!config) return null;
  return typeof config.bridgeSecret === 'string' ? config.bridgeSecret.trim() : '';
}

/** 自动生成的强随机桥接密钥字节数（32 字节 → 64 位十六进制）。 */
const AUTO_BRIDGE_SECRET_BYTES = 32;

/** 关闭「首次启动自动生成桥接密钥」的环境变量开关（`=1` 时只读不写）。 */
const DISABLE_AUTO_SECRET_ENV = 'AGY_TAVERN_DISABLE_AUTO_SECRET';

/**
 * 原子合并写入 `<PLUGIN_DATA>/bridge-config.json` 的若干字段。
 *
 * 硬约束（与 `persistEngineMode` / `persistCompatAssistantPrefill` 同构）：
 * 1. **保留文件内既有全部字段**，只覆盖传入的键；
 * 2. 唯一临时文件（含 pid + 时间 + 随机后缀）→ `renameSync` 原子落盘，
 *    目标被短暂占用时回退 `copyFileSync` 覆盖（**绝不先删目标**），
 *    临时文件恒在 `finally` 清理；
 * 3. 文件权限 `0o600`（密钥文件绝不对同机其它用户可读）；
 * 4. 任何异常只返回 `false`，绝不抛出、绝不产生半截 JSON。
 *
 * @returns 是否确实写盘成功。
 */
function persistBridgeConfigFields(
  pluginDataDir: string,
  fields: Record<string, unknown>,
): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir || !fields || typeof fields !== 'object') return false;
  const target = path.join(dir, BRIDGE_CONFIG_FILE_NAME);
  const persisted = mergeBridgeConfig(target, fields);
  if (!persisted) bridgeLog('bridge-config.json read, validation or write failed; changes not saved');
  return persisted;
}

/**
 * 首次启动自动生成强随机桥接密钥（独立 ST / Docker 免手工建 `bridge-config.json`）。
 *
 * 优先级与安全边界（严格）：
 * 1. 先走 {@link resolveBridgeSecret}（`AGY_TAVERN_BRIDGE_SECRET` → `runtime.json`
 *    → `bridge-config.json`），非空即**原样返回**，绝不改写任何文件；
 * 2. 以下任一情形一律**不生成**，保持空串 fail-closed（既有单测零影响）：
 *    - 显式设置了 `AGY_TAVERN_BRIDGE_SECRET`（哪怕值为空串 `''`）；
 *    - 显式设置了 `AGY_TAVERN_DISABLE_AUTO_SECRET=1`；
 *    - {@link isAcpDisabledByEnv} 为真（单测 / 无子进程环境）。
 * 3. 其余情形视为「真实首次启动」：`crypto.randomBytes(32)` 生成 64 位十六进制
 *    强随机密钥，原子合并写入 `bridge-config.json.bridgeSecret`（保留其余字段）；
 *    写盘失败时只记脱敏日志并返回内存密钥，**绝不打印明文**。
 *
 * @returns 最终生效的桥接密钥（不可生成时为空串）。
 */
export function ensureBridgeSecretOnInit(pluginDataDir: string): string {
  return initializeBridgeSecret(pluginDataDir).secret;
}

function initializeBridgeSecret(pluginDataDir: string): { secret: string; persisted: boolean } {
  const existing = resolveBridgeSecret(pluginDataDir);
  // 显式注入的密钥由部署环境管理，无需复制到插件配置中。
  if (existing) return { secret: existing, persisted: true };
  const missing = { secret: '', persisted: false };

  // 显式注入（含空串）＝用户/环境已接管密钥来源：绝不自动生成。
  if (Object.prototype.hasOwnProperty.call(process.env, 'AGY_TAVERN_BRIDGE_SECRET')) {
    return missing;
  }
  if (String(process.env[DISABLE_AUTO_SECRET_ENV] ?? '').trim() === '1') {
    bridgeLog('bridge secret auto-init skipped reason=disabled_by_env');
    return missing;
  }
  if (isAcpDisabledByEnv()) {
    // 单测 / 无子进程环境：绝不把随机密钥写进临时目录（保持历史 fail-closed）。
    return missing;
  }

  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return missing;

  const generated = crypto.randomBytes(AUTO_BRIDGE_SECRET_BYTES).toString('hex');
  const persisted = existing !== null && persistBridgeConfigFields(dir, { bridgeSecret: generated });
  if (persisted) {
    bridgeLog('bridge secret auto-initialized len=' + String(generated.length));
  } else {
    // 脱敏：绝不输出密钥明文，连片段都不打印。
    bridgeLog('bridge secret auto-init read or persist failed; using in-memory secret');
  }
  return { secret: generated, persisted };
}

/**
 * 解析当前运行环境（前端「扩展程序」菜单的环境标签）。
 *
 * 判定顺序：
 * 1. `AGY_TAVERN_DOCKER=1` 或存在 `/.dockerenv` → `'docker'`；
 * 2. `process.platform`：`win32` → `'windows'`，`darwin` → `'macos'`，其余 → `'linux'`。
 *
 * 纯只读探测：绝不写盘、绝不拉起子进程、绝不抛错。
 */
export function detectRuntimeEnv(): 'docker' | 'linux' | 'windows' | 'macos' {
  if (dockerRemoteOnly() || process.env.AGY_TAVERN_DOCKER?.trim() === '1') return 'docker';
  try {
    if (fs.existsSync('/.dockerenv')) return 'docker';
  } catch {
    // 探测失败绝不影响后续平台判定。
  }
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

/* ------------------------------------------------------------------ *
 * 网页端「暂停 / 恢复」（只暂停生成链路，绝不删除任何持久数据）
 * ------------------------------------------------------------------ */

/** `bridge-config.json` 中的暂停态字段名。 */
const ACP_PAUSED_KEY = 'acpPaused';

/**
 * 从 `<PLUGIN_DATA>/bridge-config.json` 解析暂停态。
 *
 * 语义（严格 fail-safe）：只有**显式布尔 `true`** 才算暂停；缺失 / 非布尔 /
 * 文件损坏 / 目录缺失一律视为未暂停（默认可用 = 100% 旧行为）。
 */
export function resolveBridgePaused(pluginDataDir: string): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const config = readPluginDataJson(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return config?.[ACP_PAUSED_KEY] === true;
}

/** 当前桥接是否处于暂停态（只读诊断，供单测断言）。 */
export function isBridgePaused(): boolean {
  return bridgePaused === true;
}

/**
 * 原子持久化暂停态到 `<PLUGIN_DATA>/bridge-config.json`。
 *
 * 保留文件内既有全部字段（`engineMode` / `bridgeSecret` / `remoteStUrl` /
 * `acpAppDataDir` 等），只覆盖 `acpPaused`；写入失败只记脱敏日志。
 *
 * @returns 是否确实写盘成功。
 */
function persistBridgePaused(pluginDataDir: string, paused: boolean): boolean {
  return persistBridgeConfigFields(pluginDataDir, {
    [ACP_PAUSED_KEY]: paused === true,
  });
}

/**
 * 暂停态下的统一 503 回执（OpenAI 兼容错误格式）。
 *
 * 红线：**绝不**在此路径重新拉起 `agy acp --stdio` 子进程，也绝不触碰任何
 * 登录态 / 用量账本 / 会话文件。
 */
function sendBridgePaused(res: BridgeResponseLike): void {
  sendJson(res, 503, {
    error: {
      message: 'Antigravity Tavern 桥接已暂停，请在酒馆扩展程序菜单中重新开启。',
      type: 'service_unavailable',
      code: 'bridge_paused',
    },
  });
}

/**
 * 安全释放正在运行的 `agy acp --stdio` 子进程（**绝不销毁登录态 / 账本 / 会话文件**）。
 *
 * 实现选择：调用控制器既有的 `reconnectAcp()` —— 它会回收子进程并清空加载标记，
 * 但保留控制器对象与全部持久化状态；恢复后下一次请求按需懒启动即可。
 * 这里刻意**不**调用 `dispose()`：那会永久销毁控制器，导致恢复后需要重建。
 *
 * 幂等且异常一律吞掉：释放失败绝不影响暂停端点本身成功。
 */
async function releaseAcpSubprocessForPause(): Promise<boolean> {
  const controller = acpController;
  if (!controller) return false;
  try {
    await controller.reconnectAcp();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp pause release failed: ' + previewText(message));
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * HTTP 辅助
 * ------------------------------------------------------------------ */

function headerValue(
  req: BridgeRequestLike,
  name: string,
): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? '');
  return String(raw ?? '');
}

function safeEqual(left: string, right: string): boolean {
  if (!left || !right) return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Hook / 核心端点的 `x-bridge-secret` 校验（**严格 fail-closed**）。
 *
 * 安全边界：
 * 1. `bridgeSecret` 为空（既没注入环境变量，也没有 `runtime.json` /
 *    `bridge-config.json`）时**一律拒绝**——绝不存在「空密钥即放行」的旁路；
 * 2. `bridgeSecret` 非空时必须常量时间精确匹配（`x-bridge-secret` 头或
 *    `body.secret`）。
 *
 * 这里**不做**来源地址限制：远端 ST（`remoteStUrl` Safe Mode、NAS / 容器）
 * 只要持有强 `bridgeSecret` 就必须继续可用（详见 `verifyTelemetryAuth`）。
 */
function verifyBridgeSecret(req: BridgeRequestLike, body: Record<string, any>): boolean {
  if (!bridgeSecret) return false;
  const provided =
    headerValue(req, 'x-bridge-secret') || String(body.secret ?? '');
  return safeEqual(provided, bridgeSecret);
}

function getBearerToken(req: BridgeRequestLike): string {
  const value = headerValue(req, 'authorization');
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() ?? '';
}

/**
 * 回写 JSON。
 *
 * 调用方可能已经提前掐断连接（用户在 AGY 点停止 / 宿主杀掉了 Hook 进程），
 * 此时底层响应已结束或已销毁，再写就会抛未捕获异常；这里统一安全跳过。
 */
function sendJson(res: BridgeResponseLike, statusCode: number, payload: unknown): void {
  try {
    if (res.writableEnded === true || res.destroyed === true) return;
    res.status(statusCode).json(payload);
  } catch {
    // 连接已断开：静默跳过，绝不把异常抛给宿主路由。
  }
}

/**
 * 顶层安全辅助：为响应补上 'Cache-Control: no-store'。
 *
 * 兼容单测桩（缺 'setHeader' / 已提前结束）——任何异常一律静默降级，
 * 绝不影响端点本身的业务语义。
 */
export function setNoStore(res: unknown): void {
  const target = res as { setHeader?: (name: string, value: string) => unknown } | null;
  try {
    if (typeof target?.setHeader === 'function') {
      target.setHeader('Cache-Control', 'no-store');
    }
  } catch {
    // 测试桩 / 已断连：忽略。
  }
}

/** 读取请求头（大小写无关，数组取首项，缺失回空串）。 */
function readHeader(req: unknown, name: string): string {
  const headers = (req as { headers?: Record<string, unknown> } | null | undefined)?.headers;
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  let raw: unknown;
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).trim().toLowerCase() !== wanted) continue;
    raw = value;
    break;
  }
  if (Array.isArray(raw)) raw = raw[0];
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 轻量同源 CSRF 校验（**方案 A**：'/ui/*' 保持局域网可用 + 写接口同源保护）。
 *
 * 判定顺序：
 * 1. 'sec-fetch-site: cross-site' → 判定跨站（浏览器表单 / fetch 的权威信号）；
 * 2. 存在非空且非 'null' 的 'Origin' → 解析其 host 与 'req.headers.host'
 *    大小写无关比对，不一致即判定跨站；
 * 3. 既无 'Origin' 又非 'cross-site'（普通同源请求 / 手机直连 / 单测桩）→ 放行。
 *
 * 红线：**绝不**把 '/ui/*' 锁死为 loopback-only —— 用户手机 / 平板通过
 * 'http://192.168.x.x:8000' 访问控制台与提示词查看器必须继续可用。
 *
 * @returns 'true' 表示应拒绝（跨站），'false' 表示放行。
 */
export function isCrossSiteRequest(req: unknown): boolean {
  const fetchSite = readHeader(req, 'sec-fetch-site').toLowerCase();
  if (fetchSite === 'cross-site') return true;

  const origin = readHeader(req, 'origin');
  if (!origin) return false;
  // 安全收口：`<iframe sandbox>`、`data:`、`file://` 等场景会携带 `Origin: null`，
  // 缺失 `Sec-Fetch-Site` 时一律按跨站拒绝，防止沙箱 iframe 绕过 CSRF。
  if (origin.toLowerCase() === 'null') return true;

  const requestHost = readHeader(req, 'host').toLowerCase();
  let originHost = '';
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    // 无法解析的 Origin（畸形值）：按跨站处理，绝不放行。
    return true;
  }
  if (!originHost) return true;
  if (!requestHost) return false;
  return originHost !== requestHost;
}

/**
 * 写接口的统一防 CSRF 闸门。
 *
 * @returns 'true' 表示已拒绝并写完 403 回执，调用方必须**立即 return**。
 */
function rejectCrossSite(req: unknown, res: BridgeResponseLike): boolean {
  if (!isCrossSiteRequest(req)) return false;
  setNoStore(res);
  sendJson(res, 403, {
    ok: false,
    error: { message: 'Cross-site request rejected', type: 'csrf_rejected' },
  });
  return true;
}

function sendGateClosed(res: BridgeResponseLike): void {
  sendJson(res, 400, {
    error: {
      message: GATE_CLOSED_MESSAGE,
      type: 'bridge_gate_closed',
    },
  });
}

function bodyOf(req: BridgeRequestLike): Record<string, any> {
  return req.body && typeof req.body === 'object' ? req.body : {};
}

/**
 * 把三层存储的结构化错误收敛为「只含码 / 字节数」的安全结构。
 *
 * 红线：绝不在错误消息中拼回任何提示词正文。
 */
function readPromptLayersStoreError(error: unknown): {
  code: 'AGENTS_MD_TOO_LARGE' | 'INVALID_CONFIG' | 'PROMPT_LAYERS_PERSIST_FAILED';
  message: string;
  agentsBytes: number;
  maxBytes: number;
} {
  const fallback = {
    code: 'PROMPT_LAYERS_PERSIST_FAILED' as const,
    message: '提示词编排配置写入失败。',
    agentsBytes: 0,
    maxBytes: 24000,
  };
  if (!error || typeof error !== 'object') return fallback;
  const record = error as Record<string, unknown>;
  const code =
    record.code === 'AGENTS_MD_TOO_LARGE' || record.code === 'INVALID_CONFIG'
      ? record.code
      : null;
  if (!code) return fallback;
  const agentsBytes = Number(record.agentsBytes);
  const maxBytes = Number(record.maxBytes);
  return {
    code,
    message:
      typeof record.message === 'string' && record.message.length > 0
        ? record.message.slice(0, 240)
        : code === 'AGENTS_MD_TOO_LARGE'
          ? 'AGENTS.md 超出上限。'
          : '提示词配置结构无效。',
    agentsBytes:
      Number.isFinite(agentsBytes) && agentsBytes > 0 ? Math.trunc(agentsBytes) : 0,
    maxBytes:
      Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : 24000,
  };
}

/**
 * 调试遥测端点的鉴权：严格 `Authorization: Bearer <bridgeSecret>` 常量时间校验。
 *
 * 与 `/v1/models` `/v1/chat/completions` 的 Bearer 校验口径一致：**fail-closed**
 * ——`bridgeSecret` 为空时一律拒绝；无密钥 / 密钥错误同样拒绝，绝不泄露任何
 * 片段，也绝不按来源地址放行（/v1/* 另有独立的严格回环锁）。
 */
function verifyTelemetryAuth(req: BridgeRequestLike): boolean {
  if (!bridgeSecret) return false;
  return safeEqual(getBearerToken(req), bridgeSecret);
}

/**
 * 请求来源是否为「本机回环」（PC 桌面视角）。
 *
 * 兼容铁律：`remoteAddress` / `ip` 缺失（空串 / undefined）时一律返回 `true`。
 * 既有单元测试大量直接调用协调器 / 路由桩，从不设置 `socket.remoteAddress`，
 * 绝不能因此被误判成局域网远程客户端而改变任何既有行为。
 *
 * 返回 `false` 即代表 `remoteLan = true`：真实局域网 / Tailscale / WireGuard
 * 来源（如 `192.168.x.x`、`10.x.x.x`、`172.16.x.x`、`100.x.x.x`）。
 */
export const isLoopbackRemoteAddress = (req: unknown): boolean => {
  const source = req as
    | { socket?: { remoteAddress?: unknown }; ip?: unknown }
    | null
    | undefined;
  const rawAddress = source?.socket?.remoteAddress ?? source?.ip;
  if (typeof rawAddress !== 'string') return true;
  const address = rawAddress.trim().toLowerCase();
  if (!address) return true;
  if (address === 'localhost') return true;
  if (address === '::1' || address === '::ffff:127.0.0.1') return true;
  // `::ffff:127.x.y.z` / 纯 `127.x.y.z` 同样属于回环网段。
  const ipv4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (/^127\./.test(ipv4)) return true;
  return false;
};

/**
 * 严格 Fail-Closed 本机回环判定（专供 `/v1/models`、`/v1/chat/completions` 安全门禁）。
 *
 * 与 {@link isLoopbackRemoteAddress}（兼顾 UI `remoteLan` 与既有无 socket 单元桩）
 * 区分：当 `socket.remoteAddress` 与 `ip` 缺失或为空串时一律返回 `false`（拒绝），
 * 杜绝异常半关闭 socket 触发 Fail-Open。
 */
export const isStrictLoopbackRemoteAddress = (req: unknown): boolean => {
  const source = req as
    | { socket?: { remoteAddress?: unknown }; ip?: unknown }
    | null
    | undefined;
  const rawAddress = source?.socket?.remoteAddress ?? source?.ip;
  if (typeof rawAddress !== 'string') return false;
  const address = rawAddress.trim().toLowerCase();
  if (!address) return false;
  if (address === 'localhost') return true;
  if (address === '::1' || address === '::ffff:127.0.0.1') return true;
  const ipv4 = address.startsWith('::ffff:') ? address.slice(7) : address;
  return /^127\./.test(ipv4);
};

/**
 * 解析 Launcher sidecar 端口（代理端点的唯一入口）。
 *
 * 优先读取 Launcher 注入的 `AGY_TAVERN_LAUNCHER_PORT`；缺失时懒读
 * `PLUGIN_DATA/runtime.json.sidecarPort`（旧 Launcher / 热重启场景兜底）。
 * 任何异常一律返回 0，调用方据此完全跳过网络。
 */
function resolveLauncherPort(pluginDataDir: string): number {
  const injected = Number(process.env.AGY_TAVERN_LAUNCHER_PORT);
  if (Number.isInteger(injected) && injected > 0 && injected <= 65535) {
    return injected;
  }
  try {
    const raw = fs.readFileSync(
      path.join(pluginDataDir, 'runtime.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const port = Number((parsed as Record<string, unknown>).sidecarPort);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    }
  } catch {
    // runtime.json 缺失 / 损坏：视为 Launcher 代理不可用。
  }
  return 0;
}

/**
 * 判定本机 Launcher 是否可重启酒馆。局域网访问配置仅使用此判定。
 *
 * 必要条件：
 * 1. 本机 Launcher sidecar 端口可用（`resolveLauncherPort() > 0`），且
 *    持有强 `bridgeSecret`（Launcher 的 `/_launcher/reload-st` 严格鉴权）；
 * 2. `runtime.json` **未**声明任何远端形态：
 *    - `stHost` 非空且非回环 → 远端 / 自定义监听主机，重启本机进程毫无意义；
 *    - `remoteStUrl` 纯代理模式（`stPid === null` 且 `stHost` 非回环）→ 没有
 *      本机托管进程可重启。
 *
 * 任何读取异常一律按「可用」处理（Launcher 刚刚写入 runtime.json 时可读性
 * 抖动绝不能误伤正常重启）；只有**确凿的远端证据**才降级为 `false`。
 *
 * @param pluginDataDir 插件数据目录（runtime.json 所在目录）。
 */
export function canRestartLocalService(pluginDataDir: string): boolean {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return false;
  const port =
    launcherPortOverride !== null ? launcherPortOverride : resolveLauncherPort(dir);
  // 必要条件：本机 Launcher sidecar 端口可用 + 持有强 bridgeSecret。
  if (!(port > 0 && Boolean(bridgeSecret))) return false;

  const runtime = readPluginDataJson(path.join(dir, 'runtime.json'));
  // runtime.json 不可读（Launcher 尚未落盘 / 正在热重启）：保守按可用处理。
  if (!runtime) return true;

  const stHost = typeof runtime.stHost === 'string' ? runtime.stHost.trim() : '';
  const stHostIsLoopback = isLocalHostString(stHost);
  if (stHost.length > 0 && !stHostIsLoopback) return false;

  // 远端纯代理模式：`stPid === null` 且 `stHost` 指向远端 → 没有本机进程可重启。
  const stPid = runtime.stPid;
  const hasLocalPid = typeof stPid === 'number' && Number.isFinite(stPid) && stPid > 0;
  if (!hasLocalPid && stHost.length > 0 && !stHostIsLoopback) return false;
  // 任何显式远端代理标志同样说明本机没有可重启的 ST 进程。
  const remoteStUrl =
    typeof runtime.remoteStUrl === 'string' ? runtime.remoteStUrl.trim() : '';
  if (remoteStUrl.length > 0 && !stHostIsLoopback) return false;
  return true;
}

/**
 * 判定一个主机名 / IP 字面量是否属于本机回环（绝不发起 DNS 解析）。
 *
 * 空串按回环处理（缺省即本机监听）。
 */
function isLocalHostString(raw: unknown): boolean {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value) return true;
  if (value === 'localhost' || value === '::1' || value === '0.0.0.0') return true;
  if (value === '[::1]') return true;
  if (value === '::ffff:127.0.0.1') return true;
  const ipv4 = value.startsWith('::ffff:') ? value.slice(7) : value;
  return /^127\./.test(ipv4);
}

interface LauncherJsonResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
}

/**
 * 向 Launcher 本机回环代理端点发一次短超时 JSON 请求（零第三方依赖）。
 *
 * 密钥只出现在本进程发出的请求头里，绝不写日志、绝不回传给前端。
 * 任何网络 / 解析异常都降级为 `{ ok: false }`，绝不 throw。
 */
function requestLauncherJson(
  port: number,
  method: 'GET' | 'POST',
  query: Record<string, string>,
  payload: Record<string, unknown> | null,
  endpointPath: string = LAUNCHER_CONVERSATION_TITLE_PATH,
  timeoutMs: number = LAUNCHER_TITLE_TIMEOUT_MS,
): Promise<LauncherJsonResult> {
  return new Promise<LauncherJsonResult>((resolve) => {
    let settled = false;
    const finish = (result: LauncherJsonResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    if (!Number.isInteger(port) || port <= 0) {
      finish({ ok: false, status: 0, body: null });
      return;
    }
    const search = new URLSearchParams(query).toString();
    const bodyText = payload ? JSON.stringify(payload) : '';
    const bodyBuffer = Buffer.from(bodyText, 'utf8');
    const headers: Record<string, string> = {
      authorization: `Bearer ${bridgeSecret}`,
      'x-agy-bridge-secret': bridgeSecret,
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(bodyBuffer.length);
    }
    // P1-2：收到 response 后绝不允许 close 事件把状态冲掉（Node 的
    // `close` 在响应体读完之后仍会触发），只有完全没拿到响应时才用它收口。
    let gotResponse = false;
    let request: import('node:http').ClientRequest;
    try {
      request = http.request(
        {
          host: '127.0.0.1',
          port,
          path:
            endpointPath + (search ? `?${search}` : ''),
          method,
          headers,
        },
        (response) => {
          gotResponse = true;
          const status = Number(response.statusCode ?? 0);
          const chunks: Buffer[] = [];
          let total = 0;
          let overflowed = false;
          response.on('data', (chunk: Buffer | string) => {
            if (overflowed) return;
            const buffer =
              typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buffer.length;
            if (total > 64 * 1024) {
              // 超限：必须同时销毁底层请求，避免继续占用 socket / 缓冲。
              overflowed = true;
              response.destroy();
              request.destroy();
              finish({ ok: false, status, body: null });
              return;
            }
            chunks.push(buffer);
          });
          response.on('end', () => {
            if (overflowed) {
              finish({ ok: false, status, body: null });
              return;
            }
            let parsed: Record<string, unknown> | null = null;
            try {
              const raw = chunks.length > 0
                ? Buffer.concat(chunks).toString('utf8')
                : '';
              const value: unknown = raw ? JSON.parse(raw) : null;
              if (value && typeof value === 'object' && !Array.isArray(value)) {
                parsed = value as Record<string, unknown>;
              }
            } catch {
              parsed = null;
            }
            finish({
              ok: status >= 200 && status < 300,
              status,
              body: parsed,
            });
          });
          response.on('error', () =>
            finish({ ok: false, status, body: null }),
          );
        },
      );
    } catch {
      finish({ ok: false, status: 0, body: null });
      return;
    }
    request.on('error', () => finish({ ok: false, status: 0, body: null }));
    request.on('close', () => {
      // 只在「从未收到响应」时收口；已有响应的读取由 data / end / error 负责。
      if (!gotResponse) finish({ ok: false, status: 0, body: null });
    });
    const effectiveTimeout =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.trunc(timeoutMs)
        : LAUNCHER_TITLE_TIMEOUT_MS;
    try {
      request.setTimeout(effectiveTimeout, () => {
        request.destroy();
        finish({ ok: false, status: 0, body: null });
      });
    } catch {
      // setTimeout 异常不影响后续写入，保守按请求失败处理。
    }
    request.end(bodyBuffer);
  });
}

/**
 * 触发本机 Launcher 热重启一次 SillyTavern（`POST /_launcher/reload-st`）。
 *
 * **关键时序**：Launcher 会向当前 ST 进程发 `SIGTERM`，因此调用方必须先把
 * `200` 回包写完，再在响应 `finish` 之后异步调用本函数。这里全程吞掉连接
 * 重置类错误（进程被杀是预期行为），绝不让未捕获异常冒泡。
 *
 * @param port Launcher sidecar 端口。
 * @returns 脱敏结果（`ok` / `status` / 可读 `error`），绝不回显凭据。
 */
async function triggerLauncherReload(
  port: number,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  if (launcherReloadOverride) {
    try {
      return await launcherReloadOverride(port, extra);
    } catch (error) {
      return { ok: false, status: 0, error: describeLauncherError(error) };
    }
  }
  const query: Record<string, string> = {};
  for (const key of Object.keys(extra ?? {})) {
    const value = extra[key];
    if (value === undefined || value === null) continue;
    query[key] = String(value);
  }
  const result = await requestLauncherJson(
    port,
    'POST',
    query,
    null,
    LAUNCHER_RELOAD_PATH,
    LAUNCHER_RELOAD_TIMEOUT_MS,
  );
  return {
    ok: result.ok,
    status: result.status,
    ...(result.ok ? {} : { error: 'launcher_reload_failed' }),
  };
}

interface RemoteAuthProbeEntry {
  updatedAt: number;
  inFlight: boolean;
  completed: boolean;
  retryAfter: number;
}

const remoteAuthProbes = new WeakMap<AcpNodeRegistry, Map<string, RemoteAuthProbeEntry>>();

function ensureActiveRemoteAuthProbedOnce(): void {
  const registry = ensureNodeRegistry();
  const active = registry?.getActiveNodeInfo();
  if (!registry || active?.type !== 'remote') return;
  const record = registry.getRemoteNode(active.id);
  if (!record) return;
  const probed = remoteAuthProbes.get(registry) ?? new Map<string, RemoteAuthProbeEntry>();
  const previous = probed.get(active.id);
  // 已有登录证据时跳过首次预热，但配置版本变化必须重新确认。
  if (!previous && registry.isRemoteAuthenticated(active.id)) return;
  if (previous?.updatedAt === record.updatedAt &&
    (previous.completed || previous.inFlight || Date.now() < previous.retryAfter)) return;
  const router = ensureNodeRouter();
  if (!router) return;
  const entry: RemoteAuthProbeEntry = {
    updatedAt: record.updatedAt, inFlight: true, completed: false, retryAfter: 0,
  };
  probed.set(active.id, entry);
  remoteAuthProbes.set(registry, probed);
  void (async () => {
    try {
      const health = await router.probeActiveRemoteHealth();
      const current = registry.getRemoteNode(active.id);
      if (registry !== ensureNodeRegistry() || registry.getActiveNodeId() !== active.id ||
        current?.updatedAt !== entry.updatedAt || probed.get(active.id) !== entry) return;
      entry.completed = health?.authState === 'authenticated' || health?.authState === 'unauthenticated';
      if (health && isAcpBranchActive() && (entry.completed ||
        current.lastKnownEmail !== record.lastKnownEmail)) acpController?.broadcastStatus();
    } catch {
      // 离线时等待下次按需请求。
    } finally {
      entry.inFlight = false;
      if (!entry.completed) entry.retryAfter = Date.now() + 10_000;
    }
  })();
}

/** 当前真实账号邮箱（控制器缺失 / 异常时恒为空串，绝不抛错）。 */
function currentAccountLabel(): string {
  try {
    const remote = getActiveRemoteNodeInfo();
    if (remote) {
      const registry = ensureNodeRegistry();
      return registry?.isRemoteAuthenticated(remote.id) ? registry.getRemoteNode(remote.id)?.lastKnownEmail ?? '' : '';
    }
    return canUseLocalAgy() ? authManagerRef?.getAccountLabel() ?? '' : '';
  } catch {
    return '';
  }
}

/**
 * 当前是否已确认登录（#8，控制器缺失 / 异常时按未登录处理）。
 *
 * 与 `AcpAuthManager.isAuthenticated()` 严格同源：`accountLabel` 为空**不**等于
 * 未登录，额度快照可用 / 模型列表可用 / 登录流程成功都算有效登录证据。
 */
function currentAuthenticated(): boolean {
  if (authenticatedOverride !== null) return authenticatedOverride;
  try {
    const remote = getActiveRemoteNodeInfo();
    if (remote) return ensureNodeRegistry()?.isRemoteAuthenticated(remote.id) === true;
    return canUseLocalAgy() && authManagerRef?.isAuthenticated() === true;
  } catch {
    return false;
  }
}

/**
 * 把 `authenticated: true` 精确回传而不借用 {@link buildStatus(ok)} 的语义
 * （`AcpAuthManager` 的响应形状与既有字段顺序保持逐字不变）。
 */
function withAuthenticatedOverride<T extends { authenticated?: boolean }>(
  payload: T,
): T {
  if (authenticatedOverride === null) return payload;
  return { ...payload, authenticated: authenticatedOverride };
}

/**
 * HELLO / STATUS_UPDATE 载荷里的账号快照字段（#8 / W8 项 2）。
 *
 * 红线：**纯内存只读**（零子进程、零网络、零磁盘），未探测到账号时如实回空串 +
 * `authenticated: false`，绝不猜测、绝不在状态广播路径上做任何阻塞式探测。
 * 前端据此让状态栏额度胶囊的 tooltip 首行在首屏就与控制台 100% 一致。
 */
function buildAccountSnapshotFields(): {
  accountLabel: string;
  authenticated: boolean;
  accountCooldownRemainingSec: number;
  authState: RemoteNodeAuthState;
} {
  const remote = getActiveRemoteNodeInfo();
  const authenticated = currentAuthenticated();
  return {
    accountLabel: currentAccountLabel(),
    authenticated,
    authState: remote ? ensureNodeRegistry()?.getRemoteAuthState(remote.id) ?? 'unknown'
      : authenticated ? 'authenticated' : authManagerRef?.isExplicitlySignedOut() ? 'unauthenticated' : 'unknown',
    accountCooldownRemainingSec: currentAccountCooldownRemainingSec(),
  };
}

/** 账号手动刷新的剩余冷却秒数（控制器缺失 / 异常时按 0 = 可刷新处理）。 */
function currentAccountCooldownRemainingSec(): number {
  try {
    if (!canUseLocalAgy()) return 0;
    return authManagerRef?.getAccountCooldownRemainingSec() ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 首次按需探测账号邮箱（**只探测 1 次**，之后纯内存命中）。
 *
 * 红线：任何异常都在这里吞掉并只记脱敏日志，绝不影响看板 / 状态 / 额度接口；
 * 单测与显式禁用环境下 `probeAcpAccountEmail` 恒回空串（不拉起真实子进程）。
 */
async function ensureAccountEmailCachedSafe(): Promise<void> {
  if (!canUseLocalAgy()) return;
  const manager = ensureAuthManager();
  if (!manager) return;
  try {
    await manager.ensureAccountEmailCached();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp account probe failed: ' + previewText(message));
  }
}

/**
 * **非阻塞**版本：绝不让只读看板同步等待 4.5s 的账号 PTY 探测。
 *
 * 语义（与 {@link ensureAccountEmailCachedSafe} 的唯一差别是「不 await」）：
 * - 已命中邮箱 / 冷却期内 → 同步 0 开销返回（不会产生任何子进程）；
 * - 从未探测过（与真机 GET /ui/acp/usage 首拍 4.52s 的病根一致）→ **只**在
 *   后台 fire-and-forget 触发一次探测并立即返回（「每次调用最多一次」由
 *   AcpAuthManager 内部的单并发去重与 30 秒冷却双重保证，**绝不注册任何**
 *   setInterval / setTimeout 轮询）；
 * - 任何异常都在后台吞掉并只记脱敏日志，绝不影响端点语义。
 *
 * @returns 当前纯内存缓存里的账号标签（未探测到恒为空串）。
 */
function warmAccountEmailWithoutBlocking(): string {
  if (!canUseLocalAgy()) return currentAccountLabel();
  const manager = ensureAuthManager();
  if (!manager) return '';
  const cached = manager.getAccountLabel();
  if (cached) return cached;
  // 冷却期内（含「上次探测为空串」的 30s 窗口）绝不重复拉起子进程。
  if (manager.getAccountCooldownRemainingSec() > 0) return '';
  try {
    void manager.ensureAccountEmailCached().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      bridgeLog('acp account probe (background) failed: ' + previewText(message));
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp account probe (background) threw: ' + previewText(message));
  }
  return '';
}

/**
 * `/ui/models` 失败时的统一脱敏门面（双模式共用）。
 *
 * `error` 字段只有在服务端**确实不可用**（`available === false`）时才可能下发，
 * 且一律经过 {@link formatAcpModelsError} 归一化：绝不把裸退出码 / 内部短码 /
 * stderr / 文件路径 / 令牌泄漏给前端。成功响应原样返回（零行为变化）。
 */
function normalizeModelsResponseError<T extends { available?: unknown; error?: unknown }>(
  payload: T | null | undefined,
): T | null | undefined {
  if (!payload || typeof payload !== 'object') return payload;
  if (!('error' in payload)) return payload;
  const raw = (payload as { error?: unknown }).error;
  const formatted = formatAcpModelsError(raw);
  const next = { ...(payload as Record<string, unknown>) };
  if (formatted) next.error = formatted;
  else delete next.error;
  return next as unknown as T;
}

/** 已知的、**本身就已脱敏**的官方错误码（逐字保留，便于用户对照排查）。 */
const SANITIZED_MODELS_ERROR_CODES = [
  'MODELS_UNAVAILABLE',
  'MODELS_FAILED',
  'AGY_MODELS_EMPTY',
  'AGY_MODELS_FAILED',
  'AGY_MODELS_THROW',
] as const;

/** `/ui/models` 失败时对外的唯一可读中文文案（与是否登录 / CLI 是否可用强相关）。 */
export const ACP_MODELS_UNAVAILABLE_MESSAGE =
  '无法获取模型列表（可能尚未登录或官方 CLI 暂不可用），请打开控制台检查登录状态';

/** 可原样透传的「已脱敏可读中文」判定：必须含中文且不含任何可疑泄漏形态。 */
function isReadableSanitizedModelsError(text: string): boolean {
  if (!text || text.length > 120) return false;
  // 必须真的含中文：裸 `1` / `ENOENT` / `exit 1` 之类一律不算可读。
  if (!/[\u4e00-\u9fff]/.test(text)) return false;
  // 绝不泄漏路径 / 密钥 / 裸 stderr 痕迹。
  if (/[A-Za-z]:\\|\/(?:usr|home|root|etc|opt|var)\/|\\Users\\/.test(text)) return false;
  if (/(?:secret|token|authorization|bearer|password|csrf)/i.test(text)) return false;
  return true;
}

/**
 * 归一化 `GET /ui/models` 的 `error` 字段（P1 修复 #3）。
 *
 * 真机（未登录 Docker 容器）曾返回 `"error":"1"` —— 典型的裸子进程退出码泄漏。
 * 本函数把它收敛成脱敏可读中文，规则严格按「宁可再生文案，绝不透传脏值」：
 *
 * 1. 空值 → 空串（调用方据此**不下发** `error` 字段）；
 * 2. 已知脱敏错误码（{@link SANITIZED_MODELS_ERROR_CODES}）→ 逐字保留；
 * 3. 已脱敏可读中文（含中文、无路径 / 无令牌 / 长度合理）→ 逐字保留；
 * 4. 其余一切（裸数字、`exit 1`、`ENOENT`、`Error: ...`、含换行的 stderr 等）
 *    → {@link ACP_MODELS_UNAVAILABLE_MESSAGE}。
 *
 * @param rawError 上游 `error` 原始值（任意类型，绝不信任）。
 * @returns 可安全下发的错误文案；无需下发时返回空串。
 */
export function formatAcpModelsError(rawError: unknown): string {
  if (rawError === null || rawError === undefined) return '';
  const text = typeof rawError === 'string' ? rawError.trim() : String(rawError).trim();
  if (!text) return '';
  if ((SANITIZED_MODELS_ERROR_CODES as readonly string[]).includes(text)) return text;
  if (isReadableSanitizedModelsError(text)) return text;
  return ACP_MODELS_UNAVAILABLE_MESSAGE;
}

/** 账本不可用时的空看板（形状与账本完全一致，绝不 500）。 */
function emptyUsageDashboard(
  periodRaw: unknown,
  nodeScope?: string,
  activeNodeId?: string,
): AcpUsageDashboardResponse {
  const period = normalizeUsagePeriodSafe(periodRaw);
  return {
    ok: true,
    period,
    contextUsage: null,
    summary: {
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
      cacheHitRate: 0,
      newInputPercent: 0,
      cachedReadPercent: 0,
      outputPercent: 0,
      trendGranularity: period === 'today' ? 'hour' : 'day',
      trend: [],
      peakBucket: null,
      modelRanking: [],
      chatRanking: [],
    },
    records: [],
    totalRecordCount: 0,
    periodRecordCount: 0,
    quota: { available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0 },
    ...(nodeScope ? { nodeScope } : {}),
    ...(activeNodeId ? { activeNodeId } : {}),
  };
}

/** 账本不可用时的额度刷新回执（形状与账本完全一致）。 */
function emptyQuotaRefresh(): AcpQuotaRefreshResponse {
  return {
    ok: false,
    refreshed: false,
    cooldown: false,
    quota: { available: false, pools: [], fetchedAt: null, cooldownRemainingSec: 0 },
  };
}

/** 归一化用量周期（委托账本的唯一实现，异常一律回落 `today`）。 */
function normalizeUsagePeriodSafe(periodRaw: unknown): AcpUsageDashboardResponse['period'] {
  try {
    return normalizeUsagePeriod(periodRaw);
  } catch {
    return 'today';
  }
}

/** 把任意异常收敛为脱敏短码（连接重置视为预期结果）。 */
function describeLauncherError(error: unknown): string {
  if (!error || typeof error !== 'object') return 'launcher_reload_failed';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNREFUSED') {
    return 'launcher_reload_connection_closed';
  }
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'launcher_reload_failed';
}

/** 读取可选 query 参数（URL 不可解析时返回空串）。 */
function readOptionalQuery(req: BridgeRequestLike, name: string): string {
  try {
    const url = new URL(String(req.url ?? ''), 'http://127.0.0.1');
    return (url.searchParams.get(name) ?? '').trim();
  } catch {
    return '';
  }
}
/**
 * 解析 `/events` 的可选 `standalone` query（Step 13C）。
 *
 * - `1` / `true` → 独立 Edge / PWA 窗口；
 * - `0` / `false` → 内置 Aux Pane iframe；
 * - 未传 → `undefined`（协调器继续兼容旧 `standaloneWindow=1` 测试桩）。
 */
function parseStandaloneQuery(req: BridgeRequestLike): boolean | undefined {
  try {
    const raw = (
      new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get(
        'standalone',
      ) ?? ''
    )
      .trim()
      .toLowerCase();
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // URL 不可解析时交由协调器按旧默认值处理。
  }
  return undefined;
}

/**
 * 解析 `/events` 的可选 `visible` query（Step 14-Fix2）。
 *
 * 隐藏的辅助面板重连时可显式传 `visible=0`；未传则按契约视为可见。
 */
function parseVisibleQuery(req: BridgeRequestLike): boolean | undefined {
  try {
    const raw = (
      new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get(
        'visible',
      ) ?? ''
    )
      .trim()
      .toLowerCase();
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // URL 不可解析时按默认可见处理。
  }
  return undefined;
}

function declaredContentLength(req: any): number {
  const raw = req?.headers?.['content-length'];
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : -1;
}

function sendPayloadTooLarge(res: BridgeResponseLike, maxBytes: number): void {
  sendJson(res, 413, {
    error: {
      message: `JSON request body exceeds the bridge limit of ${maxBytes} bytes.`,
      type: 'bridge_payload_too_large',
      limitBytes: maxBytes,
    },
  });
}

/**
 * 路由级 JSON Body 中间件（最大 20MB，零第三方依赖）。
 *
 * 兼容两种宿主形态：
 * 1. ST 已用全局 `bodyParser.json()` 解析 → 直接复用 `req.body`；
 * 2. 独立路由 / 测试桩尚未解析 → 用 Node 原生流读取并按上限截断。
 */
function jsonBodyMiddleware(
  maxBytes: number,
): (req: any, res: any, next: () => void) => void {
  return (req, res, next) => {
    const method = String(req?.method ?? '').toUpperCase();
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
      next();
      return;
    }

    const bridgeRes = res as BridgeResponseLike;
    const invalidJson = (message: string): void => {
      setNoStore(bridgeRes);
      sendJson(bridgeRes, 400, { error: { message, type: 'bridge_invalid_json' } });
    };
    const declared = declaredContentLength(req);

    // ST 全局 body-parser 已解析：直接复用，但仍按声明长度强制 20MB 上限。
    if (req.body !== undefined && !Buffer.isBuffer(req.body)) {
      if (declared > maxBytes) {
        sendPayloadTooLarge(bridgeRes, maxBytes);
        return;
      }
      next();
      return;
    }

    if (declared > maxBytes) {
      sendPayloadTooLarge(bridgeRes, maxBytes);
      try {
        req.resume?.();
      } catch {
        // 忽略流清理失败。
      }
      return;
    }

    // 流已消费但 body 缺失：空请求体按 `{}` 处理，其余无法重新解析则报 400。
    if (req.readableEnded === true || req.complete === true) {
      if (declared <= 0) {
        req.body = {};
        next();
        return;
      }
      invalidJson('Invalid JSON body.');
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      try {
        req.removeListener?.('data', onData);
        req.removeListener?.('end', onEnd);
        req.removeListener?.('error', onError);
      } catch {
        // 忽略。
      }
    };

    const fail = (status: number, message: string, type: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      setNoStore(bridgeRes);
      sendJson(bridgeRes, status, { error: { message, type } });
      // 丢弃剩余上传数据，避免 keep-alive 连接被未读 body 污染。
      try {
        req.resume?.();
      } catch {
        // 忽略。
      }
    };

    const onData = (chunk: unknown): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk as any);
      total += buffer.length;
      if (total > maxBytes) {
        fail(
          413,
          `JSON request body exceeds the bridge limit of ${maxBytes} bytes.`,
          'bridge_payload_too_large',
        );
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        req.body = {};
        next();
        return;
      }
      try {
        const parsed: unknown = JSON.parse(
          Buffer.concat(chunks).toString('utf8'),
        );
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          invalidJson('JSON body must be an object.');
          return;
        }
        req.body = parsed;
        next();
      } catch {
        invalidJson('Invalid JSON body.');
      }
    };

    const onError = (): void => {
      fail(400, 'Failed to read JSON body.', 'bridge_invalid_json');
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  };
}

/**
 * 安全模式下按显式 sessionId 只读装配提示词检视响应。
 *
 * 数据来源只有 agy acp 自己的 transcript_full.jsonl（**只读**）：安全模式没有
 * ACP 引擎，因此 RAM 轨迹必然为空，绝不臆造任何回合。
 *
 * @param pluginDataDir 插件数据目录（用于解析 bridge-config.json 的 acpAppDataDir）。
 * @param sessionId 已通过白名单校验的 ACP 会话 ID。
 * @param chatKey 可选的酒馆聊天键（仅回显，不参与任何磁盘寻址）。
 */
function buildSafeModePromptsResponse(
  pluginDataDir: string,
  sessionId: string,
  chatKey: string,
  focus?: AcpPromptFocus,
): AcpPromptsResponse {
  try {
    const response = buildAcpPromptsResponse({
      engineMode: 'safe',
      sessionId,
      chatKey,
      pluginDataDir,
      tokenEstimator: estimatePromptTextTokens,
    });
    return enrichPromptsResponseWithLedger(response,
      ensureUsageLedger()?.getSessionRecords('local', response.sessionId ?? '') ?? [], focus);
  } catch {
    return emptyAcpPromptsResponse({ engineMode: 'safe', sessionId, chatKey });
  }
}

// 新旧 ST 请求分别可能在 profile 或 user 上提供 handle。冲突时拒绝访问。
export function resolveBridgeAccess(req: { user?: { handle?: unknown; profile?: { handle?: unknown } } }): boolean {
  return [req.user?.handle, req.user?.profile?.handle].every(handle =>
    handle === undefined || handle === 'default-user');
}

// 默认保护整个共享控制面，包括 /events、/status 及精简 Router 的兼容入口。
function guard(handler: (req: any, res: any) => Promise<void> | void) {
  return guardRoute((req, res) => {
    if (!resolveBridgeAccess(req)) {
      sendJson(res, 403, {
        ok: false,
        error: {
          type: 'multi_user_unsupported',
          message: '当前版本仅支持单用户 default-user 实例，其他账户无法访问共享桥接控制面。',
        },
      });
      return;
    }
    return handler(req, res);
  });
}

// 健康探针、Hook 和 /v1 各自沿用原有认证规则。
function guardRoute(
  handler: (req: any, res: any) => Promise<void> | void,
): (req: any, res: any) => void {
  return (req, res) => {
    void Promise.resolve()
      .then(() => handler(req, res))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        try {
          if (!res.headersSent) {
            sendJson(res, 500, { error: { message, type: 'bridge_internal_error' } });
          } else {
            res.end();
          }
        } catch {
          // 忽略。
        }
      });
  };
}

/* ------------------------------------------------------------------ *
 * Step 14-Fix：全局唯一前台主控（Single-Active-Leader）
 * ------------------------------------------------------------------ */

/**
 * 主控判定使用的有效心跳窗口。
 *
 * Step 14-Fix2：静默隐藏页（`hidden && !isLeader`）的心跳会降频到 15s，
 * 因此 SSE 客户端窗口必须 > 15s，避免存活静默页被误判离线。SSE 真断线
 * 由 `close` 事件即时处理，不依赖该窗口；窗口只用于兜底“连接半死”场景。
 */
const LEADER_HEARTBEAT_WINDOW_MS = 20_000;

/**
 * 无 SSE 连接的软主控（HTTP-only / 首屏心跳）窗口。
 *
 * 这类客户端没有 `close` 事件，只能靠心跳判活，因此保持较短窗口以便
 * 真正断线时及时 failover。静默页降频只针对非主控，软主控不受影响。
 */
const LEADER_SOFT_HEARTBEAT_WINDOW_MS = 8_000;

/** 子类内部使用的最小 SSE 客户端视图（字段与协调器实现保持同构）。 */
interface LeaderClientView {
  id: number;
  clientId: string;
  conversationId: string;
  hostBound: boolean;
  explicitlyBound: boolean;
  standaloneWindow?: boolean;
  visible: boolean;
  hasOpenChat: boolean;
  generating: boolean;
  apiConnected: boolean;
  characterName: string;
  chatId: string;
  chatLength?: number;
  connectedAt: number;
  lastHeartbeatAt: number;
  res: BridgeResponseLike;
}

/** 计算客户端当前打开的聊天键；欢迎页 / 无打开聊天恒为空。 */
function leaderClientChatKey(client: LeaderClientView | null | undefined): string {
  if (!client || client.hasOpenChat !== true) return '';
  const characterName = String(client.characterName ?? '').trim();
  const chatId = String(client.chatId ?? '').trim();
  if (!characterName || !chatId) return '';
  return buildChatKey(characterName, chatId);
}

/** 读取会话已绑定的聊天键（兼容空串 / 历史 `::` 占位）。 */
function leaderBoundChatKey(conversation: any): string {
  if (!conversation || typeof conversation !== 'object') return '';
  const characterName = String(conversation.characterName ?? '').trim();
  const chatId = String(conversation.chatId ?? '').trim();
  if (characterName && chatId) return buildChatKey(characterName, chatId);
  const stored = String(conversation.chatKey ?? '').trim();
  return stored && stored !== '::' ? stored : '';
}

interface LeaderClaimResult {
  leaderClientId: string;
  isLeader: boolean;
  leaderVisible: boolean;
  /** 单调递增主控版本号（每次主控 / 可见性变化严格 +1）。 */
  leaderEpoch: number;
  /** 仅在需要显式下发时设置（`true` 生成中延后 / `false` 主控可见拒绝）。 */
  deferred?: boolean;
  reason?: string;
  /** 即使 `deferred: false` 也要在响应中显式下发（同主控 / 拒绝抢权）。 */
  emitDeferred?: boolean;
}

/**
 * 带全局唯一主控仲裁的协调器。
 *
 * 在既有 `BridgeCoordinator` 之上补齐 Step 14-Fix 的服务端契约：
 * - `activeLeaderClientId` 粘性主控：首次连接 / 当前主控离线时晋升；
 * - 生成中锁权：`awaiting_prompt` / `awaiting_completion` 期间拒绝抢主控；
 * - 静默页（standby）心跳只更新存活元数据，绝不对账 / 绝不触发暂停恢复；
 * - 主控 SSE 断开后自动故障转移并广播 `leaderClientId`；
 * - `/complete` 回灌不因短暂 `pausedByMismatch` / `enabled=false` 被拦截。
 *
 * 说明：本类只包装公开行为，不修改协调器持久化格式；所有 leader 状态仅存内存。
 */
export class LeaderAwareBridgeCoordinator extends BridgeCoordinator {
  /** 全局唯一前台主控；空串表示暂无存活客户端。 */
  private activeLeaderClientId = '';
  /** 单调递增主控版本号：切主控或主控可见性变化时严格 +1。 */
  private leaderEpoch = 1;
  /** 上次 epoch 对账状态，避免同一状态重复递增。 */
  private lastLeaderEpochState: { clientId: string; visible: boolean } = {
    clientId: '',
    visible: false,
  };
  /** 退出清理期间禁止 failover 广播。 */
  private shuttingDown = false;
  /**
   * 主控修订号（Step 14-Fix8）。
   *
   * 每发生一次「主控 clientId 归属变化」严格 +1。前端据此判断本页在静默
   * 待机期间是否**真的**被其它 clientId 接管过：只有修订号推进且台上的
   * 不是自己，才允许接管重载；单纯的心跳节流 / 租约过期绝不触发刷新。
   */
  private leaderRevision = 0;
  /**
   * 每个 clientId 最近一次「被其它 clientId 抢走主控」的修订号与对手。
   *
   * `revision === 0` 表示该 clientId 失权以来从未有其它 clientId 上台
   * （典型场景：后台节流导致租约过期，服务端只是把主控清空）。前端凭此
   * 区分「真被接管」与「只是掉线」，从根上消除无端 `location.reload()`。
   */
  private readonly leaderExternalTakeover = new Map<
    string,
    { revision: number; clientId: string }
  >();
  /**
   * 每个 clientId 已经通过「状态 / 接管响应」交付给前端的外部接管修订号
   * （Step 14-Fix9）。
   *
   * 只有已交付过一次的证据才允许在该 clientId 重新夺回主控后的**稳态心跳**里
   * 清除，保证第一条 reclaim 响应仍然携带证据，而 A -> B -> A 不会永久停留
   * 在 `leaderExternalRevision > 0`。
   */
  private readonly leaderTakeoverDelivered = new Map<string, number>();
  /** 主控心跳超时巡检计时器（仅在仍有主控时做 failover）。 */
  private leaderSweepTimer: NodeJS.Timeout | null = null;
  /**
   * 主控主动重载租约（Step 14-Fix3）。
   *
   * 主控页面 `location.reload()` 前登记短期租约；租约期内即使 SSE 断开也
   * 保留原主控并维持 `leaderVisible = true`，避免另一页趁机抢权 / 被
   * failover 扶正，从根上消除“双页选主乒乓重载”。
   */
  private reloadHold: { clientId: string; until: number } | null = null;
  /**
   * 尚未建立 SSE 的心跳客户端（兼容 F5 首屏 / 旧版 HTTP-only 页面）。
   *
   * 不再限制“必须完全没有 SSE 客户端”；只要软主控心跳仍新鲜，就必须
   * 保持粘性，否则新 claim 的主控会在 1ms 内被旧 SSE 客户端顶掉。
   *
   * `explicitClaim` 区分「普通 HTTP 心跳被动上位」与「用户 / 前端显式接管」：
   * 只有后者才允许在真实 SSE 已上线时继续保持短时粘性等待建连；前者一旦
   * 出现可接管的可见活 SSE 候选必须立即让位，避免无 SSE 的旧页面锁死主控。
   */
  private readonly heartbeatOnlyPresence = new Map<
    string,
    { lastSeenAt: number; visible: boolean; explicitClaim: boolean }
  >();
  /**
   * 主控最新已知可见性（`leaderClientId -> visible`）。
   *
   * 只在 SSE 连接 / 心跳 / `claim-leader` 明确上报时更新；连接建立时默认
   * `true`（旧客户端不传 `visible` 时按可见处理）。Step 14-Fix6：可见性
   * 仅用于状态观察与 failover 选择可见候选，不再授权对存活主控的自动抢权。
   */
  private readonly clientVisibleState = new Map<string, boolean>();
  /**
   * 每个 clientId 最近一次真实心跳时间。
   *
   * 用于区分“从未心跳、仅 claim 过的启动瞬态”与“真正上报过隐藏态的
   * 重连页面”：前者 SSE 初始可见性必须默认 `true`，绝不让启动期的
   * 瞬态 `visible=false` 永久污染 `leaderVisible`。
   */
  private readonly lastHeartbeatSeenAt = new Map<string, number>();

  constructor(options: CoordinatorOptions) {
    super(options);

    // 既有协调器在若干路径直接用 `currentStPresence()` / `refreshUiPresence()`
    // 观测“当前酒馆聊天”。多页面场景下这些观测必须只看主控，否则静默页
    // 的心跳会把主控的绑定顶掉，重新引入 1.5 秒乒乓震荡。
    const self = this as any;
    const originalPresence = self.currentStPresence.bind(this);
    const originalRefreshPresence = self.refreshUiPresence.bind(this);
    self.currentStPresence = () => this.leaderAwarePresence(originalPresence);
    self.refreshUiPresence = (fallback?: Record<string, any>) =>
      this.leaderAwareRefreshUiPresence(originalRefreshPresence, fallback);

    // Step 14-Fix3：HELLO 由基类直接构造，不经过 buildStatusPayload；
    // 在此统一为 HELLO / STATUS_UPDATE 附加 leader 三元组（含 epoch）。
    // Step 14-Fix8：同时附加全局主控修订号，前端据此判断本页失权期间是否
    // 真有其它 clientId 上台（无则切回前台时静默恢复，绝不重载页面）。
    const originalAllocateEvent = self.allocateEvent.bind(this);
    self.allocateEvent = (type: string, payload: unknown) => {
      if (type === 'HELLO' || type === 'STATUS_UPDATE') {
        const base =
          payload && typeof payload === 'object'
            ? (payload as Record<string, unknown>)
            : {};
        return originalAllocateEvent(type, {
          ...base,
          ...(type === 'HELLO' ? { canRestartService: !!serviceManager(pluginDataDirRef) } : {}),
          leaderClientId: this.activeLeaderClientId,
          leaderVisible: this.isLeaderVisible(),
          leaderEpoch: this.syncLeaderEpoch(),
          leaderRevision: this.leaderRevision,
          // #8 / W8 项 2：首屏 HELLO 同样携带**纯内存缓存**的账号与登录态，
          // 让状态栏额度胶囊不点「刷新额度」也能首次渲染出正确 tooltip 首行。
          // 红线：只读内存快照（零子进程 / 零网络），未探测到即如实空串 + false。
          ...buildAccountSnapshotFields(),
        });
      }
      return originalAllocateEvent(type, payload);
    };

    // 心跳超时即使没有任何新请求到达，也必须在有限时间内完成 failover。
    const sweep = setInterval(() => {
      if (this.shuttingDown) return;
      const now = Date.now();
      // 重载租约到期：先清除租约，再走正常 failover；若页面已重连，
      // handleSse 已在建连时清除租约。
      this.expireReloadHold(now);
      if (!this.activeLeaderClientId) return;
      const leader = this.findClient(this.activeLeaderClientId);
      if (leader && this.isClientAlive(leader, now)) return;
      if (this.isReloadHoldActive(this.activeLeaderClientId, now)) return;
      const soft = this.heartbeatOnlyPresence.get(this.activeLeaderClientId);
      // 软主控（HTTP-only / 首屏 / 刚 claim 未建连）只要仍新鲜就保持粘性；
      // 与 ensureLeader 同口径，避免巡检把有效主控提前撤销。
      if (
        soft &&
        now - soft.lastSeenAt < LEADER_SOFT_HEARTBEAT_WINDOW_MS
      ) {
        return;
      }
      // Step 14-Fix8：巡检判过期只会清空主控 / 扶正可见候选，绝不把过期
      // 视为「被其它 clientId 接管」，因此不会污染 externalReplace 证据。
      this.ensureLeader('heartbeat_timeout');
    }, 2_000);
    sweep.unref?.();
    this.leaderSweepTimer = sweep;
  }

  /** 只读诊断入口：当前全局主控 clientId（空串表示无）。 */
  getActiveLeaderClientId(): string {
    return this.activeLeaderClientId;
  }

  override getSnapshot(): Record<string, unknown> {
    return {
      ...super.getSnapshot(),
      leaderClientId: this.activeLeaderClientId,
      leaderVisible: this.isLeaderVisible(),
      leaderEpoch: this.getLeaderEpoch(),
      leaderAlive: this.findAliveLeaderClient() !== null,
    };
  }

  /** 当前主控版本号（每次主控 / 可见性变化严格递增）。 */
  getLeaderEpoch(): number {
    this.syncLeaderEpoch();
    return this.leaderEpoch;
  }

  /** 当前主控修订号（只有主控归属变化才 +1，Step 14-Fix8）。 */
  getLeaderRevision(): number {
    return this.leaderRevision;
  }

  /** 当前主控是否可见；无存活主控恒为 `false`。 */
  getLeaderVisible(): boolean {
    return this.isLeaderVisible();
  }

  /** 状态快照统一附加 `leaderClientId` / `leaderVisible` / `leaderEpoch`。 */
  override buildStatusPayload(
    conversationId = '',
    boundConversationId?: string,
    overrides: Partial<StatusUpdatePayload> = {},
    options: { preserveConversation?: boolean } = {},
  ): StatusUpdatePayload {
    // Safe Mode 载荷 100% 纯净：不附加任何 ACP 引擎字段。
    const payload = this.buildBaseStatusPayload(
      conversationId,
      boundConversationId,
      overrides,
      options,
    );
    return {
      ...payload,
      leaderClientId: this.activeLeaderClientId,
      leaderVisible: this.isLeaderVisible(),
      leaderEpoch: this.syncLeaderEpoch(),
    } as StatusUpdatePayload;
  }

  /** 为公开 GET 路由提供「本页视角」的修订号三元组。 */
  buildLeaderRevisionFields(clientId = ''): {
    leaderRevision: number;
    leaderExternalRevision: number;
    leaderExternalClientId: string;
  } {
    return this.leaderRevisionFields(clientId);
  }

  /**
   * PREPARE_TURN 派发目标：优先当前主控；主控已离线时先 failover 再派发。
   * 主控若是没有任何 SSE 的软主控，则从存活 SSE 客户端中兜底选主控。
   *
   * 静默页绝不被直接选中：主控若明确绑定在其它会话且不可跨会话服务，
   * 宁可返回 null 让上层给出“面板未连接”提示，也绝不把 PREPARE 错位派发。
   *
   * Step 14-Fix10：浏览器把后台标签页的定时器节流到 60 秒以上时，页面的
   * 心跳会远超 20 秒窗口，但 SSE 长连接依然完好。此时正常存活池为空，
   * 若直接返回 null 就会把仍然健康的酒馆窗口误判成「面板未连接」。
   * 因此仅在主路径（当前活主控 + 20 秒存活池）全部落空且没有重载租约时，
   * 才追加一次「后台隐藏且 SSE 传输完好」的兜底恢复。
   */
  override selectLeaderClient(conversationId: string): any {
    const leaderId = this.ensureLeader('prepare');
    const wanted = String(conversationId ?? '').trim();
    const conversationEnabled =
      !!wanted &&
      (this as any).state?.conversations?.[wanted]?.enabled === true;
    let leader = leaderId ? this.findClient(leaderId) : null;
    // 该 clientId 仍处于重载租约期时，保持原逻辑等待同 ID 重连。
    const reloadHeld =
      !!leaderId && this.isReloadHoldActive(leaderId, Date.now());
    if (!leader || !this.isClientAlive(leader)) {
      // 兜底防线：主控是没有任何 SSE 的软主控时，绝不让它把 PREPARE 锁死。
      const fallback = reloadHeld
        ? null
        : this.pickPrepareFailoverCandidate(wanted, conversationEnabled);
      if (fallback) {
        // 找到合法的活 SSE 候选：立即扶正为真主控，再继续原有派发流程。
        this.setLeader(fallback.clientId, 'prepare_failover_soft_leader');
        leader = fallback;
      } else {
        // Step 14-Fix10：主路径全部落空后，才尝试唤醒「后台隐藏但 SSE
        // 传输完好」的合法窗口；前台僵死页绝不在此被误恢复。
        const hiddenRescued = reloadHeld
          ? null
          : this.pickHiddenThrottledSseCandidate(wanted, conversationEnabled);
        if (!hiddenRescued) {
          bridgeLog(
            `prepare no live leader conversationId=${shortId(conversationId)}`,
          );
          return null;
        }
        leader = hiddenRescued;
      }
    }

    const leaderConversationId = String(leader.conversationId ?? '').trim();
    const aliveClients = this.allClients().filter((client) =>
      this.isClientAlive(client),
    );
    const visibleAliveCount = aliveClients.filter(
      (client) => client.visible,
    ).length;
    // 与既有协调器一致的「显式开启会话 + 唯一可见面板」兜底重绑；
    // 其余情况下主控若明确服务其它会话，宁可不派发，也绝不把 PREPARE
    // 错位交给静默页。
    //
    // Step 14-Fix10：兜底恢复出来的后台隐藏窗口同样必须能通过本校验——
    // 候选条件被严格限定为「精确会话匹配 / 独立窗口 / 未绑定草稿面板」
    // 三者之一，因此这里既有的判定与按需重绑逻辑无需放宽。
    const eligible =
      !wanted ||
      !leaderConversationId ||
      leaderConversationId === wanted ||
      leader.standaloneWindow === true ||
      (conversationEnabled &&
        leader.visible &&
        visibleAliveCount === 1);
    if (!eligible) {
      bridgeLog(
        `prepare leader ineligible clientId=${shortId(leader.clientId)} conversationId=${shortId(wanted)} leaderConversationId=${shortId(leaderConversationId)}`,
      );
      return null;
    }

    if (wanted && leaderConversationId !== wanted) {
      try {
        (this as any).bindClientToConversation(leader, wanted);
      } catch {
        // 重绑失败时保持原绑定，绝不阻断派发。
      }
    }
    return leader;
  }

  override handleSse(
    req: BridgeRequestLike,
    res: BridgeResponseLike,
    options: { standalone?: boolean } = {},
  ): void {
    super.handleSse(req, res, options);

    const added = this.allClients().find((client) => client.res === res);
    if (added) {
      // Step 14-Fix2：SSE 建连时记录初始可见性。未显式声明时默认可见；
      // 同 ID 重连沿用上一连接已知状态，避免隐藏页重连被误判为可见。
      // Step 14-Fix3：从未发送过真实心跳（仅启动期瞬态 claim）的客户端
      // 一律默认 `visible = true`，绝不让启动期 `visible=false` 污染主控。
      const declaredVisible = parseVisibleQuery(req);
      // Step 14-Fix3：只有“确实发过真实心跳”的客户端才允许沿用历史可见性。
      // `heartbeatOnlyPresence` 也会被 claim 写入，不能作为心跳证据，否则
      // 启动期瞬态 `visible=false` 会污染 SSE 初始可见性；而
      // `lastHeartbeatSeenAt` 跨连接保留，可让隐藏页 F5 重连沿用隐藏态。
      const hadRealHeartbeat = this.lastHeartbeatSeenAt.has(added.clientId);
      const visible =
        declaredVisible ??
        (hadRealHeartbeat
          ? this.clientVisibleState.get(added.clientId) ?? true
          : true);
      added.visible = visible;
      this.clientVisibleState.set(added.clientId, visible);
      // 同 ID 的 SSE 已建立：删除软主控记录，主控由真实连接接管。
      this.heartbeatOnlyPresence.delete(added.clientId);
      // Step 14-Fix3：主控重连成功，立即解除重载租约，恢复普通心跳判活。
      if (this.reloadHold?.clientId === added.clientId) {
        this.reloadHold = null;
        bridgeLog(
          `reload hold cleared clientId=${shortId(added.clientId)} reason=sse_reconnect`,
        );
      }
      const onClose = (): void => this.handleSseClientClosed(added.clientId);
      try {
        res.on('close', onClose);
      } catch {
        // 测试桩 / 已关闭连接无法注册监听时安全忽略。
      }
      try {
        req.on('close', onClose);
      } catch {
        // 同上。
      }
      // Step 4：空白页 Aux Pane 一步开新档并 toggleConversation 交接给新对话后，
      // 旧页签已主动上报 visible=false 让位；新对话的可见 Aux Pane 一旦连上 SSE，
      // 立即晋升为主控，避免新面板落入静默待机导致首轮回写无法同步显示。
      if (
        added.hostBound === true &&
        added.standaloneWindow !== true &&
        added.visible !== false &&
        added.conversationId &&
        added.conversationId === this.getActiveAgyConversationId() &&
        this.activeLeaderClientId &&
        this.activeLeaderClientId !== added.clientId
      ) {
        const currentLeader = this.findClient(this.activeLeaderClientId);
        if (currentLeader && currentLeader.visible === false) {
          this.setLeader(added.clientId, 'sse_connect_aux_handoff');
          // 若同会话首轮刚注入完、正处于等待回写阶段，同步把回合归属交给新 Aux Pane，
          // 确保 TURN_COMPLETED 直接落到用户眼前的新面板。
          const activeTurn = (this as any).activeTurn as
            | {
                conversationId?: string;
                state?: string;
                leaderClientId?: string;
              }
            | null
            | undefined;
          if (
            activeTurn &&
            activeTurn.conversationId === added.conversationId &&
            activeTurn.state === 'awaiting_completion'
          ) {
            activeTurn.leaderClientId = added.clientId;
            bridgeLog(
              `turn leader handed off to=${shortId(added.clientId)} conversationId=${shortId(added.conversationId)}`,
            );
          }
        }
      }
    }
    this.ensureLeader('sse_connect');
  }

  /**
   * `/ui/heartbeat`：先更新存活元数据，再做主控仲裁与（仅主控的）绑定对账。
   *
   * 静默页心跳绝不进入 `reconcileActiveBinding`，因此不会触发
   * `binding mismatch pause/resume`；生成中的主控心跳同样跳过对账。
   */
  override handleHeartbeat(
    body: Record<string, any>,
    options: { remoteLan?: boolean } = {},
  ): Record<string, unknown> {
    const now = Date.now();
    (this as any).lastUiHeartbeatAt = now;
    // 局域网远程客户端的视角必须原样透传给基类：基类据此完全跳过 PC 侧
    // 的主控绑定对账，只按该客户端自己打开的酒馆聊天维护状态。
    const heartbeatOptions = { remoteLan: options?.remoteLan === true };

    const clientId = String(body.clientId ?? '').trim();
    const conversationId = String(body.conversationId ?? '').trim();
    const client = this.findClient(clientId);
    const reportedVisible =
      typeof body.visible === 'boolean' ? body.visible : undefined;
    const reloading = body.reloading === true;

    // Step 14-Fix3：登记真实心跳时间，SSE 建连时据此判断是否可以沿用
    // 历史可见性（从未心跳过的启动瞬态一律按可见处理）。
    if (clientId) this.lastHeartbeatSeenAt.set(clientId, now);

    // Step 14-Fix2：先记录可见性变化，再进入仲裁，保证“隐藏主控”当拍
    // 广播生效（心跳响应读取最新值）。Step 14-Fix6：该可见性仅用于状态
    // 观察 / failover 选可见候选，绝不触发对存活主控的自动抢权。
    let leaderVisibilityChanged = false;
    if (clientId && reportedVisible !== undefined) {
      const previousVisible =
        this.clientVisibleState.get(clientId) ??
        (client ? client.visible : true);
      this.clientVisibleState.set(clientId, reportedVisible);
      leaderVisibilityChanged =
        clientId === this.activeLeaderClientId &&
        reportedVisible !== previousVisible;
    } else if (clientId && !this.clientVisibleState.has(clientId)) {
      // 兼容旧客户端：从未上报过 `visible` 时按可见处理。
      this.clientVisibleState.set(clientId, true);
    }

    if (client) {
      if (reportedVisible !== undefined) client.visible = reportedVisible;
      this.updateClientMetadata(client, body);
      client.lastHeartbeatAt = now;
      this.heartbeatOnlyPresence.delete(clientId);
      try {
        (this as any).refreshStandalonePresence?.();
      } catch {
        // 独立窗口在线标记写入失败不影响心跳。
      }
    } else if (clientId) {
      // 兼容尚未建立 SSE 的首屏 / HTTP-only 页面：记录软存活，等待真实连接。
      // 普通心跳只提供被动存活证据，绝不能抹掉该 clientId 已有的显式 claim 标记。
      const previousSoft = this.heartbeatOnlyPresence.get(clientId);
      this.heartbeatOnlyPresence.set(clientId, {
        lastSeenAt: now,
        visible: this.clientVisibleState.get(clientId) !== false,
        explicitClaim: previousSoft?.explicitClaim === true,
      });
    }

    // Step 14-Fix3：主控主动重载租约。
    // - `reloading: true`：仅当前主控可登记短期租约；
    // - 任何非 reloading 的正常心跳都视为已恢复，但要等本拍主控仲裁完成
    //   后再清除租约，避免重载恢复窗口内被 Standby 同拍抢走主控。
    const recoveringReloadLeader =
      !!clientId &&
      clientId === this.activeLeaderClientId &&
      !reloading &&
      this.reloadHold?.clientId === clientId;
    if (clientId && clientId === this.activeLeaderClientId && reloading) {
      this.registerReloadHold(clientId, body);
    }
    const hasSseClients = this.allClients().length > 0;
    let leaderDeferred = false;
    let isLeader = false;

    if (!hasSseClients) {
      // 完全没有 SSE 连接时，由最近心跳客户端充当软主控；既有首屏绑定 /
      // 一致性对账行为保持不变。真实 SSE 建立后立即由连接仲裁接管。
      if (clientId) {
        const currentId = this.activeLeaderClientId;
        if (body.claimLeader === true) {
          // Step 14-Fix3 / 14-Fix6：心跳附带的 claim 属于自动申请，仅当服务端
          // 无存活主控时才晋升，绝不强踢存活主控（含后台隐藏的软主控）。
          const claim = this.claimLeaderInternal(
            clientId,
            'heartbeat_claim',
            { onlyIfLeaderHidden: true },
          );
          leaderDeferred = claim.deferred === true;
          isLeader = claim.isLeader;
        } else if (currentId === clientId) {
          isLeader = true;
        } else {
          const requesterVisible =
            this.clientVisibleState.get(clientId) !== false;
          const currentSoft = currentId
            ? this.heartbeatOnlyPresence.get(currentId)
            : undefined;
          const currentFresh =
            !!currentId &&
            !!currentSoft &&
            now - currentSoft.lastSeenAt < LEADER_SOFT_HEARTBEAT_WINDOW_MS;
          if (
            !currentId ||
            (!currentFresh && !this.isReloadHoldActive(currentId, now))
          ) {
            if (requesterVisible) {
              // 无存活主控 / 原主控已过期：可见的 HTTP-only 页面自然晋升。
              this.setLeader(clientId, 'heartbeat_only');
              isLeader = true;
            } else {
              // 隐藏页面绝不自动扶正为主控；顺手清空已过期的软主控。
              this.ensureLeader('heartbeat_only_expired');
            }
          }
        }
      }
    } else {
      if (body.claimLeader === true && clientId) {
        leaderDeferred =
          this.claimLeaderInternal(clientId, 'heartbeat_claim', {
            onlyIfLeaderHidden: true,
          }).deferred === true;
      } else {
        this.ensureLeader('heartbeat');
      }
      isLeader =
        clientId.length > 0 && clientId === this.activeLeaderClientId;
    }

    // 仲裁完成后才清除重载租约：本拍内仍把原主控视为存活且可见，
    // 防止同 ID 尚未重连时被其它页面趁机接管。
    if (recoveringReloadLeader && this.reloadHold?.clientId === clientId) {
      this.reloadHold = null;
      bridgeLog(
        `reload hold cleared clientId=${shortId(clientId)} reason=heartbeat`,
      );
    }

    try {
      (this as any).refreshUiPresence?.(body);
    } catch {
      // UI 摘要刷新失败不影响心跳响应。
    }

    const turn = (this as any).activeTurn as
      | { state?: string; conversationId?: string }
      | null;
    const generating =
      !!turn &&
      (turn.state === 'awaiting_prompt' ||
        turn.state === 'awaiting_completion');
    // Step 14-Fix9：宿主显式绑定的内置面板只看自己那个 AGY 会话的绑定 /
    // 暂停状态，绝不把全局 activeAgyConversationId 的历史状态套到它头上。
    const hostScopedConversationId = this.hostScopedHeartbeatConversationId(
      body,
      client,
    );
    // 生成中：即便主控上报了不同聊天也绝不执行对账 / 暂停，保证 ST 的
    // `/v1/chat/completions` 流不被中途打断。静默页在任何时候都不对账。
    // 局域网远程客户端的心跳必须完全跳过 PC 侧的绑定 / 对账分支：
    // 它只按自己打开的酒馆聊天维护状态（由基类的远程分支统一处理）。
    if (
      heartbeatOptions.remoteLan !== true &&
      isLeader &&
      !generating &&
      (client || !hasSseClients)
    ) {
      this.applyLeaderHeartbeatBinding(
        body,
        client,
        conversationId,
        hostScopedConversationId,
      );
      // 阶段 ②：主控心跳发现「已打开匹配聊天且不在生成中」时自动补推断联
      // 期间完成的回复。新 SSE 重连后的第一拍心跳立刻补推，常规 3 秒心跳
      // 受 5 秒节流保护，绝不在前端写盘期间重复触发。
      this.maybeDeliverPendingWriteback(client, 'leader_heartbeat');
    }

    // Step 14-Fix2：主控可见性变化必须当拍广播，前端据此判断「面板被切走」
    // 与「面板仍可见」两种场景。不可见与生成锁权无关，只广播状态。
    if (leaderVisibilityChanged && this.activeLeaderClientId === clientId) {
      bridgeLog(
        `leader visibility changed clientId=${shortId(clientId)} visible=${reportedVisible === true}`,
      );
      this.broadcastLeaderStatus('leader_visibility_changed');
    }

    // Step 14-Fix9：已重新夺回主控的客户端，在证据交付过一次之后的稳态
    // 心跳里清除陈旧的外部接管记录，A -> B -> A 不再永久中毒。
    this.clearReclaimedLeaderTakeover(clientId, {
      isLeader,
      steady: !!client && !generating && !leaderDeferred && !reloading,
    });

    // 远程视角：直接委托基类完成「按聊天反查绑定 + pausedByMismatch 自动恢复
    // + 待补写投递」，本子类此前的存活性 / 主控仲裁只更新页面级元数据。
    if (heartbeatOptions.remoteLan === true) {
      const remoteResult = super.handleHeartbeat(body, heartbeatOptions);
      return {
        ...remoteResult,
        leaderClientId: this.activeLeaderClientId,
        leaderVisible: this.isLeaderVisible(),
        leaderEpoch: this.syncLeaderEpoch(),
        ...this.leaderRevisionFields(clientId),
        isLeader,
        ...(leaderDeferred ? { leaderDeferred: true } : {}),
      };
    }

    const targetConversationId =
      hostScopedConversationId || this.heartbeatConversationId(body, client);
    const targetConversation = targetConversationId
      ? (this as any).conversationStateFor?.(targetConversationId)
      : undefined;
    // 标题是「旁路增强」：异步节流刷新，绝不阻塞本拍心跳响应。
    try {
      (this as any).maybeRefreshConversationTitle?.(targetConversationId);
    } catch {
      // 标题刷新异常绝不影响心跳。
    }
    return {
      ok: true,
      ...this.buildHeartbeatStatusFields(targetConversationId, {
        hostScoped: Boolean(hostScopedConversationId),
      }),
      boundConversationTitle: String(
        targetConversation?.conversationTitle ?? '',
      ),
      activeTurnState: this.getActiveTurnState(),
      bridgeModel: BRIDGE_MODEL,
      leaderClientId: this.activeLeaderClientId,
      leaderVisible: this.isLeaderVisible(),
      leaderEpoch: this.syncLeaderEpoch(),
      // Step 14-Fix8：本 clientId 视角的「是否被其它 clientId 接管过」证据。
      ...this.leaderRevisionFields(clientId),
      isLeader,
      ...(leaderDeferred ? { leaderDeferred: true } : {}),
    };
  }

  /**
   * 显式接管 / 无存活主控时的自动接管（`POST /ui/claim-leader`）。
   *
   * Step 14-Fix6（方案 2）：`onlyIfLeaderHidden: true` 仅在服务端无存活主控
   * 时晋升；主控存活期间（含后台隐藏）一律拒绝，绝不自动踢掉在线主控。
   */
  claimLeader(body: Record<string, any>): {
    ok: boolean;
    leaderClientId: string;
    isLeader: boolean;
    leaderVisible: boolean;
    leaderEpoch: number;
    deferred?: boolean;
    reason?: string;
  } {
    const clientId = String(body.clientId ?? '').trim();
    if (!clientId) {
      return {
        ok: false,
        leaderClientId: this.activeLeaderClientId,
        isLeader: false,
        leaderVisible: this.isLeaderVisible(),
        leaderEpoch: this.syncLeaderEpoch(),
        reason: 'invalid_client_id',
      };
    }

    const onlyIfLeaderHidden = body.onlyIfLeaderHidden === true;
    const reloading = body.reloading === true;
    const client = this.findClient(clientId);
    if (client) {
      if (typeof body.visible === 'boolean') {
        client.visible = body.visible;
        this.clientVisibleState.set(clientId, body.visible);
      } else if (!this.clientVisibleState.has(clientId)) {
        this.clientVisibleState.set(clientId, true);
      }
      const requestedConversationId = String(
        body.conversationId ?? '',
      ).trim();
      // 显式接管时允许携带当前会话 ID；只更新内存身份，保持后续心跳
      // 仍可按新聊天自然刷新（绝不锁定 explicitlyBound）。
      if (requestedConversationId && !client.explicitlyBound) {
        client.conversationId = requestedConversationId;
      }
      // Step 14-Fix3：claim 可顺带刷新展示元数据（不触碰 hasOpenChat / generating
      // 等回合态，避免缺失字段把主控观测值误清零）。
      if (body.characterName !== undefined) {
        client.characterName = String(body.characterName ?? '');
      }
      if (body.chatId !== undefined) {
        client.chatId = String(body.chatId ?? '');
      }
      if (body.standalone !== undefined) {
        client.standaloneWindow = body.standalone === true;
      }
      if (body.standaloneWindow !== undefined) {
        client.standaloneWindow = body.standaloneWindow === true;
      }
      if (body.hostBound === true && requestedConversationId) {
        client.hostBound = true;
      }
    } else if (clientId) {
      // 该客户端正在发起接管请求，本身就是存活证据；记录软存活，
      // 兼容尚未建立 SSE 的首屏 / HTTP-only 页面。
      if (typeof body.visible === 'boolean') {
        this.clientVisibleState.set(clientId, body.visible);
      }
      this.heartbeatOnlyPresence.set(clientId, {
        lastSeenAt: Date.now(),
        visible: this.clientVisibleState.get(clientId) !== false,
        // 显式接管（onlyIfLeaderHidden !== true）才登记显式 claim 标记；
        // 自动申请只算被动存活，且绝不能抹掉已存在的显式 claim 标记。
        explicitClaim:
          onlyIfLeaderHidden === false ||
          this.heartbeatOnlyPresence.get(clientId)?.explicitClaim === true,
      });
    }

    const result = this.claimLeaderInternal(
      clientId,
      onlyIfLeaderHidden ? 'auto_takeover_vacant_leader' : 'explicit_claim',
      { onlyIfLeaderHidden, reloading, reloadHoldMs: body.reloadHoldMs },
    );
    // Step 14-Fix9：本次 claim 响应会携带「本页视角」的外部接管证据。
    // 成功夺回主控时登记已交付，下一次稳态心跳即可清除陈旧记录。
    if (result.isLeader) {
      this.noteLeaderTakeoverDelivered(clientId);
    }
    return {
      ok: true,
      leaderClientId: result.leaderClientId,
      isLeader: result.isLeader,
      leaderVisible: result.leaderVisible,
      leaderEpoch: result.leaderEpoch,
      // Step 14-Fix8：claim 响应同样携带「本 clientId 视角」的外部接管证据，
      // 保证切回前台后第一条 claim 就能决定「重载」还是「静默恢复」。
      ...this.leaderRevisionFields(clientId),
      // 正常接管省略 `deferred`（缺省即 false，兼容旧客户端）；被拒绝 /
      // 延后 / 本就是主控时显式下发，便于前端区分状态。
      ...(result.emitDeferred ? { deferred: result.deferred === true } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    };
  }

  /**
   * `/complete` 回灌加固。
   *
   * 只要 activeTurn 仍处于 `awaiting_completion` 且会话匹配，就必须放行；
   * 短暂 `pausedByMismatch` / `enabled=false` 不得阻断。流提前关闭时输出
   * 明确的 `[bridge] complete stream already closed ...` 便于现场排查。
   */
  override handleComplete(
    body: Record<string, any>,
  ): ReturnType<BridgeCoordinator['handleComplete']> {
    const turn = (this as any).activeTurn as
      | {
          conversationId?: string;
          turnToken?: string;
          state?: string;
          pendingCompletion?: { res?: BridgeResponseLike } | null;
        }
      | null;
    const conversationId = String(body.conversationId ?? '').trim();
    if (
      turn &&
      turn.state === 'awaiting_completion' &&
      conversationId &&
      conversationId === String(turn.conversationId ?? '')
    ) {
      const res = turn.pendingCompletion?.res;
      if (res && (res.writableEnded || res.destroyed)) {
        bridgeLog(
          `complete stream already closed conversationId=${shortId(conversationId)} turnToken=${shortId(turn.turnToken)} writableEnded=${res.writableEnded === true} destroyed=${res.destroyed === true}`,
        );
      }
      const conversation = (this as any).conversationStateFor?.(
        conversationId,
      ) as { enabled?: boolean; pausedByMismatch?: boolean } | undefined;
      if (
        conversation &&
        (conversation.pausedByMismatch === true ||
          conversation.enabled === false)
      ) {
        bridgeLog(
          `complete bypass paused conversationId=${shortId(conversationId)} pausedByMismatch=${conversation.pausedByMismatch === true} enabled=${conversation.enabled === true}`,
        );
      }
    }
    return super.handleComplete(body);
  }

  override shutdown(): void {
    this.shuttingDown = true;
    if (this.leaderSweepTimer) {
      clearInterval(this.leaderSweepTimer);
      this.leaderSweepTimer = null;
    }
    try {
      super.shutdown();
    } finally {
      this.activeLeaderClientId = '';
      this.clientVisibleState.clear();
      this.heartbeatOnlyPresence.clear();
      this.lastHeartbeatSeenAt.clear();
      this.reloadHold = null;
      this.lastLeaderEpochState = { clientId: '', visible: false };
      // Step 14-Fix8：修订号 / 外部接管证据同为纯内存状态，退出时一并清理。
      this.leaderRevision = 0;
      this.leaderExternalTakeover.clear();
      this.leaderTakeoverDelivered.clear();
    }
  }

  /* ------------------------------------------------------------------ *
   * 主控仲裁内部实现
   * ------------------------------------------------------------------ */

  /** Step 15：调试遥测读取当前主控 clientId（基类钩子实现）。 */
  protected override getActiveLeaderClientIdForDebug(): string {
    return this.activeLeaderClientId;
  }

  private allClients(): LeaderClientView[] {
    const clients = (this as any).sseClients as
      | Set<LeaderClientView>
      | undefined;
    return clients ? [...clients] : [];
  }

  private findClient(clientId: string): LeaderClientView | null {
    if (!clientId) return null;
    for (const client of this.allClients()) {
      if (client.clientId === clientId) return client;
    }
    return null;
  }

  private isClientAlive(
    client: LeaderClientView | null | undefined,
    now = Date.now(),
  ): boolean {
    if (!client) return false;
    if (client.res.writableEnded || client.res.destroyed) return false;
    const lastSeen =
      client.lastHeartbeatAt > 0 ? client.lastHeartbeatAt : client.connectedAt;
    return now - lastSeen < LEADER_HEARTBEAT_WINDOW_MS;
  }

  /**
   * SSE 传输层是否完好（Step 14-Fix10）。
   *
   * 本判断**只**看连接本身的终态标记，完全不看心跳新鲜度：后台标签页被
   * 浏览器节流后心跳会断档 60 秒以上，但 `res` 仍可正常写入，向它派发
   * `PREPARE_TURN` 时页面会在毫秒级被唤醒消费。
   *
   * 绝不作为「页面存活」的唯一依据：仅用于 20 秒存活池判空后的兜底通道，
   * 且必须叠加「明确后台隐藏」与「会话归属合法」两道约束才可放行。
   */
  private isSseTransportIntact(
    client: LeaderClientView | null | undefined,
  ): boolean {
    if (!client) return false;
    const res = client.res as any;
    if (!res) return false;
    if (res.writableEnded === true) return false;
    if (res.destroyed === true) return false;
    // 底层 TCP 已销毁时 `res` 的标记可能滞后一拍，必须一并检查 socket。
    if (res.socket?.destroyed === true) return false;
    return true;
  }

  /**
   * 后台隐藏且 SSE 传输完好的兜底候选（Step 14-Fix10）。
   *
   * 调用时机被严格限定在 `selectLeaderClient` 的主路径全部落空之后，
   * 用于修复线上实测问题：独立酒馆窗口切到后台后，Chrome/Edge 把前端
   * `setInterval` 心跳节流到 60 秒以上，服务端 20 秒窗口把它误判离线并
   * 报「面板未连接」，而这条 SSE 长连接其实一直在线。
   *
   * 候选必须同时满足：
   * 1. SSE 传输完好（不是半死连接）；
   * 2. 明确处于后台隐藏态（`visible === false`）——前台可见却超时说明
   *    页面卡死 / 僵尸，绝不能借本兜底复活，完整保留既有僵死检测语义；
   * 3. 会话归属合法——绝不把绑定在其它会话的非独立窗口跨会话拉来服务。
   *
   * 排序：精确会话匹配 > 独立窗口 > 最近心跳 > 最近建连。
   * 命中前还会用一次真实 SSE 写探针（`res.write`）确认连接确实可写。
   */
  private pickHiddenThrottledSseCandidate(
    wanted: string,
    conversationEnabled: boolean,
  ): LeaderClientView | null {
    const now = Date.now();
    const conversationIdOf = (client: LeaderClientView): string =>
      String(client.conversationId ?? '').trim();

    const candidates = this.allClients().filter((client) => {
      if (!this.isSseTransportIntact(client)) return false;
      // 前台可见页超时属于僵死，绝不纳入本兜底。
      if (this.isClientVisible(client)) return false;
      const clientConversationId = conversationIdOf(client);
      const unboundDraft = clientConversationId.length === 0;
      const standalone = client.standaloneWindow === true;
      if (wanted) {
        // 绝不跨会话错派：只允许精确匹配、独立窗口或未绑定草稿面板。
        return (
          clientConversationId === wanted || standalone || unboundDraft
        );
      }
      // 无目标会话时只允许未绑定草稿面板或独立窗口。
      return unboundDraft || standalone;
    });
    if (candidates.length === 0) return null;

    const rankOf = (client: LeaderClientView): number => {
      if (!wanted) return 0;
      const clientConversationId = conversationIdOf(client);
      if (clientConversationId === wanted) return 2;
      if (client.standaloneWindow === true) return 1;
      return 0;
    };

    const ordered = [...candidates].sort((left, right) => {
      const rankDiff = rankOf(right) - rankOf(left);
      if (rankDiff !== 0) return rankDiff;
      const heartbeatDiff =
        (right.lastHeartbeatAt || right.connectedAt) -
        (left.lastHeartbeatAt || left.connectedAt);
      if (heartbeatDiff !== 0) return heartbeatDiff;
      return right.connectedAt - left.connectedAt;
    });

    for (const candidate of ordered) {
      // 实时写探针：只有真正可写才证明这条 SSE 依然活着。
      try {
        candidate.res.write(': prepare-probe\n\n');
      } catch {
        this.dropDeadLeaderClient(candidate, 'probe_write_failed');
        continue;
      }
      if (!this.isSseTransportIntact(candidate)) {
        this.dropDeadLeaderClient(candidate, 'probe_transport_lost');
        continue;
      }

      const idleMs = Math.max(
        0,
        now -
          (candidate.lastHeartbeatAt > 0
            ? candidate.lastHeartbeatAt
            : candidate.connectedAt),
      );
      // 先刷新心跳再扶正：紧随其后的 findAliveLeaderClient /
      // leaderAwarePresence 与 2 秒巡检都必须立刻把它视为存活主控。
      candidate.lastHeartbeatAt = Date.now();
      this.setLeader(candidate.clientId, 'prepare_failover_hidden_sse');
      bridgeLog(
        `prepare recovered hidden sse clientId=${shortId(candidate.clientId)} conversationId=${shortId(conversationIdOf(candidate))} idleMs=${idleMs} standalone=${candidate.standaloneWindow === true} conversationEnabled=${conversationEnabled === true}`,
      );
      return candidate;
    }
    return null;
  }

  /** 探针失败的死连接清理：仅在客户端仍挂在集合里时才真正移除。 */
  private dropDeadLeaderClient(
    client: LeaderClientView,
    reason: string,
  ): void {
    bridgeLog(
      `prepare hidden sse probe failed clientId=${shortId(client.clientId)} reason=${reason}`,
    );
    try {
      const dropClient = (this as any).dropClient;
      if (typeof dropClient === 'function') {
        dropClient.call(this, client);
      }
    } catch {
      // 清理失败绝不影响后续候选的探针尝试。
    }
  }

  /**
   * 当前主控是否可见。
   *
   * - 无主控 / 主控已离线：`false`（重载租约期内例外，视为可见）；
   * - 有 SSE 连接：读取最新上报的 `visible`（连接默认 `true`）；
   * - 纯 HTTP 软主控：按软心跳窗口判活，默认 `true`。
   */
  private isLeaderVisible(): boolean {
    const leaderId = this.activeLeaderClientId;
    if (!leaderId) return false;
    // Step 14-Fix3：重载租约期内主控页面正在刷新，必须维持“可见”以阻止
    // 另一页通过 `onlyIfLeaderHidden` 抢权 / failover 被扶正。
    if (this.isReloadHoldActive(leaderId)) return true;
    const client = this.findClient(leaderId);
    if (client) {
      if (!this.isClientAlive(client)) return false;
    } else {
      const soft = this.heartbeatOnlyPresence.get(leaderId);
      if (
        !soft ||
        Date.now() - soft.lastSeenAt >= LEADER_SOFT_HEARTBEAT_WINDOW_MS
      ) {
        return false;
      }
    }
    const known = this.clientVisibleState.get(leaderId);
    if (known !== undefined) return known;
    return client ? client.visible === true : true;
  }

  private findAliveLeaderClient(): LeaderClientView | null {
    const leader = this.findClient(this.activeLeaderClientId);
    return leader && this.isClientAlive(leader) ? leader : null;
  }

  /**
   * 空位晋升 / 过期故障转移。
   *
   * 优先级：进行中回合的执行客户端 > 可见且匹配当前会话绑定 chatKey >
   * 可见 > 最近活跃。仅在主控实际变化时广播一次 status。
   */
  private ensureLeader(reason: string): string {
    if (this.shuttingDown) return this.activeLeaderClientId;

    const now = Date.now();
    this.expireReloadHold(now);
    const currentId = this.activeLeaderClientId;
    if (currentId) {
      const current = this.findClient(currentId);
      if (current && this.isClientAlive(current, now)) return currentId;
      // Step 14-Fix3：软主控（HTTP-only / 首屏心跳 / 刚 claim 尚未建 SSE）
      // 在心跳窗口内保持粘性，避免新当选主控被旧 SSE 客户端在 1ms 内顶掉。
      // 显式 claim 始终保留短时粘性；被动普通心跳上位的软主控一旦出现可
      // 接管的可见活 SSE 候选，必须立即让位，避免无 SSE 的旧页面锁死真实面板。
      const soft = this.heartbeatOnlyPresence.get(currentId);
      if (soft && now - soft.lastSeenAt < LEADER_SOFT_HEARTBEAT_WINDOW_MS) {
        if (soft.explicitClaim === true || !this.pickBestLeaderCandidate()) {
          return currentId;
        }
      }
      // 重载租约期内主控视为存活，等待同 ID 重连或租约到期。
      if (this.isReloadHoldActive(currentId, now)) return currentId;
    }

    const candidate = this.pickBestLeaderCandidate();
    if (candidate) {
      this.setLeader(candidate.clientId, reason);
      return this.activeLeaderClientId;
    }

    if (currentId) {
      this.activeLeaderClientId = '';
      // Step 14-Fix8：主控清空**不是**外部接管（无人上台），只推进修订号。
      this.noteLeaderCleared(currentId);
      bridgeLog(
        `leader changed from=${shortId(currentId)} to= reason=${reason}_offline`,
      );
      this.broadcastLeaderStatus(`${reason}_offline`);
    }
    return this.activeLeaderClientId;
  }

  /**
   * 挑选 failover 候选：绝不把主控交给隐藏页。
   *
   * 明确 `visible === false` 的客户端一律排除；未上报可见性的兼容客户端
   * 按可见处理。若场上只剩隐藏页则返回 `null`，由调用方清空主控并等待
   * 可见页面重新上线 / 切回前台后自然 claim。
   */
  private pickBestLeaderCandidate(): LeaderClientView | null {
    const now = Date.now();
    const alive = this.allClients().filter((client) =>
      this.isClientAlive(client, now),
    );
    const clients = alive.filter((client) => this.isClientVisible(client));
    if (clients.length === 0) return null;

    // 进行中的回合必须优先交给它的执行客户端，避免生成期间换主控。
    const turn = (this as any).activeTurn as
      | { state?: string; leaderClientId?: string }
      | null;
    if (
      turn &&
      (turn.state === 'awaiting_prompt' || turn.state === 'awaiting_completion')
    ) {
      const turnLeader = this.findClient(String(turn.leaderClientId ?? ''));
      if (
        turnLeader &&
        this.isClientAlive(turnLeader, now) &&
        this.isClientVisible(turnLeader)
      ) {
        return turnLeader;
      }
    }

    const activeConversationId = this.getActiveAgyConversationId();
    const activeConversation = activeConversationId
      ? ((this as any).state?.conversations?.[activeConversationId] as any)
      : undefined;
    const boundKey = leaderBoundChatKey(activeConversation);

    const rankOf = (client: LeaderClientView): number => {
      const clientKey = leaderClientChatKey(client);
      const visible = this.isClientVisible(client);
      if (boundKey && visible && clientKey === boundKey) return 4;
      if (visible) return 3;
      if (boundKey && clientKey === boundKey) return 2;
      return 1;
    };

    return (
      [...clients].sort((left, right) => {
        const rankDiff = rankOf(right) - rankOf(left);
        if (rankDiff !== 0) return rankDiff;
        const heartbeatDiff =
          (right.lastHeartbeatAt || right.connectedAt) -
          (left.lastHeartbeatAt || left.connectedAt);
        if (heartbeatDiff !== 0) return heartbeatDiff;
        return right.connectedAt - left.connectedAt;
      })[0] ?? null
    );
  }

  /**
   * PREPARE 兜底候选：当前主控没有存活 SSE 时，从真正在线的 SSE 客户端中
   * 挑选能服务目标会话的页面，避免被动软主控把真实面板锁在门外。
   *
   * 优先级：精确会话匹配 > 独立窗口 > 空会话 / 显式开启会话的唯一可见面板。
   * 同一优先级内可见优先，其次最近心跳。
   */
  private pickPrepareFailoverCandidate(
    wanted: string,
    conversationEnabled: boolean,
  ): LeaderClientView | null {
    const now = Date.now();
    const alive = this.allClients().filter((client) =>
      this.isClientAlive(client, now),
    );
    if (alive.length === 0) return null;

    const pickBest = (pool: LeaderClientView[]): LeaderClientView | null =>
      [...pool].sort((left, right) => {
        const visibleDiff =
          Number(this.isClientVisible(right)) -
          Number(this.isClientVisible(left));
        if (visibleDiff !== 0) return visibleDiff;
        const heartbeatDiff =
          (right.lastHeartbeatAt || right.connectedAt) -
          (left.lastHeartbeatAt || left.connectedAt);
        if (heartbeatDiff !== 0) return heartbeatDiff;
        return right.connectedAt - left.connectedAt;
      })[0] ?? null;

    if (wanted) {
      const exact = alive.filter(
        (client) => String(client.conversationId ?? '').trim() === wanted,
      );
      const exactMatch = pickBest(exact);
      if (exactMatch) return exactMatch;
    }

    const standalone = alive.filter(
      (client) => client.standaloneWindow === true,
    );
    const standaloneMatch = pickBest(standalone);
    if (standaloneMatch) return standaloneMatch;

    const visibleAlive = alive.filter((client) =>
      this.isClientVisible(client),
    );
    if (!wanted) return pickBest(visibleAlive);
    if (conversationEnabled && visibleAlive.length === 1) {
      return visibleAlive[0] ?? null;
    }
    return null;
  }

  private setLeader(nextClientId: string, reason: string): void {
    const previousId = this.activeLeaderClientId;
    if (previousId === nextClientId) return;
    this.activeLeaderClientId = nextClientId;
    // Step 14-Fix8：主控归属真实变化 → 推进修订号，并为「失去主控的旧主控」
    // 记录「是哪个 clientId 顶掉了它」，供前端区分「真被接管」与「只是掉线」。
    this.noteLeaderTakeover(previousId, nextClientId);
    // 主控切换立即推进 epoch，保证即使广播异常也不会出现版本回退。
    this.syncLeaderEpoch();
    // 旧主控的重载租约绝不跨主控生效。
    if (this.reloadHold && this.reloadHold.clientId === previousId) {
      this.clearReloadHold('leader_changed');
    }
    bridgeLog(
      `leader changed from=${shortId(previousId)} to=${shortId(nextClientId)} reason=${reason}`,
    );
    // Step 15：Leader / Standby 变更事件（client 类别，只含短 ID 与原因）。
    try {
      this.recordDebugEvent({
        level: 'info',
        category: 'client',
        event: 'leader_changed',
        conversationId: this.getActiveAgyConversationId(),
        summary: nextClientId
          ? '已选出新的酒馆主控面板'
          : '酒馆主控面板已下线',
        details: {
          from: shortId(previousId),
          to: shortId(nextClientId),
          reason,
          leaderEpoch: this.leaderEpoch,
        },
      });
    } catch {
      // 遥测异常绝不影响主控仲裁主链路。
    }
    // 阶段 ①：主控归属变化同样可能让等待中的 `/prepare` 立刻可派发。
    this.notifyUiWaiters();
    this.broadcastLeaderStatus(reason);
  }

  private broadcastLeaderStatus(reason: string): void {
    try {
      const broadcastStatus = (this as any).broadcastStatus;
      if (typeof broadcastStatus === 'function') {
        broadcastStatus.call(this, this.getActiveAgyConversationId());
      }
    } catch (error) {
      bridgeLog(
        `leader status broadcast failed reason=${reason} error=${previewText(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
  }

  /* ------------------------------------------------------------------ *
   * 重载租约 / epoch 辅助
   * ------------------------------------------------------------------ */

  /**
   * 登记主控主动重载租约。
   *
   * 默认 6s，钳制在 [1s, 15s]；租约期内主控即使 SSE 断开也保持主控身份与
   * `leaderVisible = true`，避免另一页趁机抢权形成加载页乒乓。
   */
  private registerReloadHold(
    clientId: string,
    options: { reloadHoldMs?: unknown } = {},
  ): void {
    const raw = Number(options.reloadHoldMs);
    const holdMs = Number.isFinite(raw)
      ? Math.min(15_000, Math.max(1_000, Math.trunc(raw)))
      : 6_000;
    const until = Date.now() + holdMs;
    this.reloadHold = { clientId, until };
    bridgeLog(
      `reload hold registered clientId=${shortId(clientId)} holdMs=${holdMs} epoch=${this.leaderEpoch}`,
    );
  }

  private isReloadHoldActive(
    clientId: string,
    now = Date.now(),
  ): boolean {
    return (
      !!clientId &&
      this.reloadHold !== null &&
      this.reloadHold.clientId === clientId &&
      now < this.reloadHold.until
    );
  }

  /** 到期租约先清理，再由调用方走正常 failover。 */
  private expireReloadHold(now = Date.now()): boolean {
    if (!this.reloadHold || now < this.reloadHold.until) return false;
    const expiredId = this.reloadHold.clientId;
    this.reloadHold = null;
    // 租约到期仍未重连：同步丢弃该 clientId 的软存活记录，避免软心跳窗口
    // 把 failover 额外拖延；严格满足“租约超时未重连即正常 failover”。
    if (!this.findClient(expiredId)) {
      this.heartbeatOnlyPresence.delete(expiredId);
    }
    bridgeLog(`reload hold expired clientId=${shortId(expiredId)}`);
    return true;
  }

  private clearReloadHold(reason: string): void {
    if (!this.reloadHold) return;
    const clientId = this.reloadHold.clientId;
    this.reloadHold = null;
    bridgeLog(
      `reload hold cleared clientId=${shortId(clientId)} reason=${reason}`,
    );
  }

  /**
   * 对账并返回单调递增的主控版本号。
   *
   * 只要「当前主控 clientId」或「主控可见性」发生变化就 +1；重复读取同一
   * 状态绝不多加，保证前端可用严格递增比较丢弃过期响应。
   *
   * Step 14-Fix8：与 {@link leaderRevision} 的区别在于本方法**只反映可见性**，
   * 修订号只反映主控归属；两者用途完全不同（epoch 丢弃乱序快照，revision
   * 判断是否真有外部接管）。
   */
  private syncLeaderEpoch(): number {
    const leaderClientId = this.activeLeaderClientId;
    const leaderVisible = this.isLeaderVisible();
    const last = this.lastLeaderEpochState;
    if (
      leaderClientId !== last.clientId ||
      leaderVisible !== last.visible
    ) {
      this.leaderEpoch += 1;
      this.lastLeaderEpochState = { clientId: leaderClientId, visible: leaderVisible };
    }
    return this.leaderEpoch;
  }

  /**
   * 记录一次主控归属变化并推进全局修订号（Step 14-Fix8）。
   *
   * 只有「上一个主控确实存在且不是新主控本人」时才记外部接管证据：
   * 无主控 -> 某人上台属于本页自己上位，不是别人的接管。
   */
  private noteLeaderTakeover(previousId: string, nextId: string): void {
    this.leaderRevision += 1;
    if (previousId && nextId && previousId !== nextId) {
      this.leaderExternalTakeover.set(previousId, {
        revision: this.leaderRevision,
        clientId: nextId,
      });
    }
  }

  /** 备注：主控清空（无人上台）不算外部接管，这里只清空不记证据。 */
  private noteLeaderCleared(previousId: string): void {
    if (!previousId) return;
    this.leaderRevision += 1;
  }

  /** 某个 clientId 已消化到的主控修订号基线（诊断 / 前端契约字段用）。 */
  private externalTakeoverOf(clientId: string): {
    revision: number;
    clientId: string;
  } {
    const entry = clientId ? this.leaderExternalTakeover.get(clientId) : undefined;
    return entry ?? { revision: 0, clientId: '' };
  }

  /**
   * 清理「已重新夺回主控」的客户端的陈旧外部接管证据（Step 14-Fix9）。
   *
   * 规则（严格顺序）：
   * 1. 该 clientId 仍处失权态：本拍响应会携带证据 → 只登记「已交付」；
   * 2. 已重新成为主控但尚未交付过：先把证据交付一次，绝不在同一拍清空；
   * 3. 已交付过且处于稳态（在线 SSE、非生成中、非延后、非重载）：清除记录。
   *
   * 这样既保住「失权方确实被其它 clientId 顶掉」的证据链，又不会让
   * A -> B -> A 之后永久停留在 `leaderExternalRevision > 0`。
   */
  private clearReclaimedLeaderTakeover(
    clientId: string,
    state: { isLeader: boolean; steady: boolean },
  ): void {
    if (!clientId) return;
    const entry = this.leaderExternalTakeover.get(clientId);
    if (!entry) {
      this.leaderTakeoverDelivered.delete(clientId);
      return;
    }
    if (!state.isLeader) {
      this.leaderTakeoverDelivered.set(clientId, entry.revision);
      return;
    }
    if (!state.steady) return;
    const delivered = this.leaderTakeoverDelivered.get(clientId);
    if (delivered === undefined || delivered < entry.revision) {
      this.leaderTakeoverDelivered.set(clientId, entry.revision);
      return;
    }
    this.leaderExternalTakeover.delete(clientId);
    this.leaderTakeoverDelivered.delete(clientId);
    bridgeLog(
      `leader takeover evidence cleared clientId=${shortId(clientId)} revision=${entry.revision}`,
    );
  }

  /** 登记「本次响应已把外部接管证据交付给该 clientId」。 */
  private noteLeaderTakeoverDelivered(clientId: string): void {
    const entry = clientId ? this.leaderExternalTakeover.get(clientId) : undefined;
    if (!entry) return;
    this.leaderTakeoverDelivered.set(clientId, entry.revision);
  }

  /** 前端契约字段：把修订号三元组附加到任意状态载荷。 */
  private leaderRevisionFields(clientId = ''): {
    leaderRevision: number;
    leaderExternalRevision: number;
    leaderExternalClientId: string;
  } {
    const external = this.externalTakeoverOf(clientId);
    return {
      leaderRevision: this.leaderRevision,
      leaderExternalRevision: external.revision,
      leaderExternalClientId: external.clientId,
    };
  }

  /** 客户端是否明确可见（未上报 `visible` 的兼容客户端默认可见）。 */
  private isClientVisible(client: LeaderClientView | null | undefined): boolean {
    if (!client) return false;
    // 只有明确上报过 `visible: false` 才视为隐藏；其余一律按可见处理，
    // 兼容所有未上报可见性的旧客户端（`ClientView.visible` 由基类初始化为
    // false，不能直接当判据，否则会误把在线页面当隐藏页）。
    return this.clientVisibleState.get(client.clientId) !== false;
  }

  private claimLeaderInternal(
    clientId: string,
    reason: string,
    options: {
      onlyIfLeaderHidden?: boolean;
      reloading?: boolean;
      reloadHoldMs?: number;
    } = {},
  ): LeaderClaimResult {
    const currentId = this.activeLeaderClientId;
    const requestedVisible = this.clientVisibleState.get(clientId);
    const onlyIfLeaderHidden = options.onlyIfLeaderHidden === true;
    const reloading = options.reloading === true;
    const audit = (decision: string, decisionReason: string): void => {
      // 审计日志只含阶段/布尔/短 ID，绝不含聊天正文或密钥。
      bridgeLog(
        `leader claim clientId=${shortId(clientId)} visible=${requestedVisible !== false} onlyIfLeaderHidden=${onlyIfLeaderHidden} reloading=${reloading} current=${shortId(this.activeLeaderClientId)} decision=${decision} reason=${decisionReason} epoch=${this.syncLeaderEpoch()}`,
      );
    };

    const promote = (): LeaderClaimResult => {
      // 接管时若调用方未显式声明可见性，按契约默认可见。
      if (!this.clientVisibleState.has(clientId)) {
        this.clientVisibleState.set(clientId, true);
      }
      const visible = this.clientVisibleState.get(clientId) !== false;
      const client = this.findClient(clientId);
      if (client) {
        client.visible = visible;
      } else {
        // Step 14-Fix3：无论场上是否已有旧 SSE 客户端，都必须同步软存活，
        // 否则新当选主控会在下一次 ensureLeader 里被 1ms 误撤销。
        // 只有显式接管才保留短时粘性等待 SSE 建连；自动申请上位仍属被动软主控。
        this.heartbeatOnlyPresence.set(clientId, {
          lastSeenAt: Date.now(),
          visible,
          explicitClaim:
            onlyIfLeaderHidden === false ||
            this.heartbeatOnlyPresence.get(clientId)?.explicitClaim === true,
        });
      }
      this.setLeader(clientId, reason);
      const isLeader = this.activeLeaderClientId === clientId;
      return {
        leaderClientId: this.activeLeaderClientId,
        isLeader,
        leaderVisible: this.isLeaderVisible(),
        leaderEpoch: this.syncLeaderEpoch(),
        deferred: false,
      };
    };

    // 已是主控：幂等返回；重载请求在此登记短期租约。
    if (currentId === clientId) {
      const client = this.findClient(clientId);
      if (requestedVisible !== undefined && client) {
        client.visible = requestedVisible;
      }
      if (reloading) {
        this.registerReloadHold(clientId, options);
        audit('reload_hold', 'leader_reloading');
      }
      return {
        leaderClientId: currentId,
        isLeader: true,
        leaderVisible: this.isLeaderVisible(),
        leaderEpoch: this.syncLeaderEpoch(),
        deferred: false,
        emitDeferred: true,
      };
    }

    // Step 14-Fix3：隐藏页绝不夺权（含 `onlyIfLeaderHidden` 抢另一个隐藏页）。
    if (requestedVisible === false) {
      audit('rejected', 'requester_hidden');
      return {
        leaderClientId: currentId,
        isLeader: currentId === clientId,
        deferred: false,
        leaderVisible: this.isLeaderVisible(),
        leaderEpoch: this.syncLeaderEpoch(),
        emitDeferred: true,
        reason: 'requester_hidden',
      };
    }

    const now = Date.now();
    this.expireReloadHold(now);
    const currentClient = this.findClient(currentId);
    const currentSseAlive =
      !!currentClient && this.isClientAlive(currentClient, now);
    const currentSoft = currentId
      ? this.heartbeatOnlyPresence.get(currentId)
      : undefined;
    // 纯 HTTP（首屏 / 旧版页面）主控同样算存活，避免被 SSE Standby 误抢。
    const currentSoftAlive =
      !currentClient &&
      !!currentSoft &&
      now - currentSoft.lastSeenAt < LEADER_SOFT_HEARTBEAT_WINDOW_MS;
    // Step 14-Fix3：重载租约期内主控视为“存活且可见”，任何人不得趁机抢权。
    const currentReloadHold = this.isReloadHoldActive(currentId, now);
    const currentAlive = currentSseAlive || currentSoftAlive || currentReloadHold;
    const leaderVisible = currentReloadHold
      ? true
      : currentAlive
        ? this.isLeaderVisible()
        : false;

    const turn = (this as any).activeTurn as
      | {
          state?: string;
          leaderClientId?: string;
          conversationId?: string;
        }
      | null;
    const turnState = String(turn?.state ?? '');
    const inFlight =
      turnState === 'awaiting_prompt' || turnState === 'awaiting_completion';
    if (inFlight) {
      const turnLeaderId = String(turn?.leaderClientId ?? '');
      const turnLeader = this.findClient(turnLeaderId);
      const turnLeaderAlive =
        !!turnLeader && this.isClientAlive(turnLeader);

      // 生成中锁权：当前主控或回合执行客户端仍存活则拒绝抢权。
      if (currentAlive || turnLeaderAlive) {
        bridgeLog(
          `leader claim deferred clientId=${shortId(clientId)} current=${shortId(currentId)} turnState=${turnState}`,
        );
        audit('deferred', 'turn_in_progress');
        return {
          leaderClientId: currentId,
          isLeader: false,
          leaderVisible,
          leaderEpoch: this.syncLeaderEpoch(),
          deferred: true,
          emitDeferred: true,
          reason: 'turn_in_progress',
        };
      }

      // 主控已掉线但回合执行客户端仍存活：先把主控恢复到回合执行者。
      if (turnLeaderId && turnLeaderId !== clientId) {
        this.setLeader(turnLeaderId, 'turn_leader_recover');
        bridgeLog(
          `leader claim deferred clientId=${shortId(clientId)} current=${shortId(turnLeaderId)} turnState=${turnState}`,
        );
        audit('deferred', 'turn_in_progress');
        return {
          leaderClientId: turnLeaderId,
          isLeader: false,
          leaderVisible: this.isLeaderVisible(),
          leaderEpoch: this.syncLeaderEpoch(),
          deferred: true,
          emitDeferred: true,
          reason: 'turn_in_progress',
        };
      }
    }

    // `onlyIfLeaderHidden`（自动申请）：只要原主控仍存活（无论可见还是
    // 后台隐藏），一律拒绝抢权，绝不因 `visible=false` 把存活主控踢下线。
    // - 可见主控：`leader_visible`（兼容既有断言）；
    // - 隐藏但仍存活的主控：`leader_alive`，同样保持原主控不变，
    //   仅用于状态观察 / failover 选择可见候选。
    // 只有 `!currentAlive`（主控真正关闭 / 断线超时）时才允许晋升。
    if (onlyIfLeaderHidden && currentAlive) {
      const reason = leaderVisible ? 'leader_visible' : 'leader_alive';
      audit('rejected', reason);
      return {
        leaderClientId: currentId,
        isLeader: false,
        leaderVisible,
        leaderEpoch: this.syncLeaderEpoch(),
        deferred: false,
        emitDeferred: true,
        reason,
      };
    }

    // 无存活主控（原主控已关闭 / 断线超时）：自动申请才允许晋升并广播。
    this.clearReloadHold('leader_switched');
    const promoted = promote();
    audit('promoted', reason);
    return promoted;
  }

  private updateClientMetadata(
    client: LeaderClientView,
    body: Record<string, any>,
  ): void {
    const conversationId = String(body.conversationId ?? '').trim();
    if (
      body.hostBound === true &&
      conversationId &&
      (!client.explicitlyBound ||
        conversationId === client.conversationId)
    ) {
      client.hostBound = true;
      client.conversationId = conversationId;
    }
    client.visible =
      typeof body.visible === 'boolean' ? body.visible : client.visible;
    client.hasOpenChat = body.hasOpenChat === true;
    client.generating = body.generating === true;
    client.apiConnected = body.apiConnected === true;
    if (body.standaloneWindow !== undefined) {
      client.standaloneWindow = body.standaloneWindow === true;
    }
    if (body.characterName !== undefined) {
      client.characterName = String(body.characterName ?? '');
    }
    if (body.chatId !== undefined) {
      client.chatId = String(body.chatId ?? '');
    }
    if (body.chatLength !== undefined) {
      const chatLength = Number(body.chatLength);
      if (Number.isFinite(chatLength) && chatLength >= 0) {
        client.chatLength = Math.trunc(chatLength);
      }
    }
  }

  /** 仅主控且不在生成中时执行的既有首次绑定 / 一致性对账逻辑。 */
  private applyLeaderHeartbeatBinding(
    body: Record<string, any>,
    client: LeaderClientView | null,
    conversationId: string,
    hostScopedConversationId = '',
  ): void {
    const self = this as any;
    const bindingConversationId =
      this.getActiveAgyConversationId() ||
      (self.leftDeparted === true
        ? ''
        : String(client?.conversationId ?? '').trim() || conversationId);
    if (!bindingConversationId) return;
    // Step 14-Fix9：宿主显式绑定的内置面板只在「它自己的会话就是当前活跃
    // 会话」时才允许走首次绑定 / 一致性对账；绝不用 A 会话的观测去改写
    // B 会话的持久化绑定（这是跨会话串台的另一条路径）。
    if (
      hostScopedConversationId &&
      hostScopedConversationId !== bindingConversationId
    ) {
      return;
    }

    const conversation = self.conversationStateFor(bindingConversationId) as
      | Record<string, any>
      | undefined;
    if (!conversation) return;

    const boundKey = leaderBoundChatKey(conversation);
    const reportedName = String(
      body.characterName ?? client?.characterName ?? '',
    ).trim();
    const reportedChatId = String(
      body.chatId ?? client?.chatId ?? '',
    ).trim();
    const reportedAvatar = String(body.avatar ?? '').trim();
    let didFirstBind = false;

    if (!boundKey) {
      if (
        body.hasOpenChat === true &&
        reportedName &&
        reportedChatId
      ) {
        self.applyChatBinding(
          conversation,
          reportedName,
          reportedChatId,
          reportedAvatar,
        );
        conversation.pausedByMismatch = false;
        self.saveState();
        didFirstBind = true;
        bridgeLog(
          `heartbeat first bind conversationId=${shortId(bindingConversationId)} character=${previewText(reportedName)} chatId=${previewText(reportedChatId)}`,
        );
      }
    } else if (
      body.hasOpenChat === true &&
      reportedName &&
      reportedChatId
    ) {
      const nextAvatar =
        reportedAvatar || String(conversation.avatar ?? '');
      if (nextAvatar && conversation.avatar !== nextAvatar) {
        conversation.avatar = nextAvatar;
        conversation.updatedAt = new Date().toISOString();
        self.saveState();
      }
    }

    self.reconcileActiveBinding('right_switch', {
      fallbackConversationId: bindingConversationId,
      broadcastOnNoop: didFirstBind,
    });
  }

  /** SSE 关闭：仅当断开者仍是主控且没有同 ID 快速重连时触发 failover。 */
  private handleSseClientClosed(clientId: string): void {
    if (this.shuttingDown || !clientId) return;

    const reconnected = this.findClient(clientId);
    if (reconnected && this.isClientAlive(reconnected)) return;
    if (this.activeLeaderClientId !== clientId) return;

    // Step 14-Fix3：主控主动重载租约期内绝不 failover，保留原主控身份与
    // 可见性，等到同 ID 重连 / 正常心跳解除租约，或租约到期由 sweep 收尾。
    if (this.isReloadHoldActive(clientId)) {
      bridgeLog(
        `leader sse closed during reload hold clientId=${shortId(clientId)} action=keep`,
      );
      return;
    }

    const candidate = this.pickBestLeaderCandidate();
    if (candidate) {
      // 保留旧 leader id，日志必须能看出 A -> B 的故障转移轨迹。
      this.setLeader(candidate.clientId, 'sse_disconnect');
      return;
    }
    this.activeLeaderClientId = '';
    // Step 14-Fix8：断线清空**不是**外部接管（无人上台），只推进修订号。
    this.noteLeaderCleared(clientId);
    bridgeLog(
      `leader changed from=${shortId(clientId)} to= reason=sse_disconnect`,
    );
    this.broadcastLeaderStatus('sse_disconnect');
  }

  /** 只信主控的观测结果；静默页绝不参与绑定对账。 */
  private leaderAwarePresence(
    fallback: () => CurrentStPresence,
  ): CurrentStPresence {
    const leader = this.findAliveLeaderClient();
    if (leader && leader.lastHeartbeatAt > 0) {
      if (leader.hasOpenChat !== true) {
        return {
          known: true,
          characterName: '',
          chatId: '',
          chatKey: '',
        };
      }
      const characterName = String(leader.characterName ?? '').trim();
      const chatId = String(leader.chatId ?? '').trim();
      return {
        known: true,
        characterName,
        chatId,
        chatKey: leaderClientChatKey(leader),
      };
    }

    // 仍有 SSE 客户端但主控尚未上报心跳：返回未知，绝不采信静默页。
    if (this.allClients().length > 0) {
      return { known: false, characterName: '', chatId: '', chatKey: '' };
    }
    return fallback();
  }

  private leaderAwareRefreshUiPresence(
    fallback: (value?: Record<string, any>) => void,
    value?: Record<string, any>,
  ): void {
    const leader = this.findAliveLeaderClient();
    if (leader && leader.lastHeartbeatAt > 0) {
      (this as any).uiPresence = {
        characterName: leader.characterName,
        chatId: leader.chatId,
        generating: leader.generating,
        apiConnected: leader.apiConnected,
        hasOpenChat: leader.hasOpenChat,
      };
      return;
    }
    fallback(value);
  }
}

/* ------------------------------------------------------------------ *
 * 可测试工厂：createBridgeRouter
 * ------------------------------------------------------------------ */

/**
 * `createBridgeRouter` 的注入选项（生产由 `init(router)` 自动装配）。
 *
 * 洁净双支路：本工厂**只构造 Safe Mode 的 `LeaderAwareBridgeCoordinator`**。
 * ACP 分支完全由独立的 {@link AcpModeController} 承担，绝不与本工厂 /
 * 协调器共享任何状态，因此这里不再接受 `engineMode` / `acpEngine` 之类的
 * 混搭选项（旧单测传了也无害，一律按安全模式构造）。
 */
export interface BridgeRouterOptions extends Partial<CoordinatorOptions> {}

/**
 * 装配并返回一个可挂载的 Safe Mode 路由协调器（可测试工厂）。
 *
 * 该函数**不注册任何 Express 路由**，也不构造任何 ACP 引擎：引擎模式分流在
 * {@link init} 的路由层完成（`activeMode === 'acp' && acpController`）。
 */
export function createBridgeRouter(options: BridgeRouterOptions = {}) {
  const { ...rest } = options ?? {};
  return new LeaderAwareBridgeCoordinator({ ...(rest as CoordinatorOptions) });
}

/* ------------------------------------------------------------------ *
 * 官方插件生命周期
 * ------------------------------------------------------------------ */

export interface SystemUpdateHooks {
  probeAgyVersion?: typeof probeAgyVersion;
  checkRemoteRepoLatest?: typeof checkRemoteRepoLatest;
  runLocalPluginUpdate?: typeof runLocalPluginUpdate;
  runAgyCliUpgrade?: typeof runAgyCliUpgrade;
  scheduleSelfRestart?: (...args: Parameters<typeof scheduleSelfRestart>) => void;
  isBusy?: () => boolean;
}

// A copied plugin can live inside SillyTavern's own checkout. Never update that repo.
function resolvePluginRepoRoot(): string | undefined {
  const pluginDir = resolvePluginFileDir();
  return [
    process.env.AGY_TAVERN_INSTALL_DIR,
    pluginDir && path.resolve(pluginDir, '../..'),
    process.cwd(),
    // Launcher starts ST with cwd set to the ST directory, but inherits the launch shell's PWD.
    process.env.PWD,
    process.env.INIT_CWD,
    path.join(os.homedir(), 'antigravity-tavern-plugin'),
  ].find(root => root && ['.git', 'scripts/build.mjs', 'src/st-server-plugin/index.ts']
    .every(file => fs.existsSync(path.join(root, file))));
}

const forbiddenUpdateKeys = new Set([
  'repoUrl', 'repo', 'branch', 'ref', 'command', 'cmd', 'script', 'scriptUrl', 'url',
  'installerUrl', 'version', 'tag', 'sha256', 'checksum', 'checksumUrl', 'bundleUrl',
  'path', 'pluginDir', 'uiDir',
]);

function sendUpdateError(res: BridgeResponseLike, err: unknown): void {
  if (!(err instanceof UpdateError || err instanceof AcpNodeRegistryError)) {
    sendJson(res, 500, { ok: false, error: { code: 'UPDATE_FAILED', message: '更新操作失败。' } });
    return;
  }
  const details = err instanceof UpdateError ? {
    ...(err.manualCommand ? { manualCommand: err.manualCommand } : {}),
    ...(err.rolledBack !== undefined ? { rolledBack: err.rolledBack } : {}),
  } : err.details;
  sendJson(res, err.statusCode, {
    ok: false,
    error: {
      code: err.code, message: err.message,
      ...(details && Object.keys(details).length ? { details } : {}),
    },
  });
}

export interface BridgeReadiness {
  storageWritable: boolean;
  secretReady: boolean;
  secretPersisted: boolean;
  stSecretsReady: boolean;
  v1Ready: boolean;
  registryReady: boolean;
  acpReady: boolean;
  activeNodeAvailable: boolean;
  requiresNodeSetup: boolean;
  status: 'ready' | 'needs-node' | 'degraded';
  reasons: string[];
}

function probeStorageWritable(dir: string): boolean {
  const probe = path.join(dir, '.write-probe-' + crypto.randomUUID());
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, '1', { flag: 'wx', mode: 0o600 });
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

export async function init(router: RouterLike, hooks: SystemUpdateHooks = {}): Promise<void> {
  const pluginDataDir = resolvePluginDataDir();
  const safeActiveRefs = new Set<string>();
  const bootId = crypto.randomUUID();
  const tavernDataDir = resolveTavernDataDir(pluginDataDir);
  const storageWritable = probeStorageWritable(pluginDataDir);
  const initialized = initializeBridgeSecret(pluginDataDir);
  bridgeSecret = initialized.secret;
  bridgeSecretId = '';
  let stSecretsReady = false;
  // 写盘探测仅在启动时进行，节点、模式、回环与密钥同步结果实时读取。
  function readiness(): BridgeReadiness {
    const checks = {
      storageWritable,
      secretReady: !!bridgeSecret,
      secretPersisted: initialized.persisted,
      stSecretsReady,
      v1Ready: resolveEffectiveV1Port() > 0,
      registryReady: !!nodeRegistryRef,
      acpReady: isAcpBranchActive(),
    };
    const requiresNodeSetup = nodeRegistryRef?.hasNoAvailableNodes() ?? false;
    const reasons = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    const status = reasons.length ? 'degraded' : requiresNodeSetup ? 'needs-node' : 'ready';
    if (requiresNodeSetup) reasons.push('noAvailableNodes');
    const activeNodeAvailable = nodeRegistryRef?.getActiveNodeInfo().available ?? false;
    return { ...checks, activeNodeAvailable, requiresNodeSetup, status, reasons };
  }
  // 暂停态：从 bridge-config.json 恢复初始值（缺失 / 损坏一律视为未暂停）。
  bridgePaused = resolveBridgePaused(pluginDataDir);
  // 运行期密钥按值登记到诊断日志：即便它是 'be-e2e-secret-...' 这类自定义短语，
  // 任何正则都无从识别，只有按字面量精准替换才能 100% 打码。
  if (bridgeSecret) acpDiagnosticLog.registerRedactedLiteral(bridgeSecret);

  // 启动即同步：Launcher 每次重启都会生成新的随机 bridgeSecret，而磁盘上的
  // secrets.json 仍保留上一轮密钥。这里在挂载任何路由之前先原子刷新固定 UUID
  // 的 bridge 条目，但 `activate: false` 保证桥接待机时绝不抢占用户原有
  // `api_key_custom` 激活态；真正的切换留给用户触发 `/ui/auto-bind`。
  // 失败不阻断初始化：页面仍可通过 `/ui/auto-bind` 兜底。
  if (!tavernDataDir) {
    bridgeLog('ST data root unavailable; skipping secrets sync');
  } else if (bridgeSecret && initialized.persisted) {
    try {
      const synced = syncBridgeApiKey(tavernDataDir, bridgeSecret, {
        activate: false,
      });
      bridgeSecretId = synced.secretId;
      stSecretsReady = true;
    } catch {
      bridgeLog('init sync api_key_custom failed; check ST secrets.json and permissions');
    }
  }

  // 官方对话标题读写：统一走 Launcher 的本机回环代理端点，SillyTavern 子进程
  // 与局域网都拿不到 `ANTIGRAVITY_CSRF_TOKEN`；Launcher 未就绪时静默降级。
  // 端口每次调用懒解析：Launcher 热重启后无需重载插件即可自动恢复。
  const fetchConversationTitleInfoUnified = async (
    conversationId: string,
  ): Promise<ConversationTitleInfo | null> => {
    const port = resolveLauncherPort(pluginDataDir);
    if (port > 0) {
      const result = await requestLauncherJson(port, 'GET', { conversationId }, null);
      if (!result.ok || !result.body) return null;
      const title = String(result.body.title ?? '').trim();
      if (!title) return null;
      const rawSource = String(result.body.source ?? '').trim();
      const source: ConversationTitleInfo['source'] =
        rawSource === 'annotation' || rawSource === 'summary' ? rawSource : 'none';
      return {
        title,
        source,
        hasAnnotation: result.body.hasAnnotation === true || source === 'annotation',
      };
    }
    // 无桌面 Launcher 时**绝不直连**官方 Language Server：Server Plugin
    // 永远不读本地 LS 凭据（P0-1：Server Plugin 的外部 LS 直调一律下线）。
    return null;
  };
  const fetchConversationTitleUnified = async (
    conversationId: string,
  ): Promise<string | null> => {
    const info = await fetchConversationTitleInfoUnified(conversationId);
    return info?.title ?? null;
  };
  const renameConversationTitleUnified = async (
    conversationId: string,
    title: string,
  ): Promise<boolean> => {
    const port = resolveLauncherPort(pluginDataDir);
    if (port > 0) {
      const result = await requestLauncherJson(port, 'POST', {}, { conversationId, title });
      return result.ok && result.body?.ok === true;
    }
    // 同上：没有桌面 Launcher 就如实返回失败，绝不回退到 LS 直连。
    return false;
  };
  /**
   * 创建空白 AGY 会话（0 Token：绝不带 prompt，只做空白建档 + 可选改名）。
   *
   * Step 17：第二个参数向后兼容地携带 `sourceConversationId`。桌面端一律先经
   * Launcher 回环代理建会话——只有 Launcher 进程能读到官方 `ANTIGRAVITY_CSRF_TOKEN`
   * 与 `ANTIGRAVITY_AGENTAPI_EXE`，并由它按「源会话自身的权威元数据」确定性
   * 解析同名项目的 `projectId`（**绝不猜测**最近活跃会话）。
   */
  /**
   * 无桌面 Launcher（路线 1 无头 CLI / NAS / remoteStUrl 远端 ST）时的本机模型列表缓存：
   * - 启动时自动从 `<pluginDataDir>/agy-models-cache.json` 回填，重启后首次打开即可 0ms 显示可选；
   * - 超过 30 分钟后采用 Stale-While-Revalidate：前台立刻返回已有模型，后台单飞静默刷新并原子落盘。
   * - 该路径永不 throw：首次无缓存且 CLI 缺失 / 超时时统一降级为 available:false。
   */
  localModelsSwrRef?.dispose();
  const localModelsSwr = createAgyModelsSwrCache({
    pluginDataDir,
    ttlMs: LOCAL_AGY_MODELS_CACHE_TTL_MS,
    fetcher: () => fetchAvailableAgyModels(),
    onUpdated: (entry, info) => {
      cachedModelsSnapshot = {
        ok: true,
        available: true,
        models: entry.models,
        selectedModel: '',
        staleSelectedModel: false,
        fetchedAt: entry.fetchedAt,
      };
      // 仅当模型列表相对旧缓存确实发生变化时，才通过 SSE 推送给前端刷新并提示；无变化保持静默。
      if (info.changed && isAcpBranchActive() && canUseLocalAgy()) {
        acpController?.broadcastModelsUpdated(entry.models, entry.fetchedAt);
      }
    },
  });
  localModelsSwrRef = localModelsSwr;
  const initialPersistedModels = localModelsSwr.peek();
  if (initialPersistedModels && initialPersistedModels.models.length > 0) {
    cachedModelsSnapshot = {
      ok: true,
      available: true,
      models: initialPersistedModels.models,
      selectedModel: '',
      staleSelectedModel: false,
      fetchedAt: initialPersistedModels.fetchedAt,
    };
  }

  const fetchAgyModelsLocally = async (
    refresh: boolean,
  ): Promise<AgyModelsResponse> => {
    const requestGen = localModelCacheGeneration;
    const fetched = await localModelsSwr.get(refresh);
    const response: AgyModelsResponse = {
      ok: fetched.ok === true,
      available: fetched.available === true,
      models: fetched.models,
      selectedModel: '',
      staleSelectedModel: false,
      fetchedAt: fetched.fetchedAt,
      ...(fetched.error ? { error: fetched.error } : {}),
    };
    // #8：把「最近一次真实的模型可用性」留在模块级只读快照里，供登录态判定复用；
    // 若期间发生了登出/换号（代际号变化），绝不回写陈旧快照。
    if (requestGen === localModelCacheGeneration && fetched.error !== 'AGY_MODELS_INVALIDATED') {
      cachedModelsSnapshot = response;
    }
    return { ...response };
  };

  /**
   * 模型列表统一入口（供 Coordinator 注入）。
   *
   * - 桌面 Launcher 代理可用（launcherPort > 0 && bridgeSecret）时优先请求
   *   `GET http://127.0.0.1:<launcherPort>/_launcher/models`（透传 refresh）；
   * - 无桌面 Launcher（无头 CLI / NAS / remoteStUrl 远端 ST）时直接在本机
   *   带 10 分钟缓存调用 fetchAvailableAgyModels()。
   *
   * 任何失败都降级为 available:false，绝不 throw、绝不阻断 UI。
   */
  const fetchModelsUnified = async (options?: {
    refresh?: boolean;
  }): Promise<AgyModelsResponse | null> => {
    const refresh = options?.refresh === true;
    // 单测挂钩优先：注入后绝不再触达 Launcher / 本机 CLI 的任何真实通道。
    if (modelsFetchOverride) return modelsFetchOverride({ refresh });
    const port = resolveLauncherPort(pluginDataDir);
    if (port > 0 && bridgeSecret) {
      const result = await requestLauncherJson(
        port,
        'GET',
        refresh ? { refresh: '1' } : {},
        null,
        LAUNCHER_MODELS_PATH,
        LAUNCHER_MODELS_TIMEOUT_MS,
      );
      if (result.ok && result.body) {
        const models = Array.isArray(result.body.models)
          ? (result.body.models as AgyModelsResponse['models'])
          : [];
        return {
          ok: result.body.ok === true,
          available: result.body.available === true,
          models,
          selectedModel: '',
          staleSelectedModel: false,
          fetchedAt: Number.isFinite(Number(result.body.fetchedAt))
            ? Math.trunc(Number(result.body.fetchedAt))
            : Date.now(),
          ...(result.body.error ? { error: String(result.body.error) } : {}),
        };
      }
      // Launcher 代理不可用（热重启 / 端口漂移）：直接回落到本机 CLI。
    }
    try {
      return canUseLocalAgy() ? await fetchAgyModelsLocally(refresh) : null;
    } catch (error) {
      return {
        ok: false,
        available: false,
        models: [],
        selectedModel: '',
        staleSelectedModel: false,
        fetchedAt: Date.now(),
        error: String((error as NodeJS.ErrnoException)?.code || 'MODELS_FAILED'),
      };
    }
  };
  const createConversationUnified = async (
    title?: string,
    options?: { sourceConversationId?: string; model?: string },
  ): Promise<{ ok: boolean; conversationId?: string; error?: string } | null> => {
    const sourceConversationId = String(options?.sourceConversationId ?? '').trim();
    // 新建会话锁定的模型 ID：两条通道（Launcher 代理 / CLI 直连）都按同一口径
    // 归一化，非法 / 空值绝不附带，保证旧调用方零行为变化。
    const selectedModel = normalizeAgyModelId(options?.model);
    const port = resolveLauncherPort(pluginDataDir);
    if (port > 0) {
      const result = await requestLauncherJson(
        port,
        'POST',
        {},
        {
          ...(title ? { title } : {}),
          ...(sourceConversationId ? { sourceConversationId } : {}),
          ...(selectedModel ? { model: selectedModel } : {}),
        },
        '/_launcher/conversations/create',
      );
      if (result.ok && result.body?.ok === true && typeof result.body.conversationId === 'string') {
        const conversationId = result.body.conversationId.trim();
        if (conversationId) return { ok: true, conversationId };
      }
      return null;
    }
    // 无桌面 Launcher（无头模式）：不掌握 `agentapi` 也不持有任何 LS 凭据，
    // 因此如实返回「无建档能力」，绝不做 `projectId` 猜测、绝不直连 LS。
    return null;
  };
  const listConversationsUnified = async (): Promise<ConversationSummaryItem[] | null> => {
    const port = resolveLauncherPort(pluginDataDir);
    if (port > 0) {
      const result = await requestLauncherJson(
        port,
        'GET',
        {},
        null,
        '/_launcher/conversations/list',
      );
      if (result.ok && result.body?.ok === true && Array.isArray(result.body.conversations)) {
        return result.body.conversations as ConversationSummaryItem[];
      }
      return null;
    }
    // 同上：只有桌面 Launcher 代理是唯一合法通道。
    return null;
  };

  // ---- 引擎模式判定（唯一真相源：缺省 'acp'，显式 'safe' 时 100% 走安全链路） ----
  pluginDataDirRef = pluginDataDir;
  // 账本与 ACP 控制器生命周期解耦：安全模式下同样可读写（只读文件 + 按需刷新）。
  ensureUsageLedger();
  // 安全模式也需要注册表，ACP 模式由 ensureAcpController 统一初始化。
  activeMode = resolveInitialEngineMode(pluginDataDir);
  if (activeMode === 'safe' || isAcpDisabledByEnv()) ensureNodeRegistry();
  // ACP 分支显式启用时才懒创建独立控制器；安全模式绝不构造任何 ACP 对象，
  // 更不会拉起 agy acp 子进程。装配失败一律如实降级回安全模式。
  // 暂停态下**不**预热拉起任何子进程：控制器仍按原逻辑装配（纯内存对象），
  // 但 /v1/chat/completions 入口会直接 503，直到用户显式恢复。
  const skipPrewarm = bridgePaused === true;
  if (activeMode === 'acp' && !ensureAcpController()) {
    activeMode = 'safe';
  }
  if (skipPrewarm && acpController) {
    // 恢复初始暂停态时主动回收可能残留的子进程（绝不销毁控制器与持久化数据）。
    const released = await releaseAcpSubprocessForPause();
    bridgeLog('acp init paused; subprocess prewarm skipped released=' + (released ? '1' : '0'));
  }
  acpController = activeMode === 'acp' ? acpController : null;
  if (canUseLocalAgy()) ensureAuthManager();

  const repoRoot = resolvePluginRepoRoot();
  const agyBinPath = readAcpRuntimeConfig(pluginDataDir).acpCommand;
  const isBusy = hooks.isBusy ?? (() => acpController?.engine.isLocalBusy() ?? false);

  function localUpdateOptions() {
    const env = process.env;
    const target = 'plugin' as const;
    const pluginDir = env.AGY_TAVERN_PLUGIN_DIR || resolvePluginFileDir();
    const uiDir = env.AGY_TAVERN_UI_DIR?.trim() || undefined;
    const stDataDir = tavernDataDir || undefined;
    const launcherPort = Number(env.AGY_TAVERN_LAUNCHER_PORT);
    const launcherManaged =
      (Number.isInteger(launcherPort) && launcherPort > 0 && launcherPort <= 65535) ||
      readPluginDataJson(path.join(pluginDataDir, 'runtime.json'))?.stPid === process.pid;
    const inContainer = fs.existsSync('/.dockerenv');
    const { mode, manualCommand } = detectUpdateMode({
      target, repoRoot, env, pluginDir, uiDir, stDataDir, launcherManaged, inContainer,
    });
    const meta = mode !== 'git' && pluginDir ? readBuildMeta(pluginDir) : null;
    const canRestart = (mode === 'docker-hot' || mode === 'git') && !!serviceManager(pluginDataDir);
    const runningVersion = PLUGIN_VERSION;
    const runningCommit = PLUGIN_COMMIT;
    const pendingReleaseRestart =
      mode === 'release-bundle' &&
      !!meta?.version &&
      compareSemver(meta.version, runningVersion) > 0;
    return {
      target, repoRoot, env, pluginDir, uiDir, stDataDir, launcherManaged, inContainer,
      agyBinPath, isBusy, canRestart, manualCommand, updateMode: mode,
      skipAgyProbe: !canUseLocalAgy(),
      currentVersion: mode === 'release-bundle' ? runningVersion : (meta?.version ?? runningVersion),
      currentCommit: mode === 'release-bundle' ? runningCommit : (meta?.commit ?? runningCommit),
      ...(pendingReleaseRestart
        ? {
            installedVersion: meta!.version,
            ...(meta!.commit ? { installedCommit: meta!.commit } : {}),
            restartRequired: true,
          }
        : {}),
    };
  }

  /**
   * `GET /health`：只读健康探针（双模式通用，不含任何密钥或用户正文）。
   *
   * `engineMode` 是**只读**字段：如实反映当前运行时生效的引擎模式（`acp` /
   * `safe`），供外部探针 / 手机端在热切换后无需额外请求即可确认实际形态。
   */
  router.get(
    '/health',
    guardRoute(async (req, res) => {
      const { currentVersion, currentCommit } = localUpdateOptions();
      setNoStore(res);
      sendJson(res, 200, {
        ok: true,
        plugin: info.id,
        bootId,
        version: PLUGIN_VERSION,
        engineMode: activeMode,
        ...(resolveBridgeAccess(req) && coordinator ? coordinator.getSnapshot() : {}),
        readiness: readiness(),
        // 以下三项为**增量**字段（既有字段与顺序保持逐字不变）：前端「扩展程序」
        // 菜单据此展示版本号、运行环境与暂停 / 恢复开关的真实状态。
        pluginVersion: currentVersion || BRIDGE_PLUGIN_VERSION,
        pluginCommit: currentCommit || PLUGIN_COMMIT,
        runtimeEnv: detectRuntimeEnv(),
        paused: bridgePaused === true,
      });
    }),
  );

  try {
    coordinator = new LeaderAwareBridgeCoordinator({
      pluginDataDir,
      tavernDataDir,
      bridgeSecret,
      uiWaitTimeoutMs: resolveUiWaitTimeoutMs(),
      fetchConversationTitle: fetchConversationTitleUnified,
      fetchConversationTitleInfo: fetchConversationTitleInfoUnified,
      renameConversationTitle: renameConversationTitleUnified,
      createConversation: createConversationUnified,
      listConversations: listConversationsUnified,
      fetchModels: fetchModelsUnified,
      // 唯一能力判定：桌面 Launcher 回环代理是否可用（绝不再看 CLI LS 凭据）。
      isLauncherTitleProxyAvailable: () => resolveLauncherPort(pluginDataDir) > 0,
      // #10：环回 `/v1` 监听器就绪后，HELLO / `/ui/config` 的 bridgeV1Url 一律指向它。
      resolveV1Port: (fallbackPort: number) => resolveEffectiveV1Port(fallbackPort),
    });
  } catch (error) {
    // 数据目录无法创建时协调器也无法构造。保留健康探针，避免隐藏启动失败原因。
    if (storageWritable) throw error;
    bridgeLog('bridge storage unavailable; only health diagnostics enabled');
    return;
  }

  bridgeLog(
    `plugin init secret=${bridgeSecret ? 'set' : 'missing'} engineMode=${activeMode}`,
  );

  // 安全边界（P0-2 收紧后）：
  // 1. `bridgeSecret` 校验**严格 fail-closed**：密钥为空时 /prepare /complete
  //    /active-conversation /tool-check /rename-ack /hook-error /debug/* 一律
  //    拒绝（绝不因为「没配密钥」而放行）；
  // 2. Hook 端点**不锁来源地址**：远端 ST（remoteStUrl Safe Mode / NAS / 容器）
  //    只要持有强 bridgeSecret 就必须继续可用；
  // 3. `/v1/models` 与 `/v1/chat/completions` 额外强制**严格回环**：非回环来源
  //    即便持有正确 Bearer 也一律 403（`access_denied`）；
  // 4. guard 限制共享控制面仅供 default-user 使用，不按局域网来源限制正常单用户。

  // Step 12B：20MB JSON Body（兼容 ST 全局 body-parser 与原始流式读取）。
  router.use(jsonBodyMiddleware(MAX_JSON_BODY_BYTES));

  // 统一写路由 CSRF 中间件：覆盖所有非只读方法的 `/ui/*`、`/fresh-session`、
  // `/arm-next-session` 路由，避免人工逐条挂载遗漏；不触碰 `/v1/*` 与 Hook 端点。
  router.use((req: any, res: any, next?: (err?: unknown) => void) => {
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const rawUrl = String(req?.path ?? req?.url ?? '');
      const rawPath = (rawUrl.split('?')[0] ?? '').trim();
      const pathname = rawPath.replace(/^\/api\/plugins\/[^/]+/, '') || '/';
      if (
        pathname.startsWith('/ui/') ||
        pathname === '/fresh-session' ||
        pathname === '/arm-next-session'
      ) {
        if (rejectCrossSite(req, res as BridgeResponseLike)) return;
      }
    }
    if (typeof next === 'function') next();
  });

  /* ------------------------------------------------------------------ *
   * 引擎模式热切换 API（永远可用，挂载在所有分支之前）
   * ------------------------------------------------------------------ */

  /**
   * `GET /ui/engine-mode`：读取当前引擎模式（只读，绝不改状态）。
   *
   * `lockedByEnv=true` 表示 `AGY_TAVERN_ENGINE_MODE` 已显式注入：此时
   * `POST` 仍会落盘配置（下次无环境变量启动即生效），但运行时模式以环境变量为准。
   */
  router.get(
    '/ui/engine-mode',
    guard(async (_req, res) => {
      sendJson(res, 200, {
        ok: true,
        engineMode: activeMode,
        lockedByEnv: normalizeEngineMode(process.env.AGY_TAVERN_ENGINE_MODE) !== '',
        acpAvailable: !isAcpDisabledByEnv(),
        // 只读字段：前端据此决定是否启用「重启服务」按钮（双模式通用）。
        canRestartService: !!serviceManager(pluginDataDir),
      });
    }),
  );

  /**
   * `POST /ui/engine-mode`：原子落盘 + 实时热切换（`safe` ⇄ `acp`）。
   *
   * 语义：
   * 1. 非法 `mode` → HTTP 400（绝不落盘、绝不改状态）；
   * 2. `safe → acp`：**先**懒创建独立 `AcpModeController`（首次从
   *    `bridge-state.json` 继承用户原有已选模型）；装配失败一律 HTTP 500 且
   *    **绝不落盘**，绝不让磁盘被写成不可用的 `acp`；
   * 3. 可用性校验通过后才 `persistEngineMode()` 原子写入 `bridge-config.json`，
   *    随后更新运行时模式；
   * 4. `acp → safe`：先向 ACP SSE 客户端广播 `ENGINE_MODE_CHANGED`，
   *    再立即 `dispose()` 销毁 `agy acp` 子进程与 ACP SSE 连接；
   * 5. 两个模式的 SSE 客户端都会收到 `ENGINE_MODE_CHANGED`（`{ engineMode, previousMode }`）。
   */
  router.post(
    '/ui/engine-mode',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const body = bodyOf(req as BridgeRequestLike);
      const requested = normalizeEngineMode(body.mode);
      if (!requested) {
        sendJson(res, 400, {
          ok: false,
          error: { message: 'mode must be "safe" or "acp".' },
        });
        return;
      }
      const previousMode = activeMode;
      const changed = requested !== previousMode;

      // 1) `safe → acp`：**先校验可用性再落盘**。装配失败必须直接 500 且
      //    绝不改写 bridge-config.json，否则磁盘会被写成不可用的 `acp`。
      if (requested === 'acp' && !ensureAcpController()) {
        sendJson(res, 500, {
          ok: false,
          engineMode: activeMode,
          previousMode,
          changed: false,
          error: {
            message: 'acp engine is unavailable in this environment.',
            type: 'acp_engine_unavailable',
          },
        });
        return;
      }

      // 2) 可用性校验通过后才原子落盘：写盘失败也继续切运行时模式（内存态永远优先可用）。
      if (!persistEngineMode(pluginDataDirRef, requested)) {
        bridgeLog('engine mode persist failed mode=' + requested);
      }

      activeMode = requested;

      // 3) `acp → safe`：先广播再销毁（客户端据 ENGINE_MODE_CHANGED 刷新页面）。
      if (requested === 'safe' && previousMode === 'acp') {
        const controller = acpController;
        if (controller) {
          try {
            controller.broadcastEngineModeChanged('safe', 'acp');
          } catch {
            // 广播异常绝不影响销毁。
          }
        }
        await disposeAcpController();
      }

      // 4) 安全模式 SSE 客户端同样收到一份切换通知。
      try {
        coordinator?.broadcastEngineModeChanged(requested, previousMode);
      } catch {
        // 广播异常绝不影响响应。
      }

      sendJson(res, 200, {
        ok: true,
        engineMode: activeMode,
        previousMode,
        changed,
      });
    }),
  );

  /* ------------------------------------------------------------------ *
   * 扩展程序菜单：运行环境 / 版本号只读快照 + 暂停 / 恢复
   * ------------------------------------------------------------------ */

  async function localStatus(nodeId?: string): Promise<SystemUpdateStatusResponse & { dockerRemoteOnly: boolean }> {
    const {
      currentVersion, currentCommit, installedVersion, installedCommit, restartRequired,
      canRestart, updateMode, manualCommand,
    } = localUpdateOptions();
    const agyVersion = canUseLocalAgy() ? await (hooks.probeAgyVersion ?? probeAgyVersion)({ agyBinPath }) : '';
    const pendingRestartFields = restartRequired
      ? {
          ...(installedVersion ? { installedVersion } : {}),
          ...(installedCommit ? { installedCommit } : {}),
          restartRequired: true,
        }
      : {};
    const versions = {
      agyVersion, agyOutdated: isAgyVersionOutdated(agyVersion),
      minRecommendedAgyVersion: MIN_RECOMMENDED_AGY_VERSION, updateMode,
      ...pendingRestartFields,
    };
    acpController?.engine.setVersionStatus({ ...versions, pluginCommit: currentCommit });
    return {
      ok: true, currentVersion, currentCommit, ...versions, canRestart, ...getUpdateState(),
      canRestartService: !!serviceManager(pluginDataDir),
      dockerRemoteOnly: dockerRemoteOnly(),
      platform: normalizeRuntimePlatform(),
      agyCliUpdateRequired: acpController?.engine.isAgyCliUpdateRequired(nodeId) ?? false,
      ...(manualCommand ? { manualCommand } : {}),
    };
  }

  router.get('/ui/acp/system/update-status', guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    try {
      sendJson(res, 200, await localStatus(LOCAL_NODE_ID));
    } catch (err) {
      sendUpdateError(res, err);
    }
  }));

  function schedulePluginRestart(docker: boolean, req: BridgeRequestLike): void {
    if (!hooks.scheduleSelfRestart && !docker && canRestartLocalService(pluginDataDir)) {
      const port = launcherPortOverride ?? resolveLauncherPort(pluginDataDir);
      const localPort = Number(req.socket?.localPort);
      setTimeout(() => {
        void triggerLauncherReload(port, localPort > 0 ? { port: localPort } : {}).catch(() => undefined);
      }, 400).unref();
      return;
    }
    (hooks.scheduleSelfRestart ?? scheduleSelfRestart)({ docker, delayMs: 400, closeServer: exit });
  }

  router.post('/ui/acp/nodes/:id/restart', guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    try {
      if (Object.keys(req.body ?? {}).some(key => forbiddenUpdateKeys.has(key))) {
        throw new UpdateError(400, 'REMOTE_NODE_RESTART_PARAMS_FORBIDDEN', '重启请求不接受自定义参数。');
      }
      const id = String(req.params?.id ?? '').trim();
      if (!id || id === LOCAL_NODE_ID) {
        throw new UpdateError(400, 'REMOTE_NODE_RESTART_INVALID_TARGET', '仅支持对远端节点发起远程重启。');
      }
      const nodeRouter = ensureNodeRouter();
      if (!nodeRouter) throw new UpdateError(503, 'REMOTE_NODE_ROUTER_UNAVAILABLE', '运行节点路由器尚未就绪。');
      const result = await nodeRouter.restartRemoteNode(id);
      sendJson(res, 200, result);
    } catch (err) {
      if (!res.headersSent) sendUpdateError(res, err);
    }
  }));

  for (const action of ['check-update', 'update', 'agy/upgrade'] as const) {
    for (const scope of ['system', 'nodes/:id'] as const) {
      router.post(`/ui/acp/${scope}/${action}`, guard(async (req, res) => {
        if (rejectCrossSite(req, res)) return;
        setNoStore(res);
        try {
          if (Object.keys(req.body ?? {}).some(key => forbiddenUpdateKeys.has(key))) {
            throw new UpdateError(400, 'UPDATE_INVALID_ARGUMENT', '不允许指定更新来源、版本或命令。');
          }
          const id = scope === 'system' ? LOCAL_NODE_ID : String(req.params?.id ?? '').trim();
          if (id !== LOCAL_NODE_ID) {
            const router = ensureNodeRouter();
            if (!router) throw new UpdateError(503, 'REMOTE_NODE_ROUTER_UNAVAILABLE', '运行节点路由器尚未就绪。');
            const result = action === 'check-update' ? await router.checkRemoteNodeUpdate(id)
              : action === 'update' ? await router.triggerRemoteNodeUpdate(id)
              : await router.upgradeRemoteNodeAgy(id);
            if (action === 'agy/upgrade' && result.ok) {
              acpController?.engine.clearAgyCliUpdateRequired(id);
            }
            sendJson(res, 200, result);
            return;
          }

          if (action === 'agy/upgrade' && dockerRemoteOnly()) {
            throw new UpdateError(403, 'AGY_UPGRADE_REMOTE_ONLY', '纯远端客户端模式不支持在酒馆容器内安装或升级本机 agy。');
          }
          const options = localUpdateOptions();
          if (action === 'check-update') {
            sendJson(res, 200, await (hooks.checkRemoteRepoLatest ?? checkRemoteRepoLatest)(options));
            return;
          }
          if (isBusy() || (action === 'update' && acpController?.getNodeRouter()?.isAnyTargetBusy())) {
            throw new UpdateError(409, action === 'update' ? 'SYSTEM_UPDATE_BUSY' : 'AGY_UPGRADE_BUSY',
              '当前节点有对话正在生成，请等待本轮结束后再试。');
          }
          if (action === 'agy/upgrade') {
            const result = await (hooks.runAgyCliUpgrade ?? runAgyCliUpgrade)({
              ...options,
              onReloadAcp: async () => {
                await acpController?.engine.reloadIdleAcpDriver();
                acpController?.engine.clearAgyCliUpdateRequired(LOCAL_NODE_ID);
              },
            });
            sendJson(res, 200, result);
            return;
          }
          const result = await (hooks.runLocalPluginUpdate ?? runLocalPluginUpdate)(options);
          sendJson(res, 200, result);
          if (result.ok && result.restarting && options.canRestart) schedulePluginRestart(result.updateMode === 'docker-hot', req);
        } catch (err) {
          if (!res.headersSent) sendUpdateError(res, err);
        }
      }));
    }
  }

  /**
   * `GET /ui/acp/status`：扩展程序菜单的轻量只读快照。
   *
   * 只暴露「版本号 + 运行环境 + 暂停态 + 引擎模式」，绝不含任何密钥、账号
   * 邮箱或用户正文；局域网 / 手机端同样可读（与其它只读 `/ui/*` 同口径）。
   * 字段为**增量**契约：`ok` / `engineMode` / `enabled` / `acpConnected` 等既有
   * 语义原样保留，前端可继续按旧口径消费。
   */
  router.get(
    '/ui/acp/status',
    guard(async (req, res) => {
      // 暂停态 / 引擎模式随用户点击实时变化：绝不允许任何中间层缓存。
      setNoStore(res);
      const bridgeV1Url = resolveBridgeV1UrlForUi();
      // 可选 chatKey：预约态严格按聊天键隔离，缺省时按当前活跃聊天解析。
      const statusChatKey = readOptionalQuery(req as BridgeRequestLike, 'chatKey');
      const activeNodeId = ensureNodeRegistry()?.getActiveNodeId() || LOCAL_NODE_ID;
      const status = await localStatus(activeNodeId);
      sendJson(res, 200, {
        ok: true,
        activeNodeId,
        pluginVersion: status.currentVersion,
        pluginCommit: status.currentCommit,
        ...(status.installedVersion ? { installedVersion: status.installedVersion } : {}),
        ...(status.installedCommit ? { installedCommit: status.installedCommit } : {}),
        ...(status.restartRequired ? { restartRequired: true } : {}),
        agyVersion: status.agyVersion,
        agyOutdated: status.agyOutdated,
        agyCliUpdateRequired: status.agyCliUpdateRequired,
        minRecommendedAgyVersion: status.minRecommendedAgyVersion,
        updateMode: status.updateMode,
        dockerRemoteOnly: status.dockerRemoteOnly,
        canRestartService: status.canRestartService,
        runtimeEnv: detectRuntimeEnv(),
        paused: bridgePaused === true,
        engineMode: activeMode,
        acpAvailable: !isAcpDisabledByEnv(),
        acpConnected: isAcpBranchActive(),
        // #10：可选增量字段，前端据此把旧插件端口 URL 自动对齐到当前真实端口。
        ...(bridgeV1Url ? { bridgeV1Url } : {}),
        // 「⚡ 立刻保活」预约态：只在 ACP 引擎真实生效时透传，避免安全模式下
        // 凭空多出一个恒为 false 的字段改变既有响应形状。
        ...(isAcpBranchActive()
          ? { keepAlivePendingOnce: acpController!.getKeepAlivePendingOnce(statusChatKey) }
          : {}),
      });
    }),
  );

  /**
   * `POST /ui/acp/pause`：暂停桥接（同源 CSRF 保护 + `Cache-Control: no-store`）。
   *
   * 语义（严格）：
   * 1. `bridgePaused = true` 并**原子**落盘 `acpPaused: true`（保留其余字段）；
   * 2. 控制器存在时立刻安全回收 `agy acp --stdio` 子进程（保留控制器与全部
   *    登录态 / 用量账本 / 会话文件，绝不删除任何持久数据）；
   * 3. 记一条脱敏诊断日志（只含环境与引擎模式，绝不含密钥或正文）；
   * 4. 写盘失败也**不改**运行时判定：内存态永远优先可用（下次启动才回弹）。
   */
  router.post(
    '/ui/acp/pause',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      bridgePaused = true;
      const persisted = persistBridgePaused(pluginDataDirRef, true);
      const released = await releaseAcpSubprocessForPause();
      acpDiagnosticLog.record({
        level: persisted ? 'info' : 'warn',
        category: 'system',
        summary: '人类显式暂停桥接：生成链路已停止，登录态与会话文件全部保留',
        ...(persisted ? {} : { errorCode: 'BRIDGE_PAUSE_PERSIST_FAILED' }),
        meta: {
          paused: true,
          engineMode: activeMode,
          runtimeEnv: detectRuntimeEnv(),
          persisted,
          released,
        },
      });
      bridgeLog(
        'acp pause persisted=' +
          (persisted ? '1' : '0') +
          ' released=' +
          (released ? '1' : '0'),
      );
      sendJson(res, 200, {
        ok: true,
        paused: true,
        pluginVersion: BRIDGE_PLUGIN_VERSION,
        runtimeEnv: detectRuntimeEnv(),
      });
    }),
  );

  /**
   * `POST /ui/acp/resume`：恢复桥接（同源 CSRF 保护 + `Cache-Control: no-store`）。
   *
   * 只做两件事：`bridgePaused = false` + 原子落盘 `acpPaused: false`。
   * **绝不**在此主动预热拉起 `agy acp` 子进程：下一次真实请求按需懒启动即可。
   */
  router.post(
    '/ui/acp/resume',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      bridgePaused = false;
      const persisted = persistBridgePaused(pluginDataDirRef, false);
      acpDiagnosticLog.record({
        level: persisted ? 'info' : 'warn',
        category: 'system',
        summary: '人类显式恢复桥接：生成链路已重新开启',
        ...(persisted ? {} : { errorCode: 'BRIDGE_RESUME_PERSIST_FAILED' }),
        meta: {
          paused: false,
          engineMode: activeMode,
          runtimeEnv: detectRuntimeEnv(),
          persisted,
        },
      });
      bridgeLog('acp resume persisted=' + (persisted ? '1' : '0'));
      sendJson(res, 200, {
        ok: true,
        paused: false,
        pluginVersion: BRIDGE_PLUGIN_VERSION,
        runtimeEnv: detectRuntimeEnv(),
      });
    }),
  );

  /* ------------------------------------------------------------------ *
   * 本地用量账本 + 官方额度按需查询（双模式通用，受既有回环门禁保护）
   * ------------------------------------------------------------------ */

  /**
   * `GET /ui/acp/usage`：本地用量看板。
   *
   * 可选查询参数 `period`（`today` / `7d` / `30d` / `all`，非法值回落 `today`）。
   * 安全模式下同样可用：账本是持久化文件，此时 `contextUsage` 恒为 `null`。
   */
  router.get(
    '/ui/acp/usage',
    guard(async (req, res) => {
      // 用量看板是随回合实时变化的敏感只读快照：绝不允许任何中间层缓存。
      setNoStore(res);
      const period = readOptionalQuery(req as BridgeRequestLike, 'period');
      const nodeScopeParam = readOptionalQuery(req as BridgeRequestLike, 'nodeScope');
      const limit = readOptionalQuery(req, 'limit');
      const cursor = readOptionalQuery(req, 'cursor');
      if ((limit && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)))) ||
          (cursor && (!/^\d+:\d+$/.test(cursor) || !cursor.split(':').every(v => Number.isSafeInteger(Number(v)))))) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PAGE' });
        return;
      }
      const page = {
        includeRecords: readOptionalQuery(req, 'includeRecords') !== 'false',
        chatRef: readOptionalQuery(req, 'chatRef'),
        limit: limit ? Math.min(Number(limit), 1000) : undefined,
        cursor,
      };
      // P1 修复：本端点**绝不**同步等待 4.5s 的账号 PTY 探测超时（真机未登录
      // 容器首拍曾阻塞 4.52s）。这里只读纯内存快照：未探测过时仅后台
      // fire-and-forget 预热一次，本地用量账本统计立刻毫秒级返回。
      ensureActiveRemoteAuthProbedOnce();
      warmAccountEmailWithoutBlocking();
      const accountLabel = currentAccountLabel();
      const accountCooldownRemainingSec = currentAccountCooldownRemainingSec();
      const authenticated = currentAuthenticated();
      if (isAcpBranchActive()) {
        sendJson(res, 200, {
          ...acpController!.getUsageDashboard(period, nodeScopeParam || undefined, page),
          accountLabel,
          authenticated,
          accountCooldownRemainingSec,
        });
        return;
      }
      const registry = ensureNodeRegistry();
      const activeNodeId = registry?.getActiveNodeId() || LOCAL_NODE_ID;
      const effectiveNodeScope =
        (nodeScopeParam && nodeScopeParam.trim()) ||
        registry?.getUsageNodeScope() ||
        '__active__';
      const ledger = ensureUsageLedger();
      sendJson(res, 200, {
        ...(ledger
          ? ledger.getDashboard(period, null, {
              ...page,
              nodeScope: effectiveNodeScope,
              activeNodeId,
            })
          : emptyUsageDashboard(period, effectiveNodeScope, activeNodeId)),
        accountLabel,
        authenticated,
        accountCooldownRemainingSec,
      });
    }),
  );

  /**
   * `POST /ui/acp/quota/refresh`：**按需**触发一次官方额度查询。
   *
   * 红线：只在用户显式点击时执行一次（冷却与并发去重由账本负责），
   * 绝不存在任何 `setInterval` 额度轮询。
   */
  router.post(
    '/ui/acp/quota/refresh',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      // 活跃节点为远端节点：严格仅查询当前活跃远端节点的 /node/v1/quota/refresh，
      // 绝不触达本机 CLI 或轮询任何非活跃节点。
      const activeRemote = getActiveRemoteNodeInfo();
      if (activeRemote) {
        setNoStore(res);
        const registry = ensureNodeRegistry();
        const record = registry?.getRemoteNode(activeRemote.id);
        const authEpoch = registry?.getRemoteAuthEpoch(activeRemote.id);
        let refreshed: AcpQuotaRefreshResponse;
        if (isAcpBranchActive() && acpController) {
          refreshed = await acpController.refreshOfficialQuota();
        } else {
          const nodeRouter = ensureNodeRouter();
          if (!nodeRouter) {
            refreshed = emptyQuotaRefresh();
          } else {
            try {
              const remoteRes = await nodeRouter.refreshActiveRemoteQuota();
              refreshed = normalizeRemoteQuotaRefresh(remoteRes);
            } catch (error) {
              const code =
                error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
                  ? String((error as { code: string }).code)
                  : 'REMOTE_NODE_UNREACHABLE';
              refreshed = {
                ok: false,
                refreshed: false,
                cooldown: false,
                quota: {
                  available: false,
                  pools: [],
                  fetchedAt: Date.now(),
                  cooldownRemainingSec: 0,
                  error: code,
                },
              };
            }
          }
        }
        const quotaAvailable = refreshed.quota?.available === true;
        if (registry?.getRemoteAuthEpoch(activeRemote.id) !== authEpoch) {
          sendJson(res, 200, { ...emptyQuotaRefresh(), activeNodeId: activeRemote.id });
          return;
        }
        recordQuotaRefresh(refreshed, activeRemote.id);
        if (refreshed.ok && refreshed.refreshed && quotaAvailable) {
          const current = registry?.getRemoteNode(activeRemote.id);
          if (registry && current && current.updatedAt === record?.updatedAt &&
            registry.getActiveNodeId() === activeRemote.id) {
            const changed = !registry.isRemoteAuthenticated(activeRemote.id);
            registry.rememberAccount(activeRemote.id, current.lastKnownEmail ?? '', 'authenticated', false, authEpoch);
            if (changed && isAcpBranchActive()) acpController?.broadcastStatus();
          }
        }
        sendJson(res, 200, {
          ...refreshed,
          accountLabel: ensureNodeRegistry()?.getRemoteNode(activeRemote.id)?.lastKnownEmail ?? '',
          authenticated: quotaAvailable || registry?.isRemoteAuthenticated(activeRemote.id) === true,
          activeNodeId: activeRemote.id,
          activeNodeName: activeRemote.name,
          activeNodeType: 'remote',
        });
        return;
      }

      if (!canUseLocalAgy()) {
        // 仅记录用户主动刷新，页面预热在入口直接跳过。
        acpDiagnosticLog.record({
          level: 'warn', category: 'quota', errorCode: 'NO_ACTIVE_NODE',
          summary: '当前没有可用的运行节点，无法手动刷新额度。',
        });
        sendJson(res, 200, { ...emptyQuotaRefresh(), ...buildAccountSnapshotFields() });
        return;
      }
      // 首次按需探测 1 次（之后纯内存）：正常额度刷新**绝不**重新探测邮箱。
      await ensureAccountEmailCachedSafe();
      // 手动点击刷新额度（非 30s 冷却期）：并发顺手刷新一次模型列表（不阻塞额度返回；变动时 SSE 推送并提示）。
      const quotaInCooldown = (currentQuotaSnapshot()?.cooldownRemainingSec ?? 0) > 0;
      if (canUseLocalAgy() && !quotaInCooldown && !isAcpDisabledByEnv() && !modelsFetchOverride) {
        void localModelsSwr.get(true).catch(() => {});
      }
      const refreshed = isAcpBranchActive()
        ? await acpController!.refreshOfficialQuota()
        : await (async () => {
            const ledger = ensureUsageLedger();
            return ledger ? ledger.refreshOfficialQuota() : emptyQuotaRefresh();
          })();
      // 1) 额度不可用 = 疑似外部退登 → 绕过冷却重新探测一次真实邮箱；
      // 2) 实际刷新拿到了可用额度但内存里账号仍为空串（冷启动首探超时或外部新登录）→
      //    顺手绕过冷却补探一次邮箱立即自愈；
      // 3) 正常已登录且额度可用 → 只附带内存缓存值，零子进程。
      const quotaAvailable = refreshed.quota?.available === true;
      const shouldHealMissingAccount =
        refreshed.refreshed === true && quotaAvailable && !currentAccountLabel();
      if (canUseLocalAgy() && (!quotaAvailable || shouldHealMissingAccount)) {
        try {
          const manager = ensureAuthManager();
          if (manager) await manager.refreshAccountEmail({ bypassCooldown: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          bridgeLog('acp account refresh after quota sync failed: ' + previewText(message));
        }
      }
      // 三种结果都必须真实落进诊断日志（绝不因 'refreshed' 拦门而静默丢失失败）：
      // 1) 冷却期内命中缓存快照 → info；
      // 2) 真正刷新到可用额度 → info；
      // 3) 查询失败 / 暂无可用数据 → warn + 精确错误码（前端据此展示可展开解释）。
      recordQuotaRefresh(refreshed);
      sendJson(res, 200, {
        ...refreshed,
        activeNodeId: LOCAL_NODE_ID,
        accountLabel: currentAccountLabel(),
        authenticated: currentAuthenticated(),
        accountCooldownRemainingSec: currentAccountCooldownRemainingSec(),
      });
    }),
  );

  router.post('/ui/acp/usage/archive-chat', guard((req, res) => {
    setNoStore(res);
    if (rejectCrossSite(req, res)) return;
    const body = req.body ?? {};
    const { chatRefs = [], legacyLabels = [] } = body;
    if (typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => key !== 'chatRefs' && key !== 'legacyLabels') ||
        !Array.isArray(chatRefs) || !Array.isArray(legacyLabels) ||
        chatRefs.length + legacyLabels.length === 0 || chatRefs.length + legacyLabels.length > 50 ||
        !chatRefs.every(isLedgerChatRef) || !legacyLabels.every(isLedgerLegacyLabel)) {
      sendJson(res, 400, { ok: false, code: 'INVALID_CHAT_REFS' });
      return;
    }
    const ledger = ensureUsageLedger();
    if (!ledger) {
      sendJson(res, 503, { ok: false, code: 'LEDGER_UNAVAILABLE' });
      return;
    }
    const outcome = ledger.archiveChat({ chatRefs, legacyLabels });
    sendJson(res, outcome.ok ? 200 : 500, outcome);
  }));

  for (const action of ['check-chat-existence', 'reconcile-deleted'] as const) {
    router.post('/ui/acp/usage/' + action, guard((req, res) => {
      setNoStore(res);
      if (rejectCrossSite(req, res)) return;
      const body = req.body ?? {};
      const reconcile = action === 'reconcile-deleted';
      const refs = body.chatRefs;
      if (typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => key !== 'chatRefs' && !(reconcile && key === 'eventType')) ||
          (body.eventType !== undefined && !['CHAT_DELETED', 'GROUP_CHAT_DELETED',
            'CHARACTER_DELETED'].includes(body.eventType)) ||
          ((!reconcile || refs !== undefined) && (!Array.isArray(refs) || !refs.length ||
            refs.length > 50 || !Array.from(refs).every(isLedgerChatRef)))) {
        sendJson(res, 400, { ok: false, code: 'INVALID_CHAT_REFS' });
        return;
      }
      const ledger = ensureUsageLedger();
      if (!ledger) {
        sendJson(res, 503, { ok: false, code: 'LEDGER_UNAVAILABLE' });
        return;
      }
      // 删除通知仅触发核验，不作为删除凭证。扫描到提交之间不让出事件循环。
      const targets: string[] = reconcile ? ledger.getChatRefs() : [...new Set<string>(refs)];
      const results = checkLedgerChatExistence(ledger, targets, req.user?.directories,
        acpController?.protectedLedgerRefs() ?? safeActiveRefs, acpController?.engine.isBusy());
      if (action === 'check-chat-existence') {
        sendJson(res, 200, { ok: true, results });
        return;
      }
      const missing = targets.filter(ref => results[ref] === 'missing');
      const outcome = missing.length ? ledger.archiveMissingChats(missing)
        : { ok: true, archivedCount: 0 };
      sendJson(res, outcome.ok ? 200 : 500, outcome);
    }));
  }

  /** `POST /ui/acp/usage/clear`：清空本地账本（幂等，绝不触碰配置文件）。 */
  router.post(
    '/ui/acp/usage/clear',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (isAcpBranchActive()) {
        acpController!.clearUsageLedger();
      } else {
        try {
          ensureUsageLedger()?.clear();
        } catch {
          // 清理失败绝不影响端点语义。
        }
      }
      sendJson(res, 200, { ok: true });
    }),
  );

  /**
   * `GET /ui/acp/logs`：ACP 内存环形诊断日志（同源局域网可用、绝不轮询、严格脱敏）。
   *
   * 支持可选 `?level=all|warn|error|debug&limit=200`。
   *
   * 响应体在既有的 `{ ok, total, entries }` 之上**向后兼容**新增
   * `debugEnabled: boolean`（当前「Debug 详细诊断日志」开关状态），供前端
   * 控制中心直接渲染开关而无需额外请求。
   */
  router.get(
    '/ui/acp/logs',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      const level = readOptionalQuery(bridgeReq, 'level') || 'all';
      const limitRaw = Number(readOptionalQuery(bridgeReq, 'limit'));
      setNoStore(res);
      const listed = acpDiagnosticLog.list({
        level,
        ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
      });
      sendJson(res, 200, {
        ok: true,
        total: listed.total,
        entries: listed.entries,
        debugEnabled: listed.debugEnabled === true,
      });
    }),
  );

  /**
   * `POST /ui/acp/logs/clear`：清空 ACP 内存诊断日志（幂等、纯内存）。
   *
   * 红线：清空**绝不改变** Debug 开关状态，响应里如实回显当前 `debugEnabled`，
   * 前端无需再发一次 `GET /ui/acp/logs` 就能保持开关 UI 一致。
   */
  router.post(
    '/ui/acp/logs/clear',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const cleared = acpDiagnosticLog.clear();
      sendJson(res, 200, {
        ok: true,
        cleared,
        debugEnabled: acpDiagnosticLog.isDebugEnabled() === true,
      });
    }),
  );

  /**
   * `POST /ui/acp/logs/debug`：「Debug 详细诊断日志」开关（**默认关闭**）。
   *
   * 安全 / ACP 两种模式都可用，鉴权与 LAN 访问策略与 `/ui/acp/logs` 完全一致：
   * 仅受插件级回环门禁保护，不额外要求 `bridgeSecret`。
   *
   * 请求体：`{ "enabled": true | false }`；非布尔值一律 HTTP 400（绝不猜测意图）。
   * 响应体：`{ ok: true, debugEnabled: boolean }`；
   * 纯内存切换，**绝不落盘**，进程重启后自动回落为关闭。
   */
  router.post(
    '/ui/acp/logs/debug',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const body = bodyOf(req as BridgeRequestLike);
      const enabled = body.enabled;
      if (typeof enabled !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          debugEnabled: acpDiagnosticLog.isDebugEnabled() === true,
          error: 'enabled must be a boolean.',
        });
        return;
      }
      // ACP 分支优先走控制器（与引擎共享同一日志实例）；安全模式直接操作日志器。
      const debugEnabled = isAcpBranchActive()
        ? acpController!.setDebugLogEnabled(enabled)
        : acpDiagnosticLog.setDebugEnabled(enabled);
      bridgeLog('acp debug diagnostic toggled enabled=' + (debugEnabled ? '1' : '0'));
      sendJson(res, 200, { ok: true, debugEnabled: debugEnabled === true });
    }),
  );

  /* ------------------------------------------------------------------ *
   * 官方网页登录 + 账号展示标签（双模式通用，受既有回环门禁保护）
   * ------------------------------------------------------------------ */

  /** 登录控制器（缺失时惰性创建；仍未就绪则如实 503，绝不假性成功）。 */
  const requireAuthManager = (): AcpAuthManager | null => {
    const manager = ensureAuthManager();
    if (!manager) bridgeLog('acp auth manager unavailable');
    return manager;
  };

  /** 控制器不可用时的统一回执（形状与 AcpAuthStatusResponse 完全一致）。 */
  const authUnavailable = (): Record<string, unknown> => ({
    ok: false,
    state: 'error',
    authUrl: null,
    accountLabel: '',
    // #8：控制器不可用 ≠ 已登录，必须显式 false，前端才会渲染「未登录」。
    authenticated: false,
    accountCooldownRemainingSec: 0,
    message: '登录控制器当前不可用，请稍后重试。',
    expiresAt: null,
    busy: false,
    lastLoginAt: null,
  });

  const rejectBusyLocalAuth = (
    res: BridgeResponseLike, manager: AcpAuthManager, action: 'start' | 'submit' | 'logout',
  ): boolean => {
    const generating = isAcpBranchActive() && acpController?.engine.isLocalBusy();
    if (!generating && !localAuthMutating) return false;
    sendJson(res, 409, {
      ...manager.getStatus(),
      ok: false,
      activeNodeId: LOCAL_NODE_ID,
      activeNodeName: '本机 (Local)',
      activeNodeType: 'local',
      authMode: 'local_web',
      error: { type: 'auth_busy' },
      message: generating
        ? action === 'logout' ? ACP_AUTH_MESSAGES.logoutBusy : ACP_AUTH_MESSAGES.loginBusy
        : ACP_AUTH_MESSAGES.authBusy,
    });
    return true;
  };

  const expectedAuthNode = (req: BridgeRequestLike): string => {
    const id = bodyOf(req).expectedNodeId;
    return typeof id === 'string' ? id.trim() : '';
  };

  const proxyRemoteAuth = async (
    action: 'status' | 'start' | 'submit' | 'cancel' | 'logout' | 'refresh-account',
    res: BridgeResponseLike,
    code?: unknown,
    expectedNodeId?: string,
  ): Promise<boolean> => {
    const active = getActiveRemoteNodeInfo();
    setNoStore(res);
    const targetId = active?.id ?? (canUseLocalAgy() ? LOCAL_NODE_ID : '');
    if (expectedNodeId && expectedNodeId !== targetId) {
      sendJson(res, 409, {
        ...authUnavailable(), state: 'idle', error: { type: 'node_mismatch' },
        activeNodeId: targetId,
        activeNodeName: active?.name ?? '本机 (Local)',
        activeNodeType: active ? 'remote' : 'local',
        message: action === 'logout' ? '当前活跃节点已切换，请重新确认后再退出登录。'
          : '当前活跃节点已切换，请重新在当前节点发起登录。',
      });
      return true;
    }
    if (!active) {
      if (targetId === LOCAL_NODE_ID) return false;
      if (action === 'submit' && (typeof code !== 'string' || !code.trim())) {
        sendJson(res, 400, { ...authUnavailable(), message: ACP_AUTH_MESSAGES.emptyCode });
        return true;
      }
      const idle = action === 'status' || action === 'cancel';
      sendJson(res, 200, {
        ...authUnavailable(), ok: idle, state: idle ? 'idle' : 'error',
        message: '当前没有可用的登录节点，请先配置并启用运行节点。',
      });
      return true;
    }
    const registry = ensureNodeRegistry();
    const record = registry?.getRemoteNode(active.id);
    const allowed = allowsRemoteWebLogin(record?.endpoint ?? '');
    const node = {
      activeNodeId: active.id,
      activeNodeName: active.name,
      activeNodeType: 'remote',
      authMode: allowed ? 'remote_web' : 'remote_terminal',
    };
    const mutating = action === 'start' || action === 'submit' || action === 'logout';
    if (mutating && ensureNodeRouter()?.isNodeBusy(active.id)) {
      sendJson(res, 409, {
        ...authUnavailable(), ...node, busy: true, error: { type: 'auth_busy' },
        message: action === 'logout' ? ACP_AUTH_MESSAGES.logoutBusy : ACP_AUTH_MESSAGES.loginBusy,
      });
      return true;
    }
    if (!allowed && mutating) {
      sendJson(res, 400, {
        ...authUnavailable(), ...node,
        error: REMOTE_NODE_AUTH_LOCAL_ONLY,
        code: REMOTE_NODE_AUTH_LOCAL_ONLY,
        message: '公网明文 HTTP 不允许网页登录，请改用内置 HTTPS 自签证书、VPN 或 SSH 隧道。',
      });
      return true;
    }
    const client = ensureNodeRouter()?.getRemoteClientForNode(active.id);
    if (!client || !registry || !record) {
      sendJson(res, 503, { ...authUnavailable(), ...node });
      return true;
    }
    const authEpoch = registry.getRemoteAuthEpoch(active.id);
    try {
      const status = await {
        status: () => client.getAuthStatus(),
        start: () => client.startAuth(),
        submit: () => client.submitAuthCode(typeof code === 'string' ? code : ''),
        cancel: () => client.cancelAuth(),
        logout: () => client.logoutAuth(),
        'refresh-account': () => client.refreshAccount(),
      }[action]();
      if ((action === 'status' || action === 'refresh-account') && registry.getRemoteAuthEpoch(active.id) !== authEpoch) {
        const state = registry.getRemoteAuthState(active.id);
        sendJson(res, 200, {
          ...authUnavailable(), ...node, ok: true, state: 'idle', message: '',
          authenticated: state === 'authenticated', remoteAuthState: state,
          accountLabel: state === 'authenticated' ? registry.getRemoteNode(active.id)?.lastKnownEmail ?? '' : '',
        });
        return true;
      }
      if (!['idle', 'starting', 'waiting_code', 'exchanging', 'success', 'error'].includes(status.state)) {
        throw new Error('Invalid auth state');
      }
      const remoteAuthState = status.remoteAuthState === 'authenticated' || status.remoteAuthState === 'unauthenticated'
        ? status.remoteAuthState : 'unknown';
      const email = displayEmail(status.accountEmail ?? status.accountLabel);
      const loginSuccess =
        action === 'submit' &&
        status.ok === true &&
        status.state === 'success' &&
        status.authenticated === true &&
        remoteAuthState !== 'unauthenticated';
      const unconfirmedSubmit =
        action === 'submit' && status.ok === true && status.state === 'success' && !loginSuccess;
      if (unconfirmedSubmit) {
        sendJson(res, 200, {
          ...authUnavailable(), ...node,
          authenticated: registry.isRemoteAuthenticated(active.id) === true,
          accountLabel: record.lastKnownEmail ?? '',
          accountLabelSource: record.lastKnownEmail ? 'cached' : 'none',
          remoteAuthState,
          message: '远端节点未确认登录，请重新登录。',
        });
        return true;
      }
      const logoutSuccess = action === 'logout' && status.ok === true;
      const previous = registry.getRemoteNode(active.id);
      if (previous?.updatedAt === record.updatedAt) {
        const previousState = registry.getRemoteAuthState(active.id);
        const replaceAccount = loginSuccess || logoutSuccess;
        const epoch = replaceAccount ? registry.bumpRemoteAuthEpoch(active.id) : authEpoch;
        const state = logoutSuccess ? 'unauthenticated' : loginSuccess ? 'authenticated' : remoteAuthState;
        registry.rememberAccount(active.id, logoutSuccess ? '' : email, state, replaceAccount, epoch);
        const changed = previousState !== registry.getRemoteAuthState(active.id) ||
          previous.lastKnownEmail !== registry.getRemoteNode(active.id)?.lastKnownEmail;
        if (replaceAccount) {
          client.invalidateAccountCaches();
          acpController?.clearAccountRuntimeState(active.id);
        }
        if (registry.getActiveNodeId() === active.id) {
          if (replaceAccount) acpController?.clearActiveRemoteQuotaCache();
          if ((changed || replaceAccount) && isAcpBranchActive()) acpController?.broadcastStatus();
          if (loginSuccess && isAcpBranchActive() && !isAcpDisabledByEnv()) {
            void acpController?.refreshOfficialQuota().catch(() => {});
          }
        }
      }
      // Only forward known fields. Never relay child output or arbitrary remote errors.
      const authUrl = allowed && status.state === 'waiting_code' ? extractAuthUrl(status.authUrl) : null;
      sendJson(res, 200, {
        ...node,
        ok: status.ok === true,
        state: status.state,
        authUrl,
        accountLabel: logoutSuccess || remoteAuthState === 'unauthenticated' ? '' : email,
        accountLabelSource: logoutSuccess
          ? 'none'
          : status.accountLabelSource === 'live' || status.accountLabelSource === 'cached'
            ? status.accountLabelSource : 'none',
        authenticated: logoutSuccess ? false : status.authenticated === true,
        remoteAuthState: logoutSuccess ? 'unauthenticated' : remoteAuthState,
        accountCooldownRemainingSec: Number(status.accountCooldownRemainingSec) || 0,
        expiresAt: Number(status.expiresAt) || null,
        lastLoginAt: logoutSuccess ? null : Number(status.lastLoginAt) || null,
        busy: status.busy === true,
        message: Object.values<string>(ACP_AUTH_MESSAGES).includes(status.message) ? status.message : '',
      });
    } catch (error) {
      const err = error as { statusCode?: unknown; httpStatus?: unknown; code?: unknown };
      const httpStatus = Number(err?.statusCode ?? err?.httpStatus ?? 0);
      const errCode = typeof err?.code === 'string' ? err.code : '';
      if (action === 'logout' && httpStatus === 404) {
        sendJson(res, 200, {
          ...authUnavailable(),
          ...node,
          ok: false,
          state: 'idle',
          authenticated: registry.isRemoteAuthenticated(active.id) === true,
          accountLabel: record.lastKnownEmail ?? '',
          message: ACP_AUTH_MESSAGES.logoutUnsupportedRemote,
        });
        return true;
      }
      if (httpStatus === 409 && ['start', 'submit', 'cancel', 'logout'].includes(action)) {
        const busyMessage = errCode === 'REMOTE_NODE_BUSY'
          ? action === 'logout' ? ACP_AUTH_MESSAGES.logoutBusy : ACP_AUTH_MESSAGES.loginBusy
          : ACP_AUTH_MESSAGES.authBusy;
        sendJson(res, 409, {
          ...authUnavailable(),
          ...node,
          ok: false,
          state: 'idle',
          authenticated: registry.isRemoteAuthenticated(active.id) === true,
          accountLabel: record.lastKnownEmail ?? '',
          message: busyMessage,
          error: { type: 'auth_busy' },
        });
        return true;
      }
      sendJson(res, 502, { ...authUnavailable(), ...node, message: '远端节点登录服务不可用，请检查连接和节点版本。' });
    }
    return true;
  };

  router.get(
    '/ui/acp/auth/status',
    guard(async (_req, res) => {
      setNoStore(res);
      if (await proxyRemoteAuth('status', res)) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      try {
        await manager.ensureAccountEmailCached();
      } catch (error) {
        // 探测失败绝不影响状态接口：如实回落为「未探测到」。
        const message = error instanceof Error ? error.message : String(error);
        bridgeLog('acp account probe failed: ' + previewText(message));
      }
      sendJson(res, 200, {
        ...withAuthenticatedOverride(manager.getStatus()),
        activeNodeId: LOCAL_NODE_ID,
        activeNodeName: '本机 (Local)',
        activeNodeType: 'local',
        authMode: 'local_web',
      });
    }),
  );

  router.post(
    '/ui/acp/auth/start',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (await proxyRemoteAuth('start', res, undefined, expectedAuthNode(req as BridgeRequestLike))) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      if (rejectBusyLocalAuth(res, manager, 'start')) return;
      localAuthMutating = true;
      try {
        sendJson(res, 200, await manager.start());
      } finally {
        localAuthMutating = false;
      }
    }),
  );

  router.post(
    '/ui/acp/auth/submit',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const code = bodyOf(req as BridgeRequestLike)[ACP_AUTH_CODE_KEY];
      if (await proxyRemoteAuth('submit', res, code, expectedAuthNode(req as BridgeRequestLike))) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      if (rejectBusyLocalAuth(res, manager, 'submit')) return;
      if (typeof code !== 'string' || !code.trim()) {
        sendJson(res, 400, { ...manager.getStatus(), ok: false, message: ACP_AUTH_MESSAGES.emptyCode });
        return;
      }
      localAuthMutating = true;
      try {
        // 账号展示值恒由服务端自动探测（官方启动横幅里的真实谷歌邮箱），
        // 请求体里的任何额外字段一律忽略：**不存在手动备注入口**。
        sendJson(res, 200, await manager.submit(code));
      } catch (error) {
        // guard() 兜底会回 500；这里改成形状一致的脱敏回执，前端永不解析到脏值。
        const message = error instanceof Error ? error.message : String(error);
        bridgeLog('acp auth submit failed: ' + previewText(message));
        sendJson(res, 200, {
          ...manager.getStatus(),
          ok: false,
          state: 'error',
          authUrl: null,
          message: '官方登录未能完成，请重新发起登录。',
        });
      } finally {
        localAuthMutating = false;
      }
    }),
  );

  /** `POST /ui/acp/auth/cancel`：取消进行中的登录（幂等）。 */
  router.post(
    '/ui/acp/auth/cancel',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (await proxyRemoteAuth('cancel', res, undefined, expectedAuthNode(req as BridgeRequestLike))) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      sendJson(res, 200, manager.cancel());
    }),
  );

  /** `POST /ui/acp/auth/logout`：显式退出当前活跃节点的官方账号登录（本机或远端）。 */
  router.post(
    '/ui/acp/auth/logout',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const payload = bodyOf(req as BridgeRequestLike);
      const rawExpected =
        typeof payload.expectedNodeId === 'string'
          ? payload.expectedNodeId.trim()
          : typeof payload.nodeId === 'string'
            ? payload.nodeId.trim()
            : '';
      if (await proxyRemoteAuth('logout', res, undefined, rawExpected || undefined)) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      if (rejectBusyLocalAuth(res, manager, 'logout')) return;
      localAuthMutating = true;
      try {
        const result = await manager.logout();
        sendJson(res, 200, {
          ...result,
          activeNodeId: LOCAL_NODE_ID,
          activeNodeName: '本机 (Local)',
          activeNodeType: 'local',
          authMode: 'local_web',
        });
      } finally {
        localAuthMutating = false;
      }
    }),
  );

  /**
   * `POST /ui/acp/auth/refresh-account`：手动刷新当前账号真实邮箱。
   *
   * 严格 60 秒**服务端**冷却 + 单并发去重（控制器内部实现）：
   * - 冷却窗口内绝不拉起任何子进程，只回当前缓存邮箱 + 准确剩余秒数；
   * - 单测 / 显式禁用环境（`isAcpDisabledByEnv()`）下探测恒回空串，
   *   即**绝不**拉起真实 `agy` 子进程。
   *
   * 红线：只读官方 CLI 自己打印的启动横幅，绝不读取任何凭据文件。
   */
  router.post(
    '/ui/acp/auth/refresh-account',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (await proxyRemoteAuth('refresh-account', res)) return;
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      try {
        sendJson(res, 200, await manager.refreshAccountEmail());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        bridgeLog('acp account refresh failed: ' + previewText(message));
        sendJson(res, 200, {
          ...manager.getStatus(),
          ok: false,
          message: '账号邮箱刷新未能完成，请稍后重试。',
        });
      }
    }),
  );

  /**
   * `POST /ui/acp/auth/reconnect`：手动重连 ACP 并强刷一次官方额度。
   *
   * 控制器内置 5 秒防抖：窗口内的重复调用只返回当前状态，绝不重复重连。
   */
  router.post(
    '/ui/acp/auth/reconnect',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const activeRemote = getActiveRemoteNodeInfo();
      if (activeRemote) {
        setNoStore(res);
        acpController?.clearActiveRemoteQuotaCache();
        const reconnected = isAcpBranchActive() && acpController
          ? await acpController.reconnectAcp()
          : Boolean(await ensureNodeRouter()?.reconnect().catch(() => false));
        const registry = ensureNodeRegistry();
        const authState = registry?.getRemoteAuthState(activeRemote.id) ?? 'unknown';
        const authenticated = authState === 'authenticated';
        sendJson(res, 200, {
          ok: reconnected,
          state: 'idle',
          remoteAuthState: authState,
          accountLabel: authenticated ? registry?.getRemoteNode(activeRemote.id)?.lastKnownEmail ?? '' : '',
          authenticated,
          authUrl: null,
          message: reconnected
            ? `已通知远端节点「${activeRemote.name}」重连 ACP 子进程。`
            : `远端节点「${activeRemote.name}」重连失败，请检查远端服务状态。`,
          lastLoginAt: null,
          activeNodeId: activeRemote.id,
          activeNodeName: activeRemote.name,
          activeNodeType: 'remote',
          authMode: allowsRemoteWebLogin(ensureNodeRegistry()?.getRemoteNode(activeRemote.id)?.endpoint ?? '')
            ? 'remote_web' : 'remote_terminal',
        });
        return;
      }
      if (!canUseLocalAgy()) {
        sendJson(res, 200, { ...authUnavailable(), message: '请先配置并启用运行节点。' });
        return;
      }
      const manager = requireAuthManager();
      if (!manager) {
        sendJson(res, 503, authUnavailable());
        return;
      }
      sendJson(res, 200, await manager.reconnect());
    }),
  );

  /* ---------------- 运行节点管理与手动切换（M2：本地 / 远端） ---------------- */

  const sendNodeRegistryError = (res: BridgeResponseLike, error: unknown): void => {
    if (error instanceof AcpNodeRegistryError) {
      sendJson(res, error.statusCode, {
        ok: false,
        error: error.code,
        code: error.code,
        message: error.message,
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    bridgeLog('acp node route error: ' + previewText(message));
    sendJson(res, 500, {
      ok: false,
      error: 'REMOTE_NODE_ERROR',
      code: 'REMOTE_NODE_ERROR',
      message: '运行节点操作失败。',
    });
  };

  /** `GET /ui/acp/nodes`：读取运行节点列表与活跃节点状态（严格脱敏，绝不含明文 secret）。 */
  router.get(
    '/ui/acp/nodes',
    guard(async (_req, res) => {
      setNoStore(res);
      const registry = ensureNodeRegistry();
      if (!registry) {
        sendJson(res, 503, {
          ok: false,
          error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          message: '运行节点注册表尚未就绪。',
        });
        return;
      }
      const state = registry.toPublicState();
      const email = authManagerRef?.getAccountLabel();
      if (email) state.localNode.accountEmail = email;
      sendJson(res, 200, {
        ok: true,
        ...state,
      });
    }),
  );

  async function finishNodeSwitch(
    nodeRouter: AcpNodeRouter,
    switched: ReturnType<AcpNodeRouter['switchActiveNode']>,
  ): Promise<void> {
    if (!switched.changed) return;
    const { activeNode, previousNodeId } = switched;
    if (!isAcpBranchActive()) {
      acpDiagnosticLog.record({
        level: 'info',
        category: 'session',
        summary: `已手动切换运行节点: ${previousNodeId} -> ${activeNode.id} (${activeNode.type})`,
        meta: { previousNodeId, activeNodeId: activeNode.id, activeNodeType: activeNode.type },
      });
    }
    if (activeNode.type === 'remote') {
      await nodeRouter.probeActiveRemoteHealth().catch(() => null);
    }
  }

  /** `POST /ui/acp/nodes`：新增远端节点（SSRF 与公网明文 HTTP 门禁生效）。 */
  router.post(
    '/ui/acp/nodes',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const registry = ensureNodeRegistry();
      if (!registry) {
        sendJson(res, 503, {
          ok: false,
          error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          message: '运行节点注册表尚未就绪。',
        });
        return;
      }
      try {
        const body = bodyOf(req as BridgeRequestLike);
        const nodeRouter = ensureNodeRouter();
        const addInput = {
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
          name: String(body.name ?? ''),
          endpoint: String(body.endpoint ?? ''),
          secret: String(body.secret ?? ''),
          ...(body.tlsCaPath !== undefined ? { tlsCaPath: String(body.tlsCaPath ?? '') } : {}),
          ...(body.tlsCaPem !== undefined
            ? { tlsCaPem: body.tlsCaPem === null ? null : String(body.tlsCaPem ?? '') }
            : {}),
          ...(body.allowInsecurePublicHttp !== undefined
            ? { allowInsecurePublicHttp: body.allowInsecurePublicHttp === true }
            : {}),
          ...(body.activate === true ? { activate: true } : {}),
        };
        const previousNodeId = registry.getActiveNodeId();
        const node = nodeRouter
          ? nodeRouter.addRemoteNode(addInput)
          : registry.addRemoteNode(addInput);
        if (addInput.activate && nodeRouter) {
          const switched = { previousNodeId, activeNode: registry.getActiveNodeInfo(), changed: true };
          acpController?.onNodeSwitchCommitted(switched);
          await finishNodeSwitch(nodeRouter, switched);
        } else {
          acpController?.broadcastStatus();
        }
        sendJson(res, 201, {
          ok: true,
          node,
          state: registry.toPublicState(),
        });
      } catch (error) {
        sendNodeRegistryError(res, error);
      }
    }),
  );

  /**
   * `POST /ui/acp/nodes/test`：保存前连通性测试草稿参数。
   * 若传入 `id` 且留空 `secret`，复用该已保存节点的既有密钥，绝不回显明文密钥。
   */
  router.post(
    '/ui/acp/nodes/test',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const nodeRouter = ensureNodeRouter();
      if (!nodeRouter) {
        sendJson(res, 503, {
          ok: false,
          error: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
          code: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
          message: '运行节点路由器尚未就绪。',
        });
        return;
      }
      try {
        const body = bodyOf(req as BridgeRequestLike);
        const result = await nodeRouter.testDraftConnection({
          ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
          endpoint: String(body.endpoint ?? ''),
          ...(typeof body.secret === 'string' ? { secret: body.secret } : {}),
          ...(typeof body.tlsCaPath === 'string' ? { tlsCaPath: body.tlsCaPath } : {}),
          ...(typeof body.tlsCaPem === 'string' ? { tlsCaPem: body.tlsCaPem } : {}),
          ...(body.allowInsecurePublicHttp !== undefined
            ? { allowInsecurePublicHttp: body.allowInsecurePublicHttp === true }
            : {}),
        });
        sendJson(res, 200, result);
      } catch (error) {
        sendNodeRegistryError(res, error);
      }
    }),
  );

  /**
   * `POST /ui/acp/nodes/active`：严格纯手动切换当前活跃运行节点。
   * 正在生成时返回 HTTP 409 `REMOTE_NODE_SWITCH_BUSY`；切完广播 STATUS_UPDATE 与 MODELS_UPDATED。
   */
  router.post(
    '/ui/acp/nodes/active',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const registry = ensureNodeRegistry();
      const nodeRouter = ensureNodeRouter();
      if (!registry || !nodeRouter) {
        sendJson(res, 503, {
          ok: false,
          error: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
          code: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
          message: '运行节点路由器尚未就绪。',
        });
        return;
      }
      try {
        const body = bodyOf(req as BridgeRequestLike);
        const nodeId = String(body.nodeId ?? body.id ?? '').trim();
        const switched =
          isAcpBranchActive() && acpController?.getNodeRouter()
            ? acpController.switchActiveNode(nodeId)
            : nodeRouter.switchActiveNode(nodeId);
        await finishNodeSwitch(nodeRouter, switched);
        sendJson(res, 200, {
          ok: true,
          ...switched,
          state: registry.toPublicState(),
        });
      } catch (error) {
        sendNodeRegistryError(res, error);
      }
    }),
  );

  /** `POST /ui/acp/usage/scope`：持久化用量统计节点筛选范围（`active` / `all` / `<nodeId>`）。 */
  router.post(
    '/ui/acp/usage/scope',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      const registry = ensureNodeRegistry();
      if (!registry) {
        sendJson(res, 503, {
          ok: false,
          error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
          message: '运行节点注册表尚未就绪。',
        });
        return;
      }
      try {
        const body = bodyOf(req as BridgeRequestLike);
        const scope = String(body.scope ?? body.usageNodeScope ?? body.nodeScope ?? '').trim();
        const usageNodeScope = registry.setUsageNodeScope(scope);
        sendJson(res, 200, {
          ok: true,
          usageNodeScope,
          state: registry.toPublicState(),
        });
      } catch (error) {
        sendNodeRegistryError(res, error);
      }
    }),
  );

  const handleTestSavedNode = guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    const nodeRouter = ensureNodeRouter();
    if (!nodeRouter) {
      sendJson(res, 503, {
        ok: false,
        error: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
        code: 'REMOTE_NODE_ROUTER_UNAVAILABLE',
        message: '运行节点路由器尚未就绪。',
      });
      return;
    }
    const rawParams = (req as { params?: Record<string, unknown> }).params;
    let id = typeof rawParams?.id === 'string' ? rawParams.id.trim() : '';
    if (!id) {
      const pathname = (String((req as { path?: string; url?: string }).path ?? req.url ?? '')
        .split('?')[0] ?? '')
        .replace(/^\/api\/plugins\/[^/]+/, '');
      const m = /^\/ui\/acp\/nodes\/([^/]+)\/test$/.exec(pathname);
      if (m) id = decodeURIComponent(m[1]!);
    }
    try {
      const result = await nodeRouter.testNodeConnection(id);
      sendJson(res, 200, result);
    } catch (error) {
      sendNodeRegistryError(res, error);
    }
  });

  const handleUpdateRemoteNode = guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    const registry = ensureNodeRegistry();
    if (!registry) {
      sendJson(res, 503, {
        ok: false,
        error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        message: '运行节点注册表尚未就绪。',
      });
      return;
    }
    const rawParams = (req as { params?: Record<string, unknown> }).params;
    let id = typeof rawParams?.id === 'string' ? rawParams.id.trim() : '';
    if (!id) {
      const pathname = (String((req as { path?: string; url?: string }).path ?? req.url ?? '')
        .split('?')[0] ?? '')
        .replace(/^\/api\/plugins\/[^/]+/, '');
      const m = /^\/ui\/acp\/nodes\/([^/]+)$/.exec(pathname);
      if (m) id = decodeURIComponent(m[1]!);
    }
    try {
      const body = bodyOf(req as BridgeRequestLike);
      const nodeRouter = ensureNodeRouter();
      const patch = {
        ...(body.note !== undefined ? { note: typeof body.note === 'string' ? body.note : '' } : {}),
        ...(body.name !== undefined ? { name: String(body.name ?? '') } : {}),
        ...(body.endpoint !== undefined ? { endpoint: String(body.endpoint ?? '') } : {}),
        ...(body.secret !== undefined ? { secret: String(body.secret ?? '') } : {}),
        ...(body.tlsCaPath !== undefined ? { tlsCaPath: String(body.tlsCaPath ?? '') } : {}),
        ...(body.tlsCaPem !== undefined
          ? { tlsCaPem: body.tlsCaPem === null ? null : String(body.tlsCaPem ?? '') }
          : {}),
        ...(body.allowInsecurePublicHttp !== undefined
          ? { allowInsecurePublicHttp: body.allowInsecurePublicHttp === true }
          : {}),
      };
      const node = nodeRouter
        ? nodeRouter.updateRemoteNode(id, patch)
        : registry.updateRemoteNode(id, patch);
      if (registry.getActiveNodeId() === id) {
        acpController?.clearActiveRemoteQuotaCache();
        if (isAcpBranchActive()) acpController?.broadcastStatus();
      }
      sendJson(res, 200, {
        ok: true,
        node,
        state: registry.toPublicState(),
      });
    } catch (error) {
      sendNodeRegistryError(res, error);
    }
  });

  const handleDeleteRemoteNode = guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    const registry = ensureNodeRegistry();
    if (!registry) {
      sendJson(res, 503, {
        ok: false,
        error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        message: '运行节点注册表尚未就绪。',
      });
      return;
    }
    const rawParams = (req as { params?: Record<string, unknown> }).params;
    let id = typeof rawParams?.id === 'string' ? rawParams.id.trim() : '';
    if (!id) {
      const pathname = (String((req as { path?: string; url?: string }).path ?? req.url ?? '')
        .split('?')[0] ?? '')
        .replace(/^\/api\/plugins\/[^/]+/, '');
      const m = /^\/ui\/acp\/nodes\/([^/]+)$/.exec(pathname);
      if (m) id = decodeURIComponent(m[1]!);
    }
    try {
      const nodeRouter = ensureNodeRouter();
      const result = nodeRouter
        ? nodeRouter.deleteRemoteNode(id)
        : registry.deleteRemoteNode(id);
      await nodeRouter?.pruneRemovedClients();
      acpController?.clearActiveRemoteQuotaCache();
      if (isAcpBranchActive()) acpController?.broadcastStatus();
      sendJson(res, 200, {
        ok: true,
        ...result,
        state: registry.toPublicState(),
      });
    } catch (error) {
      sendNodeRegistryError(res, error);
    }
  });

  const handleExportRemoteNodePairing = guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    const resHeaderTarget = res as { setHeader?: (name: string, value: string) => unknown } | null;
    try {
      if (typeof resHeaderTarget?.setHeader === 'function') {
        resHeaderTarget.setHeader('Pragma', 'no-cache');
      }
    } catch {
      // 测试桩 / 已断连：忽略。
    }
    const registry = ensureNodeRegistry();
    if (!registry) {
      sendJson(res, 503, {
        ok: false,
        error: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        code: 'REMOTE_NODE_REGISTRY_UNAVAILABLE',
        message: '运行节点注册表尚未就绪。',
      });
      return;
    }
    const rawParams = (req as { params?: Record<string, unknown> }).params;
    let id = typeof rawParams?.id === 'string' ? rawParams.id.trim() : '';
    if (!id) {
      const pathname = (String((req as { path?: string; url?: string }).path ?? req.url ?? '')
        .split('?')[0] ?? '')
        .replace(/^\/api\/plugins\/[^/]+/, '');
      const m = /^\/ui\/acp\/nodes\/([^/]+)\/pairing$/.exec(pathname);
      if (m) id = decodeURIComponent(m[1]!);
    }
    try {
      const exported = registry.exportRemoteNodePairingUri(id);
      sendJson(res, 200, {
        ok: true,
        id: exported.id,
        pairingUri: exported.pairingUri,
        hasCaPem: exported.hasCaPem,
      });
    } catch (error) {
      sendNodeRegistryError(res, error);
    }
  });

  router.post('/ui/acp/nodes/:id/test', handleTestSavedNode);
  router.post('/ui/acp/nodes/:id/pairing', handleExportRemoteNodePairing);
  if (typeof router.put === 'function') {
    router.put('/ui/acp/nodes/:id', handleUpdateRemoteNode);
  }
  const routerWithPatch = router as unknown as {
    patch?: (p: string, h: typeof handleUpdateRemoteNode) => void;
  };
  if (typeof routerWithPatch.patch === 'function') {
    routerWithPatch.patch('/ui/acp/nodes/:id', handleUpdateRemoteNode);
  }
  if (typeof router.delete === 'function') {
    router.delete('/ui/acp/nodes/:id', handleDeleteRemoteNode);
  }
  // 兼容精简测试 Router（缺少 put/patch/delete 或不支持路径参数时 via router.use 兜底）。
  if (typeof router.use === 'function') {
    router.use((req: any, res: any, next?: () => void) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      const rawUrl = String(req?.path ?? req?.url ?? '');
      const rawPath = (rawUrl.split('?')[0] ?? '').trim();
      const pathname = rawPath.replace(/^\/api\/plugins\/[^/]+/, '') || '/';
      if (method === 'POST' && /^\/ui\/acp\/nodes\/[^/]+\/pairing$/.test(pathname)) {
        void handleExportRemoteNodePairing(req, res);
        return;
      }
      if (
        (method === 'PUT' && typeof router.put !== 'function') ||
        (method === 'PATCH' && typeof routerWithPatch.patch !== 'function')
      ) {
        if (/^\/ui\/acp\/nodes\/[^/]+$/.test(pathname)) {
          void handleUpdateRemoteNode(req, res);
          return;
        }
      }
      if (
        method === 'DELETE' &&
        typeof router.delete !== 'function' &&
        /^\/ui\/acp\/nodes\/[^/]+$/.test(pathname)
      ) {
        void handleDeleteRemoteNode(req, res);
        return;
      }
      if (typeof next === 'function') next();
    });
  }

  /**
   * GET /ui/acp/prompts：逐回合提示词检视（↑ 发送 / ↓ 回复）。
   *
   * 隐私红线：我们的插件**绝不**持久化任何 prompt / reply 正文 ——
   * 本端点只读两处数据：
   * 1. 引擎的 RAM 环形缓冲（进程退出即消失）；
   * 2. agy acp 自己写的 transcript_full.jsonl（只读，绝不改写）。
   *
   * 安全：sessionId 严格白名单（/^[a-zA-Z0-9_-]{8,128}$/），解析后的路径必须仍在
   * <acpAppDataDir>/brain 之内；非法值一律当作「未提供」，绝不拼进任何路径。
   *
   * 安全模式下同样可用：显式传 sessionId 即可读取历史 transcript；否则返回
   * 干净的空响应（前端直接渲染空态）。
   */
  router.get(
    '/ui/acp/prompts',
    guard(async (req, res) => {
      // 安全口径（方案 A，与 /ui/acp/usage 逐字一致）：`/ui/*` 保持局域网 /
      // Tailscale / WireGuard 可用，用户手机 / 平板通过 http://192.168.x.x:8000
      // 正常查看提示词检视器与控制台；所有**写**接口另受同源 CSRF 保护
      // （见 isCrossSiteRequest / rejectCrossSite）。本端点只读，只下发会话
      // 自有数据，绝不返回任何密钥；路径穿越防御由 sessionId 白名单独立承担。
      setNoStore(res);
      if (isAcpBranchActive()) {
        acpController!.handleGetPrompts(
          req as BridgeRequestLike,
          res as BridgeResponseLike,
        );
        return;
      }
      const bridgeReq = req as BridgeRequestLike;
      const requestedSessionId = readOptionalQuery(bridgeReq, 'sessionId');
      const requestedChatKey = readOptionalQuery(bridgeReq, 'chatKey');
      const nodeId = readOptionalQuery(bridgeReq, 'nodeId');
      const sessionId = (!nodeId || nodeId === 'local') && isValidAcpSessionId(requestedSessionId)
        ? requestedSessionId
        : '';
      // 安全模式：显式给了合法 sessionId 就照常读历史 transcript（只读）。
      const fallback: AcpPromptsResponse = sessionId
        ? buildSafeModePromptsResponse(pluginDataDir, sessionId, requestedChatKey, {
            focusRecordId: Number(readOptionalQuery(bridgeReq, 'focusRecordId')) || undefined,
            focusTurnNumber: Number(readOptionalQuery(bridgeReq, 'focusTurnNumber')) || undefined,
          })
        : emptyAcpPromptsResponse({ engineMode: 'safe', chatKey: requestedChatKey });
      sendJson(res, 200, fallback);
    }),
  );

  /**
   * POST /ui/acp/preferences：更新 ACP 偏好（**Patch 语义**）。
   *
   * 语义（与 `AcpModeController.handleSetPreferences` 逐字一致）：
   * 1. 接受 `compatAssistantPrefill` / `acpSessionPolicy` / `acpKeepAlive`
   *    任意子集；三者全空或类型 / 白名单非法 -> HTTP 400 `invalid_preference`；
   * 2. 先原子写盘（保留 bridge-config.json 其余全部字段），成功后才更新
   *    运行期引擎；写盘失败 -> HTTP 500 `preferences_persist_failed` 且
   *    **绝不**改运行时；
   * 3. 任意引擎模式下都可写：偏好是「下次生效」的持久配置，安全模式下同样允许
   *    预先配置（此时没有 ACP 引擎，只落盘）。
   */
  router.post(
    '/ui/acp/preferences',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      // 同上：与 /ui/acp/usage 完全一致的安全口径（/ui/* 保持局域网可访问）。
      // ACP 模式且有控制器：直接交给控制器（写盘 + 运行时生效 + 广播，唯一实现）。
      if (isAcpBranchActive()) {
        acpController!.handleSetPreferences(
          req as BridgeRequestLike,
          res as BridgeResponseLike,
        );
        return;
      }
      const bridgeReq = req as BridgeRequestLike;
      const validated = validateAcpPreferencesPatch(bodyOf(bridgeReq));
      if (!validated.ok) {
        sendJson(res, 400, {
          ok: false,
          engineMode: activeMode,
          error: {
            message: validated.message,
            type: 'invalid_preference',
          },
        });
        return;
      }
      if (!persistAcpPreferences(pluginDataDir, validated.patch)) {
        bridgeLog('acp preferences persist failed');
        sendJson(res, 500, {
          ok: false,
          engineMode: activeMode,
          error: {
            message: 'failed to persist preferences.',
            type: 'preferences_persist_failed',
          },
        });
        return;
      }
      // 安全模式：没有 ACP 引擎，只落盘（下次进入 ACP 模式即生效）。
      // 回执字段与 ACP 模式完全一致：始终返回完整当前生效偏好。
      const patch = validated.patch;
      // 旧控制中心的 `acpKeepAlive` 显式变更同样同步进三层尾部：下次进入
      // ACP 模式时「融合既有长对话预设保活」立即生效，绝不丢用户配置。
      //
      // 方案 1A：`full_preset` → `tail.mode = 'interval'` +
      // `tail.includeFullPreset = true`；`off` → `tail.mode = 'off'` +
      // `tail.includeFullPreset = false`。旧配置只负责驱动这唯一一份真相源。
      if (patch.acpKeepAlive) {
        try {
          getPromptLayersStore().syncLegacyKeepAlive(patch.acpKeepAlive);
        } catch {
          bridgeLog('prompt layers legacy keepalive sync failed');
        }
      }
      sendJson(res, 200, {
        ok: true,
        compatAssistantPrefill:
          typeof patch.compatAssistantPrefill === 'boolean'
            ? patch.compatAssistantPrefill
            : resolveCompatAssistantPrefill(pluginDataDir),
        acpSessionPolicy: patch.acpSessionPolicy ?? resolveAcpSessionPolicy(pluginDataDir),
        acpAutoCleanOnDirty:
          typeof patch.acpAutoCleanOnDirty === 'boolean'
            ? patch.acpAutoCleanOnDirty
            : resolveAcpAutoCleanOnDirty(pluginDataDir),
        acpAutoRefresh: patch.acpAutoRefresh ?? resolveAcpAutoRefreshConfig(pluginDataDir),
        acpKeepAlive: patch.acpKeepAlive ?? resolveAcpKeepAliveConfig(pluginDataDir),
        engineMode: activeMode,
      });
    }),
  );

  /**
   * POST /ui/acp/keepalive-now：预约 / 取消「⚡ 立刻保活」（一次性，纯内存）。
   *
   * 语义（与 `AcpModeController.handleKeepAliveNow` 逐字一致）：
   * 1. 请求体 `{ chatKey?, cancel?, modeOverride? }`；
   * 2. 写接口统一同源 CSRF 保护（与 /ui/acp/preferences 同口径）；
   * 3. 非 ACP 模式（无引擎）→ HTTP 409 `acp_unavailable`，绝不假性放行；
   * 4. 校验失败（`custom` 模式下自定义文本为空）→ HTTP 400
   *    `keepalive_custom_text_empty`；
   * 5. 成功 → 立刻广播状态并回 `{ ok, pending, effectiveKind, chatKey, engineMode }`；
   * 6. 方案 1A：控制器同步把 `promptLayers.tail` 的 `pendingManualTrigger` 置位，
   *    下一轮由 tail 触发状态机统一裁决（静态尾部投递 / `includeFullPreset` 重灌）。
   *
   * 红线：预约只影响**下一次人类真实触发**的发送，绝不后台静默发送任何消息，
   * 也绝不落盘。
   */
  router.post(
    '/ui/acp/keepalive-now',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      if (!isAcpBranchActive()) {
        sendJson(res, 409, {
          ok: false,
          engineMode: activeMode,
          error: 'acp_unavailable',
          message: '当前未运行 ACP 引擎，暂不支持「立刻保活」。',
        });
        return;
      }
      acpController!.handleKeepAliveNow(
        req as BridgeRequestLike,
        res as BridgeResponseLike,
      );
    }),
  );

  /**
   * GET /ui/acp/prompt-layers：三层提示词编排配置 + 编译体积 + 状态标记。
   *
   * 安全口径与其它只读 `/ui/*` 完全一致（局域网 / 手机端可用）：
   * - ACP 模式：直接交给控制器（与运行期会话管理器同一真相源）；
   * - 安全模式：只读磁盘配置（下次进入 ACP 模式即生效），绝不构造任何 ACP 对象。
   *
   * 响应严格符合 `AcpPromptLayersApiPayload`，**绝不包含任何密钥**。
   */
  router.get(
    '/ui/acp/st-chats',
    guard(async (req, res) => {
      setNoStore(res);
      if (isAcpBranchActive()) {
        acpController!.handleGetStChats(
          req as BridgeRequestLike,
          res as BridgeResponseLike,
        );
        return;
      }
      res.status(200).json({ ok: true, chats: [] });
    }),
  );

  router.get(
    '/ui/acp/prompt-layers',
    guard(async (req, res) => {
      setNoStore(res);
      if (isAcpBranchActive()) {
        acpController!.handleGetPromptLayers(
          req as BridgeRequestLike,
          res as BridgeResponseLike,
        );
        return;
      }
      const store = getPromptLayersStore();
      sendJson(
        res,
        200,
        store.buildApiPayload({ systemPromptNeedsSessionRefresh: false }),
      );
    }),
  );

  /**
   * PUT /ui/acp/prompt-layers：保存三层配置并立即联动运行期。
   *
   * - ACP 模式：控制器负责「持久化 → 同步 AGENTS.md → 更新 systemPrompt → 标记刷新」；
   * - 安全模式：只落盘 + 同步 `<pluginDataDir>/acp-workspace/AGENTS.md`（无 ACP 会话）；
   * - 写接口统一同源 CSRF 保护（与 /ui/acp/preferences 同口径）；
   * - `AGENTS.md` 超 24,000 B → HTTP 400 `AGENTS_MD_TOO_LARGE`（绝不含正文）。
   */
  const handlePromptLayersSave = guard(async (req, res) => {
    if (rejectCrossSite(req, res)) return;
    setNoStore(res);
    if (isAcpBranchActive()) {
      acpController!.handleSetPromptLayers(
        req as BridgeRequestLike,
        res as BridgeResponseLike,
      );
      return;
    }
    const store = getPromptLayersStore();
    const body = bodyOf(req as BridgeRequestLike);
    const input =
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.prototype.hasOwnProperty.call(body, 'config')
        ? (body as Record<string, unknown>).config
        : body;
    try {
      store.save(input);
    } catch (error) {
      const described = readPromptLayersStoreError(error);
      if (described.code === 'AGENTS_MD_TOO_LARGE') {
        sendJson(res, 400, {
          ok: false,
          error: 'AGENTS_MD_TOO_LARGE',
          message: described.message,
          agentsBytes: described.agentsBytes,
          maxBytes: described.maxBytes,
        });
        return;
      }
      if (described.code === 'INVALID_CONFIG') {
        sendJson(res, 400, {
          ok: false,
          error: 'INVALID_CONFIG',
          message: described.message,
        });
        return;
      }
      bridgeLog('prompt layers persist failed');
      sendJson(res, 500, {
        ok: false,
        error: 'PROMPT_LAYERS_PERSIST_FAILED',
        message: '提示词编排配置写入失败。',
      });
      return;
    }
    try {
      // 安全模式没有 ACP 会话，但工作区 AGENTS.md 必须立即与配置同步。
      syncWorkspaceAgentsMd(store.getWorkspaceDir(), store.getEffectiveSections().agents);
    } catch (error) {
      const code =
        error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? String((error as { code: string }).code).slice(0, 64)
          : 'UNKNOWN';
      bridgeLog('prompt layers agents.md sync failed code=' + code);
    }
    sendJson(res, 200, {
      ok: true,
      ...store.buildApiPayload({ systemPromptNeedsSessionRefresh: false }),
    });
  });

  // 真实 Express 提供 `put`：标准 PUT + 兼容 POST 别名；
  // 精简测试路由（仅 get/post）缺少 `put` 时，额外挂一条 USE 兜底，
  // 保证 PUT 契约在任何最小 Router 形状下都可用。
  if (typeof router.put === 'function') {
    router.put('/ui/acp/prompt-layers', handlePromptLayersSave);
    router.post('/ui/acp/prompt-layers', handlePromptLayersSave);
  } else {
    router.post('/ui/acp/prompt-layers', handlePromptLayersSave);
    router.use((req: any, res: any, next?: () => void) => {
      const method = String(req?.method ?? 'GET').toUpperCase();
      const rawUrl = String(req?.path ?? req?.url ?? '');
      const rawPath = (rawUrl.split('?')[0] ?? '').trim();
      const pathname = rawPath.replace(/^\/api\/plugins\/[^/]+/, '') || '/';
      if (method === 'PUT' && pathname === '/ui/acp/prompt-layers') {
        handlePromptLayersSave(req, res);
        return;
      }
      if (typeof next === 'function') next();
    });
  }

  /**
   * POST /ui/acp/prompt-layers/trigger-tail：预约「下一轮立刻投递尾部提醒」。
   *
   * 纯内存一次性标记：只影响下一次**人类真实触发**的发送，绝不后台静默发送。
   * 非 ACP 模式（无引擎消费）→ HTTP 409 `acp_unavailable`，绝不假性放行。
   */
  router.post(
    '/ui/acp/prompt-layers/trigger-tail',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      if (!isAcpBranchActive()) {
        sendJson(res, 409, {
          ok: false,
          engineMode: activeMode,
          error: 'acp_unavailable',
          message: '当前未运行 ACP 引擎，暂不支持触发尾部提醒。',
        });
        return;
      }
      acpController!.handleTriggerTail(
        req as BridgeRequestLike,
        res as BridgeResponseLike,
      );
    }),
  );

  /**
   * POST /ui/acp/prompt-layers/chat-override：开启 / 重置单个酒馆对话的专属提示词。
   *
   * - ACP 模式：交给控制器（真实落盘 + 按需联动 `AGENTS.md` 与 systemPrompt）；
   * - 非 ACP 模式（没有运行中的引擎与活跃会话）→ HTTP 409 `acp_unavailable`，
   *   绝不假性放行造成「页面显示已定制、实际不生效」的错觉。
   *
   * 响应体只含结构化配置与体积统计，**绝不含任何提示词正文**。
   */
  router.post(
    '/ui/acp/prompt-layers/chat-override',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      if (!isAcpBranchActive()) {
        sendJson(res, 409, {
          ok: false,
          engineMode: activeMode,
          error: 'acp_unavailable',
          message: '当前未运行 ACP 引擎，暂不支持对话专属提示词。',
        });
        return;
      }
      acpController!.handlePromptLayersChatOverride(
        req as BridgeRequestLike,
        res as BridgeResponseLike,
      );
    }),
  );

  /**
   * POST /ui/acp/prompt-layers/tool-prompts/sync：前端临发包宏展开同步。
   *
   * 只接受当前生效作用域内已启用的白名单条目 ID，仅原子更新对应 `.md` 文件，
   * 绝不触碰 `AGENTS.md` 与 `acp-prompt-layers.json`。
   */
  router.post(
    '/ui/acp/prompt-layers/tool-prompts/sync',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      if (isAcpBranchActive()) {
        acpController!.handleSyncToolPrompts(
          req as BridgeRequestLike,
          res as BridgeResponseLike,
        );
        return;
      }
      const store = getPromptLayersStore();
      const body = bodyOf(req as BridgeRequestLike);
      const scope = body?.scope === 'chat' ? 'chat' : 'global';
      const chatKey = typeof body?.chatKey === 'string' ? body.chatKey.trim() : '';
      const items = Array.isArray(body?.items) ? body.items : null;
      if (!items) {
        sendJson(res, 400, {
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
        sendJson(res, 200, {
          ok: true,
          updatedCount: result.updatedCount,
        });
      } catch (error) {
        const described = readPromptLayersStoreError(error);
        if (described.code === 'INVALID_CONFIG') {
          sendJson(res, 400, {
            ok: false,
            error: 'INVALID_CONFIG',
            message: described.message,
          });
          return;
        }
        bridgeLog('tool prompt sync failed');
        sendJson(res, 500, {
          ok: false,
          error: 'TOOL_PROMPT_SYNC_FAILED',
          message: '工具提示词同步失败。',
        });
      }
    }),
  );

  /**
   * POST /ui/restart-service：一键重启本机 SillyTavern（**双模式通用**）。
   *
   * 时序红线：Launcher 的 `/_launcher/reload-st` 会向当前 ST 进程发 `SIGTERM`，
   * 因此本端点**必须先**把 `200 { ok: true, restarting: true }` 写完，再在响应
   * 收尾之后异步触发重启，否则浏览器只会看到一个被重置的空连接。
   */
  router.post(
    '/ui/restart-service',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const manager = serviceManager(pluginDataDir);
      if (getUpdateState().updateInProgress) {
        sendJson(res, 409, { ok: false, error: 'update_in_progress', message: '正在执行更新，请等待完成后再重启。' });
        return;
      }
      if (isBusy() || acpController?.getNodeRouter()?.isAnyTargetBusy()) {
        sendJson(res, 409, { ok: false, error: 'busy', message: '本轮正在生成，请稍后重试。' });
        return;
      }
      if (!manager) {
        // 降级：如实 409，绝不假性放行后静默失败。
        sendJson(res, 409, {
          ok: false,
          error: 'launcher_unavailable',
          message: '当前运行环境暂不支持在此重启服务。',
        });
        return;
      }
      const now = Date.now();
      const reply = { ok: true, restarting: true, previousBootId: bootId };
      if (now - lastRestartTriggeredAt < RESTART_SERVICE_THROTTLE_MS) {
        // 3 秒节流：重复点击直接如实回执，绝不再触发第二次 SIGTERM。
        sendJson(res, 200, reply);
        return;
      }
      lastRestartTriggeredAt = now;
      if (manager !== 'launcher') {
        sendJson(res, 200, reply);
        schedulePluginRestart(manager === 'docker', req);
        return;
      }
      const port =
        launcherPortOverride !== null
          ? launcherPortOverride
          : resolveLauncherPort(pluginDataDir);
      const extra: Record<string, unknown> = {};
      const localPort = Number((req as BridgeRequestLike)?.socket?.localPort);
      if (Number.isFinite(localPort) && localPort > 0) extra.port = localPort;
      // 1) 先把回包写完；2) 再在响应收尾之后异步触发重启。
      try {
        sendJson(res, 200, reply);
      } catch {
        // 回包失败时不再触发重启，避免浏览器毫无反馈地被杀连接。
        return;
      }
      const fire = (): void => {
        void triggerLauncherReload(port, extra).catch(() => undefined);
      };
      const once = (res as { once?: unknown }).once;
      if (typeof once === 'function') {
        (res as { once(event: string, listener: () => void): unknown }).once(
          'finish',
          fire,
        );
      } else {
        // 测试桩没有 .once：退化为下一轮事件循环异步触发。
        setImmediate(fire);
      }
    }),
  );

  /**
   * GET /ui/lan-access：查询本机托管 SillyTavern 的局域网访问状态与访问地址。
   *
   * 只读、零凭据：绝不返回密码原文，仅返回 `hasPassword` 布尔值与本机局域网 IP 列表。
   */
  router.get(
    '/ui/lan-access',
    guard(async (req, res) => {
      setNoStore(res);
      const loopbackClient = isStrictLoopbackRemoteAddress(req);
      if (!canRestartLocalService(pluginDataDir)) {
        sendJson(res, 200, {
          ok: true,
          supported: false,
          enabled: false,
          hasPassword: false,
          username: 'user',
          host: '127.0.0.1',
          port: 0,
          lanUrls: [],
          loopbackClient,
        });
        return;
      }
      const port =
        launcherPortOverride !== null
          ? launcherPortOverride
          : resolveLauncherPort(pluginDataDir);
      const result = await requestLauncherJson(
        port,
        'GET',
        {},
        null,
        LAUNCHER_LAN_ACCESS_PATH,
        LAUNCHER_LAN_ACCESS_TIMEOUT_MS,
      );
      const body = result.body ?? {};
      if (!result.ok || body.ok !== true) {
        sendJson(res, 200, {
          ok: true,
          supported: false,
          enabled: false,
          hasPassword: false,
          username: 'user',
          host: '127.0.0.1',
          port: 0,
          lanUrls: [],
          loopbackClient,
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        supported: body.supported === true,
        enabled: body.enabled === true,
        hasPassword: body.hasPassword === true,
        username: typeof body.username === 'string' && body.username.trim() ? body.username.trim() : 'user',
        host: typeof body.host === 'string' ? body.host : '127.0.0.1',
        port: Number.isFinite(Number(body.port)) ? Number(body.port) : 0,
        lanUrls: Array.isArray(body.lanUrls)
          ? body.lanUrls.filter((item): item is string => typeof item === 'string')
          : [],
        loopbackClient,
      });
    }),
  );

  /**
   * POST /ui/lan-access：一键切换局域网访问并自动热重启本机托管 SillyTavern。
   *
   * 安全门禁：
   * 1. 严格本机回环（禁止局域网设备修改宿主机监听/密码配置）；
   * 2. 同源 CSRF 校验；
   * 3. 密码只在内存中经本机回环透传给 Launcher 写入 0o600 `config.yaml`，绝不写日志、绝不回显。
   */
  router.post(
    '/ui/lan-access',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      setNoStore(res);
      if (!isStrictLoopbackRemoteAddress(req)) {
        sendJson(res, 403, {
          ok: false,
          error: 'loopback_only',
          message: '为保护本机安全，请在本机浏览器中修改局域网访问设置。',
        });
        return;
      }
      if (!canRestartLocalService(pluginDataDir)) {
        sendJson(res, 409, {
          ok: false,
          error: 'launcher_unavailable',
          message: '当前由外部酒馆或 Docker 托管，请在其配置文件中调整监听地址。',
        });
        return;
      }
      const reqBody = bodyOf(req as BridgeRequestLike);
      if (typeof reqBody.enabled !== 'boolean') {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_body',
          message: '请求参数非法。',
        });
        return;
      }
      const forwardPayload: Record<string, unknown> = {
        enabled: reqBody.enabled,
      };
      if (reqBody.enabled) {
        if (typeof reqBody.authMode === 'string') forwardPayload.authMode = reqBody.authMode;
        if (typeof reqBody.username === 'string') forwardPayload.username = reqBody.username;
        if (typeof reqBody.password === 'string') forwardPayload.password = reqBody.password;
        if (reqBody.confirmNoPassword === true) forwardPayload.confirmNoPassword = true;
      }

      const port =
        launcherPortOverride !== null
          ? launcherPortOverride
          : resolveLauncherPort(pluginDataDir);
      const applied = await requestLauncherJson(
        port,
        'POST',
        {},
        forwardPayload,
        LAUNCHER_LAN_ACCESS_PATH,
        LAUNCHER_LAN_ACCESS_TIMEOUT_MS,
      );
      const body = applied.body ?? {};
      if (!applied.ok || body.ok !== true) {
        const statusCode = applied.status >= 400 && applied.status < 600 ? applied.status : 502;
        sendJson(res, statusCode, {
          ok: false,
          error: typeof body.error === 'string' ? body.error : 'lan_access_failed',
          message:
            typeof body.message === 'string' && body.message.trim()
              ? body.message.trim()
              : '更新局域网配置失败，请稍后重试。',
        });
        return;
      }

      const extra: Record<string, unknown> = {};
      const localPort = Number((req as BridgeRequestLike)?.socket?.localPort);
      if (Number.isFinite(localPort) && localPort > 0) extra.port = localPort;
      lastRestartTriggeredAt = Date.now();
      try {
        sendJson(res, 200, {
          ok: true,
          supported: true,
          enabled: body.enabled === true,
          hasPassword: body.hasPassword === true,
          username: typeof body.username === 'string' && body.username.trim() ? body.username.trim() : 'user',
          host: typeof body.host === 'string' ? body.host : '127.0.0.1',
          port: Number.isFinite(Number(body.port)) ? Number(body.port) : 0,
          lanUrls: Array.isArray(body.lanUrls)
            ? body.lanUrls.filter((item): item is string => typeof item === 'string')
            : [],
          restarting: true,
        });
      } catch {
        return;
      }
      const fire = (): void => {
        void triggerLauncherReload(port, extra).catch(() => undefined);
      };
      const once = (res as { once?: unknown }).once;
      if (typeof once === 'function') {
        (res as { once(event: string, listener: () => void): unknown }).once(
          'finish',
          fire,
        );
      } else {
        setImmediate(fire);
      }
    }),
  );

  router.get(
    '/ui/config',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      const localPort = resolveEffectiveV1Port(Number(bridgeReq.socket.localPort));
      let conversationId = '';
      let requesterClientId = '';
      try {
        const params = new URL(
          String(bridgeReq.url ?? ''),
          'http://127.0.0.1',
        ).searchParams;
        conversationId = (params.get('conversationId') ?? '').trim();
        // Step 14-Fix8：可选 clientId 让响应携带「本页视角」的接管证据；
        // 未传时退化为主控视角（空 clientId），保证旧客户端零行为变化。
        requesterClientId = (params.get('clientId') ?? '').trim();
      } catch {
        conversationId = '';
      }
      // 洁净分流：ACP 模式下直接交给独立控制器，绝不触碰安全模式状态机。
      // 端口已在上面过了一次 resolveEffectiveV1Port（环回 /v1 优先），控制器内部
      // 再解析一次也只是同值幂等：绝不改变既有单测的 `req.socket.localPort` 口径。
      if (isAcpBranchActive()) {
        acpController!.handleUiConfig(
          bridgeReq,
          res as BridgeResponseLike,
          Number(bridgeReq.socket.localPort),
        );
        return;
      }
      // 局域网远程客户端：按「自己当前打开的酒馆聊天」反查绑定，绝不跟随 PC。
      const remoteLan = !isLoopbackRemoteAddress(bridgeReq);
      const sessionConfig = coordinator!.getUiConfig(conversationId, {
        remoteLan,
        clientId: requesterClientId,
      });
      sendJson(res, 200, {
        enabled: sessionConfig.enabled,
        conversationEnabled: sessionConfig.conversationEnabled,
        conversationId: sessionConfig.conversationId,
        boundCharacterName: sessionConfig.boundCharacterName,
        boundChatId: sessionConfig.boundChatId,
        boundConversationTitle: sessionConfig.boundConversationTitle,
        remoteLan: sessionConfig.remoteLan === true,
        activeConversationId: sessionConfig.activeConversationId,
        // Step 13D：首屏 / F5 刷新也能拿到酒馆当前聊天的反向绑定归属。
        currentChatBinding: sessionConfig.currentChatBinding,
        pausedByMismatch: sessionConfig.pausedByMismatch === true,
        // Step 13D-Fix2：字段口径与 HELLO / STATUS_UPDATE 完全一致，
        // 欢迎页暂停时也必须携带清晰的 mismatchReason。
        mismatchReason: sessionConfig.mismatchReason,
        switchingLeft: sessionConfig.switchingLeft,
        layerCount: sessionConfig.layerCount,
        forceFullNextTurn: sessionConfig.forceFullNextTurn,
        // 新建会话模型选择：首屏 / F5 刷新即可拿到全局默认模型与建档能力。
        selectedModel: coordinator!.getSelectedModel(),
        canCreateConversation: coordinator!.hasCreateConversationCapability(),
        uiOnline: coordinator!.isUiOnline(),
        bridgeV1Url: coordinator!.buildBridgeV1Url(localPort),
        bridgeModel: BRIDGE_MODEL,
        // Step 14：只暴露稳定 UUID，绝不暴露 bridgeSecret 明文。
        bridgeSecretId:
          bridgeSecretId || readBridgeSecretMeta(tavernDataDir).bridgeSecretId || '',
        sseUrl: `/api/plugins/${info.id}/events`,
        // Step 14-Fix：全局唯一前台主控（空串表示暂无存活客户端）。
        leaderClientId: coordinator!.getActiveLeaderClientId(),
        // Step 14-Fix2：主控是否可见（无存活主控恒为 false）。
        leaderVisible: coordinator!.getLeaderVisible(),
        // Step 14-Fix3：单调递增主控版本号，供前端丢弃过期响应。
        leaderEpoch: coordinator!.getLeaderEpoch(),
        // Step 14-Fix8：主控修订号 + 本页视角的外部接管证据。
        ...coordinator!.buildLeaderRevisionFields(requesterClientId),
      });
    }),
  );

  const readConversationIdQuery = (req: BridgeRequestLike): string => {
    try {
      return (
        new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get(
          'conversationId',
        ) ?? ''
      ).trim();
    } catch {
      return '';
    }
  };

  /**
   * `GET /ui/status`：与 SSE `STATUS_UPDATE` 使用完全相同的构造器。
   *
   * 洁净双支路：ACP 模式直走 `AcpModeController.handleStatus()`（自带
   * `engineMode` / `acpConnected` / `acpSessionId` / `lastUsage` / `busy`），
   * 安全模式载荷逐字节不变。
   */
  router.get(
    '/ui/status',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      if (isAcpBranchActive()) {
        await localStatus();
        if (isAcpBranchActive()) {
          acpController!.handleStatus(bridgeReq, res as BridgeResponseLike);
          return;
        }
      }
      const conversationId = readConversationIdQuery(bridgeReq);
      sendJson(res, 200, {
        ok: true,
        engineMode: 'safe',
        ...coordinator!.buildStatusPayload(
          conversationId || coordinator!.getActiveAgyConversationId(),
        ),
        leaderRevision: coordinator!.getLeaderRevision(),
      });
    }),
  );

  // Step 13B：完整状态快照（与 SSE STATUS_UPDATE 使用同一构造器）。
  router.get(
    '/status',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      if (isAcpBranchActive()) {
        await localStatus();
        if (isAcpBranchActive()) {
          acpController!.handleStatus(bridgeReq, res as BridgeResponseLike);
          return;
        }
      }
      const conversationId = readConversationIdQuery(bridgeReq);
      sendJson(res, 200, {
        ok: true,
        ...coordinator!.buildStatusPayload(
          conversationId || coordinator!.getActiveAgyConversationId(),
        ),
        // Step 14-Fix8：升级/诊断工具同样能看到主控修订号。
        leaderRevision: coordinator!.getLeaderRevision(),
      });
    }),
  );

  /**
   * `GET /events`：同源 SSE 长连接。
   *
   * 洁净分流：ACP 模式挂到控制器自己的独立客户端池（25s 心跳 + 干净 HELLO），
   * 安全模式仍由协调器承担（逐字节不变）。
   */
  /**
   * 进入酒馆网页（建立 ACP SSE 连接）时，按 15 分钟冷却静默校验一次官方额度。
   *
   * - 零定时器、零阻塞：首帧 `HELLO` 依然 0ms 立即推送磁盘缓存快照；
   * - 15 分钟内重复刷新网页 / 断连重连 / 多标签页同时打开直接命中冷却与单飞锁（零子进程、零远端请求）；
   * - 刷新成功后 `refreshOfficialQuota` 自动 `broadcastStatus()` 无感更新状态栏双环。
   */
  const triggerPageOpenQuotaRefreshIfNeeded = (): void => {
    if (bridgePaused || isAcpDisabledByEnv() || !isAcpBranchActive()) return;
    const activeRemote = getActiveRemoteNodeInfo();
    if (!canUseLocalAgy() && !activeRemote) return;
    const controller = acpController;
    if (!controller) return;
    void controller
      .refreshOfficialQuota({ minIntervalMs: OFFICIAL_QUOTA_AUTO_COOLDOWN_MS })
      .then(async (refreshed) => {
        if (refreshed.cooldown === true) return;
        recordQuotaRefresh(refreshed, activeRemote?.id);
        if (refreshed.ok && refreshed.refreshed && refreshed.quota?.available) {
          if (!activeRemote && canUseLocalAgy() && !currentAccountLabel()) {
            try {
              const manager = ensureAuthManager();
              if (manager) await manager.refreshAccountEmail({ bypassCooldown: true });
              if (isAcpBranchActive()) acpController?.broadcastStatus();
            } catch {
              // 自愈邮箱失败不影响已刷新的额度。
            }
          }
        }
      })
      .catch(() => {
        // 进网页静默刷新绝不抛错或阻断主链路。
      });
  };

  router.get(
    '/events',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      if (isAcpBranchActive()) {
        acpController!.attachSseClient(bridgeReq, res as BridgeResponseLike);
        ensureActiveRemoteAuthProbedOnce();
        triggerPageOpenQuotaRefreshIfNeeded();
        return;
      }
      // P1-9：客户端半开断连（TCP 已断但未发 FIN）时，向 SSE 响应写帧会触发
      // 响应流自身的 'error' 事件；若不监听，Node 会把它升级为进程级
      // uncaughtException 直接打挂整个 SillyTavern。这里挂一个兜底清理监听：
      // 只做幂等收尾（结束响应），绝不重新抛出，也绝不影响协调器自身的清理。
      const sseRes = res as BridgeResponseLike;
      const onSseError = (): void => {
        try {
          if (!sseRes.writableEnded) sseRes.end();
        } catch {
          // 连接可能已彻底销毁：忽略。
        }
      };
      try {
        sseRes.on('error', onSseError);
      } catch {
        // 测试桩不接受监听时安全降级为「不监听」。
      }
      sseRes.on('close', () => {
        try {
          sseRes.removeListener?.('error', onSseError);
        } catch {
          // 忽略。
        }
      });
      coordinator!.attachSseClient(
        bridgeReq,
        sseRes,
        parseStandaloneQuery(bridgeReq),
        !isLoopbackRemoteAddress(bridgeReq),
      );
    }),
  );

  router.post(
    '/ui/heartbeat',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      sendJson(
        res,
        200,
        coordinator!.handleHeartbeat(bodyOf(req), {
          remoteLan: !isLoopbackRemoteAddress(req as BridgeRequestLike),
        }),
      );
    }),
  );

  // Step 14-Fix：显式接管唯一前台主控。
  // 生成中锁权：当前回合仍存活时返回 `deferred: true`，不打断 ST 流。
  // Step 14-Fix2 / 14-Fix6（方案 2）：`onlyIfLeaderHidden: true` 属于自动申请，
  // 只在服务端**无存活主控**时晋升；原主控仍存活时——无论可见
  // （`leader_visible`）还是后台隐藏（`leader_alive`）——一律拒绝，
  // 主控在线期间隐藏绝不丢权。显式 `onlyIfLeaderHidden: false` 才允许切主控。
  // 与 `/ui/heartbeat` 同级：仅依赖插件级回环门禁，不额外要求 bridgeSecret。
  router.post(
    '/ui/claim-leader',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const body = bodyOf(req);
      const clientId = String(body.clientId ?? '').trim();
      if (!clientId) {
        sendJson(res, 400, {
          ok: false,
          leaderClientId: coordinator!.getActiveLeaderClientId(),
          isLeader: false,
          leaderVisible: coordinator!.getLeaderVisible(),
          leaderEpoch: coordinator!.getLeaderEpoch(),
          error: {
            message: 'clientId is required.',
            type: 'bridge_invalid_client',
          },
        });
        return;
      }
      sendJson(res, 200, coordinator!.claimLeader(body));
    }),
  );

  router.post(
    '/ui/toggle',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      sendJson(
        res,
        200,
        coordinator!.handleToggle(bodyOf(req), {
          remoteLan: !isLoopbackRemoteAddress(req as BridgeRequestLike),
        }),
      );
    }),
  );

  // Step 12B：酒馆界面「🔄 重同步」——强制下一轮全量重同步（保留层栈锚点）。
  router.post(
    '/ui/sync',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      // 洁净分流：ACP 侧只跟随活跃聊天键（不维护安全模式的层栈锚点）。
      if (isAcpBranchActive()) {
        acpController!.handleUiSync(req as any, res as BridgeResponseLike);
        return;
      }
      const result = coordinator!.handleUiSync(bodyOf(req));
      sendJson(res, result.ok ? 200 : 400, result);
    }),
  );

  // Step 2.2 + Step 3：升级版一键开新档（有效 LS 凭据时首选 CreateConversation 预建预绑，不可用自动降级 pendingBind）。
  router.post(
    '/arm-next-session',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const result = await coordinator!.handleArmOrCreateSession(bodyOf(req));
      sendJson(res, result.ok ? 200 : 400, result);
    }),
  );
  /**
   * 新建会话可选模型列表（全路线通用）。
   *
   * `?refresh=1` 强制重新拉取（走 Launcher 代理或本机 CLI）。
   * CLI 不可用时同样回 200 + `available:false`，绝不 500 阻断 UI。
   */
  /**
   * 人类意图合规门禁（ACP 模式唯一放行凭证签发入口）。
   *
   * 复用与其它 `/ui/*` 完全一致的本机回环门禁，**绝不**校验 / 下发任何密钥。
   * `quiet` / `dry_run` 只登记 3 秒短期拒绝标记，绝不签发票据。
   */
  router.post(
    '/ui/human-intent',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      // 洁净分流：ACP 模式直接签发人类意图票据。
      if (isAcpBranchActive()) {
        acpController!.handleHumanIntent(req as any, res as BridgeResponseLike);
        return;
      }
      // 安全模式下该端点无意义：显式 409，绝不让旧客户端误判成功。
      sendJson(res, 409, {
        ok: false,
        engineMode: 'safe',
        error: { message: 'engine mode is not acp.', type: 'engine_mode_mismatch' },
      });
    }),
  );

  /** ACP 模式：同步当前活跃酒馆聊天键，让 `/ui/status` 返回对应会话状态。 */
  router.post(
    '/ui/active-chat',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (isAcpBranchActive()) {
        acpController!.handleActiveChat(req as any, res as BridgeResponseLike);
        return;
      }
      // 安全模式仅在内存保留活跃聊天摘要供归档保护。
      const body = bodyOf(req);
      const chatKey = normalizeAcpChatKey(
        body.chatKey ?? buildChatKey(String(body.characterName ?? ''), String(body.chatId ?? '')),
      );
      safeActiveRefs.clear();
      const identity = ledgerIdentity(body);
      const { characterName, chatId } = splitChatIdentity(chatKey);
      const ledger = ensureUsageLedger();
      for (const kind of ['character', 'group'] as const) {
        const ref = ledger?.chatRefFor(identity ?? { kind, ownerId: characterName, chatId });
        if (ref) safeActiveRefs.add(ref);
      }
      sendJson(res, 200, { ok: true, engineMode: 'safe', chatKey });
    }),
  );

  router.get(
    '/ui/models',
    guard(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      // 既有的 refresh 读取口径保持逐字不变（其它单测对本行有静态契约断言）。
      const refresh = readOptionalQuery(req as BridgeRequestLike, 'refresh');
      // 暂停态：列表端点保持**只读可用**（前端扩展程序菜单仍需渲染模型选择器），
      // 但它不构成生成链路 —— 真正的闸门在 /v1/chat/completions 入口。
      // 远端请求不可读写本机模型缓存，切换期间完成的请求也不能污染缓存。
      const local = canUseLocalAgy();
      const modelsGen = localModelCacheGeneration;
      if (isAcpBranchActive()) {
        const listed = await acpController!.handleListModels(
          bridgeReq,
          res as BridgeResponseLike,
          local ? async () => {
            if (!canUseLocalAgy()) return null;
            const fallback = await coordinator!.handleListModels({ refresh });
            return canUseLocalAgy() ? normalizeModelsResponseError(fallback) ?? null : null;
          } : undefined,
        );
        // 若磁盘缓存尚未建立且 ACP 内存会话已拿到真实模型列表，顺手回写磁盘缓存，重启后即刻 0ms 可选。
        // 若期间发生了登出或换号（代际号变化），绝不把陈旧模型重新种回磁盘。
        if (
          local && canUseLocalAgy() &&
          modelsGen === localModelCacheGeneration &&
          authManagerRef?.isExplicitlySignedOut() !== true &&
          listed?.available === true &&
          Array.isArray(listed.models) &&
          listed.models.length > 0 &&
          !localModelsSwr.peek()
        ) {
          localModelsSwr.seed(listed.models, listed.fetchedAt);
        }
        return;
      }
      if (!local) {
        sendJson(res, 200, {
          ok: false, available: false, models: [], selectedModel: '',
          staleSelectedModel: false, fetchedAt: Date.now(), error: 'MODELS_UNAVAILABLE',
        });
        return;
      }
      // P1 修复：失败时绝不把裸退出码（如 "1"）等内部短码原样下发给 UI。
      sendJson(
        res,
        200,
        normalizeModelsResponseError(
          await coordinator!.handleListModels({
            refresh: readOptionalQuery(req as BridgeRequestLike, 'refresh'),
          }),
        ),
      );
    }),
  );

  /**
   * 保存全局默认模型（`''` 表示跟随 Antigravity 默认）。
   *
   * 非法 / 缺失值一律归一化为空串后落盘，绝不写入脏值。
   */
  router.post(
    '/ui/model',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (isAcpBranchActive()) {
        // ACP 模式：`acpManager.setGlobalModel()` 写入 ACP 全局模型并广播状态。
        acpController!.handleSetModel(req as any, res as BridgeResponseLike);
        return;
      }
      sendJson(res, 200, coordinator!.handleSetModel(bodyOf(req)));
    }),
  );
  // Step 17：全路线「✨ 换新会话」专用端点（必须真建档，绝不降级 pendingBind）。
  router.post(
    '/fresh-session',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      // ACP 模式：只重置该 `chatKey` 的 ACP 会话与 Diff 快照，绝不误建 AGY 建档。
      if (isAcpBranchActive()) {
        await acpController!.handleFreshSession(req as any, res as BridgeResponseLike);
        return;
      }
      const result = await coordinator!.handleFreshSession(bodyOf(req));
      sendJson(res, result.ok ? 200 : 400, result);
    }),
  );
  /**
   * `POST /ui/fresh-session`：`/fresh-session` 的 `/ui/*` 命名别名。
   *
   * UI Extension（Worker 4）按 `/ui/fresh-session` 调用；两个路径必须完全等价，
   * 绝不允许出现「A 路径换新档成功、B 路径静默无效」的双实现分歧。
   */
  router.post(
    '/ui/fresh-session',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      if (isAcpBranchActive()) {
        await acpController!.handleFreshSession(req as any, res as BridgeResponseLike);
        return;
      }
      const result = await coordinator!.handleFreshSession(bodyOf(req));
      sendJson(res, result.ok ? 200 : 400, result);
    }),
  );
  // Step 3：拉取官方会话列表（供面板选择 Remote Control 已建未发言的空白会话）。
  router.get(
    '/ui/ls-conversations',
    guard(async (_req, res) => {
      sendJson(res, 200, await coordinator!.handleListLsConversations());
    }),
  );
  // Step 3：将面板选中的已有/空白 AGY 会话绑定到当前酒馆聊天。
  router.post(
    '/ui/bind-conversation',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const result = await coordinator!.handleBindExistingConversation(bodyOf(req));
      sendJson(res, result.ok ? 200 : 400, result);
    }),
  );
  if (typeof router.delete === 'function') {
    router.delete(
      '/arm-next-session',
      guard(async (req, res) => {
        if (rejectCrossSite(req, res)) return;
        sendJson(res, 200, coordinator!.handleDisarmNextSession());
      }),
    );
  }

  router.post(
    '/ui/turn-error',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      sendJson(res, 200, coordinator!.handleTurnError(bodyOf(req)));
    }),
  );

  /**
   * 前端写回确认（阶段 ②）。
   *
   * 前端把回复写回酒馆并落盘后上报，Bridge 据此立刻清除 `pendingWritebacks`，
   * 避免下次重连重复补推。旧客户端仍只上报 `turn_completed_chat_length`，
   * 协调器内部已做等效清理（双保险）。
   */
  router.post(
    '/ui/writeback-ack',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      sendJson(res, 200, coordinator!.handleWritebackAck(bodyOf(req)));
    }),
  );

  /**
   * 人物卡意图暂存回环接口（Step 14-Fix7）。
   *
   * 前端捕获到人物卡按钮 / 选项 / 输入框草稿后写入内存暂存；
   * 用户在 AGY 输入框发送 `!go` 时由协调器消费接力。仅内存，绝不落盘。
   * 与其他 `/ui/*` 一致：只受插件级回环门禁保护，不额外要求 bridgeSecret。
   */
  router.post(
    '/ui/pending-card-action',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const body = bodyOf(req);
      const requestedConversationId = String(body.conversationId ?? '').trim();
      const conversationId =
        requestedConversationId || coordinator!.getActiveConversationId();
      const action = String(body.action ?? '').trim();
      // 可选酒馆聊天身份（向后兼容旧客户端不传的情况）：
      // 暂存主维度跟着酒馆 `chatKey` 走，才能跨 AGY 会话接力。
      const characterName = String(body.characterName ?? '').trim();
      const chatId = String(body.chatId ?? '').trim();
      const chatHint =
        characterName || chatId ? { characterName, chatId } : undefined;

      if (action === 'clear') {
        coordinator!.clearPendingCardAction(conversationId, chatHint);
        sendJson(res, 200, {
          ok: true,
          conversationId: conversationId || DEFAULT_CARD_ACTION_KEY,
          pendingCardAction: null,
        });
        return;
      }

      if (action !== 'set') {
        sendJson(res, 400, {
          ok: false,
          error: 'action must be "set" or "clear".',
        });
        return;
      }

      const rawKind = String(body.kind ?? '').trim();
      if (rawKind !== 'textarea' && rawKind !== 'trigger') {
        sendJson(res, 400, {
          ok: false,
          error: 'kind must be "textarea" or "trigger".',
        });
        return;
      }
      const kind = rawKind as PendingCardActionKind;

      const rawSource = String(body.source ?? '').trim();
      const source: PendingCardActionSource =
        rawSource === 'input' ||
        rawSource === 'send_intercept' ||
        rawSource === 'background_reject'
          ? rawSource
          : kind === 'trigger'
            ? 'background_reject'
            : 'input';
      const capturedAtRaw = Number(body.capturedAt);
      const capturedAt =
        Number.isFinite(capturedAtRaw) && capturedAtRaw > 0
          ? Math.trunc(capturedAtRaw)
          : Date.now();

      const result = coordinator!.setPendingCardAction(
        conversationId,
        {
          kind,
          source,
          text: typeof body.text === 'string' ? body.text : '',
          capturedAt,
        },
        chatHint,
      );
      sendJson(res, 200, {
        ok: true,
        conversationId: result.conversationId,
        pendingCardAction: result.pendingCardAction,
      });
    }),
  );

  // UI 扩展的零敏感信息阶段追踪（纯旁路：任何异常都只影响本路由，不影响回合）。
  router.post(
    '/ui/trace',
    guard(async (req, res) => {
      let trace = bodyOf(req);
      const detail = trace.detail;
      const hasHints = detail && typeof detail === 'object' && !Array.isArray(detail)
        && Object.hasOwn(detail, 'promptSourceHints');
      // 仅 settings-ready 的来源摘要共享 32 KB 总预算。其余字段仍过原门禁，
      // 摘要只透传给协调器，不进入日志。
      if (Object.hasOwn(trace, 'promptSourceHints') ||
          (hasHints && trace.stage !== 'chat_completion_settings_ready')) {
        sendJson(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      if (hasHints) {
        if (Buffer.byteLength(JSON.stringify(trace), 'utf8') > CALLING_GENERATE_TRACE_LIMIT_BYTES) {
          sendJson(res, 413, { ok: false, error: 'payload_too_large' });
          return;
        }
        trace = { ...trace, detail: { ...detail } };
        delete trace.detail.promptSourceHints;
      }
      const result = sanitizeTraceBody(hasHints ? trace : req.body);
      if (!result.ok) {
        if (result.reason === 'payload_too_large') {
          sendJson(res, 413, { ok: false, error: result.reason });
          return;
        }
        sendJson(res, 400, { ok: false, error: result.reason });
        return;
      }
      // Step 11.6：协调器需要完整 conversationId / turnToken 才能把
      // `calling_generate.chatLengthBefore` 精确写入活跃回合；日志仍用脱敏副本。
      // 追踪是纯旁路：任何内部异常都不得影响主流程。
      try {
        if (hasHints) {
          const hints = sanitizePromptSourceHints(detail.promptSourceHints);
          if (hints) trace.detail.promptSourceHints = hints;
        }
        coordinator!.handleUiTrace(trace);
      } catch {
        // 忽略追踪处理异常。
      }
      bridgeUiLog(result.value);
      sendJson(res, 200, { ok: true });
    }),
  );

  router.post(
    '/ui/auto-bind',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const localPort = resolveEffectiveV1Port(
        Number((req as BridgeRequestLike).socket.localPort),
      );
      const bridgeV1Url = coordinator!.buildBridgeV1Url(localPort);

      if (!bridgeSecret || !initialized.persisted) {
        sendJson(res, 500, {
          ok: false,
          error:
            '桥接密钥尚未就绪，请检查插件配置和存储权限。',
        });
        return;
      }

      try {
        const synced = syncBridgeApiKey(tavernDataDir, bridgeSecret, {
          activate: true,
        });
        bridgeSecretId = synced.secretId;
        stSecretsReady = true;

        // 响应体绝不包含 bridgeSecret，仅返回稳定 UUID 与恢复锚点。
        sendJson(res, 200, {
          ok: true,
          bridgeV1Url,
          bridgeModel: activeMode === 'acp' ? ACP_BRIDGE_MODEL : BRIDGE_MODEL,
          bridgeSecretId: synced.secretId,
          previousActiveSecretId: synced.previousActiveSecretId,
        });
      } catch {
        stSecretsReady = false;
        bridgeLog('auto-bind sync failed; check ST data root and secrets.json');
        sendJson(res, 500, {
          ok: false,
          error: 'secrets_unavailable',
          message: '写入桥接密钥失败，请检查 SillyTavern 数据目录、密钥文件及权限。',
        });
      }
    }),
  );

  // Step 14：一键恢复用户原 `api_key_custom` 激活态（可选清除 bridge 条目）。
  router.post(
    '/ui/restore-api',
    guard(async (req, res) => {
      if (rejectCrossSite(req, res)) return;
      const body = bodyOf(req);
      const targetSecretId =
        typeof body.targetSecretId === 'string' && body.targetSecretId.trim()
          ? body.targetSecretId.trim()
          : null;
      const removeBridgeEntry = body.removeBridgeEntry === true;

      try {
        const result = restoreUserApiKey(tavernDataDir, {
          targetSecretId,
          removeBridgeEntry,
        });
        // P1-2：bridge 条目被移除后内存缓存必须同步清空，否则后续
        // `/ui/config` 仍会返回一个指向已删除条目的陈旧 UUID。
        if (result.removedBridgeEntry === true) {
          bridgeSecretId = '';
          stSecretsReady = false;
        }
        sendJson(res, 200, {
          ok: true,
          restoredSecretId: result.restoredSecretId,
          removedBridgeEntry: result.removedBridgeEntry,
        });
      } catch {
        stSecretsReady = false;
        bridgeLog('restore api key failed; check ST data root and secrets.json');
        sendJson(res, 500, {
          ok: false,
          error: 'restore_failed',
          message: '恢复用户 API Key 失败，请检查 SillyTavern 数据目录后重试。',
        });
      }
    }),
  );

  // Step 13B：Antigravity 活跃会话切换 → 双向绑定一致性对账。
  // 鉴权（回环 + body.secret / Authorization Bearer）在协调器内统一完成。
  router.post(
    '/active-conversation',
    guardRoute(async (req, res) => {
      coordinator!.handleActiveConversation(
        req as BridgeRequestLike,
        res as BridgeResponseLike,
      );
    }),
  );

  router.post(
    '/prepare',
    guardRoute(async (req, res) => {
      const body = bodyOf(req);
      if (!verifyBridgeSecret(req as BridgeRequestLike, body)) {
        sendJson(res, 403, {
          error: { message: 'Invalid bridge secret.', type: 'bridge_unauthorized' },
        });
        return;
      }
      // `req.socket.localPort` 是随机端口场景下唯一可靠的 ST 监听端口来源。
      const localPort = Number((req as BridgeRequestLike).socket.localPort);

      // 用户在 PreInvocation 等待期间点停止时，AGY 会立刻终止 Hook 进程，
      // 连向 `/prepare` 的 HTTP 连接随之提前断开。只监听 `res` 的 `close`
      // 并严格判断响应尚未写完（`!res.writableEnded`）——裸 `req.on('close')`
      // 在请求体读完时就会触发，绝不能用来判定客户端取消。
      const bridgeRes = res as BridgeResponseLike;
      const abortController = new AbortController();
      const onClose = (): void => {
        if (bridgeRes.writableEnded) return;
        abortController.abort();
      };
      try {
        bridgeRes.on('close', onClose);
      } catch {
        // 测试桩 / 已关闭连接无法注册监听时安全降级为「不响应断连」。
      }

      try {
        const result = await coordinator!.handlePrepare(body, localPort, {
          signal: abortController.signal,
        });
        sendJson(bridgeRes, 200, result);
      } finally {
        try {
          bridgeRes.removeListener?.('close', onClose);
        } catch {
          // 同上：清理失败绝不影响响应。
        }
      }
    }),
  );

  // Step 4：Hook 异常中断告警上报（严格鉴权，经 SSE 广播 HOOK_ALERT）。
  router.post(
    '/hook-error',
    guardRoute(async (req, res) => {
      const body = bodyOf(req);
      if (!verifyBridgeSecret(req as BridgeRequestLike, body)) {
        sendJson(res, 403, {
          error: { message: 'Invalid bridge secret.', type: 'bridge_unauthorized' },
        });
        return;
      }
      sendJson(res, 200, coordinator!.handleHookError(body));
    }),
  );

  router.post(
    '/complete',
    guardRoute(async (req, res) => {
      const body = bodyOf(req);
      if (!verifyBridgeSecret(req as BridgeRequestLike, body)) {
        sendJson(res, 403, {
          error: { message: 'Invalid bridge secret.', type: 'bridge_unauthorized' },
        });
        return;
      }
      sendJson(res, 200, coordinator!.handleComplete(body));
    }),
  );

  /**
   * 无头改名回执（`POST /rename-ack`）。
   *
   * Linux / 容器无头模式下，`!init` 会把一次性改名脚本注入给模型执行；
   * 脚本在 AGY 宿主机完成官方改名后回传本回执，服务端据此写入去重键
   * （`autoRenamedForChatKey`）与标题缓存，保证同一绑定关系只改一次名。
   *
   * 与 `/prepare` `/complete` 同级：严格回环 + `x-bridge-secret` 常量时间校验。
   */
  router.post(
    '/rename-ack',
    guardRoute(async (req, res) => {
      const body = bodyOf(req);
      if (!verifyBridgeSecret(req as BridgeRequestLike, body)) {
        sendJson(res, 403, {
          error: { message: 'Invalid bridge secret.', type: 'bridge_unauthorized' },
        });
        return;
      }
      sendJson(res, 200, coordinator!.handleRenameAck(body));
    }),
  );

  // Step 15：PreToolUse 工具校验回环上报（仅用于调试遥测计数，绝不影响门禁）。
  // 鉴权严格复用回环 + Bearer / x-bridge-secret，与 `/prepare` `/complete` 一致；
  // 未开启桥接的会话或非法载荷一律静默放行（Hook 侧仍按白名单自行判定）。
  router.post(
    '/tool-check',
    guardRoute(async (req, res) => {
      const body = bodyOf(req);
      if (!verifyBridgeSecret(req as BridgeRequestLike, body)) {
        sendJson(res, 403, {
          error: { message: 'Invalid bridge secret.', type: 'bridge_unauthorized' },
        });
        return;
      }
      const decisionRaw = String(body.decision ?? '').trim().toLowerCase();
      const decision = decisionRaw === 'allow' ? 'allow' : 'deny';
      coordinator!.recordToolCheck({
        conversationId: String(body.conversationId ?? '').trim(),
        toolName: String(body.toolName ?? '').trim(),
        decision,
        ...(typeof body.targetPath === 'string' ? { targetPath: body.targetPath } : {}),
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
      });
      sendJson(res, 200, { ok: true });
    }),
  );

  // Step 15：回环鉴权调试遥测快照（可选 `?cid=<conversationId>` 过滤回合 / 事件）。
  router.get(
    '/debug/telemetry',
    guardRoute(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      if (!verifyTelemetryAuth(bridgeReq)) {
        sendJson(res, 401, {
          error: { message: 'Invalid Bridge API key', type: 'bridge_unauthorized' },
        });
        return;
      }
      const conversationId = readOptionalQuery(bridgeReq, 'cid');
      try {
        if (typeof res.setHeader === 'function') {
          res.setHeader('Cache-Control', 'no-store');
        }
      } catch {
        // 测试桩可能没有可用 setHeader，忽略。
      }
      sendJson(res, 200, coordinator!.getDebugTelemetrySnapshot(conversationId));
    }),
  );

  // Step 15：回环鉴权清空调试遥测（默认只清 turns / events，绑定与状态保持不变）。
  router.post(
    '/debug/clear',
    guardRoute(async (req, res) => {
      const bridgeReq = req as BridgeRequestLike;
      if (!verifyTelemetryAuth(bridgeReq)) {
        sendJson(res, 401, {
          error: { message: 'Invalid Bridge API key', type: 'bridge_unauthorized' },
        });
        return;
      }
      // P1-2：`conversationTokens` 有硬上限，但仍需可清理能力；缺省保持旧契约。
      const body = bodyOf(req);
      coordinator!.clearDebugTelemetry({
        includeConversationTokens: body.includeConversationTokens === true,
      });
      sendJson(res, 200, { ok: true });
    }),
  );

  /* ------------------------------------------------------------------ *
   * /v1/*：Express 路由与「仅回环监听器」共用的同一份处理器（#10）
   * ------------------------------------------------------------------ */

  /**
   * `GET /v1/models` 的真实实现（Express 与环回监听器**共用**）。
   *
   * P0-2：`/v1/*` 强制严格回环——非本机来源即便持有正确 Bearer 也必须立刻以
   * 403 拒绝，且与「门禁未开」的语义严格区分（不返回 GATE_CLOSED）。
   */
  const handleV1Models = (req: any, res: any): void => {
    const bridgeRes = res as BridgeResponseLike;
    if (!isStrictLoopbackRemoteAddress(req)) {
      sendJson(bridgeRes, 403, {
        error: { message: 'Loopback access only', type: 'access_denied' },
      });
      return;
    }
    const token = getBearerToken(req as BridgeRequestLike);
    // 与 /v1/chat/completions 一致：严格 Bearer + 常量时间比对 + fail-closed；
    // 绝不泄露密钥，也绝不在密钥为空时放行。
    if (!bridgeSecret || !safeEqual(token, bridgeSecret)) {
      sendJson(bridgeRes, 401, {
        error: {
          message: 'Invalid Bridge API key',
          type: 'authentication_error',
        },
      });
      return;
    }
    sendJson(bridgeRes, 200, {
      object: 'list',
      data: [
        {
          id: BRIDGE_MODEL,
          object: 'model',
          created: 1735689600,
          owned_by: 'antigravity-tavern-bridge',
        },
      ],
    });
  };

  /**
   * `POST /v1/chat/completions` 的真实实现（Express 与环回监听器**共用**）。
   *
   * 门禁三要素：严格回环 + Bearer（fail-closed）+ 活跃 awaiting_prompt 槽位。
   */
  const handleV1ChatCompletions = async (req: any, res: any): Promise<void> => {
    const bridgeReq = req as BridgeRequestLike;
    const bridgeRes = res as BridgeResponseLike;

    // 1) 非回环来源（严格 Fail-Closed）：无条件 403 `access_denied`（与门禁未开的 GATE_CLOSED 区分）。
    if (!isStrictLoopbackRemoteAddress(bridgeReq)) {
      sendJson(bridgeRes, 403, {
        error: { message: 'Loopback access only', type: 'access_denied' },
      });
      return;
    }
    // 2) Bearer 严格 fail-closed：`bridgeSecret` 为空时同样一律拒绝，
    //    绝不存在「没配密钥就放行」的旁路。
    const token = getBearerToken(bridgeReq);
    if (!bridgeSecret || !safeEqual(token, bridgeSecret)) {
      sendGateClosed(bridgeRes);
      return;
    }

    // 3) 人类显式暂停：直接 503 `bridge_paused`，**绝不**重新拉起 `agy` 子进程，
    //    也绝不触碰任何登录态 / 用量账本 / 会话文件（恢复后原样继续可用）。
    if (bridgePaused === true) {
      sendBridgePaused(bridgeRes);
      return;
    }

    // ACP 模式：完全绕过安全模式的「活跃回合槽位」门禁，改由独立控制器执行
    // 「人类意图票据校验 → Diff 装配 → ACP 正向真流式」。引擎内部已写好
    // HTTP 403 / SSE / JSON 响应，这里绝不再补发任何门禁错误。
    if (isAcpBranchActive()) {
      if (localAuthMutating && !getActiveRemoteNodeInfo()) {
        sendJson(bridgeRes, 409, {
          error: { message: ACP_AUTH_MESSAGES.authBusy, type: 'auth_busy' },
        });
        return;
      }
      await acpController!.handleChatCompletions(bridgeReq, bridgeRes);
      return;
    }

    const accepted = await coordinator!.handleChatCompletions(
      bodyOf(bridgeReq),
      bridgeRes,
      bridgeReq,
    );
    if (!accepted) {
      sendGateClosed(bridgeRes);
    }
  };

  /**
   * OpenAI 兼容的模型发现端点（仅用于 ST 的连接状态探测，非门禁端点）。
   *
   * 处理器抽成纯函数 {@link handleV1Models}：Express 路由与**仅回环的
   * `/v1` 监听器**复用同一份鉴权 / 业务逻辑（#10：酒馆后端自调 `/v1` 会被
   * 自己的 CSRF 中间件拦截，因此另一台回环 `http.Server` 需要完全相同的口径）。
   */
  router.get('/v1/models', guardRoute(handleV1Models));

  router.post('/v1/chat/completions', guardRoute(handleV1ChatCompletions));

  /* ------------------------------------------------------------------ *
   * #10：仅回环的 /v1 监听器（规避酒馆自身 Express CSRF 中间件）
   * ------------------------------------------------------------------ */

  await startV1LoopbackIfNeeded(handleV1Models, handleV1ChatCompletions);
}

/**
 * 启动仅回环的 `/v1` 监听器（幂等；失败一律静默降级回 Express 路由）。
 *
 * 单测环境（`underUnitTest`）默认**不启动**：既有数十条断言 `bridgeV1Url`
 * 使用 `req.socket.localPort` 的旧单测因此零回归；需要验证本模块的用例通过
 * `AGY_TAVERN_V1_LOOPBACK=1` 显式开启。生产环境默认启动。
 */
async function startV1LoopbackIfNeeded(
  handleModels: (req: any, res: any) => void,
  handleChatCompletions: (req: any, res: any) => Promise<void>,
): Promise<void> {
  await stopV1Loopback();
  if (isV1LoopbackExplicitlyDisabled()) {
    bridgeLog('v1 loopback skipped reason=disabled_by_env');
    return;
  }
  if (underUnitTest && !isV1LoopbackExplicitlyEnabled()) {
    bridgeLog('v1 loopback skipped reason=unit_test');
    return;
  }
  const handle = await startV1LoopbackServer(
    {
      handleModels: (req, res) => handleModels(req, res),
      handleChatCompletions: (req, res) => handleChatCompletions(req, res),
      logger: (message) => bridgeLog(message),
    },
    { port: resolveV1LoopbackPortFromEnv() },
  );
  v1LoopbackRef = handle;
  if (!handle) {
    bridgeLog('v1 loopback unavailable; falling back to ST express route');
  }
}

/** 关闭仅回环的 `/v1` 监听器（幂等，绝不抛错）。 */
async function stopV1Loopback(): Promise<void> {
  const handle = v1LoopbackRef;
  v1LoopbackRef = null;
  if (!handle) return;
  try {
    await handle.close();
  } catch {
    // 关闭失败绝不影响退出路径。
  }
}

/**
 * 解析对外暴露的 `/v1` 端口（**唯一真相源**）。
 *
 * - 环回监听器处于 listening 状态 → 返回它实际监听的端口；
 * - 单测注入 `v1PortOverride` → 返回注入值；
 * - 否则回落到调用方给的兜底端口（ST 自身端口 / 0）。
 */
export function resolveEffectiveV1Port(fallbackPort?: number): number {
  if (v1PortOverride !== null && v1PortOverride > 0) return v1PortOverride;
  if (v1LoopbackRef) return v1LoopbackRef.port;
  const port = Number(fallbackPort);
  return Number.isInteger(port) && port > 0 ? port : 0;
}

/** 只读诊断：当前环回 `/v1` 监听器的实际端口（`0` = 未启动）。 */
export function getV1LoopbackPort(): number {
  return v1LoopbackRef ? v1LoopbackRef.port : 0;
}

export async function exit(): Promise<void> {
  // 仅回环的 /v1 监听器先关：绝不在关闭流程里再对外提供任何路由。
  await stopV1Loopback();
  // ACP 分支先行销毁：关闭 agy acp 子进程与 ACP SSE 连接（幂等）。
  await disposeAcpController();
  try {
    coordinator?.shutdown();
  } catch {
    // 退出路径绝不抛错。
  }
  coordinator = null;
  bridgeSecretId = '';
  pluginDataDirRef = '';
  // 三层提示词编排存储复位：下一轮 init() 重新从磁盘加载（绝不继承旧缓存）。
  promptLayersStoreRef = null;
  activeMode = 'safe';
  // 暂停态复位：同一进程内重跑 init() 的下一轮绝不继承上一轮的暂停状态。
  bridgePaused = false;
  // 账本与 Launcher 测试挂钩一并复位：重跑 init() 的进程绝不携带上一轮状态。
  usageLedgerRef = null;
  // 登录控制器：先释放（清理任何挂起的登录子进程），再复位单例。
  try {
    authManagerRef?.dispose();
  } catch {
    // 释放失败绝不阻断退出。
  }
  authManagerRef = null;
  // 运行节点路由器与注册表复位（清理远端客户端缓存，绝不污染下一次 init()）。
  try {
    await nodeRouterRef?.dispose();
  } catch {
    // 释放失败绝不阻断退出。
  }
  nodeRouterRef = null;
  nodeRegistryRef = null;
  localAgyProbeOverride = null;
  launcherPortOverride = null;
  launcherReloadOverride = null;
  accountProbeOverride = null;
  modelsFetchOverride = null;
  localModelsSwrRef?.dispose();
  localModelsSwrRef = null;
  cachedModelsSnapshot = null;
  localModelCacheGeneration += 1;
  localAuthMutating = false;
  v1PortOverride = null;
  authenticatedOverride = null;
  lastRestartTriggeredAt = 0;
}

/** 只读诊断：当前引擎模式（供外部工具 / 单测断言，绝不改状态）。 */
export function getActiveEngineMode(): BridgeEngineMode {
  return activeMode;
}

/** 只读诊断：当前 ACP 控制器实例（安全模式下恒为 `null`）。 */
export function getAcpModeController(): AcpModeController | null {
  return acpController;
}

/** 只读诊断：跨模式共享的本地用量账本（未初始化时为 `null`）。 */
export function getUsageLedger(): AcpUsageLedger | null {
  return usageLedgerRef;
}

/** 只读诊断：官方网页登录控制器（未初始化时为 `null`）。 */
export function getAcpAuthManager(): AcpAuthManager | null {
  return authManagerRef;
}

/**
 * 测试挂钩：覆写 Launcher 端口判定与重启触发器。
 *
 * 生产默认恒为真实实现；传入 `null` 即恢复默认行为。绝不暴露给任何 HTTP 路由，
 * 只在单测进程内直接调用。
 */
export function setRestartServiceHooks(hooks: {
  launcherPort?: number | null;
  triggerLauncherReload?: (
    port: number,
    extra: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Promise<void>;
}): void {
  if ('launcherPort' in hooks) {
    const value = Number(hooks.launcherPort);
    launcherPortOverride =
      hooks.launcherPort === null || !Number.isFinite(value) || value < 0
        ? hooks.launcherPort === null
          ? null
          : 0
        : Math.trunc(value);
  }
  if ('triggerLauncherReload' in hooks) {
    const fn = hooks.triggerLauncherReload;
    launcherReloadOverride =
      typeof fn === 'function'
        ? async (port, extra) => {
            const result = await fn(port, extra);
            return result && typeof result === 'object'
              ? (result as Record<string, unknown>)
              : { ok: true, status: 200 };
          }
        : null;
  }
}

/**
 * 测试挂钩：覆写账号邮箱探测器与模型列表代理（仅单测使用）。
 *
 * 生产默认恒为真实实现；`null` 即恢复默认。两者都**不会**被任何 HTTP 路由读写，
 * 只在单测进程内直接调用，用于在不拉起任何真实子进程的前提下验证：
 * 1. `GET /ui/acp/usage` 绝不阻塞等待慢速（如 2000ms）账号探测；
 * 2. `GET /ui/models` 失败时错误字段被归一化为脱敏可读中文。
 */
export function setAcpReadOnlyTestHooks(hooks: {
  probeAccountEmail?: (() => Promise<string>) | null;
  fetchModels?:
    | ((options: { refresh?: boolean }) => Promise<AgyModelsResponse | null>)
    | null;
  /** #8：直接覆写「当前是否已登录」（`null` = 恢复真实判定）。 */
  authenticated?: boolean | null;
}): void {
  if ('probeAccountEmail' in hooks) {
    const fn = hooks.probeAccountEmail;
    accountProbeOverride = typeof fn === 'function' ? fn : null;
    // 挂钩变更后必须重建控制器，否则旧实例继续握着上一轮的注入探针。
    try {
      authManagerRef?.dispose();
    } catch {
      // 释放失败绝不影响钩子切换。
    }
    authManagerRef = null;
  }
  if ('fetchModels' in hooks) {
    const fn = hooks.fetchModels;
    modelsFetchOverride = typeof fn === 'function' ? fn : null;
  }
  if ('authenticated' in hooks) {
    const value = hooks.authenticated;
    authenticatedOverride = typeof value === 'boolean' ? value : null;
  }
}

/** 测试挂钩：重置重启节流窗口（仅单测使用）。 */
export function resetRestartServiceThrottle(): void {
  lastRestartTriggeredAt = 0;
}
