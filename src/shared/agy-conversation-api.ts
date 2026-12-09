/**
 * Antigravity 官方 `product.v1.ConversationService` 轻量客户端。
 *
 * 只依赖 `node:http`：全局 `fetch`（undici）的 `headersTimeout` 默认 300s 且
 * 无法在调用侧关闭，会把一次「读一个标题」的小请求拖成整条链路卡死。
 * 本模块所有调用都在毫秒级短超时内结束，任何网络 / 解析异常一律降级为
 * `null` / `false`，绝不向调用方抛错，也绝不阻塞心跳与 Hook 主流程。
 *
 * 安全边界：CSRF 令牌只在本进程内的请求头中出现，绝不写日志、绝不落盘、
 * 绝不进入任何返回值。
 */
import http from 'node:http';
import https from 'node:https';

/** 官方 ConversationService 的调用环境（缺失任一项即视为不可用）。 */
export interface ConversationServiceEnv {
  /** 形如 `127.0.0.1:12345` / `[::1]:12345` / `http://host:port`。 */
  lsAddress: string;
  /** 官方 `ANTIGRAVITY_CSRF_TOKEN` 明文（仅内存）。 */
  csrfToken: string;
}

/** 单次调用可覆盖的连接参数。 */
export interface ConversationServiceCallOptions {
  lsAddress?: string;
  csrfToken?: string;
  timeoutMs?: number;
}

/** 读取标题的默认短超时（毫秒）。 */
export const DEFAULT_CONVERSATION_TITLE_FETCH_TIMEOUT_MS = 800;

/** 写入标题的默认短超时（毫秒）。 */
export const DEFAULT_CONVERSATION_TITLE_UPDATE_TIMEOUT_MS = 1_000;

/** 单次响应的最大字节数（防御异常服务端无限吐字节）。 */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** 已解析的 TCP 目标。 */
interface ResolvedAddress {
  protocol: 'http:' | 'https:';
  host: string;
  port: number;
}

/** 严格回环主机白名单：绝不允许将 `ANTIGRAVITY_CSRF_TOKEN` 发往任何非本机回环地址。 */
function isLoopbackHost(rawHost: string): boolean {
  const host = String(rawHost ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1') return true;
  const ipv4 = host.startsWith('::ffff:') ? host.slice(7) : host;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ipv4)) return false;
  const parts = ipv4.split('.').map(Number);
  return parts[0] === 127 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
}

/**
 * 解析官方 `ANTIGRAVITY_LS_ADDRESS`（严格限制仅允许本机回环地址）。
 *
 * 支持三种写法：`host:port`、`[::1]:port`、`http(s)://host:port`；
 * 多个地址以逗号 / 分号分隔时只取第一个。任何非回环主机或无法识别的内容一律返回 `null`。
 */
function resolveAddress(raw: string): ResolvedAddress | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const first = value.split(/[;,\s]+/)[0]?.trim() ?? '';
  if (!first) return null;

  if (/^https?:\/\//i.test(first)) {
    try {
      const url = new URL(first);
      const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const fallbackPort = protocol === 'https:' ? 443 : 80;
      const port = url.port ? Number(url.port) : fallbackPort;
      if (
        !host ||
        !isLoopbackHost(host) ||
        !Number.isInteger(port) ||
        port <= 0 ||
        port > 65535
      ) {
        return null;
      }
      return { protocol, host, port };
    } catch {
      return null;
    }
  }

  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(first);
  if (bracketed) {
    const host = String(bracketed[1] ?? '').trim();
    const port = Number(bracketed[2]);
    if (
      !host ||
      !isLoopbackHost(host) ||
      !Number.isInteger(port) ||
      port <= 0 ||
      port > 65535
    ) {
      return null;
    }
    return { protocol: 'http:', host, port };
  }

  const plain = /^([^:]+):(\d+)$/.exec(first);
  if (!plain) return null;
  const host = String(plain[1] ?? '').trim();
  const port = Number(plain[2]);
  if (
    !host ||
    !isLoopbackHost(host) ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535
  ) {
    return null;
  }
  return { protocol: 'http:', host, port };
}

