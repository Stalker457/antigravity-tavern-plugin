/**
 * ACP 本地用量账本 + 官方额度按需解析（纯 `node:*`，零第三方依赖）。
 *
 * 职责（严格限定，绝不触碰 ST 宿主与 ACP 驱动内部）：
 * 1. **本地脱敏用量账本**：`<dataDir>/acp-usage-ledger.json` 的 Windows 原子持久化、
 *    滚动上限（默认 {@link MAX_LEDGER_RECORDS}）与清空；只落盘数值与脱敏元数据，
 *    **绝不**写入任何 prompt / reply / secret / token 正文。
 * 2. **纯函数周期聚合**：`today` / `7d` / `30d` / `all` 的汇总、三色构成比例、
 *    按小时 / 按天趋势桶与峰值、按模型 / 按会话排行（**不含任何美元费用列**）。
 * 3. **100% 合规的官方额度按需查询**：显式调用时执行一次
 *    `agy -p "/usage" --output-format text`（注入 `AGY_TAVERN_ACP_CHILD=1`、
 *    `windowsHide`、15s 超时、零内部 RPC），动态解析 4 列 TSV，并内置
 *    最小冷却与单并发飞行中去重。
 *
 * 红线：
 * - **严禁任何定时器轮询**：本模块不注册任何周期定时器，也不在构造时自动调 CLI；
 *   只有显式 `refreshOfficialQuota()` 才会触发**一次**子进程。
 * - 子进程参数**恒为静态常量** {@link OFFICIAL_QUOTA_ARGS}，绝不把任何外部输入拼进
 *   shell 命令，杜绝命令注入。
 * - 任何异常都降级为脱敏错误码，绝不把子进程 stderr / 环境变量 / 密钥回传给调用方。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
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

/** 账本滚动上限（默认值，可通过 options 覆盖）。 */
export const MAX_LEDGER_RECORDS = 500;
/** 按日归档桶的最大保留天数（约 3 年，防止极长期运行导致文件无限增长）。 */
export const MAX_DAILY_ARCHIVE_DAYS = 1095;
/** 官方额度手动查询的最小冷却时间（毫秒，30 秒）。 */
export const OFFICIAL_QUOTA_COOLDOWN_MS = 30_000;
/** 进入网页时自动静默刷新官方额度的冷却时间（毫秒，10 分钟）。 */
export const OFFICIAL_QUOTA_AUTO_COOLDOWN_MS = 10 * 60 * 1000;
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
 * 官方额度查询的**脱敏**账号资格错误码（供后端与前端文案映射共用）。
 *
 * - {@link OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE}：账号未通过 Antigravity 资格核验；
 * - {@link OFFICIAL_QUOTA_NOT_SIGNED_IN}：未登录 / 登录态失效。
 *
 * 两者都只承载「分类结论」，绝不携带 stderr 原文。
 */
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
    code: OFFICIAL_QUOTA_ACCOUNT_NOT_ELIGIBLE,
    pattern: /eligibility\s+check\s+failed|not\s+eligible\s+for\s+antigravity|verify\s+your\s+account/i,
  },
  {
    code: OFFICIAL_QUOTA_NOT_SIGNED_IN,
    pattern: /not\s+logged\s+in|not\s+authenticated|unauthenticated|please\s+sign\s+in|login\s+required|authentication\s+required/i,
  },
];
/** 聊天标签脱敏后的最大长度。 */
export const CHAT_LABEL_MAX_LENGTH = 48;
/** 聊天标签无法脱敏时使用的兜底文案。 */
export const UNNAMED_CHAT_LABEL = '未命名会话';
/** 短会话 ID 的保留长度。 */
export const SHORT_SESSION_ID_MAX_LENGTH = 12;
/** 缺省（缺省 / 非法）用量周期。 */
export const DEFAULT_USAGE_PERIOD: AcpUsagePeriod = 'today';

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

/** 安全取非负整数（缺失 / 非法 / 负值一律按 0 处理，绝不抛错）。 */
function nonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/** 安全取「非负整数或 null」（用于 ttft / generation 这类可缺失的耗时）。 */
function nullablePositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.trunc(numeric);
}

/** 归一化正整数选项（非法值回落默认值）。 */
function normalizePositiveInt(value: unknown, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.trunc(numeric);
}

/** 保留 1 位小数。 */
function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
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

/** 归一化任意来源的用量周期（缺省 / 非法回落 `today`）。 */
export function normalizeUsagePeriod(raw: unknown): AcpUsagePeriod {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'today') return 'today';
  if (value === '7d') return '7d';
  if (value === '30d') return '30d';
  if (value === 'all') return 'all';
  return DEFAULT_USAGE_PERIOD;
}

/**
 * 疑似密钥 / 凭据的标签特征（命中即整体回落为 {@link UNNAMED_CHAT_LABEL}）。
 *
 * 覆盖：Bearer、`sk-*`、api key / access token 一类的键名、常见云厂商前缀、
 * JWT 三段式，以及任何 32 字符以上的连续长串（典型密钥形态）。
 */
const SENSITIVE_LABEL_PATTERNS: readonly RegExp[] = [
  /\bbearer\b/i,
  /\bsk-[A-Za-z0-9_-]{6,}/,
  /\bapi[\s_-]?key\b/i,
  /\b(?:access|refresh|auth|id)?[\s_-]?token\b/i,
  /\bsecret\b/i,
  /\bpassw(?:or)?d\b/i,
  /\bauthorization\b/i,
  /\bcookie\b/i,
  /\bgh[pousr]_[A-Za-z0-9]{10,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /[A-Za-z0-9_-]{32,}/,
];

/**
 * 脱敏聊天标签（纯函数）。
 *
 * - 去除全部控制字符并折叠连续空白；
 * - 截断至最多 {@link CHAT_LABEL_MAX_LENGTH} 个字符；
 * - 疑似密钥 / bearer / token 模式或空串一律回落 {@link UNNAMED_CHAT_LABEL}。
 */
export function sanitizeChatLabel(raw: unknown): string {
  if (typeof raw !== 'string') return UNNAMED_CHAT_LABEL;
  const flattened = raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!flattened) return UNNAMED_CHAT_LABEL;
  if (SENSITIVE_LABEL_PATTERNS.some((pattern) => pattern.test(flattened))) {
    return UNNAMED_CHAT_LABEL;
  }
  const truncated = flattened.slice(0, CHAT_LABEL_MAX_LENGTH).trim();
  return truncated || UNNAMED_CHAT_LABEL;
}

/** 脱敏短会话 ID（只保留安全字符与固定长度，绝不落盘完整会话 ID）。 */
export function sanitizeShortSessionId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned.slice(0, SHORT_SESSION_ID_MAX_LENGTH);
}

/**
 * 计算每秒输出 Token（含思考 Token）。
 *
 * - 分子为 `outputTokens + thoughtTokens`，`<= 0` 时返回 `null`；
 * - 分母优先取 `generationMs`（`>= 50ms` 才采用），过短 / 缺失时回退
 *   `elapsedMs`（同样要求 `>= 50ms`），仍不满足则返回 `null`；
 * - 结果保留 1 位小数。
 */
export function computeTokensPerSec(
  outputTokens: number,
  thoughtTokens: number,
  generationMs: number | null | undefined,
  elapsedMs: number | null | undefined,
): number | null {
  const numerator = nonNegativeInt(outputTokens) + nonNegativeInt(thoughtTokens);
  if (numerator <= 0) return null;
  const minimumDenominatorMs = 50;
  let denominator = Number(generationMs);
  if (!Number.isFinite(denominator) || denominator < minimumDenominatorMs) {
    denominator = Number(elapsedMs);
  }
  if (!Number.isFinite(denominator) || denominator < minimumDenominatorMs) {
    return null;
  }
  return round1(numerator / (denominator / 1000));
}

