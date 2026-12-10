/**
 * Sidecar 透明代理启动器。
 *
 * 职责：
 * 1. 先于 SillyTavern 启动，立即监听宿主分配的 127.0.0.1 端口（sidecarPort）；
 * 2. 安装/校验官方原版 SillyTavern，写外部 config.yaml，生成 runtime.json；
 * 3. 用**系统 node** 拉起 SillyTavern（严禁 process.execPath）；
 * 4. 另起第二个回环端口（stProxyPort）做净化反向代理，供 `plugin://` 壳页的
 *    全屏 iframe 挂载；`plugin://` 自身永远只服务轻量壳页与 `/_launcher/*`。
 *
 * 合规：纯 node:http，不依赖也绝不 import `sidecar_sdk`；仅监听回环。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LOOPBACK_HOST,
  MAX_ST_PORT,
  MIN_ST_PORT,
  PLUGIN_ID,
  PREFERRED_ST_PORT,
  getLauncherLogPath,
  getRuntimeJsonPath,
  getStConfigYamlPath,
  getStDir,
  getStServerEntry,
  getTavernDataDir,
  resolvePluginDataDir,
} from '../shared/constants.js';
import type { RuntimeInfo } from '../shared/protocol.js';
import { syncBridgeAssets, type BridgeAssetsSyncResult } from './bridge-assets.js';
import {
  DEBUG_UI_MODULE_SOURCE,
  DEBUG_UI_SCRIPT_SOURCE,
  isSafeConversationId,
  readLogTail,
  readTranscriptTokenSummary,
  type ConversationTokenSummary,
  type LogTailResult,
} from './debug-ui.js';
import {
  applyLanAccessToStConfig,
  patchStConfig,
  readLanAccessStatusFromStConfig,
  type LanAccessAuthMode,
} from './config-patcher.js';
import { writeJsonAtomicSync } from '../shared/atomic-fs.js';
import {
  fetchConversationRunStatus,
  fetchConversationTitleInfo,
  listConversations,
  updateConversationTitle,
} from '../shared/agy-conversation-api.js';
import {
  fetchAvailableAgyModels,
  normalizeAgyModelId,
  type FetchAvailableAgyModelsResult,
} from '../shared/agy-models.js';
import { resolveSystemToolchain } from './node-resolver.js';
import { abortInstallation, ensureSillyTavernInstalled } from './st-installer.js';
// Aux Pane 第 2 轮起：Launcher 直连本机 ST Bridge 完成提示词装配。
// `hooks/common.js` 与 `hooks/transcript.js` 只依赖 `node:*`，导入的函数全部零副作用
//（绝不读写 stdin / stdout），可直接在 Launcher 进程内复用，从而保证 `/prepare` 请求体
// 字段、分片落盘格式与 `hook-sessions.json` 口径同 `pre-invocation.ts` 逐字一致。
import {
  isDirectBypassInput,
  readHookConfig,
  resolveOverflowCacheDir,
  upsertHookSession,
} from '../hooks/common.js';
import { readCompactionSignal } from '../hooks/transcript.js';
import { AGY_PLUGIN_VERSION } from '../shared/version.js';

/** 与根目录 package.json 保持一致的版本号（构建期单点注入）。 */
const PLUGIN_VERSION = AGY_PLUGIN_VERSION;

/* ------------------------------------------------------------------ *
 * 启动模式常量（模块级，供纯函数与入口共同消费）
 * ------------------------------------------------------------------ */

/** 桥接引擎模式：`acp` 走官方 `agy acp --stdio`，`safe` 走现行 Hooks 全量链路。 */
export type LauncherEngineMode = 'acp' | 'safe';

/**
 * 缺省引擎模式。
 *
 * 与 2026-12-01 起的产品决策对齐：**装好即默认 ACP 模式**——官方未修改的
 * `agy acp --stdio` harness 经标准 ACP 通道被第三方 UI（酒馆）包装，与 Google
 * Antigravity Additional Terms of Service（2026-12-01 更新，第 6 条）明文允许的
 * 「unmodified Antigravity harness + standard ACP third-party UI」形态直接对齐。
 *
 * 该常量只是**第 4 级兜底**：环境变量 / `bridge-config.json` 任一显式配置
 * （含显式 `safe`）都必须 100% 原样尊重，见 {@link resolveEngineMode}。
 * 桌面端安全模式（Hooks 全量链路）随时可在酒馆状态栏一键热切回去。
 */
export const DEFAULT_ENGINE_MODE: LauncherEngineMode = 'acp';

/** 显式指定引擎模式的唯一环境变量键名。 */
export const ENGINE_MODE_ENV_KEY = 'AGY_TAVERN_ENGINE_MODE';

/** 无头独立启动的环境变量开关键名。 */
export const HEADLESS_ACP_ENV_KEY = 'AGY_TAVERN_HEADLESS_ACP';

/** 无头独立启动的 CLI 参数。 */
export const HEADLESS_ACP_FLAG = '--headless-acp';

/** 隔离单测专用：`process.argv[1]` 命中测试产物时绝不自动执行 `main()`。 */
export const NO_AUTO_MAIN_ENV_KEY = 'AGY_TAVERN_NO_AUTO_MAIN';

/** SillyTavern 缺省监听地址（严格回环）。 */
export const DEFAULT_ST_LISTEN_HOST = '127.0.0.1';

/** SillyTavern 监听地址的环境变量键名。 */
export const ST_HOST_ENV_KEY = 'AGY_TAVERN_ST_HOST';

/** Launcher 状态机。 */
type LauncherState =
  | 'starting'
  | 'installing'
  | 'starting-st'
  | 'ready'
  | 'restarting'
  | 'error'
  | 'stopped';

interface LauncherStatus {
  state: LauncherState;
  message: string;
  stPort: number;
  stProxyPort: number;
  stReady: boolean;
}

const pluginDataDir = resolvePluginDataDir();
const runtimeJsonPath = getRuntimeJsonPath(pluginDataDir);
const configPath = getStConfigYamlPath(pluginDataDir);
const logPath = getLauncherLogPath(pluginDataDir);

const status: LauncherStatus = {
  state: 'starting',
  message: '正在初始化…',
  stPort: 0,
  stProxyPort: 0,
  stReady: false,
};

let sidecarPort = 0;
let launcherServer: http.Server | null = null;
let stProxyServer: http.Server | null = null;
let stProxyPort = 0;
let stChild: ReturnType<typeof spawn> | null = null;
let stPort = 0;
let bridgeSecret = '';
/** Step 4：可选远程酒馆上游地址（`remoteStUrl` 纯代理模式；非空时跳过本地拉起 ST）。 */
let remoteStTarget: URL | null = null;
let shuttingDown = false;
let stRestartAttempts = 0;
let externalUrlOpener: (url: string) => boolean = openUrlInSystemBrowser;

/** SillyTavern 启动参数（热重启复用同一组端口与密钥，绝不变更）。 */
interface StRuntimeConfig {
  stDir: string;
  tavernDataDir: string;
  nodePath: string;
}

let stRuntime: StRuntimeConfig | null = null;

/** 最近一次观察到的 Antigravity 左侧活跃会话（宿主每次切换都会请求 `GET /?conversationId=`）。 */
let lastObservedConversationId = '';
let hasObservedConversation = false;

/* ---------------- 启动模式（桌面端 Aux Pane / 无头独立启动） ---------------- */

/** 是否处于 `--headless-acp` 无头独立启动模式（缺省 false，桌面端行为 100% 不变）。 */
let headlessAcp = false;
/** 无头模式显式指定的本机壳页端口（0 表示交由系统分配）。 */
let headlessLauncherPort = 0;
/** SillyTavern 监听地址（缺省严格回环；无头 NAS 或桌面端显式配置可放开 `0.0.0.0`）。 */
let stListenHost = DEFAULT_ST_LISTEN_HOST;
/** 是否已显式放开局域网监听（仅用于打印安全提醒，绝不隐式生效）。 */
let stListenLanExposed = false;
/** 是否由 CLI `--host` / `AGY_TAVERN_ST_HOST` / `bridge-config.json.stHost` 显式指定监听地址。 */
let stListenHostExplicit = false;
/**
 * 首选 SillyTavern 起始端口（`main()` 解析后写入；0 表示尚未解析，按缺省 18765）。
 *
 * 优先级见 {@link resolvePreferredStPort}：命令行 `--port` > `bridge-config.json`
 * 的 `stPort` > {@link PREFERRED_ST_PORT}。`bootstrap()` 必须以此值为起点做
 * 「空闲则精准使用、被占用才顺延」，绝不允许再次回落到硬编码 18765。
 */
let preferredStPort = 0;
/** 引擎模式解析缓存（只读 `bridge-config.json` 一次，绝不随状态轮询反复读盘）。 */
let cachedEngineMode: LauncherEngineMode | '' = '';

/**
 * 当前生效的引擎模式（唯一口径）。
 *
 * 优先级与 {@link resolveEngineMode} 完全一致：
 * 环境变量 → `bridge-config.json` → `--headless-acp` 时的 `acp` → 缺省
 * {@link DEFAULT_ENGINE_MODE}（现为 `acp`）。
 * 解析结果进程内缓存：启动后不再随状态轮询反复读盘。
 */
function currentEngineMode(): LauncherEngineMode {
  if (!cachedEngineMode) {
    cachedEngineMode = resolveEngineMode({
      env: process.env,
      config: readBridgeConfigFile(pluginDataDir),
      headlessAcp,
    });
  }
  return cachedEngineMode;
}

/** 已成功上报 / 正在上报的会话，用于抑制相同会话的重复静态请求。 */
let lastReportedConversationId: string | null = null;
let pendingConversationId: string | null = null;
/**
 * 最近一次发起的上报目标（含尚未完成的请求）。
 *
 * 离开信号与快速切回可能并发：旧会话的迟到 HTTP 200 绝不能把
 * `lastReportedConversationId` 覆盖回去，否则切回原会话会被去重吞掉。
 */
let latestNotifyConversationId: string | null = null;

/**
 * 主动热重启标志。
 *
 * 置位期间 `stChild` 的 `exit` 事件必须直接返回，否则崩溃看门狗会误判为异常退出并
 * 在热重启流程之外重复拉起 SillyTavern。
 */
let reloadingSt = false;
let reloadInFlight: Promise<ReloadStResult> | null = null;

/**
 * 入口门控：默认锁定。
 *
 * Antigravity 启动时会用隐藏的 0x0 iframe 预加载 Sidecar 根路径；锁定态下 `GET /`
 * 永远只返回轻量状态页，只有人类显式点击「进入 SillyTavern」后才会放开透明代理。
 */
let tavernUnlocked = false;

/**
 * 全局暂停位（`POST /_launcher/panel-state`）。
 *
 * 为 true 时**所有**壳页（含被 Electron 冻结的后台隐藏页）都必须卸载
 * `#tavern-frame` 并进入轻量占位态，本机反代端口上所有活跃 SSE 代理流也会被
 * 立即 destroy：即使后台页签收不到广播，也绝不可能继续保活 ST Server Plugin。
 */
let panelGloballyPaused = false;

/** 活跃 SSE 代理流（供全局暂停一键 destroy，绝无任何凭据字段）。 */
interface ActiveSseStream {
  res: http.ServerResponse;
  proxyReq: http.ClientRequest | null;
}

const activeSseStreams = new Set<ActiveSseStream>();

/** 首屏代理诊断日志计数器（只记录前 120 条，覆盖完整首次加载）。 */
let proxyLogCount = 0;

/** 关键桥接/生成路径的独立日志计数器（上限 500 条）。 */
let criticalProxyLogCount = 0;

/* ------------------------------------------------------------------ *
 * 日志
 * ------------------------------------------------------------------ */

let logStream: fs.WriteStream | null = null;

function initLog(): void {
  try {
    fs.mkdirSync(pluginDataDir, { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: 'a' });
  } catch {
    logStream = null;
  }
}

function log(message: string): void {
  const line = `[${new Date().toISOString()}] [launcher] ${message}`;
  try {
    console.log(line);
    logStream?.write(`${line}\n`);
  } catch {
    // 日志失败绝不影响主流程。
  }
}

/* ------------------------------------------------------------------ *
 * 活跃会话观察与回环鉴权纯函数（只读、脱敏、零副作用）
 * ------------------------------------------------------------------ */

const CID_PREFIX_LIMIT = 8;

/** 只保留 cid 前 8 位；空值固定输出 `(none)`，绝不输出完整会话 ID。 */
export function redactConversationId(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  return raw ? raw.slice(0, CID_PREFIX_LIMIT) : '(none)';
}

/** `GET /` 的简洁脱敏日志行（绝不包含 token / 完整 query）。 */
export function formatActiveConversationLog(input: {
  conversationId?: unknown;
  stReady?: boolean;
}): string {
  return [
    'active-conversation',
    `cid=${redactConversationId(input.conversationId)}`,
    `stReady=${input.stReady === true}`,
  ].join(' ');
}

/* ------------------------------------------------------------------ *
 * 回环鉴权纯函数
 * ------------------------------------------------------------------ */

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** 严格回环地址判定（`remoteAddress` 可能带 IPv4-mapped 前缀）。 */
export function isLoopbackAddress(value: unknown): boolean {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return LOOPBACK_ADDRESSES.has(raw);
}

/**
 * 是否接受壳页发出的「离开当前对话」信号（Step 13B-InstantSwitch）。
 *
 * 严格相等 + 非空双重保护：宿主渲染长历史对话时，新会话的
 * `GET /?conversationId=<newCid>` 可能先于旧壳页的 `pagehide(oldCid)` 到达；
 * 此时必须拒绝迟到的离开信号，绝不让旧 cid 熄灭新会话。
 */
export function shouldAcceptLeavingConversation(
  leavingCid: string,
  currentCid: string,
): boolean {
  const leaving = String(leavingCid ?? '').trim();
  const current = String(currentCid ?? '').trim();
  return leaving.length > 0 && leaving === current;
}