/**
 * 从进程环境解析官方 ConversationService 调用环境。
 *
 * `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` 任一缺失 / 无法解析
 * 都返回 `null` —— 调用方据此完全跳过网络，保持零开销。
 */
export function resolveConversationServiceEnv(
  env: NodeJS.ProcessEnv = process.env,
): ConversationServiceEnv | null {
  const source = env ?? {};
  const lsAddress = String(source.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = String(source.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!lsAddress || !csrfToken) return null;
  if (!resolveAddress(lsAddress)) return null;
  return { lsAddress, csrfToken };
}

/** 归一化超时：只有有限正数才生效，其余回落默认值。 */
function normalizeTimeout(value: unknown, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.trunc(parsed);
}

interface ServiceResponse {
  ok: boolean;
  status: number;
  body: string;
  /** 仅保存安全错误码（如 `ECONNREFUSED` / `TIMEOUT`），绝不泄露令牌或完整 URL。 */
  errorCode?: string;
}

/** 写入标题的细粒度结果（供无头改名脚本输出脱敏诊断码，绝不含令牌）。 */
export interface UpdateConversationTitleResult {
  ok: boolean;
  status: number;
  errorCode?: string;
}

/**
 * 向 ConversationService 发一次 POST（`node:http`，短超时，绝不抛错）。
 *
 * 采用「连接即销毁」的保守策略：只要超时 / 错误发生就立刻 `destroy()`，
 * 绝不给 keep-alive 留下任何悬挂句柄。
 */
function postConversationServiceOnce(
  method: string,
  payload: unknown,
  address: ResolvedAddress,
  csrfToken: string,
  timeoutMs: number,
): Promise<ServiceResponse> {
  return new Promise<ServiceResponse>((resolve) => {
    let settled = false;
    const finish = (result: ServiceResponse): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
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
            'Content-Length': String(body.length),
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
            if (total > MAX_RESPONSE_BYTES) {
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
            finish({ ok: false, status, body: '', errorCode: String(error?.code || 'RES_ERROR') }),
          );
          response.on('aborted', () => finish({ ok: false, status, body: '', errorCode: 'ABORTED' }));
        },
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      finish({ ok: false, status: 0, body: '', errorCode: String(code || 'REQ_THROW') });
      return;
    }

    request.on('error', (error: NodeJS.ErrnoException) =>
      finish({ ok: false, status: 0, body: '', errorCode: String(error?.code || 'REQ_ERROR') }),
    );
    request.on('close', () => finish({ ok: false, status: 0, body: '', errorCode: 'CLOSED' }));
    try {
      request.setTimeout(timeoutMs, () => {
        request.destroy();
        finish({ ok: false, status: 0, body: '', errorCode: 'TIMEOUT' });
      });
    } catch {
      // setTimeout 异常不影响后续写入，保守按请求失败处理。
    }
    request.end(body);
  });
}

async function postConversationService(
  method: string,
  payload: unknown,
  address: ResolvedAddress,
  csrfToken: string,
  timeoutMs: number,
): Promise<ServiceResponse> {
  const first = await postConversationServiceOnce(
    method,
    payload,
    address,
    csrfToken,
    timeoutMs,
  );
  if (
    !first.ok &&
    first.errorCode === 'ECONNREFUSED' &&
    address.host.toLowerCase() === 'localhost'
  ) {
    return postConversationServiceOnce(
      method,
      payload,
      { protocol: address.protocol, host: '127.0.0.1', port: address.port },
      csrfToken,
      timeoutMs,
    );
  }
  return first;
}

/** 解析调用参数：显式传入优先，缺省回落到进程环境。 */
function resolveCallTarget(
  options: ConversationServiceCallOptions | undefined,
): { address: ResolvedAddress; csrfToken: string } | null {
  const explicitAddress = String(options?.lsAddress ?? '').trim();
  const explicitToken = String(options?.csrfToken ?? '').trim();
  if (explicitAddress && explicitToken) {
    const address = resolveAddress(explicitAddress);
    return address ? { address, csrfToken: explicitToken } : null;
  }
  const fromEnv = resolveConversationServiceEnv();
  if (!fromEnv) return null;
  const address = resolveAddress(fromEnv.lsAddress);
  return address ? { address, csrfToken: fromEnv.csrfToken } : null;
}