/**
 * 计算前缀缓存命中率（与 `src/st-ui-extension/ui-lock.ts` 的
 * `computeAcpCacheHit` **完全同口径**）。
 *
 * - 分母恒为 `inputTokens + cachedReadTokens`，任一项非正按 0 处理；
 *   该口径天然保证命中率 `<= 100%`，绝不会出现除零或越界；
 * - 分母为 0 时返回 `null`（调用方必须隐藏该指标，绝不显示 0%）；
 * - 返回值范围 `0..100`，保留 1 位小数。
 *
 * 说明：账本中的 `inputTokens` 是「新增输入」、`cachedReadTokens` 是
 * 「缓存命中读取」，与 `ui-lock.ts` 的同名字段拆分口径逐字一致，
 * 因此状态栏徽标与用量看板显示的命中率逐位相同。
 */
export function computeCacheHitRate(
  inputTokens: number,
  cachedReadTokens: number,
): number | null {
  const cachedRead = nonNegativeInt(cachedReadTokens);
  const input = nonNegativeInt(inputTokens);
  const denominator = input + cachedRead;
  if (denominator <= 0) return null;
  const percent = (cachedRead / denominator) * 100;
  if (!Number.isFinite(percent)) return null;
  return round1(Math.min(100, Math.max(0, percent)));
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
 * - 忽略空行与非 4 列噪音行（进度提示、表头等）；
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
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const cells = rawLine.split('\t').map((cell) => cell.trim());
    if (cells.length !== 4) continue;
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
 * Windows 上官方 CLI 常以 `agy.cmd` 分发，直接 `execFile('agy')` 会 ENOENT，
 * 因此按 `agy` → `agy.exe` → `agy.cmd` 依次尝试；其它平台只试 `agy`。
 */
export function resolveOfficialQuotaCommandCandidates(
  platform: string = process.platform,
): string[] {
  if (platform === 'win32') return ['agy', 'agy.exe', 'agy.cmd'];
  return ['agy'];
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

/**
 * 执行一次 `agy -p "/usage" --output-format text` 并返回 stdout。
 *
 * - 参数**恒定**为 {@link OFFICIAL_QUOTA_ARGS} 静态常量，绝不拼接任何外部输入；
 * - 使用 `stdio: ['ignore', 'pipe', 'pipe']` 彻底关闭 stdin，避免无头模式阻塞等 EOF；
 * - 在系统临时目录执行、注入 `AGY_TAVERN_ACP_CHILD=1`、`windowsHide: true`、超时与 maxBuffer；
 * - Windows 下按候选名平滑重试，兜底 `%LOCALAPPDATA%\agy\bin\agy.exe`，只有 `.cmd` 才启用 shell；
 * - stderr **仅在本进程内**按 {@link OFFICIAL_QUOTA_MAX_STDERR_BYTES} 有界采集，用于把
 *   「账号未通过资格核验 / 未登录」识别成稳定脱敏错误码
 *   （{@link classifyOfficialQuotaStderrCode}）；原文、验证 URL、Token、邮箱与
 *   用户路径绝不进入 `err.message` / `err.code` / 日志 / 返回值；
 * - 失败时 reject 原始 error（由调用方收敛成脱敏错误码）。
 */
export function execOfficialQuotaCli(
  timeoutMs: number = OFFICIAL_QUOTA_TIMEOUT_MS,
): Promise<string> {
  const candidates = [...resolveOfficialQuotaCommandCandidates()];
  if (process.platform === 'win32') {
    const localAppData =
      typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.trim()
        ? process.env.LOCALAPPDATA.trim()
        : path.join(os.homedir(), 'AppData', 'Local');
    const directExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (!candidates.includes(directExe) && fs.existsSync(directExe)) {
      candidates.push(directExe);
    }
  }
  const effectiveTimeout = normalizePositiveInt(timeoutMs, OFFICIAL_QUOTA_TIMEOUT_MS);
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
          process.env,
          process.platform,
          bin,
        );
        const child = spawn(bin, [...OFFICIAL_QUOTA_ARGS], {
          cwd: os.tmpdir(),
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: effectiveTimeout,
          windowsHide: execOpts.windowsHide,
          env: execOpts.env,
          ...(execOpts.shell ? { shell: true } : {}),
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
        finish(() => reject(error));
      }
    };
    attempt(0);
  });
}

/* ------------------------------------------------------------------ *
 * 周期聚合（纯函数）
 * ------------------------------------------------------------------ */

