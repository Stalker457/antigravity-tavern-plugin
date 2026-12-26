/**
 * ACP 本地用量账本 + 官方额度按需解析（纯 `node:*`，零第三方依赖）。
 *
 * 职责（严格限定，绝不触碰 ST 宿主与 ACP 驱动内部）：
 * 1. **本地脱敏用量账本**：`<dataDir>/acp-usage-ledger.json` 的 Windows 原子持久化、
 *    可选滚动上限与清空；只落盘数值与脱敏元数据，
 *    **绝不**写入任何 prompt / reply / secret / token 正文。
 * 2. **纯函数周期聚合**：`today` / `7d` / `30d` / `all` 的汇总、三色构成比例、
 *    按小时 / 按天趋势桶与峰值、按模型 / 按会话排行（**不含任何美元费用列**）。
 * 3. **100% 合规的官方额度按需查询**：显式调用时执行一次
 *    `agy -p "/usage" --output-format text`（注入 `AGY_TAVERN_ACP_CHILD=1`、
 *    `windowsHide`、30s 超时、零内部 RPC），动态解析 3 或 4 列 TSV，并内置
 *    最小冷却与单并发飞行中去重。
 *
 * 红线：
 * - **严禁任何定时器轮询**：本模块不注册任何周期定时器，也不在构造时自动调 CLI；
 *   只有显式 `refreshOfficialQuota()` 才会触发**一次**子进程。
 * - 子进程参数**恒为静态常量** {@link OFFICIAL_QUOTA_ARGS}，绝不把任何外部输入拼进
 *   shell 命令，杜绝命令注入。
 * - 任何异常都降级为脱敏错误码，绝不把子进程 stderr / 环境变量 / 密钥回传给调用方。
 */
import {
  SHORT_SESSION_ID_MAX_LENGTH,
  nonNegativeInt,
  nullablePositiveNumber,
  round1,
  sanitizeChatLabel,
  cleanSessionId,
  sanitizeShortSessionId,
  sanitizeLedgerNodeId,
  sanitizeLedgerNodeName,
  resolveRecordNodeId,
  type AcpUsageNodeFilterOptions,
  computeTokensPerSec,
  computeCacheHitRate,
  dayKey,
  type AcpUsageArchivedRankEntry,
  type AcpUsageArchivedHourEntry,
  type AcpUsageDailyArchiveNodeStats,
  type AcpUsageDailyArchiveBucket,
  ARCHIVE_DATE_KEY_PATTERN,
  ARCHIVE_HOUR_KEY_PATTERN,
  foldRecordIntoDailyArchive,
  LIFETIME_DATE,
  emptyLifetime,
  pruneDailyArchive,
  buildUsageOverview,
  computeModelCacheFreshness,
  normalizeModelId,
  indexUsageRecords,
  buildUsageDashboard,
} from '../shared/usage-dashboard.js';
export * from '../shared/usage-dashboard.js';
import { buildWindowsCmdInvocation } from '../shared/windows-cmd.js';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AcpLedgerChatIdentity,
  AcpUsageChatOption,
  AcpCacheFreshnessInfo,
  AcpCacheTtlSource,
  AcpContextUsage,
  AcpQuotaRefreshResponse,
  AcpUsageDashboardResponse,
  AcpUsageLedgerRecord,
  AcpUsageOverview,
  AcpUsagePeriod,
  AcpUsageRankItem,
  AcpUsageSummary,
  AcpUsageTrendBucket,
  OfficialQuotaPool,
  OfficialQuotaSnapshot,
  OfficialQuotaWindow,
} from '../shared/protocol.js';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 账本滚动上限（兼容旧配置，默认不限）。 */
export const MAX_LEDGER_RECORDS = 500;
/** 官方额度手动查询的最小冷却时间（毫秒，30 秒）。 */
export const OFFICIAL_QUOTA_COOLDOWN_MS = 30_000;
/** 进入网页时自动静默刷新官方额度的冷却时间（毫秒，15 分钟）。 */
export const OFFICIAL_QUOTA_AUTO_COOLDOWN_MS = 15 * 60 * 1000;
/** 官方额度 CLI 的默认超时（毫秒）。 */
export const OFFICIAL_QUOTA_TIMEOUT_MS = 30_000;
/** 账本持久化文件名（位于 `<dataDir>` 下）。 */
export const LEDGER_FILE_NAME = 'acp-usage-ledger.json';
/** 账本持久化文件结构版本号。 */
export const ACP_USAGE_LEDGER_VERSION = 1;
/** 官方额度 CLI 可执行文件名（候选列表由平台决定）。 */
export const OFFICIAL_QUOTA_COMMAND = 'agy';
/** 官方额度 CLI 的**静态**参数表（Object.freeze：运行时亦不可篡改，杜绝注入）。 */
export const OFFICIAL_QUOTA_ARGS: readonly string[] = Object.freeze([
  '-p',
  '/usage',
  '--output-format',
  'text',
]);
/** 官方额度 CLI 单次执行的 stdout 上限（防御异常子进程无限吐字节）。 */
export const OFFICIAL_QUOTA_MAX_BUFFER_BYTES = 256 * 1024;
/**
 * 官方额度 CLI 的 stderr 采集上限（字节）。
 *
 * stderr **只用于本进程内的脱敏分类**，任何原文 / URL / Token / 邮箱 / 用户路径
 * 都绝不进入返回值、错误码或日志；因此保留 8KB 已足够覆盖错误头部，超出部分
 * 只计数不累积（仍然继续排空，杜绝管道背压把子进程卡死）。
 */
export const OFFICIAL_QUOTA_MAX_STDERR_BYTES = 8 * 1024;
/** 注入官方 CLI 子进程的合规标记键名（与 ACP 驱动完全一致）。 */
export const OFFICIAL_QUOTA_CHILD_ENV_KEY = 'AGY_TAVERN_ACP_CHILD';
/**
 * 禁用官方 `agy` CLI 后台自更新的环境变量键与值。
 * 严格区分大小写：官方仅识别小写 `'true'`（`'1'` / `'TRUE'` 均无效）。
 */
export const AGY_DISABLE_AUTO_UPDATE_ENV_KEY = 'AGY_CLI_DISABLE_AUTO_UPDATE';
export const AGY_DISABLE_AUTO_UPDATE_ENV_VALUE = 'true';

/**
 * 官方额度查询的**脱敏**账号资格错误码（供后端与前端文案映射共用）。
 *
 * - {@link OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE}：账号未通过 Antigravity 资格核验；
 * - {@link OFFICIAL_QUOTA_NOT_SIGNED_IN}：未登录 / 登录态失效。
 *
 * 两者都只承载「分类结论」，绝不携带 stderr 原文。
 */
export const OFFICIAL_QUOTA_UNSUPPORTED_APP_DATA_DIR = 'OFFICIAL_QUOTA_UNSUPPORTED_APP_DATA_DIR';
export const OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE = 'OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE';
export const OFFICIAL_QUOTA_NOT_SIGNED_IN = 'OFFICIAL_QUOTA_NOT_SIGNED_IN';

/**
 * 官方额度 CLI 的**stderr 纯文本分类表**（顺序敏感：资格错误优先于登录错误）。
 *
 * 只做布尔匹配，命中后调用方仅拿到固定枚举码，**绝不复用任何匹配内容**。
 */
const OFFICIAL_QUOTA_STDERR_CLASSIFIERS: ReadonlyArray<{
  code: string;
  pattern: RegExp;
}> = [
  {
    code: OFFICIAL_QUOTA_UNSUPPORTED_APP_DATA_DIR,
    pattern: /flags?\s+provided\s+but\s+not\s+defined[\s\S]*app[-_]data[-_]dir|unknown\s+flag[\s\S]*app[-_]data[-_]dir/i,
  },
  {
    code: OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE,
    pattern: /eligibility\s+check\s+failed|not\s+eligible\s+for\s+antigravity|verify\s+your\s+account/i,
  },
  {
    code: OFFICIAL_QUOTA_NOT_SIGNED_IN,
    pattern: /not\s+logged\s+in|not\s+authenticated|unauthenticated|please\s+sign\s+in|login\s+required|authentication\s+required/i,
  },
];

/** 候选命令「当前不可用，可继续尝试下一个」的错误码。 */
const CANDIDATE_UNAVAILABLE_CODES = new Set(['ENOENT', 'EINVAL']);

/* ------------------------------------------------------------------ *
 * 对外类型契约（与 src/shared/protocol.ts 逐字一致，供 W3 直接导入）
 * ------------------------------------------------------------------ */

/**
 * 类型契约**唯一来源**是 `src/shared/protocol.ts`（W1 已逐字落定）。
 *
 * 文件顶部只做 `import type`（编译期擦除，运行时零成本），此处同名再导出，
 * 保证本模块与协议层**绝不会出现字段漂移**：W3 既可从本模块导入，也可直接
 * 从 protocol 导入，两者签名逐字一致。
 */
