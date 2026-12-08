/**
 * Step 14-Fix9：前端会话作用域纯函数。
 *
 * 多开面板（宿主 iframe / 独立窗口 / 侧边栏）共享同一条 SSE 广播，
 * 服务端会在 STATE_UPDATE / 心跳响应里携带：
 * - `payloadConversationId`：本份快照实际归属的 AGY 会话；
 * - `conversationId`：旧版服务端沿用的同一语义字段。
 *
 * 这里只做纯数据判定，不触碰 DOM / 网络 / 全局状态，供 bridge-client 与
 * index 共用，避免各调用点各自实现一套「差不多」的过滤规则。
 */

export interface ConversationScopedFields {
  payloadConversationId?: unknown;
  conversationId?: unknown;
  boundConversationId?: unknown;
}

/** 读取去空白字符串；非字符串 / 空白一律视为空串。 */
export function readConversationId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 读取一份载荷的实际归属会话 ID。
 *
 * 协议约定优先 `payloadConversationId`，旧版服务端字段 `conversationId`
 * 作为回退；空串按「缺失」处理（`||` 语义），避免空字符串遮蔽回退字段。
 */
export function effectivePayloadConversationId(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return '';
  }
  const raw = payload as Record<string, unknown>;
  const explicit = readConversationId(raw.payloadConversationId);
  if (explicit) return explicit;
  return readConversationId(raw.conversationId);
}

export interface HostConversationScope {
  /** 当前面板是否为独立浏览器窗口（可实时跟随左侧活跃会话）。 */
  standaloneWindow: boolean;
  /** 宿主 iframe / URL hash 绑定的会话 ID；空串表示尚未绑定。 */
  hostConversationId?: unknown;
}

/**
 * 判断「无会话归属（空 payloadConversationId）」的广播是否仅属于导航切换。
 *
 * 场景：用户离开某个会话（`leaving` / `switchingLeft: true`）或切换到空白设置页，
 * 此时并非用户显式点击全局关闭（`topLevelEnabled !== false`）。已绑定具体会话的
 * 内置面板必须忽略这类导航态载荷，绝不能因此关闭桥接、进入待命或掐断生成。
 */
export function isNavigationOnlyGlobalPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  if (effectivePayloadConversationId(payload).length > 0) return false;
  const raw = payload as Record<string, unknown>;
  if (raw.topLevelEnabled === false) return false;
  if (raw.switchingLeft === true) return true;
  return (
    typeof raw.activeConversationId === 'string' &&
    raw.activeConversationId.trim() === ''
  );
}

/**
 * 非独立窗口且已绑定宿主会话时，判断载荷是否属于「另一个 AGY 会话」或纯导航态。
 *
 * 只有真正的全局熄灯（`topLevelEnabled === false`）才广播给所有已绑定面板；
 * 其它对话的切换 / `leaving` 空载荷绝不穿透到已绑定的内置面板。
 */
export function isForeignHostConversationPayload(
  payload: unknown,
  scope: HostConversationScope,
): boolean {
  if (scope.standaloneWindow) return false;
  const host = readConversationId(scope.hostConversationId);
  if (!host) return false;
  const effective = effectivePayloadConversationId(payload);
  if (effective.length > 0) return effective !== host;
  return isNavigationOnlyGlobalPayload(payload);
}

export interface StopGenerationDecisionInput {
  isLeader: boolean;
  wasEnabled: boolean;
  state: {
    enabled: boolean;
    topLevelEnabled?: boolean;
    pausedByMismatch?: boolean;
    switchingLeft?: boolean;
    activeConversationId?: string;
    payloadConversationId?: string;
  };
  generating: boolean;
  standaloneWindow: boolean;
  activeTurnToken: string;
  activeConversationId: string;
}

/**
 * 判定状态切换由开启变为关闭时，是否允许中止 SillyTavern 当前正在进行的生成。
 *
 * 红线：仅仅在 Antigravity 中切换查看其它会话、或进入 `leaving` / 空白导航态，
 * 绝不能调用 `stopGeneration()` 掐断后台仍在运行的会话长连接；只有用户显式
 * 全局关闭，或显式关闭当前正在生成的同一会话本身，才允许立即停止生成。
 */