/** 从 `Authorization: Bearer <token>` 提取 token；格式不符一律返回空串。 */
export function extractBearerToken(value: unknown): string {
  const raw = Array.isArray(value) ? String(value[0] ?? '') : value;
  if (typeof raw !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() ?? '';
}

/** 常量时间比较；空值或长度不一致直接拒绝。 */
export function verifyBridgeSecretToken(provided: unknown, expected: unknown): boolean {
  const left = typeof provided === 'string' ? provided : '';
  const right = typeof expected === 'string' ? expected : '';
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

/** 构造仅限本机回环的酒馆外部访问地址；端口非法时返回空串。 */
export function buildExternalTavernUrl(port: unknown): string {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) return '';
  return `http://${LOOPBACK_HOST}:${num}/`;
}

const LOOPBACK_TAVERN_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d{1,5}\/(?:\?agy_takeover=1)?$/;

/**
 * 「浏览器打开」最高优先级直取主控标记。
 *
 * 由 Launcher 单方面拼接（绝不读取任何客户端输入），ST 侧桥接脚本据此立刻抢占主控，
 * 无需等待人类再次点击面板。
 */
export const AGY_TAKEOVER_QUERY = 'agy_takeover=1';

/** 在仅限回环的合法酒馆地址上附加 `?agy_takeover=1`；非法地址返回空串。 */
export function buildExternalTakeoverUrl(port: unknown): string {
  const base = buildExternalTavernUrl(port);
  if (!base || !isValidExternalTavernUrl(base)) return '';
  return `${base}?${AGY_TAKEOVER_QUERY}`;
}

/**
 * Step 4：解析可选远程酒馆地址（`remoteStUrl` 纯代理开关）。
 *
 * 优先级：环境变量 `AGY_TAVERN_REMOTE_ST_URL` → `<PLUGIN_DATA>/bridge-config.json` 中的 `remoteStUrl`。
 * 仅接受 `http://` 或 `https://` 合法 URL，其余一律返回 `null`（走本地托管 ST）。
 */
export function resolveRemoteStTarget(
  dataDir: string = pluginDataDir,
  env: NodeJS.ProcessEnv = process.env,
): URL | null {
  const fromEnv = String(env?.AGY_TAVERN_REMOTE_ST_URL ?? '').trim();
  let candidate = fromEnv;
  if (!candidate && dataDir) {
    try {
      const cfgPath = path.join(dataDir, 'bridge-config.json');
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed.remoteStUrl === 'string') {
        candidate = parsed.remoteStUrl.trim();
      }
    } catch {
      // 无 bridge-config.json 或 JSON 损坏时忽略。
    }
  }
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 远端上游端口（`remoteStUrl` 未显式带端口时按协议补默认端口）。
 *
 * 绝不臆造其它端口：`https` 缺省 443，其余（已校验为 `http:`）缺省 80。
 */
function resolveRemoteStPort(target: URL): number {
  const explicit = Number(target.port);
  if (Number.isInteger(explicit) && explicit > 0 && explicit <= 65535) return explicit;
  return target.protocol === 'https:' ? 443 : 80;
}

/**
 * Step 4.5：解析跨机共享的 `bridgeSecret`（远端酒馆与本机必须逐字一致）。
 *
 * 优先级（与 {@link resolveRemoteStTarget} 风格保持一致）：
 * 1. 环境变量 `AGY_TAVERN_BRIDGE_SECRET`（`trim()` 后非空即命中）；
 * 2. `<dataDir>/bridge-config.json` 中的 `bridgeSecret`（字符串且 `trim()` 后非空）；
 * 3. 均缺失或配置损坏时，兜底生成 32 字节随机 hex（64 字符），
 *    交由远端酒馆侧写入同名密钥即可闭环。
 *
 * 安全边界：本函数只做解析，绝不写盘、绝不打印密钥。
 */
export function resolveRemoteBridgeSecret(
  dataDir: string = pluginDataDir,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = String(env?.AGY_TAVERN_BRIDGE_SECRET ?? '').trim();
  if (fromEnv) return fromEnv;
  if (dataDir) {
    try {
      const cfgPath = path.join(dataDir, 'bridge-config.json');
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const candidate = parsed?.bridgeSecret;
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    } catch {
      // 无 bridge-config.json 或 JSON 损坏时忽略，走随机兜底。
    }
  }
  return crypto.randomBytes(32).toString('hex');
}

/** 上游酒馆请求目标（本地托管回环，或 `remoteStUrl` 纯代理上游）。 */
export interface BridgeUpstreamTarget {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: number;
}

/**
 * 解析所有「Launcher → 上游 ST Bridge API」内部请求的唯一目标。
 *
 * - 本地托管：严格回环 `127.0.0.1:<stPort>`；
 * - `remoteStUrl` 纯代理：协议 / 主机 / 端口全部取自远端 URL，绝不误打本机回环。
 *
 * 本机监听端口（`sidecarPort` / `stProxyPort`）与本地健康检查绝不走这里。
 * 桥接未就绪（`stReady` 为假 / 端口非法 / 无密钥）时返回 `null`。
 */
export function resolveBridgeUpstreamTargetFor(input: {
  /** `remoteStUrl` 解析结果；`null` 表示本地托管。 */
  remoteTarget: URL | null;
  /** 本地托管的回环端口（纯代理模式下不使用）。 */
  localStPort: number;
  /** 当前 `bridgeSecret`；为空视为桥接未就绪。 */
  bridgeSecret: string;
  /** 桥接就绪标志。 */
  stReady: boolean;
}): BridgeUpstreamTarget | null {
  if (input.stReady !== true) return null;
  if (!String(input.bridgeSecret ?? '')) return null;
  const remote = input.remoteTarget;
  if (remote) {
    const protocol: 'http:' | 'https:' =
      remote.protocol === 'https:' ? 'https:' : 'http:';
    const port = resolveRemoteStPort(remote);
    if (!(port > 0) || !remote.hostname) return null;
    return { protocol, hostname: remote.hostname, port };
  }
  const localPort = Number(input.localStPort);
  if (!(localPort > 0)) return null;
  // 无头 NAS 场景可能显式监听 `0.0.0.0`：回环地址依然可用，绝不改成 `0.0.0.0` 去连接。
  return { protocol: 'http:', hostname: LOOPBACK_HOST, port: localPort };
}

export function resolveBridgeUpstreamTarget(): BridgeUpstreamTarget | null {
  return resolveBridgeUpstreamTargetFor({
    remoteTarget: remoteStTarget,
    localStPort: stPort,
    bridgeSecret,
    stReady: status.stReady === true,
  });
}

/** 根据上游目标拼源地址（仅供日志 / 诊断，绝不参与请求寻址）。 */
export function buildUpstreamOrigin(
  protocol: 'http:' | 'https:',
  hostname: string,
  port: number,
): string {
  return `${protocol === 'https:' ? 'https:' : 'http:'}//${hostname}:${Number(port)}`;
}

/** 当前上游酒馆源地址（本地回环或 `remoteStUrl` 纯代理上游）。 */
function currentUpstreamOrigin(): string {
  if (remoteStTarget) return remoteStTarget.origin;
  return `http://${LOOPBACK_HOST}:${stPort}`;
}

/**
 * Step 4：生成官方兼容的 `/preload.js`（暴露 `window.sidecar`）。
 *
 * 严格遵循探针 A 结论：
 * - `window.sidecar.agent.sendMessage(message, convId)` → POST `/_sidecar/send-message`；
 * - `window.sidecar.agent.startConversation(message, title)` → POST `/_sidecar/new-conversation`；
 * - `window.sidecar.ui.toggleConversation(conversationId, options)` → 向父窗口发 `toggle-conversation`；
 * - `window.sidecar.fetch(url, init)` → 自动附加 `x-sidecar-token`，绝不在 DOM 暴露 `bridgeSecret`。
 */
export function buildPreloadScript(sidecarUiToken: string, hasAgentApi: boolean): string {
  const tokenJson = JSON.stringify(String(sidecarUiToken ?? ''));
  const agentFlag = hasAgentApi ? 'true' : 'false';
  return `(function(){
var T=${tokenJson};
var CID='';
try{CID=String(new URLSearchParams(window.location.search).get('conversationId')||'').trim();}catch(e){CID='';}
// 宿主通过 workspace-change 消息推送当前工作区（onload 与切换时各推一次），
// 因此工作区列表必须在运行时监听，绝不写入 URL、绝不猜测。
var WS=[],HAS_WS=false,WS_LS=[],RESOLVE_WS=null;
var WS_INIT=new Promise(function(resolve){RESOLVE_WS=resolve;});
function wsEq(a,b){if(!a||!b||a.length!==b.length)return false;for(var i=0;i<a.length;i++){if(a[i]!==b[i])return false;}return true;}
function wsNotify(l){try{l(WS.slice());}catch(e){}}
window.addEventListener('message',function(ev){
  var d=ev.data;
  if(!d||typeof d!=='object'||d.type!=='workspace-change')return;
  // 官方协议：工作区由父窗口推送给 iframe，只接受来自 window.parent 的推送。
  if(ev.source!==window.parent)return;
  var p=d.payload||{};
  var next=Array.isArray(p.workspaceUris)?p.workspaceUris.slice():[];
  var firstPush=!HAS_WS;
  var changed=firstPush||!wsEq(WS,next);
  WS=next;HAS_WS=true;
  if(typeof RESOLVE_WS==='function'){var doneResolve=RESOLVE_WS;RESOLVE_WS=null;try{doneResolve();}catch(e){}}
  if(changed){for(var wi=0;wi<WS_LS.length;wi++){wsNotify(WS_LS[wi]);}}
});
// 首次推送未到达时最多等待 ms 毫秒，绝不因宿主静默而永久挂起。
function waitWs(ms){
  if(HAS_WS)return Promise.resolve(WS.slice());
  // 非 iframe（直接在浏览器打开）没有宿主推送，立即返回空集合。
  if(window.parent===window)return Promise.resolve([]);
  return new Promise(function(resolve){
    var settled=false;
    var finish=function(){if(settled)return;settled=true;resolve(WS.slice());};
    var timer=null;
    try{timer=setTimeout(finish,Math.max(0,Number(ms)||0));}catch(e){timer=null;}
    var stopTimer=function(){if(timer){try{clearTimeout(timer);}catch(e){}timer=null;}};
    WS_INIT.then(function(){stopTimer();finish();},function(){stopTimer();finish();});
  });
}
function getWorkspaceUris(){return waitWs(300);}
function onWorkspaceChange(listener){
  if(typeof listener!=='function')return function(){};
  WS_LS.push(listener);
  if(HAS_WS){Promise.resolve().then(function(){wsNotify(listener);});}
  return function(){var i=WS_LS.indexOf(listener);if(i>=0)WS_LS.splice(i,1);};
}
function sf(u,o){o=o||{};var h=Object.assign({},o.headers||{});if(T)h['x-sidecar-token']=T;return fetch(u,Object.assign({},o,{headers:h}));}
/* 正在进行的 /_sidecar/send-message 计数：让位卸载绝不能掐断进行中的那一轮召回。 */
var SENDS=0,DEFERS=[];
function sendDone(){
  SENDS=Math.max(0,SENDS-1);
  if(!SENDS){var d=DEFERS.slice();for(var i=0;i<d.length;i++)d[i].run();}
}
/* 新建会话请求体：显式列出全部字段（不含 undefined），model 仅非空时追加。 */
function newConvBody(message,title,model,uris){
  var b={message:String(message||''),title:String(title||''),conversationId:CID,workspaceUris:uris};
  if(typeof model==='string'&&model.trim())b.model=model.trim();
  return b;
}
window.sidecar={
  conversationId:CID,
  fetch:sf,
  getWorkspaceUris:getWorkspaceUris,
  onWorkspaceChange:onWorkspaceChange,
  agent:${agentFlag}?{
    sendMessage:function(message,conversationId,options){
      // 第 3 参数可选（并行 Swipe / 重抽 / 续聊）：旧的两参数调用 100% 兼容。
      var payload={message:String(message||''),conversationId:String(conversationId||'')};
      if(options&&typeof options==='object'){
        var action=String(options.action||'').trim();
        if(action){payload.action=action;}
        var cnt=options.tailSwipeCount,idx=options.tailSwipeIndex;
        if(typeof cnt==='number'&&isFinite(cnt)&&cnt>=0){payload.tailSwipeCount=Math.floor(cnt);}
        if(typeof idx==='number'&&isFinite(idx)&&idx>=0){payload.tailSwipeIndex=Math.floor(idx);}
      }
      SENDS+=1;
      return sf('/_sidecar/send-message',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)}).then(function(r){return r.json();}).then(function(v){sendDone();return v;},function(e){sendDone();throw e;});
    },
    startConversation:function(message,title,model){
      // 空白加号页没有 conversationId，必须先拿到宿主推送的工作区再落库，
      // 由后端据此精确映射真实 projectId；最多等 300ms 防永久挂起。
      // 第 3 参数 model 可选：仅在非空字符串时写入请求体，旧调用 100% 兼容。
      return waitWs(300).then(function(uris){
        return sf('/_sidecar/new-conversation',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(newConvBody(message,title,model,uris))});
      }).then(function(r){return r.json();});
    }
  }:null,
  ui:{
    toggleConversation:function(conversationId,options){
      try{window.parent.postMessage({type:'toggle-conversation',payload:Object.assign({conversationId:String(conversationId||'')},options||{})},'*');}catch(e){}
    }
  }
};
var AF=null,AO='',AN='';
function genN(){try{var a=new Uint8Array(12);crypto.getRandomValues(a);return Array.from(a,function(x){return x.toString(16).padStart(2,'0');}).join('');}catch(e){return String(Date.now())+Math.random().toString(36).slice(2);}}
function sendCap(){try{var okS=Boolean(window.sidecar&&window.sidecar.agent&&typeof window.sidecar.agent.sendMessage==='function');if(AF&&AF.contentWindow)AF.contentWindow.postMessage({type:'agy-host-capabilities',hostCanSendMessage:okS,nonce:AN},AO);}catch(e){}}
window.__agyBindAuxFrame=function(f,po){
  AF=f;AO=po;AN=genN();
  f.onload=sendCap;
};
window.addEventListener('message',function(ev){
  if(!AF||ev.source!==AF.contentWindow||ev.origin!==AO)return;
  var d=ev.data;if(!d||typeof d!=='object')return;
  // 酒馆桥接脚本在 iframe onload 之后才异步加载，收到就绪信号后补发一次能力握手。
  if(d.type==='agy-aux-ready'){sendCap();return;}
  if(d.nonce!==AN)return;
  if(d.type==='agy-aux-start-conversation'){
    var failStart=function(){try{AF.contentWindow.postMessage({type:'agy-aux-send-ack',nonce:AN,ok:false,error:'start_failed'},AO);}catch(e){}};
    var finishStart=function(r){
      try{if(r&&r.ok&&r.conversationId&&window.sidecar&&window.sidecar.ui){window.sidecar.ui.toggleConversation(r.conversationId);}}catch(e){}
      try{AF.contentWindow.postMessage({type:'agy-aux-send-ack',nonce:AN,ok:Boolean(r&&r.ok),conversationId:(r&&r.conversationId)||'',error:r&&r.error},AO);}catch(e){}
    };
    try{
      if(!window.sidecar||!window.sidecar.agent||typeof window.sidecar.agent.startConversation!=='function'){failStart();return;}
      window.sidecar.agent.startConversation(d.message,d.title,d.model).then(finishStart,failStart);
    }catch(e){failStart();}
  }else if(d.type==='agy-aux-send'&&window.sidecar&&window.sidecar.agent){
    // 透传并行 Swipe / 重抽状态：action + 末尾助手楼层的 swipe 总数与选中索引。
    window.sidecar.agent.sendMessage(d.message,d.conversationId,{action:d.action,tailSwipeCount:d.tailSwipeCount,tailSwipeIndex:d.tailSwipeIndex})
      .then(function(r){try{AF.contentWindow.postMessage({type:'agy-aux-send-ack',nonce:AN,ok:Boolean(r&&r.ok),error:r&&r.error},AO);}catch(e){}})
      .catch(function(){try{AF.contentWindow.postMessage({type:'agy-aux-send-ack',nonce:AN,ok:false,error:'send_failed'},AO);}catch(e){}});
  }else if(d.type==='agy-aux-toggle-conversation'&&window.sidecar&&window.sidecar.ui){
    window.sidecar.ui.toggleConversation(d.conversationId);
  }else if(d.type==='agy-aux-rename-conversation'&&window.sidecar&&window.sidecar.fetch){
    window.sidecar.fetch('/_launcher/conversation-title',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({conversationId:d.conversationId,title:d.title})}).catch(function(){});
  }
});

/* 壳页协调器：BroadcastChannel 全局关停 / 单活省内存 / 重启服务。
   localStorage 兜底（Electron 冻结页签的广播可能丢失），重逻辑全部集中在此处，
   壳页 HTML 只保留极简调用，严守 < 15 KB 体积预算。零凭据：绝不携带任何密钥。 */
var BC=null,SHELL='',CLAIMANT='';
function post(url,payload){
  try{var init={method:'POST',cache:'no-store'};if(payload!==undefined){init.headers={'content-type':'application/json'};init.body=JSON.stringify(payload);}return sf(url,init).then(function(r){return r.json();}).catch(function(){return null;});}catch(e){return Promise.resolve(null);}
}
function bcSend(msg){
  try{if(BC)BC.postMessage(msg);}catch(e){}
  try{localStorage.setItem('agy-shell-bus',JSON.stringify(Object.assign({at:Date.now()},msg)));}catch(e){}
}
function setPaused(p){
  return post('/_launcher/panel-state',{paused:p===true,reason:p===true?'close-all':'resume'});
}
/* 待让位标记：正在执行 /_sidecar/send-message 时暂缓卸载，避免掐断进行中的召回。 */
var YIELD=null,YIELD_T=null,YIELD_MAX_MS=30000;
function cancelDefer(){
  YIELD=null;
  if(YIELD_T){clearTimeout(YIELD_T);YIELD_T=null;}
  DEFERS.length=0;
}
function runYield(){
  var fn=YIELD;
  cancelDefer();
  if(fn)try{fn();}catch(e){}
}
function deferYield(fn){
  cancelDefer();
  YIELD=fn;
  if(!SENDS){runYield();return;}
  /* 30 秒安全上限：即便计数因异常不归零，也绝不永久挂住单活约束。 */
  YIELD_T=setTimeout(runYield,YIELD_MAX_MS);
  DEFERS.push({run:runYield});
}
function onBus(msg){
  if(!msg||typeof msg!=='object')return;
  if(msg.type==='close-all'){
    /* 接收端只做本地卸载 + 置暂停位 + 展示占位卡片：
       绝不再回发 POST /_launcher/panel-state，也绝不重复广播（否则 N 个壳页会放大成 N 次请求）。 */
    cancelDefer();
    if(Tool.onpause)try{Tool.onpause(String(msg.reason||'closed'));}catch(e){}
  }else if(msg.type==='claim-active-shell'){
    var owner=String(msg.ownerId||'');
    if(owner&&owner===SHELL)return;
    CLAIMANT=owner;
    /* 单活省内存：别的壳页已成为活跃主控，本页让位卸载 iframe 释放内存与 SSE。
       只让位、不设全局暂停：全局未暂停时切回本页可平滑按需重新拉起。 */
    if(Tool.onclaim)try{Tool.onclaim(owner);}catch(e){}
  }
}
var Tool=window.__agyShellTools={
  /* 全局关停：先置服务端暂停位（立即 destroy 所有 SSE 代理流），再广播让所有壳页卸载。 */
  pause:function(reason){
    setPaused(true);
    bcSend({type:'close-all',reason:String(reason||'closed')});
  },
  /* 解除全局暂停（仅本页主动进入 / 重新打开酒馆时调用）。 */
  resume:function(){return setPaused(false);},
  /* 抢占主控：仅在本页 iframe 真正就绪（ready 由壳页判定）后才广播，
     其余后台壳页才会卸载 iframe，全局最多保留 1 个活跃 Aux Pane。 */
  claim:function(ready){
    if(ready!==true)return false;
    CLAIMANT=SHELL;
    bcSend({type:'claim-active-shell',ownerId:SHELL});
    return true;
  },
  /* 忙判定：正在执行 /_sidecar/send-message 召回时绝不让位。 */
  isBusy:function(){return SENDS>0;},
  /* 忙时暂缓执行 fn，归零后立刻执行；30 秒安全上限兜底。 */
  deferYield:function(fn){if(typeof fn==='function')deferYield(fn);},
  /* 卸载前同步握手：避免 AbortError 误杀回合。 */
  preUnload:function(f){
    try{var w=f&&f.contentWindow;if(!w)return false;w.postMessage({type:'agy-shell-unloading'},'*');return true;}catch(e){return false;}
  },
  /* 取消待让位（用户切回本页并重新抢占主控时）。 */
  cancelDefer:function(){cancelDefer();},
  /* 重启本机托管 SillyTavern：优先 window.sidecar.fetch（自动附加 x-sidecar-token）。 */
  restart:function(btn,done,note,mounted){
    if(typeof btn==='object'&&btn&&btn.disabled)return;
    var setTxt=function(t){if(note){note.className='message';note.textContent=t;}};
    if(btn){btn.disabled=true;btn.textContent='重启中…';}
    setTxt('重启中…');
    var restore=function(){if(btn){btn.disabled=false;btn.textContent='重启服务';}};
    return post('/_launcher/reload-st').then(function(r){
      if(r&&r.ok===true){
        setTxt(mounted?'已重启':'服务已重启');
        /* 仍在酒馆态：以 agy_takeover=1 自动重新加载 iframe；占位态仅提示。 */
        if(mounted&&done)try{done();}catch(e){}
        restore();
        return r;
      }
      /* 远端纯代理模式或后端未就绪：给出简洁提示，2 秒后恢复按钮。 */
      setTxt(r&&r.message?String(r.message):'重启失败，请稍后重试。');
      setTimeout(restore,2000);
      return r;
    });
  },
  /* 复制本机酒馆地址（无剪贴板权限时降级 execCommand）。 */
  copy:function(url,btn){
    if(!url)return;
    var fin=function(){if(btn)btn.textContent='复制地址';};
    var done=function(){if(btn)btn.textContent='已复制';setTimeout(fin,1400);};
    var fb=function(){try{var t=document.createElement('textarea');t.value=url;t.style.cssText='position:fixed;opacity:0';document.body.appendChild(t);t.select();document.execCommand('copy');document.body.removeChild(t);}catch(e){}done();};
    try{if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(done).catch(fb);return;} }catch(e){}
    fb();
  },
  init:function(id){
    SHELL=String(id||'');
    CLAIMANT=SHELL;
    try{BC=new BroadcastChannel('agy-tavern-shell');BC.onmessage=function(ev){onBus(ev.data);return false;};}catch(e){BC=null;}
    /* localStorage 兜底：只处理新消息，绝不重放历史。 */
    try{window.addEventListener('storage',function(ev){
      if(ev.key!=='agy-shell-bus'||!ev.newValue)return;
      var m=null;try{m=JSON.parse(ev.newValue);}catch(e){return;}
      if(m&&Number(m.at)>0&&Date.now()-Number(m.at)<5000)onBus(m);
    });}catch(e){}
  }
};
})();\n`;
}

/** 允许外部打开的安全 URL 字符集（严格 RFC3986，禁止空白与控制字符）。 */
const SAFE_EXTERNAL_URL_CHARS = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;

function normalizeAllowedRemoteOrigin(origin: unknown): string {
  if (typeof origin !== 'string') return '';
  const trimmed = origin.trim();
  if (!trimmed || !/^https?:\/\/[^/?#\s]+$/i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/**
 * 严格校验外部打开目标 URL：
 * - 默认仅允许本机 `127.0.0.1:<port>/` 或 `127.0.0.1:<port>/?agy_takeover=1`；
 * - 显式传入已配置的 `allowedRemoteOrigin` 时，白名单放行该远端源的 `/` 或 `/?agy_takeover=1`；
 * - 拒绝任何空白、控制字符或未授权域名，杜绝开放跳转与命令注入。
 */
export function isValidExternalTavernUrl(
  url: unknown,
  allowedRemoteOrigin?: string,
): boolean {
  if (typeof url !== 'string' || !url || !SAFE_EXTERNAL_URL_CHARS.test(url)) {
    return false;
  }
  if (LOOPBACK_TAVERN_URL_PATTERN.test(url)) return true;
  const remoteOrigin = normalizeAllowedRemoteOrigin(allowedRemoteOrigin);
  if (!remoteOrigin) return false;
  return (
    url === `${remoteOrigin}/` ||
    url === `${remoteOrigin}/?${AGY_TAKEOVER_QUERY}`
  );
}

/** 使用系统默认浏览器打开酒馆地址（非阻塞、绝不挂起主进程、Windows 绝不走 cmd.exe）。 */
function openUrlInSystemBrowser(url: string): boolean {
  if (!isValidExternalTavernUrl(url, remoteStTarget?.origin)) return false;
  try {
    let child: ReturnType<typeof spawn>;
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', (error) => {
      log(`打开系统浏览器失败：${error.message}`);
    });
    child.unref();
    return true;
  } catch (error) {
    log(`打开系统浏览器异常：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 状态页
 * ------------------------------------------------------------------ */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderStatusPage(initial: LauncherStatus): string {
  const build = (safeMessage: string): string => `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name=viewport content="width=device-width,initial-scale=1">
<title>AGY Tavern · 入口</title>
<script src="/preload.js"></script>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1120;color:#e5e7eb;font:14px system-ui,sans-serif;padding:20px}
.card{width:min(520px,100%);padding:26px;border-radius:16px;background:#111827;border:1px solid #263244}
.badge{font-size:12px;color:#93c5fd}
h1{margin:14px 0 10px;font-size:21px;font-weight:600}
.message{margin:0;color:#cbd5e1;font-size:14px;line-height:1.7}
.ready .badge{color:#6ee7b7}
.enter{margin-top:20px;width:100%;padding:12px 16px;border:0;border-radius:12px;cursor:pointer;font-size:15px;font-weight:600;color:#052e16;background:#34d399}
.sec{margin-top:10px;background:#60a5fa;color:#082f49}
.foot{margin-top:14px;font-size:12px;color:#64748b}
.error,.pulse-stop .badge{color:#fca5a5}
.acts{display:flex;gap:8px;margin-top:10px}
.acts .enter{margin-top:0}
.tb{position:fixed;top:0;left:0;right:0;width:100vw;height:30px;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 10px;background:#18181b;border-bottom:1px solid #263244;color:#cbd5e1;font-size:12px;z-index:9}
.tb-url{font:11px monospace;overflow:hidden}
.tb-acts{display:flex;gap:6px}
.tb-btn{height:22px;padding:0 8px;border:1px solid #3b4a5f;border-radius:6px;background:#1e293b;color:#e2e8f0;font-size:11px;cursor:pointer}
.enter:disabled,.tb-btn:disabled{opacity:.6}
.tb-frame{position:fixed;top:30px;left:0;right:0;bottom:0;width:100vw;height:calc(100vh - 30px);border:0;display:block;background:#242425}
[hidden]{display:none!important}
</style></head><body><main class="card" id="card">
<div class="badge" id="badge">AGY Tavern</div>
<h1 id="title">正在准备 SillyTavern</h1><p class="message" id="message">${safeMessage}</p>
<button class="enter" id="enter" type="button" hidden>进入 SillyTavern</button>
<div class="acts" id="acts" hidden><button class="enter" id="ext" type="button">浏览器打开</button><button class="enter sec" id="copy" type="button">复制地址</button></div>
<button class="enter sec" id="debug-log">调试日志</button>
<button class="enter sec" id="restart-st" type="button">重启服务</button>
<p class="foot" id="foot">首次进入需点击「进入 SillyTavern」</p>
</main><script>
(function () {
'use strict';
function g(id) { return document.getElementById(id); }
var card = g('card'), badge = g('badge'), title = g('title'), msg = g('message');
var enter = g('enter');
var ext = g('ext'), cp = g('copy'), acts = g('acts');
var foot = g('foot'), debugLog = g('debug-log'), restart = g('restart-st');
var busy = false, ready = false, timer = null, lastStatus = null, autoEnterInFlight = false, dbgBusy = false, panelPaused = false, yielded = false, frame = null, url = '', acked = false, claimed = false, ackT = null, revT = null;
var shellId = 's' + Math.random().toString(36).slice(2) + Date.now().toString(36), tk = false;

var cid = '', leavingSent = false;
try { cid = new URLSearchParams(window.location.search || '').get('conversationId') || ''; } catch (e) {}
function postSignal(u) {
	try { if (navigator.sendBeacon && navigator.sendBeacon(u)) return; } catch (e) {}
	try { fetch(u, { method: 'POST', keepalive: true }).catch(function () {}); } catch (e) {}
}
function notifyLeaving() {
	if (!cid || leavingSent) return;
	leavingSent = true;
	postSignal('/_launcher/leaving?cid=' + encodeURIComponent(cid));
}
var lastEnteringAt = 0, enteringQueued = false;
function isForeground() {
	try { return document.visibilityState !== 'hidden' && window.innerWidth > 0 && window.innerHeight > 0; } catch (e) { return false; }
}
function notifyEntering(force) {
	if (enteringQueued || !cid || !isForeground()) return;
	enteringQueued = true;
	var run = function () {
		enteringQueued = false;
		if (!cid || !isForeground()) return;
		var now = Date.now();
		if (!force && now - lastEnteringAt < 1200) return;
		lastEnteringAt = now;
		leavingSent = false;
		var focused = focusProof === true;
		if (!focused) { try { focused = document.hasFocus() === true; } catch (e) {} }
		postSignal('/_launcher/entering?cid=' + encodeURIComponent(cid) +
			'&focused=' + (focused ? '1' : '0'));
	};
	if (window.requestAnimationFrame) { window.requestAnimationFrame(run); return; }
	setTimeout(run, 16);
}
addEventListener('pageshow', function (e) {
	if (e.persisted === true || leavingSent === true) notifyEntering();
});
addEventListener('pagehide', notifyLeaving);
addEventListener('resize', maybeAutoEnter);
var focusProof = false;
addEventListener('focus', function () {
	notifyEntering();
	focusProof = true;
	setTimeout(function () { focusProof = false; }, 120);
});
addEventListener('blur', function () { focusProof = false; });
document.addEventListener('visibilitychange', function () {
	if (!document.hidden) notifyEntering();
	if (acked) claimReady(frame);
	maybeAutoEnter();
});

addEventListener('message', function (ev) {
	if (!frame || ev.source !== frame.contentWindow) return;
	if (ev.data && ev.data.type === 'agy-launcher-reload-ack') {
		acked = true;
		if (ackT) { clearTimeout(ackT); ackT = null; }
			claimReady(frame);
	}
});

function isMine(s) {
	var a = s && s.activeConversationId;
	return a ? cid === a : !yielded;
}
function canAutoEnter(s) {
	return Boolean(!panelPaused && s && s.unlocked === true && s.stReady && s.state === 'ready' && isMine(s) && !document.hidden && window.innerWidth > 50 && window.innerHeight > 50);
}
function tip(el, a, b) {
	if (!el) return;
	el.textContent = a;
	setTimeout(function () { if (el.textContent === a) el.textContent = b; }, 1400);
}
var ST = window.__agyShellTools || {};
function showLocal(u) { if (u) { url = u; acts.hidden = false; } }
function copyUrl(el) { if (ST.copy) ST.copy(url, el); }

function openExternal(btn) {
	if (!url) return;
	pauseAll('external');
	if (btn) btn.disabled = true;
	var f = (window.sidecar && window.sidecar.fetch) || fetch;
	f('/_launcher/open-external', { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}' })
		.then(function (r) { if (!r.ok) throw 0; tip(btn, '已打开', '浏览器打开'); })
		.catch(function () {
			try { window.open(url, '_blank', 'noopener,noreferrer'); } catch (e) {}
			tip(btn, '已尝试', '浏览器打开');
		});
	if (btn) setTimeout(function () { btn.disabled = false; }, 800);
}

function openDebug() {
	var d = window.__agyDebugUi;
	if (d) { d.toggleDebugDrawer({ conversationId: cid }); return; }
	if (dbgBusy) return;
	dbgBusy = 1;
	var s = document.createElement('script');
	s.src = '/_launcher/debug-ui.js';
	s.onload = s.onerror = openDebug;
	document.head.appendChild(s);
}

function showIdle(mode) {
	var external = mode === 'external';
	var p = Number(lastStatus && lastStatus.stPort) || 0;
	if (p > 0) showLocal('http://127.0.0.1:' + p + '/');
	card.className = 'card ready';
	msg.className = 'message';
	badge.textContent = external ? '外部浏览器' : '服务运行中';
	title.textContent = external ? '已在外部浏览器打开' : '面板酒馆已关闭';
	msg.textContent = external ? '已在系统浏览器打开酒馆。' : '后台酒馆服务仍在运行。';
	enter.hidden = false; enter.disabled = false;
	enter.textContent = '重新打开酒馆';
	foot.textContent = '后台服务仍运行。';
	ext.disabled = cp.disabled = !url;
}

function closePanelTavern(reason) {
	if (ackT) { clearTimeout(ackT); ackT = null; }
	if (revT) { clearTimeout(revT); revT = null; }
	acked = false;
	if (frame) {
		// 卸载前同步握手，避免 AbortError 误判生成失败。
		if (ST.preUnload) { try { ST.preUnload(frame); } catch (e) {} }
		try { frame.src = 'about:blank'; } catch (e) {}
		try { if (frame.parentNode) frame.parentNode.removeChild(frame); } catch (e) {}
		frame = null;
	}
	var tb = g('tavern-toolbar');
	if (tb && tb.parentNode) tb.parentNode.removeChild(tb);
	claimed = false;
	yielded = reason === 'yielded';
	if (reason !== 'yielded') panelPaused = true;
	busy = false; autoEnterInFlight = false;
	document.body.style.cssText = '';
	card.hidden = false;
	showIdle(reason);
}

function showReady(s) {
	if (panelPaused) return;
	ready = true;
	card.className = 'card ready';
	badge.textContent = '已就绪';
	title.textContent = 'SillyTavern 已准备好';
	msg.className = 'message';
	var port = Number(s.stPort) || 0;
	msg.textContent = 'SillyTavern 已在本地就绪' + (port > 0 ? ' (127.0.0.1:' + port + ')' : '');
	enter.hidden = false; enter.disabled = false;
	enter.textContent = '进入 SillyTavern';
	if (port > 0) showLocal('http://127.0.0.1:' + port + '/');
	foot.textContent = '进入后在 AGY 官方输入框发送消息。';
	if (canAutoEnter(s)) enterTavern();
}

function render(s) {
	if (!s || typeof s !== 'object') return;
	lastStatus = s;
	if (s.panelPaused === true && !panelPaused) {
		if (frame) closePanelTavern('closed');
		else showIdle('closed');
		return;
	}
	if (s.stReady && s.state === 'ready') { showReady(s); return; }
	if (s.state === 'error') {
		card.className = 'card pulse-stop';
		msg.className = 'message error';
		msg.textContent = s.message || '启动失败';
		foot.textContent = '可重开面板重试；持续失败见 launcher.log。';
		return;
	}
	card.className = 'card';
	msg.className = 'message';
	msg.textContent = s.message || '';
}

function poll() {
	if (timer) { clearTimeout(timer); timer = null; }
	timer = setTimeout(poll, ready ? 1500 : 2000);
	fetch('/api/status', { cache: 'no-store' })
		.then(function (r) { return r.ok ? r.json() : null; })
		.then(function (s) { if (s) { render(s); maybeAutoEnter(); } });
}

function enterTavern() {
	if (busy || autoEnterInFlight || g('tavern-frame')) return;
	panelPaused = false;
	claimed = false;
	if (ST.resume) ST.resume();
	ST.cancelDefer();
	autoEnterInFlight = true; busy = true;
	enter.disabled = true;
	enter.textContent = '正在进入…';
	fetch('/_launcher/enter', { method: 'POST', cache: 'no-store' })
		.then(function (r) { return r.ok ? r.json() : null; })
		.then(function (j) {
			if (!(j && j.unlocked === true && Number(j.stProxyPort) > 0)) throw 0;
			if (panelPaused) {
				busy = false; autoEnterInFlight = false;
				showIdle('external');
				return;
			}
			ready = true;
			card.hidden = true;
			document.body.style.cssText = 'padding:0;margin:0;overflow:hidden;background:#242425';
			var po = 'http://127.0.0.1:' + Number(j.stProxyPort);
			var fu = po + '/' + (tk ? '?agy_takeover=1' : '') +
				(cid ? '#agyConversationId=' + encodeURIComponent(cid) : '');
			tk = false;
			var dp = Number(j.stPort) || Number(j.stProxyPort);
			showLocal('http://127.0.0.1:' + dp + '/');
			var tb = document.createElement('div');
			tb.id = 'tavern-toolbar';
			tb.className = 'tb';
			var u = document.createElement('span');
			u.className = 'tb-url';
			u.textContent = '127.0.0.1:' + dp;
			var menu = document.createElement('div');
			menu.className = 'tb-acts';
			function mk(id, tx) {
				var b = document.createElement('button');
				b.id = id; b.type = 'button'; b.className = 'tb-btn'; b.textContent = tx;
				menu.appendChild(b); return b;
			}
			var bR = mk('tb-reload', '刷新'), bC = mk('tb-copy', '复制地址');
			var bO = mk('tb-open', '浏览器打开'), bX = mk('tb-close', '关闭酒馆');
			var bL = mk('tb-log', '日志');
			bL.onclick = openDebug;
			tb.appendChild(u); tb.appendChild(menu); document.body.appendChild(tb);
			var f = document.createElement('iframe');
			f.id = 'tavern-frame';
			f.className = 'tb-frame';
			f.allow = 'clipboard-read; clipboard-write';
			if (window.__agyBindAuxFrame) window.__agyBindAuxFrame(f, po);
					f.onload = function () { setTimeout(function () { claimReady(f); }, 1500); };
			f.src = fu;
			document.body.appendChild(f);
			frame = f;
			acked = false; claimed = false;
			busy = false; autoEnterInFlight = false;
			bR.onclick = function () {
				notifyEntering(true);
				acked = false;
				if (ackT) { clearTimeout(ackT); ackT = null; }
				try { if (f.contentWindow) f.contentWindow.postMessage({ type: 'agy-launcher-reload' }, po); } catch (e) {}
				ackT = setTimeout(function () {
					ackT = null;
					if (acked || frame !== f) return;
					f.src = 'about:blank';
					revT = setTimeout(function () {
						revT = null;
						if (frame === f) f.src = fu;
					}, 30);
				}, 450);
				tip(bR, '刷新中…', '刷新');
			};
			bC.onclick = function () { copyUrl(bC); };
			var bS = mk('tb-restart', '重启服务');
			bS.onclick = function () { restartService(bS, true); };
			bO.onclick = function () { openExternal(bO); closePanelTavern('external'); };
			bX.onclick = function () { pauseAll('closed'); closePanelTavern('closed'); };
		})
		.catch(function () {
			busy = false; autoEnterInFlight = false;
			document.body.style.cssText = '';
			card.hidden = false;
			enter.disabled = false;
			if (ready) {
				panelPaused = true;
				enter.textContent = '重新打开酒馆';
				foot.textContent = '重开失败，请稍后再试。';
			} else {
				enter.textContent = '进入 SillyTavern';
				msg.className = 'message error';
				msg.textContent = '进入失败，请重试。';
			}
		});
}

function maybeAutoEnter() {
	// 手动关停或服务端全局暂停：恒保持 0 个活 iframe。
	if (panelPaused || !lastStatus || g('tavern-frame')) return;
	if (lastStatus.panelPaused === true || !canAutoEnter(lastStatus)) return;
	// 让位过的旧对话切回：重挂并带 takeover 抢占。
	if (yielded) { yielded = false; tk = true; }
	enterTavern();
}

function pauseAll(r) {
	panelPaused = true;
	yielded = false;
	if (ST.pause) ST.pause(r);
}
function claimReady(f) {
	if (claimed || !f || f !== frame || panelPaused || document.hidden || !isMine(lastStatus)) return;
	if (ST.claim && ST.claim(true) === true) claimed = true;
}
function restartService(b, mounted) {
	if (!ST.restart) return;
	var go = mounted ? function () {
		if (frame) closePanelTavern('closed');
		panelPaused = false;
		tk = true;
		enterTavern();
	} : null;
	ST.restart(b, go, msg, mounted);
}

enter.addEventListener('click', function () {
	panelPaused = false; yielded = false;
	if (ST.resume) ST.resume();
	if (cid) notifyEntering(true);
	tk = true;
	enterTavern();
});
ext.onclick = function () {
	openExternal(ext);
	panelPaused = true;
	if (frame) closePanelTavern('external');
	else showIdle('external');
};
cp.onclick = function () { copyUrl(cp); };
restart.onclick = function () { restartService(restart, false); };
debugLog.onclick = openDebug;
ST.onpause = function (r) {
	panelPaused = true;
	ST.cancelDefer();
	if (frame) closePanelTavern(r === 'external' ? 'external' : 'closed');
	else if (ready) { card.hidden = false; showIdle(r === 'external' ? 'external' : 'closed'); }
};
ST.onclaim = function (o) {
	if (o === shellId) return;
	ST.deferYield(function () { closePanelTavern('yielded'); });
};
if (ST.init) ST.init(shellId);
setTimeout(poll, 300);
})();
</script>
</body>
</html>`;
  // 超长进度文案（npm 原始输出等）截断到 48 字符；所有内置状态文案均原样保留。
  const raw = typeof initial.message === 'string' ? initial.message : '';
  return build(escapeHtml(raw.length > 48 ? raw.slice(0, 48) : raw));
}

function sendStatusPage(res: http.ServerResponse): void {
  const html = renderStatusPage(status);
  const body = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

/* ------------------------------------------------------------------ *
 * 手动兼容性诊断探针（plugin:// / ES Module / CORS / HTTP iframe）
 * ------------------------------------------------------------------ */

/** 诊断上报请求体上限：32 KB（超出返回 413，绝不信任 content-length）。 */
const DIAG_BODY_LIMIT = 32 * 1024;

const DIAG_MOD_SOURCE = `export const ok = true;
export const origin = globalThis.location ? globalThis.location.origin : '';
globalThis.__agyDiagModOk = true;
globalThis.dispatchEvent(new CustomEvent('agy-diag-mod-loaded', { detail: { ok: true, origin } }));
`;

/**
 * 子页 HTML 刻意小于 1KB：无 X-Frame-Options / CSP / COOP / CORP，
 * 用于实测 plugin:// 父页能否内嵌 http://127.0.0.1:<sidecarPort>。
 */
const DIAG_IFRAME_CHILD_HTML = `<!doctype html><meta charset="utf-8"><title>d</title>
<script>var V=[],tag=0,dyn=0,err='',ck='',ls='',sent=0,ts=0,ds=0;function S(){if(sent||!ts||!ds)return;sent=1;try{parent.postMessage({type:'agy-diag-iframe-result',ok:true,origin:location.origin,moduleTagOk:!!tag,dynamicImportOk:!!dyn,importError:err,cspViolations:V,cookie:ck,localStorage:ls},'*')}catch(e){}}function T(o){ts=1;if(o)tag=1;S()}addEventListener('securitypolicyviolation',function(e){V.push([e.violatedDirective,e.effectiveDirective,e.blockedURI,e.originalPolicy])});try{ck=document.cookie?1:0}catch(e){ck=e.name+': '+e.message}try{localStorage.setItem('agy-diag','1');localStorage.removeItem('agy-diag');ls=1}catch(e){ls=e.name+': '+e.message}import('/_launcher/diag-mod.mjs?dyn='+Date.now()).then(function(){dyn=1;ds=1;S()},function(e){err=e.name+': '+e.message;ds=1;S()});setTimeout(function(){ts=1;ds=1;S()},2000);</script>
<script type="module" src="/_launcher/diag-mod.mjs" onload="T(1)" onerror="T(0)"></script>`;

/**
 * 壳页「运行兼容性诊断」按需加载模块。
 *
 * 原本内联在壳页里约 6.2KB；为守住 `< 15KB` 页面体积预算外置于此，
 * 只在人类点击按钮时 import，绝不参与首屏渲染。
 */
const DIAG_UI_SOURCE = `function R(v){return String(v==null?'':v).replace(/([?&](?:token|secret|key|auth|password)=)[^&\\s]*/gi,'$1***')}
function E(e){return e&&e.name?e.name+': '+e.message:String(e)}
function W(out,s){out.hidden=false;out.textContent+=s+String.fromCharCode(10)}
function TW(p,ms,label){return new Promise(function(resolve){var done=false;var t=setTimeout(function(){if(done)return;done=true;resolve({ok:false,error:label+' 超时（'+ms+'ms）'})},ms);p.then(function(v){if(done)return;done=true;clearTimeout(t);resolve(v)},function(e){if(done)return;done=true;clearTimeout(t);resolve({ok:false,error:E(e)})})})}
function T1(){var p=new Promise(function(resolve){var done=false,el=document.createElement('script');el.type='module';el.src='/_launcher/diag-mod.mjs?t='+Date.now();function fin(r){if(done)return;done=true;removeEventListener('agy-diag-mod-loaded',on);el.onload=null;el.onerror=null;resolve(r)}function on(e){fin({ok:true,event:'agy-diag-mod-loaded',detail:e.detail||null})}el.onload=function(){fin({ok:true,event:'load'})};el.onerror=function(){fin({ok:false,error:'script onerror'})};addEventListener('agy-diag-mod-loaded',on);document.head.appendChild(el)});return TW(p,3000,'Test 1')}
function T2(){return TW(import('/_launcher/diag-mod.mjs?dyn='+Date.now()).then(function(m){return{ok:true,exports:Object.keys(m||{})}}),3000,'Test 2')}
function F(url,mode){return new Promise(function(resolve){var done=false,ac=typeof AbortController==='function'?new AbortController():null,opt={mode:mode,cache:'no-store'};if(ac)opt.signal=ac.signal;var t=setTimeout(function(){if(done)return;done=true;try{if(ac)ac.abort()}catch(e){}resolve({url:R(url),mode:mode,ok:false,error:'Test 3 超时（3000ms）'})},3000);fetch(url,opt).then(function(r){if(done)return;done=true;clearTimeout(t);resolve({url:R(url),mode:mode,ok:r.ok,status:r.status,type:r.type})},function(e){if(done)return;done=true;clearTimeout(t);resolve({url:R(url),mode:mode,ok:false,error:E(e)})})})}
function T4(out,EV,port){return new Promise(function(resolve){if(!(port>0)){resolve({ok:false,error:'sidecarPort 不可用'});return}var done=false,t=null,fr=document.createElement('iframe'),c0=EV.securitypolicyviolation.length;function fin(r){if(done)return;done=true;clearTimeout(t);removeEventListener('message',on);try{if(fr.parentNode)fr.parentNode.removeChild(fr)}catch(e){}r.parentCspViolations=EV.securitypolicyviolation.slice(c0);resolve(r)}function on(e){var d=e.data;if(d&&d.type==='agy-diag-iframe-result')fin({ok:true,received:true,origin:e.origin,child:d})}fr.style.cssText='position:absolute;width:0;height:0;border:0;opacity:0;pointer-events:none';fr.src='http://127.0.0.1:'+port+'/_launcher/diag-iframe-child';addEventListener('message',on);document.body.appendChild(fr);t=setTimeout(function(){fin({ok:false,received:false,error:'Test 4 超时（4000ms）'})},4000)})}

export function mountDiagnostics(diagPort) {
  var diag = document.getElementById('diag');
  var out = document.getElementById('diag-out');
  var EV = { securitypolicyviolation: [], error: [], unhandledrejection: [] };
  var busy = false;

  addEventListener('securitypolicyviolation',function(e){EV.securitypolicyviolation.push({violatedDirective:e.violatedDirective,effectiveDirective:e.effectiveDirective,blockedURI:e.blockedURI,originalPolicy:e.originalPolicy})},true);
  addEventListener('error',function(e){var t=e.target;EV.error.push({message:R(e.message||(t&&(t.src||t.href))||'unknown'),source:t&&t.tagName?String(t.tagName).toLowerCase():'window'})},true);
  addEventListener('unhandledrejection',function(e){EV.unhandledrejection.push(E(e.reason))});

  function run(){
    if(busy)return;
    busy=true;diag.disabled=true;diag.textContent='诊断中…';out.hidden=false;out.textContent='';
    EV.securitypolicyviolation.length=0;EV.error.length=0;EV.unhandledrejection.length=0;
    var at=new Date().toISOString();
    var rep={generatedAt:at,environment:{href:R(location.href),origin:location.origin,protocol:location.protocol,isSecureContext:!!window.isSecureContext,viewport:innerWidth+'x'+innerHeight,userAgent:navigator.userAgent,sidecarPort:diagPort},events:EV,tests:{}};
    W(out,'['+at+'] 兼容性诊断开始');
    W(out,'环境：'+rep.environment.protocol+' | '+rep.environment.origin+' | '+rep.environment.viewport+' | secure='+rep.environment.isSecureContext);
    W(out,'Test 1：<script type="module"> 标签…');
    T1().then(function(r){
      rep.tests.moduleTag=r;W(out,'  -> '+(r.ok?'OK':'FAIL')+(r.error?' | '+r.error:''));
      W(out,'Test 2：动态 import()…');return T2()
    }).then(function(r){
      rep.tests.dynamicImport=r;W(out,'  -> '+(r.ok?'OK':'FAIL')+(r.error?' | '+r.error:''));
      W(out,'Test 3：fetch 模式对比…');
      return Promise.all([F('/_launcher/diag-mod.mjs?f=same','same-origin'),F('/_launcher/diag-mod.mjs?f=cors','cors'),F('http://127.0.0.1:'+diagPort+'/_launcher/diag-mod.mjs?f=loopback','cors')])
    }).then(function(rs){
      rep.tests.fetch={sameOrigin:rs[0],cors:rs[1],loopback:rs[2]};
      rs.forEach(function(x){W(out,'  -> '+x.mode+' '+(x.ok?x.status:'FAIL')+(x.error?' | '+x.error:''))});
      W(out,'Test 4：回环 HTTP iframe…');return T4(out,EV,diagPort)
    }).then(function(r){
      rep.tests.iframe=r;W(out,'  -> '+(r.received?'收到子页回传':'未收到回传')+(r.error?' | '+r.error:''));
      rep.events=EV;
      var txt=JSON.stringify(rep,null,2);
      out.textContent=txt;W(out,'');W(out,'正在写入 launcher.log…');
      return fetch('/_launcher/diag-report',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:txt}).then(function(res){W(out,'报告已提交：HTTP '+res.status);return res.ok},function(e){W(out,'报告提交失败：'+E(e));return false})
    }).then(function(){
      busy=false;diag.disabled=false;diag.textContent='运行兼容性诊断'
    },function(e){
      rep.tests.fatal=E(e);out.textContent=JSON.stringify(rep,null,2);W(out,'诊断异常终止：'+E(e));
      busy=false;diag.disabled=false;diag.textContent='运行兼容性诊断'
    })
  }
  diag.addEventListener('click',run);
  // 首次点击已经 import 完成，立即执行一次，保持原「点击即诊断」的等价体验。
  run();
}
`;

function sendDiagnosticBody(
  res: http.ServerResponse,
  contentType: string,
  body: string,
): void {
  const buffer = Buffer.from(body, 'utf8');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Content-Length': buffer.length,
  });
  res.end(buffer);
}

/** 脱敏字符串中的 query token / secret / key / auth / password。 */
function redactDiagText(value: string): string {
  return value.replace(
    /([?&](?:token|secret|key|auth|password)=)[^&\s"'<>]*/gi,
    '$1***',
  );
}

/** 递归脱敏 JSON：敏感键名整体替换，字符串值按 query 参数处理。 */
function redactDiagValue(value: unknown): unknown {
  if (typeof value === 'string') return redactDiagText(value);
  if (Array.isArray(value)) return value.map(redactDiagValue);
  if (value && typeof value === 'object') {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      redacted[key] = /token|secret|key|auth|password/i.test(key)
        ? '***'
        : redactDiagValue(item);
    }
    return redacted;
  }
  return value;
}

function handleDiagReport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  let finished = false;
  let tooLarge = false;
  const chunks: Buffer[] = [];
  let total = 0;

  const reject = (statusCode: number, error: string): void => {
    if (finished) return;
    finished = true;
    sendJson(res, statusCode, { ok: false, error });
  };

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > DIAG_BODY_LIMIT) {
    reject(413, 'payload_too_large');
    req.resume();
    return;
  }

  req.on('data', (chunk: Buffer) => {
    if (finished || tooLarge) return;
    total += chunk.length;
    if (total > DIAG_BODY_LIMIT) {
      tooLarge = true;
      chunks.length = 0;
      reject(413, 'payload_too_large');
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (finished || tooLarge) return;
    finished = true;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      log(`[diag-report] ${JSON.stringify(redactDiagValue(parsed))}`);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
    }
  });

  req.on('error', () => {
    reject(400, 'request_error');
  });
}

/* ------------------------------------------------------------------ *
 * 端口与进程工具
 * ------------------------------------------------------------------ */

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen({ host: LOOPBACK_HOST, port, exclusive: true });
  });
}

async function findAvailableStPort(preferred: number): Promise<number> {
  const start = Math.min(Math.max(preferred, MIN_ST_PORT), MAX_ST_PORT - 200);
  for (let port = start; port < Math.min(start + 200, MAX_ST_PORT); port += 1) {
    if (await canListen(port)) return port;
  }
  // 极端情况：让操作系统分配一个临时端口。
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ host: LOOPBACK_HOST, port: 0 }, () => {
      const address = server.address();
      const assigned = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(assigned));
    });
  });
}

/** 判断 PID 是否仍然存活（Windows 上 EPERM 也视为存活）。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 纯 TCP 探活：只做握手，绝不发送任何 HTTP / RPC 数据。 */
function isTcpPortOpen(port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      resolve(false);
      return;
    }
    const socket = net.connect({ host: LOOPBACK_HOST, port });
    let settled = false;
    const done = (open: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForPortClosed(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isTcpPortOpen(port))) return true;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  return false;
}

interface ProcessInfo {
  name: string;
  commandLine: string;
}

/**
 * 读取进程名与完整命令行（Windows 走 PowerShell CIM，其它平台读 /proc）。
 *
 * 绝不执行目标进程，也不向其发送任何数据；仅用于终止前的命令行核验。
 */
function readProcessInfo(pid: number): ProcessInfo | null {
  if (process.platform === 'win32') {
    const script = [
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue;`,
      'if ($p) { $p.Name; $p.CommandLine }',
    ].join(' ');
    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 8_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      if (result.status !== 0 || !result.stdout) return null;
      const lines = result.stdout
        .replace(/\r/g, '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) return null;
      return {
        name: lines[0] ?? '',
        commandLine: lines.slice(1).join(' '),
      };
    } catch {
      return null;
    }
  }

  try {
    const raw = fs
      .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      .replace(/\0/g, ' ')
      .trim();
    if (!raw) return null;
    const executable = raw.split(/\s+/)[0] ?? '';
    return { name: path.basename(executable), commandLine: raw };
  } catch {
    return null;
  }
}

/** 仅终止已通过命令行核验的单个 PID，绝不使用 /T 波及无关子进程。 */
function terminateProcessExact(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/F'], {
        windowsHide: true,
        timeout: 15_000,
        stdio: 'ignore',
      });
      return;
    } catch {
      // 回退到 process.kill。
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // 进程可能已退出。
  }
}

/**
 * 启动前精准回收到期的 SillyTavern 孤儿进程。
 *
 * 安全边界：
 * - 只处理 `runtime.json` 中记录的 `stPid`；
 * - 必须同时满足“进程名 node.exe”且“命令行包含 sillytavern 与 server.js”；
 * - 绝不匹配 Antigravity.exe，也绝不触碰其它 node.exe；
 * - 若检测到旧 Launcher 仍存活，直接跳过，避免误杀正在使用的 ST。
 */
export async function cleanupStaleStFromRuntime(): Promise<void> {
  let parsed: Partial<RuntimeInfo>;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimeJsonPath, 'utf8')) as Partial<RuntimeInfo>;
  } catch {
    return;
  }

  const stalePid = Number(parsed.stPid);
  if (!Number.isInteger(stalePid) || stalePid <= 0 || stalePid === process.pid) return;

  const launcherPid = Number(parsed.launcherPid);
  if (
    Number.isInteger(launcherPid) &&
    launcherPid !== process.pid &&
    isProcessAlive(launcherPid)
  ) {
    log(`检测到另一个 Launcher 仍在运行（pid=${launcherPid}），跳过陈旧 SillyTavern 回收。`);
    return;
  }

  if (!isProcessAlive(stalePid)) {
    log(`runtime.json 中的陈旧 SillyTavern 进程已不存在（pid=${stalePid}）。`);
    return;
  }

  const info = readProcessInfo(stalePid);
  if (!info) {
    log(`无法核验陈旧进程命令行，拒绝终止 pid=${stalePid}。`);
    return;
  }

  const name = info.name.toLowerCase();
  const commandLine = info.commandLine.toLowerCase().replace(/\\/g, '/');
  const isNode = /^node(\.exe)?$/.test(name);
  const looksLikeSt = commandLine.includes('sillytavern') && commandLine.includes('server.js');
  if (!isNode || !looksLikeSt) {
    log(
      `陈旧 PID ${stalePid} 核验未通过（name=${info.name}），拒绝终止，避免误杀其它进程。`,
    );
    return;
  }

  log(`发现陈旧 SillyTavern 进程 pid=${stalePid}，正在精准回收…`);
  terminateProcessExact(stalePid);

  const exitDeadline = Date.now() + 8_000;
  while (Date.now() < exitDeadline && isProcessAlive(stalePid)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isProcessAlive(stalePid)) {
    log(`陈旧 SillyTavern 进程 pid=${stalePid} 未在 8 秒内退出，放弃强制等待。`);
    return;
  }

  const stalePort = Number(parsed.stPort);
  if (Number.isInteger(stalePort) && stalePort > 0 && stalePort <= 65535) {
    const released = await waitForPortClosed(stalePort, 5_000);
    if (!released) {
      log(`陈旧端口 ${stalePort} 尚未释放，后续将自动选择其它空闲端口。`);
    }
  }

  log(`已回收陈旧 SillyTavern 进程 pid=${stalePid}`);
}

/** 仅终止 Launcher 亲手 spawn 的 SillyTavern 进程树，绝不触碰 Antigravity.exe。 */
function killChildTree(child: ReturnType<typeof spawn> | null): void {
  const pid = child?.pid;
  if (!pid || pid === process.pid) return;

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 15_000,
        stdio: 'ignore',
      });
      return;
    } catch {
      // 回退到 child.kill。
    }
  }

  try {
    child?.kill('SIGTERM');
  } catch {
    // 忽略。
  }
}

/** 清理 runtime.json（仅当它属于当前 Launcher 时）。 */
function removeRuntimeIfOwned(): void {
  try {
    const raw = fs.readFileSync(runtimeJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RuntimeInfo>;
    if (parsed.launcherPid === process.pid) {
      fs.rmSync(runtimeJsonPath, { force: true });
    }
  } catch {
    // 文件不存在或不可读，无需处理。
  }
}

/** runtime.json 可选携带最近更新时间（协议层未强制，热重启时补齐）。 */
type RuntimeInfoWithUpdatedAt = RuntimeInfo & { updatedAt?: string };

/** 以尽量收紧的权限写入 runtime.json（Windows 上 chmod 语义有限，仅尽力而为）。 */
function writeRuntime(info: RuntimeInfoWithUpdatedAt): void {
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const temp = `${runtimeJsonPath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Windows 上可能不生效。
  }
  fs.rmSync(runtimeJsonPath, { force: true });
  fs.renameSync(temp, runtimeJsonPath);
}

/* ------------------------------------------------------------------ *
 * 子进程环境
 * ------------------------------------------------------------------ */

/** 插件根目录（dist/launcher/index.mjs → 上两级）。 */
function resolvePluginRootDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** 同步 Bridge Server Plugin 与 UI 扩展，并记录结果。 */
function syncBridgeAssetsFor(
  stDir: string,
  tavernDataDir: string,
): BridgeAssetsSyncResult {
  const result = syncBridgeAssets(resolvePluginRootDir(), stDir, tavernDataDir);

  if (result.serverPlugin) {
    log(
      `Bridge Server Plugin ${result.serverPlugin.copied ? '已更新' : '已是最新'}：${result.serverPlugin.target}`,
    );
  }
  if (result.uiExtension) {
    const changed =
      result.uiExtension.copiedFiles.length > 0
        ? `已更新（${result.uiExtension.copiedFiles.join(', ')}）`
        : '已是最新';
    log(`Bridge UI 扩展 ${changed}：${result.uiExtension.targetDir}`);
  }
  for (const reason of result.skippedReasons) {
    log(`Bridge 资产同步警告：${reason}`);
  }

  return result;
}

const ENV_KEYS_TO_DROP = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'NODE_OPTIONS',
]);

/* ------------------------------------------------------------------ *
 * 引擎模式与 CLI 参数解析（纯函数，供隔离单测直接覆盖）
 * ------------------------------------------------------------------ */

/** 归一化引擎模式：只认严格 `acp` / `safe`，其余一律返回空串。 */
export function normalizeEngineMode(raw: unknown): LauncherEngineMode | '' {
  if (typeof raw !== 'string') return '';
  const value = raw.trim().toLowerCase();
  return value === 'acp' || value === 'safe' ? value : '';
}

/**
 * 决定性解析「当前生效」的引擎模式（纯函数）。
 *
 * 优先级（严格）：
 * 1. 环境变量 `AGY_TAVERN_ENGINE_MODE`（严格合法值）；
 * 2. `bridge-config.json` 的 `engineMode`（严格合法值，UI 热切换后持久化于此）；
 * 3. `options.headlessAcp === true` → `acp`（`--headless-acp` 无头独立启动）；
 * 4. 缺省 {@link DEFAULT_ENGINE_MODE}（现为 `acp`，装好即 ACP 主力路线）。
 *
 * **显式 `safe` 依然 100% 被尊重**：环境变量写 `safe`，或 `bridge-config.json`
 * 写 `{ "engineMode": "safe" }`，第 1 / 第 2 级会立刻命中并返回 `safe`，绝不静默
 * 改写为 `acp`——缺省值只在**两级都未显式配置**时才生效。
 * 反之从 UI 切到 `acp` 后重启，也会经第 2 级自动记住 `acp`。
 */
export function resolveEngineMode(input: {
  env?: NodeJS.ProcessEnv;
  config?: unknown;
  headlessAcp?: boolean;
}): LauncherEngineMode {
  const fromEnv = normalizeEngineMode(input.env?.[ENGINE_MODE_ENV_KEY]);
  if (fromEnv) return fromEnv;
  const config = input.config;
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const fromConfig = normalizeEngineMode(
      (config as Record<string, unknown>).engineMode,
    );
    if (fromConfig) return fromConfig;
  }
  // 无头独立启动的唯一目的就是直跑 ACP Bridge：缺省按 ACP 处理（绝不覆盖上面两级）。
  if (input.headlessAcp === true) return 'acp';
  return DEFAULT_ENGINE_MODE;
}

/**
 * 解析「是否需要向 ST 子进程显式注入」`AGY_TAVERN_ENGINE_MODE`（纯函数）。
 *
 * 设计取舍（本项目最关键的双模式热切换前提）：
 * - **桌面端**：除非宿主原本就显式设置了合法 `AGY_TAVERN_ENGINE_MODE`，否则返回空串，
 *   即**绝不注入**。这样运行中的 Server Plugin 才能自由读 `bridge-config.json`，
 *   人类在酒馆 UI 状态栏实时热切换 `safe` ↔ `acp` 并持久化，重启后立刻生效；
 * - **无头端**（`--headless-acp`）：环境变量与 `bridge-config.json` 都未指定时注入 `acp`，
 *   保证「无头独立启动即 ACP」的既有语义；两处任一显式配置（含显式 `safe`）则一律尊重。
 *
 * 注意：缺省模式改为 `acp` **不改变本函数的返回值契约**——桌面端返回空串
 * 依旧表示「绝不注入」，与缺省值是否为 `acp` 无关；这正是 UI 热切换能持续把
 * 人类的选择干净写回 `bridge-config.json` 的前提。
 *
 * 关键红线（P0）：**`bridge-config.json` 里已有持久化配置时绝不注入环境变量**。
 * 否则「UI 切到 ACP → 点重启服务」会把配置值写进子进程环境，Server Plugin 随即判定
 * `lockedByEnv: true`，模式切换按钮被永久锁死，热切换彻底失效。持久化配置必须交回
 * Server Plugin 自己读盘解析（它本来就是配置的第一现场）。
 *
 * @returns 需要注入的值；空串表示**绝不注入**（交给 Server Plugin 自己解析）。
 */
export function resolveChildEngineModeEnv(input: {
  env?: NodeJS.ProcessEnv;
  config?: unknown;
  headlessAcp?: boolean;
}): LauncherEngineMode | '' {
  // 第 1 级：宿主显式环境变量永远透传（尊重人类 / 容器编排的显式覆盖）。
  const fromEnv = normalizeEngineMode(input.env?.[ENGINE_MODE_ENV_KEY]);
  if (fromEnv) return fromEnv;
  // 第 2 级：`bridge-config.json` 已有持久化配置 → **绝不注入**，交给 Server Plugin 读盘。
  const config = input.config;
  const fromConfig =
    config && typeof config === 'object' && !Array.isArray(config)
      ? normalizeEngineMode((config as Record<string, unknown>).engineMode)
      : '';
  if (fromConfig) return '';
  // 第 3 级：两级都未指定时，仅无头独立启动才补齐 `acp`。
  return input.headlessAcp === true ? 'acp' : '';
}

/**
 * 只读解析 `bridge-config.json` 原始对象（缺文件 / 坏 JSON 一律 `null`）。
 *
 * 绝不写盘、绝不打印任何字段值；调用方只取 `engineMode` 这类白名单字段。
 */
export function readBridgeConfigFile(dataDir: string): Record<string, unknown> | null {
  if (!dataDir) return null;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'bridge-config.json'), 'utf8'),
    );
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 归一化监听地址：只接受合法 IPv4 / IPv6 字面量的极简形状，其余返回空串。 */
export function normalizeStListenHost(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value || value.length > 64) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) {
    return value
      .split('.')
      .every((part) => Number(part) >= 0 && Number(part) <= 255)
      ? value
      : '';
  }
  // 仅接受 ::1 / :: 两个明确的 IPv6 字面量，绝不解析域名（防止 hosts 改写）。
  return value === '::1' || value === '::' ? value : '';
}

/** 端口合法性：1..65535 的整数。 */
export function normalizeLauncherPort(raw: unknown): number {
  const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 0;
}

/**
 * 解析 SillyTavern 的**首选起始端口**（纯函数，零副作用）。
 *
 * 严格优先级（高 → 低）：
 * 1. 命令行 `--port <n>`（仅接受 1..65535 整数，`0` / 非数字一律视同未指定）；
 * 2. `bridge-config.json` 的 `stPort`（同为合法整数才生效）；
 * 3. {@link PREFERRED_ST_PORT}（`18765`，桌面端与无头端的统一缺省）。
 *
 * 返回值只是「**起点**」：真正监听前还会交给 `findAvailableStPort` 探测，
 * 空闲则精准使用该端口，被占用才顺延——桌面端不传 `--port` 且未配置 `stPort`
 * 时返回值仍是 `18765`，行为 100% 兼容不变。
 *
 * 红线：本函数绝不读盘以外的副作用、绝不监听端口、绝不打印任何字段值。
 */
export function resolvePreferredStPort(input: {
  /** 命令行 `--port` 的解析结果（`0` 表示未指定或因非法被丢弃）。 */
  cliPort?: unknown;
  /** `bridge-config.json` 的原始对象（缺失 / 损坏时传 `null` 即可）。 */
  config?: unknown;
  /** 缺省起始端口（仅供单测注入，生产恒为 `PREFERRED_ST_PORT`）。 */
  fallback?: unknown;
}): number {
  const fromCli = normalizeLauncherPort(input?.cliPort);
  if (fromCli > 0) return fromCli;
  const config = input?.config;
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const fromConfig = normalizeLauncherPort(
      (config as Record<string, unknown>).stPort,
    );
    if (fromConfig > 0) return fromConfig;
  }
  return normalizeLauncherPort(input?.fallback) || PREFERRED_ST_PORT;
}

/** CLI 参数解析结果（生产直接消费，单测逐字段断言）。 */
export interface LauncherCliFlags {
  /** 是否启用无头独立启动（`--headless-acp` 或环境变量 `=1`）。 */
  headlessAcp: boolean;
  /** 只安装 SillyTavern 并打印 JSON，绝不拉起服务（`--install-only`）。 */
  installOnly: boolean;
  /** SillyTavern 监听地址（缺省 `127.0.0.1`）。 */
  stHost: string;
  /** SillyTavern 监听端口（0 表示自动挑选空闲端口）。 */
  stPort: number;
  /** 用户是否显式要求局域网监听（`0.0.0.0` / `::`）。 */
  lanExposed: boolean;
  /** 是否由 CLI `--host` 或环境变量 `AGY_TAVERN_ST_HOST` 显式指定监听地址。 */
  explicitHost?: boolean;
  /** Launcher 自身壳页监听端口（0 表示交由宿主注入 / 系统分配）。 */
  launcherPort: number;
  /** 无法识别或取值非法时的中性提示（空串表示无警告）。 */
  warning: string;
}

const LAUNCHER_PORT_ENV_KEYS = [
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'LAUNCHER_PORT',
  'AGY_TAVERN_LAUNCHER_PORT',
] as const;

/**
 * 解析 Launcher CLI 参数与环境变量（**纯函数，零副作用**）。
 *
 * 红线：本函数绝不读 stdin、绝不写盘、绝不拉起任何子进程、绝不监听端口，
 * 供隔离单测直接以任意 `argv` / `env` 组合调用。
 */
export function parseLauncherCliFlags(
  argv: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): LauncherCliFlags {
  const args = Array.isArray(argv) ? argv.map((item) => String(item)) : [];
  const warnings: string[] = [];

  let headlessAcp = false;
  let installOnly = false;
  let stHost = '';
  let stPortText = '';
  let launcherPortText = '';

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === HEADLESS_ACP_FLAG) {
      headlessAcp = true;
      continue;
    }
    if (arg === '--install-only') {
      installOnly = true;
      continue;
    }
    // 支持 `--host 0.0.0.0` 与 `--host=0.0.0.0` 两种形态。
    const inline = /^--([a-z-]+)=(.+)$/.exec(arg);
    const name = inline ? (inline[1] ?? '') : arg.replace(/^--/, '');
    const takesValue = name === 'host' || name === 'port' || name === 'launcher-port';
    if (!takesValue) continue;
    const value =
      inline?.[2] ?? (args[index + 1] && !args[index + 1]!.startsWith('--')
        ? String(args[(index += 1)] ?? '')
        : '');
    if (name === 'host') stHost = value;
    else if (name === 'port') stPortText = value;
    else launcherPortText = value;
  }

  // 环境变量兜底：CLI 显式传参永远优先于环境变量。
  if (!headlessAcp) {
    headlessAcp = String(env?.[HEADLESS_ACP_ENV_KEY] ?? '').trim() === '1';
  }
  if (!stHost) stHost = String(env?.[ST_HOST_ENV_KEY] ?? '').trim();
  if (!launcherPortText) {
    for (const key of LAUNCHER_PORT_ENV_KEYS) {
      const candidate = String(env?.[key] ?? '').trim();
      if (candidate) {
        launcherPortText = candidate;
        break;
      }
    }
  }

  const normalizedHost = stHost ? normalizeStListenHost(stHost) : '';
  if (stHost && !normalizedHost) {
    // 红线：警告只声明「非法 + 回落结果」，绝不回显用户输入原文（可能是粘贴的凭据）。
    warnings.push(
      `--host 取值非法（仅接受 IPv4 / IPv6 字面量），已回落 ${DEFAULT_ST_LISTEN_HOST}。`,
    );
  }

  const stPort = normalizeLauncherPort(stPortText);
  if (stPortText && stPort <= 0) {
    warnings.push('--port 取值非法（需 1..65535），已改为自动挑选空闲端口。');
  }

  const launcherPort = normalizeLauncherPort(launcherPortText);
  if (launcherPortText && launcherPort <= 0) {
    warnings.push('Launcher 壳页端口取值非法，已交由系统分配。');
  }

  const host = normalizedHost || DEFAULT_ST_LISTEN_HOST;
  return {
    headlessAcp,
    installOnly,
    stHost: host,
    stPort,
    lanExposed: host === '0.0.0.0' || host === '::',
    explicitHost: Boolean(normalizedHost),
    launcherPort,
    warning: warnings.join(' '),
  };
}

function buildChildEnv(tavernDataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ENV_KEYS_TO_DROP.has(key)) continue;
    if (key.toUpperCase().startsWith('ANTIGRAVITY_')) continue;
    if (key.startsWith('AGY_TAVERN_')) continue;
    env[key] = value;
  }
  env.AGY_TAVERN_PLUGIN_DATA = pluginDataDir;
  env.AGY_TAVERN_BRIDGE_SECRET = bridgeSecret;
  env.AGY_TAVERN_ST_PORT = String(stPort);
  env.AGY_TAVERN_ST_DATA_DIR = tavernDataDir;
  // 无头独立启动没有宿主注入的 sidecar 端口：显式给出本机壳页端口，
  // 否则 Server Plugin 的对话标题读写端点会退化为不可用。
  if (headlessAcp && headlessLauncherPort > 0) sidecarPort = headlessLauncherPort;
  // 本机回环代理端口：SillyTavern 插件据此调用官方对话标题读写端点，
  // 从而完全不需要接触 `ANTIGRAVITY_CSRF_TOKEN`（继续被上面的过滤剔除）。
  if (sidecarPort > 0) env.AGY_TAVERN_LAUNCHER_PORT = String(sidecarPort);
  return env;
}

/* ------------------------------------------------------------------ *
 * 等待 SillyTavern 就绪
 * ------------------------------------------------------------------ */

function httpGetStatus(url: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve) => {
    const request = http.get(url, { timeout: timeoutMs }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode ?? 0));
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(0);
    });
    request.on('error', () => resolve(0));
  });
}

async function waitForStReady(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const url = `http://${LOOPBACK_HOST}:${port}/version`;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    if (stChild && stChild.exitCode !== null) return false;
    const code = await httpGetStatus(url, 3000);
    if (code === 200) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * SillyTavern 启动 / 重启
 * ------------------------------------------------------------------ */

/**
 * 生成 SillyTavern 的监听地址 CLI 覆盖参数（**纯函数**）。
 *
 * 设计取舍：
 * - `config.yaml` 的 `listen: true` + `listenAddress.ipv4: 0.0.0.0` 是既定的
 *   局域网零配置契约（既有单测硬断言），绝不擅自改写；
 * - 但**无头独立启动**时，缺省必须严格回环 `127.0.0.1`（任务书安全缺省），
 *   只有人类显式 `--host 0.0.0.0` / `AGY_TAVERN_ST_HOST=0.0.0.0` 才放开局域网。
 *   因此无头模式下用官方 CLI 参数覆盖 config.yaml，桌面端绝不追加这些参数。
 *
 * 三个参数均为 SillyTavern 官方 `CommandLineParser` 声明过的选项，零魔改。
 */
export function buildStListenArgs(input: {
  headless: boolean;
  host: string;
  lanExposed: boolean;
  /** 是否显式配置了监听地址（桌面端仅在显式指定 `stHost` 时追加覆盖参数，否则交由 `config.yaml` 决定）。 */
  explicitHost?: boolean;
}): string[] {
  if (!input?.headless && input?.explicitHost !== true) return [];
  const host = normalizeStListenHost(input.host) || DEFAULT_ST_LISTEN_HOST;
  // 非法 / 未规范化地址一律按严格回环处理，绝不把任意字符串透传给子进程参数。
  const lanExposed = input.lanExposed === true && (host === '0.0.0.0' || host === '::');
  if (host === '::') {
    return ['--listen', 'true', '--listenAddressIPv6', '::'];
  }
  if (lanExposed && host === '0.0.0.0') {
    return ['--listen', 'true', '--listenAddressIPv4', '0.0.0.0'];
  }
  return ['--listen', 'false', '--listenAddressIPv4', '127.0.0.1'];
}

function startSillyTavern(stDir: string, tavernDataDir: string, nodePath: string): void {
  // 热重启复用同一组启动参数（端口 / 密钥绝不变更）。
  stRuntime = { stDir, tavernDataDir, nodePath };
  const serverEntry = getStServerEntry(pluginDataDir);
  const args = [
    serverEntry,
    '--configPath',
    configPath,
    '--dataRoot',
    tavernDataDir,
    '--port',
    String(stPort),
    ...buildStListenArgs({
      headless: headlessAcp,
      host: stListenHost,
      lanExposed: stListenLanExposed,
      explicitHost: stListenHostExplicit,
    }),
  ];

  // 引擎模式注入（刻意放在 `buildChildEnv` 之外，保持该函数「只做宿主隔离过滤」的既有契约）。
  //
  // 关键设计：**桌面端绝不主动写死** `AGY_TAVERN_ENGINE_MODE`。
  // Server Plugin 自己读 `bridge-config.json` 的 `engineMode`，于是人类在酒馆 UI 里
  // 点状态栏热切换 `safe` ↔ `acp` 后，重启服务立刻生效，不会被启动时的旧环境变量锁死。
  // 只做两件事：
  // 1. 宿主**原本就显式设置**了合法 `AGY_TAVERN_ENGINE_MODE` → 原样透传（尊重显式覆盖）；
  // 2. 无头 `--headless-acp` 且环境变量与配置都未指定 → 补齐 `acp`（无头即 ACP）。
  const childEnv = buildChildEnv(tavernDataDir);
  const engineModeOverride = resolveChildEngineModeEnv({
    env: process.env,
    config: readBridgeConfigFile(pluginDataDir),
    headlessAcp,
  });
  if (engineModeOverride) childEnv[ENGINE_MODE_ENV_KEY] = engineModeOverride;

  log(`启动 SillyTavern：${nodePath} ${args.join(' ')}`);
  const child = spawn(nodePath, args, {
    cwd: stDir,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  stChild = child;

  const forward = (tag: string) => (chunk: Buffer) => {
    const text = chunk.toString('utf8').replace(/\s+$/, '');
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) logStream?.write(`[${new Date().toISOString()}] [st:${tag}] ${line}\n`);
    }
  };
  child.stdout?.on('data', forward('out'));
  child.stderr?.on('data', forward('err'));

  child.on('error', (error) => {
    log(`SillyTavern 子进程启动失败：${error.message}`);
    status.state = 'error';
    status.message = `SillyTavern 启动失败：${error.message}`;
    status.stReady = false;
  });

  child.on('exit', (code, signal) => {
    log(`SillyTavern 子进程退出：code=${String(code)} signal=${String(signal)}`);
    // 只有当前子进程才是 stChild：热重启期间旧进程的 exit 可能晚于新进程赋值。
    if (stChild === child) stChild = null;
    if (shuttingDown) return;
    // 主动热重启：由 performStReload 统一接管状态与重启，绝不触发崩溃看门狗重复拉起。
    if (reloadingSt) return;
    status.stReady = false;

    if (status.state === 'ready' || status.state === 'starting-st') {
      if (stRestartAttempts < 3) {
        stRestartAttempts += 1;
        status.state = 'restarting';
        status.message = `SillyTavern 异常退出，正在第 ${stRestartAttempts} 次重启…`;
        setTimeout(() => {
          if (shuttingDown) return;
          // 主动热重启已接管：绝不与 reload-st 流程重复拉起第二个 SillyTavern。
          if (reloadingSt) return;
          // 已有子进程（可能由热重启刚刚拉起）时绝不再启动第二个实例。
          if (stChild) return;
          try {
            startSillyTavern(stDir, tavernDataDir, nodePath);
            status.state = 'starting-st';
            status.message = '正在等待 SillyTavern 重新就绪…';
            void markReadyWhenAvailable();
          } catch (error) {
            status.state = 'error';
            status.message = `重启失败：${error instanceof Error ? error.message : String(error)}`;
          }
        }, 1200 * stRestartAttempts);
      } else {
        status.state = 'error';
        status.message = 'SillyTavern 连续异常退出，已停止自动重启。请查看 launcher.log。';
      }
    }
  });

  writeRuntime({
    stPort,
    stProxyPort,
    sidecarPort,
    bridgeSecret,
    launcherPid: process.pid,
    stPid: child.pid ?? null,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    pluginVersion: PLUGIN_VERSION,
    stCommit: currentStCommit ?? undefined,
  });
}

let currentStCommit: string | null = null;

async function markReadyWhenAvailable(): Promise<void> {
  const ready = await waitForStReady(stPort, 180_000);
  // 主动热重启期间由 performStReload 统一管理状态，避免此处误报 error / ready。
  if (shuttingDown || reloadingSt) return;
  if (!ready) {
    if (status.state !== 'error') {
      status.state = 'error';
      status.message = 'SillyTavern 在 180 秒内未完成启动。请查看 PLUGIN_DATA/launcher.log。';
    }
    return;
  }
  status.state = 'ready';
  status.message = 'SillyTavern 已就绪。';
  status.stReady = true;
  stRestartAttempts = 0;
  log(`SillyTavern 已就绪：http://${LOOPBACK_HOST}:${stPort}/`);
  // 启动竞态兜底：ST 刚就绪时强制补发一次宿主当前活跃会话。
  if (hasObservedConversation) {
    notifyBridgeActiveConversation(lastObservedConversationId, true, 'navigation');
  }
}

/* ------------------------------------------------------------------ *
 * 活跃会话转发：`GET /?conversationId=` → ST Bridge Server Plugin
 * ------------------------------------------------------------------ */

const ACTIVE_CONVERSATION_PATH = '/api/plugins/agy-tavern-bridge/active-conversation';
const BRIDGE_HEALTH_PATH = '/api/plugins/agy-tavern-bridge/health';
const ACTIVE_CONVERSATION_TIMEOUT_MS = 2_000;

/**
 * 把宿主当前活跃会话转发给 ST 插件。
 *
 * 安全边界：fire-and-forget，绝不抛异常影响 `GET /` 响应；日志只输出 cid 前 8 位，
 * 绝不记录 `bridgeSecret` / `token` / 完整 body。
 */
function notifyBridgeActiveConversation(
  conversationId: string,
  force = false,
  reason: 'navigation' | 'leaving' | 'entering' = 'navigation',
  options: { focused?: boolean } = {},
): void {
  const value = typeof conversationId === 'string' ? conversationId : '';
  // 上游目标与 `/prepare` / `/hook-error` 同源：本地托管走回环，远端纯代理走远端。
  const target = resolveBridgeUpstreamTarget();
  if (!target) return;
  // 相同会话只在“刚就绪补发”时重复上报，避免静态请求刷屏。
  if (!force && value === lastReportedConversationId) return;
  if (value === pendingConversationId) return;

  latestNotifyConversationId = value;
  const secret = bridgeSecret;
  pendingConversationId = value;
  // `focused` 仅由真实壳页信号携带；导航 / 离开绝不伪造焦点标记。
  const focused =
    typeof options.focused === 'boolean' ? options.focused : undefined;
  const body = Buffer.from(
    JSON.stringify(
      focused === undefined
        ? { conversationId: value, reason }
        : { conversationId: value, reason, focused },
    ),
    'utf8',
  );

  let finished = false;
  const settle = (): void => {
    if (finished) return;
    finished = true;
    if (pendingConversationId === value) pendingConversationId = null;
  };

  try {
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(
      {
        host: target.hostname,
        port: target.port,
        method: 'POST',
        path: ACTIVE_CONVERSATION_PATH,
        timeout: ACTIVE_CONVERSATION_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret}`,
          'Content-Length': body.length,
        },
      },
      (response) => {
        response.resume();
        response.on('end', () => {
          settle();
          const code = response.statusCode ?? 0;
          if (code === 200) {
            // 只允许最新目标写入去重状态：离开信号后迟到的旧会话响应绝不覆盖。
            if (latestNotifyConversationId === value) {
              lastReportedConversationId = value;
            }
            return;
          }
          log(
            `[active-conversation] 上报被拒绝：HTTP ${code}（cid=${redactConversationId(value)}）`,
          );
        });
        response.on('error', settle);
      },
    );

    request.on('timeout', () => {
      if (finished) return;
      log(
        `[active-conversation] 上报超时（cid=${redactConversationId(value)}）`,
      );
      settle();
      request.destroy();
    });
    request.on('error', (error) => {
      if (finished) return;
      settle();
      const reason =
        (error as NodeJS.ErrnoException).code || error.name || 'network_error';
      log(
        `[active-conversation] 上报失败：${reason}（cid=${redactConversationId(value)}）`,
      );
    });
    request.end(body);
  } catch (error) {
    settle();
    log(
      `[active-conversation] 上报异常：${
        error instanceof Error ? error.message : String(error)
      }（cid=${redactConversationId(value)}）`,
    );
  }
}

/* ------------------------------------------------------------------ *
 * 回环切换信号：`POST /_launcher/leaving` / `POST /_launcher/entering`
 * ------------------------------------------------------------------ */

/** 切换信号请求体上限：4 KB（只允许 `{ cid }` / `{ conversationId }`）。 */
const SIGNAL_BODY_LIMIT = 4 * 1024;

/**
 * 同毫秒 `entering` 并发突发仲裁窗口（毫秒）。
 *
 * Electron 窗口恢复聚焦时会把内存中保活的旧壳页与当前壳页同时唤醒，
 * 两者相隔 1 毫秒各发一次 `entering`；人类绝不可能在 40ms 内连续切两个会话，
 * 因此窗口内收到的多个不同 cid 必须合并成唯一胜出者后再转发。
 */
const ENTERING_BURST_WINDOW_MS = 40;

/** 当前生效的突发仲裁窗口；生产恒为 40ms，单测可精确覆盖。 */
let enteringBurstWindowMs = ENTERING_BURST_WINDOW_MS;

/** 最近一次 `leaving` 的会话（仲裁无焦点突发时的兜底依据）。 */
let lastLeftConversationId = '';
let lastLeftAt = 0;

/**
 * 「最近离开会话」的可信窗口（毫秒）。
 *
 * 离开后用户可能停留很久才切回窗口，因此不能只认几毫秒；真正的失效信号是
 * 新的 `GET /?conversationId=`（导航）到达，那一步会立刻清空该记录。
 */
const LAST_LEFT_TRUST_WINDOW_MS = 5 * 60 * 1000;

/** 尚未到期的 `entering` 缓冲；新导航 / 离开信号必须能立刻取消它。 */
interface PendingEnteringBurst {
  timer: NodeJS.Timeout;
  /** cid -> 该 cid 在本次突发中的信号信息（后到者覆盖聚焦标记）。 */
  signals: Map<string, { focused?: boolean; at: number; order: number }>;
}

let pendingEnteringBurst: PendingEnteringBurst | null = null;

/**
 * 合并仲裁同一窗口内的并发 `entering` 信号。
 *
 * 纯函数（零副作用），只负责选出唯一胜出者：
 * 1. 恰好一个 `focused === true` → 选它；
 * 2. 否则包含最近离开的会话 → 选它（丢弃后台保活的幽灵旧会话）；
 * 3. 否则取最后到达者。
 */
export function resolveEnteringBurstWinner(input: {
  conversationIds: string[];
  focused?: Record<string, boolean | undefined>;
  arrivals?: Record<string, number>;
  lastLeftConversationId?: string;
  lastLeftAt?: number;
  now?: number;
  lastLeftWindowMs?: number;
}): string {
  const ids: string[] = [];
  for (const raw of input.conversationIds ?? []) {
    const cid = String(raw ?? '').trim();
    if (cid && !ids.includes(cid)) ids.push(cid);
  }
  if (ids.length === 0) return '';
  if (ids.length === 1) return ids[0]!;

  const focusedFlag = (cid: string): boolean => input.focused?.[cid] === true;
  const arrivalOf = (cid: string): number => {
    const value = Number(input.arrivals?.[cid]);
    return Number.isFinite(value) ? value : 0;
  };

  const focusedIds = ids.filter((cid) => focusedFlag(cid));
  if (focusedIds.length === 1) return focusedIds[0]!;

  const pool = focusedIds.length > 0 ? focusedIds : ids;
  const lastLeft = String(input.lastLeftConversationId ?? '').trim();
  const lastLeftAt = Number(input.lastLeftAt ?? 0);
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const lastLeftWindowMs = Number.isFinite(Number(input.lastLeftWindowMs))
    ? Number(input.lastLeftWindowMs)
    : LAST_LEFT_TRUST_WINDOW_MS;
  if (
    lastLeft &&
    pool.includes(lastLeft) &&
    Number.isFinite(lastLeftAt) &&
    lastLeftAt > 0 &&
    now - lastLeftAt >= 0 &&
    now - lastLeftAt <= lastLeftWindowMs
  ) {
    return lastLeft;
  }

  let winner = pool[0]!;
  for (const cid of pool) {
    if (arrivalOf(cid) >= arrivalOf(winner)) winner = cid;
  }
  return winner;
}

/** 取消尚未到期的 `entering` 缓冲（导航 / 离开信号必须先调用它）。 */
function cancelPendingEnteringBurst(): void {
  if (!pendingEnteringBurst) return;
  try {
    clearTimeout(pendingEnteringBurst.timer);
  } catch {
    // 计时器可能已到期。
  }
  pendingEnteringBurst = null;
}

/** 从 query `?cid=` 或小体积 JSON body 提取会话 ID（已 trim）。 */
function extractSignalConversationId(
  rawUrl: string | undefined,
  bodyText: string,
): string {
  try {
    const url = new URL(rawUrl || '/', `http://${LOOPBACK_HOST}`);
    const fromQuery = (url.searchParams.get('cid') ?? '').trim();
    if (fromQuery) return fromQuery;
  } catch {
    // 解析失败时继续尝试 body。
  }
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    return String(parsed.cid ?? parsed.conversationId ?? '').trim();
  } catch {
    return '';
  }
}

/** 读取切换信号的小体积 body；超限按空 body 处理，绝不信任 content-length。 */
function readSignalBody(
  req: http.IncomingMessage,
  onDone: (bodyText: string) => void,
): void {
  let total = 0;
  let tooLarge = false;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    if (tooLarge) return;
    total += chunk.length;
    if (total > SIGNAL_BODY_LIMIT) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => onDone(tooLarge ? '' : Buffer.concat(chunks).toString('utf8')));
  req.on('error', () => onDone(''));
}

/** 切换信号统一返回 204：sendBeacon 不需要可读响应体。 */
function sendSignalAccepted(res: http.ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

/**
 * 接受一次离开信号：立刻取消缓冲中的 `entering`，绝不让过期信号迟到覆写。
 *
 * 返回是否接受本次离开（与既有 `shouldAcceptLeavingConversation` 判定一致）。
 */
function acceptLeavingSignal(leavingCid: string): boolean {
  cancelPendingEnteringBurst();
  return shouldAcceptLeavingConversation(leavingCid, lastObservedConversationId);
}

/**
 * 处理壳页 `pagehide`（真正的文档卸载）发出的离开信号。
 *
 * 只有卸载才代表离开：窗口被遮挡 / 最小化 / 内置面板隐藏虽然同样会触发
 * `visibilitychange(hidden)`，但会话并没有切换，因此壳页不再为此发送 leaving。
 *
 * 安全边界：仅接受回环请求；绝不记录 token / secret / 完整 body；
 * 无论是否接受都返回 204。
 */
function handleLeaving(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/leaving] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }

  if (req.method !== 'POST' && req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const finish = (bodyText: string): void => {
    const leavingCid = extractSignalConversationId(req.url, bodyText);
    if (acceptLeavingSignal(leavingCid)) {
      // 与新的 `GET /?conversationId=` 完全一致：立刻清空观察值。
      lastObservedConversationId = '';
      hasObservedConversation = true;
      // 同步清空去重状态：切回原会话必须能立刻重新上报，绝不被吞掉。
      lastReportedConversationId = '';
      lastLeftConversationId = leavingCid;
      lastLeftAt = Date.now();
      log(
        `active-conversation leaving cid=${redactConversationId(leavingCid)} stReady=${status.stReady}`,
      );
      notifyBridgeActiveConversation('', true, 'leaving');
    }
    sendSignalAccepted(res);
  };

  if (req.method === 'GET') {
    req.resume();
    finish('');
    return;
  }
  readSignalBody(req, finish);
}

/** 从 query `?focused=1` / `?focused=0` 或 JSON body `{ focused }` 提取焦点标记。 */
export function extractSignalFocused(
  rawUrl: string | undefined,
  bodyText: string,
): boolean | undefined {
  const parseFlag = (value: unknown): boolean | undefined => {
    if (value === true || value === false) return value;
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;
    const raw = String(value).trim().toLowerCase();
    if (!raw) return undefined;
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return undefined;
  };
  try {
    const url = new URL(rawUrl || '/', `http://${LOOPBACK_HOST}`);
    const fromQuery = parseFlag(url.searchParams.get('focused'));
    if (fromQuery !== undefined) return fromQuery;
  } catch {
    // 解析失败时继续尝试 body。
  }
  if (!bodyText) return undefined;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parseFlag(parsed.focused);
  } catch {
    return undefined;
  }
}

/**
 * 把一次 `entering` 放进 40ms 突发仲裁窗口。
 *
 * 同一窗口内的多个不同 cid 只转发唯一胜出者；单个信号在窗口到期后按原逻辑
 * 立刻转发（多等 40ms，绝不改变既有语义）。缓冲计时器必须允许被
 * `leaving` / `GET /?conversationId=` 立刻取消。
 */
function scheduleEnteringBurst(
  enteringCid: string,
  focused: boolean | undefined,
): void {
  const previous = pendingEnteringBurst;
  if (previous) {
    const existing = previous.signals.get(enteringCid);
    previous.signals.set(enteringCid, {
      // 同一 cid 多次到达：只要任一次明确聚焦即视为聚焦。
      focused:
        existing?.focused === true || focused === true ? true : focused,
      at: Date.now(),
      order: existing ? existing.order : previous.signals.size,
    });
    return;
  }

  const signals = new Map<
    string,
    { focused?: boolean; at: number; order: number }
  >();
  signals.set(enteringCid, {
    focused: focused === true ? true : focused,
    at: Date.now(),
    order: 0,
  });
  const burst: PendingEnteringBurst = {
    signals,
    timer: setTimeout(() => {
      // 只处理仍属于本次批次的突发：期间被取消或被新批次替换则必须丢弃。
      if (pendingEnteringBurst !== burst) return;
      pendingEnteringBurst = null;
      flushEnteringBurst(burst);
    }, enteringBurstWindowMs),
  };
  pendingEnteringBurst = burst;
}

/** 窗口到期后合并仲裁并向 Bridge 转发唯一胜出者。 */
function flushEnteringBurst(burst: PendingEnteringBurst): void {
  const cids = [...burst.signals.keys()];
  if (cids.length === 0) return;
  const focusedMap: Record<string, boolean | undefined> = {};
  const arrivals: Record<string, number> = {};
  for (const [cid, info] of burst.signals) {
    focusedMap[cid] = info.focused;
    arrivals[cid] = info.at + info.order / 1000;
  }
  const winner =
    cids.length === 1
      ? cids[0]!
      : resolveEnteringBurstWinner({
          conversationIds: cids,
          focused: focusedMap,
          arrivals,
          lastLeftConversationId,
          lastLeftAt,
          now: Date.now(),
        });
  if (!winner) return;

  const dropped = cids.filter((cid) => cid !== winner);
  if (dropped.length > 0) {
    const reason =
      lastLeftConversationId === winner
        ? 'last_left'
        : focusedMap[winner] === true
          ? 'focused'
          : 'last_arrival';
    log(
      `active-conversation entering burst resolved winner=${redactConversationId(
        winner,
      )} dropped=${dropped
        .map((cid) => redactConversationId(cid))
        .join(',')} reason=${reason} focused=${focusedMap[winner] === true}`,
    );
  }

  if (
    lastObservedConversationId === winner &&
    lastReportedConversationId === winner
  ) {
    return;
  }
  lastObservedConversationId = winner;
  hasObservedConversation = true;
  log(
    `active-conversation entering cid=${redactConversationId(winner)} stReady=${status.stReady}`,
  );
  notifyBridgeActiveConversation(winner, true, 'entering', {
    focused: focusedMap[winner],
  });
}

/**
 * 处理壳页 `pageshow` / `visibilitychange(visible)` / `focus` 发出的切回信号。
 *
 * 宿主复用缓存 iframe 时不一定重新请求 `GET /?conversationId=`，因此只要会话
 * 发生切换就强制补报一次 entering，绝不让 Bridge 停留在 leaving 空窗期。
 * 窗口恢复聚焦时后台保活壳页会与前台壳页相隔 1ms 并发上报，因此必须经
 * 40ms 突发仲裁，只转发唯一胜出者。
 */
function handleEntering(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/entering] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }

  if (req.method !== 'POST' && req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  const finish = (bodyText: string): void => {
    const enteringCid = extractSignalConversationId(req.url, bodyText);
    if (
      enteringCid &&
      (lastObservedConversationId !== enteringCid ||
        lastReportedConversationId !== enteringCid)
    ) {
      scheduleEnteringBurst(
        enteringCid,
        extractSignalFocused(req.url, bodyText),
      );
    }
    sendSignalAccepted(res);
  };

  if (req.method === 'GET') {
    req.resume();
    finish('');
    return;
  }
  readSignalBody(req, finish);
}

/* ------------------------------------------------------------------ *
 * 回环管理端点：`POST /_launcher/reload-st`（本地热部署专用）
 * ------------------------------------------------------------------ */

interface ReloadStResult {
  ok: boolean;
  stPort?: number;
  stPid?: number | null;
  restartedAt?: string;
  restartMs?: number;
  error?: string;
}

const ST_RELOAD_READY_TIMEOUT_MS = 25_000;
const ST_RELOAD_STOP_TIMEOUT_MS = 3_000;
const ST_RELOAD_FORCE_STOP_TIMEOUT_MS = 2_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 优雅终止 Launcher 亲手 spawn 的子进程；超时后才精准强制终止该进程树。 */
async function stopStChild(
  child: ReturnType<typeof spawn> | null,
  timeoutMs: number,
): Promise<boolean> {
  if (!child || child.exitCode !== null || !child.pid) return true;

  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  try {
    child.kill('SIGTERM');
  } catch {
    // 进程可能已退出。
  }

  await Promise.race([exited, delay(timeoutMs)]);
  if (child.exitCode !== null || child.signalCode !== null) return true;

  log(`SillyTavern 未在 ${timeoutMs}ms 内优雅退出，正在精准终止该子进程…`);
  killChildTree(child);
  await Promise.race([exited, delay(ST_RELOAD_FORCE_STOP_TIMEOUT_MS)]);
  return child.exitCode !== null || child.signalCode !== null;
}

/** 热重启就绪探测：优先 Bridge health，回退官方 `/version`（版本先就绪时给插件 3 秒挂载窗口）。 */
async function waitForStReloadReady(
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let versionReadySince = 0;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    // 新子进程若已退出（exit 监听因 reloadingSt 不触发看门狗），立即失败。
    if (!stChild || stChild.exitCode !== null) return false;
    const health = await httpGetStatus(
      `http://${LOOPBACK_HOST}:${port}${BRIDGE_HEALTH_PATH}`,
      2_000,
    );
    if (health === 200) return true;
    const version = await httpGetStatus(
      `http://${LOOPBACK_HOST}:${port}/version`,
      2_000,
    );
    if (version === 200) {
      if (!versionReadySince) versionReadySince = Date.now();
      if (Date.now() - versionReadySince >= 3_000) return true;
    } else {
      versionReadySince = 0;
    }
    await delay(300);
  }
  return false;
}

/**
 * 执行一次孤立的热重启。
 *
 * 端口与密钥完全复用当前内存值，绝不重新选择端口或生成新 `bridgeSecret`；
 * `reloadingSt` 在终止旧进程之前置位，确保 `exit` 监听不会触发崩溃看门狗。
 */
async function performStReload(): Promise<ReloadStResult> {
  const startedAt = Date.now();
  const runtime = stRuntime;
  if (!runtime) {
    return { ok: false, error: 'st_runtime_unavailable' };
  }

  // 读取重启前 runtime.json 的 startedAt，热重启只更新 stPid / updatedAt，其余字段保持不变。
  let previousStartedAt = new Date().toISOString();
  try {
    const parsed = JSON.parse(
      fs.readFileSync(runtimeJsonPath, 'utf8'),
    ) as Partial<RuntimeInfo>;
    if (typeof parsed.startedAt === 'string' && parsed.startedAt) {
      previousStartedAt = parsed.startedAt;
    }
  } catch {
    // runtime.json 缺失时使用当前时刻。
  }

  // 先把刚部署的最新 Bridge 资产同步到官方扩展点，再重启加载。
  try {
    syncBridgeAssetsFor(runtime.stDir, runtime.tavernDataDir);
  } catch (error) {
    log(
      `热重启前同步 Bridge 资产失败（继续重启以尽量恢复）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  reloadingSt = true;
  status.state = 'restarting';
  status.message = '正在热重启 SillyTavern 以加载新版插件…';
  status.stReady = false;

  try {
    const previous = stChild;
    const stopped = await stopStChild(previous, ST_RELOAD_STOP_TIMEOUT_MS);
    if (!stopped) {
      status.state = 'error';
      status.message = '无法终止旧的 SillyTavern 子进程，热重启已取消。';
      return { ok: false, error: 'st_stop_timeout' };
    }
    if (shuttingDown) return { ok: false, error: 'shutting_down' };

    // 确保旧监听端口已释放，再复用同一 stPort 拉起新进程。
    if (!(await waitForPortClosed(stPort, 3_000))) {
      log(`热重启：端口 ${stPort} 尚未释放，仍尝试重新拉起 SillyTavern。`);
    }

    // 热重启前重读 bridge-config.json 中的 stHost，确保控制台切换局域网访问后立即生效。
    const latestBridgeConfig = readBridgeConfigFile(pluginDataDir);
    const latestConfigHost = normalizeStListenHost(latestBridgeConfig?.stHost);
    if (latestConfigHost) {
      stListenHost = latestConfigHost;
      stListenLanExposed = latestConfigHost === '0.0.0.0' || latestConfigHost === '::';
      stListenHostExplicit = true;
    }

    startSillyTavern(runtime.stDir, runtime.tavernDataDir, runtime.nodePath);
    status.state = 'starting-st';
    status.message = '热重启中，正在等待 SillyTavern 就绪…';

    const ready = await waitForStReloadReady(stPort, ST_RELOAD_READY_TIMEOUT_MS);
    if (!ready) {
      status.state = 'error';
      status.message = '热重启后 SillyTavern 未在 25 秒内就绪。请查看 PLUGIN_DATA/launcher.log。';
      return { ok: false, error: 'st_reload_timeout' };
    }

    const restartedAt = new Date().toISOString();
    const stPid = stChild?.pid ?? null;
    status.state = 'ready';
    status.message = 'SillyTavern 已就绪。';
    status.stReady = true;
    stRestartAttempts = 0;
    writeRuntime({
      stPort,
      stProxyPort,
      sidecarPort,
      bridgeSecret,
      launcherPid: process.pid,
      stPid,
      startedAt: previousStartedAt,
      updatedAt: restartedAt,
      pluginVersion: PLUGIN_VERSION,
      stCommit: currentStCommit ?? undefined,
    });
    log(
      `SillyTavern 热重启完成：stPort=${stPort} pid=${String(stPid)} 用时 ${Date.now() - startedAt}ms`,
    );
    return {
      ok: true,
      stPort,
      stPid,
      restartedAt,
      restartMs: Date.now() - startedAt,
    };
  } catch (error) {
    status.state = 'error';
    status.message = `热重启失败：${
      error instanceof Error ? error.message : String(error)
    }`;
    log(`SillyTavern 热重启失败：${status.message}`);
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    reloadingSt = false;
    // 无论成败都补发一次，消除重启竞态。
    if (hasObservedConversation) {
      notifyBridgeActiveConversation(lastObservedConversationId, true, 'navigation');
    }
  }
}

function handleReloadSt(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const respond = (statusCode: number, payload: unknown): void => {
    if (res.writableEnded || res.destroyed) return;
    try {
      sendJson(res, statusCode, payload);
    } catch {
      // 客户端可能已断开：管理端点静默容错。
    }
  };
  const forbidden = (): void => {
    respond(403, { ok: false, error: 'forbidden' });
  };

  // 仅接受回环请求（先于方法校验，非回环一律 403）。
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/reload-st] 拒绝非回环请求。');
    forbidden();
    return;
  }

  if (req.method !== 'POST') {
    respond(405, { ok: false, error: 'method_not_allowed' });
    return;
  }

  // 鉴权：严格回环 + （Bearer bridgeSecret | 宿主注入的 x-sidecar-token），
  // 让壳页可直接 `window.sidecar.fetch('/_launcher/reload-st', { method: 'POST' })`
  // 触发热重启，而无需在 DOM 暴露任何密钥。常量时间比较，绝不回显凭据。
  if (!verifyConversationTitleAuth(req)) {
    log('[_launcher/reload-st] 鉴权失败（凭据已脱敏）。');
    forbidden();
    return;
  }

  // 管理端点无请求体，直接排空以免连接悬挂。
  req.resume();

  // 远端纯代理模式：没有本机托管进程可重启，返回清晰 409 而不是 500。
  if (remoteStTarget !== null || stRuntime === null) {
    respond(409, {
      ok: false,
      error: 'remote_mode_unsupported',
      message: '当前为远端代理模式，无法重启远端酒馆服务。',
    });
    return;
  }

  const shared = reloadInFlight;
  const task = shared ?? performStReload();
  if (!shared) reloadInFlight = task;
  const clear = (): void => {
    if (reloadInFlight === task) reloadInFlight = null;
  };
  task.then(clear, clear);

  task.then(
    (result) => {
      if (result.ok) {
        respond(200, {
          ok: true,
          stPort: result.stPort ?? stPort,
          stPid: result.stPid ?? null,
          restartedAt: result.restartedAt ?? new Date().toISOString(),
        });
        return;
      }
      log(`[_launcher/reload-st] 失败：${result.error ?? 'unknown'}`);
      respond(500, { ok: false, error: result.error ?? 'reload_failed' });
    },
    () => {
      respond(500, { ok: false, error: 'reload_failed' });
    },
  );
}

async function bootstrap(): Promise<void> {
  initLog();
  log(`Launcher 启动：pid=${process.pid} cwd=${process.cwd()}`);
  log(`PLUGIN_DATA=${pluginDataDir}`);

  // 选择端口之前先回收上次宿主异常退出遗留的 SillyTavern 孤儿进程。
  // 只认 runtime.json + 精确命令行，绝不触碰 Antigravity.exe 或其它 node.exe。
  await cleanupStaleStFromRuntime();

  try {
    // Step 4：remoteStUrl 纯代理开关 —— 跳过本地安装与拉起 ST，仅保留本机壳页与净化反代。
    remoteStTarget = resolveRemoteStTarget(pluginDataDir, process.env);
    if (remoteStTarget) {
      log(`已启用 remoteStUrl 纯代理模式：上游=${remoteStTarget.origin}`);
      // 跨机必须使用远端共享密钥（环境变量 > bridge-config.json > 随机兜底），
      // 否则远端 Bridge 的常量时间校验必然 403。
      bridgeSecret = resolveRemoteBridgeSecret(pluginDataDir, process.env);
      status.state = 'starting-st';
      status.message = '正在启动远程酒馆纯代理端口…';
      await startStProxyServer(PREFERRED_ST_PORT + 1);
      status.stProxyPort = stProxyPort;
      stPort = resolveRemoteStPort(remoteStTarget);
      status.stPort = stPort;
      status.state = 'ready';
      status.stReady = true;
      status.message = `已连接远程酒馆代理：${remoteStTarget.origin}`;
      const startedAt = new Date().toISOString();
      // 纯代理模式没有本地 ST 子进程：`stPid` 恒为 null，且必须写入 `stHost`，
      // 否则 Hooks 仍会把回写打向本机旧端口。
      writeRuntime({
        stPort,
        stHost: remoteStTarget.hostname,
        stProxyPort,
        sidecarPort,
        bridgeSecret,
        launcherPid: process.pid,
        stPid: null,
        startedAt,
        updatedAt: startedAt,
        pluginVersion: PLUGIN_VERSION,
        stCommit: '',
      });
      // 与本地托管 ST 就绪逻辑对称：启动竞态兜底补发一次宿主当前活跃会话。
      if (hasObservedConversation) {
        notifyBridgeActiveConversation(lastObservedConversationId, true, 'navigation');
      }
      return;
    }

    status.state = 'installing';
    status.message = '正在检查并准备官方原版 SillyTavern…';

    const install = await ensureSillyTavernInstalled(pluginDataDir, (message) => {
      status.message = message;
      log(message);
    });
    currentStCommit = install.commitHash;
    log(`SillyTavern 目录：${install.stDir}（commit ${install.commitHash ?? 'unknown'}）`);

    // 每次启动 ST 前同步官方扩展点上的 Bridge 资产。
    syncBridgeAssetsFor(install.stDir, install.tavernDataDir);

    if (shuttingDown) return;

    status.state = 'installing';
    status.message = '正在选择本地回环端口并写入安全配置…';
    // 首选起始端口来自 `--port` / `bridge-config.json` 的 `stPort` / 缺省 18765。
    // 红线：此处**绝不**再把首选值硬编码成缺省常量，否则命令行显式指定的
    // 自定义端口会被静默覆盖回缺省 18765。
    const startingPort =
      preferredStPort > 0 ? preferredStPort : PREFERRED_ST_PORT;
    // 起点空闲则精准使用；被占用才顺延（桌面端缺省仍从 18765 起避让，语义不变）。
    stPort = await findAvailableStPort(startingPort);
    status.stPort = stPort;
    if (stPort === startingPort) {
      log(`选择的 SillyTavern 端口：${stPort}（与首选端口一致）`);
    } else {
      log(
        `首选 SillyTavern 端口 ${startingPort} 已被本机占用，` +
          `已自动避让到空闲端口 ${stPort}。`,
      );
    }

    // 第二个回环端口：plugin:// 壳页内的全屏 iframe 通过它挂载 SillyTavern。
    // 必须避开 stPort 与 sidecarPort；严格只监听 127.0.0.1。
    status.message = '正在准备 iframe 回环代理端口…';
    await startStProxyServer(stPort + 1);
    status.stProxyPort = stProxyPort;

    bridgeSecret = crypto.randomBytes(32).toString('hex');

    const patched = patchStConfig(configPath, {
      port: stPort,
      dataRoot: install.tavernDataDir,
      stDir: install.stDir,
    });
    log(
      `config.yaml ${patched.created ? '已创建' : '已更新'}（${patched.changed ? '有变更' : '无变更'}）：${configPath}`,
    );

    const toolchain = resolveSystemToolchain();
    log(`系统 Node：${toolchain.nodePath}（${toolchain.nodeVersion}）`);

    status.state = 'starting-st';
    status.message = '正在进行首次启动，等待 SillyTavern 加载…';
    startSillyTavern(install.stDir, install.tavernDataDir, toolchain.nodePath);

    await markReadyWhenAvailable();
  } catch (error) {
    if (shuttingDown) return;
    const message = error instanceof Error ? error.message : String(error);
    status.state = 'error';
    status.message = `启动失败：${message}`;
    status.stReady = false;
    log(`启动失败：${message}`);
    if (error instanceof Error && error.stack) log(error.stack);
  }
}

/* ------------------------------------------------------------------ *
 * 透明反向代理
 * ------------------------------------------------------------------ */

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * 绝不透传给 Electron `plugin://` iframe 的高危响应头（大小写不敏感）。
 *
 * `helmet` / `compression` 产生的 `x-frame-options`、COOP/COEP/CORP、
 * `origin-agent-cluster`、HSTS、CSP、`content-encoding` 与 `set-cookie`
 * 在自定义协议下会被渲染器误判，曾直接导致 Antigravity 启动闪退。
 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'cross-origin-embedder-policy',
  'origin-agent-cluster',
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
  'content-encoding',
  'set-cookie',
]);

/** 首屏诊断日志上限（覆盖首次加载的 120 条请求）。 */
const PROXY_LOG_LIMIT = 120;

/** 关键桥接/生成路径的代理日志上限（防止无限增长）。 */
const CRITICAL_PROXY_LOG_LIMIT = 500;

/** 关键桥接/生成路径：不受首屏 120 条上限限制，始终记录。 */
function isCriticalProxyPath(pathname: string): boolean {
  if (pathname.startsWith('/api/backends/chat-completions/')) return true;
  return (
    pathname.startsWith('/api/plugins/agy-tavern-bridge/') &&
    !pathname.startsWith('/api/plugins/agy-tavern-bridge/ui/heartbeat')
  );
}

/** 代理日志中的 query 脱敏：绝不把 token / secret 等敏感参数写进日志。 */
function redactProxyPath(rawUrl: string): string {
  const raw = rawUrl || '/';
  try {
    const url = new URL(raw, `http://${LOOPBACK_HOST}`);
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|key|auth|password/i.test(key)) {
        url.searchParams.set(key, '***');
      }
    }
    return `${url.pathname}${url.search}`;
  } catch {
    return raw.replace(/([?&](?:token|secret|key|auth|password)=)[^&]*/gi, '$1***');
  }
}