export type {
  AcpLedgerChatIdentity,
  AcpUsageChatOption,
  AcpCacheFreshnessInfo,
  AcpCacheTtlSource,
  AcpContextUsage,
  AcpQuotaRefreshResponse,
  AcpUsageDashboardResponse,
  AcpUsageLedgerRecord,
  AcpUsageOverview,
  AcpUsagePeriod,
  AcpUsageRankItem,
  AcpUsageSummary,
  AcpUsageTrendBucket,
  OfficialQuotaPool,
  OfficialQuotaSnapshot,
  OfficialQuotaWindow,
};

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** 归一化正整数选项（非法值回落默认值）。 */
function normalizePositiveInt(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.trunc(numeric);
}


/**
 * 把官方 CLI 的 stderr 文本分类成**稳定的脱敏错误码**（纯函数）。
 *
 * 实测全新 Google 账号未通过资格核验时，`agy -p "/usage" --output-format text`
 * 会以 `exit=1` 退出并向 stderr 打印：
 *
 *     error: Eligibility check failed: Your current account is not eligible for
 *     Antigravity. Verify your account to continue.
 *     https://accounts.google.com/v3/signin/...
 *
 * 若只收敛成 `OFFICIAL_QUOTA_EXIT_1`，用户无法区分「账号未通过资格校验」与
 * 「网络 / 登录故障」，因此这里做一次**只读、只判定布尔**的分类：
 *
 * - 命中资格核验类特征 → {@link OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE}；
 * - 命中未登录 / 登录态失效类特征 → {@link OFFICIAL_QUOTA_NOT_SIGNED_IN}；
 * - 其余（含空输入、非字符串、任何未知噪音）一律返回 `null`，回落调用方原有的
 *   `OFFICIAL_QUOTA_EXIT_<n>` / `OFFICIAL_QUOTA_TIMEOUT` 等机制。
 *
 * **脱敏红线**：函数返回的永远是**固定枚举常量**，绝不拼接、截取或回传任何
 * stderr 原文片段、Google 验证 URL、Token、邮箱或用户路径；匹配过程不落日志。
 *
 * @param stderrText 子进程 stderr 文本（已由调用方按上限截断，任意类型均安全）。
 */
export function classifyOfficialQuotaStderrCode(stderrText: string): string | null {
  if (typeof stderrText !== 'string' || !stderrText) return null;
  for (const classifier of OFFICIAL_QUOTA_STDERR_CLASSIFIERS) {
    if (classifier.pattern.test(stderrText)) return classifier.code;
  }
  return null;
}

/**
 * 把分片到达的 stderr 追加进**有界**缓冲区（原地更新累积状态）。
 *
 * - 上限为 {@link OFFICIAL_QUOTA_MAX_STDERR_BYTES}，超出部分**直接丢弃**，
 *   但调用方的 `data` 监听器仍持续触发（等价于继续排空），杜绝管道背压；
 * - 一旦溢出就冻结已有内容：后续分片不再拼接，避免无限增长，也避免用残缺
 *   关键词参与分类；
 * - 只在最终分类时解码一次，中途按字节边界安全截断。
 */
function appendBoundedStderr(
  state: { chunks: Buffer[]; bytes: number; overflowed: boolean },
  chunk: Buffer,
  limitBytes: number,
): void {
  if (state.overflowed || chunk.length === 0) return;
  const remaining = limitBytes - state.bytes;
  if (remaining <= 0) {
    state.overflowed = true;
    return;
  }
  if (chunk.length > remaining) {
    state.chunks.push(chunk.subarray(0, remaining));
    state.bytes = limitBytes;
    state.overflowed = true;
    return;
  }
  state.chunks.push(chunk);
  state.bytes += chunk.length;
}

/* ------------------------------------------------------------------ *
 * 官方额度 TSV 解析
 * ------------------------------------------------------------------ */

/** 归一化百分比单元格（缺省 / 非法返回 null，上界收敛到 100）。 */
function parsePercentCell(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;
  const match = /^(-?\d+(?:\.\d+)?)\s*%?$/.exec(value);
  const captured = match?.[1];
  if (!captured) return null;
  const numeric = Number(captured);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return round1(Math.min(100, numeric));
}

/** 识别窗口槽位（第 2 列，大小写不敏感）。 */
function matchQuotaWindowSlot(raw: string): 'fiveHour' | 'weekly' | null {
  if (/five\s*hour/i.test(raw)) return 'fiveHour';
  if (/weekly/i.test(raw)) return 'weekly';
  return null;
}

/** 判断第 4 列是否代表「该窗口未使用」（epoch 或空串）。 */
function isUnusedResetCell(raw: string): boolean {
  const value = raw.trim();
  if (!value) return true;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return parsed <= 0;
}

/**
 * 解析 `agy -p "/usage" --output-format text` 的标准输出（纯函数）。
 *
 * 实测格式为 4 列 Tab 分隔（支持 CRLF 与 LF）：
 *
 *     Gemini Models\tWeekly Limit Remaining\t58%\t2026-12-08T06:05:07Z
 *     Gemini Models\tFive Hour Limit Remaining\t80%\t2026-12-02T04:35:18Z
 *     Claude and GPT models\tWeekly Limit Remaining\t99%\t2026-12-06T05:26:16Z
 *     Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z
 *
 * 规则：
 * - 忽略空行与非 3 / 4 列噪音行（进度提示、表头等）；
 * - **动态**按第 1 列（池名）分组并保留首次出现顺序，不写死任何池名；
 * - 第 2 列不区分大小写匹配 `five hour` / `weekly`；
 * - 第 3 列解析 0..100 的百分比（负数 / 非数字视为噪音行丢弃）；
 * - 第 4 列为 `1970-01-01T00:00:00Z`（或时间戳 `<= 0` / 空）时置
 *   `unused: true, resetAt: null`，否则保留去空白后的原始 ISO 字符串。
 */
export function parseAgyUsageTsv(stdout: string): OfficialQuotaPool[] {
  if (typeof stdout !== 'string' || !stdout) return [];
  const pools: OfficialQuotaPool[] = [];
  const byPool = new Map<string, OfficialQuotaPool>();
  const clean = stdout
    .replace(/\uFEFF/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  for (const rawLine of clean.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const cells = rawLine.split('\t').map((cell) => cell.trim());
    if (cells.length !== 3 && cells.length !== 4) continue;
    const poolName = cells[0] ?? '';
    const windowName = cells[1] ?? '';
    const percentRaw = cells[2] ?? '';
    const resetRaw = cells[3] ?? '';
    if (!poolName) continue;
    const slot = matchQuotaWindowSlot(windowName);
    if (!slot) continue;
    const remainingPercent = parsePercentCell(percentRaw);
    if (remainingPercent === null) continue;
    const unused = isUnusedResetCell(resetRaw);
    const window: OfficialQuotaWindow = {
      remainingPercent,
      resetAt: unused ? null : resetRaw,
      unused,
    };
    let pool = byPool.get(poolName);
    if (!pool) {
      pool = { pool: poolName, fiveHour: null, weekly: null };
      byPool.set(poolName, pool);
      pools.push(pool);
    }
    pool[slot] = window;
  }
  return pools;
}

/* ------------------------------------------------------------------ *
 * 官方额度 CLI 执行（按需、单次、无轮询）
 * ------------------------------------------------------------------ */

/** 官方 CLI 的 `execFile` 选项（导出仅为便于单测断言 env / 超时注入）。 */
export interface OfficialQuotaExecOptions {
  timeout: number;
  windowsHide: boolean;
  maxBuffer: number;
  encoding: 'utf8';
  env: NodeJS.ProcessEnv;
  shell?: boolean;
}

/**
 * 返回当前平台下的 `agy` 候选可执行名（纯函数）。
 *
 * 保留静态候选名契约。实际执行时由 resolveOfficialQuotaRuntimeCandidates 解析路径。
 */
export function resolveOfficialQuotaCommandCandidates(
  platform: string = process.platform,
): string[] {
  if (platform === 'win32') return ['agy', 'agy.exe', 'agy.cmd'];
  return ['agy'];
}

interface AgyRuntimeOptions {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  fileExists?: (file: string) => boolean;
  homeDir?: string;
}

function isRegularFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Only models and usage allow batch launchers. Login stays shell-free. */
export function resolveOfficialQuotaRuntimeCandidates(options: AgyRuntimeOptions = {}): string[] {
  if ((options.platform ?? process.platform) !== 'win32') return ['agy'];
  const env = options.env ?? process.env;
  const exists = options.fileExists ?? isRegularFile;
  const candidates = ['agy', 'agy.exe'];
  const local = (env.LOCALAPPDATA ?? env.LocalAppData ?? '').trim() ||
    path.join(options.homeDir ?? os.homedir(), 'AppData', 'Local');
  const directExe = path.join(local, 'agy', 'bin', 'agy.exe');
  if (exists(directExe)) candidates.push(directExe);

  for (const entry of (env.PATH ?? env.Path ?? env.path ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    for (const name of ['agy.cmd', 'agy.bat']) {
      const file = path.resolve(dir, name);
      if (exists(file)) return [...candidates, file];
    }
  }
  return candidates;
}

/** `.cmd` / `.bat` 在 Windows 上必须显式 shell（Node >= 20 直接 exec 会 EINVAL）。 */
function needsShell(file: string, platform: string): boolean {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(file);
}

/**
 * 构造官方 CLI 的 `execFile` 选项（纯函数，便于单测断言）。
 *
 * 红线：`AGY_TAVERN_ACP_CHILD=1` 恒注入；超时 / `windowsHide` /
 * `maxBuffer` 恒定；参数本身由 {@link OFFICIAL_QUOTA_ARGS} 单独提供。
 */
export function buildOfficialQuotaExecOptions(
  timeoutMs: number = OFFICIAL_QUOTA_TIMEOUT_MS,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  bin: string = OFFICIAL_QUOTA_COMMAND,
): OfficialQuotaExecOptions {
  const timeout = normalizePositiveInt(timeoutMs, OFFICIAL_QUOTA_TIMEOUT_MS);
  const env: NodeJS.ProcessEnv = {
    ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}),
    [OFFICIAL_QUOTA_CHILD_ENV_KEY]: '1',
    [AGY_DISABLE_AUTO_UPDATE_ENV_KEY]: AGY_DISABLE_AUTO_UPDATE_ENV_VALUE,
  };
  return {
    timeout,
    windowsHide: true,
    maxBuffer: OFFICIAL_QUOTA_MAX_BUFFER_BYTES,
    encoding: 'utf8',
    env,
    ...(needsShell(bin, platform) ? { shell: true } : {}),
  };
}