/** 标题来源：用户手动注解 / 模型摘要 / 无。 */
export type ConversationTitleSource = 'annotation' | 'summary' | 'none';

/** 官方会话标题的细粒度信息（区分「手动改名」与「模型摘要」）。 */
export interface ConversationTitleInfo {
  /** 读到的标题正文（已 trim，非空）。 */
  title: string;
  /** 标题来源。 */
  source: ConversationTitleSource;
  /**
   * 官方是否存在用户手动写入的 `annotations.title`。
   *
   * `true` 表示用户（或在 AGY / Remote 手动改过名的调用方）已经命名，
   * 任何自动改名逻辑都必须让位；`false` 表示当前只有模型摘要，
   * 可以安全补改一次角色卡名。
   */
  hasAnnotation: boolean;
}

/**
 * 读取官方会话标题的细粒度信息（区分 `annotations.title` 与 `state.summary`）。
 *
 * - `annotations.title` 非空 → `{ title, source: 'annotation', hasAnnotation: true }`；
 * - 否则 `state.summary` 非空 → `{ title, source: 'summary', hasAnnotation: false }`；
 * - 否则（含请求 / 解析失败、无环境）→ `null`，绝不 throw。
 */
export async function fetchConversationTitleInfo(
  conversationId: string,
  options?: ConversationServiceCallOptions,
): Promise<ConversationTitleInfo | null> {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return null;
  const target = resolveCallTarget(options);
  if (!target) return null;
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_CONVERSATION_TITLE_FETCH_TIMEOUT_MS,
  );
  const response = await postConversationService(
    'GetConversation',
    { conversationId: cid },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  if (!response.ok || !response.body) return null;
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, any>;
    const annotated = String(record?.annotations?.title ?? '').trim();
    if (annotated) {
      return { title: annotated, source: 'annotation', hasAnnotation: true };
    }
    const summary = String(record?.state?.summary ?? '').trim();
    if (summary) {
      return { title: summary, source: 'summary', hasAnnotation: false };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 读取官方会话标题（`annotations.title` 优先，回落 `state.summary`）。
 *
 * 任意网络 / 解析错误一律返回 `null`，绝不 throw；空串同样视为「读不到」。
 * 实现完全复用 {@link fetchConversationTitleInfo}，返回值契约 100% 不变。
 */
export async function fetchConversationTitle(
  conversationId: string,
  options?: ConversationServiceCallOptions,
): Promise<string | null> {
  const info = await fetchConversationTitleInfo(conversationId, options);
  return info?.title ?? null;
}

/**
 * 写入官方会话标题（`annotations.title`）并返回脱敏状态码/错误码。
 */
export async function updateConversationTitleDetailed(
  conversationId: string,
  title: string,
  options?: ConversationServiceCallOptions,
): Promise<UpdateConversationTitleResult> {
  const cid = String(conversationId ?? '').trim();
  const nextTitle = String(title ?? '').trim();
  if (!cid || !nextTitle) return { ok: false, status: 0, errorCode: 'INVALID_ARGS' };
  const target = resolveCallTarget(options);
  if (!target) return { ok: false, status: 0, errorCode: 'MISSING_ENV' };
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_CONVERSATION_TITLE_UPDATE_TIMEOUT_MS,
  );
  const response = await postConversationService(
    'UpdateConversation',
    { conversationId: cid, annotations: { title: nextTitle } },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  return {
    ok: response.ok,
    status: response.status,
    ...(response.errorCode ? { errorCode: response.errorCode } : {}),
  };
}

/**
 * 写入官方会话标题（`annotations.title`）。
 *
 * HTTP 2xx 返回 `true`，其余一切情况（含网络异常、超时、空标题）返回
 * `false`，绝不 throw。
 */
export async function updateConversationTitle(
  conversationId: string,
  title: string,
  options?: ConversationServiceCallOptions,
): Promise<boolean> {
  const result = await updateConversationTitleDetailed(conversationId, title, options);
  return result.ok;
}

/* ------------------------------------------------------------------ *
 * Step 3：统一 ls-client 扩展（GetDetailed / CreateConversation / ListConversations）
 * ------------------------------------------------------------------ */

/**
 * 模型 ID 的合法形状：无空白字符、长度 ≤ 128。
 *
 * 与 `src/shared/agy-models.ts` 的公开口径完全一致；本模块**刻意**在内部
 * 保留一份私有实现，避免为了一个纯字符串校验而把 `node:child_process` /
 * `./protocol.js` 带进「只依赖 `node:http`」的共享客户端与 Hook 产物。
 */
const CALL_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/**
 * 归一化建档时锁定的模型 ID（私有实现，`trim()` 后形状非法即返回空串）。
 *
 * 空串表示「跟随 Antigravity 默认」，调用方据此完全不附带 `model` 字段。
 */
function normalizeCreateModelId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';
  return CALL_MODEL_ID_PATTERN.test(value) ? value : '';
}

/** 创建空白会话的默认超时（毫秒）。 */
export const DEFAULT_CREATE_CONVERSATION_TIMEOUT_MS = 2_000;

/**
 * 列举会话的默认超时（毫秒）。
 *
 * 桌面端 `pageSize=100` 实测约 2500ms，2s 会稳定撞墙导致归属探测拿不到候选；
 * 故放宽到 6s（仅影响列举，不改变创建/改名的既有超时）。
 */
export const DEFAULT_LIST_CONVERSATIONS_TIMEOUT_MS = 6_000;

/** 判定 LS 调用失败是否属于连接拒绝或鉴权失效（需自动标记 cli-ls-creds 过期）。 */
export function isLsAuthOrConnError(result: {
  ok: boolean;
  status: number;
  errorCode?: string;
}): boolean {
  if (result.ok) return false;
  if (result.status === 401 || result.status === 403) return true;
  return result.errorCode === 'ECONNREFUSED';
}

/** `GetConversation` 细粒度结果（携带 HTTP status 与 errorCode 供凭据过期判定）。 */
export interface FetchConversationTitleDetailedResult {
  ok: boolean;
  status: number;
  errorCode?: string;
  info: ConversationTitleInfo | null;
}

/** 读取官方会话标题并返回完整状态码/错误码（绝不 throw）。 */
export async function fetchConversationTitleInfoDetailed(
  conversationId: string,
  options?: ConversationServiceCallOptions,
): Promise<FetchConversationTitleDetailedResult> {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return { ok: false, status: 0, errorCode: 'INVALID_ARGS', info: null };
  const target = resolveCallTarget(options);
  if (!target) return { ok: false, status: 0, errorCode: 'MISSING_ENV', info: null };
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_CONVERSATION_TITLE_FETCH_TIMEOUT_MS,
  );
  const response = await postConversationService(
    'GetConversation',
    { conversationId: cid },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  if (!response.ok || !response.body) {
    return {
      ok: false,
      status: response.status,
      ...(response.errorCode ? { errorCode: response.errorCode } : {}),
      info: null,
    };
  }
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: true, status: response.status, info: null };
    }
    const record = parsed as Record<string, any>;
    const annotated = String(record?.annotations?.title ?? '').trim();
    if (annotated) {
      return {
        ok: true,
        status: response.status,
        info: { title: annotated, source: 'annotation', hasAnnotation: true },
      };
    }
    const summary = String(record?.state?.summary ?? '').trim();
    if (summary) {
      return {
        ok: true,
        status: response.status,
        info: { title: summary, source: 'summary', hasAnnotation: false },
      };
    }
    return { ok: true, status: response.status, info: null };
  } catch {
    return { ok: false, status: response.status, errorCode: 'PARSE_ERROR', info: null };
  }
}

