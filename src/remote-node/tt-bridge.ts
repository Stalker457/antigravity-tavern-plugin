/**
 * TauriTavern（TT）远程节点桥接子系统。
 *
 * 设计要点：
 * 1. 凭据与重型 AcpModeController 分层懒初始化：未收到有效 `/tt/*` 请求时绝不创建
 *    `<dataDir>/tt-bridge` 目录、绝不启动额外 ACP 进程；
 * 2. 单进程共享 remote-node 的底层 `AcpTransport`：通过显式逻辑代际与完整
 *    `AcpTransport` 代理，使 ST `/node/v1/*` 与 TT `/tt/*` 共用同一个 ACP 子进程；
 * 3. TT 按客户端隔离工作区，仅旧客户端沿用 `<dataDir>/tt-bridge/acp-workspace`，ST 使用
 *    `<dataDir>/workspaces/<clientId>/acp-workspace`，共享 `<dataDir>/acp-agent-host`
 *    的 Agent 锁；
 * 4. 账号变更联动：清空会话加载标记、模型缓存与人类意图票据，并推进代际阻止迟到
 *    Promise 回写旧缓存。
 *
 * 依赖纯度：仅 node:* 与本地模块，零第三方依赖；绝不引入 secrets-writer / launcher /
 * hooks / st-server-plugin/index.ts。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  AcpProtocolError,
  AcpSessionManager,
  type AcpLogger,
  type AcpTransport,
} from '../acp-driver/index.js';
import type {
  AcpCreateSessionInput,
  AcpCreatedSession,
  AcpPromptResult,
  AcpResumeSessionInput,
  AcpSetModelInput,
  AcpStreamCallbacks,
} from '../acp-driver/index.js';
import { fetchAvailableAgyModels } from '../shared/agy-models.js';
import { writeJsonAtomicSync } from '../shared/atomic-fs.js';
import {
  AcpModeController,
  type AcpModeRequestLike,
} from '../st-server-plugin/acp-mode-controller.js';
import {
  HumanIntentGate,
  hasOpenAiToolDefinitions,
  type AcpFallbackModels,
  type AcpModelsPayload,
} from '../st-server-plugin/acp-handler.js';
import { clientDirectory, LEGACY_CLIENT, type TtOwner } from './tt-owners.js';
import { handleConsole, createTtLedger, type ConsoleRuntime } from './tt-console.js';
import type { AuthRateLimiter } from './auth-rate-limit.js';
import {
  createTtAuth,
  isTtClientId,
  secureTtTransport,
  rejectTt,
  resolveTtOrigins,
  sendTtJson,
  type TtRouteBucket,
} from './tt-auth.js';

export const TT_BRIDGE_DIR_NAME = 'tt-bridge';
export const TT_CREDENTIALS_FILE_NAME = 'tt-credentials.json';
export const TT_BRIDGE_LOCK_FILE_NAME = 'tt-bridge.lock';
export const TT_BRIDGE_MODEL = 'antigravity-gemini';
/**
 * 历史兼容占位模型名：过渡期继续在 `/tt/pair` 与 `/tt/v1/models` 保留，
 * 确保未升级的旧版 TauriTavern 扩展仍可与新版远端节点配对与探测；
 * 待旧版本存量清零后再移除。
 */
export const TT_LEGACY_BRIDGE_MODEL = 'antigravity-bridge';
export const TT_HUMAN_INTENT_TICKET_TTL_MS = 120_000;
export const TT_PROBE_CACHE_TTL_MS = 30_000;

const TOKEN_HEX64_RE = /^[a-f0-9]{64}$/;
const INSTANCE_ID_RE =
  /^(?:[a-f\d]{32,64}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
const PAIR_BODY_LIMIT = 4 * 1024;
const CHAT_BODY_LIMIT = 50 * 1024 * 1024;
const DEFAULT_BODY_LIMIT = 1024 * 1024;


const MAX_CLIENTS = 64;
const capabilities = { ttClientIsolation: true, ttConsole: true, usageDelta: true };

export interface TtBridgeCredentials {
  clients?: Record<string, { uiToken: string; createdAt: number; rotatedAt?: number }>;
  schemaVersion: 1;
  instanceId: string;
  uiToken: string;
  v1ApiKey: string;
  createdAt: number;
  rotatedAt?: number;
}

export function resolveTtBridgeDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), TT_BRIDGE_DIR_NAME);
}

export function readTtInstanceMetadata(dataDir: string): string | null {
  try {
    const dir = resolveTtBridgeDir(dataDir);
    const credFile = path.join(dir, TT_CREDENTIALS_FILE_NAME);
    if (!fs.existsSync(credFile)) {
      return null;
    }
    try {
      const cred = JSON.parse(fs.readFileSync(credFile, 'utf8')) as { instanceId?: unknown };
      if (typeof cred?.instanceId === 'string' && INSTANCE_ID_RE.test(cred.instanceId)) {
        return cred.instanceId;
      }
    } catch {
      // Fall back to public metadata only when credentials cannot be parsed here.
    }
    const file = path.join(dir, 'instance-meta.json');
    const { instanceId } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof instanceId === 'string' && INSTANCE_ID_RE.test(instanceId) ? instanceId : null;
  } catch {
    // First launch and older installations have no public metadata yet.
    return null;
  }
}

export function resolveTtCredentialsPath(dataDir: string): string {
  return path.join(resolveTtBridgeDir(dataDir), TT_CREDENTIALS_FILE_NAME);
}

function isValidToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_HEX64_RE.test(value);
}

