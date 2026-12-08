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
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline, { type Interface as ReadlineInterface } from 'node:readline';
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
} from './types.js';

/** 默认启动命令。 */
export const DEFAULT_ACP_COMMAND = 'agy';

/** 默认 app-data 目录名（隔离目录：与桌面版 agy 的登录态完全隔离）。 */
export const DEFAULT_ACP_APP_DATA_DIR = 'antigravity-tavern-acp';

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

/** 判断路径是否存在（任何异常一律视为不存在，绝不抛错）。 */
function pathExistsSafe(target: string): boolean {
  try {
    return fs.existsSync(target);
  } catch {
    return false;
  }
}

/**
 * 解析缺省 app-data 目录名（唯一真相源）。
 *
 * 判定（严格）：仅当「无头 CLI 目录里存在 agy 登录令牌文件」且「桌面隔离目录里
 * 不存在该令牌文件」时，才沿用 agy 自己的 antigravity-cli（只有无头 Linux 才会把
 * 令牌落盘）；其余一切情况（Windows / macOS 桌面端、两者都不存在、两者都存在、
 * 或仅隔离目录存在）一律返回 DEFAULT_ACP_APP_DATA_DIR。
 *
 * @param homeDir 用户主目录；为空或未传时回落到 os.homedir()。
 */
export function resolveDefaultAcpAppDataDirName(homeDir?: string): string {
  let home = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!home) {
    try {
      home = os.homedir();
    } catch {
      home = '';
    }
  }
  if (!home) return DEFAULT_ACP_APP_DATA_DIR;
  const cliToken = path.join(
    home,
    '.gemini',
    HEADLESS_CLI_APP_DATA_DIR,
    AGY_OAUTH_TOKEN_FILE_NAME,
  );
  const isolatedToken = path.join(
    home,
    '.gemini',
    DEFAULT_ACP_APP_DATA_DIR,
    AGY_OAUTH_TOKEN_FILE_NAME,
  );
  // 只探测文件是否存在：绝不读取、绝不打印任何令牌内容。
  if (pathExistsSafe(cliToken) && !pathExistsSafe(isolatedToken)) {
    return HEADLESS_CLI_APP_DATA_DIR;
  }
  return DEFAULT_ACP_APP_DATA_DIR;
}

/** 透传给子进程的隔离标记（宿主据此识别子进程来源）。 */
export const ACP_CHILD_ENV_FLAG = 'AGY_TAVERN_ACP_CHILD';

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
    this.options = options ?? {};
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
    // 显式传入非空 appDataDir 时严格原样使用；未传入时才探测缺省目录
    // （无头 Linux 沿用 agy 自己的 antigravity-cli，其余一律用隔离目录）。
    const explicitAppDataDir =
      typeof this.options.appDataDir === 'string' ? this.options.appDataDir.trim() : '';
    const appDataDir =
      explicitAppDataDir !== '' ? explicitAppDataDir : resolveDefaultAcpAppDataDirName();
    const args =
      Array.isArray(this.options.args) && this.options.args.length > 0
        ? this.options.args.map((item) => String(item))
        : [
            'acp',
            '--stdio',
            '--app-data-dir',
            appDataDir,
          ];
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string') env[key] = value;
    }
    for (const [key, value] of Object.entries(this.options.env ?? {})) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = String(value);
      }
    }
    env[ACP_CHILD_ENV_FLAG] = '1';

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd: this.options.cwd,
        env,
        windowsHide: this.options.windowsHide !== false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new AcpProtocolError(
        'ACP 子进程启动失败：' + describeErrorCode(error),
        'ACP_SPAWN_FAILED',
      );
    }

    // 登记为「本客户端真实 spawn 的子进程」：只有它们才允许触发进程树回收。
    this.spawnedChildren.add(child);
    this.child = child;
    this.attachChild(child);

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

    this.initialized = true;
    this.connectionEpoch += 1;
    this.log('info', 'ACP 子进程已就绪 epoch=' + String(this.connectionEpoch));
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
    const aggregated: AcpStreamCallbacks = {
      onThoughtDelta: (delta) => {
        if (settled || cancelled) return;
        // 空增量不算首字。
        if (typeof delta === 'string' && delta.length > 0) markFirstToken();
        thoughtText += delta;
        callbacks.onThoughtDelta?.(delta);
      },
      onContentDelta: (delta) => {
        if (settled || cancelled) return;
        if (typeof delta === 'string' && delta.length > 0) markFirstToken();
        chunkText += delta;
        callbacks.onContentDelta?.(delta);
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
      return {
        text: chunkText,
        thought: thoughtText,
        stopReason,
        usage: normalizeAcpUsageStats(record.usage),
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
const UPSTREAM_REASON_RE = new RegExp(
  '\\b(' +
    [
      'RESOURCE_EXHAUSTED',
      'QUOTA_EXHAUSTED',
      'RATE_LIMIT_EXCEEDED',
      'MODEL_CAPACITY_EXHAUSTED',
      'UNAUTHENTICATED',
      'AUTHENTICATION[\\s_-]*REQUIRED',
      'AUTH[\\s_-]*REQUIRED',
      'LOGIN[\\s_-]*REQUIRED',
      'TOKEN[\\s_-]*EXPIRED',
      'INVALID[\\s_-]*GRANT',
      'FORBIDDEN',
      'ACCOUNT[\\s_-]*SUSPENDED',
      'ACCOUNT[\\s_-]*DISABLED',
      'ACCOUNT[\\s_-]*RESTRICTED',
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
      for (const key of ['httpStatus', 'statusCode', 'status', 'reason', 'code', 'error', 'details', 'data', 'message']) {
        if (hasOwn(rec, key)) collect(rec[key], depth + 1);
      }
    }
  };
  collect(errorObj, 0);
  const haystack = pieces.join(' ');
  const httpMatch = UPSTREAM_HTTP_STATUS_RE.exec(haystack);
  const reasonMatch = UPSTREAM_REASON_RE.exec(haystack);
  const httpCode = (httpMatch ? httpMatch[1] : '') ?? '';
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
  if (Number(record.code) === -32000) return true;
  for (const key of ['data', 'error', 'details']) {
    const nested = record[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      if (Number((nested as Record<string, unknown>).code) === -32000) return true;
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