/**
 * 将宿主/iframe 带来的 Origin / Referer 改写为 SillyTavern 实际监听的源。
 *
 * 支持两类来源：
 * - `plugin://<host>[/path]`：取路径部分后拼到上游源；
 * - `http://127.0.0.1:<stProxyPort>[/path]`：替换源前缀，保留路径与 query。
 */
function rewriteProxyOrigin(value: string | string[] | undefined): string | string[] | undefined {
  if (!value) return value;
  if (Array.isArray(value)) return value.map(rewriteProxyOrigin) as string[];
  const upstreamOrigin = currentUpstreamOrigin();

  const pluginMatch = /^plugin:\/\/[^/?#]*(.*)$/i.exec(value);
  if (pluginMatch) {
    return upstreamOrigin + (pluginMatch[1] ?? '');
  }

  if (stProxyPort > 0) {
    const proxyOrigin = `http://${LOOPBACK_HOST}:${stProxyPort}`;
    if (value.toLowerCase().startsWith(proxyOrigin.toLowerCase())) {
      const rest = value.slice(proxyOrigin.length);
      if (rest === '' || !/^\d/.test(rest)) return upstreamOrigin + rest;
    }
  }
  return value;
}

/**
 * 将上游绝对 `Location` 重写回 iframe 代理源，避免 302 跳出代理。
 *
 * 只改写严格匹配 `http://127.0.0.1:<stPort>` 的绝对地址；相对 Location 原样保留。
 */
function rewriteProxyLocation(
  value: string | string[] | undefined,
): string | string[] | undefined {
  if (!value || stProxyPort <= 0) return value;
  if (Array.isArray(value)) return value.map(rewriteProxyLocation) as string[];
  const upstreamOrigin = currentUpstreamOrigin();
  if (value.toLowerCase().startsWith(upstreamOrigin.toLowerCase())) {
    const rest = value.slice(upstreamOrigin.length);
    if (rest === '' || !/^\d/.test(rest)) {
      return `http://${LOOPBACK_HOST}:${stProxyPort}${rest}`;
    }
  }
  return value;
}

/** SSE 代理路径判定：仅此路径需要登记进 {@link activeSseStreams}。 */
const SSE_PROXY_PATHNAME = '/api/plugins/agy-tavern-bridge/events';

/**
 * 立即销毁本机反代端口上所有活跃 SSE 代理流。
 *
 * 全局暂停（`panelPaused: true`）时调用：Electron 冻结的后台页签可能收不到
 * 同源广播，因此必须由服务端在 0ms 内掐断 ST Server Plugin 的长连接本身。
 */
function destroyAllSseStreams(): number {
  let destroyed = 0;
  for (const stream of activeSseStreams) {
    destroyed += 1;
    try {
      if (!stream.res.writableEnded) stream.res.destroy();
    } catch {
      // 已断开：静默容错。
    }
    try {
      stream.proxyReq?.destroy();
    } catch {
      // 已断开：静默容错。
    }
  }
  activeSseStreams.clear();
  return destroyed;
}

function proxyToSillyTavern(req: http.IncomingMessage, res: http.ServerResponse): void {
  const startedAt = Date.now();
  const logIndex = (proxyLogCount += 1);
  const requestPath = redactProxyPath(req.url || '/');
  let requestPathname = '/';
  try {
    requestPathname = new URL(req.url || '/', `http://${LOOPBACK_HOST}`).pathname;
  } catch {
    requestPathname = '/';
  }
  // 首屏 120 条之外，关键桥接/生成路径仍始终记录（独立上限 500 条）。
  let shouldLog = logIndex <= PROXY_LOG_LIMIT;
  if (!shouldLog && isCriticalProxyPath(requestPathname)) {
    shouldLog = criticalProxyLogCount < CRITICAL_PROXY_LOG_LIMIT;
    if (shouldLog) criticalProxyLogCount += 1;
  }
  let responseStatus = 0;
  let bytes = 0;
  let logged = false;

  const writeProxyLog = (): void => {
    if (!shouldLog || logged) return;
    logged = true;
    const statusText = responseStatus > 0 ? String(responseStatus) : 'ERROR';
    log(
      `[proxy #${logIndex}] ${req.method ?? 'GET'} ${requestPath} -> ${statusText} (${bytes} bytes, ${Date.now() - startedAt}ms)`,
    );
  };

  const headers: http.OutgoingHttpHeaders = {};

  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === 'host') continue;
    // 宿主自动注入的 Sidecar 令牌不下行给 SillyTavern（零凭证原则）。
    if (lower === 'x-sidecar-token') continue;
    // 回环上强制 identity，彻底关闭 Brotli/Gzip，避免 plugin:// 解码冲突。
    if (lower === 'accept-encoding') continue;
    if (lower === 'origin') {
      headers[key] = rewriteProxyOrigin(value);
      continue;
    }
    if (lower === 'referer') {
      headers[key] = rewriteProxyOrigin(value);
      continue;
    }
    headers[key] = value;
  }

  // 与 Launcher 其它内部请求共用同一口径的上游目标解析。
  const upstreamHost = remoteStTarget ? remoteStTarget.hostname : LOOPBACK_HOST;
  const upstreamPort = remoteStTarget ? resolveRemoteStPort(remoteStTarget) : stPort;
  const upstreamTransport = remoteStTarget?.protocol === 'https:' ? https : http;
  headers.host = remoteStTarget ? remoteStTarget.host : `${LOOPBACK_HOST}:${stPort}`;
  headers['accept-encoding'] = 'identity';

  const proxyReq = upstreamTransport.request(
    {
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url || '/',
      headers,
    },
    (proxyRes) => {
      responseStatus = proxyRes.statusCode ?? 502;

      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(proxyRes.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) continue;
        if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
        if (lower === 'location') {
          const rewrittenLocation = rewriteProxyLocation(value);
          const locationValue = Array.isArray(rewrittenLocation)
            ? rewrittenLocation[0]
            : rewrittenLocation;
          if (locationValue !== undefined) responseHeaders[lower] = locationValue;
          continue;
        }
        responseHeaders[lower] = value;
      }

      const noBody =
        responseStatus === 204 || responseStatus === 304 || req.method === 'HEAD';
      if (responseStatus === 204 || responseStatus === 304) {
        delete responseHeaders['content-length'];
      }

      const contentType = String(proxyRes.headers['content-type'] ?? '').toLowerCase();
      const isSse = contentType.includes('text/event-stream');

      res.on('finish', writeProxyLog);
      res.on('close', writeProxyLog);

      if (noBody) {
        res.writeHead(responseStatus, responseHeaders);
        res.end();
        proxyRes.resume();
        return;
      }

      proxyRes.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      proxyRes.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });

      res.writeHead(responseStatus, responseHeaders);
      if (isSse) res.flushHeaders();
      proxyRes.pipe(res);
      // SSE 长连接：登记后由全局暂停一键 destroy，绝不留后台保活连接。
      if (isSse || requestPathname === SSE_PROXY_PATHNAME) {
        const stream: ActiveSseStream = { res, proxyReq };
        activeSseStreams.add(stream);
        const drop = (): void => {
          activeSseStreams.delete(stream);
        };
        res.on('close', drop);
        res.on('finish', drop);
      }
    },
  );

  proxyReq.setNoDelay?.(true);
  proxyReq.on('socket', (socket) => {
    socket.setNoDelay(true);
  });

  proxyReq.on('error', (error) => {
    log(`代理请求失败：${error.message}（${requestPath}）`);
    responseStatus = responseStatus || 502;
    if (!res.headersSent && !res.destroyed) {
      sendJson(res, 502, {
        error: 'SillyTavern 暂时不可达',
        state: status.state,
      });
    } else {
      res.destroy();
    }
  });

  // 让浏览器断开时同步断开上游，避免 SSE 连接泄漏。
  res.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy();
    writeProxyLog();
  });

  // 零缓冲流式转发请求体（支持大 PNG 上传）。
  req.pipe(proxyReq);
}

