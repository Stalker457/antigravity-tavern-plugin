import { estimatePromptTextTokens } from '../shared/token-estimator.js';
import {
  ACP_AUTH_MESSAGES,
  AcpAuthManager,
  checkOfficialAuthStatus,
  type OfficialAuthCliStatus,
  type AcpAuthManagerOptions,
} from '../st-server-plugin/acp-auth-manager.js';
import type { AcpAuthStatusResponse } from '../shared/protocol.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {
  HEADLESS_CLI_APP_DATA_DIR,
  LEGACY_ACP_GEMINI_DIR,
  hasAgyAuthFile,
  isSameFilesystemPath,
  AcpClient,
  AcpProtocolError,
  DEFAULT_ACP_MODEL_ID,
  composeNarrativeSystemPromptAppend,
  createDefaultAcpLogger,
  buildNarrativeAgentMarkdown,
  getWorkspaceNarrativeAgentPath,
  syncWorkspaceNarrativeAgent,
  withNarrativeAgentLock,
  normalizeAcpChatKey,
  normalizeAcpModelId,
  normalizeAcpSessionId,
  resolveAcpCliDirConfig,
  resolveAcpGeminiRootDir,
  resolveDefaultAcpAppDataDirName,
} from '../acp-driver/index.js';
import type {
  AcpLogger,
  AcpModelInfo,
  AcpTransport,
  NarrativeToolGuardrailMode,
} from '../acp-driver/index.js';
import type { OfficialQuotaSnapshot } from '../shared/protocol.js';
import {
  REMOTE_NODE_CLIENT_ID_HEADER,
  REMOTE_NODE_DEFAULT_HOST,
  REMOTE_NODE_DEFAULT_PORT,
  REMOTE_NODE_DISCONNECT_GRACE_MS,
  REMOTE_NODE_MIN_CLIENT_PROTOCOL,
  REMOTE_NODE_PROTOCOL_HEADER,
  REMOTE_NODE_PROTOCOL_VERSION,
  REMOTE_NODE_SESSION_LOCK_WAIT_MS,
  REMOTE_NODE_SSE_KEEPALIVE_MS,
  checkProtocolCompatibility,
  normalizeClientInstanceId,
} from '../shared/remote-node-protocol.js';
import type {
  RemoteEnsureSessionRequest,
  RemoteEnsureSessionResponse,
  RemoteNodeAuthState,
  RemoteNodeCapabilities,
  RemoteNodeHealthResponse,
  RemoteNodeModelsResponse,
  RemoteNodeQuotaRefreshResponse,
  RemoteNodeRestartResponse,
  RemoteReconnectResponse,
  RemoteTranscriptResponse,
  RemoteTurnCancelResponse,
  RemoteTurnPromptRequest,
  RemoteTurnSseEvent,
  RemoteWorkspaceSyncRequest,
  RemoteWorkspaceSyncResponse,
} from '../shared/remote-node-protocol.js';
import {
  MIN_RECOMMENDED_AGY_VERSION, PLUGIN_COMMIT, PLUGIN_VERSION, isAgyVersionOutdated,
} from '../shared/version.js';
import {
  UpdateError, checkRemoteRepoLatest, detectUpdateMode, getUpdateState,
  normalizeRuntimePlatform, probeAgyVersion, readBuildMeta, runAgyCliUpgrade,
  runRemoteNodeUpdate, scheduleSelfRestart, type RestartOptions, type UpdateDeps,
} from '../shared/update-core.js';
import {
  isValidAcpSessionId,
  readAcpTranscriptTurns,
  resolveAcpSessionIdPrefix,
  resolveAcpAppDataDir,
  resolveAcpTranscriptPath,
} from '../st-server-plugin/acp-prompt-inspector.js';
import {
  OFFICIAL_QUOTA_COOLDOWN_MS,
  describeQuotaError,
  execOfficialQuotaCli,
  parseAgyUsageTsv,
} from '../st-server-plugin/acp-usage-ledger.js';
import {
  AuthRateLimiter,
  extractBearerToken,
  verifyBearerSecret,
} from './auth-rate-limit.js';
import type { AuthRateLimiterOptions } from './auth-rate-limit.js';
import { TT_BRIDGE_DIR_NAME, createTtBridge } from './tt-bridge.js';
import { TtOwnershipIndex, type SessionOwner } from './tt-owners.js';
import type { TtBridge } from './tt-bridge.js';
import type { AcpFallbackModels } from '../st-server-plugin/acp-handler.js';
import {
  WorkspaceSyncError,
  computeClientWorkspaceManifestHash,
  ensureClientWorkspace,
  syncClientWorkspace,
  withClientTailDispatch,
} from './workspace-sync.js';

const REMOTE_LOGIN_GRACE_MS = 30_000;
const DEFAULT_MODELS_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_TURN_ID_LENGTH = 128;
export const MAX_SESSION_OWNERS = 2048;

const TURN_CANCEL_PATH_RE = /^\/node\/v1\/turns\/([^/]+)\/cancel$/;
const TRANSCRIPT_PATH_RE = /^\/node\/v1\/transcript\/([^/]+)$/;

export interface ResolveRemoteCliAppDataDirOptions {
  appDataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  geminiDir?: string;
}

/**
 * Resolve the `--app-data-dir` CLI flag value forwarded to `agy acp` / `agy -p "/usage"`.
 *
 * Delegates to the shared driver resolver {@link resolveAcpCliDirConfig} so active-root
 * subdirectories, legacy `.gemini` paths, multi-level subpaths, and symlinked homes all collapse
 * consistently without creating nested directories.
 */
export function resolveRemoteCliAppDataDir(
  options: ResolveRemoteCliAppDataDirOptions = {},
): string | undefined {
  return resolveAcpCliDirConfig(options).appDataDir;
}

export interface RemoteNodeServerOptions {
  host?: string;
  port?: number;
  secret: string;
  dataDir: string;
  appDataDir?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  tlsCert?: string;
  tlsKey?: string;
  nodeVersion?: string;
  repoRoot?: string;
  runtimeDistDir?: string;
  updateDeps?: UpdateDeps;
  checkUpdateFn?: typeof checkRemoteRepoLatest;
  runUpdateFn?: typeof runRemoteNodeUpdate;
  runAgyUpgradeFn?: typeof runAgyCliUpgrade;
  scheduleRestartFn?: (options: RestartOptions) => void;
  probeAgyVersionFn?: typeof probeAgyVersion;
  logger?: AcpLogger;
  transport?: AcpTransport;
  transportFactory?: () => AcpTransport;
  rateLimiter?: AuthRateLimiter;
  rateLimiterOptions?: AuthRateLimiterOptions;
  quotaCooldownMs?: number;
  modelsCacheTtlMs?: number;
  sseKeepAliveMs?: number;
  disconnectGraceMs?: number;
  sessionLockWaitMs?: number;
  maxBodyBytes?: number;
  probeAgyAvailable?: () => boolean | Promise<boolean>;
  authOptions?: Pick<AcpAuthManagerOptions, 'spawnLogin' | 'probeAccountEmailDetailed'>;
  officialAuthCacheTtlMs?: number;
  probeOfficialAuthStatus?: () => Promise<OfficialAuthCliStatus>;
  probeAuthState?: () => RemoteNodeAuthState | Promise<RemoteNodeAuthState>;
  fetchModels?: () => Promise<{ models: AcpModelInfo[]; defaultModelId: string }>;
  execUsageCli?: (options?: { appDataDir: string; geminiDir?: string }) => Promise<string>;
  ttFallbackModels?: () => Promise<AcpFallbackModels>;
  ttProbeCacheTtlMs?: number;
  ttMaxRuntimes?: number;
  now?: () => number;
}

export interface RemoteNodeServerAddress {
  host: string;
  port: number;
  url: string;
}

export interface RemoteNodeServerHandle {
  server: http.Server | https.Server;
  start(): Promise<RemoteNodeServerAddress>;
  close(): Promise<void>;
  getAddress(): RemoteNodeServerAddress | null;
  getActiveTurnCount(): number;
}

interface ActiveTurnEntry {
  sessionId: string;
  abortController: AbortController;
  cancel: () => void;
}

interface ModelsCacheEntry {
  models: AcpModelInfo[];
  defaultModelId: string;
  fetchedAtMs: number;
}

interface SessionLockWaiter {
  cancelled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (release: (() => void) | null) => void;
}

interface SessionLockState {
  locked: boolean;
  waiters: SessionLockWaiter[];
}

class SessionMutex {
  private readonly locks = new Map<string, SessionLockState>();

  public acquire(sessionId: string, timeoutMs: number): Promise<(() => void) | null> {
    let state = this.locks.get(sessionId);
    if (!state) {
      state = { locked: false, waiters: [] };
      this.locks.set(sessionId, state);
    }

    if (!state.locked) {
      state.locked = true;
      return Promise.resolve(this.createRelease(sessionId, state));
    }

    if (timeoutMs <= 0) {
      return Promise.resolve(null);
    }

    return new Promise<(() => void) | null>((resolve) => {
      const waiter: SessionLockWaiter = {
        cancelled: false,
        timer: setTimeout(() => {
          waiter.cancelled = true;
          const idx = state.waiters.indexOf(waiter);
          if (idx >= 0) {
            state.waiters.splice(idx, 1);
          }
          resolve(null);
        }, timeoutMs),
        resolve,
      };
      waiter.timer.unref?.();
      state.waiters.push(waiter);
    });
  }

  public clearAll(): void {
    for (const state of this.locks.values()) {
      for (const waiter of state.waiters) {
        waiter.cancelled = true;
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      state.waiters.length = 0;
      state.locked = false;
    }
    this.locks.clear();
  }

  private createRelease(sessionId: string, state: SessionLockState): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;

      while (state.waiters.length > 0) {
        const next = state.waiters.shift();
        if (!next || next.cancelled) {
          continue;
        }
        clearTimeout(next.timer);
        next.resolve(this.createRelease(sessionId, state));
        return;
      }

      state.locked = false;
      if (this.locks.get(sessionId) === state) {
        this.locks.delete(sessionId);
      }
    };
  }
}

class HttpBodyError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  public constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'HttpBodyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function extractClientIp(req: http.IncomingMessage): string {
  const raw = req.socket.remoteAddress ?? 'unknown';
  if (raw.startsWith('::ffff:')) {
    return raw.slice(7);
  }
  return raw;
}