function isIsolatedInstanceId(
  instanceId: string,
  secrets: readonly string[],
): boolean {
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    if (
      instanceId === secret ||
      instanceId.includes(secret) ||
      secret.includes(instanceId)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 严格校验 TT 凭据（三密钥互不相等 + instanceId 与三密钥隔离 + 64 位小写 hex + 稳定 instanceId）。
 */
export function validateTtBridgeCredentials(
  value: unknown,
  nodeSecret: string,
): TtBridgeCredentials {
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (
    !record ||
    record.schemaVersion !== 1 ||
    typeof record.instanceId !== 'string' ||
    !INSTANCE_ID_RE.test(record.instanceId) ||
    !isValidToken(record.uiToken) ||
    !isValidToken(record.v1ApiKey) ||
    record.uiToken === record.v1ApiKey ||
    record.uiToken === nodeSecret ||
    record.v1ApiKey === nodeSecret ||
    !isIsolatedInstanceId(record.instanceId, [nodeSecret, record.uiToken, record.v1ApiKey]) ||
    typeof record.createdAt !== 'number' ||
    !Number.isFinite(record.createdAt) ||
    (record.rotatedAt !== undefined &&
      (typeof record.rotatedAt !== 'number' || !Number.isFinite(record.rotatedAt)))
  ) {
    throw new Error('Invalid tt-credentials.json');
  }
  if (record.clients !== undefined) {
    if (!record.clients || typeof record.clients !== 'object' || Array.isArray(record.clients)
      || Object.keys(record.clients).length > MAX_CLIENTS) throw new Error('Invalid TT clients');
    const secrets = new Set([nodeSecret, record.uiToken, record.v1ApiKey]);
    for (const [id, client] of Object.entries(record.clients)) {
      if (!isTtClientId(id) || !isValidToken(client?.uiToken) || secrets.has(client.uiToken)
        || !isIsolatedInstanceId(record.instanceId, [client.uiToken])
        || !Number.isFinite(client.createdAt)
        || (client.rotatedAt !== undefined && !Number.isFinite(client.rotatedAt))) {
        throw new Error('Invalid TT client credential');
      }
      secrets.add(client.uiToken);
    }
  }
  return record as unknown as TtBridgeCredentials;
}

/**
 * 获取 `<dataDir>/tt-bridge` 目录独占锁（凭据与锁文件原子保护）。
 * 仅允许持有者释放自己的锁；死 PID 锁可安全恢复。
 */
export function acquireTtBridgeLock(dataDir: string): () => void {
  const dir = resolveTtBridgeDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, TT_BRIDGE_LOCK_FILE_NAME);
  const lockToken = randomUUID();
  const create = (): void =>
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, lockToken }), {
      flag: 'wx',
      mode: 0o600,
    });
  try {
    create();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
    const previous = fs.readFileSync(file, 'utf8');
    let pid: unknown;
    try {
      pid = (JSON.parse(previous) as { pid?: unknown } | null)?.pid;
    } catch {
      throw new Error('Invalid tt-bridge.lock');
    }
    if (!Number.isInteger(pid) || (pid as number) < 1 || (pid as number) > 0x7fffffff) {
      throw new Error('Invalid tt-bridge.lock');
    }
    try {
      process.kill(pid as number, 0);
      throw new Error('TT bridge directory locked by PID ' + String(pid));
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw probe;
      }
    }
    // Serialize contenders for this dead PID and re-read before unlinking.
    const guard = file + '.recover-' + String(pid);
    fs.writeFileSync(guard, lockToken, { flag: 'wx', mode: 0o600 });
    try {
      if (fs.readFileSync(file, 'utf8') !== previous) {
        throw new Error('TT bridge lock changed');
      }
      fs.unlinkSync(file);
      create();
    } finally {
      try {
        fs.unlinkSync(guard);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }
  }
  return () => {
    try {
      if (
        (JSON.parse(fs.readFileSync(file, 'utf8')) as { lockToken?: unknown } | null)
          ?.lockToken === lockToken
      ) {
        fs.unlinkSync(file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  };
}

function generateDistinctToken(excluded: readonly string[]): string {
  for (;;) {
    const token = randomBytes(32).toString('hex');
    if (!excluded.includes(token)) {
      return token;
    }
  }
}

/**
 * 读取或新建/轮换凭据文件（调用方应已持有目录锁；自动创建 tt-bridge 目录）。
 * 仅在文件 ENOENT 时新建；任何损坏文件直接抛错，绝不覆盖。
 */
export function readOrCreateTtBridgeCredentials(
  dataDir: string,
  nodeSecret: string,
  options: { rotate?: boolean; now?: () => number } = {},
): TtBridgeCredentials {
  const dir = resolveTtBridgeDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, TT_CREDENTIALS_FILE_NAME);
  const writeMetadata = (instanceId: string) =>
    writeJsonAtomicSync(path.join(dir, 'instance-meta.json'), { instanceId }, { mode: 0o600 });
  const now = options.now ?? (() => Date.now());
  let existing: TtBridgeCredentials | null = null;
  let raw = '';
  let exists = false;
  try {
    raw = fs.readFileSync(file, 'utf8');
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Invalid or unreadable tt-credentials.json');
    }
  }
  if (exists) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Invalid or unreadable tt-credentials.json');
    }
    existing = validateTtBridgeCredentials(parsed, nodeSecret);
    if (options.rotate !== true) {
      writeMetadata(existing.instanceId);
      return existing;
    }
  }

  const createdAt = existing ? existing.createdAt : now();
  if (!Number.isFinite(createdAt)) {
    throw new Error('Invalid tt-credentials.json');
  }
  const excluded = [nodeSecret, ...(existing ? [existing.uiToken, existing.v1ApiKey,
    ...Object.values(existing.clients ?? {}).map(c => c.uiToken)] : [])];
  const uiToken = generateDistinctToken(excluded);
  excluded.push(uiToken);
  const v1ApiKey = generateDistinctToken(excluded);
  const next: TtBridgeCredentials = {
    schemaVersion: 1,
    instanceId: existing ? existing.instanceId : randomUUID(),
    uiToken,
    v1ApiKey,
    createdAt,
    ...(existing ? { rotatedAt: now() } : {}),
  };
  validateTtBridgeCredentials(next, nodeSecret);
  writeJsonAtomicSync(file, next, { mode: 0o600 });
  writeMetadata(next.instanceId);
  return next;
}

/** 显式带目录锁轮换凭据（CLI `--rotate-tt-tokens` 使用）。 */
export function rotateTtBridgeCredentials(
  dataDir: string,
  nodeSecret: string,
  options: { now?: () => number } = {},
): TtBridgeCredentials {
  const release = acquireTtBridgeLock(dataDir);
  try {
    return readOrCreateTtBridgeCredentials(dataDir, nodeSecret, {
      rotate: true,
      ...(options.now ? { now: options.now } : {}),
    });
  } finally {
    release();
  }
}

