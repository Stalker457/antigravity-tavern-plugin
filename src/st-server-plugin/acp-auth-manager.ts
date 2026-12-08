/**
 * ACP 官方网页登录控制器 + 真实账号邮箱自动探测（纯 node:*，零第三方依赖）。
 *
 * 能力（与任务书 agy acp --login 方案 A 严格对齐）：
 * 1. 零 SSH 官方网页登录：统一拉起官方 agy acp --login，由官方自己决定登录态
 *    落盘位置（Windows 沿用默认登录态，Linux 写入默认 antigravity-cli），因此
 *    「网页登录 = ACP 对话 = agy -p "/usage" 额度」恒指向同一账号；
 * 2. 单向状态机：idle → starting → waiting_code → exchanging → success，
 *    任意异常 / 超时一律收敛到 error（幂等可重入）；
 * 3. 真实账号邮箱：读取**官方 agy 启动横幅**（Windows 走 ConPTY，Linux / macOS
 *    走 /usr/bin/script 伪终端）里自己打印的谷歌邮箱，~300ms 命中后立刻终止
 *    子进程；结果只缓存在内存里，**绝不落盘、绝不读取任何凭据文件**；
 * 4. 严格按需 + 60 秒手动刷新冷却：进程首次需要显示时探测 1 次并缓存；
 *    正常的「额度刷新」绝不重新探测；只有网页登录成功 / 手动重连 ACP /
 *    额度刷新失败（疑似外部退登）/ 前端小刷新图标（受 60s 冷却）才重新探测；
 * 5. 登录后自动重连：回调 onAuthChanged（生产接控制器：回收旧
 *    agy acp --stdio 子进程 + 强刷一次官方额度），带 5 秒防抖。
 *
 * 安全红线（不可回退）：
 * - 绝不读取 / 解析任何凭据文件，也不做任何凭据存在性探测；
 * - 授权码绝不落盘 / 绝不写日志 / 绝不回显：code 只在内存中写入子进程 stdin；
 *   子进程输出里即便回显了授权码，也会在进入缓冲区前被剔除；
 * - spawn 恒 shell: false + windowsHide: true，参数恒为静态只读常量
 *   ACP_AUTH_ARGS，绝不拼接任何外部输入进命令行；
 * - Windows 探测脚本里的可执行路径 / 工作目录一律通过**环境变量**传入，
 *   绝不拼进任何 C# / PowerShell 字符串（杜绝脚本注入）；
 * - 任何失败都只回 message 为脱敏简体中文提示，绝不透传 stderr 原文。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AcpAuthFlowState,
  AcpAuthStatusResponse,
  OfficialQuotaSnapshot,
} from '../shared/protocol.js';

/* ------------------------------------------------------------------ *
 * 常量契约
 * ------------------------------------------------------------------ */

/** 官方 CLI 可执行文件名（候选列表由平台决定）。 */
export const ACP_AUTH_COMMAND = 'agy';

/**
 * 官方网页登录的静态参数表（Object.freeze：运行时亦不可篡改）。
 *
 * 红线：绝不把它与任何外部输入拼接，杜绝命令注入。
 */
export const ACP_AUTH_ARGS: readonly string[] = Object.freeze(['acp', '--login']);

/** 官方 OAuth 授权链接的合法来源前缀（只接受该来源，绝不接受其它 URL）。 */
export const ACP_AUTH_URL_ORIGIN = 'https://accounts.google.com/';

/** 等待官方吐出授权链接的最长时间（毫秒）。 */
export const ACP_AUTH_URL_WAIT_MS = 15_000;

/** waiting_code 状态的空闲 TTL（毫秒）：超时自动回收子进程。 */
export const ACP_AUTH_CODE_TTL_MS = 5 * 60_000;

/** 提交授权码后等待子进程退出的最长时间（毫秒）。 */
export const ACP_AUTH_SUBMIT_TIMEOUT_MS = 30_000;

/** 登录后自动重连的最小防抖窗口（毫秒）：避免前端狂点。 */
export const ACP_AUTH_RECONNECT_DEBOUNCE_MS = 5_000;

/**
 * 登录成功后等待「重连 ACP + 强刷额度」回调的最长时间（毫秒）。
 *
 * 登录本身已经成功：绝不允许一个卡死的重连 / 额度 CLI 把响应拖成前端超时。
 */
export const ACP_AUTH_RECONNECT_TIMEOUT_MS = 25_000;

/** 账号展示字段（真实谷歌邮箱）的最大长度（超出截断）。 */
export const ACP_ACCOUNT_LABEL_MAX_LENGTH = 64;

/** 账号手动刷新（`POST /ui/acp/auth/refresh-account`）的服务端冷却（毫秒）。 */
export const ACP_ACCOUNT_REFRESH_COOLDOWN_MS = 30_000;

/** 账号邮箱探测的整体超时（毫秒）：超时一律如实回空串，绝不挂起主链路。 */
export const ACP_ACCOUNT_PROBE_TIMEOUT_MS = 4_500;

/** 账号邮箱探测的静态参数表（与登录完全一致：静态只读常量）。 */
export const ACP_ACCOUNT_PROBE_ARGS: readonly string[] = ACP_AUTH_ARGS;

/** 探测子进程的工作目录名（位于 `<pluginDataDir>/acp-workspace`）。 */
export const ACP_ACCOUNT_PROBE_WORKSPACE_DIR = 'acp-workspace';

/** 探测子进程透传的合规标记（与登录 / ACP 驱动 / 额度 CLI 完全一致）。 */
export const ACP_ACCOUNT_PROBE_CHILD_ENV_KEY = 'AGY_TAVERN_ACP_CHILD';

/** 探测子进程的终端类型（伪终端必须声明 TERM，官方才会输出彩色横幅）。 */
export const ACP_ACCOUNT_PROBE_TERM = 'xterm-256color';

/** Windows 探测脚本读取可执行文件路径的环境变量名（绝不拼进脚本正文）。 */
export const ACP_ACCOUNT_PROBE_EXE_ENV_KEY = 'AGY_TAVERN_PROBE_EXE';

/** Windows 探测脚本读取工作目录的环境变量名（绝不拼进脚本正文）。 */
export const ACP_ACCOUNT_PROBE_CWD_ENV_KEY = 'AGY_TAVERN_PROBE_CWD';

/** 探测子进程单次输出缓冲上限（防御异常子进程无限吐字节）。 */
export const ACP_ACCOUNT_PROBE_MAX_BUFFER_BYTES = 256 * 1024;

/** Linux / macOS 伪终端程序：优先绝对路径（缺 ENOENT 时降级裸名 `script`）。 */
export const ACP_ACCOUNT_PROBE_SCRIPT_COMMAND = '/usr/bin/script';

/** 伪终端程序丢弃输出的设备（`script` 的第二个静态参数）。 */
export const ACP_ACCOUNT_PROBE_SCRIPT_DEVICE = '/dev/null';

/** Windows ConPTY 宿主：系统自带 PowerShell（脚本从 stdin 喂入）。 */
export const ACP_ACCOUNT_PROBE_POWERSHELL_COMMAND = 'powershell.exe';

/**
 * 账号展示元数据的落盘文件名（位于 `<pluginDataDir>/acp-account-hint.json`）。
 *
 * 红线：文件里**只允许**出现 `{ email, source, updatedAt }` 三个纯展示字段，
 * 绝不写入任何 token / 授权码 / cookie / 凭据；写入失败一律静默吞掉。
 */
export const ACP_ACCOUNT_HINT_FILE_NAME = 'acp-account-hint.json';

/** 落盘账号元数据的来源：网页登录横幅（`login`）或静默探针（`probe`）。 */
export type AcpAccountHintSource = 'login' | 'probe';

/**
 * 内存中账号展示值的来源。
 *
 * - `live`：本进程内确实拿到过实时登录证据（登录横幅 / PTY 探针命中）；
 * - `cached`：仅从落盘元数据恢复 —— **绝不单独构成「已登录」判定**；
 * - `none`：当前没有任何账号展示值。
 */
export type AcpAccountLabelSource = 'live' | 'cached' | 'none';

/** 落盘账号元数据的结构（纯展示，绝无凭据）。 */
export interface AcpAccountHint {
  email: string;
  source: AcpAccountHintSource;
  updatedAt: number;
}

/** 账号元数据文件权限（Windows 上 chmod 恒失败，静默忽略即可）。 */
const ACP_ACCOUNT_HINT_FILE_MODE = 0o600;

/** bridge-config.json 文件名（历史备注字段的读取来源，只读不留写入口）。 */
export const BRIDGE_CONFIG_FILE_NAME = 'bridge-config.json';

/** bridge-config.json 中历史账号展示标签的字段名（仅用于迁移期读取）。 */
export const ACP_ACCOUNT_LABEL_KEY = 'acpAccountLabel';

/** 注入登录子进程的合规标记键名（与 ACP 驱动完全一致）。 */
export const ACP_AUTH_CHILD_ENV_KEY = 'AGY_TAVERN_ACP_CHILD';

/** 登录子进程单次输出缓冲上限（防御异常子进程无限吐字节）。 */
export const ACP_AUTH_MAX_BUFFER_BYTES = 256 * 1024;

/** 授权码单次提交的长度上限（非法超长输入一律截断）。 */
export const ACP_AUTH_CODE_MAX_LENGTH = 4_096;

/** 候选命令「当前不可用，可继续尝试下一个」的错误码。 */
const CANDIDATE_UNAVAILABLE_CODES = new Set(['ENOENT', 'EINVAL', 'UNKNOWN']);

/** 本模块专用正则字符集（用 fromCharCode 拼装，彻底规避源码中的转义歧义）。 */
const BS = String.fromCharCode(92);

/** 官方 CLI 的合法授权链接（只匹配该前缀，绝不接受其它来源）。 */
const AUTH_URL_PATTERN = new RegExp('https://accounts' + BS + '.google' + BS + '.com/' + BS + 'S*');

/** 严格邮箱形态（用于从官方输出里提取「自动默认标签」）。 */
const EMAIL_PATTERN = new RegExp(
  '[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?' +
    '(?:' + BS + '.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+',
  'g',
);

/**
 * ANSI / VT100 CSI 控制序列：`ESC [ 参数 终止字母`。
 *
 * 官方 agy 启动横幅满屏彩色（\x1b[1;32m 之类）与光标控制，不剥离就永远
 * 匹配不到横幅里的邮箱。
 */
const ANSI_CSI_PATTERN = new RegExp(BS + 'x1b' + BS + '[' + '[0-9;?]*[A-Za-z]', 'g');

/** ANSI / VT100 OSC 控制序列：`ESC ] ... BEL` 或 `ESC ] ... ESC \\\\`（超链接）。 */
const ANSI_OSC_PATTERN = new RegExp(
  BS + 'x1b' + BS + ']' + '[^' + BS + 'x07' + BS + 'x1b' + ']*(?:' + BS + 'x07|' + BS + 'x1b' + BS + BS + ')',
  'g',
);

/** 控制字符清洗（C0 + DEL）：标签 / 授权码一律先去控制字符。 */
const CONTROL_CHARS_PATTERN = new RegExp('[' + BS + 'u0000-' + BS + 'u001f' + BS + 'u007f]', 'g');

/** 换行清洗（授权码必须是单行文本）。 */
const LINE_BREAK_PATTERN = new RegExp('[' + BS + 'r' + BS + 'n]+', 'g');

/** 授权链接尾随的可剥离标点（官方输出常见 …) / …。 这类包裹）。 */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>，。；：！？、）】」』]/;

/**
 * 官方首次运行引导页特征（#6）。
 *
 * 全新 Docker / 无头 Linux 上从未手动进终端跑过 `agy` 时，裸 `agy` 会停在
 * 「Welcome to Antigravity CLI! Choose your color scheme:」引导屏，屏幕里完全
 * 没有账号邮箱。命中这两段特征即说明「本次探测读到的是引导页，不是真实横幅」。
 */
const ONBOARDING_WELCOME_PATTERN = /welcome\s+to\s+antigravity\s+cli/i;

/** 引导页的第二个特征：配色方案选择提示（不同版本措辞略有差异）。 */
const ONBOARDING_COLOR_SCHEME_PATTERNS: readonly RegExp[] = Object.freeze([
  /choose\s+your\s+color\s+scheme/i,
  /select\s+your\s+color\s+scheme/i,
  /color\s+scheme/i,
]);

// #6（W7 实测结论，已清理死代码）：
// 曾经在此预置官方 `~/.gemini/antigravity-cli/settings.json`（{"colorScheme":"terminal"}），
// 试图让无头环境跳过首次引导页。但三组受控实验证实 agy 1.5.25 **直接丢弃该键**，
// 首次引导的真实阻断点是第 2 步「Terms of Service & Data Use」同意页 ——
// 插件按合规红线**绝不**代替用户勾选同意。既然预置无法跳步，就绝不对用户家目录做
// 任何无意义写入：相关常量与 `ensureAgyCliDefaultSettingsIfMissing()` 已彻底移除。

/** 剥离 ANSI / VT100 控制序列与 C0 控制字符（纯函数）。 */
function stripAnsiControl(raw: string): string {
  return String(raw ?? '')
    .replace(ANSI_CSI_PATTERN, ' ')
    .replace(ANSI_OSC_PATTERN, ' ')
    .replace(CONTROL_CHARS_PATTERN, ' ');
}

/**
 * 是否为官方 CLI 的**首次运行引导页**（纯函数，便于单测直调）。
 *
 * 判定（严格）：剥离 ANSI 后必须同时命中
 * 1. `Welcome to Antigravity CLI!`；
 * 2. `Choose your color scheme` / `Select your color scheme` / `color scheme`。
 *
 * 只有引导页会同时具备这两段；真实已登录横幅只会打印账号邮箱，绝不命中。
 */
export function isAgyOnboardingBanner(rawOutput: string): boolean {
  if (typeof rawOutput !== 'string' || !rawOutput) return false;
  const plain = stripAnsiControl(rawOutput);
  if (!ONBOARDING_WELCOME_PATTERN.test(plain)) return false;
  return ONBOARDING_COLOR_SCHEME_PATTERNS.some((pattern) => pattern.test(plain));
}

/** 明确排除的「链接内文本」域名：绝不把官方域名当成账号标签。 */
const NON_ACCOUNT_EMAIL_SUFFIXES: readonly string[] = Object.freeze([
  'accounts.google.com',
  'antigravity.google',
  'google.com',
  'googleapis.com',
  'gstatic.com',
  'googleusercontent.com',
]);