function getHeaderString(req: http.IncomingMessage, headerName: string): string {
  const raw = req.headers[headerName.toLowerCase()];
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return raw[0] ?? '';
  }
  return '';
}

function parseStrictPositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders,
  });
  res.end(body);
}

function writeSseEvent(res: http.ServerResponse, event: RemoteTurnSseEvent): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  try {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  } catch {
    // Ignore write errors on closed sockets
  }
}

function readJsonBody(req: http.IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        req.destroy();
        fail(new HttpBodyError(413, 'REMOTE_NODE_PAYLOAD_TOO_LARGE', 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      if (totalBytes === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        reject(new HttpBodyError(400, 'REMOTE_NODE_INVALID_JSON', 'Invalid JSON request body'));
      }
    });

    req.on('error', () => {
      fail(new HttpBodyError(400, 'REMOTE_NODE_READ_ERROR', 'Failed to read request body'));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBinaryResolvableInPath(binaryName: string): boolean {
  const pathEnv = process.env['PATH'] ?? '';
  if (!pathEnv) {
    return false;
  }
  const candidates =
    process.platform === 'win32'
      ? [binaryName, `${binaryName}.cmd`, `${binaryName}.exe`, `${binaryName}.bat`]
      : [binaryName];
  const dirs = pathEnv.split(path.delimiter);
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) {
      continue;
    }
    for (const candidate of candidates) {
      const fullPath = path.join(trimmed, candidate);
      try {
        if (fs.existsSync(fullPath)) {
          return true;
        }
      } catch {
        // Ignore inaccessible PATH entries
      }
    }
  }
  return false;
}

function normalizeGuardrailMode(raw: unknown): NarrativeToolGuardrailMode {
  if (raw === 'none' || raw === 'always' || raw === 'on_demand') {
    return raw;
  }
  return 'none';
}

function sanitizeTurnError(
  err: unknown,
  aborted: boolean,
): { code: string; message: string; rpcCode?: number; upstreamCode?: string } {
  if (aborted) {
    return {
      code: 'REMOTE_NODE_TURN_CANCELLED',
      message: 'Turn cancelled',
    };
  }
  if (err instanceof AcpProtocolError) {
    return {
      code: err.code || 'REMOTE_NODE_ACP_ERROR',
      message: 'ACP protocol error during turn execution',
      ...(err.rpcCode !== undefined ? { rpcCode: err.rpcCode } : {}),
      ...(err.upstreamCode !== undefined ? { upstreamCode: err.upstreamCode } : {}),
    };
  }
  return {
    code: 'REMOTE_NODE_TURN_FAILED',
    message: 'Turn execution failed',
  };
}

function safeDecodePathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function resolveTlsCredentials(
  options: RemoteNodeServerOptions,
): { cert: string; key: string } | null {
  const certInline = typeof options.tlsCert === 'string' ? options.tlsCert.trim() : '';
  const keyInline = typeof options.tlsKey === 'string' ? options.tlsKey.trim() : '';
  const certPath = typeof options.tlsCertPath === 'string' ? options.tlsCertPath.trim() : '';
  const keyPath = typeof options.tlsKeyPath === 'string' ? options.tlsKeyPath.trim() : '';

  const hasCert = Boolean(certInline || certPath);
  const hasKey = Boolean(keyInline || keyPath);

  if (hasCert !== hasKey) {
    throw new Error(
      'Incomplete TLS configuration: both --tls-cert and --tls-key must be provided together.',
    );
  }
  if (!hasCert) {
    return null;
  }

  const cert = certInline || fs.readFileSync(certPath, 'utf8');
  const key = keyInline || fs.readFileSync(keyPath, 'utf8');
  if (!cert.trim() || !key.trim()) {
    throw new Error('TLS certificate and private key must both be non-empty PEM contents.');
  }
  return { cert, key };
}

export function createRemoteNodeServer(options: RemoteNodeServerOptions): RemoteNodeServerHandle {
  const secret = options.secret.trim();
  if (!secret) {
    throw new Error('RemoteNodeServer requires a non-empty secret');
  }

  const host = options.host ?? REMOTE_NODE_DEFAULT_HOST;
  const port = options.port ?? REMOTE_NODE_DEFAULT_PORT;
  const dataDir = path.resolve(options.dataDir);
  const nodeVersion = options.nodeVersion ?? PLUGIN_VERSION;
  const deps = options.updateDeps ?? {};
  const env = deps.env ?? process.env;
  const runtimeDistDir = options.runtimeDistDir || env.AGY_REMOTE_NODE_RUNTIME_DIST_DIR ||
    (env.AGY_REMOTE_NODE_DOCKER === '1' ? '/data/runtime-dist' : undefined);
  const updateConfig = {
    ...deps, target: 'remote-node' as const, repoRoot: options.repoRoot, runtimeDistDir,
  };
  // Keep reporting the running build until restart, even after publishing new files.
  const meta = runtimeDistDir && detectUpdateMode(updateConfig).mode === 'docker-hot'
    ? readBuildMeta(runtimeDistDir, deps) : null;
  const currentVersion = meta?.version ?? PLUGIN_VERSION;
  const currentCommit = meta?.commit ?? PLUGIN_COMMIT;
  const bootId = randomUUID();
  const logger = options.logger ?? createDefaultAcpLogger();
  const now = options.now ?? (() => Date.now());
  const rateLimiter =
    options.rateLimiter ??
    new AuthRateLimiter({
      now,
      ...options.rateLimiterOptions,
    });
  const quotaCooldownMs = options.quotaCooldownMs ?? OFFICIAL_QUOTA_COOLDOWN_MS;
  const modelsCacheTtlMs = options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  const sseKeepAliveMs = options.sseKeepAliveMs ?? REMOTE_NODE_SSE_KEEPALIVE_MS;
  const disconnectGraceMs = options.disconnectGraceMs ?? REMOTE_NODE_DISCONNECT_GRACE_MS;
  const sessionLockWaitMs = options.sessionLockWaitMs ?? REMOTE_NODE_SESSION_LOCK_WAIT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const configuredAppDataDir =
    typeof options.appDataDir === 'string' && options.appDataDir.trim().length > 0
      ? options.appDataDir.trim()
      : undefined;
  const resolveRemoteAppDataDir = () => path.resolve(resolveAcpAppDataDir({
    acpAppDataDir: configuredAppDataDir,
  }));
  const resolveRemoteCliConfig = () => resolveAcpCliDirConfig({
    appDataDir: configuredAppDataDir,
  });
  const isOfficialDir = (dir: string) => isSameFilesystemPath(
    dir,
    path.join(
      resolveAcpGeminiRootDir({ geminiDir: LEGACY_ACP_GEMINI_DIR }).rootPath,
      HEADLESS_CLI_APP_DATA_DIR,
    ),
  );
  // Windows / macOS default `.gemini-tavern/antigravity-tavern-acp` shares the OS credential store
  // with `agy login --status` / `agy usage`; an explicit appDataDir (option or env var), Linux
  // isolated dir, or an on-disk token file in a non-official dir represents an isolated account.
  const hasExplicitAppDataDir = () => Boolean(
    configuredAppDataDir || process.env.AGY_TAVERN_ACP_APP_DATA_DIR?.trim(),
  );
  const usesIsolatedAccount = () => {
    const appDataDir = resolveRemoteAppDataDir();
    if (isOfficialDir(appDataDir)) return false;
    return hasExplicitAppDataDir() || process.platform === 'linux' || hasAgyAuthFile(appDataDir);
  };
  const usesOfficialDir = () => !usesIsolatedAccount();
  const execUsageCli = () => {
    const run = options.execUsageCli ?? execOfficialQuotaCli;
    if (!usesIsolatedAccount()) return run(undefined);
    const cliDir = resolveRemoteCliConfig();
    const resolvedRoot = resolveAcpGeminiRootDir({ geminiDir: cliDir.geminiDir });
    const appDataDir = cliDir.appDataDir ??
      resolveDefaultAcpAppDataDirName(undefined, process.platform, resolvedRoot.rootPath);
    const geminiDir = !resolvedRoot.isLegacy && resolvedRoot.rootPath ? resolvedRoot.rootPath : undefined;
    return run({ appDataDir, ...(geminiDir ? { geminiDir } : {}) });
  };

  const agentHostDir = path.join(dataDir, 'acp-agent-host');
  const agentFile = getWorkspaceNarrativeAgentPath(agentHostDir);
  fs.mkdirSync(path.dirname(agentFile), { recursive: true });
  try {
    fs.writeFileSync(agentFile, buildNarrativeAgentMarkdown(false), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const transportFactory =
    options.transportFactory ??
    (() => {
      const cliDir = resolveRemoteCliConfig();
      return new AcpClient({
        cwd: agentHostDir,
        logger,
        ...(cliDir.appDataDir ? { appDataDir: cliDir.appDataDir } : {}),
        ...(cliDir.geminiDir ? { geminiDir: cliDir.geminiDir } : {}),
      });
    });

  let transport: AcpTransport | null = options.transport ?? null;
  let lastConnectionEpoch = -1;
  let transportGeneration = 0;
  const sessionOwners = new Map<string, SessionOwner>();
  // A change in live node ownership can hide or reveal persisted TT sessions.
  const ownedIds = new Map<string, string[]>();
  let indexedOwners: ReturnType<TtOwnershipIndex['refresh']> | undefined;
  const activeTtSessionRefs = new Map<string, number>();
  const loadedSessions = new Set<string>();
  const sessionModels = new Map<string, string>();
  const activeTurns = new Map<string, ActiveTurnEntry>();
  let activeTtTurns = 0;
  let activeTtOperations = 0;
  let activeNodeOperations = 0;
  const isBusy = () =>
    activeTurns.size + activeNodeOperations + activeTtTurns + activeTtOperations > 0;
  let maintenance = false;
  let authMutating = false;
  let reconnecting = false;
  let closing = false;
  let closed = false;
  let ttBridge: TtBridge | null = null;
  const sessionMutex = new SessionMutex();

  const normalizeSessionOwnerKey = (sessionId: string): string =>
    sessionId.trim().toLowerCase();

  const pinTtSession = (sessionId: string): (() => void) => {
    const key = normalizeSessionOwnerKey(sessionId);
    if (!key) {
      return () => {};
    }
    activeTtSessionRefs.set(key, (activeTtSessionRefs.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = (activeTtSessionRefs.get(key) ?? 0) - 1;
      if (next <= 0) {
        activeTtSessionRefs.delete(key);
      } else {
        activeTtSessionRefs.set(key, next);
      }
    };
  };

  const ownership = new TtOwnershipIndex(path.join(dataDir, TT_BRIDGE_DIR_NAME));
  const nodeOwner = { kind: 'node' } as const;

  const ownershipConflictError = (): AcpProtocolError =>
    new AcpProtocolError(
      '会话归属于另一个桥接入口。',
      'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT',
    );

  const isSessionInActiveTurn = (normalizedKey: string): boolean => {
    if ((activeTtSessionRefs.get(normalizedKey) ?? 0) > 0) {
      return true;
    }
    for (const entry of activeTurns.values()) {
      if (normalizeSessionOwnerKey(entry.sessionId) === normalizedKey) {
        return true;
      }
    }
    return false;
  };

  const isTtOwnedSession = (sessionId: string): boolean => {
    const key = normalizeSessionOwnerKey(sessionId);
    if (!key) {
      return false;
    }
    try {
      return ownership.refresh().has(key) || sessionOwners.get(key)?.kind === 'tt';
    } catch { return true; }
  };

  const isTtOwnedTranscriptCandidate = (sessionId: string): boolean => {
    const key = normalizeSessionOwnerKey(sessionId);
    if (!key) return false;
    try {
      for (const id of ownership.refresh().keys()) if (id.startsWith(key)) return true;
      for (const [id, owner] of sessionOwners) {
        if (owner.kind === 'tt' && id.startsWith(key)) return true;
      }
      return false;
    } catch { return true; }
  };

  const pruneSessionOwners = (): void => {
    if (sessionOwners.size <= MAX_SESSION_OWNERS) {
      return;
    }
    for (const [key, owner] of sessionOwners) {
      if (sessionOwners.size <= MAX_SESSION_OWNERS) {
        break;
      }
      if (isSessionInActiveTurn(key)) {
        continue;
      }
      sessionOwners.delete(key);
      if (owner.kind === 'node') {
        ownedIds.clear();
        for (const loaded of loadedSessions) {
          if (normalizeSessionOwnerKey(loaded) === key) {
            loadedSessions.delete(loaded);
          }
        }
        for (const modelKey of sessionModels.keys()) {
          if (normalizeSessionOwnerKey(modelKey) === key) {
            sessionModels.delete(modelKey);
          }
        }
      }
    }
  };

  const assertSessionOwner = (sessionId: string, owner: SessionOwner, creating = false): void => {
    const key = normalizeSessionOwnerKey(sessionId);
    if (!key) throw ownershipConflictError();
    if (owner.kind === 'node') {
      if (isTtOwnedSession(key)) throw ownershipConflictError();
      return;
    }
    const live = sessionOwners.get(key);
    if (live && (live.kind !== 'tt' || live.clientId !== owner.clientId)) throw ownershipConflictError();
    try {
      const stored = ownership.refresh().get(key);
      if (stored ? stored.clientId !== owner.clientId : !live && !creating) throw ownershipConflictError();
    } catch { throw ownershipConflictError(); }
  };

  const claimSessionOwner = (sessionId: string, owner: SessionOwner): void => {
    assertSessionOwner(sessionId, owner, true);
    const key = normalizeSessionOwnerKey(sessionId);
    if (owner.kind === 'tt') ownership.remember(owner.clientId, [sessionId]);
    sessionOwners.delete(key);
    sessionOwners.set(key, owner);
    if (owner.kind === 'node') ownedIds.clear();
    pruneSessionOwners();
  };

  const releaseSessionOwner = (sessionId: string, owner: SessionOwner): void => {
    const key = normalizeSessionOwnerKey(sessionId);
    if (sessionOwners.get(key) === owner) {
      sessionOwners.delete(key);
      if (owner.kind === 'node') ownedIds.clear();
    }
  };

  let modelsCache: ModelsCacheEntry | null = null;
  let modelsInFlight: Promise<{ models: AcpModelInfo[]; defaultModelId: string }> | null = null;

  let lastQuotaSnapshot: OfficialQuotaSnapshot | null = null;
  let lastQuotaFetchedAtMs = 0;
  let quotaInFlight: Promise<OfficialQuotaSnapshot> | null = null;

  let listeningAddress: RemoteNodeServerAddress | null = null;

  const capabilities: RemoteNodeCapabilities = {
    streaming: true,
    cancel: true,
    workspaceSync: true,
    quotaRefresh: true,
    transcript: true,
    tailDispatch: true,
  };

  const getOrCreateTransport = (): AcpTransport => {
    if (!transport) {
      transport = transportFactory();
    }
    return transport;
  };

  const syncConnectionEpoch = (activeTransport: AcpTransport): number => {
    const epoch = activeTransport.getConnectionEpoch();
    if (epoch !== lastConnectionEpoch) {
      loadedSessions.clear();
      sessionModels.clear();
      lastConnectionEpoch = epoch;
      transportGeneration += 1;
    }
    return epoch;
  };

  const ensureTransportConnected = async (): Promise<AcpTransport> => {
    const activeTransport = getOrCreateTransport();
    await activeTransport.ensureConnected();
    if (transport !== activeTransport) {
      throw new AcpProtocolError(
        'ACP 传输层在连接期间被重置，请重试。',
        'REMOTE_NODE_TRANSPORT_REPLACED',
      );
    }
    syncConnectionEpoch(activeTransport);
    return activeTransport;
  };

  const disposeTransport = async (): Promise<void> => {
    const current = transport;
    transport = null;
    loadedSessions.clear();
    sessionModels.clear();
    lastConnectionEpoch = -1;
    if (current) {
      transportGeneration += 1;
    }
    ttBridge?.notifyAccountReset();
    if (current) {
      try {
        await Promise.resolve(current.dispose());
      } catch {
        // Best-effort transport disposal
      }
    }
  };

  const updateModelsCache = (models: AcpModelInfo[] | undefined, defaultModelId?: string): void => {
    if (!models || models.length === 0) {
      return;
    }
    const resolvedDefault =
      (defaultModelId ? normalizeAcpModelId(defaultModelId) : '') ||
      modelsCache?.defaultModelId ||
      DEFAULT_ACP_MODEL_ID;
    modelsCache = {
      models,
      defaultModelId: resolvedDefault,
      fetchedAtMs: now(),
    };
  };

  const defaultProbeAgyAvailable = (): boolean => {
    if (transport && transport.isConnected()) {
      return true;
    }
    return isBinaryResolvableInPath('agy');
  };

  let accountEpoch = 0;
  let officialAuthInFlight: Promise<OfficialAuthCliStatus> | null = null;
  let officialAuthCache: { status: OfficialAuthCliStatus; at: number } | null = null;
  const cachedOfficialStatus = () =>
    officialAuthCache && usesOfficialDir() && now() - officialAuthCache.at < (options.officialAuthCacheTtlMs ?? 30_000)
      ? officialAuthCache.status : undefined;
  const probeOfficialAuthStatusCached = (): Promise<OfficialAuthCliStatus> => {
    // login --status only describes the global CLI account.
    if (!usesOfficialDir()) return Promise.resolve('unknown');
    const cached = cachedOfficialStatus();
    if (cached) return Promise.resolve(cached);
    if (officialAuthInFlight) return officialAuthInFlight;
    const epoch = accountEpoch;
    officialAuthInFlight = Promise.resolve().then((): OfficialAuthCliStatus | Promise<OfficialAuthCliStatus> => {
      if (options.probeOfficialAuthStatus) return options.probeOfficialAuthStatus();
      if (options.probeAuthState) return 'unknown';
      return checkOfficialAuthStatus({ timeoutMs: 3_500 });
    }).catch((): OfficialAuthCliStatus => 'unknown').then(status => {
      if (epoch !== accountEpoch || !usesOfficialDir()) return 'unknown';
      officialAuthCache = status === 'unknown' ? null : { status, at: now() };
      return status;
    }).finally(() => {
      if (epoch === accountEpoch) officialAuthInFlight = null;
    });
    return officialAuthInFlight;
  };

  let transportResetPending = false;
  let transportReset: Promise<void> | null = null;
  const flushTransportReset = async (): Promise<void> => {
    if (isBusy()) return;
    transportResetPending = false;
    transportReset ??= disposeTransport().finally(() => { transportReset = null; });
    await transportReset;
  };
  const authTransition = () => authMutating || transportResetPending || transportReset !== null;

  const beginNodeOperation = (): (() => Promise<void>) => {
    activeNodeOperations += 1;
    let released = false;
    return async () => {
      if (released) {
        return;
      }
      released = true;
      activeNodeOperations = Math.max(0, activeNodeOperations - 1);
      if (!isBusy() && transportResetPending) {
        await flushTransportReset();
      }
    };
  };

  const clearAccountCaches = (): void => {
    accountEpoch++;
    officialAuthInFlight = null;
    officialAuthCache = null;
    modelsCache = null;
    modelsInFlight = null;
    lastQuotaSnapshot = null;
    quotaInFlight = null;
    lastQuotaFetchedAtMs = 0;
  };

  const resetAccountRuntimeState = async (): Promise<void> => {
    clearAccountCaches();
    ttBridge?.notifyAccountReset();
    transportResetPending = true;
    await flushTransportReset();
  };
  let ttAuthInvalidated = false;
  const auth = new AcpAuthManager({
    ...options.authOptions,
    canProbeGlobalAccount: usesOfficialDir,
    pluginDataDir: dataDir,
    workspaceDir: path.join(dataDir, 'auth-probe-workspace'),
    now,
    onAuthChanged: async () => {
      ttAuthInvalidated = false;
      await resetAccountRuntimeState();
    },
    onLoggedOut: async () => {
      ttAuthInvalidated = true;
      await resetAccountRuntimeState();
    },
  });

  const invalidateTtAuthStateOnce = (): void => {
    if (ttAuthInvalidated) {
      return;
    }
    ttAuthInvalidated = true;
    try {
      auth.invalidateAuthCache();
    } catch {
      // Best-effort auth cache invalidation.
    }
    void resetAccountRuntimeState().catch(() => {
      // Best-effort runtime reset; deferred transport disposal is handled by the busy ledger.
    });
  };

  const defaultProbeAuthState = (): RemoteNodeAuthState => {
    try {
      const resolvedAppDataDir = resolveRemoteAppDataDir();
      if (hasAgyAuthFile(resolvedAppDataDir)) {
        return 'authenticated';
      }
      // Do not hard-return 'unauthenticated' when no known file name matched:
      // newer agy releases may change token storage format/filenames, so let the
      // official CLI probe & live positive evidence decide authoritatively.
      return 'unknown';
    } catch {
      return 'unknown';
    }
  };

  const hasFreshLogin = (): boolean => {
    const status = auth.getStatus();
    if (status.state !== 'success' || status.lastLoginAt == null) return false;
    const age = now() - status.lastLoginAt;
    return age >= 0 && age < REMOTE_LOGIN_GRACE_MS;
  };
  const immediateAuthState = (): RemoteNodeAuthState | undefined =>
    auth.isExplicitlySignedOut() ? 'unauthenticated' : hasFreshLogin() ? 'authenticated' : undefined;
  const freshQuota = () => lastQuotaSnapshot?.available && !lastQuotaSnapshot.error &&
    now() - lastQuotaFetchedAtMs < 30 * 60_000;
  const freshModels = () => modelsCache?.models.length && now() - modelsCache.fetchedAtMs < modelsCacheTtlMs;
  const positiveEvidence = () => auth.isAuthenticated() || freshQuota() || freshModels();
  const quickAuthState = (): RemoteNodeAuthState => {
    const immediate = immediateAuthState();
    if (immediate) return immediate;
    const official = cachedOfficialStatus();
    if (official && official !== 'unknown') return official;
    return positiveEvidence() ? 'authenticated' : 'unknown';
  };

  const readAuthState = async (withAccount = false): Promise<RemoteNodeAuthState> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const immediate = immediateAuthState();
      if (immediate) return immediate;
      const epoch = accountEpoch;
      const [official] = await Promise.all([
        probeOfficialAuthStatusCached(),
        withAccount ? ensureAccount() : undefined,
      ]);
      if (epoch !== accountEpoch) continue;
      const afterOfficial = immediateAuthState();
      if (afterOfficial) return afterOfficial;
      if (official === 'authenticated') return official;
      if (official === 'unauthenticated') {
        if (auth.isAuthenticated() || auth.getAccountEvidence().source !== 'none' || modelsCache || lastQuotaSnapshot ||
            modelsInFlight || quotaInFlight) {
          auth.invalidateAuthCache();
          ttAuthInvalidated = true;
          await resetAccountRuntimeState();
        }
        return official;
      }
      if (positiveEvidence()) return 'authenticated';
      let token: RemoteNodeAuthState = 'unknown';
      try {
        token = await (options.probeAuthState ?? defaultProbeAuthState)();
      } catch {
        // Token evidence unavailable.
      }
      if (epoch !== accountEpoch) continue;
      const afterToken = immediateAuthState();
      if (afterToken) return afterToken;
      if (positiveEvidence()) return 'authenticated';
      // Weak negative evidence can only drop stale snapshots, never a live session.
      if (token === 'unauthenticated') {
        if (!freshQuota()) {
          lastQuotaSnapshot = null;
          lastQuotaFetchedAtMs = 0;
        }
        if (!freshModels()) modelsCache = null;
      }
      return token === 'unknown' && auth.getAccountEvidence().probe === 'empty'
        ? 'unauthenticated' : token;
    }
    return immediateAuthState() ?? 'unknown';
  };

  const ensureAccount = async (): Promise<void> => {
    if (!auth.isBusy() && (!options.probeAuthState || options.authOptions?.probeAccountEmailDetailed)) {
      await auth.ensureAccountEmailCached();
    }
  };

  type AuthWrite = 'start' | 'submit' | 'logout' | 'cancel';
  const sendAuth = async (
    res: http.ServerResponse,
    action: AuthWrite | 'status' | 'refresh-account',
    actionStatus?: AcpAuthStatusResponse,
  ) => {
    const remoteAuthState = action === 'status' || action === 'refresh-account'
      ? await readAuthState(action === 'status')
      : action === 'logout' && actionStatus?.ok ? 'unauthenticated' : quickAuthState();
    const status = actionStatus ?? auth.getStatus();
    const accountLabel = remoteAuthState === 'unauthenticated' ? '' : status.accountLabel;
    sendJson(res, 200, {
      ...status,
      accountLabelSource: auth.getAccountEvidence().source,
      accountLabel,
      ...(accountLabel ? { accountEmail: accountLabel } : {}),
      authenticated: remoteAuthState === 'authenticated',
      remoteAuthState,
    });
  };

  const mutateAuth = async (res: http.ServerResponse, action: AuthWrite, code?: unknown) => {
    if ((action === 'start' || action === 'logout') && usesIsolatedAccount() && !options.authOptions) {
      throw new HttpBodyError(
        409,
        'REMOTE_NODE_ISOLATED_ACCOUNT_AUTH_UNSUPPORTED',
        '当前节点使用独立隔离账号目录，不支持通过网页登录或退出修改全局 agy 账号，请在终端手动管理隔离目录登录态。',
      );
    }
    if (
      action !== 'cancel' &&
      activeTurns.size + activeTtTurns + activeTtOperations > 0
    ) {
      throw new HttpBodyError(409, 'REMOTE_NODE_BUSY',
        action === 'logout' ? ACP_AUTH_MESSAGES.logoutBusy : ACP_AUTH_MESSAGES.loginBusy);
    }
    if (authMutating || maintenance || reconnecting) {
      throw new HttpBodyError(409, 'REMOTE_NODE_AUTH_BUSY', ACP_AUTH_MESSAGES.authBusy);
    }
    authMutating = true;
    try {
      const status = action === 'submit' ? await auth.submit(code) : await auth[action]();
      await sendAuth(res, action, status);
    } finally {
      authMutating = false;
    }
  };

  const handleHealth = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let agyAvailable = false;
    try {
      agyAvailable = Boolean(
        await (options.probeAgyAvailable ? options.probeAgyAvailable() : defaultProbeAgyAvailable()),
      );
    } catch {
      agyAvailable = false;
    }

    const [agyVersion, authState] = await Promise.all([
      (options.probeAgyVersionFn ?? probeAgyVersion)(deps).catch(() => ''),
      readAuthState(true),
    ]);
    const accountEmail = authState === 'unauthenticated' ? '' : auth.getAccountLabel();
    const clientId = normalizeClientInstanceId(
      getHeaderString(req, REMOTE_NODE_CLIENT_ID_HEADER),
    );
    let workspaceManifestHash: string | undefined;
    if (clientId) {
      try {
        workspaceManifestHash = computeClientWorkspaceManifestHash(dataDir, clientId);
      } catch {
        workspaceManifestHash = undefined;
      }
    }

    const payload: RemoteNodeHealthResponse = {
      ok: true,
      protocolVersion: REMOTE_NODE_PROTOCOL_VERSION,
      minClientProtocol: REMOTE_NODE_MIN_CLIENT_PROTOCOL,
      nodeVersion,
      pluginVersion: currentVersion,
      commit: currentCommit,
      agyVersion,
      agyOutdated: isAgyVersionOutdated(agyVersion),
      minRecommendedAgyVersion: MIN_RECOMMENDED_AGY_VERSION,
      updateMode: detectUpdateMode(updateConfig).mode,
      platform: normalizeRuntimePlatform(deps.platform),
      bootId,
      authState,
      ...(accountEmail ? { accountEmail } : {}),
      capabilities,
      agyAvailable,
      ...(workspaceManifestHash !== undefined ? { workspaceManifestHash } : {}),
    };
    sendJson(res, 200, payload);
  };

  const checkUpdate = async (res: http.ServerResponse) => {
    const result = await (options.checkUpdateFn ?? checkRemoteRepoLatest)({
      ...updateConfig, currentVersion, currentCommit,
    });
    sendJson(res, 200, result);
  };

  const runUpdate = async (
    body: unknown, res: http.ServerResponse, action: 'update' | 'upgrade' = 'update',
  ): Promise<void> => {
    const config = { ...updateConfig, currentVersion, currentCommit };
    const operation = action === 'update' ? 'REMOTE_NODE_UPDATE' : 'AGY_UPGRADE';
    if (!isRecord(body) || Object.keys(body).length) {
      throw new UpdateError(400, operation + '_PARAMS_FORBIDDEN', '更新或升级请求不接受自定义参数。');
    }
    const state = getUpdateState();
    if (maintenance || authTransition() || reconnecting || state.updateInProgress || state.agyUpgradeInProgress) {
      throw new UpdateError(409, operation + '_IN_PROGRESS', '已有更新或升级正在进行。');
    }
    if (isBusy()) {
      throw new UpdateError(409, operation + '_BUSY', '正在生成回复，请稍后再试。');
    }
    maintenance = true;
    let restarting = false;
    try {
      if (action === 'upgrade') {
        const result = await (options.runAgyUpgradeFn ?? runAgyCliUpgrade)({
          ...config, isBusy, onReloadAcp: disposeTransport,
        });
        return sendJson(res, 200, result);
      }
      const result = await (options.runUpdateFn ?? runRemoteNodeUpdate)({ ...config, isBusy });
      if (result.ok && result.updated && result.restarting && !res.destroyed) {
        restarting = true;
        res.once('close', () => {
          if (!res.writableFinished) maintenance = false;
        });
        res.once('finish', () => {
          (options.scheduleRestartFn ?? scheduleSelfRestart)({
            ...deps, closeServer: close, delayMs: 300,
            onError: () => {
              maintenance = false;
              logger('error', '自动重启失败，请手动重启服务。');
            },
          });
        });
      }
      sendJson(res, 200, result);
    } finally {
      if (!restarting) maintenance = false;
    }
  };

  const runAgyUpgrade = (body: unknown, res: http.ServerResponse) => runUpdate(body, res, 'upgrade');

  const restartNode = async (body: unknown, res: http.ServerResponse): Promise<void> => {
    if (!isRecord(body) || Object.keys(body).length) {
      throw new UpdateError(400, 'REMOTE_NODE_RESTART_PARAMS_FORBIDDEN', '重启请求不接受自定义参数。');
    }
    const state = getUpdateState();
    if (maintenance || authTransition() || reconnecting || state.updateInProgress || state.agyUpgradeInProgress) {
      throw new UpdateError(409, 'REMOTE_NODE_RESTART_IN_PROGRESS', '已有更新、升级或重启正在进行。');
    }
    if (isBusy()) {
      throw new UpdateError(409, 'REMOTE_NODE_RESTART_BUSY', '正在生成回复，请稍后再试。');
    }
    maintenance = true;
    let restarting = false;
    try {
      const payload: RemoteNodeRestartResponse = {
        ok: true,
        restarting: true,
        previousBootId: bootId,
        message: '节点正在重启，请稍候…',
      };
      if (!res.destroyed) {
        restarting = true;
        res.once('close', () => {
          if (!res.writableFinished) maintenance = false;
        });
        res.once('finish', () => {
          (options.scheduleRestartFn ?? scheduleSelfRestart)({
            ...deps, closeServer: close, delayMs: 300,
            onError: () => {
              maintenance = false;
              logger('error', '自动重启失败，请手动重启服务。');
            },
          });
        });
      }
      sendJson(res, 200, payload);
    } finally {
      if (!restarting) maintenance = false;
    }
  };

  const fetchModelsFromTransport = async (
    clientId: string,
  ): Promise<{ models: AcpModelInfo[]; defaultModelId: string }> => {
    if (options.fetchModels) {
      return options.fetchModels();
    }
    // A deferred reset leaves the previous account's transport alive only for active turns.
    if (transportResetPending || transportReset) return { models: [], defaultModelId: DEFAULT_ACP_MODEL_ID };
    const endOperation = beginNodeOperation();
    try {
      const activeTransport = await ensureTransportConnected();
      const { workspaceDir } = ensureClientWorkspace(dataDir, clientId);
      const created = await withNarrativeAgentLock(agentHostDir, async () => {
        syncWorkspaceNarrativeAgent(agentHostDir, false);
        return activeTransport.createSession({
          cwd: workspaceDir,
          systemPromptAppend: composeNarrativeSystemPromptAppend('', 'none'),
        });
      });
      claimSessionOwner(created.sessionId, nodeOwner);
      try {
        await activeTransport.closeSession(created.sessionId);
      } catch {
        // Best-effort cleanup of probe session
      } finally {
        releaseSessionOwner(created.sessionId, nodeOwner);
      }
      const models = created.models?.availableModels ?? [];
      const defaultModelId =
        normalizeAcpModelId(created.models?.currentModelId) ||
        models[0]?.modelId ||
        DEFAULT_ACP_MODEL_ID;
      return { models, defaultModelId };
    } finally {
      await endOperation();
    }
  };

  const handleModels = async (clientId: string, res: http.ServerResponse): Promise<void> => {
    const nowMs = now();
    if (modelsCache && nowMs - modelsCache.fetchedAtMs < modelsCacheTtlMs) {
      const payload: RemoteNodeModelsResponse = {
        ok: true,
        models: modelsCache.models,
        defaultModelId: modelsCache.defaultModelId,
      };
      sendJson(res, 200, payload);
      return;
    }

    // SWR: if stale cache exists, return stale immediately and refresh in background if desired;
    // when cache is empty, await single in-flight fetch.
    if (!modelsInFlight) {
      const epoch = accountEpoch;
      modelsInFlight = fetchModelsFromTransport(clientId)
        .then((result) => {
          if (accountEpoch !== epoch || result.models.length === 0) return result;
          modelsCache = {
            models: result.models,
            defaultModelId: result.defaultModelId || DEFAULT_ACP_MODEL_ID,
            fetchedAtMs: now(),
          };
          return result;
        })
        .finally(() => {
          if (accountEpoch === epoch) modelsInFlight = null;
        });
    }

    const requestEpoch = accountEpoch;
    try {
      const result = await modelsInFlight;
      if (accountEpoch !== requestEpoch) {
        sendJson(res, 200, {
          ok: true,
          models: [],
          defaultModelId: DEFAULT_ACP_MODEL_ID,
        } satisfies RemoteNodeModelsResponse);
        return;
      }
      const payload: RemoteNodeModelsResponse = {
        ok: true,
        models: result.models,
        defaultModelId: result.defaultModelId || DEFAULT_ACP_MODEL_ID,
      };
      sendJson(res, 200, payload);
    } catch (err) {
      logger('warn', `models fetch failed: ${err instanceof AcpProtocolError ? err.code : 'ERROR'}`);
      sendJson(res, 502, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_MODELS_FAILED',
          message: 'Failed to fetch available models',
        },
      });
    }
  };

  const getCurrentQuotaSnapshot = (): OfficialQuotaSnapshot | null => {
    if (!lastQuotaSnapshot) return null;
    const elapsed = now() - lastQuotaFetchedAtMs;
    const remainingSec = Number.isFinite(elapsed) && elapsed >= 0 && elapsed < quotaCooldownMs
      ? Math.ceil((quotaCooldownMs - elapsed) / 1000)
      : 0;
    return { ...lastQuotaSnapshot, cooldownRemainingSec: remainingSec };
  };

  const accountSnapshot = () => {
    const remoteAuthState = quickAuthState();
    return {
      remoteAuthState,
      accountLabel: remoteAuthState === 'unauthenticated' ? '' : auth.getAccountLabel(),
      authenticated: remoteAuthState === 'authenticated',
      quota: remoteAuthState === 'unauthenticated' ? null : getCurrentQuotaSnapshot(),
    };
  };

  const refreshQuota = async (res: http.ServerResponse): Promise<void> => {
    const cached = getCurrentQuotaSnapshot();
    if (cached?.available && !cached.error && !quotaInFlight && cached.cooldownRemainingSec > 0) {
      const payload: RemoteNodeQuotaRefreshResponse = {
        ok: true,
        refreshed: false,
        cooldown: true,
        quota: cached,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (!quotaInFlight) {
      const epoch = accountEpoch;
      quotaInFlight = (async (): Promise<OfficialQuotaSnapshot> => {
        let error = 'OFFICIAL_QUOTA_UNPARSEABLE';
        try {
          const pools = parseAgyUsageTsv(await execUsageCli());
          if (pools.length > 0) {
            const fetchedAt = now();
            const snapshot = {
              available: true, pools, fetchedAt,
              cooldownRemainingSec: Math.max(0, Math.ceil(quotaCooldownMs / 1000)),
            };
            if (accountEpoch === epoch) {
              lastQuotaSnapshot = snapshot;
              lastQuotaFetchedAtMs = fetchedAt;
            }
            return snapshot;
          }
        } catch (err) {
          error = describeQuotaError(err);
        }
        // Only successful samples advance the cache timestamp and start cooldown.
        const previous = getCurrentQuotaSnapshot();
        return {
          available: previous?.available ?? false,
          pools: previous?.pools ?? [],
          fetchedAt: previous?.fetchedAt ?? null,
          cooldownRemainingSec: previous?.cooldownRemainingSec ?? 0,
          error,
        };
      })().finally(() => {
        if (accountEpoch === epoch) quotaInFlight = null;
      });
    }

    const requestEpoch = accountEpoch;
    const quota = await quotaInFlight;
    if (accountEpoch !== requestEpoch) {
      const emptyQuota: OfficialQuotaSnapshot = {
        available: false,
        pools: [],
        fetchedAt: null,
        cooldownRemainingSec: 0,
      };
      sendJson(res, 200, {
        ok: false,
        refreshed: false,
        cooldown: false,
        quota: emptyQuota,
      } satisfies RemoteNodeQuotaRefreshResponse);
      return;
    }
    const payload: RemoteNodeQuotaRefreshResponse = {
      ok: quota.available && !quota.error,
      refreshed: quota.available && !quota.error,
      cooldown: false,
      quota,
    };
    sendJson(res, 200, payload);
  };

  const handleWorkspaceSync = async (
    clientId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const body = await readJsonBody(req, maxBodyBytes);
    if (!isRecord(body)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'WORKSPACE_SYNC_INVALID_PAYLOAD', message: 'Request body must be an object' },
      });
      return;
    }

    const syncReq = body as unknown as RemoteWorkspaceSyncRequest;
    try {
      const result: RemoteWorkspaceSyncResponse = syncClientWorkspace({
        nodeDataDir: dataDir,
        clientInstanceId: clientId,
        manifest: syncReq.manifest,
        files: syncReq.files,
      });
      logger(
        'info',
        `workspace sync client=${clientId} written=${result.writtenCount} deleted=${result.deletedCount}`,
      );
      sendJson(res, 200, result);
    } catch (err) {
      if (err instanceof WorkspaceSyncError) {
        sendJson(res, err.statusCode, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: { code: 'WORKSPACE_SYNC_FAILED', message: 'Workspace sync failed' },
      });
    }
  };

  const handleSessionsEnsure = async (
    clientId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const epoch = accountEpoch;
    const checkAccount = () => {
      if (epoch !== accountEpoch || authTransition()) {
        throw new HttpBodyError(409, 'REMOTE_NODE_AUTH_BUSY', ACP_AUTH_MESSAGES.authBusy);
      }
    };
    const assertNodeOwnershipOrConflictHttp = (sessionId: string): void => {
      try {
        assertSessionOwner(sessionId, nodeOwner);
      } catch (error) {
        if (
          error instanceof AcpProtocolError &&
          error.code === 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT'
        ) {
          throw new HttpBodyError(
            409,
            'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT',
            '远端会话归属于另一个桥接入口。',
          );
        }
        throw error;
      }
    };
    checkAccount();
    const endOperation = beginNodeOperation();
    try {
      const body = await readJsonBody(req, maxBodyBytes);
      if (!isRecord(body)) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'REMOTE_NODE_INVALID_REQUEST', message: 'Request body must be an object' },
        });
        return;
      }

      checkAccount();
      const ensureReq = body as unknown as RemoteEnsureSessionRequest;
      const chatKey = normalizeAcpChatKey(ensureReq.chatKey);
      if (!chatKey) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'REMOTE_NODE_INVALID_CHAT_KEY', message: 'Invalid or missing chatKey' },
        });
        return;
      }

      const requestedSessionId = normalizeAcpSessionId(ensureReq.sessionId);
      const requestedModelId = normalizeAcpModelId(ensureReq.modelId);
      const forceNew = ensureReq.forceNew === true;
      const guardrailMode = normalizeGuardrailMode(ensureReq.toolGuardrailMode);
      const customSystemPrompt =
        typeof ensureReq.systemPromptAppend === 'string' ? ensureReq.systemPromptAppend : '';

      // Check runtime + persisted TT ownership before spawning/connecting any transport.
      if (!forceNew && requestedSessionId) {
        assertNodeOwnershipOrConflictHttp(requestedSessionId);
      }

      const { workspaceDir } = ensureClientWorkspace(dataDir, clientId);
      let activeTransport: AcpTransport;
      try {
        activeTransport = await ensureTransportConnected();
      } catch (error) {
        checkAccount();
        throw error;
      }

      checkAccount();
      let sessionId = '';
      let resumed = false;
      let recreated = false;
      let currentModelId = '';

      if (!forceNew && requestedSessionId) {
        assertNodeOwnershipOrConflictHttp(requestedSessionId);
        if (loadedSessions.has(requestedSessionId)) {
          sessionId = requestedSessionId;
          currentModelId = sessionModels.get(sessionId) ?? '';
        } else {
          try {
            const resumedSession = await activeTransport.resumeSession({
              sessionId: requestedSessionId,
              cwd: workspaceDir,
            });
            checkAccount();
            sessionId = resumedSession.sessionId;
            resumed = true;
            claimSessionOwner(sessionId, nodeOwner);
            loadedSessions.add(sessionId);
            currentModelId = normalizeAcpModelId(resumedSession.models?.currentModelId);
            updateModelsCache(
              resumedSession.models?.availableModels,
              resumedSession.models?.currentModelId,
            );
          } catch (error) {
            if (
              error instanceof AcpProtocolError &&
              error.code === 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT'
            ) {
              throw new HttpBodyError(
                409,
                'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT',
                '远端会话归属于另一个桥接入口。',
              );
            }
            checkAccount();
            // Fall back to creating a fresh session below.
          }
        }
      }

      if (ensureReq.expectedSessionId && (!sessionId || sessionId !== ensureReq.expectedSessionId)) {
        throw new HttpBodyError(409, 'REMOTE_NODE_SESSION_LOST', '远端会话恢复失败，请重新发送。');
      }
      if (!sessionId) {
        const composedAppend = composeNarrativeSystemPromptAppend(customSystemPrompt, guardrailMode);
        const created = await withNarrativeAgentLock(agentHostDir, async () => {
          checkAccount();
          syncWorkspaceNarrativeAgent(agentHostDir, guardrailMode !== 'none');
          return activeTransport.createSession({ cwd: workspaceDir, systemPromptAppend: composedAppend });
        });
        checkAccount();
        sessionId = created.sessionId;
        recreated = true;
        resumed = false;
        claimSessionOwner(sessionId, nodeOwner);
        loadedSessions.add(sessionId);
        currentModelId = normalizeAcpModelId(created.models?.currentModelId);
        updateModelsCache(created.models?.availableModels, created.models?.currentModelId);
      } else {
        claimSessionOwner(sessionId, nodeOwner);
      }

      let effectiveModelId = currentModelId || DEFAULT_ACP_MODEL_ID;
      if (requestedModelId && requestedModelId !== currentModelId) {
        await activeTransport.setModel({ sessionId, modelId: requestedModelId });
        checkAccount();
        effectiveModelId = requestedModelId;
      }
      sessionModels.set(sessionId, effectiveModelId);

      let workspaceManifestHash: string | undefined;
      try {
        workspaceManifestHash = computeClientWorkspaceManifestHash(dataDir, clientId);
      } catch {
        workspaceManifestHash = undefined;
      }

      const payload: RemoteEnsureSessionResponse = {
        ok: true,
        sessionId,
        modelId: effectiveModelId,
        recreated,
        resumed,
        ...(workspaceManifestHash !== undefined ? { workspaceManifestHash } : {}),
      };
      sendJson(res, 200, payload);
    } finally {
      await endOperation();
    }
  };

  const handleTurnPrompt = async (
    clientId: string,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const epoch = accountEpoch;
    if (authTransition()) throw new HttpBodyError(409, 'REMOTE_NODE_AUTH_BUSY', ACP_AUTH_MESSAGES.authBusy);
    const body = await readJsonBody(req, maxBodyBytes);
    if (!isRecord(body)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_REQUEST', message: 'Request body must be an object' },
      });
      return;
    }

    const promptReq = body as unknown as RemoteTurnPromptRequest;
    const turnId = typeof promptReq.turnId === 'string' ? promptReq.turnId.trim() : '';
    if (!turnId || turnId.length > MAX_TURN_ID_LENGTH) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_TURN_ID', message: 'Invalid or missing turnId' },
      });
      return;
    }

    const sessionId = normalizeAcpSessionId(promptReq.sessionId);
    if (!sessionId) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_SESSION_ID', message: 'Invalid or missing sessionId' },
      });
      return;
    }

    if (typeof promptReq.text !== 'string' || promptReq.text.length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_PROMPT', message: 'Prompt text must be non-empty' },
      });
      return;
    }

    try {
      assertSessionOwner(sessionId, nodeOwner);
    } catch (error) {
      if (
        error instanceof AcpProtocolError &&
        error.code === 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT'
      ) {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT',
            message: '远端会话归属于另一个桥接入口。',
          },
        });
        return;
      }
      throw error;
    }

    const requestedModelId = normalizeAcpModelId(promptReq.modelId);
    const tailDispatchText =
      typeof promptReq.tailDispatchText === 'string' ? promptReq.tailDispatchText : undefined;

    const releaseLock = await sessionMutex.acquire(sessionId, sessionLockWaitMs);
    if (!releaseLock) {
      sendJson(res, 409, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_SESSION_BUSY',
          message: 'Session is busy with another active turn',
        },
      });
      return;
    }

    // A duplicate ID must not replace a live turn and hide it from the busy check.
    if (activeTurns.has(turnId)) {
      releaseLock();
      throw new HttpBodyError(409, 'REMOTE_NODE_SESSION_BUSY', 'Turn ID already active');
    }
    if (maintenance) {
      releaseLock();
      throw new UpdateError(409, 'REMOTE_NODE_UPDATE_IN_PROGRESS', '节点正在更新或升级，请稍后再试。');
    }
    if (authTransition() || epoch !== accountEpoch) {
      releaseLock();
      throw new HttpBodyError(409, 'REMOTE_NODE_AUTH_BUSY', ACP_AUTH_MESSAGES.authBusy);
    }
    const { workspaceDir } = ensureClientWorkspace(dataDir, clientId);
    const abortController = new AbortController();
    let turnFinished = false;
    let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

    const triggerCancel = (): void => {
      if (abortController.signal.aborted) {
        return;
      }
      abortController.abort();
      try {
        transport?.cancel(sessionId);
      } catch {
        // Best-effort cancel
      }
    };

    activeTurns.set(turnId, {
      sessionId,
      abortController,
      cancel: triggerCancel,
    });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();

    if (sseKeepAliveMs > 0) {
      keepAliveTimer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': keepalive\n\n');
          } catch {
            // Ignore write errors
          }
        }
      }, sseKeepAliveMs);
      keepAliveTimer.unref?.();
    }

    const onClose = (): void => {
      if (turnFinished || res.writableEnded) {
        return;
      }
      if (disconnectTimer) {
        return;
      }
      disconnectTimer = setTimeout(() => {
        disconnectTimer = null;
        if (!turnFinished) {
          logger('info', `orphan disconnect cancel turn=${turnId.slice(0, 12)}`);
          triggerCancel();
        }
      }, disconnectGraceMs);
      disconnectTimer.unref?.();
    };
    res.on('close', onClose);

    try {
      await withClientTailDispatch(workspaceDir, sessionId, tailDispatchText, async () => {
        assertSessionOwner(sessionId, nodeOwner);
        if (promptReq.expectedSessionId && promptReq.expectedSessionId !== sessionId) {
          throw new AcpProtocolError('远端会话已更换，请重新发送。', 'REMOTE_NODE_SESSION_LOST');
        }
        const activeTransport = await ensureTransportConnected();
        assertSessionOwner(sessionId, nodeOwner);
        if (promptReq.expectedSessionId && !loadedSessions.has(sessionId)) {
          let reservedOwnership = false;
          if (sessionOwners.get(normalizeSessionOwnerKey(sessionId))?.kind !== 'node') {
            claimSessionOwner(sessionId, nodeOwner);
            reservedOwnership = true;
          }
          try {
            const resumed = await activeTransport.resumeSession({ sessionId, cwd: workspaceDir });
            if (resumed.sessionId !== sessionId) throw new Error();
          } catch (error) {
            if (reservedOwnership) {
              releaseSessionOwner(sessionId, nodeOwner);
            }
            if (
              error instanceof AcpProtocolError &&
              error.code === 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT'
            ) {
              throw error;
            }
            throw new AcpProtocolError('远端会话恢复失败，请重新发送。', 'REMOTE_NODE_SESSION_LOST');
          }
          claimSessionOwner(sessionId, nodeOwner);
          loadedSessions.add(sessionId);
        } else {
          claimSessionOwner(sessionId, nodeOwner);
        }
        if (requestedModelId && requestedModelId !== sessionModels.get(sessionId)) {
          await activeTransport.setModel({ sessionId, modelId: requestedModelId });
          sessionModels.set(sessionId, requestedModelId);
        }

        const result = await activeTransport.prompt(
          sessionId,
          promptReq.text,
          {
            onThoughtDelta: (delta) => {
              writeSseEvent(res, { type: 'thought', text: delta });
            },
            onContentDelta: (delta) => {
              writeSseEvent(res, { type: 'content', text: delta });
            },
            onUsageUpdate: (contextUsage) => {
              writeSseEvent(res, { type: 'usage', contextUsage });
            },
          },
          abortController.signal,
        );

        writeSseEvent(res, {
          type: 'done',
          stopReason: result.stopReason,
          sessionId: result.sessionId,
          ...(result.modelId !== undefined ? { modelId: result.modelId } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.contextUsage !== undefined ? { contextUsage: result.contextUsage } : {}),
          ...(result.cancelled !== undefined ? { cancelled: result.cancelled } : {}),
          ...(result.ttftMs !== undefined ? { ttftMs: result.ttftMs } : {}),
          ...(result.generationMs !== undefined ? { generationMs: result.generationMs } : {}),
          ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
        });
      });
    } catch (err) {
      const sanitized = sanitizeTurnError(err, abortController.signal.aborted);
      writeSseEvent(res, {
        type: 'error',
        code: sanitized.code,
        message: sanitized.message,
        ...(sanitized.rpcCode !== undefined ? { rpcCode: sanitized.rpcCode } : {}),
        ...(sanitized.upstreamCode !== undefined ? { upstreamCode: sanitized.upstreamCode } : {}),
      });
    } finally {
      turnFinished = true;
      res.off('close', onClose);
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (disconnectTimer) {
        clearTimeout(disconnectTimer);
        disconnectTimer = null;
      }
      activeTurns.delete(turnId);
      releaseLock();
      if (!isBusy() && transportResetPending) await flushTransportReset();
      if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const handleTurnCancel = (turnIdRaw: string, res: http.ServerResponse): void => {
    const turnId = safeDecodePathSegment(turnIdRaw);
    if (!turnId || turnId.length > MAX_TURN_ID_LENGTH) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_TURN_ID', message: 'Invalid turnId' },
      });
      return;
    }

    const active = activeTurns.get(turnId);
    if (active) {
      active.cancel();
      const payload: RemoteTurnCancelResponse = { ok: true, cancelled: true };
      sendJson(res, 200, payload);
      return;
    }

    const payload: RemoteTurnCancelResponse = { ok: true, cancelled: false };
    sendJson(res, 200, payload);
  };

  const reconnectAcp = async (
    res: http.ServerResponse,
    reconnectOptions: { rejectActiveTurns?: boolean; ttResponse?: boolean } = {},
  ): Promise<void> => {
    const { rejectActiveTurns = false, ttResponse = false } = reconnectOptions;
    if (
      maintenance ||
      authTransition() ||
      reconnecting ||
      activeNodeOperations > 0 ||
      activeTtTurns > 0 ||
      activeTtOperations > 0 ||
      (rejectActiveTurns && activeTurns.size > 0)
    ) {
      sendJson(res, 409, {
        ok: false,
        error: { code: 'REMOTE_NODE_BUSY', message: '节点正忙，请稍后再试。' },
      });
      return;
    }
    reconnecting = true;
    try {
      for (const active of activeTurns.values()) {
        active.cancel();
      }
      clearAccountCaches();
      await disposeTransport();
      const activeTransport = await ensureTransportConnected();
      const connectionEpoch = activeTransport.getConnectionEpoch();
      if (ttResponse && !auth.isBusy() && (!options.probeAuthState || options.authOptions?.probeAccountEmailDetailed)) {
        await auth.refreshAccountEmail({ bypassCooldown: true });
      }
      const authState = await readAuthState(true);
      if (ttResponse) {
        const status = auth.getStatus();
        const accountLabel = authState === 'unauthenticated' ? '' : status.accountLabel;
        sendJson(res, 200, {
          ...status,
          ok: true,
          state: 'idle',
          reconnected: true,
          connectionEpoch,
          accountLabelSource: auth.getAccountEvidence().source,
          accountLabel,
          ...(accountLabel ? { accountEmail: accountLabel } : {}),
          authenticated: authState === 'authenticated',
          remoteAuthState: authState,
          authUrl: null,
          message: '已重载 ACP 连接。',
        });
        return;
      }
      const payload: RemoteReconnectResponse = {
        authState,
        accountEmail: authState === 'authenticated' ? auth.getAccountLabel() : '',
        ok: true,
        reconnected: true,
        connectionEpoch,
      };
      sendJson(res, 200, payload);
    } finally {
      reconnecting = false;
      if (!isBusy() && transportResetPending) await flushTransportReset();
    }
  };

  const handleTranscript = (sessionIdRaw: string, res: http.ServerResponse): void => {
    const sessionId = safeDecodePathSegment(sessionIdRaw);
    if (!sessionId || !isValidAcpSessionId(sessionId)) {
      sendJson(res, 400, {
        ok: false,
        error: { code: 'REMOTE_NODE_INVALID_SESSION_ID', message: 'Invalid sessionId' },
      });
      return;
    }

    const resolvedAppDataDir = resolveRemoteAppDataDir();
    const resolvedId = resolveAcpSessionIdPrefix(resolvedAppDataDir, sessionId);
    // Reject TT-owned transcripts (both runtime and persisted ownership, full IDs
    // and resolved/raw unique prefixes) before ever touching transcript_full.jsonl.
    if (
      isTtOwnedTranscriptCandidate(sessionId) ||
      isTtOwnedTranscriptCandidate(resolvedId)
    ) {
      sendJson(res, 403, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_SESSION_OWNERSHIP_CONFLICT',
          message: '远端会话归属于另一个桥接入口。',
        },
      });
      return;
    }
    const transcriptPath = resolveAcpTranscriptPath(resolvedAppDataDir, resolvedId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      const payload: RemoteTranscriptResponse = {
        ok: true,
        sessionId,
        found: false,
        turns: [],
      };
      sendJson(res, 200, payload);
      return;
    }

    const turns = readAcpTranscriptTurns(transcriptPath, estimatePromptTextTokens);
    const payload: RemoteTranscriptResponse = {
      ok: true,
      sessionId: resolvedId,
      found: true,
      turns,
    };
    sendJson(res, 200, payload);
  };

  const getAuthStatus = (res: http.ServerResponse) => sendAuth(res, 'status');
  const refreshAccount = async (res: http.ServerResponse) =>
    sendAuth(res, 'refresh-account', await auth.refreshAccountEmail());

  // Both front doors authenticate and parse the body before entering these operations.
  const manage = async (route: string, res: http.ServerResponse, body: unknown): Promise<void> => {
    switch (route) {
      case 'auth/status': return getAuthStatus(res);
      case 'auth/start': return mutateAuth(res, 'start');
      case 'auth/submit': return mutateAuth(res, 'submit', isRecord(body) ? body.code : undefined);
      case 'auth/logout': return mutateAuth(res, 'logout');
      case 'auth/cancel': return mutateAuth(res, 'cancel');
      case 'auth/refresh-account': return refreshAccount(res);
      case 'auth/reconnect': return reconnectAcp(res, { rejectActiveTurns: true, ttResponse: true });
      case 'quota/refresh': return refreshQuota(res);
      case 'update/check': return checkUpdate(res);
      case 'update': return runUpdate(body, res);
      case 'agy/upgrade': return runAgyUpgrade(body, res);
      case 'restart': return restartNode(body, res);
      default: throw new HttpBodyError(404, 'NOT_FOUND', 'Unknown operation');
    }
  };

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';

    // TT bridge routes live under an isolated namespace and never touch the
    // remote-node Bearer/rate-limit pipeline or /node/v1/* legacy semantics.
    if (pathname === '/tt' || pathname.startsWith('/tt/')) {
      if (ttBridge) {
        await ttBridge.handleRequest(req, res, pathname);
        return;
      }
      sendJson(res, 500, {
        ok: false,
        error: { code: 'REMOTE_NODE_INTERNAL_ERROR', message: 'TT bridge unavailable' },
      });
      return;
    }

    const ip = extractClientIp(req);

    // 1. Fail-closed rate limit + constant-time Bearer auth on EVERY route (including health & unknown).
    const preCheck = rateLimiter.check(ip);
    if (!preCheck.allowed) {
      sendJson(
        res,
        429,
        {
          ok: false,
          error: {
            code: 'REMOTE_NODE_RATE_LIMITED',
            message: 'Too many failed authentication attempts',
          },
        },
        { 'Retry-After': String(preCheck.retryAfterSec) },
      );
      return;
    }

    const token = extractBearerToken(req.headers.authorization);
    if (!verifyBearerSecret(token, secret)) {
      const failureStatus = rateLimiter.recordFailure(ip);
      if (!failureStatus.allowed) {
        sendJson(
          res,
          429,
          {
            ok: false,
            error: {
              code: 'REMOTE_NODE_RATE_LIMITED',
              message: 'Too many failed authentication attempts',
            },
          },
          { 'Retry-After': String(failureStatus.retryAfterSec) },
        );
        return;
      }
      sendJson(res, 401, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_AUTH_FAILED',
          message: 'Unauthorized',
        },
      });
      return;
    }

    rateLimiter.recordSuccess(ip);

    const method = (req.method ?? 'GET').toUpperCase();

    // 2. GET /node/v1/health — always returns version/capability metadata cleanly after auth.
    if (method === 'GET' && pathname === '/node/v1/health') {
      await handleHealth(req, res);
      return;
    }

    // 3. Reject anything outside /node/v1/* (NEVER expose OpenAI /v1/*).
    if (!pathname.startsWith('/node/v1/')) {
      sendJson(res, 404, {
        ok: false,
        error: { code: 'REMOTE_NODE_NOT_FOUND', message: 'Not found' },
      });
      return;
    }

    // 4. Protocol version check on all non-health /node/v1/* routes.
    const protoHeader = getHeaderString(req, REMOTE_NODE_PROTOCOL_HEADER);
    const clientProtocol = parseStrictPositiveInt(protoHeader);
    if (clientProtocol === null) {
      sendJson(res, 426, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_VERSION_MISMATCH',
          message: 'Missing or invalid X-Agy-Node-Protocol header',
          details: {
            localProtocol: 0,
            remoteProtocol: REMOTE_NODE_PROTOCOL_VERSION,
            minClientProtocol: REMOTE_NODE_MIN_CLIENT_PROTOCOL,
            remoteNodeVersion: nodeVersion,
          },
        },
      });
      return;
    }

    const compat = checkProtocolCompatibility(clientProtocol, {
      protocolVersion: REMOTE_NODE_PROTOCOL_VERSION,
      minClientProtocol: REMOTE_NODE_MIN_CLIENT_PROTOCOL,
      nodeVersion,
    });
    if (!compat.compatible) {
      sendJson(res, 426, {
        ok: false,
        error: {
          code: compat.code,
          message: 'Protocol version mismatch',
          details: {
            localProtocol: compat.localProtocol,
            remoteProtocol: compat.remoteProtocol,
            minClientProtocol: compat.minClientProtocol,
            remoteNodeVersion: nodeVersion,
          },
        },
      });
      return;
    }

    // 5. Client instance ID check on all non-health /node/v1/* routes.
    const clientId = normalizeClientInstanceId(
      getHeaderString(req, REMOTE_NODE_CLIENT_ID_HEADER),
    );
    if (!clientId) {
      sendJson(res, 400, {
        ok: false,
        error: {
          code: 'REMOTE_NODE_INVALID_CLIENT_ID',
          message: 'Invalid or missing X-Agy-Client-Id header',
        },
      });
      return;
    }

    if (method === 'GET' && pathname === '/node/v1/auth/status') return getAuthStatus(res);
    if (method === 'POST') {
      switch (pathname) {
        case '/node/v1/update':
        case '/node/v1/agy/upgrade':
        case '/node/v1/restart':
          return manage(pathname.slice('/node/v1/'.length), res, await readJsonBody(req, maxBodyBytes));
        case '/node/v1/auth/submit':
          return manage('auth/submit', res, await readJsonBody(req, Math.min(maxBodyBytes, 16_384)));
        case '/node/v1/update/check':
        case '/node/v1/auth/start':
        case '/node/v1/auth/cancel':
        case '/node/v1/auth/logout':
        case '/node/v1/auth/refresh-account':
          req.resume();
          return manage(pathname.slice('/node/v1/'.length), res, {});
      }
    }

    // 6. Dispatch /node/v1/* routes.
    if (method === 'GET' && pathname === '/node/v1/models') {
      await handleModels(clientId, res);
      return;
    }
    if (method === 'POST' && pathname === '/node/v1/quota/refresh') {
      await refreshQuota(res);
      return;
    }
    if (method === 'POST' && pathname === '/node/v1/workspace/sync') {
      await handleWorkspaceSync(clientId, req, res);
      return;
    }
    if (method === 'POST' && pathname === '/node/v1/sessions/ensure') {
      await handleSessionsEnsure(clientId, req, res);
      return;
    }
    if (method === 'POST' && pathname === '/node/v1/turns/prompt') {
      await handleTurnPrompt(clientId, req, res);
      return;
    }
    if (method === 'POST' && pathname === '/node/v1/reconnect') {
      await reconnectAcp(res);
      return;
    }

    const cancelMatch = TURN_CANCEL_PATH_RE.exec(pathname);
    if (method === 'POST' && cancelMatch && cancelMatch[1]) {
      handleTurnCancel(cancelMatch[1], res);
      return;
    }

    const transcriptMatch = TRANSCRIPT_PATH_RE.exec(pathname);
    if (method === 'GET' && transcriptMatch && transcriptMatch[1]) {
      handleTranscript(transcriptMatch[1], res);
      return;
    }

    sendJson(res, 404, {
      ok: false,
      error: { code: 'REMOTE_NODE_NOT_FOUND', message: 'Not found' },
    });
  };

  const beginTtOperation = (): (() => Promise<void>) => {
    activeTtOperations += 1;
    let released = false;
    return async () => {
      if (released) {
        return;
      }
      released = true;
      activeTtOperations = Math.max(0, activeTtOperations - 1);
      if (!isBusy() && transportResetPending) {
        await flushTransportReset();
      }
    };
  };

  const beginTtTurn = (): (() => Promise<void>) => {
    activeTtTurns += 1;
    activeTtOperations += 1;
    let released = false;
    return async () => {
      if (released) {
        return;
      }
      released = true;
      activeTtTurns = Math.max(0, activeTtTurns - 1);
      activeTtOperations = Math.max(0, activeTtOperations - 1);
      if (!isBusy() && transportResetPending) {
        await flushTransportReset();
      }
    };
  };

  const isTtAuthRequired = async (): Promise<boolean> => {
    if (auth.isExplicitlySignedOut()) {
      invalidateTtAuthStateOnce();
      return true;
    }
    const official = await probeOfficialAuthStatusCached();
    if (official === 'unauthenticated') {
      invalidateTtAuthStateOnce();
      return true;
    }
    if (official === 'authenticated') {
      ttAuthInvalidated = false;
      return false;
    }
    if (immediateAuthState() === 'authenticated' || positiveEvidence()) {
      ttAuthInvalidated = false;
      return false;
    }
    if (options.probeAuthState) {
      try {
        const tokenState = await options.probeAuthState();
        if (tokenState === 'unauthenticated') {
          invalidateTtAuthStateOnce();
          return true;
        }
        if (tokenState === 'authenticated') {
          ttAuthInvalidated = false;
        }
      } catch {
        // Token evidence unavailable; keep fail-open to the controller.
      }
    }
    // No negative evidence: a new controller round starts, so a later ACP
    // auth-invalidated callback must be able to clear tickets issued in it.
    ttAuthInvalidated = false;
    return false;
  };

  const probeTtAgyStatus = async (): Promise<{
    agyVersion: string;
    acpAvailable: boolean;
    versionProbeFailed: boolean;
  }> => {
    let acpAvailable = false;
    try {
      acpAvailable = Boolean(
        await (options.probeAgyAvailable
          ? options.probeAgyAvailable()
          : defaultProbeAgyAvailable()),
      );
    } catch {
      acpAvailable = false;
    }
    let agyVersion = '';
    let versionProbeFailed = false;
    try {
      const raw = await (options.probeAgyVersionFn ?? probeAgyVersion)(deps);
      if (typeof raw === 'string') {
        agyVersion = raw;
      }
    } catch {
      agyVersion = '';
      versionProbeFailed = true;
    }
    return { agyVersion, acpAvailable, versionProbeFailed };
  };

  ttBridge = createTtBridge({
    dataDir,
    nodeSecret: secret,
    pluginVersion: currentVersion,
    logger,
    now,
    env,
    agentHostDir,
    mainRateLimiter: rateLimiter,
    getTransportGeneration: () => transportGeneration,
    ensureTransportConnected,
    getActiveTransport: () => transport,
    claimSessionOwner: (sessionId, owner) => claimSessionOwner(sessionId, owner),
    assertSessionOwner: (sessionId, owner) => assertSessionOwner(sessionId, owner),
    prepareSessions(clientId) {
      // Backfill Wave 4 bindings before resetSession can remove them from the store.
      const ids = [...ownership.refresh().values()].filter(row => row.clientId === clientId &&
        !sessionOwners.has(normalizeSessionOwnerKey(row.id))).map(row => row.id);
      if (ids.length) ownership.remember(clientId, ids);
    },
    resolveSession(key) {
      const stored = ownership.refresh();
      const exact = stored.get(key);
      if (exact) return exact.id;
      const candidates = new Set([...stored.keys(), ...sessionOwners.keys()].filter(id => id.startsWith(key)));
      if (candidates.size !== 1) return undefined;
      return stored.get([...candidates][0]!)?.id;
    },
    ownedSessions(clientId) {
      const current = ownership.refresh();
      if (current !== indexedOwners) {
        indexedOwners = current;
        ownedIds.clear();
      }
      let ids = ownedIds.get(clientId);
      if (!ids) {
        ids = [...current.values()].filter(row => row.clientId === clientId &&
          sessionOwners.get(normalizeSessionOwnerKey(row.id))?.kind !== 'node').map(row => row.id);
        ownedIds.set(clientId, ids);
      }
      return ids;
    },
    get acpAppDataDir() { return resolveRemoteAppDataDir(); },
    maxRuntimes: options.ttMaxRuntimes ?? 8,
    accountSnapshot,
    manage,
    pinTtSession,
    isAdmissionBlocked: () =>
      maintenance || authTransition() || reconnecting || closing,
    beginTtTurn,
    beginTtOperation,
    isTtAuthRequired,
    notifyTtAuthInvalidated: () => invalidateTtAuthStateOnce(),
    probeAgyStatus: probeTtAgyStatus,
    ...(options.ttProbeCacheTtlMs !== undefined
      ? { probeCacheTtlMs: options.ttProbeCacheTtlMs }
      : {}),
    ...(options.ttFallbackModels ? { fallbackModels: options.ttFallbackModels } : {}),
  });

  const tlsCredentials = resolveTlsCredentials(options);
  const scheme = tlsCredentials ? 'https' : 'http';

  const requestListener = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    void handleRequest(req, res).catch((err) => {
      if (err instanceof UpdateError) {
        const details = {
          ...(err.manualCommand ? { manualCommand: err.manualCommand } : {}),
          ...(err.rolledBack !== undefined ? { rolledBack: err.rolledBack } : {}),
        };
        return sendJson(res, err.statusCode, {
          ok: false, error: { code: err.code, message: err.message, details },
        });
      }
      if (err instanceof HttpBodyError) {
        sendJson(res, err.statusCode, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return;
      }
      logger('error', 'unhandled remote-node request error');
      sendJson(res, 500, {
        ok: false,
        error: { code: 'REMOTE_NODE_INTERNAL_ERROR', message: 'Internal server error' },
      });
    });
  };

  const server: http.Server | https.Server = tlsCredentials
    ? https.createServer({ cert: tlsCredentials.cert, key: tlsCredentials.key }, requestListener)
    : http.createServer(requestListener);

  // Harden HTTP/TCP keep-alive for mobile LAN / VPN SSE streaming so idle
  // NAT/VPN hops or long thinking turns do not drop responses prematurely.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 0;
  server.on('connection', (socket) => {
    try {
      socket.setKeepAlive(true, 15_000);
    } catch {
      // Best-effort TCP keep-alive for mocked or already-closed sockets.
    }
  });

  const start = (): Promise<RemoteNodeServerAddress> =>
    new Promise<RemoteNodeServerAddress>((resolve, reject) => {
      if (closed) {
        reject(new Error('Server already closed'));
        return;
      }
      const onError = (err: Error): void => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        const boundHost = typeof addr === 'object' && addr ? addr.address : host;
        const formattedHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
        listeningAddress = {
          host: boundHost,
          port: boundPort,
          url: `${scheme}://${formattedHost}:${boundPort}`,
        };
        resolve(listeningAddress);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    closing = true;
    auth.dispose();
    for (const active of activeTurns.values()) {
      active.cancel();
    }
    activeTurns.clear();
    sessionMutex.clearAll();
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    const bridge = ttBridge;
    ttBridge = null;
    if (bridge) {
      try {
        await bridge.dispose();
      } catch {
        // Best-effort TT bridge disposal.
      }
    }
    await disposeTransport();
    listeningAddress = null;
  };

  return {
    server,
    start,
    close,
    getAddress: () => listeningAddress,
    getActiveTurnCount: () => activeTurns.size + activeTtTurns,
  };
}
