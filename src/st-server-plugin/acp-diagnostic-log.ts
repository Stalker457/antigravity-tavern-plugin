/**
 * ACP 模式内存诊断日志与上游错误码分类/解释词典。
 *
 * 设计红线：
 * 1. 纯 `node:*` 零第三方依赖；
 * 2. 纯内存环形队列（默认上限 200 条），**绝不落盘**；
 * 3. 严格脱敏：绝不记录或回显对话正文、提示词、密钥、票据、授权码或凭据；
 * 4. 零定时轮询，仅在事件发生时同步入队，由 `/ui/acp/logs` 按需只读查询；
 * 5. **「Debug 详细诊断日志」默认关闭**：{@link AcpDiagnosticLog.isDebugEnabled}
 *    恒为 `false` 时 {@link AcpDiagnosticLog.recordDebug} 立即 return，
 *    连工厂函数、对象拼装与脱敏正则都不执行，真·零性能 / 零空间开销；
 *    开关纯内存、进程重启后自动回落为关闭，**绝不落盘、绝不引入定时任务**。
 */

import { extractSanitizedUpstreamCode } from '../acp-driver/acp-client.js';

const AGY_UPDATE_CODE = 'AGY_CLI_UPDATE_REQUIRED';

/**
 * 诊断日志级别。
 *
 * `debug` 只在用户显式开启「Debug 详细诊断日志」后才会产生，默认关闭时
 * 日志环缓冲里绝不可能出现该级别条目。
 */
export type AcpLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type AcpLogCategory =
  | 'turn'
  | 'diff'
  | 'session'
  | 'quota'
  | 'auth'
  | 'guard'
  | 'error'
  | 'system';

export interface AcpDiagnosticLogEntry {
  /** 单调递增序号。 */
  id: number;
  /** 毫秒时间戳。 */
  ts: number;
  level: AcpLogLevel;
  category: AcpLogCategory;
  /** 脱敏后的简短可读中文摘要。 */
  summary: string;
  /** 上游或本地具体错误代码（非报错条目为空/省略）。 */
  errorCode?: string;
  /** 供控制台报错旁小箭头展开查看的代码可能含义与排查建议。 */
  errorExplanation?: string;
  /** 可选脱敏结构化标量参数（如 model / httpStatus / rpcCode / ttftMs）。 */
  meta?: Record<string, string | number | boolean>;
}

export interface AcpErrorClassification {
  /** 面向用户与日志展示的具体错误代码（如 "429 RESOURCE_EXHAUSTED"）。 */
  errorCode: string;
  /** OpenAI 兼容 error.type。 */
  errorType: string;
  /** 建议返回的 HTTP 状态码。 */
  httpStatus: number;
  /** 面向用户的简短报错文案（直接展示具体错误码）。 */
  userMessage: string;
  /** 供诊断日志展开查看的中文解释。 */
  explanation: string;
  /** 若上游存在 JSON-RPC 错误码则附带，便于写入 meta。 */
  rpcCode?: number;
}

export interface AcpTurnErrorPayload {
  ts: number;
  errorCode: string;
  message: string;
  explanation: string;
  httpStatus: number;
  modelId?: string;
}

export interface AcpDiagnosticLogRecordInput {
  level: AcpLogLevel;
  category: AcpLogCategory;
  summary: string;
  errorCode?: string;
  errorExplanation?: string;
  meta?: Record<string, unknown>;
  ts?: number;
}

export interface AcpLogsQueryOptions {
  level?: string;
  limit?: number;
}

/**
 * `recordDebug` 的入参。
 *
 * 与 {@link AcpDiagnosticLogRecordInput} 完全同构，仅把 `level` 收窄为 `debug`
 * —— 详细诊断日志**恒定**以 `debug` 级别入队，绝不可能伪装成 warn / error
 * 干扰控制台默认视图与告警聚合。
 */
export interface AcpDiagnosticDebugRecordInput extends Omit<AcpDiagnosticLogRecordInput, 'level'> {
  category: AcpLogCategory;
  summary: string;
}

export const ACP_DIAGNOSTIC_LOG_MAX_ENTRIES = 200;

/** `list()` 的返回值（`debugEnabled` 始终如实回显当前开关）。 */
export interface AcpDiagnosticLogListResult {
  total: number;
  entries: AcpDiagnosticLogEntry[];
  /** 当前「Debug 详细诊断日志」开关状态（默认恒为 `false`）。 */
  debugEnabled: boolean;
}

/**
 * 敏感 meta 键名的高置信特征词（大小写无关）。
 *
 * 刻意**不再**包含裸 `auth` 与裸 `code`：它们会把 `authState`、`codec`、
 * `decodeMs` 这类完全合法的诊断键一并误杀。二者改用下面的精确规则处理。
 */
const SENSITIVE_META_KEY_RE =
  /secret|token|cookie|password|passwd|apikey|api_key|bearer|prompt|content|reply|message|transcript|credential/i;
/** 明确安全的错误码类键名（即便是 `*code` 也照常保留）。 */
const SAFE_META_CODE_KEYS = new Set([
  'errorcode',
  'rpccode',
  'upstreamcode',
  'httpstatus',
  'statuscode',
  'exitcode',
]);
/** 以 `auth` 开头但**完全合法**的只读诊断键（登录态枚举，绝不含凭据）。 */
const SAFE_META_AUTH_KEYS = new Set([
  'authstate',
  'authmode',
  'authstatus',
  'authbusy',
  'authkind',
]);
/**
 * 判定 meta 键是否敏感。
 *
 * 规则（保持既有 `secret` / `token` / `prompt` / `content` / `message` /
 * `reply` / `transcript` 过滤 100% 不变，只收窄 `auth` 与 `code`）：
 * 1. 错误码类白名单键 → 放行；
 * 2. 命中高置信敏感词 → 拦截；
 * 3. 以 `code` **结尾**的键（`oauthCode` / `secretCode` / `verifyCode`）→ 拦截；
 *    `codec` 不以 `code` 结尾，天然放行；
 * 4. 以 `auth` 开头的键（`authorization` / `authUrl` / `authHeader`）→ 拦截，
 *    但 {@link SAFE_META_AUTH_KEYS} 里的只读登录态键放行。
 */