/* ------------------------------------------------------------------ *
 * HTTP 入口
 * ------------------------------------------------------------------ */

/**
 * `GET /_launcher/status` 的唯一载荷构造。
 *
 * `unlocked` / `stProxyPort` 是外壳页「已解锁且可见时自动进入」的判据：
 * 首次启动 unlocked=false 绝不自动进入；仅人类点击过一次后才允许。
 */
function buildLauncherStatusPayload(): Record<string, unknown> {
  return {
    state: status.state,
    message: status.message,
    // 引擎模式向后兼容字段：旧版调用方忽略该字段即可，语义不变。
    engineMode: currentEngineMode(),
    headless: headlessAcp,
    stPort: status.stPort,
    stProxyPort,
    sidecarPort,
    stReady: status.stReady,
    unlocked: tavernUnlocked,
    // 全局暂停位：壳页轮询据此阻断自动进入并立刻卸载已挂载的 iframe。
    panelPaused: panelGloballyPaused,
    // 权威活跃会话：壳页据此判定自己是否仍是当前对话（唯一门控，绝不轻信 document.hidden）。
    activeConversationId: lastObservedConversationId,
  };
}

/**
 * `POST /_launcher/panel-state`：全局暂停 / 恢复所有壳页。
 *
 * `{ paused: true }` 时置位 {@link panelGloballyPaused} 并**立即 destroy 本机反代端口上
 * 所有活跃 SSE 代理流**（被 Electron 冻结的后台页签收不到同源广播，只能由服务端掐断
 * ST Server Plugin 的长连接）；`{ paused: false }` 仅复位状态位，绝不主动拉起任何 iframe。
 *
 * 请求体只接受严格布尔 `paused`，且仅允许本机回环 POST（绝无凭据泄漏面）。
 */
function handlePanelStatePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/panel-state] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: true })) {
    log('[_launcher/panel-state] 鉴权或 CSRF 校验失败（凭据已脱敏）。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  void readJsonRequestBody(req).then((body) => {
    if (!body || typeof body.paused !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'invalid_body' });
      return;
    }
    const paused = body.paused;
    // 只记录白名单形状的短 reason，绝不回显客户端任意文本。
    const rawReason = typeof body.reason === 'string' ? body.reason.trim() : '';
    const reason = /^[a-z-]{1,24}$/.test(rawReason) ? rawReason : '';
    panelGloballyPaused = paused;
    const destroyed = paused ? destroyAllSseStreams() : 0;
    log(
      `[_launcher/panel-state] panelPaused=${paused ? 'true' : 'false'}` +
        ` destroyedSse=${destroyed}` +
        (reason ? ` reason=${reason}` : ''),
    );
    sendJson(res, 200, {
      ok: true,
      panelPaused: panelGloballyPaused,
      destroyedSseStreams: destroyed,
    });
  });
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', `http://${LOOPBACK_HOST}`).pathname;
  } catch {
    pathname = '/';
  }

  if (pathname === '/_launcher/status') {
    sendJson(res, 200, buildLauncherStatusPayload());
    return;
  }

  // 壳页 {shellId} 轮询同步口径：与 /_launcher/status 完全同源（只读、零凭据）。
  if (pathname === '/api/status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendJson(res, 200, buildLauncherStatusPayload());
    return;
  }

  if (pathname === '/_launcher/panel-state') {
    handlePanelStatePost(req, res);
    return;
  }

  // 诊断探针始终可用（位于解锁门控之前），不代理任何 ST 资源。
  if (pathname === '/_launcher/diag-mod.mjs') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendDiagnosticBody(res, 'text/javascript; charset=utf-8', DIAG_MOD_SOURCE);
    return;
  }

  if (pathname === '/_launcher/diag-iframe-child') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendDiagnosticBody(res, 'text/html; charset=utf-8', DIAG_IFRAME_CHILD_HTML);
    return;
  }

  // 兼容性诊断按需模块外置，守住壳页 <15KB 体积预算。
  if (pathname === '/_launcher/diag-ui.mjs') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    sendDiagnosticBody(res, 'text/javascript; charset=utf-8', DIAG_UI_SOURCE);
    return;
  }

  if (pathname === '/_launcher/diag-report') {
    handleDiagReport(req, res);
    return;
  }

  // 调试日志抽屉：前端脚本懒加载 + 聚合数据 + 清空缓冲。
  // 经典脚本是 Electron `plugin://` 下唯一可用的加载方式（该协议拒绝一切 ES Module）。
  if (pathname === '/_launcher/debug-ui.js' || pathname === '/_launcher/debug-ui.mjs') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    const classic = pathname === '/_launcher/debug-ui.js';
    sendDiagnosticBody(
      res,
      'text/javascript; charset=utf-8',
      classic ? DEBUG_UI_SCRIPT_SOURCE : DEBUG_UI_MODULE_SOURCE,
    );
    return;
  }

  if (pathname === '/_launcher/debug-data') {
    void handleDebugData(req, res);
    return;
  }

  if (pathname === '/_launcher/debug-clear') {
    void handleDebugClear(req, res);
    return;
  }

  if (pathname === '/_launcher/leaving') {
    handleLeaving(req, res);
    return;
  }

  if (pathname === '/_launcher/entering') {
    handleEntering(req, res);
    return;
  }

  if (pathname === '/_launcher/reload-st') {
    handleReloadSt(req, res);
    return;
  }

  if (pathname === '/_launcher/lan-access') {
    if (req.method === 'POST') {
      void handleLanAccessPost(req, res);
    } else if (req.method === 'GET') {
      handleLanAccessGet(req, res);
    } else {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' });
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    return;
  }

  if (pathname === '/_launcher/open-external') {
    handleOpenExternal(req, res);
    return;
  }

  // 官方对话标题代理（受信任的本机回环 + bridgeSecret 强鉴权）。
  if (pathname === '/_launcher/conversation-title') {
    if (req.method === 'POST') {
      void handleConversationTitlePost(req, res);
    } else {
      void handleConversationTitleGet(req, res);
    }
    return;
  }

  if (pathname === '/_launcher/conversations/create') {
    void handleConversationsCreatePost(req, res);
    return;
  }

  if (pathname === '/_launcher/conversations/list') {
    void handleConversationsListGet(req, res);
    return;
  }

  // 新建会话可选模型列表（受信任的本机回环 + bridgeSecret / sidecar token 强鉴权）。
  if (pathname === '/_launcher/models') {
    void handleModelsGet(req, res);
    return;
  }

  // Step 4：官方兼容 /preload.js 与 /_sidecar/send-message（严格本机回环，绝不对外暴露）。
  if (pathname === '/preload.js') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (!isLoopbackAddress(req.socket.remoteAddress) || isCrossSiteLauncherRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }
    const uiToken = resolveSidecarUiToken();
    const hasAgentApi = String(process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim().length > 0;
    const body = Buffer.from(buildPreloadScript(uiToken, hasAgentApi), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': body.length,
    });
    res.end(body);
    return;
  }

  if (pathname === '/_sidecar/send-message') {
    void handleSidecarSendMessagePost(req, res);
    return;
  }

  if (pathname === '/_sidecar/new-conversation') {
    void handleSidecarNewConversationPost(req, res);
    return;
  }

  if (pathname === '/_launcher/enter') {
    if (req.method !== 'POST' && req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }
    if (stProxyPort <= 0) {
      sendJson(res, 503, { ok: false, error: 'proxy_not_ready', unlocked: false });
      return;
    }
    if (!tavernUnlocked) {
      tavernUnlocked = true;
      log(
        `人类已手动进入 SillyTavern（unlocked=true，stProxyPort=${stProxyPort}，method=${req.method}）`,
      );
    }
    sendJson(res, 200, { ok: true, unlocked: true, stProxyPort, stPort });
    return;
  }

  if (pathname.startsWith('/_launcher/')) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }

  // sidecarPort（plugin://）永远只服务轻量壳页，绝不代理 SillyTavern。
  // 无论是否已解锁，743KB 首页与静态资源都不会从这里流出。
  if (pathname === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, {
      ok: false,
      error: 'not_found',
      message: '此端口不代理 SillyTavern API，请通过入口 iframe 的代理端口访问。',
    });
    return;
  }

  // 根路径始终记录一条脱敏探针，并把宿主当前活跃会话实时转发给 ST Bridge。
  // Antigravity 每切换一次左侧对话都会以约 15ms 延迟请求 `GET /?conversationId=`，
  // 切到设置页 / 无会话页时 conversationId 为空串。绝不打印 query / token。
  if (pathname === '/' && req.method === 'GET') {
    let conversationId = '';
    try {
      const url = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
      conversationId = (url.searchParams.get('conversationId') ?? '').trim();
    } catch {
      // 解析失败按无会话处理，绝不回显原始 URL。
      conversationId = '';
    }

    // 新导航必须先取消未到期的 `entering` 缓冲，绝不让旧信号迟到覆写。
    cancelPendingEnteringBurst();
    lastLeftConversationId = '';
    lastLeftAt = 0;
    lastObservedConversationId = conversationId;
    hasObservedConversation = true;
    log(
      formatActiveConversationLog({
        conversationId,
        stReady: status.stReady,
      }),
    );
    notifyBridgeActiveConversation(conversationId, false, 'navigation');
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    sendStatusPage(res);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not_found' });
}

/**
 * 回环安全端点：使用系统默认浏览器打开本机酒馆地址。
 *
 * 严格约束：
 * 1. 仅接受本机回环请求（非回环一律 403）；
 * 2. 仅允许 POST 方法；
 * 3. 目标 URL 完全由服务端的 `stPort` 构造，绝不读取任何客户端输入 URL。
 */
/**
 * 远端纯代理模式下的「浏览器打开」目标：严格回环目标仍沿用原有端口口径，
 * 只在远端上游域名与本机可用时改写为远端源。
 */
function buildExternalTakeoverUrlForRemote(): string {
  const remote = normalizeAllowedRemoteOrigin(remoteStTarget?.origin);
  if (remote) return `${remote}/?${AGY_TAKEOVER_QUERY}`;
  return buildExternalTakeoverUrl(stPort);
}