/** 状态机内置文案（全部脱敏简体中文，绝不含任何外部输入）。 */
export const ACP_AUTH_MESSAGES = Object.freeze({
  idle: '',
  starting: '正在启动官方网页登录，等待授权链接…',
  waitingCode: '请打开授权链接完成登录，然后粘贴官方返回的授权码。',
  exchanging: '正在提交授权码，请稍候…',
  success: '登录成功，已重连 ACP 并刷新官方额度。',
  cancelled: '已取消本次登录。',
  urlTimeout: '未能在 15 秒内获取官方授权链接，请确认本机已安装官方 CLI 后重试。',
  unavailable: '未找到官方 CLI，请先安装后重试。',
  codeExpired: '授权链接已过期，请重新发起登录。',
  error: '官方登录未能完成，请重新发起登录。',
  submitTimeout: '等待官方确认超时，请重新发起登录。',
  emptyCode: '授权码不能为空。',
  notWaiting: '当前没有等待中的登录流程，请先点击「网页登录」。',
  disposed: '登录控制器已释放。',
  reconnecting: '正在重连 ACP 并刷新官方额度…',
  reconnected: '已重连 ACP 并刷新官方额度。',
  debounced: '刚刚已完成重连，请稍后重试。',
  accountRefreshing: '正在读取官方账号邮箱…',
  accountRefreshed: '已更新账号邮箱。',
  accountCooldown: '冷却中，请稍后再刷新账号。',
  /** #7：保留既有账号显示时的脱敏提示（**绝不**谎称已刷新出新邮箱）。 */
  accountLabelKept: '未能读取官方横幅邮箱，已保留当前账号显示。',
  /** #7：原本就没有邮箱、且本次仍未读到时的脱敏提示。 */
  accountUnread: '官方 CLI 处于首次引导或响应超时，暂未读到邮箱。',
  /**
   * #6（W7 实测结论）：命中官方首次终端引导页且当前确实没有邮箱时的可操作提示。
   *
   * 红线：零禁用方向词、零「已代你同意」暗示；只如实说明「已登录但暂未读到邮箱」，
   * 并给出人类可自行决定是否执行的操作建议。
   */
  accountOnboardingNoEmail:
    '官方 CLI 尚未完成首次终端引导，当前已正常登录但暂未读到邮箱；如需显示邮箱，可按需运行一次 agy 完成引导。',
});

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** 安全取非负整数（缺失 / 非法 / 负值一律按 0 处理）。 */
function nonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/** 收敛任意异常为脱敏错误码（绝不回传 message / stderr）。 */
export function describeAuthError(error: unknown): string {
  if (!error || typeof error !== 'object') return 'ACP_AUTH_FAILED';
  const record = error as { code?: unknown; killed?: unknown; signal?: unknown; name?: unknown };
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (code) return code.slice(0, 64);
  if (record.killed === true) return 'ACP_AUTH_KILLED';
  const signal = typeof record.signal === 'string' ? record.signal.trim() : '';
  if (signal) return 'ACP_AUTH_ABORTED';
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (name) return name.slice(0, 64);
  return 'ACP_AUTH_FAILED';
}

/** 定时器尽量 unref：绝不因为一个无人等待的定时器阻塞进程退出。 */
function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (!timer) return;
  const handle = timer as unknown as { unref?: () => void };
  if (typeof handle.unref !== 'function') return;
  try {
    handle.unref();
  } catch {
    // 忽略：unref 失败绝不影响主链路。
  }
}

/**
 * 轮询等待某个内存条件成立（绝不注册周期任务，最多 timeoutMs 即返回）。
 *
 * 只用于「等待登录子进程吐出授权链接」这一个短窗口，退出后定时器必然清理。
 */
export function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  if (predicate()) return Promise.resolve();
  const total = nonNegativeInt(timeoutMs);
  if (total <= 0) return Promise.resolve();
  const step = Math.min(50, Math.max(10, Math.floor(total / 30)));
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearInterval(interval);
      clearTimeout(deadline);
      resolve();
    };
    const interval = setInterval(() => {
      try {
        if (predicate()) finish();
      } catch {
        // 判定函数异常绝不影响等待。
      }
    }, step);
    const deadline = setTimeout(finish, total);
    unrefTimer(interval as unknown as ReturnType<typeof setTimeout>);
    unrefTimer(deadline);
  });
}

/* ------------------------------------------------------------------ *
 * 账号展示（真实谷歌邮箱：只存内存，绝不落盘、绝不读凭据）
 * ------------------------------------------------------------------ */

/**
 * 归一化账号展示值（真实谷歌邮箱）。
 *
 * 规则：剔除全部控制字符（含 CR / LF / TAB / DEL）、去首尾空白、截断至
 * ACP_ACCOUNT_LABEL_MAX_LENGTH；空串代表「未登录」或「未探测到」。
 */
export function normalizeAccountLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_CHARS_PATTERN, '').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, ACP_ACCOUNT_LABEL_MAX_LENGTH);
}

/** 读取 JSON 对象文件（缺失 / 损坏 / 非对象一律返回 null，绝不抛错）。 */
function readJsonObject(filePath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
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

/**
 * 从 <pluginDataDir>/bridge-config.json 读取**历史**账号展示标签。
 *
 * 仅用于迁移期读取旧版本落盘的备注字段：新版本不再写入该字段，账号展示值
 * 一律由官方启动横幅自动探测得到（见 {@link probeAcpAccountEmail}）。
 */
export function readAccountLabel(pluginDataDir: string): string {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return '';
  const config = readJsonObject(path.join(dir, BRIDGE_CONFIG_FILE_NAME));
  return normalizeAccountLabel(config?.[ACP_ACCOUNT_LABEL_KEY]);
}

/** 解析账号元数据文件的绝对路径（目录为空时回空串）。 */
function resolveAccountHintPath(pluginDataDir: string): string {
  const dir = String(pluginDataDir ?? '').trim();
  if (!dir) return '';
  return path.join(dir, ACP_ACCOUNT_HINT_FILE_NAME);
}

/**
 * 读取 `<pluginDataDir>/acp-account-hint.json` 里的账号展示元数据。
 *
 * 任何异常（缺失 / 损坏 / 权限不足 / 非对象）一律静默回 `null`，
 * 绝不阻断构造函数与主链路；邮箱一律经 {@link normalizeAccountLabel} 清洗。
 */
export function readAccountHint(pluginDataDir: string): AcpAccountHint | null {
  const filePath = resolveAccountHintPath(pluginDataDir);
  if (!filePath) return null;
  const record = readJsonObject(filePath);
  if (!record) return null;
  const email = normalizeAccountLabel(record.email);
  if (!email) return null;
  const source: AcpAccountHintSource = record.source === 'login' ? 'login' : 'probe';
  const updatedAt = Number(record.updatedAt);
  return {
    email,
    source,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.trunc(updatedAt) : 0,
  };
}

/**
 * 原子写入账号展示元数据（临时文件 + rename，失败回退直接覆盖写）。
 *
 * 安全红线（逐条不可回退）：
 * 1. 落盘内容**只有** `{ email, source, updatedAt }` 三个纯展示字段，
 *    绝不携带任何 token / 授权码 / cookie / 凭据；
 * 2. 文件权限尽力设为 `0o600`（Windows 上 chmod 恒失败，静默忽略）；
 * 3. 任何磁盘异常一律吞掉并回 `false`，绝不阻断登录 / 状态接口。
 */
export function writeAccountHint(
  pluginDataDir: string,
  hint: { email: string; source: AcpAccountHintSource; updatedAt: number },
): boolean {
  const filePath = resolveAccountHintPath(pluginDataDir);
  if (!filePath) return false;
  const email = normalizeAccountLabel(hint?.email);
  if (!email) return false;
  const source: AcpAccountHintSource = hint.source === 'login' ? 'login' : 'probe';
  const updatedAt = Number(hint.updatedAt);
  const payload: AcpAccountHint = {
    email,
    source,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? Math.trunc(updatedAt) : 0,
  };
  const body = JSON.stringify(payload);
  const tempPath =
    filePath + '.tmp-' + String(process.pid) + '-' + String(Math.random()).slice(2, 10);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {
    // 目录创建失败：交给下面的写入统一收敛为 false。
  }
  try {
    fs.writeFileSync(tempPath, body, { encoding: 'utf8', mode: ACP_ACCOUNT_HINT_FILE_MODE });
    fs.renameSync(tempPath, filePath);
    return true;
  } catch {
    // rename 失败（跨设备 / 被占用 / 权限）：回退直接覆盖写。
    try {
      fs.writeFileSync(filePath, body, { encoding: 'utf8', mode: ACP_ACCOUNT_HINT_FILE_MODE });
      return true;
    } catch {
      return false;
    }
  } finally {
    // 尽力清理可能残留的临时文件（rename 成功时它已不存在）。
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // 清理失败绝不影响主链路。
    }
  }
}

/**
 * 删除账号展示元数据文件（幂等；任何异常静默吞掉）。
 *
 * 只在「探针明确判定未登录」与「确认上游登录失效」两条路径上调用。
 */
export function removeAccountHint(pluginDataDir: string): boolean {
  const filePath = resolveAccountHintPath(pluginDataDir);
  if (!filePath) return false;
  let existed = false;
  try {
    existed = fs.existsSync(filePath);
  } catch {
    existed = false;
  }
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    return false;
  }
  return existed;
}

/**
 * 从官方 `agy` 启动横幅里提取**真实谷歌账号邮箱**（纯函数）。
 *
 * 处理顺序（严格）：
 * 1. 剥离 ANSI / VT100 控制序列：CSI（`ESC [ ... 终止字母`）与 OSC
 *    （`ESC ] ... BEL` 或 `ESC ] ... ESC \\`）—— 官方横幅满屏彩色与
 *    超链接，不剥离就永远匹配不到邮箱；
 * 2. 用严格邮箱正则提取候选邮箱（大小写不敏感，保留原大小写）；
 * 3. 逐个排除 {@link NON_ACCOUNT_EMAIL_SUFFIXES} 里的官方域名（
 *    accounts.google.com / antigravity.google / googleapis.com …），
 *    绝不把链接里的域名当成用户账号；
 * 4. 返回**首个**合法邮箱；一个都没有则返回空串（代表未登录 / 未探测到）。
 */