/* ------------------------------------------------------------------ *
 * Step 4：官方真实活跃度（runState / updateTime）只读探针
 * ------------------------------------------------------------------ */

/** 读取官方会话运行状态的默认短超时（毫秒）。 */
export const DEFAULT_CONVERSATION_STATUS_TIMEOUT_MS = 1_500;

/** 官方会话的真实活跃度快照（只读、脱敏，绝不含任何凭据）。 */
export interface ConversationRunStatus {
  /** 官方 `state.runState`，如 `RUN_STATE_RUNNING` / `RUN_STATE_IDLE` / `RUN_STATE_CANCELLING`。 */
  runState: string;
  /** 官方 `state.updateTime`（RFC 3339 字符串，可能为空串）。 */
  updateTime: string;
}

/**
 * 读取官方会话的真实运行状态（`GetConversation` 的 `state.runState` / `state.updateTime`）。
 *
 * 兼容两种响应形态：状态挂在顶层 `state`，或挂在嵌套的 `conversation.state`
 * （与 {@link fetchConversationTitleInfo} 的解析口径保持一致）。
 *
 * 任何错误 / 超时 / 无 LS 环境 / 解析不出任何字段一律返回 `null`，
 * 绝不 throw，也绝不写日志——看门狗据此判定「本机读不到官方活跃度」，
 * 从而自动退出并交回前端兜底计时器，绝不误报。
 */