function isSensitiveMetaKey(lowerKey: string): boolean {
  if (SAFE_META_CODE_KEYS.has(lowerKey)) return false;
  if (SENSITIVE_META_KEY_RE.test(lowerKey)) return true;
  if (lowerKey.endsWith('code')) return true;
  if (lowerKey.startsWith('auth') && !SAFE_META_AUTH_KEYS.has(lowerKey)) return true;
  return false;
}

/**
 * 密钥 / 票据 / 授权码 / 本地用户路径的统一脱敏正则。
 *
 * 覆盖：Bearer 令牌、Google OAuth access token（`ya29.*`）、Google API Key
 * （`AIza*`）、OpenAI 风格密钥（含 `sk-proj-*`）、64 位 hex 一次性票据
 * （`ticketToken`）、OAuth 授权码查询参数、Windows / Linux / macOS 用户主目录。
 */
const SECRET_VALUE_RE = new RegExp(
  [
    // Bearer 令牌
    'bearer\\s+[A-Za-z0-9._~+/=-]{8,}',
    // Google OAuth access token
    'ya29\\.[A-Za-z0-9._-]{12,}',
    // Google API Key
    'AIza[0-9A-Za-z_-]{20,}',
    // OpenAI 风格密钥（放宽连字符以覆盖 sk-proj-*）
    'sk-[A-Za-z0-9_-]{16,}',
    // 64 位十六进制一次性票据（ticketToken）
    '\\b[a-f0-9]{64}\\b',
  ].join('|'),
  'gi',
);

/** OAuth 授权码查询参数（保留参数名，只抹掉取值）。 */
const OAUTH_CODE_QUERY_RE = /([?&]code=)[^&\s"'<>]{6,}/gi;

/** Windows 用户主目录（`C:\\Users\\<name>`）。 */
const WINDOWS_HOME_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s"']+/g;

/** Linux / macOS 用户主目录（`/home/<name>` 与 `/Users/<name>`）。 */
const POSIX_HOME_PATH_RE = /\/(?:home|Users)\/[^/\s"']+/g;

/** 长中文正文判据：单值超过 {@link META_LONG_TEXT_MAX} 且含连续 35+ 汉字。 */
const META_LONG_TEXT_MAX = 120;
const META_LONG_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]{35,}/;

function sanitizeText(raw: unknown, maxLen: number): string {
  const value = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(SECRET_VALUE_RE, '[REDACTED]')
    .replace(OAUTH_CODE_QUERY_RE, '$1[REDACTED]')
    .replace(WINDOWS_HOME_PATH_RE, '<home>')
    .replace(POSIX_HOME_PATH_RE, '<home>')
    .trim();
  if (!value) return '';
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

/** 长中文正文占位符（仅在 `sanitizeMeta` 的字符串值里使用）。 */
const META_LONG_TEXT_PLACEHOLDER = '[长文本已省略]';

/**
 * 防御纵深：meta 字符串值的超长中文正文防护。
 *
 * 只拦截「单值超过 {@link META_LONG_TEXT_MAX} 字符 **且** 含连续 35+ 汉字」的
 * 长中文正文；正常的短中文状态摘要、错误码、中文错误解释一律原样保留。
 */
function sanitizeMetaString(raw: string): string {
  // 先按「原始长度」判定，再截断：否则截断后恒 <= 上限，超长分支永远不可达。
  const collapsed = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length > META_LONG_TEXT_MAX && META_LONG_CJK_RE.test(collapsed)) {
    return META_LONG_TEXT_PLACEHOLDER;
  }
  const clean = sanitizeText(collapsed, META_LONG_TEXT_MAX);
  if (!clean) return '';
  // 短中文状态摘要 / 错误码 / 中文错误解释一律原样保留，绝不误杀。
  if (clean.length > 60 && META_LONG_CJK_RE.test(clean)) {
    return META_LONG_TEXT_PLACEHOLDER;
  }
  return clean;
}

/** 详细诊断条目相对总上限的保留倍数（固定 3 倍，绝不无限增长）。 */
const ACP_DEBUG_ENTRY_RETENTION_FACTOR = 3;

/** 详细诊断配额的硬上限（无论总上限怎么放大都绝不超过该值）。 */
const ACP_DEBUG_ENTRY_HARD_CAP = ACP_DEBUG_ENTRY_RETENTION_FACTOR * 1000;

/** 首次调用 `recordDebug` 时的中性提示（只在首次自检时记录一次，避免刷屏）。 */
const DEBUG_FIRST_USE_HINT =
  'Debug 详细诊断日志已开始记录：本轮起会写入分阶段耗时与脱敏状态码，绝不包含对话正文、提示词或任何密钥';

/**
 * 惰性脱敏：只在**真正要写入日志**时才构造正则并执行替换。
 *
 * 红线：开关关闭时绝不触碰这一段逻辑（连 `RegExp` 都不会被构造）。
 */
function createLazySanitizer(maxLen: number): (raw: unknown) => string {
  let regex: RegExp | null = null;
  return (raw: unknown): string => {
    if (!regex) regex = new RegExp(SECRET_VALUE_RE.source, SECRET_VALUE_RE.flags);
    return sanitizeText(String(raw ?? '').replace(regex, '[REDACTED]'), maxLen);
  };
}

function sanitizeMeta(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [keyRaw, val] of Object.entries(raw)) {
    if (count >= 16) break;
    const key = String(keyRaw ?? '').trim().slice(0, 40);
    if (!key) continue;
    if (isSensitiveMetaKey(key.toLowerCase())) continue;
    if (typeof val === 'boolean') {
      out[key] = val;
      count += 1;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
      count += 1;
    } else if (typeof val === 'string') {
      const clean = sanitizeMetaString(val);
      if (clean) {
        out[key] = clean;
        count += 1;
      }
    }
  }
  return count > 0 ? out : undefined;
}