function handleOpenExternal(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/open-external] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: true })) {
    log('[_launcher/open-external] 鉴权或 CSRF 校验失败（凭据已脱敏）。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  // 最高优先级直取主控：附带 `agy_takeover=1`（远端纯代理模式拼在 remoteStTarget.origin 上）。
  const url = remoteStTarget
    ? buildExternalTakeoverUrlForRemote()
    : buildExternalTakeoverUrl(stPort);
  if (!url) {
    sendJson(res, 503, { ok: false, error: 'st_not_ready' });
    return;
  }
  const opened = externalUrlOpener(url);
  if (!opened) {
    sendJson(res, 500, { ok: false, error: 'open_failed' });
    return;
  }
  log(`[_launcher/open-external] 已请求系统浏览器打开 ${url}`);
  sendJson(res, 200, { ok: true, url });
}


/* ------------------------------------------------------------------ *
 * 调试日志抽屉：Launcher 侧聚合接口
 * ------------------------------------------------------------------ */

/** Bridge 调试探针的短超时：ST 卡死时也绝不让抽屉转圈。 */
const DEBUG_PROXY_TIMEOUT_MS = 2_500;
/** `debug-data` 的原始日志行上限。 */
const DEBUG_TAIL_MAX = 500;
/** `debug-clear` 请求体上限（只需消费空体，绝不解析客户端数据）。 */
const DEBUG_CLEAR_BODY_LIMIT = 4 * 1024;

let launcherStartedAtMs = Date.now();

/** 调试转发目标：仅供隔离单测注入假 Bridge，生产恒为真实端口与密钥。 */
interface DebugTransportOverride {
  /** 覆盖 stPort（假 Bridge 端口）。 */
  port?: number;
  /** 覆盖 bridgeSecret（假 Bridge 密钥）。 */
  bridgeSecret?: string;
}

let debugTransportOverride: DebugTransportOverride = {};

interface DebugHttpResult {
  ok: boolean;
  status: number;
  text: string;
  error: string;
}

/**
 * 向 Bridge 发起一次带 Bearer 鉴权的短超时请求。
 *
 * 目标与 `/prepare` / `/hook-error` 同源：本地托管走回环，
 * `remoteStUrl` 纯代理走远端协议 / 主机 / 端口。
 * 密钥只存在于 Launcher 进程内的请求头，绝不出现在响应、日志或前端。
 */
function requestBridgeDebug(
  method: 'GET' | 'POST',
  endpoint: string,
): Promise<DebugHttpResult> {
  const overridePort = debugTransportOverride.port;
  const secret = debugTransportOverride.bridgeSecret ?? bridgeSecret;
  // 隔离单测可覆盖端口；生产恒用 {@link resolveBridgeUpstreamTarget} 的唯一口径。
  const resolved = resolveBridgeUpstreamTarget();
  const target: BridgeUpstreamTarget | null = resolved
    ? { ...resolved, port: overridePort ?? resolved.port }
    : overridePort && overridePort > 0
      ? { protocol: 'http:', hostname: LOOPBACK_HOST, port: overridePort }
      : null;
  if (!target || !(target.port > 0) || !secret) {
    return Promise.resolve({ ok: false, status: 0, text: '', error: 'bridge_unavailable' });
  }
  return new Promise<DebugHttpResult>((resolve) => {
    let settled = false;
    const finish = (result: DebugHttpResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request: http.ClientRequest;
    try {
      const transport = target.protocol === 'https:' ? https : http;
      request = transport.request(
        {
          host: target.hostname,
          port: target.port,
          method,
          path: endpoint,
          headers: {
            Authorization: `Bearer ${secret}`,
            Accept: 'application/json',
            'Cache-Control': 'no-store',
            ...(method === 'POST'
              ? { 'Content-Type': 'application/json', 'Content-Length': '0' }
              : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let total = 0;
          response.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > 4 * 1024 * 1024) {
              finish({ ok: false, status: response.statusCode ?? 0, text: '', error: 'payload_too_large' });
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const code = response.statusCode ?? 0;
            finish({ ok: code >= 200 && code < 300, status: code, text, error: '' });
          });
          response.on('error', (error: Error) => {
            finish({ ok: false, status: 0, text: '', error: error.message });
          });
        },
      );
    } catch (error) {
      finish({
        ok: false,
        status: 0,
        text: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    request.setTimeout(DEBUG_PROXY_TIMEOUT_MS, () => {
      finish({ ok: false, status: 0, text: '', error: 'timeout' });
      request.destroy();
    });
    request.on('error', (error: Error) => {
      finish({ ok: false, status: 0, text: '', error: error.message });
    });
    request.end();
  });
}

/** 解析 `tail` 参数：缺省 200，非法值回落 200，硬上限 500。 */
function parseDebugTail(value: string | null): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return 200;
  return Math.min(parsed, DEBUG_TAIL_MAX);
}

/** `ifRevision` 参数上限：足够容纳状态指纹，同时拒绝超长垃圾入参。 */
const DEBUG_IF_REVISION_MAX = 160;

/** 解析 `sinceByte` 参数：缺省 0，非有限值 / 负数一律回落 0。 */
function parseDebugSinceByte(value: string | null): number {
  if (value === null) return 0;
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

/** 解析 `ifRevision` 参数：去首尾空白并截断到 160 字符，缺失时为空串。 */
function parseDebugIfRevision(value: string | null): string {
  const trimmed = (value ?? '').trim();
  return trimmed.length > DEBUG_IF_REVISION_MAX
    ? trimmed.slice(0, DEBUG_IF_REVISION_MAX)
    : trimmed;
}

/** 把任意值收敛成对象（数组 / null / 标量一律视为空对象）。 */
function revisionRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 把任意值收敛成稳定标量文本（非标量一律空串，避免指纹抖动）。 */
function revisionScalar(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? '1' : '0';
  return '';
}

/** 拼接一组标量并输出稳定指纹片段。 */
function revisionKey(values: readonly unknown[]): string {
  return values.map(revisionScalar).join('|');
}

/**
 * 计算调试数据的状态指纹（16 位十六进制）。
 *
 * 只覆盖**业务状态**的变化维度：`launcher` / `bridgeReachable` / telemetry 关键摘要
 * / transcript 回补 / `rawLog` 字节偏移。
 *
 * 绝不包含 `generatedAt` / `uptimeMs` / `activeTurnElapsedMs` 这类每次请求都会跳动的
 * 字段——否则前端的 `ifRevision` 条件短路永远无法命中，等于没做。
 */
function digestDebugState(
  launcher: Record<string, unknown>,
  bridgeReachable: boolean,
  telemetry: unknown,
  transcriptFallbackTokens: ConversationTokenSummary | null,
  rawLog: LogTailResult,
): string {
  const snapshot = revisionRecord(telemetry);
  const parts: string[] = [];

  parts.push('launcher=' + revisionKey([
    launcher.state,
    launcher.stReady,
    launcher.stPort,
    launcher.lastObservedConversationId,
  ]));
  parts.push('bridge=' + (bridgeReachable ? '1' : '0'));
  parts.push('active=' + revisionKey([
    snapshot.activeAgyConversationId,
    snapshot.activeTurnState,
    snapshot.backgroundRejectedTotal,
  ]));

  const clients = Array.isArray(snapshot.clients) ? snapshot.clients : [];
  const clientKeys: string[] = [];
  for (const item of clients) {
    const client = revisionRecord(item);
    clientKeys.push(revisionKey([
      client.clientId,
      client.isLeader === true,
      client.hostKind,
      client.conversationId,
      client.visible !== false,
    ]));
  }
  parts.push('clients=' + clients.length + ':' + clientKeys.join(','));

  const conversations = Array.isArray(snapshot.conversations) ? snapshot.conversations : [];
  const conversationKeys: string[] = [];
  for (const item of conversations) {
    const conversation = revisionRecord(item);
    const tokenSummary = revisionRecord(conversation.tokenSummary);
    conversationKeys.push(revisionKey([
      conversation.conversationId,
      conversation.enabled === true,
      conversation.pausedByMismatch === true,
      conversation.totalTurns,
      conversation.layerCount,
      tokenSummary.plannerSteps,
      tokenSummary.totalOutputTokens,
    ]));
  }
  parts.push('conversations=' + conversations.length + ':' + conversationKeys.join(','));

  // turns / events 均为倒序最新在前，第 0 条即最新记录。
  const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
  const newestTurn = revisionRecord(turns[0]);
  const newestTurnTokens = revisionRecord(newestTurn.tokenUsage);
  parts.push('turns=' + turns.length + ':' + revisionKey([
    newestTurn.id,
    newestTurn.outcome,
    newestTurn.stChatLengthAfter,
    newestTurnTokens.outputTokens,
  ]));

  const events = Array.isArray(snapshot.events) ? snapshot.events : [];
  const newestEvent = revisionRecord(events[0]);
  parts.push('events=' + events.length + ':' + revisionKey([newestEvent.id]));

  const fallback = revisionRecord(transcriptFallbackTokens);
  parts.push('fallback=' + revisionKey([
    fallback.plannerSteps,
    fallback.totalInputTokens,
    fallback.totalCacheReadTokens,
    fallback.totalOutputTokens,
    fallback.latestContextTokens,
  ]));

  // sinceByte 必须进指纹：切换清屏基线或日志新增字节时，revision 必然变化。
  parts.push('rawLog=' + revisionKey([rawLog.totalBytes, rawLog.sinceByte]));

  return crypto.createHash('sha1').update(parts.join('\n'), 'utf8').digest('hex').slice(0, 16);
}

/** 从 telemetry 中取出指定会话的 tokenSummary（对 Bridge 结构高度容错）。 */
function pickTelemetryTokenSummary(
  telemetry: unknown,
  conversationId: string,
): Record<string, unknown> | null {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(telemetry)) return null;
  const pools: unknown[] = [
    telemetry.sessions,
    telemetry.conversations,
    telemetry.byConversation,
    telemetry.sessionMap,
  ];
  for (const pool of pools) {
    if (!isObject(pool)) continue;
    const entry = pool[conversationId];
    if (isObject(entry) && isObject(entry.tokenSummary)) return entry.tokenSummary;
  }
  const sessions = telemetry.sessions;
  if (Array.isArray(sessions)) {
    for (const item of sessions) {
      if (!isObject(item)) continue;
      if (item.conversationId !== conversationId && item.cid !== conversationId) continue;
      if (isObject(item.tokenSummary)) return item.tokenSummary;
    }
  }
  // 单会话直出结构：telemetry 本身就是该会话的 telemetry。
  if (isObject(telemetry.tokenSummary)) return telemetry.tokenSummary;
  return null;
}

/**
 * `GET /_launcher/debug-data`：聚合 Launcher 运行态 + Bridge telemetry + 原始日志。
 *
 * 任何下游失败都只降级为 `bridgeReachable: false` + `bridgeError`，
 * 绝不让整条接口 500——ST 挂掉时用户仍必须能看 `launcher.log`。
 */
async function handleDebugData(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/debug-data] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: false })) {
    log('[_launcher/debug-data] 鉴权或 CSRF 校验失败（凭据已脱敏）。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }

  let cid = '';
  let tail = 200;
  let sinceByte = 0;
  let ifRevision = '';
  try {
    const url = new URL(req.url || '/', `http://${LOOPBACK_HOST}`);
    cid = (url.searchParams.get('cid') ?? '').trim();
    tail = parseDebugTail(url.searchParams.get('tail'));
    sinceByte = parseDebugSinceByte(url.searchParams.get('sinceByte'));
    ifRevision = parseDebugIfRevision(url.searchParams.get('ifRevision'));
  } catch {
    cid = '';
    tail = 200;
    sinceByte = 0;
    ifRevision = '';
  }
  // 非法 cid（含路径穿越尝试）一律丢弃：只回传 Launcher 侧诊断，绝不 4xx 阻断。
  if (cid && !isSafeConversationId(cid)) cid = '';

  let telemetry: unknown = null;
  let bridgeReachable = false;
  let bridgeError = '';
  // 与 {@link resolveBridgeUpstreamTarget} 同源判定：远端纯代理模式下同样可用。
  const canProxy =
    status.stReady === true &&
    (debugTransportOverride.port ?? resolveBridgeUpstreamTarget()?.port ?? 0) > 0 &&
    Boolean(debugTransportOverride.bridgeSecret ?? bridgeSecret);
  if (canProxy) {
    const endpoint =
      '/api/plugins/agy-tavern-bridge/debug/telemetry' +
      (cid ? `?cid=${encodeURIComponent(cid)}` : '');
    const result = await requestBridgeDebug('GET', endpoint);
    if (result.ok) {
      try {
        const parsed: unknown = JSON.parse(result.text || 'null');
        if (parsed && typeof parsed === 'object') {
          const envelope = parsed as Record<string, unknown>;
          telemetry = envelope.telemetry ?? envelope.data ?? envelope;
          bridgeReachable = true;
        } else {
          bridgeError = 'invalid_telemetry_payload';
        }
      } catch {
        bridgeError = 'invalid_telemetry_json';
      }
    } else {
      bridgeError = result.error || `http_${result.status}`;
    }
  } else {
    bridgeError = status.stReady === true ? 'bridge_secret_unavailable' : 'st_not_ready';
  }

  let transcriptFallbackTokens: ConversationTokenSummary | null = null;
  if (cid && !pickTelemetryTokenSummary(telemetry, cid)) {
    try {
      transcriptFallbackTokens = readTranscriptTokenSummary(pluginDataDir, cid);
    } catch {
      transcriptFallbackTokens = null;
    }
  }

  const rawLog = readLogTail(logPath, {
    maxBytes: 32 * 1024,
    maxLines: tail,
    sinceByte,
  });

  const launcher = {
    state: status.state,
    stReady: status.stReady === true,
    stPort,
    stProxyPort,
    sidecarPort,
    uptimeMs: Math.max(0, Date.now() - launcherStartedAtMs),
    lastObservedConversationId: redactConversationId(lastObservedConversationId),
  };

  // 稳定状态指纹：前端的实时轮询带上 ifRevision，命中即短路，零 DOM 重绘。
  const revision = digestDebugState(
    launcher,
    bridgeReachable,
    telemetry,
    transcriptFallbackTokens,
    rawLog,
  );
  if (ifRevision && ifRevision === revision) {
    sendJson(res, 200, { ok: true, unchanged: true, revision });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    generatedAt: new Date().toISOString(),
    requestedConversationId: cid,
    launcher,
    bridgeReachable,
    bridgeError,
    telemetry,
    transcriptFallbackTokens,
    rawLog,
    revision,
    unchanged: false,
  });
}

/* ------------------------------------------------------------------ *
 * 官方对话标题代理端点（`/_launcher/conversation-title`）
 *
 * 安全边界（三重）：
 * 1. 仅接受本机回环请求；
 * 2. `bridgeSecret` 常量时间强校验（`Authorization: Bearer` 或
 *    `x-agy-bridge-secret`），校验失败一律 403；
 * 3. `ANTIGRAVITY_CSRF_TOKEN` 只在本进程内存中使用，绝不回传、绝不落盘、
 *    绝不进入任何日志。
 *
 * 这样 SillyTavern 插件与局域网客户端都只能通过受信任的 Launcher 间接访问
 * 官方 `product.v1.ConversationService`，永远看不到任何 `ANTIGRAVITY_*`。
 * ------------------------------------------------------------------ */

/** 请求体上限：标题请求只有两个短字段，320 字节足够且足以挡住误用。 */
const CONVERSATION_TITLE_BODY_LIMIT = 4 * 1024;

/** 单次标题请求的响应超时（毫秒）。 */
const CONVERSATION_TITLE_TIMEOUT_MS = 2_000;

/** 读取请求头（大小写不敏感，数组取首项）。 */
function headerValueOf(
  req: http.IncomingMessage,
  name: string,
): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return String(raw ?? '').trim();
}

/** 进程内兜底 Sidecar UI 令牌：宿主未注入环境变量时自动生成，避免匿名回环请求裸奔。 */
const ephemeralSidecarUiToken = crypto.randomBytes(32).toString('hex');

/** 解析当前有效的 Sidecar UI 令牌（优先宿主注入，缺失时回落进程内随机令牌）。 */
function resolveSidecarUiToken(): string {
  const injected = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();
  return injected || ephemeralSidecarUiToken;
}

/** 判断请求是否携带跨站信号（`Sec-Fetch-Site` 或跨源/`null` `Origin`）。 */
function isCrossSiteLauncherRequest(req: http.IncomingMessage): boolean {
  const fetchSite = headerValueOf(req, 'sec-fetch-site').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return true;
  }
  const origin = headerValueOf(req, 'origin');
  if (!origin) return false;
  if (origin.toLowerCase() === 'null') return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return true;
  }
  if (parsed.protocol === 'plugin:') return false;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
  const host = headerValueOf(req, 'host').toLowerCase();
  if (!host) return true;
  return parsed.host.toLowerCase() !== host;
}

/** 校验 `Content-Type` 是否为 `application/json`（允许携带 charset 参数）。 */
function hasJsonContentType(req: http.IncomingMessage): boolean {
  const contentType = headerValueOf(req, 'content-type').toLowerCase();
  return /^application\/json(?:\s*;|$)/.test(contentType);
}

/** 校验本机回环 + bridgeSecret 或宿主注入的 x-sidecar-token（常量时间比较）。 */
function verifyConversationTitleAuth(req: http.IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  const sidecarToken = resolveSidecarUiToken();
  const providedSidecarToken = headerValueOf(req, 'x-sidecar-token');
  if (sidecarToken && providedSidecarToken && verifyBridgeSecretToken(providedSidecarToken, sidecarToken)) {
    return true;
  }
  if (!bridgeSecret) return false;
  const provided =
    extractBearerToken(headerValueOf(req, 'authorization')) ||
    headerValueOf(req, 'x-agy-bridge-secret');
  return verifyBridgeSecretToken(provided, bridgeSecret);
}

/**
 * Launcher 管理端点统一鉴权与防 CSRF 门禁（`panel-state` / `open-external` / `debug-data` / `debug-clear`）：
 * 1. 严格回环 + 拒绝跨站 `Sec-Fetch-Site` 与跨站/`null` `Origin`；
 * 2. POST 端点拒绝非 `application/json` 的 `Content-Type`（例如 `text/plain` 简单跨站请求）；
 * 3. 强制要求 `x-sidecar-token` 或 `Bearer bridgeSecret` / `x-agy-bridge-secret` 凭据。
 */
function verifyLauncherManagementAuth(
  req: http.IncomingMessage,
  options: { requireJsonContentType?: boolean } = {},
): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (isCrossSiteLauncherRequest(req)) return false;
  if (options.requireJsonContentType) {
    const contentType = headerValueOf(req, 'content-type');
    if (contentType && !hasJsonContentType(req)) return false;
  }
  return verifyConversationTitleAuth(req);
}

/* ------------------------------------------------------------------ *
 * 准实时清理：投递前本地校验目标 AGY 会话是否已被删除（<0.1ms，零网络）
 * ------------------------------------------------------------------ */

/** Antigravity 应用数据目录（允许 `ANTIGRAVITY_APP_DATA_DIR` 注入，默认 `~/.gemini/antigravity`）。 */
function resolveAgyAppDataDir(): string {
  const injected = String(process.env.ANTIGRAVITY_APP_DATA_DIR ?? '').trim();
  if (injected) return path.resolve(injected);
  try {
    return path.join(os.homedir(), '.gemini', 'antigravity');
  } catch {
    return '';
  }
}

