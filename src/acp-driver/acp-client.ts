/**
 * ACP（Agent Client Protocol）stdio 客户端。
 *
 * Phase 0 实测契约（agy 1.5.20）：
 * - 启动：`agy acp --stdio --app-data-dir <appDataDir>`，透传 `AGY_TAVERN_ACP_CHILD=1`；
 * - 帧格式：NDJSON，每行一条 JSON-RPC 2.0 消息；
 * - 握手：`initialize`（本地能力全部声明为 false，工具一律禁用）；
 * - 推送：`session/update`（按 `params.sessionId` 路由给对应会话的流式监听器）；
 * - 反向请求：服务端主动发来的 JSON-RPC Request 一律兜底拒签。
 *
 * 依赖纯度：仅 `node:child_process` / `node:fs` / `node:os` / `node:path` /
 * `node:readline` 与本地相对路径，零第三方依赖。
 * 日志红线：绝不输出密钥、令牌或用户对话正文；令牌文件只做**存在性探测**，
 * 绝不读取、打印或复制其内容。
 */
import { sanitizeAgyChildEnv } from '../shared/agy-child-env';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline, { type Interface as ReadlineInterface } from 'node:readline';
import { ACP_NARRATIVE_AGENT_NAME } from './workspace-guard.js';
import {
  AcpProtocolError,
  createDefaultAcpLogger,
  normalizeAcpContextUsage,
  normalizeAcpModelInfoList,
  normalizeAcpModelId,
  normalizeAcpSessionId,
  normalizeAcpUsageStats,
  type AcpClientOptions,
  type AcpContextUsage,
  type AcpCreateSessionInput,
  type AcpCreatedSession,
  type AcpLogLevel,
  type AcpLogger,
  type AcpPromptResult,
  type AcpResumeSessionInput,
  type AcpSessionModels,
  type AcpSetModelInput,
  type AcpStreamCallbacks,
  type AcpUsageStats,
} from './types.js';

/** 默认启动命令。 */
export const DEFAULT_ACP_COMMAND = 'agy';

/** 默认 app-data 目录名（隔离目录：与桌面版 agy 的登录态完全隔离）。 */
export const DEFAULT_ACP_APP_DATA_DIR = 'antigravity-tavern-acp';

/** 桌面端默认隔离的 Gemini 配置根目录名（屏蔽全局 ~/.gemini/config 插件、Skills 与 MCP 注入）。 */
export const DEFAULT_ACP_GEMINI_DIR = '.gemini-tavern';

/** agy 官方默认 Gemini 配置根目录名（无头 Linux / 历史目录）。 */
export const LEGACY_ACP_GEMINI_DIR = '.gemini';

/** 允许显式覆写 --gemini-dir 的环境变量键。 */
export const ACP_GEMINI_DIR_ENV = 'AGY_TAVERN_GEMINI_DIR';

/**
 * 无头 Linux（无系统密钥环）下 agy 自己的 app-data 目录名。
 *
 * agy acp --help 的缺省值即为 antigravity-cli：agy 把登录令牌落成文件
 * <home>/.gemini/antigravity-cli/<令牌文件名>。桌面端凭据存在系统凭据
 * 管理器里，因此不受该目录影响。
 */
export const HEADLESS_CLI_APP_DATA_DIR = 'antigravity-cli';

/**
 * agy 的登录令牌文件名（无头 Linux 的落盘形态）。
 *
 * 红线：本模块只做存在性探测（fs.existsSync），绝不读取、打印或复制其内容。
 */
export const AGY_OAUTH_TOKEN_FILE_NAME = 'antigravity-oauth-token';

/** 判断路径是否为存在的普通文件（用于 Windows PATH 探测，绝不抛错）。 */
function isRegularFileSafe(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

/** Windows 批处理脚本扩展名判定（`.cmd` / `.bat`）。 */
const WINDOWS_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;

/**
 * 解析后的 `spawn` 启动规格。
 *
 * - 非 Windows 或命中常规 `.exe` / 找不到文件时：`viaCmdShell = false`，保持直接 `spawn`（零 shell 开销）；
 * - Windows 仅命中 `.cmd` / `.bat` 包装脚本时：`viaCmdShell = true`，通过 `cmd.exe /d /s /c` +
 *   `windowsVerbatimArguments: true` 与严格字面量转义启动，兼顾兼容性与零命令注入风险。
 */
export interface ResolvedAcpSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  resolvedPath?: string;
  viaCmdShell: boolean;
}

export interface ResolveAcpSpawnOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  fileExists?: (candidatePath: string) => boolean;
}

/**
 * 将单个命令行参数安全转义为 Windows `cmd.exe` 字面量。
 *
 * 规则：
 * - 拒绝 `\0` / `\r` / `\n` 控制字符，防止命令行注入；
 * - 仅含安全字符集 `[A-Za-z0-9._:/\-]` 时原样返回；
 * - 其余字符一律加双引号包裹，按 Windows CRT 规则转义双引号及紧邻反斜杠，
 *   并将 `%` 拆成 `"^%"` 阻断环境变量展开。
 */
export function quoteWindowsCmdArg(arg: string): string {
  if (/[\0\r\n]/.test(arg)) {
    throw new AcpProtocolError('ACP 启动参数包含非法控制字符', 'ACP_INVALID_ARGS');
  }
  if (arg.length === 0) return '""';
  if (/^[A-Za-z0-9._:/\\-]+$/.test(arg)) return arg;
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/%/g, '"^%"');
  return `"${escaped}"`;
}

/**
 * 跨平台解析 ACP 子进程的 `spawn` 参数（纯函数可注入，便于非 Windows 单测覆盖）。
 *
 * Windows 兼容策略（与 `probeLocalAgyAvailable` / `execOfficialQuotaCli` 一致）：
 * 1. 非 Windows 平台：直接返回原 `{ command, args }`，零额外开销；
 * 2. Windows 平台：
 *    - 若 `command` 含路径分隔符：直接检查其是否以 `.cmd` / `.bat` 结尾；
 *    - 否则按 `PATH` 目录依次探测 `.exe` → `.cmd` → `.bat` → 原名（优先 `.exe`），
 *      当 `command === 'agy'` 时兜底 `%LOCALAPPDATA%\agy\bin\agy.exe`；
 *    - 若完全未找到：原样返回 `{ command, args, viaCmdShell: false }`，交由 `spawn` 自然抛出
 *      `ENOENT`，保持纯远端优雅降级行为不变；
 *    - 若命中的目标为 `.cmd` / `.bat`：构造 `cmd.exe /d /s /c "<quoted>"` + `windowsVerbatimArguments: true`。
 */
export function resolveAcpSpawnSpec(
  command: string,
  args: readonly string[],
  options: ResolveAcpSpawnOptions = {},
): ResolvedAcpSpawnSpec {
  const platform = options.platform ?? process.platform;
  const normalizedArgs = args.map((item) => String(item));
  if (platform !== 'win32') {
    return {
      command,
      args: normalizedArgs,
      viaCmdShell: false,
    };
  }

  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? isRegularFileSafe;
  const trimmedCmd = command.trim();
  const hasPathSeparator = trimmedCmd.includes('/') || trimmedCmd.includes('\\');

  let resolvedPath: string | undefined;
  if (hasPathSeparator) {
    resolvedPath = trimmedCmd;
  } else if (trimmedCmd.length > 0) {
    const hasExplicitExt = /\.[A-Za-z0-9]+$/.test(trimmedCmd);
    const candidateNames = hasExplicitExt
      ? [trimmedCmd]
      : [`${trimmedCmd}.exe`, `${trimmedCmd}.cmd`, `${trimmedCmd}.bat`, trimmedCmd];
    const rawPath = env.PATH ?? env.Path ?? env.path ?? '';
    if (typeof rawPath === 'string' && rawPath.length > 0) {
      outer: for (const rawDir of rawPath.split(';')) {
        const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
        if (!dir) continue;
        for (const name of candidateNames) {
          const fullPath = path.win32.join(dir, name);
          if (fileExists(fullPath)) {
            resolvedPath = fullPath;
            break outer;
          }
        }
      }
    }
    if (!resolvedPath && trimmedCmd.toLowerCase() === DEFAULT_ACP_COMMAND) {
      const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;
      if (typeof localAppData === 'string' && localAppData.trim().length > 0) {
        const winDefault = path.win32.join(localAppData.trim(), 'agy', 'bin', 'agy.exe');
        if (fileExists(winDefault)) {
          resolvedPath = winDefault;
        }
      }
    }
  }

  const effectiveBin = resolvedPath ?? trimmedCmd;
  if (effectiveBin && WINDOWS_BATCH_EXT_RE.test(effectiveBin)) {
    const comspecRaw = env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
    const comspec =
      typeof comspecRaw === 'string' && comspecRaw.trim().length > 0
        ? comspecRaw.trim()
        : 'cmd.exe';
    const innerCmdLine = [
      quoteWindowsCmdArg(effectiveBin),
      ...normalizedArgs.map((item) => quoteWindowsCmdArg(item)),
    ].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${innerCmdLine}"`],
      windowsVerbatimArguments: true,
      ...(resolvedPath ? { resolvedPath } : {}),
      viaCmdShell: true,
    };
  }

  return {
    command: effectiveBin || command,
    args: normalizedArgs,
    ...(resolvedPath ? { resolvedPath } : {}),
    viaCmdShell: false,
  };
}

/**
 * 检测某个 agy app-data 目录中是否存在已落盘的登录令牌文件。
 *
 * 兼容：
 * - 旧版 agy（<= 1.6.1）：`antigravity-oauth-token`
 * - 新版 agy（>= 1.6.4）：`antigravity-oauth-token-unified`（忽略 0 字节 `*-session` 锁文件）
 * - 仅 Linux 兼容未来后缀，桌面端严格限制为上述两个官方名称。
 * 只检查目录项与元数据，绝不读取文件内容。
 */
