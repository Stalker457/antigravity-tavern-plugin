/**
 * 极薄零依赖 Hooks 公共层（快路径专用）。
 *
 * 本文件会被 `pre-invocation.mjs` 打包，必须保持极小：
 * - 只导入 `node:fs` / `node:http` / `node:https` / `node:os` / `node:path`
 *   （全部为 Node 内置模块，绝无第三方依赖）；
 * - 关闭态普通消息路径零网络。
 *
 * 任何异常都必须被吞掉并以退出码 0 结束，绝不能阻塞宿主。
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

/** Antigravity 插件 ID（与 plugin.json 一致）。 */
const PLUGIN_ID = 'antigravity-tavern-plugin';

/* ------------------------------------------------------------------ *
 * stdin / stdout
 * ------------------------------------------------------------------ */

/** 同步读取 stdin 并解析为 JSON；失败时返回空对象（Hook 必须永不抛错）。 */
export function readStdinJson<T extends Record<string, unknown>>(): T {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return {} as T;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : ({} as T);
  } catch {
    return {} as T;
  }
}

/** 写出 Hook 的 JSON 响应（单行 UTF-8，无 BOM）。 */
export function writeStdoutJson(payload: unknown): void {
  try {
    process.stdout.write(`${JSON.stringify(payload ?? {})}\n`);
  } catch {
    // stdout 不可写时静默忽略，不影响退出码。
  }
}

/* ------------------------------------------------------------------ *
 * 显式旁路前缀（直通 Antigravity，完全不进酒馆）
 *
 * Step 2.1 去指纹化：
 * - 移除硬编码的 `[no-tavern]` 与 `[cache-keepalive]`；
 * - 默认仅保留极简通用逃逸词 `!agy`（支持全角 `！agy`、大小写不敏感、单词边界）；
 * - 用户可在 `bridge-config.json` 的 `bypassPrefixes: string[]` 中自行追加任意前缀。
 *
 * 红线：只做前缀 / 独立命令匹配，绝不误伤正文中间出现这些字样的剧情文本。
 * ------------------------------------------------------------------ */

/** 默认旁路前缀（仅极简通用逃逸词）。 */
export const DEFAULT_BYPASS_PREFIXES = ['!agy'] as const;

/**
 * 全角感叹号（U+FF01）与半角感叹号（U+0021）等价。
 *
 * 只用于「一整个正则的开头」，绝不改动任何补充文本 / 正文里的全角标点。
 */
const FULLWIDTH_BANG = '\uFF01';

/**
 * `!agy` 独立命令：`!agy` 或 `!agy <内容>`，绝不误匹配 `!agysomething`。
 *
 * 首字符同时接受全角 `！` 与半角 `!`，`agy` 大小写不敏感。
 */
const AGY_BYPASS_COMMAND_RE = /^[!！]agy(?:\s+|$)/i;

/**
 * 极薄零依赖辅助：把开头单个全角感叹号规范化为半角。
 *
 * 只在 `.trim()` 之后的串以 `U+FF01` 开头时替换首字符，其余字符
 *（含补充文本 / 正文里的任何全角标点与大小写）一律原样保留。
 */
export function normalizeLeadingCommandBang(input: string): string {
  const trimmed = String(input ?? '').trim();
  if (!trimmed.startsWith(FULLWIDTH_BANG)) return trimmed;
  return `!${trimmed.slice(1)}`;
}

/**
 * 是否命中「直通 Antigravity、完全不进酒馆」的显式旁路前缀。
 *
 * - 默认识别 `!agy` / `！agy`（零磁盘快路径）；
 * - 传入 `extraPrefixes`（来自 `bridge-config.json` 的 `bypassPrefixes`）时，
 *   按大小写不敏感句首前缀匹配。
 */