/** 登录态失效类原因码（上游 401 / 登录掉线 / 令牌过期三组的精确匹配表）。 */
const AUTH_INVALID_REASONS: readonly string[] = Object.freeze([
  'UNAUTHENTICATED',
  'UNAUTHENTICATED_ERROR',
  'AUTH_REQUIRED',
  'AUTHENTICATION_REQUIRED',
  'LOGIN_REQUIRED',
  'TOKEN_EXPIRED',
  'INVALID_GRANT',
]);

/** 账号封禁 / 停用 / 受限类原因码（上游 403 账号状态异常）。 */
const ACCOUNT_RESTRICTED_REASONS: readonly string[] = Object.freeze([
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_DISABLED',
  'ACCOUNT_RESTRICTED',
]);

/** 权限拒绝类原因码（保留给 403 / FORBIDDEN / PERMISSION_DENIED）。 */
const PERMISSION_DENIED_REASONS: readonly string[] = Object.freeze([
  'PERMISSION_DENIED',
  'FORBIDDEN',
]);

/**
 * 判定「登录态失效类」错误码。
 *
 * 覆盖：401、UNAUTHENTICATED / AUTH_REQUIRED / AUTHENTICATION_REQUIRED /
 * LOGIN_REQUIRED / TOKEN_EXPIRED / INVALID_GRANT。
 * 分隔符兼容：识别 `Authentication required` 这类空格形态。
 *
 * 注意：**不**在这里泛化匹配 `-32000`。JSON-RPC 的 -32000 同时被额度耗尽等
 * 业务错误复用，泛化匹配会把真实的上游错误码（如 `429 RESOURCE_EXHAUSTED`）
 * 误分类成登录失效；脱敏层已经把它收敛为 `-32000 UNAUTHENTICATED`，
 * 因此这里只要匹配 UNAUTHENTICATED 即可覆盖登录失效场景。
 */
function isAuthInvalidCode(upper: string): boolean {
  if (!upper) return false;
  if (upper.includes('401')) return true;
  if (AUTH_INVALID_REASONS.some((reason) => upper.includes(reason))) return true;
  return /AUTH(?:ENTICATION)?[\s_-]*REQUIRED/.test(upper) ||
    /LOGIN[\s_-]*REQUIRED/.test(upper) ||
    /TOKEN[\s_-]*EXPIRED/.test(upper) ||
    /INVALID[\s_-]*GRANT/.test(upper);
}

/**
 * 判定「账号封禁 / 停用 / 受限类」错误码。
 *
 * 只认三个高置信原因码；泛化的 403 一律留给 {@link isPermissionDeniedCode}，
 * 避免把所有权限拒绝都误报成「账号被封」。
 */
function isAccountRestrictedCode(upper: string): boolean {
  if (!upper) return false;
  if (ACCOUNT_RESTRICTED_REASONS.some((reason) => upper.includes(reason))) return true;
  return /ACCOUNT[\s_-]*(?:SUSPENDED|DISABLED|RESTRICTED)/.test(upper);
}

/**
 * 判定「权限拒绝类」错误码（403 / PERMISSION_DENIED / FORBIDDEN）。
 *
 * 顺序红线：`BACKGROUND_EXTENSION_BLOCKED` 必须在本判定之前命中，
 * 通用 403 只是兜底，绝不覆盖更具体的后台扩展拦截。
 */
function isPermissionDeniedCode(upper: string): boolean {
  if (!upper) return false;
  if (upper.includes('403')) return true;
  if (PERMISSION_DENIED_REASONS.some((reason) => upper.includes(reason))) return true;
  return /PERMISSION[\s_-]*DENIED/.test(upper) || /FORBIDDEN/.test(upper);
}

/**
 * 解释常见上游 / HTTP / gRPC / JSON-RPC / 本地 ACP 错误代码可能代表的含义。
 *
 * 绝不回显原始对话正文，仅输出客观、易懂的排查说明。
 */
