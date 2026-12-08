/**
 * 路线 3（桌面端 Aux Pane）双向安全握手与原生框代发桥接（严格单页签隔离）。
 *
 * 合规与安全红线：
 * 1. 所有解锁状态与一次性 Nonce 严格保存在当前标签页内存，绝不写入
 *    `localStorage`、绝不绑定全局 Leader 状态 —— 外部浏览器同时打开时仍保持锁框；
 * 2. 双向 `postMessage` 严格校验 `event.origin` + `event.source` + 一次性 Nonce；
 * 3. 人类主动触发操作（主发送 / 重生成 / 重抽 / 续写）必须严格校验
 *    `event.isTrusted === true`，非可信合成事件一律拒绝；
 * 4. 维护前端「生成中回合锁」防并发重入，直到收到回合完成/中止信号或超时自动释放。
 */

/** 路线 3 支持拦截并映射的 4 类人类原生操作。 */
export type AuxPaneUserAction = 'send' | 'regenerate' | 'swipe' | 'continue';

/** 壳页向酒馆 iframe 广播的能力握手消息。 */
export interface HostCapabilitiesMessage {
  type: 'agy-host-capabilities';
  hostCanSendMessage: boolean;
  nonce: string;
}

/** 酒馆 iframe 向壳页发送的代发请求。 */
export interface AuxSendMessage {
  type: 'agy-aux-send';
  nonce: string;
  action: AuxPaneUserAction;
  message: string;
  conversationId: string;
  /**
   * 发送瞬间酒馆末尾助手楼层的并行 swipe 总数（可选）。
   *
   * 壳页据此透传给 Launcher / Hook，让服务端精确识别「并行 Swipe」与 Case C；
   * 非有限非负整数时一律省略，既有 `posted` 断言在未传入时逐字节一致。
   */
  tailSwipeCount?: number;
  /** 发送瞬间末尾助手楼层当前选中的 0-based `swipe_id`（可选）。 */
  tailSwipeIndex?: number;
}

/**
 * 未绑定已启动会话时，酒馆 iframe 向壳页发送的一步开新档 + 首句代发请求。
 *
 * 与 `AuxSendMessage` 的差异：不含 `conversationId`（新会话由壳页创建），
 * 额外携带新会话标题，壳页据此先 `new-conversation` 再投递首句。
 */
export interface AuxStartConversationMessage {
  type: 'agy-aux-start-conversation';
  nonce: string;
  action: AuxPaneUserAction;
  message: string;
  title: string;
  /**
   * 新建会话使用的模型 ID（可选；空串 / 缺省时保持产品默认模型）。
   *
   * 真机验收：用户在 Aux Pane 空白页选好模型再发送首句时走的是
   * `agy-aux-start-conversation` → 壳页 `/_sidecar/new-conversation` 链路，
   * 不透传该字段会让新建出的会话仍落在默认模型。
   */
  model?: string;
}

/** 酒馆 iframe 向壳页发送的切换聚焦会话请求（路线 3 零初始化开新档）。 */
export interface AuxToggleConversationMessage {
  type: 'agy-aux-toggle-conversation';
  nonce: string;
  conversationId: string;
}

/** 酒馆 iframe 向壳页发送的远端改名中继请求（远程 NAS 酒馆 + 桌面端路线 3）。 */
export interface AuxRenameConversationMessage {
  type: 'agy-aux-rename-conversation';
  nonce: string;
  conversationId: string;
  title: string;
}