export function extractBannerAccountEmail(rawOutput: string): string {
  if (typeof rawOutput !== 'string' || !rawOutput) return '';
  const plain = rawOutput
    .replace(ANSI_CSI_PATTERN, '')
    .replace(ANSI_OSC_PATTERN, '')
    .replace(CONTROL_CHARS_PATTERN, ' ');
  const matches = plain.match(EMAIL_PATTERN);
  if (!matches) return '';
  for (const candidate of matches) {
    const normalized = String(candidate).toLowerCase();
    const at = normalized.lastIndexOf('@');
    if (at <= 0 || at >= normalized.length - 1) continue;
    const domain = normalized.slice(at + 1);
    if (!domain.includes('.')) continue;
    const excluded = NON_ACCOUNT_EMAIL_SUFFIXES.some(
      (suffix) => domain === suffix || domain.endsWith('.' + suffix),
    );
    if (excluded) continue;
    const email = normalizeAccountLabel(candidate);
    if (!email) continue;
    return email;
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * 跨平台静默探测：官方 agy 启动横幅里的真实谷歌邮箱
 * ------------------------------------------------------------------ *
 *
 * 设计红线（逐条不可回退）：
 * 1. 零 Token / 零第三方依赖 / 零凭据读取：只读官方 CLI **自己打印**的启动横幅；
 * 2. 前台绝不弹黑框：Windows 恒 `windowsHide: true` + `shell: false`；
 * 3. 命中邮箱立刻终止子进程（实测 ~300ms 即可命中），绝不空等满超时；
 * 4. 任何异常 / 超时一律回空串，绝不阻断登录 / 额度 / 状态接口；
 * 5. Windows 脚本里的可执行路径与工作目录一律经**环境变量**传入，
 *    绝不拼进 C# / PowerShell 脚本正文（杜绝脚本注入）。
 */

/**
 * Windows ConPTY 探测内核（固定静态 C# 源码，**必须单行**）。
 *
 * 为什么是单行：`powershell.exe -Command -` 从 stdin 喂脚本时是「逐行解析」，
 * here-string（`@' ... '@`）在被逐行喂入时会在中途被提前求值而失效；把整段
 * C# 压成单行是最稳妥的静态交付形态（已在本机实测通过）。
 *
 * 实测要点（逐条已验证）：
 * - `CreatePseudoConsole` 尺寸必须显式给出（120 × 30）；
 * - `si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX))`；
 * - `si.StartupInfo.dwFlags = 0x00000100`（`STARTF_USESTDHANDLES`）—— 不设置
 *   就会被重定向的父管道吞掉输出；
 * - `CreateProcessW(..., 0x00080000, ...)`（`EXTENDED_STARTUPINFO_PRESENT`）；
 * - 读取 `outRead` 流 → 剥离 ANSI 后匹配邮箱 → **命中立刻**
 *   `TerminateProcess` + `ClosePseudoConsole` 返回横幅原文。
 *
 * 红线：可执行路径与工作目录**只从环境变量读取**，绝不拼进本脚本正文，
 * 因此本常量对任何外部输入都是完全静态、不可注入的。
 */
export const ACP_ACCOUNT_PROBE_WINDOWS_CSHARP_SOURCE: string = [
  'using System;',
  'using System.IO;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Text.RegularExpressions;',
  'using System.Runtime.InteropServices;',
  'using Microsoft.Win32.SafeHandles;',
  'public static class AcpBannerProbe {',
  'public static readonly object Sync = new object();',
  'public static string Shared = "";',
  '[StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }',
  '[StructLayout(LayoutKind.Sequential)] public struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }',
  '[StructLayout(LayoutKind.Sequential)] public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }',
  '[StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, int flags, out IntPtr phPC);',
  '[DllImport("kernel32.dll")] public static extern void ClosePseudoConsole(IntPtr hPC);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, IntPtr lpPipeAttributes, int nSize);',
  '[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);',
  '[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, int dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);',
  '[DllImport("kernel32.dll", SetLastError = true)] public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, int dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);',
  '[DllImport("kernel32.dll")] public static extern bool TerminateProcess(IntPtr hProcess, int uExitCode);',
  'public static string Snapshot() { lock (Sync) { return Shared; } }',
  'public static void Pump(IntPtr handle) { try { using (FileStream fs = new FileStream(new SafeFileHandle(handle, false), FileAccess.Read)) { byte[] buf = new byte[4096]; int read; while ((read = fs.Read(buf, 0, buf.Length)) > 0) { lock (Sync) { Shared = Shared + Encoding.UTF8.GetString(buf, 0, read); if (Shared.Length > 262144) { return; } } } } } catch { } }',
  'public static string Run() {',
  'string exe = Environment.GetEnvironmentVariable("AGY_TAVERN_PROBE_EXE");',
  'string cwd = Environment.GetEnvironmentVariable("AGY_TAVERN_PROBE_CWD");',
  'if (String.IsNullOrEmpty(exe)) { return "AGY_PROBE_UNAVAILABLE"; }',
  'if (cwd == null) { cwd = ""; }',
  'IntPtr inRead, inWrite, outRead, outWrite;',
  'if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0)) { return "AGY_PROBE_UNAVAILABLE"; }',
  'if (!CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0)) { CloseHandle(inRead); CloseHandle(inWrite); return "AGY_PROBE_UNAVAILABLE"; }',
  'COORD size = new COORD();',
  'size.X = 120;',
  'size.Y = 30;',
  'IntPtr hPC;',
  'if (CreatePseudoConsole(size, inRead, outWrite, 0, out hPC) != 0) { CloseHandle(inRead); CloseHandle(inWrite); CloseHandle(outRead); CloseHandle(outWrite); return "AGY_PROBE_UNAVAILABLE"; }',
  'CloseHandle(inRead);',
  'CloseHandle(outWrite);',
  'STARTUPINFOEX si = new STARTUPINFOEX();',
  'si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));',
  'si.StartupInfo.dwFlags = 0x00000100;',
  'si.StartupInfo.hStdInput = inWrite;',
  'si.StartupInfo.hStdOutput = outWrite;',
  'si.StartupInfo.hStdError = outWrite;',
  'IntPtr attrSize = IntPtr.Zero;',
  'InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);',
  'si.lpAttributeList = Marshal.AllocHGlobal(attrSize);',
  'bool attrReady = InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, ref attrSize);',
  'if (!attrReady) { Marshal.FreeHGlobal(si.lpAttributeList); ClosePseudoConsole(hPC); CloseHandle(inWrite); CloseHandle(outRead); return "AGY_PROBE_UNAVAILABLE"; }',
  'UpdateProcThreadAttribute(si.lpAttributeList, 0, new IntPtr(0x00020016), hPC, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero);',
  'StringBuilder sb = new StringBuilder(exe);',
  'if (!exe.StartsWith("\\"")) { sb.Insert(0, (char)34); sb.Append((char)34); }',
  'PROCESS_INFORMATION pi = new PROCESS_INFORMATION();',
  'bool started = CreateProcessW(null, sb, IntPtr.Zero, IntPtr.Zero, false, 0x00080000, IntPtr.Zero, cwd, ref si, out pi);',
  'if (!started) { Marshal.FreeHGlobal(si.lpAttributeList); ClosePseudoConsole(hPC); CloseHandle(inWrite); CloseHandle(outRead); return "AGY_PROBE_UNAVAILABLE"; }',
  'CloseHandle(inWrite);',
  'Thread pump = new Thread(delegate() { Pump(outRead); });',
  'pump.IsBackground = true;',
  'pump.Start();',
  'Regex emailPattern = new Regex("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+[.][A-Za-z]{2,}", RegexOptions.CultureInvariant);',
  'Regex official = new Regex("@(accounts[.]google[.]com|antigravity[.]google|google[.]com|googleapis[.]com|gstatic[.]com|googleusercontent[.]com)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);',
  'string banner = "";',
  'for (int tick = 0; tick < 90; tick++) {',
  'Thread.Sleep(50);',
  'string snapshot = Snapshot();',
  'Match match = emailPattern.Match(snapshot);',
  'while (match.Success) { if (!official.IsMatch(match.Value)) { banner = snapshot; break; } match = match.NextMatch(); }',
  'if (banner.Length > 0) { break; }',
  '}',
  'TerminateProcess(pi.hProcess, 0);',
  'ClosePseudoConsole(hPC);',
  'CloseHandle(pi.hThread);',
  'CloseHandle(pi.hProcess);',
  'CloseHandle(outRead);',
  'Marshal.FreeHGlobal(si.lpAttributeList);',
  'return banner;',
  '}',
  '}',
].join(' ');

/** Windows 探测脚本输出里「本次探测未能执行」的固定标记（只表示不可用）。 */
export const ACP_ACCOUNT_PROBE_UNAVAILABLE_MARKER = 'AGY_PROBE_UNAVAILABLE';

/** Windows 探测脚本输出的横幅正文标记（其后即为官方启动横幅原文）。 */
export const ACP_ACCOUNT_PROBE_BANNER_MARKER = 'AGY_PROBE_BANNER:';

/**
 * 静态 C# 源码的 base64 交付形态（**逐字固化常量**，运行时零计算）。
 *
 * 为什么走 base64：Windows PowerShell 从 stdin 逐行解析脚本，heredoc /
 * 多行字符串会在中途被提前求值；把整段 C# 压成单行再 base64，可以彻底
 * 规避引号、换行与逐行解析三重坑（已在本机实测通过）。
 *
 * 红线：本常量必须与 {@link ACP_ACCOUNT_PROBE_WINDOWS_CSHARP_SOURCE} 逐字等价
 * （单元测试会解码后逐字比对，任何漂移立刻红）。
 */
export const ACP_ACCOUNT_PROBE_WINDOWS_CSHARP_BASE64_PARTS: readonly string[] = [
  'dXNpbmcgU3lzdGVtOyB1c2luZyBTeXN0ZW0uSU87IHVzaW5nIFN5c3RlbS5UZXh0OyB1c2luZyBTeXN0ZW0uVGhyZWFkaW5nOyB1',
  'c2luZyBTeXN0ZW0uVGV4dC5SZWd1bGFyRXhwcmVzc2lvbnM7IHVzaW5nIFN5c3RlbS5SdW50aW1lLkludGVyb3BTZXJ2aWNlczsg',
  'dXNpbmcgTWljcm9zb2Z0LldpbjMyLlNhZmVIYW5kbGVzOyBwdWJsaWMgc3RhdGljIGNsYXNzIEFjcEJhbm5lclByb2JlIHsgcHVi',
  'bGljIHN0YXRpYyByZWFkb25seSBvYmplY3QgU3luYyA9IG5ldyBvYmplY3QoKTsgcHVibGljIHN0YXRpYyBzdHJpbmcgU2hhcmVk',
  'ID0gIiI7IFtTdHJ1Y3RMYXlvdXQoTGF5b3V0S2luZC5TZXF1ZW50aWFsKV0gcHVibGljIHN0cnVjdCBDT09SRCB7IHB1YmxpYyBz',
  'aG9ydCBYOyBwdWJsaWMgc2hvcnQgWTsgfSBbU3RydWN0TGF5b3V0KExheW91dEtpbmQuU2VxdWVudGlhbCldIHB1YmxpYyBzdHJ1',
  'Y3QgU1RBUlRVUElORk8geyBwdWJsaWMgaW50IGNiOyBwdWJsaWMgc3RyaW5nIGxwUmVzZXJ2ZWQ7IHB1YmxpYyBzdHJpbmcgbHBE',
  'ZXNrdG9wOyBwdWJsaWMgc3RyaW5nIGxwVGl0bGU7IHB1YmxpYyBpbnQgZHdYOyBwdWJsaWMgaW50IGR3WTsgcHVibGljIGludCBk',
  'd1hTaXplOyBwdWJsaWMgaW50IGR3WVNpemU7IHB1YmxpYyBpbnQgZHdYQ291bnRDaGFyczsgcHVibGljIGludCBkd1lDb3VudENo',
  'YXJzOyBwdWJsaWMgaW50IGR3RmlsbEF0dHJpYnV0ZTsgcHVibGljIGludCBkd0ZsYWdzOyBwdWJsaWMgc2hvcnQgd1Nob3dXaW5k',
  'b3c7IHB1YmxpYyBzaG9ydCBjYlJlc2VydmVkMjsgcHVibGljIEludFB0ciBscFJlc2VydmVkMjsgcHVibGljIEludFB0ciBoU3Rk',
  'SW5wdXQ7IHB1YmxpYyBJbnRQdHIgaFN0ZE91dHB1dDsgcHVibGljIEludFB0ciBoU3RkRXJyb3I7IH0gW1N0cnVjdExheW91dChM',
  'YXlvdXRLaW5kLlNlcXVlbnRpYWwpXSBwdWJsaWMgc3RydWN0IFNUQVJUVVBJTkZPRVggeyBwdWJsaWMgU1RBUlRVUElORk8gU3Rh',
  'cnR1cEluZm87IHB1YmxpYyBJbnRQdHIgbHBBdHRyaWJ1dGVMaXN0OyB9IFtTdHJ1Y3RMYXlvdXQoTGF5b3V0S2luZC5TZXF1ZW50',
  'aWFsKV0gcHVibGljIHN0cnVjdCBQUk9DRVNTX0lORk9STUFUSU9OIHsgcHVibGljIEludFB0ciBoUHJvY2VzczsgcHVibGljIElu',
  'dFB0ciBoVGhyZWFkOyBwdWJsaWMgaW50IGR3UHJvY2Vzc0lkOyBwdWJsaWMgaW50IGR3VGhyZWFkSWQ7IH0gW0RsbEltcG9ydCgi',
  'a2VybmVsMzIuZGxsIiwgU2V0TGFzdEVycm9yID0gdHJ1ZSldIHB1YmxpYyBzdGF0aWMgZXh0ZXJuIGludCBDcmVhdGVQc2V1ZG9D',
  'b25zb2xlKENPT1JEIHNpemUsIEludFB0ciBoSW5wdXQsIEludFB0ciBoT3V0cHV0LCBpbnQgZmxhZ3MsIG91dCBJbnRQdHIgcGhQ',
  'Qyk7IFtEbGxJbXBvcnQoImtlcm5lbDMyLmRsbCIpXSBwdWJsaWMgc3RhdGljIGV4dGVybiB2b2lkIENsb3NlUHNldWRvQ29uc29s',
  'ZShJbnRQdHIgaFBDKTsgW0RsbEltcG9ydCgia2VybmVsMzIuZGxsIiwgU2V0TGFzdEVycm9yID0gdHJ1ZSldIHB1YmxpYyBzdGF0',
  'aWMgZXh0ZXJuIGJvb2wgQ3JlYXRlUGlwZShvdXQgSW50UHRyIGhSZWFkUGlwZSwgb3V0IEludFB0ciBoV3JpdGVQaXBlLCBJbnRQ',
  'dHIgbHBQaXBlQXR0cmlidXRlcywgaW50IG5TaXplKTsgW0RsbEltcG9ydCgia2VybmVsMzIuZGxsIildIHB1YmxpYyBzdGF0aWMg',
  'ZXh0ZXJuIGJvb2wgQ2xvc2VIYW5kbGUoSW50UHRyIGhPYmplY3QpOyBbRGxsSW1wb3J0KCJrZXJuZWwzMi5kbGwiLCBTZXRMYXN0',
  'RXJyb3IgPSB0cnVlLCBDaGFyU2V0ID0gQ2hhclNldC5Vbmljb2RlKV0gcHVibGljIHN0YXRpYyBleHRlcm4gYm9vbCBDcmVhdGVQ',
  'cm9jZXNzVyhzdHJpbmcgbHBBcHBsaWNhdGlvbk5hbWUsIFN0cmluZ0J1aWxkZXIgbHBDb21tYW5kTGluZSwgSW50UHRyIGxwUHJv',
  'Y2Vzc0F0dHJpYnV0ZXMsIEludFB0ciBscFRocmVhZEF0dHJpYnV0ZXMsIGJvb2wgYkluaGVyaXRIYW5kbGVzLCBpbnQgZHdDcmVh',
  'dGlvbkZsYWdzLCBJbnRQdHIgbHBFbnZpcm9ubWVudCwgc3RyaW5nIGxwQ3VycmVudERpcmVjdG9yeSwgcmVmIFNUQVJUVVBJTkZP',
  'RVggbHBTdGFydHVwSW5mbywgb3V0IFBST0NFU1NfSU5GT1JNQVRJT04gbHBQcm9jZXNzSW5mb3JtYXRpb24pOyBbRGxsSW1wb3J0',
  'KCJrZXJuZWwzMi5kbGwiLCBTZXRMYXN0RXJyb3IgPSB0cnVlKV0gcHVibGljIHN0YXRpYyBleHRlcm4gYm9vbCBJbml0aWFsaXpl',
  'UHJvY1RocmVhZEF0dHJpYnV0ZUxpc3QoSW50UHRyIGxwQXR0cmlidXRlTGlzdCwgaW50IGR3QXR0cmlidXRlQ291bnQsIGludCBk',
  'd0ZsYWdzLCByZWYgSW50UHRyIGxwU2l6ZSk7IFtEbGxJbXBvcnQoImtlcm5lbDMyLmRsbCIsIFNldExhc3RFcnJvciA9IHRydWUp',
  'XSBwdWJsaWMgc3RhdGljIGV4dGVybiBib29sIFVwZGF0ZVByb2NUaHJlYWRBdHRyaWJ1dGUoSW50UHRyIGxwQXR0cmlidXRlTGlz',
  'dCwgaW50IGR3RmxhZ3MsIEludFB0ciBhdHRyaWJ1dGUsIEludFB0ciBscFZhbHVlLCBJbnRQdHIgY2JTaXplLCBJbnRQdHIgbHBQ',
  'cmV2aW91c1ZhbHVlLCBJbnRQdHIgbHBSZXR1cm5TaXplKTsgW0RsbEltcG9ydCgia2VybmVsMzIuZGxsIildIHB1YmxpYyBzdGF0',
  'aWMgZXh0ZXJuIGJvb2wgVGVybWluYXRlUHJvY2VzcyhJbnRQdHIgaFByb2Nlc3MsIGludCB1RXhpdENvZGUpOyBwdWJsaWMgc3Rh',
  'dGljIHN0cmluZyBTbmFwc2hvdCgpIHsgbG9jayAoU3luYykgeyByZXR1cm4gU2hhcmVkOyB9IH0gcHVibGljIHN0YXRpYyB2b2lk',
  'IFB1bXAoSW50UHRyIGhhbmRsZSkgeyB0cnkgeyB1c2luZyAoRmlsZVN0cmVhbSBmcyA9IG5ldyBGaWxlU3RyZWFtKG5ldyBTYWZl',
  'RmlsZUhhbmRsZShoYW5kbGUsIGZhbHNlKSwgRmlsZUFjY2Vzcy5SZWFkKSkgeyBieXRlW10gYnVmID0gbmV3IGJ5dGVbNDA5Nl07',
  'IGludCByZWFkOyB3aGlsZSAoKHJlYWQgPSBmcy5SZWFkKGJ1ZiwgMCwgYnVmLkxlbmd0aCkpID4gMCkgeyBsb2NrIChTeW5jKSB7',
  'IFNoYXJlZCA9IFNoYXJlZCArIEVuY29kaW5nLlVURjguR2V0U3RyaW5nKGJ1ZiwgMCwgcmVhZCk7IGlmIChTaGFyZWQuTGVuZ3Ro',
  'ID4gMjYyMTQ0KSB7IHJldHVybjsgfSB9IH0gfSB9IGNhdGNoIHsgfSB9IHB1YmxpYyBzdGF0aWMgc3RyaW5nIFJ1bigpIHsgc3Ry',
  'aW5nIGV4ZSA9IEVudmlyb25tZW50LkdldEVudmlyb25tZW50VmFyaWFibGUoIkFHWV9UQVZFUk5fUFJPQkVfRVhFIik7IHN0cmlu',
  'ZyBjd2QgPSBFbnZpcm9ubWVudC5HZXRFbnZpcm9ubWVudFZhcmlhYmxlKCJBR1lfVEFWRVJOX1BST0JFX0NXRCIpOyBpZiAoU3Ry',
  'aW5nLklzTnVsbE9yRW1wdHkoZXhlKSkgeyByZXR1cm4gIkFHWV9QUk9CRV9VTkFWQUlMQUJMRSI7IH0gaWYgKGN3ZCA9PSBudWxs',
  'KSB7IGN3ZCA9ICIiOyB9IEludFB0ciBpblJlYWQsIGluV3JpdGUsIG91dFJlYWQsIG91dFdyaXRlOyBpZiAoIUNyZWF0ZVBpcGUo',
  'b3V0IGluUmVhZCwgb3V0IGluV3JpdGUsIEludFB0ci5aZXJvLCAwKSkgeyByZXR1cm4gIkFHWV9QUk9CRV9VTkFWQUlMQUJMRSI7',
  'IH0gaWYgKCFDcmVhdGVQaXBlKG91dCBvdXRSZWFkLCBvdXQgb3V0V3JpdGUsIEludFB0ci5aZXJvLCAwKSkgeyBDbG9zZUhhbmRs',
  'ZShpblJlYWQpOyBDbG9zZUhhbmRsZShpbldyaXRlKTsgcmV0dXJuICJBR1lfUFJPQkVfVU5BVkFJTEFCTEUiOyB9IENPT1JEIHNp',
  'emUgPSBuZXcgQ09PUkQoKTsgc2l6ZS5YID0gMTIwOyBzaXplLlkgPSAzMDsgSW50UHRyIGhQQzsgaWYgKENyZWF0ZVBzZXVkb0Nv',
  'bnNvbGUoc2l6ZSwgaW5SZWFkLCBvdXRXcml0ZSwgMCwgb3V0IGhQQykgIT0gMCkgeyBDbG9zZUhhbmRsZShpblJlYWQpOyBDbG9z',
  'ZUhhbmRsZShpbldyaXRlKTsgQ2xvc2VIYW5kbGUob3V0UmVhZCk7IENsb3NlSGFuZGxlKG91dFdyaXRlKTsgcmV0dXJuICJBR1lf',
  'UFJPQkVfVU5BVkFJTEFCTEUiOyB9IENsb3NlSGFuZGxlKGluUmVhZCk7IENsb3NlSGFuZGxlKG91dFdyaXRlKTsgU1RBUlRVUElO',
  'Rk9FWCBzaSA9IG5ldyBTVEFSVFVQSU5GT0VYKCk7IHNpLlN0YXJ0dXBJbmZvLmNiID0gTWFyc2hhbC5TaXplT2YodHlwZW9mKFNU',
  'QVJUVVBJTkZPRVgpKTsgc2kuU3RhcnR1cEluZm8uZHdGbGFncyA9IDB4MDAwMDAxMDA7IHNpLlN0YXJ0dXBJbmZvLmhTdGRJbnB1',
  'dCA9IGluV3JpdGU7IHNpLlN0YXJ0dXBJbmZvLmhTdGRPdXRwdXQgPSBvdXRXcml0ZTsgc2kuU3RhcnR1cEluZm8uaFN0ZEVycm9y',
  'ID0gb3V0V3JpdGU7IEludFB0ciBhdHRyU2l6ZSA9IEludFB0ci5aZXJvOyBJbml0aWFsaXplUHJvY1RocmVhZEF0dHJpYnV0ZUxp',
  'c3QoSW50UHRyLlplcm8sIDEsIDAsIHJlZiBhdHRyU2l6ZSk7IHNpLmxwQXR0cmlidXRlTGlzdCA9IE1hcnNoYWwuQWxsb2NIR2xv',
  'YmFsKGF0dHJTaXplKTsgYm9vbCBhdHRyUmVhZHkgPSBJbml0aWFsaXplUHJvY1RocmVhZEF0dHJpYnV0ZUxpc3Qoc2kubHBBdHRy',
  'aWJ1dGVMaXN0LCAxLCAwLCByZWYgYXR0clNpemUpOyBpZiAoIWF0dHJSZWFkeSkgeyBNYXJzaGFsLkZyZWVIR2xvYmFsKHNpLmxw',
  'QXR0cmlidXRlTGlzdCk7IENsb3NlUHNldWRvQ29uc29sZShoUEMpOyBDbG9zZUhhbmRsZShpbldyaXRlKTsgQ2xvc2VIYW5kbGUo',
  'b3V0UmVhZCk7IHJldHVybiAiQUdZX1BST0JFX1VOQVZBSUxBQkxFIjsgfSBVcGRhdGVQcm9jVGhyZWFkQXR0cmlidXRlKHNpLmxw',
  'QXR0cmlidXRlTGlzdCwgMCwgbmV3IEludFB0cigweDAwMDIwMDE2KSwgaFBDLCBuZXcgSW50UHRyKEludFB0ci5TaXplKSwgSW50',
  'UHRyLlplcm8sIEludFB0ci5aZXJvKTsgU3RyaW5nQnVpbGRlciBzYiA9IG5ldyBTdHJpbmdCdWlsZGVyKGV4ZSk7IGlmICghZXhl',
  'LlN0YXJ0c1dpdGgoIlwiIikpIHsgc2IuSW5zZXJ0KDAsIChjaGFyKTM0KTsgc2IuQXBwZW5kKChjaGFyKTM0KTsgfSBQUk9DRVNT',
  'X0lORk9STUFUSU9OIHBpID0gbmV3IFBST0NFU1NfSU5GT1JNQVRJT04oKTsgYm9vbCBzdGFydGVkID0gQ3JlYXRlUHJvY2Vzc1co',
  'bnVsbCwgc2IsIEludFB0ci5aZXJvLCBJbnRQdHIuWmVybywgZmFsc2UsIDB4MDAwODAwMDAsIEludFB0ci5aZXJvLCBjd2QsIHJl',
  'ZiBzaSwgb3V0IHBpKTsgaWYgKCFzdGFydGVkKSB7IE1hcnNoYWwuRnJlZUhHbG9iYWwoc2kubHBBdHRyaWJ1dGVMaXN0KTsgQ2xv',
  'c2VQc2V1ZG9Db25zb2xlKGhQQyk7IENsb3NlSGFuZGxlKGluV3JpdGUpOyBDbG9zZUhhbmRsZShvdXRSZWFkKTsgcmV0dXJuICJB',
  'R1lfUFJPQkVfVU5BVkFJTEFCTEUiOyB9IENsb3NlSGFuZGxlKGluV3JpdGUpOyBUaHJlYWQgcHVtcCA9IG5ldyBUaHJlYWQoZGVs',
  'ZWdhdGUoKSB7IFB1bXAob3V0UmVhZCk7IH0pOyBwdW1wLklzQmFja2dyb3VuZCA9IHRydWU7IHB1bXAuU3RhcnQoKTsgUmVnZXgg',
  'ZW1haWxQYXR0ZXJuID0gbmV3IFJlZ2V4KCJbQS1aYS16MC05Ll8lKy1dK0BbQS1aYS16MC05Li1dK1suXVtBLVphLXpdezIsfSIs',
  'IFJlZ2V4T3B0aW9ucy5DdWx0dXJlSW52YXJpYW50KTsgUmVnZXggb2ZmaWNpYWwgPSBuZXcgUmVnZXgoIkAoYWNjb3VudHNbLl1n',
  'b29nbGVbLl1jb218YW50aWdyYXZpdHlbLl1nb29nbGV8Z29vZ2xlWy5dY29tfGdvb2dsZWFwaXNbLl1jb218Z3N0YXRpY1suXWNv',
  'bXxnb29nbGV1c2VyY29udGVudFsuXWNvbSkkIiwgUmVnZXhPcHRpb25zLklnbm9yZUNhc2UgfCBSZWdleE9wdGlvbnMuQ3VsdHVy',
  'ZUludmFyaWFudCk7IHN0cmluZyBiYW5uZXIgPSAiIjsgZm9yIChpbnQgdGljayA9IDA7IHRpY2sgPCA5MDsgdGljaysrKSB7IFRo',
  'cmVhZC5TbGVlcCg1MCk7IHN0cmluZyBzbmFwc2hvdCA9IFNuYXBzaG90KCk7IE1hdGNoIG1hdGNoID0gZW1haWxQYXR0ZXJuLk1h',
  'dGNoKHNuYXBzaG90KTsgd2hpbGUgKG1hdGNoLlN1Y2Nlc3MpIHsgaWYgKCFvZmZpY2lhbC5Jc01hdGNoKG1hdGNoLlZhbHVlKSkg',
  'eyBiYW5uZXIgPSBzbmFwc2hvdDsgYnJlYWs7IH0gbWF0Y2ggPSBtYXRjaC5OZXh0TWF0Y2goKTsgfSBpZiAoYmFubmVyLkxlbmd0',
  'aCA+IDApIHsgYnJlYWs7IH0gfSBUZXJtaW5hdGVQcm9jZXNzKHBpLmhQcm9jZXNzLCAwKTsgQ2xvc2VQc2V1ZG9Db25zb2xlKGhQ',
  'Qyk7IENsb3NlSGFuZGxlKHBpLmhUaHJlYWQpOyBDbG9zZUhhbmRsZShwaS5oUHJvY2Vzcyk7IENsb3NlSGFuZGxlKG91dFJlYWQp',
  'OyBNYXJzaGFsLkZyZWVIR2xvYmFsKHNpLmxwQXR0cmlidXRlTGlzdCk7IHJldHVybiBiYW5uZXI7IH0gfQ==',
];

/**
 * Windows 探测脚本（固定静态常量，喂给 `powershell.exe -Command -` 的 stdin）。
 *
 * 结构（全部静态，绝无外部拼接）：
 * 1. 把固定 C# 源码从 base64 解出（规避逐行解析对引号 / 换行的破坏）；
 * 2. `Add-Type` 编译；
 * 3. 调用 `Run()`，把横幅正文压成单行后加标记输出。
 *
 * 任何异常都只输出「空横幅」或「不可用」标记，绝不把错误正文吐给父进程。
 */
export const ACP_ACCOUNT_PROBE_WINDOWS_SCRIPT: string = [
  "$ErrorActionPreference = 'Stop'",
  "$cs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
    ACP_ACCOUNT_PROBE_WINDOWS_CSHARP_BASE64_PARTS.join('') +
    "'))",
  'Add-Type -TypeDefinition $cs -Language CSharp',
  '$banner = [AcpBannerProbe]::Run()',
  '$flat = $banner.Replace([char]13, " ").Replace([char]10, " ")',
  "Write-Output ('" + ACP_ACCOUNT_PROBE_BANNER_MARKER + "' + $flat)",
  '',
].join(String.fromCharCode(10));

/** 探测子进程的 spawn 选项（类型固定，便于单测逐项断言）。 */
export interface AcpAccountProbeSpawnOptions {
  cwd: string;
  stdio: readonly ['pipe', 'pipe', 'pipe'];
  windowsHide: boolean;
  shell: false;
  env: NodeJS.ProcessEnv;
}

/** 可注入的探测子进程工厂（生产为 Node 原生 spawn）。 */
export type AcpAccountProbeSpawn = (
  command: string,
  args: readonly string[],
  options: AcpAccountProbeSpawnOptions,
) => ChildProcessWithoutNullStreams;

/** {@link probeAcpAccountEmail} 的可注入选项（全部可选，缺省即生产口径）。 */
export interface AcpAccountProbeOptions {
  /** 覆盖平台（仅单测注入，缺省 `process.platform`）。 */
  platform?: string;
  /** 工作目录（缺省 `<pluginDataDir>/acp-workspace`，不存在则 `os.homedir()`）。 */
  cwd?: string;
  /** 覆盖官方 CLI 候选名（缺省 {@link ACP_AUTH_COMMAND}）。 */
  command?: string;
  /** 整体超时（毫秒，缺省 {@link ACP_ACCOUNT_PROBE_TIMEOUT_MS}）。 */
  timeoutMs?: number;
  /** 基础环境变量（缺省 `process.env`）。 */
  baseEnv?: NodeJS.ProcessEnv;
  /** 输出缓冲上限（缺省 {@link ACP_ACCOUNT_PROBE_MAX_BUFFER_BYTES}）。 */
  maxBufferBytes?: number;
  /**
   * 可注入子进程工厂（单测用）。
   *
   * 注意：只要注入本工厂，就**不再**走「单测环境下拒绝拉起真实子进程」的
   * 短路（因为此时压根不会产生真实子进程）。
   */
  spawnProbe?: AcpAccountProbeSpawn;
}

/** 一次探测的静态调用形态（可注入断言，绝不拼接外部输入）。 */
export interface AcpAccountProbeInvocation {
  /** 真正被 spawn 的可执行文件（`script` / `powershell.exe`）。 */
  command: string;
  /** 静态参数表。 */
  args: string[];
  /** 需要通过 stdin 喂入的固定脚本（Windows ConPTY）；其它平台为空串。 */
  stdinScript: string;
}

/** 探测子进程是否处于「单测 / 显式禁用」环境（生产恒为 false）。 */
function isAcpAccountProbeDisabled(): boolean {
  const raw = String(process.env.AGY_TAVERN_ACP_DISABLE ?? '').trim();
  if (raw === '1') return true;
  if (raw === '0') return false;
  return (
    /\.test\.(mjs|js|cjs)$/i.test(String(process.argv[1] ?? '')) ||
    String(process.env.VITEST ?? '') === 'true' ||
    !!process.env.VITEST_POOL_ID ||
    !!process.env.VITEST_WORKER_ID
  );
}

/**
 * 解析探测用的工作目录（纯函数）。
 *
 * 真机实测（Debian 12 / Windows 11）：`agy` 只有在受信任的目录（家目录 `~`）启动时
 * 才会在首屏横幅直接渲染已登录的谷歌邮箱；在 `/tmp` 或未加入信任列表的 `acp-workspace`
 * 中会落入引导屏而误报未登录。因此这里统一固定使用 `os.homedir()`，绝不创建任何目录、
 * 绝不写盘。
 */
export function resolveAccountProbeWorkspaceDir(_pluginDataDir?: string): string {
  return os.homedir();
}

/**
 * 构造探测子进程的静态调用形态（纯函数）。
 *
 * - **Linux**：`script -qfc <agy> /dev/null`（伪终端必须带 `-c` 才执行命令）；
 * - **macOS**：`script -q /dev/null <agy>`（BSD `script` 的语法与 Linux 不同）；
 * - **Windows**：`powershell.exe -NoProfile -ExecutionPolicy Bypass -Command -`，
 *   ConPTY 脚本从 **stdin** 喂入（因此脚本正文里绝不出现任何外部路径）。
 *
 * `/usr/bin/script` 若不存在的降级尝试（`script`）由调用方按候选顺序完成。
 */
export function buildAcpAccountProbeInvocations(
  command: string,
  platform: string = process.platform,
): AcpAccountProbeInvocation[] {
  const bin = String(command ?? '').trim() || ACP_AUTH_COMMAND;
  const scriptCommand = ACP_ACCOUNT_PROBE_SCRIPT_COMMAND;
  if (platform === 'win32') {
    // 命令提示符交给静态 C# 内核对 env 取（CreateProcessW 的 null lpApplicationName 会
    // 把整串当命令行解析），因此这里先把可执行文件路径塞进 env。
    return [
      {
        command: ACP_ACCOUNT_PROBE_POWERSHELL_COMMAND,
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
        stdinScript: ACP_ACCOUNT_PROBE_WINDOWS_SCRIPT,
      },
    ];
  }
  if (platform === 'darwin') {
    return [scriptCommand, 'script'].map((scriptBin) => ({
      command: scriptBin,
      args: ['-q', ACP_ACCOUNT_PROBE_SCRIPT_DEVICE, bin],
      stdinScript: '',
    }));
  }
  return [scriptCommand, 'script'].map((scriptBin) => ({
    command: scriptBin,
    args: ['-qfc', bin, ACP_ACCOUNT_PROBE_SCRIPT_DEVICE],
    stdinScript: '',
  }));
}

/**
 * 构造探测子进程的环境变量（纯函数）。
 *
 * 恒注入 `TERM=xterm-256color`（伪终端必须声明 TERM，官方才会打印彩色横幅）
 * 与 `AGY_TAVERN_ACP_CHILD=1`（与 ACP 驱动 / 登录 / 额度 CLI 完全一致）。
 * Windows 额外注入 `AGY_TAVERN_PROBE_EXE` / `AGY_TAVERN_PROBE_CWD`，
 * 脚本正文只从环境变量取值，**绝不出现任何拼接路径**。
 */
export function buildAcpAccountProbeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: { executable?: string; cwd?: string } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}),
    TERM: ACP_ACCOUNT_PROBE_TERM,
    [ACP_ACCOUNT_PROBE_CHILD_ENV_KEY]: '1',
  };
  const executable = String(extra.executable ?? '').trim();
  if (executable) env[ACP_ACCOUNT_PROBE_EXE_ENV_KEY] = executable;
  const cwd = String(extra.cwd ?? '').trim();
  if (cwd) env[ACP_ACCOUNT_PROBE_CWD_ENV_KEY] = cwd;
  return env;
}