export function explainAcpErrorCode(rawCode: string): string {
  const upper = String(rawCode ?? '').trim().toUpperCase();
  if (!upper) {
    return '上游或本地服务返回了未分类错误，可先重试一次或复制诊断报告排查。';
  }
  if (upper.includes('REMOTE_NODE_VERSION_MISMATCH')) {
    return '本地插件与远端运行端协议版本不兼容（426 REMOTE_NODE_VERSION_MISMATCH）；请核对本地与远端版本，并在远端 VPS 执行 setup-linux.sh --mode node --update 同步升级。';
  }
  if (upper.includes('REMOTE_NODE_AUTH_FAILED') || upper.includes('REMOTE_NODE_RATE_LIMITED')) {
    return '远端运行端鉴权失败或触发防爆破退避冷却（401 REMOTE_NODE_AUTH_FAILED）；请核对「高级设置」中填写的节点访问密钥（nodeSecret）是否与远端一致，连续输错 5 次后会进入冷却期。';
  }
  if (upper.includes('REMOTE_NODE_TLS_ERROR')) {
    return '远端运行端 HTTPS/TLS 证书校验失败（REMOTE_NODE_TLS_ERROR）；请检查远端反代证书是否有效，或为自签证书正确配置本地 CA 证书路径（tlsCaPath）。';
  }
  if (upper.includes('REMOTE_NODE_STREAM_DROPPED')) {
    return '远端运行端流式响应中途意外断开（REMOTE_NODE_STREAM_DROPPED）；请检查反向代理是否关闭缓冲（X-Accel-Buffering: no）以及跨网连接稳定性后重试。';
  }
  if (upper.includes('REMOTE_NODE_TIMEOUT')) {
    return '连接或等待远端运行端响应超时（504 REMOTE_NODE_TIMEOUT）；请检查跨网延迟、远端负载以及反向代理超时设置后重试。';
  }
  if (upper.includes('REMOTE_NODE_UNREACHABLE')) {
    return '无法连接到远端运行端（502 REMOTE_NODE_UNREACHABLE）；请检查远端服务是否运行、host:port 地址是否正确，以及 Tailscale / 私网 / 防火墙连通性。';
  }
  if (upper.includes('REMOTE_NODE_SESSION_LOST')) {
    return '远端会话恢复失败，本轮已中止，请重新发送。';
  }
  if (upper.includes('REMOTE_NODE_SESSION_BUSY')) {
    return '远端运行端当前会话仍有上一轮正在取消收尾（409 REMOTE_NODE_SESSION_BUSY）；请稍等 1~3 秒后重试。';
  }
  if (
    upper.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA_EXHAUSTED') ||
    upper.includes('RATE_LIMIT')
  ) {
    return '官方模型 5 小时或每周剩余额度可能已耗尽，或短时间内触发上游限流；若在状态栏或「用量统计」确认仍有剩余额度，也可能是当前提示词、预设或设定中的特定内容触发了上游安全外审或风控路由导致返回 429，建议排查最近新增的内容，或切换其他模型池/账号重试。';
  }
  if (isAuthInvalidCode(upper)) {
    return '官方账号登录态已过期或已失效（上游返回 401 / UNAUTHENTICATED）；建议前往「控制中心」点击「网页登录」重新登录。';
  }
  if (isAccountRestrictedCode(upper)) {
    return '当前 Google 账号可能已被停用、封禁或受限（上游返回 403 账号状态异常）；建议前往官方页面核查账号状态，或在「控制中心」切换其他账号登录。';
  }
  if (upper.includes('BACKGROUND_EXTENSION_BLOCKED')) {
    return '该请求未携带有效的人类主动发送票据，已被判定为第三方后台静默扩展请求并自动拦截（正常聊天不受影响）。';
  }
  if (upper.includes(AGY_UPDATE_CODE)) {
    return '官方 agy CLI 版本可能已过期或与服务端不兼容，请一键升级 agy 后重试';
  }
  if (upper.includes('ACP_PROMPT_TOO_LARGE')) {
    return '本轮输入体积超过底层单轮约 187 KB（192,000 字节）硬限制或模型上下文窗口的安全上限（> 6 片或估算占用 > 窗口 85%），已在发送前直接拦截，避免模型静默截断尾部规则；建议调低酒馆上下文上限、拆分大文件分批发送，或精简世界书 / 数据库表后重试。';
  }
  if (upper.includes('SAFETY') || upper.includes('RECITATION')) {
    return '上游内容安全或引用审查拦截了本次生成输出；可适当调整输入内容后重试。';
  }
  if (isPermissionDeniedCode(upper)) {
    return '当前账号无权访问所选模型、触发了权限策略拒绝或账号状态受限（上游返回 403 / PERMISSION_DENIED）；请核查账号是否正常，或尝试切换可用模型 / 重新登录。';
  }
  if (upper.includes('CONTEXT_LENGTH') || upper.includes('TOKEN_LIMIT')) {
    return '当前会话上下文已超过所选模型的窗口上限；建议点击「换新会话」开启全新上下文。';
  }
  if (upper.includes('400') || upper.includes('INVALID_ARGUMENT')) {
    return '上游拒绝了本次请求参数（可能为模型不可用或上下文格式异常）；建议核对所选模型或点击「换新会话」。';
  }
  if (
    upper.includes('503') ||
    upper.includes('UNAVAILABLE') ||
    upper.includes('OVERLOADED') ||
    upper.includes('MODEL_CAPACITY')
  ) {
    return '官方模型服务瞬时过载或正在维护；通常等待几十秒后重新发送即可恢复。';
  }
  if (
    upper.includes('504') ||
    upper.includes('408') ||
    upper.includes('DEADLINE_EXCEEDED') ||
    upper.includes('ACP_TIMEOUT') ||
    upper.includes('TIMEOUT')
  ) {
    return '上游等待首字或生成响应超时；可稍后重试，或点击「换新会话」减小上下文体积。';
  }
  if (upper.includes('-32002') || upper.includes('SESSION_NOT_FOUND')) {
    return '旧的 ACP 会话已失效（例如服务重启或上游会话过期）；插件会自动尝试新建会话，再次发送即可。';
  }
  if (
    upper.includes('ACP_SPAWN_FAILED') ||
    upper.includes('ACP_PROCESS_EXITED') ||
    upper.includes('ACP_NOT_CONNECTED') ||
    upper.includes('ACP_DISPOSED')
  ) {
    return '本地 agy acp 子进程启动失败、断开或意外退出；建议前往「控制中心」点击「重连 ACP」恢复连接。';
  }
  if (upper.includes('500') || upper.includes('INTERNAL')) {
    return '上游模型服务端内部异常（500 / INTERNAL）；属于偶发波动，建议稍候重试。';
  }
  if (upper.includes('ACP_RPC_ERROR_')) {
    return '上游 ACP 协议返回了错误码（常见原因包括额度耗尽、模型临时异常或会话状态失效）；可先核对剩余额度并重试，持续报错时可点击「重连 ACP」。';
  }
  return '上游或本地桥接返回了非预期错误代码；可先重试一次，若持续出现建议前往「控制中心」重连 ACP 或复制诊断报告进一步排查。';
}