/** 本地时区当天 00:00:00.000 的时间戳。 */
function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 以「本地日」为步长平移（自动处理夏令时）。 */
function shiftLocalDays(ms: number, deltaDays: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() + deltaDays);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** 以「本地小时」为步长平移。 */
function shiftLocalHours(ms: number, deltaHours: number): number {
  const date = new Date(ms);
  date.setHours(date.getHours() + deltaHours, 0, 0, 0);
  return date.getTime();
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 小时桶的 key（两位小时）。 */
function hourKey(ms: number): string {
  return pad2(new Date(ms).getHours());
}

/** 小时桶的展示文案。 */
function hourLabel(ms: number): string {
  return `${hourKey(ms)}时`;
}

/** 天桶的 key（YYYY-MM-DD）。 */
function dayKey(ms: number): string {
  const date = new Date(ms);
  return String(date.getFullYear()) + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
}

/** 天桶的展示文案（MM-DD）。 */
function dayLabel(ms: number): string {
  const date = new Date(ms);
  return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
}

/** 周期起点（负无穷表示不设下限）。 */
function periodStartMs(period: AcpUsagePeriod, todayStart: number): number {
  if (period === 'today') return todayStart;
  if (period === '7d') return shiftLocalDays(todayStart, -6);
  if (period === '30d') return shiftLocalDays(todayStart, -29);
  return Number.NEGATIVE_INFINITY;
}

/** 按周期筛选记录（all 不做时间上限裁剪）。 */
function filterRecords(
  records: readonly AcpUsageLedgerRecord[],
  period: AcpUsagePeriod,
  todayStart: number,
  nowMs: number,
): AcpUsageLedgerRecord[] {
  const start = periodStartMs(period, todayStart);
  const result: AcpUsageLedgerRecord[] = [];
  for (const record of records) {
    if (!record) continue;
    const ts = Number(record.ts);
    if (!Number.isFinite(ts)) continue;
    if (ts < start) continue;
    if (period !== 'all' && ts > nowMs) continue;
    result.push(record);
  }
  return result;
}

/** 归档桶中的单个模型 / 会话聚合项（脱敏纯数值）。 */
export interface AcpUsageArchivedRankEntry {
  totalTokens: number;
  calls: number;
  inputTokens: number;
  cachedReadTokens: number;
  rateSum: number;
  rateCount: number;
}

/** 归档桶中的按小时聚合项（保障单日超 500 条时今日小时图依然无损）。 */
export interface AcpUsageArchivedHourEntry {
  totalTokens: number;
  calls: number;
}

/** 被滚动淘汰的历史明细折叠成的按日归档桶（脱敏纯数值，绝不含正文与凭据）。 */
export interface AcpUsageDailyArchiveBucket {
  /** 本地自然日（YYYY-MM-DD）。 */
  date: string;
  calls: number;
  totalTokens: number;
  inputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  hourly?: Record<string, AcpUsageArchivedHourEntry>;
  byModel: Record<string, AcpUsageArchivedRankEntry>;
  byChat: Record<string, AcpUsageArchivedRankEntry>;
}

/** 合法自然日键格式（YYYY-MM-DD）。 */
const ARCHIVE_DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** 合法小时键格式（00..23）。 */
const ARCHIVE_HOUR_KEY_PATTERN = /^(?:[01]\d|2[0-3])$/;

/** 按周期筛选按日归档桶（按 YYYY-MM-DD 字典序闭区间比较，与本地时区日界完全一致）。 */
function filterArchivedDays(
  archivedDays: readonly AcpUsageDailyArchiveBucket[] | undefined,
  period: AcpUsagePeriod,
  todayStart: number,
): AcpUsageDailyArchiveBucket[] {
  if (!Array.isArray(archivedDays) || archivedDays.length === 0) return [];
  const todayKey = dayKey(todayStart);
  const startKey =
    period === 'today'
      ? todayKey
      : period === '7d'
        ? dayKey(shiftLocalDays(todayStart, -6))
        : period === '30d'
          ? dayKey(shiftLocalDays(todayStart, -29))
          : '';
  const result: AcpUsageDailyArchiveBucket[] = [];
  for (const bucket of archivedDays) {
    if (!bucket || typeof bucket.date !== 'string') continue;
    if (!ARCHIVE_DATE_KEY_PATTERN.test(bucket.date)) continue;
    if (bucket.calls <= 0 && bucket.totalTokens <= 0) continue;
    if (period !== 'all') {
      if (bucket.date < startKey || bucket.date > todayKey) continue;
    }
    result.push(bucket);
  }
  return result;
}

/** 将一条即将被滚动淘汰的明细折叠进按日归档桶（原地累加）。 */
function foldRecordIntoDailyArchive(
  archive: Map<string, AcpUsageDailyArchiveBucket>,
  record: AcpUsageLedgerRecord,
): void {
  const ts = Number(record?.ts);
  if (!Number.isFinite(ts) || ts <= 0) return;
  const date = dayKey(ts);
  let bucket = archive.get(date);
  if (!bucket) {
    bucket = {
      date,
      calls: 0,
      totalTokens: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      hourly: {},
      byModel: {},
      byChat: {},
    };
    archive.set(date, bucket);
  }
  const total = nonNegativeInt(record.totalTokens);
  const input = nonNegativeInt(record.inputTokens);
  const cachedRead = nonNegativeInt(record.cachedReadTokens);
  const cachedWrite = nonNegativeInt(record.cachedWriteTokens);
  const output = nonNegativeInt(record.outputTokens);
  const thought = nonNegativeInt(record.thoughtTokens);

  bucket.calls += 1;
  bucket.totalTokens += total;
  bucket.inputTokens += input;
  bucket.cachedReadTokens += cachedRead;
  bucket.cachedWriteTokens += cachedWrite;
  bucket.outputTokens += output;
  bucket.thoughtTokens += thought;

  const hour = hourKey(ts);
  if (!bucket.hourly) bucket.hourly = {};
  const hourEntry = bucket.hourly[hour] ?? { totalTokens: 0, calls: 0 };
  hourEntry.totalTokens += total;
  hourEntry.calls += 1;
  bucket.hourly[hour] = hourEntry;

  const rate = Number(record.tokensPerSec);
  const validRate = Number.isFinite(rate) && rate > 0 ? rate : 0;

  const addRank = (
    map: Record<string, AcpUsageArchivedRankEntry>,
    rawKey: string,
  ): void => {
    const existing = map[rawKey] ?? {
      totalTokens: 0,
      calls: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
      rateSum: 0,
      rateCount: 0,
    };
    existing.totalTokens += total;
    existing.calls += 1;
    existing.inputTokens += input;
    existing.cachedReadTokens += cachedRead;
    if (validRate > 0) {
      existing.rateSum = round1(existing.rateSum + validRate);
      existing.rateCount += 1;
    }
    map[rawKey] = existing;
  };

  const modelKey =
    typeof record.modelId === 'string' && record.modelId.trim()
      ? normalizeModelId(record.modelId)
      : 'unknown';
  addRank(bucket.byModel, modelKey || 'unknown');

  const chatKey =
    typeof record.chatLabel === 'string' && record.chatLabel.trim()
      ? sanitizeChatLabel(record.chatLabel)
      : UNNAMED_CHAT_LABEL;
  addRank(bucket.byChat, chatKey);
}

/** 裁剪按日归档桶至最大保留天数（保留最新自然日）。 */
function pruneDailyArchive(archive: Map<string, AcpUsageDailyArchiveBucket>): void {
  if (archive.size <= MAX_DAILY_ARCHIVE_DAYS) return;
  const sortedDates = Array.from(archive.keys()).sort();
  const removeCount = sortedDates.length - MAX_DAILY_ARCHIVE_DAYS;
  for (let index = 0; index < removeCount; index += 1) {
    const oldDate = sortedDates[index];
    if (oldDate) archive.delete(oldDate);
  }
}

/** 生成连续补齐的趋势桶骨架（无调用的桶保持 0）。 */
function buildTrendSkeleton(
  period: AcpUsagePeriod,
  todayStart: number,
  nowMs: number,
  records: readonly AcpUsageLedgerRecord[],
  archivedDays: readonly AcpUsageDailyArchiveBucket[] = [],
): { granularity: 'hour' | 'day'; buckets: AcpUsageTrendBucket[] } {
  if (period === 'today') {
    const buckets: AcpUsageTrendBucket[] = [];
    const lastHour = new Date(nowMs);
    lastHour.setMinutes(0, 0, 0);
    const lastHourMs = lastHour.getTime();
    for (let cursor = todayStart; cursor <= lastHourMs; cursor = shiftLocalHours(cursor, 1)) {
      buckets.push({ key: hourKey(cursor), label: hourLabel(cursor), totalTokens: 0, calls: 0 });
    }
    return { granularity: 'hour', buckets };
  }
  if (period === '7d' || period === '30d') {
    const spanDays = period === '7d' ? 7 : 30;
    const buckets: AcpUsageTrendBucket[] = [];
    let cursor = shiftLocalDays(todayStart, -(spanDays - 1));
    for (let index = 0; index < spanDays; index += 1) {
      buckets.push({ key: dayKey(cursor), label: dayLabel(cursor), totalTokens: 0, calls: 0 });
      cursor = shiftLocalDays(cursor, 1);
    }
    return { granularity: 'day', buckets };
  }
  // all：按活跃记录与按日归档桶实际覆盖的日期生成有序天桶（无记录时为空）。
  const byKey = new Map<string, AcpUsageTrendBucket>();
  for (const record of records) {
    const ts = Number(record.ts);
    if (!Number.isFinite(ts)) continue;
    const key = dayKey(ts);
    if (!byKey.has(key)) {
      byKey.set(key, { key, label: dayLabel(ts), totalTokens: 0, calls: 0 });
    }
  }
  for (const archived of archivedDays) {
    if (!archived || !ARCHIVE_DATE_KEY_PATTERN.test(archived.date)) continue;
    if (!byKey.has(archived.date)) {
      byKey.set(archived.date, {
        key: archived.date,
        label: archived.date.slice(5),
        totalTokens: 0,
        calls: 0,
      });
    }
  }
  const buckets = Array.from(byKey.keys())
    .sort()
    .map((key) => byKey.get(key) as AcpUsageTrendBucket);
  return { granularity: 'day', buckets };
}

/** 把活跃记录与按日归档桶累加进趋势桶。 */
function accumulateTrend(
  buckets: readonly AcpUsageTrendBucket[],
  granularity: 'hour' | 'day',
  records: readonly AcpUsageLedgerRecord[],
  archivedDays: readonly AcpUsageDailyArchiveBucket[] = [],
): AcpUsageTrendBucket[] {
  const byKey = new Map<string, AcpUsageTrendBucket>();
  for (const bucket of buckets) byKey.set(bucket.key, bucket);
  for (const record of records) {
    const ts = Number(record.ts);
    if (!Number.isFinite(ts)) continue;
    const key = granularity === 'hour' ? hourKey(ts) : dayKey(ts);
    const bucket = byKey.get(key);
    if (!bucket) continue;
    bucket.totalTokens += nonNegativeInt(record.totalTokens);
    bucket.calls += 1;
  }
  for (const archived of archivedDays) {
    if (!archived) continue;
    if (granularity === 'hour') {
      if (!archived.hourly) continue;
      for (const [hour, entry] of Object.entries(archived.hourly)) {
        const bucket = byKey.get(hour);
        if (!bucket || !entry) continue;
        bucket.totalTokens += nonNegativeInt(entry.totalTokens);
        bucket.calls += nonNegativeInt(entry.calls);
      }
    } else {
      const bucket = byKey.get(archived.date);
      if (!bucket) continue;
      bucket.totalTokens += nonNegativeInt(archived.totalTokens);
      bucket.calls += nonNegativeInt(archived.calls);
    }
  }
  return buckets.slice();
}

/** 取峰值桶（最大 totalTokens 的非零桶；全 0 或空返回 null）。 */
function pickPeakBucket(
  buckets: readonly AcpUsageTrendBucket[],
): AcpUsageTrendBucket | null {
  let peak: AcpUsageTrendBucket | null = null;
  for (const bucket of buckets) {
    if (!bucket || bucket.totalTokens <= 0) continue;
    if (!peak || bucket.totalTokens > peak.totalTokens) peak = bucket;
  }
  return peak ? { ...peak } : null;
}

/** 排行累加器。 */
interface RankAccumulator {
  key: string;
  label: string;
  totalTokens: number;
  calls: number;
  rateSum: number;
  rateCount: number;
  inputTokens: number;
  cachedReadTokens: number;
}

/** 把记录累加进排行表。 */
function accumulateRank(
  table: Map<string, RankAccumulator>,
  key: string,
  label: string,
  record: AcpUsageLedgerRecord,
): void {
  let item = table.get(key);
  if (!item) {
    item = {
      key,
      label,
      totalTokens: 0,
      calls: 0,
      rateSum: 0,
      rateCount: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
    };
    table.set(key, item);
  }
  item.totalTokens += nonNegativeInt(record.totalTokens);
  item.calls += 1;
  item.inputTokens += nonNegativeInt(record.inputTokens);
  item.cachedReadTokens += nonNegativeInt(record.cachedReadTokens);
  const rate = Number(record.tokensPerSec);
  if (Number.isFinite(rate) && rate > 0) {
    item.rateSum += rate;
    item.rateCount += 1;
  }
}

/** 把按日归档桶里的模型/会话项合并进排行表。 */
function accumulateArchivedRank(
  table: Map<string, RankAccumulator>,
  key: string,
  label: string,
  entry: AcpUsageArchivedRankEntry,
): void {
  let item = table.get(key);
  if (!item) {
    item = {
      key,
      label,
      totalTokens: 0,
      calls: 0,
      rateSum: 0,
      rateCount: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
    };
    table.set(key, item);
  }
  item.totalTokens += nonNegativeInt(entry.totalTokens);
  item.calls += nonNegativeInt(entry.calls);
  item.inputTokens += nonNegativeInt(entry.inputTokens);
  item.cachedReadTokens += nonNegativeInt(entry.cachedReadTokens);
  const rateSum = Number(entry.rateSum);
  const rateCount = nonNegativeInt(entry.rateCount);
  if (Number.isFinite(rateSum) && rateSum > 0 && rateCount > 0) {
    item.rateSum += rateSum;
    item.rateCount += rateCount;
  }
}

/** 排行表 → 有序排行项（totalTokens 降序，其次 calls 降序，最后按 key 字典序）。 */
function finalizeRanking(table: Map<string, RankAccumulator>): AcpUsageRankItem[] {
  const items = Array.from(table.values()).map<AcpUsageRankItem>((item) => ({
    key: item.key,
    label: item.label,
    totalTokens: item.totalTokens,
    calls: item.calls,
    avgTokensPerSec: item.rateCount > 0 ? round1(item.rateSum / item.rateCount) : null,
    cacheHitRate: computeCacheHitRate(item.inputTokens, item.cachedReadTokens),
  }));
  items.sort((left, right) => {
    if (right.totalTokens !== left.totalTokens) return right.totalTokens - left.totalTokens;
    if (right.calls !== left.calls) return right.calls - left.calls;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  return items;
}

/**
 * 聚合一个周期内的账本记录与按日归档桶（纯函数，**不含任何美元费用列**）。
 *
 * 周期过滤一律按**本地时区**：today 从当天 00:00 起，7d / 30d 分别从 6 / 29 天前的
 * 00:00 起，all 不做时间裁剪；被 500 条滚动上限淘汰的旧记录通过 `archivedDays`
 * 无损并入汇总、趋势与排行。
 */
export function aggregateLedger(
  records: readonly AcpUsageLedgerRecord[],
  period: AcpUsagePeriod,
  nowMs: number = Date.now(),
  archivedDays: readonly AcpUsageDailyArchiveBucket[] = [],
): AcpUsageSummary {
  const normalizedPeriod = normalizeUsagePeriod(period);
  const now =
    Number.isFinite(Number(nowMs)) && Number(nowMs) > 0
      ? Math.trunc(Number(nowMs))
      : Date.now();
  const todayStart = startOfLocalDay(now);
  const scoped = filterRecords(
    Array.isArray(records) ? records : [],
    normalizedPeriod,
    todayStart,
    now,
  );
  const scopedArchived = filterArchivedDays(archivedDays, normalizedPeriod, todayStart);

  let calls = scoped.length;
  let totalTokens = 0;
  let inputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let outputTokens = 0;
  let thoughtTokens = 0;
  const modelTable = new Map<string, RankAccumulator>();
  const chatTable = new Map<string, RankAccumulator>();

  for (const record of scoped) {
    totalTokens += nonNegativeInt(record.totalTokens);
    inputTokens += nonNegativeInt(record.inputTokens);
    cachedReadTokens += nonNegativeInt(record.cachedReadTokens);
    cachedWriteTokens += nonNegativeInt(record.cachedWriteTokens);
    outputTokens += nonNegativeInt(record.outputTokens);
    thoughtTokens += nonNegativeInt(record.thoughtTokens);
    const modelKey =
      typeof record.modelId === 'string' && record.modelId.trim()
        ? record.modelId.trim()
        : 'unknown';
    accumulateRank(modelTable, modelKey, modelKey, record);
    const chatKey =
      typeof record.chatLabel === 'string' && record.chatLabel.trim()
        ? record.chatLabel.trim()
        : UNNAMED_CHAT_LABEL;
    accumulateRank(chatTable, chatKey, chatKey, record);
  }

  for (const archived of scopedArchived) {
    calls += nonNegativeInt(archived.calls);
    totalTokens += nonNegativeInt(archived.totalTokens);
    inputTokens += nonNegativeInt(archived.inputTokens);
    cachedReadTokens += nonNegativeInt(archived.cachedReadTokens);
    cachedWriteTokens += nonNegativeInt(archived.cachedWriteTokens);
    outputTokens += nonNegativeInt(archived.outputTokens);
    thoughtTokens += nonNegativeInt(archived.thoughtTokens);
    if (archived.byModel && typeof archived.byModel === 'object') {
      for (const [modelKey, entry] of Object.entries(archived.byModel)) {
        if (!entry) continue;
        const safeKey = modelKey.trim() || 'unknown';
        accumulateArchivedRank(modelTable, safeKey, safeKey, entry);
      }
    }
    if (archived.byChat && typeof archived.byChat === 'object') {
      for (const [chatKey, entry] of Object.entries(archived.byChat)) {
        if (!entry) continue;
        const safeKey = chatKey.trim() || UNNAMED_CHAT_LABEL;
        accumulateArchivedRank(chatTable, safeKey, safeKey, entry);
      }
    }
  }

  // 协议口径：ACP 上报的 `inputTokens` 与 `cachedReadTokens` 为互补拆项
  //（与 `acp-handler.ts` 的 `projectUsage` 及 `computeCacheHitRate` 的
  // `inputTokens + cachedReadTokens` 分母完全一致），因此新增输入直接取
  // `inputTokens`，避免高缓存命中时被二次扣减为 0。
  const newInputTokens = inputTokens;
  const outputWithThoughtTokens = outputTokens + thoughtTokens;
  const colourDenominator = newInputTokens + cachedReadTokens + outputWithThoughtTokens;
  const share = (part: number): number =>
    colourDenominator > 0 ? round1((part / colourDenominator) * 100) : 0;

  const skeleton = buildTrendSkeleton(
    normalizedPeriod,
    todayStart,
    now,
    scoped,
    scopedArchived,
  );
  const trend = accumulateTrend(
    skeleton.buckets,
    skeleton.granularity,
    scoped,
    scopedArchived,
  );

  return {
    period: normalizedPeriod,
    totalTokens,
    calls,
    inputTokens,
    newInputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    outputTokens,
    thoughtTokens,
    outputWithThoughtTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cachedReadTokens),
    newInputPercent: share(newInputTokens),
    cachedReadPercent: share(cachedReadTokens),
    outputPercent: share(outputWithThoughtTokens),
    trendGranularity: skeleton.granularity,
    trend,
    peakBucket: pickPeakBucket(trend),
    modelRanking: finalizeRanking(modelTable),
    chatRanking: finalizeRanking(chatTable),
  };
}

/** 本地时区当月 1 日 00:00:00.000 的时间戳。 */
function startOfLocalMonth(ms: number): number {
  const date = new Date(ms);
  date.setDate(1);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * 汇总状态栏「缓存命中率」悬浮卡片所需的轻量 Token 总览（纯函数）。
 *
 * - 顶部主数值优先按当前 ACP 会话（`sessionId`）累计，其次按当前角色/聊天标签累计，
 *   均未命中时回落到今日累计；
 * - 底部同步给出「今日用量」与「本月用量」。
 */
export function buildUsageOverview(
  records: readonly AcpUsageLedgerRecord[],
  options: {
    sessionId?: string;
    chatLabel?: string;
    nowMs?: number;
    archivedDays?: readonly AcpUsageDailyArchiveBucket[];
  } = {},
): AcpUsageOverview {
  const list = Array.isArray(records) ? records : [];
  const archived = Array.isArray(options.archivedDays) ? options.archivedDays : [];
  const rawNow = Number(options.nowMs);
  const now = Number.isFinite(rawNow) && rawNow > 0 ? Math.trunc(rawNow) : Date.now();
  const todayStart = startOfLocalDay(now);
  const monthStart = startOfLocalMonth(now);
  const todayKey = dayKey(todayStart);
  const monthStartKey = dayKey(monthStart);

  let todayTotalTokens = 0;
  let monthTotalTokens = 0;
  const todayRecords: AcpUsageLedgerRecord[] = [];

  for (const record of list) {
    if (!record) continue;
    const ts = Number(record.ts);
    if (!Number.isFinite(ts)) continue;
    const total = nonNegativeInt(record.totalTokens);
    if (ts >= monthStart && ts <= now) {
      monthTotalTokens += total;
    }
    if (ts >= todayStart && ts <= now) {
      todayTotalTokens += total;
      todayRecords.push(record);
    }
  }

  let archivedTodayBucket: AcpUsageDailyArchiveBucket | null = null;
  for (const bucket of archived) {
    if (!bucket || typeof bucket.date !== 'string') continue;
    if (!ARCHIVE_DATE_KEY_PATTERN.test(bucket.date)) continue;
    const total = nonNegativeInt(bucket.totalTokens);
    if (bucket.date >= monthStartKey && bucket.date <= todayKey) {
      monthTotalTokens += total;
    }
    if (bucket.date === todayKey) {
      todayTotalTokens += total;
      archivedTodayBucket = bucket;
    }
  }

  const wantedSession = sanitizeShortSessionId(options.sessionId);
  const wantedChat =
    typeof options.chatLabel === 'string' && options.chatLabel.trim()
      ? sanitizeChatLabel(options.chatLabel)
      : '';

  let scoped: AcpUsageLedgerRecord[] = [];
  let scope: 'chat' | 'today' = 'today';

  if (wantedSession) {
    scoped = list.filter((rec) => rec && rec.shortSessionId === wantedSession);
    if (scoped.length > 0) scope = 'chat';
  }
  if (scoped.length === 0 && wantedChat && wantedChat !== UNNAMED_CHAT_LABEL) {
    scoped = list.filter((rec) => rec && rec.chatLabel === wantedChat);
    if (scoped.length > 0) scope = 'chat';
  }
  if (scoped.length === 0) {
    scoped = todayRecords;
    scope = 'today';
  }

  let totalTokens = 0;
  let cachedReadTokens = 0;
  let newInputTokens = 0;
  let outputTokens = 0;
  for (const record of scoped) {
    totalTokens += nonNegativeInt(record.totalTokens);
    cachedReadTokens += nonNegativeInt(record.cachedReadTokens);
    newInputTokens += nonNegativeInt(record.inputTokens);
    outputTokens += nonNegativeInt(record.outputTokens) + nonNegativeInt(record.thoughtTokens);
  }
  if (scope === 'today' && archivedTodayBucket) {
    totalTokens += nonNegativeInt(archivedTodayBucket.totalTokens);
    cachedReadTokens += nonNegativeInt(archivedTodayBucket.cachedReadTokens);
    newInputTokens += nonNegativeInt(archivedTodayBucket.inputTokens);
    outputTokens +=
      nonNegativeInt(archivedTodayBucket.outputTokens) +
      nonNegativeInt(archivedTodayBucket.thoughtTokens);
  }

  return {
    scope,
    totalTokens,
    cachedReadTokens,
    newInputTokens,
    outputTokens,
    cacheHitRate: computeCacheHitRate(newInputTokens, cachedReadTokens),
    todayTotalTokens,
    monthTotalTokens,
  };
}

/* ------------------------------------------------------------------ *
 * 方案 C：距上轮间隔 / 本机账本自适应缓存保鲜估算（纯函数）
 * ------------------------------------------------------------------ */

/** 缓存保鲜实测样本的有效下限（秒）：低于 2 分钟的失缓不可能是正常超时，估算下限亦不低于此值。 */
const FRESHNESS_GAP_MIN_SEC = 120;
/** 缓存保鲜实测样本的有效上限（秒）：超过 2 小时的「间隔」几乎不可能真的命中缓存。 */
const FRESHNESS_GAP_MAX_SEC = 7200;
/** 有效样本要求的最小输入体量（低于它缓存命中率没有统计意义）。 */
const FRESHNESS_MIN_TOTAL_INPUT_TOKENS = 5000;
/** 判定「疑似失缓」的命中率上限。 */
const FRESHNESS_DROP_HIT_RATE = 0.15;
/** 判定「稳定命中缓存」的命中率下限（与酒馆实测常规 ≥70% 命中规律对齐）。 */
const FRESHNESS_HELD_HIT_RATE = 0.7;
/** 上一轮被认定为「已热缓存态」的最低命中率（避免冷启动或半残态误判为掉缓存）。 */
const FRESHNESS_PREV_WARM_HIT_RATE = 0.5;
/** 同会话续接允许的最低输入保留比（低于 75% 视为删楼 / 截断 / 上下文骤降，非超时失缓）。 */
const FRESHNESS_MIN_INPUT_RETENTION_RATIO = 0.75;
/** 确认「中长间隔稳定安全上界」所需的最少高间隔命中样本数。 */
const FRESHNESS_PROVEN_BAND_MIN_HELD = 2;
/** 确认「中长间隔稳定安全上界」的最低命中占比（大多数时间能稳定命中）。 */
const FRESHNESS_PROVEN_BAND_HOLD_RATE = 0.65;
/** 检验候选安全上界 T 时的中长间隔下界比例（[0.25*T, T] 避开日常秒回噪音）。 */
const FRESHNESS_PROVEN_BAND_LOWER_RATIO = 0.25;
/** 相邻样本间隔超过 24 小时的异常样本直接忽略。 */
const FRESHNESS_MAX_OBSERVED_GAP_SEC = 86_400;

/** `hydrogen` / `claude` 模型族的保守参考保鲜时长（秒）。 */
const REFERENCE_TTL_HYDROGEN_CLAUDE_SEC = 300;
/** `neon` 模型族的保守参考保鲜时长（秒）。 */
const REFERENCE_TTL_NEON_SEC = 1800;

/**
 * 模型族保守参考缓存保鲜时长（秒）。
 *
 * - 归一化小写后含 `hydrogen` 或 `claude` → 300（5 分钟）；
 * - 含 `neon` → 1800（30 分钟）；
 * - 其余未知模型 → `null`（绝不臆造 TTL）。
 */
export function resolveReferenceCacheTtlSec(modelId: string): number | null {
  const value = String(modelId ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value.includes('hydrogen') || value.includes('claude')) {
    return REFERENCE_TTL_HYDROGEN_CLAUDE_SEC;
  }
  if (value.includes('neon')) return REFERENCE_TTL_NEON_SEC;
  return null;
}

/** 第 `p` 百分位（0..1，最近秩法；空数组返回 0）。 */
function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const ratio = Math.min(1, Math.max(0, p));
  const index = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(ratio * sortedAsc.length) - 1),
  );
  return sortedAsc[index] ?? 0;
}

