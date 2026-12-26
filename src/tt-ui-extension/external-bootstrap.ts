import { formatAcpChatLabel } from '../shared/usage-dashboard';
import { collectActivePresetSnapshot, trimPresetSnapshotForTrace, collectPromptSourceHints } from '../shared/ui/preset-snapshot';
import {
  ACP_TURN_TICKET_HEADER_NAME, ALLOWED_MAIN_TURN_TYPES, classifyHumanGestureEvent,
  isAllowedMainTurnPayload, mergeCustomIncludeHeadersYaml, normalizeMainTurnType,
  readChatIdentityFromContext, type MainTurnType,
} from '../shared/tavern-turn-gate';
import { allowsRemoteWebLogin, classifyEndpointSecurity } from '../shared/remote-node-protocol';
import {
  ACP_FRESHNESS_TICK_MS,
  ACP_QUOTA_COOLDOWN_FALLBACK_SEC,
  formatQuotaCooldownHint,
  mountAcpStatusBar,
  type AcpStatusBarHandle,
  type AcpStatusPresentation,
} from '../shared/ui/acp-status-bar';
import {
  createConsoleModal,
  type ConsoleModalHandle,
  type ConsoleTab,
} from '../shared/ui/console-modal';
import {
  createPromptInspectorModal,
  type PromptInspectorHandle,
} from '../shared/ui/prompt-inspector-modal';
import {
  createTurnErrorAlertModal,
  shouldShowPersistentTurnErrorModal,
  type TurnErrorAlertModalHandle,
} from '../shared/ui/turn-error-alert-modal';
import { normalizeAcpTurnErrorEvent } from '../shared/ui/acp-normalizers';
import {
  createToolPromptMacroSyncState,
  resetToolPromptMacroSyncState,
  syncToolPromptsBeforeSend,
  updateToolPromptMacroSyncCache,
} from '../shared/ui/tool-prompt-sync';
import type {
  AcpCacheFreshnessInfo,
  AcpContextUsage,
  AcpNodeMutatePayload,
  AcpTurnErrorEvent,
  OfficialQuotaSnapshot,
} from '../shared/ui/acp-types';
import {
  ACCEPTED_BRIDGE_MODEL_IDS, BRIDGE_MODEL_ID, ExternalBridgeError, TT_CLIENT_ID_HEADER_NAME, TtNodeClient,
  buildNodeV1Url, deleteNodeToken, isExactExternalBridgeV1Url, isModelRejected,
  isValidBridgeSecretToken, normalizeNodeEndpoint, parseNodePairingInput, readNodeToken,
  withDeadline,
  type ModelsResult, type NodePairingInput, type NodePairingParseResult, type PairResult,
  type StorageLike, type TtNodeClientOptions,
} from './external-client';
import {
  EXTENSION_KEY, ExternalBinding, TtBindingError, type BindingStage, type ReconcileResult,
  type TtNodeRecord,
} from './external-binding';
import {
  createTtHostAdapter, type HostOptions, type TtHostAdapter, type TtHostContext,
} from './tt-host-adapter';
import {
  EXTERNAL_BLOCK_HINT, EXTERNAL_CAPSULE_TOOLTIP, FRESH_CONFIRM_WINDOW_MS, mountExternalPanel,
  type CredentialState, type ExternalPanelActions, type ExternalRoute, type ExternalView,
  type NodeTestAuth, type NodeTestBackend, type NodeTestHealth, type NodeTestResult,
  type PairingPreview,
} from './external-panel';
import { TtPreferencesStore } from './tt-preferences';
import { TtUsageStore } from './tt-usage-store';
import { TtUsageSync } from './tt-usage-sync';
import {
  createTtConsoleClient,
  mergeTtAccount,
  type TtConsoleAddFromPayloadResult,
} from './tt-console-client';
import type { StatusResult } from './external-client';

type Handler = (...args: unknown[]) => unknown;
interface Events {
  on(name: string, fn: Handler): void;
  makeLast?(name: string, fn: Handler): void;
  off?(name: string, fn: Handler): void;
  removeListener?(name: string, fn: Handler): void;
}
interface Context extends TtHostContext {
  eventTypes?: Record<string, string>;
  powerUserSettings?: { continue_on_send?: boolean };
  chat?: { swipe_id?: number; swipes?: unknown[]; is_user?: boolean; is_system?: boolean }[];
  substituteParams?: (text: string) => string;
}
export interface BootOptions extends HostOptions {
  windowLike?: object;
  documentLike?: Document;
  getContext?: () => Context;
  host?: TtHostAdapter;
  storage?: StorageLike;
  indexedDB?: IDBFactory | null;
  now?: () => number;
  toast?: (message: string) => void;
  offlineReconnectDelaysMs?: readonly number[];
  onlineHealthPollMs?: number;
  hostRecoveryCooldownMs?: number;
  hostRecoveryRetryDelayMs?: number;
}

export function detectTauriTavernHost(win: unknown = typeof window === 'undefined' ? undefined : window) {
  const w = win as { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown } | undefined;
  return Boolean(w && (w.__TAURI__ || w.__TAURI_INTERNALS__));
}

interface ArmedTurn {
  type: MainTurnType;
  chatKey: string;
  bindingOpSeq: number;
  routeEpoch: number;
  chatEpoch: number;
  modelEpoch: number;
  sessionEpoch: number;
  turnSeq: number;
  nodeId: string;
  instanceId: string;
  expectedV1Url: string;
  expectedSecretId: string;
  createdAt: number;
  confirmedByGenerationStart: boolean;
}

interface NodeAuth {
  client: TtNodeClient;
  nodeId: string;
  instanceId: string;
  endpoint: string;
  v1Url: string;
  bridgeSecretId: string;
  uiToken: string;
}

interface TransactionOptions {
  skipRefresh?: boolean;
  fallback?: string;
  onError?: (error: unknown) => void;
}

interface ReportOptions {
  addPair?: boolean;
  hasCaPem?: boolean;
  scope?: 'global' | 'dialog';
}

const ROUTE_EVENT_KEYS = [
  'APP_READY', 'SETTINGS_LOADED', 'MAIN_API_CHANGED', 'CHATCOMPLETION_SOURCE_CHANGED',
  'CONNECTION_PROFILE_LOADED', 'MODEL_TARGET_LOADED', 'OAI_PRESET_CHANGED_AFTER',
] as const;
const SECRET_EVENT_KEYS = ['SECRET_WRITTEN', 'SECRET_DELETED', 'SECRET_ROTATED', 'SECRET_EDITED'] as const;
const ROUTE_INPUT_DEBOUNCE_MS = 180;
const GENERATION_CONFIRM_TTL_MS = 180_000;
const PRE_SEND_CONFIG_SYNC_TIMEOUT_MS = 1_500;
const PRE_SEND_TOOL_PROMPT_TIMEOUT_MS = 2_000;
const OFFLINE_RECONNECT_LOOPBACK_DELAYS_MS = [1_000] as const;
const ONLINE_HEALTH_POLL_LOOPBACK_MS = 1_000;
const FOCUS_LOOPBACK_PROBE_COOLDOWN_MS = 500;
const HOST_ONLINE_RECOVERY_COOLDOWN_MS = 3_000;
const HOST_ONLINE_RECOVERY_RETRY_DELAY_MS = 2_000;
export const TT_QUOTA_AUTO_COOLDOWN_MS = 15 * 60 * 1000;
export const QUOTA_AUTO_COOLDOWN_STORAGE_KEY = 'agy-tavern-bridge-tt:quota-auto-cooldown';
const QUOTA_AUTO_COOLDOWN_MAX_NODES = 64;
const ROUTE_INPUT_DEBOUNCE_IDS = new Set([
  'custom_api_url_text', 'custom_model_id', 'openai_custom_api_format', 'custom_api_format',
]);
const ROUTE_INPUT_CHANGE_IDS = new Set([
  'main_api', 'chat_completion_source', 'connection_profiles',
  'custom_api_url_text', 'custom_model_id', 'openai_custom_api_format', 'custom_api_format',
]);

const boots = new WeakMap<object, Promise<ExternalRuntime>>();

function sameNodeEndpoint(left: unknown, right: unknown): boolean {
  const a = normalizeNodeEndpoint(left);
  const b = normalizeNodeEndpoint(right);
  return a !== null && b !== null && a === b;
}

export type ExternalRuntime = Awaited<ReturnType<typeof start>>;
export function bootExternalAcpMode(options: BootOptions = {}): Promise<ExternalRuntime> {
  const win = options.windowLike ?? globalThis.window;
  const doc = options.documentLike ?? globalThis.document;
  const key = doc ?? win;
  const existing = boots.get(key);
  if (existing) return existing;
  const release = () => { if (boots.get(key) === task) boots.delete(key); };
  const task: Promise<ExternalRuntime> = Promise.resolve().then(() => start(options, win, doc, release))
    .catch(error => { release(); throw error; });
  boots.set(key, task);
  return task;
}

function describeBindingError(error: TtBindingError): string | null {
  const raw = error.message.replace(/^[A-Z][A-Z0-9_]+:\s*/, '').trim();
  switch (error.code) {
    case 'SECRET_MISSING':
      return '该节点的 Bridge 密钥已从 TT 密钥管理中被删除，请打开控制台「高级设置」重新粘贴配对串更新节点';
    case 'TOKEN_MISSING':
      return '本机缺少该节点的访问令牌，请打开控制台「高级设置」重新粘贴配对串更新节点';
    case 'INSTANCE_MISMATCH':
      return '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点';
    case 'GENERATION_IN_PROGRESS':
      return '正在生成回复，请先停止或等待回复完成后再操作';
    case 'OPERATION_BUSY':
      return '当前有另一项节点操作正在进行，请稍后重试';
    case 'PUBLIC_HTTP_CONFIRM_REQUIRED':
      return '该节点使用公网明文 HTTP，请勾选「我知晓明文公网传输风险」后再添加';
    case 'RECOVERY_REQUIRED':
      return raw || '存在未完成的绑定事务，请先在控制台或扩展抽屉中点击「一键重试恢复」';
    case 'MIGRATION_REQUIRED':
      return raw || '旧版配对记录尚未迁移，请先在控制台或扩展抽屉中点击「一键重试恢复」';
    case 'UNSUPPORTED_SCHEMA':
      return '绑定记录版本不兼容';
    case 'INSTANCE_CONFLICT':
      return raw || '节点实例冲突，请检查节点地址和已有节点';
    case 'NODE_NOT_FOUND':
      return raw || '目标节点不存在';
    case 'ACTIVE_NODE_MISSING':
      return raw || '没有可用的活跃节点，请先添加并启用节点';
    case 'INVALID_PAIRING':
    case 'INVALID_ENDPOINT':
      return raw || '配对串无效，请重新复制配对串';
    default:
      return raw || null;
  }
}

function describeError(error: unknown, fallback: string, options: ReportOptions = {}): string {
  if (error instanceof ExternalBridgeError) {
    switch (error.kind) {
      case 'rate_limited':
        return error.retryAfterSec && error.retryAfterSec > 0
          ? '请求频繁，请等待 ' + error.retryAfterSec + ' 秒再试'
          : '请求频繁，请稍后重试';
      case 'legacy_node':
        return '该节点版本过旧，请升级 remote-node 后重试';
      case 'unauthorized':
        return options.addPair
          ? '节点密钥不匹配，请重新复制配对串'
          : '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串更新节点';
      case 'acp_auth_required':
        return '节点需要登录 ACP，请打开控制台完成登录或在节点终端完成 agy 登录后重试';
      case 'insecure_transport_forbidden':
        return '公网明文 HTTP 禁止此敏感操作，请改用 HTTPS、局域网、VPN 或 SSH 隧道';
      case 'instance_mismatch':
        return '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点';
      case 'network':
      case 'offline':
        if (options.hasCaPem) {
          return '无法连接节点：检测到配对串包含自签名证书（caPem），请检查系统根证书信任、改用内网 HTTP，或使用正规 HTTPS 反代后重试';
        }
        if (options.addPair) {
          return '无法连接到节点：目标可能离线、网络/防火墙不通，或该节点仍为未升级的旧版 remote-node（缺少 TauriTavern 跨域支持）。请确认节点已启动并升级至最新版后重试';
        }
        return '节点离线或无法连接，请检查节点地址、网络或防火墙';
      case 'timeout':
        return '连接节点超时，请检查节点地址和网络';
      case 'not_found':
        return '节点接口不存在，请确认节点地址和节点版本';
      case 'invalid_response':
        return '节点响应格式不兼容，请升级 remote-node 后重试';
      case 'busy':
        return '节点正忙，请稍后重试';
      case 'server_error':
        return '节点服务异常，请稍后重试';
      case 'forbidden':
        return '节点拒绝访问，请检查网络与节点配置';
      case 'aborted':
        return '操作已取消';
      default:
        return fallback;
    }
  }
  if (error instanceof TtBindingError) {
    return describeBindingError(error) || fallback;
  }
  if (error instanceof Error && error.message) {
    if (options.hasCaPem && /network|timeout|certificate|tls/i.test(error.message)) {
      return '无法连接节点：检测到配对串包含自签名证书（caPem），请检查系统根证书信任、改用内网 HTTP，或使用正规 HTTPS 反代后重试';
    }
    if (/[\u4e00-\u9fff]/.test(error.message)) return error.message;
  }
  return fallback;
}

function describeProbeReason(reason: string): string {
  switch (reason) {
    case 'cancelled': return '探测被取消';
    case 'bypassed': return '状态检查被绕过';
    case 'timeout': return '探测超时';
    case 'http_error': return '状态接口返回错误';
    case 'api_error': return '节点接口返回错误';
    case 'model_missing': return '未返回可用桥接模型';
    case 'invalid_json': return '状态接口响应格式无效';
    case 'network_error': return '网络无法连接';
    default: return reason || '未知错误';
  }
}

function resolveStorage(win: object, provided?: StorageLike): StorageLike | undefined {
  if (provided) return provided;
  try {
    const s = (win as { localStorage?: StorageLike })?.localStorage ?? globalThis.localStorage;
    return typeof s?.getItem === 'function' && typeof s?.setItem === 'function' &&
      typeof s?.removeItem === 'function' ? s : undefined;
  } catch {
    return undefined;
  }
}