function inferHttpAndType(upper: string): { httpStatus: number; errorType: string } {
  if (upper.includes('REMOTE_NODE_VERSION_MISMATCH')) {
    return { httpStatus: 426, errorType: 'remote_node_version_mismatch' };
  }
  if (upper.includes('REMOTE_NODE_AUTH_FAILED') || upper.includes('REMOTE_NODE_RATE_LIMITED')) {
    return { httpStatus: 401, errorType: 'remote_node_auth_failed' };
  }
  if (upper.includes('REMOTE_NODE_SESSION_BUSY')) {
    return { httpStatus: 409, errorType: 'remote_node_session_busy' };
  }
  if (upper.includes('REMOTE_NODE_TIMEOUT')) {
    return { httpStatus: 504, errorType: 'remote_node_timeout' };
  }
  if (upper.includes('REMOTE_NODE_TLS_ERROR')) {
    return { httpStatus: 502, errorType: 'remote_node_tls_error' };
  }
  if (upper.includes('REMOTE_NODE_STREAM_DROPPED')) {
    return { httpStatus: 502, errorType: 'remote_node_stream_dropped' };
  }
  if (upper.includes('REMOTE_NODE_UNREACHABLE')) {
    return { httpStatus: 502, errorType: 'remote_node_unreachable' };
  }
  if (
    upper.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA_EXHAUSTED') ||
    upper.includes('RATE_LIMIT')
  ) {
    return { httpStatus: 429, errorType: 'acp_quota_exhausted' };
  }
  if (isAuthInvalidCode(upper)) {
    return { httpStatus: 401, errorType: 'acp_auth_required' };
  }
  if (isAccountRestrictedCode(upper)) {
    return { httpStatus: 403, errorType: 'acp_account_restricted' };
  }
  if (upper.includes(AGY_UPDATE_CODE)) {
    return { httpStatus: 426, errorType: 'agy_cli_update_required' };
  }
  if (upper.includes('SAFETY') || upper.includes('RECITATION')) {
    return { httpStatus: 400, errorType: 'acp_content_filtered' };
  }
  if (isPermissionDeniedCode(upper)) {
    return { httpStatus: 403, errorType: 'acp_permission_denied' };
  }
  if (upper.includes('ACP_PROMPT_TOO_LARGE')) {
    return { httpStatus: 400, errorType: 'acp_prompt_too_large' };
  }
  if (upper.includes('400') || upper.includes('INVALID_ARGUMENT') || upper.includes('CONTEXT_LENGTH')) {
    return { httpStatus: 400, errorType: 'acp_invalid_request' };
  }
  if (
    upper.includes('503') ||
    upper.includes('UNAVAILABLE') ||
    upper.includes('OVERLOADED') ||
    upper.includes('MODEL_CAPACITY')
  ) {
    return { httpStatus: 503, errorType: 'acp_overloaded' };
  }
  if (
    upper.includes('504') ||
    upper.includes('408') ||
    upper.includes('DEADLINE_EXCEEDED') ||
    upper.includes('ACP_TIMEOUT') ||
    upper.includes('TIMEOUT')
  ) {
    return { httpStatus: 504, errorType: 'acp_timeout' };
  }
  if (upper.includes('-32002') || upper.includes('SESSION_NOT_FOUND')) {
    return { httpStatus: 502, errorType: 'acp_session_expired' };
  }
  if (
    upper.includes('ACP_SPAWN_FAILED') ||
    upper.includes('ACP_PROCESS_EXITED') ||
    upper.includes('ACP_NOT_CONNECTED')
  ) {
    return { httpStatus: 502, errorType: 'acp_process_error' };
  }
  return { httpStatus: 502, errorType: 'acp_upstream_error' };
}

/** 对话与健康检查共用同一脱敏判定，原始消息仅用于匹配。 */
export function isAgyCliUpdateRequiredError(error: unknown): boolean {
  const source = typeof error === 'string' ? { message: error } : error;
  return extractSanitizedUpstreamCode(source) === AGY_UPDATE_CODE;
}

/**
 * 将任意 ACP / 驱动异常分类为「脱敏具体错误码 + HTTP 状态码 + 用户提示 + 中文含义」。
 */
export function classifyAcpError(error: unknown): AcpErrorClassification {
  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const upstreamCode =
    record && typeof record.upstreamCode === 'string'
      ? sanitizeText(record.upstreamCode, 80)
      : '';
  const rawCode =
    record && typeof record.code === 'string' ? sanitizeText(record.code, 64) : '';
  const rawName =
    record && typeof record.name === 'string' ? sanitizeText(record.name, 64) : '';
  const rpcCode =
    record && typeof record.rpcCode === 'number' && Number.isFinite(record.rpcCode)
      ? Math.trunc(record.rpcCode)
      : undefined;

  const updateRequired = isAgyCliUpdateRequiredError(error);
  const errorCode = updateRequired ? AGY_UPDATE_CODE : upstreamCode || rawCode || rawName || 'UNKNOWN';
  const upper = updateRequired ? AGY_UPDATE_CODE : (errorCode + ' ' + rawCode).toUpperCase();
  const { httpStatus, errorType } = inferHttpAndType(upper);
  const explanation = explainAcpErrorCode(errorCode);
  const userMessage = errorCode === 'REMOTE_NODE_SESSION_LOST' ? explanation : '请求失败（错误码：' + errorCode + '）';

  return {
    errorCode,
    errorType,
    httpStatus,
    userMessage,
    explanation,
    ...(rpcCode !== undefined ? { rpcCode } : {}),
  };
}