/** 把秒数夹取到 `[120, 7200]` 并取整。 */
function clampFreshnessSec(value: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return FRESHNESS_GAP_MIN_SEC;
  return Math.min(
    FRESHNESS_GAP_MAX_SEC,
    Math.max(FRESHNESS_GAP_MIN_SEC, Math.floor(numeric)),
  );
}

/** 归一化「活跃会话最近一轮完成时间戳」（非法值一律 `null`）。 */
function normalizeLastTurnAt(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.trunc(numeric);
}

/** 计算相邻两轮的真实空闲间隔（秒）：优先扣除本轮生成耗时，避免长生成拉偏。 */
function computeObservedIdleGapSec(
  prev: AcpUsageLedgerRecord,
  curr: AcpUsageLedgerRecord,
): number {
  const wallGapMs = Number(curr.ts) - Number(prev.ts);
  if (!Number.isFinite(wallGapMs) || wallGapMs <= 0) return 0;
  const currElapsedMs = nonNegativeInt(curr.elapsedMs);
  const effectiveMs =
    currElapsedMs > 0 && currElapsedMs < wallGapMs
      ? wallGapMs - currElapsedMs
      : wallGapMs;
  return effectiveMs / 1000;
}

/**
 * 找出本机实测中「中长间隔仍保持大多数命中」的最高安全上界（秒）。
 *
 * 思路：从高到低枚举实测命中间隔 `T`，检视 `[0.25*T, T]` 这一中长间隔带内：
 * - 至少有 2 次稳定命中（避免单次偶然超长命中虚抬）；
 * - 命中占比 >= 65%（大多数时候都能稳稳命中，而非密集过期）。
 * 凡是严格低于该已验证安全上界的偶发短间隔失缓，视为上游抖动 / 非超时噪声。
 */