async function start(options: BootOptions, win: object, doc: Document, release: () => void) {
  const getContext = options.getContext ??
    (() => (win as { SillyTavern: { getContext(): Context } }).SillyTavern.getContext());
  const ctx = getContext();
  const result = options.host ? { ok: true as const, adapter: options.host }
    : await createTtHostAdapter(ctx, { ...options, documentLike: doc });
  if (!result.ok) throw new Error(result.reason);
  const host = result.adapter;
  const events = ctx.eventSource as Events;
  const now = options.now ?? Date.now;
  const { fetchImpl } = options;
  const storage = resolveStorage(win, options.storage);
  const toast = options.toast;
  const customOfflineReconnectDelays = Array.isArray(options.offlineReconnectDelaysMs) &&
    options.offlineReconnectDelaysMs.length > 0 &&
    options.offlineReconnectDelaysMs.every(ms => typeof ms === 'number' && Number.isFinite(ms) && ms > 0)
    ? options.offlineReconnectDelaysMs
    : null;
  const offlineReconnectDelays = customOfflineReconnectDelays ?? OFFLINE_RECONNECT_LOOPBACK_DELAYS_MS;
  const customOnlineHealthPollMs = typeof options.onlineHealthPollMs === 'number' &&
    Number.isFinite(options.onlineHealthPollMs) && options.onlineHealthPollMs > 0
    ? options.onlineHealthPollMs
    : null;
  const hostRecoveryCooldownMs = typeof options.hostRecoveryCooldownMs === 'number' &&
    Number.isFinite(options.hostRecoveryCooldownMs) && options.hostRecoveryCooldownMs >= 0
    ? options.hostRecoveryCooldownMs
    : HOST_ONLINE_RECOVERY_COOLDOWN_MS;
  const hostRecoveryRetryDelayMs = typeof options.hostRecoveryRetryDelayMs === 'number' &&
    Number.isFinite(options.hostRecoveryRetryDelayMs) && options.hostRecoveryRetryDelayMs > 0
    ? options.hostRecoveryRetryDelayMs
    : HOST_ONLINE_RECOVERY_RETRY_DELAY_MS;

  // 1. Independent TT preferences store (stable 32-char lowercase hex ttClientId).
  const preferences = new TtPreferencesStore(host);
  const clientId = () => preferences.getClientId();

  // 2. Local IndexedDB usage store (with bounded memory fallback) + incremental sync.
  const usageStore = new TtUsageStore({
    indexedDB: options.indexedDB,
    now,
  });

  const view: ExternalView = {
    route: 'unknown', credentialState: 'missing', nodes: [], activeNodeId: null,
    stage: 'UNBOUND', offline: false, working: false, busy: false,
    authorized: false, owned: false, loading: false,
    collapsed: false, externalMode: false, switchingToBridge: false,
    chatKey: '', selectedModel: '', models: [], error: '',
    nodeTests: {}, nodeTestPending: {},
  };

  let disposed = false;
  let manualBridgeCollapsed = false;
  let externalCollapsed = true;
  let appliedBarCollapsed: boolean | null = null;
  let syncingCollapseFromBootstrap = false;
  let observedRoute: ExternalRoute = 'unknown';
  let observedSecretSignature = '';
  let observedStage: BindingStage | null = null;
  let recoveryStageOverride = false;
  let bindingOpSeq = 0, routeEpoch = 0, chatEpoch = 0, turnSeq = 0;
  let modelEpoch = 0, sessionEpoch = 0, activeQuietDepth = 0;
  let quietStartedAt = 0;
  const inFlightTurns = new Map<number, ArmedTurn>();
  let pendingGesture: ArmedTurn | null = null;
  let signedTurnActive = false;
  let pendingRouteDirty = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let offlineReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let offlineReconnectAttempt = 0;
  let offlineReconnectInFlight = false;
  let onlineHealthTimer: ReturnType<typeof setTimeout> | undefined;
  let onlineHealthInFlight = false;
  let lastOnlineHealthProbeAt = 0;
  let hostRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let hostRecoveryInFlight = false;
  let lastHostRecoveryAt = 0;
  let syncingHostOnlineStatus = false;
  let routeInputTimer: ReturnType<typeof setTimeout> | undefined;
  let postTurnRouteTimer: ReturnType<typeof setTimeout> | undefined;
  let freshTimer: ReturnType<typeof setTimeout> | undefined;
  let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
  let freshArmedUntil = 0;
  let freshPending = false;
  let auth: NodeAuth | null = null;
  let binding!: ExternalBinding;
  let accountEpoch = 0, authStatusEpoch = 0, statusSeq = 0, modelSeq = 0;
  let activeRuntimeGeneration = '';
  let turnErrorBaselineGeneration = '';
  let lastSeenTurnErrorSeq = 0;
  let cachedContextUsage: AcpContextUsage | null = null;
  let cachedCacheFreshness: AcpCacheFreshnessInfo | null = null;
  let cachedSessionId: string | null = null;
  let cachedSessionTurnCount = 0;
  let cachedKeepAlivePendingOnce = false;
  let cachedQuota: OfficialQuotaSnapshot | null = null;
  let cachedAccountLabel = '';
  let cachedAuthenticated = false;
  let cachedAuthState: 'authenticated' | 'unauthenticated' | 'unknown' = 'unauthenticated';
  let unknownAuthRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let unknownAuthRetries = 0;
  let quotaRefreshing = false, quotaSeq = 0;
  let lastQuotaCooldownNotifyAt = 0;
  // Only retain unsaved attempts locally so a later write cannot resurrect
  // cooldowns another tab has explicitly cleared.
  const pendingQuotaAttempts = new Map<string, number>();
  let restoreConsoleTabOnInspectorClose: ConsoleTab | null = null;

  const toolPromptSyncState = createToolPromptMacroSyncState();
  const cleanup: (() => void)[] = [];
  const controller = new AbortController();
  const { signal } = controller;

  let panel!: ReturnType<typeof mountExternalPanel>;
  let statusBar!: AcpStatusBarHandle;
  let consoleModal!: ConsoleModalHandle;
  let turnErrorAlertModal!: TurnErrorAlertModalHandle;
  let promptInspector!: PromptInspectorHandle;

  function notify(message: string) {
    try { toast?.(message); } catch { /* Toast failures must not break bootstrap. */ }
  }

  function clearRetryTimer() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function clearOfflineReconnectTimer() {
    if (offlineReconnectTimer !== undefined) {
      clearTimeout(offlineReconnectTimer);
      offlineReconnectTimer = undefined;
    }
  }

  function resetOfflineReconnect() {
    clearOfflineReconnectTimer();
    offlineReconnectAttempt = 0;
  }

  function clearOnlineHealthTimer() {
    if (onlineHealthTimer !== undefined) {
      clearTimeout(onlineHealthTimer);
      onlineHealthTimer = undefined;
    }
  }

  function clearHostRecoveryTimer() {
    if (hostRecoveryTimer !== undefined) {
      clearTimeout(hostRecoveryTimer);
      hostRecoveryTimer = undefined;
    }
  }

  function clearUnknownAuthRetryTimer() {
    if (unknownAuthRetryTimer !== undefined) {
      clearTimeout(unknownAuthRetryTimer);
      unknownAuthRetryTimer = undefined;
    }
  }

  function scheduleUnknownAuthRetry(expectedNodeId: string, expectedEpoch: number) {
    if (disposed || unknownAuthRetryTimer !== undefined || unknownAuthRetries >= 1) return;
    unknownAuthRetries += 1;
    unknownAuthRetryTimer = setTimeout(() => {
      unknownAuthRetryTimer = undefined;
      if (disposed || accountEpoch !== expectedEpoch || view.activeNodeId !== expectedNodeId) return;
      if (cachedAuthState !== 'unknown' || cachedAuthenticated) return;
      void refreshStatus();
    }, 3_000);
    (unknownAuthRetryTimer as { unref?: () => void }).unref?.();
  }

  function isHostDisconnected(): boolean {
    try {
      const status = host.getOnlineStatus?.();
      if (typeof status !== 'string') return false;
      const trimmed = status.trim();
      return trimmed === '' || trimmed === 'no_connection';
    } catch {
      return false;
    }
  }

  function ensureHostOnlineStatus() {
    if (disposed || view.working || syncingHostOnlineStatus) return;
    if (view.offline || view.route !== 'bridge' || view.stage !== 'BOUND' || !view.owned) return;
    if (!authorized()) return;
    try {
      const current = host.getOnlineStatus?.();
      if (current === BRIDGE_MODEL_ID) return;
      syncingHostOnlineStatus = true;
      host.setOnlineStatus(BRIDGE_MODEL_ID);
    } catch {
      /* Best-effort host online status sync. */
    } finally {
      syncingHostOnlineStatus = false;
    }
  }

  function isDocumentHidden(): boolean {
    try {
      const state = doc as { visibilityState?: unknown; hidden?: unknown };
      return state.visibilityState === 'hidden' || state.hidden === true;
    } catch {
      return false;
    }
  }

  function isLoopbackEndpoint(endpoint: string): boolean {
    const sec = classifyEndpointSecurity(endpoint);
    return sec.ok && sec.category === 'loopback';
  }

  function canAttemptOfflineReconnect(manual = false): boolean {
    if (disposed || view.working || !view.offline) return false;
    if (view.route !== 'bridge' || view.stage !== 'BOUND') return false;
    if (view.credentialState !== 'valid') return false;
    const a = authorized();
    if (!a) return false;
    if (manual) return true;
    if (isDocumentHidden()) return false;
    return isLoopbackEndpoint(a.endpoint);
  }

  function resolveOnlineHealthPollMs(): number {
    return customOnlineHealthPollMs ?? ONLINE_HEALTH_POLL_LOOPBACK_MS;
  }

  function canAttemptOnlineHealthProbe(): boolean {
    if (disposed || view.working || view.offline) return false;
    if (view.route !== 'bridge' || view.stage !== 'BOUND') return false;
    if (view.credentialState !== 'valid') return false;
    const a = authorized();
    if (!a) return false;
    if (isDocumentHidden()) return false;
    return isLoopbackEndpoint(a.endpoint);
  }

  function syncConnectionTimers() {
    if (view.offline) {
      clearOnlineHealthTimer();
      if (!canAttemptOfflineReconnect(false)) {
        clearOfflineReconnectTimer();
        return;
      }
      if (offlineReconnectTimer !== undefined || offlineReconnectInFlight) return;
      const delay = offlineReconnectDelays[Math.min(offlineReconnectAttempt, offlineReconnectDelays.length - 1)] ?? 1_000;
      offlineReconnectTimer = setTimeout(() => {
        offlineReconnectTimer = undefined;
        void probeOfflineRecovery();
      }, delay);
      return;
    }
    resetOfflineReconnect();
    if (!canAttemptOnlineHealthProbe()) {
      clearOnlineHealthTimer();
      return;
    }
    if (onlineHealthTimer !== undefined || onlineHealthInFlight) return;
    const interval = resolveOnlineHealthPollMs();
    onlineHealthTimer = setTimeout(() => {
      onlineHealthTimer = undefined;
      void probeOnlineHealth();
    }, interval);
  }

  function clearFreshnessTimer() {
    if (freshnessTimer !== undefined) {
      clearTimeout(freshnessTimer);
      freshnessTimer = undefined;
    }
  }

  function scheduleFreshnessRepaint() {
    clearFreshnessTimer();
    if (disposed || view.collapsed || !cachedCacheFreshness?.lastTurnAt) return;
    freshnessTimer = setTimeout(() => {
      freshnessTimer = undefined;
      if (disposed || view.collapsed || !cachedCacheFreshness?.lastTurnAt) return;
      statusBar?.repaintCacheFreshness(now());
      scheduleFreshnessRepaint();
    }, ACP_FRESHNESS_TICK_MS);
  }

  function resetFreshSessionUi() {
    if (freshTimer !== undefined) {
      clearTimeout(freshTimer);
      freshTimer = undefined;
    }
    freshArmedUntil = 0;
    if (!freshPending) {
      statusBar?.setFreshSessionState('idle');
    }
  }

  function chatIdentity() {
    try { return readChatIdentityFromContext(getContext()); } catch { return null; }
  }

  function findActiveNode(): TtNodeRecord | null {
    if (!view.activeNodeId) return null;
    return view.nodes.find(n => n.id === view.activeNodeId) ?? null;
  }

  function readHostRecoveryReason(): string | undefined {
    try {
      const raw = host.extensionSettings[EXTENSION_KEY] as { recoveryReason?: unknown } | undefined;
      if (raw && typeof raw.recoveryReason === 'string') return raw.recoveryReason;
    } catch { /* Keep fallback recovery text. */ }
    return undefined;
  }

  function advanceAccountEpoch() {
    accountEpoch++;
    authStatusEpoch++;
    statusSeq++;
    quotaSeq++;
    quotaRefreshing = false;
    unknownAuthRetries = 0;
    clearUnknownAuthRetryTimer();
  }

  function mergedQuotaAutoAttempts(ts: number): Map<string, number> {
    const active = (at: number) =>
      Number.isFinite(at) && at > 0 && at <= ts && ts - at < TT_QUOTA_AUTO_COOLDOWN_MS;
    // Discard future attempts before comparing tabs so a rollback can start a new window.
    for (const [nodeId, at] of pendingQuotaAttempts) {
      if (!active(at)) pendingQuotaAttempts.delete(nodeId);
    }
    const attempts = new Map(pendingQuotaAttempts);
    try {
      const raw = storage?.getItem(QUOTA_AUTO_COOLDOWN_STORAGE_KEY);
      if (!raw) return attempts;
      const parsed = JSON.parse(raw) as { v?: unknown; nodes?: Record<string, unknown> } | null;
      if (!parsed || parsed.v !== 1 || !parsed.nodes || typeof parsed.nodes !== 'object' || Array.isArray(parsed.nodes)) {
        return attempts;
      }
      for (const [nodeId, value] of Object.entries(parsed.nodes)) {
        if (nodeId.trim() && typeof value === 'number' && active(value)) {
          attempts.set(nodeId, Math.max(attempts.get(nodeId) ?? 0, value));
        }
      }
    } catch {
      // Malformed or unavailable storage must never break runtime.
    }
    return attempts;
  }

  function persistQuotaAutoAttempts(ts: number, clearedNodeId?: string): void {
    const attempts = mergedQuotaAutoAttempts(ts);
    if (!storage) return;
    if (clearedNodeId) attempts.delete(clearedNodeId);
    try {
      const entries = Array.from(attempts);
      if (entries.length === 0) {
        storage.removeItem(QUOTA_AUTO_COOLDOWN_STORAGE_KEY);
      } else {
        entries.sort((a, b) => b[1] - a[1]);
        const nodes = Object.fromEntries(entries.slice(0, QUOTA_AUTO_COOLDOWN_MAX_NODES));
        storage.setItem(QUOTA_AUTO_COOLDOWN_STORAGE_KEY, JSON.stringify({ v: 1, nodes }));
      }
      pendingQuotaAttempts.clear();
    } catch {
      // Storage quota / privacy mode errors are non-fatal.
    }
  }

  function recordQuotaAutoAttempt(nodeId: string, ts: number = now()): void {
    if (!nodeId || !Number.isFinite(ts) || ts <= 0) return;
    pendingQuotaAttempts.set(nodeId, Math.trunc(ts));
    persistQuotaAutoAttempts(ts);
  }

  function clearQuotaAutoCooldown(nodeId: string): void {
    if (!nodeId) return;
    pendingQuotaAttempts.delete(nodeId);
    persistQuotaAutoAttempts(now(), nodeId);
  }

  /**
   * 仅基于 TT 本机时钟 `now()` 判断自动额度刷新是否处于 15 分钟冷却期内，
   * 绝不混用远端节点返回的 `fetchedAt`（防止跨主机时钟偏移绕过冷却）。
   */
  function isQuotaAutoRefreshInCooldown(nodeId: string): boolean {
    return mergedQuotaAutoAttempts(now()).has(nodeId);
  }

  function applyAccount(patch: ReturnType<typeof mergeTtAccount>) {
    const prevAuthState = cachedAuthState;
    const prevAccountLabel = cachedAccountLabel;
    // Startup authentication and repeated signed-out statuses retain failed attempts.
    const reauthenticated = prevAuthState === 'unauthenticated' && patch.authenticated;
    const switched = patch.accountLabel && prevAccountLabel && patch.accountLabel !== prevAccountLabel;
    const signedOut = cachedAuthenticated && patch.authState === 'unauthenticated';
    if ((reauthenticated || switched || signedOut) && (!patch.quota?.available || patch.quota.error)) {
      const resetNodeId = auth?.nodeId ?? binding.activeNodeId;
      if (resetNodeId) clearQuotaAutoCooldown(resetNodeId);
    }
    if (patch.reset) {
      advanceAccountEpoch();
      if (!patch.authenticated && patch.authState === 'unauthenticated') {
        modelSeq++;
        view.models = [];
        view.selectedModel = '';
        view.loading = false;
        statusBar?.closeModelMenu();
      }
    } else if (patch.authenticated || (patch.quota?.available && !patch.quota.error)) {
      // Fresh positive auth/quota evidence supersedes any older in-flight status/auth probe.
      statusSeq++;
      authStatusEpoch++;
    }
    cachedAccountLabel = patch.accountLabel;
    cachedAuthenticated = patch.authenticated;
    cachedAuthState = patch.authState;
    cachedQuota = patch.quota;
    if (cachedAuthState !== 'unknown') {
      unknownAuthRetries = 0;
      clearUnknownAuthRetryTimer();
    }
  }

  function resetNodeRuntimeCaches() {
    lastQuotaCooldownNotifyAt = 0;
    consoleModal?.invalidatePromptLayers();
    statusBar?.closeModelMenu();
    advanceAccountEpoch();
    modelSeq++;
    view.loading = false;
    signedTurnActive = false;
    activeRuntimeGeneration = '';
    turnErrorBaselineGeneration = '';
    lastSeenTurnErrorSeq = 0;
    cachedContextUsage = null;
    cachedCacheFreshness = null;
    cachedSessionId = null;
    cachedSessionTurnCount = 0;
    cachedKeepAlivePendingOnce = false;
    cachedQuota = null;
    cachedAccountLabel = '';
    cachedAuthenticated = false;
    cachedAuthState = 'unauthenticated';
    clearFreshnessTimer();
    resetToolPromptMacroSyncState(toolPromptSyncState);
  }

  function updateUsageOverviewBadge() {
    if (disposed || !statusBar) return;
    const chatKey = chatIdentity()?.chatKey;
    const overview = usageStore.getUsageOverview({
      sessionId: cachedSessionId ?? undefined,
      chatLabel: chatKey ? formatAcpChatLabel(chatKey) : undefined,
      nodeScope: preferences.getUsageNodeScope(),
      activeNodeId: view.activeNodeId ?? undefined,
    });
    statusBar.setCacheUsage(overview, null);
  }

  const usageSync = new TtUsageSync({
    store: usageStore,
    onUpdated: () => {
      if (disposed) return;
      updateUsageOverviewBadge();
      consoleModal?.invalidateUsage({ preserveDetailsFilter: true });
    },
  });

  function applyBindingSnapshot() {
    const store = binding.store;
    view.nodes = store?.nodes ?? [];
    view.activeNodeId = store?.activeNodeId ?? null;
    const record = store?.binding ?? binding.record;
    let stage = (record?.stage ?? 'UNBOUND') as BindingStage;
    let recoveryReason = record?.recoveryReason;
    const unfinishedCleanup = !!record && !view.working && (
      record.pendingDeleteSecretId != null ||
      (record.stage !== 'UNBOUND' && record.stage !== 'BOUND'));
    if (record?.stage === 'RECOVERY_REQUIRED' || unfinishedCleanup || recoveryStageOverride) {
      stage = 'RECOVERY_REQUIRED';
      if (!recoveryReason) recoveryReason = readHostRecoveryReason();
    }
    view.stage = stage;
    view.recoveryReason = recoveryReason;
    view.chatKey = chatIdentity()?.chatKey ?? '';
    return { node: findActiveNode(), record };
  }

  function readSecretSignature(): string {
    try {
      const list = host.currentCustomSecrets();
      return list.map(s => (s.active ? '*' : '') + s.id).sort().join('|');
    } catch {
      return 'unavailable';
    }
  }

  function invalidateTurnGate() {
    pendingGesture = null;
    activeQuietDepth = 0;
    routeEpoch++;
    bindingOpSeq++;
  }

  function revokeRuntimeForInstanceMismatch(message: string): string {
    auth = null;
    view.credentialState = 'instance_mismatch';
    view.authorized = false;
    view.owned = false;
    view.offline = false;
    view.models = [];
    view.selectedModel = '';
    view.loading = false;
    view.busy = false;
    view.health = undefined;
    resetNodeRuntimeCaches();
    invalidateTurnGate();
    return message;
  }

  function authMatchesNode(candidate: NodeAuth, node: TtNodeRecord): boolean {
    return candidate.nodeId === node.id &&
      candidate.instanceId === node.instanceId &&
      sameNodeEndpoint(candidate.endpoint, node.endpoint) &&
      candidate.v1Url === node.v1Url &&
      candidate.bridgeSecretId === node.bridgeSecretId;
  }

  function authorized(): NodeAuth | null {
    if (disposed || !auth || view.credentialState === 'instance_mismatch') return null;
    const r = binding.record;
    if (!r || r.stage !== 'BOUND') return null;
    const node = findActiveNode();
    if (!node) return null;
    if (r.targetNodeId !== node.id || r.targetV1Url !== node.v1Url || r.bridgeSecretId !== node.bridgeSecretId) return null;
    if (r.instanceId && r.instanceId !== auth.instanceId) return null;
    if (!authMatchesNode(auth, node)) return null;
    if (!isValidBridgeSecretToken(auth.uiToken)) return null;
    return auth;
  }

  function authMatchesBinding(candidate: NodeAuth): boolean {
    try {
      if (view.credentialState === 'instance_mismatch') return false;
      const store = binding.store;
      const r = store?.binding;
      if (!store || !r || r.stage !== 'BOUND' || !store.activeNodeId) return false;
      const node = store.nodes.find(n => n.id === store.activeNodeId);
      if (!node) return false;
      return store.activeNodeId === candidate.nodeId && authMatchesNode(candidate, node) &&
        r.targetNodeId === node.id && r.targetV1Url === node.v1Url &&
        r.bridgeSecretId === node.bridgeSecretId &&
        (!r.instanceId || r.instanceId === node.instanceId) &&
        isValidBridgeSecretToken(candidate.uiToken);
    } catch {
      return false;
    }
  }

  function handleUnauthorized(candidate: NodeAuth) {
    if (disposed || auth !== candidate) return;
    auth = null;
    try {
      const stored = readNodeToken(candidate.nodeId, storage);
      if (stored && stored.uiToken === candidate.uiToken) deleteNodeToken(candidate.nodeId, storage);
    } catch { /* Token cleanup must not break revocation. */ }
    view.credentialState = 'unauthorized';
    view.authorized = false;
    view.owned = false;
    view.models = [];
    view.selectedModel = '';
    view.loading = false;
    view.busy = false;
    view.health = undefined;
    clearRetryTimer();
    resetOfflineReconnect();
    clearOnlineHealthTimer();
    clearHostRecoveryTimer();
    resetNodeRuntimeCaches();
    invalidateTurnGate();
    view.error = '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串更新节点';
    render();
  }

  function authorizeNode(node: TtNodeRecord, explicitToken: string | undefined,
    credentialState: CredentialState = 'valid', stateOverride?: CredentialState): boolean {
    if (disposed) return false;
    let token = explicitToken;
    if (token === undefined) {
      const stored = readNodeToken(node.id, storage);
      if (!stored || !isValidBridgeSecretToken(stored.uiToken)) {
        auth = null;
        view.credentialState = 'missing';
        return false;
      }
      token = stored.uiToken;
    }
    if (!isValidBridgeSecretToken(token)) {
      auth = null;
      view.credentialState = 'missing';
      return false;
    }
    let nodeAuth: NodeAuth | null = null;
    const clientOptions: TtNodeClientOptions = {
      endpoint: node.endpoint,
      uiToken: token,
      clientId: clientId(),
      fetchImpl,
      onUnauthorized: () => { if (nodeAuth) handleUnauthorized(nodeAuth); },
    };
    const client = new TtNodeClient(clientOptions);
    nodeAuth = {
      client, nodeId: node.id, instanceId: node.instanceId, endpoint: node.endpoint,
      v1Url: node.v1Url, bridgeSecretId: node.bridgeSecretId, uiToken: token,
    };
    if (auth?.nodeId !== node.id || auth?.instanceId !== node.instanceId ||
        auth.uiToken !== token || !sameNodeEndpoint(auth.endpoint, node.endpoint)) {
      resetNodeRuntimeCaches();
      // Older nodes may omit auth evidence. A new connection has not confirmed sign-out.
      cachedAuthState = 'unknown';
    }
    auth = nodeAuth;
    view.credentialState = stateOverride ?? credentialState;
    return true;
  }

  function authorizeFromStorage(node: TtNodeRecord): boolean {
    if (disposed) return false;
    const stored = readNodeToken(node.id, storage);
    if (!stored) {
      auth = null;
      view.authorized = false;
      view.credentialState = 'missing';
      view.error = '本机缺少该节点的访问令牌，请打开控制台「高级设置」重新粘贴配对串更新节点';
      return false;
    }
    if (stored.instanceId !== node.instanceId || !sameNodeEndpoint(stored.endpoint, node.endpoint)) {
      const message = '本机访问令牌与节点地址或实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点';
      revokeRuntimeForInstanceMismatch(message);
      view.error = message;
      return false;
    }
    if (!stored.clientId) {
      applyReconcileStatus('legacy_token');
      return false;
    }
    if (stored.clientId !== clientId()) {
      auth = null;
      view.authorized = false;
      view.credentialState = 'unauthorized';
      view.error = '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串更新节点';
      return false;
    }
    if (!isValidBridgeSecretToken(stored.uiToken)) {
      auth = null;
      view.authorized = false;
      view.credentialState = 'unauthorized';
      view.error = '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串更新节点';
      return false;
    }
    return authorizeNode(node, stored.uiToken, 'valid');
  }

  function clearRuntimeAuth() {
    auth = null;
    view.authorized = false;
    view.owned = false;
    view.models = [];
    view.selectedModel = '';
    view.loading = false;
    view.busy = false;
    view.health = undefined;
    view.offline = false;
    resetNodeRuntimeCaches();
  }

  function computeRoute(node: TtNodeRecord | null): ExternalRoute {
    if (disposed) return 'unknown';
    let diagnostic: ReturnType<TtHostAdapter['readCurrentRoute']> | null = null;
    try {
      diagnostic = host.readCurrentRoute(node?.v1Url ?? null, node?.bridgeSecretId ?? null);
    } catch {
      diagnostic = null;
    }
    if (!diagnostic) {
      try {
        const live = getContext();
        return typeof live.mainApi === 'string' && live.mainApi ? 'external' : 'unknown';
      } catch {
        return 'unknown';
      }
    }
    if (!diagnostic.mainApi) return 'unknown';
    if (diagnostic.mainApi !== 'openai') return 'external';
    if (!diagnostic.chatCompletionSource) return 'unknown';
    if (diagnostic.chatCompletionSource !== 'custom') return 'external';
    if (!diagnostic.customUrl || !diagnostic.customUrl.trim()) return 'unknown';
    if (node) return diagnostic.matchesTarget ? 'bridge' : 'external';
    return 'external';
  }

  function syncRouteState() {
    if (disposed) return;
    const snapshot = applyBindingSnapshot();
    const node = snapshot.node;
    const nextRoute = computeRoute(node);
    const secretSig = readSecretSignature();
    const routeChanged = nextRoute !== observedRoute;
    const secretChanged = secretSig !== observedSecretSignature;
    const stageChanged = view.stage !== observedStage;
    if (routeChanged || secretChanged || stageChanged) {
      invalidateTurnGate();
      observedSecretSignature = secretSig;
      observedStage = view.stage;
    }
    if (routeChanged) {
      if (nextRoute === 'external' && node) externalCollapsed = true;
      observedRoute = nextRoute;
    }
    view.route = nextRoute;
    view.externalMode = nextRoute === 'external' && !!node;
    view.collapsed = view.externalMode ? externalCollapsed : manualBridgeCollapsed;
    let owned = false;
    if (node) {
      try { owned = host.readCurrentRoute(node.v1Url, node.bridgeSecretId).matchesTarget; }
      catch { owned = false; }
    }
    view.owned = owned;
    if (owned && node && view.stage === 'BOUND' && !view.working) {
      try {
        if (host.migrateLegacyBridgeModel?.(node.v1Url)) {
          getContext().saveSettingsDebounced?.();
        }
      } catch {
        /* Best-effort migration of legacy bridge model. */
      }
    }
    if (routeChanged && nextRoute === 'bridge' && !view.working && !auth &&
        node && owned && view.stage === 'BOUND' && view.credentialState === 'valid' &&
        authorizeFromStorage(node) && authorized()) {
      const restored = auth;
      void refreshStatus().then(ok => {
        if (ok && auth === restored && view.route === 'bridge') return Promise.all([refreshModels(), syncChat()]);
      });
    }
    view.authorized = !!authorized();
    view.chatKey = chatIdentity()?.chatKey ?? '';
    if (!node) {
      view.busy = false;
      view.loading = false;
    }
  }

  function report(error: unknown, fallback: string, reportOptions: ReportOptions = {}) {
    if (disposed) return;
    clearRetryTimer();
    const scope: 'global' | 'dialog' = reportOptions.scope ?? (reportOptions.addPair ? 'dialog' : 'global');
    if (error instanceof ExternalBridgeError && error.kind === 'rate_limited' &&
        error.retryAfterSec && error.retryAfterSec > 0) {
      const deadline = now() + error.retryAfterSec * 1000;
      const tick = () => {
        if (disposed) return;
        const seconds = Math.ceil((deadline - now()) / 1000);
        const message = seconds > 0 ? '请求频繁，请等待 ' + seconds + ' 秒再试' : '可以重试了';
        view.error = message;
        view.errorScope = scope;
        render();
        if (seconds > 0) {
          retryTimer = setTimeout(() => {
            if (!disposed && view.error === message) tick();
          }, 1000);
        }
      };
      tick();
      return;
    }
    view.error = describeError(error, fallback, reportOptions);
    view.errorScope = scope;
    render();
  }

  function blockedNotice() {
    if (disposed) return;
    notify(EXTERNAL_BLOCK_HINT);
    report(null, EXTERNAL_BLOCK_HINT);
  }

  function computeStatusPresentation(): AcpStatusPresentation {
    const activeNode = findActiveNode();
    if (view.stage === 'RECOVERY_REQUIRED') {
      return {
        label: '待恢复',
        status: 'error',
        title: view.recoveryReason || '存在未完成的绑定事务，请点击控制台或扩展抽屉重试恢复',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.switchingToBridge) {
      return {
        label: '切回中…',
        status: 'switching',
        title: '正在切回 ACP…',
        busy: true,
        route: 'switching',
        clickable: false,
      };
    }
    if (view.externalMode && activeNode) {
      return {
        label: '切回 ACP',
        status: 'external',
        title: EXTERNAL_CAPSULE_TOOLTIP,
        busy: false,
        route: 'external',
        clickable: !view.working,
      };
    }
    if (view.nodes.length === 0) {
      return {
        label: '待添加节点',
        status: 'disconnected',
        title: '尚未配置运行节点，请打开控制台添加远端节点',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (!activeNode) {
      return {
        label: '未启用节点',
        status: 'disconnected',
        title: '已保存远端节点，但当前尚未启用运行节点',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.credentialState === 'acp_auth_required') {
      return {
        label: '需登录 ACP',
        status: 'error',
        title: '节点需要登录 ACP，请打开控制台完成登录',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.credentialState === 'unauthorized') {
      return {
        label: '授权失效',
        status: 'error',
        title: '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.credentialState === 'missing') {
      return {
        label: '缺少令牌',
        status: 'error',
        title: '本机缺少该节点的访问令牌，请打开控制台「高级设置」重新配对',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.credentialState === 'instance_mismatch') {
      return {
        label: '实例不匹配',
        status: 'error',
        title: '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新配对',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.credentialState === 'legacy_node') {
      return {
        label: '节点过旧',
        status: 'error',
        title: '该节点版本过旧，请升级 remote-node 后重试',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.offline) {
      return {
        label: '节点离线',
        status: 'disconnected',
        title: '节点离线或无法连接，点击立即重连',
        busy: false,
        route: 'bridge',
        clickable: true,
      };
    }
    if (view.busy) {
      return {
        label: '生成中',
        status: 'generating',
        title: 'ACP 正在生成回复',
        busy: true,
        route: 'bridge',
        clickable: false,
      };
    }
    if (view.authorized && view.owned) {
      return {
        label: 'ACP 模式',
        status: 'connected',
        title: activeNode.name + ' · ACP 模式已就绪',
        busy: false,
        route: 'bridge',
        clickable: false,
      };
    }
    return {
      label: 'ACP 模式',
      status: 'ready',
      title: 'ACP 模式',
      busy: false,
      route: 'bridge',
      clickable: false,
    };
  }

  function syncStatusBarUi() {
    if (disposed || !statusBar) return;
    const activeNode = findActiveNode();
    const noNodes = view.nodes.length === 0;
    statusBar.setNoAvailableNodes(noNodes);

    const presentation = computeStatusPresentation();
    statusBar.setPresentation?.(presentation);

    if (!noNodes) {
      if (view.models.length > 0) {
        const modelOptions = view.selectedModel && !view.models.some((m) => m.id === view.selectedModel)
          ? [{ id: view.selectedModel, label: view.selectedModel }, ...view.models]
          : view.models;
        statusBar.setModelOptions(modelOptions, view.selectedModel);
      } else if (!view.loading) {
        statusBar.setModelUnavailable({
          selectedModel: view.selectedModel || undefined,
          reason: presentation.title,
        });
      }
      if (view.loading || view.offline || !activeNode || !view.authorized || view.credentialState !== 'valid' || view.models.length === 0) {
        statusBar.closeModelMenu();
        statusBar.modelSelect.disabled = true;
      }
    }

    const prefSnap = preferences.getSnapshot();
    statusBar.setSessionPolicy(prefSnap.preferences.acpSessionPolicy);
    statusBar.setAutoRefreshStatus?.(prefSnap.preferences.acpAutoRefresh, cachedSessionTurnCount);
    statusBar.setContextUsage(cachedContextUsage, null);
    statusBar.setCacheFreshness(cachedCacheFreshness, now());
    statusBar.setQuotaState(cachedQuota, {
      loading: quotaRefreshing,
      selectedModel: view.selectedModel,
      accountLabel: cachedAccountLabel,
      authenticated: cachedAuthenticated,
      authState: cachedAuthState,
    });
    updateUsageOverviewBadge();

    if (appliedBarCollapsed !== view.collapsed) {
      appliedBarCollapsed = view.collapsed;
      syncingCollapseFromBootstrap = true;
      try {
        statusBar.setCollapsed(view.collapsed);
      } finally {
        syncingCollapseFromBootstrap = false;
      }
    }
    scheduleFreshnessRepaint();
  }

  function syncConsoleModalState() {
    if (disposed || !consoleModal) return;
    const activeNode = findActiveNode();
    const prefSnap = preferences.getSnapshot();
    const presentation = computeStatusPresentation();
    consoleModal.updateState({
      pluginVersion: view.health?.pluginVersion,
      agyVersion: view.health?.agyVersion,
      engineMode: 'acp',
      statusText: presentation.label,
      selectedModel: view.selectedModel,
      acpSessionId: cachedSessionId ?? '',
      currentSessionId: cachedSessionId ?? '',
      contextUsage: cachedContextUsage,
      quota: cachedQuota,
      accountLabel: cachedAccountLabel,
      authenticated: cachedAuthenticated,
      authState: cachedAuthState,
      compatAssistantPrefill: prefSnap.preferences.compatAssistantPrefill,
      acpSessionPolicy: prefSnap.preferences.acpSessionPolicy,
      acpAutoCleanOnDirty: prefSnap.preferences.acpAutoCleanOnDirty,
      acpAutoRefresh: prefSnap.preferences.acpAutoRefresh,
      acpKeepAlive: prefSnap.preferences.acpKeepAlive,
      keepAlivePendingOnce: cachedKeepAlivePendingOnce,
      keepAliveChatKey: view.chatKey,
      sessionTurnCount: cachedSessionTurnCount,
      activeNodeId: activeNode?.id ?? '',
      activeNodeName: activeNode?.name ?? '',
      activeNodeType: 'remote',
      remoteNodeCount: view.nodes.length,
      localAgyAvailable: false,
      noAvailableNodes: view.nodes.length === 0,
      recoveryBanner:
        view.stage === 'RECOVERY_REQUIRED'
          ? {
              reason: view.recoveryReason || '存在未完成的绑定事务，请点击重试恢复。',
              onRetry: () => reconcile(true),
            }
          : null,
    });
  }

  function render() {
    if (disposed) return;
    view.chatKey = chatIdentity()?.chatKey ?? '';
    syncStatusBarUi();
    syncConsoleModalState();
    panel?.render(view);
    syncConnectionTimers();
  }

  /* ------------------------------------------------------------------ */
  /* Wave 3 turn-ticket gate (multi-node + clientId + tool-prompt sync) */
  /* ------------------------------------------------------------------ */

  function current(t: ArmedTurn): boolean {
    return !disposed && t.bindingOpSeq === bindingOpSeq && t.routeEpoch === routeEpoch &&
      t.chatEpoch === chatEpoch && t.modelEpoch === modelEpoch && t.sessionEpoch === sessionEpoch &&
      t.turnSeq === turnSeq &&
      now() - t.createdAt <= GENERATION_CONFIRM_TTL_MS &&
      chatIdentity()?.chatKey === t.chatKey;
  }

  function canSignNow(): NodeAuth | null {
    if (disposed || view.working) return null;
    const a = authorized();
    if (!a || view.route !== 'bridge') return null;
    const node = findActiveNode();
    if (!node || node.id !== a.nodeId) return null;
    try {
      if (!host.readCurrentRoute(a.v1Url, a.bridgeSecretId).matchesTarget) return null;
    } catch {
      return null;
    }
    return a;
  }

  function gesture(e: Event) {
    if (disposed || view.working || !e.isTrusted ||
        (e.type === 'keydown' && (e as KeyboardEvent).key !== 'Enter')) return;
    const target = e.target as Element | null;
    const key = e as KeyboardEvent;
    const live = getContext();
    const messages = live.chat;
    const row = target?.closest?.('.mes');
    let swipe = false;
    if (row && Array.isArray(messages) && messages.length > 1) {
      let mesIndex = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg && msg.is_system !== true) { mesIndex = i; break; }
      }
      const tail = mesIndex > 0 ? messages[mesIndex] : undefined;
      if (tail && !tail.is_user && row.getAttribute('mesid') === String(mesIndex)) {
        const swipesLen = Array.isArray(tail.swipes) && tail.swipes.length > 0 ? tail.swipes.length : 1;
        const rawId = tail.swipe_id;
        const swipeIdx = typeof rawId === 'number' && Number.isFinite(rawId) && rawId >= 0
          ? Math.min(Math.trunc(rawId), swipesLen - 1) : 0;
        swipe = swipeIdx >= swipesLen - 1;
      }
    }
    const type = classifyHumanGestureEvent({
      isTrusted: e.isTrusted, eventType: e.type, targetId: target?.id,
      targetMatches: selector => !!target?.closest?.(selector),
      key: key.key, shiftKey: key.shiftKey, ctrlKey: key.ctrlKey, altKey: key.altKey,
      metaKey: key.metaKey, isComposing: key.isComposing, repeat: key.repeat,
      inputText: (doc.getElementById('send_textarea') as HTMLTextAreaElement | null)?.value,
      continueOnSend: live.powerUserSettings?.continue_on_send, canSwipeCreateNewMessage: swipe,
    });
    if (!type) return;
    const beforeRoute = view.route;
    syncRouteState();
    if (view.route !== beforeRoute) render();
    const a = canSignNow();
    if (!a) return;
    const node = findActiveNode();
    if (!node) return;
    turnSeq++;
    const identity = chatIdentity();
    pendingGesture = identity ? {
      type, chatKey: identity.chatKey, bindingOpSeq, routeEpoch, chatEpoch, modelEpoch, sessionEpoch, turnSeq,
      nodeId: node.id, instanceId: a.instanceId,
      expectedV1Url: a.v1Url, expectedSecretId: a.bridgeSecretId,
      createdAt: now(), confirmedByGenerationStart: false,
    } : null;
  }

  function quietActive(): boolean {
    if (activeQuietDepth && now() - quietStartedAt > GENERATION_CONFIRM_TTL_MS) activeQuietDepth = 0;
    return activeQuietDepth > 0;
  }

  function generationStarted(type: unknown, generationOptions: unknown, dryRun: unknown) {
    if (disposed || view.working || dryRun === true) return;
    const opts = generationOptions && typeof generationOptions === 'object'
      ? generationOptions as Record<string, unknown> : undefined;
    const hasQuietPrompt = opts?.quiet_prompt === true ||
      (typeof opts?.quiet_prompt === 'string' && opts.quiet_prompt.trim().length > 0);
    const rawType = normalizeMainTurnType(type);
    if (rawType === 'quiet' || hasQuietPrompt) {
      if (!quietActive()) quietStartedAt = now();
      activeQuietDepth++;
      return;
    }
    if (!ALLOWED_MAIN_TURN_TYPES.has(rawType)) return;
    clearPostTurnRouteTimer();
    const mainType = (rawType || 'normal') as MainTurnType;
    const beforeRoute = view.route;
    syncRouteState();
    if (view.route !== beforeRoute) render();
    const a = canSignNow();
    if (!a) return;
    if (pendingGesture && current(pendingGesture) && pendingGesture.type === mainType &&
        pendingGesture.nodeId === a.nodeId && pendingGesture.expectedSecretId === a.bridgeSecretId) {
      pendingGesture.confirmedByGenerationStart = true;
      return;
    }
    const identity = chatIdentity();
    if (!identity) return;
    const node = findActiveNode();
    if (!node) return;
    turnSeq++;
    pendingGesture = {
      type: mainType, chatKey: identity.chatKey, bindingOpSeq, routeEpoch, chatEpoch, modelEpoch, sessionEpoch, turnSeq,
      nodeId: node.id, instanceId: a.instanceId,
      expectedV1Url: a.v1Url, expectedSecretId: a.bridgeSecretId,
      createdAt: now(), confirmedByGenerationStart: true,
    };
  }

  function triggerPostTurnSync() {
    if (!signedTurnActive) return;
    signedTurnActive = false;
    const a = authorized();
    const node = findActiveNode();
    if (!a || !node || view.route !== 'bridge') return;
    if (view.health?.capabilities?.usageDelta === true) {
      void usageSync.syncAfterTurn(
        {
          nodeId: node.id,
          nodeName: node.name,
          instanceId: node.instanceId,
          ttClientId: clientId(),
          client: a.client,
        },
        signal,
      );
    }
    void refreshStatus();
  }

  const POST_TURN_ROUTE_RETRY_DELAYS_MS = [0, 50, 200] as const;

  function clearPostTurnRouteTimer() {
    if (postTurnRouteTimer !== undefined) {
      clearTimeout(postTurnRouteTimer);
      postTurnRouteTimer = undefined;
    }
  }

  function syncPostTurnRoute(attempt = 0) {
    if (disposed || view.working) return;
    syncRouteState();
    if (disposed || view.working) return;
    let stillGenerating = false;
    try { stillGenerating = host.isGenerating(); } catch { stillGenerating = false; }
    if (!stillGenerating) {
      clearPostTurnRouteTimer();
      return;
    }
    const delay = POST_TURN_ROUTE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    clearPostTurnRouteTimer();
    postTurnRouteTimer = setTimeout(() => {
      postTurnRouteTimer = undefined;
      if (disposed || view.working) return;
      syncPostTurnRoute(attempt + 1);
      if (!disposed) render();
    }, delay);
  }

  function stopTurn() {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    if (quietActive()) { activeQuietDepth--; return; }
    pendingGesture = null;
    turnSeq++;
    view.busy = false;
    syncPostTurnRoute();
    render();
    triggerPostTurnSync();
  }

  function endTurn() {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    // Pre-turn sub-calls (SP Database / plot / quiet prompts) emit their own
    // GENERATION_STARTED/ENDED; they must never clear the main turn intent.
    if (quietActive()) {
      activeQuietDepth--;
      return;
    }
    if (pendingGesture && pendingGesture.confirmedByGenerationStart) {
      // Main generation ended before READY; drop the stale consumable intent.
      pendingGesture = null;
      turnSeq++;
    } else if (inFlightTurns.has(turnSeq)) {
      // Only revoke the ticket request bound to this ended main turn.
      turnSeq++;
    }
    view.busy = false;
    syncPostTurnRoute();
    render();
    triggerPostTurnSync();
  }

  function canAttachTurnTicket(data: unknown, t: ArmedTurn): data is Record<string, unknown> {
    if (disposed || view.working) return false;
    if (quietActive() || !current(t)) return false;
    const a = authorized();
    if (!a) return false;
    if (t.nodeId !== a.nodeId || t.instanceId !== a.instanceId ||
        t.expectedV1Url !== a.v1Url || t.expectedSecretId !== a.bridgeSecretId) return false;
    if (view.route !== 'bridge') return false;
    const node = findActiveNode();
    if (!node || node.id !== a.nodeId) return false;
    let liveDiagnostic: ReturnType<TtHostAdapter['readCurrentRoute']>;
    try {
      liveDiagnostic = host.readCurrentRoute(t.expectedV1Url, t.expectedSecretId);
    } catch {
      return false;
    }
    if (!liveDiagnostic.matchesTarget) return false;
    let settings: unknown;
    try { settings = getContext().chatCompletionSettings; } catch { return false; }
    if (data === settings) return false;
    if (!isAllowedMainTurnPayload(data, raw => isExactExternalBridgeV1Url(raw, t.expectedV1Url), {
      requireOpenAiCompatFormat: true, expectedModel: ACCEPTED_BRIDGE_MODEL_IDS, expectedSecretId: t.expectedSecretId,
    })) return false;
    const record = data as Record<string, unknown>;
    const payloadType = normalizeMainTurnType(record.type);
    if (payloadType && payloadType !== t.type) return false;
    const secretId = record.secret_id;
    if (secretId == null || secretId === '') {
      // Real TT CHAT_COMPLETION_SETTINGS_READY omits secret_id; verify the host's unique active secret independently.
      try {
        if (!host.readCurrentRoute(t.expectedV1Url, t.expectedSecretId).matchesTarget) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function ready(data: unknown) {
    if (disposed || view.working) return;
    const beforeRoute = view.route;
    syncRouteState();
    if (view.route !== beforeRoute) render();
    const t = pendingGesture;
    if (!t || !canAttachTurnTicket(data, t)) return;
    pendingGesture = null;
    // Reserve the next sequence for this local turn before yielding to another READY.
    t.turnSeq = ++turnSeq;
    const ticketSeq = t.turnSeq;
    inFlightTurns.set(ticketSeq, t);
    const a = authorized();
    if (!a) { inFlightTurns.delete(ticketSeq); return; }
    try {
      // 1. Best-effort sync of dirty preferences/promptLayers before sending (never blocks send).
      if (consoleClient.hasPendingConfigSync()) {
        await withDeadline(PRE_SEND_CONFIG_SYNC_TIMEOUT_MS, signal, () =>
          consoleClient.syncConfigIfDirty({ timeoutMs: PRE_SEND_CONFIG_SYNC_TIMEOUT_MS, silent: true }),
        ).catch(() => false);
        if (disposed || !canAttachTurnTicket(data, t)) return;
      }

      // 2. Best-effort tool-prompt macro expansion & hash-deduped sync (bounded, never blocks send).
      const record = data;
      let liveCtx: Context | undefined;
      let subFn: Context['substituteParams'];
      try {
        liveCtx = getContext();
        if (typeof liveCtx.substituteParams === 'function') subFn = liveCtx.substituteParams;
      } catch { /* Optional host context. */ }
      // Bind both requests to the original client and abort them at the same deadline.
      await withDeadline(PRE_SEND_TOOL_PROMPT_TIMEOUT_MS, signal, inner =>
        syncToolPromptsBeforeSend({
          chatKey: t.chatKey, substituteParams: subFn, state: toolPromptSyncState,
          client: {
            fetchPromptLayers: () => a.client.getPromptLayers({ scope: 'chat', chatKey: t.chatKey }, inner),
            syncAcpToolPrompts: request => a.client.syncToolPrompts(request, inner),
          },
        }),
      ).catch(() => undefined);
      if (!canAttachTurnTicket(data, t)) return;

      // Trace metadata is optional and independent of ticket authorization.
      let presetSnapshot, promptSourceHints;
      try { presetSnapshot = trimPresetSnapshotForTrace(collectActivePresetSnapshot(liveCtx)); } catch {}
      try { promptSourceHints = collectPromptSourceHints(liveCtx, record, { intent: t.type, substituteParams: subFn }); } catch {}
      const currentChatIdentity = chatIdentity()?.chatIdentity;
      const intent = await a.client.postHumanIntent({
        type: t.type, chatKey: t.chatKey,
        swiped: t.type === 'swipe', isContinue: t.type === 'continue', quiet: false,
        ...(presetSnapshot ? { presetSnapshot } : {}),
        ...(promptSourceHints ? { promptSourceHints } : {}),
        ...(currentChatIdentity ? { chatIdentity: currentChatIdentity } : {}),
      }, { timeoutMs: 4000, signal });
      if (auth !== a || !canAttachTurnTicket(data, t) || !intent.ticketToken.trim()) return;
      const intentGeneration =
        typeof intent.runtimeGeneration === 'string' && intent.runtimeGeneration
          ? intent.runtimeGeneration
          : activeRuntimeGeneration || (a.nodeId + ':' + a.instanceId);
      if (
        intentGeneration &&
        typeof intent.turnErrorSeq === 'number' &&
        Number.isSafeInteger(intent.turnErrorSeq) &&
        intent.turnErrorSeq >= 0
      ) {
        if (turnErrorBaselineGeneration !== intentGeneration) {
          turnErrorBaselineGeneration = intentGeneration;
          lastSeenTurnErrorSeq = intent.turnErrorSeq;
        }
      }
      if (view.offline) {
        view.offline = false;
        view.error = '';
        render();
      }
      let headersYaml = mergeCustomIncludeHeadersYaml(
        record.custom_include_headers, ACP_TURN_TICKET_HEADER_NAME, intent.ticketToken);
      headersYaml = mergeCustomIncludeHeadersYaml(
        headersYaml, TT_CLIENT_ID_HEADER_NAME, clientId());
      record.custom_include_headers = headersYaml;
      record.custom_prompt_post_processing = '';
      signedTurnActive = true;
    } catch (error) {
      if (!disposed && current(t)) {
        if (error instanceof ExternalBridgeError) {
          if (error.kind === 'acp_auth_required') view.credentialState = 'acp_auth_required';
          else if (error.kind === 'legacy_node') view.credentialState = 'legacy_node';
          else if (error.kind === 'network' || error.kind === 'offline' || error.kind === 'timeout') view.offline = true;
        }
        report(error, '未能获取本轮授权，请重试');
      }
    } finally {
      inFlightTurns.delete(ticketSeq);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Node status / model / chat operations                               */
  /* ------------------------------------------------------------------ */

  function snapshot() {
    const seq = bindingOpSeq, epoch = chatEpoch, session = sessionEpoch;
    return () => !disposed && seq === bindingOpSeq && epoch === chatEpoch && session === sessionEpoch;
  }

  function parseStatusTurnError(raw: unknown): (AcpTurnErrorEvent & { seq: number }) | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const seq = typeof rec.seq === 'number' && Number.isSafeInteger(rec.seq) && rec.seq > 0
      ? rec.seq
      : 0;
    if (!seq) return null;
    const normalized = normalizeAcpTurnErrorEvent(rec);
    if (!normalized.errorCode && !normalized.httpStatus) return null;
    return { ...normalized, seq };
  }

  function reconcileLastTurnError(status: StatusResult, nodeAuth: NodeAuth) {
    const generation =
      typeof status.runtimeGeneration === 'string' && status.runtimeGeneration
        ? status.runtimeGeneration
        : nodeAuth.nodeId + ':' + nodeAuth.instanceId;
    const parsed = parseStatusTurnError(status.lastTurnError);
    if (turnErrorBaselineGeneration !== generation) {
      // 首次连接、刷新页面、切节点或远端重启后的首次状态同步仅建立水位线，绝不误弹历史旧错误。
      turnErrorBaselineGeneration = generation;
      lastSeenTurnErrorSeq = parsed ? parsed.seq : 0;
      return;
    }
    if (!parsed || parsed.seq <= lastSeenTurnErrorSeq) return;
    lastSeenTurnErrorSeq = parsed.seq;
    if (shouldShowPersistentTurnErrorModal(parsed)) {
      turnErrorAlertModal?.show(parsed);
    }
    consoleModal?.refreshLogsIfVisible();
  }

  async function refreshStatus(): Promise<boolean> {
    if (disposed || view.working) return false;
    const valid = snapshot();
    const seq = ++statusSeq;
    const a = authorized();
    const latest = () => valid() && seq === statusSeq && authorized() === a;
    if (!a) return false;
    try {
      const healthClient = new TtNodeClient({ endpoint: a.endpoint, fetchImpl });
      const health = await healthClient.getHealth(signal);
      if (!latest()) return false;
      if (health.instanceId !== a.instanceId) {
        report(null, revokeRuntimeForInstanceMismatch(
          '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点'));
        return false;
      }
      view.health = health;
      const before = modelSeq;
      const status = await a.client.getStatus(chatIdentity()?.chatKey, signal);
      if (!latest()) return false;
      if (status.instanceId !== a.instanceId) {
        report(null, revokeRuntimeForInstanceMismatch(
          '节点实例已变更，请打开控制台「高级设置」重新粘贴配对串更新节点'));
        return false;
      }
      const wasOffline = view.offline;
      view.offline = false;
      if (wasOffline) view.error = '';
      view.busy = status.busy;
      view.credentialState = 'valid';
      if (before === modelSeq) view.selectedModel = status.selectedModel;

      // Capture Wave 5B extended status fields when present.
      if (typeof status.runtimeGeneration === 'string' && status.runtimeGeneration) {
        if (activeRuntimeGeneration && activeRuntimeGeneration !== status.runtimeGeneration) {
          resetToolPromptMacroSyncState(toolPromptSyncState);
        }
        activeRuntimeGeneration = status.runtimeGeneration;
        consoleClient.noteRemoteRuntimeState(
          a.nodeId,
          status.runtimeGeneration,
          status.appliedConfigRevision,
        );
      }
      cachedSessionId = status.acpSessionId ?? null;
      if (status.contextUsage !== undefined) cachedContextUsage = status.contextUsage;
      if (status.cacheFreshness !== undefined) cachedCacheFreshness = status.cacheFreshness;
      if (typeof status.sessionTurnCount === 'number' && Number.isFinite(status.sessionTurnCount)) {
        cachedSessionTurnCount = Math.max(0, Math.trunc(status.sessionTurnCount));
      }
      if (typeof status.keepAlivePendingOnce === 'boolean') {
        cachedKeepAlivePendingOnce = status.keepAlivePendingOnce;
      }
      const mergedAccount = mergeTtAccount({
        accountLabel: cachedAccountLabel,
        authenticated: cachedAuthenticated,
        authState: cachedAuthState,
        quota: cachedQuota,
      }, status);
      applyAccount(mergedAccount);
      consoleClient.noteQuotaSnapshot(mergedAccount.quota);
      if (cachedAuthState === 'unknown' && !cachedAuthenticated) {
        scheduleUnknownAuthRetry(a.nodeId, accountEpoch);
      }

      clearHostRecoveryTimer();
      ensureHostOnlineStatus();
      render();
      reconcileLastTurnError(status, a);

      // Re-push dirty local preferences/promptLayers if remote generation/revision drifted.
      if (consoleClient.hasPendingConfigSync()) {
        void consoleClient.syncConfigIfDirty({ silent: true });
      }
      // Pull incremental usage delta when remote supports it.
      if (health.capabilities?.usageDelta === true) {
        const node = findActiveNode();
        if (node && node.id === a.nodeId) {
          void usageSync.syncNode(
            {
              nodeId: node.id,
              nodeName: node.name,
              instanceId: node.instanceId,
              ttClientId: clientId(),
              client: a.client,
            },
            signal,
          );
        }
      }
      return true;
    } catch (error) {
      if (!latest()) return false;
      if (error instanceof ExternalBridgeError) {
        if (error.kind === 'unauthorized') {
          if (auth === a) handleUnauthorized(a);
          return false;
        }
        if (error.kind === 'acp_auth_required') {
          clearRetryTimer();
          view.credentialState = 'acp_auth_required';
          view.offline = false;
          view.error = describeError(error, '节点需要登录 ACP');
          render();
          return false;
        }
        if (error.kind === 'legacy_node') {
          view.credentialState = 'legacy_node';
          view.offline = false;
        } else if (error.kind === 'instance_mismatch') {
          report(error, revokeRuntimeForInstanceMismatch(
            '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点'));
          return false;
        } else if (error.kind === 'network' || error.kind === 'offline' || error.kind === 'timeout') {
          view.offline = true;
          view.busy = false;
        }
      }
      report(error, '无法读取节点状态');
      return false;
    }
  }

  async function refreshModels(): Promise<void> {
    if (disposed || view.working) return;
    syncRouteState();
    if (disposed || view.route !== 'bridge') return;
    const a = authorized();
    if (!a) return;
    const seq = ++modelSeq;
    view.loading = true;
    render();
    try {
      const result: ModelsResult = await a.client.getModels({ refresh: true, signal });
      if (auth !== a || seq !== modelSeq || view.route !== 'bridge') return;
      view.models = result.ok && result.available ? result.models : [];
      view.selectedModel = result.selectedModel;
      if (!view.models.length) view.error = '模型列表暂不可用';
    } catch (error) {
      if (auth === a && seq === modelSeq && view.route === 'bridge') {
        if (error instanceof ExternalBridgeError && error.kind === 'acp_auth_required') {
          view.credentialState = 'acp_auth_required';
        } else if (error instanceof ExternalBridgeError &&
            (error.kind === 'network' || error.kind === 'offline' || error.kind === 'timeout')) {
          view.offline = true;
        }
        report(error, '无法获取模型列表');
      }
    } finally {
      if (auth === a && seq === modelSeq) {
        view.loading = false;
        render();
      }
    }
  }

  async function setModel(model: string): Promise<void> {
    if (disposed || view.working) return;
    modelEpoch++;
    pendingGesture = null;
    syncRouteState();
    if (view.route !== 'bridge' || !authorized()) {
      if (view.route === 'external') blockedNotice();
      return;
    }
    const a = authorized();
    if (!a || !model) return;
    if (view.models.length === 0 && !cachedAuthenticated && cachedAuthState === 'unauthenticated') {
      statusBar?.closeModelMenu();
      return;
    }
    const seq = ++modelSeq;
    ++statusSeq;
    view.error = '';
    view.loading = true;
    render();
    try {
      const result = await a.client.setModel(model, chatIdentity()?.chatKey, signal);
      if (auth !== a || seq !== modelSeq) return;
      view.selectedModel = result.selectedModel;
      if (isModelRejected(result)) {
        view.error = '模型切换被拒绝，已保留服务端实际模型';
        notify(view.error);
      }
    } catch (error) {
      if (auth === a && seq === modelSeq) {
        if (error instanceof ExternalBridgeError && error.kind === 'acp_auth_required') {
          view.credentialState = 'acp_auth_required';
        }
        report(error, '模型切换失败');
      }
    } finally {
      if (auth === a && seq === modelSeq) {
        view.loading = false;
        render();
      }
    }
  }

  async function syncChat(): Promise<void> {
    const a = authorized();
    const identity = chatIdentity();
    if (disposed || !a || !identity || view.route !== 'bridge') return;
    const valid = snapshot();
    try {
      const result = await a.client.setActiveChat(identity.chatKey, identity.chatIdentity, signal);
      if (valid() && view.route === 'bridge' && result.chatKey !== identity.chatKey) {
        report(null, '聊天同步失败');
      }
    } catch (error) {
      if (valid() && view.route === 'bridge') {
        if (error instanceof ExternalBridgeError && error.kind === 'acp_auth_required') {
          view.credentialState = 'acp_auth_required';
        }
        report(error, '聊天同步失败');
      }
    }
  }

  async function chatChanged(): Promise<void> {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    chatEpoch++;
    sessionEpoch++;
    invalidateTurnGate();
    resetFreshSessionUi();
    syncRouteState();
    if (disposed) return;
    render();
    if (view.route === 'bridge' && authorized()) {
      await Promise.all([syncChat(), refreshStatus()]);
    }
  }

  function freshBlocked(): boolean {
    if (disposed) return true;
    if (view.working) return true;
    syncRouteState();
    if (view.route === 'external' && findActiveNode()) {
      blockedNotice();
      return true;
    }
    if (view.busy || host.isGenerating()) {
      report(null, '正在生成回复，请先停止或等待回复完成后再换新会话');
      return true;
    }
    const a = authorized();
    const live = chatIdentity();
    if (!a || view.route !== 'bridge' || !live) {
      report(null, '请先连接并打开聊天');
      return true;
    }
    return false;
  }

  async function freshSession(explicitChatKey?: string, explicitModel?: string): Promise<boolean> {
    if (disposed) return false;
    sessionEpoch++;
    pendingGesture = null;
    activeQuietDepth = 0;
    if (freshBlocked()) return false;
    const a = authorized();
    const identity = chatIdentity();
    const key = (explicitChatKey && explicitChatKey.trim()) || identity?.chatKey || '';
    if (!a || !key) return false;
    const session = sessionEpoch;
    const opSeq = bindingOpSeq;
    const route = routeEpoch;
    const chat = chatEpoch;
    const valid = () => !disposed && sessionEpoch === session && bindingOpSeq === opSeq &&
      routeEpoch === route && chatEpoch === chat;
    view.error = '';
    try {
      const result = await a.client.freshSession(key, explicitModel || view.selectedModel || undefined, signal);
      if (!valid() || auth !== a) return false;
      if (result.ok && result.reset && result.chatKey === key) {
        cachedContextUsage = null;
        cachedCacheFreshness = null;
        cachedSessionId = null;
        cachedSessionTurnCount = 0;
        render();
        return true;
      }
    } catch (error) {
      if (valid() && auth === a) {
        if (error instanceof ExternalBridgeError && error.kind === 'acp_auth_required') {
          view.credentialState = 'acp_auth_required';
        }
        report(error, '换新会话失败');
      }
      return false;
    }
    report(null, '换新会话失败');
    return false;
  }

  async function handleFreshSessionClick(): Promise<void> {
    if (disposed || freshPending) return;
    if (view.externalMode || view.switchingToBridge) {
      blockedNotice();
      resetFreshSessionUi();
      return;
    }
    if (freshBlocked()) {
      resetFreshSessionUi();
      return;
    }
    if (now() < freshArmedUntil) {
      if (freshTimer !== undefined) {
        clearTimeout(freshTimer);
        freshTimer = undefined;
      }
      freshArmedUntil = 0;
      freshPending = true;
      statusBar.setFreshSessionState('pending');
      try {
        const done = await freshSession();
        if (disposed) return;
        freshPending = false;
        if (done) {
          statusBar.setFreshSessionState('done');
          freshTimer = setTimeout(() => {
            freshTimer = undefined;
            if (!disposed && !freshPending) statusBar.setFreshSessionState('idle');
          }, 2_000);
        } else {
          statusBar.setFreshSessionState('idle');
        }
      } finally {
        freshPending = false;
      }
      return;
    }
    resetFreshSessionUi();
    freshArmedUntil = now() + FRESH_CONFIRM_WINDOW_MS;
    statusBar.setFreshSessionState('armed');
    freshTimer = setTimeout(() => {
      freshTimer = undefined;
      freshArmedUntil = 0;
      if (!disposed && !freshPending) statusBar.setFreshSessionState('idle');
    }, FRESH_CONFIRM_WINDOW_MS);
  }

  /* ------------------------------------------------------------------ */
  /* Transactions                                                        */
  /* ------------------------------------------------------------------ */

  async function transaction(run: () => Promise<void>, txOptions: TransactionOptions = {}): Promise<void> {
    if (disposed || view.working) return;
    let failed = false;
    const previousAuth = auth;
    syncRouteState();
    invalidateTurnGate();
    resetFreshSessionUi();
    view.working = true;
    view.error = '';
    view.errorScope = 'global';
    view.authorized = false;
    view.owned = false;
    view.loading = false;
    clearRetryTimer();
    clearOfflineReconnectTimer();
    clearOnlineHealthTimer();
    clearHostRecoveryTimer();
    render();
    try {
      await run();
    } catch (error) {
      if (!disposed) {
        failed = true;
        if (previousAuth && authMatchesBinding(previousAuth)) auth = previousAuth;
        if (txOptions.onError) txOptions.onError(error);
        else report(error, txOptions.fallback ??
          (host.isGenerating() ? '正在生成回复，请先停止或等待回复完成后再操作' : '操作失败，请检查节点状态、授权和密钥状态'));
      }
    } finally {
      if (!disposed) {
        const wasDirty = pendingRouteDirty;
        pendingRouteDirty = false;
        if (auth && !authMatchesBinding(auth)) auth = null;
        if (wasDirty) {
          try { await host.readCustomSecrets(); } catch { /* Keep current route if secrets read fails. */ }
        }
        if (!disposed) {
          view.working = false;
          syncRouteState();
          render();
        } else {
          view.working = false;
        }
      }
    }
    if (disposed || failed || txOptions.skipRefresh) return;
    const seq = bindingOpSeq;
    if (view.route === 'bridge' && authorized()) {
      const ok = await refreshStatus();
      if (!disposed && ok && seq === bindingOpSeq && view.route === 'bridge' && authorized()) {
        void refreshQuotaSilently(false);
        await Promise.all([syncChat(), refreshModels()]);
      }
    }
  }

  function applyReconcileStatus(status: ReconcileResult['status']) {
    recoveryStageOverride = status === 'recovery_required';
    const node = findActiveNode();
    const token = node ? readNodeToken(node.id, storage) : null;
    const clientMatches = token?.clientId === clientId();
    const tokenReady = !!(node && token && token.instanceId === node.instanceId &&
      sameNodeEndpoint(token.endpoint, node.endpoint) && clientMatches &&
      isValidBridgeSecretToken(token.uiToken));
    view.offline = false;
    const mismatched = !tokenReady && !!token && clientMatches;
    if (status === 'external_api' && token && !token.clientId) status = 'legacy_token';
    switch (status) {
      case 'ready':
        view.credentialState = 'valid';
        if (node && tokenReady) authorizeNode(node, token!.uiToken, 'valid');
        else {
          auth = null;
          view.authorized = false;
          if (mismatched) {
            view.credentialState = 'instance_mismatch';
            invalidateTurnGate();
          } else if (token && !clientMatches) {
            view.credentialState = 'unauthorized';
          } else {
            view.credentialState = 'missing';
          }
        }
        break;
      case 'external_api':
        if (tokenReady) {
          view.credentialState = 'valid';
        } else if (mismatched) {
          revokeRuntimeForInstanceMismatch(
            '本机访问令牌与节点地址或实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点');
        } else {
          auth = null;
          view.authorized = false;
          view.credentialState = token && !clientMatches ? 'unauthorized' : 'missing';
        }
        break;
      case 'unbound':
        clearRuntimeAuth();
        view.credentialState = 'missing';
        break;
      case 'recovery_required':
        view.stage = 'RECOVERY_REQUIRED';
        if (!view.recoveryReason) view.recoveryReason = readHostRecoveryReason();
        view.error = view.recoveryReason || '存在未完成的绑定事务，请先在控制台或扩展抽屉中点击「一键重试恢复」';
        break;
      case 'node_offline':
        view.offline = true;
        if (node && tokenReady) authorizeNode(node, token!.uiToken, 'valid');
        else {
          auth = null;
          view.authorized = false;
          if (mismatched) {
            revokeRuntimeForInstanceMismatch(
              '本机访问令牌与节点地址或实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点');
            view.offline = true;
          } else {
            view.credentialState = 'missing';
          }
        }
        view.error = '节点离线，请检查节点地址和网络';
        break;
      case 'legacy_node':
        view.credentialState = 'legacy_node';
        if (node && tokenReady) authorizeNode(node, token!.uiToken, 'legacy_node');
        else { auth = null; view.authorized = false; }
        view.error = '该节点版本过旧，请升级 remote-node 后重试';
        break;
      case 'legacy_token':
        auth = null;
        view.authorized = false;
        view.credentialState = 'unauthorized';
        view.error = '旧版令牌尚未绑定客户端，请在控制台「高级设置」重新粘贴配对串完成客户端绑定';
        break;
      case 'token_missing':
        auth = null;
        view.authorized = false;
        view.credentialState = 'missing';
        view.error = '本机缺少该节点的访问令牌，请打开控制台「高级设置」重新粘贴配对串更新节点';
        break;
      case 'token_invalid':
        auth = null;
        view.authorized = false;
        view.credentialState = 'unauthorized';
        view.error = '节点授权已失效，请打开控制台「高级设置」重新粘贴配对串更新节点';
        break;
      case 'instance_mismatch':
        revokeRuntimeForInstanceMismatch(
          '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点');
        view.credentialState = 'instance_mismatch';
        view.error = '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点';
        break;
      case 'acp_auth_required':
        view.credentialState = 'acp_auth_required';
        if (node && tokenReady) authorizeNode(node, token!.uiToken, 'acp_auth_required');
        else {
          auth = null;
          view.authorized = false;
          if (mismatched) invalidateTurnGate();
        }
        view.error = '节点需要登录 ACP，请打开控制台完成登录或在节点终端完成 agy 登录后重试';
        break;
      case 'unsupported_schema':
        auth = null;
        view.authorized = false;
        view.error = '绑定记录版本不兼容';
        break;
    }
  }

  function reconcile(retry = false): Promise<void> {
    return transaction(async () => {
      const result = await (retry ? binding.retryRecovery(signal) : binding.reconcileStartup(signal));
      if (disposed) return;
      syncRouteState();
      if (disposed) return;
      applyReconcileStatus(result.status);
    }, { onError: error => report(error, '恢复或校准节点状态失败，请检查节点与密钥配置') });
  }

  async function probeOnlineHealth(): Promise<boolean> {
    clearOnlineHealthTimer();
    if (onlineHealthInFlight || !canAttemptOnlineHealthProbe()) return false;
    if (view.busy || host.isGenerating()) {
      syncConnectionTimers();
      return false;
    }
    const seq = bindingOpSeq;
    const a = authorized();
    if (!a) return false;
    onlineHealthInFlight = true;
    lastOnlineHealthProbeAt = now();
    try {
      const healthClient = new TtNodeClient({ endpoint: a.endpoint, fetchImpl });
      const health = await healthClient.getHealth(signal);
      if (disposed || seq !== bindingOpSeq || authorized() !== a || view.route !== 'bridge') return false;
      if (health.instanceId !== a.instanceId) {
        report(null, revokeRuntimeForInstanceMismatch(
          '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点'));
        return false;
      }
      view.health = health;
      clearHostRecoveryTimer();
      ensureHostOnlineStatus();
      return true;
    } catch (error) {
      if (disposed || seq !== bindingOpSeq || authorized() !== a || view.route !== 'bridge') return false;
      if (error instanceof ExternalBridgeError &&
          (error.kind === 'network' || error.kind === 'offline' || error.kind === 'timeout')) {
        view.offline = true;
        view.busy = false;
        report(error, '节点离线或无法连接，请检查节点地址、网络或防火墙');
      }
      return false;
    } finally {
      onlineHealthInFlight = false;
      syncConnectionTimers();
    }
  }

  async function maybeRecoverDisconnectedHost(
    recoveryOptions: { allowDelayedRetry?: boolean; force?: boolean } = {},
  ): Promise<boolean> {
    if (disposed || view.working || syncingHostOnlineStatus || hostRecoveryInFlight) return false;
    if (isDocumentHidden()) return false;
    if (view.route !== 'bridge' || view.stage !== 'BOUND' || !view.owned) return false;
    if (view.credentialState !== 'valid') return false;
    if (view.busy || host.isGenerating()) return false;
    const a = authorized();
    if (!a || !isHostDisconnected()) return false;
    const ts = now();
    if (!recoveryOptions.force && lastHostRecoveryAt > 0 && ts - lastHostRecoveryAt < hostRecoveryCooldownMs) {
      return false;
    }
    clearHostRecoveryTimer();
    hostRecoveryInFlight = true;
    lastHostRecoveryAt = ts;
    const seq = bindingOpSeq;
    const wasOffline = view.offline;
    const hadModels = view.models.length > 0;
    try {
      const ok = await refreshStatus();
      if (disposed || seq !== bindingOpSeq || authorized() !== a || view.route !== 'bridge') {
        return false;
      }
      if (ok) {
        ensureHostOnlineStatus();
        if (wasOffline || !hadModels) {
          void refreshQuotaSilently(false);
          await Promise.all([syncChat(), refreshModels()]);
        }
        return true;
      }
      if (recoveryOptions.allowDelayedRetry && !isDocumentHidden() && isHostDisconnected()) {
        hostRecoveryTimer = setTimeout(() => {
          hostRecoveryTimer = undefined;
          void maybeRecoverDisconnectedHost({ allowDelayedRetry: false, force: true });
        }, hostRecoveryRetryDelayMs);
      }
      return false;
    } finally {
      hostRecoveryInFlight = false;
    }
  }

  async function probeOfflineRecovery(probeOptions: { resetBackoff?: boolean; manual?: boolean } = {}): Promise<boolean> {
    if (probeOptions.resetBackoff) offlineReconnectAttempt = 0;
    clearOfflineReconnectTimer();
    const manual = probeOptions.manual === true;
    if (offlineReconnectInFlight || !canAttemptOfflineReconnect(manual)) return false;
    offlineReconnectInFlight = true;
    const seq = bindingOpSeq;
    const a = authorized();
    try {
      const ok = await refreshStatus();
      if (disposed || !ok || seq !== bindingOpSeq || authorized() !== a || view.route !== 'bridge') {
        if (!disposed && view.offline) {
          offlineReconnectAttempt = Math.min(offlineReconnectAttempt + 1, offlineReconnectDelays.length - 1);
          if (manual) notify(view.error || '节点仍离线或无法连接，请检查节点服务后重试');
        }
        return false;
      }
      offlineReconnectAttempt = 0;
      view.error = '';
      render();
      void refreshQuotaSilently(false);
      await Promise.all([syncChat(), refreshModels()]);
      return true;
    } finally {
      offlineReconnectInFlight = false;
      syncConnectionTimers();
    }
  }

  async function refresh(): Promise<void> {
    if (disposed || view.working) return;
    view.error = '';
    clearRetryTimer();
    clearOfflineReconnectTimer();
    syncRouteState();
    render();
    if (view.route === 'external' && findActiveNode()) return;
    const a = authorized();
    if (!a) {
      const node = findActiveNode();
      if (node && view.stage === 'BOUND') {
        const token = readNodeToken(node.id, storage);
        if (token) { await reconcile(false); return; }
        view.credentialState = 'missing';
        report(null, '本机缺少该节点的访问令牌，请打开控制台「高级设置」重新粘贴配对串更新节点');
        return;
      }
      render();
      return;
    }
    if (view.route !== 'bridge') return;
    const seq = bindingOpSeq;
    const wasOffline = view.offline;
    const ok = await refreshStatus();
    if (!disposed && ok && seq === bindingOpSeq && view.route === 'bridge' && authorized()) {
      if (wasOffline) {
        void refreshQuotaSilently(false);
        await Promise.all([syncChat(), refreshModels()]);
      } else {
        await refreshModels();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Node management                                                     */
  /* ------------------------------------------------------------------ */

  function previewPairing(rawUri: string): PairingPreview {
    const parsed: NodePairingParseResult = parseNodePairingInput(
      typeof rawUri === 'string' ? rawUri.trim() : '');
    if (!parsed.ok) return { ok: false, code: parsed.code, error: parsed.message, message: parsed.message };
    const existing = binding.nodes.find(n => n.endpoint === parsed.endpoint);
    const preview: PairingPreview = {
      ok: true,
      name: parsed.name,
      endpoint: parsed.endpoint,
      v1Url: parsed.v1Url,
      hasCaPem: parsed.hasCaPem,
      requiresInsecureConfirm: parsed.requiresInsecureConfirm,
      securityCategory: parsed.securityCategory,
    };
    if (existing) preview.updatesExistingName = existing.name;
    return preview;
  }

  async function executeAddAndActivate(
    pairing: NodePairingInput,
    opts: { allowInsecurePublicHttp?: boolean; note?: string; editedId?: string; activate?: boolean } = {},
  ): Promise<TtConsoleAddFromPayloadResult> {
    if (disposed || view.working) {
      return { ok: false, error: '当前有另一项节点操作正在进行，请稍后重试', errorCode: 'OPERATION_BUSY' };
    }
    if (pairing.requiresInsecureConfirm && opts.allowInsecurePublicHttp !== true) {
      const msg = '该节点使用公网明文 HTTP，请勾选「我知晓明文公网传输风险」后再添加';
      report(null, msg, { scope: 'dialog' });
      return { ok: false, error: msg, errorCode: 'PUBLIC_HTTP_CONFIRM_REQUIRED' };
    }
    if (host.isGenerating()) {
      const msg = '正在生成回复，请先停止或等待回复完成后再添加节点';
      report(null, msg, { scope: 'dialog' });
      return { ok: false, error: msg, errorCode: 'GENERATION_IN_PROGRESS' };
    }
    let outcome: TtConsoleAddFromPayloadResult = { ok: false, error: '添加节点失败' };
    await transaction(async () => {
      try {
        const tempClient = new TtNodeClient({
          endpoint: pairing.endpoint,
          clientId: clientId(),
          fetchImpl,
        });
        const pairResult: PairResult = await tempClient.pair(pairing.secret, signal);
        signal.throwIfAborted();
        const input = {
          pairing,
          pairResult,
          note: opts.note,
          allowInsecurePublicHttp: opts.allowInsecurePublicHttp === true,
          signal,
        };
        const committed = opts.editedId
          ? await binding.updateNodeCredentials(opts.editedId, input, { activate: Boolean(opts.activate) })
          : await binding.addAndActivateNode(input);
        pairing.secret = '';
        if (disposed) return;
        // Persist ttClientId / preferences once a node has been durably added.
        void preferences.ensurePersisted().catch(() => {});
        delete view.nodeTests[committed.node.id];
        delete view.nodeTestPending[committed.node.id];
        if (binding.activeNodeId !== committed.node.id) {
          if (committed.tokenError) view.error = committed.tokenError;
          outcome = { ok: true, node: committed.node };
          return;
        }
        authorizeNode(committed.node, pairResult.uiToken, 'valid');
        view.offline = false;
        view.selectedModel = '';
        view.models = [];
        view.health = undefined;
        if (committed.tokenError) view.error = committed.tokenError;
        else if (!committed.owned) view.error = '节点已保存，但酒馆连接尚未指向该节点';
        outcome = { ok: true, node: committed.node };
      } finally {
        pairing.secret = '';
      }
    }, {
      skipRefresh: !!opts.editedId && opts.editedId !== binding.activeNodeId && !opts.activate,
      onError: error => {
        const msg = describeError(error, '添加节点失败，请检查配对串、节点地址和网络', {
          addPair: true,
          hasCaPem: pairing.hasCaPem,
        });
        const errorCode =
          error instanceof TtBindingError
            ? error.code
            : error instanceof ExternalBridgeError
              ? error.kind
              : undefined;
        report(error, '添加节点失败，请检查配对串、节点地址和网络', {
          addPair: true,
          hasCaPem: pairing.hasCaPem,
        });
        outcome = {
          ok: false,
          error: msg,
          errorCode,
          recoveryRequired: binding.record?.stage === 'RECOVERY_REQUIRED',
        };
      },
    });
    return outcome;
  }

  async function addAndActivateNode(rawUri: string,
    addOptions: { allowInsecurePublicHttp?: boolean; note?: string } = {}): Promise<boolean> {
    if (disposed || view.working) return false;
    const parsed = parseNodePairingInput(typeof rawUri === 'string' ? rawUri.trim() : '');
    if (!parsed.ok) { report(null, parsed.message, { scope: 'dialog' }); return false; }
    const res = await executeAddAndActivate(parsed, addOptions);
    return res.ok;
  }

  async function addAndActivateFromPayload(
    payload: AcpNodeMutatePayload, editedId?: string,
  ): Promise<TtConsoleAddFromPayloadResult> {
    const endpoint = normalizeNodeEndpoint(payload.endpoint);
    if (!endpoint) {
      return { ok: false, error: '节点地址无效。', errorCode: 'INVALID_ENDPOINT' };
    }
    const security = classifyEndpointSecurity(endpoint);
    if (!security.ok) {
      return { ok: false, error: security.message, errorCode: security.code };
    }
    const secret = typeof payload.secret === 'string' ? payload.secret.trim() : '';
    if (!secret) {
      return { ok: false, error: '新增远端节点必须填写访问密钥。', errorCode: 'INVALID_PAIRING' };
    }
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!name || name.length > 48) {
      return { ok: false, error: '节点名称不能为空且不能超过 48 个字符。', errorCode: 'INVALID_PAIRING' };
    }
    const caPem = typeof payload.tlsCaPem === 'string' && payload.tlsCaPem.trim()
      ? payload.tlsCaPem.trim()
      : undefined;
    const pairing: NodePairingInput = {
      name,
      endpoint,
      secret,
      ...(caPem ? { caPem } : {}),
      hasCaPem: Boolean(caPem),
      securityCategory: security.category,
      requiresInsecureConfirm: security.requiresInsecureConfirm,
      v1Url: buildNodeV1Url(endpoint),
    };
    return executeAddAndActivate(pairing, {
      editedId, activate: payload.activate,
      allowInsecurePublicHttp: payload.allowInsecurePublicHttp === true,
      note: payload.note,
    });
  }

  async function verifyRemoteInstanceBeforeTakeover(target: TtNodeRecord): Promise<void> {
    const knownMismatch =
      (view.credentialState === 'instance_mismatch' &&
        (target.id === view.activeNodeId || target.id === binding.activeNodeId)) ||
      view.nodeTests[target.id]?.health.status === 'instance_mismatch';
    const healthClient = new TtNodeClient({ endpoint: target.endpoint, fetchImpl });
    let health: Awaited<ReturnType<TtNodeClient['getHealth']>>;
    try {
      health = await healthClient.getHealth(signal);
    } catch (error) {
      if (error instanceof ExternalBridgeError && error.kind === 'instance_mismatch') {
        throw new TtBindingError('INSTANCE_MISMATCH',
          '节点实例与记录不一致，请打开控制台「高级设置」重新粘贴配对串更新节点。');
      }
      if (knownMismatch) {
        throw new TtBindingError('INSTANCE_MISMATCH',
          '该节点先前存在实例身份不匹配，且当前无法验证远端实例一致，请重新粘贴配对串更新节点。');
      }
      return;
    }
    if (health.instanceId !== target.instanceId) {
      throw new TtBindingError('INSTANCE_MISMATCH',
        '节点实例与记录不一致，请打开控制台「高级设置」重新粘贴配对串更新节点。');
    }
  }

  async function switchNode(nodeId: string): Promise<boolean> {
    if (disposed || view.working) return false;
    const target = binding.nodes.find(n => n.id === nodeId);
    if (!target) { report(null, '目标节点不存在'); return false; }
    if (host.isGenerating()) {
      report(null, '正在生成回复，请先停止或等待回复完成后再切换节点');
      return false;
    }
    syncRouteState();
    if (binding.activeNodeId === nodeId && view.route === 'bridge' && authorized()) { render(); return true; }
    let success = false;
    await transaction(async () => {
      await verifyRemoteInstanceBeforeTakeover(target);
      if (disposed) return;
      const result = await binding.switchNode(nodeId, { signal });
      if (disposed) return;
      view.offline = false;
      view.busy = false;
      view.models = [];
      view.selectedModel = '';
      view.health = undefined;
      usageSync.cancelDelayedRetry();
      success = authorizeFromStorage(result.node);
    }, {
      onError: error => {
        if (binding.activeNodeId === nodeId && error instanceof TtBindingError) {
          if (error.code === 'TOKEN_MISSING' || error.code === 'INSTANCE_MISMATCH' ||
              error.code === 'ACTIVE_NODE_MISSING') {
            auth = null;
            view.authorized = false;
            view.owned = false;
            view.credentialState = error.code === 'INSTANCE_MISMATCH' ? 'instance_mismatch' : 'missing';
            if (error.code === 'INSTANCE_MISMATCH') invalidateTurnGate();
          }
        }
        report(error, '切换节点失败，请检查节点状态和授权');
      },
    });
    return success && !!authorized();
  }

  async function deleteNode(nodeId: string): Promise<boolean> {
    if (disposed || view.working) return false;
    const target = binding.nodes.find(n => n.id === nodeId);
    if (!target) { report(null, '目标节点不存在'); return false; }
    if (host.isGenerating()) {
      report(null, '正在生成回复，请先停止或等待回复完成后再删除节点');
      return false;
    }
    let success = false;
    await transaction(async () => {
      const result = await binding.deleteNode(nodeId);
      if (disposed) return;
      consoleModal?.invalidatePromptLayers();
      delete view.nodeTests[nodeId];
      delete view.nodeTestPending[nodeId];
      clearQuotaAutoCooldown(nodeId);
      usageSync.cancelDelayedRetry(nodeId);
      if (!result.activeNodeId) {
        clearRuntimeAuth();
        view.credentialState = 'missing';
        view.error = '';
      } else if (auth?.nodeId === nodeId) {
        const nextNode = result.store.nodes.find(n => n.id === result.activeNodeId);
        if (nextNode) authorizeFromStorage(nextNode);
        else { clearRuntimeAuth(); view.credentialState = 'missing'; }
      }
      success = true;
    }, { onError: error => report(error, '删除节点失败，请稍后重试') });
    return success;
  }

  async function reattachActiveNode(): Promise<boolean> {
    if (disposed || view.working || view.switchingToBridge) return false;
    syncRouteState();
    if (view.route === 'bridge' && authorized()) { render(); return true; }
    const target = findActiveNode();
    if (!target) {
      report(null, '没有可重新接入的活跃节点，请打开控制台「高级设置」添加并启用节点');
      return false;
    }
    if (host.isGenerating() || view.busy) {
      const message = '请等待生成结束后再切回 ACP';
      notify(message);
      report(null, message);
      return false;
    }
    view.switchingToBridge = true;
    view.error = '';
    render();
    let success = false;
    try {
      await transaction(async () => {
        await verifyRemoteInstanceBeforeTakeover(target);
        if (disposed) return;
        const result = await binding.reattachActiveNode({ signal });
        if (disposed) return;
        view.offline = false;
        view.busy = false;
        view.models = [];
        view.selectedModel = '';
        view.health = undefined;
        success = authorizeFromStorage(result.node);
      }, {
        onError: error => {
          if (error instanceof TtBindingError) {
            if (error.code === 'TOKEN_MISSING' || error.code === 'INSTANCE_MISMATCH' ||
                error.code === 'ACTIVE_NODE_MISSING') {
              auth = null;
              view.authorized = false;
              view.owned = false;
              view.credentialState = error.code === 'INSTANCE_MISMATCH' ? 'instance_mismatch' : 'missing';
              if (error.code === 'INSTANCE_MISMATCH') invalidateTurnGate();
            }
          }
          report(error, '切回 ACP 失败，请检查节点配置后重试');
        },
      });
    } finally {
      if (!disposed) {
        view.switchingToBridge = false;
        render();
      }
    }
    return success && !!authorized();
  }

  async function testNode(nodeId: string): Promise<NodeTestResult | null> {
    if (disposed || view.working) return null;
    if (!view.working) syncRouteState();
    const node = binding.nodes.find(n => n.id === nodeId);
    if (!node) { report(null, '目标节点不存在'); return null; }
    if (view.nodeTestPending[nodeId]) return null;
    clearRetryTimer();
    view.error = '';
    view.nodeTestPending = { ...view.nodeTestPending, [nodeId]: true };
    render();
    try {
      const startedAt = now();
      let healthResult: NodeTestHealth;
      let instanceMismatch = false;
      try {
        const healthClient = new TtNodeClient({ endpoint: node.endpoint, fetchImpl });
        const health = await healthClient.getHealth(signal);
        if (disposed) return null;
        const latencyMs = Math.max(0, Math.round(now() - startedAt));
        if (health.instanceId !== node.instanceId) {
          instanceMismatch = true;
          healthResult = {
            reachable: true, online: false, status: 'instance_mismatch', latencyMs,
            instanceId: health.instanceId, detail: '节点实例与记录不一致',
          };
        } else {
          healthResult = {
            reachable: true, online: true, status: 'ok', latencyMs, instanceId: health.instanceId,
            pluginVersion: health.pluginVersion, agyVersion: health.agyVersion,
          };
        }
      } catch (error) {
        if (disposed) return null;
        if (error instanceof ExternalBridgeError && error.kind === 'legacy_node') {
          healthResult = {
            reachable: true, online: false, status: 'legacy_node', latencyMs: null,
            detail: describeError(error, '该节点版本过旧'),
          };
        } else if (error instanceof ExternalBridgeError && error.kind === 'instance_mismatch') {
          instanceMismatch = true;
          healthResult = {
            reachable: true, online: false, status: 'instance_mismatch', latencyMs: null,
            detail: describeError(error, '节点实例不匹配'),
          };
        } else {
          healthResult = {
            reachable: false, online: false, status: 'unreachable', latencyMs: null,
            detail: describeError(error, '节点不可达'),
          };
        }
      }

      const markInstanceMismatch = (observedInstanceId?: string): void => {
        instanceMismatch = true;
        healthResult = {
          ...healthResult,
          reachable: true,
          online: false,
          status: 'instance_mismatch',
          ...(observedInstanceId ? { instanceId: observedInstanceId } : {}),
          detail: '节点实例与记录不一致',
        };
        if (nodeId === view.activeNodeId || nodeId === binding.activeNodeId) {
          const message = '本机访问令牌与节点实例不匹配，请打开控制台「高级设置」重新粘贴配对串更新节点';
          revokeRuntimeForInstanceMismatch(message);
          view.error = message;
        }
      };

      if (instanceMismatch) {
        markInstanceMismatch(healthResult.instanceId);
      }

      let authResult: NodeTestAuth;
      let backendResult: NodeTestBackend;
      if (instanceMismatch) {
        const detail = '实例身份不匹配，已跳过凭据探测';
        authResult = { ok: false, status: 'skipped', detail };
        backendResult = { ok: false, status: 'skipped', reason: 'instance_mismatch', detail };
      } else {
        const stored = readNodeToken(node.id, storage);
        const liveAuth = auth;
        const uiToken = stored?.uiToken ?? (liveAuth && liveAuth.nodeId === node.id ? liveAuth.uiToken : undefined);
        if (stored && (stored.instanceId !== node.instanceId || !sameNodeEndpoint(stored.endpoint, node.endpoint))) {
          markInstanceMismatch();
          authResult = { ok: false, status: 'skipped', detail: '本机访问令牌与节点实例或地址不匹配，已跳过凭据探测' };
        } else if (!uiToken || !isValidBridgeSecretToken(uiToken)) {
          authResult = { ok: false, status: 'token_missing', detail: '本机缺少该节点的访问令牌' };
        } else {
          try {
            const statusClient = new TtNodeClient({
              endpoint: node.endpoint,
              uiToken,
              clientId: clientId(),
              fetchImpl,
            });
            const status = await statusClient.getStatus(undefined, signal);
            if (status.instanceId !== node.instanceId) {
              markInstanceMismatch(status.instanceId);
              authResult = { ok: false, status: 'skipped', detail: '节点实例不匹配，已跳过后续探测' };
            } else {
              authResult = { ok: true, status: 'valid' };
            }
          } catch (error) {
            if (disposed) return null;
            if (error instanceof ExternalBridgeError) {
              if (error.kind === 'instance_mismatch') {
                markInstanceMismatch();
                authResult = { ok: false, status: 'skipped', detail: '节点实例不匹配，已跳过后续探测' };
              } else if (error.kind === 'acp_auth_required') {
                authResult = { ok: false, status: 'acp_auth_required', detail: '节点需要登录 ACP' };
              } else if (error.kind === 'unauthorized') {
                authResult = { ok: false, status: 'token_invalid', detail: '节点授权已失效' };
              } else if (error.kind === 'legacy_node') {
                authResult = { ok: false, status: 'unreachable', detail: '节点协议过旧' };
              } else {
                authResult = { ok: false, status: 'unreachable', detail: describeError(error, '节点状态接口不可达') };
              }
            } else {
              authResult = { ok: false, status: 'unreachable', detail: describeError(error, '节点状态接口不可达') };
            }
          }
        }

        if (instanceMismatch) {
          backendResult = {
            ok: false, status: 'skipped', reason: 'instance_mismatch',
            detail: '实例身份不匹配，已跳过凭据探测',
          };
        } else {
          backendResult = { ok: false, status: 'skipped' };
          if (node.bridgeSecretId) {
            try {
              const probe = await host.probeChatCompletionsStatus({
                customUrl: node.v1Url, expectedV1Url: node.v1Url, secretId: node.bridgeSecretId,
                timeoutMs: 15_000, signal,
              });
              if (disposed) return null;
              if (probe.ok) {
                backendResult = { ok: true, status: 'ok' };
              } else {
                backendResult = {
                  ok: false, status: 'failed', reason: probe.reason,
                  detail: probe.detail ?? describeProbeReason(probe.reason),
                };
              }
            } catch (error) {
              if (disposed) return null;
              backendResult = {
                ok: false, status: 'failed', reason: 'thrown',
                detail: describeError(error, '后端探测失败'),
              };
            }
          }
        }
      }

      const nodeTestResult: NodeTestResult = {
        testedAt: now(),
        online: healthResult.online,
        latencyMs: healthResult.latencyMs,
        authStatus: authResult.status,
        backendStatus: backendResult.status,
        health: healthResult, auth: authResult, backend: backendResult,
      };
      if (!disposed && binding.nodes.some(n => n.id === nodeId)) {
        view.nodeTests = { ...view.nodeTests, [nodeId]: nodeTestResult };
      }
      return nodeTestResult;
    } finally {
      if (!disposed) {
        const nextPending = { ...view.nodeTestPending };
        delete nextPending[nodeId];
        view.nodeTestPending = nextPending;
        render();
      }
    }
  }

  function setCollapsed(collapsed: boolean) {
    if (disposed) return;
    if (view.route === 'external' && !!findActiveNode()) externalCollapsed = collapsed;
    else manualBridgeCollapsed = collapsed;
    view.collapsed = view.route === 'external' && !!findActiveNode()
      ? externalCollapsed : manualBridgeCollapsed;
    render();
  }

  async function refreshQuotaSilently(force = false): Promise<void> {
    if (disposed || quotaRefreshing) return;
    const a = authorized();
    if (
      !a ||
      view.route !== 'bridge' ||
      view.offline ||
      view.credentialState !== 'valid' ||
      view.health?.capabilities?.ttConsole !== true ||
      !allowsRemoteWebLogin(a.endpoint)
    ) {
      return;
    }
    if (!force) {
      if (cachedAuthState === 'unauthenticated' && !cachedAuthenticated) return;
      if (isQuotaAutoRefreshInCooldown(a.nodeId)) return;
      // 若首次连接时 `/tt/ui/status` 已直接带回有效额度快照且尚无本机记录，复用并启动 15 分钟冷却。
      if (cachedQuota?.available && !cachedQuota.error) {
        recordQuotaAutoAttempt(a.nodeId);
        return;
      }
    }
    // 发起前即以 TT 本机时钟记录尝试时间：无论成败都进入 15 分钟自动冷却，杜绝断连重连死循环。
    recordQuotaAutoAttempt(a.nodeId);
    const request = ++quotaSeq;
    quotaRefreshing = true;
    statusBar.setQuotaState(cachedQuota, { loading: true, selectedModel: view.selectedModel });
    try {
      await consoleClient.refreshAcpQuota();
    } catch {
      // Silent best-effort quota hydration on connect/login/reconnect; never toast.
    } finally {
      if (request === quotaSeq) quotaRefreshing = false;
      if (!disposed) render();
    }
  }

  async function refreshQuotaFromStatusBar(): Promise<void> {
    if (disposed || quotaRefreshing) return;
    if (view.nodes.length === 0) {
      consoleModal.openAddNode();
      return;
    }
    const a = authorized();
    if (!a || view.offline) {
      notify('当前未连接可用节点，无法获取官方额度');
      return;
    }
    const request = ++quotaSeq;
    quotaRefreshing = true;
    statusBar.setQuotaState(cachedQuota, { loading: true, selectedModel: view.selectedModel });
    try {
      const res = await consoleClient.refreshAcpQuota();
      if (disposed || authorized() !== a || binding.activeNodeId !== a.nodeId || request !== quotaSeq) return;
      if (res.cooldown) {
        const ts = now();
        if (ts - lastQuotaCooldownNotifyAt >= 1000) {
          lastQuotaCooldownNotifyAt = ts;
          notify(formatQuotaCooldownHint(res.quota?.cooldownRemainingSec ?? ACP_QUOTA_COOLDOWN_FALLBACK_SEC));
        }
      }
      else if (!res.ok && res.quota?.error) notify(res.quota.error);
    } finally {
      if (request === quotaSeq) quotaRefreshing = false;
      if (!disposed) render();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Host route / secret events + DOM listeners                          */
  /* ------------------------------------------------------------------ */

  function refreshRouteFromHost() {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    syncRouteState();
    if (disposed) return;
    render();
  }

  async function refreshSecretsAndRoute() {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    // Fast path: evaluate the current in-memory secret state synchronously so
    // synchronous event emitters see route changes immediately.
    refreshRouteFromHost();
    if (disposed) return;
    try { await host.readCustomSecrets(); } catch { /* Keep current route if secrets read fails. */ }
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    refreshRouteFromHost();
  }

  /* ------------------------------------------------------------------ */
  /* Exclusive binding, Console adapter, Shared UI, and host events      */
  /* ------------------------------------------------------------------ */

  binding = new ExternalBinding(host, {
    storage,
    clientId: clientId(),
    fetchImpl,
    onUnauthorized: endpoint => {
      if (disposed || !auth || !sameNodeEndpoint(auth.endpoint, endpoint)) return;
      const currentAuth = auth;
      try {
        const stored = readNodeToken(currentAuth.nodeId, storage);
        if (stored && stored.uiToken === currentAuth.uiToken) deleteNodeToken(currentAuth.nodeId, storage);
      } catch { /* Token cleanup must not break revocation. */ }
      if (auth !== currentAuth) return;
      auth = null;
      view.credentialState = 'unauthorized';
      view.authorized = false;
      view.owned = false;
      view.models = [];
      view.selectedModel = '';
      view.loading = false;
      view.busy = false;
      view.health = undefined;
      clearQuotaAutoCooldown(currentAuth.nodeId);
      resetNodeRuntimeCaches();
      invalidateTurnGate();
    },
  });

  const consoleClient = createTtConsoleClient({
    now,
    host: {
      getNodes: () => binding.nodes,
      getActiveNodeId: () => binding.activeNodeId,
      isOffline: () => view.offline,
      supportsUsageDelta: () => view.health?.capabilities?.usageDelta === true,
      isBusy: () => view.busy || host.isGenerating(),
      isExternalRoute: () => view.externalMode,
      getActiveAuth: () => authorized(),
      getContextUsage: () => cachedContextUsage,
      getQuota: () => cachedQuota,
      getAccountEpoch: () => accountEpoch,
      getAuthStatusEpoch: () => authStatusEpoch,
      getAccountState: () => ({
        accountLabel: cachedAccountLabel,
        authenticated: cachedAuthenticated,
        authState: cachedAuthState,
      }),
      getActiveChatKey: () => chatIdentity()?.chatKey ?? '',
      getFetchImpl: () => fetchImpl,
      getStorage: () => storage,
      getSignal: () => signal,
      toast: notify,
      addAndActivateFromPayload,
      updateNodeMetadata: async (nodeId, patch) => {
        try {
          const res = await binding.updateNodeMetadata(nodeId, patch);
          syncRouteState();
          render();
          return { ok: true, node: res.node };
        } catch (error) {
          return {
            ok: false,
            error: describeError(error, '更新节点信息失败'),
            errorCode: error instanceof TtBindingError ? error.code : undefined,
          };
        }
      },
      deleteNode: async (nodeId) => {
        const ok = await deleteNode(nodeId);
        return ok ? { ok: true } : { ok: false, error: view.error || '删除节点失败' };
      },
      switchNode: async (nodeId) => {
        if (host.isGenerating() || view.busy) {
          return { ok: false, busy: true, error: '当前有对话正在生成，请等待完成后再切换节点' };
        }
        const ok = await switchNode(nodeId);
        return ok ? { ok: true } : { ok: false, error: view.error || '切换节点失败' };
      },
      reattachActiveNode: async () => {
        if (host.isGenerating() || view.busy) {
          return { ok: false, busy: true, error: '当前有对话正在生成，请等待完成后再切回 ACP' };
        }
        const ok = await reattachActiveNode();
        return ok ? { ok: true } : { ok: false, error: view.error || '切回 ACP 失败' };
      },
      testNode,
      freshSession: async (chatKey, model) => {
        const ok = await freshSession(chatKey, model);
        return ok ? { ok: true } : { ok: false, message: view.error || '换新会话失败' };
      },
      onAccountOrQuotaUpdated: (patch) => {
        applyAccount(patch);
        render();
      },
      onQuotaRefreshAttempt: (nodeId) => {
        recordQuotaAutoAttempt(nodeId);
      },
      onPreferencesApplied: () => {
        render();
      },
      onUsageMutated: () => {
        updateUsageOverviewBadge();
        consoleModal?.invalidateUsage();
      },
    },
    preferences,
    usageStore,
    usageSync,
  });

  // Mount shared Prompt Inspector modal.
  promptInspector = createPromptInspectorModal({
    client: consoleClient,
    doc,
    win: win as Window,
    onClose: () => {
      if (!restoreConsoleTabOnInspectorClose) return;
      const tab = restoreConsoleTabOnInspectorClose;
      restoreConsoleTabOnInspectorClose = null;
      consoleModal?.open(tab, { restoreDetails: true });
    },
  });

  // Mount shared 5-Tab Console modal (strictly TT capabilities: no localNode/safe-mode/LAN/export).
  consoleModal = createConsoleModal({
    capabilities: {
      reconnectRequiresWebLogin: true,
      localNode: false,
      engineModeSwitch: false,
      lanAccess: false,
      pairingExport: false,
      customCertificate: false,
      nodeSaveMode: 'save-and-activate',
    },
    showCaPemWebViewHint: true,
    storageKeyPrefix: 'tt:',
    storage: storage ?? undefined,
    document: doc,
    win: win as Window,
    client: consoleClient,
    toast: notify,
    now,
    engineMode: 'acp',
    canRestartService: true,
    lockedByEnv: false,
    noAvailableNodes: true,
    localAgyAvailable: false,
    getActivePresetContext: () => {
      try { return getContext(); } catch { return null; }
    },
    resolveKeepAliveChatKey: () => chatIdentity()?.chatKey ?? '',
    resolvePromptActiveChatKey: () => chatIdentity()?.chatKey ?? '',
    onPromptLayersUpdated: (payload) => {
      updateToolPromptMacroSyncCache(toolPromptSyncState, payload);
    },
    onInspectPrompts: (opts) => {
      restoreConsoleTabOnInspectorClose = 'details';
      consoleModal.close();
      void promptInspector.open(opts);
    },
    // The client already applied the guarded response. Modal callbacks only drive UI effects.
    onAccountLabelChange: (opts) => {
      if (opts.reason === 'login' || opts.reason === 'reconnect') {
        if (view.credentialState === 'acp_auth_required') view.credentialState = 'valid';
        void refreshStatus().then((ok) => {
          if (ok && !disposed) {
            void refreshModels();
            void refreshQuotaSilently(true);
          }
        });
      }
    },
    onAuthLogout: () => {
      view.models = [];
      view.selectedModel = '';
      render();
    },
    onNodeActivated: () => {
      render();
    },
  });
  try {
    doc.body?.append(consoleModal.root);
  } catch {
    // Minimal Fake DOM environments may omit body.append.
  }

  // Mount shared persistent 429 / content-safety alert modal (manual close only).
  turnErrorAlertModal = createTurnErrorAlertModal({
    doc,
    onOpenUsage: () => consoleModal.open('usage'),
    onOpenLogs: () => consoleModal.open('logs'),
  });
  try {
    doc.body?.append(turnErrorAlertModal.root);
  } catch {
    // Minimal Fake DOM environments may omit body.append.
  }

  // Mount shared ACP status bar before `#send_form` (with `.qr--buttons` collapse trigger).
  statusBar = mountAcpStatusBar(doc, {
    onSelectModel: (modelId) => {
      if (view.models.length === 0 || !view.models.some((m) => m.id === modelId)) {
        statusBar?.closeModelMenu();
        return;
      }
      void setModel(modelId);
    },
    onFreshSession: () => {
      void handleFreshSessionClick();
    },
    onOpenConsole: (tab) => {
      if (tab) {
        if (consoleModal.isOpen() && consoleModal.getActiveTab() === tab) {
          consoleModal.close();
          return;
        }
        consoleModal.open(tab);
        return;
      }
      consoleModal.toggle();
    },
    onOpenAddNode: () => {
      consoleModal.openAddNode();
    },
    onRefreshQuota: () => {
      void refreshQuotaFromStatusBar();
    },
    onInspectPrompts: (opts) => {
      restoreConsoleTabOnInspectorClose = null;
      void promptInspector.open({
        ...opts,
        chatKey: opts.chatKey || chatIdentity()?.chatKey || undefined,
      });
    },
    onBlocked: () => {
      blockedNotice();
    },
    onToggleCollapsed: (collapsed) => {
      if (syncingCollapseFromBootstrap) return;
      appliedBarCollapsed = collapsed;
      setCollapsed(collapsed);
    },
  });

  const onBadgeClick = () => {
    if (disposed) return;
    if (view.stage === 'RECOVERY_REQUIRED') {
      consoleModal.open('control');
      return;
    }
    if (view.externalMode && findActiveNode() && !view.switchingToBridge && !view.working) {
      void reattachActiveNode();
      return;
    }
    if (view.nodes.length === 0) {
      consoleModal.openAddNode();
      return;
    }
    if (!findActiveNode() || view.credentialState !== 'valid') {
      consoleModal.open('control');
      return;
    }
    if (view.offline && !view.working) {
      if (authorized()) void probeOfflineRecovery({ resetBackoff: true, manual: true });
      else void refresh();
    }
  };
  statusBar.badge.addEventListener('click', onBadgeClick);
  cleanup.push(() => statusBar.badge.removeEventListener('click', onBadgeClick));

  const sendForm = doc.getElementById('send_form');
  const sendFormParent = sendForm?.parentElement ?? null;
  if (sendForm && sendFormParent && !sendFormParent.closest?.('#chat, #send_form')) {
    sendFormParent.insertBefore(statusBar.root, sendForm);
  } else {
    doc.body?.append(statusBar.root);
  }
  statusBar.ensureMounted();

  // Mount thin TT extension drawer + always-accessible recovery entry.
  const panelActions: ExternalPanelActions = {
    openConsole: () => consoleModal.open('control'),
    setCollapsed,
    reattachActiveNode,
    retryRecovery: () => reconcile(true),
  };
  panel = mountExternalPanel(doc, panelActions);

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearRetryTimer();
    resetOfflineReconnect();
    clearOnlineHealthTimer();
    clearHostRecoveryTimer();
    clearFreshnessTimer();
    if (freshTimer !== undefined) { clearTimeout(freshTimer); freshTimer = undefined; }
    if (routeInputTimer !== undefined) { clearTimeout(routeInputTimer); routeInputTimer = undefined; }
    clearPostTurnRouteTimer();
    pendingGesture = null;
    signedTurnActive = false;
    activeQuietDepth = 0;
    routeEpoch++;
    bindingOpSeq++;
    modelEpoch++;
    sessionEpoch++;
    inFlightTurns.clear();
    auth = null;
    controller.abort();
    usageSync.dispose();
    usageStore.dispose();
    for (const off of cleanup) off();
    cleanup.length = 0;
    statusBar.cleanup();
    turnErrorAlertModal.dispose();
    consoleModal.dispose();
    promptInspector.destroy();
    panel.dispose();
    release();
  }

  function listen(key: string, handler: Handler, last = false) {
    if (!events) return;
    const types = ctx.eventTypes ?? {};
    const mapped = types[key];
    const name = typeof mapped === 'string' && mapped ? mapped : key;
    if (last && events.makeLast) events.makeLast(name, handler);
    else events.on(name, handler);
    cleanup.push(() => (events.off ?? events.removeListener)?.call(events, name, handler));
  }

  const routeInput = (event: Event) => {
    if (disposed) return;
    if (view.working) { pendingRouteDirty = true; return; }
    const id = (event.target as { id?: string } | null)?.id;
    if (!id) return;
    if (event.type === 'input') {
      if (!ROUTE_INPUT_DEBOUNCE_IDS.has(id)) return;
      if (routeInputTimer !== undefined) clearTimeout(routeInputTimer);
      routeInputTimer = setTimeout(() => {
        routeInputTimer = undefined;
        refreshRouteFromHost();
      }, ROUTE_INPUT_DEBOUNCE_MS);
      return;
    }
    if (event.type !== 'change' || !ROUTE_INPUT_CHANGE_IDS.has(id)) return;
    refreshRouteFromHost();
    queueMicrotask(() => refreshRouteFromHost());
  };

  const onWindowCheck = () => {
    statusBar.ensureMounted();
    panel.ensureMounted();
    statusBar.repaintCacheFreshness(now());
    refreshRouteFromHost();
    const pending = refreshSecretsAndRoute();
    if (canAttemptOfflineReconnect(false)) {
      void probeOfflineRecovery({ resetBackoff: true });
    } else if (canAttemptOnlineHealthProbe() && now() - lastOnlineHealthProbeAt >= FOCUS_LOOPBACK_PROBE_COOLDOWN_MS) {
      void probeOnlineHealth();
    } else if (isHostDisconnected()) {
      void maybeRecoverDisconnectedHost({ allowDelayedRetry: true });
    }
    return pending;
  };

  const onWindowOnline = () => {
    if (disposed) return;
    if (canAttemptOfflineReconnect(false)) {
      void probeOfflineRecovery({ resetBackoff: true });
    } else if (isHostDisconnected()) {
      void maybeRecoverDisconnectedHost({ allowDelayedRetry: true, force: true });
    }
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isDocumentHidden()) {
      clearOfflineReconnectTimer();
      clearOnlineHealthTimer();
      clearHostRecoveryTimer();
      return;
    }
    statusBar.repaintCacheFreshness(now());
    if (canAttemptOfflineReconnect(false)) {
      void probeOfflineRecovery({ resetBackoff: true });
    } else if (canAttemptOnlineHealthProbe() && now() - lastOnlineHealthProbeAt >= FOCUS_LOOPBACK_PROBE_COOLDOWN_MS) {
      void probeOnlineHealth();
    } else {
      syncConnectionTimers();
      if (isHostDisconnected()) {
        void maybeRecoverDisconnectedHost({ allowDelayedRetry: true });
      }
    }
  };

  try {
    for (const name of ['click', 'keydown']) {
      doc.addEventListener(name, gesture, true);
      cleanup.push(() => doc.removeEventListener(name, gesture, true));
    }
    doc.addEventListener('input', routeInput, true);
    doc.addEventListener('change', routeInput, true);
    cleanup.push(() => {
      if (routeInputTimer !== undefined) { clearTimeout(routeInputTimer); routeInputTimer = undefined; }
      clearPostTurnRouteTimer();
      clearUnknownAuthRetryTimer();
      doc.removeEventListener('input', routeInput, true);
      doc.removeEventListener('change', routeInput, true);
    });
    const winEvents = win as {
      addEventListener?: (name: string, fn: () => void) => void;
      removeEventListener?: (name: string, fn: () => void) => void;
    };
    winEvents.addEventListener?.('focus', onWindowCheck);
    winEvents.addEventListener?.('pageshow', onWindowCheck);
    winEvents.addEventListener?.('online', onWindowOnline);
    doc.addEventListener?.('visibilitychange', onVisibilityChange);
    cleanup.push(() => {
      winEvents.removeEventListener?.('focus', onWindowCheck);
      winEvents.removeEventListener?.('pageshow', onWindowCheck);
      winEvents.removeEventListener?.('online', onWindowOnline);
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    });

    listen('GENERATION_STARTED', (type, genOptions, dryRun) => generationStarted(type, genOptions, dryRun));
    listen('GENERATION_STOPPED', () => stopTurn());
    listen('GENERATION_ENDED', () => endTurn());
    listen('CHAT_CHANGED', () => chatChanged());
    listen('CHAT_COMPLETION_SETTINGS_READY', data => ready(data), true);
    for (const key of ROUTE_EVENT_KEYS) listen(key, () => refreshRouteFromHost());
    listen('ONLINE_STATUS_CHANGED', () => {
      refreshRouteFromHost();
      if (isHostDisconnected()) {
        void maybeRecoverDisconnectedHost({ allowDelayedRetry: true });
      }
    });
    for (const key of SECRET_EVENT_KEYS) listen(key, () => refreshSecretsAndRoute());

    await reconcile(false);
    return {
      refresh, refreshStatus, refreshModels, setModel, freshBlocked, freshSession,
      setCollapsed, blockedNotice, previewPairing, addAndActivateNode, switchNode, deleteNode,
      testNode, reattachActiveNode,
      reconcile: (retry = false) => reconcile(retry === true),
      retryRecovery: () => reconcile(true),
      preferences,
      usageStore,
      usageSync,
      consoleClient,
      statusBar,
      consoleModal,
      turnErrorAlertModal,
      promptInspector,
      dispose,
      get disposed() { return disposed; },
      get state(): Readonly<ExternalView> { return view; },
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