/**
 * ACP 内存环形诊断日志（上限默认 200 条，绝不落盘，严格脱敏）。
 */
export class AcpDiagnosticLog {
  private readonly maxEntries: number;
  private readonly entries: AcpDiagnosticLogEntry[] = [];
  private nextId = 1;
  /**
   * 「Debug 详细诊断日志」开关（**纯内存，默认恒为 `false`**）。
   *
   * 红线：绝不落盘、绝不在进程重启后自动恢复；关闭时 {@link recordDebug}
   * 连工厂函数都不会执行，因此常规运行下零性能 / 零空间开销。
   */
  private debugEnabled = false;
  /**
   * 详细诊断专用环形上限（固定为总上限的 3 倍，且不超过
   * {@link ACP_DEBUG_ENTRY_RETENTION_FACTOR} × 1000）。
   *
   * 关闭开关时该配额**完全不占用**：`debug` 条目根本不会被写入。
   */
  private readonly debugMaxEntries: number;
  /** 本次开启以来已写入的 `debug` 条目数（关闭开关即清零）。 */
  private debugEntryCount = 0;
  /**
   * 惰性脱敏器：`RegExp` 只在真正写入 `debug` 条目时才构造。
   *
   * 关闭开关时它恒为 `null` —— 连正则对象都不会被分配。
   */
  private debugSanitize: ((raw: unknown) => string) | null = null;
  /** 本次开启以来是否已经写过「开始记录」提示（每次开启只写一次）。 */
  private debugFirstHintWritten = false;
  /**
   * 运行期登记的敏感字面量（如随机生成的 `bridgeSecret`）。
   *
   * 这些值往往是自定义短语（`be-e2e-secret-...`），任何正则都无从识别，
   * 因此必须按**字面量**精准替换，才能 100% 打码。
   */
  private readonly redactedLiterals = new Set<string>();

  constructor(
    maxEntries = ACP_DIAGNOSTIC_LOG_MAX_ENTRIES,
    options: { redactedLiterals?: Iterable<string> } = {},
  ) {
    this.maxEntries = Math.max(20, Math.min(1000, Math.trunc(Number(maxEntries) || ACP_DIAGNOSTIC_LOG_MAX_ENTRIES)));
    this.debugMaxEntries = Math.max(
      this.maxEntries,
      Math.min(ACP_DEBUG_ENTRY_HARD_CAP, this.maxEntries * ACP_DEBUG_ENTRY_RETENTION_FACTOR),
    );
    const seeded = options?.redactedLiterals;
    if (seeded) {
      try {
        for (const secret of seeded) this.registerRedactedLiteral(secret);
      } catch {
        // 构造期字面量登记失败绝不影响日志本体。
      }
    }
  }

  /**
   * 登记一个运行期敏感字面量：此后任何经 {@link record} 入队的文本（summary /
   * errorCode / errorExplanation / meta 字符串值）都会把它精确替换为
   * `[REDACTED]`。
   *
   * 红线：长度 < 8 的短串一律忽略，避免把 `acp` / `true` 之类的高频短词
   * 打成马赛克（真正的高熵密钥恒 ≥ 32 字符）。
   */
  registerRedactedLiteral(secret: string): void {
    const value = typeof secret === 'string' ? secret.trim() : '';
    if (value.length < 8) return;
    // 上限保护：注册表本身绝不允许无限增长。
    if (this.redactedLiterals.size >= 32 && !this.redactedLiterals.has(value)) return;
    this.redactedLiterals.add(value);
  }

  /** 当前已登记的字面量数量（诊断用，绝不回显任何值）。 */
  redactedLiteralCount(): number {
    return this.redactedLiterals.size;
  }

  /**
   * 当前「Debug 详细诊断日志」开关状态（**默认恒为 `false`**）。
   *
   * 纯内存只读，零副作用、零分配；进程重启后必然回到 `false`。
   */
  isDebugEnabled(): boolean {
    return this.debugEnabled === true;
  }

  /**
   * 切换「Debug 详细诊断日志」开关。
   *
   * 语义（严格）：
   * 1. 入参非 `true` 一律视为关闭（脏值绝不可能意外打开详细日志）；
   * 2. 状态**没有任何变化**时直接 return，**绝不重复写切换记录**（幂等）；
   * 3. 真的发生切换时记一条简洁的 `info` 记录留痕（开启 →「已开启…」、
   *    关闭 →「已关闭…」），便于排障时对照时间线；
   * 4. 关闭时立即丢弃详细诊断专用的惰性脱敏器与计数，回到纯零开销状态。
   *
   * @returns 切换**之后**的真实开关状态。
   */
  setDebugEnabled(enabled: boolean): boolean {
    const next = enabled === true;
    const previous = this.debugEnabled;
    if (next === previous) return previous;
    this.debugEnabled = next;
    if (next) {
      // 未开启时不构造脱敏正则；开启瞬间才惰性挂上。
      if (!this.debugSanitize) this.debugSanitize = createLazySanitizer(300);
      this.debugEntryCount = 0;
      this.debugFirstHintWritten = false;
    } else {
      // 关闭 = 立刻停止记录：释放正则与计数，回到零开销。
      this.debugSanitize = null;
      this.debugEntryCount = 0;
      this.debugFirstHintWritten = false;
    }
    // 留痕记录走常规 `record`：即便开关刚被关掉，这条 `info` 也必须落库。
    try {
      this.record({
        level: 'info',
        category: 'system',
        summary: next ? '已开启 Debug 详细诊断日志' : '已关闭 Debug 详细诊断日志',
        meta: { debugEnabled: next },
      });
    } catch {
      // 留痕失败绝不影响开关语义本身。
    }
    return this.debugEnabled;
  }