export function shouldStopGenerationOnBindingChange(
  input: StopGenerationDecisionInput,
): boolean {
  if (!input.isLeader || !input.generating) return false;
  if (!input.wasEnabled || input.state.enabled) return false;

  if (input.state.topLevelEnabled === false) return true;

  const isStandalone = input.standaloneWindow;
  const activeId = readConversationId(input.state.activeConversationId);
  const noActiveSession = isStandalone && activeId === '';
  const effectiveSwitchingLeft =
    isStandalone && input.state.switchingLeft === true;
  if (noActiveSession || effectiveSwitchingLeft) return false;

  const turnToken = readConversationId(input.activeTurnToken);
  const turnCid = readConversationId(input.activeConversationId);
  const payloadCid = readConversationId(input.state.payloadConversationId);

  if (turnToken && turnCid) {
    if (payloadCid && payloadCid !== turnCid) return false;
    if (isStandalone && activeId && activeId !== turnCid) return false;
  }

  return true;
}

/**
 * 绑定状态快照是否属于另一个会话。
 *
 * `BridgeClient` 会把本次吸收载荷的实际归属 ID 写入
 * `UiBindingState.payloadConversationId`；宿主面板据此在渲染前再兜底过滤
 * 一次，绝不把其它会话的 `pausedByMismatch` 画到本面板。
 */
export function isForeignHostConversationState(
  state: unknown,
  scope: HostConversationScope,
): boolean {
  if (scope.standaloneWindow) return false;
  const host = readConversationId(scope.hostConversationId);
  if (!host || !state || typeof state !== 'object' || Array.isArray(state)) {
    return false;
  }
  const effective = readConversationId(
    (state as Record<string, unknown>).payloadConversationId,
  );
  return effective.length > 0 && effective !== host;
}

/**
 * 服务端显式重绑 ID 是否允许采纳。
 *
 * 红线：宿主面板已绑定会话时，只接受与宿主 / 当前跟随会话一致的绑定；
 * 绝不把 URL hash 改写成另一个 AGY 会话。未绑定面板可安全采纳首次绑定。
 */
export function shouldAdoptBoundConversationId(
  boundConversationId: unknown,
  payload: unknown,
  scope: HostConversationScope & { followedConversationId?: unknown },
): boolean {
  const bound = readConversationId(boundConversationId);
  if (!bound) return false;

  if (scope.standaloneWindow) {
    const followed = readConversationId(scope.followedConversationId);
    // 独立窗口尚未跟随任何会话：允许首次绑定；已跟随时只接受当前会话，
    // 且载荷若明确标注归属，必须与当前跟随会话一致（防止迟到快照回写）。
    if (followed.length === 0) return true;
    const effective = effectivePayloadConversationId(payload);
    return bound === followed && (effective.length === 0 || effective === followed);
  }

  const host = readConversationId(scope.hostConversationId);
  if (!host) return true;
  const effective = effectivePayloadConversationId(payload);
  // 只有「明确归属于本宿主会话」且绑定 ID 与之一致时才允许更新 hash。
  return bound === host && (effective.length === 0 || effective === host);
}

/**
 * 独立窗口的「过期 / 错配状态快照」判定。
 *
 * 当 `payloadConversationId` 与响应/请求会话不一致时，这份快照属于
 * 迟到或串台数据；若当前酒馆聊天正匹配某个活跃绑定，宁可保持现状也绝不
 * 让 `pausedByMismatch` 闪一下。
 */
export function isMismatchedStatusSnapshot(
  payload: unknown,
  requestedConversationId?: unknown,
): boolean {
  const effective = effectivePayloadConversationId(payload);
  if (!effective) return false;
  const requested =
    readConversationId(requestedConversationId) ||
    readConversationId(
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).conversationId
        : '',
    );
  return requested.length > 0 && effective !== requested;
}
