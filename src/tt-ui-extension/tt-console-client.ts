import {
  getCompiledStats,
  normalizePromptLayersConfig,
  type AcpPromptLayersApiPayload,
  type AcpPromptLayersChatOverrideRequest,
  type AcpPromptLayersConfig,
  type PromptLayersScope,
  type ToolPromptSyncRequest,
  type ToolPromptSyncResponse,
} from '../shared/prompt-layers';
import {
  allowsRemoteWebLogin,
  classifyEndpointSecurity,
  USAGE_NODE_SCOPE_ALL,
  type RemoteNodeAgyUpgradeResponse,
  type RemoteNodeRestartResponse,
  type RemoteNodeUpdateCheckResponse,
  type RemoteNodeUpdateResponse,
} from '../shared/remote-node-protocol';
import {
  createEmptyAcpAuthStatus,
  normalizeAcpKeepAliveConfig,
  normalizeAcpLogsClearResponse,
  normalizeAcpLogsResponse,
  normalizeAcpPromptLayersPayload,
} from '../shared/ui/acp-normalizers';
import type {
  AcpAuthStatusResponse,
  AcpContextUsage,
  AcpKeepAliveNowRequest,
  AcpKeepAliveNowResponse,
  AcpLogsClearResponse,
  AcpLogsDebugResponse,
  AcpLogsResponse,
  AcpNodeActivateResponse,
  AcpNodeMutatePayload,
  AcpNodesStateResponse,
  AcpNodeTestPayload,
  AcpNodeTestResponse,
  AcpPreferencesPatch,
  AcpPreferencesResponse,
  AcpPromptsResponse,
  AcpQuotaRefreshResponse,
  AcpRemoteNodePublicItem,
  AcpUsageDashboardResponse,
  AcpUsagePeriod,
  AcpUsageScopeResponse,
  ArchiveResult,
  ConsoleModalClient,
  OfficialQuotaSnapshot,
  PromptLayersFetchOptions,
  PromptLayersSaveOptions,
  PromptInspectorClient,
  RestartServiceResponse,
  ToolPromptSyncClient,
  UsageQuery,
} from '../shared/ui/acp-types';
import {
  ExternalBridgeError,
  TtNodeClient,
  buildNodeV1Url,
  isValidBridgeSecretToken,
  normalizeNodeEndpoint,
  readNodeToken,
  type StorageLike,
} from './external-client';
import type { TtNodeRecord } from './external-binding';
import type { NodeTestResult } from './external-panel';
import type { TtPreferencesStore } from './tt-preferences';
import type { TtUsageStore } from './tt-usage-store';
import type { TtUsageSync } from './tt-usage-sync';

export const TT_SAVED_LOCAL_WAIT_SYNC_NOTICE = '配置已本地保存，待节点空闲自动同步';
export const TT_INSECURE_TRANSPORT_ERROR =
  '公网明文 HTTP 禁止此敏感操作，请改用 HTTPS、局域网、VPN 或 SSH 隧道。';

export interface TtConsoleActiveAuth {
  client: TtNodeClient;
  nodeId: string;
  instanceId: string;
  endpoint: string;
  uiToken: string;
}

export interface TtConsoleAddFromPayloadResult {
  ok: boolean;
  node?: TtNodeRecord;
  recoveryRequired?: boolean;
  error?: string;
  errorCode?: string;
}

interface AccountEvidence {
  remoteAuthState?: string;
  authState?: string;
  accountLabel?: string;
  authenticated?: boolean;
  quota?: OfficialQuotaSnapshot | null;
}

/** Shared by /status, /auth and /quota. Older nodes only send a boolean. */
export function mergeTtAccount(previous: AccountEvidence, next: AccountEvidence, login = false) {
  const state = next.remoteAuthState ?? next.authState;
  const signedOut = state === 'unauthenticated' || (!state && next.authenticated === false);
  const label = typeof next.accountLabel === 'string' ? next.accountLabel.trim() : '';
  const switched = Boolean(label && previous.accountLabel && label !== previous.accountLabel);
  const reset = login || signedOut || switched;
  const prior = reset ? null : previous.quota;
  const incoming = next.quota;
  const usable = incoming?.available && !incoming.error;
  const newer = !prior?.available || prior.error ||
    (incoming?.fetchedAt ?? -1) >= (prior.fetchedAt ?? -1);
  const authenticated = !signedOut && Boolean(login || state === 'authenticated' || next.authenticated ||
    label || usable || previous.authenticated);
  const authState: 'authenticated' | 'unauthenticated' | 'unknown' = signedOut
    ? 'unauthenticated'
    : authenticated
      ? 'authenticated'
      : state === 'unknown' || (!state && previous.authState === 'unknown')
        ? 'unknown'
        : 'unauthenticated';
  return {
    reset,
    authState,
    accountLabel: signedOut ? '' : label || (reset ? '' : previous.accountLabel || ''),
    authenticated,
    quota: signedOut ? null : usable && newer ? incoming : prior ?? null,
  };
}

export interface TtConsoleHostBridge {
  getNodes(): readonly TtNodeRecord[];
  getActiveNodeId(): string | null;
  isOffline(): boolean;
  supportsUsageDelta?(): boolean;
  isBusy(): boolean;
  isExternalRoute(): boolean;
  getActiveAuth(): TtConsoleActiveAuth | null;
  getContextUsage(): AcpContextUsage | null;
  getQuota(): OfficialQuotaSnapshot | null;
  getAccountEpoch?(): number;
  getAuthStatusEpoch?(): number;
  getAccountState(): {
    accountLabel: string;
    authenticated: boolean;
    authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    cooldownSec?: number;
  };
  getActiveChatKey(): string;
  getFetchImpl(): typeof fetch | undefined;
  getStorage(): StorageLike | undefined;
  getSignal(): AbortSignal | undefined;
  toast(message: string): void;
  addAndActivateFromPayload(payload: AcpNodeMutatePayload, editedId?: string): Promise<TtConsoleAddFromPayloadResult>;
  updateNodeMetadata(
    nodeId: string,
    patch: { name?: string; note?: string },
  ): Promise<{ ok: boolean; node?: TtNodeRecord; error?: string; errorCode?: string }>;
  deleteNode(nodeId: string): Promise<{ ok: boolean; error?: string; errorCode?: string }>;
  switchNode(nodeId: string): Promise<{ ok: boolean; busy?: boolean; error?: string; errorCode?: string }>;
  reattachActiveNode(): Promise<{ ok: boolean; busy?: boolean; error?: string; errorCode?: string }>;
  testNode(nodeId: string): Promise<NodeTestResult | null>;
  freshSession(chatKey?: string, model?: string): Promise<{ ok: boolean; sessionId?: string; message?: string }>;
  onAccountOrQuotaUpdated?(patch: ReturnType<typeof mergeTtAccount>): void;
  onQuotaRefreshAttempt?(nodeId: string): void;
  onPreferencesApplied?(prefs: AcpPreferencesResponse): void;
  onUsageMutated?(): void;
}