export async function fetchConversationRunStatus(
  conversationId: string,
  options?: ConversationServiceCallOptions,
): Promise<ConversationRunStatus | null> {
  const cid = String(conversationId ?? '').trim();
  if (!cid) return null;
  const target = resolveCallTarget(options);
  if (!target) return null;
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_CONVERSATION_STATUS_TIMEOUT_MS,
  );
  const response = await postConversationService(
    'GetConversation',
    { conversationId: cid },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  if (!response.ok || !response.body) return null;
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, any>;
    const nested = record?.conversation;
    const container =
      nested && typeof nested === 'object' && !Array.isArray(nested)
        ? (nested as Record<string, any>)
        : record;
    const runState = String(
      container?.state?.runState ?? record?.state?.runState ?? '',
    ).trim();
    const updateTime = String(
      container?.state?.updateTime ?? record?.state?.updateTime ?? '',
    ).trim();
    // 两个字段都读不到时视为「不可用」，绝不让调用方误以为拿到了有效快照。
    if (!runState && !updateTime) return null;
    return { runState, updateTime };
  } catch {
    return null;
  }
}

/** `CreateConversation` 返回值。 */
export interface CreateConversationResult {
  ok: boolean;
  conversationId: string;
  status: number;
  errorCode?: string;
}

/**
 * 调用 `product.v1.ConversationService/CreateConversation` 创建空白会话。
 *
 * 不强锁模型、不发占位消息；若传入 `title`，建档成功后顺带调用 `UpdateConversation` 命名。
 */