function findProvenSafeHeldSec(
  sortedHeld: readonly number[],
  sortedDrops: readonly number[],
): number {
  if (sortedHeld.length < FRESHNESS_PROVEN_BAND_MIN_HELD) return 0;
  for (let i = sortedHeld.length - 1; i >= 0; i -= 1) {
    const candidate = sortedHeld[i] ?? 0;
    if (candidate <= 0) continue;
    const bandLow = candidate * FRESHNESS_PROVEN_BAND_LOWER_RATIO;
    let heldInBand = 0;
    for (const h of sortedHeld) {
      if (h >= bandLow && h <= candidate) heldInBand += 1;
    }
    if (heldInBand < FRESHNESS_PROVEN_BAND_MIN_HELD) continue;
    let dropsInBand = 0;
    for (const d of sortedDrops) {
      if (d >= bandLow && d <= candidate) dropsInBand += 1;
    }
    const bandHoldRate = heldInBand / (heldInBand + dropsInBand);
    if (bandHoldRate >= FRESHNESS_PROVEN_BAND_HOLD_RATE) {
      return candidate;
    }
  }
  return 0;
}

/**
 * 在真实超时下界 `dropBound` 与已验证稳定命中上界 `safeAnchor` 之间收敛安全时间（秒）。
 *
 * 核心原则：
 * - `dropBound` 只是上界约束，绝不能因单次超长离开（如隔 2 小时掉缓存）而把安全时间虚抬；
 * - 若有实测稳定命中 `safeAnchor`，结果不低于 `safeAnchor` 且不超过 `dropBound`；
 * - 若平时只聊短间隔、仅在远大于参考期时掉过缓存，不把模型参考期误拉低；
 * - 若从未观测到高命中，仅用 `dropBound` 收紧上界，绝不反抬参考期。
 */