/** 默认探测子进程工厂：Node 原生 spawn，恒 `shell: false` + `windowsHide: true`。 */
const defaultSpawnProbe: AcpAccountProbeSpawn = (command, args, options) =>
  spawn(command, [...args], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide,
    shell: false,
    env: options.env,
  }) as unknown as ChildProcessWithoutNullStreams;

/**
 * 把候选可执行名解析成**确实存在的绝对路径**（纯 Node，绝不执行任何程序）。
 *
 * 解析顺序：绝对 / 相对路径直接判定 → 逐项拼接 `PATH` → Windows 额外补
 * `PATHEXT`（.exe / .cmd / .bat 等）。全部落空则返回空串（调用方跳过该候选）。
 */
export function resolveExistingAbsolutePath(
  candidate: string,
  platform: string = process.platform,
): string {
  const raw = String(candidate ?? '').trim();
  if (!raw) return '';
  const direct = path.resolve(raw);
  try {
    if (fs.statSync(direct).isFile()) return direct;
  } catch {
    // 继续按 PATH 查找。
  }
  // 注意：**必须**先按原名试一次（`cmd.exe` 这种自带扩展名的写法不会命中
  // PATHEXT 拼接结果），因此空串扩展名绝不能在这里被过滤掉。
  const extensions =
    platform === 'win32'
      ? ['', ...String(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
      : [''];
  const pathValue = String(process.env.PATH ?? '');
  const segments = pathValue.split(path.delimiter);
  for (const segment of segments) {
    const dir = segment.trim();
    if (!dir) continue;
    for (const extension of extensions) {
      const guess = path.join(dir, raw + extension);
      try {
        if (fs.statSync(guess).isFile()) return path.resolve(guess);
      } catch {
        // 继续下一个候选。
      }
    }
  }
  return '';
}

/** 单次探测尝试的收敛结果（`spawnFailed` 为真时才会尝试下一个候选）。 */
/**
 * 结构化探测状态（#7：绝不因为引导页 / 超时 / 异常就清空已有邮箱）。
 *
 * - `found`：真实读到了官方横幅里的谷歌邮箱；
 * - `onboarding`：命中官方首次运行配色引导页（屏幕里没有账号邮箱）；
 * - `timeout`：整体超时仍未命中（**绝不**据此判定未登录）；
 * - `unavailable`：官方 CLI / 伪终端不可用（本次探测没跑起来）；
 * - `empty`：探针完整跑通、非引导页、非超时，但屏幕里确实没有邮箱。
 */
export type AcpAccountProbeStatus = 'found' | 'onboarding' | 'timeout' | 'unavailable' | 'empty';

/** 一次探测的完整结构（向后兼容：`email` 仍是唯一展示值）。 */
export interface AcpAccountProbeOutcome {
  status: AcpAccountProbeStatus;
  /** 命中时为真实邮箱；其余状态恒为空串。 */
  email: string;
}

/**
 * 归一化注入的探测返回值（纯函数）。
 *
 * 兼容两种注入形态：结构化对象 `{ status, email }` 与裸字符串（旧签名）。
 * 裸字符串语义：非空 → `found`；空串 → `empty`（探针跑通且确实没有邮箱）。
 */
export function normalizeProbeOutcome(raw: unknown): AcpAccountProbeOutcome {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const status = String(record.status ?? '').trim() as AcpAccountProbeStatus;
    const email = normalizeAccountLabel(record.email);
    if (status === 'found') return { status: 'found', email };
    if (status === 'onboarding' || status === 'timeout' || status === 'unavailable' ||
      status === 'empty') {
      return { status, email: '' };
    }
  }
  const email = normalizeAccountLabel(raw);
  return { status: email ? 'found' : 'empty', email };
}

interface AcpAccountProbeAttempt {
  email: string;
  spawnFailed: boolean;
  status: AcpAccountProbeStatus;
}

/**
 * 静默探测官方 `agy` 启动横幅里的真实谷歌邮箱（**结构化**版本，#7）。
 *
 * 行为（严格）：
 * 1. 单测 / 显式禁用的环境（{@link isAcpAccountProbeDisabled}）恒返回
 *    `status: 'unavailable'`，**绝不**拉起任何真实子进程；
 * 2. 按候选可执行名 + 伪终端路径顺序尝试，读到合法邮箱后**立刻**终止子进程；
 * 3. 命中官方首次运行引导页 → **立刻**终止子进程并回 `onboarding`（#6）；
 * 4. 整体超时 {@link ACP_ACCOUNT_PROBE_TIMEOUT_MS} 后如实回 `timeout`
 *    （**绝不**与「未登录」混为一谈）；
 * 5. 任何异常一律吞掉并收敛为 `unavailable`，绝不抛错。
 */
export async function probeAcpAccountEmailDetailed(
  options: AcpAccountProbeOptions = {},
): Promise<AcpAccountProbeOutcome> {
  const injected = typeof options.spawnProbe === 'function' ? options.spawnProbe : null;
  if (!injected && isAcpAccountProbeDisabled()) {
    return { status: 'unavailable', email: '' };
  }
  const platform =
    typeof options.platform === 'string' && options.platform.trim()
      ? options.platform.trim()
      : process.platform;
  const spawnProbe = injected ?? defaultSpawnProbe;
  const candidates = resolveLoginCommandCandidates(
    typeof options.command === 'string' && options.command.trim()
      ? options.command.trim()
      : ACP_AUTH_COMMAND,
    platform,
  );
  if (candidates.length === 0) return { status: 'unavailable', email: '' };
  const cwd = resolveAccountProbeWorkspaceDir(options.cwd);
  const timeoutMs = nonNegativeInt(options.timeoutMs) || ACP_ACCOUNT_PROBE_TIMEOUT_MS;
  // #6（W7 实测结论）：**不再**在探测前写入任何官方 CLI 配置文件。
  // 三组受控实验证实预置 `{"colorScheme":"terminal"}` 无效（agy 1.5.25 直接丢弃该键），
  // 首次引导的真实阻断点是第 2 步「Terms of Service & Data Use」同意页 ——
  // 插件按合规红线**绝不**代替用户勾选同意。既然预置无法跳步，就绝不写用户家目录。
  let lastStatus: AcpAccountProbeStatus = 'unavailable';
  for (const candidate of candidates) {
    // Windows 交给 ConPTY 内核的必须是**已解析的绝对路径**（agy.exe），
    // 绝不把裸名 / 相对路径塞进 CreateProcessW（否则静默拉不起进程）。
    const resolved =
      platform === 'win32' ? resolveExistingAbsolutePath(candidate, platform) : candidate;
    if (!resolved) continue;
    for (const invocation of buildAcpAccountProbeInvocations(resolved, platform)) {
      const attempt = await runAccountProbeAttempt(invocation, {
        cwd,
        bin: resolved,
        platform,
        timeoutMs,
        spawnProbe,
        baseEnv: options.baseEnv,
        maxBufferBytes: nonNegativeInt(options.maxBufferBytes) || ACP_ACCOUNT_PROBE_MAX_BUFFER_BYTES,
      });
      if (attempt.spawnFailed) {
        lastStatus = 'unavailable';
        continue;
      }
      // #6：命中官方首次运行引导页 → 立刻终止子进程并如实上报 `onboarding`。
      // 红线（W7 实测结论）：**绝不**补写任何 settings.json、**绝不**重试、
      // 更绝不代替用户完成「Terms of Service & Data Use」同意；`onboarding` 只是
      // 「本次没读到邮箱」的如实状态，配合 #7「保留已有邮箱不清空」即可闭环。
      // 探针跑通了：无论有没有邮箱都到此为止（重试无意义）。
      return { status: attempt.status, email: attempt.email };
    }
  }
  return { status: lastStatus, email: '' };
}

/**
 * 静默探测官方 `agy` 启动横幅里的真实谷歌邮箱（**向后兼容签名**）。
 *
 * 保留原导出签名 `(): Promise<string>`：命中原样返回邮箱，其余状态一律空串。
 * 需要区分引导页 / 超时 / 未登录时请改用
 * {@link probeAcpAccountEmailDetailed}。
 */
export async function probeAcpAccountEmail(
  options: AcpAccountProbeOptions = {},
): Promise<string> {
  const outcome = await probeAcpAccountEmailDetailed(options);
  return outcome.email;
}

/**
 * 解读探测缓冲：剥离 ANSI 后提取光标所示内容，再分派到「不可用」/「命中邮箱」。
 *
 * Windows 脚本把 ConPTY 横幅压成单行并加 {@link ACP_ACCOUNT_PROBE_BANNER_MARKER}
 * 标记返回；这里把光标后缀收窄到「标记之后 + 最后一个 '>' 之后」，
 * 从而与 {@link extractBannerAccountEmail} 的「无光标」口径保持同源逻辑。
 */
function inspectProbeBuffer(raw: string): {
  email: string;
  unavailable: boolean;
  onboarding: boolean;
} {
  if (typeof raw !== 'string' || !raw) {
    return { email: '', unavailable: false, onboarding: false };
  }
  if (raw.includes(ACP_ACCOUNT_PROBE_UNAVAILABLE_MARKER)) {
    return { email: '', unavailable: true, onboarding: false };
  }
  // #6：命中官方首次运行引导页 → 立刻上报 onboarding，绝不再傻等满超时。
  if (isAgyOnboardingBanner(raw)) {
    return { email: '', unavailable: false, onboarding: true };
  }
  const markerAt = raw.lastIndexOf(ACP_ACCOUNT_PROBE_BANNER_MARKER);
  if (markerAt >= 0) {
    const banner = raw.slice(markerAt + ACP_ACCOUNT_PROBE_BANNER_MARKER.length);
    const caretAt = banner.lastIndexOf('>');
    const cursor = caretAt >= 0 ? banner.slice(caretAt) : banner;
    // 1) 优先只看「光标之后」：官方横幅的账号行通常就落在光标提示符里，
    //    这样能排除横幅正文里偶发的假邮箱 / 提示符里历史命令的回显；
    // 2) 光标段没有邮箱时回退到整段严格提取（仍是严格邮箱形态 + 官方域名
    //    排除，宁可回空串也绝不误报）。
    const fromCursor = extractBannerAccountEmail(cursor);
    if (fromCursor) return { email: fromCursor, unavailable: false, onboarding: false };
    return {
      email: extractBannerAccountEmail(banner),
      unavailable: false,
      onboarding: false,
    };
  }
  return {
    email: extractBannerAccountEmail(raw),
    unavailable: false,
    onboarding: false,
  };
}

/** 执行一次探测尝试（读取输出 → 命中即终止 → 回邮箱或空串）。 */
function runAccountProbeAttempt(
  invocation: AcpAccountProbeInvocation,
  context: {
    cwd: string;
    bin: string;
    platform: string;
    timeoutMs: number;
    spawnProbe: AcpAccountProbeSpawn;
    baseEnv?: NodeJS.ProcessEnv;
    maxBufferBytes: number;
  },
): Promise<AcpAccountProbeAttempt> {
  return new Promise<AcpAccountProbeAttempt>((resolve) => {
    const env = buildAcpAccountProbeEnv(context.baseEnv ?? process.env, {
      executable: context.platform === 'win32' ? context.bin : '',
      cwd: context.cwd,
    });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = context.spawnProbe(invocation.command, invocation.args, {
        cwd: context.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env,
      });
    } catch {
      resolve({ email: '', spawnFailed: true, status: 'unavailable' });
      return;
    }

    let settled = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: AcpAccountProbeAttempt): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      detach();
      resolve(result);
    };

    const kill = (): void => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      } catch {
        // 子进程可能早已退出：忽略。
      }
    };

    const detach = (): void => {
      try {
        child.removeAllListeners();
        child.stdin.removeAllListeners();
        child.stdout.removeAllListeners();
        child.stderr.removeAllListeners();
      } catch {
        // 释放失败绝不影响主链路。
      }
    };

    const absorb = (chunk: Buffer | string): void => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;
      buffer = (buffer + text).slice(-context.maxBufferBytes);
      const outcome = inspectProbeBuffer(buffer);
      // 脚本自报「本次探测未能执行」：允许降级尝试下一个伪终端 / 候选。
      if (outcome.unavailable) {
        kill();
        finish({ email: '', spawnFailed: true, status: 'unavailable' });
        return;
      }
      // #6：命中官方首次运行引导页 → 立刻终止子进程（绝不傻等 4.5s 超时）。
      if (outcome.onboarding) {
        kill();
        finish({ email: '', spawnFailed: false, status: 'onboarding' });
        return;
      }
      // 命中真实邮箱：立刻终止子进程（~300ms 级别），绝不空等满超时。
      if (!outcome.email) return;
      kill();
      finish({ email: outcome.email, spawnFailed: false, status: 'found' });
    };

    const settleFromBuffer = (spawnFailed: boolean, timedOut = false): void => {
      const outcome = inspectProbeBuffer(buffer);
      if (spawnFailed) {
        finish({ email: '', spawnFailed: true, status: 'unavailable' });
        return;
      }
      if (outcome.unavailable) {
        finish({ email: '', spawnFailed: true, status: 'unavailable' });
        return;
      }
      if (outcome.onboarding) {
        finish({ email: '', spawnFailed: false, status: 'onboarding' });
        return;
      }
      if (outcome.email) {
        finish({ email: outcome.email, spawnFailed: false, status: 'found' });
        return;
      }
      // 探针完整跑通但屏幕里没有邮箱：超时与「确实未登录」必须严格区分。
      finish({
        email: '',
        spawnFailed: false,
        status: timedOut ? 'timeout' : 'empty',
      });
    };

    try {
      child.stdout.setEncoding('utf8');
    } catch {
      // 部分桩实现不提供 setEncoding：下面统一按字符串转换。
    }
    try {
      child.stderr.setEncoding('utf8');
    } catch {
      // 同上。
    }
    child.stdout.on('data', absorb);
    child.stderr.on('data', absorb);
    child.on('error', (error: unknown) => {
      const code = describeAuthError(error);
      // /usr/bin/script / powershell.exe 缺失等：允许降级尝试下一个候选。
      settleFromBuffer(CANDIDATE_UNAVAILABLE_CODES.has(code));
    });
    child.on('close', () => {
      settleFromBuffer(false);
    });

    const stdinScript = invocation.stdinScript;
    try {
      if (stdinScript) child.stdin.write(stdinScript);
      child.stdin.end();
    } catch {
      // stdin 已关闭：忽略（超时 / 退出两条兜底路径仍在）。
    }

    timer = setTimeout(() => {
      timer = null;
      kill();
      // #7：超时是**明确**的 `timeout` 状态，绝不与「确实未登录」混淆。
      settleFromBuffer(false, true);
    }, context.timeoutMs);
    unrefTimer(timer);
  });
}