export interface TtBridgeHost {
  dataDir: string;
  nodeSecret: string;
  pluginVersion: string;
  logger: AcpLogger;
  now: () => number;
  env: NodeJS.ProcessEnv;
  agentHostDir: string;
  mainRateLimiter?: AuthRateLimiter;
  getTransportGeneration(): number;
  ensureTransportConnected(): Promise<AcpTransport>;
  getActiveTransport(): AcpTransport | null;
  claimSessionOwner(sessionId: string, owner: TtOwner): void;
  assertSessionOwner(sessionId: string, owner: TtOwner): void;
  prepareSessions(clientId: string): void;
  resolveSession(key: string): string | undefined;
  /** Stable snapshot identity until persisted or live ownership changes. */
  ownedSessions(clientId: string): readonly string[];
  acpAppDataDir: string;
  maxRuntimes: number;
  accountSnapshot(): Record<string, unknown>;
  manage(route: string, res: ServerResponse, body: unknown): Promise<void>;
  pinTtSession?(sessionId: string): () => void;
  isAdmissionBlocked(): boolean;
  beginTtTurn(): () => Promise<void>;
  beginTtOperation(): () => Promise<void>;
  isTtAuthRequired(): Promise<boolean>;
  notifyTtAuthInvalidated(): void;
  probeAgyStatus(): Promise<{
    agyVersion: string;
    acpAvailable: boolean;
    versionProbeFailed?: boolean;
  }>;
  probeCacheTtlMs?: number;
  fallbackModels?: () => Promise<AcpFallbackModels>;
}

export interface TtBridge {
  handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void>;
  notifyAccountReset(): void;
  dispose(): Promise<void>;
}

/**
 * 单进程共享 `AcpTransport` 代理：显式实现完整契约，逻辑连接代际由 remote-node
 * 维护；cancel / closeSession 在当前无活跃底层 transport 时直接空操作，绝不拉起
 * 新 AcpClient；dispose 为空操作（底层释放由 remote-node 托管）。
 */
class SharedTtTransport implements AcpTransport {
  public constructor(private readonly host: TtBridgeHost, private readonly owner: TtOwner) {}

  public isConnected(): boolean {
    const raw = this.host.getActiveTransport();
    return raw ? raw.isConnected() : false;
  }

  public getConnectionEpoch(): number {
    return this.host.getTransportGeneration();
  }

  public async ensureConnected(): Promise<void> {
    await this.host.ensureTransportConnected();
  }

  private pinSession(sessionId: string): () => void {
    return this.host.pinTtSession ? this.host.pinTtSession(sessionId) : () => {};
  }

  public async createSession(input: AcpCreateSessionInput): Promise<AcpCreatedSession> {
    const raw = await this.host.ensureTransportConnected();
    const created = await raw.createSession(input);
    const unpin = this.pinSession(created.sessionId);
    try {
      this.host.claimSessionOwner(created.sessionId, this.owner);
      return created;
    } finally {
      unpin();
    }
  }

  public async resumeSession(input: AcpResumeSessionInput): Promise<AcpCreatedSession> {
    const unpin = this.pinSession(input.sessionId);
    try {
      this.host.assertSessionOwner(input.sessionId, this.owner);
      const raw = await this.host.ensureTransportConnected();
      this.host.assertSessionOwner(input.sessionId, this.owner);
      const resumed = await raw.resumeSession(input);
      const unpinResumed =
        resumed.sessionId !== input.sessionId ? this.pinSession(resumed.sessionId) : () => {};
      try {
        this.host.claimSessionOwner(resumed.sessionId, this.owner);
        return resumed;
      } finally {
        unpinResumed();
      }
    } finally {
      unpin();
    }
  }

  public async setModel(input: AcpSetModelInput): Promise<void> {
    const unpin = this.pinSession(input.sessionId);
    try {
      this.host.assertSessionOwner(input.sessionId, this.owner);
      const raw = await this.host.ensureTransportConnected();
      this.host.assertSessionOwner(input.sessionId, this.owner);
      await raw.setModel(input);
    } finally {
      unpin();
    }
  }

  public async prompt(
    sessionId: string,
    text: string,
    callbacks?: AcpStreamCallbacks,
    abortSignal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    const unpin = this.pinSession(sessionId);
    try {
      this.host.assertSessionOwner(sessionId, this.owner);
      this.host.claimSessionOwner(sessionId, this.owner);
      const raw = await this.host.ensureTransportConnected();
      this.host.assertSessionOwner(sessionId, this.owner);
      return await raw.prompt(sessionId, text, callbacks, abortSignal);
    } finally {
      unpin();
    }
  }

  public cancel(sessionId: string): void {
    this.host.assertSessionOwner(sessionId, this.owner);
    const raw = this.host.getActiveTransport();
    if (!raw || !raw.isConnected()) {
      return;
    }
    raw.cancel(sessionId);
  }

  public async closeSession(sessionId: string): Promise<void> {
    const unpin = this.pinSession(sessionId);
    try {
      this.host.assertSessionOwner(sessionId, this.owner);
      const raw = this.host.getActiveTransport();
      if (!raw || !raw.isConnected()) {
        return;
      }
      await raw.closeSession(sessionId);
    } finally {
      unpin();
    }
  }

  public async listSessions(cwd?: string): Promise<unknown> {
    const raw = await this.host.ensureTransportConnected();
    const response = await raw.listSessions(cwd);
    const visible = (row: unknown) => {
      const id = (row as { sessionId?: unknown })?.sessionId;
      if (typeof id !== 'string') return false;
      try { this.host.assertSessionOwner(id, this.owner); return true; } catch { return false; }
    };
    if (Array.isArray(response)) return response.filter(visible);
    const sessions = (response as { sessions?: unknown })?.sessions;
    return { sessions: Array.isArray(sessions) ? sessions.filter(visible) : [] };
  }

  public async dispose(): Promise<void> {
    // Owned by remote-node; TT must never dispose the shared ACP client.
  }
}