/** 目录存在性判定（任何异常一律视为不存在，与 server plugin 口径一致）。 */
function isExistingDirectory(target: string): boolean {
  if (!target) return false;
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 路径存在性判定（绝不抛错）。 */
function pathExists(target: string): boolean {
  if (!target) return false;
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 目标 AGY 会话是否已被彻底删除（极度保守，只走本地 `fs`）。
 *
 * 只有以下证据**同时**成立才判定「已删除」：
 * 1. `<appDataDir>/conversations` 目录本身存在；
 * 2. 下列四者全部不存在（逐个 `fs` 探测，大小写不敏感，防新版只写 `<cid>.db` 误判）：
 *    - `<appDataDir>/conversations/<cid>.pb`（旧版 protobuf 快照）；
 *    - `<appDataDir>/conversations/<cid>.db`（新版 SQLite 会话库）；
 *    - `<appDataDir>/conversations/<cid>`（同名目录 / 无扩展名条目）；
 *    - `<appDataDir>/brain/<cid>`（会话 brain 目录）。
 *
 * 任一前提不满足（appData 缺失 / `conversations` 目录不存在 / 四者任一存在 /
 * 任何 `fs` 异常）一律返回 `false`，宁可漏判也绝不把活着的会话误判成已删除。
 */
function isAgyConversationConfirmedDeleted(conversationId: string): boolean {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return false;
  try {
    const appDataDir = resolveAgyAppDataDir();
    if (!appDataDir) return false;
    const conversationsDir = path.join(appDataDir, 'conversations');
    if (!isExistingDirectory(conversationsDir)) return false;
    // 新版 Antigravity 只在 `conversations/` 下落 `<cid>.db`（SQLite），旧版才落
    // `<cid>.pb`；两者与同名目录、`brain/<cid>` 必须逐个探测，缺一不可。
    const candidates = [
      path.join(conversationsDir, `${cid}.pb`),
      path.join(conversationsDir, `${cid}.db`),
      path.join(conversationsDir, cid),
      path.join(appDataDir, 'brain', cid),
    ];
    for (const candidate of candidates) {
      if (pathExists(candidate)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Aux Pane 第 2 轮起：Launcher 直连本机 ST Bridge 装配提示词
 *
 * 真机铁证：Antigravity 只在真实 USER_INPUT 时触发 PreInvocation Hook，
 * agentapi send-message（SYSTEM_MESSAGE 唤醒）绝不会触发 PreInvocation，
 * 但每次都会触发 Stop Hook。
 *
 * 因此第 2 轮起的续聊 / Regenerate / Swipe / Continue 必须由 Launcher 自己
 * 完成 Hook 的原职责：POST /prepare 装配 → 中性溢出分片落盘 → 更新
 * hook-sessions.json（lastTurnToken）→ 再把装配好的 systemMessage 交给
 * agentapi send-message 唤醒模型；随后的 Stop Hook 才可能带着新 turnToken
 * 调用 /complete 完成酒馆回写并触发 TURN_COMPLETED 释放前端回合锁。
 * ------------------------------------------------------------------ */

/** /prepare 单次装配超时（毫秒）：召回可能很慢，但绝不能让前端回合永久挂起。 */
const SIDECAR_PREPARE_TIMEOUT_MS = 45_000;

/** 单次 /prepare 响应体上限：装配后的提示词可达数百 KB，超出即视为失败。 */
const SIDECAR_PREPARE_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** agentapi send-message 的中性标题：仅供 Hook 识别本插件代发，绝不写入 transcript。 */
const SIDECAR_SEND_MESSAGE_TITLE = 'User Input';

/** 中性分片文件名白名单（与 pre-invocation.ts / pre-tool-use.ts 逐字一致）。 */
const OVERFLOW_CHUNK_FILE_NAME_RE = /^ctx-[a-zA-Z0-9_-]+-[0-9]+[.]md$/i;

/** 反斜杠字符常量（避免在正则与字符串字面量里书写转义序列）。 */
const BACKSLASH_CHAR = String.fromCharCode(92);

/** 换行符常量（逐行解析 transcript 时使用）。 */
const LINE_FEED_CHAR = String.fromCharCode(10);

/**
 * 会话目录净化：只保留 [a-zA-Z0-9_-]，其余字符统一替换为 _，为空回落 default。
 *
 * 与 pre-invocation.ts 的 sanitizeOverflowDir / pre-tool-use.ts 的
 * sanitizeConversationDir 逐字一致：任何 .. / 斜杠 / 空字节都无法参与路径拼接。
 */
function sanitizeOverflowDirName(conversationId: string): string {
  const cleaned = String(conversationId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'default';
}

/**
 * 分片文件名是否合法（单层、无目录分隔符、严格匹配 ctx-<token>-<n>.md）。
 *
 * 与 pre-invocation.ts 的 isSafeOverflowChunkFileName 判定集合逐字一致，
 * 保证「Launcher 落盘的目录」与「PreToolUse 只读白名单目录」永远是同一个。
 */
function isSafeOverflowChunkFileName(fileName: unknown): boolean {
  if (typeof fileName !== 'string') return false;
  const name = fileName.trim();
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes(BACKSLASH_CHAR)) return false;
  if (name.includes('..')) return false;
  if (name.includes(String.fromCharCode(0))) return false;
  return OVERFLOW_CHUNK_FILE_NAME_RE.test(name);
}

/**
 * 中性溢出分片落盘（与 pre-invocation.ts 的 writeHostOverflowChunks 同构）。
 *
 * - 目录固定为 <overflowCacheDir>/<safeCid>，正是 PreToolUse 的白名单目录；
 * - 先清理本会话上一轮残留的 ctx-*.md / turn-*.md，避免缓存无限膨胀；
 * - 单个分片走「临时文件 + rename」原子落盘，绝不让宿主读到半截文件；
 * - 文件名非法一律跳过；任何异常只影响该条，绝不向上抛错。
 */
function writeSidecarOverflowChunks(
  overflowCacheDir: string,
  conversationId: string,
  chunks: unknown,
): { written: number; failed: number } {
  const result = { written: 0, failed: 0 };
  if (!Array.isArray(chunks) || chunks.length === 0) return result;
  const baseDir = String(overflowCacheDir ?? '').trim();
  if (!baseDir) {
    result.failed = chunks.length;
    return result;
  }
  const directory = path.join(baseDir, sanitizeOverflowDirName(conversationId));
  try {
    fs.mkdirSync(directory, { recursive: true });
    for (const entry of fs.readdirSync(directory)) {
      if (/^(?:ctx|turn)-.*[.]md$/i.test(entry)) {
        try {
          fs.rmSync(path.join(directory, entry), { force: true });
        } catch {
          // 旧分片清理失败不影响本轮落盘。
        }
      }
    }
  } catch {
    result.failed = chunks.length;
    return result;
  }
  for (const chunk of chunks) {
    try {
      const entry =
        chunk && typeof chunk === 'object' && !Array.isArray(chunk)
          ? (chunk as Record<string, unknown>)
          : null;
      const fileName = entry?.fileName;
      const content = entry?.content;
      if (!isSafeOverflowChunkFileName(fileName) || typeof content !== 'string') {
        result.failed += 1;
        continue;
      }
      const safeName = String(fileName).trim();
      const temp = path.join(
        directory,
        '.' + safeName + '.' + process.pid + '.' + Date.now() + '.tmp',
      );
      fs.writeFileSync(temp, content, 'utf8');
      fs.renameSync(temp, path.join(directory, safeName));
      result.written += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/**
 * 定位本会话官方 transcript.jsonl（不存在时返回空串）。
 *
 * 两处候选根目录都试：ANTIGRAVITY_APP_DATA_DIR 注入的官方目录优先，
 * 其次是由 PLUGIN_DATA/../.. 推导出的同构根目录（与 Hook 侧推导完全一致）。
 */
function resolveSidecarTranscriptPath(conversationId: string): string {
  const safeId = sanitizeOverflowDirName(conversationId);
  if (!safeId) return '';
  const roots: string[] = [];
  const appDataDir = resolveAgyAppDataDir();
  if (appDataDir) roots.push(appDataDir);
  try {
    roots.push(path.resolve(pluginDataDir, '..', '..'));
  } catch {
    // 推导失败时只用官方目录。
  }
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.join(
      root,
      'brain',
      safeId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (pathExists(candidate)) return candidate;
  }
  return '';
}

/**
 * 统计 transcript 当前有效步数（/prepare 的 initialNumSteps），下限恒为 2。
 *
 * 读取失败 / 文件不存在 / 空文件同样回退为 2：第 2 轮起必然已有多步历史，
 * 而 <= 1 会被服务端当成全新会话（参与 pendingBind 认领判定），必须避免。
 * 失败一律 fail-open（给保守下限），绝不因统计不出步数就阻断整个装配。
 */
function countTranscriptSteps(transcriptPath: string): number {
  const file = String(transcriptPath ?? '').trim();
  if (!file) return 2;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    // 与 Hook 侧 replayByStepIndex 完全同构：同一 step_index 后写覆盖先写，
    // 遇到步数倒退先把有效长度截断到该步，长度即 AGY 口径的「已落盘步数」。
    let length = 0;
    for (const line of raw.split(LINE_FEED_CHAR)) {
      if (!line.trim()) continue;
      let row: unknown;
      try {
        row = JSON.parse(line.trim());
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const stepIndex = (row as Record<string, unknown>).step_index;
      if (
        typeof stepIndex !== 'number' ||
        !Number.isInteger(stepIndex) ||
        stepIndex < 0
      ) {
        continue;
      }
      if (stepIndex < length) length = stepIndex;
      if (stepIndex + 1 > length) length = stepIndex + 1;
    }
    return Math.max(2, length);
  } catch {
    return 2;
  }
}

/** 阻断原因回传长度上限：足够表达原因，又绝不把整段装配文本塞回壳页。 */
const PREPARE_BLOCK_REASON_MAX_LEN = 240;

/**
 * 从 /prepare 响应里取阻断原因（blockReason → message → userMarkdown → reason）。
 *
 * 服务端现有实现把用户可见文案放在 `message` / `userMarkdown`，`blockReason`
 * 是兼容别名；三者都缺失时回落到中性 `blocked`。文案只做空白折叠与截断，
 * 绝不写入任何日志。
 */
function extractPrepareBlockReason(response: Record<string, unknown>): string {
  const candidates = ['blockReason', 'message', 'userMarkdown', 'reason', 'error'];
  for (const key of candidates) {
    const value = response[key];
    if (typeof value !== 'string') continue;
    const text = value.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    return text.length > PREPARE_BLOCK_REASON_MAX_LEN
      ? text.slice(0, PREPARE_BLOCK_REASON_MAX_LEN) + '…'
      : text;
  }
  return 'blocked';
}

/** `/prepare` 的实际请求目标（与 {@link BridgeUpstreamTarget} 同构的兼容别名）。 */
type BridgePrepareTarget = BridgeUpstreamTarget;

/**
 * 解析 `/prepare` 的请求目标。
 *
 * Step 4.5 起统一复用 {@link resolveBridgeUpstreamTarget}：本地托管严格回环
 * `127.0.0.1:<stPort>`，`remoteStUrl` 纯代理改走远端协议 / 主机 / 端口，
 * 绝不误打本机回环。所有发往上游 ST Bridge API 的内部请求都必须走同一口径。
 */
function resolveBridgePrepareTarget(): BridgePrepareTarget | null {
  return resolveBridgeUpstreamTarget();
}

/**
 * 向 Bridge 发一次带 Bearer 鉴权的 POST（node:http / node:https，显式超时）。
 *
 * 为什么绝不用全局 fetch()：Node 内置 fetch（undici）的 headersTimeout 默认
 * 300s 且调用侧无法关闭，会把仍在正常进行的召回误判成失败。这里用
 * req.setTimeout 精确控制；超时 / 非 2xx / JSON 解析失败一律返回 null。
 */
function postSidecarBridgeJson(
  target: BridgePrepareTarget,
  secret: string,
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  if (!(target.port > 0) || !secret) return Promise.resolve(null);
  const payload = JSON.stringify(body ?? {});
  return new Promise<Record<string, unknown> | null>((resolve) => {
    let settled = false;
    const finish = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let request: http.ClientRequest;
    // 收到响应后一律由 IncomingMessage 的 end / aborted / error 收口，
    // 绝不让 ClientRequest 的 close 抢在响应体读完之前把结果置为 null。
    let gotResponse = false;
    try {
      const transport = target.protocol === 'https:' ? https : http;
      request = transport.request(
        {
          host: target.hostname,
          port: target.port,
          method: 'POST',
          path: endpoint,
          // 请求头与 hooks/common.ts 的 postBridgeJson 逐字一致：服务端
          // /prepare 只认 x-bridge-secret 常量时间校验，Authorization 同时
          // 带上以兼容基于 Bearer 的代理；密钥绝不出现在任何日志里。
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload, 'utf8')),
            'x-bridge-secret': secret,
            authorization: 'Bearer ' + secret,
          },
        },
        (response) => {
          gotResponse = true;
          const statusCode = Number(response.statusCode ?? 0);
          if (statusCode < 200 || statusCode >= 300) {
            response.resume();
            response.on('end', () => finish(null));
            response.on('error', () => finish(null));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          response.on('data', (chunk: Buffer | string) => {
            const buffer =
              typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buffer.length;
            if (total > SIDECAR_PREPARE_MAX_RESPONSE_BYTES) {
              try {
                response.destroy();
              } catch {
                // 忽略。
              }
              finish(null);
              return;
            }
            chunks.push(buffer);
          });
          response.on('end', () => {
            const raw =
              chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
            try {
              const parsed: unknown = JSON.parse(raw);
              finish(
                parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : null,
              );
            } catch {
              finish(null);
            }
          });
          response.on('error', () => finish(null));
          response.on('aborted', () => finish(null));
        },
      );
    } catch {
      finish(null);
      return;
    }
    request.on('error', () => finish(null));
    request.on('close', () => {
      if (!gotResponse) finish(null);
    });
    try {
      request.setTimeout(timeoutMs, () => {
        try {
          request.destroy();
        } catch {
          // 忽略。
        }
        finish(null);
      });
    } catch {
      // setTimeout 异常不影响后续写入。
    }
    request.end(payload);
  });
}

/* ------------------------------------------------------------------ *
 * 并行 Swipe / 重抽透传：纯解析（零副作用、可单测）
 * ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ *
 * 回合停摆看门狗（官方真实活跃度驱动，纯控制器 = 零外部副作用、可单测）
 *
 * 背景：Aux Pane 前端只有一条固定的 18s/90s 兜底计时器，长文生成时必然误报。
 * 本控制器改为「读官方 GetConversation 的 runState/updateTime + 本机会话文件
 * mtime:size 指纹」判定真实活跃度：
 * - 只要仍在活跃推进，绝不告警；
 * - 提前掉回 IDLE（限流/报错/中断未触发 Stop Hook）→ 宽限后 HOOK_ALERT 并释放回合锁；
 * - 长时间无输出但仍在 RUNNING → 仅发一次非刷屏提醒（releaseLock=false）。
 * ------------------------------------------------------------------ */

/** 看门狗配置（默认值与现场经验值一致）。 */
export interface TurnStallWatchdogConfig {
  /** 轮询周期：每 5 秒检查一次。 */
  pollIntervalMs: number;
  /** 投递后先等 8 秒，给 AGY 启动进入 `RUN_STATE_RUNNING` 留出缓冲。 */
  initialGraceMs: number;
  /** 观测到 `RUN_STATE_IDLE` 连续 2 拍再告警，给 Stop Hook 留出 ~5-10 秒收尾缓冲。 */
  idleGracePolls: number;
  /** 从未见过 `RUNNING` 时，至少等待 15 秒后才算提前 IDLE。 */
  idleUnseenStartMs: number;
  /** 连续 60 秒无任何活跃度推进则触发一次静默卡顿提醒。 */
  silenceStallMs: number;
  /** 15 分钟硬上限，自动清理防定时器泄漏。 */
  maxWatchMs: number;
}

/** 生产默认配置（冻结：调用方即使误改也不会污染其它实例）。 */
export const DEFAULT_TURN_STALL_WATCHDOG_CONFIG: Readonly<TurnStallWatchdogConfig> = {
  pollIntervalMs: 5_000,
  initialGraceMs: 8_000,
  idleGracePolls: 2,
  idleUnseenStartMs: 15_000,
  silenceStallMs: 60_000,
  maxWatchMs: 15 * 60_000,
};

/** 告警种类：提前停摆（释放锁）/ 长时间无输出（保留锁）。 */
export type TurnStallAlertKind = 'premature_idle' | 'silence_stall';

/** 一次告警载荷（最终由 Launcher 投递到 Bridge `/hook-error`）。 */
export interface TurnStallAlert {
  kind: TurnStallAlertKind;
  /** 是否顺带释放前端回合锁（仅有真实停摆才为 true）。 */
  releaseLock: boolean;
  /** 用户可见的中性中文提示文案。 */
  message: string;
}

/** 官方运行态快照（与 `fetchConversationRunStatus` 的返回值同构）。 */
export interface TurnStallRunStatus {
  runState: string;
  updateTime: string;
}

/** 看门狗依赖注入（全部可替换，便于假时钟 / 假回调单测）。 */
export interface TurnStallWatchdogDeps {
  /** 当前时间（毫秒）。 */
  now: () => number;
  /** 官方真实运行态；读不到返回 `null`。 */
  fetchRunStatus: (conversationId: string) => Promise<TurnStallRunStatus | null>;
  /** 本机只读文件指纹（`mtimeMs:size` 拼接）；读不到返回空串。 */
  readActivityFingerprint: (conversationId: string) => string;
  /** Bridge 是否仍处于 `awaiting_completion` 且仍是同一个 turnToken。 */
  isTurnStillPending: () => Promise<boolean>;
  /** 告警出口（内部已按「每回合最多一次」去重）。 */
  onAlert: (alert: TurnStallAlert) => void;
  /** 看门狗自身结束（正常 / 超时 / 无数据 / 异常）。 */
  onStop?: (reason: string) => void;
  /** 定时器工厂（缺省 setTimeout；测试可注入假计时器）。 */
  setInterval?: (handler: () => void, ms: number) => NodeJS.Timeout;
  clearInterval?: (timer: NodeJS.Timeout) => void;
}

/** `createTurnStallWatchdog` 的启动参数。 */
export interface TurnStallWatchdogInput {
  conversationId: string;
  turnToken?: string;
  config?: Partial<TurnStallWatchdogConfig>;
  deps: TurnStallWatchdogDeps;
}

/** 看门狗结束原因（用于脱敏日志）。 */
export type TurnStallStopReason =
  | 'turn_settled'
  | 'premature_idle'
  | 'max_watch_exceeded'
  | 'no_activity_source'
  | 'manual';

/**
 * 单回合活跃度看门狗。
 *
 * 所有副作用都通过 {@link TurnStallWatchdogDeps} 注入：本类自身只用
 * `setInterval` 驱动 `tick()`，绝不做任何网络 / 文件 / 日志操作。
 */
export class TurnStallWatchdog {
  readonly conversationId: string;
  readonly turnToken: string;
  private readonly config: TurnStallWatchdogConfig;
  private readonly deps: TurnStallWatchdogDeps;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private forceStopped = false;
  private tickInFlight = false;
  private startedAt = 0;
  private lastActivityAt = 0;
  private lastUpdateTime = '';
  private lastFingerprint = '';
  private seenRunning = false;
  private silenceAlertSent = false;
  private consecutiveIdlePolls = 0;
  private unavailablePolls = 0;
  private hasActivitySource = false;
  private stopReason: TurnStallStopReason | null = null;

  constructor(input: TurnStallWatchdogInput) {
    this.conversationId = String(input.conversationId ?? '').trim();
    this.turnToken = String(input.turnToken ?? '').trim();
    this.config = normalizeTurnStallWatchdogConfig(input.config);
    this.deps = input.deps;
  }

  /** 已生效的配置（只读副本）。 */
  getConfig(): TurnStallWatchdogConfig {
    return { ...this.config };
  }

  /**
   * 是否仍在观察中。
   *
   * 与 {@link start} 严格对称：`start()` 返回 `this`，所以
   * `isRunning() === false` 与「该实例已被 stop」完全等价。
   */
  isRunning(): boolean {
    return this.running;
  }

  /** 结束原因：`null` 表示从未启动或尚未结束。 */
  getStopReason(): TurnStallStopReason | null {
    return this.stopReason;
  }

  /** 最近一次判定出的活跃时间戳（测试可读）。 */
  getLastActivityAt(): number {
    return this.lastActivityAt;
  }

  /**
   * 启动观察。
   *
   * `initialGraceMs` 的宽限直接体现在 {@link lastActivityAt} 的起点上：
   * 宽限期内即使官方状态还没转成 `RUNNING`，也不会被判成提前 IDLE。
   */
  start(): this {
    if (this.running) return this;
    this.running = true;
    this.forceStopped = false;
    this.stopReason = null;
    const now = this.readNow();
    this.startedAt = now;
    this.lastActivityAt = now;
    this.lastUpdateTime = '';
    this.lastFingerprint = '';
    this.seenRunning = false;
    this.silenceAlertSent = false;
    this.consecutiveIdlePolls = 0;
    this.unavailablePolls = 0;
    this.hasActivitySource = false;

    const setIntervalFn =
      this.deps.setInterval ?? ((handler, ms) => setInterval(handler, ms));
    try {
      this.timer = setIntervalFn(() => {
        void this.tick();
      }, this.config.pollIntervalMs);
      // 绝不让看门狗定时器阻止进程退出。
      this.timer?.unref?.();
    } catch {
      this.timer = null;
    }
    return this;
  }

  /**
   * 立即停止观察并回调 `onStop`（重复调用幂等）。
   *
   * @param reason 结束原因；缺省沿用判定时的原因。
   */
  stop(reason?: TurnStallStopReason): void {
    const wasRunning = this.running;
    this.running = false;
    this.forceStopped = true;
    // 幂等：已停下的实例重复 stop 绝不覆盖首次的结束原因，也绝不再回调 onStop。
    if (!wasRunning) {
      if (this.stopReason === null && reason) this.stopReason = reason;
      return;
    }
    if (this.timer) {
      const clearFn =
        this.deps.clearInterval ?? ((timer: NodeJS.Timeout) => clearInterval(timer));
      try {
        clearFn(this.timer);
      } catch {
        // 清理失败绝不影响主流程。
      }
      this.timer = null;
    }
    const finalReason: TurnStallStopReason = reason ?? this.stopReason ?? 'manual';
    if (this.stopReason === null) this.stopReason = finalReason;
    try {
      this.deps.onStop?.(finalReason);
    } catch {
      // 回调异常绝不影响主流程。
    }
  }

  /**
   * 手动触发一次巡检（生产由定时器驱动；单测可精确控制时序）。
   *
   * 同一时刻只允许一次巡检在飞行中：上一拍还没回来时下一拍直接跳过，
   * 绝不并发叠加网络请求。
   */
  async tick(): Promise<void> {
    if (!this.running) return;
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      await this.runTick();
    } catch {
      // 任何异常都只让本拍作废，绝不打断后续巡检。
    } finally {
      this.tickInFlight = false;
    }
  }

  /** 单拍巡检主体（不捕获异常，由 {@link tick} 统一兜底）。 */
  private async runTick(): Promise<void> {
    const now = this.readNow();

    // 15 分钟硬上限：无论如何都要自我了断，绝不留悬挂定时器。
    if (now - this.startedAt >= this.config.maxWatchMs) {
      this.stop('max_watch_exceeded');
      return;
    }

    // 投递后先等 initialGraceMs：给 AGY 启动进入 RUN_STATE_RUNNING 留出缓冲，
    // 宽限期内一律不判定状态，也绝不发任何告警。
    if (now - this.startedAt < this.config.initialGraceMs) return;

    // ① 回合已不再等待回复（正常完成 / 被接管 / token 已被替换）→ 立即安静退出。
    let pending = false;
    try {
      pending = (await this.deps.isTurnStillPending()) === true;
    } catch {
      pending = false;
    }
    if (this.forceStopped || !this.running) return;
    if (!pending) {
      this.stop('turn_settled');
      return;
    }

    // ② 读取官方状态 + 本机文件指纹（两者都拿不到 → 交回前端兜底计时器）。
    let status: TurnStallRunStatus | null = null;
    try {
      status = await this.deps.fetchRunStatus(this.conversationId);
    } catch {
      status = null;
    }
    if (this.forceStopped || !this.running) return;
    let fingerprint = '';
    try {
      fingerprint = String(
        this.deps.readActivityFingerprint(this.conversationId) ?? '',
      ).trim();
    } catch {
      fingerprint = '';
    }
    const updateTime = String(status?.updateTime ?? '').trim();
    const runState = String(status?.runState ?? '').trim().toUpperCase();
    // 本拍是否读到了可用的活跃度数据源（官方状态或本机文件任一）。
    this.hasActivitySource = Boolean(runState || updateTime || fingerprint);
    // 连续两拍都没有任何活跃度来源 → 自动退出，交回前端兜底计时器，绝不误报。
    if (!this.hasActivitySource) {
      this.unavailablePolls += 1;
      if (this.unavailablePolls >= 2) this.stop('no_activity_source');
      return;
    }
    this.unavailablePolls = 0;

    // ③ 刷新活跃时间戳：官方 updateTime 或本机文件指纹任一推进即算活跃。
    if (updateTime && updateTime !== this.lastUpdateTime) {
      this.lastUpdateTime = updateTime;
      this.lastActivityAt = now;
    }
    if (fingerprint && fingerprint !== this.lastFingerprint) {
      this.lastFingerprint = fingerprint;
      this.lastActivityAt = now;
    }

    // ④ 状态机判定。
    if (runState === 'RUN_STATE_RUNNING') {
      this.seenRunning = true;
      this.consecutiveIdlePolls = 0;
      if (
        !this.silenceAlertSent &&
        now - this.lastActivityAt >= this.config.silenceStallMs
      ) {
        // 每回合最多发 1 次，绝不刷屏；且绝不破坏正在进行的回合锁。
        this.silenceAlertSent = true;
        this.emitAlert({
          kind: 'silence_stall',
          releaseLock: false,
          message:
            '已超过 60 秒未检测到新输出，请切换检查 Antigravity 对话区是否存在确认提示或限流',
        });
      }
      return;
    }

    if (runState === 'RUN_STATE_IDLE' || runState === 'RUN_STATE_CANCELLING') {
      // 从未见过 RUNNING 时必须先等满 idleUnseenStartMs，避免刚投递就误判。
      const graceSatisfied =
        this.seenRunning || now - this.startedAt >= this.config.idleUnseenStartMs;
      if (!graceSatisfied) return;
      this.consecutiveIdlePolls += 1;
      if (this.consecutiveIdlePolls >= this.config.idleGracePolls) {
        const releaseLock = true;
        this.emitAlert({
          kind: 'premature_idle',
          releaseLock,
          message:
            '检测到 Antigravity 回合已停止但未收到回复，可能触发限流或异常中断，请切换检查对话区',
        });
        this.stop('premature_idle');
      }
      return;
    }

    // 未知 / 空 runState：交给 updateTime 与文件指纹继续兜底，绝不误报。
  }

  /** 统一告警出口：任何回调异常都绝不打断巡检。 */
  private emitAlert(alert: TurnStallAlert): void {
    try {
      this.deps.onAlert(alert);
    } catch {
      // 告警投递失败绝不影响后续判停。
    }
  }

  /** 取当前时间；注入的 now 抛错时退回 Date.now()。 */
  private readNow(): number {
    try {
      const value = Number(this.deps.now());
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  }
}

/** 归一化看门狗配置：只接受有限非负数，其余回落生产默认值。 */
export function normalizeTurnStallWatchdogConfig(
  overrides?: Partial<TurnStallWatchdogConfig>,
): TurnStallWatchdogConfig {
  const pick = (key: keyof TurnStallWatchdogConfig): number => {
    const fallback = DEFAULT_TURN_STALL_WATCHDOG_CONFIG[key];
    const raw = Number(overrides?.[key]);
    if (!Number.isFinite(raw) || raw < 0) return fallback;
    return Math.trunc(raw);
  };
  return {
    pollIntervalMs: Math.max(1, pick('pollIntervalMs')),
    initialGraceMs: pick('initialGraceMs'),
    idleGracePolls: Math.max(1, pick('idleGracePolls')),
    idleUnseenStartMs: pick('idleUnseenStartMs'),
    silenceStallMs: pick('silenceStallMs'),
    maxWatchMs: pick('maxWatchMs'),
  };
}

/** 创建并立即启动一个看门狗（工厂语法糖）。 */
export function createTurnStallWatchdog(
  input: TurnStallWatchdogInput,
): TurnStallWatchdog {
  return new TurnStallWatchdog(input).start();
}

/** 壳页允许透传的发送动作（其余任何取值一律按空串丢弃）。 */
export type SidecarSendAction = 'send' | 'regenerate' | 'swipe' | 'continue' | '';

/** 允许的动作白名单（顺序无关，仅用于判定）。 */
const SIDECAR_SEND_ACTIONS = new Set<string>([
  'send',
  'regenerate',
  'swipe',
  'continue',
]);

/**
 * 归一化壳页透传的 `action`：只接受白名单取值，其余一律回落空串。
 *
 * 大小写不敏感、去首尾空白；缺省 / 非法值绝不让请求体多出一个字段。
 */
export function normalizeSidecarSendAction(value: unknown): SidecarSendAction {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SIDECAR_SEND_ACTIONS.has(raw) ? (raw as SidecarSendAction) : '';
}

/**
 * 由 `action` 推导 `retryMode`：只有 `swipe` / `regenerate` 才是并行重抽。
 *
 * `send` / `continue` / 空串都保持普通一轮，绝不误触发酒馆原生 swipe。
 */
export function resolveSidecarRetryMode(
  action: unknown,
): '' | 'swipe' {
  const normalized = normalizeSidecarSendAction(action);
  return normalized === 'swipe' || normalized === 'regenerate' ? 'swipe' : '';
}

/** 归一化有限非负整数：类型不符 / NaN / 负数 / 非整数一律视为「未提供」。 */
export function normalizeSidecarNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined;
  if (!Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

/** 从 `/_sidecar/send-message` 请求体解析出的透传参数（全部可选）。 */
export interface SidecarSendOptions {
  action: SidecarSendAction;
  retryMode: '' | 'swipe';
  tailSwipeCount?: number;
  tailSwipeIndex?: number;
}

/**
 * 解析 `/_sidecar/send-message` 请求体里的并行 Swipe / 重抽透传参数。
 *
 * 任何字段非法都只让该字段缺省，绝不影响本次投递本身。
 */
export function parseSidecarSendOptions(body: unknown): SidecarSendOptions {
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  const action = normalizeSidecarSendAction(record.action);
  const tailSwipeCount = normalizeSidecarNonNegativeInt(record.tailSwipeCount);
  const tailSwipeIndex = normalizeSidecarNonNegativeInt(record.tailSwipeIndex);
  return {
    action,
    retryMode: resolveSidecarRetryMode(action),
    ...(tailSwipeCount === undefined ? {} : { tailSwipeCount }),
    ...(tailSwipeIndex === undefined ? {} : { tailSwipeIndex }),
  };
}

/**
 * 构造 /prepare 请求体（字段与 pre-invocation.ts 的 buildPrepareBody 逐字对齐）。
 *
 * secret / hookPluginDataDir / hookOverflowCacheDir 仅在非空时携带；CHECKPOINT
 * 压缩信号同样只在确有值时出现（绝不塞无意义空字段）。
 * transcriptPath 只用于本机只读扫描，绝不写进请求体。
 */
function buildSidecarPrepareBody(params: {
  conversationId: string;
  lastUserInput: string;
  initialNumSteps: number;
  transcriptPath: string;
  overflowCacheDir: string;
  /** 壳页透传的发送动作（`send` / `regenerate` / `swipe` / `continue` / 空串）。 */
  action?: SidecarSendAction;
  /** 并行 Swipe 重抽标记：仅当 action 为 swipe / regenerate 时为 `'swipe'`。 */
  retryMode?: '' | 'swipe';
  /** 发送瞬间酒馆末尾助手楼层的总 swipe 数（可选，纯透传）。 */
  tailSwipeCount?: number;
  /** 发送瞬间酒馆末尾助手楼层当前选中的 0-based swipe 索引（可选，纯透传）。 */
  tailSwipeIndex?: number;
}): Record<string, unknown> {
  const compaction = readCompactionSignal(params.transcriptPath);
  const body: Record<string, unknown> = {
    conversationId: params.conversationId,
    lastUserInput: params.lastUserInput,
    invocationNum: 0,
    initialNumSteps: params.initialNumSteps,
    secret: bridgeSecret,
  };
  const hookPluginDataDir = String(pluginDataDir ?? '').trim();
  if (hookPluginDataDir) body.hookPluginDataDir = hookPluginDataDir;
  const hookOverflowCacheDir = String(params.overflowCacheDir ?? '').trim();
  if (hookOverflowCacheDir) body.hookOverflowCacheDir = hookOverflowCacheDir;
  if (compaction.compactionCount > 0) {
    body.compactionCount = compaction.compactionCount;
  }
  if (compaction.latestCompactionId) {
    body.latestCompactionId = compaction.latestCompactionId;
  }
  // 并行 Swipe / 重抽透传：只在确有值时写入，缺省请求体与旧版逐字节一致。
  if (params.action) body.action = params.action;
  if (params.retryMode === 'swipe') body.retryMode = 'swipe';
  if (
    typeof params.tailSwipeCount === 'number' &&
    Number.isFinite(params.tailSwipeCount) &&
    params.tailSwipeCount >= 0
  ) {
    body.tailSwipeCount = Math.trunc(params.tailSwipeCount);
  }
  if (
    typeof params.tailSwipeIndex === 'number' &&
    Number.isFinite(params.tailSwipeIndex) &&
    params.tailSwipeIndex >= 0
  ) {
    body.tailSwipeIndex = Math.trunc(params.tailSwipeIndex);
  }
  return body;
}

/** 一次 /prepare 装配的脱敏结果（日志绝不出现正文与密钥）。 */
interface SidecarPrepareOutcome {
  /** ok 可直接投递；blocked 必须拒绝且绝不唤醒模型；failed 一律 502。 */
  kind: 'ok' | 'blocked' | 'failed';
  /** 失败时回给壳页的中性错误码（不含任何正文）。 */
  error: string;
  /** 本轮真正交给 agentapi send-message 的消息。 */
  outboundMessage: string;
  /** /prepare 的 action（未取到响应时为空串）。 */
  prepareAction: string;
  /** 本轮 turnToken（仅用于脱敏日志前 8 位）。 */
  turnToken: string;
  /** 幂等 / 旁路分支的原因码（仅日志）。 */
  bypassReason: string;
}


/* ------------------------------------------------------------------ *
 * 看门狗的 Launcher 侧接线：活跃度探针 + Bridge 等待态查询 + 单例管理
 * ------------------------------------------------------------------ */

/** 活跃度指纹最多统计的会话文件数（只读 stat，绝不读正文）。 */
const STALL_FINGERPRINT_MAX_FILES = 3;

/** Bridge 等待态巡检超时（短超时，绝不拖慢巡检节奏）。 */
const STALL_BRIDGE_PROBE_TIMEOUT_MS = 1_500;

/**
 * 解析本会话可用的只读活跃度文件（`transcript.jsonl` 与 `conversations/<cid>.db/.pb`）。
 *
 * 与 {@link isAgyConversationConfirmedDeleted} 使用同一套 appData 根目录推导，
 * 绝不写盘、绝不读取文件正文。
 */
function resolveSidecarActivityPaths(conversationId: string): string[] {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return [];
  const paths: string[] = [];
  const transcriptPath = resolveSidecarTranscriptPath(cid);
  if (transcriptPath) paths.push(transcriptPath);
  try {
    const appDataDir = resolveAgyAppDataDir();
    if (appDataDir) {
      const conversationsDir = path.join(appDataDir, 'conversations');
      for (const ext of ['.db', '.pb']) {
        const candidate = path.join(conversationsDir, cid + ext);
        if (pathExists(candidate)) paths.push(candidate);
      }
    }
  } catch {
    // 推导失败时只用 transcript。
  }
  return paths.slice(0, STALL_FINGERPRINT_MAX_FILES);
}

/**
 * 本机只读活跃度指纹：把若干会话文件的 `mtimeMs:size` 拼接成一个字符串。
 *
 * 任何文件都读不到时返回空串——看门狗据此判定「本机也拿不到活跃度」，
 * 与官方状态同时不可用时自动退出，绝不误报。
 */
export function readSidecarActivityFingerprint(
  conversationId: string,
  resolvePaths: (cid: string) => string[] = resolveSidecarActivityPaths,
): string {
  let files: string[];
  try {
    files = resolvePaths(String(conversationId ?? '').trim()) || [];
  } catch {
    return '';
  }
  const parts: string[] = [];
  for (const file of files) {
    if (!file) continue;
    try {
      const stat = fs.statSync(file);
      parts.push(String(stat.mtimeMs) + ':' + String(stat.size));
    } catch {
      // 该文件不存在 / 无权限：直接跳过。
    }
  }
  return parts.join('|');
}

/**
 * 只读查询 Bridge 是否仍处于 `awaiting_completion`。
 *
 * 依赖注入形态便于单测；Launcher 实际集成走短超时 GET `/status`
 * （与 {@link requestBridgeDebug} 同源），并顺带校验会话未被替换。
 * 任何网络 / 解析异常一律视为「不再等待」（保守停表），绝不因读不到状态而误报。
 */
export async function probeBridgeAwaitingCompletion(input: {
  conversationId: string;
  request: (endpoint: string) => Promise<{ ok: boolean; text: string }>;
}): Promise<boolean> {
  const cid = String(input.conversationId ?? '').trim();
  if (!cid) return false;
  try {
    const result = await input.request(
      '/api/plugins/agy-tavern-bridge/status?conversationId=' +
        encodeURIComponent(cid),
    );
    if (!result.ok) return false;
    const parsed: unknown = JSON.parse(result.text || 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const snapshot = parsed as Record<string, unknown>;
    // `/status` 回传 `buildStatusPayload`，是唯一稳定携带 `activeTurnState`
    // 的只读端点（`/ui/config` 只带开关与绑定，绝不含回合状态）。
    if (String(snapshot.activeTurnState ?? '').trim() !== 'awaiting_completion') {
      return false;
    }
    // 快照已明确归属别的会话（宿主切走）时，本回合不再由该看门狗负责。
    const owner = String(snapshot.payloadConversationId ?? '').trim();
    if (owner && owner !== cid) return false;
    return true;
  } catch {
    return false;
  }
}

/** 活跃看门狗登记表：同一 `conversationId` 单例（后启动的自动停掉旧实例）。 */
const activeTurnWatchdogs = new Map<string, TurnStallWatchdog>();

/** 每会话登记的最新 turnToken（用于识别「本回合已被新回合替换」）。 */
const activeTurnTokens = new Map<string, string>();

/**
 * 启动一个回合看门狗（同一 `conversationId` 自动停掉旧实例）。
 *
 * 所有副作用都收敛在注入的闭包里，{@link TurnStallWatchdog} 自身零副作用，
 * 单测可直接用假时钟 / 假回调驱动全部分支。
 */
export function startTurnStallWatchdog(input: {
  conversationId: string;
  turnToken: string;
  config?: Partial<TurnStallWatchdogConfig>;
  deps?: Partial<TurnStallWatchdogDeps>;
}): TurnStallWatchdog {
  const cid = String(input.conversationId ?? '').trim();
  const turnToken = String(input.turnToken ?? '').trim();
  stopTurnStallWatchdog(cid);

  let watchdog: TurnStallWatchdog | null = null;
  const deps: TurnStallWatchdogDeps = {
    now: () => Date.now(),
    fetchRunStatus: async (conversationId: string) =>
      fetchConversationRunStatus(conversationId, { timeoutMs: 1_500 }),
    readActivityFingerprint: (conversationId: string) =>
      readSidecarActivityFingerprint(conversationId),
    isTurnStillPending: async () => {
      // 已被同会话的新回合替换 / 已被手动停止时，立即判定为「不再等待」。
      if (!watchdog || activeTurnWatchdogs.get(cid) !== watchdog) return false;
      if (turnToken && activeTurnTokens.get(cid) !== turnToken) return false;
      return probeBridgeAwaitingCompletion({
        conversationId: cid,
        request: async (endpoint) => {
          const result = await requestBridgeDebug('GET', endpoint);
          return { ok: result.ok, text: result.text };
        },
      });
    },
    onAlert: (alert: TurnStallAlert) => {
      log(
        '[watchdog] 回合告警（cid=' +
          redactConversationId(cid) +
          '，turnToken=' +
          (turnToken.slice(0, CID_PREFIX_LIMIT) || '(none)') +
          '，kind=' +
          alert.kind +
          '，releaseLock=' +
          String(alert.releaseLock) +
          '）',
      );
      void deliverTurnStallAlert(cid, alert);
    },
    onStop: (reason: string) => {
      if (activeTurnWatchdogs.get(cid) === watchdog) {
        activeTurnWatchdogs.delete(cid);
        activeTurnTokens.delete(cid);
      }
      log(
        '[watchdog] 已停止（cid=' +
          redactConversationId(cid) +
          '，reason=' +
          reason +
          '）',
      );
    },
    ...input.deps,
  };

  watchdog = new TurnStallWatchdog({
    conversationId: cid,
    turnToken,
    config: input.config,
    deps,
  });
  activeTurnWatchdogs.set(cid, watchdog);
  activeTurnTokens.set(cid, turnToken);
  return watchdog.start();
}

/** 停掉指定会话的看门狗（不存在时静默返回）。 */
export function stopTurnStallWatchdog(conversationId: string): void {
  const key = String(conversationId ?? '').trim();
  const existing = activeTurnWatchdogs.get(key);
  activeTurnWatchdogs.delete(key);
  activeTurnTokens.delete(key);
  if (!existing) return;
  existing.stop('manual');
}

/** Launcher 退出时统一停掉全部看门狗，绝不留悬挂定时器。 */
export function stopAllTurnStallWatchdogs(): void {
  const all = [...activeTurnWatchdogs.values()];
  activeTurnWatchdogs.clear();
  activeTurnTokens.clear();
  for (const watchdog of all) watchdog.stop('manual');
}

/** 当前活跃看门狗数量（诊断 / 单测只读）。 */
export function countActiveTurnStallWatchdogs(): number {
  return activeTurnWatchdogs.size;
}

/**
 * 把看门狗告警投递到 Bridge `POST /hook-error`（经 SSE 广播 `HOOK_ALERT`）。
 *
 * 失败静默：告警通道绝不影响聊天主链路，也绝不重试。
 */
async function deliverTurnStallAlert(
  conversationId: string,
  alert: TurnStallAlert,
): Promise<void> {
  const target = resolveBridgePrepareTarget();
  if (!target || !bridgeSecret) return;
  await postSidecarBridgeJson(
    target,
    bridgeSecret,
    '/api/plugins/agy-tavern-bridge/hook-error',
    {
      conversationId,
      message: alert.message,
      releaseLock: alert.releaseLock,
      code: alert.kind,
      secret: bridgeSecret,
    },
    STALL_BRIDGE_PROBE_TIMEOUT_MS,
  );
}

/**
 * Aux Pane 第 2 轮起的提示词装配（Launcher 直连 /prepare）。
 *
 * 返回语义：
 * - ok：outboundMessage 已可用（装配结果，或 passthrough 的原消息）；
 * - blocked：服务端 0 Token 阻断，绝不调用 agentapi send-message；
 * - failed：网络 / 非 200 / JSON 解析失败，调用方必须 502 且绝不裸投递（防锁死回合锁）。
 */
async function prepareSidecarOutboundMessage(input: {
  conversationId: string;
  message: string;
  hookConfig: ReturnType<typeof readHookConfig>;
  /** 壳页透传的发送动作与末尾 swipe 状态（缺省时请求体与旧版逐字节一致）。 */
  sendOptions?: SidecarSendOptions;
}): Promise<SidecarPrepareOutcome> {
  const base: SidecarPrepareOutcome = {
    kind: 'ok',
    error: '',
    outboundMessage: input.message,
    prepareAction: '',
    turnToken: '',
    bypassReason: '',
  };

  // 桥接未就绪 / 无密钥：保持历史行为（原样投递），绝不因装配不可用阻断普通对话。
  if (!status.stReady || !(stPort > 0) || !bridgeSecret) {
    return { ...base, bypassReason: 'bridge_unavailable' };
  }

  // 显式旁路前缀（默认 !agy，可叠加 bridge-config.json 的 bypassPrefixes）：
  // 直通 Antigravity，绝不进酒馆，也绝不触发任何装配。
  if (
    isDirectBypassInput(input.message) ||
    (input.hookConfig.bypassPrefixes.length > 0 &&
      isDirectBypassInput(input.message, input.hookConfig.bypassPrefixes))
  ) {
    return { ...base, bypassReason: 'bypass_prefix' };
  }

  const overflowCacheDir = resolveOverflowCacheDir(pluginDataDir, input.hookConfig);
  const transcriptPath = resolveSidecarTranscriptPath(input.conversationId);
  const initialNumSteps = countTranscriptSteps(transcriptPath);
  // 本地托管走回环；`remoteStUrl` 纯代理时改走 `currentUpstreamOrigin()` 对应的上游。
  const target = resolveBridgePrepareTarget();
  if (!target) return { ...base, bypassReason: 'bridge_unavailable' };

  const response = await postSidecarBridgeJson(
    target,
    bridgeSecret,
    '/api/plugins/agy-tavern-bridge/prepare',
    buildSidecarPrepareBody({
      conversationId: input.conversationId,
      lastUserInput: input.message,
      initialNumSteps,
      transcriptPath,
      overflowCacheDir,
      action: input.sendOptions?.action ?? '',
      retryMode: input.sendOptions?.retryMode ?? '',
      tailSwipeCount: input.sendOptions?.tailSwipeCount,
      tailSwipeIndex: input.sendOptions?.tailSwipeIndex,
    }),
    SIDECAR_PREPARE_TIMEOUT_MS,
  );

  // 网络失败 / 非 200 / JSON 解析失败：严格 fail-closed，绝不把裸消息投递给模型。
  if (!response) {
    return {
      ...base,
      kind: 'failed',
      error: 'prepare_failed',
      bypassReason: 'prepare_unavailable',
    };
  }

  const action = String(response.action ?? '').trim().toLowerCase();
  const turnToken = String(response.turnToken ?? '').trim();

  if (action === 'block') {
    return {
      ...base,
      kind: 'blocked',
      error: extractPrepareBlockReason(response),
      prepareAction: 'block',
      turnToken,
    };
  }

  if (action === 'inject') {
    const chunks = response.overflowChunks;
    if (Array.isArray(chunks) && chunks.length > 0) {
      // 分片必须先落盘：systemMessage 里的 read_file 指引必须指向真实存在的文件。
      const written = writeSidecarOverflowChunks(
        overflowCacheDir,
        input.conversationId,
        chunks,
      );
      log(
        '[_sidecar/send-message] 溢出分片落盘（cid=' +
          redactConversationId(input.conversationId) +
          '，written=' + written.written +
          '，failed=' + written.failed + '）',
      );
    }
    // 必须同步写 hook-sessions.json：随后的 Stop Hook 靠 lastTurnToken 调 /complete，
    // 完成酒馆回写并触发 TURN_COMPLETED 释放前端回合锁。
    upsertHookSession(pluginDataDir, input.conversationId, {
      mode: 'bridge',
      pausedByMismatch: response.pausedByMismatch === true,
      overflowDir: path.join(
        overflowCacheDir,
        sanitizeOverflowDirName(input.conversationId),
      ),
      ...(turnToken ? { lastTurnToken: turnToken } : {}),
    });
    const systemMessage = String(response.systemMessage ?? '').trim();
    return {
      ...base,
      outboundMessage: systemMessage || input.message,
      prepareAction: 'inject',
      turnToken,
    };
  }

  // passthrough（含未识别的 action）：原样投递，但绝不裸丢消息。
  return {
    ...base,
    prepareAction: action || 'passthrough',
    turnToken,
  };
}

/**
 * Step 4：`POST /_sidecar/send-message` —— 仅限本机 Aux Pane 壳页通过 `x-sidecar-token` 调用。
 *
 * 合规红线：严禁暴露给外部远程 HTTP；仅接受本机回环 + 有效 `ANTIGRAVITY_SIDECAR_UI_TOKEN`，
 * 通过官方 `ANTIGRAVITY_AGENTAPI_EXE` 执行
 * `agentapi send-message --title=User Input <cid> <msg>`（中性标题仅供 Hook 识别本插件代发）。
 *
 * Step 5（真机铁证）：Antigravity 只在真实 USER_INPUT 时触发 PreInvocation，
 * `agentapi send-message` 唤醒的 SYSTEM_MESSAGE 不会触发该 Hook。因此第 2 轮起的
 * 续聊 / Regenerate / Swipe / Continue 必须在这里先直连本机 Bridge 的 `/prepare`
 * 完成装配（落盘中性分片 + 同步 `hook-sessions.json` 的 `lastTurnToken`），
 * 再把装配好的 `systemMessage` 交给 `agentapi send-message` 唤醒模型；
 * 这样随后的 Stop Hook 才能带着新 turnToken 调 `/complete` 回写酒馆并触发
 * `TURN_COMPLETED` 释放前端回合锁。
 */
async function handleSidecarSendMessagePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  const expectedToken = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();
  const providedToken = headerValueOf(req, 'x-sidecar-token');
  if (!expectedToken || !verifyBridgeSecretToken(providedToken, expectedToken)) {
    sendJson(res, 403, { ok: false, error: 'invalid_sidecar_token' });
    return;
  }
  const agentApiExe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim();
  if (!agentApiExe) {
    sendJson(res, 503, { ok: false, error: 'agentapi_unavailable' });
    return;
  }
  const body = await readJsonRequestBody(req);
  if (!body) {
    sendJson(res, 400, { ok: false, error: 'invalid_body' });
    return;
  }
  const conversationId = String(body.conversationId ?? '').trim();
  const message = String(body.message ?? '').trim();
  if (!conversationId || !message) {
    sendJson(res, 400, { ok: false, error: 'missing_fields' });
    return;
  }
  // 投递前 <0.1ms 本地校验：目标 AGY 会话已被删除时绝不打到死会话上。
  if (isAgyConversationConfirmedDeleted(conversationId)) {
    log(
      `[_sidecar/send-message] 已拦截：目标 AGY 会话不存在（cid=${redactConversationId(
        conversationId,
      )}，已丢弃本次投递）`,
    );
    sendJson(res, 410, { ok: false, error: 'conversation_deleted' });
    return;
  }
  const startedAt = Date.now();
  const cidShort = redactConversationId(conversationId);
  // 并行 Swipe / 重抽透传：只解析一次，装配与日志共用同一份归一化结果。
  const sendOptions = parseSidecarSendOptions(body);

  // ---- 阶段 ①：直连本机 Bridge 完成提示词装配（失败严格 fail-closed）----
  let prepared: SidecarPrepareOutcome;
  try {
    prepared = await prepareSidecarOutboundMessage({
      conversationId,
      message,
      hookConfig: readHookConfig(pluginDataDir),
      sendOptions,
    });
  } catch (error) {
    // 装配链路的任何意外异常都绝不能退化成裸消息投递（否则会锁死前端回合锁）。
    log(
      `[_sidecar/send-message] 装配异常（cid=${cidShort}，` +
        `error=${error instanceof Error ? error.name : 'unknown'}）`,
    );
    prepared = {
      kind: 'failed',
      error: 'prepare_failed',
      outboundMessage: message,
      prepareAction: '',
      turnToken: '',
      bypassReason: 'prepare_exception',
    };
  }

  const tokenShort = (value: string): string =>
    String(value ?? '').trim().slice(0, CID_PREFIX_LIMIT) || '(none)';
  // 脱敏透传摘要：只暴露动作枚举与 swipe 计数，绝不含任何聊天正文或密钥。
  const retryModeTag =
    sendOptions.retryMode === 'swipe' ? 'swipe' : (sendOptions.action || 'none');
  const swipeTag =
    (sendOptions.tailSwipeCount === undefined ? '-' : String(sendOptions.tailSwipeCount)) +
    '/' +
    (sendOptions.tailSwipeIndex === undefined ? '-' : String(sendOptions.tailSwipeIndex));

  if (prepared.kind === 'failed') {
    log(
      `[_sidecar/send-message] 装配失败，已丢弃本次投递（cid=${cidShort}，` +
        `prepareAction=${prepared.prepareAction || 'none'}，` +
        `reason=${prepared.bypassReason || 'prepare_unavailable'}，` +
        `elapsedMs=${Date.now() - startedAt}）`,
    );
    sendJson(res, 502, { ok: false, error: 'prepare_failed' });
    return;
  }

  if (prepared.kind === 'blocked') {
    // 0 Token 阻断：这是装配链路的正常判定，因此回 409 + 中性原因。
    log(
      `[_sidecar/send-message] 装配判定阻断（cid=${cidShort}，` +
        `prepareAction=block，turnToken=${tokenShort(prepared.turnToken)}，` +
        `elapsedMs=${Date.now() - startedAt}）`,
    );
    sendJson(res, 409, {
      ok: false,
      error: prepared.error || 'blocked',
    });
    return;
  }

  const outboundMessage = String(prepared.outboundMessage ?? '').trim() || message;

  // ---- 阶段 ②：把装配结果交给官方 agentapi 唤醒模型 ----
  await new Promise<void>((resolve) => {
    execFile(
      agentApiExe,
      [
        'agentapi',
        'send-message',
        `--title=${SIDECAR_SEND_MESSAGE_TITLE}`,
        conversationId,
        outboundMessage,
      ],
      { timeout: 15_000, windowsHide: true },
      (error, stdout, stderr) => {
        const elapsedMs = Date.now() - startedAt;
        const parsed = parseAgentApiJson(stdout);
        const parsedError = parsed?.error;
        const prepareAction = prepared.prepareAction || 'none';
        const turnToken = tokenShort(prepared.turnToken);
        const outboundLen = Buffer.byteLength(outboundMessage, 'utf8');
        if (error || parsedError) {
          const detail = parsedError
            ? String(parsedError)
            : String(error?.message ?? 'unknown');
          log(
            `[_sidecar/send-message] 失败（cid=${cidShort}，` +
              `prepareAction=${prepareAction}，turnToken=${turnToken}，` +
              `outboundLen=${outboundLen}，elapsedMs=${elapsedMs}，` +
              `retryMode=${retryModeTag}，swipe=${swipeTag}，error=${detail}，` +
              `stderr=${summarizeAgentApiOutput(stderr)}，stdout=${summarizeAgentApiOutput(stdout)}）`,
          );
          sendJson(res, 500, { ok: false, error: parsedError ? detail : 'agentapi_failed' });
        } else {
          log(
            `[_sidecar/send-message] 已投递（cid=${cidShort}，` +
              `prepareAction=${prepareAction}，turnToken=${turnToken}，` +
              `outboundLen=${outboundLen}，elapsedMs=${elapsedMs}，` +
              `retryMode=${retryModeTag}，swipe=${swipeTag}）`,
          );
          // 仅当拿到本轮 turnToken 时才启动活跃度看门狗：
          // 没有 turnToken 就无法把「新回合」与「旧回合」区分开，一律不启动以免误报。
          if (prepared.turnToken) {
            try {
              startTurnStallWatchdog({
                conversationId,
                turnToken: prepared.turnToken,
              });
            } catch {
              // 看门狗启动失败绝不影响本次投递结果。
            }
          }
          sendJson(res, 200, { ok: true });
        }
        resolve();
      },
    );
  });
}

/**
 * Windows 盘符路径的统一匹配：覆盖 `file:///D:/…`、`file://D:/…`、
 * `/D:/…`、`D:/…`（反斜杠已在调用前转正斜杠）四种常见形态。
 */
const WINDOWS_DRIVE_URI_PATTERN = /^(?:file:\/\/\/?|\/)?([a-zA-Z]):(\/.*|$)/i;

/** 纯协议根（`file:///`、`file://` 等）不参与末尾斜杠裁剪，避免退化成 `file:`。 */
const SCHEME_ONLY_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/{0,3}$/;

/** 去掉路径末尾多余 `/`（协议根保持原样）。 */
function stripTrailingSlashes(value: string): string {
  if (SCHEME_ONLY_PATTERN.test(value)) return value;
  return value.replace(/\/+$/, '');
}

/**
 * Step 4：归一化单个 `file://` 工作区 URI（与官方 `workspace-change` 推送同构）。
 *
 * 处理 `%3A` 等百分号编码、反斜杠转正斜杠、Windows 盘符统一小写、去除末尾多余
 * `/`；非字符串 / 空串 / 非法编码一律返回空串（调用方据此跳过）。
 *
 * Windows 盘符路径统一收敛为 `file:///<drive>:<rest>`（全小写），保证裸路径、
 * 单 / 双 / 三斜杠、`%3A` 编码与大小写差异产出同一个缓存键；POSIX 路径与
 * 其他 URI 保持大小写敏感，仅做末尾斜杠裁剪。
 */
export function normalizeWorkspaceUri(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (!value) return '';
  // 宿主推送的可能是已解码形态，也可能是百分号编码：最多解码两次（幂等），
  // 解码失败即保留原文，绝不因为单层编码损坏而丢弃 URI。
  if (value.includes('%')) {
    for (let pass = 0; pass < 2; pass += 1) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // 单层编码损坏：放弃解码，按原始文本继续归一化路径分隔符。
        break;
      }
    }
  }
  value = value.replace(/\\/g, '/').trim();

  // Windows 盘符路径：无论是否带 scheme、斜杠数量与盘符大小写，一律收敛为
  // `file:///<drive>:<rest>`（Windows 文件系统大小写不敏感，路径也统一小写）。
  const driveMatch = WINDOWS_DRIVE_URI_PATTERN.exec(value);
  if (driveMatch) {
    const drive = (driveMatch[1] ?? '').toLowerCase();
    const rest = (driveMatch[2] ?? '').toLowerCase();
    return stripTrailingSlashes(`file:///${drive}:${rest}`);
  }

  // 裸 POSIX 绝对路径补全为 `file:///…`；`//server/share` 等双斜杠形态不猜测。
  if (value.startsWith('/') && !value.startsWith('//')) {
    value = `file://${value}`;
  }
  return stripTrailingSlashes(value);
}

/**
 * Step 4：把一组工作区 URI 归一化为可比较的缓存键（`\n` 拼接）。
 *
 * 过滤空项 → 归一化 → 去重 → 字典序排序；空数组返回 `''`，任何异常都降级为空串。
 */
export function buildWorkspaceUrisKey(uris: unknown): string {
  if (!Array.isArray(uris)) return '';
  const unique = new Set<string>();
  for (const item of uris) {
    const normalized = normalizeWorkspaceUri(item);
    if (normalized) unique.add(normalized);
  }
  if (unique.size === 0) return '';
  return Array.from(unique).sort().join('\n');
}

/**
 * Step 4：从 `agentapi get-conversation-metadata` 的 JSON 响应提取工作区 URI。
 *
 * 优先 `metadata.workspaceUris`；缺失或为空时回退
 * `metadata.workspaces[].workspaceFolderAbsoluteUri`；全部失败返回空数组。
 */
export function extractMetadataWorkspaceUris(
  parsed: Record<string, unknown> | null,
): string[] {
  if (!parsed || typeof parsed !== 'object') return [];
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const response = asRecord(parsed.response);
  const conversationMetadata =
    asRecord(response?.conversationMetadata) ??
    asRecord(response?.conversation_metadata) ??
    asRecord(parsed.conversationMetadata) ??
    asRecord(parsed.conversation_metadata);
  const scopes: Record<string, unknown>[] = [];
  const metadata = asRecord(conversationMetadata?.metadata);
  if (metadata) scopes.push(metadata);
  if (conversationMetadata) scopes.push(conversationMetadata);

  for (const scope of scopes) {
    const direct = scope.workspaceUris;
    if (!Array.isArray(direct)) continue;
    const uris = direct.filter(
      (item): item is string => typeof item === 'string' && item.trim() !== '',
    );
    if (uris.length > 0) return uris;
  }
  for (const scope of scopes) {
    const workspaces = scope.workspaces;
    if (!Array.isArray(workspaces)) continue;
    const uris: string[] = [];
    for (const item of workspaces) {
      const record = asRecord(item);
      if (!record) continue;
      const uri =
        record.workspaceFolderAbsoluteUri ??
        record.workspaceFolderAbsoluteURI ??
        record.workspace_folder_absolute_uri;
      if (typeof uri === 'string' && uri.trim()) uris.push(uri);
    }
    if (uris.length > 0) return uris;
  }
  return [];
}

/**
 * Step 4：工作区集合 → 真实 projectId 的内存缓存（只在拿到权威证据时写入）。
 */
const workspaceProjectIdCache = new Map<string, string>();

/** 单次候选项目最多探测的会话数（防止历史极多时调用爆炸）。 */
const MAX_WORKSPACE_PROJECT_CANDIDATES = 20;

/** 单次 `get-conversation-metadata` 探测超时（毫秒）。 */
const CONVERSATION_METADATA_TIMEOUT_MS = 3_000;

/** 并发探测的真实项目数上限。 */
const WORKSPACE_PROBE_CONCURRENCY = 4;

/** 有效 projectId：非空且不是官方的 `outside-of-project`。 */
function isUsableProjectId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const projectId = value.trim();
  if (!projectId) return false;
  return projectId.toLowerCase() !== 'outside-of-project';
}

/** 从 `get-conversation-metadata` 响应提取 projectId（缺失 / 非法一律返回空串）。 */
function extractMetadataProjectId(parsed: Record<string, unknown> | null): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const response = asRecord(parsed.response);
  const conversationMetadata =
    asRecord(response?.conversationMetadata) ??
    asRecord(response?.conversation_metadata) ??
    asRecord(parsed.conversationMetadata) ??
    asRecord(parsed.conversation_metadata);
  const metadata = asRecord(conversationMetadata?.metadata);
  const raw = metadata?.projectId ?? metadata?.project_id ?? conversationMetadata?.projectId;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 读取一条会话的权威元数据（projectId + 工作区 URI），任何失败都降级为空值。
 *
 * 子进程环境显式剔除宿主注入的虚拟 `ANTIGRAVITY_PROJECT_ID`，避免探测结果被
 * Sidecar 进程自身的项目上下文污染（本项目行为本就依赖 `metadata`，删除后更干净）。
 */
function readConversationMetadata(
  agentApiExe: string,
  conversationId: string,
): Promise<{ projectId: string; workspaceUris: string[] }> {
  return new Promise((resolve) => {
    const cid = String(conversationId ?? '').trim();
    if (!agentApiExe || !cid) {
      resolve({ projectId: '', workspaceUris: [] });
      return;
    }
    try {
      execFile(
        agentApiExe,
        ['agentapi', 'get-conversation-metadata', cid],
        {
          timeout: CONVERSATION_METADATA_TIMEOUT_MS,
          windowsHide: true,
          env: buildAgentApiEnv(),
        },
        (error, stdout) => {
          if (error) {
            resolve({ projectId: '', workspaceUris: [] });
            return;
          }
          const parsed = parseAgentApiJson(stdout);
          if (!parsed) {
            resolve({ projectId: '', workspaceUris: [] });
            return;
          }
          resolve({
            projectId: extractMetadataProjectId(parsed),
            workspaceUris: extractMetadataWorkspaceUris(parsed),
          });
        },
      );
    } catch {
      resolve({ projectId: '', workspaceUris: [] });
    }
  });
}

/** 把「工作区集合 → projectId」写入缓存（仅在两侧证据都非空时）。 */
function rememberWorkspaceProjectId(workspaceUris: unknown, projectId: unknown): void {
  if (!isUsableProjectId(projectId)) return;
  const key = buildWorkspaceUrisKey(workspaceUris);
  if (!key) return;
  workspaceProjectIdCache.set(key, projectId.trim());
}

/** 清除与失效 projectId 相关的缓存项（含本次工作区集合）。 */
function forgetWorkspaceProjectId(workspaceUris: unknown, projectId: unknown): void {
  const key = buildWorkspaceUrisKey(workspaceUris);
  if (key) workspaceProjectIdCache.delete(key);
  if (!isUsableProjectId(projectId)) return;
  const stale = projectId.trim();
  for (const [cacheKey, cachedProjectId] of workspaceProjectIdCache) {
    if (cachedProjectId === stale) workspaceProjectIdCache.delete(cacheKey);
  }
}

/**
 * 复制当前进程环境，并剔除宿主注入的虚拟项目 ID（`ANTIGRAVITY_PROJECT_ID`）。
 *
 * 新建 / 读取会话的归属只应由本插件显式传入，绝不能让 Sidecar 进程里的虚拟项目
 * 泄漏进 `agentapi` 子进程。Windows 的环境变量名大小写不敏感，因此按大写比较删除。
 */
function buildAgentApiEnv(projectId?: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ANTIGRAVITY_PROJECT_ID') delete env[key];
  }
  if (typeof projectId === 'string' && projectId) {
    env.ANTIGRAVITY_PROJECT_ID = projectId;
  }
  return env;
}

/** `projectId` 的解析来源（仅用于脱敏日志）。 */
export type NewConversationProjectSource =
  | 'conversation'
  | 'workspace-cache'
  | 'workspace-match'
  | 'none';

/** 首个工作区 URI 的形态（仅枚举词，绝不包含任何真实路径）。 */
export type NewConversationTargetScheme =
  | 'file'
  | 'winpath'
  | 'posix'
  | 'other'
  | 'none';

/** 「新建对话」归属探测的脱敏诊断信息（只含计数、枚举词与短错误码）。 */
export interface NewConversationProbeDiag {
  /** 本次实际调用 `get-conversation-metadata` 的会话数。 */
  probedCount: number;
  /** 其中能读到非空工作区集合的会话数。 */
  withWsCount: number;
  /** 首个原始工作区 URI 的形态分类。 */
  targetScheme: NewConversationTargetScheme;
  /**
   * 检测到 `listConversations` 失败时的**脱敏**短码（如 `ETIMEDOUT` / `HTTP_500` / `FAILED`）。
   * 列举成功时省略（不写 `'ok'`），未发起列举时同样省略。
   */
  listError?: string;
}

/** 把列举失败结果压成脱敏短码：只用 `errorCode` 或 `HTTP_<status>`，绝不带 URL / 正文。 */
function describeListConversationsError(listed: {
  errorCode?: string;
  status?: number;
}): string {
  const code = typeof listed?.errorCode === 'string' ? listed.errorCode.trim() : '';
  if (code) return code;
  const status = typeof listed?.status === 'number' ? listed.status : 0;
  return status > 0 ? `HTTP_${status}` : 'FAILED';
}

/** 按原始文本形态分类首个工作区 URI（不做归一化，避免掩盖真实形态）。 */
function classifyWorkspaceUriScheme(raw: unknown): NewConversationTargetScheme {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return 'none';
  if (/^file:\/\//i.test(value)) return 'file';
  if (/^[a-zA-Z]:[\\/]/.test(value)) return 'winpath';
  if (/^\//.test(value)) return 'posix';
  return 'other';
}

/**
 * Step 4：为「新建对话」确定性地解析真实 projectId（三级策略，绝不猜测）。
 *
 * 级别 1：本页面已有 conversationId → 只认它自己的 `metadata.projectId`；
 * 级别 2：空白 `+` 页 → 用当前工作区集合精确匹配历史会话的工作区集合；
 * 级别 3：无工作区 / 未命中 → 返回空串（调用方按「默认未分类」创建）。
 *
 * 安全边界：只返回结构化结果，绝不打印聊天正文、完整 URI 或任何密钥；
 * `diag` 仅包含探测计数与枚举词，同样完全脱敏。
 */
export async function resolveProjectIdForNewConversation(input: {
  conversationId?: unknown;
  workspaceUris?: unknown;
  agentApiExe?: unknown;
  /** 隔离单测注入：默认走真实 `agentapi get-conversation-metadata`。 */
  readMetadata?: (
    agentApiExe: string,
    conversationId: string,
  ) => Promise<{ projectId: string; workspaceUris: string[] }>;
  /** 隔离单测注入：默认走真实官方 `ConversationService/ListConversations`。 */
  listConversations?: typeof listConversations;
}): Promise<{
  projectId: string;
  source: NewConversationProjectSource;
  diag?: NewConversationProbeDiag;
}> {
  const conversationId =
    typeof input?.conversationId === 'string' ? input.conversationId.trim() : '';
  const agentApiExe = typeof input?.agentApiExe === 'string' ? input.agentApiExe.trim() : '';
  const rawUris = Array.isArray(input?.workspaceUris) ? input.workspaceUris : [];
  // 生产路径恒用真实实现；隔离单测可完全注入，保证零网络、零子进程。
  const readMetadata =
    typeof input?.readMetadata === 'function' ? input.readMetadata : readConversationMetadata;
  const listConv =
    typeof input?.listConversations === 'function'
      ? input.listConversations
      : listConversations;
  const targetKey = buildWorkspaceUrisKey(rawUris);
  const targetScheme = classifyWorkspaceUriScheme(rawUris[0]);
  const diag = (
    probedCount: number,
    withWsCount: number,
    listError?: string,
  ): NewConversationProbeDiag => ({
    probedCount,
    withWsCount,
    targetScheme,
    ...(listError ? { listError } : {}),
  });

  // 级别 1：当前已有会话 —— 唯一权威来源是它自己的元数据。
  if (conversationId) {
    if (!agentApiExe) return { projectId: '', source: 'none', diag: diag(0, 0) };
    const meta = await readMetadata(agentApiExe, conversationId);
    const withWs = meta.workspaceUris.length > 0 ? 1 : 0;
    if (!isUsableProjectId(meta.projectId)) {
      return { projectId: '', source: 'none', diag: diag(1, withWs) };
    }
    const projectId = meta.projectId.trim();
    rememberWorkspaceProjectId(rawUris, projectId);
    rememberWorkspaceProjectId(meta.workspaceUris, projectId);
    return { projectId, source: 'conversation', diag: diag(1, withWs) };
  }

  // 级别 3 前置：没有工作区集合就没有任何可比对的候选。
  if (!targetKey || !agentApiExe) return { projectId: '', source: 'none', diag: diag(0, 0) };

  // 级别 2：空白 `+` 页 —— 先查内存缓存（历史已确认的精确集合）。
  const cached = workspaceProjectIdCache.get(targetKey);
  if (isUsableProjectId(cached)) {
    return { projectId: cached.trim(), source: 'workspace-cache', diag: diag(0, 0) };
  }

  // pageSize=100 的实测耗时可达 ~2500ms：显式放宽到 6s，避免稳定撞上默认超时墙。
  const listed = await listConv({ pageSize: 100, timeoutMs: 6_000 });
  if (!listed.ok) {
    return {
      projectId: '',
      source: 'none',
      diag: diag(0, 0, describeListConversationsError(listed)),
    };
  }
  // 按 item.projectId 去重，每个真实项目只保留 1 条代表会话。
  const candidatesByProject = new Map<string, string>();
  for (const item of listed.conversations) {
    if (!isUsableProjectId(item?.projectId)) continue;
    const projectId = item.projectId.trim();
    if (candidatesByProject.has(projectId)) continue;
    const cid = typeof item.conversationId === 'string' ? item.conversationId.trim() : '';
    if (!cid) continue;
    candidatesByProject.set(projectId, cid);
    if (candidatesByProject.size >= MAX_WORKSPACE_PROJECT_CANDIDATES) break;
  }
  const candidates = Array.from(candidatesByProject.entries());
  let probedCount = 0;
  let withWsCount = 0;
  for (let index = 0; index < candidates.length; index += WORKSPACE_PROBE_CONCURRENCY) {
    const batch = candidates.slice(index, index + WORKSPACE_PROBE_CONCURRENCY);
    const probed = await Promise.all(
      batch.map(async ([projectId, cid]) => ({
        projectId,
        meta: await readMetadata(agentApiExe, cid),
      })),
    );
    probedCount += probed.length;
    for (const { projectId, meta } of probed) {
      const candidateKey = buildWorkspaceUrisKey(meta.workspaceUris);
      if (!candidateKey) continue;
      withWsCount += 1;
      workspaceProjectIdCache.set(candidateKey, projectId);
      if (candidateKey === targetKey) {
        return { projectId, source: 'workspace-match', diag: diag(probedCount, withWsCount) };
      }
    }
  }
  // 级别 3：精确集合匹配未命中 —— 绝不猜测其他项目。
  return { projectId: '', source: 'none', diag: diag(probedCount, withWsCount) };
}

/* ------------------------------------------------------------------ *
 * Step 17b：官方 `ConversationService/GetConversation` projectId 回落探针
 * ------------------------------------------------------------------ */

/** `GetConversation` 回落探针的短超时（毫秒）：只是锦上添花，绝不拖住建档。 */
const GET_CONVERSATION_TIMEOUT_MS = 2_000;

/**
 * 从官方 `GetConversation` 响应中提取 `projectId`。
 *
 * 兼容 `conversation.metadata.projectId`（官方真实形态）、顶层
 * `metadata.projectId`，以及 proto JSON 的 snake_case 变体。
 */
export function extractGetConversationProjectId(parsed: unknown): string {
  const asRecord = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const root = asRecord(parsed);
  if (!root) return '';
  const conversation = asRecord(root.conversation);
  const scopes = [conversation?.metadata, root.metadata, asRecord(root.conversation)];
  for (const scope of scopes) {
    const record = asRecord(scope);
    if (!record) continue;
    const raw = record.projectId ?? record.project_id;
    if (isUsableProjectId(raw)) return String(raw).trim();
  }
  return '';
}

/**
 * 路径 1b：`agentapi get-conversation-metadata` 不可用时，回落到本机官方
 * `product.v1.ConversationService/GetConversation` 直接读源会话的 `projectId`。
 *
 * 复用已导入的 `node:http`（`postCreateConversationOnce`）、`parseLsAddress` 与
 * `ANTIGRAVITY_CSRF_TOKEN`：零第三方依赖、短超时（2000ms）、任何异常一律降级为
 * 空串，绝不 throw、绝不猜测。CSRF 令牌只出现在请求头，绝不落日志。
 */
async function fetchGetConversationProjectId(
  conversationId: string,
): Promise<string> {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return '';
  const address = parseLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!address || !csrfToken) return '';
  const response = await postCreateConversationOnce(
    'GetConversation',
    { conversationId: cid },
    address,
    csrfToken,
    GET_CONVERSATION_TIMEOUT_MS,
  );
  if (!response.ok || !response.body) return '';
  try {
    return extractGetConversationProjectId(JSON.parse(response.body));
  } catch {
    return '';
  }
}

/**
 * Step 17：为「✨ 换新会话」/「预约新会话」确定性解析新会话应归属的真实 `projectId`。
 *
 * 解析优先级（全部是**确定性证据**，任一步都不允许猜测）：
 * 1a. 源会话自身的 `agentapi get-conversation-metadata`（首选权威来源）；
 * 1b. 1a 未命中（`ANTIGRAVITY_AGENTAPI_EXE` 缺失 / 子进程偶发失败）时，回落
 *     本机官方 `ConversationService/GetConversation` 的
 *     `conversation.metadata.projectId`；
 * 2.  仍无源会话（或无证据）但调用方显式提供了 `workspaceUris` 时，复用
 *     `resolveProjectIdForNewConversation` 的**工作区集合精确匹配**（缓存命中
 *     → `workspace-cache`，探测命中 → `workspace-match`），未命中一律空串。
 *
 * 安全边界：绝不回落到「最近活跃会话」、绝不按时间 / 相似度猜测项目；
 * 拿不到证据就返回 `''` / `'none'`，由调用方按「默认未分类」建档——
 * 宁可不归属也绝不归错项目。
 */
export async function resolveProjectIdForFreshSession(input: {
  sourceConversationId?: unknown;
  /** 调用方显式提供的工作区集合（仅在源会话读不到归属时用于精确匹配）。 */
  workspaceUris?: unknown;
  agentApiExe?: unknown;
  /** 隔离单测注入：默认走真实 `agentapi get-conversation-metadata`。 */
  readMetadata?: (
    agentApiExe: string,
    conversationId: string,
  ) => Promise<{ projectId: string; workspaceUris: string[] }>;
  /** 隔离单测注入：默认走真实官方 `ConversationService/GetConversation`。 */
  fetchGetConversationProjectId?: (conversationId: string) => Promise<string>;
  /** 隔离单测注入：默认走真实官方 `ConversationService/ListConversations`。 */
  listConversations?: typeof listConversations;
}): Promise<{
  projectId: string;
  source: NewConversationProjectSource;
  diag?: NewConversationProbeDiag;
}> {
  const sourceConversationId =
    typeof input?.sourceConversationId === 'string'
      ? input.sourceConversationId.trim()
      : '';
  const agentApiExe =
    typeof input?.agentApiExe === 'string' ? input.agentApiExe.trim() : '';
  const readMetadata =
    typeof input?.readMetadata === 'function'
      ? input.readMetadata
      : readConversationMetadata;
  const fetchProjectId =
    typeof input?.fetchGetConversationProjectId === 'function'
      ? input.fetchGetConversationProjectId
      : fetchGetConversationProjectId;

  // ---- 路径 1a：源会话自身的权威元数据（agentapi）----
  if (sourceConversationId && agentApiExe) {
    try {
      const meta = await readMetadata(agentApiExe, sourceConversationId);
      if (isUsableProjectId(meta?.projectId)) {
        const projectId = meta.projectId.trim();
        // 仅在两侧证据都非空时记缓存（源会话自己的工作区集合）。
        rememberWorkspaceProjectId(meta.workspaceUris, projectId);
        return { projectId, source: 'conversation' };
      }
    } catch {
      // 子进程偶发失败：继续走路径 1b 的官方 RPC 回落。
    }
  }

  // ---- 路径 1b：回落官方 GetConversation（conversation.metadata.projectId）----
  if (sourceConversationId) {
    try {
      const fallback = await fetchProjectId(sourceConversationId);
      if (isUsableProjectId(fallback)) {
        return { projectId: fallback.trim(), source: 'conversation' };
      }
    } catch {
      // 回落同样失败：继续走路径 2（若调用方给了工作区集合）。
    }
  }

  // ---- 路径 2：调用方显式给出的工作区集合 → 确定性精确匹配 ----
  const rawUris = Array.isArray(input?.workspaceUris) ? input.workspaceUris : [];
  if (rawUris.length > 0) {
    const resolved = await resolveProjectIdForNewConversation({
      workspaceUris: rawUris,
      ...(agentApiExe ? { agentApiExe } : {}),
      readMetadata,
      ...(typeof input?.listConversations === 'function'
        ? { listConversations: input.listConversations }
        : {}),
    });
    if (isUsableProjectId(resolved.projectId)) {
      return {
        projectId: resolved.projectId.trim(),
        source: resolved.source,
        ...(resolved.diag ? { diag: resolved.diag } : {}),
      };
    }
    return { projectId: '', source: 'none', ...(resolved.diag ? { diag: resolved.diag } : {}) };
  }

  // 无源会话、无工作区集合：零探测、零猜测。
  return { projectId: '', source: 'none' };
}

/** Step 17 建档短超时（毫秒）：空白建档本身极快，绝不允许拖住用户点击。 */
const CREATE_CONVERSATION_TIMEOUT_MS = 3_000;

/** 单次响应最大字节数（防御异常服务端无限吐字节）。 */
const CREATE_CONVERSATION_MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Step 17：直接向官方 `product.v1.ConversationService/CreateConversation` 发一次
 * `node:http` 请求（零第三方依赖，短超时，绝不 throw）。
 *
 * CSRF 令牌只出现在请求头里，绝不写日志、绝不回传、绝不落盘。
 */
function postCreateConversationOnce(
  method: string,
  payload: Record<string, unknown>,
  address: { host: string; port: number; protocol?: 'http:' | 'https:' },
  csrfToken: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: string; errorCode?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: {
      ok: boolean;
      status: number;
      body: string;
      errorCode?: string;
    }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const hostLower = String(address.host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!isLoopbackAddress(hostLower) && hostLower !== 'localhost' && !/^127\./.test(hostLower)) {
      finish({ ok: false, status: 0, body: '', errorCode: 'NON_LOOPBACK_REJECTED' });
      return;
    }
    const bodyBuffer = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
    const transport = address.protocol === 'https:' ? https : http;
    let request: http.ClientRequest;
    try {
      request = transport.request(
        {
          host: address.host,
          port: address.port,
          path: `/product.v1.ConversationService/${method}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(bodyBuffer.length),
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrfToken,
          },
        },
        (response) => {
          const status = Number(response.statusCode ?? 0);
          const chunks: Buffer[] = [];
          let total = 0;
          response.on('data', (chunk: Buffer | string) => {
            const buffer =
              typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buffer.length;
            if (total > CREATE_CONVERSATION_MAX_RESPONSE_BYTES) {
              response.destroy();
              finish({ ok: false, status, body: '', errorCode: 'RESPONSE_TOO_LARGE' });
              return;
            }
            chunks.push(buffer);
          });
          response.on('end', () => {
            finish({
              ok: status >= 200 && status < 300,
              status,
              body: chunks.length > 0
                ? Buffer.concat(chunks).toString('utf8')
                : '',
            });
          });
          response.on('error', (error: NodeJS.ErrnoException) =>
            finish({
              ok: false,
              status,
              body: '',
              errorCode: String(error?.code || 'RES_ERROR'),
            }),
          );
          response.on('aborted', () => finish({ ok: false, status, body: '', errorCode: 'ABORTED' }));
        },
      );
    } catch (error) {
      finish({
        ok: false,
        status: 0,
        body: '',
        errorCode: String((error as NodeJS.ErrnoException)?.code || 'REQ_THROW'),
      });
      return;
    }
    request.on('error', (error: NodeJS.ErrnoException) =>
      finish({
        ok: false,
        status: 0,
        body: '',
        errorCode: String(error?.code || 'REQ_ERROR'),
      }),
    );
    try {
      request.setTimeout(timeoutMs, () => {
        request.destroy();
        finish({ ok: false, status: 0, body: '', errorCode: 'TIMEOUT' });
      });
    } catch {
      // setTimeout 异常不影响后续写入，保守按请求失败处理。
    }
    request.end(bodyBuffer);
  });
}

/**
 * 解析官方 `CreateConversation` 响应里被回写的标题（未回写一律空串）。
 *
 * 仅用于判断「建档时携带的标题是否已被官方接受」，避免无谓的二次改名。
 */
function extractCreatedConversationTitle(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const record = parsed as Record<string, any>;
    return String(
      record.annotations?.title ??
        record.conversation?.annotations?.title ??
        record.title ??
        record.conversation?.title ??
        '',
    ).trim();
  } catch {
    return '';
  }
}

/** 解析官方的 `CreateConversation` 响应，只取会话 ID（任何异常一律空串）。 */
function extractCreatedConversationId(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const record = parsed as Record<string, any>;
    return String(
      record.conversationId ??
        record.id ??
        record.conversation?.conversationId ??
        record.conversation?.id ??
        '',
    ).trim();
  } catch {
    return '';
  }
}

/**
 * Step 17：直接调用官方 `product.v1.ConversationService/CreateConversation` 建空白会话。
 *
 * Launcher 是唯一掌握官方 `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` 的
 * 进程，因此「换新会话」的 0 Token 建档必须在本进程完成：
 * - 只发 `CreateConversation`，**绝不携带任何 prompt**，绝不发占位消息；
 * - 项目归属只由调用方按权威元数据解析后经 `projectId` 显式传入，本函数
 *   绝不参考「最近活跃会话」，也绝不沿用 Sidecar 进程注入的虚拟项目；
 * - 改名走既有的 `updateConversationTitle`（同样零模型）。
 */
export async function createConversationInAgy(
  input: {
    title?: unknown;
    projectId?: unknown;
    /** 新建会话锁定的模型 ID（`trim()` 后非空且形状合法才附带）。 */
    model?: unknown;
    timeoutMs?: unknown;
  } = {},
): Promise<{ ok: boolean; conversationId?: string; errorCode?: string }> {
  const address = parseLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!address || !csrfToken) return { ok: false, errorCode: 'MISSING_ENV' };
  const rawTimeout = Number(input?.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.trunc(rawTimeout), 60_000)
      : CREATE_CONVERSATION_TIMEOUT_MS;
  const projectId = isUsableProjectId(input?.projectId)
    ? String(input.projectId).trim()
    : '';
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  // 模型 ID 只接受合法形状（无空白字符、长度 ≤ 128）；非法 / 空值绝不附带，
  // 保证未传 `model` 时请求体与旧版逐字节一致（跟随 Antigravity 默认）。
  const selectedModel = normalizeAgyModelId(input?.model);

  const response = await postCreateConversationOnce(
    'CreateConversation',
    // 与官方 `conversations` skill 规范一致：`{"projectId": "...", "title": "..."}`。
    // 空白建档：绝不携带任何 prompt / 初始消息，确保 0 Token。
    // `projectId` 必须作为**顶层字段**发出，否则新会话会掉进「未分类对话」。
    {
      ...(projectId ? { projectId } : {}),
      ...(title ? { title } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
    },
    address,
    csrfToken,
    timeoutMs,
  );
  if (!response.ok) {
    return {
      ok: false,
      ...(response.errorCode ? { errorCode: response.errorCode } : {}),
    };
  }
  const conversationId = extractCreatedConversationId(response.body);
  if (!conversationId) return { ok: false, errorCode: 'MISSING_ID' };
  // 标题已在请求体里随建档一并提交；这里只做**兜底**：仅当官方未回写标题时
  // 才补一次 `UpdateConversation`（同样零模型）。绝不因标题而阻塞建档。
  if (title) {
    const responseTitle = extractCreatedConversationTitle(response.body);
    if (responseTitle !== title) {
      await updateConversationTitle(conversationId, title, {
        lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
        csrfToken,
        timeoutMs: Math.max(timeoutMs, CONVERSATION_TITLE_TIMEOUT_MS),
      });
    }
  }
  return { ok: true, conversationId };
}


/**
 * Step 4：`POST /_sidecar/new-conversation` —— 仅限本机 Aux Pane 壳页直接一步开新档。
 *
 * 合规红线：与 `handleSidecarSendMessagePost` 完全一致（POST + 回环 + sidecar token +
 * 官方 `ANTIGRAVITY_AGENTAPI_EXE`），通过
 * `agentapi new-conversation [--model=..] [--title=..] <message>` 创建会话并返回其 ID。
 */
async function handleSidecarNewConversationPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  const expectedToken = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();
  const providedToken = headerValueOf(req, 'x-sidecar-token');
  if (!expectedToken || !verifyBridgeSecretToken(providedToken, expectedToken)) {
    sendJson(res, 403, { ok: false, error: 'invalid_sidecar_token' });
    return;
  }
  const agentApiExe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim();
  if (!agentApiExe) {
    sendJson(res, 503, { ok: false, error: 'agentapi_unavailable' });
    return;
  }
  const body = await readJsonRequestBody(req);
  if (!body) {
    sendJson(res, 400, { ok: false, error: 'invalid_body' });
    return;
  }
  const message = String(body.message ?? '').trim();
  if (!message) {
    sendJson(res, 400, { ok: false, error: 'missing_fields' });
    return;
  }
  const title = String(body.title ?? '').trim();
  // 模型 ID 必须过共享归一化：只放行官方合法 ID（`gemini-4-hydrogen-low` 等任意
  // 官方模型 + 旧档位别名 `flash_lite` / `flash` / `pro`），非法形状一律拒绝，
  // 绝不允许任意字符串进入子进程参数（`execFile` 无 shell，但仍需白名单形状）。
  const model = normalizeAgyModelId(body.model);
  const rawModel = body.model === undefined || body.model === null ? '' : String(body.model);
  if (rawModel.trim() && !model) {
    log('[_sidecar/new-conversation] 模型 ID 非法，已拒绝建档');
    sendJson(res, 400, { ok: false, error: 'invalid_model' });
    return;
  }
  // 本页面自身的会话 / 工作区上下文（来自 preload 的 CID 与 workspace-change 推送）。
  const conversationIdHint = String(body.conversationId ?? '').trim();
  const args: string[] = ['agentapi', 'new-conversation'];
  if (model) args.push(`--model=${model}`);
  if (title) args.push(`--title=${title}`);
  args.push(message);

  const startedAt = Date.now();
  const runNewConv = (
    overrideProjectId?: string | null,
  ): Promise<{ error: Error | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      // 一律显式构造子进程环境：即使不指定项目，也要剔除宿主注入的虚拟项目 ID。
      const childEnv = buildAgentApiEnv(overrideProjectId ?? null);
      execFile(
        agentApiExe,
        args,
        {
          timeout: 25_000,
          windowsHide: true,
          env: childEnv,
        },
        (error, stdout, stderr) => {
          resolve({
            error: error ?? null,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' ? stderr : '',
          });
        },
      );
    });

  // 严格确定性归属：只使用本页面自带的 conversationId / workspaceUris，
  // 绝不参考「最近活跃会话」，也绝不沿用 Sidecar 进程注入的虚拟项目。
  const workspaceUris: unknown[] = Array.isArray(body.workspaceUris)
    ? (body.workspaceUris as unknown[])
    : [];
  const resolution = await resolveProjectIdForNewConversation({
    ...(conversationIdHint ? { conversationId: conversationIdHint } : {}),
    workspaceUris,
    agentApiExe,
  });
  const resolvedProjectId = resolution.projectId;
  let attempt = await runNewConv(resolvedProjectId || null);
  let parsed = parseAgentApiJson(attempt.stdout);
  let parsedError = parsed?.error ? String(parsed.error) : '';
  const hasProjectNotFound =
    Boolean(resolvedProjectId) &&
    /project\s+.*not found/i.test(parsedError || attempt.error?.message || attempt.stderr);
  if (hasProjectNotFound) {
    // 缓存的 projectId 可能已失效：清除对应缓存项后以「默认未分类」重试一次。
    forgetWorkspaceProjectId(workspaceUris, resolvedProjectId);
    log('[_sidecar/new-conversation] 解析到的 projectId 不可用，改用默认项目重试一次');
    attempt = await runNewConv(null);
    parsed = parseAgentApiJson(attempt.stdout);
    parsedError = parsed?.error ? String(parsed.error) : '';
  }

  const elapsedMs = Date.now() - startedAt;
  if (parsedError) {
    log(
      `[_sidecar/new-conversation] 失败（耗时=${elapsedMs}ms，` +
        `error=${parsedError}，stderr=${summarizeAgentApiOutput(attempt.stderr)}，` +
        `stdout=${summarizeAgentApiOutput(attempt.stdout)}）`,
    );
    sendJson(res, 500, { ok: false, error: parsedError });
    return;
  }
  if (attempt.error) {
    log(
      `[_sidecar/new-conversation] agentapi 执行失败（耗时=${elapsedMs}ms，` +
        `error=${attempt.error.message}，stderr=${summarizeAgentApiOutput(attempt.stderr)}，` +
        `stdout=${summarizeAgentApiOutput(attempt.stdout)}）`,
    );
    sendJson(res, 500, { ok: false, error: 'agentapi_failed' });
    return;
  }
  const nestedResponse = parsed?.response;
  const nestedObj =
    nestedResponse && typeof nestedResponse === 'object' && !Array.isArray(nestedResponse)
      ? (nestedResponse as Record<string, unknown>)
      : null;
  const uuidMatch = attempt.stdout.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  const conversationId = String(
    parsed?.conversationId ??
      parsed?.conversation_id ??
      parsed?.cascadeId ??
      parsed?.cascade_id ??
      parsed?.id ??
      nestedObj?.conversationId ??
      nestedObj?.conversation_id ??
      nestedObj?.cascadeId ??
      nestedObj?.cascade_id ??
      uuidMatch?.[0] ??
      '',
  ).trim();
  // 诊断字段只用计数、枚举词与短错误码：绝不输出任何实际路径、正文或密钥。
  const diag = resolution.diag;
  const probedText = diag ? String(diag.probedCount) : 'n/a';
  const withWsText = diag ? String(diag.withWsCount) : 'n/a';
  const targetSchemeText = diag ? diag.targetScheme : 'none';
  // 仅当列举确实失败时追加脱敏短码，成功 / 未调用时保持日志不变。
  const listErrorText = diag?.listError ? `，listError=${diag.listError}` : '';
  log(
    `[_sidecar/new-conversation] 已创建（cid=${redactConversationId(conversationId)}，` +
      `耗时=${elapsedMs}ms，projectSource=${resolution.source}，` +
      `workspaceCount=${workspaceUris.length}，hasProjectId=${resolvedProjectId ? 'yes' : 'no'}，` +
      `title=${title ? 'yes' : 'no'}，model=${model || '(default)'}，` +
      `probed=${probedText}，withWs=${withWsText}，targetScheme=${targetSchemeText}` +
      `${listErrorText}` +
      `${conversationId ? '' : `，stdout=${summarizeAgentApiOutput(attempt.stdout)}`}）`,
  );
  sendJson(res, 200, { ok: true, conversationId });
}

/** `agentapi` 的 stdout 可能夹带非 JSON 日志：安全解析，失败一律返回 null。 */
function parseAgentApiJson(
  stdout: unknown,
): Record<string, unknown> | null {
  const raw = typeof stdout === 'string' ? stdout.trim() : '';
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // 多为多行日志：逐行从后向前找第一条可解析的 JSON 对象。
    const lines = raw.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim() ?? '';
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // 继续尝试上一行。
      }
    }
    return null;
  }
}

/** 日志用输出摘要：折叠空白并截断，绝不把整段 stdout/stderr 写进日志。 */
function summarizeAgentApiOutput(value: unknown, limit = 200): string {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return '(empty)';
  return raw.length > limit ? `${raw.slice(0, limit)}…(${raw.length})` : raw;
}

/** 读取并解析 JSON 请求体（超出上限 / 非法 JSON 一律返回 null）。 */
function readJsonRequestBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown> | null> {
  return new Promise<Record<string, unknown> | null>((resolve) => {
    let settled = false;
    const finish = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buffer =
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buffer.length;
      if (total > CONVERSATION_TITLE_BODY_LIMIT) {
        finish(null);
        try {
          req.destroy();
        } catch {
          // 忽略。
        }
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      try {
        const raw = chunks.length > 0
          ? Buffer.concat(chunks).toString('utf8')
          : '';
        if (!raw.trim()) {
          finish({});
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        finish(
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null,
        );
      } catch {
        finish(null);
      }
    });
    req.on('error', () => finish(null));
  });
}

/**
 * `GET /_launcher/conversation-title?conversationId=<cid>`：读取官方对话标题。
 *
 * 官方服务不可用 / 读不到标题时返回 `200 { ok: false, title: "" }`，
 * 调用方据此优雅降级为只展示短 ID。
 */
async function handleConversationTitleGet(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyConversationTitleAuth(req)) {
    log('[_launcher/conversation-title] 鉴权失败（GET），已拒绝。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  let conversationId = '';
  try {
    conversationId = (
      new URL(req.url || '/', `http://${LOOPBACK_HOST}`).searchParams.get(
        'conversationId',
      ) ?? ''
    ).trim();
  } catch {
    conversationId = '';
  }
  if (!conversationId) {
    sendJson(res, 400, { ok: false, error: 'missing_conversation_id' });
    return;
  }
  // 既有的单值入口 fetchConversationTitle(conversationId, ...) 只是
  // fetchConversationTitleInfo 的标题投影；这里改调细粒度入口，
  // 用**同一底层请求**一次性拿到 title / source / hasAnnotation。
  const info = await fetchConversationTitleInfo(conversationId, {
    timeoutMs: CONVERSATION_TITLE_TIMEOUT_MS,
  });
  sendJson(res, 200, {
    ok: Boolean(info?.title),
    conversationId,
    title: info?.title ?? '',
    // Task 18 模块 3：区分「用户手动改名」与「模型摘要」，供服务端安全补改。
    source: info?.source ?? 'none',
    hasAnnotation: info?.hasAnnotation === true,
  });
}

/**
 * `POST /_launcher/conversation-title`：写入官方对话标题。
 *
 * 请求体 `{ conversationId, title }`，任一为空返回 400；成功与否都以
 * `{ ok, conversationId, title }` 回应，调用方据此决定是否交由 Hook 兜底。
 */
async function handleConversationTitlePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyConversationTitleAuth(req)) {
    log('[_launcher/conversation-title] 鉴权失败（POST），已拒绝。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  const body = await readJsonRequestBody(req);
  if (!body) {
    sendJson(res, 400, { ok: false, error: 'invalid_body' });
    return;
  }
  const conversationId = String(body.conversationId ?? '').trim();
  const title = String(body.title ?? '').trim();
  if (!conversationId || !title) {
    sendJson(res, 400, { ok: false, error: 'missing_fields' });
    return;
  }
  const ok = await updateConversationTitle(conversationId, title, {
    timeoutMs: CONVERSATION_TITLE_TIMEOUT_MS,
  });
  sendJson(res, 200, { ok, conversationId, title });
}

/** 归一化调用方显式提供的工作区集合（只保留非空字符串，绝不猜测）。 */
function normalizeWorkspaceUrisInput(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const uris: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value) uris.push(value);
  }
  return uris;
}

/**
 * Step 3 / Step 17：`POST /_launcher/conversations/create` —— 创建空白同名会话
 * （不强锁模型、不发占位消息、0 Token）。
 *
 * 可选请求字段：
 * - `sourceConversationId`：仅供「✨ 换新会话」/「预约新会话」把新会话归属到与
 *   源会话**完全相同**的项目；
 * - `workspaceUris`：调用方显式提供的工作区集合，仅在源会话读不到归属时用于
 *   确定性精确匹配（绝不按「最近活跃」猜测）。
 *
 * 归属解析见 {@link resolveProjectIdForFreshSession}：1a `get-conversation-metadata`
 * → 1b 官方 `GetConversation` 回落 → 2 工作区精确匹配 → 空串（未分类）。
 *
 * 安全边界：只回传 `projectSource` / `hasProjectId` 这类脱敏枚举与布尔值，
 * 绝不打印 CSRF 令牌、完整工作区 URI 或聊天正文。
 */
async function handleConversationsCreatePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyConversationTitleAuth(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  const body = (await readJsonRequestBody(req)) ?? {};
  const title = String(body.title ?? '').trim();
  const sourceConversationId = String(body.sourceConversationId ?? '').trim();
  const workspaceUris = normalizeWorkspaceUrisInput(body.workspaceUris);
  // 可选模型：只接受合法形状，非法 / 空值一律不附带（保持旧请求体逐字节一致）。
  const selectedModel = normalizeAgyModelId(body.model);
  const agentApiExe = String(process.env.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim();

  // 严格确定性归属：只有调用方显式给出源会话 / 工作区集合时才做解析，绝不猜测。
  const resolution =
    sourceConversationId || workspaceUris.length > 0
      ? await resolveProjectIdForFreshSession({
          ...(sourceConversationId ? { sourceConversationId } : {}),
          ...(workspaceUris.length > 0 ? { workspaceUris } : {}),
          agentApiExe,
        })
      : { projectId: '', source: 'none' as NewConversationProjectSource };
  const projectId = resolution.projectId;
  const created = await createConversationInAgy({
    ...(title ? { title } : {}),
    ...(projectId ? { projectId } : {}),
    ...(selectedModel ? { model: selectedModel } : {}),
    timeoutMs: CONVERSATION_TITLE_TIMEOUT_MS,
  });
  // 只记录「是否指定了模型」这一个布尔事实，绝不打印模型 ID 之外的任何环境信息。
  log(
    '[_launcher/conversations/create] 空白建档' +
      ` source=${redactConversationId(sourceConversationId)}` +
      ` projectSource=${resolution.source}` +
      ` hasProjectId=${projectId ? 'true' : 'false'}` +
      ` model=${selectedModel ? 'set' : 'default'}` +
      ` workspaceCount=${workspaceUris.length}` +
      ` ok=${created.ok ? 'true' : 'false'}` +
      (created.errorCode ? ` errorCode=${created.errorCode}` : ''),
  );
  sendJson(res, 200, {
    ok: created.ok,
    ...(created.conversationId ? { conversationId: created.conversationId } : {}),
    ...(title ? { title } : {}),
    projectSource: resolution.source,
    hasProjectId: projectId ? true : false,
    ...(selectedModel ? { model: selectedModel } : {}),
    ...(created.errorCode ? { errorCode: created.errorCode } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * 新建会话模型选择：`GET /_launcher/models`
 * ------------------------------------------------------------------ */

/** 模型列表内存缓存有效期（10 分钟）。 */
const AGY_MODELS_CACHE_TTL_MS = 600_000;

/** 模型列表内存缓存（进程内单例；`refresh=1` 强制失效重拉）。 */
let agyModelsCache: FetchAvailableAgyModelsResult | null = null;

/**
 * 读取模型列表（带 10 分钟内存缓存）。
 *
 * `refresh=true` 时强制重新执行 `agy models`；无论 CLI 是否可用都绝不 throw。
 * 只有成功结果才写缓存，失败结果不缓存，保证 CLI 恢复后下一拍即可拿到列表。
 */
async function resolveAvailableAgyModels(
  refresh: boolean,
): Promise<FetchAvailableAgyModelsResult> {
  if (!refresh && agyModelsCache) {
    const age = Date.now() - Number(agyModelsCache.fetchedAt ?? 0);
    if (Number.isFinite(age) && age >= 0 && age < AGY_MODELS_CACHE_TTL_MS) {
      return agyModelsCache;
    }
  }
  let result: FetchAvailableAgyModelsResult;
  try {
    result = await fetchAvailableAgyModels();
  } catch (error) {
    // 理论上 fetchAvailableAgyModels 永不 throw；这里再兜一层，绝不让 UI 挂起。
    result = {
      ok: false,
      available: false,
      models: [],
      fetchedAt: Date.now(),
      error: String((error as NodeJS.ErrnoException)?.code || 'MODELS_FAILED'),
    };
  }
  if (result.available && result.models.length > 0) {
    agyModelsCache = result;
  }
  return result;
}

/** 测试 / 诊断用：清空模型列表内存缓存。 */
export function clearAgyModelsCache(): void {
  agyModelsCache = null;
}

/**
 * `GET /_launcher/models?refresh=1`：拉取当前账号真实可用的模型列表。
 *
 * 鉴权复用 {@link verifyConversationTitleAuth}（严格回环 + `bridgeSecret` 或
 * 宿主注入的 `x-sidecar-token`），因此本机 Server Plugin 与 `remoteStUrl`
 * 下的 Aux Pane `window.sidecar.fetch('/_launcher/models')` 都能安全调用。
 *
 * CLI 不可用时同样返回 `200 { ok:false, available:false, models:[] }`，
 * 绝不因外部命令缺失而 500 阻断 UI。
 */
async function handleModelsGet(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyConversationTitleAuth(req)) {
    log('[_launcher/models] 鉴权失败（GET），已拒绝。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  let refresh = false;
  try {
    const raw = (
      new URL(req.url || '/', `http://${LOOPBACK_HOST}`).searchParams.get(
        'refresh',
      ) ?? ''
    )
      .trim()
      .toLowerCase();
    refresh = raw === '1' || raw === 'true';
  } catch {
    refresh = false;
  }
  const result = await resolveAvailableAgyModels(refresh);
  sendJson(res, 200, {
    ok: result.ok,
    available: result.available,
    models: result.models,
    fetchedAt: result.fetchedAt,
    ...(result.error ? { error: result.error } : {}),
  });
}

/** Step 3：`GET /_launcher/conversations/list` —— 拉取官方会话列表供选择绑定。 */
async function handleConversationsListGet(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyConversationTitleAuth(req)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  const listed = await listConversations({
    timeoutMs: CONVERSATION_TITLE_TIMEOUT_MS,
  });
  sendJson(res, 200, {
    ok: listed.ok,
    conversations: listed.conversations,
    ...(listed.errorCode ? { errorCode: listed.errorCode } : {}),
  });
}

/** 消费并丢弃请求体，避免 keep-alive 连接残留。 */
function drainRequestBody(req: http.IncomingMessage): void {
  let total = 0;
  req.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > DEBUG_CLEAR_BODY_LIMIT) {
      req.removeAllListeners('data');
      req.resume();
    }
  });
  req.on('error', () => {
    // 忽略。
  });
  req.resume();
}

/** 采集本机可用的局域网 IPv4 访问地址（仅本地网卡枚举，零网络请求）。 */
function collectLocalLanUrls(port: number): string[] {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  try {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || entry.internal) continue;
        const family = String(entry.family);
        if (family !== 'IPv4' && family !== '4') continue;
        const ip = String(entry.address ?? '').trim();
        if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
        if (seen.has(ip)) continue;
        seen.add(ip);
        results.push(ip);
      }
    }
  } catch {
    return [];
  }
  const rank = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    return 3;
  };
  results.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return results.map((ip) => `http://${ip}:${port}/`);
}

/** 原子更新 `<PLUGIN_DATA>/bridge-config.json` 中的 `stHost`（保留全部其它字段，0o600 权限）。 */
function persistLauncherStHost(host: string): boolean {
  try {
    const target = path.join(pluginDataDir, 'bridge-config.json');
    const existing = readBridgeConfigFile(pluginDataDir) ?? {};
    writeJsonAtomicSync(target, { ...existing, stHost: host }, { mode: 0o600, pretty: true });
    return true;
  } catch {
    return false;
  }
}

function buildLanAccessPayload(): Record<string, unknown> {
  const supported = remoteStTarget === null && fs.existsSync(configPath);
  const cfg = supported
    ? readLanAccessStatusFromStConfig(configPath)
    : { enabled: false, hasPassword: false, username: 'user' };
  const enabled = supported && (cfg.enabled || stListenLanExposed);
  const host = enabled ? '0.0.0.0' : '127.0.0.1';
  return {
    ok: true,
    supported,
    enabled,
    hasPassword: cfg.hasPassword,
    username: cfg.username,
    host,
    port: stPort,
    lanUrls: enabled ? collectLocalLanUrls(stPort) : [],
  };
}

/** `GET /_launcher/lan-access`：只读局域网开关状态与本机局域网地址列表（绝不含密码）。 */
function handleLanAccessGet(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: false })) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  sendJson(res, 200, buildLanAccessPayload());
}