export async function createConversation(
  options?: ConversationServiceCallOptions & {
    title?: string;
    /** 归属项目 ID（顶层字段，缺省不附带）。 */
    projectId?: string;
    /** 新建会话锁定的模型 ID（`trim()` 后非空才附带）。 */
    model?: string;
  },
): Promise<CreateConversationResult> {
  const target = resolveCallTarget(options);
  if (!target) {
    return { ok: false, conversationId: '', status: 0, errorCode: 'MISSING_ENV' };
  }
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_CREATE_CONVERSATION_TIMEOUT_MS,
  );
  const projectId = String(options?.projectId ?? '').trim();
  const selectedModel = normalizeCreateModelId(options?.model);
  const response = await postConversationService(
    'CreateConversation',
    {
      ...(projectId ? { projectId } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
    },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  if (!response.ok || !response.body) {
    return {
      ok: false,
      conversationId: '',
      status: response.status,
      ...(response.errorCode ? { errorCode: response.errorCode } : {}),
    };
  }
  try {
    const parsed = JSON.parse(response.body) as Record<string, any>;
    const conversationId = String(
      parsed?.conversationId ??
        parsed?.id ??
        parsed?.conversation?.conversationId ??
        parsed?.conversation?.id ??
        '',
    ).trim();
    if (!conversationId) {
      return { ok: false, conversationId: '', status: response.status, errorCode: 'MISSING_ID' };
    }
    const desiredTitle = String(options?.title ?? '').trim();
    if (desiredTitle) {
      await updateConversationTitleDetailed(conversationId, desiredTitle, {
        lsAddress: options?.lsAddress,
        csrfToken: options?.csrfToken,
        timeoutMs,
      });
    }
    return { ok: true, conversationId, status: response.status };
  } catch {
    return { ok: false, conversationId: '', status: response.status, errorCode: 'PARSE_ERROR' };
  }
}

/** `ListConversations` 单条会话摘要（脱敏，绝不含凭据）。 */
export interface ConversationSummaryItem {
  conversationId: string;
  title: string;
  summary: string;
  hasAnnotation: boolean;
  numSteps: number;
  isBlank: boolean;
  updatedAt?: string;
  /** 会话归属的真实项目 ID（取不到 / 不属于任何项目时缺省）。 */
  projectId?: string;
}

/** `ListConversations` 返回值。 */
export interface ListConversationsResult {
  ok: boolean;
  conversations: ConversationSummaryItem[];
  status: number;
  errorCode?: string;
}

/**
 * 调用 `product.v1.ConversationService/ListConversations` 拉取会话列表。
 *
 * 用于面板展示 Remote Control 已建未发言的空白会话供选择绑定。
 */
export async function listConversations(
  options?: ConversationServiceCallOptions & { pageSize?: number },
): Promise<ListConversationsResult> {
  const target = resolveCallTarget(options);
  if (!target) {
    return { ok: false, conversations: [], status: 0, errorCode: 'MISSING_ENV' };
  }
  const timeoutMs = normalizeTimeout(
    options?.timeoutMs,
    DEFAULT_LIST_CONVERSATIONS_TIMEOUT_MS,
  );
  const pageSize =
    typeof options?.pageSize === 'number' && Number.isFinite(options.pageSize) && options.pageSize > 0
      ? Math.min(Math.trunc(options.pageSize), 200)
      : 50;
  const response = await postConversationService(
    'ListConversations',
    { pageSize },
    target.address,
    target.csrfToken,
    timeoutMs,
  );
  if (!response.ok || !response.body) {
    return {
      ok: false,
      conversations: [],
      status: response.status,
      ...(response.errorCode ? { errorCode: response.errorCode } : {}),
    };
  }
  try {
    const parsed = JSON.parse(response.body) as Record<string, any>;
    const rawList: unknown[] = Array.isArray(parsed?.conversations)
      ? parsed.conversations
      : Array.isArray(parsed?.items)
        ? parsed.items
        : [];
    const conversations: ConversationSummaryItem[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, any>;
      const conversationId = String(rec.conversationId ?? rec.id ?? '').trim();
      if (!conversationId) continue;
      const annotated = String(rec?.annotations?.title ?? '').trim();
      const summary = String(rec?.state?.summary ?? rec?.summary ?? '').trim();
      const rawSteps = Number(
        rec?.numSteps ?? rec?.stepCount ?? rec?.state?.numSteps ?? rec?.state?.stepCount ?? 0,
      );
      const numSteps = Number.isFinite(rawSteps) && rawSteps >= 0 ? Math.trunc(rawSteps) : 0;
      const updatedAt = String(
        rec?.updatedAt ?? rec?.updateTime ?? rec?.state?.updatedAt ?? '',
      ).trim();
      const projectId = String(
        rec?.metadata?.projectId ?? rec?.metadata?.project_id ?? rec?.projectId ?? '',
      ).trim();
      conversations.push({
        conversationId,
        title: annotated || summary,
        summary,
        hasAnnotation: annotated.length > 0,
        numSteps,
        isBlank: numSteps === 0,
        ...(updatedAt ? { updatedAt } : {}),
        ...(projectId ? { projectId } : {}),
      });
    }
    return { ok: true, conversations, status: response.status };
  } catch {
    return { ok: false, conversations: [], status: response.status, errorCode: 'PARSE_ERROR' };
  }
}