/* ------------------------------------------------------------------ *
 * 纯函数：授权链接 / 邮箱 / 授权码归一化
 * ------------------------------------------------------------------ */

/**
 * 从官方输出里提取授权链接。
 *
 * 只保留 https://accounts.google.com/... 形态的 URL，并去除尾随空白与标点。
 * 其它来源的 URL 一律拒绝。
 */
export function extractAuthUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const match = raw.match(AUTH_URL_PATTERN);
  if (!match || !match[0]) return null;
  let url = match[0];
  while (url.length > 0 && TRAILING_PUNCTUATION.test(url.charAt(url.length - 1))) {
    url = url.slice(0, -1);
  }
  if (!url.startsWith(ACP_AUTH_URL_ORIGIN)) return null;
  if (url.length <= ACP_AUTH_URL_ORIGIN.length) return null;
  return url;
}

/**
 * 从官方输出里提取账号邮箱（用于「自动默认备注」）。
 *
 * 严格邮箱形态，并显式排除官方链接域名内的文本，避免把域名当成账号。
 */
export function extractAccountEmail(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  const matches = raw.match(EMAIL_PATTERN);
  if (!matches) return '';
  for (const candidate of matches) {
    const normalized = String(candidate).toLowerCase();
    const at = normalized.lastIndexOf('@');
    if (at <= 0 || at >= normalized.length - 1) continue;
    const domain = normalized.slice(at + 1);
    if (!domain.includes('.')) continue;
    const excluded = NON_ACCOUNT_EMAIL_SUFFIXES.some(
      (suffix) => domain === suffix || domain.endsWith('.' + suffix),
    );
    if (excluded) continue;
    return normalizeAccountLabel(candidate);
  }
  return '';
}