/**
 * `POST /_launcher/lan-access`：写入托管 `config.yaml` 与 `bridge-config.json` 的局域网配置。
 *
 * 红线：密码明文只在内存中透传给 `config.yaml`（0o600），绝不写进 `bridge-config.json`、
 * 绝不写入任何日志、绝不回显在响应体中。
 */
async function handleLanAccessPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: true })) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (remoteStTarget !== null || !fs.existsSync(configPath)) {
    sendJson(res, 409, {
      ok: false,
      error: 'lan_access_unsupported',
      message: '当前未由本机 Launcher 托管 config.yaml，暂不支持一键切换局域网访问。',
    });
    return;
  }
  const body = await readJsonRequestBody(req);
  if (!body || typeof body.enabled !== 'boolean') {
    sendJson(res, 400, { ok: false, error: 'invalid_body', message: '请求参数非法。' });
    return;
  }

  const enabled = body.enabled;
  let authMode: LanAccessAuthMode | undefined;
  let username = '';
  let password = '';

  if (enabled) {
    const rawMode = String(body.authMode ?? '').trim();
    if (rawMode !== 'password' && rawMode !== 'keep_password' && rawMode !== 'no_password') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_auth_mode',
        message: '请选择设置访问密码或确认不设密码后再开启局域网访问。',
      });
      return;
    }
    authMode = rawMode;
    if (authMode === 'no_password' && body.confirmNoPassword !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'confirmation_required',
        message: '不设密码开启局域网访问需要显式确认。',
      });
      return;
    }
    if (authMode === 'password') {
      username = String(body.username ?? 'user').trim() || 'user';
      password = typeof body.password === 'string' ? body.password : '';
      if (username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_username',
          message: '用户名长度不能超过 64 位且不能包含控制字符。',
        });
        return;
      }
      if (!password.trim() || password.length > 128 || /[\u0000-\u001f\u007f]/.test(password)) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_password',
          message: '请输入 1–128 位非空访问密码（不能包含控制字符）。',
        });
        return;
      }
    }
  }

  const applied = applyLanAccessToStConfig(configPath, {
    enabled,
    ...(authMode ? { authMode } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  });
  if (!applied.ok) {
    sendJson(res, applied.error === 'password_not_configured' ? 400 : 500, {
      ok: false,
      error: applied.error ?? 'apply_failed',
      message:
        applied.error === 'password_not_configured'
          ? '当前尚未配置访问密码，请先输入密码或选择无密码确认。'
          : '写入 SillyTavern 配置失败，请检查文件权限后重试。',
    });
    return;
  }

  const nextHost = enabled ? '0.0.0.0' : '127.0.0.1';
  persistLauncherStHost(nextHost);
  stListenHost = nextHost;
  stListenLanExposed = enabled;
  stListenHostExplicit = true;
  log(
    `[_launcher/lan-access] enabled=${enabled ? 'true' : 'false'}` +
      ` authMode=${authMode ?? 'off'} hasPassword=${applied.hasPassword ? 'true' : 'false'}`,
  );
  sendJson(res, 200, buildLanAccessPayload());
}