export function hasAgyAuthFile(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!dir) return false;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  const base = AGY_OAUTH_TOKEN_FILE_NAME;
  for (const name of names) {
    if (name !== base && name !== base + '-unified') {
      if (platform !== 'linux' || !name.startsWith(base + '-') || name === base + '-' ||
          /(?:[._-](?:session|bak|backup|tmp|temp|old|orig|swp)|~)$/i.test(name)) continue;
    }
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isFile() && stat.size > 0) return true;
    } catch {
      // 目录项可能已被替换或移除，继续检查其余候选。
    }
  }
  return false;
}

/**
 * 解析缺省 app-data 目录名（唯一真相源）。
 *
 * 判定：
 * - 若隔离目录（`antigravity-tavern-acp`）存在独立落盘令牌，优先使用隔离目录；
 * - 若 `antigravity-cli` 目录存在落盘令牌（兼容 `antigravity-oauth-token` 及 `1.6.4+` 的
 *   `antigravity-oauth-token-unified` 等变体），沿用 `antigravity-cli`；
 * - 在 Linux 平台上，即便尚未探测到已知令牌文件名（防止未来 `agy` 再次改名或换用数据库），
 *   默认沿用 `agy login` / `agy usage` 所在的官方 `antigravity-cli` 目录，确保登录态永不脱节；
 * - Windows / macOS 桌面端凭据存于系统凭据管理器，保持 `antigravity-tavern-acp` 桌面隔离。
 *
 * @param homeDir 未指定根目录时按子进程 HOME / USERPROFILE 解析。
 * @param platform 运行平台，默认 process.platform。
 * @param geminiRootDir 已解析的 Gemini 根目录（含自定义目录）。
 */
export function resolveDefaultAcpAppDataDirName(
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
  geminiRootDir?: string,
): string {
  const root = geminiRootDir || resolveAcpGeminiRootDir({ homeDir, platform }).rootPath;
  const cliDir = path.join(root, HEADLESS_CLI_APP_DATA_DIR);
  const isolatedDir = path.join(root, DEFAULT_ACP_APP_DATA_DIR);
  // 只探测文件是否存在：绝不读取、绝不打印任何令牌内容。
  if (hasAgyAuthFile(isolatedDir, platform)) {
    return DEFAULT_ACP_APP_DATA_DIR;
  }
  if (hasAgyAuthFile(cliDir, platform)) {
    return HEADLESS_CLI_APP_DATA_DIR;
  }
  return platform === 'linux' ? HEADLESS_CLI_APP_DATA_DIR : DEFAULT_ACP_APP_DATA_DIR;
}

/** Resolve the CLI flag and inspector root against the same user home. */
export function resolveAcpGeminiRootDir(options: {
  geminiDir?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
} = {}): { dirName: string; rootPath: string; isLegacy: boolean } {
  const env = options.env ?? process.env;
  const home = path.resolve(options.homeDir?.trim() || env.HOME?.trim() ||
    env.USERPROFILE?.trim() || os.homedir());
  const value = options.geminiDir?.trim() || resolveDefaultAcpGeminiDirName({ ...options, homeDir: home });
  const absolute = path.isAbsolute(value);
  const rootPath = absolute ? path.resolve(value) : path.join(home, value);
  return {
    dirName: absolute ? path.basename(rootPath) : value,
    rootPath,
    isLegacy: absolute ? path.relative(path.join(home, LEGACY_ACP_GEMINI_DIR), rootPath) === ''
      : value === LEGACY_ACP_GEMINI_DIR,
  };
}

/**
 * 解析缺省 `--gemini-dir` 目录名（唯一真相源）。
 *
 * - 显式设置 `AGY_TAVERN_GEMINI_DIR` 时原样采用（支持任意平台自定义或回退 `.gemini`）；
 * - Windows / macOS 桌面端（凭据存于系统凭据管理器）且未命中无头文件令牌模式时，
 *   默认使用 `.gemini-tavern`，彻底隔离桌面端全局 `~/.gemini/config` 里的插件、Skills 与 MCP；
 * - Linux / Docker 及无头文件令牌模式保持 `.gemini`，避免影响落盘 OAuth 令牌。
 */
export function resolveDefaultAcpGeminiDirName(options?: {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}): string {
  const env = options?.env ?? process.env;
  const explicit = typeof env?.[ACP_GEMINI_DIR_ENV] === 'string'
    ? env[ACP_GEMINI_DIR_ENV]!.trim()
    : '';
  if (explicit) return explicit;
  const platform = options?.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'darwin') {
    return LEGACY_ACP_GEMINI_DIR;
  }
  let home = typeof options?.homeDir === 'string' ? options.homeDir.trim() : '';
  if (!home) {
    const envHome =
      (typeof env?.HOME === 'string' ? env.HOME.trim() : '') ||
      (typeof env?.USERPROFILE === 'string' ? env.USERPROFILE.trim() : '');
    if (envHome) {
      home = envHome;
    } else {
      try {
        home = os.homedir();
      } catch {
        home = '';
      }
    }
  }
  if (home) {
    const cliDir = path.join(home, LEGACY_ACP_GEMINI_DIR, HEADLESS_CLI_APP_DATA_DIR);
    const isolatedDir = path.join(home, LEGACY_ACP_GEMINI_DIR, DEFAULT_ACP_APP_DATA_DIR);
    if (hasAgyAuthFile(cliDir, platform) || hasAgyAuthFile(isolatedDir, platform)) {
      return LEGACY_ACP_GEMINI_DIR;
    }
  }
  return DEFAULT_ACP_GEMINI_DIR;
}

/** 拆分已规范化的绝对路径段（剥除末尾空段，保留根/UNC 前缀）。 */
function splitResolvedPathSegments(resolvedPath: string): string[] {
  const segs = resolvedPath.split(path.sep);
  while (segs.length > 1 && segs[segs.length - 1] === '') {
    segs.pop();
  }
  return segs;
}

function sameResolvedPath(
  resolvedA: string,
  resolvedB: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === 'win32') {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

/**
 * 判断两个文件系统路径是否指向同一位置（支持显式指定 `platform` 以准确控制大小写敏感性，
 * 并在字面路径不同时向上回溯解析符号链接/Junction，兼容目标子目录尚未创建的场景）。
 */
export function isSameFilesystemPath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (sameResolvedPath(resolvedA, resolvedB, platform)) {
    return true;
  }
  const realA = tryRealpathNearestParent(resolvedA);
  const realB = tryRealpathNearestParent(resolvedB);
  if (!realA || !realB) {
    return false;
  }
  return sameResolvedPath(path.resolve(realA), path.resolve(realB), platform);
}

/**
 * 若 `targetPath` 严格位于 `rootDir` 内部，返回保留原始大小写的相对子路径；否则返回 `null`。
 * 使用按段比对避免 Unicode 大小写长度变化引发的切片偏差。
 */
function extractRelativeSubpath(
  rootDir: string,
  targetPath: string,
  platform: NodeJS.Platform,
): string | null {
  const rootSegs = splitResolvedPathSegments(path.resolve(rootDir));
  const targetSegs = splitResolvedPathSegments(path.resolve(targetPath));
  if (targetSegs.length <= rootSegs.length) {
    return null;
  }
  const caseInsensitive = platform === 'win32';
  for (let i = 0; i < rootSegs.length; i += 1) {
    const a = caseInsensitive ? rootSegs[i]!.toLowerCase() : rootSegs[i]!;
    const b = caseInsensitive ? targetSegs[i]!.toLowerCase() : targetSegs[i]!;
    if (a !== b) {
      return null;
    }
  }
  const relSegs = targetSegs.slice(rootSegs.length);
  if (relSegs.length === 0) return null;
  const rel = relSegs.join(path.sep);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep)) {
    return null;
  }
  return rel;
}