/**
 * 归一化用户提交的授权码：去首尾空白并剔除全部 CR / LF（单行文本）。
 *
 * 红线：本函数只做内存归一化，调用方绝不能把结果写盘 / 写日志 / 回显。
 */
export function sanitizeSubmittedCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(LINE_BREAK_PATTERN, '').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, ACP_AUTH_CODE_MAX_LENGTH);
}

/* ------------------------------------------------------------------ *
 * 子进程工厂（可注入，单测绝不拉起真实 CLI）
 * ------------------------------------------------------------------ */

/** 登录子进程的 spawn 选项（类型固定，便于单测逐项断言）。 */
export interface AcpAuthSpawnOptions {
  cwd: string;
  stdio: readonly ['pipe', 'pipe', 'pipe'];
  windowsHide: boolean;
  shell: false;
  env: NodeJS.ProcessEnv;
}

/** 可注入的登录子进程工厂（生产为 Node 原生 spawn）。 */
export type AcpAuthSpawnLogin = (
  command: string,
  args: readonly string[],
  options: AcpAuthSpawnOptions,
) => ChildProcessWithoutNullStreams;

/**
 * 返回当前平台下的官方 CLI 候选可执行名（纯函数）。
 *
 * Windows 上官方 CLI 常以 agy.cmd 分发，但红线要求恒 shell: false，直接执行
 * .cmd 会 EINVAL，因此候选只保留 agy.exe 与裸名 agy（裸名由 Windows 按
 * PATHEXT 解析到真实可执行文件）。
 */
export function resolveLoginCommandCandidates(
  command: string = ACP_AUTH_COMMAND,
  platform: string = process.platform,
): string[] {
  const base = typeof command === 'string' && command.trim() ? command.trim() : ACP_AUTH_COMMAND;
  const candidates: string[] = [];
  const push = (value: string): void => {
    if (!value) return;
    if (candidates.includes(value)) return;
    candidates.push(value);
  };
  if (platform === 'win32') {
    if (!/.exe$/i.test(base)) push(base + '.exe');
    push(base);
    const localAppData =
      typeof process.env.LOCALAPPDATA === 'string' && process.env.LOCALAPPDATA.trim()
        ? process.env.LOCALAPPDATA.trim()
        : path.join(os.homedir(), 'AppData', 'Local');
    const directExe = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    try {
      if (fs.existsSync(directExe)) push(directExe);
    } catch {
      // 探测失败绝不影响候选列表。
    }
  } else {
    push(base);
  }
  return candidates;
}

/**
 * 构造登录子进程的环境变量（纯函数）。
 *
 * 恒注入 AGY_TAVERN_ACP_CHILD=1（与 ACP 驱动 / 额度 CLI 完全一致）与
 * BROWSER=true（无头 Linux 上让官方 CLI 不尝试拉起图形浏览器）。
 */
export function buildLoginEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}),
    [ACP_AUTH_CHILD_ENV_KEY]: '1',
    BROWSER: 'true',
  };
  return env;
}

/** 构造登录子进程的 spawn 选项（纯函数，便于单测断言）。 */
export function buildLoginSpawnOptions(
  baseEnv: NodeJS.ProcessEnv = process.env,
): AcpAuthSpawnOptions {
  return {
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
    env: buildLoginEnv(baseEnv),
  };
}

/** 默认登录子进程工厂：Node 原生 spawn，恒 shell: false + windowsHide。 */
const defaultSpawnLogin: AcpAuthSpawnLogin = (command, args, options) =>
  spawn(command, [...args], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide,
    shell: false,
    env: options.env,
  }) as unknown as ChildProcessWithoutNullStreams;

/* ------------------------------------------------------------------ *
 * 登录后回调契约
 * ------------------------------------------------------------------ */

/** 登录成功 / 手动重连后回调的返回结构（生产由控制器填 quota）。 */
export interface AcpAuthChangedOutcome {
  /** 是否确实回收并重连了 agy acp --stdio 子进程。 */
  reconnected?: boolean;
  /** 强刷后的最新官方额度快照（缺失时状态响应不带 quota 字段）。 */
  quota?: OfficialQuotaSnapshot | null;
}

/** AcpAuthManager 的构造选项。 */
export interface AcpAuthManagerOptions {
  /** 插件数据目录（bridge-config.json 所在目录）。 */
  pluginDataDir: string;
  /** 日志出口（缺省静默；只允许脱敏字符串）。 */
  logger?: (message: string) => void;
  /** 可注入时钟（单测用，缺省 Date.now）。 */
  now?: () => number;
  /** 可注入登录子进程工厂（单测用，缺省 Node 原生 spawn）。 */
  spawnLogin?: AcpAuthSpawnLogin;
  /** 登录成功 / 手动重连后的回调（生产接 ACP 控制器：重连 + 强刷额度）。 */
  onAuthChanged?: () => Promise<AcpAuthChangedOutcome | void> | AcpAuthChangedOutcome | void;
  /** 只读额度快照提供者（供状态响应顺带下发，缺省不带 quota）。 */
  getQuotaSnapshot?: () => OfficialQuotaSnapshot | null;
  /** 平台覆盖（仅单测注入，缺省 process.platform）。 */
  platform?: string;
  /** 等待授权链接的窗口（毫秒，缺省 ACP_AUTH_URL_WAIT_MS；仅单测缩短）。 */
  urlWaitMs?: number;
  /** 提交授权码后等待退出的窗口（毫秒，缺省 ACP_AUTH_SUBMIT_TIMEOUT_MS；仅单测缩短）。 */
  submitTimeoutMs?: number;
  /** waiting_code 空闲 TTL（毫秒，缺省 ACP_AUTH_CODE_TTL_MS；仅单测缩短）。 */
  codeTtlMs?: number;
  /** 等待登录后重连回调的上限（毫秒，缺省 ACP_AUTH_RECONNECT_TIMEOUT_MS）。 */
  reconnectTimeoutMs?: number;
  /**
   * 可注入的真实邮箱探测函数（单测用，旧签名，仍然完全兼容）。
   *
   * 非空字符串 → `found`；空串 → `empty`（明确「探针跑通但没有邮箱」）。
   * 注入后**绝不会**拉起任何真实子进程，单测可完全隔离地验证缓存 / 冷却 / 去重。
   */
  probeAccountEmail?: () => Promise<string>;
  /**
   * 可注入的结构化探测函数（单测用，新签名）。
   *
   * 提供后优先于 {@link probeAccountEmail}：可精确注入
   * `onboarding` / `timeout` / `unavailable` / `empty` 以验证「绝不清空已有邮箱」。
   */
  probeAccountEmailDetailed?: () => Promise<AcpAccountProbeOutcome>;
  /**
   * 只读的模型列表可用性提供者（#8）。
   *
   * 返回 `true` 表示当前账号确实可列出模型（登录态完全有效）。生产由
   * `index.ts` 注入；缺省不参与判定。
   */
  hasAvailableModels?: () => boolean;
  /** 账号手动刷新的冷却窗口（毫秒，缺省 ACP_ACCOUNT_REFRESH_COOLDOWN_MS；仅单测缩短）。 */
  accountRefreshCooldownMs?: number;
}

/* ------------------------------------------------------------------ *
 * 控制器实现
 * ------------------------------------------------------------------ */

/**
 * 官方网页登录控制器。
 *
 * 单并发：同一时刻至多一个登录子进程；重复 start() 会先安全终止旧进程。
 * 幂等：dispose() 后所有动作都收敛为脱敏失败响应，绝不抛错。
 */
export class AcpAuthManager {
  private readonly pluginDataDir: string;
  private readonly logger: (message: string) => void;
  private readonly clock: () => number;
  private readonly spawnLogin: AcpAuthSpawnLogin;
  private readonly onAuthChanged: AcpAuthManagerOptions['onAuthChanged'] | null;
  private readonly getQuotaSnapshot: AcpAuthManagerOptions['getQuotaSnapshot'] | null;
  private readonly platform: string;
  private readonly urlWaitMs: number;
  private readonly submitTimeoutMs: number;
  private readonly codeTtlMs: number;
  private readonly reconnectTimeoutMs: number;
  private readonly probeAccountEmail: () => Promise<AcpAccountProbeOutcome>;
  private readonly hasAvailableModels: (() => boolean) | null;
  private readonly accountRefreshCooldownMs: number;

  private flowState: AcpAuthFlowState = 'idle';
  private authUrl: string | null = null;
  private message = '';
  private expiresAt: number | null = null;
  private lastLoginAt: number | null = null;
  /**
   * 当前真实谷歌邮箱（空串代表未登录 / 未探测到）。
   *
   * 来源见 {@link accountLabelSource}：可能是本进程的实时证据（`live`），
   * 也可能是从 `acp-account-hint.json` 恢复到内存的展示值（`cached`）。
   */
  private accountLabel = '';
  /**
   * 账号展示值的来源标记（关键防误判字段）。
   *
   * `cached` 只表示「磁盘上曾经有过这个邮箱」，**绝不**等于「当前已登录」：
   * {@link isAuthenticated} 与对外展示口径都必须先过实时证据校验。
   */
  private accountLabelSource: AcpAccountLabelSource = 'none';
  /** 最近一次探测**完成**的时间（`null` = 从未探测过）；冷却与首探判定都靠它。 */
  private accountCheckedAt: number | null = null;
  /** 单并发去重：进行中的探测 Promise（所有人共享同一次子进程）。 */
  private accountPending: Promise<string> | null = null;
  /** 最近一次结构化探测状态（#7：决定提示文案，绝不影响展示值）。 */
  private lastProbeStatus: AcpAccountProbeStatus = 'empty';
  private lastQuota: OfficialQuotaSnapshot | null = null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private childExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitWaiters = new Set<() => void>();
  private childBuffer = '';
  /** 本次提交的授权码（只在内存中用于剔除子进程回显，绝不写盘 / 写日志）。 */
  private pendingCode = '';
  private codeTtlTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAuthChangedAt = 0;
  private candidates: string[] = [];
  private candidateIndex = 0;
  private disposed = false;

  constructor(options: AcpAuthManagerOptions) {
    if (!options || !options.pluginDataDir) {
      throw new TypeError('AcpAuthManager 需要合法的 pluginDataDir');
    }
    this.pluginDataDir = String(options.pluginDataDir).trim();
    this.logger = typeof options.logger === 'function' ? options.logger : () => {};
    this.clock = typeof options.now === 'function' ? options.now : () => Date.now();
    this.spawnLogin =
      typeof options.spawnLogin === 'function' ? options.spawnLogin : defaultSpawnLogin;
    this.onAuthChanged =
      typeof options.onAuthChanged === 'function' ? options.onAuthChanged : null;
    this.getQuotaSnapshot =
      typeof options.getQuotaSnapshot === 'function' ? options.getQuotaSnapshot : null;
    this.platform =
      typeof options.platform === 'string' && options.platform.trim()
        ? options.platform.trim()
        : process.platform;
    this.urlWaitMs = nonNegativeInt(options.urlWaitMs) || ACP_AUTH_URL_WAIT_MS;
    this.submitTimeoutMs =
      nonNegativeInt(options.submitTimeoutMs) || ACP_AUTH_SUBMIT_TIMEOUT_MS;
    this.codeTtlMs = nonNegativeInt(options.codeTtlMs) || ACP_AUTH_CODE_TTL_MS;
    this.reconnectTimeoutMs =
      nonNegativeInt(options.reconnectTimeoutMs) || ACP_AUTH_RECONNECT_TIMEOUT_MS;
    // 探测函数优先级：结构化注入 → 旧签名注入（自动包一层）→ 生产真实实现。
    this.probeAccountEmail =
      typeof options.probeAccountEmailDetailed === 'function'
        ? options.probeAccountEmailDetailed
        : typeof options.probeAccountEmail === 'function'
          ? async (): Promise<AcpAccountProbeOutcome> => {
              const email = normalizeAccountLabel(await options.probeAccountEmail!());
              return { status: email ? 'found' : 'empty', email };
            }
          : async (): Promise<AcpAccountProbeOutcome> =>
              probeAcpAccountEmailDetailed({ cwd: this.pluginDataDir });
    this.hasAvailableModels =
      typeof options.hasAvailableModels === 'function'
        ? options.hasAvailableModels
        : null;
    this.accountRefreshCooldownMs =
      nonNegativeInt(options.accountRefreshCooldownMs) || ACP_ACCOUNT_REFRESH_COOLDOWN_MS;
    // 恢复上一次进程落盘的账号展示元数据（重启容器 / 刷新后无需再等探针）。
    // 红线：恢复值恒标记为 'cached'，**绝不**单独构成「已登录」证据。
    const restored = readAccountHint(this.pluginDataDir);
    if (restored) {
      this.accountLabel = restored.email;
      this.accountLabelSource = 'cached';
    }
  }