export interface TtConsoleClientOptions {
  now?: () => number;
  host: TtConsoleHostBridge;
  preferences: TtPreferencesStore;
  usageStore: TtUsageStore;
  usageSync: TtUsageSync;
}

export type TtConsoleAdapter = ConsoleModalClient &
  PromptInspectorClient &
  ToolPromptSyncClient & {
    noteQuotaSnapshot(quota: OfficialQuotaSnapshot | null): void;
    syncConfigIfDirty(options?: { timeoutMs?: number; silent?: boolean }): Promise<boolean>;
    noteRemoteRuntimeState(
      nodeId: string,
      runtimeGeneration?: string,
      appliedConfigRevision?: string | number | null,
    ): void;
    hasPendingConfigSync(): boolean;
  };

const EMPTY_QUOTA: OfficialQuotaSnapshot = {
  available: false,
  pools: [],
  fetchedAt: null,
  cooldownRemainingSec: 0,
};

function sameEndpoint(a: unknown, b: unknown): boolean {
  const na = normalizeNodeEndpoint(a);
  const nb = normalizeNodeEndpoint(b);
  return na !== null && nb !== null && na === nb;
}

function toPublicNode(node: TtNodeRecord, activeNodeId: string | null, activeEmail?: string): AcpRemoteNodePublicItem {
  return {
    id: node.id,
    name: node.name,
    ...(node.note ? { note: node.note } : {}),
    endpoint: node.endpoint,
    hasSecret: true,
    ...(node.allowInsecurePublicHttp ? { allowInsecurePublicHttp: true } : {}),
    ...(node.id === activeNodeId && activeEmail ? { lastKnownEmail: activeEmail } : {}),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

function emptyPromptsResponse(chatKey: string, error?: string): AcpPromptsResponse {
  return {
    ok: false,
    engineMode: 'acp',
    sessionId: null,
    chatKey,
    model: '',
    contextUsedTokens: null,
    contextSizeTokens: null,
    totalSavedTokens: 0,
    source: 'empty',
    turns: [],
    ...(error ? { error } : {}),
  };
}

function describeClientError(error: unknown, fallback: string): string {
  if (error instanceof ExternalBridgeError) {
    switch (error.kind) {
      case 'insecure_transport_forbidden':
        return TT_INSECURE_TRANSPORT_ERROR;
      case 'acp_auth_required':
        return '节点需要登录 ACP，请先完成登录后重试。';
      case 'unauthorized':
        return '节点授权已失效，请重新粘贴配对串更新节点。';
      case 'legacy_node':
        return '该节点版本过旧，请升级 remote-node 后重试。';
      case 'not_found':
        return error.serverCode === 'session_not_found'
          ? '未找到对应会话的提示词记录（可能已过期或被清理）。'
          : '该节点尚未升级控制台接口，请升级 remote-node 后重试。';
      case 'busy':
        return '节点正忙，请稍后重试。';
      case 'rate_limited':
        return error.retryAfterSec && error.retryAfterSec > 0
          ? '请求频繁，请等待 ' + error.retryAfterSec + ' 秒再试。'
          : '请求频繁，请稍后重试。';
      case 'network':
      case 'offline':
      case 'timeout':
        return '节点离线或无法连接，请检查节点地址与网络。';
      default:
        return /[\u4e00-\u9fff]/.test(error.message) ? error.message : fallback;
    }
  }
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) {
    return error.message;
  }
  return fallback;
}

function buildLocalPromptLayersPayload(
  config: AcpPromptLayersConfig,
  options: { scope?: PromptLayersScope; chatKey?: string } = {},
): AcpPromptLayersApiPayload {
  const normalized = normalizePromptLayersConfig(config);
  return {
    config: normalized,
    compiled: getCompiledStats(normalized),
    guardrailText: '',
    pendingManualTrigger: false,
    scope: options.scope === 'chat' && options.chatKey ? 'chat' : 'global',
    ...(options.chatKey ? { chatKey: options.chatKey } : {}),
    hasOverride: false,
  };
}

/**
 * Create the thin TT ConsoleModalClient + PromptInspectorClient + ToolPromptSyncClient adapter.
 *
 * Intentionally omits ST-only methods (`exportAcpNodePairing`, `getLanAccessStatus`,
 * `setLanAccess`, `getSystemUpdateStatus`, `checkSystemUpdate`, `triggerSystemUpdate`,
 * `upgradeSystemAgy`) so the shared 5-Tab console stays cleanly scoped to TauriTavern.
 */
export function createTtConsoleClient(options: TtConsoleClientOptions): TtConsoleAdapter {
  const { host, preferences, usageStore, usageSync, now = Date.now } = options;

  // Account merges can retain a previous snapshot. Start its clock only once,
  // including when bootstrap receives it before the dashboard is opened.
  const quotaTimers = new WeakMap<OfficialQuotaSnapshot, { startedAt: number; totalMs: number }>();
  function noteQuotaSnapshot(quota: OfficialQuotaSnapshot | null) {
    if (quota && quota.cooldownRemainingSec > 0 && !quotaTimers.has(quota)) {
      quotaTimers.set(quota, { startedAt: now(), totalMs: quota.cooldownRemainingSec * 1000 });
    }
  }
  function projectQuota(quota = host.getQuota()): OfficialQuotaSnapshot {
    if (!quota) return EMPTY_QUOTA;
    noteQuotaSnapshot(quota);
    const entry = quotaTimers.get(quota);
    if (!entry) return quota;
    const elapsed = now() - entry.startedAt;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= entry.totalMs) {
      entry.totalMs = 0; // Keep this snapshot expired even if the clock moves back into its window.
      return { ...quota, cooldownRemainingSec: 0 };
    }
    const remaining = Math.ceil((entry.totalMs - elapsed) / 1000);
    return { ...quota, cooldownRemainingSec: Math.min(quota.cooldownRemainingSec, remaining) };
  }

  const confirmed = new Map<string, { revision: number; runtimeGeneration: string }>();
  const configQueues = new Map<string, Promise<boolean>>();
  const configKey = (node: { nodeId: string; instanceId: string }) =>
    [preferences.getClientId(), node.nodeId, node.instanceId].join(':');

  function isCurrent(a: TtConsoleActiveAuth): boolean {
    return host.getActiveAuth() === a && host.getActiveNodeId() === a.nodeId;
  }

  let mutationSeq = 0, statusSeq = 0, quotaSeq = 0;
  let quotaInFlight: {
    auth: TtConsoleActiveAuth;
    epoch: number | undefined;
    promise: Promise<AcpQuotaRefreshResponse>;
  } | null = null;
  function beginAccountRequest(a: TtConsoleActiveAuth) {
    const seq = ++mutationSeq;
    statusSeq++;
    quotaSeq++;
    quotaInFlight = null;
    // A concurrent read may discover a different account, but cannot cancel a write.
    return () => seq === mutationSeq && isCurrent(a);
  }

  function applyEvidence<T extends AccountEvidence>(res: T, login = false, mutation = false) {
    const merged = mergeTtAccount({ ...host.getAccountState(), quota: host.getQuota() }, res, login);
    if (merged.reset || mutation) {
      statusSeq++;
      quotaSeq++;
      quotaInFlight = null;
    } else if (merged.authenticated || (merged.quota?.available && !merged.quota.error)) {
      // Fresh positive auth/quota evidence supersedes any older in-flight auth status probe.
      statusSeq++;
    }
    host.onAccountOrQuotaUpdated?.(merged);
    const { accountLabel, authenticated, authState, quota } = merged;
    return { ...res, accountLabel, authenticated, authState, quota: projectQuota(quota) };
  }

  function staleAccount() {
    return { ...createEmptyAcpAuthStatus(), ok: false, stale: true, message: '节点或账号状态已变化，请刷新。' };
  }

  function buildNodesState(extra?: {
    ok?: boolean;
    savedNodeId?: string;
    activated?: boolean;
    errorCode?: string;
    error?: string;
  }): AcpNodesStateResponse {
    const nodes = host.getNodes();
    const activeNodeId = host.getActiveNodeId();
    const activeNode = activeNodeId ? nodes.find((n) => n.id === activeNodeId) ?? null : null;
    const account = host.getAccountState();
    const activeAvailable = Boolean(activeNode && !host.isOffline() && host.getActiveAuth());
    return {
      ok: extra?.ok ?? true,
      activeNodeId: activeNode?.id ?? '',
      activeNodeName: activeNode?.name ?? '',
      activeNodeType: 'remote',
      activeNodeAvailable: activeAvailable,
      localAvailable: false,
      noAvailableNodes: nodes.length === 0,
      usageNodeScope: preferences.getUsageNodeScope(),
      remoteNodes: nodes.map((n) => toPublicNode(n, activeNodeId, account.accountLabel)),
      clientInstanceId: preferences.getClientId(),
      ...(extra?.savedNodeId ? { savedNodeId: extra.savedNodeId } : {}),
      ...(extra?.activated !== undefined ? { activated: extra.activated } : {}),
      ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
    };
  }

  function createClientForNode(node: TtNodeRecord, expectedInstanceId?: string): TtNodeClient | null {
    if (expectedInstanceId && node.instanceId !== expectedInstanceId) return null;
    const activeAuth = host.getActiveAuth();
    let uiToken: string | undefined;
    if (
      activeAuth &&
      activeAuth.nodeId === node.id &&
      activeAuth.instanceId === node.instanceId &&
      sameEndpoint(activeAuth.endpoint, node.endpoint) &&
      isValidBridgeSecretToken(activeAuth.uiToken)
    ) {
      uiToken = activeAuth.uiToken;
    } else {
      const stored = readNodeToken(node.id, host.getStorage());
      if (
        !stored ||
        stored.instanceId !== node.instanceId ||
        !sameEndpoint(stored.endpoint, node.endpoint) ||
        !isValidBridgeSecretToken(stored.uiToken)
      ) {
        return null;
      }
      if (stored.clientId && stored.clientId !== preferences.getClientId()) {
        return null;
      }
      uiToken = stored.uiToken;
    }
    return new TtNodeClient({
      endpoint: node.endpoint,
      uiToken,
      clientId: preferences.getClientId(),
      fetchImpl: host.getFetchImpl(),
    });
  }

  function resolveAuthMode(node: TtNodeRecord | null): 'remote_web' | 'remote_terminal' {
    if (!node) return 'remote_web';
    return allowsRemoteWebLogin(node.endpoint) ? 'remote_web' : 'remote_terminal';
  }

  function enrichAuthStatus(
    raw: AcpAuthStatusResponse,
    activeNode: TtNodeRecord | null,
  ): AcpAuthStatusResponse {
    const nodes = host.getNodes();
    return {
      ...raw,
      activeNodeId: activeNode?.id ?? '',
      activeNodeName: activeNode?.name ?? '',
      activeNodeType: 'remote',
      remoteNodeCount: nodes.length,
      localAgyAvailable: false,
      noAvailableNodes: nodes.length === 0,
      authMode: resolveAuthMode(activeNode),
    };
  }

  function noteRemoteRuntimeState(
    nodeId: string,
    runtimeGeneration?: string,
    appliedConfigRevision?: string | number | null,
  ): void {
    if (!nodeId || !runtimeGeneration) return;
    const node = host.getNodes().find(n => n.id === nodeId);
    if (!node) return;
    const key = configKey({ nodeId, instanceId: node.instanceId });
    const rev = preferences.getRevision();
    const last = confirmed.get(key);
    if (appliedConfigRevision === rev) confirmed.set(key, { revision: rev, runtimeGeneration });
    else if (last?.runtimeGeneration !== runtimeGeneration || appliedConfigRevision !== undefined) confirmed.delete(key);
  }

  function hasPendingConfigSync(): boolean {
    const snap = preferences.getSnapshot();
    if (!snap.revision && !snap.promptLayers.initialized) return false;
    const a = host.getActiveAuth();
    return !a || confirmed.get(configKey(a))?.revision !== snap.revision;
  }

  async function pushConfigSnapshot(
    activeAuth: TtConsoleActiveAuth, key: string, opts: { timeoutMs?: number },
  ): Promise<boolean> {
    const snap = preferences.getSnapshot();
    const client = opts.timeoutMs
      ? new TtNodeClient({
          endpoint: activeAuth.endpoint,
          uiToken: activeAuth.uiToken,
          clientId: preferences.getClientId(),
          fetchImpl: host.getFetchImpl(),
          defaultTimeoutMs: opts.timeoutMs,
        })
      : activeAuth.client;
    try {
      const applied = await client.applyConfig(
        {
          revision: snap.revision,
          preferences: {
            acpSessionPolicy: snap.preferences.acpSessionPolicy,
            acpAutoCleanOnDirty: snap.preferences.acpAutoCleanOnDirty,
            acpAutoRefresh: snap.preferences.acpAutoRefresh,
            acpKeepAlive: snap.preferences.acpKeepAlive,
            compatAssistantPrefill: snap.preferences.compatAssistantPrefill,
          },
          ...(snap.promptLayers.initialized === true ? { promptLayers: snap.promptLayers.config } : {}),
        },
        host.getSignal(),
      );
      if (!isCurrent(activeAuth) || key !== configKey(activeAuth)) return false;
      confirmed.set(key, { revision: snap.revision, runtimeGeneration: applied.runtimeGeneration });
      if (applied.preferences && preferences.getRevision() === snap.revision) {
        host.onPreferencesApplied?.(applied.preferences);
      }
      return true;
    } catch {
      confirmed.delete(key);
      return false;
    }
  }

  async function syncConfigIfDirty(
    opts: { timeoutMs?: number; silent?: boolean } = {},
    a = host.getActiveAuth(),
  ): Promise<boolean> {
    if (!a || !isCurrent(a) || host.isOffline()) {
      if (opts.silent === false) host.toast(TT_SAVED_LOCAL_WAIT_SYNC_NOTICE);
      return false;
    }
    const key = configKey(a);
    const previous = configQueues.get(key) ?? Promise.resolve(true);
    const task = previous.then(async () => {
      while (isCurrent(a) && key === configKey(a) && !host.isOffline()) {
        if (!hasPendingConfigSync()) return true;
        const revision = preferences.getRevision();
        const ok = await pushConfigSnapshot(a, key, opts);
        if (preferences.getRevision() === revision) return ok;
      }
      return false;
    });
    configQueues.set(key, task);
    try {
      const ok = await task;
      if (!ok && opts.silent === false) host.toast(TT_SAVED_LOCAL_WAIT_SYNC_NOTICE);
      return ok;
    } finally {
      if (configQueues.get(key) === task) configQueues.delete(key);
    }
  }

  function mapNodeTestToResponse(result: NodeTestResult, node: TtNodeRecord): AcpNodeTestResponse {
    const reachable = result.health.reachable;
    const ok = result.health.status === 'ok' && result.auth.status !== 'token_invalid';
    const authState: AcpNodeTestResponse['authState'] =
      result.auth.status === 'valid'
        ? 'authenticated'
        : result.auth.status === 'acp_auth_required'
          ? 'unauthenticated'
          : 'unknown';
    const parts: string[] = [];
    if (result.health.detail) parts.push(result.health.detail);
    if (result.auth.detail && result.auth.status !== 'valid') parts.push(result.auth.detail);
    if (result.backend.detail && result.backend.status === 'failed') parts.push(result.backend.detail);
    return {
      ok,
      reachable,
      ...(typeof result.health.latencyMs === 'number' ? { latencyMs: result.health.latencyMs } : {}),
      ...(result.health.pluginVersion ? { pluginVersion: result.health.pluginVersion } : {}),
      ...(result.health.agyVersion ? { agyVersion: result.health.agyVersion } : {}),
      authState,
      agyAvailable: result.health.status === 'ok',
      ...(ok ? {} : { error: parts.join('；') || '节点检测未通过' }),
      ...(node.allowInsecurePublicHttp ? { explanation: '该节点通过公网明文 HTTP 连接。' } : {}),
    };
  }

  const adapter: TtConsoleAdapter = {
    noteQuotaSnapshot,
    syncConfigIfDirty,
    noteRemoteRuntimeState,
    hasPendingConfigSync,

    /* ---------------------------------------------------------------- *
     * Usage Dashboard / Scope / Clear / Archive (local IndexedDB store)
     * ---------------------------------------------------------------- */

    async getAcpUsageDashboard(
      period: AcpUsagePeriod = 'today',
      rawOptions?: UsageQuery | string,
    ): Promise<AcpUsageDashboardResponse> {
      await usageStore.init();
      const activeAuth = host.getActiveAuth();
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      if (activeAuth && activeNode && isCurrent(activeAuth) && host.supportsUsageDelta?.() === true && !host.isOffline()) {
        await usageSync.syncNode(
          {
            nodeId: activeNode.id,
            nodeName: activeNode.name,
            instanceId: activeNode.instanceId,
            ttClientId: preferences.getClientId(),
            client: activeAuth.client,
          },
          host.getSignal(),
        );
      }

      const query: UsageQuery =
        typeof rawOptions === 'string'
          ? { nodeScope: rawOptions }
          : rawOptions && typeof rawOptions === 'object'
            ? rawOptions
            : {};
      const resolvedScope = query.nodeScope || preferences.getUsageNodeScope() || USAGE_NODE_SCOPE_ALL;
      const account = host.getAccountState();
      const dashboard = usageStore.getDashboard({
        period,
        filterOptions: {
          ...query,
          nodeScope: resolvedScope,
          activeNodeId: activeNode?.id ?? '',
        },
        contextUsage: host.getContextUsage(),
        quota: projectQuota(),
        accountLabel: account.accountLabel,
        authenticated: account.authenticated,
        ...(account.cooldownSec !== undefined
          ? { accountCooldownRemainingSec: account.cooldownSec }
          : {}),
      });
      return account.authState ? { ...dashboard, authState: account.authState } : dashboard;
    },

    async setAcpUsageScope(nodeScope: string): Promise<AcpUsageScopeResponse> {
      const updated = await preferences.setUsageNodeScope(nodeScope);
      return { ok: true, usageNodeScope: updated.usageNodeScope };
    },

    async clearAcpUsage(): Promise<{ ok: boolean }> {
      const result = await usageStore.clearUsage();
      if (!result.persisted) host.toast(result.fallbackNotice || '清空统计未能持久化，请重试。');
      host.onUsageMutated?.();
      return { ok: result.persisted };
    },

    async archiveAcpUsageChats(
      input: string[] | { chatRefs?: string[]; legacyLabels?: string[] },
    ): Promise<ArchiveResult> {
      const res = await usageStore.archiveChats(input);
      if (!res.persisted) host.toast(res.fallbackNotice || '归档未能持久化，请重试。');
      if (res.ok) host.onUsageMutated?.();
      return res.ok && !res.persisted ? { ok: false, code: 'persistence_failed' } : res;
    },

    /* ---------------------------------------------------------------- *
     * Prompt Inspector (strict node + instance + ledgerEpoch routing)
     * ---------------------------------------------------------------- */

    async getAcpPrompts(opts = {}): Promise<AcpPromptsResponse> {
      await usageStore.init();
      const fallbackChatKey = opts.chatKey || host.getActiveChatKey();
      const nodes = host.getNodes();

      // 1. Record-based lookup from Details tab: ALWAYS route to the exact owning node/instance.
      if (typeof opts.focusRecordId === 'number' && opts.focusRecordId > 0) {
        const target = usageStore.resolveInspectorTarget(opts.focusRecordId);
        if (!target) {
          return emptyPromptsResponse(fallbackChatKey, '未找到该条记录对应的本地元数据。');
        }
        const node = nodes.find((n) => n.id === target.nodeId);
        if (!node) {
          return emptyPromptsResponse(
            fallbackChatKey,
            '该记录所属节点已被删除，无法拉取远端提示词原文。',
          );
        }
        if (node.instanceId !== target.instanceId) {
          return emptyPromptsResponse(
            fallbackChatKey,
            '该记录所属节点实例已变更，已阻止跨实例读取提示词。',
          );
        }
        const nodeClient = createClientForNode(node, target.instanceId);
        if (!nodeClient) {
          return emptyPromptsResponse(
            fallbackChatKey,
            '本机缺少该节点的有效访问令牌，请重新配对后重试。',
          );
        }
        try {
          return await nodeClient.getPrompts({
            recordId: target.remoteRecordId,
            ledgerEpoch: target.ledgerEpoch,
            focusRecordId: target.remoteRecordId,
            ...(opts.focusTurnNumber ? { focusTurnNumber: opts.focusTurnNumber } : {}),
            ...(opts.chatKey ? { chatKey: opts.chatKey } : {}),
            signal: host.getSignal(),
          });
        } catch (error) {
          return emptyPromptsResponse(
            fallbackChatKey,
            describeClientError(error, '提示词记录读取失败。'),
          );
        }
      }

      // 2. Explicit nodeId routing (never fall back to a different node).
      if (opts.nodeId) {
        const node = nodes.find((n) => n.id === opts.nodeId);
        if (!node) {
          return emptyPromptsResponse(fallbackChatKey, '目标节点不存在。');
        }
        const nodeClient = createClientForNode(node);
        if (!nodeClient) {
          return emptyPromptsResponse(fallbackChatKey, '目标节点缺少有效访问令牌。');
        }
        try {
          return await nodeClient.getPrompts({
            ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
            ...(opts.chatKey ? { chatKey: opts.chatKey } : {}),
            ...(opts.focusTurnNumber ? { focusTurnNumber: opts.focusTurnNumber } : {}),
            signal: host.getSignal(),
          });
        } catch (error) {
          return emptyPromptsResponse(
            fallbackChatKey,
            describeClientError(error, '提示词记录读取失败。'),
          );
        }
      }

      // 3. Default active node routing (e.g., status bar context popover).
      const activeAuth = host.getActiveAuth();
      if (!activeAuth) {
        return emptyPromptsResponse(fallbackChatKey, '当前未连接可用节点。');
      }
      try {
        return await activeAuth.client.getPrompts({
          ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(fallbackChatKey ? { chatKey: fallbackChatKey } : {}),
          ...(opts.focusTurnNumber ? { focusTurnNumber: opts.focusTurnNumber } : {}),
          signal: host.getSignal(),
        });
      } catch (error) {
        return emptyPromptsResponse(
          fallbackChatKey,
          describeClientError(error, '提示词记录读取失败。'),
        );
      }
    },

    /* ---------------------------------------------------------------- *
     * Preferences & Prompt Layers (local-first + /tt/ui/config/apply)
     * ---------------------------------------------------------------- */

    async setAcpPreferences(payload: boolean | AcpPreferencesPatch): Promise<AcpPreferencesResponse> {
      const patch: AcpPreferencesPatch =
        typeof payload === 'boolean' ? { compatAssistantPrefill: payload } : payload ?? {};
      const target = host.getActiveAuth();
      const updated = await preferences.updatePreferences(patch);
      const synced = await syncConfigIfDirty({ silent: false }, target);
      const localResponse: AcpPreferencesResponse = {
        ok: true,
        compatAssistantPrefill: updated.preferences.compatAssistantPrefill,
        acpSessionPolicy: updated.preferences.acpSessionPolicy,
        acpAutoCleanOnDirty: updated.preferences.acpAutoCleanOnDirty,
        acpAutoRefresh: updated.preferences.acpAutoRefresh,
        acpKeepAlive: normalizeAcpKeepAliveConfig(updated.preferences.acpKeepAlive),
        engineMode: 'acp',
      };
      if (!synced && target && isCurrent(target)) {
        host.onPreferencesApplied?.(localResponse);
      }
      return localResponse;
    },

    async fetchPromptLayers(
      rawOptions?: string | PromptLayersFetchOptions,
    ): Promise<AcpPromptLayersApiPayload> {
      const opts: PromptLayersFetchOptions =
        typeof rawOptions === 'string'
          ? { scope: rawOptions.trim() ? 'chat' : 'global', chatKey: rawOptions.trim() }
          : rawOptions ?? {};
      const activeAuth = host.getActiveAuth();
      const snap = preferences.getSnapshot();

      if (opts.scope === 'chat' && opts.chatKey) {
        if (activeAuth && !host.isOffline()) {
          try {
            const remote = await activeAuth.client.getPromptLayers(
              { scope: 'chat', chatKey: opts.chatKey },
              host.getSignal(),
            );
            return normalizeAcpPromptLayersPayload(remote);
          } catch {
            // Offline or unreachable: fall back to local global snapshot.
          }
        }
        return buildLocalPromptLayersPayload(snap.promptLayers.config, {
          scope: 'chat',
          chatKey: opts.chatKey,
        });
      }

      const local = () => buildLocalPromptLayersPayload(preferences.getSnapshot().promptLayers.config);
      if (!activeAuth || host.isOffline() || (snap.promptLayers.initialized && hasPendingConfigSync())) {
        return local();
      }
      try {
        const remote = await activeAuth.client.getPromptLayers({ scope: 'global' }, host.getSignal());
        if (!isCurrent(activeAuth) || snap.revision !== preferences.getRevision()) return local();
        const normalized = normalizeAcpPromptLayersPayload(remote);
        if (!snap.promptLayers.initialized) {
          await preferences.updatePromptLayers(normalized.config, { markInitialized: true });
          return local();
        }
        return hasPendingConfigSync() ? local() : normalized;
      } catch {
        return local();
      }
    },

    async savePromptLayers(
      config: AcpPromptLayersConfig,
      rawOptions?: string | PromptLayersSaveOptions,
    ): Promise<AcpPromptLayersApiPayload> {
      const opts: PromptLayersSaveOptions =
        typeof rawOptions === 'string'
          ? { scope: rawOptions.trim() ? 'chat' : 'global', chatKey: rawOptions.trim() }
          : rawOptions ?? {};

      // Per-chat override lives on the active remote node.
      if (opts.scope === 'chat' && opts.chatKey) {
        const activeAuth = host.getActiveAuth();
        if (!activeAuth || host.isOffline()) {
          throw new Error('节点离线，无法保存当前对话的独立提示词覆盖。');
        }
        const saved = await activeAuth.client.savePromptLayers(
          config,
          { scope: 'chat', chatKey: opts.chatKey, chatLabel: opts.chatLabel },
          host.getSignal(),
        );
        return normalizeAcpPromptLayersPayload(saved);
      }

      // Global prompt layers: save locally FIRST, then apply snapshot to active node.
      const target = host.getActiveAuth();
      const updated = await preferences.updatePromptLayers(config, { markInitialized: true });
      await syncConfigIfDirty({ silent: false }, target);
      return buildLocalPromptLayersPayload(updated.promptLayers.config, { scope: 'global' });
    },

    async updatePromptLayersChatOverride(
      request: AcpPromptLayersChatOverrideRequest,
    ): Promise<AcpPromptLayersApiPayload> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        throw new Error('节点离线，无法切换对话独立提示词定制。');
      }
      const res = await activeAuth.client.updatePromptLayersChatOverride(request, host.getSignal());
      return normalizeAcpPromptLayersPayload(res);
    },

    async triggerPromptLayersTail(opts?: { cancel?: boolean; chatKey?: string }) {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return { ok: false, error: '节点离线或未连接，无法预约尾部提醒。' };
      }
      try {
        return await activeAuth.client.triggerPromptLayersTail(opts, host.getSignal());
      } catch (error) {
        return { ok: false, error: describeClientError(error, '尾部提醒预约失败。') };
      }
    },

    async syncAcpToolPrompts(request: ToolPromptSyncRequest): Promise<ToolPromptSyncResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return { ok: false, updatedCount: 0 };
      }
      try {
        return await activeAuth.client.syncToolPrompts(request, host.getSignal());
      } catch {
        return { ok: false, updatedCount: 0 };
      }
    },

    async triggerAcpKeepAliveNow(
      payload: AcpKeepAliveNowRequest = {},
    ): Promise<AcpKeepAliveNowResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return {
          ok: false,
          pending: false,
          effectiveKind: null,
          chatKey: payload.chatKey ?? '',
          engineMode: 'acp',
          error: '节点离线或未连接，无法预约立刻保活。',
        };
      }
      try {
        await syncConfigIfDirty({ silent: true });
        return await activeAuth.client.triggerKeepAliveNow(payload, host.getSignal());
      } catch (error) {
        return {
          ok: false,
          pending: false,
          effectiveKind: null,
          chatKey: payload.chatKey ?? '',
          engineMode: 'acp',
          error: describeClientError(error, '立刻保活请求失败。'),
        };
      }
    },

    async freshAcpSession(payload = {}) {
      return host.freshSession(payload.chatKey, payload.model);
    },

    /* ---------------------------------------------------------------- *
     * Node management (single-step save-and-activate, metadata edit)
     * ---------------------------------------------------------------- */

    async getAcpNodes(): Promise<AcpNodesStateResponse> {
      return buildNodesState();
    },

    async addAcpNode(payload: AcpNodeMutatePayload) {
      const result = await host.addAndActivateFromPayload(payload);
      const state = buildNodesState({
        ok: result.ok,
        ...(result.node ? { savedNodeId: result.node.id } : {}),
        activated: result.ok,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      if (!result.ok || !result.node) {
        return {
          ...state,
          ok: false,
          ...(result.recoveryRequired ? { errorCode: result.errorCode ?? 'RECOVERY_REQUIRED' } : {}),
        };
      }
      await usageStore.recordNodeMeta({
        nodeId: result.node.id,
        instanceId: result.node.instanceId,
        name: result.node.name,
        deleted: false,
      });
      const publicItem = toPublicNode(result.node, host.getActiveNodeId(), host.getAccountState().accountLabel);
      return {
        ...state,
        ok: true,
        node: publicItem,
        savedNodeId: result.node.id,
        activated: true,
      };
    },

    async updateAcpNode(id: string, payload: AcpNodeMutatePayload) {
      const existing = host.getNodes().find((n) => n.id === id);
      if (!existing) {
        return { ...buildNodesState({ ok: false, error: '目标节点不存在。', errorCode: 'NODE_NOT_FOUND' }) };
      }
      const nextSecret = typeof payload.secret === 'string' ? payload.secret.trim() : '';
      const endpointUnchanged = sameEndpoint(payload.endpoint, existing.endpoint);

      // Metadata-only edit (name / note): serialized update without touching Profile or Secrets.
      if (!nextSecret && endpointUnchanged) {
        const res = await host.updateNodeMetadata(id, {
          name: payload.name,
          note: payload.note ?? '',
        });
        const state = buildNodesState({
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        });
        if (!res.ok || !res.node) return { ...state, ok: false };
        await usageStore.recordNodeMeta({
          nodeId: res.node.id,
          instanceId: res.node.instanceId,
          name: res.node.name,
          deleted: false,
        });
        return {
          ...state,
          ok: true,
          node: toPublicNode(res.node, host.getActiveNodeId(), host.getAccountState().accountLabel),
        };
      }

      if (!nextSecret) {
        return {
          ...buildNodesState({
            ok: false,
            error: '修改节点地址需要重新填写访问密钥或粘贴新配对串。',
            errorCode: 'INVALID_PAIRING',
          }),
        };
      }

      const result = await host.addAndActivateFromPayload(payload, id);
      const state = buildNodesState({
        ok: result.ok,
        ...(result.node ? { savedNodeId: result.node.id } : {}),
        activated: result.ok && host.getActiveNodeId() === id,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      if (!result.ok || !result.node) return { ...state, ok: false };
      await usageStore.recordNodeMeta({
        nodeId: result.node.id,
        instanceId: result.node.instanceId,
        name: result.node.name,
        deleted: false,
      });
      return {
        ...state,
        ok: true,
        node: toPublicNode(result.node, host.getActiveNodeId(), host.getAccountState().accountLabel),
        savedNodeId: result.node.id,
        activated: host.getActiveNodeId() === id,
      };
    },

    async deleteAcpNode(id: string) {
      const target = host.getNodes().find((n) => n.id === id);
      const res = await host.deleteNode(id);
      if (res.ok && target) {
        confirmed.delete(configKey({ nodeId: id, instanceId: target.instanceId }));
        // Retain historical usage records & archives; only mark nodeHistory entry deleted.
        await usageStore.recordNodeMeta({
          nodeId: target.id,
          instanceId: target.instanceId,
          name: target.name,
          deleted: true,
        });
      }
      return buildNodesState({
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      });
    },

    async testAcpNode(idOrDraft: string | AcpNodeTestPayload): Promise<AcpNodeTestResponse> {
      if (typeof idOrDraft === 'string') {
        const node = host.getNodes().find((n) => n.id === idOrDraft);
        if (!node) {
          return { ok: false, reachable: false, error: '目标节点不存在。', errorCode: 'NODE_NOT_FOUND' };
        }
        const tested = await host.testNode(idOrDraft);
        if (!tested) {
          return { ok: false, reachable: false, error: '当前有操作正在进行，请稍后重试。' };
        }
        return mapNodeTestToResponse(tested, node);
      }

      const rawEndpoint = idOrDraft.endpoint ?? '';
      const normalized = normalizeNodeEndpoint(rawEndpoint);
      if (!normalized) {
        return { ok: false, reachable: false, error: '节点地址格式无效。', errorCode: 'INVALID_ENDPOINT' };
      }
      const security = classifyEndpointSecurity(normalized);
      if (!security.ok) {
        return { ok: false, reachable: false, error: security.message, errorCode: security.code };
      }
      if (security.requiresInsecureConfirm && idOrDraft.allowInsecurePublicHttp !== true) {
        return {
          ok: false,
          reachable: false,
          error: '公网明文 HTTP 需要勾选风险确认后再测试。',
          errorCode: 'PUBLIC_HTTP_CONFIRM_REQUIRED',
        };
      }
      const started = Date.now();
      const probeClient = new TtNodeClient({
        endpoint: normalized,
        clientId: preferences.getClientId(),
        fetchImpl: host.getFetchImpl(),
      });
      try {
        // Read-only health check only: never call /tt/pair during draft testing so
        // previewing a pairing URI cannot rotate active credentials or burn pair rate limits.
        const health = await probeClient.getHealth(host.getSignal());
        const latencyMs = Math.max(0, Date.now() - started);
        // Validate V1 URL construction too.
        buildNodeV1Url(normalized);
        return {
          ok: true,
          reachable: true,
          latencyMs,
          protocolVersion: health.protocolVersion,
          pluginVersion: health.pluginVersion,
          agyVersion: health.agyVersion,
          agyAvailable: health.acpAvailable,
          authState: 'unknown',
        };
      } catch (error) {
        const err = error instanceof ExternalBridgeError ? error : null;
        return {
          ok: false,
          reachable: Boolean(err && (err.kind === 'unauthorized' || err.kind === 'legacy_node')),
          errorCode: err?.kind,
          error: describeClientError(error, '节点连接测试失败。'),
        };
      }
    },

    async activateAcpNode(nodeId: string): Promise<AcpNodeActivateResponse> {
      const target = host.getNodes().find((n) => n.id === nodeId);
      if (!target) {
        return {
          ok: false,
          activeNodeId: host.getActiveNodeId() ?? '',
          activeNodeName: '',
          activeNodeType: 'remote',
          error: '目标节点不存在。',
          errorCode: 'NODE_NOT_FOUND',
        };
      }
      const isSameAndExternal = host.getActiveNodeId() === nodeId && host.isExternalRoute();
      const res = isSameAndExternal ? await host.reattachActiveNode() : await host.switchNode(nodeId);
      const activeId = host.getActiveNodeId() ?? '';
      const activeNode = host.getNodes().find((n) => n.id === activeId) ?? null;
      return {
        ok: res.ok,
        activeNodeId: activeNode?.id ?? activeId,
        activeNodeName: activeNode?.name ?? '',
        activeNodeType: 'remote',
        ...(res.busy ? { busy: true } : {}),
        ...(res.error ? { error: res.error } : {}),
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
      };
    },

    /* ---------------------------------------------------------------- *
     * Auth & Quota (/tt/ui/auth/*, /tt/ui/quota/refresh)
     * ---------------------------------------------------------------- */

    async getAcpAuthStatus(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(createEmptyAcpAuthStatus(), activeNode);
      }
      const seq = ++statusSeq;
      const epoch = host.getAccountEpoch?.();
      const authStatusEpoch = host.getAuthStatusEpoch?.();
      const current = () =>
        seq === statusSeq &&
        epoch === host.getAccountEpoch?.() &&
        authStatusEpoch === host.getAuthStatusEpoch?.() &&
        isCurrent(activeAuth);
      try {
        const res = await activeAuth.client.getAuthStatus(host.getSignal());
        if (!current()) return staleAccount();
        return enrichAuthStatus(res.ok ? applyEvidence(res) :
          { ...res, ...host.getAccountState(), quota: projectQuota() }, activeNode);
      } catch (error) {
        if (!current()) return staleAccount();
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            ...host.getAccountState(),
            quota: projectQuota(),
            message: describeClientError(error, '无法读取节点账号状态。'),
          },
          activeNode,
        );
      }
    },

    async startAcpWebLogin(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: '请先连接可用节点。' },
          activeNode,
        );
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      try {
        return enrichAuthStatus(await activeAuth.client.startWebLogin(host.getSignal()), activeNode);
      } catch (error) {
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '发起网页登录失败。'),
          },
          activeNode,
        );
      }
    },

    async submitAcpWebLogin(code: string): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: '请先连接可用节点。' },
          activeNode,
        );
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      const current = beginAccountRequest(activeAuth);
      try {
        const res = await activeAuth.client.submitWebLogin(code, host.getSignal());
        if (!current()) return staleAccount();
        return enrichAuthStatus(res.ok ? applyEvidence(res, true, true) : res, activeNode);
      } catch (error) {
        if (!current()) return staleAccount();
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '提交授权码失败。'),
          },
          activeNode,
        );
      }
    },

    async cancelAcpWebLogin(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(createEmptyAcpAuthStatus(), activeNode);
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      try {
        return enrichAuthStatus(await activeAuth.client.cancelWebLogin(host.getSignal()), activeNode);
      } catch (error) {
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '取消登录失败。'),
          },
          activeNode,
        );
      }
    },

    async logoutAcpAuth(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: '请先连接可用节点。' },
          activeNode,
        );
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      const current = beginAccountRequest(activeAuth);
      try {
        const res = await activeAuth.client.logoutAuth(host.getSignal());
        if (!current()) return staleAccount();
        return enrichAuthStatus(res.ok ? applyEvidence({ ...res, remoteAuthState: 'unauthenticated' }, false, true) : res, activeNode);
      } catch (error) {
        if (!current()) return staleAccount();
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '退出登录失败。'),
          },
          activeNode,
        );
      }
    },

    async refreshAcpAccount(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: '请先连接可用节点。' },
          activeNode,
        );
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      const current = beginAccountRequest(activeAuth);
      try {
        const res = await activeAuth.client.refreshAccount(host.getSignal());
        if (!current()) return staleAccount();
        return enrichAuthStatus(res.ok ? applyEvidence(res, false, true) : res, activeNode);
      } catch (error) {
        if (!current()) return staleAccount();
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '刷新账号失败。'),
          },
          activeNode,
        );
      }
    },

    async reconnectAcpAuth(): Promise<AcpAuthStatusResponse> {
      const activeNodeId = host.getActiveNodeId();
      const activeNode = activeNodeId
        ? host.getNodes().find((n) => n.id === activeNodeId) ?? null
        : null;
      const activeAuth = host.getActiveAuth();
      if (!activeNode || !activeAuth) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: '请先连接可用节点。' },
          activeNode,
        );
      }
      if (!allowsRemoteWebLogin(activeNode.endpoint)) {
        return enrichAuthStatus(
          { ...createEmptyAcpAuthStatus(), ok: false, state: 'error', message: TT_INSECURE_TRANSPORT_ERROR },
          activeNode,
        );
      }
      const current = beginAccountRequest(activeAuth);
      try {
        const res = await activeAuth.client.reconnectAuth(host.getSignal());
        if (!current()) return staleAccount();
        return enrichAuthStatus(res.ok ? applyEvidence(res, false, true) : res, activeNode);
      } catch (error) {
        if (!current()) return staleAccount();
        return enrichAuthStatus(
          {
            ...createEmptyAcpAuthStatus(),
            ok: false,
            state: 'error',
            message: describeClientError(error, '重载 ACP 失败。'),
          },
          activeNode,
        );
      }
    },

    async refreshAcpQuota(): Promise<AcpQuotaRefreshResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return {
          ok: false,
          refreshed: false,
          cooldown: false,
          quota: { ...EMPTY_QUOTA, error: '当前未连接可用节点。' },
        };
      }
      const epoch = host.getAccountEpoch?.();
      if (
        quotaInFlight &&
        quotaInFlight.auth === activeAuth &&
        quotaInFlight.epoch === epoch
      ) {
        return quotaInFlight.promise;
      }
      host.onQuotaRefreshAttempt?.(activeAuth.nodeId);
      const seq = ++quotaSeq;
      const stale = { ok: false, refreshed: false, cooldown: false, quota: EMPTY_QUOTA };
      const task = (async (): Promise<AcpQuotaRefreshResponse> => {
        try {
          const res = await activeAuth.client.refreshQuota(host.getSignal());
          if (!isCurrent(activeAuth) || seq !== quotaSeq || epoch !== host.getAccountEpoch?.()) return stale;
          if (!res.ok) return { ...res, activeNodeId: activeAuth.nodeId };
          const merged = applyEvidence(res);
          return { ...merged, activeNodeId: activeAuth.nodeId };
        } catch (error) {
          if (!isCurrent(activeAuth) || seq !== quotaSeq || epoch !== host.getAccountEpoch?.()) return stale;
          return {
            ok: false,
            refreshed: false,
            cooldown: false,
            quota: {
              ...EMPTY_QUOTA,
              error: describeClientError(error, '刷新官方额度失败。'),
            },
          };
        }
      })();
      const entry = { auth: activeAuth, epoch, promise: task };
      quotaInFlight = entry;
      const settle = () => {
        if (quotaInFlight === entry) quotaInFlight = null;
      };
      task.then(settle, settle);
      return task;
    },

    /* ---------------------------------------------------------------- *
     * Diagnostic Logs (/tt/ui/logs*)
     * ---------------------------------------------------------------- */

    async getAcpLogs(opts = {}): Promise<AcpLogsResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return { ok: false, total: 0, entries: [], debugEnabled: false };
      }
      try {
        const res = await activeAuth.client.getLogs(opts, host.getSignal());
        return normalizeAcpLogsResponse(res);
      } catch {
        return { ok: false, total: 0, entries: [], debugEnabled: false };
      }
    },

    async clearAcpLogs(): Promise<AcpLogsClearResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return { ok: false, cleared: 0, debugEnabled: false };
      }
      try {
        const res = await activeAuth.client.clearLogs(host.getSignal());
        return normalizeAcpLogsClearResponse(res);
      } catch {
        return { ok: false, cleared: 0, debugEnabled: false };
      }
    },

    async setAcpDiagnosticDebug(enabled: boolean): Promise<AcpLogsDebugResponse> {
      const activeAuth = host.getActiveAuth();
      if (!activeAuth || host.isOffline()) {
        return { ok: false, debugEnabled: !enabled, error: '节点离线或未连接。' };
      }
      try {
        return await activeAuth.client.setDiagnosticDebug(enabled, host.getSignal());
      } catch (error) {
        return {
          ok: false,
          debugEnabled: !enabled,
          error: describeClientError(error, '切换 Debug 详细日志失败。'),
        };
      }
    },

    /* ---------------------------------------------------------------- *
     * Remote Node Update / Upgrade / Restart (/tt/ui/update*, restart)
     * ---------------------------------------------------------------- */

    async checkRemoteNodeUpdate(nodeId: string): Promise<RemoteNodeUpdateCheckResponse> {
      const node = host.getNodes().find((n) => n.id === nodeId);
      const client = node ? createClientForNode(node) : null;
      if (!node || !client) {
        return {
          ok: false,
          currentVersion: '',
          currentCommit: '',
          latestVersion: '',
          latestCommit: '',
          updateAvailable: false,
          updateMode: 'readonly',
          platform: 'other',
          agyVersion: '',
          agyOutdated: false,
          minRecommendedAgyVersion: '',
          checkedAt: Date.now(),
        };
      }
      try {
        return await client.checkUpdate(host.getSignal());
      } catch {
        return {
          ok: false,
          currentVersion: '',
          currentCommit: '',
          latestVersion: '',
          latestCommit: '',
          updateAvailable: false,
          updateMode: 'readonly',
          platform: 'other',
          agyVersion: '',
          agyOutdated: false,
          minRecommendedAgyVersion: '',
          checkedAt: Date.now(),
        };
      }
    },

    async triggerRemoteNodeUpdate(nodeId: string): Promise<RemoteNodeUpdateResponse> {
      const node = host.getNodes().find((n) => n.id === nodeId);
      const client = node ? createClientForNode(node) : null;
      const fail = (message: string): RemoteNodeUpdateResponse => ({
        ok: false,
        updated: false,
        restarting: false,
        previousVersion: '',
        previousCommit: '',
        newVersion: '',
        newCommit: '',
        updateMode: 'readonly',
        message,
      });
      if (!node || !client) return fail('节点未连接或缺少访问令牌。');
      if (!allowsRemoteWebLogin(node.endpoint)) return fail(TT_INSECURE_TRANSPORT_ERROR);
      try {
        return await client.triggerUpdate(host.getSignal());
      } catch (error) {
        return fail(describeClientError(error, '更新节点失败。'));
      }
    },

    async upgradeRemoteNodeAgy(nodeId: string): Promise<RemoteNodeAgyUpgradeResponse> {
      const node = host.getNodes().find((n) => n.id === nodeId);
      const client = node ? createClientForNode(node) : null;
      const fail = (message: string): RemoteNodeAgyUpgradeResponse => ({
        ok: false,
        previousVersion: '',
        newVersion: '',
        reloaded: false,
        message,
      });
      if (!node || !client) return fail('节点未连接或缺少访问令牌。');
      if (!allowsRemoteWebLogin(node.endpoint)) return fail(TT_INSECURE_TRANSPORT_ERROR);
      try {
        return await client.upgradeAgy(host.getSignal());
      } catch (error) {
        return fail(describeClientError(error, '升级 agy 失败。'));
      }
    },

    async restartRemoteNode(nodeId: string): Promise<RemoteNodeRestartResponse> {
      const node = host.getNodes().find((n) => n.id === nodeId);
      const client = node ? createClientForNode(node) : null;
      if (!node || !client) {
        return { ok: false, restarting: false, message: '节点未连接或缺少访问令牌。' };
      }
      if (!allowsRemoteWebLogin(node.endpoint)) {
        return { ok: false, restarting: false, message: TT_INSECURE_TRANSPORT_ERROR };
      }
      try {
        return await client.restartNode(host.getSignal());
      } catch (error) {
        return {
          ok: false,
          restarting: false,
          message: describeClientError(error, '重启节点失败。'),
        };
      }
    },

    async restartService(): Promise<RestartServiceResponse> {
      const activeNodeId = host.getActiveNodeId();
      if (!activeNodeId) {
        return { ok: false, error: '当前没有活跃节点。' };
      }
      const res = await adapter.restartRemoteNode!(activeNodeId);
      return {
        ok: res.ok,
        restarting: res.restarting,
        ...(res.previousBootId ? { previousBootId: res.previousBootId } : {}),
        ...(res.message ? { message: res.message, ...(res.ok ? {} : { error: res.message }) } : {}),
      };
    },
  };

  return adapter;
}