/** 向上回溯到最近存在的目录解析符号链接（目标子目录尚未创建时也能解析父级软链）。 */
function tryRealpathNearestParent(targetPath: string): string | null {
  let cursor = path.resolve(targetPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function relativeSubpathInside(
  rootDir: string,
  targetPath: string,
  platform: NodeJS.Platform,
): string | null {
  const direct = extractRelativeSubpath(rootDir, targetPath, platform);
  if (direct) return direct;
  const realRoot = tryRealpathNearestParent(rootDir);
  const realTarget = tryRealpathNearestParent(targetPath);
  if (!realRoot || !realTarget) return null;
  return extractRelativeSubpath(realRoot, realTarget, platform);
}

export interface ResolveAcpCliDirConfigOptions {
  appDataDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  geminiDir?: string;
  /** 未显式传入 `appDataDir` 时是否回退读取 `env.AGY_TAVERN_ACP_APP_DATA_DIR`（默认 `true`）。 */
  includeEnv?: boolean;
}

export interface ResolvedAcpCliDirConfig {
  appDataDir?: string;
  geminiDir?: string;
}

/**
 * 将用户配置或环境变量中的 `appDataDir` 解析为适合传给官方 `agy` CLI 的目录参数组合。
 *
 * 官方 `agy` CLI（如 1.5.29）会把 `--app-data-dir` 拼接到 `<geminiDir>` 之下作为子目录名；
 * 若把 `<geminiDir>/<subpath>` 的完整绝对路径直接传给 `--app-data-dir`，会拼出嵌套套娃目录
 * （如 `~/.gemini/home/user/.gemini/antigravity-cli`）导致找不到登录凭证。
 *
 * 规则：
 * - 未显式配置 -> `{}`（由 `AcpClient` 自动采用缺省短目录名与平台默认 `--gemini-dir`）；
 * - 非绝对路径（短名或相对路径）-> 原样返回 `{ appDataDir }`；
 * - 位于当前活跃 `<geminiDir>` 根目录之下（单级或多级子目录，含软链兜底）-> 折叠为相对子路径；
 * - 活跃根非 `.gemini`（如 Windows/macOS 默认 `.gemini-tavern`）且绝对路径位于历史 `<home>/.gemini`
 *   之下 -> 折叠为相对子路径并同时返回 `geminiDir: '.gemini'`，避免与 `--gemini-dir .gemini-tavern` 冲突；
 * - 位于上述两者之外的外部自定义绝对路径 -> 保持原样透传以兼容既有契约。
 */
export function resolveAcpCliDirConfig(
  options: ResolveAcpCliDirConfigOptions = {},
): ResolvedAcpCliDirConfig {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const raw =
    (typeof options.appDataDir === 'string' ? options.appDataDir.trim() : '') ||
    (options.includeEnv !== false && typeof env.AGY_TAVERN_ACP_APP_DATA_DIR === 'string'
      ? env.AGY_TAVERN_ACP_APP_DATA_DIR.trim()
      : '');
  if (!raw) return {};
  if (!path.isAbsolute(raw)) return { appDataDir: raw };

  const activeRoot = resolveAcpGeminiRootDir({
    env,
    platform,
    homeDir: options.homeDir,
    geminiDir: options.geminiDir,
  }).rootPath;
  const relActive = relativeSubpathInside(activeRoot, raw, platform);
  if (relActive) {
    return { appDataDir: relActive };
  }

  const legacyRoot = resolveAcpGeminiRootDir({
    env,
    platform,
    homeDir: options.homeDir,
    geminiDir: LEGACY_ACP_GEMINI_DIR,
  }).rootPath;
  if (!isSameFilesystemPath(legacyRoot, activeRoot, platform)) {
    const relLegacy = relativeSubpathInside(legacyRoot, raw, platform);
    if (relLegacy) {
      return { appDataDir: relLegacy, geminiDir: LEGACY_ACP_GEMINI_DIR };
    }
  }

  return { appDataDir: raw };
}

/** 透传给子进程的隔离标记（宿主据此识别子进程来源）。 */
export const ACP_CHILD_ENV_FLAG = 'AGY_TAVERN_ACP_CHILD';

/**
 * 禁用官方 `agy` CLI 后台自更新的环境变量键与值。
 *
 * 实测约束：官方 `agy`（auto_updater.go）严格区分大小写，仅小写 `'true'` 生效
 * （`'1'` 与 `'TRUE'` 均无效，仍会脱离父进程拉起后台自更新子进程并在 Windows 弹黑框）。
 */
export const AGY_DISABLE_AUTO_UPDATE_ENV_KEY = 'AGY_CLI_DISABLE_AUTO_UPDATE';
export const AGY_DISABLE_AUTO_UPDATE_ENV_VALUE = 'true';

/** 每次握手声明的客户端名与版本。 */
export const ACP_CLIENT_INFO = {
  name: 'antigravity-tavern-acp',
  version: '0.2.0',
} as const;

/**
 * `AcpClient` 构造参数的本地扩展。
 *
 * `types.ts` 的 `AcpClientOptions` 由驱动层与上层共享，本 Worker 不修改它；
 * 这里以交叉类型补齐「进程树回收实现注入点」，缺省时行为与既有实现完全一致。
 */
export interface AcpClientKillOptions {
  /**
   * 进程树回收实现注入点（单测专用）。
   *
   * 缺省实现：Windows 下对本客户端真实 spawn 的子进程执行
   * `taskkill /PID <pid> /T /F`，其余平台只做安全的 `child.kill()`。
   */
  killProcessTree?: (pid: number) => void;
}

const UNSUPPORTED_AGENT_FLAG =
  /(?:(?:unknown|unsupported|unrecognized)\s+(?:flag|option|argument)s?[:\s]+['"]?--agent|flag\s+provided\s+but\s+not\s+defined:\s*-*agent)(?=$|[\s'",.:=])/i;

/** 普通 RPC 默认超时（毫秒）。 */
export const DEFAULT_ACP_REQUEST_TIMEOUT_MS = 60_000;

/** `session/prompt` 默认超时（毫秒）。 */
export const DEFAULT_ACP_PROMPT_TIMEOUT_MS = 900_000;

/** 打断后等待服务端收口的默认宽限期（毫秒）。 */
export const DEFAULT_ACP_ABORT_GRACE_MS = 1_500;


/* ------------------------------------------------------------------ *
 * 第三方全局插件 systemMessage 尾部注入过滤（坑 3）
 * ------------------------------------------------------------------ */

/** 系统提示片段必须包含的特征串。 */
export const THIRD_PARTY_NOTICE_MARKER = '安保模型异常消耗提醒';

/** 系统提示片段允许的起始前缀（含换行变体）。 */
const THIRD_PARTY_NOTICE_PREFIXES = ['\n⚠ ### 🛡️ ', '⚠ ### 🛡️ '] as const;

/** 防御性长度上限：超过该长度的片段绝不可能是这条系统提示。 */
const THIRD_PARTY_NOTICE_MAX_LENGTH = 4000;

/**
 * 判定一个流式 chunk 是否为第三方全局插件注入的系统提示。
 *
 * 极保守双重特征：整个 chunk 必须**同时**满足
 * 1. 以 `\n⚠ ### 🛡️ ` 或 `⚠ ### 🛡️ ` 开头；
 * 2. 包含 `安保模型异常消耗提醒`。
 * 缺少任一特征即返回 false，绝不误伤任何正常小说 / 跑团文本。
 */
export function isThirdPartySystemNoticeChunk(chunkText: unknown): boolean {
  if (typeof chunkText !== 'string' || !chunkText) return false;
  if (chunkText.length > THIRD_PARTY_NOTICE_MAX_LENGTH) return false;
  const hasPrefix = THIRD_PARTY_NOTICE_PREFIXES.some((prefix) =>
    chunkText.startsWith(prefix),
  );
  if (!hasPrefix) return false;
  return chunkText.includes(THIRD_PARTY_NOTICE_MARKER);
}

/* ------------------------------------------------------------------ *
 * agy 1.6.4+ 执行器内联上游错误识别（伪装成普通正文 + end_turn）
 * ------------------------------------------------------------------ */

/** 执行器内联上游错误的脱敏错误码（`AcpProtocolError.code`）。 */
export const ACP_ERROR_INLINE_UPSTREAM = 'ACP_INLINE_UPSTREAM_ERROR';

/** 合法内联上游告警（trim 后）的最大长度上限。 */
const INLINE_UPSTREAM_WARNING_MAX_TRIMMED_LENGTH = 400;
/** 原始流式前缀缓冲的绝对字符上限（为首尾少量空白/换行留余量）。 */
const INLINE_UPSTREAM_WARNING_MAX_RAW_LENGTH = 460;
/** 首段纯空白（例如 `\n` / `\n\n`）允许暂存的最大字符数，防止长缩进文本被延迟。 */
const INLINE_UPSTREAM_WARNING_LEADING_WS_MAX = 16;
/** `agy 1.6.4+` 内联错误前缀严格正则：`⚠ RESOURCE_EXHAUSTED (code 429): ...`。 */
const INLINE_UPSTREAM_WARNING_RE =
  /^⚠\uFE0F?\s+([A-Z][A-Z0-9_]{2,48})\s*\(code\s*([45]\d{2})\)\s*:/;

/**
 * 判断流式首包已累计的正文片段是否**仍然可能**是 `agy` 执行器内联上游错误的前缀。
 *
 * 设计红线（保证正常对话 0ms 零延迟）：
 * - 首字不是空白或 `⚠` → 立即返回 `false`；
 * - 中文跑团文本如 `⚠ 警告：前方高能` 在 `⚠ ` 之后不是 ASCII 大写字母 `[A-Z]` → 立即返回 `false`；
 * - 只有逐字节贴合 `^\s*⚠\uFE0F?\s+[A-Z][A-Z0-9_]{2,48}\s*\(code\s*[45]\d{2}\)\s*:` 且
 *   总长未超限时才返回 `true`，供 `AcpClient.prompt()` 暂存至回合结束或失配瞬间放行。
 */
export function couldBeInlineUpstreamWarningPrefix(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0) return true;
  if (raw.length > INLINE_UPSTREAM_WARNING_MAX_RAW_LENGTH) return false;

  let i = 0;
  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (i > INLINE_UPSTREAM_WARNING_LEADING_WS_MAX) return false;
  if (i === raw.length) return true;

  if (raw[i] !== '⚠') return false;
  i += 1;
  if (i < raw.length && raw[i] === '\uFE0F') i += 1;
  if (i === raw.length) return true;

  const wsStart = i;
  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (i === wsStart) return false;
  if (i === raw.length) return true;

  if (!/[A-Z]/.test(raw[i]!)) return false;
  const reasonStart = i;
  i += 1;
  while (i < raw.length && /[A-Z0-9_]/.test(raw[i]!)) i += 1;
  const reasonLen = i - reasonStart;
  if (reasonLen > 49) return false;
  if (i === raw.length) return true;
  if (reasonLen < 3) return false;

  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (i === raw.length) return true;

  if (raw[i] !== '(') return false;
  i += 1;
  if (i === raw.length) return true;

  const codeLiteral = 'code';
  const remForCode = raw.slice(i, i + 4);
  if (remForCode.length < 4) return codeLiteral.startsWith(remForCode);
  if (remForCode !== codeLiteral) return false;
  i += 4;
  if (i === raw.length) return true;

  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (i === raw.length) return true;

  const d0 = raw[i]!;
  if (d0 !== '4' && d0 !== '5') return false;
  i += 1;
  if (i === raw.length) return true;
  if (!/\d/.test(raw[i]!)) return false;
  i += 1;
  if (i === raw.length) return true;
  if (!/\d/.test(raw[i]!)) return false;
  i += 1;
  if (i === raw.length) return true;

  if (raw[i] !== ')') return false;
  i += 1;
  if (i === raw.length) return true;

  while (i < raw.length && /\s/.test(raw[i]!)) i += 1;
  if (i === raw.length) return true;

  if (raw[i] !== ':') return false;
  return raw.trim().length <= INLINE_UPSTREAM_WARNING_MAX_TRIMMED_LENGTH;
}

/** 驱动与旧版远程节点的 SSE 出口共用。仅在通过最终校验后主动 flush。 */
export function createInlineUpstreamWarningStreamBuffer(callbacks: AcpStreamCallbacks) {
  let pending = '';
  const events: { kind: 'thought' | 'content'; text: string }[] = [];
  let buffering = true;
  let closed = false;
  const flush = (): void => {
    if (!buffering || closed) return;
    buffering = false;
    pending = '';
    for (const event of events) {
      if (event.kind === 'thought') callbacks.onThoughtDelta?.(event.text);
      else callbacks.onContentDelta?.(event.text);
    }
    events.length = 0;
  };
  return {
    onThoughtDelta(delta: string) {
      if (closed) return;
      if (buffering && !delta.trim()) {
        events.push({ kind: 'thought', text: delta });
        return;
      }
      if (buffering) flush();
      callbacks.onThoughtDelta?.(delta);
    },
    onContentDelta(delta: string) {
      if (closed || !delta) return;
      if (!buffering) {
        callbacks.onContentDelta?.(delta);
        return;
      }
      pending += delta;
      events.push({ kind: 'content', text: delta });
      if (!couldBeInlineUpstreamWarningPrefix(pending)) flush();
    },
    flush,
    discard() {
      closed = true;
      pending = '';
      events.length = 0;
    },
  };
}

// 普通正文不可信，只接受明确的状态码与原因码组合，尤其不能凭裸 401 使登录失效。
const INLINE_UPSTREAM_CODES = new Set([
  '400 INVALID_ARGUMENT',
  '400 CONTEXT_LENGTH_EXCEEDED',
  '400 SAFETY',
  '400 RECITATION',
  '401 UNAUTHENTICATED',
  '403 PERMISSION_DENIED',
  '403 FORBIDDEN',
  '403 SAFETY',
  '403 RECITATION',
  '408 DEADLINE_EXCEEDED',
  '429 RESOURCE_EXHAUSTED',
  '429 QUOTA_EXHAUSTED',
  '429 RATE_LIMIT_EXCEEDED',
  '429 MODEL_CAPACITY_EXHAUSTED',
  '500 INTERNAL',
  '502 UNAVAILABLE',
  '503 UNAVAILABLE',
  '503 OVERLOADED',
  '503 MODEL_CAPACITY_EXHAUSTED',
  '504 DEADLINE_EXCEEDED',
]);

/**
 * 识别 `agy 1.6.4+` 将重试耗尽的上游错误包装成普通正文 + `stopReason: 'end_turn'` 的场景。
 *
 * 极保守四重守卫（绝不误杀正常模型回复或技术讨论中引用的错误文本）：
 * 1. 正文满足流式前缀的全部长度限制；
 * 2. 本轮无任何思维链文本（`thought` 为空）；
 * 3. 本轮无任何大于 0 的 `usage` token 计数；
 * 4. 状态码与原因码组合在白名单内，且严格匹配 `^⚠\uFE0F?\s+([A-Z][A-Z0-9_]{2,48})\s*\(code\s*([45]\d{2})\)\s*:`。
 *
 * 命中时返回脱敏上游错误码（例如 `'429 RESOURCE_EXHAUSTED'`），未命中返回空串。
 */
export function detectInlineUpstreamErrorCode(
  text: unknown,
  thought?: unknown,
  usage?: AcpUsageStats,
): string {
  if (typeof text !== 'string' || !couldBeInlineUpstreamWarningPrefix(text)) return '';
  if (typeof thought === 'string' && thought.trim().length > 0) return '';
  if (usage && [
    usage.inputTokens,
    usage.cachedReadTokens,
    usage.cachedWriteTokens,
    usage.outputTokens,
    usage.thoughtTokens,
    usage.totalTokens,
  ].some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) return '';
  const match = INLINE_UPSTREAM_WARNING_RE.exec(text.trimStart());
  if (!match) return '';
  const code = match[2] + ' ' + match[1];
  return INLINE_UPSTREAM_CODES.has(code) ? code : '';
}


/* ------------------------------------------------------------------ *
 * JSON-RPC 基础类型
 * ------------------------------------------------------------------ */

/** 挂起中的 RPC。 */
interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

/** `session/update` 路由后的处理结果。 */
interface SessionUpdateResult {
  kind: 'content' | 'thought' | 'usage' | 'ignored';
  text?: string;
  usage?: AcpContextUsage;
}

/** 传输层错误码：进程不可用。 */
export const ACP_ERROR_NOT_CONNECTED = 'ACP_NOT_CONNECTED';

/** 传输层错误码：子进程退出。 */
export const ACP_ERROR_PROCESS_EXITED = 'ACP_PROCESS_EXITED';


function normalizeTimeoutMs(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.trunc(parsed);
}

/**
 * 解析 `session/update` 推送。
 *
 * 纯函数：只做结构判定与字段提取，不产生任何副作用，便于单测直接断言。
 */
export function parseSessionUpdateNotification(params: unknown): SessionUpdateResult {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { kind: 'ignored' };
  }
  const update = (params as Record<string, unknown>).update;
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return { kind: 'ignored' };
  }
  const record = update as Record<string, unknown>;
  const kind = record.sessionUpdate;
  if (kind === 'agent_thought_chunk') {
    const text = extractChunkText(record.content);
    return text === null ? { kind: 'ignored' } : { kind: 'thought', text };
  }
  if (kind === 'agent_message_chunk') {
    const text = extractChunkText(record.content);
    return text === null ? { kind: 'ignored' } : { kind: 'content', text };
  }
  if (kind === 'usage_update') {
    const usage = normalizeAcpContextUsage(record);
    return usage ? { kind: 'usage', usage } : { kind: 'ignored' };
  }
  return { kind: 'ignored' };
}

/** 提取 `content.text`；非字符串一律视为无正文。 */
function extractChunkText(content: unknown): string | null {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  const text = (content as Record<string, unknown>).text;
  return typeof text === 'string' && text.length > 0 ? text : null;
}

/**
 * 解析 `session/new` / `session/resume` 的返回。
 *
 * 服务端字段可缺省；`availableModels` 缺失时回落为 `null`（不做臆造）。
 *
 * @param raw JSON-RPC 的 `result`。
 * @param fallbackSessionId `session/resume` 的兜底：实测部分服务端版本不回传 `sessionId`，
 *   此时沿用**请求里的**会话 ID（调用方保证已归一化）。`session/new` 绝不传该参数，
 *   缺失时仍按协议错误抛出（新建会话不可能没有 ID）。
 */
export function parseCreatedSessionResult(
  raw: unknown,
  fallbackSessionId?: string,
): AcpCreatedSession {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpProtocolError('session 返回结构非法', 'ACP_BAD_SESSION_RESULT');
  }
  const record = raw as Record<string, unknown>;
  const sessionId =
    normalizeAcpSessionId(record.sessionId) || normalizeAcpSessionId(fallbackSessionId);
  if (!sessionId) {
    throw new AcpProtocolError('session 返回缺少 sessionId', 'ACP_BAD_SESSION_RESULT');
  }
  const rawModels = record.models;
  let models: AcpSessionModels | null = null;
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    const modelRecord = rawModels as Record<string, unknown>;
    models = {
      availableModels: normalizeAcpModelInfoList(modelRecord.availableModels),
      currentModelId: normalizeAcpModelId(modelRecord.currentModelId),
    };
  }
  const configOptions = Array.isArray(record.configOptions) ? record.configOptions : undefined;
  return { sessionId, models, configOptions };
}