  /**
   * 写入一条 `debug` 级详细诊断（**开关关闭时零开销**）。
   *
   * 关键红线：`debugEnabled === false` 时**立即 return** —— 连 `input()`
   * 工厂函数都不会被调用，因此对象拼装、字符串拼接与脱敏正则全部不执行。
   * 这也是所有调用点必须传工厂函数（而非裸对象）的原因。
   *
   * @param input 记录本体，或返回记录本体的工厂函数（推荐后者）。
   * @returns 真正写入的条目；开关关闭 / 工厂抛错 / 内容为空时返回 `null`。
   */
  recordDebug(
    input:
      | AcpDiagnosticDebugRecordInput
      | (() => AcpDiagnosticDebugRecordInput | null | undefined),
  ): AcpDiagnosticLogEntry | null {
    // ★ 零开销红线：开关关闭时连工厂函数都不执行，立即返回。
    if (this.debugEnabled !== true) return null;

    let payload: AcpDiagnosticDebugRecordInput | null | undefined;
    try {
      payload = typeof input === 'function' ? input() : input;
    } catch {
      // 工厂 / 懒加载异常绝不影响主链路，也绝不写脏条目。
      return null;
    }
    if (!payload || typeof payload !== 'object') return null;

    const scrubbed = this.scrubDebugPayload(payload);
    if (!scrubbed) return null;

    // 每次开启只在首条真实明细之前写一次「已开始记录」提示（绝不逐条刷屏）。
    if (!this.debugFirstHintWritten) {
      this.debugFirstHintWritten = true;
      try {
        this.record({
          level: 'info',
          category: 'system',
          summary: DEBUG_FIRST_USE_HINT,
          meta: { debugEnabled: true },
        });
      } catch {
        // 提示失败绝不影响真正的明细写入。
      }
    }

    try {
      // 计数与裁剪统一由 `record` 内部完成，这里绝不重复累加。
      return this.record({
        level: 'debug',
        category: scrubbed.category,
        summary: scrubbed.summary,
        ...(scrubbed.errorCode ? { errorCode: scrubbed.errorCode } : {}),
        ...(scrubbed.errorExplanation ? { errorExplanation: scrubbed.errorExplanation } : {}),
        ...(scrubbed.meta ? { meta: scrubbed.meta } : {}),
        ...(typeof payload.ts === 'number' && Number.isFinite(payload.ts) && payload.ts > 0
          ? { ts: Math.trunc(payload.ts) }
          : {}),
      });
    } catch {
      // 写入异常绝不影响主链路。
      return null;
    }
  }

  /** 当前 `debug` 条目数量（诊断 / 单测断言用，绝不回显内容）。 */
  debugEntryTotal(): number {
    return this.debugEntryCount;
  }

  /** 详细诊断的统一脱敏出口（只在开关开启时才会被调用）。 */
  private scrubDebugPayload(
    payload: AcpDiagnosticDebugRecordInput,
  ): AcpDiagnosticDebugRecordInput | null {
    const sanitize = (this.debugSanitize ??= createLazySanitizer(300));
    const summary = sanitize(payload.summary);
    if (!summary && !payload.errorCode) return null;
    const errorCode = sanitize(payload.errorCode);
    const errorExplanation = payload.errorExplanation
      ? sanitize(payload.errorExplanation)
      : undefined;
    const meta = this.scrubMeta(payload.meta);
    return {
      category: payload.category || 'system',
      summary: summary || '详细诊断事件',
      ...(errorCode ? { errorCode } : {}),
      ...(errorExplanation ? { errorExplanation } : {}),
      ...(meta ? { meta } : {}),
    };
  }

  /**
   * 详细诊断配额裁剪：`debug` 条目超过保留上限时，从最旧的 `debug` 条目开始
   * 整条移除（含其 `info` 首用提示）。
   *
   * 红线：**只裁剪 `debug` 条目**，常规日志（warn / error / info 业务事件）
   * 绝不受影响，避免详细日志把真正要排障的错误顶掉。
   */
  private trimDebugEntries(): void {
    if (this.debugEntryCount <= this.debugMaxEntries) return;
    let excess = this.debugEntryCount - this.debugMaxEntries;
    for (let i = 0; i < this.entries.length && excess > 0; i += 1) {
      const item = this.entries[i]!;
      if (item.level !== 'debug') continue;
      this.entries.splice(i, 1);
      i -= 1;
      excess -= 1;
      this.debugEntryCount -= 1;
    }
  }

  /** 按值精准打码运行期字面量（长串优先，避免短串先吃掉长串的前缀）。 */
  private redactLiterals(text: string): string {
    if (!text || this.redactedLiterals.size === 0) return text;
    const ordered = Array.from(this.redactedLiterals).sort((a, b) => b.length - a.length);
    let out = text;
    for (const secret of ordered) {
      if (!secret) continue;
      out = out.split(secret).join('[REDACTED]');
    }
    return out;
  }