/** 校验来源是否属于受信任的桌面端 Aux Pane 壳页（`plugin://` 或本机回环）。 */
export function isTrustedHostOrigin(origin: unknown): boolean {
  const value = String(origin ?? '').trim();
  if (!value) return false;
  if (value.startsWith('plugin://')) return true;
  return /^https?:\/\/(127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(value);
}

/**
 * 将酒馆原生交互动作映射为发往 Antigravity 的标准消息文本。
 *
 * - `send`：原样透传用户正文（空白时返回 `null` 拒绝）；
 * - `regenerate` / `swipe`：映射为 `!retry`；
 * - `continue`：映射为 `继续`。
 */
export function mapAuxActionToMessage(
  action: AuxPaneUserAction,
  userText = '',
): string | null {
  switch (action) {
    case 'send': {
      const trimmed = String(userText ?? '').trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    case 'regenerate':
    case 'swipe':
      return '!retry';
    case 'continue':
      return '继续';
    default:
      return null;
  }
}

/**
 * 归一化末尾助手楼层的并行 swipe 计数 / 索引（仅为有限非负整数时附带）。
 *
 * 两个字段任一非法（`undefined` / `NaN` / 负数 / 非数字）时**整块省略**，
 * 保证未传入的调用点载荷与旧版逐字节一致（既有 `posted` 断言零回归）。
 */
export function normalizeSwipeIndexFields(
  rawCount: unknown,
  rawIndex: unknown,
): { tailSwipeCount?: number; tailSwipeIndex?: number } {
  const count = Number(rawCount);
  const index = Number(rawIndex);
  if (!Number.isFinite(count) || count < 0) return {};
  if (!Number.isFinite(index) || index < 0) return {};
  return {
    tailSwipeCount: Math.trunc(count),
    tailSwipeIndex: Math.trunc(index),
  };
}

export interface AuxPaneBridgeOptions {
  /** 能力变化回调（单页签独立控制原生框解锁/锁定）。 */
  onHostCapabilityChange?: (canSend: boolean) => void;
  /** 代发回执回调（一步开新档成功时透传壳页新建的 `conversationId`）。 */
  onSendAck?: (ack: { ok: boolean; error?: string; conversationId?: string }) => void;
  /**
   * 空白 `+` 页发首句前的防呆回调：仅当用户已点过「开启桥接」且存在有效
   * `pendingBind` 时才允许发 `agy-aux-start-conversation`。
   *
   * 缺省或返回 `false` 一律拦截，绝不静默创建未绑定的普通对话。
   */
  canStartNewConversation?: () => boolean;
  /**
   * 读取当前下拉菜单选中的会话模型（空白 `+` 页一步开新档时透传给壳页）。
   *
   * `stale === true` 表示选中的模型已被服务端停用：这类情况下**绝不**发
   * `agy-aux-start-conversation`（静默使用已停用模型会回落到其它档位，消耗与
   * 预期不符），改为回调 {@link AuxPaneBridgeOptions.onStaleModelBlocked} 提示
   * 用户先重选可用模型。缺省或抛错时按「未选模型」处理，绝不影响既有语义。
   */
  getSelectedModel?: () => { model: string; stale: boolean };
  /**
   * 选中已停用模型而被拦截时的用户提示回调（缺省静默拦截）。
   *
   * 由调用方复用既有的停用模型告警文案，零方位词。
   */
  onStaleModelBlocked?: () => void;
  /** 注入窗口对象（单测用，缺省使用全局 `window`）。 */
  windowLike?: {
    parent?: { postMessage(msg: unknown, targetOrigin: string): void } | null;
    /** 真实浏览器 iframe 判定用（单测替身通常不提供）。 */
    self?: unknown;
    /** 真实浏览器 iframe 判定用（单测替身通常不提供）。 */
    top?: unknown;
    addEventListener(type: string, listener: (event: any) => void): void;
    removeEventListener(type: string, listener: (event: any) => void): void;
  } | null;
  /**
   * 生成中回合锁兜底超时（毫秒，默认 300 秒，防异常断联永久死锁）。
   *
   * 90 秒对长文写作（单轮数千字）远远不够，误解锁会让第二轮并发重入；
   * 显式传入时仍严格按入参（单测 / 特殊场景可精确控制）。
   */
  turnLockTimeoutMs?: number;
}

export class AuxPaneBridge {
  private hostCanSendMessage = false;
  private sessionNonce = '';
  private hostOrigin = '';
  private turnInFlight = false;
  /**
   * 当前回合锁是否来自 `agy-aux-start-conversation`（空白页一步开新档）。
   *
   * 这类请求成功时当前空白页不再等待本页生成结束（回合已交接给新对话），
   * 因此收到任意 `agy-aux-send-ack` 都必须释放锁，避免切回空白页后被残留的
   * 「正在回复 / 正在生成中」死锁拦截。
   */
  private turnIsStartConversation = false;
  private turnLockTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly turnLockTimeoutMs: number;
  private readonly options: AuxPaneBridgeOptions;
  private boundListener: ((event: any) => void) | null = null;
  /** 主动握手重试定时器集合（收到能力广播 / uninstall 时全部清理，防 `node:test` 挂起）。 */
  private hostHandshakeTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(options: AuxPaneBridgeOptions = {}) {
    this.options = options;
    const rawTimeout = Number(options.turnLockTimeoutMs);
    this.turnLockTimeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : 300_000;
  }

  /**
   * 读取当前下拉菜单选中的模型（容错包装）。
   *
   * 回调缺省 / 抛错 / 返回非法结构一律降级为「未选模型 + 未停用」，
   * 绝不让模型读取失败拦截用户的首句发送。
   */
  private readSelectedModel(): { model: string; stale: boolean } {
    try {
      const raw = this.options.getSelectedModel?.();
      if (!raw || typeof raw !== 'object') return { model: '', stale: false };
      const record = raw as Record<string, unknown>;
      return {
        model: typeof record.model === 'string' ? record.model.trim() : '',
        stale: record.stale === true,
      };
    } catch {
      return { model: '', stale: false };
    }
  }

  /** 主动握手的短重试延迟（毫秒）：覆盖壳页 `iframe.onload` 广播早于扩展安装的异步加载场景。 */
  private static readonly HOST_HANDSHAKE_RETRY_DELAYS_MS = [300, 1_200] as const;

  private getWindow(): AuxPaneBridgeOptions['windowLike'] {
    if (this.options.windowLike !== undefined) return this.options.windowLike;
    return typeof window !== 'undefined' ? (window as any) : null;
  }

  /**
   * 是否处于真实浏览器 iframe 内（而非单测注入的极简替身）。
   *
   * 单元测试的假窗口只提供 `parent`，没有 `self` / `top`；真实 iframe 一定具备
   * `self === win` 且 `top !== win`。据此限定主动握手，确保既有断言
   * （如 `posted.length` / `posted[0].msg.type === 'agy-aux-send'`）不被影响。
   */
  private isSameOriginIframe(win: NonNullable<AuxPaneBridgeOptions['windowLike']>): boolean {
    if (win.self === undefined || win.top === undefined) return false;
    return win.self === win && win.top !== win;
  }

  /**
   * 主动向 `window.parent` 发送 `{ type: 'agy-aux-ready' }` 请求能力握手。
   *
   * 仅当处于真实 iframe 内、存在父窗口且尚未握手成功时发送；payload 不含任何
   * 会话标识、Nonce 或用户内容。发送失败（父窗口已销毁等）静默忽略。
   */
  private requestHostCapabilities(): boolean {
    if (this.isHostCapable()) return false;
    const win = this.getWindow();
    if (!win) return false;
    const parent = win.parent;
    if (!parent) return false;
    if ((parent as unknown) === win) return false;
    if (!this.isSameOriginIframe(win)) return false;
    try {
      parent.postMessage({ type: 'agy-aux-ready' }, '*');
      return true;
    } catch {
      return false;
    }
  }

  /** 安排 2 次短重试（已握手成功则立即跳过，不注册定时器）。 */
  private scheduleHostHandshakeRetries(): void {
    this.clearHostHandshakeTimers();
    for (const delayMs of AuxPaneBridge.HOST_HANDSHAKE_RETRY_DELAYS_MS) {
      const timer = setTimeout(() => {
        this.hostHandshakeTimers.delete(timer);
        this.requestHostCapabilities();
      }, delayMs);
      this.hostHandshakeTimers.add(timer);
    }
  }

  /** 彻底清理全部握手重试定时器（收到能力广播或卸载时调用）。 */
  private clearHostHandshakeTimers(): void {
    for (const timer of this.hostHandshakeTimers) clearTimeout(timer);
    this.hostHandshakeTimers.clear();
  }

  /** 启动监听来自外层壳页的能力握手与回执。 */
  install(): void {
    const win = this.getWindow();
    if (!win || this.boundListener) return;
    this.boundListener = (event: any) => this.handleMessageEvent(event);
    win.addEventListener('message', this.boundListener);
    // 先注册监听再主动握手，避免壳页立即回包时漏收；仅真实 iframe 才安排重试。
    if (this.requestHostCapabilities()) this.scheduleHostHandshakeRetries();
  }

  /** 卸载监听并重置本页签状态。 */
  uninstall(): void {
    const win = this.getWindow();
    if (win && this.boundListener) {
      win.removeEventListener('message', this.boundListener);
    }
    this.boundListener = null;
    this.clearHostHandshakeTimers();
    this.releaseTurnLock();
    this.hostCanSendMessage = false;
    this.sessionNonce = '';
    this.hostOrigin = '';
  }

  /** 当前页签是否具备路线 3 代发能力（严格单页签隔离）。 */
  isHostCapable(): boolean {
    return this.hostCanSendMessage && this.sessionNonce.length > 0 && this.hostOrigin.length > 0;
  }

  /** 当前页签是否正处于生成中回合锁。 */
  isTurnLocked(): boolean {
    return this.turnInFlight;
  }

  /** 收到 TURN_COMPLETED / TURN_ABORTED 或失败回执时释放回合锁。 */
  releaseTurnLock(): void {
    this.turnInFlight = false;
    this.turnIsStartConversation = false;
    if (this.turnLockTimer !== null) {
      clearTimeout(this.turnLockTimer);
      this.turnLockTimer = null;
    }
  }

  /** 处理 `window` 收到的 `message` 事件（公开供单测直调）。 */
  handleMessageEvent(event: {
    origin?: string;
    source?: unknown;
    data?: unknown;
  }): boolean {
    const win = this.getWindow();
    if (!win || !win.parent || event.source !== win.parent) return false;
    if (!isTrustedHostOrigin(event.origin)) return false;

    const data = event.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const record = data as Record<string, unknown>;

    if (record.type === 'agy-host-capabilities') {
      const canSend = record.hostCanSendMessage === true;
      const nonce = typeof record.nonce === 'string' ? record.nonce.trim() : '';
      const nextCapable = canSend && nonce.length >= 8;
      this.hostCanSendMessage = nextCapable;
      this.sessionNonce = nextCapable ? nonce : '';
      this.hostOrigin = nextCapable ? String(event.origin ?? '') : '';
      // 无论 canSend 真假，壳页已应答握手，立即停止全部短重试（防定时器泄漏）。
      this.clearHostHandshakeTimers();
      this.options.onHostCapabilityChange?.(nextCapable);
      return true;
    }

    if (record.type === 'agy-aux-send-ack') {
      const nonce = typeof record.nonce === 'string' ? record.nonce.trim() : '';
      if (!this.sessionNonce || nonce !== this.sessionNonce) return false;
      const ok = record.ok === true;
      // 常规续聊仅在失败时立即解锁，成功时继续等 TURN_COMPLETED / TURN_ABORTED。
      // 但空白页 `agy-aux-start-conversation` 无论成败都不再等本页生成结束：
      // 成功已把回合交接给新对话，失败则绝不能让空白页永久停在回合锁里。
      if (!ok || this.turnIsStartConversation) this.releaseTurnLock();
      // 一步开新档时壳页在回执中返回新建会话 id，透传给调用方完成绑定。
      const conversationId =
        typeof record.conversationId === 'string' ? record.conversationId.trim() : '';
      this.options.onSendAck?.({
        ok,
        ...(typeof record.error === 'string' ? { error: record.error } : {}),
        ...(conversationId ? { conversationId } : {}),
      });
      return true;
    }

    return false;
  }

  /**
   * 拦截并转发人类显式触发的操作到外层壳页。
   *
   * 严格校验 `event.isTrusted === true` + 已握手 + 非并发生成中。
   *
   * `params.startNewConversation === true` 且 `params.action === 'send'` 时，
   * 改发 `agy-aux-start-conversation`，由壳页一步完成「新建会话 + 投递首句」，
   * 并通过回执返回新建的 `conversationId`；其余情况维持 `agy-aux-send` 行为。
   *
   * 一步开新档前必须再确认用户确已「开启桥接」（`canStartNewConversation`）；
   * 未预约时直接拦截并返回 `start_not_pending`，绝不静默建未绑定对话。
   */
  dispatchUserAction(params: {
    event: { isTrusted?: boolean } | null | undefined;
    action: AuxPaneUserAction;
    userText?: string;
    conversationId?: string;
    title?: string;
    startNewConversation?: boolean;
    /**
     * 发送瞬间末尾助手楼层的并行 swipe 总数（可选）。
     *
     * 仅当为有限非负整数时随 `agy-aux-send` 透传给父壳页；未传入时载荷与
     * 旧版逐字节一致（既有 `posted` 断言零回归）。
     */
    tailSwipeCount?: number;
    /** 发送瞬间末尾助手楼层当前选中的 0-based `swipe_id`（可选）。 */
    tailSwipeIndex?: number;
  }): { dispatched: boolean; reason?: string } {
    if (params.event?.isTrusted !== true) {
      return { dispatched: false, reason: 'untrusted_event' };
    }
    if (!this.isHostCapable()) {
      return { dispatched: false, reason: 'host_not_capable' };
    }
    if (this.turnInFlight) {
      return { dispatched: false, reason: 'turn_in_flight' };
    }
    const message = mapAuxActionToMessage(params.action, params.userText);
    if (!message) {
      return { dispatched: false, reason: 'empty_message' };
    }
    const startNewConversation =
      params.startNewConversation === true && params.action === 'send';
    /** 空白 `+` 页一步开新档时实际透传的模型 ID（空串 = 未选，保持默认模型）。 */
    let selectedModel = '';
    if (startNewConversation) {
      // 空白 `+` 页防呆：没有有效预约就绝不发一步开新档，先提示用户开启桥接。
      let allowed = false;
      try {
        allowed = this.options.canStartNewConversation?.() === true;
      } catch {
        allowed = false;
      }
      if (!allowed) return { dispatched: false, reason: 'start_not_pending' };
      // 停用模型保护：选中的模型已被服务端停用时绝不建档，也绝不占回合锁，
      // 先提示用户重选可用模型（静默回落会带来与预期不符的消耗）。
      const selection = this.readSelectedModel();
      if (selection.stale) {
        try {
          this.options.onStaleModelBlocked?.();
        } catch {
          // 提示回调异常绝不改变拦截语义。
        }
        return { dispatched: false, reason: 'stale_model' };
      }
      selectedModel = selection.model;
    }
    const win = this.getWindow();
    if (!win?.parent) {
      return { dispatched: false, reason: 'no_parent' };
    }

    this.turnInFlight = true;
    this.turnIsStartConversation = startNewConversation;
    if (this.turnLockTimer !== null) clearTimeout(this.turnLockTimer);
    this.turnLockTimer = setTimeout(() => {
      this.releaseTurnLock();
    }, this.turnLockTimeoutMs);

    if (startNewConversation) {
      // 未绑定已启动会话：由壳页新建会话后投递首句，回执透传新 conversationId。
      const startPayload: AuxStartConversationMessage = {
        type: 'agy-aux-start-conversation',
        nonce: this.sessionNonce,
        action: params.action,
        message,
        title: String(params.title ?? '').trim(),
        // 未选模型（或读取失败）时整块省略该字段，既有载荷逐字节不变。
        ...(selectedModel ? { model: selectedModel } : {}),
      };
      win.parent.postMessage(startPayload, this.hostOrigin);
      return { dispatched: true };
    }

    const payload: AuxSendMessage = {
      type: 'agy-aux-send',
      nonce: this.sessionNonce,
      action: params.action,
      message,
      conversationId: String(params.conversationId ?? '').trim(),
      ...normalizeSwipeIndexFields(params.tailSwipeCount, params.tailSwipeIndex),
    };
    win.parent.postMessage(payload, this.hostOrigin);
    return { dispatched: true };
  }

  /** 路线 3：通知外层壳页调用 `window.sidecar.ui.toggleConversation` 聚焦新会话。 */
  requestToggleConversation(conversationId: string): boolean {
    const cid = String(conversationId ?? '').trim();
    if (!cid || !this.isHostCapable()) return false;
    const win = this.getWindow();
    if (!win?.parent) return false;
    const payload: AuxToggleConversationMessage = {
      type: 'agy-aux-toggle-conversation',
      nonce: this.sessionNonce,
      conversationId: cid,
    };
    win.parent.postMessage(payload, this.hostOrigin);
    return true;
  }

  /** 远程 NAS 酒馆 + 桌面端路线 3：将改名意图单向中继给本机外层壳页调用本机 Launcher。 */
  requestLocalRename(conversationId: string, title: string): boolean {
    const cid = String(conversationId ?? '').trim();
    const nextTitle = String(title ?? '').trim();
    if (!cid || !nextTitle || !this.isHostCapable()) return false;
    const win = this.getWindow();
    if (!win?.parent) return false;
    const payload: AuxRenameConversationMessage = {
      type: 'agy-aux-rename-conversation',
      nonce: this.sessionNonce,
      conversationId: cid,
      title: nextTitle,
    };
    win.parent.postMessage(payload, this.hostOrigin);
    return true;
  }
}