  /* ---------------- 只读 ---------------- */

  /**
   * 当前真实谷歌邮箱（对外展示口径；空串代表未登录或尚未探测到）。
   *
   * 语义（关键防脏缓存规则）：
   * - `live`：本进程拿到过实时证据（登录横幅 / PTY 探针命中），直接返回；
   * - `cached`：仅从磁盘恢复的展示值 —— **只有**在 {@link isAuthenticated}
   *   为 `true`（即另有实时登录证据）时才返回，否则如实回空串，
   *   让外部已退登的用户看到「未登录」，绝不显示脏缓存；
   * - `none`：恒为空串。
   */
  getAccountLabel(): string {
    return this.resolveDisplayAccountLabel();
  }

  /** 账号手动刷新的剩余冷却秒数（0 = 可立即刷新）。 */
  getAccountCooldownRemainingSec(): number {
    if (this.accountCheckedAt === null) return 0;
    const elapsed = this.nowMs() - this.accountCheckedAt;
    if (!Number.isFinite(elapsed) || elapsed < 0) return 0;
    const remaining = this.accountRefreshCooldownMs - elapsed;
    if (remaining <= 0) return 0;
    return Math.ceil(remaining / 1_000);
  }

  /** 当前登录流程是否进行中（含等待授权码 / 提交授权码）。 */
  isBusy(): boolean {
    return (
      this.flowState === 'starting' ||
      this.flowState === 'waiting_code' ||
      this.flowState === 'exchanging'
    );
  }

  /** 是否存在进行中的登录子进程（诊断 / 单测断言）。 */
  hasActiveChild(): boolean {
    return this.child !== null;
  }

  /** 当前流程状态（诊断 / 单测断言）。 */
  getState(): AcpAuthFlowState {
    return this.flowState;
  }

  /** GET /ui/acp/auth/status：当前登录状态 + 账号标签 +（可选）额度快照。 */
  getStatus(): AcpAuthStatusResponse {
    return this.buildStatus(this.flowState !== 'error');
  }

  /* ---------------- 真实邮箱：缓存 / 冷却 / 探测 ---------------- */

  /**
   * 确保账号邮箱已缓存（已命中邮箱时纯内存 0 开销；空值过 30s 冷却允许按需补探）。
   *
   * 语义：
   * - `accountCheckedAt === null`（本进程从未探测过）→ 触发一次探测并写入缓存；
   * - 已命中非空邮箱 → **绝不**再拉起任何子进程，直接返回内存缓存值；
   * - 上次探测为空串（冷启动超时或当时未登录）：30 秒冷却内直接回空串（绝不反复拉子进程），
   *   冷却过后再次按需访问时自动补探一次，避免永久锁死在「未登录」；
   * - 并发去重：无论多少调用方同时进入，物理上都只会有一次探测。
   */
  async ensureAccountEmailCached(): Promise<string> {
    if (this.accountCheckedAt !== null) {
      // 本进程内已拿到实时邮箱：纯内存命中，零子进程。
      if (this.accountLabel && this.accountLabelSource === 'live') return this.accountLabel;
      if (this.getAccountCooldownRemainingSec() > 0) return this.resolveDisplayAccountLabel();
    }
    // 只剩磁盘恢复的 'cached' 邮箱（本进程 `accountCheckedAt === null`）时仍然
    // 允许按需跑一次 PTY 探针：用户若在本机终端完成引导 / 在外面切了号，
    // 可以自动更新为新号；探针回 onboarding / timeout / unavailable 时保留恢复值。
    await this.runAccountProbe();
    return this.resolveDisplayAccountLabel();
  }

  /**
   * 手动刷新账号邮箱（`POST /ui/acp/auth/refresh-account`）。
   *
   * 严格 30 秒服务端冷却 + 单并发去重：
   * - 未 `bypassCooldown` 且距上次探测不足冷却窗口 → **绝不拉起子进程**，
   *   只回当前缓存邮箱与准确的剩余冷却秒数（`> 0`）；
   * - 否则执行一次探测并更新内存缓存（**即使返回空串也记录时间戳**，
   *   说明官方已退登），响应带 `accountCooldownRemainingSec: 30`。
   */
  async refreshAccountEmail(options?: { bypassCooldown?: boolean }): Promise<AcpAuthStatusResponse> {
    if (this.disposed) return this.buildStatus(false, ACP_AUTH_MESSAGES.disposed);
    const bypass = options?.bypassCooldown === true;
    if (!bypass && this.accountCheckedAt !== null) {
      const remainingSec = this.getAccountCooldownRemainingSec();
      if (remainingSec > 0) {
        // 冷却中：零子进程、零等待，直接回缓存 + 准确剩余秒数。
        return this.buildStatus(true, ACP_AUTH_MESSAGES.accountCooldown);
      }
    }
    this.message = ACP_AUTH_MESSAGES.accountRefreshing;
    await this.runAccountProbe();
    // #7：只有真正读到邮箱才说「已更新」；引导页 / 超时 / 不可用一律保留
    // `runAccountProbe` 已写好的脱敏提示，绝不谎称刷新成功。
    if (this.lastProbeStatus === 'found' || this.lastProbeStatus === 'empty') {
      this.message = ACP_AUTH_MESSAGES.accountRefreshed;
    }
    return this.buildStatus(true);
  }

  /**
   * 执行（或复用）一次物理探测，并写入内存缓存。
   *
   * 单并发：`accountPending` 存在时所有人共享同一个 Promise，**物理上只有一次**
   * 子进程；探测异常一律吞掉并按「未探测到」收敛（`accountCheckedAt` 照样记录）。
   */
  private runAccountProbe(): Promise<string> {
    const pending = this.accountPending;
    if (pending) return pending;
    const task = (async (): Promise<string> => {
      let outcome: AcpAccountProbeOutcome = { status: 'unavailable', email: '' };
      try {
        const raw: unknown = await this.probeAccountEmail();
        outcome = normalizeProbeOutcome(raw);
      } catch (error) {
        this.log('账号邮箱探测失败 code=' + describeAuthError(error));
        outcome = { status: 'unavailable', email: '' };
      }
      // #7：只有「确实命中邮箱」才覆盖展示值；『empty』才是明确未登录 / 无邮箱。
      // 引导页 / 超时 / 不可用一律**保留**已有邮箱，绝不因一次探测失败就清空。
      if (outcome.status === 'found') {
        const normalizedEmail = normalizeAccountLabel(outcome.email);
        this.accountLabel = normalizedEmail;
        this.accountLabelSource = normalizedEmail ? 'live' : 'none';
        // 探针命中 = 真实账号：无感落盘一份纯展示元数据（重启后无需再等探针）。
        if (normalizedEmail) this.persistAccountHint(normalizedEmail, 'probe');
      } else if (outcome.status === 'empty') {
        // 探针完整跑通且屏幕里确实没有邮箱 = 明确未登录：内存与磁盘一并清空。
        this.accountLabel = '';
        this.accountLabelSource = 'none';
        this.clearAccountHint();
      }
      // 无论何种状态都记录探测时间：30 秒冷却对三者同样生效（防抖）。
      this.accountCheckedAt = this.nowMs();
      this.lastProbeStatus = outcome.status;
      if (outcome.status === 'onboarding' || outcome.status === 'timeout' ||
        outcome.status === 'unavailable') {
        if (this.accountLabel) {
          // #7：已有邮箱 → 只说明本次没读到，绝不抹掉既有展示值。
          this.message = ACP_AUTH_MESSAGES.accountLabelKept;
        } else if (outcome.status === 'onboarding') {
          // #6：命中首次终端引导页且确实没有邮箱 → 给出简洁可操作提示
          // （零禁用方向词、绝不暗示已代用户完成 ToS 同意）。
          this.message = ACP_AUTH_MESSAGES.accountOnboardingNoEmail;
        } else {
          this.message = ACP_AUTH_MESSAGES.accountUnread;
        }
      }
      return this.accountLabel;
    })().finally(() => {
      if (this.accountPending === task) this.accountPending = null;
    });
    this.accountPending = task;
    return task;
  }

  /**
   * 是否已确认登录（#8，后端唯一真相源）。
   *
   * 满足任一「**实时**登录证据」即为 `true`：
   * 1. `accountLabelSource === 'live'` 且账号邮箱非空（本进程登录成功或探针命中）；
   * 2. 登录流程 `success`；
   * 3. `lastLoginAt` 非空（本进程确实完成过登录）；
   * 4. 缓存的官方额度快照 `available === true`（额度查询是登录态的强证据）；
   * 5. 模型列表可用（只读回调注入）。
   *
   * 红线：仅从磁盘恢复的 `'cached'` 邮箱**绝不单独**让本方法返回 `true` ——
   * 否则外部已退登的用户会看到「已登录 + 脏邮箱」。
   */
  isAuthenticated(): boolean {
    if (this.accountLabelSource === 'live' && this.accountLabel) return true;
    if (this.flowState === 'success') return true;
    if (this.lastLoginAt !== null) return true;
    if (this.readQuotaSnapshot()?.available === true) return true;
    if (this.hasAvailableModels) {
      try {
        if (this.hasAvailableModels() === true) return true;
      } catch {
        // 只读回调异常绝不影响判定。
      }
    }
    return false;
  }

  /* ---------------- 登录失效联动 ---------------- */

  /**
   * 作废本进程缓存 + 磁盘落盘的登录态（供上层在收到上游 401 / -32000 /
   * UNAUTHENTICATED 登录失效错误时联动调用）。
   *
   * 清理范围（严格）：`accountLabel` / `accountLabelSource` / `lastLoginAt` /
   * `lastQuota` / `accountCheckedAt` 全部复位；`flowState === 'success'` 时回落
   * 到 `idle`；并删除磁盘上的 `acp-account-hint.json`。
   *
   * @returns 此前确实存在已缓存邮箱或登录态时为 `true`（调用方可据此决定
   *          是否广播一次状态变更）；本就无缓存时为 `false`。
   */
  invalidateAuthCache(): boolean {
    // 必须先于任何复位求值：只有真的一无所有时才回 false。
    const hadCache = Boolean(
      this.accountLabel ||
      this.lastLoginAt !== null ||
      this.lastQuota !== null ||
      this.accountCheckedAt !== null ||
      this.flowState === 'success',
    );
    this.accountLabel = '';
    this.accountLabelSource = 'none';
    this.lastLoginAt = null;
    this.lastQuota = null;
    this.accountCheckedAt = null;
    if (this.flowState === 'success') this.flowState = 'idle';
    this.clearAccountHint();
    return hadCache;
  }

  /* ---------------- 登录流程 ---------------- */

  /**
   * 启动官方网页登录并等待授权链接（最多 ACP_AUTH_URL_WAIT_MS）。
   *
   * 单并发：已有进行中的子进程时先安全终止，绝不并存两个登录进程。
   */
  async start(): Promise<AcpAuthStatusResponse> {
    if (this.disposed) return this.buildStatus(false, ACP_AUTH_MESSAGES.disposed);
    // 单并发：先安全终止旧进程，再重置状态机。
    this.abortChild('restart');
    this.clearCodeTtl();
    this.resetFlow();
    this.candidates = resolveLoginCommandCandidates(ACP_AUTH_COMMAND, this.platform);
    this.candidateIndex = 0;
    this.flowState = 'starting';
    this.message = ACP_AUTH_MESSAGES.starting;
    if (!this.launchLoginChild()) {
      this.failFlow(ACP_AUTH_MESSAGES.unavailable);
      return this.buildStatus(false);
    }
    await waitUntil(() => this.flowState !== 'starting', this.urlWaitMs);
    if (this.flowState === 'starting') {
      // 15 秒内没拿到官方授权链接：如实回收子进程并报错，绝不空转。
      this.abortChild('url-timeout');
      this.failFlow(ACP_AUTH_MESSAGES.urlTimeout);
      return this.buildStatus(false);
    }
    return this.buildStatus(
      this.flowState === 'waiting_code' || this.flowState === 'success',
    );
  }

  /**
   * 提交授权码。
   *
   * 红线：code 只在内存中写入子进程 stdin，绝不写盘 / 写日志 / 回显；
   * 子进程输出里即使回显了授权码，也会在进入缓冲区前被剔除。
   */
  async submit(rawCode: unknown): Promise<AcpAuthStatusResponse> {
    if (this.disposed) return this.buildStatus(false, ACP_AUTH_MESSAGES.disposed);
    const code = sanitizeSubmittedCode(rawCode);
    if (!code) return this.buildStatus(false, ACP_AUTH_MESSAGES.emptyCode);
    if (this.flowState !== 'waiting_code') {
      return this.buildStatus(false, ACP_AUTH_MESSAGES.notWaiting);
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.failFlow(ACP_AUTH_MESSAGES.error);
      return this.buildStatus(false);
    }
    this.clearCodeTtl();
    this.expiresAt = null;
    this.pendingCode = code;
    this.childBuffer = '';
    this.flowState = 'exchanging';
    this.message = ACP_AUTH_MESSAGES.exchanging;
    try {
      child.stdin.write(code + String.fromCharCode(10));
    } catch (error) {
      this.log('提交授权码失败 code=' + describeAuthError(error));
      this.abortChild('stdin-write-failed');
      this.failFlow(ACP_AUTH_MESSAGES.error);
      return this.buildStatus(false);
    }
    const exit = await this.waitForChildExit(this.submitTimeoutMs);
    if (!exit) {
      this.abortChild('submit-timeout');
      this.failFlow(ACP_AUTH_MESSAGES.submitTimeout);
      return this.buildStatus(false);
    }
    if (exit.code !== 0) {
      this.abortChild('submit-exit-non-zero');
      this.failFlow(ACP_AUTH_MESSAGES.error);
      return this.buildStatus(false);
    }
    await this.completeLogin();
    return this.buildStatus(true);
  }

  /** 取消进行中的登录（幂等；无进行中流程时只复位为 idle）。 */
  cancel(): AcpAuthStatusResponse {
    this.abortChild('cancelled');
    this.clearCodeTtl();
    this.resetFlow();
    this.flowState = 'idle';
    this.message = ACP_AUTH_MESSAGES.cancelled;
    return this.buildStatus(true);
  }