async function readTtBody(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<Record<string, unknown> | null> {
  const limit =
    pathname === '/tt/pair'
      ? PAIR_BODY_LIMIT
      : pathname === '/tt/v1/chat/completions'
        ? CHAT_BODY_LIMIT
        : pathname === '/tt/ui/config/apply' || pathname.startsWith('/tt/ui/prompt-layers')
          ? 4 * 1024 * 1024 : DEFAULT_BODY_LIMIT;

  const overflow = (): null => {
    req.resume();
    if (pathname === '/tt/v1/chat/completions') {
      sendTtJson(res, 413, {
        error: {
          message: 'Request body too large',
          type: 'invalid_request_error',
          code: 'payload_too_large',
        },
      });
    } else {
      rejectTt(res, 413, 'payload_too_large');
    }
    return null;
  };

  const lengthHeader = req.headers['content-length'];
  if (lengthHeader !== undefined) {
    const length = Number(Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader);
    if (Number.isFinite(length) && length > limit) {
      return overflow();
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    // Keep the socket writable on early overflow so chunked uploads also receive 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > limit) {
        return overflow();
      }
      chunks.push(buf);
    }
  } catch {
    rejectTt(res, 400, 'invalid_request');
    return null;
  }

  const raw = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to invalid_json.
  }
  rejectTt(res, 400, 'invalid_json');
  return null;
}

function buildAcpRequest(
  req: IncomingMessage,
  body: Record<string, unknown> | undefined,
  url: string,
): AcpModeRequestLike {
  return {
    body,
    headers: req.headers,
    url,
    socket: req.socket,
    on: (event: string, listener: () => void) => req.on(event as never, listener as never),
    removeListener: (event: string, listener: () => void) =>
      req.removeListener(event as never, listener as never),
  } as unknown as AcpModeRequestLike;
}

interface TtRuntime extends ConsoleRuntime {
  readonly usageHighWatermark: number;
  lastUsedAt: number;
  activeTurns: number;
  activeOperations: number;
  pendingTickets: number;
  initializing: boolean;
  disposing: boolean;
  accountEpoch: number;
  manager: AcpSessionManager;
  controller: AcpModeController;
  gate: HumanIntentGate;
}

/**
 * 包装传给 ACP 控制器的 `res`：完整透传原生 ServerResponse 与事件监听
 * （尤其是 `on('close')`），但把控制器写出的 HTTP 401 改写为 503，并联动
 * 触发 TT 账号失效清理。已开始的 200 SSE 流原样透传。
 */
function createTtAuthAwareResponse(
  nativeRes: ServerResponse,
  onAuthInvalidated: () => void,
): ServerResponse {
  let invalidated = false;
  const invalidateOnce = (): void => {
    if (invalidated) {
      return;
    }
    invalidated = true;
    try {
      onAuthInvalidated();
    } catch {
      // Best-effort account invalidation.
    }
  };
  const markAuthRequiredResponse = (): void => {
    invalidateOnce();
    try {
      nativeRes.setHeader('Cache-Control', 'no-store');
    } catch {
      // Headers may already be committed on an edge-case socket; ignore.
    }
  };
  const writeHead = (...args: unknown[]): unknown => {
    if (typeof args[0] === 'number' && args[0] === 401 && !nativeRes.headersSent) {
      args[0] = 503;
      markAuthRequiredResponse();
    }
    return (nativeRes as unknown as { writeHead: (...a: unknown[]) => unknown }).writeHead.apply(
      nativeRes,
      args,
    );
  };
  const write = (...args: unknown[]): boolean =>
    (nativeRes as unknown as { write: (...a: unknown[]) => boolean }).write.apply(
      nativeRes,
      args,
    );
  const end = (...args: unknown[]): unknown =>
    (nativeRes as unknown as { end: (...a: unknown[]) => unknown }).end.apply(
      nativeRes,
      args,
    );
  const flushHeaders = (...args: unknown[]): void => {
    const fn = (nativeRes as unknown as { flushHeaders?: (...a: unknown[]) => void })
      .flushHeaders;
    fn?.apply(nativeRes, args);
  };
  const setHeader = (name: string, value: number | string | readonly string[]): unknown =>
    nativeRes.setHeader(name, value);
  const getHeader = (name: string): unknown => nativeRes.getHeader(name);
  const removeHeader = (name: string): void => nativeRes.removeHeader(name);

  return new Proxy(Object.create(null) as ServerResponse, {
    get(_target, prop) {
      if (prop === 'statusCode') {
        return nativeRes.statusCode;
      }
      if (prop === 'writeHead') {
        return writeHead;
      }
      if (prop === 'write') {
        return write;
      }
      if (prop === 'end') {
        return end;
      }
      if (prop === 'flushHeaders') {
        return flushHeaders;
      }
      if (prop === 'setHeader') {
        return setHeader;
      }
      if (prop === 'getHeader') {
        return getHeader;
      }
      if (prop === 'removeHeader') {
        return removeHeader;
      }
      const value = Reflect.get(nativeRes, prop, nativeRes);
      return typeof value === 'function' ? value.bind(nativeRes) : value;
    },
    set(_target, prop, value) {
      if (prop === 'statusCode') {
        let next = typeof value === 'number' ? value : Number(value);
        if (next === 401 && !nativeRes.headersSent) {
          next = 503;
          markAuthRequiredResponse();
        }
        if (Number.isFinite(next)) {
          nativeRes.statusCode = next;
        }
        return true;
      }
      return Reflect.set(nativeRes, prop, value, nativeRes);
    },
    has(_target, prop) {
      return prop in nativeRes;
    },
  });
}

interface ProbeResult {
  agyVersion: string;
  acpAvailable: boolean;
}