/** 把任意子进程异常收敛成**脱敏**错误码（绝不回传 message / stderr）。 */
export function describeQuotaError(error: unknown): string {
  if (!error || typeof error !== 'object') return 'OFFICIAL_QUOTA_FAILED';
  const record = error as { code?: unknown; killed?: unknown; signal?: unknown };
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  if (record.killed === true) return 'OFFICIAL_QUOTA_TIMEOUT';
  const signal = typeof record.signal === 'string' ? record.signal.trim() : '';
  if (signal) return 'OFFICIAL_QUOTA_ABORTED';
  return 'OFFICIAL_QUOTA_FAILED';
}

/** 官方 CLI 执行选项（支持透传隔离的 `--app-data-dir`）。 */
export interface ExecOfficialQuotaCliOptions {
  timeoutMs?: number;
  appDataDir?: string;
  geminiDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 构造官方额度 CLI 的参数表（纯函数）。
 *
 * 按顺序追加应用数据目录和 Gemini 根目录，拒绝含控制字符的目录。
 */
export function buildOfficialQuotaArgs(appDataDir?: string, geminiDir?: string): string[] {
  const args: string[] = [...OFFICIAL_QUOTA_ARGS];
  const trimmed = typeof appDataDir === 'string' ? appDataDir.trim() : '';
  if (appDataDir && /[\0\r\n]/.test(appDataDir)) {
    throw new Error('Invalid quota app-data directory');
  }
  if (trimmed) args.push('--app-data-dir', trimmed);
  if (geminiDir && /[\0\r\n]/.test(geminiDir)) {
    throw new Error('Invalid quota gemini directory');
  }
  const root = geminiDir?.trim();
  if (root) args.push('--gemini-dir', root);
  return args;
}

/**
 * 执行一次 `agy -p "/usage" --output-format text`，可选透传 `--app-data-dir` 和 `--gemini-dir`，并返回 stdout。
 *
 * - 使用 `stdio: ['ignore', 'pipe', 'pipe']` 彻底关闭 stdin，避免无头模式阻塞等 EOF；
 * - 在系统临时目录执行、注入 `AGY_TAVERN_ACP_CHILD=1`、`windowsHide: true`、超时与 maxBuffer；
 * - Windows 下按候选名平滑重试，兜底 `%LOCALAPPDATA%\agy\bin\agy.exe`，`.cmd` / `.bat` 走安全 `cmd.exe /d /s /c` 转义；
 * - stderr **仅在本进程内**按 {@link OFFICIAL_QUOTA_MAX_STDERR_BYTES} 有界采集，用于把
 *   「账号未通过资格核验 / 未登录」识别成稳定脱敏错误码
 *   （{@link classifyOfficialQuotaStderrCode}）；原文、验证 URL、Token、邮箱与
 *   用户路径绝不进入 `err.message` / `err.code` / 日志 / 返回值；
 * - 失败时 reject 原始 error（由调用方收敛成脱敏错误码）。
 */
export async function execOfficialQuotaCli(
  timeoutOrOptions: number | ExecOfficialQuotaCliOptions = OFFICIAL_QUOTA_TIMEOUT_MS,
  extraOptions?: Omit<ExecOfficialQuotaCliOptions, 'timeoutMs'>,
): Promise<string> {
  // 仅实际查询额度时加载子进程工具，账本读写保持独立。
  const { sanitizeAgyChildEnv } = await import('../shared/agy-child-env.js');
  const rawTimeout =
    typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
      ? timeoutOrOptions.timeoutMs
      : timeoutOrOptions;
  const appDataDir =
    typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
      ? timeoutOrOptions.appDataDir
      : extraOptions?.appDataDir;
  const baseEnv =
    typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null && timeoutOrOptions.env
      ? timeoutOrOptions.env
      : extraOptions?.env ?? process.env;
  const geminiDir = typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
    ? timeoutOrOptions.geminiDir
    : extraOptions?.geminiDir;
  const cliArgs = buildOfficialQuotaArgs(appDataDir, geminiDir);
  const candidates = resolveOfficialQuotaRuntimeCandidates({ platform: process.platform, env: baseEnv });
  const effectiveTimeout = normalizePositiveInt(rawTimeout, OFFICIAL_QUOTA_TIMEOUT_MS);
  return new Promise<string>((resolve, reject) => {
    const attempt = (index: number): void => {
      const bin = candidates[index];
      if (!bin) {
        const fallback: NodeJS.ErrnoException = new Error('agy unavailable');
        fallback.code = 'OFFICIAL_QUOTA_UNAVAILABLE';
        reject(fallback);
        return;
      }
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };
      try {
        const execOpts = buildOfficialQuotaExecOptions(
          effectiveTimeout,
          baseEnv,
          process.platform,
          bin,
        );
        execOpts.env = sanitizeAgyChildEnv(execOpts.env);
        const child = execOpts.shell
          ? (() => {
              const cmdSpec = buildWindowsCmdInvocation(bin, cliArgs, execOpts.env);
              return spawn(cmdSpec.command, cmdSpec.args, {
                cwd: os.tmpdir(),
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: effectiveTimeout,
                windowsHide: execOpts.windowsHide,
                shell: false,
                windowsVerbatimArguments: true,
                env: execOpts.env,
              });
            })()
          : spawn(bin, cliArgs, {
              cwd: os.tmpdir(),
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: effectiveTimeout,
              windowsHide: execOpts.windowsHide,
              env: execOpts.env,
            });
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let overflowed = false;
        // stderr **只在内存里有界保留**，仅用于分类；绝不写日志、绝不进返回值。
        const stderrState = { chunks: [] as Buffer[], bytes: 0, overflowed: false };

        child.stdout.on('data', (chunk: Buffer | string) => {
          if (settled || overflowed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > OFFICIAL_QUOTA_MAX_BUFFER_BYTES) {
            overflowed = true;
            try {
              child.kill();
            } catch {
              // ignore
            }
            const err: NodeJS.ErrnoException = new Error('agy quota buffer overflow');
            err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
            finish(() => reject(err));
            return;
          }
          chunks.push(buf);
        });
        // 有界采集 stderr 供脱敏分类：超限只是停止累积，**继续排空**防止背压阻塞退出。
        child.stderr.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          appendBoundedStderr(stderrState, buf, OFFICIAL_QUOTA_MAX_STDERR_BYTES);
        });
        child.stderr.once('error', () => {
          // stderr 读失败只会让「分类」失效，绝不能影响成功路径与退出码。
        });

        child.once('error', (error: NodeJS.ErrnoException) => {
          const code = String(error?.code ?? '').trim();
          if (CANDIDATE_UNAVAILABLE_CODES.has(code)) {
            finish(() => attempt(index + 1));
            return;
          }
          finish(() => reject(error));
        });

        child.once('close', (code, signal) => {
          if (settled || overflowed) return;
          if (code === 0) {
            finish(() => resolve(Buffer.concat(chunks).toString('utf8')));
            return;
          }
          const err = new Error('agy quota exit non-zero') as NodeJS.ErrnoException & {
            signal?: string | null;
            killed?: boolean;
          };
          if (signal === 'SIGTERM' && child.killed) {
            err.code = 'OFFICIAL_QUOTA_TIMEOUT';
            err.killed = true;
          } else {
            err.code =
              code !== null ? 'OFFICIAL_QUOTA_EXIT_' + String(code) : 'OFFICIAL_QUOTA_ABORTED';
            // 仅在「非 0 退出且非超时」时尝试分类：命中已知脱敏枚举码就覆盖退出码，
            // 未命中一律回落既有 OFFICIAL_QUOTA_EXIT_<n> / OFFICIAL_QUOTA_ABORTED。
            // 红线：这里只读取分类结论，stderr 原文绝不进入 message / code / 日志。
            const classified = classifyOfficialQuotaStderrCode(
              stderrState.bytes > 0 ? Buffer.concat(stderrState.chunks).toString('utf8') : '',
            );
            if (classified) err.code = classified;
          }
          if (signal) err.signal = signal;
          finish(() => reject(err));
        });
      } catch (error) {
        const code = String((error as NodeJS.ErrnoException)?.code ?? '').trim();
        finish(() => CANDIDATE_UNAVAILABLE_CODES.has(code) ? attempt(index + 1) : reject(error));
      }
    };
    attempt(0);
  });
}