export function isDirectBypassInput(
  input: string,
  extraPrefixes?: readonly string[],
): boolean {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) return false;
  if (AGY_BYPASS_COMMAND_RE.test(normalizeLeadingCommandBang(trimmed))) {
    return true;
  }
  if (!Array.isArray(extraPrefixes) || extraPrefixes.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  const normalizedLower = normalizeLeadingCommandBang(trimmed).toLowerCase();
  for (const raw of extraPrefixes) {
    const prefix = String(raw ?? '').trim().toLowerCase();
    if (!prefix) continue;
    if (prefix === '!agy') continue;
    if (lower.startsWith(prefix) || normalizedLower.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** Hook 侧可选配置（从 `bridge-config.json` 读取，全部字段可选）。 */
export interface HookConfig {
  /** 用户自定义旁路前缀列表（追加于默认 `!agy` 之外）。 */
  bypassPrefixes: string[];
  /** 中性溢出分片缓存根目录（缺省使用 `os.tmpdir()/ctx-cache`）。 */
  overflowCacheDir?: string;
  /** 可选 `PreInvocation` 外层包装模板（含 `{{content}}` 占位符）。 */
  systemMessageTemplate?: string;
}

/** 读取 `<PLUGIN_DATA>/bridge-config.json` 中的 Hook 可选配置（失败返回空配置）。 */
export function readHookConfig(pluginDataDir: string): HookConfig {
  const empty: HookConfig = { bypassPrefixes: [] };
  const parsed = readJsonFile(joinDataPath(pluginDataDir, 'bridge-config.json'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return empty;
  }
  const value = parsed as Record<string, unknown>;
  const bypassPrefixes: string[] = [];
  if (Array.isArray(value.bypassPrefixes)) {
    for (const item of value.bypassPrefixes) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed) bypassPrefixes.push(trimmed);
    }
  }
  const overflowCacheDir =
    typeof value.overflowCacheDir === 'string' && value.overflowCacheDir.trim()
      ? value.overflowCacheDir.trim()
      : undefined;
  const systemMessageTemplate =
    typeof value.systemMessageTemplate === 'string' && value.systemMessageTemplate.trim()
      ? value.systemMessageTemplate
      : undefined;
  return {
    bypassPrefixes,
    ...(overflowCacheDir ? { overflowCacheDir } : {}),
    ...(systemMessageTemplate ? { systemMessageTemplate } : {}),
  };
}

/** 中性溢出缓存默认子目录名（不含插件名或 tavern 字样）。 */
export const DEFAULT_OVERFLOW_CACHE_SUBDIR = 'ctx-cache';

/**
 * 解析本机中性溢出分片缓存根目录。
 *
 * 优先级：
 * 1. 环境变量 `AGY_TAVERN_OVERFLOW_CACHE_DIR`；
 * 2. `bridge-config.json` 中的 `overflowCacheDir`；
 * 3. `<os.tmpdir()>/ctx-cache`。
 */
export function resolveOverflowCacheDir(
  pluginDataDir: string,
  config?: HookConfig,
): string {
  const fromEnv = String(process.env.AGY_TAVERN_OVERFLOW_CACHE_DIR ?? '').trim();
  if (fromEnv) return fromEnv.replace(/[\\/]+$/, '');
  const resolvedConfig = config ?? readHookConfig(pluginDataDir);
  if (resolvedConfig.overflowCacheDir) {
    return resolvedConfig.overflowCacheDir.replace(/[\\/]+$/, '');
  }
  const tmp = String(os.tmpdir() || '/tmp').replace(/[\\/]+$/, '');
  return `${tmp}/${DEFAULT_OVERFLOW_CACHE_SUBDIR}`;
}

/**
 * 按可选模板包装 `PreInvocation` 注入内容。
 *
 * 默认不额外包裹（最短自然表达）；仅当用户配置了含 `{{content}}` 的模板时才替换。
 */
export function applySystemMessageTemplate(
  content: string,
  template?: string,
): string {
  if (!content) return '';
  if (!template || !template.includes('{{content}}')) return content;
  return template.replace('{{content}}', () => content);
}

/* ------------------------------------------------------------------ *
 * PLUGIN_DATA / runtime / bridge-state
 * ------------------------------------------------------------------ */

/**
 * 解析唯一共享数据根目录（与 Sidecar/Launcher 完全一致）。
 *
 * 优先级：
 * 1. 显式注入的 `AGY_TAVERN_PLUGIN_DATA` / `PLUGIN_DATA`（CLI / 测试 / 部署脚本）；
 * 2. 桌面默认 `<home>/.gemini/antigravity/plugin_data/<PLUGIN_ID>`；
 * 3. 桌面默认目录不存在、而 CLI 目录
 *    `<home>/.gemini/antigravity-cli/plugin_data/<PLUGIN_ID>` 存在时回退到 CLI 目录。
 *
 * 判定全部基于目录存在性探测（`statSync().isDirectory()`），缺失 / 异常一律
 * 回落桌面默认路径，绝不因为探测失败而抛错（Hook 必须永远可用）。
 */
export function resolvePluginDataDir(): string {
  const injected = String(
    process.env.AGY_TAVERN_PLUGIN_DATA ?? process.env.PLUGIN_DATA ?? '',
  ).trim();
  if (injected) return injected;

  const home = String(process.env.USERPROFILE ?? process.env.HOME ?? '').trim();
  const base = home || '.';
  // 统一使用正斜杠：Node 在 Windows 上同样接受，避免加载 node:path / node:os。
  const normalizedBase = base.replace(/[\\/]+$/, '');
  const desktopDir = `${normalizedBase}/.gemini/antigravity/plugin_data/${PLUGIN_ID}`;
  const cliDir = `${normalizedBase}/.gemini/antigravity-cli/plugin_data/${PLUGIN_ID}`;
  if (!pathExistsAsDirectory(desktopDir) && pathExistsAsDirectory(cliDir)) {
    return cliDir;
  }
  return desktopDir;
}

/** 归一化引擎模式：严格只接受 `'acp'` / `'safe'`，其余（含空串）一律视为未指定。 */
function normalizeEngineMode(raw: unknown): 'acp' | 'safe' | null {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (value === 'acp') return 'acp';
  if (value === 'safe') return 'safe';
  return null;
}

/**
 * 当前是否处于 ACP 引擎模式（安全模式 Hooks 的自动静默判定）。
 *
 * 优先级严格为「环境变量 → `bridge-config.json` → 缺省安全模式」：
 * 1. `AGY_TAVERN_ACP_CHILD === '1'` → `true`（ACP 子进程自身，零 I/O 秒判）；
 * 2. `AGY_TAVERN_ENGINE_MODE` 显式为 `'acp'` → `true`；
 * 3. `AGY_TAVERN_ENGINE_MODE` 显式为 `'safe'` → `false`（环境变量优先于配置文件）；
 * 4. 其余情况读取 `<PLUGIN_DATA>/bridge-config.json` 的 `engineMode`：
 *    仅当其为 `'acp'` 时返回 `true`，缺失 / 非法 / 读盘或解析异常一律
 *    fail-safe 返回 `false`（缺省安全模式，绝不影响既有行为）。
 *
 * 依赖纯度：只使用 `node:path` 与同文件内的 `fs` 辅助，绝不引入共享常量模块，
 * 保证 Hook 打包产物的零第三方依赖红线不变。
 */
export function isAcpEngineModeActive(pluginDataDir?: string): boolean {
  try {
    if (process.env.AGY_TAVERN_ACP_CHILD === '1') {
      return true;
    }

    const envMode = normalizeEngineMode(process.env.AGY_TAVERN_ENGINE_MODE);
    if (envMode !== null) {
      return envMode === 'acp';
    }

    const explicitDir = String(pluginDataDir ?? '').trim();
    const dataDir = explicitDir || resolvePluginDataDir();
    const parsed = readJsonFile(path.join(dataDir, 'bridge-config.json'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    return (
      normalizeEngineMode((parsed as Record<string, unknown>).engineMode) === 'acp'
    );
  } catch {
    // 任何读盘 / 解析异常都必须走安全模式（fail-safe）。
    return false;
  }
}

/** 目录是否存在（任何异常一律视为不存在）。 */
function pathExistsAsDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/** 轻量路径拼接（仅在 Hook 快路径使用，避免加载 node:path）。 */
function joinDataPath(directory: string, file: string): string {
  return `${directory.replace(/[\\/]+$/, '')}/${file}`;
}

/** Launcher 运行态（只读取 Hook 必需字段）。 */
export interface RuntimeInfo {
  stPort: number;
  bridgeSecret: string;
  /**
   * SillyTavern 宿主地址（可选）。
   *
   * 缺省一律按严格回环 `127.0.0.1` 处理；只有 `bridge-config.json` 或
   * `AGY_TAVERN_ST_HOST` 显式给出非空地址时才会改写目标主机。
   */
  stHost?: string;
}

/** 单个会话的持久化开关/绑定（只取 Hook 关心的字段）。 */
export interface BridgeConversationState {
  enabled?: boolean;
  characterName?: string;
  chatId?: string;
  /**
   * 是否因左右会话不一致被自动暂停（Step 14-Fix9 只读透传）。
   *
   * 自动暂停同样属于「用户正在使用的酒馆会话」，普通开发对话的
   * `hook_switch` 绝不允许把它顶掉。
   */
  pausedByMismatch?: boolean;
}

/** 酒馆模式总开关状态与每会话开关。 */
export interface BridgeState {
  enabled: boolean;
  /**
   * @deprecated Step 11.5 起不再使用待认领标志。
   *
   * 仅为兼容旧版 `bridge-state.json` 保留字段；读取时恒为 `false`，
   * 判定会话是否开启时绝不参考该字段。
   */
  pendingNewConversationEnabled?: boolean;
  conversations?: Record<string, BridgeConversationState>;
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 合法端口：1..65535 的整数（其余一律视为缺失）。 */
function normalizeRuntimePort(value: unknown): number | null {
  const stPort = Number(value);
  if (!Number.isInteger(stPort) || stPort <= 0 || stPort > 65535) return null;
  return stPort;
}

/** 归一化可选主机：只接受非空字符串，其余一律不带该字段。 */
function normalizeRuntimeHost(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const host = value.trim();
  return host ? host : undefined;
}

/**
 * 读取本机运行态，三级优先级（全部为纯本地读盘 / 读环境，绝不联网）：
 *
 * 1. `<PLUGIN_DATA>/runtime.json`（桌面 Launcher 写入，**100% 兼容**）；
 * 2. `<PLUGIN_DATA>/bridge-config.json`（CLI / 无头场景，支持 `stHost`）；
 * 3. 环境变量 `AGY_TAVERN_ST_PORT` + `AGY_TAVERN_BRIDGE_SECRET`
 *    （可选 `AGY_TAVERN_ST_HOST`）。
 *
 * 任一层的 `stPort` 非法（非 1..65535 整数）时视为该层缺失，继续向下回退；
 * 三层都不可用时返回 `null`，调用方据此走 fail-closed 分支。
 */
export function readRuntimeInfo(pluginDataDir: string): RuntimeInfo | null {
  // 第 1 级：桌面 Launcher 的 runtime.json（字段与旧版逐字兼容）。
  const runtimeJson = readJsonFile(joinDataPath(pluginDataDir, 'runtime.json'));
  if (
    runtimeJson &&
    typeof runtimeJson === 'object' &&
    !Array.isArray(runtimeJson)
  ) {
    const value = runtimeJson as Record<string, unknown>;
    const stPort = normalizeRuntimePort(value.stPort);
    if (stPort !== null) {
      const stHost = normalizeRuntimeHost(value.stHost);
      return {
        stPort,
        bridgeSecret: String(value.bridgeSecret ?? ''),
        ...(stHost ? { stHost } : {}),
      };
    }
  }

  // 第 2 级：CLI / 无头场景的 bridge-config.json（可带 stHost）。
  const bridgeConfig = readJsonFile(
    joinDataPath(pluginDataDir, 'bridge-config.json'),
  );
  if (
    bridgeConfig &&
    typeof bridgeConfig === 'object' &&
    !Array.isArray(bridgeConfig)
  ) {
    const value = bridgeConfig as Record<string, unknown>;
    const stPort = normalizeRuntimePort(value.stPort);
    if (stPort !== null) {
      const stHost = normalizeRuntimeHost(value.stHost);
      return {
        stPort,
        bridgeSecret: String(value.bridgeSecret ?? ''),
        ...(stHost ? { stHost } : {}),
      };
    }
  }

  // 第 3 级：纯环境变量（CLI 容器 / 无数据目录场景）。
  const envPort = normalizeRuntimePort(process.env.AGY_TAVERN_ST_PORT);
  if (envPort !== null) {
    const stHost = normalizeRuntimeHost(process.env.AGY_TAVERN_ST_HOST);
    return {
      stPort: envPort,
      bridgeSecret: String(process.env.AGY_TAVERN_BRIDGE_SECRET ?? ''),
      ...(stHost ? { stHost } : {}),
    };
  }

  return null;
}

/**
 * Bridge 请求目标主机（唯一口径）。
 *
 * 缺省必须严格回环 `127.0.0.1`；只有显式配置了 `stHost` 才改写，
 * 绝不使用 `localhost` 之类可能被 hosts 改写的名称。
 */
export function resolveBridgeHost(runtime: RuntimeInfo | null | undefined): string {
  const host = normalizeRuntimeHost(runtime?.stHost);
  return host ?? '127.0.0.1';
}

/** 读取 `<PLUGIN_DATA>/bridge-state.json`；缺失时视为关闭。 */
export function readBridgeState(pluginDataDir: string): BridgeState {
  const parsed = readJsonFile(joinDataPath(pluginDataDir, 'bridge-state.json'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { enabled: false };
  }
  const value = parsed as Record<string, unknown>;
  const conversations: Record<string, BridgeConversationState> = {};
  if (
    value.conversations &&
    typeof value.conversations === 'object' &&
    !Array.isArray(value.conversations)
  ) {
    for (const [conversationId, item] of Object.entries(
      value.conversations as Record<string, unknown>,
    )) {
      if (!conversationId || !item || typeof item !== 'object' || Array.isArray(item)) {
        continue;
      }
      const conv = item as Record<string, unknown>;
      conversations[conversationId] = {
        ...(typeof conv.enabled === 'boolean' ? { enabled: conv.enabled } : {}),
        ...(typeof conv.characterName === 'string'
          ? { characterName: conv.characterName }
          : {}),
        ...(typeof conv.chatId === 'string' ? { chatId: conv.chatId } : {}),
        ...(conv.pausedByMismatch === true ? { pausedByMismatch: true } : {}),
      };
    }
  }
  return {
    enabled: value.enabled === true,
    // Step 11.5：待认领标志永久停用，绝不从磁盘恢复。
    pendingNewConversationEnabled: false,
    conversations:
      Object.keys(conversations).length > 0 ? conversations : undefined,
  };
}

/**
 * 与 Server Plugin 完全一致的会话开关判定（零依赖镜像实现）。
 *
 * Step 11.5 起严格按 `conversationId` 显式开关：
 * - `conversationId` 为空 → 一律 `false`；
 * - 仅 `state.conversations[conversationId].enabled === true` → `true`；
 * - 绝不再使用 `pendingNewConversationEnabled`、顶层 `enabled` 或
 *   `initialNumSteps <= 2` 猜测/认领未显式开启的会话。
 */
export function isConversationBridgeEnabled(
  state: BridgeState | null | undefined,
  conversationId?: string | null,
  _initialNumSteps?: number,
): boolean {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return false;
  return state?.conversations?.[cid]?.enabled === true;
}

/* ------------------------------------------------------------------ *
 * Bridge HTTP 调用
 * ------------------------------------------------------------------ */

/** Bridge 的 `/prepare` 返回。 */
export interface PrepareResponse {
  action: 'passthrough' | 'inject' | 'block';
  systemMessage?: string;
  message?: string;
  /** action=block 时的用户可见文案；Step 12B 起只允许纯文本。 */
  userMarkdown?: string;
  turnToken?: string;
  /**
   * Launcher 尚未完成改名时，交由 Hook 用官方环境变量补做的目标标题。
   *
   * 只在确有未完成标记时出现；Hook 侧静默执行、失败忽略，绝不阻塞主流程。
   */
  pendingRenameTitle?: string;
  /**
   * 宿主机 Hook 侧的容器分片落盘载荷（与 `systemMessage` 正交）。
   *
   * Bridge 把超长提示词按顺序切成 `turn-<token>-chunk-<n>.md` 后，可以由
   * PreInvocation Hook 在本机 `<PLUGIN_DATA>/prompt-overflow/<safeConvId>/`
   * 落盘，从而不再依赖持久服务进程的写盘权限。
   *
   * 红线：`fileName` 必须严格匹配分片白名单正则，任何路径穿越 / 绝对路径
   * 一律在 Hook 侧跳过拒绝（见 `pre-invocation.ts` 的落盘辅助函数）。
   */
  overflowChunks?: Array<{ fileName: string; content: string }>;
  /** Step 2.4：服务端宣告该会话是否属于桥接会话。 */
  bridgeSession?: boolean;
  /** Step 2.4：该会话是否处于不一致自动暂停态。 */
  pausedByMismatch?: boolean;
}

/* ------------------------------------------------------------------ *
 * Step 2.4：跨机轻量会话缓存（hook-sessions.json）
 *
 * 消除 Hooks 对 bridge-state.json 的直接读取：
 * - 普通开发会话首次探测后记为 mode='passthrough'，后续零网络直通；
 * - 桥接会话记为 mode='bridge'，保存中性溢出缓存目录白名单与最近 turnToken；
 * - 原子写盘（.tmp + rename），任何读写异常静默降级，绝不阻塞宿主。
 * ------------------------------------------------------------------ */

export const HOOK_SESSIONS_FILE = 'hook-sessions.json';
const HOOK_SESSIONS_MAX_ENTRIES = 500;

export interface HookSessionEntry {
  mode: 'bridge' | 'passthrough';
  pausedByMismatch?: boolean;
  overflowDir?: string;
  lastTurnToken?: string;
  updatedAt: number;
}

export interface HookSessionsStore {
  version: 1;
  sessions: Record<string, HookSessionEntry>;
}

/** Windows 上 `rename` 覆盖既有文件会报的错误码（就地覆盖而非先删后建）。 */
const ATOMIC_OVERWRITE_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

/**
 * 原子 JSON 落盘（P1-4 加固）。
 *
 * - 临时文件名带 `pid + Date.now() + 随机后缀`，同进程并发写绝不互相覆盖；
 * - 写盘显式传 `{ encoding: 'utf8', mode: 0o600 }`（队列可能含对话正文，
 *   权限必须尽可能收紧；Windows 上 `mode` 仅对新建文件生效，属尽力而为）；
 * - `renameSync` 失败时**绝不先 `rmSync(filePath)`**（删除空窗内二次失败即丢
 *   文件），改为 `copyFileSync(tmp, filePath)` 就地覆盖；
 * - `finally` 中始终安全清理临时文件。
 */
function writeJsonAtomic(filePath: string, data: unknown): boolean {
  let tmp = '';
  try {
    const dir = filePath.replace(/[\\/][^\\/]+$/, '');
    if (dir && dir !== filePath) {
      fs.mkdirSync(dir, { recursive: true });
    }
    tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 10)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.renameSync(tmp, filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? '';
      if (!ATOMIC_OVERWRITE_CODES.has(code)) return false;
      // 就地覆盖：目标要么被完整替换，要么保持原样，绝不出现删除空窗。
      fs.copyFileSync(tmp, filePath);
      return true;
    }
  } catch {
    return false;
  } finally {
    if (tmp) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // 临时文件清理失败绝不影响主流程。
      }
    }
  }
}

/** 读取 `<PLUGIN_DATA>/hook-sessions.json`；缺失或损坏时返回空存储。 */
export function readHookSessions(pluginDataDir: string): HookSessionsStore {
  const empty: HookSessionsStore = { version: 1, sessions: {} };
  const parsed = readJsonFile(joinDataPath(pluginDataDir, HOOK_SESSIONS_FILE));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return empty;
  }
  const value = parsed as Record<string, unknown>;
  const rawSessions =
    value.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)
      ? (value.sessions as Record<string, unknown>)
      : {};
  const sessions: Record<string, HookSessionEntry> = {};
  for (const [cid, item] of Object.entries(rawSessions)) {
    if (!cid || !item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const mode = rec.mode === 'bridge' ? 'bridge' : rec.mode === 'passthrough' ? 'passthrough' : null;
    if (!mode) continue;
    sessions[cid] = {
      mode,
      ...(rec.pausedByMismatch === true ? { pausedByMismatch: true } : {}),
      ...(typeof rec.overflowDir === 'string' && rec.overflowDir.trim()
        ? { overflowDir: rec.overflowDir.trim() }
        : {}),
      ...(typeof rec.lastTurnToken === 'string' && rec.lastTurnToken.trim()
        ? { lastTurnToken: rec.lastTurnToken.trim() }
        : {}),
      updatedAt: Number.isFinite(Number(rec.updatedAt)) ? Number(rec.updatedAt) : 0,
    };
  }
  return { version: 1, sessions };
}

/** 查询单个会话的本地轻量缓存。 */
export function getHookSession(
  pluginDataDir: string,
  conversationId: string,
): HookSessionEntry | null {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return null;
  const store = readHookSessions(pluginDataDir);
  return store.sessions[cid] ?? null;
}

/** 原子更新单个会话的本地轻量缓存（自动淘汰超出上限的最旧条目）。 */
export function upsertHookSession(
  pluginDataDir: string,
  conversationId: string,
  patch: Partial<Omit<HookSessionEntry, 'updatedAt'>> & { mode: 'bridge' | 'passthrough' },
): void {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return;
  const store = readHookSessions(pluginDataDir);
  const prev = store.sessions[cid];
  const next: HookSessionEntry = {
    mode: patch.mode,
    ...(patch.pausedByMismatch !== undefined
      ? patch.pausedByMismatch
        ? { pausedByMismatch: true }
        : {}
      : prev?.pausedByMismatch
        ? { pausedByMismatch: true }
        : {}),
    ...(patch.overflowDir !== undefined
      ? patch.overflowDir.trim()
        ? { overflowDir: patch.overflowDir.trim() }
        : {}
      : prev?.overflowDir
        ? { overflowDir: prev.overflowDir }
        : {}),
    ...(patch.lastTurnToken !== undefined
      ? patch.lastTurnToken.trim()
        ? { lastTurnToken: patch.lastTurnToken.trim() }
        : {}
      : prev?.lastTurnToken
        ? { lastTurnToken: prev.lastTurnToken }
        : {}),
    updatedAt: Date.now(),
  };
  store.sessions[cid] = next;
  const keys = Object.keys(store.sessions);
  if (keys.length > HOOK_SESSIONS_MAX_ENTRIES) {
    keys
      .sort((a, b) => (store.sessions[a]?.updatedAt ?? 0) - (store.sessions[b]?.updatedAt ?? 0))
      .slice(0, keys.length - HOOK_SESSIONS_MAX_ENTRIES)
      .forEach((k) => {
        delete store.sessions[k];
      });
  }
  writeJsonAtomic(joinDataPath(pluginDataDir, HOOK_SESSIONS_FILE), store);
}

/* ------------------------------------------------------------------ *
 * Step 2.3：Stop Hook 本机补传队列（pending-completions.json）
 *
 * Stop 提交 /complete 退避重试仍失败时，将不含 secret 的请求体原子落盘；
 * 下次 PreInvocation 启动前优先冲刷本机补传队列，防跨机网络抖动导致账本分裂。
 * ------------------------------------------------------------------ */

export const PENDING_COMPLETIONS_FILE = 'pending-completions.json';
const PENDING_COMPLETIONS_MAX_ITEMS = 50;
const PENDING_COMPLETIONS_TTL_MS = 24 * 60 * 60 * 1000;
const FLUSH_COMPLETION_TIMEOUT_MS = 4_000;

export interface PendingCompletionEntry {
  conversationId: string;
  terminationReason: string;
  assistantReply: string;
  stepIndex: number;
  turnToken?: string;
  tokenUsage?: unknown;
  conversationTokens?: unknown;
  overflowChunksRead?: number;
  queuedAt: number;
}

/** 读取本机补传队列（自动剔除非法或超过 24h 的条目）。 */
export function readPendingCompletions(
  pluginDataDir: string,
): PendingCompletionEntry[] {
  const parsed = readJsonFile(joinDataPath(pluginDataDir, PENDING_COMPLETIONS_FILE));
  if (!Array.isArray(parsed)) return [];
  const now = Date.now();
  const list: PendingCompletionEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const conversationId = String(rec.conversationId ?? '').trim();
    if (!conversationId) continue;
    const queuedAt = Number(rec.queuedAt);
    if (Number.isFinite(queuedAt) && now - queuedAt > PENDING_COMPLETIONS_TTL_MS) {
      continue;
    }
    list.push({
      conversationId,
      terminationReason: String(rec.terminationReason ?? ''),
      assistantReply: String(rec.assistantReply ?? ''),
      stepIndex: Number.isFinite(Number(rec.stepIndex)) ? Number(rec.stepIndex) : -1,
      ...(typeof rec.turnToken === 'string' && rec.turnToken.trim()
        ? { turnToken: rec.turnToken.trim() }
        : {}),
      ...(rec.tokenUsage !== undefined ? { tokenUsage: rec.tokenUsage } : {}),
      ...(rec.conversationTokens !== undefined
        ? { conversationTokens: rec.conversationTokens }
        : {}),
      ...(Number.isFinite(Number(rec.overflowChunksRead)) &&
      Number(rec.overflowChunksRead) > 0
        ? { overflowChunksRead: Math.trunc(Number(rec.overflowChunksRead)) }
        : {}),
      queuedAt: Number.isFinite(queuedAt) ? queuedAt : now,
    });
  }
  return list;
}

/** 原子追加一条待补传的 /complete 载荷（绝不落盘 secret，按 turnToken 去重）。 */
export function enqueuePendingCompletion(
  pluginDataDir: string,
  entry: PendingCompletionEntry,
): boolean {
  const cid = String(entry.conversationId ?? '').trim();
  if (!cid) return false;
  const list = readPendingCompletions(pluginDataDir);
  const token = String(entry.turnToken ?? '').trim();
  const deduped = list.filter((existing) => {
    if (token && existing.turnToken === token) return false;
    if (
      !token &&
      existing.conversationId === cid &&
      existing.stepIndex === entry.stepIndex &&
      existing.assistantReply === entry.assistantReply
    ) {
      return false;
    }
    return true;
  });
  deduped.push({
    conversationId: cid,
    terminationReason: String(entry.terminationReason ?? ''),
    assistantReply: String(entry.assistantReply ?? ''),
    stepIndex: Number.isFinite(Number(entry.stepIndex)) ? Number(entry.stepIndex) : -1,
    ...(token ? { turnToken: token } : {}),
    ...(entry.tokenUsage !== undefined ? { tokenUsage: entry.tokenUsage } : {}),
    ...(entry.conversationTokens !== undefined
      ? { conversationTokens: entry.conversationTokens }
      : {}),
    ...(entry.overflowChunksRead && entry.overflowChunksRead > 0
      ? { overflowChunksRead: entry.overflowChunksRead }
      : {}),
    queuedAt: Number.isFinite(entry.queuedAt) ? entry.queuedAt : Date.now(),
  });
  const bounded =
    deduped.length > PENDING_COMPLETIONS_MAX_ITEMS
      ? deduped.slice(deduped.length - PENDING_COMPLETIONS_MAX_ITEMS)
      : deduped;
  return writeJsonAtomic(joinDataPath(pluginDataDir, PENDING_COMPLETIONS_FILE), bounded);
}

/** 冲刷总预算的默认上限（毫秒）：最坏情况下也绝不把 PreInvocation 拖过 1.5s。 */
export const DEFAULT_FLUSH_TOTAL_BUDGET_MS = 1_500;

/** 冲刷选项（全部可选，主要为单测提供可控预算）。 */
export interface FlushPendingCompletionsOptions {
  /** 单次 POST 的超时上限（毫秒），缺省 {@link FLUSH_COMPLETION_TIMEOUT_MS}。 */
  perRequestTimeoutMs?: number;
  /** 整轮冲刷的总预算（毫秒），缺省 {@link DEFAULT_FLUSH_TOTAL_BUDGET_MS}。 */
  totalBudgetMs?: number;
  /** 可注入的当前时间源（单测用），缺省 `Date.now`。 */
  now?: () => number;
}

/** 归一化超时：只有有限正数才生效，其余回落默认值。 */
function normalizeFlushTimeout(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

/**
 * 补传队列条目的稳定唯一标识（`turnToken` 优先，其次会话 + step + 正文）。
 *
 * 用于「本轮确认送达」的精确出队：绝不能按数组下标删除，否则并发时段
 * `stop.ts` 新入队的记录会被整份覆盖丢失。
 */
function pendingCompletionKey(entry: PendingCompletionEntry): string {
  const token = String(entry.turnToken ?? '').trim();
  if (token) return `tok:${token}`;
  return [
    'raw',
    String(entry.conversationId ?? '').trim(),
    String(entry.stepIndex),
    String(entry.assistantReply ?? ''),
  ].join('\u0000');
}

/** 构造一条补传条目的 `/complete` 请求体（绝不携带 secret 之外的内部字段）。 */
function pendingCompletionBody(
  entry: PendingCompletionEntry,
  runtime: RuntimeInfo,
): Record<string, unknown> {
  return {
    conversationId: entry.conversationId,
    terminationReason: entry.terminationReason,
    assistantReply: entry.assistantReply,
    stepIndex: entry.stepIndex,
    secret: runtime.bridgeSecret,
    ...(entry.turnToken ? { turnToken: entry.turnToken } : {}),
    ...(entry.tokenUsage !== undefined ? { tokenUsage: entry.tokenUsage } : {}),
    ...(entry.conversationTokens !== undefined
      ? { conversationTokens: entry.conversationTokens }
      : {}),
    ...(entry.overflowChunksRead && entry.overflowChunksRead > 0
      ? { overflowChunksRead: entry.overflowChunksRead }
      : {}),
  };
}

/**
 * 在 PreInvocation 启动前优先冲刷本机补传队列。
 *
 * P1-4 加固（绝不阻塞主链路）：
 * 1. **总预算上限**（默认 {@link DEFAULT_FLUSH_TOTAL_BUDGET_MS}）：每条请求的
 *    超时取 `min(单次超时, 剩余预算)`，预算耗尽立即停止，剩余条目留待下轮；
 * 2. **回写前重新读盘合并**：只删除本轮确认送达的条目（按唯一标识精确匹配），
 *    绝不用本轮快照覆盖同时段 `stop.ts` 新入队的记录；
 * 3. 全部送达时同样走「重新读盘 + 去除已送达」的路径，绝不无脑删文件。
 */
export async function flushPendingCompletions(
  pluginDataDir: string,
  runtime: RuntimeInfo,
  postFn?: (
    runtime: RuntimeInfo,
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown> | null>,
  options: FlushPendingCompletionsOptions = {},
): Promise<{ flushed: number; remaining: number }> {
  const queue = readPendingCompletions(pluginDataDir);
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const now = typeof options?.now === 'function' ? options.now : Date.now;
  const perRequestTimeoutMs = normalizeFlushTimeout(
    options?.perRequestTimeoutMs,
    FLUSH_COMPLETION_TIMEOUT_MS,
  );
  const totalBudgetMs = normalizeFlushTimeout(
    options?.totalBudgetMs,
    DEFAULT_FLUSH_TOTAL_BUDGET_MS,
  );
  const sender = postFn ?? postBridgeJson;
  const delivered = new Set<string>();
  let flushed = 0;

  const deadline = now() + totalBudgetMs;
  for (const entry of queue) {
    const remainingBudgetMs = deadline - now();
    // 预算耗尽：立即停止，剩余条目留待下一轮，绝不额外占用主链路时间。
    if (remainingBudgetMs <= 0) break;
    const timeoutMs = Math.min(perRequestTimeoutMs, remainingBudgetMs);
    let res: Record<string, unknown> | null = null;
    try {
      res = await sender(
        runtime,
        '/complete',
        pendingCompletionBody(entry, runtime),
        timeoutMs,
      );
    } catch {
      res = null;
    }
    if (res !== null) {
      flushed += 1;
      delivered.add(pendingCompletionKey(entry));
    }
  }

  // 回写前重新读盘：只删除本轮确认送达的条目，绝不覆盖并发新入队记录。
  const filePath = joinDataPath(pluginDataDir, PENDING_COMPLETIONS_FILE);
  const latestQueue = readPendingCompletions(pluginDataDir);
  const retained = delivered.size > 0
    ? latestQueue.filter((entry) => !delivered.has(pendingCompletionKey(entry)))
    : latestQueue;
  if (retained.length === 0) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      writeJsonAtomic(filePath, []);
    }
  } else {
    writeJsonAtomic(filePath, retained);
  }
  return { flushed, remaining: retained.length };
}

/**
 * Bridge HTTP 默认超时（`0` = **不设主动 HTTP 超时**，W1-NoTimeout）。
 *
 * 用户明确要求：桥接插件侧绝不再对 `/prepare` 的「发送前数据库召回」额外
 * 设置超时，彻底交给数据库插件自身的超时机制管理，避免 Hook 与服务端
 * 双重限制互相冲突把正常召回误杀在途中。
 *
 * 因此默认值 `0` 表示 `postBridgeJson` **既不设置 `req.setTimeout` 也不挂任何
 * `AbortSignal`**，请求只会因服务端自然返回（放行 / 阻断）或用户取消而结束。
 * 需要主动超时的调用方必须像 `stop.ts` 那样**显式传入正数**
 * （`COMPLETE_TIMEOUT_MS = 10_000`）。
 */
export const BRIDGE_HTTP_TIMEOUT_MS = 0;

/** 响应体堆积上限（16 MB）：防御异常服务端无限吐字节拖死 Hook。 */
const BRIDGE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** 一次 Bridge POST 的完整入参（内部使用）。 */
interface BridgeRequestOptions {
  protocol: 'http' | 'https';
  hostname: string;
  port: number;
  path: string;
  headers: Record<string, string>;
  payload: string;
  /** `0` / 非有限值 = 不设主动超时。 */
  timeoutMs: number;
}

/**
 * 基于 `node:http` / `node:https` 的原生 POST（根因修复 300s 隐性超时）。
 *
 * 为什么绝不能用全局 `fetch()`：Node 内置 `fetch` 由 `undici` 实现，其
 * `headersTimeout` 默认 300s 且**无法在调用侧关闭**。当数据库插件侧的前置召回
 * 超过 300s 时，undici 会先抛出 `HeadersTimeoutError`，Hook 只能拿到 `null`，
 * 进而把「召回仍在正常进行」误判成「桥接服务异常」。改用 `node:http` 后：
 *
 * - `timeoutMs <= 0` → 显式 `req.setTimeout(0)`，内核层不再有任何 headers /
 *   body 空闲超时，真正做到无限等待；
 * - `timeoutMs > 0` → `req.setTimeout(timeoutMs)`，超时回调里主动
 *   `req.destroy()` 并返回 `null`。
 */
function requestBridgeJson(options: BridgeRequestOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let req: import('node:http').ClientRequest;
    try {
      const transport = options.protocol === 'https' ? https : http;
      req = transport.request(
        {
          protocol: `${options.protocol}:`,
          hostname: options.hostname,
          port: options.port,
          path: options.path,
          method: 'POST',
          headers: options.headers,
        },
        (res) => {
          const statusCode = Number(res.statusCode ?? 0);
          // 非 2xx：立刻丢弃响应体并返回 null（绝不解析错误页）。
          if (statusCode < 200 || statusCode >= 300) {
            res.resume();
            res.on('end', () => finish(null));
            res.on('error', () => finish(null));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
            total += buffer.length;
            if (total > BRIDGE_MAX_RESPONSE_BYTES) {
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(buffer);
          });
          res.on('end', () => {
            finish(
              chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '',
            );
          });
          res.on('error', () => finish(null));
          res.on('aborted', () => finish(null));
        },
      );
    } catch {
      finish(null);
      return;
    }

    req.on('error', () => finish(null));
    req.on('close', () => finish(null));

    // 关键：0 表示「永不因空闲而超时」，绝不退化成 undici 的隐式 300s。
    try {
      req.setTimeout(options.timeoutMs > 0 ? options.timeoutMs : 0, () => {
        // 只有显式正数超时才主动掐断；timeoutMs <= 0 时该回调不会触发。
        if (options.timeoutMs > 0) {
          req.destroy();
          finish(null);
        }
      });
    } catch {
      // setTimeout 异常不影响后续写入，保守按无超时处理。
    }

    req.end(options.payload);
  });
}