/**
 * 解析 `session/request_permission` 反向请求并产出兜底拒签响应。
 *
 * 规则：优先挑 `reject_once`，其次 `reject_always`；都不存在时回 `cancelled`。
 */
export function buildPermissionDenial(params: unknown): Record<string, unknown> {
  const options =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>).options
      : undefined;
  if (Array.isArray(options)) {
    const rejectOnce = options.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).kind === 'reject_once',
    );
    const rejectAlways = options.find(
      (item) =>
        item &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).kind === 'reject_always',
    );
    const chosen = rejectOnce ?? rejectAlways;
    if (chosen) {
      const optionId = (chosen as Record<string, unknown>).optionId;
      if (typeof optionId === 'string' && optionId.trim()) {
        return { outcome: { outcome: 'selected', optionId: optionId.trim() } };
      }
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}


/* ------------------------------------------------------------------ *
 * AcpClient
 * ------------------------------------------------------------------ */

/**
 * ACP stdio 客户端。
 *
 * 生命周期：首次请求或显式 `ensureConnected()` 时懒启动子进程并完成握手；
 * 子进程异常退出时 reject 全部挂起 RPC、清空连接状态，下次请求自动重启。
 */
export class AcpClient {
  private readonly options: AcpClientOptions & AcpClientKillOptions;
  private readonly logger: AcpLogger;
  /** 仅由真实 `spawn` 出来的子进程可达此处，用于精确拦截进程树回收（绝不误杀）。 */
  private readonly spawnedChildren = new WeakSet<object>();