export function createTtBridge(host: TtBridgeHost): TtBridge {
  const ttDataDir = resolveTtBridgeDir(host.dataDir);
  const auth = createTtAuth({
    origins: () => resolveTtOrigins(host.env),
    now: host.now,
    ...(host.mainRateLimiter ? { mainRateLimiter: host.mainRateLimiter } : {}),
  });
  const createdAtSec = Math.floor(Date.now() / 1000);

  let credentials: TtBridgeCredentials | null = null;
  let credentialsInit: Promise<TtBridgeCredentials> | null = null;
  let lockRelease: (() => void) | null = null;

  const runtimes = new Map<string, TtRuntime>();
  // Only retain per-chat scheduling state. Controllers, transports and traces
  // must remain collectible. Keep access to ST's private collections local.
  const snapshotSchedules = (c: AcpModeController) => {
    const store = c.getPromptLayersStore();
    return {
      once: new Map(c.engine['forceKeepAliveOnceByChat']),
      manual: new Set(store?.['pendingManualChats']),
      turns: new Map(store?.['tailTurnsByChat']),
    };
  };
  const schedules = new Map<string, ReturnType<typeof snapshotSchedules>>();
  const clientEpochs = new Map<string, number>();
  const tickets = new Map<string, { clientId: string; expiresAt: number }>();
  const maxRuntimes = Number.isSafeInteger(host.maxRuntimes) && host.maxRuntimes > 0
    ? host.maxRuntimes : 8;

  let disposed = false;
  let accountGeneration = 0;
  let cachedModels: AcpFallbackModels | undefined;
  let pendingModels: Promise<AcpFallbackModels> | undefined;

  let probeInFlight: Promise<ProbeResult> | null = null;
  let probeCache: { result: ProbeResult; at: number } | null = null;
  const probeCacheTtlMs =
    typeof host.probeCacheTtlMs === 'number' && Number.isFinite(host.probeCacheTtlMs)
      ? Math.max(0, Math.trunc(host.probeCacheTtlMs))
      : TT_PROBE_CACHE_TTL_MS;

  const probeStatus = (): Promise<ProbeResult> => {
    if (probeCache && host.now() - probeCache.at < probeCacheTtlMs) {
      return Promise.resolve(probeCache.result);
    }
    if (!probeInFlight) {
      const task = Promise.resolve()
        .then(() => host.probeAgyStatus())
        .then((value) => ({
          agyVersion: typeof value?.agyVersion === 'string' ? value.agyVersion : '',
          acpAvailable: value?.acpAvailable === true,
          versionProbeFailed: value?.versionProbeFailed === true,
        }))
        .catch(() => ({
          agyVersion: '',
          acpAvailable: false,
          versionProbeFailed: true,
        }))
        .then((raw): ProbeResult => {
          const result: ProbeResult = {
            agyVersion: raw.agyVersion,
            acpAvailable: raw.acpAvailable,
          };
          if (result.acpAvailable && !raw.versionProbeFailed && probeInFlight === task) {
            probeCache = { result, at: host.now() };
          }
          return result;
        })
        .finally(() => {
          if (probeInFlight === task) {
            probeInFlight = null;
          }
        });
      probeInFlight = task;
    }
    return probeInFlight;
  };

  const ensureCredentials = (): Promise<TtBridgeCredentials> => {
    if (credentials) {
      return Promise.resolve(credentials);
    }
    if (disposed) {
      return Promise.reject(new Error('TT bridge disposed'));
    }
    if (!credentialsInit) {
      const task = Promise.resolve().then((): TtBridgeCredentials => {
        if (disposed) {
          throw new Error('TT bridge disposed');
        }
        const release = acquireTtBridgeLock(host.dataDir);
        try {
          if (disposed) {
            throw new Error('TT bridge disposed');
          }
          const loaded = readOrCreateTtBridgeCredentials(host.dataDir, host.nodeSecret, {
            rotate: false,
            now: host.now,
          });
          lockRelease = release;
          credentials = loaded;
          return loaded;
        } catch (error) {
          try {
            release();
          } catch {
            // Best-effort lock cleanup.
          }
          throw error;
        }
      });
      credentialsInit = task;
      void task.then(
        () => {
          if (credentialsInit === task) {
            credentialsInit = null;
          }
        },
        () => {
          if (credentialsInit === task) {
            credentialsInit = null;
          }
        },
      );
    }
    return credentialsInit;
  };

  const dropTicket = (token: string) => {
    const route = tickets.get(token);
    if (!route) return;
    tickets.delete(token);
    const rt = runtimes.get(route.clientId);
    if (rt) rt.pendingTickets--;
  };

  const expireTickets = () => {
    const now = host.now();
    for (const [token, route] of tickets) if (route.expiresAt <= now) dropTicket(token);
  };

  const resetRuntime = (rt: TtRuntime) => {
    rt.manager.clearRuntimeState();
    rt.manager.clearAvailableModels();
    rt.gate.reset();
    rt.pendingTickets = 0;
    rt.controller.clearAccountRuntimeState();
    rt.accountEpoch = accountGeneration;
    clientEpochs.set(rt.clientId, accountGeneration);
  };

  // Construction and acquisition are synchronous. A disposing slot remains
  // reserved until the manager releases its resources.
  const acquireRuntime = async (clientId: string): Promise<TtRuntime | null> => {
    expireTickets();
    if (disposed) return null;
    let rt = runtimes.get(clientId);
    if (rt?.disposing || rt?.initializing) return null;
    if (!rt && runtimes.size >= maxRuntimes) {
      const idle = [...runtimes.values()].filter(r => !r.activeTurns && !r.activeOperations &&
        !r.pendingTickets && !r.configApplying && !r.initializing && !r.disposing)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (!idle) return null;
      idle.disposing = true;
      const saved = snapshotSchedules(idle.controller);
      if (saved.once.size || saved.manual.size || saved.turns.size) schedules.set(idle.clientId, saved);
      try { await idle.controller.dispose(); } finally { runtimes.delete(idle.clientId); }
      return acquireRuntime(clientId);
    }
    if (!rt) {
      const dataDir = clientDirectory(ttDataDir, clientId);
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      try {
        host.prepareSessions(clientId);
      } catch {
        throw new AcpProtocolError('TT session store unavailable', 'TT_OWNERSHIP_UNAVAILABLE');
      }
      // The engine races this promise against its HTTP timeout. Hold a separate
      // lease until the transport itself settles, including late failures.
      class TtSessionManager extends AcpSessionManager {
        override async getAvailableModels(forceRefresh = false) {
          const runtime = runtimes.get(clientId)!;
          const end = host.beginTtOperation();
          runtime.activeOperations++;
          try {
            return await super.getAvailableModels(forceRefresh);
          } finally {
            runtime.activeOperations--;
            await end();
          }
        }
      }
      const manager = new TtSessionManager({
        dataDir, client: new SharedTtTransport(host, { kind: 'tt', clientId }),
        clientOptions: { cwd: host.agentHostDir }, logger: host.logger,
      });
      const gate = new HumanIntentGate({ ticketTtlMs: TT_HUMAN_INTENT_TICKET_TTL_MS, now: host.now });
      const ledger = createTtLedger(dataDir, message => host.logger('warn', message));
      const controller = new AcpModeController({
        usageLedger: ledger.usageLedger,
        pluginDataDir: dataDir, manager, humanIntentGate: gate,
        acpAppDataDir: host.acpAppDataDir,
        nodeRegistry: null, nodeRouter: null,
        canRestartService: () => false, canCreateConversation: () => false,
        onAuthInvalidated: () => host.notifyTtAuthInvalidated(), logger: host.logger,
      });
      const saved = schedules.get(clientId);
      if (saved) {
        const store = controller.getPromptLayersStore();
        saved.once.forEach((kind, key) => controller.engine['forceKeepAliveOnceByChat'].set(key, kind));
        saved.manual.forEach(key => store?.['pendingManualChats'].add(key));
        saved.turns.forEach((count, key) => store?.['tailTurnsByChat'].set(key, count));
        schedules.delete(clientId);
      }
      rt = {
        clientId, manager, gate, controller, runtimeGeneration: randomUUID(),
        get ledgerEpoch() { return ledger.epoch; },
        get usageHighWatermark() { return ledger.highWatermark; },
        appliedConfigRevision: null,
        lastUsedAt: host.now(), activeTurns: 0, activeOperations: 0, pendingTickets: 0,
        configApplying: false, initializing: false, disposing: false, accountEpoch: clientEpochs.get(clientId) ?? 0,
      };
    }
    if (rt.accountEpoch !== accountGeneration) resetRuntime(rt);
    rt.lastUsedAt = host.now();
    rt.activeOperations++;
    runtimes.delete(clientId);
    runtimes.set(clientId, rt);
    return rt;
  };

  const baseInfo = (creds: TtBridgeCredentials, probe: ProbeResult) => ({
    ok: true as const,
    capabilities,
    protocolVersion: 1 as const,
    instanceId: creds.instanceId,
    pluginVersion: host.pluginVersion,
    agyVersion: probe.agyVersion,
  });

  const sendAuthRequired = (res: ServerResponse, statusCode: number): void => {
    sendTtJson(res, statusCode, { ok: false, error: 'acp_auth_required' });
  };

  const sendAdmissionBusy = (res: ServerResponse): void => {
    sendTtJson(res, 409, { ok: false, error: 'acp_busy' });
  };

  const wrapControllerResponse = (res: ServerResponse): ServerResponse =>
    createTtAuthAwareResponse(res, () => host.notifyTtAuthInvalidated());

  const handleUiStatus = async (
    req: IncomingMessage,
    res: ServerResponse,
    runtimeRef: TtRuntime,
    creds: TtBridgeCredentials,
  ): Promise<void> => {
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    const queryIndex = (req.url ?? '').indexOf('?');
    const params = new URLSearchParams(
      queryIndex >= 0 ? (req.url ?? '').slice(queryIndex + 1) : '',
    );
    const probe = await probeStatus();
    const activeChatKey = runtimeRef.controller.getActiveChatKey();
    const status = runtimeRef.controller.buildStatusPayload(
      params.get('chatKey') || activeChatKey,
    );
    sendTtJson(res, 200, {
      ...baseInfo(creds, probe),
      mode: 'remote-node',
      engineMode: 'acp',
      activeChatKey,
      ...host.accountSnapshot(),
      runtimeGeneration: runtimeRef.runtimeGeneration,
      ledgerEpoch: runtimeRef.ledgerEpoch,
      usageHighWatermark: runtimeRef.usageHighWatermark,
      appliedConfigRevision: runtimeRef.appliedConfigRevision,
      contextUsage: status.contextUsage,
      cacheFreshness: status.cacheFreshness,
      sessionTurnCount: status.sessionTurnCount,
      acpSessionPolicy: status.acpSessionPolicy,
      acpAutoCleanOnDirty: status.acpAutoCleanOnDirty,
      acpAutoRefresh: status.acpAutoRefresh,
      acpKeepAlive: status.acpKeepAlive,
      compatAssistantPrefill: status.compatAssistantPrefill,
      keepAlivePendingOnce: status.keepAlivePendingOnce,
      acpConnected: status.acpConnected,
      acpSessionId: status.acpSessionId,
      selectedModel: status.selectedModel,
      busy: status.busy,
      acpAvailable: probe.acpAvailable,
      lastTurnError: runtimeRef.controller.getLastTurnError(),
    });
  };

  const handleUiModels = async (
    req: IncomingMessage,
    res: ServerResponse,
    runtimeRef: TtRuntime,
  ): Promise<void> => {
    const generation = accountGeneration;
    const authRequired = await host.isTtAuthRequired();
    if (authRequired) {
      const selectedModel = runtimeRef.manager.getSelectedModel();
      sendTtJson(res, 200, {
        ok: false,
        available: false,
        models: [],
        selectedModel,
        staleSelectedModel: false,
        fetchedAt: host.now(),
        error: 'acp_auth_required',
        engineMode: 'acp',
      });
      return;
    }
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    const queryIndex = (req.url ?? '').indexOf('?');
    const params = new URLSearchParams(
      queryIndex >= 0 ? (req.url ?? '').slice(queryIndex + 1) : '',
    );
    if (!params.has('refresh') && !cachedModels) {
      params.set('refresh', '1');
    }
    const acpReq = buildAcpRequest(
      req,
      undefined,
      '/tt/ui/models?' + params.toString(),
    );
    const end = host.beginTtOperation();
    let result: AcpModelsPayload | null = null;
    try {
      result = await runtimeRef.controller.handleListModels(
        acpReq,
        wrapControllerResponse(res),
        async (): Promise<AcpFallbackModels | null> => {
          if (generation !== accountGeneration) {
            return null;
          }
          if (cachedModels && !['1', 'true'].includes(params.get('refresh') ?? '')) {
            return cachedModels;
          }
          if (!pendingModels) {
            const pendingGeneration = generation;
            const fallback = host.fallbackModels ?? fetchAvailableAgyModels;
            let task!: Promise<AcpFallbackModels>;
            task = Promise.resolve()
              .then(() => fallback())
              .catch(() => null)
              .then((value): AcpFallbackModels => {
                if (value && Array.isArray(value.models) && value.models.length > 0) {
                  return value;
                }
                return {
                  ok: false,
                  available: false,
                  models: [],
                  error: value?.error || 'models_unavailable',
                };
              })
              .finally(() => {
                if (pendingGeneration === accountGeneration && pendingModels === task) {
                  pendingModels = undefined;
                }
              });
            pendingModels = task;
          }
          return pendingModels;
        },
      );
    } finally {
      await end();
    }
    if (generation === accountGeneration && result) {
      cachedModels = result.models.length > 0
        ? { ok: true, available: true, models: result.models } : undefined;
    }
  };

  const handleUiModel = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
    runtimeRef: TtRuntime,
  ): Promise<void> => {
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    const end = host.beginTtOperation();
    try {
      runtimeRef.controller.handleSetModel(
        buildAcpRequest(req, body, req.url ?? '/tt/ui/model'),
        wrapControllerResponse(res),
      );
    } finally {
      await end();
    }
  };

  const handleUiActiveChat = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
    runtimeRef: TtRuntime,
  ): Promise<void> => {
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    runtimeRef.controller.handleActiveChat(
      buildAcpRequest(req, body, req.url ?? '/tt/ui/active-chat'),
      wrapControllerResponse(res),
    );
  };

  const handleUiHumanIntent = async (
    res: ServerResponse,
    body: Record<string, unknown>,
    runtimeRef: TtRuntime,
  ): Promise<void> => {
    const generation = accountGeneration;
    const authRequired = await host.isTtAuthRequired();
    if (authRequired) return sendAuthRequired(res, 503);
    if (generation !== accountGeneration || host.isAdmissionBlocked()) return sendAdmissionBusy(res);
    expireTickets();
    const result = runtimeRef.controller.engine.handleHumanIntent(body);
    if (result.ticketToken && result.ticket) {
      if (runtimeRef.pendingTickets >= 64) {
        for (const [key, route] of tickets) {
          if (route.clientId === runtimeRef.clientId) { dropTicket(key); break; }
        }
      }
      tickets.set(result.ticketToken, { clientId: runtimeRef.clientId, expiresAt: result.ticket.expiresAt });
      runtimeRef.pendingTickets++;
    }
    sendTtJson(res, 200, {
      ...result,
      runtimeGeneration: runtimeRef.runtimeGeneration,
      turnErrorSeq: runtimeRef.controller.getLastTurnErrorSeq(),
    });
  };

  const handleUiFreshSession = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
    runtimeRef: TtRuntime,
  ): Promise<void> => {
    if (typeof body.chatKey !== 'string' || !body.chatKey.trim()) {
      rejectTt(res, 400, 'missing_chat_key');
      return;
    }
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    const end = host.beginTtOperation();
    try {
      await runtimeRef.controller.handleFreshSession(
        buildAcpRequest(req, body, req.url ?? '/tt/ui/fresh-session'),
        wrapControllerResponse(res),
      );
    } finally {
      await end();
    }
  };

  const handleV1Chat = async (
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
  ): Promise<void> => {
    const authRequired = await host.isTtAuthRequired();
    if (authRequired) {
      sendAuthRequired(res, 503);
      return;
    }
    if (host.isAdmissionBlocked()) {
      sendAdmissionBusy(res);
      return;
    }
    expireTickets();
    const token = req.headers['x-agy-turn-ticket'];
    const route = typeof token === 'string' ? tickets.get(token) : undefined;
    const header = req.headers['x-agy-client-id'];
    const runtimeRef = route && runtimes.get(route.clientId);
    if (!runtimeRef || typeof token !== 'string' || (header !== undefined && header !== runtimeRef.clientId)) {
      sendTtJson(res, 403, { error: { message: 'Missing or invalid turn ticket',
        type: 'forbidden', code: 'invalid_turn_ticket' } });
      return;
    }
    if (runtimeRef.configApplying) return sendAdmissionBusy(res);
    // The engine rejects tool definitions before consuming its gate ticket.
    if (!hasOpenAiToolDefinitions(body)) dropTicket(token);
    runtimeRef.activeTurns++;
    runtimeRef.lastUsedAt = host.now();
    runtimes.delete(runtimeRef.clientId);
    runtimes.set(runtimeRef.clientId, runtimeRef);
    const end = host.beginTtTurn();
    try {
      await runtimeRef.controller.handleChatCompletions(
        buildAcpRequest(req, body, req.url ?? '/tt/v1/chat/completions'),
        wrapControllerResponse(res),
      );
    } finally {
      runtimeRef.activeTurns--;
      await end();
    }
  };

  const dispatch = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    const context = auth.authorize(req, res, pathname);
    if (!context) {
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    if (context.bucket === 'health') {
      const creds = await ensureCredentials();
      const probe = await probeStatus();
      sendTtJson(res, 200, {
        ...baseInfo(creds, probe),
        mode: 'remote-node',
        engineMode: 'acp',
        acpAvailable: probe.acpAvailable,
      });
      return;
    }
    if (context.bucket === 'pair') {
      if (!auth.verifyBearer(req, res, context, host.nodeSecret)) {
        return;
      }
      const body = await readTtBody(req, res, pathname);
      if (!body) {
        return;
      }
      const header = req.headers['x-agy-client-id'];
      if ('clientId' in body && (!isTtClientId(body.clientId) ||
        (header !== undefined && body.clientId !== header))) {
        rejectTt(res, 400, 'invalid_client_id');
        return;
      }
      const id = body.clientId ?? header;
      const creds = await ensureCredentials();
      let uiToken = creds.uiToken;
      if (isTtClientId(id)) {
        const clients = creds.clients ?? {};
        if (!clients[id]) {
          if (Object.keys(clients).length >= MAX_CLIENTS) {
            rejectTt(res, 409, 'tt_client_limit');
            return;
          }
          const token = generateDistinctToken([host.nodeSecret, creds.uiToken, creds.v1ApiKey,
            ...Object.values(clients).map(c => c.uiToken)]);
          const next = { ...clients, [id]: { uiToken: token, createdAt: host.now() } };
          const updated = validateTtBridgeCredentials({ ...creds, clients: next }, host.nodeSecret);
          writeJsonAtomicSync(resolveTtCredentialsPath(host.dataDir), updated, { mode: 0o600 });
          creds.clients = next;
        }
        uiToken = creds.clients![id]!.uiToken;
      }
      const probe = await probeStatus();
      sendTtJson(
        res,
        200,
        {
          ...baseInfo(creds, probe),
          uiToken,
          ...(id ? { clientId: id } : {}),
          v1ApiKey: creds.v1ApiKey,
          v1Path: '/tt/v1',
          // 过渡期兼容：继续返回 TT_LEGACY_BRIDGE_MODEL，避免未升级的旧版 TT 前端配对校验失败；
          // 新版 TT 前端同时接受 TT_BRIDGE_MODEL 与 TT_LEGACY_BRIDGE_MODEL，并统一写入 TT_BRIDGE_MODEL。
          bridgeModel: TT_LEGACY_BRIDGE_MODEL,
        },
        { 'Cache-Control': 'no-store' },
      );
      return;
    }

    // UI / V1: verify credentials before revealing controller state. On a fresh
    // dataDir without provisioned credentials, no token can be valid yet; fail
    // closed at auth without creating <dataDir>/tt-bridge as a side effect.
    let creds: TtBridgeCredentials | null = null;
    if (credentials) {
      creds = credentials;
    } else if (fs.existsSync(resolveTtCredentialsPath(host.dataDir))) {
      creds = await ensureCredentials();
    }
    if (!creds) {
      auth.verifyBearer(req, res, context, '');
      return;
    }
    const header = req.headers['x-agy-client-id'];
    const clientId = isTtClientId(header) ? header : LEGACY_CLIENT;
    const expectedKey = context.bucket === 'v1' ? creds.v1ApiKey :
      clientId === LEGACY_CLIENT ? creds.uiToken : creds.clients?.[clientId]?.uiToken ?? '';
    if (!auth.verifyBearer(req, res, context, expectedKey)) {
      return;
    }
    const route = pathname.slice('/tt/ui/'.length);
    if ([
      'auth/start', 'auth/submit', 'auth/logout', 'auth/cancel',
      'auth/refresh-account', 'auth/reconnect', 'quota/refresh',
      'update/check', 'update', 'agy/upgrade', 'restart',
    ].includes(route) && !secureTtTransport(req)) {
      rejectTt(res, 403, 'insecure_transport_forbidden');
      return;
    }
    if (host.isAdmissionBlocked()) return sendAdmissionBusy(res);

    if (context.bucket === 'v1' && pathname === '/tt/v1/models') {
      sendTtJson(res, 200, {
        object: 'list',
        data: [
          {
            id: TT_BRIDGE_MODEL,
            object: 'model',
            created: createdAtSec,
            owned_by: TT_BRIDGE_MODEL,
          },
          {
            id: TT_LEGACY_BRIDGE_MODEL,
            object: 'model',
            created: createdAtSec,
            owned_by: TT_LEGACY_BRIDGE_MODEL,
          },
        ],
      });
      return;
    }

    if (context.bucket === 'v1' && pathname === '/tt/v1/chat/completions') {
      const authRequired = await host.isTtAuthRequired();
      if (authRequired) {
        sendAuthRequired(res, 503);
        return;
      }
      const body = await readTtBody(req, res, pathname);
      if (!body) {
        return;
      }
      await handleV1Chat(req, res, body);
      return;
    }

    const body = context.method === 'POST' ? await readTtBody(req, res, pathname) : {};
    if (!body) return;
    if (host.isAdmissionBlocked()) return sendAdmissionBusy(res);
    if (route.startsWith('auth/') || ['quota/refresh', 'update/check', 'update', 'agy/upgrade', 'restart'].includes(route)) {
      return host.manage(route, res, body);
    }
    const rt = await acquireRuntime(clientId);
    if (!rt) {
      rejectTt(res, 409, 'tt_runtime_busy');
      return;
    }
    try {
      if (host.isAdmissionBlocked()) return sendAdmissionBusy(res);
      switch (route) {
        case 'status': return await handleUiStatus(req, res, rt, creds);
        case 'models': return await handleUiModels(req, res, rt);
        case 'human-intent': return await handleUiHumanIntent(res, body, rt);
        case 'model': return await handleUiModel(req, res, body, rt);
        case 'active-chat': return await handleUiActiveChat(req, res, body, rt);
        case 'fresh-session': return await handleUiFreshSession(req, res, body, rt);
        default:
          handleConsole(host, rt, creds.instanceId, route, req.method ?? '', body,
            buildAcpRequest(req, body, req.url ?? pathname), res);
      }
    } finally {
      rt.activeOperations--;
    }
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> => {
    try {
      await dispatch(req, res, pathname);
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error) throw error;
      if (error instanceof AcpProtocolError && error.code === 'TT_OWNERSHIP_UNAVAILABLE') {
        rejectTt(res, 403, 'session_ownership_unavailable');
        return;
      }
      const code =
        error instanceof AcpProtocolError
          ? error.code
          : error instanceof Error
            ? error.name
            : 'UNKNOWN';
      host.logger('warn', `tt bridge request failed code=${code}`);
      if (!res.writableEnded && !res.destroyed) {
        if (!res.headersSent) {
          sendTtJson(res, 500, { ok: false, error: 'internal_error' });
        } else {
          try {
            res.end();
          } catch {
            // Ignore close errors.
          }
        }
      }
    }
  };

  const notifyAccountReset = (): void => {
    accountGeneration += 1;
    cachedModels = undefined;
    pendingModels = undefined;
    probeCache = null;
    probeInFlight = null;
    tickets.clear();
    for (const rt of runtimes.values()) resetRuntime(rt);
  };

  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    if (credentialsInit) {
      try {
        await credentialsInit;
      } catch {
        // Initialization failure has already released its lock.
      }
    }
    accountGeneration++;
    tickets.clear();
    probeInFlight = null;
    for (const rt of runtimes.values()) {
      try {
        rt.manager.clearRuntimeState();
        rt.manager.clearAvailableModels();
        rt.gate.reset();
      } catch {
        // Best-effort cleanup.
      }
      try {
        await rt.controller.dispose();
      } catch {
        host.logger('warn', 'tt bridge controller dispose failed');
      }
    }
    runtimes.clear();
    schedules.clear();
    credentials = null;
    const release = lockRelease;
    lockRelease = null;
    if (release) {
      try {
        release();
      } catch {
        host.logger('warn', 'tt bridge lock release failed');
      }
    }
  };

  return { handleRequest, notifyAccountReset, dispose };
}

export type { TtRouteBucket };