function convergeSafeTtlWithDropBound(
  dropBound: number,
  safeAnchor: number,
  reference: number | null,
): number {
  const cap = Math.floor(dropBound * 0.85);
  if (safeAnchor > 0) {
    const refFloor = reference !== null ? Math.min(cap, reference) : 0;
    return Math.min(dropBound, Math.max(safeAnchor, refFloor));
  }
  if (reference !== null) {
    return Math.min(cap, reference);
  }
  return cap;
}

/**
 * 方案 C：基于本机脱敏账本，自适应估算某模型的缓存安全保鲜时长。
 *
 * 数据来源只读（`acp-usage-ledger.json` 已加载到内存的 `records`），整套算法
 * **零 IO、绝不写盘、绝不发起任何网络 / 子进程调用**。
 *
 * 算法：
 * 1. 按 `modelId` 归一化筛出同模型记录，按 `(ts, id)` 升序；
 * 2. 仅取同会话（`shortSessionId` 非空且相同）且同聊天（`chatLabel` 不冲突）的相邻对，
 *    并显式剔除换新/重建（`sessionRecreated`）、全量重发（`turnMode === 'full'`）与
 *    前缀改写（`prefixChanged`）回合；
 * 3. 间隔取扣除本轮生成耗时后的真实空闲间隔（忽略 `<= 0` 或 `> 86400`），且双方总输入
 *    体量均 `>= 5000`；
 * 4. 三态分类：
 *    - 命中（`currHitRate >= 0.70`）→ 计入 `heldGaps`；
 *    - 候选超时失缓（`currCached === 0` 或 `currHitRate < 0.15`）：
 *      必须同时满足：间隔 `>= 120s`（2 分钟内偶发失缓不算超时）、输入未骤降
 *      （`currTotalIn >= prevTotalIn * 0.75`，排除删楼/截断），且上一轮已热
 *      （`prevCached > 0 && prevHitRate >= 0.50`）或冷启动间隔明确超过参考期；
 *    - 灰区（`0.15 <= currHitRate < 0.70`）→ 忽略；
 * 5. 多数派抗噪：用 {@link findProvenSafeHeldSec} 求出中长间隔已验证安全上界
 *    `provenSafeHeld`，剔除所有 `< provenSafeHeld` 的偶发短间隔失缓噪声，得到
 *    真实超时样本 `validDrops`；
 * 6. 标定：
 *    - `validDrops.length >= 2` → 取真实超时第 25 百分位，并与低于它的稳定命中上界折中；
 *    - `validDrops.length === 1 && heldGaps.length >= 2` → 在真实超时与稳定命中上界间保守折中；
 *    - `validDrops.length === 0 && heldGaps.length >= 3` → 以 `provenSafeHeld`（无则次大值，
 *      防单点极值虚高）抬升参考值；
 *    - 其余回落模型参考值或 `unknown`。
 *
 * @param records 账本记录（只读，绝不修改调用方数据）。
 * @param modelId 当前真实生效的模型 ID。
 * @param activeSessionLastTurnAt 当前活跃会话最近一轮完成时间戳（无则 `null`）。
 */