/* ------------------------------------------------------------------ *
 * 账本实例
 * ------------------------------------------------------------------ */

/** {@link AcpUsageLedger.append} 的入参（全部可选，缺失按安全默认值处理）。 */
export interface AppendAcpUsageInput {
  chatIdentity?: AcpLedgerChatIdentity;
  rawStTokens?: number | null;
  estimatedSentTokens?: number;
  sourceTurnNumber?: number;
  turnStartedAt?: number;
  ts?: number;
  modelId?: string;
  sessionId?: string;
  chatLabel?: string;
  inputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  ttftMs?: number | null;
  generationMs?: number | null;
  elapsedMs?: number;
  contextUsed?: number | null;
  contextSize?: number | null;
  turnMode?: 'incremental' | 'full';
  sessionRecreated?: boolean;
  prefixChanged?: boolean;
  nodeId?: string;
  nodeName?: string;
}

/** {@link createAcpUsageLedger} 的选项。 */
export interface AcpUsageLedgerOptions {
  /** TT exposes an epoch even before the first turn. */
  initializeEmptyLedger?: boolean;
  dataDir: string;
  maxRecords?: number;
  cooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** 可注入官方 CLI 执行器（单测用；生产默认 execFile 执行 `agy -p "/usage" ...`）。 */
  execUsageCli?: () => Promise<string>;
  logger?: (message: string) => void;
}

/** 账本实例契约。 */
export interface AcpUsageLedger {
  chatRefFor(identity: AcpLedgerChatIdentity): string | undefined;
  getChatRefs(): string[];
  getSessionRecords(nodeId: string, sessionId: string): AcpUsageLedgerRecord[];
  archiveMissingChats(refs: readonly string[]): ReturnType<AcpUsageLedger['archiveChat']>;
  archiveChat(input: { chatRefs?: readonly string[]; legacyLabels?: readonly string[] }): {
    ok: boolean;
    archivedCount: number;
    error?: string;
  };
  /** Stable across appends and restarts, replaced on clear or rebuild. */
  getLedgerEpoch(): string;
  /** Process-local revision for cached record views, advanced only on commit. */
  getLedgerRevision(): number;
  /** Throws LEDGER_WRITE_FAILED if a configured file cannot be replaced. */
  append(input: AppendAcpUsageInput): AcpUsageLedgerRecord;
  /**
   * 方案 C：只读计算某个模型的缓存保鲜估算（**零 IO、绝不写盘**）。
   *
   * @param modelId 当前请求真实生效的模型 ID。
   * @param activeSessionLastTurnAt 当前活跃会话最近一轮完成时间戳（无则 `null`）。
   */
  getCacheFreshness(
    modelId: string,
    activeSessionLastTurnAt: number | null,
  ): AcpCacheFreshnessInfo;
  /**
   * 只读回填：某会话在内存账本里最后一轮完成的时间戳（**零 IO、绝不写盘**）。
   *
   * 完整 ID 按 sessionRef 区分同前缀会话。短 ID 命中多个不同摘要时返回 null，
   * 无摘要的旧记录仅在前缀无歧义时参与回填。
   *
   * 语义：扫描已加载到内存的 records，返回匹配该短会话 ID 的**最大合法正时间戳**
   * ts；sessionId 为空 / 非法、或没有任何匹配记录时一律返回 null（绝不臆造
   * 时间戳）。容器 / 服务重启后内存里的「距上轮」状态已丢失，引擎可据此从本地
   * 账本恢复该会话最后一轮的完成时间。
   *
   * @param sessionId 目标会话 ID（完整 ID 或短 ID 均可）。
   */
  getSessionLastTurnAt(sessionId: string): number | null;
  /** Throws LEDGER_WRITE_FAILED without changing the epoch or records on failure. */
  clear(): void;
  /**
   * 清空当前账号的官方额度快照缓存与冷却（同时落盘去除 `quotaCache`），
   * 并使在途旧刷新失效；**绝不**清空历史 Token 用量账本与每日归档。
   */
  clearQuotaSnapshot(): void;
  getRecords(): AcpUsageLedgerRecord[];
  getQuotaSnapshot(): OfficialQuotaSnapshot;
  /**
   * 显式刷新一次官方额度。
   *
   * @param options.bypassCooldown 为 true 时仅本次跳过冷却（换号成功后需要
   *   立刻把新号额度拉回来）；缺省 false = 100% 既有行为。
   * @param options.minIntervalMs 可选的更长冷却窗口（例如进网页自动刷新使用 10 分钟），
   *   同时校验内存 `lastAttemptAt` 与落盘 `quotaFetchedAt`。
   */
  refreshOfficialQuota(options?: {
    bypassCooldown?: boolean;
    minIntervalMs?: number;
  }): Promise<AcpQuotaRefreshResponse>;
  getUsageOverview(options?: {
    sessionId?: string;
    chatLabel?: string;
    nodeScope?: string;
    activeNodeId?: string;
  }): AcpUsageOverview;
  getDashboard(
    periodRaw: unknown,
    contextUsage: AcpContextUsage | null,
    options?: AcpUsageNodeFilterOptions,
  ): AcpUsageDashboardResponse;
}

/** 账本持久化文件结构（**只含脱敏数值与脱敏元数据**）。 */
interface AcpUsageLedgerStoreFile {
  ledgerEpoch?: string;
  version: number;
  updatedAt: number;
  nextId: number;
  records: AcpUsageLedgerRecord[];
  /** 被滚动上限淘汰的历史记录按自然日折叠成的归档桶（长期统计无损且文件体积有界）。 */
  dailyArchive?: AcpUsageDailyArchiveBucket[];
  lifetimeArchive?: AcpUsageDailyArchiveBucket;
  identityKeyId?: string;
  /** 最近一次手动刷新拿到的官方额度缓存（重启后立即可显，绝不触发自动刷新）。 */
  quotaCache?: {
    pools: OfficialQuotaPool[];
    fetchedAt: number;
  } | null;
}

/** 归一化归档排行表（白名单字段 + 脱敏键名）。 */
function normalizeStoredArchivedRankMap(
  raw: unknown,
  sanitizeKey: (key: string) => string,
): Record<string, AcpUsageArchivedRankEntry> {
  const result: Record<string, AcpUsageArchivedRankEntry> = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [rawKey, rawValue] of Object.entries(raw as Record<string, unknown>)) {
    if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) continue;
    const item = rawValue as Record<string, unknown>;
    const key = sanitizeKey(rawKey);
    if (!key) continue;
    const totalTokens = nonNegativeInt(item.totalTokens);
    const calls = nonNegativeInt(item.calls);
    const inputTokens = nonNegativeInt(item.inputTokens);
    const cachedReadTokens = nonNegativeInt(item.cachedReadTokens);
    const rawRateSum = Number(item.rateSum);
    const rateSum = Number.isFinite(rawRateSum) && rawRateSum > 0 ? round1(rawRateSum) : 0;
    const rateCount = nonNegativeInt(item.rateCount);
    if (calls <= 0 && totalTokens <= 0) continue;
    const existing = result[key];
    if (existing) {
      existing.totalTokens += totalTokens;
      existing.calls += calls;
      existing.inputTokens += inputTokens;
      existing.cachedReadTokens += cachedReadTokens;
      if (rateSum > 0 && rateCount > 0) {
        existing.rateSum = round1(existing.rateSum + rateSum);
        existing.rateCount += rateCount;
      }
    } else {
      result[key] = {
        totalTokens,
        calls,
        inputTokens,
        cachedReadTokens,
        rateSum: rateCount > 0 ? rateSum : 0,
        rateCount: rateSum > 0 ? rateCount : 0,
      };
    }
  }
  return result;
}