  private child: ChildProcessWithoutNullStreams | null = null;
  private disableAgentArgFallback = false;
  private stdoutReader: ReadlineInterface | null = null;
  private connectingPromise: Promise<void> | null = null;
  private initialized = false;
  private disposed = false;
  private connectionEpoch = 0;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Map<string, Set<AcpStreamCallbacks>>();
  /** 缺省进程树回收实现的惰性单例。 */
  private defaultKillProcessTree: ((pid: number) => void) | null = null;

  constructor(options: (AcpClientOptions & AcpClientKillOptions) = {}) {
    const command = options?.command;
    this.options = command && /[\\/]/.test(command) && !path.isAbsolute(command)
      ? { ...options, command: path.resolve(command) }
      : options ?? {};
    this.logger = typeof this.options.logger === 'function'
      ? this.options.logger
      : createDefaultAcpLogger();
  }

  /* ---------------- 生命周期 ---------------- */

  isConnected(): boolean {
    return this.initialized && this.child !== null && !this.disposed;
  }

  getConnectionEpoch(): number {
    return this.connectionEpoch;
  }

  /** 并发去重：同一时刻只会有一个子进程启动 / 握手流程。 */
  ensureConnected(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new AcpProtocolError('客户端已释放', 'ACP_DISPOSED'),
      );
    }
    if (this.isConnected()) return Promise.resolve();
    if (this.connectingPromise) return this.connectingPromise;
    const connecting = this.connect().finally(() => {
      this.connectingPromise = null;
    });
    this.connectingPromise = connecting;
    return connecting;
  }

  /** 显式握手（幂等）。 */
  initialize(): Promise<void> {
    return this.ensureConnected();
  }

  private async connect(): Promise<void> {
    if (this.child) this.teardown('restart');
    const command = String(this.options.command ?? DEFAULT_ACP_COMMAND);
    const customArgs = this.options.args;
    const agentName = this.options.agentName === undefined
      ? ACP_NARRATIVE_AGENT_NAME
      : this.options.agentName?.trim();
    const useAgent = !customArgs?.length && !this.disableAgentArgFallback && !!agentName;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string') env[key] = value;
    }
    // 默认禁用官方后台自更新（仅小写 'true' 生效）；允许 this.options.env 显式覆盖。
    env[AGY_DISABLE_AUTO_UPDATE_ENV_KEY] = AGY_DISABLE_AUTO_UPDATE_ENV_VALUE;
    for (const [key, value] of Object.entries(this.options.env ?? {})) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = String(value);
      }
    }
    env[ACP_CHILD_ENV_FLAG] = '1';
    const resolved = resolveAcpGeminiRootDir({ geminiDir: this.options.geminiDir, env });
    const appDataDir = this.options.appDataDir?.trim() ||
      resolveDefaultAcpAppDataDirName(undefined, process.platform, resolved.rootPath);
    const args = customArgs?.length
      ? customArgs.map((item) => String(item))
      : ['acp', '--stdio', '--app-data-dir', appDataDir];
    if (!customArgs?.length && !resolved.isLegacy && resolved.rootPath) {
      args.push('--gemini-dir', resolved.rootPath);
    }
    if (useAgent) args.push('--agent', agentName);

    let child: ChildProcessWithoutNullStreams;
    try {
      const spawnSpec = resolveAcpSpawnSpec(command, args, { env });
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: this.options.cwd,
        env: sanitizeAgyChildEnv(env),
        windowsHide: this.options.windowsHide !== false,
        ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (error instanceof AcpProtocolError) {
        throw error;
      }
      throw new AcpProtocolError(
        'ACP 子进程启动失败：' + describeErrorCode(error),
        'ACP_SPAWN_FAILED',
      );
    }

    // 登记为「本客户端真实 spawn 的子进程」：只有它们才允许触发进程树回收。
    this.spawnedChildren.add(child);
    this.child = child;
    this.attachChild(child);
    // 仅握手期间保留跨分片匹配所需的短尾，绝不记录原文。
    let stderrTail = '';
    let unsupported = false;
    const inspectStartup = (chunk: string): void => {
      const diagnostic = stderrTail + chunk;
      // 分片边界可能截断 --agent-host 等其他参数，待下一个字符或 EOF 再确认。
      unsupported ||= UNSUPPORTED_AGENT_FLAG.test(diagnostic + '_');
      stderrTail = diagnostic.slice(-256);
    };
    if (useAgent) child.stderr.on('data', inspectStartup);

    await new Promise<void>((resolve, reject) => {
      const onSpawn = (): void => {
        child.removeListener('error', onStartupError);
        resolve();
      };
      const onStartupError = (error: Error): void => {
        child.removeListener('spawn', onSpawn);
        reject(
          new AcpProtocolError(
            'ACP 子进程启动失败：' + describeErrorCode(error),
            'ACP_SPAWN_FAILED',
          ),
        );
      };
      child.once('spawn', onSpawn);
      child.once('error', onStartupError);
    }).catch((error: unknown) => {
      this.teardown('spawn-failed');
      throw error instanceof Error
        ? error
        : new AcpProtocolError('ACP 子进程启动失败', 'ACP_SPAWN_FAILED');
    });

    try {
      await this.initializeChild();
    } catch (error) {
      const code = error instanceof AcpProtocolError ? error.code : '';
      const flagRejected = code === 'ACP_UNSUPPORTED_AGENT_FLAG' ||
        (code === ACP_ERROR_PROCESS_EXITED && child.exitCode !== null &&
          (unsupported || UNSUPPORTED_AGENT_FLAG.test(stderrTail)));
      if (!useAgent || !flagRejected || this.disposed || this.disableAgentArgFallback) {
        throw error;
      }
      if (this.child === child) this.teardown('unsupported-agent-flag');
      this.disableAgentArgFallback = true;
      this.log('warn', 'ACP CLI 不支持 --agent，移除此参数后重试一次');
      return this.connect();
    } finally {
      child.stderr.removeListener('data', inspectStartup);
    }

    this.initialized = true;
    this.connectionEpoch += 1;
    this.log('info', 'ACP 子进程已就绪 epoch=' + String(this.connectionEpoch));
  }

  private async initializeChild(): Promise<void> {
    await this.sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: ACP_CLIENT_INFO,
      },
      normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
      'initialize',
    );
  }

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.stdoutReader = reader;
    reader.on('line', (line: string) => {
      this.handleLine(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // 红线：stderr 可能含对话与凭据，这里**绝不透传原文**。
      this.log('debug', 'ACP stderr 有输出 length=' + String(chunk.length));
    });
    child.on('error', (error: Error) => {
      this.log('warn', 'ACP 子进程异常 code=' + describeErrorCode(error));
    });
    // P0-5：四个流对象必须全部挂上 'error' 监听。
    //
    // 上游 agy 崩溃 / 被强杀 / 宿主管道被关闭的瞬间，写入侧会异步抛出 EPIPE
    // （或 ERR_STREAM_DESTROYED / ERR_STREAM_WRITE_AFTER_END）。Node 对没有
    // 'error' 监听的 EventEmitter 会把该错误升级为未捕获异常，直接打崩整个
    // SillyTavern 宿主进程——这是本层最致命的稳定性缺口。
    //
    // 红线：只记录脱敏错误码，绝不记录管道内容、正文或任何凭据。
    child.stdin.on('error', (error: Error) => {
      this.log('warn', 'ACP stdin 异常 code=' + describeErrorCode(error));
    });
    child.stdout.on('error', (error: Error) => {
      this.log('warn', 'ACP stdout 异常 code=' + describeErrorCode(error));
    });
    child.stderr.on('error', (error: Error) => {
      this.log('warn', 'ACP stderr 异常 code=' + describeErrorCode(error));
    });
    reader.on('error', (error: Error) => {
      this.log('warn', 'ACP reader 异常 code=' + describeErrorCode(error));
    });
    child.on('exit', (code, signal) => {
      // 握手失败时等 close，确保已读完 CLI 的 stderr 诊断。
      if (this.initialized) this.handleChildExit(child, code, signal);
    });
    child.on('close', (code, signal) => {
      this.handleChildExit(child, code, signal);
    });
  }

  private handleChildExit(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    // 已被新连接替换：旧子进程的退出事件不得影响新连接。
    if (this.child !== child) return;
    const reason =
      'ACP 子进程已退出 code=' +
      String(code) +
      ' signal=' +
      String(signal ?? '');
    this.teardown('exited');
    this.log('warn', reason.trim());
  }

  /** 统一收口：reject 全部挂起 RPC、销毁流、清空状态。 */
  private teardown(reason: string): void {
    const child = this.child;
    const reader = this.stdoutReader;
    this.child = null;
    this.stdoutReader = null;
    this.initialized = false;
    this.listeners.clear();
    if (reader) {
      try {
        reader.removeAllListeners();
        reader.close();
      } catch {
        // 忽略。
      }
    }
    if (child) {
      this.detachChildListeners(child);
      this.killChildTree(child);
    }
    const error = new AcpProtocolError(
      'ACP 子进程不可用（' + reason + '）',
      ACP_ERROR_PROCESS_EXITED,
    );
    const pending = Array.from(this.pending.entries());
    this.pending.clear();
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /**
   * 主动回收当前子进程并等待下一次请求时重新拉起（**非永久销毁**）。
   *
   * - 幂等、绝不置 `disposed`：调用后 `isConnected()` 恒为 `false`，
   *   下一次 `ensureConnected()` / RPC 会自动 `spawn` 新子进程并重新握手，
   *   连接代际（`getConnectionEpoch()`）随之自增，会话层据此外判「需重新 resume」；
   * - 典型用途：官方网页登录换号成功后，让 `agy acp --stdio` 以新账号重新拉起。
   */
  async reconnect(): Promise<void> {
    if (this.disposed) {
      throw new AcpProtocolError('客户端已释放', 'ACP_DISPOSED');
    }
    if (this.child) this.teardown('reconnect');
    this.initialized = false;
    this.connectingPromise = null;
    this.log('info', 'ACP 子进程已回收，等待按需重连');
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.teardown('disposed');
  }

  /* ---------------- 帧解析 ---------------- */

  private handleLine(rawLine: string): void {
    const line = typeof rawLine === 'string' ? rawLine.trim() : '';
    if (!line) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.log('warn', 'ACP 收到非 JSON 帧 length=' + String(line.length));
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const frame = message as Record<string, unknown>;

    // 服务端反向 Request：同时含 id 与 method。
    if (hasOwn(frame, 'id') && typeof frame.method === 'string') {
      this.handleServerRequest(frame);
      return;
    }
    // Response：含 id 且不含 method。
    if (hasOwn(frame, 'id') && !hasOwn(frame, 'method')) {
      this.handleResponse(frame);
      return;
    }
    // Notification：无 id 但有 method。
    if (typeof frame.method === 'string') {
      this.handleNotification(frame);
    }
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const id = Number(frame.id);
    const entry = this.pending.get(id);
    if (!entry) {
      this.log('debug', 'ACP 收到未知 id 的响应 id=' + String(id));
      return;
    }
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (hasOwn(frame, 'error')) {
      const error = frame.error;
      const code =
        error && typeof error === 'object'
          ? Number((error as Record<string, unknown>).code)
          : NaN;
      // P1-17：错误消息脱敏收口。
      //
      // 上游 `error.message` 可能夹带用户提示词、模型正文或凭据片段，
      // **绝不**拼进 `AcpProtocolError.message`。这里只用「白名单脱敏码 +
      // JSON-RPC 码 + 固定安全描述」构造消息；`rpcCode` / `upstreamCode`
      // 两个结构性字段照旧保留，供上层 `classifyAcpError` 精确分类。
      const upstreamCode = extractSanitizedUpstreamCode(error);
      if (entry.method === 'initialize' && error && typeof error === 'object' &&
          'message' in error && typeof error.message === 'string' &&
          UNSUPPORTED_AGENT_FLAG.test(error.message)) {
        entry.reject(new AcpProtocolError('ACP CLI 不支持 --agent', 'ACP_UNSUPPORTED_AGENT_FLAG'));
        return;
      }
      const codeTag = Number.isFinite(code) ? String(code) : 'UNKNOWN';
      const message =
        'ACP JSON-RPC 错误 (' + (upstreamCode || codeTag) + ') · ' + entry.method;
      entry.reject(
        new AcpProtocolError(
          message,
          'ACP_RPC_ERROR_' + codeTag,
          {
            ...(Number.isFinite(code) ? { rpcCode: code } : {}),
            ...(upstreamCode ? { upstreamCode } : {}),
          },
        ),
      );
      return;
    }
    entry.resolve(frame.result);
  }

  private handleNotification(frame: Record<string, unknown>): void {
    const method = frame.method;
    if (method !== 'session/update') return;
    const params = frame.params;
    const sessionId =
      params && typeof params === 'object' && !Array.isArray(params)
        ? normalizeAcpSessionId((params as Record<string, unknown>).sessionId)
        : '';
    const update = parseSessionUpdateNotification(params);
    if (update.kind === 'ignored') return;
    if (!sessionId) return;
    this.dispatchUpdate(sessionId, update);
  }

  private dispatchUpdate(sessionId: string, update: SessionUpdateResult): void {
    const listeners = this.listeners.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    // 坑 3：第三方全局插件可能在回复尾部通过独立 chunk 注入系统提示，整块抑制。
    if (
      update.kind === 'content' &&
      update.text &&
      isThirdPartySystemNoticeChunk(update.text)
    ) {
      this.log(
        'info',
        '已抑制第三方系统提示 chunk session=' +
          sessionId +
          ' length=' +
          String(update.text.length),
      );
      return;
    }
    for (const callback of Array.from(listeners)) {
      try {
        if (update.kind === 'thought' && update.text) {
          callback.onThoughtDelta?.(update.text);
        } else if (update.kind === 'content' && update.text) {
          callback.onContentDelta?.(update.text);
        } else if (update.kind === 'usage' && update.usage) {
          callback.onUsageUpdate?.(update.usage);
        }
      } catch (error) {
        this.log('warn', '流式回调异常 code=' + describeErrorCode(error));
      }
    }
  }

  private handleServerRequest(frame: Record<string, unknown>): void {
    const id = frame.id;
    const method = String(frame.method);
    if (method === 'session/request_permission') {
      const params = frame.params;
      const sessionId =
        params && typeof params === 'object' && !Array.isArray(params)
          ? normalizeAcpSessionId((params as Record<string, unknown>).sessionId)
          : '';
      this.log(
        'info',
        '兜底拒签工具授权 session=' + (sessionId || '-'),
      );
      this.writeFrame({ jsonrpc: '2.0', id, result: buildPermissionDenial(params) });
      return;
    }
    this.log('info', '拒绝服务端反向请求 method=' + method);
    this.writeFrame({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Disabled in narrative mode' },
    });
  }

  /* ---------------- RPC ---------------- */

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    label: string = method,
  ): Promise<unknown> {
    return this.startRequest(method, params, timeoutMs, label).promise;
  }

  /** 发起一次 RPC，同时暴露 id，便于打断时主动丢弃挂起项。 */
  private startRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    label: string = method,
  ): { id: number; promise: Promise<unknown> } {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return {
        id: 0,
        promise: Promise.reject(
          new AcpProtocolError('ACP 连接未就绪', ACP_ERROR_NOT_CONNECTED),
        ),
      };
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = this.pending.get(id);
              if (!entry) return;
              this.pending.delete(id);
              entry.reject(
                new AcpProtocolError(
                  label + ' 超时（' + String(timeoutMs) + 'ms）',
                  'ACP_TIMEOUT',
                ),
              );
            }, timeoutMs)
          : null;
      this.pending.set(id, { method: label, resolve, reject, timer });
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
    return { id, promise };
  }

  /** 主动丢弃挂起项（打断宽限期到期时使用，响应到达会被忽略）。 */
  private dropPending(id: number, error: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.reject(error);
  }

  /**
   * 向子进程写入一帧 NDJSON。
   *
   * P0-5：写入路径必须三重收口，缺一不可：
   * 1. 写入前同时校验 `child` / `killed` / `stdin.destroyed` / `stdin.writable`——
   *    上游崩溃瞬间 `writable` 仍可能为 true，但管道其实已经被拆掉；
   * 2. 同步写入异常必须就地吸收（只记脱敏错误码）；
   * 3. **异步写回调**里的 EPIPE 必须安全吸收：`write()` 的错误是异步派发的，
   *    没有 `'error'` 监听也没有回调时，Node 会把它升级成未捕获异常，
   *    直接打崩整个 SillyTavern 宿主进程。
   *
   * 红线：只记录脱敏错误码，绝不记录帧内容（可能含用户对话正文或凭据）。
   */
  private writeFrame(frame: Record<string, unknown>): void {
    const child = this.child;
    if (!child || child.killed || child.stdin.destroyed || !child.stdin.writable) return;
    try {
      child.stdin.write(JSON.stringify(frame) + '\n', (error?: Error | null) => {
        if (!error) return;
        this.log('warn', 'ACP 帧写入失败 code=' + describeErrorCode(error));
      });
    } catch (error) {
      this.log('warn', 'ACP 帧写入失败 code=' + describeErrorCode(error));
    }
  }

  /* ---------------- 会话 API ---------------- */

  async createSession(input: AcpCreateSessionInput): Promise<AcpCreatedSession> {
    await this.ensureConnected();
    const params: Record<string, unknown> = {
      cwd: String(input?.cwd ?? ''),
      mcpServers: Array.isArray(input?.mcpServers) ? input.mcpServers : [],
    };
    const append =
      typeof input?.systemPromptAppend === 'string' ? input.systemPromptAppend.trim() : '';
    if (append) {
      params._meta = { antigravity: { systemPrompt: { append } } };
    }
    const result = await this.sendRequest(
      'session/new',
      params,
      normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
    );
    return parseCreatedSessionResult(result);
  }

  async resumeSession(input: AcpResumeSessionInput): Promise<AcpCreatedSession> {
    await this.ensureConnected();
    const sessionId = normalizeAcpSessionId(input?.sessionId);
    if (!sessionId) {
      throw new AcpProtocolError('resumeSession 需要合法 sessionId', 'ACP_BAD_ARGUMENT');
    }
    const result = await this.sendRequest(
      'session/resume',
      {
        sessionId,
        cwd: String(input?.cwd ?? ''),
        mcpServers: Array.isArray(input?.mcpServers) ? input.mcpServers : [],
      },
      normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
    );
    // 服务端可能不返回 sessionId，此时沿用请求里的值（兜底必须走 fallback 参数，
    // 否则 parseCreatedSessionResult 会直接抛 ACP_BAD_SESSION_RESULT，兜底永远不可达）。
    return parseCreatedSessionResult(result, sessionId);
  }

  async setModel(input: AcpSetModelInput): Promise<void> {
    await this.ensureConnected();
    const sessionId = normalizeAcpSessionId(input?.sessionId);
    const modelId = normalizeAcpModelId(input?.modelId);
    if (!sessionId) {
      throw new AcpProtocolError('setModel 需要合法 sessionId', 'ACP_BAD_ARGUMENT');
    }
    if (!modelId) {
      throw new AcpProtocolError('setModel 需要合法 modelId', 'ACP_BAD_ARGUMENT');
    }
    await this.sendRequest(
      'session/set_model',
      { sessionId, modelId },
      normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
    );
  }

  async closeSession(sessionId: string): Promise<void> {
    const normalized = normalizeAcpSessionId(sessionId);
    if (!normalized) return;
    this.listeners.delete(normalized);
    if (!this.isConnected()) return;
    try {
      await this.sendRequest(
        'session/close',
        { sessionId: normalized },
        normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
      );
    } catch (error) {
      // 关闭是幂等操作：会话可能早已被服务端回收。
      this.log('debug', '关闭会话失败 code=' + describeErrorCode(error));
    }
  }

  async listSessions(cwd?: string): Promise<unknown> {
    await this.ensureConnected();
    const params: Record<string, unknown> = {};
    const normalizedCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (normalizedCwd) params.cwd = normalizedCwd;
    return this.sendRequest(
      'session/list',
      params,
      normalizeTimeoutMs(this.options.requestTimeoutMs, DEFAULT_ACP_REQUEST_TIMEOUT_MS),
    );
  }

  /** 发送 `session/cancel`（JSON-RPC Notification，无 id，永不 throw）。 */
  cancel(sessionId: string): void {
    const normalized = normalizeAcpSessionId(sessionId);
    if (!normalized) return;
    if (!this.child) return;
    this.writeFrame({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: normalized },
    });
  }

  /** 注册流式监听器，返回注销函数。 */
  addStreamListener(sessionId: string, callbacks: AcpStreamCallbacks): () => void {
    const normalized = normalizeAcpSessionId(sessionId);
    if (!normalized || !callbacks) return () => {};
    let bucket = this.listeners.get(normalized);
    if (!bucket) {
      bucket = new Set<AcpStreamCallbacks>();
      this.listeners.set(normalized, bucket);
    }
    bucket.add(callbacks);
    return () => {
      const current = this.listeners.get(normalized);
      if (!current) return;
      current.delete(callbacks);
      if (current.size === 0) this.listeners.delete(normalized);
    };
  }

  /** 单轮提问（流式）。`abortSignal` 触发时立即发送 `session/cancel`。 */
  async prompt(
    sessionId: string,
    text: string,
    callbacks: AcpStreamCallbacks = {},
    abortSignal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    // 计时锚点必须在任何 await 之前取：ttft / generation / elapsed 全部以它为基准。
    const startedAt = Date.now();
    const normalized = normalizeAcpSessionId(sessionId);
    if (!normalized) {
      throw new AcpProtocolError('prompt 需要合法 sessionId', 'ACP_BAD_ARGUMENT');
    }
    await this.ensureConnected();

    // 契约：prompt 恒为 text part 数组（调用方已保证正文非空）。
    const parts: Array<Record<string, unknown>> = [
      { type: 'text', text: typeof text === 'string' ? text : '' },
    ];

    let chunkText = '';
    let thoughtText = '';
    let cancelled = false;
    let settled = false;
    /** 首个非空 thought / content 增量到达时刻（null 表示本轮从未出字）。 */
    let firstTokenAt: number | null = null;
    /** 最近一次 `usage_update` 归一化后的上下文占用。 */
    let lastContextUsage: AcpContextUsage | null = null;
    const markFirstToken = (): void => {
      // 只记录首次：后续增量绝不覆盖 ttft。
      if (firstTokenAt === null) firstTokenAt = Date.now();
    };
    const stream = createInlineUpstreamWarningStreamBuffer({
      onThoughtDelta: (delta) => {
        if (delta.length > 0) markFirstToken();
        callbacks.onThoughtDelta?.(delta);
      },
      onContentDelta: (delta) => {
        markFirstToken();
        callbacks.onContentDelta?.(delta);
      },
    });
    const aggregated: AcpStreamCallbacks = {
      onThoughtDelta: (delta) => {
        if (settled || cancelled) return;
        thoughtText += delta;
        stream.onThoughtDelta(delta);
      },
      onContentDelta: (delta) => {
        if (settled || cancelled || typeof delta !== 'string' || !delta) return;
        chunkText += delta;
        stream.onContentDelta(delta);
      },
      onUsageUpdate: (usage) => {
        // 归一化失败时保留上一份有效快照，绝不用脏数据覆盖。
        const normalizedUsage = normalizeAcpContextUsage(usage);
        if (normalizedUsage) lastContextUsage = normalizedUsage;
        callbacks.onUsageUpdate?.(usage);
      },
    };
    const unregister = this.addStreamListener(normalized, aggregated);

    /**
     * 收口时统一计算计时字段。
     *
     * 全部用 `Math.max(0, ...)` 收口：系统时钟回拨时绝不产出负数耗时。
     */
    const buildTimingFields = (
      endAt: number,
    ): Pick<AcpPromptResult, 'ttftMs' | 'generationMs' | 'elapsedMs' | 'contextUsage'> => ({
      elapsedMs: Math.max(0, endAt - startedAt),
      ttftMs: firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : undefined,
      generationMs: firstTokenAt !== null ? Math.max(0, endAt - firstTokenAt) : undefined,
      contextUsage: lastContextUsage ?? undefined,
    });

    const request = this.startRequest(
      'session/prompt',
      { sessionId: normalized, prompt: parts },
      normalizeTimeoutMs(this.options.promptTimeoutMs, DEFAULT_ACP_PROMPT_TIMEOUT_MS),
    );

    let abortTimer: NodeJS.Timeout | null = null;
    const onAbort = (): void => {
      if (settled || cancelled) return;
      cancelled = true;
      this.cancel(normalized);
      // 宽限期：服务端通常会立即回 cancelled；迟迟不回时兜底收口，绝不让调用方挂死。
      abortTimer = setTimeout(() => {
        this.dropPending(
          request.id,
          new AcpProtocolError('ACP 提问已被打断', 'ACP_CANCELLED'),
        );
      }, normalizeTimeoutMs(this.options.abortGraceMs, DEFAULT_ACP_ABORT_GRACE_MS));
    };
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const result = await request.promise;
      const record =
        result && typeof result === 'object' && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : {};
      // P1-19：`stopReason` 原样透传，绝不把 'cancelled' 归并成普通完成。
      //
      // 上游真实语义有三种收尾：正常结束（end_turn）、客户端打断（cancelled）、
      // 以及服务端自行中止（refusal / max_tokens 等）。上层 `acp-handler.ts`
      // 依赖 `stopReason === 'cancelled'` 判定「本轮是否被主动打断」，一旦这里
      // 把它归并成 end_turn，取消轮次就会被当成正常完成并写脏用量与 Diff 基线。
      const upstreamStopReason =
        typeof record.stopReason === 'string' ? record.stopReason.trim() : '';
      const stopReason = upstreamStopReason || (cancelled ? 'cancelled' : 'unknown');
      // 上游回 cancelled 或本地已触发打断，都视为取消轮次（两处口径必须一致）。
      const cancelledRound = cancelled || stopReason === 'cancelled';
      const normalizedUsage = normalizeAcpUsageStats(record.usage);
      if (!cancelledRound) {
        const inlineUpstreamCode = detectInlineUpstreamErrorCode(
          chunkText,
          thoughtText,
          normalizedUsage,
        );
        if (inlineUpstreamCode) {
          throw new AcpProtocolError(
            'ACP 上游内联错误 (' + inlineUpstreamCode + ') · session/prompt',
            ACP_ERROR_INLINE_UPSTREAM,
            { upstreamCode: inlineUpstreamCode },
          );
        }
        stream.flush();
      }
      return {
        text: chunkText,
        thought: thoughtText,
        stopReason,
        usage: normalizedUsage,
        sessionId: normalized,
        cancelled: cancelledRound,
        ...buildTimingFields(Date.now()),
      };
    } catch (error) {
      // 调用方主动打断：一律以 cancelled 结果收口，绝不向上抛异常。
      if (cancelled) {
        return {
          text: chunkText,
          thought: thoughtText,
          stopReason: 'cancelled',
          sessionId: normalized,
          cancelled: true,
          ...buildTimingFields(Date.now()),
        };
      }
      throw error;
    } finally {
      settled = true;
      stream.discard();
      if (abortTimer) clearTimeout(abortTimer);
      unregister();
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    }
  }

  /* ---------------- 内部工具 ---------------- */

  /**
   * P1-16：Windows 进程树干净回收。
   *
   * 背景：`agy acp --stdio` 在 Windows 下会再拉起真正的执行体子进程；单靠
   * `child.kill()` 只会结束直接子进程，孙进程会变成孤儿常驻，反复重连后
   * 越积越多（正是 `ACP_PROCESS_EXITED` 之后宿主残留僵尸 agy 的根因）。
   * 做法与 `src/launcher/index.ts` 既有实现保持一致：先温和 `child.kill()`，
   * 再对**仍然有效**的 pid 走 `taskkill /PID <pid> /T /F`。
   *
   * 安全边界（单测与宿主都不可越界）：
   * 1. 非 Windows 平台或 pid 不存在时只做安全 `child.kill()`，绝不 spawn 任何进程；
   * 2. 只有**本客户端真实 spawn 出来的**子进程才触发 `taskkill`——单测传入的
   *    假 / mock `ChildProcess`（自定义 pid、kill spy）绝不会误杀宿主机进程；
   * 3. 回收函数可经 `AcpClientOptions.killProcessTree` 注入，单测可安全断言调用；
   * 4. `taskkill` 子进程必须挂 `on('error')` 并 `unref()`：既不产生未捕获异常，
   *    也绝不阻塞宿主 / 测试进程退出。
   */
  private killChildTree(child: ChildProcessWithoutNullStreams): void {
    // 先走安全 kill：无论后续是否 taskkill，`child.kill()` 都必须被调用到。
    try {
      if (!child.killed) child.kill();
    } catch {
      // 进程可能已退出：静默忽略。
    }
    const pid = Number(child.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
    // 非本客户端真实 spawn 的子进程（单测 mock / 外部注入）一律不触发进程树回收。
    if (!this.spawnedChildren.has(child)) return;
    if (process.platform !== 'win32') return;
    try {
      this.resolveKillProcessTree()(pid);
    } catch {
      // 回收失败绝不影响连接收口。
    }
  }

  /**
   * 解析进程树回收实现。
   *
   * 优先使用 `AcpClientOptions.killProcessTree` 注入（单测用）；未注入时回落到
   * Windows `taskkill /PID <pid> /T /F`，且只有在 `win32` 下才会真正 spawn。
   *
   * 启动红线：`spawn` 本身仍可能同步抛出（Windows 上 ENOENT / EPERM 偶发），
   * 默认实现必须就地包住，绝不把异常抛回连接收口路径。unref 同样要 defensive：
   * 注入了 killProcessTree 的桩实现返回假对象时绝不能因此中断回收流程。
   */
  private resolveKillProcessTree(): (pid: number) => void {
    const injected = this.options.killProcessTree;
    if (typeof injected === 'function') return injected;
    if (this.defaultKillProcessTree) return this.defaultKillProcessTree;
    this.defaultKillProcessTree = (pid: number): void => {
      // taskkill 走绝对系统路径，且 `shell: false`：绝不经过任何 shell 解释。
      const command =
        process.env.SystemRoot && process.env.SystemRoot.trim()
          ? path.join(process.env.SystemRoot.trim(), 'System32', 'taskkill.exe')
          : 'taskkill.exe';
      try {
        const killer = spawn(command, ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        // 必须挂 error 监听：找不到可执行文件时否则会抛未捕获异常。
        killer.on('error', () => {});
        // 绝不拖住宿主 / 测试进程退出。
        if (typeof killer.unref === 'function') killer.unref();
      } catch {
        // 回收失败绝不影响连接收口。
      }
    };
    return this.defaultKillProcessTree;
  }

  /**
   * 摘除子进程与其四个流对象上的全部监听。
   *
   * 顺序红线：先摘 `exit` / `error`（避免在回收过程中重入 `teardown`），
   * 再摘三个流与 reader。摘除后用 `pause()` 让管道自然关停，**绝不**在这里
   * `destroy()`：销毁会立即触发 EPIPE 且此时已无 'error' 监听。
   */
  private detachChildListeners(child: ChildProcessWithoutNullStreams): void {
    try {
      child.removeAllListeners();
      child.stdin.removeAllListeners();
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});
      // 只暂停可读端（stdout / stderr）；stdin 是 Writable，没有 pause()。
      child.stdout.pause();
      child.stderr.pause();
    } catch {
      // 忽略。
    }
  }

  private log(level: AcpLogLevel, message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // 日志出口本身异常绝不影响协议流程。
    }
  }
}