/**
 * 统一的 Bridge HTTP POST（默认不设主动超时，异常返回 null）。
 *
 * @param timeoutMs 可选显式超时（毫秒）。缺省取 {@link BRIDGE_HTTP_TIMEOUT_MS}；
 *   仅当有效超时是有限正数时才 `req.setTimeout(timeoutMs)` 并在超时后主动
 *   `req.destroy()`，否则 `req.setTimeout(0)` 实现真正的无限等待。
 */
export async function postBridgeJson<T>(
  runtime: RuntimeInfo,
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<T | null> {
  const effectiveTimeout = timeoutMs ?? BRIDGE_HTTP_TIMEOUT_MS;
  const normalizedTimeout =
    Number.isFinite(effectiveTimeout) && effectiveTimeout > 0
      ? Math.floor(effectiveTimeout)
      : 0;
  const payload = JSON.stringify(body ?? {});
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
    'x-bridge-secret': runtime.bridgeSecret,
    authorization: `Bearer ${runtime.bridgeSecret}`,
  };

  try {
    const raw = await requestBridgeJson({
      protocol: 'http',
      // 默认严格回环；只有显式 stHost 才改写，绝不隐式解析 localhost。
      hostname: resolveBridgeHost(runtime),
      port: runtime.stPort,
      path: `/api/plugins/agy-tavern-bridge${endpoint}`,
      headers,
      payload,
      timeoutMs: normalizedTimeout,
    });
    if (raw === null) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * 零消耗阻断输出（唯一实机验证的 0 Token 秒拦路径）。
 *
 * 依据 `docs/phase0-findings.md` H3 实测（2026-11-19）：
 * - `errorMessage.userMessage + terminationBehavior: 'terminate'` → 3.76 ms 阻断，
 *   宿主未调用模型，界面直显拦截文案，`Stop.terminationReason = TERMINAL_CUSTOM_HOOK`；
 * - `systemMessage.metadata.user_markdown + terminate` → 宿主完全忽略 metadata，
 *   仍调用模型，且 Step 12B 实机验证确认当前 protojson 解析器会因 `metadata.user_markdown`
 *   拒收整条 Hook 返回（连同 `terminationBehavior: 'terminate'` 一并丢弃）。
 *
 * 因此本函数是 PreInvocation 所有阻断的唯一输出形态，绝不再输出
 * `systemMessage` / `metadata.user_markdown`。
 */
export function blockOutput(message: string): Record<string, unknown> {
  return {
    injectSteps: [{ errorMessage: { userMessage: message } }],
    terminationBehavior: 'terminate',
  };
}

/** 官方 sidecar:// 协议一键唤起酒馆面板的 Markdown 链接。 */
export const SIDECAR_OPEN_PILL =
  '[SillyTavern](sidecar://antigravity-tavern-plugin/tavern/)';

/**
 * 离线 / 未就绪的零 Token 提示（保留历史导出名，内容已彻底去 Markdown）。
 *
 * 当前宿主按纯文本渲染 `errorMessage.userMessage`：`**` 与
 * `[SillyTavern](sidecar://...)` 都会原样显示为噪声，因此这里只输出
 * 干净的中文提示，绝不携带任何 Markdown 标记或 raw `sidecar://` 链接。
 */
export function offlineMarkdown(command: string | null): string {
  const reason = command ? `收到 ${command}` : '桥接服务尚未启动';
  return `⚠️ 酒馆服务当前离线（${reason}）。请先开启 SillyTavern 插件，或稍后重试。`;
}


/**
 * 桥接已开启但 `/prepare` 未能返回结果时的 0 Token 拦截文案（Item 2）。
 *
 * 此时绝不能返回 `{}` 静默放行，否则 AGY 会带着未装配的提示词盲跑一整轮、
 * 白烧 Token。文案只描述「引擎未就绪」，不含任何方向性词汇，也不泄露
 * `bridgeSecret` / 端口 / 堆栈等内部细节。
 */
export const PREPARE_UNAVAILABLE_BLOCK_TEXT =
  '⚠️ 已拦截本次生成：SillyTavern 桥接引擎未能确认本轮状态（连接中断、响应超时或服务异常）。' +
  '为避免未经装配的裸跑浪费 Token，本次生成已被中止。' +
  '请确认 SillyTavern 与桥接插件运行正常后重试；如希望本轮脱离桥接直接对话，可先发送 !off 关闭桥接。';

/**
 * 零 Token 阻断输出的兼容入口（保留导出名，直接委托 `blockOutput`）。
 *
 * 历史背景：Step 12B 曾尝试用空 `systemMessage` + `metadata.user_markdown` 内联渲染，
 * 但 `docs/phase0-findings.md` H3 与 Step 12B 实机验证均证实当前宿主拒收/忽略该字段，
 * 会静默丢弃整条阻断返回。此处**永久**统一为 `errorMessage.userMessage + terminate`，
 * 参数 `markdown` 直接作为 `userMessage` 文案输出。
 */
export function markdownBlockOutput(markdown: string): Record<string, unknown> {
  return blockOutput(markdown);
}