  /** 统一出口：正则脱敏 → 运行期字面量按值脱敏 → 限长。 */
  private scrub(raw: unknown, maxLen: number): string {
    return sanitizeText(this.redactLiterals(String(raw ?? '')), maxLen);
  }

  /** meta 的统一出口（键名过滤 + 值脱敏 + 长中文防护）。 */
  private scrubMeta(
    raw: Record<string, unknown> | undefined,
  ): Record<string, string | number | boolean> | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const withLiterals: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(raw)) {
      withLiterals[key] = typeof val === 'string' ? this.redactLiterals(val) : val;
    }
    return sanitizeMeta(withLiterals);
  }

  /**
   * 写入一条诊断日志（全部字段经统一脱敏管道）。
   *
   * `debug` 级别**只允许**由 {@link recordDebug} 在开关开启时产生；直接调用
   * `record({ level: 'debug' })` 会在开关关闭时被静默降级为 `info`，
   * 绝不让详细诊断绕过开关泄漏进默认视图。
   */
  record(input: AcpDiagnosticLogRecordInput): AcpDiagnosticLogEntry {
    const level: AcpLogLevel =
      input.level === 'error' || input.level === 'warn'
        ? input.level
        : input.level === 'debug' && this.debugEnabled === true
          ? 'debug'
          : 'info';
    const category: AcpLogCategory = input.category || 'system';
    const summary = this.scrub(input.summary, 240) || '事件记录';
    const errorCode = this.scrub(input.errorCode, 80);
    const errorExplanation =
      this.scrub(input.errorExplanation, 400) ||
      (errorCode ? explainAcpErrorCode(errorCode) : '');
    const meta = this.scrubMeta(input.meta);
    const ts =
      typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts > 0
        ? Math.trunc(input.ts)
        : Date.now();

    const entry: AcpDiagnosticLogEntry = {
      id: this.nextId++,
      ts,
      level,
      category,
      summary,
      ...(errorCode ? { errorCode } : {}),
      ...(errorExplanation ? { errorExplanation } : {}),
      ...(meta ? { meta } : {}),
    };
    this.entries.push(entry);
    if (level === 'debug') this.debugEntryCount += 1;
    this.trimEntries();
    return entry;
  }

  /**
   * 环缓冲裁剪（双配额，关闭开关时与旧行为逐字节一致）。
   *
   * 1. **先**按**总上限**裁剪：条目总数恒不超过 `maxEntries`（与旧实现同一
   *    语义）。区别只在于**淘汰优先级**——优先丢弃最旧的 `debug` 条目；
   *    没有 `debug` 条目时退回旧行为（丢弃最旧的一条）；
   * 2. **再**执行详细诊断专用配额裁剪：只可能淘汰更旧的 `debug` 条目。
   *
   * 净效果：开关开启时常规日志的保留窗口只会**更宽**（`debug` 条目额外占用
   * 自己的配额），绝不会因为开了 Debug 就把真正要排障的报错顶掉。
   */
  private trimEntries(): void {
    while (this.entries.length > this.maxEntries) {
      // 优先淘汰**最旧的 debug 条目**：常规日志（warn / error / info 业务事件）
      // 的保留窗口因此只会更宽，绝不会因为开了 Debug 就把真正要排障的报错顶掉。
      let index = this.entries.findIndex((item) => item.level === 'debug');
      // 没有 debug 条目时退回旧行为：丢弃最旧的一条（与旧实现逐字节一致）。
      if (index < 0) index = 0;
      if (this.entries[index]?.level === 'debug') {
        this.debugEntryCount = Math.max(0, this.debugEntryCount - 1);
      }
      this.entries.splice(index, 1);
    }
    this.trimDebugEntries();
  }

  /**
   * 按时间倒序（最新在前）返回脱敏日志条目。
   *
   * 级别过滤口径（向后兼容）：
   * - `error`：只返回报错；
   * - `warn`：返回警告 + 报错（**不含** `debug`）；
   * - `debug`：只返回 `debug` 详细诊断（开关关闭时必然为空）；
   * - 其它任意值（缺省 `all`）：返回全部条目。
   *
   * 返回值始终附带 `debugEnabled`，供 `GET /ui/acp/logs` 直接透传给前端。
   */
  list(options: AcpLogsQueryOptions = {}): AcpDiagnosticLogListResult {
    const levelFilter = String(options.level ?? 'all').trim().toLowerCase();
    const limitRaw = Math.trunc(Number(options.limit) || this.maxEntries);
    const limit = Math.max(1, Math.min(this.maxEntries, limitRaw));

    const filtered: AcpDiagnosticLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const item = this.entries[i]!;
      if (levelFilter === 'error' && item.level !== 'error') continue;
      if (levelFilter === 'warn' && item.level !== 'warn' && item.level !== 'error') continue;
      if (levelFilter === 'debug' && item.level !== 'debug') continue;
      filtered.push({
        ...item,
        ...(item.meta ? { meta: { ...item.meta } } : {}),
      });
    }
    return {
      total: filtered.length,
      entries: filtered.slice(0, limit),
      debugEnabled: this.debugEnabled === true,
    };
  }

  /**
   * 清空日志环缓冲（幂等）。
   *
   * 红线：清空**绝不改变**「Debug 详细诊断日志」开关 —— 用户想继续观察时
   * 不需要重新打开；只想关掉请显式调用 {@link setDebugEnabled}(false)。
   */
  clear(): number {
    const count = this.entries.length;
    this.entries.length = 0;
    this.debugEntryCount = 0;
    this.debugFirstHintWritten = false;
    return count;
  }
}