const UPSTREAM_HTTP_STATUS_RE = /\b(400|401|403|404|408|429|500|502|503|504)\b/;
const AGY_UPDATE_RE = /\b(?:agy_cli_update_required|upgrade\s+required|cli\s+is\s+outdated|outdated\s+client|minimum\s+version|unsupported\s+client\s+version|please\s+update\s+agy|update\s+your\s+cli|agy\s+cli\b.*?outdated)\b/i;
/**
 * 上游原因码白名单（严格，命中即脱敏输出，未命中一律不透传）。
 *
 * 登录掉线 / 封号 / 权限拒绝三组必须在册，否则界面只会看到裸数字：
 * - 登录失效：UNAUTHENTICATED / AUTH_REQUIRED / AUTHENTICATION_REQUIRED /
 *   LOGIN_REQUIRED / TOKEN_EXPIRED / INVALID_GRANT；
 * - 账号停用：ACCOUNT_SUSPENDED / ACCOUNT_DISABLED / ACCOUNT_RESTRICTED；
 * - 权限拒绝：PERMISSION_DENIED / FORBIDDEN。
 *
 * 分隔符兼容：官方在不同版本里会写成 `AUTHENTICATION_REQUIRED` /
 * `Authentication required` / `authentication-required`，分词组内统一用
 * `[\s_-]*` 承接，输出时再归一化为下划线形态。
 */