/** `POST /_launcher/debug-clear`：清空 Bridge 内存调试缓冲。 */
async function handleDebugClear(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    log('[_launcher/debug-clear] 拒绝非回环请求。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  if (!verifyLauncherManagementAuth(req, { requireJsonContentType: true })) {
    log('[_launcher/debug-clear] 鉴权或 CSRF 校验失败（凭据已脱敏）。');
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  drainRequestBody(req);

  // 与 {@link resolveBridgeUpstreamTarget} 同源判定：远端纯代理模式下同样可用。
  const canProxy =
    status.stReady === true &&
    (debugTransportOverride.port ?? resolveBridgeUpstreamTarget()?.port ?? 0) > 0 &&
    Boolean(debugTransportOverride.bridgeSecret ?? bridgeSecret);
  if (!canProxy) {
    sendJson(res, 200, { ok: true, cleared: false });
    return;
  }
  const result = await requestBridgeDebug(
    'POST',
    '/api/plugins/agy-tavern-bridge/debug/clear',
  );
  if (result.ok) {
    // 清屏后绝不再往 launcher.log 追加自己产生的日志，否则用户会立刻看到一条新日志。
    sendJson(res, 200, { ok: true, cleared: true });
    return;
  }
  log(`[_launcher/debug-clear] Bridge 清空失败：${result.error || `http_${result.status}`}`);
  sendJson(res, 200, { ok: true, cleared: false });
}

/**
 * 隔离单测专用注入：把活跃会话转发指向本地假 Bridge。
 * 生产启动 `main()` 始终无参调用，绝不覆盖真实端口、密钥或就绪状态。
 */
interface LauncherServerOptions {
  activeConversationPort?: number;
  bridgeSecret?: string;
  stReady?: boolean;
  openExternalUrl?: (url: string) => boolean;
  /**
   * 同毫秒 `entering` 并发突发仲裁窗口（毫秒，默认 40）。
   *
   * 仅供隔离单测精确控制时序；生产启动绝不传入。
   */
  enteringBurstWindowMs?: number;
  /**
   * 调试接口专用转发目标（隔离单测）。
   *
   * 生产启动绝不传入：此时恒用真实 `stPort` 与 `bridgeSecret`，
   * 密钥既不落盘也不进入任何响应体。
   */
  debugBridge?: DebugTransportOverride;
  /** 可选远端酒馆代理目标 URL（隔离单测专用，生产恒由 `resolveRemoteStTarget` 解析）。 */
  remoteStUrl?: string | null;
}

function createLauncherServer(options: LauncherServerOptions = {}): http.Server {
  if (
    typeof options.enteringBurstWindowMs === 'number' &&
    Number.isFinite(options.enteringBurstWindowMs) &&
    options.enteringBurstWindowMs >= 0
  ) {
    enteringBurstWindowMs = Math.trunc(options.enteringBurstWindowMs);
  }
  // 新的 server 实例绝不沿用上一实例遗留的突发缓冲。
  cancelPendingEnteringBurst();
  if (options.activeConversationPort !== undefined) {
    stPort = options.activeConversationPort;
  }
  if (options.bridgeSecret !== undefined) bridgeSecret = options.bridgeSecret;
  if (options.stReady !== undefined) status.stReady = options.stReady;
  if (options.debugBridge !== undefined) debugTransportOverride = options.debugBridge;
  if (options.remoteStUrl !== undefined) {
    const rawRemote = String(options.remoteStUrl ?? '').trim();
    if (!rawRemote) {
      remoteStTarget = null;
    } else {
      try {
        const parsed = new URL(rawRemote);
        remoteStTarget =
          parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
      } catch {
        remoteStTarget = null;
      }
    }
  }
  launcherStartedAtMs = Date.now();
  externalUrlOpener = options.openExternalUrl ?? openUrlInSystemBrowser;

  const server = http.createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch (error) {
      log(`请求处理异常：${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Launcher 内部错误' });
      else res.destroy();
    }
  });

  server.on('clientError', (_error, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      socket.destroy();
    }
  });

  // WebSocket 在 plugin:// 下不可用（Phase 0 实测），直接拒绝升级请求。
  server.on('upgrade', (_req, socket) => {
    try {
      socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
    } finally {
      socket.destroy();
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return server;
}

/**
 * 第二个回环端口：专供 `plugin://` 壳页的全屏 iframe 使用。
 *
 * 锁定态与未就绪态返回 JSON，就绪后才是纯透明代理。绝不处理 `/_launcher/*`。
 */
function createStProxyServer(): http.Server {
  const server = http.createServer((req, res) => {
    try {
      if (!tavernUnlocked) {
        sendJson(res, 403, {
          ok: false,
          error: 'tavern_locked',
          message: '请先在 AGY 面板点击「进入 SillyTavern」。',
        });
        return;
      }
      if (status.state !== 'ready' || !status.stReady) {
        sendJson(res, 503, {
          ok: false,
          error: 'st_not_ready',
          state: status.state,
          message: status.message,
        });
        return;
      }
      proxyToSillyTavern(req, res);
    } catch (error) {
      log(
        `iframe 代理请求异常：${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent) sendJson(res, 500, { error: 'Launcher 内部错误' });
      else res.destroy();
    }
  });

  server.on('clientError', (_error, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      socket.destroy();
    }
  });

  server.on('upgrade', (_req, socket) => {
    try {
      socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
    } finally {
      socket.destroy();
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return server;
}

/** 绑定严格回环端口；成功返回实际端口号。 */
function listenLoopback(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: LOOPBACK_HOST, port });
  });
}

/**
 * 从 `stPort + 1` 起寻找并立即监听 iframe 代理端口。
 *
 * 直接尝试监听而不是先探测，避免 TOCTOU 竞争；EADDRINUSE 时顺延下一个候选。
 * 必须同时避开 stPort 与 sidecarPort。
 */
async function startStProxyServer(preferred: number): Promise<void> {
  const start = Math.max(preferred, MIN_ST_PORT + 1);
  for (let candidate = start; candidate < MAX_ST_PORT; candidate += 1) {
    if (candidate === stPort || candidate === sidecarPort) continue;
    const server = createStProxyServer();
    try {
      const actual = await listenLoopback(server, candidate);
      stProxyServer = server;
      stProxyPort = actual;
      status.stProxyPort = actual;
      log(`SillyTavern iframe 代理端口：http://${LOOPBACK_HOST}:${actual}/`);
      return;
    } catch (error) {
      try {
        server.close();
      } catch {
        // 忽略。
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
    }
  }

  // 极端情况：交由操作系统分配临时端口（已被占用的 stPort/sidecarPort 不会重复分配）。
  const server = createStProxyServer();
  const actual = await listenLoopback(server, 0);
  if (actual <= 0 || actual === stPort || actual === sidecarPort) {
    try {
      server.close();
    } catch {
      // 忽略。
    }
    throw new Error('无法为 iframe 代理分配独立回环端口。');
  }
  stProxyServer = server;
  stProxyPort = actual;
  status.stProxyPort = actual;
  log(`SillyTavern iframe 代理端口（系统分配）：http://${LOOPBACK_HOST}:${actual}/`);
}

/* ------------------------------------------------------------------ *
 * 无头独立启动（`--headless-acp` / `AGY_TAVERN_HEADLESS_ACP=1`）
 * ------------------------------------------------------------------ */

/** 无头启动横幅的可注入字段（全部为已脱敏的公开信息，绝不含任何凭据）。 */
export interface HeadlessBannerInput {
  /** SillyTavern 监听地址（`127.0.0.1` / `0.0.0.0` / `::`）。 */
  stHost: string;
  /** SillyTavern 端口；未就绪时为 0。 */
  stPort: number;
  /** 生效的引擎模式。 */
  engineMode: LauncherEngineMode;
  /** 插件数据目录（已解析的绝对路径）。 */
  pluginDataDir: string;
  /** 是否已放开局域网监听（决定是否打印安全提醒）。 */
  lanExposed: boolean;
}

/**
 * 生成无头独立启动横幅（**纯函数，直接返回字符串，供隔离单测逐行断言**）。
 *
 * 红线：横幅只包含访问地址、模式说明与退出信号，绝不打印
 * `bridgeSecret` / `ANTIGRAVITY_*` 等任何凭据或宿主内部地址。
 */
export function formatHeadlessBanner(input: HeadlessBannerInput): string {
  const host = normalizeStListenHost(input?.stHost) || DEFAULT_ST_LISTEN_HOST;
  const port = normalizeLauncherPort(input?.stPort);
  const engineMode = normalizeEngineMode(input?.engineMode) || DEFAULT_ENGINE_MODE;
  const lanExposed = input?.lanExposed === true || host === '0.0.0.0' || host === '::';
  // 监听全部网卡时回环地址依然可用：横幅同时给出两种访问入口。
  const portText = port > 0 ? String(port) : '(待分配)';
  const loopbackUrl = `http://127.0.0.1:${portText}/`;
  const lanUrl = `http://<本机局域网 IP>:${portText}/`;

  const lines = [
    '================================================================',
    ' AGY Tavern · 无头独立启动（headless ACP）',
    '================================================================',
    ` 酒馆访问地址 : ${loopbackUrl}`,
  ];
  if (lanExposed) {
    lines.push(
      ` 局域网访问   : ${lanUrl}（已显式放开监听，请确认处于可信内网）`,
    );
  } else {
    lines.push(' 局域网访问   : 未开放（缺省严格回环 127.0.0.1）');
  }
  lines.push(
    ` 监听地址     : ${host}:${portText}`,
    ` 引擎模式     : ${engineMode}`,
    ` 数据目录     : ${String(input?.pluginDataDir ?? '') || '(未解析)'}`,
  );
  if (engineMode === 'acp') {
    lines.push(
      ' ACP 模式说明 : 对话由官方未修改的 `agy acp --stdio` 承载，三端统一原生直接输入；',
      '                本机安全模式 Hooks 在 ACP 子进程内 100% 静默旁路，绝不双引擎抢话。',
    );
  } else {
    lines.push(
      ' 安全模式说明 : 走现行 Hooks + Sidecar 全量链路（v1-safe-mode 口径）。',
    );
  }
  lines.push(
    ' 退出信号     : Ctrl+C（SIGINT）/ kill（SIGTERM）→ 优雅关闭 SillyTavern 子进程',
    '================================================================',
  );
  if (lanExposed) {
    lines.push(
      ' 安全提醒     : 当前 SillyTavern 监听全部网卡（0.0.0.0 / ::），同一网络内',
      '                任何人都能打开上述地址。请仅在可信内网使用，并务必保留',
      '                SillyTavern 自身的访问密码（basicAuthMode）不对外裸奔。',
    );
  }
  return lines.join('\n');
}

/** 打印无头横幅（生产唯一调用点；纯函数负责内容，本函数只负责输出）。 */
function printHeadlessBanner(): void {
  const text = formatHeadlessBanner({
    stHost: stListenHost,
    stPort,
    engineMode: currentEngineMode(),
    pluginDataDir,
    lanExposed: stListenLanExposed,
  });
  console.log(text);
  log(
    `无头启动：stHost=${stListenHost} stPort=${stPort} engineMode=${currentEngineMode()}` +
      ` lanExposed=${stListenLanExposed ? 'true' : 'false'}`,
  );
  if (stListenLanExposed) {
    log('安全提醒：已显式放开局域网监听，请仅在可信内网使用并保留酒馆访问密码。');
  }
}

/* ------------------------------------------------------------------ *
 * 关闭流程
 * ------------------------------------------------------------------ */

/** 无头模式下等待 SillyTavern 优雅退出的宽限期（毫秒）。 */
const HEADLESS_SHUTDOWN_GRACE_MS = 5_000;

/** 无头模式下正在进行的子进程优雅关停（桌面端恒为 null，语义零变化）。 */
let pendingChildShutdown: Promise<void> | null = null;

function shutdown(reason: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;
  status.state = 'stopped';
  status.message = `Launcher 正在退出（${reason}）…`;
  status.stReady = false;
  log(`开始退出：${reason}`);

  abortInstallation();
  // 看门狗定时器一律在此期间清理，绝不留悬挂句柄。
  try {
    stopAllTurnStallWatchdogs();
  } catch {
    // 清理失败绝不影响退出流程。
  }
  // 子进程终止策略：
  // - 桌面端维持既有语义（同步精准强杀，绝不拖住宿主退出）；
  // - 无头独立启动时先 SIGTERM 让 SillyTavern 自行收尾，超时才精准强杀。
  if (headlessAcp && stChild) {
    const child = stChild;
    stChild = null;
    pendingChildShutdown = stopStChild(child, HEADLESS_SHUTDOWN_GRACE_MS).then(
      () => undefined,
    );
  } else {
    killChildTree(stChild);
    stChild = null;
  }

  removeRuntimeIfOwned();

  try {
    launcherServer?.close();
    (launcherServer as http.Server & { closeAllConnections?: () => void })?.closeAllConnections?.();
  } catch {
    // 忽略。
  }

  try {
    stProxyServer?.close();
    (stProxyServer as http.Server & { closeAllConnections?: () => void })?.closeAllConnections?.();
  } catch {
    // 忽略。
  }
  stProxyServer = null;

  try {
    logStream?.end();
  } catch {
    // 忽略。
  }

  const finish = (): void => {
    const timer = setTimeout(() => process.exit(exitCode), 250);
    timer.unref();
    // 给正常 close 一个极短窗口，然后强制退出。
    process.exitCode = exitCode;
  };
  if (pendingChildShutdown) void pendingChildShutdown.finally(finish);
  else finish();
}

interface LsAddress {
  host: string;
  port: number;
}

/** 解析 `ANTIGRAVITY_LS_ADDRESS`（支持 host:port、[::1]:port 与 http(s) URL）。 */
function parseLsAddress(raw: string | undefined): LsAddress | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const first = value.split(/[;,]/)[0]?.trim() ?? '';
  if (!first) return null;

  let host = '';
  let portText = '';
  if (/^https?:\/\//i.test(first)) {
    try {
      const url = new URL(first);
      host = url.hostname;
      portText = url.port;
    } catch {
      return null;
    }
  } else {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(first) ?? /^([^:]+):(\d+)$/.exec(first);
    if (!match) return null;
    host = match[1] ?? '';
    portText = match[2] ?? '';
  }

  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

/**
 * 宿主 Language Server 纯 TCP 探活。
 *
 * Windows 下 Sidecar 由中间 `cmd.exe` 拉起，`process.ppid` 指向 cmd.exe 而非
 * Antigravity 主进程，因此不能只依赖父进程巡检。`ANTIGRAVITY_LS_ADDRESS`
 * 是宿主注入的合法公开地址；这里只做 TCP 握手后立即断开，绝不发送任何
 * HTTP / RPC 数据，100% 遵守零内部接口红线。
 *
 * 注意：不使用 `process.stdin` 的 end/close 作为退出信号——独立测试以
 * `stdio: 'ignore'` 启动时会立即收到 EOF，造成误退出。
 */
function startHostLsWatchdog(): void {
  const raw = process.env.ANTIGRAVITY_LS_ADDRESS;
  const address = parseLsAddress(raw);
  if (!address) {
    if (String(raw ?? '').trim()) {
      log('ANTIGRAVITY_LS_ADDRESS 无法解析，跳过宿主 LS 探活。');
    }
    return;
  }

  log(
    `宿主 LS 纯 TCP 探活已启用：${address.host}:${address.port}（每 10 秒，连续 3 次 ECONNREFUSED 退出）`,
  );
  let consecutiveRefused = 0;
  let probing = false;

  const timer = setInterval(() => {
    if (shuttingDown || probing) return;
    probing = true;

    let socket: net.Socket;
    try {
      socket = net.connect({ host: address.host, port: address.port });
    } catch {
      probing = false;
      return;
    }

    let settled = false;
    const finish = (refused: boolean): void => {
      if (settled) return;
      settled = true;
      probing = false;
      try {
        socket.destroy();
      } catch {
        // 忽略。
      }
      if (!refused) {
        consecutiveRefused = 0;
        return;
      }
      consecutiveRefused += 1;
      log(`宿主 LS 探活失败：ECONNREFUSED（${consecutiveRefused}/3）`);
      if (consecutiveRefused >= 3) shutdown('宿主 LS 已退出');
    };

    socket.setTimeout(2_000);
    socket.once('connect', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.once('error', (error) => {
      finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED');
    });
  }, 10_000);
  timer.unref();
}

function installSignalHandlers(): void {
  // 无头独立启动的唯一退出路径：SIGINT / SIGTERM 必须优雅关闭 ST 子进程。
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('uncaughtException', (error) => {
    log(`未捕获异常：${error.message}`);
    shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    log(`未处理的 Promise 拒绝：${String(reason)}`);
  });
  process.on('exit', () => {
    killChildTree(stChild);
    removeRuntimeIfOwned();
  });

  // 父进程存活性兜底（独立运行时 ppid 可能是 shell；宿主内可能是中间 cmd.exe）。
  const parentPid = process.ppid;
  const watchdog = setInterval(() => {
    if (shuttingDown) return;
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        shutdown('父进程已退出');
      }
    }
  }, 5000);
  watchdog.unref();

  startHostLsWatchdog();
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

/**
 * 解析 Launcher 自身壳页监听端口。
 *
 * 优先级：CLI `--launcher-port` → 宿主注入的 `ANTIGRAVITY_SIDECAR_WEB_PORT`
 * → `LAUNCHER_PORT` / `AGY_TAVERN_LAUNCHER_PORT`（详见 {@link parseLauncherCliFlags}）。
 * 无头独立启动没有宿主注入，因此缺省直接允许系统分配随机回环端口。
 */
function parseLauncherPort(flags: LauncherCliFlags): number {
  if (flags.launcherPort > 0) return flags.launcherPort;
  const raw =
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ??
    process.env.LAUNCHER_PORT ??
    process.env.AGY_TAVERN_LAUNCHER_PORT ??
    '';
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : 0;
}

async function runInstallOnly(): Promise<void> {
  initLog();
  const result = await ensureSillyTavernInstalled(pluginDataDir, (message) => {
    console.log(`[install] ${message}`);
  });
  const bridgeAssets = syncBridgeAssetsFor(result.stDir, result.tavernDataDir);
  const toolchain = resolveSystemToolchain();
  console.log(
    JSON.stringify(
      {
        ok: true,
        stDir: result.stDir,
        tavernDataDir: result.tavernDataDir,
        commitHash: result.commitHash,
        freshlyInstalled: result.freshlyInstalled,
        nodePath: toolchain.nodePath,
        nodeVersion: toolchain.nodeVersion,
        configPath,
        bridgeAssets,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const flags = parseLauncherCliFlags(process.argv.slice(2), process.env);

  // 无头独立启动：不依赖桌面端宿主注入的 PORT / SIDECAR_TOKEN，
  // 但仍复用同一套安装 / 配置补丁 / 资产同步 / 子进程托管链路。
  headlessAcp = flags.headlessAcp;
  headlessLauncherPort = flags.launcherPort;
  const bridgeConfig = readBridgeConfigFile(pluginDataDir);
  const configStHost = normalizeStListenHost(bridgeConfig?.stHost);
  if (flags.explicitHost) {
    stListenHost = flags.stHost;
    stListenLanExposed = flags.lanExposed;
    stListenHostExplicit = true;
  } else if (configStHost) {
    stListenHost = configStHost;
    stListenLanExposed = configStHost === '0.0.0.0' || configStHost === '::';
    stListenHostExplicit = true;
  } else {
    stListenHost = flags.stHost;
    stListenLanExposed = flags.lanExposed;
    stListenHostExplicit = false;
  }
  // 首选起始端口：命令行 `--port` > `bridge-config.json` 的 `stPort` > 18765。
  // 此处只做纯决策；实际可用性探测与顺延在 bootstrap() 内完成，
  // 因此 `stPort` 在探测前保持 0（横幅如实显示「待分配」，绝不预支未验证的端口）。
  stPort = 0;
  preferredStPort = resolvePreferredStPort({
    cliPort: flags.stPort,
    config: bridgeConfig,
  });
  if (flags.warning) log(flags.warning);
  // 无头独立启动的唯一目的就是在 ACP 模式下直接跑 ST + ACP Bridge：
  // 但**绝不覆盖**人类的显式配置——只有环境变量与 `bridge-config.json` 都未指定时，
  // 才显式补齐 `AGY_TAVERN_ENGINE_MODE=acp`，保证 ST 插件与 ACP 驱动器两侧口径一致。
  //
  // 红线：判定条件必须是「解析结果**恰好等于** 'acp'」，绝不能用「取反即补齐」的写法。
  // 后者在 `bridge-config.json` 显式写了 `engineMode: 'safe'` 时（此时函数按契约返回空串，
  // 表示「绝不注入」）会把 `process.env.AGY_TAVERN_ENGINE_MODE` 强行覆盖成 `'acp'`，
  // 反而把用户的 safe 配置踩掉。
  cachedEngineMode = '';
  if (
    headlessAcp &&
    resolveChildEngineModeEnv({
      env: process.env,
      config: readBridgeConfigFile(pluginDataDir),
      headlessAcp,
    }) === 'acp'
  ) {
    process.env[ENGINE_MODE_ENV_KEY] = 'acp';
  }

  if (flags.installOnly) {
    await runInstallOnly();
    return;
  }

  // 无头模式缺省即人类本人操作：壳页直接可进入，无需 Aux Pane 握手。
  if (headlessAcp) tavernUnlocked = true;

  const requestedPort = parseLauncherPort(flags);
  const server = createLauncherServer();
  launcherServer = server;

  // 关键：先监听，再做任何安装/启动工作，保证 Aux Pane 首帧立即拿到状态页。
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOOPBACK_HOST, port: requestedPort }, () => {
      const address = server.address();
      sidecarPort = typeof address === 'object' && address ? address.port : requestedPort;
      resolve();
    });
  });

  status.message = 'Launcher 已启动，正在准备 SillyTavern…';
  log(
    `Launcher 已监听 http://${LOOPBACK_HOST}:${sidecarPort}/（进程启动后 ${Math.round(process.uptime() * 1000)}ms）`,
  );
  if (headlessAcp) printHeadlessBanner();

  installSignalHandlers();
  await bootstrap();
  // ST 端口在 bootstrap 内才最终确定：就绪后补打一次真实访问地址。
  if (headlessAcp && !shuttingDown) printHeadlessBanner();
}

/**
 * 直跑判定（隔离单测红线）。
 *
 * 只有 `process.argv[1]` 精确等于本模块文件路径时才自动执行 `main()`；
 * 测试产物（`*.test.mjs`）与显式 `AGY_TAVERN_NO_AUTO_MAIN=1` 一律不触发，
 * 确保单测绝不会意外拉起真实 SillyTavern 或触碰真实 `~/.gemini`。
 */
export function shouldAutoRun(
  entryArg: unknown = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = typeof entryArg === 'string' ? entryArg : '';
  if (!raw) return false;
  if (String(env?.[NO_AUTO_MAIN_ENV_KEY] ?? '') === '1') return false;
  // 同时接受文件系统路径与 `file://` URL 两种实参形态（宿主与单测口径不同）。
  const arg = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
  if (/\.test\.[cm]?[jt]s$/i.test(arg)) return false;
  try {
    return path.resolve(arg) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const isDirectRun = shouldAutoRun();

if (isDirectRun) {
  main().catch((error) => {
    console.error(`[launcher] 致命错误：${String(error)}`);
    process.exit(1);
  });
}

export { main };
/**
 * 导出服务器工厂，供隔离单测在随机回环端口上验证
 * `/_launcher/entering` / `/_launcher/leaving` 与 `GET /` 切换信号。
 * 绝不自动 listen、绝不触发 bootstrap 安装或子进程。
 */
export { createLauncherServer };
/** Step 17：隔离单测复用的建档超时导出（生产入口行为零变化）。 */
export { CREATE_CONVERSATION_TIMEOUT_MS };
/**
 * 隔离单测专用：只读探测活跃 SSE 代理流数量。
 *
 * 生产代码绝不读取该状态；导出仅为让单测能断言「全局暂停一键 destroy」
 * 确实掐断了每一路代理长连接（绝不泄露任何连接凭据）。
 */
export function countActiveSseStreams(): number {
  return activeSseStreams.size;
}

/**
 * 隔离单测专用：只读探测当前生效的引擎模式与无头启动标志。
 *
 * 生产代码绝不依赖该导出；单测据此断言「用户配置 `safe` 必须被尊重」，
 * 而无需真的拉起任何子进程或监听任何端口。
 */
export function describeLauncherMode(): {
  engineMode: LauncherEngineMode;
  headless: boolean;
  stListenHost: string;
  lanExposed: boolean;
} {
  return {
    engineMode: currentEngineMode(),
    headless: headlessAcp,
    stListenHost,
    lanExposed: stListenLanExposed,
  };
}