export function computeModelCacheFreshness(
  records: readonly AcpUsageLedgerRecord[],
  modelId: string,
  activeSessionLastTurnAt: number | null,
): AcpCacheFreshnessInfo {
  const lastTurnAt = normalizeLastTurnAt(activeSessionLastTurnAt);
  const wantedModel = normalizeModelId(modelId).toLowerCase();
  const reference = resolveReferenceCacheTtlSec(modelId);

  const sameModel = (Array.isArray(records) ? records.slice() : [])
    .filter((record) => {
      if (!record || typeof record !== 'object') return false;
      return String(record.modelId ?? '').trim().toLowerCase() === wantedModel;
    })
    .filter((record) => Number.isFinite(Number(record.ts)) && Number(record.ts) > 0)
    .sort((left, right) => Number(left.ts) - Number(right.ts) || Number(left.id) - Number(right.id));

  const rawDropGaps: number[] = [];
  const heldGaps: number[] = [];

  for (let index = 1; index < sameModel.length; index += 1) {
    const prev = sameModel[index - 1];
    const curr = sameModel[index];
    if (!prev || !curr) continue;
    const prevSession = String(prev.shortSessionId ?? '').trim();
    const currSession = String(curr.shortSessionId ?? '').trim();
    // 只统计「同一会话内相邻两轮」：跨会话的间隔无法反映前缀缓存是否存活。
    if (!prevSession || !currSession || prevSession !== currSession) continue;

    // 跨聊天标签（例如角色/聊天切换）一律剔除，绝不当作同对话超时。
    const prevChat = String(prev.chatLabel ?? '').trim();
    const currChat = String(curr.chatLabel ?? '').trim();
    if (
      prevChat &&
      currChat &&
      prevChat !== UNNAMED_CHAT_LABEL &&
      currChat !== UNNAMED_CHAT_LABEL &&
      prevChat !== currChat
    ) {
      continue;
    }

    // 显式非超时标记：换新 / 洗白 / 无状态重建 / 全量重发 / 前缀改写，一律剔除。
    if (
      curr.sessionRecreated === true ||
      curr.turnMode === 'full' ||
      curr.prefixChanged === true
    ) {
      continue;
    }

    const gapSec = computeObservedIdleGapSec(prev, curr);
    if (!Number.isFinite(gapSec) || gapSec <= 0) continue;
    if (gapSec > FRESHNESS_MAX_OBSERVED_GAP_SEC) continue;

    const prevCached = nonNegativeInt(prev.cachedReadTokens);
    const currCached = nonNegativeInt(curr.cachedReadTokens);
    const prevTotalIn = nonNegativeInt(prev.inputTokens) + prevCached;
    const currTotalIn = nonNegativeInt(curr.inputTokens) + currCached;
    if (prevTotalIn < FRESHNESS_MIN_TOTAL_INPUT_TOKENS) continue;
    if (currTotalIn < FRESHNESS_MIN_TOTAL_INPUT_TOKENS) continue;

    const currHitRate = currCached / currTotalIn;
    const currCachedHardZero = currCached === 0;

    if (currHitRate >= FRESHNESS_HELD_HIT_RATE) {
      heldGaps.push(gapSec);
      continue;
    }

    if (currCachedHardZero || currHitRate < FRESHNESS_DROP_HIT_RATE) {
      // 极短间隔（< 2 分钟）的失缓不可能是正常前缀缓存超时，直接当偶发抖动忽略。
      if (gapSec < FRESHNESS_GAP_MIN_SEC) continue;
      // 输入体量骤降 >25%（如删楼 / 截断 / 切短上下文），属于非超时前缀变化，剔除。
      if (currTotalIn < prevTotalIn * FRESHNESS_MIN_INPUT_RETENTION_RATIO) continue;

      const prevHitRate = prevCached / prevTotalIn;
      const prevWasWarm = prevCached > 0 && prevHitRate >= FRESHNESS_PREV_WARM_HIT_RATE;
      if (prevWasWarm) {
        rawDropGaps.push(gapSec);
        continue;
      }
      // 冷启动样本：只有间隔已明确超过模型参考保鲜期，才视为真实的掉缓存证据。
      if (reference !== null && gapSec > reference) {
        rawDropGaps.push(gapSec);
      }
    }
  }

  const sortedRawDrops = rawDropGaps.slice().sort((a, b) => a - b);
  const sortedHeld = heldGaps.slice().sort((a, b) => a - b);
  const maxHeld = sortedHeld.length > 0 ? sortedHeld[sortedHeld.length - 1]! : 0;

  // 多数派抗噪：低于已验证稳定安全上界的偶发短间隔失缓视为噪声，不参与拉低 TTL。
  const provenSafeHeld = findProvenSafeHeldSec(sortedHeld, sortedRawDrops);
  const sortedDrops =
    provenSafeHeld > 0
      ? sortedRawDrops.filter((gap) => gap >= provenSafeHeld)
      : sortedRawDrops;
  const sampleCount = sortedHeld.length + sortedDrops.length;

  let estimatedTtlSec: number | null = null;
  let ttlSource: AcpCacheTtlSource = 'unknown';

  if (sortedDrops.length >= 2) {
    // 至少 2 次真实超时：取第 25 百分位作为超时下界，并结合已验证稳定命中上界收敛。
    const dropBound = percentile(sortedDrops, 0.25);
    const heldBelowDrop = sortedHeld.filter((gap) => gap <= dropBound);
    const maxHeldBelow =
      heldBelowDrop.length > 0 ? heldBelowDrop[heldBelowDrop.length - 1]! : 0;
    const safeAnchor =
      provenSafeHeld > 0 && provenSafeHeld <= dropBound ? provenSafeHeld : maxHeldBelow;
    estimatedTtlSec = clampFreshnessSec(
      convergeSafeTtlWithDropBound(dropBound, safeAnchor, reference),
    );
    ttlSource = 'measured';
  } else if (sortedDrops.length === 1 && sortedHeld.length >= 2) {
    // 只有 1 次真实超时：以该超时作为上界约束，贴近已验证稳定保住上界收敛。
    const drop = sortedDrops[0]!;
    const heldBelowDrop = sortedHeld.filter((gap) => gap < drop);
    const maxHeldBelowDrop =
      heldBelowDrop.length > 0 ? heldBelowDrop[heldBelowDrop.length - 1]! : 0;
    const anchorHeld =
      provenSafeHeld > 0 && provenSafeHeld < drop ? provenSafeHeld : maxHeldBelowDrop;
    estimatedTtlSec = clampFreshnessSec(
      convergeSafeTtlWithDropBound(drop, anchorHeld, reference),
    );
    ttlSource = 'measured';
  } else if (sortedHeld.length >= 3 && maxHeld > 0) {
    // 从未观测到真实超时（或偶发短时失缓均已被证伪），且已有 >=3 次高命中：
    // 优先采用有多数派支撑的 provenSafeHeld；否则取次大值防止单次孤立极值虚高。
    const secondMaxHeld = sortedHeld[sortedHeld.length - 2] ?? maxHeld;
    const measuredHeldSec = provenSafeHeld > 0 ? provenSafeHeld : secondMaxHeld;
    const base = reference ?? 0;
    estimatedTtlSec = Math.min(
      FRESHNESS_GAP_MAX_SEC,
      Math.max(base, Math.floor(measuredHeldSec)),
    );
    ttlSource = 'measured';
  } else if (reference !== null) {
    estimatedTtlSec = reference;
    ttlSource = 'reference';
  } else {
    estimatedTtlSec = null;
    ttlSource = 'unknown';
  }

  return { lastTurnAt, estimatedTtlSec, ttlSource, sampleCount };
}

/* ------------------------------------------------------------------ *
 * 账本实例
 * ------------------------------------------------------------------ */

/** {@link AcpUsageLedger.append} 的入参（全部可选，缺失按安全默认值处理）。 */
export interface AppendAcpUsageInput {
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
}

/** {@link createAcpUsageLedger} 的选项。 */
export interface AcpUsageLedgerOptions {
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
   * 归一化口径与账本记录**完全一致**（复用 {@link sanitizeShortSessionId}，
   * 截断到 {@link SHORT_SESSION_ID_MAX_LENGTH} 个字符），因此完整的首轮会话 ID
   * 与已截断的短 ID 都能命中同一批记录。
   *
   * 语义：扫描已加载到内存的 records，返回匹配该短会话 ID 的**最大合法正时间戳**
   * ts；sessionId 为空 / 非法、或没有任何匹配记录时一律返回 null（绝不臆造
   * 时间戳）。容器 / 服务重启后内存里的「距上轮」状态已丢失，引擎可据此从本地
   * 账本恢复该会话最后一轮的完成时间。
   *
   * @param sessionId 目标会话 ID（完整 ID 或短 ID 均可）。
   */
  getSessionLastTurnAt(sessionId: string): number | null;
  clear(): void;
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
  getUsageOverview(options?: { sessionId?: string; chatLabel?: string }): AcpUsageOverview;
  getDashboard(
    periodRaw: unknown,
    contextUsage: AcpContextUsage | null,
  ): AcpUsageDashboardResponse;
}

/** 账本持久化文件结构（**只含脱敏数值与脱敏元数据**）。 */
interface AcpUsageLedgerStoreFile {
  version: number;
  updatedAt: number;
  nextId: number;
  records: AcpUsageLedgerRecord[];
  /** 被滚动上限淘汰的历史记录按自然日折叠成的归档桶（长期统计无损且文件体积有界）。 */
  dailyArchive?: AcpUsageDailyArchiveBucket[];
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
  const result: Record<string, AcpUsageArchivedRankEntry> = {};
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
    const calls = nonNegativeInt(item.calls);
    const totalTokens = nonNegativeInt(item.totalTokens);
    if (calls <= 0 && totalTokens <= 0) continue;
    const hourly: Record<string, AcpUsageArchivedHourEntry> = {};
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
    const bucket: AcpUsageDailyArchiveBucket = {
      date,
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
    archive.set(date, bucket);
  }
  pruneDailyArchive(archive);
  return archive;
}