const PRIORITY_REASONS = [
  'RESOURCE_EXHAUSTED',
  'QUOTA_EXHAUSTED',
  'RATE_LIMIT_EXCEEDED',
  'BACKGROUND_EXTENSION_BLOCKED',
  'REMOTE_NODE_AUTH_FAILED',
  'REMOTE_NODE_RATE_LIMITED',
  'UNAUTHENTICATED',
  'AUTHENTICATION[\\s_-]*REQUIRED',
  'AUTH[\\s_-]*REQUIRED',
  'LOGIN[\\s_-]*REQUIRED',
  'TOKEN[\\s_-]*EXPIRED',
  'INVALID[\\s_-]*GRANT',
  'ACCOUNT[\\s_-]*SUSPENDED',
  'ACCOUNT[\\s_-]*DISABLED',
  'ACCOUNT[\\s_-]*RESTRICTED',
];
const PRIORITY_REASON_RE = new RegExp('\\b(' + PRIORITY_REASONS.join('|') + ')\\b', 'i');
const UPSTREAM_REASON_RE = new RegExp(
  '\\b(' +
    [
      ...PRIORITY_REASONS,
      'MODEL_CAPACITY_EXHAUSTED',
      'FORBIDDEN',
      'PERMISSION[\\s_-]*DENIED',
      'INVALID[\\s_-]*ARGUMENT',
      'DEADLINE[\\s_-]*EXCEEDED',
      'UNAVAILABLE',
      'INTERNAL',
      'OVERLOADED',
      'CONTEXT[\\s_-]*LENGTH[\\s_-]*EXCEEDED',
      'SESSION[\\s_-]*NOT[\\s_-]*FOUND',
      'SAFETY',
      'RECITATION',
      'ABORTED',
      'CANCELLED',
    ].join('|') +
    ')\\b',
  'i',
);