/** 归一化单节点归档统计（白名单纯数值 + 脱敏键名）。 */
function normalizeStoredArchiveNodeStats(raw: unknown): AcpUsageDailyArchiveNodeStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const calls = nonNegativeInt(item.calls);
  const totalTokens = nonNegativeInt(item.totalTokens);
  if (calls <= 0 && totalTokens <= 0) return null;
  const hourly: Record<string, AcpUsageArchivedHourEntry> = Object.create(null);
  if (item.hourly && typeof item.hourly === 'object' && !Array.isArray(item.hourly)) {
    for (const [hour, rawHour] of Object.entries(item.hourly as Record<string, unknown>)) {
      if (!ARCHIVE_HOUR_KEY_PATTERN.test(hour)) continue;
      if (!rawHour || typeof rawHour !== 'object' || Array.isArray(rawHour)) continue;
      const hRec = rawHour as Record<string, unknown>;
      const hTokens = nonNegativeInt(hRec.totalTokens);
      const hCalls = nonNegativeInt(hRec.calls);
      if (hTokens <= 0 && hCalls <= 0) continue;
      hourly[hour] = { totalTokens: hTokens, calls: hCalls };
    }
  }
  return {
    calls,
    totalTokens,
    inputTokens: nonNegativeInt(item.inputTokens),
    cachedReadTokens: nonNegativeInt(item.cachedReadTokens),
    cachedWriteTokens: nonNegativeInt(item.cachedWriteTokens),
    outputTokens: nonNegativeInt(item.outputTokens),
    thoughtTokens: nonNegativeInt(item.thoughtTokens),
    ...(Object.keys(hourly).length > 0 ? { hourly } : {}),
    byModel: normalizeStoredArchivedRankMap(item.byModel, (k) => normalizeModelId(k) || 'unknown'),
    byChat: normalizeStoredArchivedRankMap(item.byChat, (k) => sanitizeChatLabel(k)),
  };
}

/** 归一化持久化恢复的按日归档桶列表（脏项自动丢弃、绝不落入正文或密钥）。 */
function normalizeStoredDailyArchive(
  raw: unknown,
): Map<string, AcpUsageDailyArchiveBucket> {
  const archive = new Map<string, AcpUsageDailyArchiveBucket>();
  if (!Array.isArray(raw)) return archive;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const date = typeof item.date === 'string' ? item.date.trim() : '';
    if (!ARCHIVE_DATE_KEY_PATTERN.test(date)) continue;
    const base = normalizeStoredArchiveNodeStats(item);
    if (!base) continue;
    let byNode: Record<string, AcpUsageDailyArchiveNodeStats> | undefined;
    if (item.byNode && typeof item.byNode === 'object' && !Array.isArray(item.byNode)) {
      const normalizedByNode: Record<string, AcpUsageDailyArchiveNodeStats> = Object.create(null);
      for (const [rawNodeId, rawNodeStats] of Object.entries(
        item.byNode as Record<string, unknown>,
      )) {
        const nodeId = sanitizeLedgerNodeId(rawNodeId);
        const stats = normalizeStoredArchiveNodeStats(rawNodeStats);
        if (!stats) continue;
        normalizedByNode[nodeId] = stats;
      }
      if (Object.keys(normalizedByNode).length > 0) {
        byNode = normalizedByNode;
      }
    }
    const bucket: AcpUsageDailyArchiveBucket = {
      date,
      ...base,
      ...(byNode ? { byNode } : {}),
    };
    archive.set(date, bucket);
  }
  return archive;
}

/** 归一化持久化恢复的单个官方额度窗口。 */
function normalizeStoredQuotaWindow(raw: unknown): OfficialQuotaWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const pct = Number(item.remainingPercent);
  if (!Number.isFinite(pct) || pct < 0) return null;
  const unused = item.unused === true;
  const resetAt =
    !unused && typeof item.resetAt === 'string' && item.resetAt.trim()
      ? item.resetAt.trim().slice(0, 64)
      : null;
  return {
    remainingPercent: round1(Math.min(100, pct)),
    resetAt,
    unused: unused || resetAt === null,
  };
}

/** 归一化持久化恢复的官方额度缓存。 */
function normalizeStoredQuotaCache(
  raw: unknown,
): { pools: OfficialQuotaPool[]; fetchedAt: number } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const fetchedAt = positiveIntOrNull(item.fetchedAt);
  if (fetchedAt === null || !Array.isArray(item.pools)) return null;
  const pools: OfficialQuotaPool[] = [];
  for (const entry of item.pools) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const poolName = typeof rec.pool === 'string' ? rec.pool.trim().slice(0, 80) : '';
    if (!poolName) continue;
    const fiveHour = normalizeStoredQuotaWindow(rec.fiveHour);
    const weekly = normalizeStoredQuotaWindow(rec.weekly);
    if (!fiveHour && !weekly) continue;
    pools.push({ pool: poolName, fiveHour, weekly });
  }
  return pools.length > 0 ? { pools, fetchedAt } : null;
}


/** 副本（避免调用方篡改内部缓存）。 */
function clonePool(pool: OfficialQuotaPool): OfficialQuotaPool {
  return {
    pool: pool.pool,
    fiveHour: pool.fiveHour ? { ...pool.fiveHour } : null,
    weekly: pool.weekly ? { ...pool.weekly } : null,
  };
}

/** 安全取正整数 ID（非法返回 null）。 */
function positiveIntOrNull(value: unknown): number | null {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.trunc(numeric);
}

/** 安全取速率类可空数值（非负有限数，保留 1 位小数）。 */
function nullableRate(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return round1(numeric);
}

/** 仅按契约白名单字段重建一条记录（防止脏数据 / 额外敏感字段落盘）。 */
export function isLedgerChatRef(value: unknown): value is string {
  return typeof value === 'string' && /^v1:[a-f0-9]{24}$/.test(value);
}

export function isLedgerLegacyLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && value.trim().length > 0;
}

function turnFields(source: Partial<Record<keyof AppendAcpUsageInput, unknown>>) {
  const result: Partial<AcpUsageLedgerRecord> = {};
  for (const field of ['rawStTokens', 'estimatedSentTokens', 'sourceTurnNumber', 'turnStartedAt'] as const) {
    const value = source[field];
    if (typeof value === 'number' && Number.isSafeInteger(value) &&
        value >= (field === 'sourceTurnNumber' ? 1 : 0)) result[field] = value;
  }
  return result;
}

export function validIdentityPart(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/^(?:\.|\.\.)$/.test(value.trim())
    && !/[/\\\x00-\x1f]/.test(value);
}

function normalizeStoredRecord(raw: unknown): AcpUsageLedgerRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = positiveIntOrNull(record.id);
  if (id === null) return null;
  const ts = Number(record.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const turnMode =
    record.turnMode === 'incremental' || record.turnMode === 'full'
      ? record.turnMode
      : undefined;
  const sessionRecreated = record.sessionRecreated === true ? true : undefined;
  const prefixChanged = record.prefixChanged === true ? true : undefined;
  const nodeId =
    typeof record.nodeId === 'string' && record.nodeId.trim()
      ? sanitizeLedgerNodeId(record.nodeId)
      : undefined;
  const nodeName = sanitizeLedgerNodeName(record.nodeName);
  return {
    id,
    ts: Math.trunc(ts),
    ...turnFields(record),
    ...(isLedgerChatRef(record.chatRef) ? { chatRef: record.chatRef } : {}),
    ...(typeof record.sessionRef === 'string' && /^s1:[a-f0-9]{24}$/.test(record.sessionRef)
      ? { sessionRef: record.sessionRef } : {}),
    modelId: normalizeModelId(record.modelId),
    shortSessionId: sanitizeShortSessionId(record.shortSessionId),
    chatLabel: sanitizeChatLabel(record.chatLabel),
    inputTokens: nonNegativeInt(record.inputTokens),
    cachedReadTokens: nonNegativeInt(record.cachedReadTokens),
    cachedWriteTokens: nonNegativeInt(record.cachedWriteTokens),
    outputTokens: nonNegativeInt(record.outputTokens),
    thoughtTokens: nonNegativeInt(record.thoughtTokens),
    totalTokens: nonNegativeInt(record.totalTokens),
    ttftMs: nullablePositiveNumber(record.ttftMs),
    generationMs: nullablePositiveNumber(record.generationMs),
    elapsedMs: nonNegativeInt(record.elapsedMs),
    tokensPerSec: nullableRate(record.tokensPerSec),
    contextUsed: nullablePositiveNumber(record.contextUsed),
    contextSize: nullablePositiveNumber(record.contextSize),
    cacheHitRate: nullableRate(record.cacheHitRate),
    ...(turnMode ? { turnMode } : {}),
    ...(sessionRecreated ? { sessionRecreated: true } : {}),
    ...(prefixChanged ? { prefixChanged: true } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeName ? { nodeName } : {}),
  };
}