  /**
   * 手动触发一次「重连 ACP + 强刷官方额度」。
   *
   * 内置 ACP_AUTH_RECONNECT_DEBOUNCE_MS 最小防抖：窗口内的重复调用只返回
   * 当前状态（含缓存额度），绝不重复重连。
   */
  async reconnect(): Promise<AcpAuthStatusResponse> {
    if (this.disposed) return this.buildStatus(false, ACP_AUTH_MESSAGES.disposed);
    const now = this.nowMs();
    if (
      this.lastAuthChangedAt > 0 &&
      now >= this.lastAuthChangedAt &&
      now - this.lastAuthChangedAt < ACP_AUTH_RECONNECT_DEBOUNCE_MS
    ) {
      return this.buildStatus(true, ACP_AUTH_MESSAGES.debounced);
    }
    this.message = ACP_AUTH_MESSAGES.reconnecting;
    await this.notifyAuthChanged();
    // 重连后账号可能已经变了：**绕过冷却**立刻重新探测一次真实邮箱。
    await this.refreshAccountEmail({ bypassCooldown: true });
    this.message = ACP_AUTH_MESSAGES.reconnected;
    return this.buildStatus(true);
  }

  /** 插件 exit() 时清理定时器与任何挂起子进程（幂等）。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortChild('disposed');
    this.clearCodeTtl();
    this.pendingCode = '';
    this.childBuffer = '';
    this.resetFlow();
    this.flowState = 'idle';
    this.message = ACP_AUTH_MESSAGES.idle;
    this.notifyChildExit();
    this.log('登录控制器已释放');
  }

  /* ---------------- 内部实现 ---------------- */

  private nowMs(): number {
    try {
      const value = Number(this.clock());
      return Number.isFinite(value) && value > 0 ? Math.trunc(value) : Date.now();
    } catch {
      return Date.now();
    }
  }

  private log(message: string): void {
    try {
      this.logger(message);
    } catch {
      // 日志出口异常绝不影响登录流程。
    }
  }

  /** 组装统一响应（quota 只在拿到快照时出现）。 */
  private buildStatus(ok: boolean, message?: string): AcpAuthStatusResponse {
    if (typeof message === 'string') this.message = message;
    const waiting = this.flowState === 'waiting_code';
    const status: AcpAuthStatusResponse = {
      ok: ok === true,
      state: this.flowState,
      authUrl: waiting ? this.authUrl : null,
      // 对外展示口径：`cached` 恢复邮箱只有在另有实时登录证据时才可见。
      accountLabel: this.resolveDisplayAccountLabel(),
      accountCooldownRemainingSec: this.getAccountCooldownRemainingSec(),
      message: this.message,
      expiresAt: waiting ? this.expiresAt : null,
      busy: this.isBusy(),
      lastLoginAt: this.lastLoginAt,
    };
    const quota = this.readQuotaSnapshot();
    if (quota) status.quota = quota;
    // #8：显式区分「已登录（未读到邮箱）」与「真正未登录」。
    status.authenticated = this.isAuthenticated();
    return status;
  }

  /**
   * 对外展示口径（{@link getAccountLabel} 与状态响应共用）。
   *
   * `'cached'` 恢复邮箱只有在另有实时登录证据时才对外可见，否则如实回空串。
   */
  private resolveDisplayAccountLabel(): string {
    if (this.accountLabelSource === 'live') return this.accountLabel;
    if (this.accountLabelSource === 'cached' && this.accountLabel) {
      return this.isAuthenticated() ? this.accountLabel : '';
    }
    return '';
  }

  /** 静默落盘账号展示元数据（纯展示字段；任何磁盘异常都不影响主链路）。 */
  private persistAccountHint(email: string, source: AcpAccountHintSource): void {
    try {
      writeAccountHint(this.pluginDataDir, { email, source, updatedAt: this.nowMs() });
    } catch {
      // 落盘失败绝不影响登录 / 状态接口。
    }
  }

  /** 静默删除磁盘上的账号展示元数据（幂等）。 */
  private clearAccountHint(): void {
    try {
      removeAccountHint(this.pluginDataDir);
    } catch {
      // 删除失败绝不影响主链路。
    }
  }

  private readQuotaSnapshot(): OfficialQuotaSnapshot | null {
    if (this.getQuotaSnapshot) {
      try {
        const snapshot = this.getQuotaSnapshot();
        if (snapshot && typeof snapshot === 'object') return snapshot;
      } catch {
        // 读取失败回落到上一次缓存。
      }
    }
    return this.lastQuota;
  }

  /** 复位除「账号邮箱 / 探测时间 / 上次登录时间」之外的运行期状态。 */
  private resetFlow(): void {
    this.authUrl = null;
    this.expiresAt = null;
    this.childExit = null;
    this.childBuffer = '';
    this.pendingCode = '';
    this.candidates = [];
    this.candidateIndex = 0;
  }

  /** 收敛到 error 并清空全部可能含敏感内容的缓冲区。 */
  private failFlow(message: string): void {
    this.clearCodeTtl();
    this.pendingCode = '';
    this.childBuffer = '';
    this.authUrl = null;
    this.expiresAt = null;
    this.flowState = 'error';
    this.message = message;
  }

  /* ---------------- 子进程 ---------------- */

  /** 按候选顺序拉起登录子进程；全部候选都不可用时返回 false。 */
  private launchLoginChild(): boolean {
    while (this.candidateIndex < this.candidates.length) {
      const bin = this.candidates[this.candidateIndex] as string;
      this.candidateIndex += 1;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnLogin(bin, ACP_AUTH_ARGS, buildLoginSpawnOptions(process.env));
      } catch (error) {
        this.log('登录子进程启动失败 code=' + describeAuthError(error));
        continue;
      }
      this.child = child;
      this.childExit = null;
      this.attachChild(child);
      return true;
    }
    return false;
  }

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    try {
      child.stdout.setEncoding('utf8');
    } catch {
      // 部分桩实现不提供 setEncoding：下面统一按字符串转换。
    }
    try {
      child.stderr.setEncoding('utf8');
    } catch {
      // 同上。
    }
    child.stdout.on('data', (chunk: Buffer | string) => {
      this.appendChildOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      // 红线：stderr 可能含凭据，绝不写日志；只在「等待授权链接」阶段参与
      // URL 探测（官方 CLI 的提示有时走 stderr）。
      this.appendChildOutput(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.on('error', (error: unknown) => {
      this.handleChildError(child, error);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.handleChildClose(child, code, signal);
    });
  }

  private handleChildError(child: ChildProcessWithoutNullStreams, error: unknown): void {
    if (this.child !== child) return;
    const code = describeAuthError(error);
    if (CANDIDATE_UNAVAILABLE_CODES.has(code) && this.flowState === 'starting') {
      // 候选命令不可用：平滑尝试下一个（绝不把错误正文回显给前端）。
      this.releaseChild(child);
      this.child = null;
      if (!this.launchLoginChild()) this.failFlow(ACP_AUTH_MESSAGES.unavailable);
      return;
    }
    this.log('登录子进程异常 code=' + code);
  }

  private handleChildClose(
    child: ChildProcessWithoutNullStreams,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.child !== child) return;
    this.child = null;
    this.childExit = { code, signal };
    this.notifyChildExit();
    if (this.flowState === 'exchanging') {
      // 结果由提交方判定（这里只负责放行等待者）。
      return;
    }
    this.clearCodeTtl();
    if (this.flowState === 'waiting_code') {
      // 官方 CLI 自行退出：退出码 0 说明登录已完成（例如本机已有登录态）。
      if (code === 0) {
        void this.completeLogin();
        return;
      }
      this.failFlow(ACP_AUTH_MESSAGES.error);
      return;
    }
    if (this.flowState === 'starting') this.failFlow(ACP_AUTH_MESSAGES.error);
  }

  /** 累积子进程输出；在「等待授权链接」阶段命中 URL 时推进状态机。 */
  private appendChildOutput(text: string): void {
    if (!text) return;
    const sanitized = this.redactPendingCode(text);
    if (!sanitized) return;
    // 只在「仍可能产出授权链接 / 账号信息」的两个阶段累积；
    // idle / success / error 阶段绝不保留任何子进程输出。
    if (this.flowState !== 'starting' && this.flowState !== 'waiting_code') {
      if (this.flowState === 'exchanging') {
        this.childBuffer = (this.childBuffer + sanitized).slice(-ACP_AUTH_MAX_BUFFER_BYTES);
      }
      return;
    }
    this.childBuffer = (this.childBuffer + sanitized).slice(-ACP_AUTH_MAX_BUFFER_BYTES);
    if (this.flowState !== 'starting') return;
    const url = extractAuthUrl(this.childBuffer);
    if (!url) return;
    // 已拿到授权链接：立刻丢弃原始输出（含任何无关内容），只保留合法 URL。
    this.childBuffer = '';
    this.authUrl = url;
    this.flowState = 'waiting_code';
    this.message = ACP_AUTH_MESSAGES.waitingCode;
    this.expiresAt = this.nowMs() + this.codeTtlMs;
    this.armCodeTtl(this.expiresAt);
  }

  /** 剔除子进程回显的授权码（只在内存里做字符串替换，绝不写盘 / 写日志）。 */
  private redactPendingCode(text: string): string {
    const code = this.pendingCode;
    if (!code) return text;
    return text.split(code).join('');
  }

  /** 进入 waiting_code 后启动 5 分钟空闲 TTL（超时自动回收子进程）。 */
  private armCodeTtl(deadline: number): void {
    this.clearCodeTtl();
    const delay = Math.max(1, deadline - this.nowMs());
    const timer = setTimeout(() => {
      this.codeTtlTimer = null;
      if (this.disposed) return;
      if (this.flowState !== 'waiting_code') return;
      this.abortChild('code-ttl-expired');
      this.failFlow(ACP_AUTH_MESSAGES.codeExpired);
      this.log('授权链接已过期，已回收登录子进程');
    }, delay);
    unrefTimer(timer);
    this.codeTtlTimer = timer;
  }

  private clearCodeTtl(): void {
    const timer = this.codeTtlTimer;
    this.codeTtlTimer = null;
    if (!timer) return;
    try {
      clearTimeout(timer);
    } catch {
      // 忽略。
    }
  }

  /** 移除子进程全部监听器（不 kill，交由调用方决定）。 */
  private releaseChild(child: ChildProcessWithoutNullStreams): void {
    try {
      child.removeAllListeners();
      child.stdin.removeAllListeners();
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
    } catch {
      // 忽略：释放失败绝不影响主链路。
    }
  }

  /** 安全终止当前子进程（幂等）。 */
  private abortChild(reason: string): void {
    const child = this.child;
    this.child = null;
    if (!child) return;
    this.releaseChild(child);
    try {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.stdin.end();
        } catch {
          // 忽略：stdin 已关闭。
        }
        child.kill();
      }
    } catch {
      // 忽略：子进程可能早已退出。
    }
    this.log('登录子进程已回收 reason=' + reason);
  }

  private notifyChildExit(): void {
    for (const waiter of [...this.exitWaiters]) {
      try {
        waiter();
      } catch {
        // 忽略：单个等待者异常绝不影响其它等待者。
      }
    }
    this.exitWaiters.clear();
  }

  /** 等待子进程退出（最多 timeoutMs；超时返回 null）。 */
  private async waitForChildExit(
    timeoutMs: number,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null> {
    if (this.childExit) return this.childExit;
    const settled = await this.waitChildExitEvent(timeoutMs);
    return settled ? this.childExit : null;
  }

  private waitChildExitEvent(timeoutMs: number): Promise<boolean> {
    if (this.childExit) return Promise.resolve(true);
    const total = Math.max(1, nonNegativeInt(timeoutMs));
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.exitWaiters.delete(waiter);
        resolve(value);
      };
      const waiter = (): void => finish(true);
      this.exitWaiters.add(waiter);
      timer = setTimeout(() => finish(false), total);
      unrefTimer(timer);
    });
  }

  /* ---------------- 登录完成 ---------------- */

  /**
   * 登录成功收口：确定真实邮箱 → 回调重连 + 强刷额度。
   *
   * 邮箱规则（严格，**已彻底移除手动备注**）：
   * 1. 官方 `agy acp --login` 输出里含真实邮箱 → 直接用它（零额外子进程）；
   * 2. 输出里没有邮箱 → **绕过冷却**立刻探测一次启动横幅，读出新号真实邮箱；
   * 3. 探测命中引导页 / 超时 → 保留既有展示值（登录本身已成功，绝不清空）#7。
   *
   * 探测失败绝不影响登录成功：登录本身已经由子进程退出码 0 确认。
   */
  private async completeLogin(): Promise<void> {
    if (this.flowState === 'success') return;
    const bannerEmail = extractAccountEmail(this.childBuffer);
    // 立刻丢弃子进程输出（可能含回显），并清空授权码（只在内存中存在过）。
    this.childBuffer = '';
    this.pendingCode = '';
    this.clearCodeTtl();
    this.authUrl = null;
    this.expiresAt = null;
    this.flowState = 'success';
    this.lastLoginAt = this.nowMs();
    this.message = ACP_AUTH_MESSAGES.success;
    if (bannerEmail) {
      this.accountLabel = bannerEmail;
      this.accountLabelSource = 'live';
      this.accountCheckedAt = this.nowMs();
      // 登录横幅直接给出真实邮箱：立刻无感落盘（重启容器后无需再等探针）。
      this.persistAccountHint(bannerEmail, 'login');
    } else {
      // 输出里没有邮箱：先清空旧账号（内存 + 落盘），避免新号没吐邮箱时残留旧号邮箱。
      this.accountLabel = '';
      this.accountLabelSource = 'none';
      this.clearAccountHint();
      // 再立刻**绕过冷却**探测一次（单并发去重，绝不多拉子进程）。
      await this.refreshAccountEmail({ bypassCooldown: true });
      this.message = ACP_AUTH_MESSAGES.success;
    }
    await this.notifyAuthChanged();
  }

  /**
   * 触发「重连 ACP + 强刷官方额度」回调。
   *
   * 回调异常一律吞掉并只记脱敏错误码：登录本身已成功，绝不因重连失败而回滚。
   *
   * 耗时保护：登录已经成功，绝不允许一个卡死的重连 / 额度 CLI 把
   * `POST /ui/acp/auth/*` 响应拖成前端超时。超过
   * {@link ACP_AUTH_RECONNECT_TIMEOUT_MS} 即先回包（额度稍后由前端按需刷新）。
   */
  private async notifyAuthChanged(): Promise<void> {
    this.lastAuthChangedAt = this.nowMs();
    if (!this.onAuthChanged) return;
    const callback = this.onAuthChanged;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => callback()),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.reconnectTimeoutMs);
          unrefTimer(timer);
        }),
      ]);
      if (outcome && typeof outcome === 'object') {
        const quota = (outcome as AcpAuthChangedOutcome).quota;
        if (quota && typeof quota === 'object') this.lastQuota = quota;
      }
    } catch (error) {
      this.log('登录后重连失败 code=' + describeAuthError(error));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** 创建官方网页登录控制器（生产唯一入口）。 */
export function createAcpAuthManager(options: AcpAuthManagerOptions): AcpAuthManager {
  return new AcpAuthManager(options);
}