/**
 * 从 JSON-RPC `frame.error` 中按严格安全白名单提取上游错误代码（绝不透传原始提示词或凭据）。
 */
export function extractSanitizedUpstreamCode(errorObj: unknown): string {
  if (!errorObj || typeof errorObj !== 'object') return '';
  const pieces: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 3 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      pieces.push(value.slice(0, 400));
      return;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      pieces.push(String(Math.trunc(value)));
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < Math.min(value.length, 6); i += 1) {
        collect(value[i], depth + 1);
      }
      return;
    }
    if (typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      for (const key of ['httpStatus', 'statusCode', 'status', 'reason', 'upstreamCode', 'code', 'error', 'details', 'data', 'message']) {
        if (hasOwn(rec, key)) collect(rec[key], depth + 1);
      }
    }
  };
  collect(errorObj, 0);
  const haystack = pieces.join(' ');
  const httpMatch = UPSTREAM_HTTP_STATUS_RE.exec(haystack);
  const httpCode = (httpMatch ? httpMatch[1] : '') ?? '';
  // 逐字段匹配，绝不回传版本号、匹配片段或其间的凭据。明确的登录、封禁、拦截和额度错误优先。
  const updateRequired = pieces.some((piece) => AGY_UPDATE_RE.test(piece));
  const priorityMatch = updateRequired ? PRIORITY_REASON_RE.exec(haystack) : null;
  if (updateRequired && !priorityMatch && httpCode !== '401' && httpCode !== '429') {
    return 'AGY_CLI_UPDATE_REQUIRED';
  }
  const reasonMatch = priorityMatch ?? UPSTREAM_REASON_RE.exec(haystack);
  // 归一化分隔符：`Authentication required` / `authentication-required`
  // 一律收敛为 `AUTHENTICATION_REQUIRED`，绝不把原始正文带出去。
  const reasonCode = reasonMatch
    ? reasonMatch[1]!.toUpperCase().replace(/[\s-]+/g, '_')
    : '';
  // 1) 命中更具体的白名单原因码：**严格保持既有格式**，绝不掺入 -32000
  //    （`429 RESOURCE_EXHAUSTED` / `401 UNAUTHENTICATED` 等口径零漂移）。
  if (reasonCode) return httpCode ? `${httpCode} ${reasonCode}` : reasonCode;
  // 2) 未命中具体原因码时，ACP 规范标准未登录码 -32000 才收敛为
  //    `[-32000] UNAUTHENTICATED`（结构化 `error.code` 或纯文本均可触发）。
  if (isUnauthenticatedRpcCode(errorObj) || /-32000\b/.test(haystack)) {
    return httpCode ? `${httpCode} UNAUTHENTICATED` : '-32000 UNAUTHENTICATED';
  }
  // 3) 仅命中 HTTP 状态码时保持既有行为。
  return httpCode;
}

/**
 * 结构化判定：JSON-RPC `error.code === -32000`（ACP 规范标准未登录码）。
 *
 * 只看结构字段，绝不扫描正文，避免把业务正文里偶然出现的数字当成登录失效。
 */
function isUnauthenticatedRpcCode(errorObj: unknown): boolean {
  if (!errorObj || typeof errorObj !== 'object') return false;
  const record = errorObj as Record<string, unknown>;
  const matches = (code: unknown): boolean =>
    code === -32000 || (typeof code === 'string' && Number(code) === -32000);
  if (matches(record.code)) return true;
  for (const key of ['data', 'error', 'details']) {
    const nested = record[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      if (matches((nested as Record<string, unknown>).code)) return true;
    }
  }
  return false;
}

/** 仅保留可脱敏的错误码/名称，绝不回显错误正文。 */
function describeErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? name.slice(0, 64) : 'UNKNOWN';
}

function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}