/** 序列化按日归档桶为有序脱敏数组（按日期升序）。 */
function serializeDailyArchive(
  archive: Map<string, AcpUsageDailyArchiveBucket>,
): AcpUsageDailyArchiveBucket[] {
  const dates = Array.from(archive.keys()).sort();
  return dates.map((date) => {
    const b = archive.get(date) as AcpUsageDailyArchiveBucket;
    const byModel: Record<string, AcpUsageArchivedRankEntry> = {};
    for (const key of Object.keys(b.byModel).sort()) {
      const entry = b.byModel[key];
      if (entry) byModel[key] = { ...entry };
    }
    const byChat: Record<string, AcpUsageArchivedRankEntry> = {};
    for (const key of Object.keys(b.byChat).sort()) {
      const entry = b.byChat[key];
      if (entry) byChat[key] = { ...entry };
    }
    const hourly: Record<string, AcpUsageArchivedHourEntry> = {};
    if (b.hourly) {
      for (const hour of Object.keys(b.hourly).sort()) {
        const entry = b.hourly[hour];
        if (entry) hourly[hour] = { ...entry };
      }
    }
    return {
      date: b.date,
      calls: b.calls,
      totalTokens: b.totalTokens,
      inputTokens: b.inputTokens,
      cachedReadTokens: b.cachedReadTokens,
      cachedWriteTokens: b.cachedWriteTokens,
      outputTokens: b.outputTokens,
      thoughtTokens: b.thoughtTokens,
      ...(Object.keys(hourly).length > 0 ? { hourly } : {}),
      byModel,
      byChat,
    };
  });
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

/** 模型 ID 的合法形状（与 ACP 驱动层同源：无空白、长度 ≤ 128）。 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** 归一化模型 ID（非法 / 超长回落空串）。 */
function normalizeModelId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';
  return MODEL_ID_PATTERN.test(value) ? value : value.slice(0, 128);
}

/** 副本（避免调用方篡改内部缓存）。 */
function clonePool(pool: OfficialQuotaPool): OfficialQuotaPool {
  return {
    pool: pool.pool,
    fiveHour: pool.fiveHour ? { ...pool.fiveHour } : null,
    weekly: pool.weekly ? { ...pool.weekly } : null,
  };
}

/** 归一化上下文占用（非法 / size <= 0 返回 null）。 */
function normalizeContextUsage(
  raw: AcpContextUsage | null | undefined,
): AcpContextUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const used = nonNegativeInt(raw.used);
  const size = nonNegativeInt(raw.size);
  if (size <= 0) return null;
  return { used, size };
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
  return {
    id,
    ts: Math.trunc(ts),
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
  const maxRecords = normalizePositiveInt(options?.maxRecords, MAX_LEDGER_RECORDS);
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
  let nextId = 1;
  let quotaPools: OfficialQuotaPool[] = [];
  let quotaFetchedAt: number | null = null;
  let quotaError: string | null = null;
  let lastAttemptAt: number | null = null;
  let inFlight: Promise<AcpQuotaRefreshResponse> | null = null;

  /* ---------------- 持久化 ---------------- */

  const load = (): void => {
    if (!ledgerFile) return;
    let text = '';
    try {
      text = fs.readFileSync(ledgerFile, 'utf8');
    } catch {
      // 文件不存在 / 不可读：以空账本启动，绝不阻塞。
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      log('用量账本解析失败，已按空账本启动');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const store = parsed as Partial<AcpUsageLedgerStoreFile>;
    dailyArchive = normalizeStoredDailyArchive(store.dailyArchive);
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
    const overflow = restored.length - maxRecords;
    if (overflow > 0) {
      for (const evicted of restored.slice(0, overflow)) {
        foldRecordIntoDailyArchive(dailyArchive, evicted);
      }
      pruneDailyArchive(dailyArchive);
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

  const persist = (): void => {
    if (!ledgerFile) return;
    const archivedList = serializeDailyArchive(dailyArchive);
    const payload: AcpUsageLedgerStoreFile = {
      version: ACP_USAGE_LEDGER_VERSION,
      updatedAt: nowMs(),
      nextId,
      records,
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
      fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      try {
        fs.renameSync(tempPath, ledgerFile);
      } catch {
        // Windows 上目标可能被短暂占用：退化为覆盖复制，**绝不先删目标**。
        fs.copyFileSync(tempPath, ledgerFile);
      }
    } catch (error) {
      log('用量账本写入失败 code=' + describeQuotaError(error));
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
    const record: AcpUsageLedgerRecord = {
      id: nextId,
      ts,
      modelId: normalizeModelId(source.modelId),
      shortSessionId: sanitizeShortSessionId(source.sessionId),
      chatLabel: sanitizeChatLabel(source.chatLabel),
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
    };
    nextId += 1;
    records.push(record);
    const overflow = records.length - maxRecords;
    if (overflow > 0) {
      for (const evicted of records.slice(0, overflow)) {
        foldRecordIntoDailyArchive(dailyArchive, evicted);
      }
      pruneDailyArchive(dailyArchive);
      records = records.slice(overflow);
    }
    persist();
    return { ...record };
  };

  const clear = (): void => {
    records = [];
    dailyArchive.clear();
    nextId = 1;
    persist();
  };

  const getRecords = (): AcpUsageLedgerRecord[] =>
    records.map((record) => ({ ...record }));

  /* ---------------- 官方额度 ---------------- */

  const cooldownRemainingMs = (): number => {
    if (lastAttemptAt === null) return 0;
    const elapsed = nowMs() - lastAttemptAt;
    if (!Number.isFinite(elapsed)) return 0;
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

  const runRefresh = async (): Promise<AcpQuotaRefreshResponse> => {
    // 冷却以「执行开始」为起点：无论成败都进入冷却，杜绝高频刷屏。
    lastAttemptAt = nowMs();
    try {
      const stdout = await execUsageCli();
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
        const lastBaseline = Math.max(lastAttemptAt ?? 0, quotaFetchedAt ?? 0);
        if (lastBaseline > 0) {
          const elapsed = nowMs() - lastBaseline;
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
    const task = runRefresh();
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
  ): AcpUsageDashboardResponse => {
    const period = normalizeUsagePeriod(periodRaw);
    const current = nowMs();
    const todayStart = startOfLocalDay(current);
    const scoped = filterRecords(records, period, todayStart, current);
    const archivedList = Array.from(dailyArchive.values());
    const summary = aggregateLedger(records, period, current, archivedList);
    return {
      ok: true,
      period,
      contextUsage: normalizeContextUsage(contextUsage),
      summary,
      // 看板按「最新在前」返回，前端无需二次排序。
      records: scoped
        .slice()
        .sort((left, right) => right.ts - left.ts || right.id - left.id)
        .map((record) => ({ ...record })),
      totalRecordCount: records.length,
      quota: getQuotaSnapshot(),
    };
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
   * 归一化复用 sanitizeShortSessionId（与写入 / 反序列化同口径），完整会话 ID
   * 与截断后的短 ID 都能命中同一批记录；只扫描已加载到内存的 records，返回
   * 匹配记录里最大的合法正 ts，无匹配 / 空入参一律返回 null。
   */
  const getSessionLastTurnAt = (sessionId: string): number | null => {
    const wanted = sanitizeShortSessionId(sessionId);
    if (!wanted) return null;
    let latest: number | null = null;
    for (const record of records) {
      if (!record) continue;
      if (!matchShortSession(record.shortSessionId, wanted)) continue;
      const ts = Number(record.ts);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const normalized = Math.trunc(ts);
      if (latest === null || normalized > latest) latest = normalized;
    }
    return latest;
  };

  const getUsageOverview = (
    opts: { sessionId?: string; chatLabel?: string } = {},
  ): AcpUsageOverview =>
    buildUsageOverview(records, {
      sessionId: opts.sessionId,
      chatLabel: opts.chatLabel,
      nowMs: nowMs(),
      archivedDays: Array.from(dailyArchive.values()),
    });

  load();

  return {
    append,
    clear,
    getRecords,
    getQuotaSnapshot,
    refreshOfficialQuota,
    getCacheFreshness,
    getSessionLastTurnAt,
    getUsageOverview,
    getDashboard,
  };
}