/**
 * 创建本地 ACP 用量账本实例。
 *
 * **防自动轮询红线**：构造函数绝不调用 CLI、绝不注册任何定时器；只有显式
 * `refreshOfficialQuota()` 才会拉起一次 agy 子进程。
 */
export function createAcpUsageLedger(options: AcpUsageLedgerOptions): AcpUsageLedger {
  const dataDir = typeof options?.dataDir === 'string' ? options.dataDir.trim() : '';
  const ledgerFile = dataDir ? path.join(dataDir, LEDGER_FILE_NAME) : '';
  const maxRecords = Number.isSafeInteger(options.maxRecords) && options.maxRecords! > 0
    ? options.maxRecords : undefined;
  let key: Buffer | undefined;
  let identityKeyId: string | undefined;
  const digest = (parts: unknown[]): string | undefined => key &&
    crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex').slice(0, 24);

  function initKey(): void {
    if (!dataDir) return;
    const file = path.join(dataDir, '.ledger-identity.key');
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      if (!fs.existsSync(file)) {
        if (identityKeyId || records.some(r => r.chatRef || r.sessionRef)) return;
        fs.writeFileSync(file, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 });
      }
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size !== 32) return;
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          // 只读挂载 / 文件系统不支持：仅告警，继续读取已有密钥，绝不阻断。
          log('账本身份密钥权限收敛失败，继续读取已有密钥');
        }
      }
      key = fs.readFileSync(file);
      const id = digest(['ledger-key', 1]);
      if (identityKeyId && identityKeyId !== id) key = undefined;
      else identityKeyId = id;
    } catch {
      key = undefined;
    }
  }

  function chatRefFor(identity: AcpLedgerChatIdentity): string | undefined {
    if (!key || !identity || !['character', 'group'].includes(identity.kind) ||
        !validIdentityPart(identity.ownerId) || !validIdentityPart(identity.chatId)) return;
    let owner = identity.ownerId.trim().normalize();
    if (identity.kind === 'character') owner = owner.replace(/\.png$/i, '');
    const chat = identity.chatId.trim().normalize().replace(/\.jsonl$/i, '');
    if (!validIdentityPart(owner) || !validIdentityPart(chat)) return;
    return 'v1:' + digest([1, identity.kind, owner, chat]);
  }

  function sessionRefFor(id: string): string | undefined {
    if (key && typeof id === 'string' && id.trim()) return 's1:' + digest([1, id.trim()]);
  }
  const cooldownMs = normalizePositiveInt(options?.cooldownMs, OFFICIAL_QUOTA_COOLDOWN_MS);
  const timeoutMs = normalizePositiveInt(options?.timeoutMs, OFFICIAL_QUOTA_TIMEOUT_MS);
  const clock: () => number =
    typeof options?.now === 'function' ? options.now : () => Date.now();
  const logger: (message: string) => void =
    typeof options?.logger === 'function' ? options.logger : () => undefined;
  const execUsageCli: () => Promise<string> =
    typeof options?.execUsageCli === 'function'
      ? options.execUsageCli
      : () => execOfficialQuotaCli(timeoutMs);

  /** 安全读取当前时钟（异常 / 非法值回落系统时间，绝不抛错）。 */
  const nowMs = (): number => {
    try {
      const value = Number(clock());
      return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
    } catch {
      return Date.now();
    }
  };

  const log = (message: string): void => {
    try {
      logger(message);
    } catch {
      // 日志失败绝不影响账本。
    }
  };

  let records: AcpUsageLedgerRecord[] = [];
  let dailyArchive = new Map<string, AcpUsageDailyArchiveBucket>();
  let lifetimeArchive = emptyLifetime();
  let ledgerRevision = 0;
  let indexRevision = -1;
  let stepRevision = -1;
  let cachedIndex: ReturnType<typeof indexUsageRecords> | undefined;
  const sessions = new Map<string, AcpUsageLedgerRecord[]>();
  const shortRefs = new Map<string, Set<string>>();
  const invalidateIndexes = (): void => {
    ledgerRevision += 1;
    sessions.clear();
    shortRefs.clear();
    cachedIndex = undefined;
  };
  let ledgerEpoch: string = crypto.randomUUID();
  let needsEpochWrite = false;
  let nextId = 1;
  let quotaPools: OfficialQuotaPool[] = [];
  let quotaFetchedAt: number | null = null;
  let quotaError: string | null = null;
  let lastAttemptAt: number | null = null;
  let inFlight: Promise<AcpQuotaRefreshResponse> | null = null;
  let quotaGeneration = 0;

  /* ---------------- 持久化 ---------------- */

  const load = (): void => {
    if (!ledgerFile) return;
    let text = '';
    try {
      text = fs.readFileSync(ledgerFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        needsEpochWrite = !!options.initializeEmptyLedger;
      } else if (options.initializeEmptyLedger) {
        throw new Error('LEDGER_READ_FAILED');
      }
      return;
    }
    needsEpochWrite = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log('用量账本解析失败，已按空账本启动');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const store = parsed as Partial<AcpUsageLedgerStoreFile>;
    if (Array.isArray(store.records) && typeof store.ledgerEpoch === 'string' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(store.ledgerEpoch)) {
      ledgerEpoch = store.ledgerEpoch;
      needsEpochWrite = false;
    }
    dailyArchive = normalizeStoredDailyArchive(store.dailyArchive);
    lifetimeArchive = normalizeStoredDailyArchive([store.lifetimeArchive]).get(LIFETIME_DATE) ?? emptyLifetime();
    if (typeof store.identityKeyId === 'string' && /^[a-f0-9]{24}$/.test(store.identityKeyId)) {
      identityKeyId = store.identityKeyId;
    }
    pruneDailyArchive(dailyArchive, lifetimeArchive);
    const restored: AcpUsageLedgerRecord[] = [];
    let maxSeenId = 0;
    if (Array.isArray(store.records)) {
      for (const entry of store.records as unknown[]) {
        const record = normalizeStoredRecord(entry);
        if (!record) continue;
        restored.push(record);
        if (record.id > maxSeenId) maxSeenId = record.id;
      }
    }
    const storedNextId = positiveIntOrNull(store.nextId) ?? 0;
    nextId = Math.max(storedNextId, maxSeenId + 1, 1);
    const overflow = maxRecords === undefined ? 0 : restored.length - maxRecords;
    if (overflow > 0) {
      for (const evicted of restored.slice(0, overflow)) {
        foldRecordIntoDailyArchive(dailyArchive, evicted);
      }
      pruneDailyArchive(dailyArchive, lifetimeArchive);
      records = restored.slice(overflow);
    } else {
      records = restored;
    }
    const cachedQuota = normalizeStoredQuotaCache(store.quotaCache);
    if (cachedQuota) {
      quotaPools = cachedQuota.pools;
      quotaFetchedAt = cachedQuota.fetchedAt;
    }
  };

  const persist = (
    rows = records, days = dailyArchive, lifetime = lifetimeArchive, next = nextId, epoch = ledgerEpoch,
  ): boolean => {
    if (!ledgerFile) return false;
    const archivedList = Array.from(days.values());
    const payload: AcpUsageLedgerStoreFile = {
      version: ACP_USAGE_LEDGER_VERSION,
      updatedAt: nowMs(),
      nextId: next,
      ledgerEpoch: epoch,
      records: rows,
      identityKeyId,
      ...(lifetime.calls ? { lifetimeArchive: lifetime } : {}),
      ...(archivedList.length > 0 ? { dailyArchive: archivedList } : {}),
      ...(quotaPools.length > 0 && quotaFetchedAt !== null
        ? {
            quotaCache: {
              pools: quotaPools.map(clonePool),
              fetchedAt: quotaFetchedAt,
            },
          }
        : {}),
    };
    const tempPath =
      ledgerFile +
      '.' +
      String(process.pid) +
      '.' +
      String(nowMs()) +
      '.' +
      crypto.randomBytes(6).toString('hex') +
      '.tmp';
    try {
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tempPath, ledgerFile);
      return true;
    } catch (error) {
      log('用量账本写入失败 code=' + describeQuotaError(error));
      return false;
    } finally {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // 临时文件清理失败绝不影响账本。
      }
    }
  };

  /* ---------------- 账本读写 ---------------- */

  const append = (input: AppendAcpUsageInput): AcpUsageLedgerRecord => {
    const source: AppendAcpUsageInput =
      input && typeof input === 'object' ? input : {};
    const rawTs = Number(source.ts);
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.trunc(rawTs) : nowMs();
    const inputTokens = nonNegativeInt(source.inputTokens);
    const cachedReadTokens = nonNegativeInt(source.cachedReadTokens);
    const cachedWriteTokens = nonNegativeInt(source.cachedWriteTokens);
    const outputTokens = nonNegativeInt(source.outputTokens);
    const thoughtTokens = nonNegativeInt(source.thoughtTokens);
    const providedTotal = nonNegativeInt(source.totalTokens);
    const totalTokens =
      providedTotal > 0
        ? providedTotal
        : inputTokens +
          cachedReadTokens +
          cachedWriteTokens +
          outputTokens +
          thoughtTokens;
    const elapsedMs = nonNegativeInt(source.elapsedMs);
    const generationMs = nullablePositiveNumber(source.generationMs);
    const turnMode =
      source.turnMode === 'incremental' || source.turnMode === 'full'
        ? source.turnMode
        : undefined;
    const sessionRecreated = source.sessionRecreated === true ? true : undefined;
    const prefixChanged = source.prefixChanged === true ? true : undefined;
    const hasExplicitNodeId =
      typeof source.nodeId === 'string' && source.nodeId.trim().length > 0;
    const nodeId = hasExplicitNodeId ? sanitizeLedgerNodeId(source.nodeId) : undefined;
    const nodeName = sanitizeLedgerNodeName(source.nodeName);
    const chatRef = source.chatIdentity && chatRefFor(source.chatIdentity);
    const sessionRef = sessionRefFor(source.sessionId ?? '');
    const record: AcpUsageLedgerRecord = {
      id: nextId,
      ...turnFields(source),
      ...(chatRef ? { chatRef } : {}),
      ...(sessionRef ? { sessionRef } : {}),
      ts,
      modelId: normalizeModelId(source.modelId),
      // 极短的合法 ID 也必须至少隐去一位。精确匹配始终走完整摘要。
      shortSessionId: sanitizeShortSessionId(source.sessionId).slice(0,
        Math.max(0, (typeof source.sessionId === 'string' ? source.sessionId.trim().length : 0) - 1)),
      chatLabel: sanitizeChatLabel(typeof source.chatLabel === 'string'
        ? source.chatLabel.split('::')[0] : undefined),
      inputTokens,
      cachedReadTokens,
      cachedWriteTokens,
      outputTokens,
      thoughtTokens,
      totalTokens,
      ttftMs: nullablePositiveNumber(source.ttftMs),
      generationMs,
      elapsedMs,
      tokensPerSec: computeTokensPerSec(
        outputTokens,
        thoughtTokens,
        generationMs,
        elapsedMs,
      ),
      contextUsed: nullablePositiveNumber(source.contextUsed),
      contextSize: nullablePositiveNumber(source.contextSize),
      cacheHitRate: computeCacheHitRate(inputTokens, cachedReadTokens),
      ...(turnMode ? { turnMode } : {}),
      ...(sessionRecreated ? { sessionRecreated: true } : {}),
      ...(prefixChanged ? { prefixChanged: true } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(nodeName ? { nodeName } : {}),
    };
    const rows = [...records, record];
    const overflow = maxRecords === undefined ? 0 : rows.length - maxRecords;
    const days = overflow > 0 ? structuredClone(dailyArchive) : dailyArchive;
    const lifetime = overflow > 0 ? structuredClone(lifetimeArchive) : lifetimeArchive;
    if (overflow > 0) {
      for (const evicted of rows.splice(0, overflow)) foldRecordIntoDailyArchive(days, evicted);
      pruneDailyArchive(days, lifetime);
    }
    if (ledgerFile && !persist(rows, days, lifetime, nextId + 1)) throw new Error('LEDGER_WRITE_FAILED');
    records = rows;
    dailyArchive = days;
    lifetimeArchive = lifetime;
    nextId += 1;
    invalidateIndexes();
    return { ...record };
  };

  const archiveChat: AcpUsageLedger['archiveChat'] = (input) => {
    const { chatRefs = [], legacyLabels = [] } = input ?? {};
    if (!Array.isArray(chatRefs) || !Array.from(chatRefs).every(isLedgerChatRef) ||
        !Array.isArray(legacyLabels) || !Array.from(legacyLabels).every(isLedgerLegacyLabel)) {
      return { ok: false, archivedCount: 0, error: 'INVALID_CHAT_REFS' };
    }
    const refs = new Set(chatRefs);
    const labels = new Set(legacyLabels);
    const count = refs.size + labels.size;
    if (!count || count > 50) {
      return { ok: false, archivedCount: 0, error: 'INVALID_CHAT_REFS' };
    }
    return archiveMatching(refs, labels);
  };

  // 后台核验可能一次确认超过 50 个缺失引用，仍在同一事务中提交。
  function archiveMatching(refs: Set<string>, labels: Set<string>): ReturnType<AcpUsageLedger['archiveChat']> {
    const matched: AcpUsageLedgerRecord[] = [];
    const remaining: AcpUsageLedgerRecord[] = [];
    for (const row of records) {
      const selected = row.chatRef ? refs.has(row.chatRef) : labels.has(row.chatLabel);
      (selected ? matched : remaining).push(row);
    }
    if (!matched.length) return { ok: true, archivedCount: 0 };

    const days = new Map(dailyArchive);
    const lifetime = normalizeStoredDailyArchive([lifetimeArchive]).get(LIFETIME_DATE) ?? emptyLifetime();
    for (const row of matched) {
      const date = dayKey(row.ts);
      const old = dailyArchive.get(date);
      if (old && days.get(date) === old) {
        days.set(date, normalizeStoredDailyArchive([old]).get(date)!);
      }
      foldRecordIntoDailyArchive(days, row);
    }
    pruneDailyArchive(days, lifetime);
    if (!persist(remaining, days, lifetime)) {
      return { ok: false, archivedCount: 0, error: 'LEDGER_WRITE_FAILED' };
    }
    records = remaining;
    dailyArchive = days;
    lifetimeArchive = lifetime;
    invalidateIndexes();
    return { ok: true, archivedCount: matched.length };
  }

  function getSessionRecords(nodeId: string, sessionId: string): AcpUsageLedgerRecord[] {
    const short = sanitizeShortSessionId(sessionId);
    if (!short || sanitizeLedgerNodeId(nodeId) !== nodeId || (!key && identityKeyId)) return [];
    if (indexRevision !== ledgerRevision) {
      for (const row of records) {
        const node = resolveRecordNodeId(row) + ':';
        const id = node + (row.sessionRef ?? row.shortSessionId);
        const bucket = sessions.get(id) ?? [];
        bucket.push(row);
        sessions.set(id, bucket);
        if (row.sessionRef) {
          const key = node + row.shortSessionId;
          const refs = shortRefs.get(key) ?? new Set<string>();
          refs.add(row.sessionRef);
          shortRefs.set(key, refs);
        }
      }
      indexRevision = ledgerRevision;
    }
    const node = nodeId + ':';
    const ref = sessionRefFor(sessionId);
    const exact = ref ? sessions.get(node + ref) ?? [] : [];
    const refs = shortRefs.get(node + short);
    const legacy = (!refs || (ref && refs.size === 1 && refs.has(ref)))
      ? sessions.get(node + short) ?? [] : [];
    return [...exact, ...legacy].map(row => ({ ...row }));
  }

  const clear = (): void => {
    const epoch = crypto.randomUUID();
    const days = new Map<string, AcpUsageDailyArchiveBucket>();
    const lifetime = emptyLifetime();
    if (ledgerFile && !persist([], days, lifetime, 1, epoch)) throw new Error('LEDGER_WRITE_FAILED');
    records = [];
    dailyArchive = days;
    lifetimeArchive = lifetime;
    ledgerEpoch = epoch;
    nextId = 1;
    invalidateIndexes();
  };

  const clearQuotaSnapshot = (): void => {
    quotaGeneration += 1;
    quotaPools = [];
    quotaFetchedAt = null;
    quotaError = null;
    lastAttemptAt = null;
    inFlight = null;
    persist();
  };

  const getRecords = (): AcpUsageLedgerRecord[] =>
    records.map((record) => ({ ...record }));

  /* ---------------- 官方额度 ---------------- */

  const cooldownRemainingMs = (): number => {
    if (lastAttemptAt === null) return 0;
    const elapsed = nowMs() - lastAttemptAt;
    if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
    const remaining = cooldownMs - elapsed;
    return remaining > 0 ? remaining : 0;
  };

  const getQuotaSnapshot = (): OfficialQuotaSnapshot => {
    const remainingMs = cooldownRemainingMs();
    const snapshot: OfficialQuotaSnapshot = {
      available: quotaPools.length > 0,
      pools: quotaPools.map(clonePool),
      fetchedAt: quotaFetchedAt,
      cooldownRemainingSec: remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0,
    };
    if (quotaError) snapshot.error = quotaError;
    return snapshot;
  };

  const runRefresh = async (generation: number): Promise<AcpQuotaRefreshResponse> => {
    // 冷却以「执行开始」为起点：无论成败都进入冷却，杜绝高频刷屏。
    lastAttemptAt = nowMs();
    try {
      const stdout = await execUsageCli();
      if (generation !== quotaGeneration) {
        return {
          ok: false,
          refreshed: false,
          cooldown: false,
          quota: getQuotaSnapshot(),
        };
      }
      const pools = parseAgyUsageTsv(typeof stdout === 'string' ? stdout : '');
      if (pools.length === 0) {
        quotaError = 'OFFICIAL_QUOTA_UNPARSEABLE';
        log('官方额度输出无可解析数据 code=OFFICIAL_QUOTA_UNPARSEABLE');
        return {
          ok: false,
          refreshed: false,
          cooldown: false,
          quota: getQuotaSnapshot(),
        };
      }
      quotaPools = pools;
      quotaFetchedAt = nowMs();
      quotaError = null;
      persist();
      return { ok: true, refreshed: true, cooldown: false, quota: getQuotaSnapshot() };
    } catch (error) {
      if (generation !== quotaGeneration) {
        return {
          ok: false,
          refreshed: false,
          cooldown: false,
          quota: getQuotaSnapshot(),
        };
      }
      // 失败**绝不覆盖**已有缓存，只更新脱敏错误码。
      quotaError = describeQuotaError(error);
      log('官方额度查询失败 code=' + quotaError);
      return {
        ok: false,
        refreshed: false,
        cooldown: false,
        quota: getQuotaSnapshot(),
      };
    }
  };

  /**
   * 显式刷新一次官方额度（唯一会拉起子进程的入口）。
   *
   * - 飞行中：并发请求**复用同一个 Promise**，绝不重复执行 CLI；
   * - 冷却中：直接返回 `{ ok: true, refreshed: false, cooldown: true }`；
   * - 否则：执行一次 agy -p "/usage" --output-format text，失败只更新脱敏错误码。
   *
   * options.bypassCooldown === true 时仅本次跳过冷却（换号后强刷一次），缺省
   * false 保持既有 60s 冷却与全部既有单测行为不变。
   */
  const refreshOfficialQuota = (options?: {
    bypassCooldown?: boolean;
    minIntervalMs?: number;
  }): Promise<AcpQuotaRefreshResponse> => {
    if (inFlight) return inFlight;
    if (options?.bypassCooldown !== true) {
      const customMinInterval =
        typeof options?.minIntervalMs === 'number' &&
        Number.isFinite(options.minIntervalMs) &&
        options.minIntervalMs > 0
          ? options.minIntervalMs
          : null;
      if (customMinInterval !== null) {
        // 自动刷新同时参考内存 lastAttemptAt（防失败死循环）与落盘 quotaFetchedAt（防重启后重复刷）。
        const now = nowMs();
        const validAt = (at: number | null) => at !== null && Number.isFinite(at) && at > 0 && at <= now ? at : 0;
        const lastBaseline = Math.max(validAt(lastAttemptAt), validAt(quotaFetchedAt));
        if (lastBaseline > 0) {
          const elapsed = now - lastBaseline;
          if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < customMinInterval) {
            return Promise.resolve({
              ok: true,
              refreshed: false,
              cooldown: true,
              quota: getQuotaSnapshot(),
            });
          }
        }
      } else if (cooldownRemainingMs() > 0) {
        return Promise.resolve({
          ok: true,
          refreshed: false,
          cooldown: true,
          quota: getQuotaSnapshot(),
        });
      }
    }
    const task = runRefresh(quotaGeneration);
    inFlight = task;
    const settle = (): void => {
      if (inFlight === task) inFlight = null;
    };
    task.then(settle, settle);
    return task;
  };

  /* ---------------- 看板 ---------------- */

  const getDashboard = (
    periodRaw: unknown,
    contextUsage: AcpContextUsage | null,
    filterOptions?: AcpUsageNodeFilterOptions,
  ): AcpUsageDashboardResponse => {
    if (filterOptions?.includeRecords !== false && stepRevision !== ledgerRevision) {
      cachedIndex = indexUsageRecords(records);
      stepRevision = ledgerRevision;
    }
    return buildUsageDashboard({
      records, current: nowMs(), periodRaw, contextUsage, quota: getQuotaSnapshot(),
      dailyArchive, lifetimeArchive, filterOptions, cachedIndex,
    });
  };

  /**
   * 方案 C：只读计算缓存保鲜估算（**零 IO、绝不写盘**）。
   *
   * 直接复用内存里的脱敏记录；即使账本文件不存在也只是返回参考值 / 未知。
   */
  const getCacheFreshness = (
    modelId: string,
    activeSessionLastTurnAt: number | null,
  ): AcpCacheFreshnessInfo =>
    computeModelCacheFreshness(records, modelId, activeSessionLastTurnAt);

  /** 前缀匹配放行的最短长度（与 isValidAcpSessionId 的下限同口径）。 */
  const SHORT_SESSION_ID_MIN_PREFIX = 8;

  /**
   * 判断一条账本记录的短会话 ID 是否命中目标短会话 ID。
   *
   * 精确等值优先（双方同走 sanitizeShortSessionId 截断口径）；调用方只提供到
   * 更短前缀时，仅在不少于 SHORT_SESSION_ID_MIN_PREFIX 个字符时才允许前缀命中，
   * 杜绝过短前缀把其它会话的记录也算进来。
   */
  const matchShortSession = (rawRecordShortId: unknown, wanted: string): boolean => {
    const short = sanitizeShortSessionId(rawRecordShortId);
    if (!short) return false;
    if (short === wanted) return true;
    return wanted.length >= SHORT_SESSION_ID_MIN_PREFIX && short.startsWith(wanted);
  };

  /**
   * 只读回填：某会话在内存账本里最后一轮完成的时间戳（零 IO、绝不写盘）。
   *
   * 短 ID 的摘要与完整 ID 的摘要不同，因此只对完整 ID 强制校验摘要。
   */
  const getSessionLastTurnAt = (sessionId: string): number | null => {
    const cleaned = cleanSessionId(sessionId);
    if (!cleaned) return null;
    const wanted = cleaned.slice(0, SHORT_SESSION_ID_MAX_LENGTH);
    const isFullId = cleaned.length > SHORT_SESSION_ID_MAX_LENGTH;
    const ref = sessionRefFor(sessionId);
    // 与 getSessionRecords 同口径的短 ID 多 sessionRef 碰撞防护：
    // 同一短 ID（或前缀）命中多个不同 sessionRef 时，只有精确 sessionRef 命中可被采用，
    // 绝不允许把同前缀的其它会话 ts 串进当前会话。
    const matchedRefs = new Set<string>();
    let exact: number | null = null;
    let latest: number | null = null;
    for (const record of records) {
      if (!record) continue;
      const ts = Number(record.ts);
      const normalized = Number.isFinite(ts) && ts > 0 ? Math.trunc(ts) : null;
      const sameRef = Boolean(ref && record.sessionRef === ref);
      if (sameRef) {
        if (normalized !== null && (exact === null || normalized > exact)) exact = normalized;
        continue;
      }
      if (!matchShortSession(record.shortSessionId, wanted)) continue;
      if (record.sessionRef) matchedRefs.add(record.sessionRef);
      if (normalized !== null && (latest === null || normalized > latest)) latest = normalized;
    }
    if (exact !== null) return exact;
    if (matchedRefs.size > 1) return null;
    // 完整会话 ID 未命中精确摘要时，短 ID 回退只允许无带摘要会话歧义的旧记录。
    if (isFullId && matchedRefs.size === 1) return null;
    return latest;
  };

  const getUsageOverview = (
    opts: {
      sessionId?: string;
      chatLabel?: string;
      nodeScope?: string;
      activeNodeId?: string;
    } = {},
  ): AcpUsageOverview =>
    buildUsageOverview(records, {
      sessionId: opts.sessionId,
      chatLabel: opts.chatLabel,
      nowMs: nowMs(),
      archivedDays: Array.from(dailyArchive.values()),
      ...(opts.nodeScope !== undefined ? { nodeScope: opts.nodeScope } : {}),
      ...(opts.activeNodeId !== undefined ? { activeNodeId: opts.activeNodeId } : {}),
    });

  load();
  initKey();
  if (needsEpochWrite) {
    const persisted = persist();
    if (!persisted && options.initializeEmptyLedger) throw new Error('LEDGER_WRITE_FAILED');
  }

  return {
    getLedgerEpoch: () => ledgerEpoch,
    getLedgerRevision: () => ledgerRevision,
    chatRefFor,
    getChatRefs: () => [...new Set(records.flatMap(r => r.chatRef ? [r.chatRef] : []))],
    getSessionRecords,
    archiveChat,
    archiveMissingChats: refs => archiveMatching(new Set(refs), new Set()),
    append,
    clear,
    clearQuotaSnapshot,
    getRecords,
    getQuotaSnapshot,
    refreshOfficialQuota,
    getCacheFreshness,
    getSessionLastTurnAt,
    getUsageOverview,
    getDashboard,
  };
}
