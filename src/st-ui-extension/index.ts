/**
 * Antigravity Tavern Bridge —— SillyTavern 前端第三扩展入口。
 *
 * 职责：
 * - 锁定酒馆底部发送入口（红线 #1）；
 * - 同源 SSE 接收 `PREPARE_TURN`，在程序化放行窗口内驱动 ST 原生 `Generate`；
 * - 每 3 秒心跳上报，处理断线兜底与 `TURN_COMPLETED` 正文补写；
 * - 一键切换到 AGY Connection Profile（API Key 由服务端原子写入，绝不下发浏览器）。
 *
 * 边界：欢迎页 / Recent Chats / 角色聊天打开完全交给 SillyTavern 原生逻辑。
 * 本扩展只做零副作用只读诊断，绝不重建面板，也绝不自愈欢迎页。
 */
import {
  BridgeClient,
  emptyTailSwipeState,
  normalizeAcpContextUsage,
  readTailSwipeState,
  type TailSwipeState,
  type BackgroundLlmRejectedPayload,
  type BridgeEventEnvelope,
  type BridgeHelloPayload,
  type BridgeUiConfig,
  type CurrentChatBindingSummary,
  type HeartbeatPayload,
  type PendingBindSnapshot,
  type PendingCardActionSnapshot,
  type PendingCardActionSource,
  type PrepareTurnPayload,
  type StatusUpdatePayload,
  type TurnAbortedPayload,
  type TurnCompletedPayload,
  type UiBindingState,
  type UiLeaderState,
  type AgyModelOption,
  normalizeEngineModeResponse,
  type BridgeEngineMode,
} from './bridge-client.js';
import { AuxPaneBridge } from './aux-pane-bridge.js';
// 分支 A（ACP 模式）的完全独立前端：同一处静态引入只服务于 boot() 首跳调用的
// bootAcpMode + resolveBootEngineMode，绝不把 ACP 逻辑混进安全模式的执行链路。
import { bootAcpMode, resolveBootEngineMode } from './acp-bootstrap.js';
import {
  createConsoleModal,
  type ConsoleModalClient,
  type ConsoleModalHandle,
} from './console-modal.js';
import {
  BackgroundRejectTracker,
  formatBackgroundRejectNotice,
  mountBackgroundRejectPill,
  type BackgroundRejectPillHandle,
} from './bg-reject-notice.js';
import {
  activateBridgeConnectionProfile,
  applyBridgeSettings,
  ensureApiConnected,
  ensureBridgeConnectionProfile,
  getBridgeProfileStatus,
  isApiConnected,
  isBridgeUrl,
  readBridgeSettings,
  restoreUserConnectionProfile,
  type BridgeBinding,
} from './settings-binder.js';
import {
  beginProgrammaticSend,
  beginTurnPromptPreparation,
  clearCapturedCardAction,
  dispatchSyntheticSendIntent,
  endProgrammaticSend,
  endTurnPromptPreparation,
  getCapturedCardAction,
  describeEngineModeSwitchBlocked,
  installSendLock,
  isAuxPaneUnlocked,
  isNativeInteractionUnlocked,
  isProgrammaticSendActive,
  isTurnPromptPreparationActive,
  mountStatusBar,
  noteCapturedCardAction,
  setAuxPaneUnlocked,
  notifyCardTriggerCaptured,
  syncProgrammaticTextareaValue,
  type StatusBarHandle,
} from './ui-lock.js';
import {
  createAudioKeepaliveController,
  type AudioKeepaliveController,
  type AudioKeepaliveState,
} from './audio-keepalive.js';
import { planRawChatTruncation } from './chat-truncate.js';
import {
  createStandbyStaleTracker,
  type LeaderObservation,
} from './leader-standby.js';
import { installStandbyWriteGuard } from './standby-guard.js';
import type { StandbyWriteGuardHandle } from './standby-guard.js';
import {
  effectivePayloadConversationId,
  isForeignHostConversationPayload,
  isForeignHostConversationState,
  isMismatchedStatusSnapshot,
  shouldAdoptBoundConversationId,
  shouldStopGenerationOnBindingChange,
} from './conversation-scope.js';
import { reconcileAssistantMessageInContext } from './reconcile-assistant.js';
import {
  normalizeStaleBindingNotice,
  StaleBindingNoticePresenter,
  type StaleBindingNoticeStorage,
} from './stale-binding-notice.js';
import { prewarmUserscriptSettingsBridge } from './userscript-bridge-prewarm.js';
import {
  collectActivePresetSnapshot,
  trimPresetSnapshotForTrace,
} from './preset-snapshot.js';
import {
  buildWidescreenUrl,
  formatBindingStatus,
  formatBoundTargetLabel,
  formatConversationBadge,
  formatConversationScopeHint,
  formatConversationShortId,
  formatLayerBadge,
  mergeLayerStatus,
} from './toolbar-status.js';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

interface SillyTavernChatMessage {
  name?: string;
  mes?: string;
  is_user?: boolean;
  is_system?: boolean;
  /** 酒馆原生并行回复槽位（`swipes[swipe_id]` 即当前显示版本）。 */
  swipes?: string[];
  /** 当前选中的 0-based 并行版本索引（酒馆原生 `animateSwipe` 维护）。 */
  swipe_id?: number;
  /** 每个并行版本的生成元信息（与 `swipes` 等长）。 */
  swipe_info?: Array<Record<string, unknown>>;
  send_date?: string;
  gen_started?: string;
  gen_finished?: string;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}

interface SillyTavernContext {
  chat?: SillyTavernChatMessage[];
  characters?: Array<Record<string, any>>;
  groups?: Array<Record<string, any>>;
  characterId?: string | number;
  groupId?: string;
  chatId?: string;
  name2?: string;
  getCurrentChatId?: () => string | undefined;
  getRequestHeaders?: () => Record<string, string>;
  eventSource?: {
    on: (event: unknown, handler: (...args: any[]) => void) => void;
    emit?: (event: unknown, ...args: any[]) => Promise<unknown> | unknown;
  };
  eventTypes?: Record<string, string>;
  stopGeneration?: () => void;
  updateMessageBlock?: (index: number, message: SillyTavernChatMessage) => void;
  addOneMessage?: (
    message: SillyTavernChatMessage,
    options?: Record<string, unknown>,
  ) => void;
  saveChat?: () => Promise<void>;
  /** ST 官方带防抖的落盘入口（优先使用，避免高频写盘）。 */
  saveChatConditional?: () => Promise<void>;
  /** ST 官方当前聊天重载入口（跨面板同步用）。 */
  reloadCurrentChat?: () => Promise<void>;
  chatCompletionSettings?: Record<string, any>;
  /** ST 官方带防抖的落盘入口（`flush()` 可立即落盘，Step 14-Fix2）。 */
  saveSettingsDebounced?: (() => void) & { flush?: () => unknown };
  /** ST 官方生成入口（v1.19.0 `st-context.js` 导出 `generate: Generate`）。 */
  generate?: (
    type?: string,
    options?: Record<string, unknown>,
    dryRun?: boolean,
  ) => Promise<unknown>;
}

interface ToastrOptions {
  timeOut?: number;
  extendedTimeOut?: number;
  closeButton?: boolean;
  [key: string]: unknown;
}

type ToastrCall = (
  message: string,
  title?: string,
  options?: ToastrOptions,
) => void;

declare global {
  interface Window {
    SillyTavern?: { getContext?: () => SillyTavernContext };
    toastr?: {
      info?: ToastrCall;
      success?: ToastrCall;
      error?: ToastrCall;
      warning?: ToastrCall;
    };
  }
}

/* ------------------------------------------------------------------ *
 * 全局状态
 * ------------------------------------------------------------------ */

const client = new BridgeClient({
  onBackgroundLlmRejected: (payload) => handleBackgroundLlmRejected(payload),
  // Step 13B：HELLO / STATUS_UPDATE / /ui/config 吸收后统一渲染；
  // 独立窗口在此实时跟随左侧会话，内置面板已被客户端按 hostBound 隔离。
  onBindingStateChange: (state) => applyRemoteBindingState(state),
  // Step 13D：心跳 / `/ui/config` 只刷新右侧聊天归属，不重放整份开关状态。
  onCurrentChatBindingChange: (binding) => {
    currentChatBinding = binding;
    // Step 13D-Fix：独立操作行已合并进唯一状态胶囊，归属变化必须立即重绘状态行。
    refreshLayerBadge();
  },
  // Step 14-Fix：/ui/config、SSE status、心跳与 claimLeader 的 leader 字段
  // 统一在 BridgeClient 内归一化；这里只负责切换静默待机 UI 与生命周期。
  onLeaderStateChange: (state) => applyLeaderState(state),
  // Step 14-Fix9：STATUS_UPDATE / 心跳响应携带的失效绑定清理提示统一入口。
  // BridgeClient 在 applyServerPayload 内先转发提示、再更新独立窗口的
  // activeConversationId；延后到微任务，确保作用域判定看到本次载荷最终
  // 生效的会话，避免 leaving 空窗期误弹历史 chat_missing。
  onStaleBindingNotice: (notice) => {
    queueMicrotask(() => handleStaleBindingNotice(notice, 'client'));
  },
});
/** 后台扩展拦截提示的前端状态（二次节流 + 累计计数）。 */
const bgRejectTracker = new BackgroundRejectTracker();
let bgRejectPill: BackgroundRejectPillHandle | null = null;
const RECONCILE_DELAY_MS = 1_500;
/** 只读欢迎页诊断的采样上限：覆盖首屏与一次关闭对话，绝不上报聊天正文。 */
const WELCOME_DIAG_MAX_SAMPLES = 6;

/** 同标签页持久化 clientId 的 sessionStorage 默认键（Step 14-Fix3）。 */
const CLIENT_ID_STORAGE_KEY = 'agy_tavern_client_id';

/**
 * 构造按宿主会话隔离的 clientId 存储键（Step 16 稳定性修复）。
 *
 * 现场证据：宿主 Electron 下 `d7398c9e` 与 `59339295` 两个面板共用同一份
 * `sessionStorage`，于是拿到同一个 `agy_tavern_client_id`，两端每 3 秒互相
 * 踢断对方的 SSE 连接（`sseClients` 反复 1 → 0 → 1）并刷屏重连。
 *
 * 因此键必须按宿主 AGY 会话隔离，独立窗口（无宿主会话）继续用默认键：
 * - 同一会话内 `location.reload()`：键不变 → 仍复用同一 clientId（重载续约语义）；
 * - 不同会话 iframe：键不同 → 各自的 clientId，天然互不踢断。
 */
function clientIdStorageKey(hostConversationId: string): string {
  const hostId = String(hostConversationId ?? '').trim();
  return hostId ? `${CLIENT_ID_STORAGE_KEY}:${hostId}` : CLIENT_ID_STORAGE_KEY;
}

/**
 * 页面级唯一标识：用于服务端识别同一面板的重连与单主节点选举。
 *
 * Step 14-Fix3：同一标签页 `location.reload()` 后复用同一个 clientId，
 * 服务端据此识别为同一客户端重连；不同标签页 / 侧边栏与独立浏览器
 * 各自拥有独立 sessionStorage，天然隔离。
 *
 * Step 16：存储键按宿主会话隔离（见 {@link clientIdStorageKey}），
 * 根治 Electron 共享 sessionStorage 导致的多会话 SSE 互踢重连。
 */
function createClientId(hostConversationId = ''): string {
  const storageKey = clientIdStorageKey(hostConversationId);
  try {
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing && existing.trim()) return existing.trim();
  } catch {
    // sessionStorage 不可用时退化为每次新生成，不影响主链路。
  }

  let generated = '';
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      generated = cryptoObj.randomUUID();
    }
  } catch {
    // 回退到时间戳 + 随机串。
  }
  if (!generated) {
    generated = `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  try {
    window.sessionStorage.setItem(storageKey, generated);
  } catch {
    // 存储失败时仍返回本次生成值。
  }
  return generated;
}

/** 宿主 Launcher 通过 iframe URL hash 传入的 Antigravity 对话 ID。 */
function readHostConversationId(): string {
  try {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const fromHash = hash.get('agyConversationId');
    if (fromHash) return fromHash;
  } catch {
    // 继续尝试 query 回退。
  }
  try {
    return new URLSearchParams(window.location.search).get('agyConversationId') || '';
  } catch {
    return '';
  }
}

/**
 * 把旧版 `?agyConversationId=` 归一化为 URL hash。
 *
 * 必须在 ST 的 `initBackgrounds()`（jQuery UI `#bg_tabs.tabs()`）之前执行。
 * 原因：index.html 使用 `<base href="/">`，jQuery UI tabs 的 `_isLocal()`
 * 以 `location.href`（含 query）与 anchor 解析后的 URL（无 query）比较；
 * 只要地址栏存在任意 query，fragment 链接就会被误判为远程 URL，ST 会用
 * AJAX 把整个 index.html 克隆进 `ui-id-4`，产生第二套隐藏的 `#sheld/#chat`。
 * 此后原生 `sendWelcomePanel()` 的 `document.getElementById('chat')` 会命中
 * 隐藏副本，导致 Recent Chats 永远不可见。
 *
 * hash 不参与 `_isLocal()` 比较（`/#.*$/` 会被剥离），也不会发送到服务端。
 */
/**
 * 模块加载期由 `normalizeHostUrl()` 预先同步消费的一次性接管标记。
 *
 * 必须在 ST 的 `initBackgrounds()`（jQuery UI `#bg_tabs.tabs()`）之前同步抹除
 * `?agy_takeover=1`，否则无论是 ACP 分支还是安全模式慢网络路径，地址栏残留的
 * query 都会触发 jQuery UI 克隆出第二套隐藏 `#chat`，导致欢迎页最近聊天不可见。
 */
let preConsumedTakeoverParam = false;

function normalizeHostUrl(): void {
  try {
    const url = new URL(window.location.href);
    let mutated = false;

    const conversationId = url.searchParams.get('agyConversationId');
    if (conversationId) {
      url.searchParams.delete('agyConversationId');
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
      hashParams.set('agyConversationId', conversationId);
      url.hash = hashParams.toString();
      mutated = true;
    }

    if (url.searchParams.get('agy_takeover') === '1') {
      url.searchParams.delete('agy_takeover');
      preConsumedTakeoverParam = true;
      mutated = true;
    }

    if (!mutated) return;
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // URL 归一化失败时仍保留 query 回退读取能力。
  }
}

normalizeHostUrl();

/**
 * Step 14-Fix4：启动最早期无害预置第三方 `JS-Slash-Runner` 桥接字段。
 *
 * 大配置（~39 MB）下第三方脚本自身的 2s 动态模块轮询极易超时并退回
 * 空白 IndexedDB；这里在 `bootstrap()` 等待 `#send_form` 之前抢先挂载
 * ST 原生 `extensionSettings` / `saveSettingsDebounced`，将桥接就绪从
 * ~11.5s 降至 ~270ms。只读预置，绝不触发保存 / 网络 / 写盘。
 */
prewarmUserscriptSettingsBridge();

/**
 * 接受服务端显式重绑的会话 ID。
 *
 * 当用户在左侧输入框执行 `!init` / `!on` 时，Bridge 会把空白草稿或仍带旧
 * hash 的可见面板重绑到当前会话，并在 `STATUS_UPDATE` 中下发
 * `boundConversationId`。这里同步更新内存身份与 URL hash，确保后续心跳、
 * `/ui/config`、`/ui/toggle` 全部携带新的 conversationId。
 */
function adoptBoundConversationId(
  boundConversationId: unknown,
  payload?: unknown,
): void {
  const conversationId = String(boundConversationId ?? '').trim();
  if (!conversationId || conversationId === hostConversationId) return;

  // Step 14-Fix9：来自 SSE 状态载荷的重绑必须与宿主 / 当前跟随会话一致；
  // 绝不把 URL hash 改写成另一个 AGY 会话。显式主动调用（如 /ui/sync
  // 响应）不传 payload，保持原有受控重绑能力。
  if (
    payload !== undefined &&
    !shouldAdoptBoundConversationId(conversationId, payload, {
      standaloneWindow: client.isStandaloneWindow(),
      hostConversationId,
      followedConversationId: client.getConversationId(),
    })
  ) {
    sendTrace('conversation_rebind_ignored', {
      cid: shortId(conversationId),
    });
    return;
  }

  hostConversationId = conversationId;
  hostBound = true;
  client.adoptConversationId(conversationId);
  // 新会话的绑定身份 / 暂停态由随后的 STATUS_UPDATE 重新下发，旧值不得残留。
  pausedByMismatch = false;
  mismatchReason = '';
  switchingLeft = false;
  boundCharacterName = '';
  boundChatId = '';
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    hashParams.set('agyConversationId', conversationId);
    url.hash = hashParams.toString();
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // URL 更新失败时仍保留内存中的新 conversationId。
  }
  // 新会话的层数 / 模式由随后的 STATUS_UPDATE 重新下发，旧会话数据不得残留。
  resetLayerStatus();
  // 已绑定身份变化后立即复核「✨ 换新会话」的显隐（空白页 → 已绑定时出现）。
  syncFreshSessionButtonVisibility();
  sendTrace('conversation_rebound', { conversationId });
}

// Step 16：先读宿主会话 ID，再按会话隔离生成 clientId（同一会话重载仍复用）。
let hostConversationId = readHostConversationId();
const clientId = createClientId(hostConversationId);
let hostBound = hostConversationId.length > 0;

let bar: StatusBarHandle | null = null;
/**
 * 移动端跨端音频后台保活控制器（Task 18 模块 1A，默认关闭）。
 *
 * 懒创建：只有 `bootstrap()` 真正挂载面板后才初始化（Node 单测不执行
 * `bootstrap` 时完全零副作用）；`destroy` / 页面清理时 `dispose()`。
 */
let audioKeepalive: AudioKeepaliveController | null = null;
/** Step 13D：最近一次服务端下发的反向绑定摘要（唯一状态胶囊消费）。 */
let currentChatBinding: CurrentChatBindingSummary | undefined;
/** Step 13D：当前酒馆聊天身份（角色::聊天），用于切换聊天时去重清空摘要。 */
let lastChatIdentityKey: string | null = null;
let appEnabled = false;
let generating = false;
let activeTurnToken = '';
let activeConversationId = '';
let lastEventId = 0;

/* ------------------------------------------------------------------ *
 * Step 14-Fix：页面主控 / 静默待机
 * ------------------------------------------------------------------ */

/** 服务端指定的主控页面 clientId（空串 / 缺失 = 兼容旧服务端，本页按主控处理）。 */
let leaderClientId = '';
/** 当前页面是否主控：`!leaderClientId || leaderClientId === clientId`。 */
let isLeader = true;
/** 服务端因生成中等原因延后主控切换。 */
let leaderDeferred = false;
/** Step 14-Fix2：主控页面可见性（`undefined` = 旧服务端未下发）。 */
let leaderVisible: boolean | undefined;
/**
 * Step 14-Fix2：本站曾进入过静默待机。
 *
 * 一旦为 `true`，本页内存可能落后于磁盘（其它主控页已写入配置 / 聊天），
 * 因此在重载刷出磁盘最新状态之前，写盘闸门始终关闭。
 *
 * Step 14-Fix8：该标记**只能**由「确有另一个 clientId 持有过主控」推导，
 * 现场唯一真相源是 {@link standbyStaleTracker}。单纯的后台节流 / 主控租约
 * 过期 / 主控短暂清空绝不再置位，避免「无其它标签页接管却被强制刷新」。
 */
let staleInStandby = false;
/** Step 14-Fix2：正在为接管而重载（冻结写盘直到新页接管完成）。 */
let reloadingForTakeover = false;
/**
 * Step 14-Fix3：页面是否已完成加载（ST 加载页结束）。
 *
 * 加载期的新页内存刚从磁盘读出，绝不存在陈旧数据；在 `pageReady` 之前
 * 一律禁止标记 `staleInStandby` 与调用 `location.reload()`。
 */
let pageReady = false;
/**
 * Step 14-Fix3：本页是否曾稳定处于主控（仅在 `pageReady` 之后记录）。
 *
 * Step 14-Fix8：该标志**仅用于诊断 / 兼容**，绝不再作为陈旧判据——
 * 「曾做过主控」不等于「内存已被别人改写」，用它推断陈旧正是无端口诀的根源。
 */
let everBeenLeader = false;
/**
 * Step 14-Fix8：静默待机陈旧判定的唯一真相源。
 *
 * 旧实现用「曾做过主控」+「待机超过 {@link STANDBY_STALE_AFTER_MS}」两个
 * 本地时间条件推断陈旧，单标签页切后台被节流后重新拿回主控也会命中，
 * 导致「没有任何其它客户端接管却强制重载」。现在陈旧只可能来自：
 * 1. 观测到当前主控是另一个 clientId；
 * 2. 服务端记录本页失权后有其它 clientId 上台。
 */
const standbyStaleTracker = createStandbyStaleTracker(clientId);
/**
 * Step 14-Fix3 遗留常量：曾用于「待机多久即认为陈旧」。
 *
 * Step 14-Fix8 起时间流逝**不再**是陈旧依据，仅保留该常量与
 * {@link standbySinceMs} 作为诊断观测，绝不参与重载决策。
 */
const STANDBY_STALE_AFTER_MS = 3_000;
/** Step 14-Fix3：本页持续处于待机的起始时间（0 = 当前是主控，仅诊断）。 */
let standbySinceMs = 0;
/** 加载就绪兜底：即使页面未派发 APP_READY，也必须在 10s 内解除门禁。 */
const PAGE_READY_FALLBACK_MS = 10_000;
/**
 * 酒馆前端冷启动就绪的兜底超时（Step 16 稳定性修复）。
 *
 * 热重启后 UI 扩展可能比 SillyTavern `APP_READY` 更晚加载，从而永远收不到
 * 该事件（监听挂上时事件早已派发完毕）。此时必须由保底定时器把
 * {@link stAppReady} 置为 true，否则心跳会永久携带 `appReady: false`，
 * 服务端便再也不会对绑定一致性做对账（真正手动退出聊天时无法暂停）。
 */
const ST_APP_READY_FALLBACK_MS = 8_000;
/**
 * 冷启动自动恢复聊天的最长等待窗口（Step 16 稳定性修复）。
 *
 * 热重启后首次 `APP_READY` 常常落在欢迎页：酒馆自身稍后才会把上次的聊天
 * 重新打开。该窗口内即使 `hasOpenChat === false` 也保持 `appReady: false`，
 * 绝不让「刚 APP_READY 的那条空心跳」抢先判成 `right_switch` 误暂停。
 */
const ST_AUTO_RESTORE_GRACE_MS = 3_000;
/**
 * 酒馆前端是否已完成冷启动初始化（Step 16 稳定性修复）。
 *
 * 初值必须是 `false`：页面刚注入时 SillyTavern 可能仍在加载页 / 欢迎页，
 * 此时的心跳绝不能触发服务端 `right_switch` 误暂停。
 * 一旦 `APP_READY` / 已打开聊天 / 保底超时任一命中即置为 true，永久保持。
 */
let stAppReady = false;
/** 冷启动后首次观测到 `hasOpenChat === false` 的时间（0 = 尚未观测）。 */
let stAppReadyWelcomeAtMs = 0;
/**
 * 酒馆是否已**真的**派发过 `APP_READY`（冷启动自动打开聊天的唯一放行判据）。
 *
 * 与 {@link pageReady} 严格区分：`pageReady` 会在早期的 `dom_ready` 轮询阶段
 * 就被置为 true（用于待机陈旧评估 / 心跳），此时酒馆角色列表与聊天区往往
 * 还没装配完。若据此抢跑 `selectCharacterById()`，几十毫秒后 ST 真正的冷启动
 * 把 `.welcomePanel` 插回 `#chat`，就会出现「欢迎页与聊天楼层叠加」的现场故障。
 * 因此只有 `app_ready` 事件或 `fallback_timeout` 兜底才置位本标记。
 */
let stAppReadyEmitted = false;
/** 等待自动恢复聊天的诊断是否已上报（每次进入等待窗口只记一次，避免刷屏）。 */
let stAppReadyWaitTraced = false;
/**
 * 本页是否正在卸载（`pagehide` / `beforeunload` 已触发）。
 *
 * 硬红线：壳页卸载 / 单活切换把 iframe 指向 `about:blank` 时，浏览器会主动
 * 中止所有挂起的 fetch，正在生成中的 `generate` 随即将抛出
 * `AbortError: signal is aborted without reason`。这**不是**用户点了停止，
 * 更不是生成失败——若照常上报 `POST /ui/turn-error`，服务端会把仍在生成中的
 * 本轮直接中止回滚，等模型真正答完时 `complete` 已 `matched=false`，回复永久丢失。
 * 因此卸载期的一切中止一律静默忽略。`pageshow`（含 bfcache 恢复）会复位。
 */
let pageUnloading = false;
/** 页面就绪时间戳（0 = 尚未就绪）。 */
let pageReadyAtMs = 0;
/**
 * 启动期首轮心跳探测主控的窗口（Step 14-Fix3）。
 *
 * 仅在这个窗口内允许心跳顺带申请主控，且必须满足「页面就绪 + 可见 +
 * 本页非主控 + 服务端无主控 / 主控已隐藏」；窗口结束后完全交给事件驱动，
 * 绝不持续骚扰服务端。
 */
const STARTUP_CLAIM_WINDOW_MS = 15_000;
/** 前台接管节流 / 并发去重。 */
const LEADER_CLAIM_THROTTLE_MS = 800;
let lastLeaderClaimAt = 0;
let leaderClaimInFlight: Promise<void> | null = null;
/** 首轮心跳是否顺带申请主控（仅页面就绪 + 可见 + 无可见主控时）。 */
let startupLeaderClaimPending = false;
/** Step 14-Fix2：sessionStorage 防环键（接管重载 / 重载后回收主控）。 */
const RECLAIM_STORAGE_KEY = 'agy_tavern_reclaim_ts';
const LAST_RELOAD_STORAGE_KEY = 'agy_tavern_last_reload_ts';
/** 重载后回收主控的有效期：超过视为过期残留，直接清理。 */
const RECLAIM_TTL_MS = 8_000;

/* ------------------------------------------------------------------ *
 * 显式接管（Launcher 在「浏览器打开 / 重新打开酒馆」时附带的一次性参数）
 * ------------------------------------------------------------------ */

/** Launcher 附带的一次性接管查询参数名。 */
const TAKEOVER_QUERY_PARAM = 'agy_takeover';
/** 显式接管的保护窗口：窗口内抢主控，成功 / 超时后立即收口标记。 */
const EXPLICIT_TAKEOVER_WINDOW_MS = 10_000;
/** 显式接管请求的最小间隔（与自动接管同一节流语义，绝不刷请求）。 */
const EXPLICIT_TAKEOVER_THROTTLE_MS = 800;
/** 当前页是否处于「显式接管」保护窗口内（点击「浏览器打开」后的新页）。 */
let explicitTakeoverRequested = false;
/** 显式接管窗口截止时间（`0` = 未激活）。 */
let explicitTakeoverExpiresAt = 0;
/** 显式接管请求是否在飞行中（并发保护）。 */
let explicitTakeoverInFlight = false;
/** 上次显式接管请求时间（节流）。 */
let lastExplicitTakeoverAt = 0;
/** 因「生成中」被延后的次数：每次延后都在当前时刻续期窗口（带次数上限）。 */
const EXPLICIT_TAKEOVER_MAX_DEFERRALS = 6;
let explicitTakeoverDeferrals = 0;
/**
 * 两次重载的最小间隔：防止接管 / 静默抖动导致死循环。
 *
 * Step 14-Fix3：从 3s 提高到 12s，覆盖 ST 完整重载启动时间，避免新页
 * 尚未加载完就被判定为「需要重载」而反复打断自己。
 */
const RELOAD_GUARD_MS = 12_000;
/** 重载前向服务端声明的主控租约保留时长（覆盖 ST 冷启动）。 */
const RELOAD_HOLD_MS = 6_000;
/** 重载租约声明的短超时：失败绝不阻塞 `location.reload()`。 */
const RELOAD_HOLD_DECLARE_TIMEOUT_MS = 800;
/** 本页启动时消费到的「刚因接管而重载」标记。 */
const reloadedForReclaim = consumeReclaimMarker();
/** 接管重载后的新页：首次显式 claim 完成前同样冻结写盘。 */
if (reloadedForReclaim) reloadingForTakeover = true;
/** 主控隐藏后延迟上报 `visible: false` 的定时器（1200ms 落盘兜底）。 */
const HIDDEN_REPORT_DELAY_MS = 1_200;
let hiddenReportTimer: number | null = null;
/**
 * Step 14-Fix2：主控隐藏的宽限截止时间。
 *
 * 隐藏后 1.2s 内心跳仍按 `visible: true` 上报，给 ST 的防抖落盘留出时间；
 * 其它页面因此不会在「刚切预设」的关键窗口内抢走主控。
 */
let leaderHiddenGraceUntil = 0;
/** 后台静默网页心跳降频：静默且隐藏时 15s 一次。 */
const STANDBY_HIDDEN_HEARTBEAT_MS = 15_000;
const ACTIVE_HEARTBEAT_MS = 3_000;
/** 当前心跳定时器实际使用的间隔，用于按需重建。 */
let heartbeatIntervalMs = 0;
/** 可见态自动接管（仅 `onlyIfLeaderHidden`）节流时间戳。 */
let lastAutoClaimAt = 0;
/** 写盘拦截诊断节流。 */
const STANDBY_BLOCK_TRACE_THROTTLE_MS = 10_000;
let lastStandbyBlockTraceAt = 0;
let standbyBlockTraceSuppressed = 0;
/** Step 14-Fix9：静默待机写盘闸门句柄（缓存 / 回放最新设置落盘请求）。 */
let standbyWriteGuard: StandbyWriteGuardHandle | null = null;
/**
 * Step 14-Fix9：接管重载前的主动 flush 窗口。
 *
 * 该窗口内允许被冻结的 `/api/settings/save` 真正落盘，确保用户刚确认的
 * preset_allowed_regex / accountStorage AlertRegex_* 不会因刷新丢失。
 */
let flushingSettingsForReload = false;
/** 等待/生成中暂存的连接恢复 / 激活，回合结束后再执行。 */
let waitingForTurn = false;
let pendingRestoreAfterTurn = false;
let pendingRestoreExplicit = false;
/** 显式还原的短生命周期意图：供无参 `scheduleRestoreUserConnection()` 消费。 */
let explicitRestoreRequested = false;
let pendingActivationAfterIdle = false;
/** 连接配置切换互斥锁：activate 与 restore 绝不同时执行。 */
let connectionSwitchLock: 'activate' | 'restore' | null = null;

/** Bridge 绑定 + Worker A 下发的 Secret 条目 ID（供 Connection Profile 无损切换）。 */
interface BridgeConnectionBinding extends BridgeBinding {
  bridgeSecretId?: string;
}

let lastBinding: BridgeConnectionBinding | null = null;
/** 最近一次已打点的可见状态签名：`enabled|cid|paused`，用于消除同事件重复日志。 */
let lastPaintedSignature = '';
let heartbeatTimer: number | null = null;
let autoBindStarted = false;
let bridgeReadyInFlight: Promise<boolean> | null = null;
let initialized = false;
/**
 * 已明确观测到的开关值。
 *
 * 初值必须是 `null`：页面首次加载尚未收到服务端状态时，绝不能把
 * `undefined -> false` 误判成 ON -> OFF 去还原用户配置。
 */
let lastKnownEnabled: boolean | null = null;
/** 是否由本扩展主动切到了 Bridge Connection Profile（用于 ON -> OFF 还原判定）。 */
let autoActivatedBridgeProfile = false;
/** 还原用户原配置的并发去重 Promise。 */
let restoreInFlight: Promise<void> | null = null;
/** 启动阶段 enabled=true 自动激活的去重标记（仅缓存成功结果）。 */
let startupActivationKey = '';
let startupActivationInFlight: Promise<void> | null = null;

/** 当前会话层数 / 最近装配模式 / 待全量标记 / 水位阈值（服务端下发）。 */
let layerCount = 0;
let lastMode: 'full' | 'incremental' | undefined;
let forceFullNextTurn = false;
let waterlineThreshold: number | undefined;
/** Step 13B：双向绑定 / 不一致暂停状态（服务端下发或本地 toggle 响应）。 */
let pausedByMismatch = false;
let mismatchReason = '';
/** Step 13C：左侧 leaving 会话切换过渡窗（服务端 SSE / `/ui/config` 下发）。 */
let switchingLeft = false;
let boundCharacterName = '';
let boundChatId = '';
/** 当前绑定的 AGY 官方对话标题（读不到时为空串，UI 层优雅降级）。 */
let boundConversationTitle = '';
/** 本页是否被服务端判定为局域网远程客户端视角。 */
let remoteLan = false;
let currentStCharacterName = '';
let currentStChatId = '';
/** `sendHeartbeatNow` 的 80ms 复核定时器（30ms 微防抖由 BridgeClient 负责）。 */
let heartbeatNowVerifyTimer: number | null = null;
/** 重同步请求进行中：短暂禁用按钮，避免连点。 */
let syncInFlight = false;
/** Step 2.2：当前已广播的预约开档槽位。 */
let currentPendingBind: PendingBindSnapshot | null = null;
let armNextInFlight = false;
/**
 * 新建 / 换新会话时使用的会话模型 ID（空串 = 跟随产品默认模型）。
 *
 * 由 `/ui/config` / SSE `STATUS_UPDATE` 与下拉菜单双向同步，多页签一致。
 */
let selectedModel = '';
/** 服务端声明的「已保存模型已停用」标记（阻止静默回落到高消耗档位）。 */
let staleSelectedModel = false;
/** 最近一次拉取的可用模型列表（供下拉菜单离线重渲染）。 */
let availableModels: AgyModelOption[] = [];
/**
 * 远端是否真的提供了模型能力（`/ui/models` 的 `available`）。
 *
 * 与列表长度解耦：远端可用但仅下发「默认模型」时同样必须能做停用判定。
 */
let modelsAvailable = false;
/** 模型列表请求进行中：避免多个刷新点并发打同一份接口。 */
let modelsLoadInFlight = false;
/** 是否曾经成功取到模型列表（失败后允许下次重试）。 */
let modelsLoadedOnce = false;
/** 服务端下发的「当前聊天下发建档请求」能力位（缺失时保持旧值）。 */
let canCreateConversation = false;
/** 开启桥接请求进行中：免初始化自动预建期间防连点。 */
let toggleInFlight = false;
/** Step 4：空白页 Aux Pane 交接给新对话后的让位截止时间（窗口内心跳固定 visible=false）。 */
let handoffYieldedUntil = 0;
/** Step 4：首屏欢迎页自动打开绑定聊天的幂等防重键。 */
let autoOpenedBoundChatKey = '';
/** Worker 4：当前 Bridge 引擎模式（缺省 `safe`，旧服务端永不下发该字段）。 */
let engineMode: BridgeEngineMode = 'safe';
/** Step 4 路线 3：严格单页签隔离的 Aux Pane 双向桥接实例。 */
const auxPaneBridge = new AuxPaneBridge({
  onHostCapabilityChange: (canSend) => {
    setAuxPaneUnlocked(canSend);
    // 解锁 / 失去能力时同步「✨ 换新会话」的显隐：外部浏览器与未解锁页一律隐藏。
    syncFreshSessionButtonVisibility();
  },
  onSendAck: (ack) => {
    if (!ack.ok) {
      // 壳页把 AGY 侧的错误码透传回来：会话已被删除时给出可执行的中文指引，
      // 绝不让用户只看到一串原始 code。
      if (ack.error === 'conversation_deleted') {
        toast(
          'warning',
          '当前 Antigravity 会话已被删除，请新建会话后重新开启桥接',
        );
        return;
      }
      toast('warning', ack.error || '发送至 Antigravity 失败，请切换检查对话面板');
      return;
    }
    if (ack.conversationId) {
      const identity = readCurrentChatIdentity();
      applyPrecreatedConversation(
        ack.conversationId,
        currentPendingBind?.charName || identity.characterName || undefined,
      );
      applyEnabledState(true);
      void ensureBridgeReady({ silent: true });
      if (!auxPaneBridge.isHostCapable()) {
        sendHeartbeatNow();
      }
    }
  },
  /**
   * 空白 `+` 页一步开新档时读取当前下拉菜单选中的模型。
   *
   * 与 `effectiveSelectedModel()` 的差异：这里必须回传用户**实际看到**的选中值
   * （含已停用模型），由桥接统一做停用拦截，避免两处判定口径分叉。
   */
  getSelectedModel: () => {
    const target = bar as Partial<Pick<StatusBarHandle, 'getSelectedModel'>> | null;
    let model = '';
    try {
      model =
        target && typeof target.getSelectedModel === 'function'
          ? target.getSelectedModel()
          : '';
    } catch {
      model = '';
    }
    return { model: String(model ?? ''), stale: staleSelectedModel };
  },
  // 选中已停用模型：一律拦截建档并提示先重选可用模型（文案与换新 / 预约共用）。
  onStaleModelBlocked: () => {
    toast('warning', MODEL_STALE_BLOCK_MESSAGE);
    syncModelSelect();
  },
  // 空白 `+` 页防呆：没有有效预约时绝不允许静默建未绑定对话（含已过期槽位）。
  canStartNewConversation: () =>
    Boolean(currentPendingBind && currentPendingBind.expiresAt > Date.now()),
});
/**
 * Step 4：最大化模式盲区兜底 —— 等待超时告警计时器。
 *
 * 90 秒只作为「没有桌面看门狗」时的温和兜底：18 秒会打扰完全正常的长文
 * 生成（数千字单轮经常远超 18 秒），而真正的停摆由桌面端看门狗负责。
 */
const MAXIMIZE_WAIT_ALERT_MS = 90_000;
let maximizeWaitAlertTimer: ReturnType<typeof setTimeout> | null = null;
let lastRelayedRenameKey = '';

function clearMaximizeWaitAlert(): void {
  if (maximizeWaitAlertTimer !== null) {
    clearTimeout(maximizeWaitAlertTimer);
    maximizeWaitAlertTimer = null;
  }
}

function armMaximizeWaitAlert(): void {
  clearMaximizeWaitAlert();
  maximizeWaitAlertTimer = setTimeout(() => {
    maximizeWaitAlertTimer = null;
    bar?.setDetail('等待响应已超过 90 秒，请切换检查 Antigravity 对话区（可能需确认权限或触发限流）');
    toast('warning', '等待响应较慢，请检查 Antigravity 对话区是否存在确认提示或限流');
  }, MAXIMIZE_WAIT_ALERT_MS);
}
/** 只读欢迎页诊断：已采样次数与 console.error 钩子幂等标记。 */
let welcomeDiagSamples = 0;
let welcomeConsoleHookInstalled = false;

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function getContext(): SillyTavernContext | null {
  try {
    const st = window.SillyTavern;
    if (st && typeof st.getContext === 'function') return st.getContext();
  } catch {
    // 忽略。
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForContext(timeoutMs = 30_000): Promise<SillyTavernContext> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const context = getContext();
    if (context) return context;
    await delay(100);
  }
  throw new Error('SillyTavern context not available');
}

async function waitForSelector(selector: string, timeoutMs = 30_000): Promise<Element> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const element = document.querySelector(selector);
    if (element) return element;
    await delay(100);
  }
  throw new Error(`Element not found: ${selector}`);
}

function toast(kind: 'info' | 'success' | 'error' | 'warning', message: string): void {
  try {
    const fn = window.toastr?.[kind];
    if (typeof fn === 'function') {
      fn(message, 'Antigravity Tavern');
      return;
    }
  } catch {
    // 回退到 console。
  }
  const log = kind === 'error' ? console.error : console.info;
  log(`[agy-tavern-bridge] ${message}`);
}

/**
 * 失效绑定清理提示的回退展示（Step 14-Fix9）。
 *
 * toastr 不可用时必须在页面内留下用户可见的横幅；同时写入状态条详情，
 * 避免折叠态下完全看不到。文案已由 presenter 清除方位词。
 */
function showStaleBindingNoticeFallback(message: string): void {
  try {
    bar?.setDetail(message);
  } catch {
    // 状态条尚未挂载时忽略。
  }
  try {
    const doc = typeof document !== 'undefined' ? document : null;
    const body = doc?.body;
    if (!doc || !body) return;
    const banner = doc.createElement('div');
    banner.className = 'agy-stale-binding-notice';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    banner.textContent = message;
    banner.style.position = 'fixed';
    banner.style.bottom = '18px';
    banner.style.left = '50%';
    banner.style.transform = 'translateX(-50%)';
    banner.style.maxWidth = 'min(560px, 86vw)';
    banner.style.padding = '10px 14px';
    banner.style.borderRadius = '8px';
    banner.style.background = 'rgba(34, 34, 40, 0.96)';
    banner.style.color = '#fff';
    banner.style.fontSize = '13px';
    banner.style.lineHeight = '1.5';
    banner.style.boxShadow = '0 8px 24px rgba(0, 0, 0, 0.35)';
    banner.style.zIndex = '2147483000';
    banner.style.pointerEvents = 'none';
    body.append(banner);
    window.setTimeout(() => {
      try {
        banner.remove();
      } catch {
        // 页面卸载 / 宿主清理 DOM 时忽略。
      }
    }, 12_000);
  } catch {
    // 极受限 WebView 下仍保留状态条详情。
  }
}

/**
 * 安全获取 localStorage 持久层（Step 14-Fix9）。
 *
 * 受限 iframe / 隐私模式 / Node 单测环境下访问 localStorage 可能抛错；
 * 任何失败都返回 undefined，由 presenter 安全降级为纯内存去重。
 */
function getStaleBindingNoticeStorage(): StaleBindingNoticeStorage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 已展示过的 staleBindingNotice 去重键
 * （`${conversationId}#${clearedAt}`，见 staleBindingNoticeKey）。
 *
 * 集合常驻内存：同一次清理通知无论从 STATUS_UPDATE、心跳还是
 * `/ui/config` 重复送达，都只提示一次；presenter 会把最近 N 条 key
 * 持久化到 localStorage，页面刷新后仍不会重弹历史提示。
 */
const shownStaleBindingNoticeKeys = new Set<string>();

/** 一次性清理提示展示器（Step 14-Fix9）。 */
const staleBindingNoticePresenter = new StaleBindingNoticePresenter({
  seenKeys: shownStaleBindingNoticeKeys,
  storage: getStaleBindingNoticeStorage(),
  scope: () => ({
    standaloneWindow: client.isStandaloneWindow(),
    hostConversationId,
    activeConversationId: client.getConversationId(),
  }),
  warning: (message, title) => {
    const warning = window.toastr?.warning;
    if (typeof warning !== 'function') {
      // 交给 presenter 走可见横幅回退。
      throw new Error('toastr unavailable');
    }
    warning.call(window.toastr, message, title, {
      timeOut: 12_000,
      extendedTimeOut: 4_000,
      closeButton: true,
    });
  },
  fallback: (message) => showStaleBindingNoticeFallback(message),
});

/**
 * 退回「空白 `+` 页」：彻底忘掉已删除的宿主会话，回到可一键预约新档的状态。
 *
 * 真机验收：用户在 Antigravity 里删除当前已绑定会话后，右侧 Aux Pane iframe
 * 仍保留旧的 `hostConversationId` / `hostBound`，于是「开启桥接」被判成
 * 「已有宿主会话」直接走 toggle，必须先点一次 `+` 换页才能重新预约。
 * 删除事件已确认后必须立刻清空本地身份并退出锁定，让第一次点击就可用。
 *
 * 顺序红线：先清身份与开关，再改 URL hash。`hostBound=false` + 空 ID 之后，
 * `shouldArmNextSessionForBlankPage()` 才会返回 `true`（Aux Pane 解锁态）。
 */
function resetToBlankAuxPage(reason: string): void {
  hostConversationId = '';
  hostBound = false;
  boundCharacterName = '';
  boundChatId = '';
  boundConversationTitle = '';
  pausedByMismatch = false;
  mismatchReason = '';
  switchingLeft = false;
  // 客户端本地跟随 ID 同步清空：否则 `currentUiConversationId()` 会回落到
  // 旧值，状态栏继续显示已删除会话的徽标，看起来并没有真正退回空白页。
  client.adoptConversationId('');
  // 方形面板随宿主会话消失而失去作用，回到关闭态（不触发任何 API 还原）。
  applyEnabledState(false);
  try {
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    hashParams.delete('agyConversationId');
    url.hash = hashParams.toString();
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // URL 更新失败时仍保留内存中的空白页身份。
  }
  refreshLayerBadge();
  sendTrace('aux_pane_reset_to_blank', { reason });
}

/** 处理任意载荷携带的 `staleBindingNotice`；去重 / 作用域过滤在 presenter 内。 */
function handleStaleBindingNotice(value: unknown, source: string): void {
  // 本面板自己的宿主会话被删除：先退回空白页，让「开启桥接」第一次点击就可用。
  // 重置后 `hostConversationId` 为空、`hostBound` 为 false，同一份通知经
  // STATUS_UPDATE / 心跳 / `/ui/config` 重复送达时条件自然不再成立，天然幂等。
  try {
    const notice = normalizeStaleBindingNotice(value);
    if (
      notice &&
      !client.isStandaloneWindow() &&
      hostBound &&
      notice.reason === 'conversation_missing' &&
      notice.conversationId === hostConversationId
    ) {
      resetToBlankAuxPage('conversation_missing');
    }
  } catch {
    // 空白页重置异常绝不影响提示展示与 SSE / 心跳主链路。
  }
  try {
    if (staleBindingNoticePresenter.maybeShow(value)) {
      sendTrace('stale_binding_notice_shown', { source });
    }
  } catch {
    // 提示展示异常绝不影响 SSE / 心跳主链路。
  }
}

function currentCharacterName(context: SillyTavernContext | null): string {
  if (!context || !hasOpenChat(context)) return '';
  try {
    if (context.groupId) {
      const group = (context.groups ?? []).find(
        (item: any) => String(item?.id) === String(context.groupId),
      );
      if (group && typeof group.name === 'string') return group.name;
    }
    const index = context.characterId;
    if (index !== undefined && index !== null && String(index) !== '') {
      const character = (context.characters ?? [])[Number(index)];
      if (character && typeof character.name === 'string') return character.name;
    }
    return String(context.name2 ?? '');
  } catch {
    return '';
  }
}

function currentChatId(context: SillyTavernContext | null): string {
  if (!context || !hasOpenChat(context)) return '';
  try {
    return String(context.chatId ?? context.getCurrentChatId?.() ?? '');
  } catch {
    return '';
  }
}

function hasOpenChat(context: SillyTavernContext | null): boolean {
  if (!context) return false;
  const hasCharacter =
    context.characterId !== undefined &&
    context.characterId !== null &&
    String(context.characterId) !== '';
  const hasGroup =
    context.groupId !== undefined &&
    context.groupId !== null &&
    String(context.groupId) !== '';
  return hasCharacter || hasGroup;
}

function currentAvatar(context: SillyTavernContext | null): string {
  if (!context || !hasOpenChat(context)) return '';
  try {
    if (context.groupId) return '';
    const index = Number(context.characterId);
    if (!Number.isInteger(index) || index < 0) return '';
    const character = (context.characters ?? [])[index];
    return character && typeof character.avatar === 'string' ? character.avatar : '';
  } catch {
    return '';
  }
}

function setPhase(
  phase: Parameters<StatusBarHandle['setPhase']>[0],
  detail?: string,
): void {
  bar?.setPhase(phase, detail);
}

/**
 * 读取酒馆当前打开聊天的身份（Step 17：跨 AGY 会话接力的前提）。
 *
 * 复用与心跳 / 绑定完全一致的 `currentCharacterName` / `currentChatId` 口径，
 * 未打开聊天（欢迎页 / 加载页）时两者都返回空串，调用方据此跳过聊天维度上报。
 */
function readCurrentChatIdentity(): {
  characterName: string;
  chatId: string;
  chatKey: string;
} {
  const context = getContext();
  if (!hasOpenChat(context)) {
    return { characterName: '', chatId: '', chatKey: '' };
  }
  const characterName = currentCharacterName(context).trim();
  const chatId = currentChatId(context).trim();
  const chatKey = characterName && chatId ? `${characterName}::${chatId}` : '';
  return { characterName, chatId, chatKey };
}

/** 当前窗口服务的目标会话：独立窗口优先实时跟随，内置面板保持 hostBound 身份。 */
function currentUiConversationId(): string {
  const followed = client.getConversationId().trim();
  if (client.isStandaloneWindow()) return followed;
  return hostConversationId.trim() || followed;
}

/**
 * 当前酒馆聊天是否已匹配本面板（或任一活跃会话）的绑定（Step 14-Fix9）。
 *
 * 独立窗口用于判断「错配状态快照是否应该被忽略」：只要右侧聊天确实
 * 已绑定到当前活跃会话，就绝不让迟到的 pausedByMismatch 闪一下。
 */
function currentChatMatchesActiveBinding(): boolean {
  const context = getContext();
  if (!hasOpenChat(context)) return false;
  if (currentChatBinding?.status === 'matched_current') return true;
  const chatId = currentChatId(context);
  const characterName = currentCharacterName(context);
  const hasBoundIdentity = Boolean(boundChatId || boundCharacterName);
  if (!hasBoundIdentity) return false;
  const chatMatches = !boundChatId || boundChatId === chatId;
  const characterMatches =
    !boundCharacterName || boundCharacterName === characterName;
  return chatMatches && characterMatches;
}

/** 酒馆切换聊天 / 回到欢迎页：先清空旧摘要，避免唯一胶囊短暂显示上一条归属。 */
function resetCurrentChatBinding(): void {
  currentChatBinding = undefined;
  // 同时清空 BridgeClient 缓存：下一次心跳即使仍返回旧值（如连续 unbound），
  // 也会重新触发 onCurrentChatBindingChange，状态胶囊不会卡在旧归属。
  client.resetCurrentChatBinding();
  refreshLayerBadge();
}

/**
 * 按酒馆「角色 + 聊天」身份变化决定是否清空摘要（Step 13D）。
 *
 * 同一聊天因回合结束 `reloadCurrentChat()` 重新触发 `CHAT_CHANGED` 时身份不变，
 * 保留现有摘要可避免胶囊无意义闪烁；真正切换聊天 / 退回欢迎页才清空。
 */
function syncChatBindingIdentity(): void {
  const context = getContext();
  const key = hasOpenChat(context)
    ? `${currentCharacterName(context)}::${currentChatId(context)}`
    : '';
  if (key === lastChatIdentityKey) return;
  resetCurrentChatBinding();
  // 冷启动 / 重载后的首次观测（`lastChatIdentityKey === null`）：本页从未
  // 真正「从某个聊天切走」，此时若落回欢迎页（`key === ''`）绝不能向服务端
  // 上报 `clear`，否则会把用户重载前刚捕获、服务端仍保留的卡片操作抹掉。
  // Step 15：真正切换角色 / 聊天 / 退回欢迎页时才清空捕获条与服务端暂存意图，
  // 避免上一条聊天的行动选项被误当成新聊天的待触发内容。
  // Step 17：必须在更新 `lastChatIdentityKey` **之前**清理，让清理方看到
  // 切换前的聊天身份，才能把旧聊天写在任意 AGY 会话名下的暂存一并抹掉，
  // 新聊天随后从完全干净的状态开始。
  const isColdStart = lastChatIdentityKey === null;
  const hadOpenChatBefore = Boolean(lastChatIdentityKey);
  if (!isColdStart && hadOpenChatBefore) {
    resetCapturedCardActionForChatSwitch();
  }
  lastChatIdentityKey = key;
}

/* ------------------------------------------------------------------ *
 * 引擎模式（安全模式分支）：极简切换入口 + ENGINE_MODE_CHANGED 自动刷新
 *
 * 洁净双支路契约：boot() 首跳即按 GET /ui/engine-mode 分叉，本文件只负责
 * 安全模式分支。这里**绝不**再热切换 UI —— 一旦服务端模式变化，直接
 * window.location.reload() 干净进入目标分支。
 * ------------------------------------------------------------------ */

/**
 * 「用量与控制台」弹窗句柄（安全模式统一入口）。
 *
 * 安全模式操作行里的「控制台」按钮与 ACP 分支共用同一套 3-Tab 弹窗：
 * 引擎模式切换（含风险确认条）、重启服务、会话 ID 与清空统计、使用说明
 * 全部收进「控制中心」Tab，外部状态栏保持原有 3 行结构不变。
 */
let consoleModal: ConsoleModalHandle | null = null;

/** 一次切换请求是否在飞行中（防连点，绝不并发下发两次 POST）。 */
let engineModeSwitchInFlight = false;
/** 已消费 ENGINE_MODE_CHANGED 刷新意图（避免同一页重复 reload）。 */
let engineModeReloadRequested = false;

/**
 * 安全模式下切至 ACP 模式（POST /ui/engine-mode { mode: 'acp' }）。
 *
 * 红线：
 * - 零 window.confirm / window.alert —— 确认由状态栏原位展开的风险确认条完成；
 * - 成功 / 幂等命中一律 window.location.reload() 干净进入目标分支，
 *   绝不在安全模式的 DOM 上热打补丁；
 * - 失败只给出可读提示并恢复按钮，绝不抛错打断状态栏。
 */
async function onSwitchToAcpMode(): Promise<void> {
  if (engineModeSwitchInFlight) return;
  engineModeSwitchInFlight = true;
  bar?.setEngineModeSwitchState?.({ busy: true });
  try {
    const res = await client.setEngineMode('acp');
    if (!res.ok) {
      bar?.setEngineModeSwitchState?.({});
      toast('warning', res.error || '切换至 ACP 模式失败，仍停留在安全模式');
      sendTrace('engine_mode_switch_failed', { target: 'acp' });
      return;
    }
    sendTrace('engine_mode_switched', { engineMode: res.engineMode });
    // 服务端已落盘：直接整页重载，由 boot() 首跳重新分叉进入 ACP 分支。
    window.location.reload();
  } catch {
    bar?.setEngineModeSwitchState?.({});
    toast('warning', '切换至 ACP 模式失败，仍停留在安全模式');
    sendTrace('engine_mode_switch_failed', { target: 'acp', reason: 'request_error' });
  } finally {
    engineModeSwitchInFlight = false;
  }
}

/**
 * 按服务端 /ui/engine-mode 能力刷新切换入口（纯展示，幂等）。
 *
 * lockedByEnv === true 或 acpAvailable === false 时按钮置灰并展示可读原因。
 */
function applyEngineModeAvailability(
  state: {
    lockedByEnv?: boolean;
    acpAvailable?: boolean;
    canRestartService?: boolean;
  } = {},
): void {
  const blocked = describeEngineModeSwitchBlocked(state);
  bar?.setEngineModeSwitchState?.({ blocked });
  consoleModal?.updateState({
    lockedByEnv: state.lockedByEnv === true,
    canRestartService: state.canRestartService === true,
  });
}

/**
 * 快照式读取一次引擎模式（GET /ui/engine-mode）。
 *
 * 只用于刷新切换入口的可用态；**绝不**据此热切换 UI —— 分支由 boot() 首跳决定。
 */
async function refreshEngineModeAvailability(): Promise<void> {
  try {
    const info = await client.getEngineMode();
    applyEngineModeAvailability(info);
  } catch {
    // 能力探测失败时保持入口默认可用，绝不让探测抖动挡住切换。
  }
}

/**
 * 监听 SSE ENGINE_MODE_CHANGED：服务端模式一变就整页重载。
 *
 * boot() 首跳已经决定本页走安全模式分支，因此只要广播的目标模式不是
 * safe，就必须重载到 ACP 分支；safe 广播对安全模式无副作用（幂等忽略）。
 */
function installEngineModeChangedListener(): void {
  client.on('ENGINE_MODE_CHANGED', (payload: unknown) => {
    if (engineModeReloadRequested) return;
    const info = normalizeEngineModeResponse(payload);
    if (info.engineMode === 'safe') {
      // 仍是安全模式：只刷新切换入口能力位，绝不重载。
      applyEngineModeAvailability(info);
      return;
    }
    engineModeReloadRequested = true;
    sendTrace('engine_mode_changed_reload', { engineMode: info.engineMode });
    window.location.reload();
  });
}

/**
 * 吸收 BridgeClient 归一化后的绑定状态（Step 13B）。
 *
 * 独立窗口：`activeConversationId` 已由 BridgeClient 实时跟随，这里只渲染；
 * 内置面板：客户端已按会话隔离，绝不会收到其它会话的串台状态。
 */
function applyRemoteBindingState(state: UiBindingState): void {
  if (!state || typeof state !== 'object') return;

  const isStandalone = client.isStandaloneWindow();

  // Step 14-Fix9：宿主面板已绑定会话时，绝不再渲染其它 AGY 会话的快照。
  // BridgeClient 已在吸收阶段过滤一次，这里在绘制前做最后一道兜底，
  // 彻底杜绝别的会话的 pausedByMismatch（「应切回 ...」）闪到本面板。
  if (
    isForeignHostConversationState(state, {
      standaloneWindow: isStandalone,
      hostConversationId,
    })
  ) {
    sendTrace('binding_state_ignored_foreign_conversation', {
      cid: shortId(state.payloadConversationId),
    });
    return;
  }

  // Step 4 修复：已绑定宿主会话的内置面板绝不吃下「空会话归属」的熄灯快照。
  // 服务端切走其它对话时会发出 `broadcastStatus('')`（`payloadConversationId`
  // 为空、`enabled === false`），旧逻辑会让本面板被别人的 `leaving` 刷成关闭。
  // 判据严格限定为「空归属 + 熄灯 + 本面板当前已开启 + 非用户显式全局熄灯」：
  // - 用户显式全局熄灯（`topLevelEnabled === false`）必须照常生效；
  // - 本面板本来就关闭时照常放行，保留清理绑定身份等既有行为；
  // - 空白 `+` 页（`!hostBound`）与独立窗口完全不进入本分支，语义不变。
  const boundHostConversationId = hostBound ? hostConversationId.trim() : '';
  const emptyPayloadConversation =
    String(state.payloadConversationId ?? '').trim() === '';
  if (
    !isStandalone &&
    boundHostConversationId &&
    emptyPayloadConversation &&
    appEnabled &&
    state.enabled !== true &&
    state.topLevelEnabled !== false
  ) {
    sendTrace('binding_state_ignored_empty_host_broadcast', {
      cid: shortId(boundHostConversationId),
      switchingLeft: state.switchingLeft === true,
    });
    return;
  }

  const wasEnabled = appEnabled;
  // Step 13D-Fix2：独立窗口下空 `activeConversationId`（设置页 / 未选中 /
  // leaving 后）不存在任何会话级绑定与暂停语义，一律清零，绝不让上一对话的
  // 「原绑 / 应切回 / 已暂停」残留到页面上。
  // 内置 Aux Pane 的会话身份来自宿主绑定而非 activeConversationId，不得套用此判据。
  const noActiveSession =
    isStandalone &&
    String(state.activeConversationId ?? '').trim() === '';
  const effectiveSwitchingLeft = isStandalone && state.switchingLeft === true;
  const resetSession = noActiveSession || effectiveSwitchingLeft;
  const wasPausedOrSwitching = pausedByMismatch || switchingLeft;
  pausedByMismatch = noActiveSession ? false : state.pausedByMismatch === true;
  mismatchReason = noActiveSession ? '' : String(state.mismatchReason ?? '');
  switchingLeft = effectiveSwitchingLeft;
  boundCharacterName = resetSession
    ? ''
    : String(state.boundCharacterName ?? '');
  boundChatId = resetSession ? '' : String(state.boundChatId ?? '');
  boundConversationTitle = resetSession
    ? ''
    : String(state.boundConversationTitle ?? '');
  remoteLan = state.remoteLan === true;
  currentStCharacterName = String(state.currentStCharacterName ?? '');
  currentStChatId = String(state.currentStChatId ?? '');
  // Step 13D：BridgeClient 已保证「字段缺失 → 保留旧值，显式 null → 清空」，
  // 因此这里可以无条件同步，避免旧摘要卡住底栏。
  currentChatBinding = state.currentChatBinding;
  // 会话模型：STATUS_UPDATE / HELLO / /ui/config 统一在此收口，多页签一致。
  applyModelFields(state);

  const nextLayerCount = Number(state.layerCount);
  layerCount =
    resetSession || !Number.isFinite(nextLayerCount) || nextLayerCount < 0
      ? 0
      : Math.trunc(nextLayerCount);
  lastMode =
    !resetSession &&
    (state.lastMode === 'full' || state.lastMode === 'incremental')
      ? state.lastMode
      : undefined;
  forceFullNextTurn = !resetSession && state.forceFullNextTurn === true;
  const nextThreshold = Number(state.waterlineThreshold);
  waterlineThreshold =
    !resetSession &&
    Number.isFinite(nextThreshold) &&
    nextThreshold > 0
      ? Math.trunc(nextThreshold)
      : undefined;

  applyEnabledState(state.enabled === true);

  // Step 4 晚到竞态：新对话 Aux Pane 常先完成 `page_ready`，HELLO / STATUS_UPDATE
  // 之后才补齐绑定角色与开关；绑定身份与 `appEnabled` 落地后必须再评估一次，
  // 否则页面会一直停在 SillyTavern 欢迎页（门控与幂等由内部保证）。
  void autoOpenBoundChatIfWelcome();

  // 从暂停 / leaving 过渡窗恢复：若桥接仍开启且本地配置不就绪，
  // 在解除暂停后补齐一次 Profile；仍受生成中闸门约束。
  if (
    wasPausedOrSwitching &&
    !pausedByMismatch &&
    !switchingLeft &&
    isLeader &&
    appEnabled &&
    !isBridgeAlreadyReadyLocally()
  ) {
    void ensureAutoBoundAndConnected({ silent: true });
  }

  const domDoneAt = Date.now();

  // Step 13B-PaintTrace：只有 enabled / 会话 / 暂停态真正变化时才打点。
  // 同一个 STATUS_UPDATE 会同时经过 applyServerPayload（onBindingStateChange）
  // 与 onStatusUpdate，签名去重确保单次事件只产生一条 paint 日志。
  const cid = currentUiConversationId();
  const paintSignature = `${appEnabled}|${cid}|${pausedByMismatch}`;
  if (paintSignature !== lastPaintedSignature) {
    lastPaintedSignature = paintSignature;

    const timing = client.getLastStatusTiming();
    const receivedAt = timing.receivedAt || domDoneAt;
    const recvLagMs =
      timing.serverTsMs > 0 ? receivedAt - timing.serverTsMs : -1;
    const domMs = Math.max(0, domDoneAt - receivedAt);
    traceStatusPaint({
      enabled: appEnabled,
      cid,
      paused: pausedByMismatch,
      binding: bar?.root.dataset.binding ?? '',
      recvLagMs,
      domMs,
      receivedAt,
    });
  }

  // 通过 Antigravity 侧 `!on` 从关闭切到开启：本地已连接且设置与绑定一致时，
  // 不再重复发起 ensureBridgeReady 网络联检（切回酒馆对话零多余 HTTP 请求）。
  if (isLeader && state.enabled && !wasEnabled && !isBridgeAlreadyReadyLocally()) {
    void ensureBridgeReady({ silent: true });
  }
  // Step 17：桥接从关闭态切到开启 / 绑定到新会话后，把玩家在关闭态就已经
  // 点好的行动选项（或输入框草稿）补同步给服务端，之后 `!go` 才能接力。
  if (state.enabled === true) {
    const syncConversationId = String(state.activeConversationId ?? '').trim();
    const syncChatKey = readCurrentChatIdentity().chatKey;
    const bindingSignature = `${syncConversationId}|${syncChatKey}`;
    if (
      appEnabled &&
      syncChatKey &&
      (bindingSignature !== lastCardActionSyncBindingSignature ||
        (!wasEnabled && state.enabled === true))
    ) {
      lastCardActionSyncBindingSignature = bindingSignature;
      window.setTimeout(() => syncExistingCardActionToServer(), 0);
    }
  }
  if (
    shouldStopGenerationOnBindingChange({
      isLeader,
      wasEnabled,
      state,
      generating,
      standaloneWindow: isStandalone,
      activeTurnToken,
      activeConversationId,
    })
  ) {
    try {
      getContext()?.stopGeneration?.();
    } catch {
      // 忽略。
    }
    window.setTimeout(() => {
      void pruneTrailingEmptyAssistantMessage();
    }, 250);
  }
}

/** 按当前内存状态刷新唯一状态胶囊（纯展示，不影响任何桥接逻辑）。 */
function refreshLayerBadge(): void {
  const standaloneWindow = client.isStandaloneWindow();
  const activeConversationId = currentUiConversationId();
  // Step 13D-Fix2：独立窗口没有活跃会话时，绝不再把缓存里的暂停态 / 原绑
  // 目标喂给纯函数，从最后一道关口杜绝「原绑 Seraphina · …」串话残留。
  const sessionCleared = standaloneWindow && activeConversationId === '';

  // Step 13D-Fix2：酒馆本地真实打开状态优先。服务端 presence 可能滞后
  // （切回欢迎页的首个心跳前仍观测到旧聊天），若本地已无打开聊天，
  // 暂停原因必须按欢迎页渲染「请打开」，绝不误显示「应切回」。
  const welcomeNow = !hasOpenChat(getContext());
  const effectiveChatBinding =
    pausedByMismatch && welcomeNow
      ? ({ status: 'none' } as CurrentChatBindingSummary)
      : currentChatBinding;

  const binding = formatBindingStatus({
    enabled: appEnabled,
    pausedByMismatch: sessionCleared ? false : pausedByMismatch,
    mismatchReason: sessionCleared ? '' : mismatchReason,
    standaloneWindow,
    activeConversationId,
    switchingLeft,
    boundCharacterName: sessionCleared ? '' : boundCharacterName,
    boundChatId: sessionCleared ? '' : boundChatId,
    boundConversationTitle: sessionCleared ? '' : boundConversationTitle,
    remoteLan,
    currentChatBinding: effectiveChatBinding,
  });

  if (bar) {
    // data-binding 供 CSS 区分亮绿 / 熄灭 / 暂停三态，避免修改 ui-lock 既有契约。
    bar.root.dataset.binding = binding.state;
    const toggle = bar.root.querySelector<HTMLButtonElement>(
      '[data-agy-action="toggle"]',
    );
    if (toggle) {
      toggle.title = binding.title;
      toggle.dataset.bindingState = binding.state;
      toggle.dataset.buttonLit = binding.buttonLit ? 'true' : 'false';
      toggle.setAttribute('aria-label', `${binding.buttonLabel}：${binding.text}`);
    }
  }

  // Step 17：唯一状态胶囊正文末尾追加归属会话短 ID（唯一 `#8位` 展示位），
  // 未绑定 / 空会话时纯函数自动省略，绝不留残缺的 `#`。
  const view = formatLayerBadge({
    enabled: appEnabled,
    layerCount: sessionCleared ? 0 : layerCount,
    lastMode: sessionCleared ? undefined : lastMode,
    forceFullNextTurn: sessionCleared ? false : forceFullNextTurn,
    waterlineThreshold: sessionCleared ? undefined : waterlineThreshold,
    pausedByMismatch: sessionCleared ? false : pausedByMismatch,
    mismatchReason: sessionCleared ? '' : mismatchReason,
    boundChatId: sessionCleared ? '' : boundChatId,
    boundCharacterName: sessionCleared ? '' : boundCharacterName,
    boundConversationTitle: sessionCleared ? '' : boundConversationTitle,
    remoteLan,
    standaloneWindow,
    activeConversationId,
    switchingLeft,
    currentChatBinding: effectiveChatBinding,
  });
  const cidBadge = formatConversationBadge({
    enabled: appEnabled,
    pausedByMismatch: sessionCleared ? false : pausedByMismatch,
    boundChatId: sessionCleared ? '' : boundChatId,
    activeConversationId,
  });
  bar?.setLayerBadge(
    cidBadge.visible && view.visible && !view.text.includes(cidBadge.text)
      ? { ...view, text: `${view.text} · ${cidBadge.text}` }
      : view,
  );
  // 浮窗展开面板里的只读「绑定对话」行：远程未绑定态给出温和引导，
  // 本机未绑定时保持隐藏（零视觉噪音），绝不改动任何既有 DOM 契约。
  bar?.setBoundConversationInfo({
    conversationId: sessionCleared ? '' : activeConversationId,
    title: sessionCleared ? '' : boundConversationTitle,
    remoteLan,
    hasBinding: !sessionCleared && (appEnabled || boundChatId.length > 0),
  });
  // 「✨ 换新会话」同样属于纯展示：所有状态刷新都经这里收口，
  // 保证开关 / 绑定 / 解锁态任一变化后按钮显隐都立刻跟随。
  syncFreshSessionButtonVisibility();
  // 「预约新会话 / ＋ 新建会话」文案同样在统一重绘入口处随时对齐服务端能力。
  syncArmNextSessionButton();
  // 会话模型下拉菜单与按钮同处一个重绘收口：选项 / 停用告警同样实时跟随。
  syncModelSelect();
}

/** 清空会话级层状态（切换会话 / 服务端显式重绑时使用）。 */
function resetLayerStatus(): void {
  layerCount = 0;
  lastMode = undefined;
  forceFullNextTurn = false;
  waterlineThreshold = undefined;
  refreshLayerBadge();
}

/**
 * 吸收 `STATUS_UPDATE` / `HELLO` / `/ui/sync` 响应中的层状态字段。
 *
 * 只接受合法值，缺失字段保持原值，避免心跳 / 局部状态更新把徽标清零。
 */
function applyLayerStatusFields(
  payload:
    | {
        enabled?: unknown;
        layerCount?: unknown;
        lastMode?: unknown;
        forceFullNextTurn?: unknown;
        waterlineThreshold?: unknown;
      }
    | null
    | undefined,
): void {
  const merged = mergeLayerStatus(
    { layerCount, lastMode, forceFullNextTurn, waterlineThreshold },
    payload,
  );
  layerCount = merged.layerCount;
  lastMode = merged.lastMode;
  forceFullNextTurn = merged.forceFullNextTurn;
  waterlineThreshold = merged.waterlineThreshold;
  refreshLayerBadge();
}

/* ------------------------------------------------------------------ *
 * 零敏感信息追踪
 *
 * 只允许阶段名 + 短 ID + 布尔/计数/短错误名；userInput、聊天正文、角色设定、
 * 密钥字段一律在客户端剔除，绝不出现在任何日志中。
 * ------------------------------------------------------------------ */

const TRACE_BLOCKED_KEY = /^(?:userinput|content|mes|secret|token|authorization|bridgesecret|apikey|api_key|password)$/i;

function shortId(value: unknown): string {
  const text = String(value ?? '');
  return text.length > 8 ? text.slice(0, 8) : text;
}

/**
 * 预设快照的追踪白名单净化（Step 16）。
 *
 * `sanitizeTraceDetail` 默认会把任意对象压成 `'[object]'`，但
 * `calling_generate` 的 `presetSnapshot` 需要以结构化形式到达 Bridge。
 * 这里逐字段白名单重建，**只保留** `presetName` 与条目的
 * `id` / `name` / `contentHash`，预设正文永远不可能出现在上报负载中。
 */
function sanitizePresetSnapshotForTrace(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const snapshot = value as { presetName?: unknown; entries?: unknown };
  const presetName = String(snapshot.presetName ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 100);
  const entries: Array<{ id: string; name: string; contentHash: string }> = [];
  if (Array.isArray(snapshot.entries)) {
    for (const rawEntry of snapshot.entries) {
      if (entries.length >= 200) break;
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as { id?: unknown; name?: unknown; contentHash?: unknown };
      const id = String(entry.id ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
      const contentHash = String(entry.contentHash ?? '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 64);
      if (!id || !contentHash) continue;
      const name =
        String(entry.name ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) || id;
      entries.push({ id, name, contentHash });
    }
  }
  if (!presetName && entries.length === 0) return undefined;
  return { presetName, entries };
}

function sanitizeTraceDetail(
  detail?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (TRACE_BLOCKED_KEY.test(key) || value === undefined) continue;
    if (key === 'presetSnapshot') {
      const snapshot = sanitizePresetSnapshotForTrace(value);
      if (snapshot) safe[key] = snapshot;
      continue;
    }
    if (typeof value === 'boolean') {
      safe[key] = value;
    } else if (typeof value === 'number') {
      safe[key] = Number.isFinite(value) ? value : null;
    } else if (typeof value === 'string') {
      const singleLine = value.replace(/[\r\n\t]+/g, ' ').trim();
      safe[key] = singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine;
    } else if (Array.isArray(value)) {
      safe[key] = value.length;
    } else {
      safe[key] = value === null ? null : '[object]';
    }
  }
  return safe;
}

function sendTrace(stage: string, detail?: Record<string, unknown>): void {
  try {
    void client.trace({
      stage: String(stage ?? '').slice(0, 64),
      clientId,
      turnToken: shortId(activeTurnToken),
      detail: sanitizeTraceDetail(detail),
    });
  } catch {
    // 追踪失败绝不影响主流程。
  }
}

/**
 * 可等待的追踪上报（Step 11.6）。
 *
 * `calling_generate` 必须在 `context.generate('normal')` 触发
 * `/v1/chat/completions` **之前**到达 Bridge，否则本轮的
 * `stChatLengthBefore` 会退化为不可靠的兜底值。`BridgeClient.trace`
 * 内部已吞掉所有网络异常，因此这里绝不会阻塞或破坏生成。
 */
async function sendTraceAwait(
  stage: string,
  detail?: Record<string, unknown>,
  turnToken = activeTurnToken,
): Promise<void> {
  try {
    await client.trace({
      stage: String(stage ?? '').slice(0, 64),
      clientId,
      turnToken: turnToken || undefined,
      detail: sanitizeTraceDetail(detail),
    });
  } catch {
    // 追踪失败绝不影响主流程。
  }
}

function isDocumentVisible(): boolean {
  try {
    return document.visibilityState === 'visible';
  } catch {
    return false;
  }
}

/**
 * 当前页面是否可见（Step 14-Fix3）。
 *
 * 与 {@link isDocumentVisible} 同义，自动接管链路统一使用该名字，
 * 语义上强调「页面级」可见性而非文档状态字符串。
 */
function isPageVisible(): boolean {
  return isDocumentVisible();
}

/* ------------------------------------------------------------------ *
 * Step 14-Fix2：sessionStorage 防环 / 重载接管
 * ------------------------------------------------------------------ */

/** 安全读取 sessionStorage（受限 WebView / 隐私模式可能抛错）。 */
function readSessionValue(key: string): string {
  try {
    return String(window.sessionStorage.getItem(key) ?? '');
  } catch {
    return '';
  }
}

/** 安全写入 sessionStorage。 */
function writeSessionValue(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // 存储不可用时退化为单次重载，不影响主链路。
  }
}

/** 安全删除 sessionStorage 键。 */
function removeSessionValue(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // 忽略。
  }
}

/**
 * 消费「因接管而重载」标记。
 *
 * 页面刚启动时读取 `agy_tavern_reclaim_ts`：若仍在 8 秒有效期内，
 * 说明本页是接管重载后的新页，必须首轮就显式锁定主控（否则会与旧页
 * 互相抢权形成重载死循环）；返回 `true` 同时删除该标记。
 */
function consumeReclaimMarker(): boolean {
  const raw = readSessionValue(RECLAIM_STORAGE_KEY);
  if (!raw) return false;
  removeSessionValue(RECLAIM_STORAGE_KEY);
  const ts = Number(raw);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  const age = Date.now() - ts;
  return age >= 0 && age <= RECLAIM_TTL_MS;
}

/** 最小化的 `location` 形状（只读字段，便于单测注入 Fake 实现）。 */
export interface TakeoverLocationLike {
  search?: string;
  pathname?: string;
  hash?: string;
}

/** 最小化的 `history` 形状（只需 `replaceState`，便于单测注入 Fake 实现）。 */
export interface TakeoverHistoryLike {
  replaceState?: (data: unknown, title: string, url?: string) => void;
}

/**
 * 消费 Launcher 附加的一次性接管参数 `?agy_takeover=1`（纯函数，便于单测）。
 *
 * 用户在插件壳页点击「浏览器打开」/「重新打开酒馆」时，Launcher 会给目标
 * 页面 URL 附带 `agy_takeover=1`：本页必须**立刻抢主控**，绝不停在静默待机
 * 遮罩上等用户再点一次。参数严格只认 `searchParams.get('agy_takeover') === '1'`
 * （hash 里的同名参数不参与判定），命中后：
 * 1. 用 `history.replaceState` 抹掉该参数（其余 query 参数与 `#cid=...` 等
 *    hash 原样保留），保证后续手动 F5 刷新绝不重复触发接管；
 * 2. 返回 `true`，由调用方置位内存态的显式接管标记。
 *
 * @returns 是否命中并消费了一次性接管参数。
 */
export function consumeTakeoverParam(
  loc?: TakeoverLocationLike | null,
  hist?: TakeoverHistoryLike | null,
): boolean {
  // 真实浏览器路径下，`normalizeHostUrl()` 已在脚本首帧同步抹除 `?agy_takeover=1`
  // 以避免 jQuery UI `#bg_tabs.tabs()` 克隆隐藏 `#chat`；此处兑现该一次性标记。
  if (
    loc === undefined &&
    hist === undefined &&
    typeof preConsumedTakeoverParam === 'boolean' &&
    preConsumedTakeoverParam
  ) {
    preConsumedTakeoverParam = false;
    return true;
  }
  const source = loc ?? (typeof window !== 'undefined' ? window.location : null);
  const search = String(source?.search ?? '');
  if (!search) return false;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return false;
  }
  if (params.get(TAKEOVER_QUERY_PARAM) !== '1') return false;
  params.delete(TAKEOVER_QUERY_PARAM);

  const pathname = String(source?.pathname ?? '');
  const hash = String(source?.hash ?? '');
  const remaining = params.toString();
  const cleanedUrl = `${pathname}${remaining ? `?${remaining}` : ''}${hash}`;
  const history = hist ?? (typeof window !== 'undefined' ? window.history : null);
  try {
    if (typeof history?.replaceState === 'function') {
      history.replaceState(null, '', cleanedUrl);
    }
  } catch {
    // 受限 WebView 禁止改写地址栏时仍继续接管，绝不阻断主链路。
  }
  return true;
}

/** 当前是否仍需要发起显式接管抢主控（保护窗口内 + 尚未成为主控）。 */
function explicitTakeoverActive(): boolean {
  if (!explicitTakeoverRequested) return false;
  if (explicitTakeoverExpiresAt > 0 && Date.now() > explicitTakeoverExpiresAt) {
    explicitTakeoverRequested = false;
    return false;
  }
  return !isLeader;
}

/** 收口显式接管标记（抢主控成功 / 明确失败 / 超时后调用，保证只生效一次）。 */
function clearExplicitTakeover(reason: string): void {
  if (!explicitTakeoverRequested) return;
  explicitTakeoverRequested = false;
  explicitTakeoverExpiresAt = 0;
  explicitTakeoverDeferrals = 0;
  sendTrace('explicit_takeover_cleared', { reason });
}

/**
 * 显式抢主控（等同用户点击「接管本页」）：`force` + `onlyIfLeaderHidden: false`。
 *
 * 硬红线：这是一个**刚打开的全新页面**，内存刚从磁盘读出，绝不存在旧数据陈旧
 * 问题，因此接管成功后**绝不**走 `reloadForTakeover()` 重载（否则就是刷新死
 * 循环）：直接进入主控态即可。若服务端因原主控正在生成而返回 `deferred`，
 * 给出轻提示，并在生成结束后由既有 `STATUS_UPDATE` / `TURN_COMPLETED` 链路
 * 自动继续接管。
 */
function requestExplicitTakeover(reason: string): void {
  if (explicitTakeoverInFlight || isLeader) return;
  if (!explicitTakeoverRequested) return;
  const now = Date.now();
  if (now - lastExplicitTakeoverAt < EXPLICIT_TAKEOVER_THROTTLE_MS) return;
  lastExplicitTakeoverAt = now;
  explicitTakeoverInFlight = true;
  sendTrace('explicit_takeover_requested', { reason });
  void client
    .claimLeader({
      clientId,
      conversationId: currentUiConversationId() || undefined,
      visible: isPageVisible(),
      onlyIfLeaderHidden: false,
    })
    .then((response) => {
      if (response?.ok === false) {
        clearExplicitTakeover('rejected');
        toast('warning', '当前页面暂无法接管主控');
        return;
      }
      if (response?.isLeader === true && response?.deferred !== true) {
        // 抢主控成功：清冻结标记、撤下待机遮罩，直接进入主控态（绝不重载）。
        staleInStandby = false;
        reloadingForTakeover = false;
        standbyStaleTracker.clear();
        bar?.setStandby(false, { deferred: false });
        clearExplicitTakeover('claimed');
        return;
      }
      if (response?.deferred === true || response?.leaderDeferred === true) {
        // 延迟接管：给出轻提示，并在生成结束后自动继续接管。
        leaderDeferred = true;
        bar?.setStandby(!isLeader, { deferred: true });
        explicitTakeoverDeferrals += 1;
        if (explicitTakeoverDeferrals > EXPLICIT_TAKEOVER_MAX_DEFERRALS) {
          clearExplicitTakeover('deferred_exhausted');
          toast('info', '当前后台仍在生成，请稍后再点击「接管本页」');
          return;
        }
        // 续期保护窗口：只要生成还在继续，就不让一次性接管标记提前失效。
        explicitTakeoverExpiresAt = Date.now() + EXPLICIT_TAKEOVER_WINDOW_MS;
        toast('info', '当前后台仍在生成，完成即可自动接管');
        return;
      }
      // 其余（主控仍存活等）保持待机，等待下一次状态刷新重试。
      sendTrace('explicit_takeover_pending', {
        reason: String(response?.reason ?? 'unknown'),
      });
    })
    .catch(() => {
      clearExplicitTakeover('request_failed');
    })
    .finally(() => {
      explicitTakeoverInFlight = false;
    });
}

/**
 * 显式接管窗口内：一旦观测到非主控就立即抢主控（绝不闪现待机遮罩）。
 *
 * 由主控状态快照 / 页面就绪 / 状态更新等入口调用，失败或延迟时保持标记，
 * 等下一次状态刷新继续尝试，直到成功或保护窗口结束。
 */
function maybeRunExplicitTakeover(reason: string): void {
  if (!explicitTakeoverActive()) return;
  requestExplicitTakeover(reason);
}

/**
 * 显式接管窗口内绝不渲染待机遮罩。
 *
 * 用户刚点「浏览器打开」时看到的第一帧必须是主控态（或安静的加载态），
 * 绝不闪现「此酒馆页已静默待机」再被接管掉。
 */
function shouldSkipStandbyOverlay(): boolean {
  return !isLeader && explicitTakeoverActive();
}

/**
 * 启动期消费一次性接管参数：命中即刻抹除 URL 参数并置位内存标记。
 *
 * 必须在 `bootstrap()` 最早期执行（早于任何 `location` 归一化 / SSE 连接），
 * 保证后续手动 F5 刷新绝不再重复触发接管。
 */
function installExplicitTakeover(): void {
  if (!consumeTakeoverParam()) return;
  explicitTakeoverRequested = true;
  explicitTakeoverExpiresAt = Date.now() + EXPLICIT_TAKEOVER_WINDOW_MS;
  sendTrace('explicit_takeover_requested_param');
}

/**
 * 接管成功后重载页面（保留 URL hash 会话绑定）。
 *
 * Step 14-Fix3 三道硬闸门：
 * 1. `pageReady === false`（ST 仍在加载页）时**绝不**调用 `location.reload()`，
 *    尚未过加载期的新页直接放弃重载并清冻结标记；
 * 2. 距上次重载不足 `RELOAD_GUARD_MS` 时记录 trace 并放弃重载，
 *    只清 `staleInStandby`，绝不再陷入 reload 循环；
 * 3. 真正重载前先以短超时向服务端声明 `reloading` + `reloadHoldMs`，
 *    为本 `clientId` 保留主控租约，防止 SSE 断开瞬间触发 failover。
 *
 * @returns 是否真正发起了重载。
 */
function reloadForTakeover(): boolean {
  if (!pageReady) {
    // 加载页拿到主控：内存刚从磁盘读出，清理冻结标记后安静完成加载。
    reloadingForTakeover = false;
    staleInStandby = false;
    standbyStaleTracker.clear();
    return false;
  }
  // Step 14-Fix8 硬闸门 0（最关键）：重载前按**当前**判定结论复核一次。
  // 只有「确有另一个 clientId 持有过主控」才允许刷新磁盘状态；
  // 单标签页后台节流导致的租约过期 / 主控清空绝不允许触发 location.reload()。
  if (!standbyStaleTracker.shouldReloadOnResume()) {
    staleInStandby = false;
    reloadingForTakeover = false;
    if (standbyStaleTracker.snapshot().standby === false) {
      // 已经静默恢复主控：零刷新、零提示。
      sendTrace('takeover_reload_skipped', { reason: 'no_external_leader' });
    }
    return false;
  }
  const now = Date.now();
  const lastReload = Number(readSessionValue(LAST_RELOAD_STORAGE_KEY));
  if (
    Number.isFinite(lastReload) &&
    lastReload > 0 &&
    now - lastReload < RELOAD_GUARD_MS
  ) {
    staleInStandby = false;
    reloadingForTakeover = false;
    standbyStaleTracker.clear();
    sendTrace('takeover_reload_guarded', {
      reason: 'reload_guard',
      sinceMs: Math.max(0, now - lastReload),
    });
    return false;
  }

  reloadingForTakeover = true;
  writeSessionValue(RECLAIM_STORAGE_KEY, String(now));
  writeSessionValue(LAST_RELOAD_STORAGE_KEY, String(now));
  sendTrace('takeover_reload', { hashPreserved: Boolean(window.location.hash) });
  // 先声明重载租约：短超时 + keepalive，失败也绝不阻塞页面重载。
  // 固定 `onlyIfLeaderHidden: true`：主控仍是本页时服务端直接登记租约，
  // 若期间已被其它可见页接管，也绝不反踢制造死循环。
  void client
    .claimLeader(
      {
        clientId,
        conversationId: currentUiConversationId() || undefined,
        visible: true,
        onlyIfLeaderHidden: true,
        reloading: true,
        reloadHoldMs: RELOAD_HOLD_MS,
      },
      { timeoutMs: RELOAD_HOLD_DECLARE_TIMEOUT_MS },
    )
    .catch(() => {
      // 旧服务端无 claim-leader / 网络抖动：直接重载，靠 reclaim 标记兜底。
    });
  // Step 14-Fix9：重载前先 flush ST 防抖设置（preset_allowed_regex /
  // accountStorage AlertRegex_* 等用户刚做的确认），并临时放行这次
  // /api/settings/save 穿过写盘闸门；否则冻结态会把它静默吞掉，
  // 刷新后用户仍会被要求重新确认「Preset contains regex」。
  try {
    flushingSettingsForReload = true;
    flushSettingsBeforeHidden();
  } finally {
    flushingSettingsForReload = false;
  }
  // 重载后内存以磁盘为准：绝不回放待机期间缓存的旧设置快照。
  standbyWriteGuard?.clearPendingSettingsSave();
  try {
    // `location.reload()` 天然保留完整 URL（含 hash 会话绑定）。
    window.location.reload();
    // 兜底看门狗：若导航被宿主 WebView 静默拦截（极少数受限环境），
    // 到防环窗口后必须解除写盘冻结，绝不让页面永久停留在只读态。
    try {
      window.setTimeout(() => {
        if (!reloadingForTakeover) return;
        reloadingForTakeover = false;
        sendTrace('takeover_reload_watchdog_released');
      }, RELOAD_GUARD_MS);
    } catch {
      // 定时器不可用时保持原有单次重载行为。
    }
    return true;
  } catch {
    reloadingForTakeover = false;
    staleInStandby = false;
    standbyStaleTracker.clear();
    return false;
  }
}

/**
 * 安装静默待机写盘闸门（Step 14-Fix2）。
 *
 * 冻结条件：非主控 / 曾进入静默 / 正在为接管重载。拦截只记录一条
 * 节流 trace，绝不弹窗打扰，也绝不阻断桥接自身的心跳与接管请求。
 */
function installWriteGuard(): void {
  standbyWriteGuard = installStandbyWriteGuard(
    () => !isLeader || staleInStandby || reloadingForTakeover,
    (info) => {
      const now = Date.now();
      if (now - lastStandbyBlockTraceAt < STANDBY_BLOCK_TRACE_THROTTLE_MS) {
        standbyBlockTraceSuppressed += 1;
        return;
      }
      const suppressed = standbyBlockTraceSuppressed;
      lastStandbyBlockTraceAt = now;
      standbyBlockTraceSuppressed = 0;
      sendTrace('standby_write_blocked', {
        transport: info.transport,
        method: info.method,
        path: String(info.url).split(/[?#]/, 1)[0] ?? '',
        suppressed,
      });
    },
    globalThis,
    {
      // 接管重载窗口内绝不缓存设置快照：页面即将刷新，内存态以磁盘为准。
      shouldCaptureSettingsSave: () => !reloadingForTakeover,
      // 仅重载前的主动 flush 允许这一次设置落盘穿过冻结闸门。
      allowSettingsSaveWrite: () => flushingSettingsForReload,
    },
  );
}

/** 主控隐藏前落盘兜底：安全调用 ST 防抖保存的 `flush()`。 */
function flushSettingsBeforeHidden(): void {
  try {
    const candidates: any[] = [];
    const context = getContext();
    if (context?.saveSettingsDebounced) {
      candidates.push(context.saveSettingsDebounced);
    }
    const globalDebounced = (globalThis as any).saveSettingsDebounced;
    if (globalDebounced) candidates.push(globalDebounced);

    for (const debounced of candidates) {
      const flush =
        typeof debounced.flush === 'function'
          ? debounced.flush
          : (debounced as { flush?: unknown }).flush;
      if (typeof flush === 'function') {
        flush.call(debounced);
        sendTrace('hidden_flush_settings');
        return;
      }
      if (typeof debounced === 'function') {
        // 无 flush 时至少触发一次防抖保存（通常是最后一次有效落盘）。
        debounced();
        sendTrace('hidden_flush_settings', { mode: 'debounced' });
        return;
      }
    }
  } catch {
    // flush 失败绝不影响隐藏流程。
  }
}

/**
 * Step 14-Fix9：静默恢复主控且**不重载**时，回放待机期间被冻结的最新
 * `/api/settings/save`。
 *
 * 典型场景：用户在主控页确认「允许预设正则」，另一页短暂接管后本页切回
 * 前台并安静夺回主控（Step 14-Fix8 的零刷新路径）。此时绝不能把那次设置
 * 落盘静默丢掉，否则刷新后又会弹出 `Preset contains regex`。
 */
function replayPendingSettingsSaveOnQuietResume(): void {
  if (!isLeader || reloadingForTakeover) return;
  const guard = standbyWriteGuard;
  if (!guard || !guard.hasPendingSettingsSave()) return;
  sendTrace('standby_settings_save_replay');
  void guard
    .flushPendingSettingsSave()
    .then((replayed) => {
      sendTrace(
        replayed
          ? 'standby_settings_save_replayed'
          : 'standby_settings_save_replay_failed',
      );
    })
    .catch(() => {
      sendTrace('standby_settings_save_replay_failed');
    });
}

/** 当前是否正在等待 / 执行生成（含本扩展持有的活跃 turnToken）。 */
function isTurnInProgress(): boolean {
  return generating || waitingForTurn || activeTurnToken.length > 0;
}

/**
 * 连接配置切换的统一闸门。
 *
 * 任何自动 activate / restore 都必须在调用前检查：
 * - 静默待机（非主控）绝不动配置；
 * - 会话不一致暂停 / leaving 过渡窗绝不动配置；
 * - 生成中 / 活跃 turnToken 绝不动配置。
 */
function connectionSwitchDeferredReason(): string {
  if (!isLeader) return 'standby';
  if (pausedByMismatch) return 'paused_by_mismatch';
  if (switchingLeft) return 'switching_left';
  if (generating || waitingForTurn) return 'generating';
  if (activeTurnToken) return 'active_turn';
  return '';
}

/**
 * 标记酒馆前端冷启动已就绪（Step 16 稳定性修复）。
 *
 * 一旦置位即**永久保持**：后续心跳都会携带 `appReady: true`，服务端据此
 * 恢复 `reconcileActiveBinding('right_switch', ...)` 的正常对账。
 */
function markStAppReady(reason: string): void {
  if (stAppReady) return;
  stAppReady = true;
  sendTrace('st_app_ready', { reason });
}

/**
 * 当前心跳是否允许声明 `appReady: true`（Step 16 稳定性修复）。
 *
 * 冷启动 `APP_READY` 落在欢迎页（`hasOpenChat === false`）时，酒馆自身可能
 * 稍后才把上次的聊天重新打开。宽限窗口内先继续上报 `false`，等自动恢复
 * 落地后再声明就绪，避免「刚 APP_READY 的空心跳」抢先判成 `right_switch`
 * 误暂停、把页面永久停在欢迎页并跳过自动恢复聊天。
 */
function heartbeatAppReady(context: SillyTavernContext | null): boolean {
  if (!stAppReady) return false;
  if (hasOpenChat(context)) {
    stAppReadyWelcomeAtMs = 0;
    stAppReadyWaitTraced = false;
    return true;
  }
  if (stAppReadyWelcomeAtMs <= 0) stAppReadyWelcomeAtMs = Date.now();
  if (Date.now() - stAppReadyWelcomeAtMs >= ST_AUTO_RESTORE_GRACE_MS) return true;
  // 每次进入等待窗口只记录一次诊断，绝不每拍心跳刷日志。
  if (!stAppReadyWaitTraced) {
    stAppReadyWaitTraced = true;
    sendTrace('app_ready_restore_pending', {
      waitedMs: Math.max(0, Date.now() - stAppReadyWelcomeAtMs),
    });
  }
  return false;
}

/**
 * 标记页面加载就绪（Step 14-Fix3）。
 *
 * 只有就绪之后才允许进入「陈旧的静默待机」判定与接管重载；加载页阶段
 * 拿到主控一律视为正常，绝不自我打断。若就绪时已经在待机，则从此刻开始
 * 计时（`standbySinceMs`），供后续判断内存是否可能落后于磁盘。
 *
 * Step 16：页面 / 酒馆真正就绪（`APP_READY`、DOM 就绪、兜底超时、已有打开
 * 聊天）同时视为酒馆前端冷启动完成。
 */
function markPageReady(reason: string): void {
  markStAppReady(reason);
  if (pageReady) {
    // 硬红线：`dom_ready` 轮询常常先把 `pageReady` 置真，随后真正的
    // `APP_READY` 再进来时若直接早退，`autoOpenBoundChatIfWelcome()` 就永远
    // 拿不到第二次机会，页面会永久停在 SillyTavern 欢迎页。因此这里必须补调度
    // 一次（内部幂等键 + 就绪门禁保证绝不重复打开、绝不抢跑）。
    void autoOpenBoundChatIfWelcome();
    return;
  }
  pageReady = true;
  pageReadyAtMs = Date.now();
  // Step 14-Fix8：就绪前的一切观测只是启动过程，就地解除门禁后重新评估。
  standbyStaleTracker.markReady();
  // 启动缺省的 `isLeader = true` 只是「尚未收到服务端快照」的兼容值，
  // 绝不据此认定本页做过主控；只有服务端明确把主控指派给本页时才记录。
  if (isLeader) {
    standbySinceMs = 0;
    if (leaderClientId === clientId) everBeenLeader = true;
  } else {
    standbySinceMs = Date.now();
    evaluateStandbyStaleness();
    // 就绪瞬间仅在服务端确无存活主控时，且主界面已挂载，安静申请一次自动
    // 接管（内部固定 `onlyIfLeaderHidden: true`）。主界面尚未挂载时跳过，
    // 交给随后的 HELLO / STATUS_UPDATE / 心跳链路触发。
    if (bar) maybeAutoClaimHiddenLeader();
  }
  // 加载期被刻意跳过的待机遮罩渲染，在这里按真实主控状态补一次，
  // 保证就绪后立刻呈现「主控 / 静默待机」正确布局。
  // 显式接管窗口内绝不挂遮罩：直接抢主控，避免「刚打开就闪一下静默待机」。
  if (!shouldSkipStandbyOverlay()) {
    bar?.setStandby(!isLeader, { deferred: leaderDeferred });
  }
  maybeRunExplicitTakeover('page_ready');
  refreshLayerBadge();
  sendTrace('page_ready', { reason, isLeader });
  void autoOpenBoundChatIfWelcome();
}

/**
 * 清理 `#chat` 内残留的 `.welcomePanel`（欢迎页与聊天楼层叠加的唯一兜底）。
 *
 * 冷启动竞态：早期 `dom_ready` 抢跑打开聊天后，ST 真正的初始化才把欢迎页插回
 * `#chat` 顶部，DOM 于是出现 `welcomePanel | mes last_mes`。只要当前确实已打开
 * 聊天，这些残留面板就必须逐个摘除；未打开聊天时**绝不**清理（欢迎页才是正常态）。
 *
 * @returns 实际摘除的面板数量（0 表示无需清理）。
 *
 * 注：本文件是 SillyTavern 扩展入口，保持零 export（与既有约定一致）；
 * 该函数无需导出，单测通过源码沙箱直接执行真实函数体。
 */
function cleanupStrayWelcomePanelIfChatOpen(): number {
  try {
    if (!hasOpenChat(getContext())) return 0;
    const doc = typeof document !== 'undefined' ? document : null;
    const chat = doc?.getElementById?.('chat') ?? null;
    if (!chat) return 0;
    const strays = Array.from(
      new Set([
        ...Array.from(chat.querySelectorAll<HTMLElement>('.welcomePanel')),
        ...Array.from(doc!.querySelectorAll<HTMLElement>('#chat > .welcomePanel')),
      ]),
    );
    let removed = 0;
    for (const stray of strays) {
      try {
        stray.remove();
        removed += 1;
      } catch {
        // 单个节点摘除失败绝不影响其余残留清理。
      }
    }
    if (removed > 0) sendTrace('welcome_panel_cleaned', { removed });
    return removed;
  } catch {
    return 0;
  }
}

/**
 * 温和补查残留欢迎页：仅当仍打开着聊天时才清理，异常一律吞掉。
 */
function scheduleStrayWelcomePanelCleanup(): void {
  cleanupStrayWelcomePanelIfChatOpen();
  for (const delayMs of [150, 600]) {
    try {
      window.setTimeout(() => {
        try {
          if (!hasOpenChat(getContext())) return;
          cleanupStrayWelcomePanelIfChatOpen();
        } catch {
          // 补查失败绝不影响聊天主链路。
        }
      }, delayMs);
    } catch {
      // 定时器不可用时保持首次即时清理的结果。
    }
  }
}

/**
 * Step 4：新对话的 Aux Pane 上线即为主控且停在欢迎页时，自动打开当前对话已绑定的角色聊天
 * （不依赖 SillyTavern 全局「自动加载上次聊天」设置，且同一绑定组合仅触发一次）。
 */
async function autoOpenBoundChatIfWelcome(): Promise<void> {
  // 冷启动竞态闸门：`pageReady` 会被早期 `dom_ready` 提前置真，此时抢跑打开聊天，
  // ST 随后又把欢迎页插回 `#chat` 顶部，现场就会出现「欢迎页与聊天楼层叠加」。
  // 因此必须再等酒馆真实 `APP_READY`（或兜底超时）才允许自动打开。
  //
  // 暂停态放行（冷启动 binding mismatch）：酒馆停在欢迎页时服务端会把本会话判成
  // `mismatchPaused`，`appEnabled` 随之变成 `false`。此时若仍要求 `appEnabled`
  // 放行，页面就会永久停在欢迎页——**恰恰需要先把绑定的角色聊天打开，服务端才会
  // 下发 `binding mismatch resume` 恢复桥接**。故桥接仍在相关态
  // （`appEnabled` / `pausedByMismatch` / `switchingLeft`）即放行；
  // 用户显式手动关闭（无任何暂停态，纯 OFF）时保持既有策略，绝不强开。
  const bridgeStillRelevant =
    appEnabled || pausedByMismatch === true || switchingLeft === true;
  if (!isLeader || !pageReady || !stAppReadyEmitted || !bridgeStillRelevant) return;
  const targetChar = String(boundCharacterName ?? '').trim();
  const targetChat = String(boundChatId ?? '').trim();
  if (!targetChar) return;
  const context = getContext() as Record<string, any> | null;
  if (!context || hasOpenChat(context)) return;

  const cid = currentUiConversationId();
  const key = `${cid}|${targetChar}|${targetChat}`;
  if (autoOpenedBoundChatKey === key) return;

  try {
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const charIndex = characters.findIndex(
      (item: any) => String(item?.name ?? '').trim() === targetChar,
    );
    // 冷启动 `dom_ready` 常早于 `characters` 加载完成：此时绝不能提前写死幂等键，
    // 否则后续 `APP_READY` / `STATUS_UPDATE` 再也无法自动打开绑定角色。
    if (charIndex < 0 || typeof context.selectCharacterById !== 'function') return;
    // 确认可以真正执行后才落键（紧邻调用之前），保证同一绑定组合仅自动打开一次。
    autoOpenedBoundChatKey = key;
    sendTrace('auto_open_bound_chat', {
      cid: shortId(cid),
      hasChatId: Boolean(targetChat),
    });
    await context.selectCharacterById(charIndex);
    if (targetChat) {
      const afterCtx = getContext() as Record<string, any> | null;
      const openedChatId = afterCtx ? currentChatId(afterCtx) : '';
      const normalizedTarget = targetChat.replace(/\.jsonl$/i, '');
      const normalizedOpened = openedChatId.replace(/\.jsonl$/i, '');
      if (
        normalizedTarget &&
        normalizedOpened !== normalizedTarget &&
        typeof afterCtx?.openCharacterChat === 'function'
      ) {
        await afterCtx.openCharacterChat(normalizedTarget);
      }
    }
    // 双保险：打开完成后立即摘除 ST 冷启动随后插回的残留欢迎页，
    // 并在 150ms / 600ms 各温和补查一次，彻底杜绝任何异步插入残留。
    scheduleStrayWelcomePanelCleanup();
  } catch {
    // 自动打开失败时回滚幂等键，允许随后的 APP_READY / STATUS_UPDATE 再次重试；
    // 用户仍可手动点开角色。
    autoOpenedBoundChatKey = '';
    // 打开过程虽失败，但聊天可能已部分切换：照样温和补查一次残留欢迎页。
    scheduleStrayWelcomePanelCleanup();
  }
}

/**
 * 待机陈旧评估（Step 14-Fix3 / 14-Fix8）。
 *
 * Step 14-Fix8：判定完全交给 {@link standbyStaleTracker}——只有「另一个
 * clientId 实际持有过主控」才置位 `staleInStandby`。单标签页切后台导致
 * 心跳被节流、租约过期、主控被清空后重新夺回，一律视为**无外部修改**，
 * 既不置位也不触发重载，安静恢复主控。
 *
 * 加载页阶段（`pageReady === false`）绝不评估。
 */
function evaluateStandbyStaleness(): void {
  if (!pageReady) return;
  if (staleInStandby) return;
  // 判定器已由每次 leader 快照喂入；这里只做「拉取结论 + 落标记」，
  // 绝不重复重绘（待机遮罩由 `applyLeaderState()` 负责）。
  if (!standbyStaleTracker.shouldReloadOnResume()) return;
  staleInStandby = true;
  sendTrace('standby_stale_marked', {
    reason: standbyStaleTracker.getStaleReason() || '(none)',
  });
}

/**
 * 把任意服务端 leader 快照喂给判定器（Step 14-Fix8）。
 *
 * 心跳响应 / SSE / claim 响应 / `HELLO` / `/ui/config` 全部经此收口，
 * 保证「是否曾有其它 clientId 上台」的证据不会因为响应通道不同而丢失。
 */
function observeLeaderSnapshot(source: unknown): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  const raw = source as Record<string, unknown>;
  const hasLeaderField =
    typeof raw.leaderClientId === 'string' ||
    typeof raw.isLeader === 'boolean' ||
    typeof raw.leaderRevision === 'number' ||
    typeof raw.leaderExternalRevision === 'number';
  if (!hasLeaderField) return;
  const observation: LeaderObservation = {
    leaderClientId: raw.leaderClientId,
    isLeader: raw.isLeader,
    leaderKnown: true,
    leaderRevision: raw.leaderRevision,
    leaderExternalRevision: raw.leaderExternalRevision,
    leaderExternalClientId: raw.leaderExternalClientId,
  };
  standbyStaleTracker.observe(observation);
  evaluateStandbyStaleness();
}

/**
 * 页面就绪探测：ST 已可见且加载页已消失 / `readyState === 'complete'`。
 *
 * APP_READY 是主信号；这里作为立即就绪的补充判定，避免明显的已完成页面
 * 还要空等兜底定时器。
 */
function isPageDomReady(): boolean {
  try {
    if (document.readyState !== 'complete') return false;
  } catch {
    return false;
  }
  try {
    const preloader = document.querySelector('#preloader');
    if (!preloader) return true;
    if ((preloader as HTMLElement).hidden === true) return true;
    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(preloader as Element);
      if (style?.display === 'none' || style?.visibility === 'hidden') return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** 加载就绪定时器是否已安装（APP_READY 可在拿到 context 后二次补挂）。 */
let pageReadyTimersInstalled = false;

/**
 * 标记酒馆前端真正就绪（`APP_READY` 事件 / 兜底超时两条路径的唯一入口）。
 *
 * `dom_ready` 阶段**绝不**调用本函数：那时酒馆仍在装配角色列表与聊天区，
 * 提前自动打开绑定聊天会把欢迎页与聊天楼层叠在一起。
 */
function markStAppReadyEmitted(reason: string): void {
  stAppReadyEmitted = true;
  sendTrace('st_app_ready', { reason });
  // 标记落地后再补调一次自动打开：`markPageReady` 可能在 `dom_ready` 时已提前返回。
  void autoOpenBoundChatIfWelcome();
}

/** 安装加载就绪监听：APP_READY / DOM 轮询探测 / 10s 兜底三路收口。 */
function installPageReadyGate(context: SillyTavernContext | null): void {
  const mark = (reason: string): void => markPageReady(reason);
  try {
    const source = context?.eventSource;
    const appReady = context?.eventTypes?.APP_READY;
    if (source && appReady) {
      source.on(appReady, () => {
        mark('app_ready');
        // 只有真实 `APP_READY` 才放行自动打开绑定聊天：此时角色列表与聊天区才装配完，
        // 绝不像 `dom_ready` 那样抢跑，否则欢迎页会被 ST 随后插回 `#chat` 顶部造成叠加。
        markStAppReadyEmitted('app_ready');
        // 双保险：即使 `markPageReady` 已由 dom_ready 提前置真并早退，
        // 真正的 `APP_READY` 落地后也必须再调度一次自动打开。
        void autoOpenBoundChatIfWelcome();
      });
    }
  } catch {
    // 事件源不可用时依赖 DOM 探测与兜底定时器。
  }
  if (pageReadyTimersInstalled) return;
  pageReadyTimersInstalled = true;

  // 短延迟轮询：ST 已可见且 `#preloader` 已消失 / 不可见即可提前就绪，
  // 不必空等 10s 兜底；一旦就绪立即停止轮询。
  const pollStartedAt = Date.now();
  const poll = (): void => {
    if (pageReady) return;
    if (Date.now() - pollStartedAt >= PAGE_READY_FALLBACK_MS) return;
    if (isDocumentVisible() && isPageDomReady()) {
      mark('dom_ready');
      return;
    }
    try {
      window.setTimeout(poll, 250);
    } catch {
      // 忽略。
    }
  };
  try {
    window.setTimeout(poll, 0);
    window.setTimeout(() => {
      mark('fallback_timeout');
      // 兜底超时说明 ST 的 `APP_READY` 迟迟未到（或早已派发过而我们接入太晚）：
      // 此时也必须放行自动打开，绝不让用户永久停在欢迎页。
      markStAppReadyEmitted('fallback_timeout');
    }, PAGE_READY_FALLBACK_MS);
  } catch {
    // 定时器不可用：直接按当前 DOM 判定，避免永久停在加载门禁。
    if (isDocumentVisible() && isPageDomReady()) mark('dom_ready');
    else mark('fallback_timeout');
    // 无定时器可依赖：同步放行一次，绝不让自动打开永久卡在门禁里。
    stAppReadyEmitted = true;
    sendTrace('st_app_ready', { reason: 'fallback_timeout' });
  }
}

/**
 * 应用主控状态（Step 14-Fix / 14-Fix2 / 14-Fix3）。
 *
 * - 非主控：只渲染「桥接 · 静默」，绝不 activate / restore / toast；
 * - `pageReady` 之前绝不标记 `staleInStandby`：新页内存刚从磁盘读出；
 * - 就绪后仅在「曾做主控后被降级」或「持续待机超过阈值」时标记陈旧；
 * - 切回主控：若服务端已开启桥接，静默补齐 Profile 与连接；
 * - 失焦 / 分屏：绝不在 blur 时主动放弃主控。
 */
function applyLeaderState(state: UiLeaderState): void {
  if (!state || typeof state !== 'object') return;

  const previousLeaderId = leaderClientId;
  const wasLeader = isLeader;
  leaderClientId = String(state.leaderClientId ?? '').trim();
  // BridgeClient 已按 `!leaderClientId || leaderClientId === myClientId`
  // 计算好 isLeader；显式 isLeader 也在这里被严格采信。
  isLeader = state.isLeader === true;
  leaderDeferred = state.leaderDeferred === true;
  leaderVisible =
    typeof state.leaderVisible === 'boolean' ? state.leaderVisible : undefined;

  // Step 14-Fix8：陈旧判定只认「确有另一个 clientId 持有过主控」。
  // 加载页阶段拿到主控 / 待机都只是启动过程，绝不标记陈旧；就绪后单标签页
  // 切后台被节流、租约过期、主控被清空再重新夺回，同样一律不标记——否则
  // 就会出现「无其它客户端接管却被 location.reload() 刷掉」的假故障。
  if (isLeader) {
    standbySinceMs = 0;
    if (pageReady) everBeenLeader = true;
  } else if (standbySinceMs === 0) {
    // 仅保留诊断用途的待机起点，绝不参与陈旧 / 重载决策。
    standbySinceMs = Date.now();
  }
  observeLeaderSnapshot({
    leaderClientId,
    isLeader,
    leaderKnown: true,
    leaderRevision: (state as { leaderRevision?: unknown }).leaderRevision,
    leaderExternalRevision: (state as { leaderExternalRevision?: unknown })
      .leaderExternalRevision,
    leaderExternalClientId: (state as { leaderExternalClientId?: unknown })
      .leaderExternalClientId,
  });
  evaluateStandbyStaleness();

  // 加载页阶段绝不挂待机遮罩：避免在 ST preloader 之上叠加自己的遮罩
  // 造成"卡在加载页"的错觉；就绪后由 `markPageReady()` 统一重绘。
  // 显式接管窗口内同样绝不挂遮罩（避免「刚打开就闪一下静默待机」）。
  if (pageReady) {
    const skipStandbyOverlay = shouldSkipStandbyOverlay();
    if (!skipStandbyOverlay) bar?.setStandby(!isLeader);
    // 服务端延后接管（原主控仍在等 AGY 回复）时，遮罩追加等待提示。
    if (!isLeader && leaderDeferred && !skipStandbyOverlay) {
      bar?.setStandby(true, { deferred: true });
    }
  }
  refreshLayerBadge();
  syncHeartbeatInterval();

  // Step 14-Fix6：主控状态快照里的 `leaderVisible` 仅用于状态观察
  // （承载主控可见性诊断 / 日志），不再驱动自动抢权决策。
  if (leaderClientId !== previousLeaderId) {
    sendTrace('leader_state', {
      leaderId: shortId(leaderClientId) || '(none)',
      isLeader,
      deferred: leaderDeferred,
      leaderVisible: leaderVisible === true,
    });
  }

  if (wasLeader === isLeader) {
    // 显式接管（`agy_takeover=1`）优先级最高：只要仍未主控就立刻抢主控，
    // 绝不等「服务端确无存活主控」这个更严格的条件。
    maybeRunExplicitTakeover('leader_state');
    // Step 14-Fix6：主控存活期间（含后台隐藏 `visible=false`）绝不丢权。
    // 自动申请只在服务端**确无存活主控**（`leaderClientId === ''`）时发起，
    // 绝不因为 `leaderVisible === false` 就去抢权。
    if (!isLeader && leaderClientId === '') {
      maybeAutoClaimHiddenLeader();
    }
    return;
  }

  if (!isLeader) {
    // 显式接管窗口内：先抢主控，绝不进入「取消配置切换」的静默流程。
    maybeRunExplicitTakeover('leader_state_changed');
    // 进入静默待机：取消所有等待中的配置切换，后台页面绝不偷偷改 API。
    pendingRestoreAfterTurn = false;
    pendingRestoreExplicit = false;
    pendingActivationAfterIdle = false;
    sendTrace('leader_suspend');
    refreshProfileLabel();
    // Step 14-Fix6：自动接管仅在服务端无存活主控时允许，
    // 且必须页面就绪（避免加载期互相抢权）。
    if (pageReady && leaderClientId === '') {
      maybeAutoClaimHiddenLeader();
    }
    return;
  }

  sendTrace('leader_resume');
  // Step 14-Fix8：唯一允许重载的前提是「确有另一个 clientId 持有过主控」。
  // 单标签页切后台被节流导致租约过期、服务端清空主控后本页切回前台重新
  // 夺回主控时，这里必须静默恢复主控：不置 staleInStandby、不重载页面。
  const needsTakeoverReload = standbyStaleTracker.shouldReloadOnResume();
  if (needsTakeoverReload) {
    staleInStandby = true;
  } else {
    staleInStandby = false;
    sendTrace('leader_resume_quiet', {
      reason: standbyStaleTracker.getStaleReason() || 'no_external_leader',
    });
    // Step 14-Fix9：零刷新恢复主控时立即回放待机期间被冻结的设置落盘，
    // 确保用户刚确认的 preset regex / accountStorage 不丢失。
    replayPendingSettingsSaveOnQuietResume();
  }
  if (needsTakeoverReload) {
    // 曾静默的页面拿到主控后必须先重载刷新磁盘状态；
    // 在重载完成前绝不恢复 Connection Profile 生命周期（避免旧内存写盘）。
    sendTrace('leader_resume_reload');
    if (reloadForTakeover()) {
      refreshProfileLabel();
      return;
    }
    // 防环闸门放弃重载：在清理 stale 标记后继续正常恢复流程，
    // 同样要把待机期间缓存的设置落盘补回去（否则确认仍会丢失）。
    replayPendingSettingsSaveOnQuietResume();
  }
  if (appEnabled && !isBridgeAlreadyReadyLocally()) {
    void ensureAutoBoundAndConnected({ silent: true });
  } else {
    refreshProfileLabel();
  }
  // Step 17：重新拿到主控（或刚上线）时补同步一次已有草稿，
  // 让「先点选项、后开启桥接」的次序也能正常 `!go` 接力。
  if (appEnabled) {
    window.setTimeout(() => syncExistingCardActionToServer(), 0);
  }
}

/**
 * 自动接管（Step 14-Fix2 / 14-Fix3 / 14-Fix6）。
 *
 * 严格仅在服务端**没有存活主控**（`leaderClientId === ''`）时才发起自动申请。
 * Step 14-Fix6 方案 2：主控在线期间即使切到后台（`leaderVisible === false`）
 * 也绝不丢权——隐藏不等于掉线，自动接管绝不再以「原主控隐藏」为触发条件。
 * 请求仍固定携带 `onlyIfLeaderHidden: true`，服务端会二次校验存活主控并拒绝。
 */
function maybeAutoClaimHiddenLeader(): void {
  if (!pageReady || !isDocumentVisible()) return;
  if (isLeader) return;
  // 仍有存活主控（无论可见还是后台隐藏）：安静待机，绝不抢权。
  if (leaderClientId !== '') return;
  const now = Date.now();
  if (now - lastAutoClaimAt < LEADER_CLAIM_THROTTLE_MS) return;
  lastAutoClaimAt = now;
  requestLeaderClaim({ onlyIfLeaderHidden: true });
}

/**
 * 前台接管（Step 14-Fix / 14-Fix2 / 14-Fix3 / 14-Fix6）。
 *
 * - 自动接管：`onlyIfLeaderHidden: true`，仅在无存活主控时允许，服务端仍会
 *   二次校验存活主控（可见或隐藏均拒绝），本页维持静默待机遮罩；
 * - 显式接管：`force: true` + `onlyIfLeaderHidden: false`，用户点击
 *   「接管本页」/「点击刷新并接管到本页」时无条件申请；
 * - 接管成功且本页曾静默：重载页面拉取磁盘最新状态，并用
 *   `agy_tavern_reclaim_ts` / `agy_tavern_last_reload_ts` 防死循环。
 * - 绝不监听 blur：5:5 分屏点击 AGY 输入框会让酒馆失焦，失焦不代表放弃主控。
 */
function requestLeaderClaim(options: {
  force?: boolean;
  notify?: boolean;
  onlyIfLeaderHidden?: boolean;
} = {}): void {
  if (leaderClaimInFlight) return;
  const now = Date.now();
  const explicit = options.force === true;
  if (!explicit) {
    // Step 14-Fix3：加载页 / 隐藏页一律不自动抢权。
    // Step 14-Fix6：存在存活主控（无论可见或后台隐藏）时绝不自动申请。
    if (!pageReady || !isPageVisible() || isLeader) return;
    if (leaderClientId !== '') return;
    if (now - lastLeaderClaimAt < LEADER_CLAIM_THROTTLE_MS) return;
  }
  lastLeaderClaimAt = now;
  // Step 14-Fix3：自动接管一律携带 `onlyIfLeaderHidden: true`；
  // 只有用户显式点击「接管本页」才允许 `onlyIfLeaderHidden: false`。
  const onlyIfLeaderHidden = explicit
    ? options.onlyIfLeaderHidden === true
    : true;
  sendTrace('claim_leader_requested', {
    force: explicit,
    onlyIfLeaderHidden,
  });

  const task = client
    .claimLeader({
      clientId,
      conversationId: currentUiConversationId() || undefined,
      visible: isPageVisible(),
      onlyIfLeaderHidden,
    })
    .then((response) => {
      if (response?.ok === false) {
        if (options.notify) toast('warning', '当前页面暂无法接管主控');
        return;
      }
      if (response?.isLeader === true && response?.deferred !== true) {
        if (options.notify) toast('success', '已接管本页主控');
        // Step 14-Fix2：曾进入静默态的页面必须重载刷新磁盘最新状态，
        // 否则会拿过期内存覆盖其它页面刚写入的配置与聊天。
        // `applyLeaderState` 已可能先一步发起重载，这里只做兜底。
        // Step 14-Fix3：`reloadForTakeover()` 入口自带 `pageReady` 与防环闸门。
        // Step 14-Fix8：claim 响应已由 client.claimLeader 内部喂给 leader
        // 状态机；这里**不再二次喂入**，避免「刚夺回主控」的观测把
        // 「其它 clientId 曾上台」的证据提前消化掉（重载决策由既有判定器
        // 结论 staleInStandby 给出）。仅当确有外部接管时才重载，
        // 否则静默恢复主控。
        if (reloadingForTakeover) return;
        if (
          staleInStandby ||
          standbyStaleTracker.shouldReloadOnResume()
        ) {
          staleInStandby = true;
          // 重载成功会直接刷新页面；被防环闸门拒绝时继续静默恢复，
          // 必须把待机期间缓存的设置落盘补回去。
          if (!reloadForTakeover()) {
            staleInStandby = false;
            replayPendingSettingsSaveOnQuietResume();
          }
        } else {
          staleInStandby = false;
          bar?.setStandby(false, { deferred: false });
          replayPendingSettingsSaveOnQuietResume();
        }
        return;
      }
      if (response?.deferred === true || response?.leaderDeferred === true) {
        leaderDeferred = true;
        bar?.setStandby(!isLeader, { deferred: true });
        if (options.notify) toast('info', '当前页面正在生成，主控切换已延后');
        return;
      }
      if (response?.reason === 'leader_visible' || response?.reason === 'leader_alive') {
        // 自动接管被拒：原主控仍存活（可见或后台隐藏），安静维持静默待机遮罩。
        // Step 14-Fix6：`leader_alive` 表示主控在线但隐藏，同样绝不抢权。
        sendTrace('claim_leader_kept_standby', { reason: response.reason });
        return;
      }
      if (options.notify) {
        toast('warning', '主控切换未生效，请稍后重试');
      }
    })
    .catch(() => {
      // 旧服务端没有 /ui/claim-leader 时静默忽略，绝不打扰用户。
      sendTrace('claim_leader_failed');
      if (options.notify) toast('warning', '无法连接 Bridge 服务');
    })
    .finally(() => {
      if (leaderClaimInFlight === task) leaderClaimInFlight = null;
    });

  leaderClaimInFlight = task;
}

/**
 * 重载后的首轮显式锁定主控（Step 14-Fix2 / 14-Fix3）。
 *
 * 启动时若消费到 `agy_tavern_reclaim_ts`（≤8s），说明本页是接管重载后
 * 的新页：立即申请一次自动主控（无存活主控时才成功），避免与旧页互相抢权
 * 形成「重载 → 又静默 → 又重载」的死循环。
 *
 * Step 14-Fix3 加固：
 * 1. 页面已不可见时直接放弃 reclaim，绝不替隐藏页抢权；
 * 2. 复用 `requestLeaderClaim()` 的并发保护（同一时刻只有一个 claim）；
 * 3. 因复用同一 `clientId` + 服务端 `reloadHold`，服务端主控仍是自己时
 *    平滑恢复；主控真正关闭 / 断线（无存活主控）时 `onlyIfLeaderHidden: true`
 *    顺利接管；Step 14-Fix6：原主控仅隐藏但仍存活时服务端拒绝，保持待机；
 *    用户在重载期间已在其它可见页接管时尊重现状，保持待机绝不反踢；
 * 4. 成功 / 拒绝 / 5s 超时异常，`finally` 必定清 `reloadingForTakeover`。
 */
function claimLeaderAfterReclaim(): void {
  if (!isPageVisible()) {
    reloadingForTakeover = false;
    staleInStandby = false;
    standbyStaleTracker.clear();
    sendTrace('reclaim_leader_skipped', { reason: 'page_hidden' });
    return;
  }
  if (leaderClaimInFlight) {
    // 已有 claim 在飞行：共用同一并发保护，绝不覆盖原任务；
    // 但必须在它结束后解除重载冻结，避免 `reloadingForTakeover` 永久滞留。
    const pending = leaderClaimInFlight;
    void pending.finally(() => {
      reloadingForTakeover = false;
    });
    sendTrace('reclaim_leader_joined_inflight');
    return;
  }
  sendTrace('reclaim_leader_claimed');

  const task = client
    .claimLeader({
      clientId,
      conversationId: currentUiConversationId() || undefined,
      visible: true,
      onlyIfLeaderHidden: true,
    })
    .then((response) => {
      if (response?.isLeader === true && response?.deferred !== true) {
        // 新页已拿到主控：本页内存刚从磁盘读出（重载后新页），
        // 清理陈旧标记并解除重载冻结。
        staleInStandby = false;
        standbyStaleTracker.clear();
        bar?.setStandby(false, { deferred: false });
        return;
      }
      // 未能立即拿到主控（例如原主控正在生成）：保持静默待机，等待其完成。
      if (response?.deferred === true || response?.leaderDeferred === true) {
        leaderDeferred = true;
        bar?.setStandby(!isLeader, { deferred: true });
        return;
      }
      // 尊重仍存活的当前主控（可见或后台隐藏），绝不反踢。
      if (response?.reason === 'leader_visible' || response?.reason === 'leader_alive') {
        sendTrace('reclaim_leader_kept_standby', { reason: response.reason });
      }
    })
    .catch(() => {
      // 旧服务端没有 /ui/claim-leader / 超时：解除冻结，绝不锁死只读态。
      sendTrace('reclaim_leader_failed');
    })
    .finally(() => {
      // 无论成功、拒绝还是 5s 超时异常，必定清理重载冻结。
      reloadingForTakeover = false;
      if (leaderClaimInFlight === task) leaderClaimInFlight = null;
    });
  leaderClaimInFlight = task;
}

function installLeaderClaimTriggers(): void {
  try {
    const handler = (event?: Event): void => {
      // Step 14-Fix3：加载页 / 隐藏页绝不允许自动抢权；
      // Step 14-Fix6：自动申请严格仅当服务端**无存活主控**（`leaderClientId === ''`），
      // 绝不再因原主控后台隐藏（`leaderVisible === false`）而抢权。
      if (!pageReady || !isPageVisible()) return;
      // Step 14-Fix2：取消全局 focus 自动抢权。
      // 5:5 分屏下原主控仍可见，点击酒馆不能让静默页抢走主控
      // （用户须点遮罩主按钮显式接管）。
      if (isLeader || leaderClientId !== '') return;
      const target = event?.target;
      if (
        typeof Element !== 'undefined' &&
        target instanceof Element &&
        target.closest('[data-agy-action="claim"]')
      ) {
        // 按钮 click 自身会带 notify 语义，避免 pointerdown 抢先发起静默 claim。
        return;
      }
      requestLeaderClaim({ onlyIfLeaderHidden: true });
    };
    window.addEventListener('focus', handler);
    window.addEventListener('pointerdown', handler, true);
    window.addEventListener('keydown', handler, true);
  } catch {
    // 非浏览器环境 / 受限 WebView：忽略，主控仍可由按钮显式接管。
  }
}

/** 判断 postMessage 来源是否属于受信任的本机插件壳页。 */
function isTrustedLauncherOrigin(origin: string): boolean {
  if (!origin || origin === 'null') return true;
  return (
    origin.startsWith('plugin://') ||
    origin.startsWith('http://127.0.0.1:') ||
    origin.startsWith('http://localhost:')
  );
}

/**
 * 监听插件壳页顶部工具条发来的「刷新」指令，带主控租约平滑重载。
 *
 * 仅响应直属 `window.parent` 发来的回环/插件源消息；若当前页是主控，
 * 先短超时向服务端声明 `reloading + reloadHoldMs` 再 `location.reload()`，
 * 避免手动点刷新时意外丢失主控权。
 */
function installLauncherReloadListener(): void {
  try {
    if (window.parent === window) return;
    let manualReloadInFlight = false;
    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      if (!isTrustedLauncherOrigin(event.origin)) return;
      const data = event.data as { type?: unknown } | null | undefined;
      if (!data || data.type !== 'agy-launcher-reload') return;
      try {
        window.parent.postMessage({ type: 'agy-launcher-reload-ack' }, '*');
      } catch {
        // 回执失败不影响继续重载。
      }
      if (manualReloadInFlight) return;
      manualReloadInFlight = true;
      const doReload = (): void => {
        try {
          window.location.reload();
        } catch {
          manualReloadInFlight = false;
        }
      };
      if (!isLeader) {
        doReload();
        return;
      }
      const now = Date.now();
      writeSessionValue(RECLAIM_STORAGE_KEY, String(now));
      writeSessionValue(LAST_RELOAD_STORAGE_KEY, String(now));
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        doReload();
      };
      const timer = window.setTimeout(finish, 300);
      void client
        .claimLeader(
          {
            clientId,
            conversationId: currentUiConversationId() || undefined,
            visible: isPageVisible(),
            onlyIfLeaderHidden: true,
            reloading: true,
            reloadHoldMs: RELOAD_HOLD_MS,
          },
          { timeoutMs: 280 },
        )
        .catch(() => {
          // 租约声明失败绝不阻塞用户主动刷新。
        })
        .finally(() => {
          window.clearTimeout(timer);
          finish();
        });
    });
  } catch {
    // 非浏览器环境忽略。
  }
}

/**
 * 回合结束 / 生成结束后，执行被安全延后的配置切换（Step 16 收敛）。
 *
 * 关键契约：**只有用户显式点击「还原原 API」** 才允许延后还原；任何自动
 * 路径（服务端 `enabled=false` 广播、关闭桥接开关、切换 AGY 会话）留下的
 * 非显式还原意图，一律在回合结束时直接丢弃，绝不把酒馆 API 切回旧配置。
 */
function flushPendingConnectionSwitch(): void {
  if (!isLeader || isTurnInProgress()) return;

  if (pendingRestoreAfterTurn) {
    const explicit = pendingRestoreExplicit;
    pendingRestoreAfterTurn = false;
    pendingRestoreExplicit = false;
    // 非显式（自动）还原意图：安静丢弃，绝不自动切回旧 API / 旧 Profile。
    // 暂停 / leaving 过渡窗同理——还原只能由用户显式点击触发。
    if (!explicit) {
      sendTrace('restore_skipped', {
        reason: pausedByMismatch
          ? 'paused_by_mismatch'
          : switchingLeft
            ? 'switching_left'
            : 'auto_restore_disabled',
      });
      return;
    }
    void scheduleRestoreUserConnection({ explicit: true });
    return;
  }

  if (pausedByMismatch || switchingLeft) return;
  if (pendingActivationAfterIdle) {
    pendingActivationAfterIdle = false;
    void ensureAutoBoundAndConnected({ silent: true });
  }
}

/**
 * 应用开关状态，并只在「明确的 OFF -> ON / ON -> OFF」时驱动连接配置生命周期。
 *
 * 首次观测（`lastKnownEnabled === null`）只记录，不切换任何 API 配置；
 * 启动时若服务端就是开启态，由 `syncBridgeConnectionOnStartup()` 单独接管。
 *
 * Step 16 契约（用户明确要求）：**ON -> OFF 的任何自动路径都绝不再还原旧 API**。
 * - 收到服务端 `enabled=false` / `pausedByMismatch` 广播、切换 AGY 会话、
 *   关闭桥接开关：只更新开关 / 状态条显示，酒馆 Connection Profile 原地不动，
 *   绝不反复切换 Profile（不会清空 Available Models、不触发 PRESET_CHANGED 弹窗）；
 * - 只有用户显式点击「还原原 API」按钮（`onRestoreApi()`）才真正还原；
 * - OFF -> ON 仍保留自动切入 `AGY Tavern Bridge` Profile 的便捷能力。
 *
 * `source === 'local'` 仅表示「用户在本页点了关闭桥接开关」，同样不触发还原。
 */
function applyEnabledState(
  enabled: boolean,
  source: 'remote' | 'local' = 'remote',
): void {
  const previous = lastKnownEnabled;
  appEnabled = enabled;
  lastKnownEnabled = enabled;
  bar?.setEnabled(enabled);
  if (!enabled) {
    setPhase('off');
  } else {
    setPhase(generating ? 'waiting' : 'ready');
  }
  // 展示收口：`refreshLayerBadge()` 内部同步「✨ 换新会话」的显隐，
  // 因此开关一变（含 OFF -> ON / ON -> OFF）按钮立刻跟随。
  refreshLayerBadge();

  if (previous === null || previous === enabled) return;

  // 静默待机：只更新展示，绝不在后台切换 / 还原用户配置。
  if (!isLeader) {
    sendTrace('lifecycle_skipped_standby', { enabled });
    return;
  }

  if (!previous && enabled) {
    // OFF -> ON：最新状态覆盖旧的还原意图，避免回合结束后先还原再激活。
    pendingRestoreAfterTurn = false;
    pendingRestoreExplicit = false;
    // OFF -> ON：自动切入 AGY Connection Profile 并连接。
    if (connectionSwitchDeferredReason()) {
      pendingActivationAfterIdle = true;
      sendTrace('activate_deferred', { reason: connectionSwitchDeferredReason() });
      return;
    }
    void ensureAutoBoundAndConnected({ silent: true });
  } else if (previous && !enabled) {
    // 最新状态覆盖旧的激活意图与自动还原意图，避免回合结束后反向切换配置。
    pendingActivationAfterIdle = false;
    pendingRestoreAfterTurn = false;
    pendingRestoreExplicit = false;
    // Step 16 关键契约：ON -> OFF **绝不自动还原旧 API / 旧 Connection Profile**。
    // 无论是服务端 `enabled=false` / `pausedByMismatch` 广播、切换 AGY 会话，
    // 还是用户关闭桥接开关，酒馆 API 配置都安静地停在原地：
    // - 不会把酒馆切回 `catiecli` 等旧 Profile；
    // - 不会触发 `strict` 后处理静默覆写 `None`、清空 Available Models；
    // - 不会反复触发「预设有正则，请刷新」弹窗。
    // 只有用户显式点击「还原原 API」（`onRestoreApi()`）才会真正还原。
    sendTrace('restore_skipped', {
      reason: 'auto_restore_disabled',
      source,
    });
    refreshProfileLabel();
  }
}

/**
 * 三段毫秒打点：SSE 收包延迟 / DOM 完成耗时 / 下一合成帧耗时（Step 13B-PaintTrace）。
 *
 * rAF 在 Edge 失焦窗口可能被长时间挂起；超过 1200ms 未回调时先发一条
 * `status_paint_slow_raf`（`rafPending: true`），等真正的合成帧回来再补
 * 标准 `status_paint`，确保后台节流也能立即定位瓶颈。
 */
function traceStatusPaint(snapshot: {
  enabled: boolean;
  cid: string;
  paused: boolean;
  binding: string;
  recvLagMs: number;
  domMs: number;
  receivedAt: number;
}): void {
  const detail = {
    enabled: snapshot.enabled,
    cid: shortId(snapshot.cid),
    paused: snapshot.paused,
    binding: snapshot.binding,
    recvLagMs: snapshot.recvLagMs,
    domMs: snapshot.domMs,
  };

  let slowRafTimer: number | null = null;
  window.requestAnimationFrame(() => {
    if (slowRafTimer !== null) {
      window.clearTimeout(slowRafTimer);
      slowRafTimer = null;
    }
    sendTrace('status_paint', {
      ...detail,
      rafMs: Math.max(0, Date.now() - snapshot.receivedAt),
    });
  });
  slowRafTimer = window.setTimeout(() => {
    slowRafTimer = null;
    sendTrace('status_paint_slow_raf', {
      ...detail,
      rafMs: Math.max(0, Date.now() - snapshot.receivedAt),
      rafPending: true,
    });
  }, 1_200);
}

/* ------------------------------------------------------------------ *
 * 设置绑定
 * ------------------------------------------------------------------ */

/** 容错读取 Worker B 的 Connection Profile 状态（并行开发期间绝不阻断主链路）。 */
function getBridgeProfileStatusSafe() {
  try {
    return getBridgeProfileStatus();
  } catch {
    return {
      hasConnectionManager: false,
      bridgeProfileId: null,
      isBridgeProfileActive: false,
      previousProfileId: null,
      previousProfileName: null,
      canRestore: false,
    };
  }
}

/** 刷新展开面板底部的连接配置显示与「还原原 API」可用性。 */
function refreshProfileLabel(): void {
  if (!bar) return;
  const status = getBridgeProfileStatusSafe();
  const label = status.isBridgeProfileActive
    ? '连接：AGY Tavern Bridge'
    : `连接：${status.previousProfileName || '用户原配置'}`;
  bar.setProfileLabel(label, status.canRestore);
}

/** 从 Bridge 配置载荷构造带 Secret ID 的绑定对象。 */
function createConnectionBinding(source: {
  bridgeV1Url: string;
  bridgeModel: string;
  bridgeSecretId?: string;
}): BridgeConnectionBinding {
  return {
    bridgeV1Url: source.bridgeV1Url,
    bridgeModel: source.bridgeModel,
    ...(source.bridgeSecretId ? { bridgeSecretId: source.bridgeSecretId } : {}),
  };
}

/**
 * 自动绑定并切入 Bridge Connection Profile（OFF -> ON / 手动切配置 / 回合前兜底）。
 *
 * 固定顺序：`autoBind()` -> 建好/更新 Profile -> 激活 Profile -> Connect。
 * 并发调用共享同一个 Promise，避免重复 autoBind 与 Connect。
 */
async function ensureAutoBoundAndConnected(options?: {
  silent?: boolean;
}): Promise<boolean> {
  if (bridgeReadyInFlight) return bridgeReadyInFlight;

  // 静默待机：绝不 ensure / activate / restore，也不发任何 toast。
  if (!isLeader) {
    sendTrace('activate_skipped_standby');
    return false;
  }

  const deferredReason = connectionSwitchDeferredReason();
  if (deferredReason) {
    if (deferredReason === 'generating' || deferredReason === 'active_turn') {
      pendingActivationAfterIdle = true;
    }
    sendTrace('activate_deferred', { reason: deferredReason });
    return false;
  }

  // 与 restore 互斥：还原尚未结束时绝不反向激活。
  if (connectionSwitchLock === 'restore' || restoreInFlight) {
    pendingActivationAfterIdle = true;
    sendTrace('activate_deferred', { reason: 'restore_in_flight' });
    return false;
  }

  const silent = options?.silent !== false;
  const task = (async (): Promise<boolean> => {
    connectionSwitchLock = 'activate';
    try {
      const response = await client.autoBind();
      if (!response.ok || !response.bridgeV1Url) {
        throw new Error(response.error ?? '服务端未能写入 Bridge API Key');
      }

      // autoBind 期间若本页已切为静默待机，立即停止后续 Profile 写入 / 激活。
      if (!isLeader) {
        sendTrace('activate_aborted_standby');
        return false;
      }

      const binding = createConnectionBinding(response);
      lastBinding = binding;
      const previousActiveSecretId = response.previousActiveSecretId ?? null;

      // 静默建好 / 更新 AGY Tavern Bridge Profile；此步不切换、不改用户原设置。
      ensureBridgeConnectionProfile(binding, previousActiveSecretId);
      const activation = await activateBridgeConnectionProfile(
        binding,
        previousActiveSecretId,
      );
      autoActivatedBridgeProfile = activation.ok === true;

      // 设置落盘后主动触发官方 Connect 探测，避免 Generate() 因 no_connection 静默跳过。
      const connected = await ensureApiConnected(5_000);
      refreshProfileLabel();

      if (!silent) {
        if (connected) {
          toast('success', '已切换到 AGY 配置并连接成功');
        } else {
          toast(
            'warning',
            '已切换到 AGY 配置，但 SillyTavern 尚未连接成功；请稍后点击「切至 AGY 配置」重试。',
          );
        }
      } else if (!connected) {
        console.warn(
          '[agy-tavern-bridge] Bridge profile activated but ST connection is not ready yet',
        );
      }
      return connected;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[agy-tavern-bridge] ensure auto bound failed', message);
      if (!silent) toast('error', `切换 AGY 配置失败：${message}`);
      refreshProfileLabel();
      return false;
    }
  })();

  bridgeReadyInFlight = task;
  try {
    return await task;
  } finally {
    if (bridgeReadyInFlight === task) bridgeReadyInFlight = null;
    if (connectionSwitchLock === 'activate') connectionSwitchLock = null;
    window.setTimeout(() => flushPendingConnectionSwitch(), 0);
  }
}

/** 兼容既有调用点的联检入口（语义已切换为 Connection Profile 激活）。 */
async function ensureBridgeReady(options?: { silent?: boolean }): Promise<boolean> {
  return ensureAutoBoundAndConnected(options);
}

/**
 * 本地是否已经处于「Bridge 已连接 + 设置与最近绑定一致」状态（Step 13B-PaintTrace）。
 *
 * 满足时切回已开启对话无需再次调用 `ensureBridgeReady()`；任何字段缺失或
 * 不一致都返回 false，继续走原有安全联检，绝不复用过期配置。
 */
function isBridgeAlreadyReadyLocally(): boolean {
  if (!isApiConnected()) return false;
  const binding = lastBinding;
  if (!binding?.bridgeV1Url || !binding?.bridgeModel) return false;
  try {
    const current = readBridgeSettings();
    return (
      current.mainApi === 'openai' &&
      current.chatCompletionSource === 'custom' &&
      current.customUrl.replace(/\/+$/, '') ===
        binding.bridgeV1Url.replace(/\/+$/, '') &&
      current.customModel === binding.bridgeModel &&
      current.streamOpenai === true
    );
  } catch {
    return false;
  }
}

/** 立即还原用户原 Connection Profile 与 API 运行时配置（幂等）。 */
async function restoreUserConnectionNow(): Promise<void> {
  // 双保险：静默待机 / 生成中绝不执行还原（调用方应已拦截，这里兜底）。
  if (!isLeader) {
    sendTrace('restore_skipped_standby');
    return;
  }
  if (isTurnInProgress()) {
    pendingRestoreAfterTurn = true;
    sendTrace('restore_deferred', { reason: 'generating' });
    return;
  }

  connectionSwitchLock = 'restore';
  try {
    const restored = await restoreUserConnectionProfile();
    autoActivatedBridgeProfile = false;
    try {
      await client.restoreApi({
        targetSecretId: restored.restoredSecretId ?? null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[agy-tavern-bridge] restore api endpoint failed', message);
    }
    refreshProfileLabel();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[agy-tavern-bridge] restore user profile failed', message);
    refreshProfileLabel();
  } finally {
    if (connectionSwitchLock === 'restore') connectionSwitchLock = null;
  }
}

/**
 * 还原用户原 Connection Profile 的唯一入口（Step 14-Fix 闸门 + Step 16 收敛）。
 *
 * Step 16 契约（用户明确要求）：**只有用户显式手动点击「还原原 API」** 才会
 * 真正还原旧 API 配置；自动路径（服务端 `enabled=false` / `pausedByMismatch`
 * 广播、关闭桥接开关、切换 AGY 会话）一律直接丢弃，绝不把酒馆切回旧 Profile。
 *
 * `explicit: true`：用户显式入口（`onRestoreApi()`），继续允许突破 pause /
 * switching，并在生成中安全延后到回合结束。
 */
function scheduleRestoreUserConnection(options?: {
  explicit?: boolean;
}): Promise<void> {
  // 显式意图只对本次调用生效；即使因 in-flight 短路也立即消费，绝不泄漏。
  const explicit = options?.explicit === true || explicitRestoreRequested;
  explicitRestoreRequested = false;
  if (!explicit) {
    // Step 16：自动还原已全面停用——收到服务端关闭 / 暂停广播或切换会话时，
    // 绝不自动把酒馆 API 切回旧的 Connection Profile（避免 strict 后处理覆写、
    // Available Models 被清空、PRESET_CHANGED 弹窗反复打断）。
    sendTrace('restore_skipped', { reason: 'auto_restore_disabled' });
    return Promise.resolve();
  }
  if (restoreInFlight) return restoreInFlight;

  const task = (async (): Promise<void> => {
    if (!isLeader) {
      sendTrace('restore_skipped_standby');
      return;
    }
    if (isTurnInProgress()) {
      pendingRestoreAfterTurn = true;
      // 只有显式入口会走到这里，延后意图必须继续保持显式，绝不被降级成自动还原。
      pendingRestoreExplicit = true;
      sendTrace('restore_deferred', { reason: 'generating', explicit: true });
      return;
    }
    // 与 activate 互斥，避免同一 tick 的 SSE 广播并发切配置。
    if (connectionSwitchLock === 'activate' || bridgeReadyInFlight) {
      pendingRestoreAfterTurn = true;
      pendingRestoreExplicit = true;
      sendTrace('restore_deferred', { reason: 'activate_in_flight', explicit: true });
      return;
    }

    const status = getBridgeProfileStatusSafe();
    if (status.isBridgeProfileActive || autoActivatedBridgeProfile) {
      await restoreUserConnectionNow();
    } else {
      refreshProfileLabel();
    }
  })();

  restoreInFlight = task;
  void task.finally(() => {
    if (restoreInFlight === task) restoreInFlight = null;
    // 还原/跳过结束后，若没有活跃回合，允许执行被延后的另一方向切换。
    window.setTimeout(() => flushPendingConnectionSwitch(), 0);
  });
  return task;
}

interface StartupBridgeSyncOptions {
  enabled?: boolean;
  binding?: BridgeConnectionBinding | null;
}

/**
 * 启动 / HELLO / `/ui/config` 到达时的连接初始化。
 *
 * - 总是先静默建好 / 更新 AGY Tavern Bridge Profile（不切换用户配置）；
 * - 仅当服务端明确 `enabled === true` 时才自动切入并连接；
 * - 待机态绝不动用户原有 Connection Profile 与 `oai_settings`。
 */
async function syncBridgeConnectionOnStartup(
  options: StartupBridgeSyncOptions = {},
): Promise<void> {
  // 静默待机：绝不 ensureBridgeConnectionProfile / activate，也不 toast。
  // `/ui/config` 的 GET 仍可由调用方发起（纯只读），但本函数不写任何配置。
  if (!isLeader) {
    sendTrace('startup_skipped_standby');
    return;
  }

  let binding = options.binding ?? lastBinding;
  let enabled = options.enabled;

  if (!binding || enabled === undefined) {
    try {
      const config: BridgeUiConfig = await client.getConfig(
        currentUiConversationId() || undefined,
      );
      if (config?.bridgeV1Url && config?.bridgeModel) {
        binding = createConnectionBinding(config);
        lastBinding = binding;
      }
      if (enabled === undefined && typeof config?.enabled === 'boolean') {
        enabled = config.enabled;
      }
    } catch {
      // 配置接口暂不可达时沿用最近一次已知绑定。
    }
  }

  if (binding?.bridgeV1Url && binding.bridgeModel) {
    try {
      ensureBridgeConnectionProfile(binding);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[agy-tavern-bridge] ensure bridge profile failed', message);
    }
  }
  refreshProfileLabel();

  if (enabled !== true) return;

  const deferredReason = connectionSwitchDeferredReason();
  if (deferredReason) {
    if (deferredReason === 'generating' || deferredReason === 'active_turn') {
      pendingActivationAfterIdle = true;
    }
    sendTrace('startup_activation_deferred', { reason: deferredReason });
    return;
  }

  const key = [
    binding?.bridgeV1Url ?? '',
    binding?.bridgeModel ?? '',
    binding?.bridgeSecretId ?? '',
  ].join('|');
  if (startupActivationKey === key && key !== '||') return;

  if (!startupActivationInFlight) {
    startupActivationInFlight = (async (): Promise<void> => {
      const ready = await ensureAutoBoundAndConnected({ silent: true });
      if (ready) {
        startupActivationKey = key;
      } else {
        setPhase(
          'error',
          '酒馆 API 尚未连接：请点击「切至 AGY 配置」重试。',
        );
      }
    })().finally(() => {
      startupActivationInFlight = null;
    });
  }
  await startupActivationInFlight;
}

/** 首次加载兜底：只做 Profile 初始化；enabled=true 时才自动切入。 */
async function ensureBridgeBinding(): Promise<void> {
  if (autoBindStarted) return;
  autoBindStarted = true;
  await syncBridgeConnectionOnStartup();
}

/* ------------------------------------------------------------------ *
 * 生成状态
 * ------------------------------------------------------------------ */

/**
 * 真实生成态检测。
 *
 * `GENERATION_STARTED` 会被 token 计数 / 提示词预览以 dryRun=true 触发，
 * 此时既不会出现 #mes_stop 也不会再触发 GENERATION_ENDED，因此必须直接读取
 * ST 官方生成中标志（document.body.dataset.generating / #mes_stop / streamingProcessor）。
 */
function isReallyGenerating(context: SillyTavernContext | null): boolean {
  try {
    if (document.body?.dataset.generating === 'true') return true;
  } catch {
    // 忽略 DOM 访问异常。
  }

  try {
    const stopBtn = document.querySelector('#mes_stop');
    if (stopBtn && window.getComputedStyle(stopBtn).display !== 'none') return true;
  } catch {
    // 忽略。
  }

  try {
    const processor = (context as any)?.streamingProcessor;
    if (processor && processor.isFinished === false && processor.isStopped !== true) {
      return true;
    }
  } catch {
    // 忽略。
  }

  return false;
}

function bindGenerationEvents(context: SillyTavernContext): void {
  const source = context.eventSource;
  const types = context.eventTypes;
  if (!source || !types) return;

  const started = types.GENERATION_STARTED;
  const afterCommands = types.GENERATION_AFTER_COMMANDS;
  const settingsReady = types.CHAT_COMPLETION_SETTINGS_READY;
  const ended = types.GENERATION_ENDED;
  const stopped = types.GENERATION_STOPPED;
  const received = types.MESSAGE_RECEIVED;
  const chatChanged = types.CHAT_CHANGED;
  const appReady = types.APP_READY;

  /** 只在真实活跃回合内追踪，空闲时彻底静默，避免刷屏。 */
  const traceActive = (stage: string, detail?: Record<string, unknown>): void => {
    if (!activeTurnToken) return;
    sendTrace(stage, detail);
  };

  if (started) {
    source.on(started, (_type?: unknown, _options?: unknown, dryRun?: unknown) => {
      // dryRun 仅做 token 计数/预览，永远不会触发 GENERATION_ENDED。
      if (dryRun === true) return;
      generating = true;
      if (appEnabled) setPhase('waiting');
      traceActive('generation_started');
    });
  }

  if (afterCommands) {
    source.on(afterCommands, (_type?: unknown, _options?: unknown, dryRun?: unknown) => {
      if (dryRun === true) return;
      traceActive('generation_after_commands');
    });
  }

  if (settingsReady) {
    source.on(settingsReady, () => {
      // Step 16：发送前召回与 Prompt 拼装已全部完成、即将发出 HTTP 请求，
      // 准备期必须在此立即收口，恢复对人物卡动作草稿的正常捕获。
      endTurnPromptPreparation();
      traceActive('chat_completion_settings_ready');
    });
  }

  const onGenerationFinished = (stage: string): void => {
    // Step 16：生成结束 / 被停止，准备期一律收口（TTL 之外的兜底）。
    endTurnPromptPreparation();
    generating = false;
    waitingForTurn = false;
    if (appEnabled) {
      const phase = bar?.root.dataset.phase;
      if (phase === 'waiting') setPhase('ready');
    }
    traceActive(stage, { generating });
  };

  if (ended) source.on(ended, () => onGenerationFinished('generation_ended'));
  if (stopped) source.on(stopped, () => onGenerationFinished('generation_stopped'));

  const recalibrate = (): void => {
    generating = isReallyGenerating(getContext());
    if (appEnabled && !generating) {
      const phase = bar?.root.dataset.phase;
      if (phase === 'waiting') setPhase('ready');
    }
  };
  if (received) source.on(received, recalibrate);
  if (chatChanged) {
    source.on(chatChanged, () => {
      // 切换聊天 = 上下文已变，立即解除「✨ 换新会话」的二次点击武装态。
      disarmFreshSessionConfirm();
      recalibrate();
      // Step 13D：右侧切聊天先本地清空旧归属（0 延迟不张冠李戴），
      // 再通过即时心跳拿服务端最新 currentChatBinding。
      syncChatBindingIdentity();
      // Step 13B：切角色 / 切聊天 / 退回欢迎页必须毫秒级上报，
      // 让服务端立刻暂停或恢复按钮，绝不等 3 秒定时心跳。
      sendHeartbeatNow();
    });
  }
  if (appReady) {
    source.on(appReady, () => {
      recalibrate();
      syncChatBindingIdentity();
      // Step 16：冷启动主信号。APP_READY 瞬间常常仍在欢迎页，心跳是否声明
      // `appReady: true` 由 heartbeatAppReady() 结合自动恢复宽限窗口判定。
      markStAppReady('app_ready');
      // 冷启动自动打开绑定聊天：与 `installPageReadyGate` 的另一处监听同源收口，
      // 内部就绪门禁 + 幂等键保证任一路径先到都只打开一次。
      void autoOpenBoundChatIfWelcome();
      sendHeartbeatNow();
    });
  }
}

/* ------------------------------------------------------------------ *
 * PREPARE_TURN
 * ------------------------------------------------------------------ */

/**
 * 判定第三方数据库主动抛出的 `AbortError`（`DOMException` 与普通 `Error` 均覆盖）。
 *
 * 如 ACU 在发送前召回失败（网络异常 / 向量召回报错）时会主动中止本次生成
 * （消息如「纪要召回失败，本次生成已停止。」）。必须与真正的
 * 「SillyTavern Generate 失败」区分，避免用户看到文不对题的报错，
 * 也避免 AGY 侧傻等 120 秒超时。
 */
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  return (error as { name?: unknown }).name === 'AbortError';
}

/**
 * 是否为「浏览器主动中止」（页面卸载 / 壳页单活切换把 iframe 指向 `about:blank`）。
 *
 * 覆盖 `AbortError` 与浏览器自带的 `signal is aborted without reason` 文案；
 * 用户点停止 / 第三方扩展主动中止同样可能抛 `AbortError`，因此这里只负责
 * 识别「中止」本身，是否上报由 {@link shouldIgnoreGenerateAbort} 结合卸载态决定。
 */
function isNonUserAbort(error: unknown): boolean {
  if (isAbortError(error)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /signal is aborted without reason/i.test(message);
}

/**
 * 是否必须在生成被拒时静默忽略（绝不发送 `POST /ui/turn-error`）。
 *
 * 判据严格且唯一：`aborted === true` **且** 本页正在卸载。
 * 真实用户点击停止 / 第三方扩展主动中止（`pageUnloading === false`）时
 * 一律保持既有 `/ui/turn-error` 上报行为，绝不改变服务端既有语义。
 */
function shouldIgnoreGenerateAbort(aborted: boolean): boolean {
  return aborted === true && pageUnloading === true;
}

/**
 * 维护卸载态（`pagehide` / `beforeunload` 置 true，`pageshow` 复位）。
 *
 * 只做内存标记，绝不发请求、绝不写盘；任何宿主环境失败都静默忽略。
 */
function installPageUnloadGuard(): void {
  try {
    // 壳页卸载前置通知：Chrome 在把 iframe 指向 `about:blank` 时会比 `pagehide`
    // 提前若干毫秒中止挂起的 `fetch()`，只靠 `pagehide` 置位来不及拦截。
    // 这里与后端协调器形成双保险：收到即同步置位，随后的 AbortError 一律静默。
    window.addEventListener('message', (event: MessageEvent) => {
      try {
        if (event?.source !== window.parent) return;
        const data = event?.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return;
        if ((data as Record<string, unknown>).type !== 'agy-shell-unloading') return;
        pageUnloading = true;
      } catch {
        // 跨窗口访问受限时忽略：绝不影响既有卸载事件链。
      }
    });
    window.addEventListener('pagehide', () => {
      pageUnloading = true;
    });
    window.addEventListener('beforeunload', () => {
      pageUnloading = true;
    });
    // bfcache 恢复 / 页面重新可见：撤销卸载标记，恢复正常上报语义。
    window.addEventListener('pageshow', () => {
      pageUnloading = false;
    });
  } catch {
    // 受限 WebView 缺失事件时保持既有行为（永不上报忽略）。
  }
}

/**
 * 第三方发送前处理主动中止时的用户提示（无方位词，语义清晰不冗长）。
 */
function formatThirdPartyAbortMessage(message: string): string {
  const detail = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!detail) return '第三方发送前处理已中止本次生成。';
  return `第三方发送前处理已中止本次生成：${detail}`;
}

async function reportTurnError(
  conversationId: string,
  message: string,
  turnToken = activeTurnToken,
): Promise<void> {
  try {
    await client.turnError({
      clientId,
      conversationId,
      message,
      turnToken: turnToken || undefined,
      retryable: true,
    });
  } catch {
    // 上报失败不应阻塞界面。
  }
  setPhase(appEnabled ? 'error' : 'off', message);
  toast('error', message);
}

/* ------------------------------------------------------------------ *
 * 层回退：酒馆聊天截断到任意第 K 层
 * ------------------------------------------------------------------ */

interface ChatTruncateResult {
  removed: number;
  before: number;
  after: number;
}

/**
 * 把酒馆聊天截断到「原始 `context.chat` 长度 = `targetLength`」。
 *
 * Step 11.6：`targetLength` 是浏览器在每轮生成前直接读取的真实游标，
 * 可能包含数据库插件等 1-to-N 额外楼层。因此：
 * - **绝不**按非 system 对话条数换算；
 * - **绝不**跳过 `is_system: true` 消息（否则插件召回楼层会残留）；
 * - 直接 `chat.splice(cutIndex)`，同时同步 `#chat` DOM 与磁盘。
 *
 * 安全边界：
 * - `context.chat` 不是数组 / 目标长度非法 → 不做任何事；
 * - `targetLength === 0` 且未显式 `{ allowEmpty: true }` → 不做任何事
 *   （拒绝清空整条聊天，与服务端 P0-1 形成前后端双保险）；
 * - 酒馆对话不足目标长度 → 不做任何事（绝不反向补消息）。
 */
async function truncateChatToLength(
  targetLength: number,
  options: { allowEmpty?: boolean } = {},
): Promise<ChatTruncateResult> {
  const result: ChatTruncateResult = { removed: 0, before: 0, after: 0 };
  if (!Number.isFinite(targetLength) || targetLength < 0) return result;

  const context = getContext();
  if (!context || !Array.isArray(context.chat)) return result;
  // 只在真实打开的聊天上截断，欢迎页 / 空面板绝不处理。
  if (!hasOpenChat(context) || !currentChatId(context)) return result;

  const chat = context.chat;
  // 0 长度保护：默认拒绝清空整条聊天（内部真实清空必须显式 `allowEmpty`）。
  if (Math.trunc(targetLength) === 0 && options?.allowEmpty !== true) {
    result.before = chat.length;
    result.after = chat.length;
    return result;
  }

  const plan = planRawChatTruncation(chat.length, targetLength, options);
  result.before = plan.before;
  result.after = plan.after;
  if (!plan.shouldTruncate) return result;

  const cutIndex = plan.cutIndex;
  result.removed = plan.removed;
  try {
    chat.splice(cutIndex);
  } catch {
    return { ...result, removed: 0 };
  }
  result.after = chat.length;

  // DOM 同步：mesid 与 chat 下标一一对应；包含 is_system 节点一并移除。
  try {
    for (const element of Array.from(
      document.querySelectorAll<HTMLElement>('#chat .mes'),
    )) {
      const mesid = Number(element.getAttribute('mesid'));
      if (Number.isFinite(mesid) && mesid >= cutIndex) element.remove();
    }
    // 兜底：部分扩展会渲染没有 mesid / mesid 不连续的节点，
    // 直接从末尾删除多余节点，确保 DOM 条数不超过 cutIndex。
    const remaining = Array.from(
      document.querySelectorAll<HTMLElement>('#chat .mes'),
    );
    while (remaining.length > cutIndex) {
      remaining.pop()?.remove();
    }
    for (const element of remaining) element.classList.remove('last_mes');
    remaining[remaining.length - 1]?.classList.add('last_mes');
  } catch {
    // DOM 清理失败不影响聊天数组与落盘。
  }

  try {
    // SillyTavern.getContext() 始终导出 saveChat；saveChatConditional
    // 在部分版本上可能缺失，因此优先 saveChat，再回退防抖入口。
    const save = context.saveChat ?? context.saveChatConditional;
    if (typeof save === 'function') await save.call(context);
  } catch {
    // 落盘失败不阻塞本轮生成；下次成功保存会覆盖。
  }
  return result;
}

/**
 * 在写入新用户消息前应用 Bridge 下发的层回退。
 *
 * @returns 是否真的发生了截断（用于日志/追踪）。
 */
async function applyRollbackToChatLength(
  payload: PrepareTurnPayload,
): Promise<boolean> {
  const raw = Number(payload?.rollbackToChatLength);
  if (!Number.isFinite(raw) || raw < 0) return false;

  const target = Math.trunc(raw);
  sendTrace('rollback_start', {
    target,
    poppedLayers: Number(payload?.poppedLayers) || 0,
  });
  const result = await truncateChatToLength(target);
  if (result.removed > 0) {
    sendTrace('rollback_applied', {
      before: result.before,
      after: result.after,
      removed: result.removed,
    });
    toast(
      'info',
      `已把酒馆聊天同步回退到第 ${target} 条消息（移除 ${result.removed} 条，含插件楼层）。`,
    );
    return true;
  }
  sendTrace('rollback_noop', { before: result.before, target });
  return false;
}

/* ------------------------------------------------------------------ *
 * Step 15：待触发卡片动作上报
 * ------------------------------------------------------------------ */

/** 捕获上报的微防抖定时器（连续点击多个选项只上报最终全文）。 */
let pendingCardActionReportTimer: number | null = null;
/** 最近一次待上报的捕获快照（防抖期间始终取最新）。 */
let pendingCardActionReport: PendingCardActionSnapshot | null = null;

/**
 * 归一化本次上报要携带的酒馆聊天身份。
 *
 * 显式 `override`（切换前聊天）优先，否则取当前打开的聊天；
 * 空值一律不上送，交由服务端按会话 / 兜底槽位处理。
 */
function resolveReportChatIdentity(override?: {
  characterName?: string;
  chatId?: string;
}): { characterName: string; chatId: string } {
  const current = readCurrentChatIdentity();
  return {
    characterName: String(override?.characterName ?? current.characterName).trim(),
    chatId: String(override?.chatId ?? current.chatId).trim(),
  };
}

/**
 * 上报捕获的卡片动作（仅主控页，静默吞错）。
 *
 * 连续捕获按 120ms 微防抖合并，保证服务端只拿到最新全文，
 * 也避免玩家连点多个行动选项时刷出一串无效请求。
 */
function reportPendingCardActionCaptured(
  action: PendingCardActionSnapshot,
  override?: { characterName?: string; chatId?: string },
): void {
  if (!isLeader) return;
  pendingCardActionReport = { ...action };
  if (pendingCardActionReportTimer !== null) {
    window.clearTimeout(pendingCardActionReportTimer);
  }
  pendingCardActionReportTimer = window.setTimeout(() => {
    pendingCardActionReportTimer = null;
    const latest = pendingCardActionReport;
    pendingCardActionReport = null;
    if (!isLeader || !latest) return;
    // Step 17：一律附带当前酒馆聊天身份，让服务端按 `chatKey` 维度暂存，
    // 这样换 AGY 会话后仍能 `!go` 接力（`override` 用于按切换前的身份上报）。
    const identity = resolveReportChatIdentity(override);
    void client.reportPendingCardAction({
      action: 'set',
      kind: latest.kind,
      source: latest.source,
      text: latest.text,
      capturedAt: latest.capturedAt,
      conversationId: currentUiConversationId() || undefined,
      ...(identity.characterName ? { characterName: identity.characterName } : {}),
      ...(identity.chatId ? { chatId: identity.chatId } : {}),
    });
  }, 120);
}

/**
 * 通知服务端清空暂存意图（静默吞错，绝不阻塞 UI）。
 *
 * `override` 用于「酒馆切聊天」场景：此时必须按**切换前**的聊天身份清理，
 * 才能把旧聊天写在任意 AGY 会话名下的暂存一并抹掉，新聊天保持干净。
 */
function reportPendingCardActionCleared(override?: {
  characterName?: string;
  chatId?: string;
}): void {
  if (pendingCardActionReportTimer !== null) {
    window.clearTimeout(pendingCardActionReportTimer);
    pendingCardActionReportTimer = null;
  }
  pendingCardActionReport = null;
  if (!isLeader) return;
  const identity = resolveReportChatIdentity(override);
  void client.reportPendingCardAction({
    action: 'clear',
    conversationId: currentUiConversationId() || undefined,
    ...(identity.characterName ? { characterName: identity.characterName } : {}),
    ...(identity.chatId ? { chatId: identity.chatId } : {}),
  });
}

/* ------------------------------------------------------------------ *
 * Step 17：酒馆聊天维度的暂存同步（关闭态 / 初始化前先点选项的补盲）
 * ------------------------------------------------------------------ */

/** 最近一次同步签名（`conversationId|chatKey|text`，用于去重）。 */
let lastCardActionSyncSignature = '';
/** 最近一次触发同步的绑定签名（`conversationId|chatKey`，避免心跳复读）。 */
let lastCardActionSyncBindingSignature = '';

/** 读取原生 `#send_textarea` 当前值（只读，绝不清空输入框）。 */
function readNativeSendTextareaValue(): string {
  try {
    const textarea = document.querySelector<HTMLTextAreaElement>('#send_textarea');
    return textarea ? String(textarea.value ?? '') : '';
  } catch {
    return '';
  }
}

/**
 * 按服务端 `STATUS_UPDATE.pendingCardAction` 回填捕获条（中止 / 撤回自动还原）。
 *
 * 只读核查结论：底栏捕获条本身由 `ui-lock` 的本地捕获快照驱动，
 * `STATUS_UPDATE` 原先不会点亮它。服务端在「中途停止 / 取消未落层」后会把
 * 被 `!go` 消费的原始卡片恢复到内存暂存并广播状态，这里据此补一次回填。
 *
 * 严格保护：
 * - 仅主控页、已开启桥接、非生成中 / 非程序化发送；
 * - 前端已有捕获快照 → 绝不覆盖（用户新点的选项永远优先）；
 * - 原生输入框已有非空草稿 → 绝不覆盖用户正在写的内容；
 * - `textarea` 正文为空 → 忽略（空草稿没有复制 / 编辑价值）。
 */
function applyServerPendingCardAction(
  action: PendingCardActionSnapshot | undefined,
): void {
  try {
    // Step 4 路线 3：Aux Pane 解锁态原生输入框可直接发送，绝不渲染 `!go` 捕获条。
    if (isAuxPaneUnlocked()) return;
    if (!action || !isLeader) return;
    if (getCapturedCardAction()) return;
    if (generating || isProgrammaticSendActive()) return;
    const kind = action.kind === 'trigger' ? 'trigger' : 'textarea';
    if (kind === 'textarea' && !String(action.text ?? '').trim()) return;
    if (readNativeSendTextareaValue().trim()) return;
    const source: PendingCardActionSource =
      action.source === 'send_intercept' ||
      action.source === 'background_reject'
        ? action.source
        : 'input';
    noteCapturedCardAction({
      kind,
      source,
      text: String(action.text ?? ''),
      capturedAt: Number(action.capturedAt) || Date.now(),
    });
    sendTrace('status_pending_card_action_restored', { kind });
  } catch {
    // 回填属于纯旁路，任何异常都绝不影响状态链路。
  }
}

/**
 * 把已存在的捕获 / 输入框草稿同步给服务端（Step 17）。
 *
 * 解决的正是用户真实场景：缓存失效后，在**桥接关闭态 / 旧会话**就先点了行动
 * 选项（文字已写进酒馆输入框），随后才新开会话并发 `!init` / `!initq`。
 *
 * 严格约束：
 * - 仅主控页、已打开酒馆聊天、非程序化发送、非回合准备期才动手；
 * - 已有前端捕获快照 → 直接重报 `action: 'set'`；
 * - 否则原生输入框非空 → 走捕获逻辑（亮度捕获提示条），**绝不清空输入框**；
 * - 按「会话 + 聊天 + 文本」签名去重，普通心跳 / 回合进行中绝不复读请求。
 */
function syncExistingCardActionToServer(): void {
  try {
    // Step 4 路线 3：Aux Pane 解锁态原生输入框可直接发送，绝不上报输入框草稿。
    if (isAuxPaneUnlocked()) return;
    if (!isLeader) return;
    if (!appEnabled) return;
    // 生成中 / 回合准备期绝不读取输入框：第三方数据库会把召回后的最终文本
    // （含 `<nai>`）写回 `#send_textarea`，那绝不是人物卡动作草稿。
    if (generating) return;
    if (isProgrammaticSendActive()) return;
    if (isTurnPromptPreparationActive()) return;
    const identity = readCurrentChatIdentity();
    if (!identity.chatKey) return;
    const conversationId = currentUiConversationId();

    let snapshot = getCapturedCardAction();
    if (!snapshot || !snapshot.text.trim()) {
      // 桥接关闭态就先点好选项：动作只落在原生输入框里，这里补一次捕获。
      const nativeText = readNativeSendTextareaValue();
      if (!nativeText.trim()) return;
      snapshot = {
        kind: 'textarea',
        source: 'input',
        text: nativeText,
        capturedAt: Date.now(),
      };
      // 回填捕获条，让用户清楚看到「已捕获，发 !go 即可发出」。
      noteCapturedCardAction(snapshot);
    }

    const signature = `${conversationId}|${identity.chatKey}|${snapshot.text}`;
    if (signature === lastCardActionSyncSignature) return;
    lastCardActionSyncSignature = signature;
    reportPendingCardActionCaptured(snapshot, identity);
  } catch {
    // 同步补盲属于纯旁路，任何异常都绝不影响桥接主链路。
  }
}

/**
 * 切换角色 / 聊天时清理前端捕获条并同步清除服务端暂存。
 *
 * 与 `syncChatBindingIdentity()` 同一触发点，保证旧聊天的行动选项
 * 不会串到新聊天上。
 */
function resetCapturedCardActionForChatSwitch(): void {
  // `lastChatIdentityKey` 此时仍是**切换前**的聊天身份（调用方在其更新之前
  // 调用本函数），据此清理旧聊天的服务端暂存。
  const [previousCharacterName = '', previousChatId = ''] = String(
    lastChatIdentityKey ?? '',
  ).split('::');
  clearCapturedCardAction({ clearTextarea: true, notifyServer: false });
  // 切换前的聊天身份才是需要清理的目标：清掉它之后新聊天绝不会串话。
  reportPendingCardActionCleared({
    characterName: previousCharacterName,
    chatId: previousChatId,
  });
  lastCardActionSyncSignature = '';
}

/* ------------------------------------------------------------------ *
 * Step 18：并行 Swipe（点击末尾最后一页 > 与「重新生成」等价）
 * ------------------------------------------------------------------ */

/**
 * 当前正在等待正文写入的新并行槽位（`null` = 无）。
 *
 * 生成失败 / 中止时据此判断「ST 是否真的从未写入新文本」，进而安全回退。
 */
let pendingSwipeSlot:
  | { mesIndex: number; nextSwipeId: number; turnToken: string }
  | null = null;

/** 深拷贝一份 `swipe_info` 元信息（异常回落空对象，绝不抛错）。 */
function cloneSwipeExtra(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 定位 `context.chat` 中最后一条非 system 消息的下标（找不到为 `-1`）。
 *
 * 开场白楼层（`mesIndex === 0`）同样会被命中：并行 Swipe 不在那里触发，
 * 但撤回兜底仍需要它来还原 `swipes` 槽位。
 */
function findTailNonSystemIndex(
  chat: SillyTavernChatMessage[],
): number {
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (!message || message.is_system === true) continue;
    return index;
  }
  return -1;
}

/**
 * 按 SillyTavern 原生 `script.js` 的 `swipe()` 约定准备并行槽位。
 *
 * 与 ST 自己调用 `Generate('swipe')` 前的内存状态 **100% 一致**：
 * 1. 首次：`swipe_id = 0`、`swipes = [当前正文]`、`swipe_info` 记录当前元信息；
 * 2. 当前槽位正文与 `mes` 不一致（刚编辑过）时先同步回当前槽位；
 * 3. 推进到新槽位 `swipe_id = swipes.length`（此时**尚未** push 新文本）。
 *
 * 关键红线：绝不 `chat.splice`、绝不删楼、绝不写 `#send_textarea`。
 *
 * @returns 新槽位索引；对象不是助手楼层或异常时为 `null`。
 */
function prepareSwipeSlot(
  chat: SillyTavernChatMessage[],
  mesIndex: number,
): number | null {
  const message = chat[mesIndex];
  if (!message || message.is_user === true || message.is_system === true) {
    return null;
  }

  // 1. 首次并行：把当前正文登记为第 0 个版本。
  if (!Array.isArray(message.swipes) || message.swipes.length === 0) {
    message.swipe_id = 0;
    message.swipes = [String(message.mes ?? '')];
    message.swipe_info = [
      {
        send_date: message.send_date,
        gen_started: message.gen_started,
        gen_finished: message.gen_finished,
        extra: cloneSwipeExtra(message.extra),
      },
    ];
  }

  const swipes = message.swipes;
  const currentId =
    typeof message.swipe_id === 'number' && Number.isFinite(message.swipe_id)
      ? Math.max(0, Math.min(Math.trunc(message.swipe_id), swipes.length - 1))
      : 0;

  // 2. 刚编辑过的正文先同步回当前槽位，避免编辑内容丢失。
  const currentText = String(swipes[currentId] ?? '');
  if (String(message.mes ?? '') !== currentText) {
    swipes[currentId] = String(message.mes ?? '');
  }

  // 3. 推进到新槽位（与 ST 原生 animateSwipe(true) 调用 Generate('swipe') 前一致）。
  const nextSwipeId = swipes.length;
  message.swipe_id = nextSwipeId;
  return nextSwipeId;
}

/**
 * 更新末尾楼层的 DOM 视觉反馈（切到新并行版本的 `...` 占位）。
 *
 * 纯视觉，安全 try/catch；任何失败都绝不影响聊天数组与生成主流程。
 */
function renderSwipePlaceholderDom(mesIndex: number, nextSwipeId: number): void {
  try {
    if (typeof document === 'undefined') return;
    const target =
      document.querySelector(`#chat .mes[mesid="${mesIndex}"]`) ??
      document.querySelector('#chat .last_mes');
    if (!target) return;
    const textBlock = target.querySelector('.mes_text');
    if (textBlock) textBlock.textContent = '...';
    const counter = target.querySelector('.swipes-counter');
    if (counter) {
      counter.textContent = `${nextSwipeId + 1}/${nextSwipeId + 1}`;
    }
  } catch {
    // 视觉反馈失败绝不影响生成。
  }
}

/**
 * 新槽位生成失败 / 中止时的安全回退（绝不留下空白 `...` 死槽）。
 *
 * 仅当 `swipe_id` 仍停在 `swipes.length`（ST 从未写入新文本）时才回退到
 * 最后一个真实槽位，并还原正文与消息块。
 */
function rollbackPendingSwipeSlot(mesIndex: number): boolean {
  const context = getContext();
  const chat = Array.isArray(context?.chat) ? context!.chat! : null;
  if (!chat) return false;
  const target =
    mesIndex >= 0 && mesIndex < chat.length
      ? chat[mesIndex]
      : chat[findTailNonSystemIndex(chat)];
  if (!target || !Array.isArray(target.swipes)) return false;
  const rawId = Number(target.swipe_id);
  if (!Number.isFinite(rawId) || rawId < target.swipes.length) return false;

  target.swipe_id = Math.max(0, target.swipes.length - 1);
  target.mes = String(target.swipes[target.swipe_id] ?? '');
  try {
    const context = getContext();
    const index = chat.indexOf(target);
    if (index >= 0) context?.updateMessageBlock?.(index, target);
  } catch {
    // DOM 还原失败时内存态已正确，交由下一次渲染刷新。
  }
  return true;
}

/**
 * 并行 Swipe 轮（`generateMode === 'swipe'`）入口。
 *
 * 与点击「重新生成」(#option_regenerate) 的效果完全一致：
 * 1. **绝不** `applyRollbackToChatLength`（绝不删楼）；
 * 2. **绝不** 写 `#send_textarea`（不注入用户正文、不派发发送意图）；
 * 3. 按 ST 原生 `swipe()` 约定把末尾助手楼层推进到新的并行槽位；
 * 4. 调用 `context.generate('swipe')` 让酒馆自己写入新版本。
 */
async function handleSwipePrepareTurn(payload: PrepareTurnPayload): Promise<void> {
  const conversationId = String(payload?.conversationId ?? '');
  const turnToken = String(payload?.turnToken ?? '');

  const context = getContext();
  const chat = Array.isArray(context?.chat) ? context!.chat! : null;
  const mesIndex = chat ? findTailNonSystemIndex(chat) : -1;
  const lastMes = chat && mesIndex >= 0 ? chat[mesIndex] : undefined;

  // 极端竞态兜底：末尾不是助手楼层 / 缺 generate 时平滑退回普通发送逻辑。
  if (!lastMes || lastMes.is_user === true || typeof context?.generate !== 'function') {
    sendTrace('swipe_fallback_normal', {
      hasTail: Boolean(lastMes),
      isUser: lastMes?.is_user === true,
      hasGenerateFn: typeof context?.generate === 'function',
    });
    await handleNormalGenerationTurn(payload);
    return;
  }

  const nextSwipeId = prepareSwipeSlot(chat!, mesIndex);
  if (nextSwipeId === null) {
    await handleNormalGenerationTurn(payload);
    return;
  }

  sendTrace('swipe_slot_ready', {
    mesIndex,
    nextSwipeId,
    swipeCount: Array.isArray(lastMes.swipes) ? lastMes.swipes.length : 0,
    triggerOnly: payload?.triggerOnly === true,
  });

  // 视觉反馈：酒馆原生也会先把该楼显示为占位并刷新计数器。
  renderSwipePlaceholderDom(mesIndex, nextSwipeId);

  // 生成失败兜底：新槽位从未被写入时安全回退到最后一个真实版本。
  pendingSwipeSlot = { mesIndex, nextSwipeId, turnToken };

  try {
    setPhase('preparing');
    beginTurnPromptPreparation();
    waitingForTurn = true;
    await sendTraceAwait(
      'calling_generate',
      {
        method: 'context.generate',
        generateMode: 'swipe',
        chatLengthBefore: chat!.length,
        triggerOnly: false,
        sendIntentDispatched: false,
      },
      turnToken,
    );
    Promise.resolve(context.generate('swipe'))
      .then(() => {
        sendTrace('generate_resolved', {
          generateMode: 'swipe',
          stillWaiting: activeTurnToken === turnToken,
        });
      })
      .catch((error: unknown) => {
        endTurnPromptPreparation();
        const message = error instanceof Error ? error.message : String(error);
        const aborted = isAbortError(error);
        const browserAbort = isNonUserAbort(error);
        sendTrace('generate_rejected', {
          error: message,
          aborted,
          browserAbort,
          generateMode: 'swipe',
        });
        // 新槽位生成失败：立即回退，绝不留下空白占位死槽。
        pendingSwipeSlot = null;
        rollbackPendingSwipeSlot(mesIndex);
        // 页面卸载引发的浏览器主动中止：只回退占位，绝不上报 /ui/turn-error。
        if (shouldIgnoreGenerateAbort(browserAbort)) {
          sendTrace('generate_aborted_on_unload', { generateMode: 'swipe' });
          waitingForTurn = false;
          return;
        }
        if (activeTurnToken === turnToken) {
          void reportTurnError(
            conversationId,
            aborted ? formatThirdPartyAbortMessage(message) : `生成失败：${message}`,
            turnToken,
          );
        }
        if (!isReallyGenerating(getContext())) {
          generating = false;
          if (aborted) waitingForTurn = false;
        }
      });
    setPhase('waiting');
  } catch (error) {
    endTurnPromptPreparation();
    const message = error instanceof Error ? error.message : String(error);
    pendingSwipeSlot = null;
    rollbackPendingSwipeSlot(mesIndex);
    waitingForTurn = false;
    if (activeTurnToken === turnToken) activeTurnToken = '';
    await reportTurnError(conversationId, `驱动原生并行生成失败：${message}`);
    flushPendingConnectionSwitch();
  }
}

/**
 * PREPARE_TURN 统一入口。
 *
 * 所有前置检查（主控 / 聊天 / 生成中 / 连接 / 发送控件）在此收口，
 * 通过后按 `generateMode` 分派：`'swipe'` 走并行重抽（绝不删楼 / 不写输入框），
 * 其余走普通发送轮。
 */
async function handlePrepareTurn(payload: PrepareTurnPayload): Promise<void> {
  const context = getContext();
  // 彻底自愈：每次进入检查前都按 ST 官方标志重新校准，避免 dryRun 假忙卡死。
  generating = isReallyGenerating(context);

  const conversationId = String(payload?.conversationId ?? '');
  const turnToken = String(payload?.turnToken ?? '');

  // 静默待机页绝不响应回合、不碰配置、不发 toast；服务端应只把回合
  // 投递给 leader，这里再做一次零副作用兜底。
  if (!isLeader) {
    sendTrace('prepare_ignored_standby', { conversationId });
    return;
  }

  sendTrace('prepare_received', {
    hasOpenChat: hasOpenChat(context),
    generating,
    generateMode: payload?.generateMode === 'swipe' ? 'swipe' : 'normal',
    apiConnected: isApiConnected(),
  });

  if (!hasOpenChat(context)) {
    await reportTurnError(
      conversationId,
      '请先在 SillyTavern 选择角色卡或群聊，再在 AGY 官方输入框发送消息。',
      turnToken,
    );
    return;
  }

  if (generating) {
    await reportTurnError(
      conversationId,
      'SillyTavern 正在生成中，已忽略本次 PREPARE_TURN。请等待当前回复结束后重试。',
      turnToken,
    );
    return;
  }

  // 回合前兜底：URL / API 连接 / Bridge Profile 任一不就绪，都先自动切入 AGY 配置。
  const current = readBridgeSettings();
  const profileStatus = getBridgeProfileStatusSafe();
  const connectionGuard =
    !isBridgeUrl(current.customUrl) ||
    !isApiConnected() ||
    profileStatus.isBridgeProfileActive !== true;

  if (connectionGuard) {
    sendTrace('prepare_connection_guard', {
      apiConnected: isApiConnected(),
      profileActive: profileStatus.isBridgeProfileActive,
      bridgeUrl: isBridgeUrl(current.customUrl),
    });
    const ready = await ensureAutoBoundAndConnected({ silent: true });
    if (!ready) {
      await reportTurnError(
        conversationId,
        'SillyTavern 尚未切换到 AGY 配置并连接成功，请点击「切至 AGY 配置」后重试。',
        turnToken,
      );
      return;
    }
  }

  const hasTextarea = Boolean(document.querySelector('#send_textarea'));
  if (!hasTextarea) {
    await reportTurnError(conversationId, '未找到酒馆原生发送控件，请刷新 SillyTavern 页面。');
    return;
  }

  // ST v1.19.0 的 Generate() 在 online_status === 'no_connection' 时会静默返回，
  // 不发出 /v1/chat/completions。发送前必须确保官方 Connect 已完成，否则秒级报错。
  if (!isApiConnected()) {
    const connected = await ensureApiConnected(5_000);
    if (!connected) {
      await reportTurnError(
        conversationId,
        'SillyTavern 尚未连接到 AGY Bridge API，请点击「切至 AGY 配置」后重试。',
        turnToken,
      );
      return;
    }
  }

  // 连接检查全部通过后才登记活跃回合：保证“存在活跃 turnToken”之后的
  // 任何自动配置切换都会被 `connectionSwitchDeferredReason()` 硬拦截。
  activeTurnToken = turnToken;
  activeConversationId = conversationId;

  sendTrace('precheck_passed', {
    apiConnected: isApiConnected(),
    hasGenerateFn: typeof context?.generate === 'function',
    connectionGuard,
  });

  // 并行 Swipe 轮：绝不回退、绝不删楼、绝不写输入框，只按 ST 原生结构
  // 推进末尾助手楼层的 `swipes` 槽位并调用 `context.generate('swipe')`。
  // 与点击「重新生成」(#option_regenerate) 的效果完全一致。
  if (payload?.generateMode === 'swipe') {
    await handleSwipePrepareTurn(payload);
    return;
  }

  await handleNormalGenerationTurn(payload);
}

/**
 * 普通发送轮（`generateMode` 缺省 / `'normal'`）。
 *
 * 前置检查（主控 / 聊天 / 生成中 / 连接 / 发送控件）已由 `handlePrepareTurn`
 * 完成，这里只负责回退、写入用户正文并驱动原生 Generate。
 */
async function handleNormalGenerationTurn(
  payload: PrepareTurnPayload,
): Promise<void> {
  let context = getContext();
  const conversationId = String(payload?.conversationId ?? '');
  const userInput = String(payload?.userInput ?? '');
  const turnToken = String(payload?.turnToken ?? '');
  const textarea = document.querySelector<HTMLTextAreaElement>('#send_textarea');
  const sendButton = document.querySelector<HTMLElement>('#send_but');
  if (!textarea) {
    await reportTurnError(conversationId, '未找到酒馆原生发送控件，请刷新 SillyTavern 页面。');
    return;
  }

  // 任意层回退：必须在写入新用户消息之前截断酒馆聊天，
  // 否则新分支会叠加在旧分支之上（96fbcd50 现场的重复剧情根因）。
  const rolledBack = await applyRollbackToChatLength(payload);
  if (rolledBack) {
    // 截断后重新读取 context：ST 可能已重排 mesid / last_mes。
    sendTrace('rollback_ready', {
      chatLen: Array.isArray(getContext()?.chat) ? getContext()!.chat!.length : 0,
    });
  }

  setPhase('preparing');

  try {
    // Step 15：真正的 PREPARE_TURN 即将开始程序化发送，先静默收起前端捕获条。
    // 服务端已自动清理或消费暂存意图，这里绝不重复发 clear 请求。
    clearCapturedCardAction({ clearTextarea: false, notifyServer: false });
    if (pendingCardActionReportTimer !== null) {
      window.clearTimeout(pendingCardActionReportTimer);
      pendingCardActionReportTimer = null;
    }
    pendingCardActionReport = null;

    // 纯触发轮（`!go` 接力）：绝不注入任何文本，只驱动原生 generate。
    const triggerOnly = payload?.triggerOnly === true;

    // 极短同步窗口：写入 → input。input 事件后由 ST 官方生成入口接管。
    beginProgrammaticSend(400);
    let sendIntentDispatched = false;
    try {
      textarea.value = triggerOnly ? '' : userInput;
      syncProgrammaticTextareaValue(triggerOnly ? '' : userInput);
      if (!triggerOnly) {
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        // Step 16（W1-UI-RecallCompat）：真实用户发送轮必须让第三方数据库
        // （ACU 等）感知发送意图，否则其发送前召回（向量纪要检索 +
        // 剧情推进 `<nai>`）根本不会被唤起。
        // 非冒泡 `pointerup`：命中 `#send_but` 自身的 capture 监听器，
        // ST 原生只监听 click，绝不会因此二次发送；`!go` 纯触发轮不派发。
        sendIntentDispatched = dispatchSyntheticSendIntent();
      }
    } finally {
      endProgrammaticSend();
    }

    // Step 11.6：回退完成后必须重新读取**实时** context，并在调用
    // generate（真正触发 /v1/chat/completions）之前等待 Bridge 收到
    // 原始 chat 游标，确保层快照记录的是含插件楼层的真实长度。
    context = getContext() ?? context;
    const chatLengthBefore = Array.isArray(context?.chat)
      ? context!.chat!.length
      : 0;
    const generateMethod =
      typeof context?.generate === 'function'
        ? 'context.generate'
        : 'send_but.click';
    // Step 16：只读采集当前活跃 OpenAI 预设摘要（id / name / contentHash），
    // 让 Bridge 在不写盘、不改设置的前提下感知预设停用 / 修改 / 切换。
    // 任何异常都必须静默降级，绝不能阻断发送主流程。
    // 上报前按 `/ui/trace` 的 4 KB 上限裁剪条目，避免整条追踪被服务端 413 丢弃。
    let presetSnapshot: ReturnType<typeof collectActivePresetSnapshot>;
    try {
      presetSnapshot = trimPresetSnapshotForTrace(
        collectActivePresetSnapshot(context),
      );
    } catch {
      presetSnapshot = undefined;
    }
    await sendTraceAwait(
      'calling_generate',
      {
        method: generateMethod,
        chatLengthBefore,
        triggerOnly,
        // 轻量记录是否成功唤起第三方发送意图（不泄露任何正文 / 敏感字段）。
        sendIntentDispatched,
        ...(presetSnapshot ? { presetSnapshot } : {}),
      },
      turnToken,
    );

    // Step 16：进入回合准备期。第三方数据库的发送前召回在
    // `GENERATION_AFTER_COMMANDS` 中执行，可能持续 5～60 秒，远超
    // `beginProgrammaticSend(400)` 窗口；期间 `#send_textarea` 一旦被
    // 改写（如 `setSendTextareaValue_ACU(finalMessage)`），`ui-lock`
    // 只静默刷新基线，绝不误捕获成人物卡动作草稿。
    beginTurnPromptPreparation();

    if (typeof context?.generate === 'function') {
      // 官方 context.generate 是唯一稳定入口：内部自行读取并清空 #send_textarea、
      // 写入用户消息并调用 /v1/chat/completions，不再依赖被 CSS 隐藏的 #send_but。
      waitingForTurn = true;
      Promise.resolve(context.generate('normal'))
        .then(() => {
          sendTrace('generate_resolved', {
            stillWaiting: activeTurnToken === turnToken,
          });
        })
        .catch((error: unknown) => {
          // Step 16：生成被拒（含数据库主动抛出的 AbortError）必须第一时间
          // 收口准备期，绝不让正常的人物卡动作捕获被长期抑制。
          endTurnPromptPreparation();
          const message = error instanceof Error ? error.message : String(error);
          const aborted = isAbortError(error);
          const browserAbort = isNonUserAbort(error);
          sendTrace('generate_rejected', { error: message, aborted, browserAbort });
          // 硬红线：页面卸载（壳页单活切换把 iframe 指向 about:blank）引发的
          // 浏览器主动中止绝不上报 /ui/turn-error——否则服务端会把仍在生成中的
          // 本轮直接中止回滚，模型真正答完时 complete 已 matched=false 永久丢回复。
          if (shouldIgnoreGenerateAbort(browserAbort)) {
            sendTrace('generate_aborted_on_unload', { generateMode: 'normal' });
            waitingForTurn = false;
            return;
          }
          if (activeTurnToken === turnToken) {
            void reportTurnError(
              conversationId,
              aborted
                ? formatThirdPartyAbortMessage(message)
                : `SillyTavern Generate 失败：${message}`,
              turnToken,
            );
          }
          // 安全复位：仅当 ST 确实没在生成时才清标志，避免本地「假忙」
          // 卡死后续回合（绝不盲目覆盖 ST 真实的生成中状态）。
          if (!isReallyGenerating(getContext())) {
            generating = false;
            if (aborted) waitingForTurn = false;
          }
        });
      setPhase('waiting');
      return;
    }

    // 回退路径：官方 generate 不可用时，才走原生发送按钮。
    if (!sendButton) {
      endTurnPromptPreparation();
      await reportTurnError(conversationId, '未找到酒馆原生发送控件，请刷新 SillyTavern 页面。');
      return;
    }
    beginProgrammaticSend(400);
    try {
      waitingForTurn = true;
      sendButton.click();
    } finally {
      endProgrammaticSend();
    }
    setPhase('waiting');
  } catch (error) {
    // Step 16：任何驱动异常都必须立刻收口准备期，恢复正常捕获。
    endTurnPromptPreparation();
    const message = error instanceof Error ? error.message : String(error);
    waitingForTurn = false;
    if (activeTurnToken === turnToken) activeTurnToken = '';
    await reportTurnError(conversationId, `驱动原生 Generate 失败：${message}`);
    flushPendingConnectionSwitch();
  }
}

/* ------------------------------------------------------------------ *
 * 末尾空消息清理（仅在已打开真实聊天时生效）
 * ------------------------------------------------------------------ */

/** 清理末尾空助手占位（中止/关闭后常见 `[The message is empty]` 的根因）。 */
async function pruneTrailingEmptyAssistantMessage(): Promise<boolean> {
  const context = getContext();
  if (!context || !hasOpenChat(context) || !currentChatId(context)) return false;
  if (!Array.isArray(context.chat) || context.chat.length === 0) {
    return false;
  }

  const lastIndex = context.chat.length - 1;
  const last = context.chat[lastIndex];
  if (
    !last ||
    last.is_user === true ||
    last.is_system === true ||
    String(last.mes ?? '').trim() !== ''
  ) {
    return false;
  }

  context.chat.pop();

  try {
    document.querySelector(`#chat .mes[mesid="${lastIndex}"]`)?.remove();
    const remaining = document.querySelectorAll('#chat .mes');
    remaining[remaining.length - 1]?.classList.add('last_mes');
  } catch {
    // DOM 清理失败不影响聊天数组与落盘。
  }

  try {
    await context.saveChat?.();
  } catch {
    // 保存失败时仍返回已清理，避免重复处理同一条内存消息。
  }
  return true;
}

/**
 * 欢迎页只读诊断（零副作用）。
 *
 * 仅在 APP_READY / CHAT_CHANGED 后采样 `#chat` 的既有结构，绝不创建、移动或
 * 删除任何 DOM 节点，也绝不重新触发原生欢迎页渲染。用于确认原生面板是否
 * 正常显示，以及是否出现 `Welcome screen error` / `Error rendering template`。
 */
function readWelcomeDiagnostics(label: string): void {
  if (welcomeDiagSamples >= WELCOME_DIAG_MAX_SAMPLES) return;
  welcomeDiagSamples += 1;

  const context = getContext();
  const chatElement = document.getElementById('chat');
  const panel = chatElement?.querySelector<HTMLElement>('.welcomePanel') ?? null;

  let panelDisplay = '';
  let panelHeight = 0;
  try {
    if (panel) {
      panelDisplay = window.getComputedStyle(panel).display;
      panelHeight = panel.offsetHeight;
    }
  } catch {
    // 只读诊断失败绝不影响主流程。
  }

  sendTrace('welcome_diag', {
    label,
    children: Array.from(chatElement?.children ?? [])
      .slice(0, 12)
      .map((child) => String(child.className || child.tagName))
      .join('|'),
    hasWelcomePanel: Boolean(panel),
    recentChatCount: chatElement?.querySelectorAll('.recentChat').length ?? 0,
    chatArrayLen: Array.isArray(context?.chat) ? context.chat.length : 0,
    hasOpenChat: hasOpenChat(context),
    panelClass: panel ? panel.className : '',
    panelDisplay,
    panelHeight,
  });
}

/** 捕获原生欢迎页渲染错误（原样调用 console.error，绝不改变 ST 行为）。 */
function installWelcomeConsoleDiagnostics(): void {
  if (welcomeConsoleHookInstalled) return;
  welcomeConsoleHookInstalled = true;

  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]): void => {
    try {
      const text = args
        .map((value) => {
          if (value instanceof Error) return `${value.name}: ${value.message}`;
          try {
            return typeof value === 'string' ? value : JSON.stringify(value);
          } catch {
            return String(value);
          }
        })
        .join(' ');
      if (/Welcome screen error|Error rendering template/i.test(text)) {
        sendTrace('welcome_console_error', { error: text.slice(0, 180) });
      }
    } catch {
      // 诊断失败绝不影响原始 console.error。
    }
    originalError(...args);
  };
}

/** 监听 APP_READY / CHAT_CHANGED，仅做 100ms / 600ms 两次只读采样。 */
function installWelcomeDiagnostics(context: SillyTavernContext): void {
  installWelcomeConsoleDiagnostics();

  const source = context.eventSource;
  const types = context.eventTypes;
  if (!source || !types) return;

  const sample = (label: string): void => {
    window.setTimeout(() => readWelcomeDiagnostics(`${label}:100ms`), 100);
    window.setTimeout(() => readWelcomeDiagnostics(`${label}:600ms`), 600);
  };

  if (types.APP_READY) {
    source.on(types.APP_READY, () => sample('app_ready'));
  }
  if (types.CHAT_CHANGED) {
    source.on(types.CHAT_CHANGED, () => sample('chat_changed'));
  }
}

/* ------------------------------------------------------------------ *
 * TURN_COMPLETED / TURN_ABORTED
 * ------------------------------------------------------------------ */

/** 单次对账的结果分类（供阶段 ② 的提示语分支使用）。 */
interface ReconcileOutcome {
  /** `noop` 表示正文已存在（无需补写）；否则说明确实发生了补写。 */
  action: 'noop' | 'updated' | 'appended';
}

/**
 * 单次对账的可选语义参数。
 *
 * `pendingRecovery: true` 表示这是「首轮跨页交接 / 断联恢复」的补推：正文本来
 * 就该由接管页补写落盘，绝不是异常，因此**绝不再**弹黄色警告惊吓用户。
 */
interface ReconcileAssistantMessageOptions {
  pendingRecovery?: boolean;
}

async function reconcileAssistantMessage(
  reply: string,
  options: ReconcileAssistantMessageOptions = {},
): Promise<ReconcileOutcome> {
  const context = getContext();
  if (!context) return { action: 'noop' };
  const result = await reconcileAssistantMessageInContext(
    context,
    reply,
    currentCharacterName(context),
  );
  const action: ReconcileOutcome['action'] =
    result.action === 'updated'
      ? 'updated'
      : result.action === 'appended'
        ? 'appended'
        : 'noop';
  // 常规回合：补写说明正文此前确实没落全，必须给出黄色提醒。
  // 跨页交接 / 断联恢复（`pendingRecovery: true`）：补写是预期行为，静默处理，
  // 成功提示统一由 `scheduleReconcile` 弹绿色 toast，绝不再误报黄色警告。
  if (result.action !== 'noop' && options.pendingRecovery !== true) {
    toast('warning', '检测到酒馆正文未完整落库，已从 AGY 回执补写并保存。');
  }
  return { action };
}

/**
 * 延迟对账 + 写回确认（阶段 ②）。
 *
 * 无论对账结果是 `noop` / `updated` / `appended`，都必须回传 ACK 与真实
 * chat 长度：`noop` 同样意味着「正文已经存在」，Bridge 必须停止重复补推。
 */
function scheduleReconcile(
  reply: string,
  conversationId: string,
  attempt = 0,
  options: { turnToken?: string; pendingRecovery?: boolean } = {},
): void {
  window.setTimeout(() => {
    if (generating && attempt < 10) {
      scheduleReconcile(reply, conversationId, attempt + 1, options);
      return;
    }
    void (async () => {
      let outcome: ReconcileOutcome = { action: 'noop' };
      try {
        // 把恢复语义透传下去：`pendingRecovery` 补写绝不误弹黄色警告。
        outcome = await reconcileAssistantMessage(reply, {
          pendingRecovery: options.pendingRecovery === true,
        });
      } finally {
        // Step 11.6：正文对账/落盘完成后，上报真实原始 chat 长度，
        // 让 Bridge 回填顶层的 `stChatLengthAfter`（含 1-to-N 插件楼层）。
        const liveContext = getContext();
        const chatLengthAfter = Array.isArray(liveContext?.chat)
          ? liveContext!.chat!.length
          : 0;
        await sendTraceAwait(
          'turn_completed_chat_length',
          { chatLengthAfter, conversationId },
          '',
        );
        // 阶段 ②：显式写回确认，Bridge 立刻清除回复暂存，避免重连重复补推。
        void client.sendWritebackAck({
          conversationId,
          ...(options.turnToken ? { turnToken: options.turnToken } : {}),
          chatLengthAfter,
          clientId,
        });
      }
      if (options.pendingRecovery === true && outcome.action !== 'noop') {
        // 首轮跨页交接 / 断联恢复：补写成功只给温和的绿色提示，绝不惊吓用户。
        toast('success', '已自动补回断联期间完成的 AGY 回复并保存。');
        sendTrace('pending_recovery_synced', { action: outcome.action });
      }
    })();
  }, RECONCILE_DELAY_MS);
}

function handleTurnCompleted(payload: TurnCompletedPayload): void {
  // Step 16：回合结束（含静默待机页分支）立即收口回合准备期。
  endTurnPromptPreparation();
  // 显式接管（`agy_takeover=1`）窗口内：原主控回合结束后立刻重试抢主控，
  // 保证「生成结束后自动接管」不依赖下一条 STATUS_UPDATE 的到达时机。
  maybeRunExplicitTakeover('turn_completed');
  // Step 18：无论生成成功与否，新并行槽位都不再处于「待写入」态：
  // 正文由 `reconcileAssistantMessageInContext` 兜底补写（含新槽位）。
  if (typeof pendingSwipeSlot === 'object') pendingSwipeSlot = null;
  // 静默待机页不得在后台补写 / reload 聊天或弹 toast。
  if (!isLeader) {
    activeTurnToken = '';
    waitingForTurn = false;
    sendTrace('turn_completed_ignored_standby');
    return;
  }
  const reply = String(payload?.assistantReply ?? '');
  const turnToken = String(payload?.turnToken ?? '');
  const convId = String(payload?.conversationId ?? '').trim();

  // 阶段 ②：断联恢复补推分支。手机在生成途中锁屏 / 切后台 / 浏览器被杀重开，
  // 错失了正常的 TURN_COMPLETED；重连后 Bridge 以 `pendingRecovery: true` 补推。
  // 必须严格校验身份后走对账补写，绝不把回复写进其它角色卡 / 聊天。
  if (payload?.pendingRecovery === true) {
    const recoveryContext = getContext();
    const recoveryChatMatched = Boolean(payload.chatId)
      ? currentChatId(recoveryContext) === payload.chatId
      : Boolean(
          payload.characterName &&
            currentCharacterName(recoveryContext) === payload.characterName,
        );
    const recoveryUsable =
      hasOpenChat(recoveryContext) &&
      recoveryChatMatched &&
      !isReallyGenerating(recoveryContext);
    if (!recoveryUsable) {
      // 身份不匹配（用户打开了其它角色卡）时绝不写回，暂存由 Bridge 保留。
      sendTrace('pending_recovery_skipped', {
        hasOpenChat: hasOpenChat(recoveryContext),
        chatMatched: recoveryChatMatched,
        generating: isReallyGenerating(recoveryContext),
      });
      return;
    }
    if (reply) {
      scheduleReconcile(reply, convId || activeConversationId, 0, {
        turnToken,
        pendingRecovery: true,
      });
    }
    return;
  }

  // 本客户端执行的回合：走原有对账流程。
  if (!turnToken || turnToken === activeTurnToken) {
    activeTurnToken = '';
    waitingForTurn = false;
    activeConversationId = String(payload?.conversationId ?? activeConversationId);
    setPhase('synced');
    toast('success', '已同步 AGY 会话回复到酒馆。');

    if (reply) {
      scheduleReconcile(reply, activeConversationId, 0, { turnToken });
    }
    flushPendingConnectionSwitch();
    return;
  }

  // 其它面板执行的回合：仅当本面板打开了同一个聊天时才自动从磁盘刷新。
  // 欢迎页（无角色/群聊）绝不调用 reloadCurrentChat()，否则会清掉 welcomePanel。
  const context = getContext();
  if (!hasOpenChat(context)) return;

  const sameChat = Boolean(payload.chatId)
    ? currentChatId(context) === payload.chatId
    : Boolean(
        payload.characterName &&
          currentCharacterName(context) === payload.characterName,
      );

  if (!sameChat || isReallyGenerating(context)) return;

  window.setTimeout(() => {
    try {
      const reload = getContext()?.reloadCurrentChat;
      if (typeof reload !== 'function') return;
      Promise.resolve(reload()).catch((error: unknown) => {
        console.warn('[agy-tavern-bridge] reloadCurrentChat failed', error);
      });
    } catch (error) {
      console.warn('[agy-tavern-bridge] reloadCurrentChat failed', error);
    }
  }, 600);
}

function handleTurnAborted(payload: TurnAbortedPayload): void {
  // 收口之前先记录：用户点停止时 `generating` 往往还没置 true，真正卡住的
  // 是「已派发 PREPARE_TURN、酒馆正在跑发送前召回」的准备期。
  const wasPreparingPrompt = isTurnPromptPreparationActive();
  // Step 16：回合中止立即收口回合准备期，绝不长期抑制正常捕获。
  endTurnPromptPreparation();
  // Step 18：并行 Swipe 被中止时新槽位往往还没写入正文，必须安全回退到
  // 最后一个真实版本，绝不留下空白占位死槽（`swipe_id === swipes.length`）。
  // `typeof` 守卫：该函数体会被单测放进隔离沙箱执行，沙箱内没有模块级状态。
  if (typeof pendingSwipeSlot === 'object' && pendingSwipeSlot) {
    const { mesIndex, turnToken } = pendingSwipeSlot;
    pendingSwipeSlot = null;
    if (!turnToken || turnToken === activeTurnToken) {
      rollbackPendingSwipeSlot(mesIndex);
    }
  }
  activeTurnToken = '';
  waitingForTurn = false;
  activeConversationId = String(payload?.conversationId ?? activeConversationId);

  // 静默待机页只做本地清理，绝不 stopGeneration / 写 DOM / 弹 toast。
  if (!isLeader) {
    sendTrace('turn_aborted_ignored_standby');
    return;
  }

  // 只要真实生成中、或召回准备期还没收口，就必须联动酒馆官方停止入口：
  // `stopGeneration()` 会中止 ST 自己的 AbortController 并派发
  // GENERATION_STOPPED，让准备期中的召回 / 请求立即收尾，而不是空耗到结束。
  // 这里只用官方 API，绝不触碰任何第三方弹窗 DOM / 私有按钮。
  if (generating || isReallyGenerating(getContext()) || wasPreparingPrompt) {
    try {
      getContext()?.stopGeneration?.();
    } catch {
      // 忽略。
    }
    // 官方停止是异步收尾的，用真实状态回刷本地标记，避免下一轮被误判为仍在生成。
    generating = isReallyGenerating(getContext());
  }

  const textarea = document.querySelector<HTMLTextAreaElement>('#send_textarea');
  if (textarea) textarea.value = '';

  const reason = String(payload?.reason ?? '回合已中止');
  setPhase(appEnabled ? 'ready' : 'off', `回合中止：${reason}`);
  window.setTimeout(() => bar?.setDetail(null), 4_000);

  // 中止生成后 ST 常残留一条 mes === "" 的空助手占位；延迟等待 ST 收尾再清理。
  window.setTimeout(() => {
    void pruneTrailingEmptyAssistantMessage();
  }, 250);
  flushPendingConnectionSwitch();
}

/* ------------------------------------------------------------------ *
 * SSE 事件
 * ------------------------------------------------------------------ */

function updateLastEventId(envelope: BridgeEventEnvelope): void {
  if (typeof envelope?.eventId === 'number' && envelope.eventId > lastEventId) {
    lastEventId = envelope.eventId;
  }
}

async function onHello(
  payload: BridgeHelloPayload,
  envelope: BridgeEventEnvelope,
): Promise<void> {
  updateLastEventId(envelope);
  handleStaleBindingNotice(payload?.staleBindingNotice, 'hello');
  if (client.isStandaloneWindow()) {
    // 独立窗口：BridgeClient 已在 emit 前吸收 activeConversationId；
    // 这里统一按最新绑定状态渲染，绝不用旧 hash 会话的 HELLO 覆盖。
    applyRemoteBindingState(client.getBindingState());
    const active = client.getBindingState().activeConversationId;
    if (active && active !== String(payload?.conversationId ?? '')) {
      // 旧 URL hash 打开、左侧已切到新会话：只补拉一次当前活跃会话配置。
      void loadInitialUiConfig();
    }
  } else {
    applyEnabledState(payload?.enabled === true);
    applyLayerStatusFields(payload);
  }
  if (payload?.bridgeV1Url && payload?.bridgeModel) {
    lastBinding = createConnectionBinding(payload);
  }
  if (payload?.activeTurnState === 'awaiting_completion') {
    setPhase('waiting');
  } else if (payload?.activeTurnState === 'awaiting_prompt') {
    setPhase('preparing');
  }

  // 启动初始化：先静默建好 Profile；仅当明确 enabled=true 才自动切入。
  // 欢迎页 / Recent Chats / 角色聊天打开完全交给 ST 原生逻辑，扩展绝不代劳。
  void syncBridgeConnectionOnStartup({
    enabled: payload?.enabled === true,
    binding: lastBinding,
  });

  // Step 17：`!init` / `!initq` / `!on` 生效后（HELLO 绑定到会话），
  // 把玩家在关闭态 / 旧会话就已点好的行动选项补同步，`!go` 才能接力。
  if (payload?.enabled === true) {
    window.setTimeout(() => syncExistingCardActionToServer(), 0);
  }
}

function onStatusUpdate(
  payload: StatusUpdatePayload,
  envelope: BridgeEventEnvelope,
): void {
  updateLastEventId(envelope);

  // 显式接管（`agy_takeover=1`）优先级最高：任何状态刷新都先尝试抢主控，
  // 只有它不满足（已主控 / 窗口结束）时才走下面的常规自动接管判定。
  maybeRunExplicitTakeover('status_update');

  // Step 14-Fix6：页面就绪且可见时，只在服务端**无存活主控**时自动申请接管；
  // 主控在线（含后台隐藏）时绝不抢权，固定 onlyIfLeaderHidden 由服务端二次校验。
  if (
    pageReady &&
    !isLeader &&
    isPageVisible() &&
    leaderClientId === ''
  ) {
    maybeAutoClaimHiddenLeader();
  }

  // Step 14-Fix9：清理提示先处理（presenter 内部完成作用域过滤 + 去重）。
  // 即使这条 STATUS_UPDATE 属于其它会话，`conversation_missing` 的全局
  // 清理通知也必须在当前面板可见。
  handleStaleBindingNotice(payload?.staleBindingNotice, 'status_update');

  // Step 14-Fix9：宿主面板严格过滤其它 AGY 会话的状态快照。
  // 必须在 adopt / applyEnabledState / applyLayerStatusFields 之前返回，
  // 绝不让别的会话的 pausedByMismatch（「应切回 ...」）或绑定身份串到本面板。
  if (
    isForeignHostConversationPayload(payload, {
      standaloneWindow: client.isStandaloneWindow(),
      hostConversationId,
    })
  ) {
    sendTrace('status_ignored_foreign_conversation', {
      cid: shortId(effectivePayloadConversationId(payload)),
    });
    return;
  }

  // 服务端显式重绑（!init / !on）：只采纳与宿主 / 当前跟随会话一致的 ID，
  // 绝不把 URL hash 改写成另一个 AGY 会话。
  adoptBoundConversationId(payload?.boundConversationId, payload);

  if (client.isStandaloneWindow()) {
    // 独立窗口：会话跟随与绑定状态已在 BridgeClient 内完成；
    // 这里只重新渲染，绝不重建 SSE / 刷新页面（零闪烁、毫秒级响应）。
    // 例外：payloadConversationId 与 conversationId 错配的迟到快照，
    // 若当前酒馆聊天已匹配某个活跃绑定，宁可保持现状也绝不闪一下暂停态。
    if (
      isMismatchedStatusSnapshot(payload) &&
      currentChatMatchesActiveBinding()
    ) {
      sendTrace('status_ignored_stale_mismatch', {
        cid: shortId(effectivePayloadConversationId(payload)),
      });
      return;
    }
    applyRemoteBindingState(client.getBindingState());
    applyServerPendingCardAction(payload?.pendingCardAction);
    return;
  }

  // 内置 Aux Pane：其它会话的开关变化不得影响本面板（hostBound 精确隔离）。
  // Step 4 修复：已绑定宿主会话时，空归属的空广播（服务端切走其它对话时的
  // `broadcastStatus('')` / `leaving` 全局空载荷）与其它会话的快照都必须直接
  // 忽略；旧判据只拦「非空且不相等」，空串会穿透并把本面板刷成 `appEnabled=false`。
  // 唯一例外：用户显式全局熄灯（`topLevelEnabled === false`）必须照常生效，
  // 空白 `+` 页（`!hostBound`）与独立窗口维持原有语义不变。
  const boundHostConversationId = hostBound ? hostConversationId.trim() : '';
  const targetConversationId = effectivePayloadConversationId(payload);
  if (
    boundHostConversationId &&
    payload?.topLevelEnabled !== false &&
    (!targetConversationId || targetConversationId !== boundHostConversationId)
  ) {
    sendTrace('status_ignored_empty_or_foreign_conversation', {
      cid: shortId(targetConversationId),
      host: shortId(boundHostConversationId),
    });
    return;
  }
  // 空白 `+` 页（`!hostBound`）保持原有语义：只拦其它会话的明确快照。
  if (targetConversationId && targetConversationId !== hostConversationId) {
    return;
  }

  applyEnabledState(payload?.enabled === true);
  applyLayerStatusFields(payload);
  // 会话模型：同样只采纳属于本面板 / 全局的状态快照（上面的串台过滤已生效）。
  applyModelFields(payload);
  // Step 4 晚到竞态：内置 Aux Pane 的 `page_ready` 往往早于本页首个
  // STATUS_UPDATE，绑定角色与开关到齐后补一次自动打开判定。
  void autoOpenBoundChatIfWelcome();
  // 中途停止 / 取消未落层后，服务端会把被 `!go` 消费的原始卡片恢复到暂存
  // 并随状态广播下发；这里按需点亮底栏捕获条（已有本地捕获或用户草稿时绝不覆盖）。
  applyServerPendingCardAction(payload?.pendingCardAction);
  // Step 17：STATUS_UPDATE 生效（含 `!init` / `!initq` / `!on` 绑定到新会话）
  // 后补同步一次已有草稿；签名去重保证普通广播绝不刷请求。
  if (payload?.enabled === true) {
    window.setTimeout(() => syncExistingCardActionToServer(), 0);
  }
}

/* ------------------------------------------------------------------ *
 * BACKGROUND_LLM_REJECTED：后台扩展调用主 API 被安全拦截
 * ------------------------------------------------------------------ */

const BG_REJECT_TOAST_TITLE = 'Antigravity Tavern 安全拦截';

/** 原生 toastr 不可用时静默降级；绝不影响 SSE 主链路。 */
function showBackgroundRejectToast(message: string): void {
  try {
    const warning = window.toastr?.warning;
    if (typeof warning !== 'function') return;
    warning.call(window.toastr, message, BG_REJECT_TOAST_TITLE, {
      timeOut: 10_000,
      extendedTimeOut: 4_000,
      closeButton: true,
    });
  } catch {
    // 仅保留状态条徽标。
  }
}

/** 点击状态条徽标时再次展示最近一次完整引导文案。 */
function showLatestBackgroundRejectNotice(): void {
  const text =
    bgRejectTracker.noticeText ||
    formatBackgroundRejectNotice(null, bgRejectTracker.rejectedCount);
  showBackgroundRejectToast(text);
}

/**
 * 处理服务端 `BACKGROUND_LLM_REJECTED` 事件。
 *
 * 1. 前端二次节流：冷却期内仍更新累计次数与徽标，但不重复弹 Toast；
 * 2. 状态条徽标常驻，避免用户在看左侧 Antigravity 面板时错过短暂 Toast；
 * 3. 追踪只上报次数与状态码，绝不包含正文 / 密钥 / 请求路径。
 */
function handleBackgroundLlmRejected(
  payload: BackgroundLlmRejectedPayload,
): void {
  try {
    if (!payload || typeof payload !== 'object') return;
    // 静默待机页不弹 toast；主控页负责用户提示。
    if (!isLeader) {
      sendTrace('background_reject_ignored_standby');
      return;
    }

    const result = bgRejectTracker.handle(
      payload,
      Date.now(),
      payload.cooldownMs,
    );
    bgRejectPill?.show(result.rejectedCount, result.text);
    if (result.showToast) showBackgroundRejectToast(result.text);

    // Step 15：展示直发捕获条。若刚抓到内容更丰富的正文捕获，
    // `notifyCardTriggerCaptured()` 会保留正文条，绝不用直发提示覆盖。
    if (notifyCardTriggerCaptured()) {
      sendTrace('card_trigger_captured');
    }

    const statusCode = Number(payload.statusCode);
    sendTrace('background_llm_rejected', {
      rejectedCount: result.rejectedCount,
      statusCode: Number.isFinite(statusCode) ? statusCode : 400,
    });
  } catch (error) {
    console.warn('[agy-tavern-bridge] background reject notice failed', error);
  }
}

/* ------------------------------------------------------------------ *
 * 心跳
 * ------------------------------------------------------------------ */

/**
 * 首轮心跳是否顺带申请主控（Step 14-Fix3 / 14-Fix6）。
 *
 * 普通新开页面**不再无条件强踢现有可见主控**：只有页面已就绪、可见、
 * 当前不是主控，且服务端**没有存活主控**（`leaderClientId === ''`）时才申请；
 * 主控在线但后台隐藏（`leaderVisible === false`）时绝不申请。
 * 服务端心跳侧按 `onlyIfLeaderHidden` 语义二次校验。
 */
function shouldClaimLeaderOnHeartbeat(): boolean {
  if (!startupLeaderClaimPending) return false;
  if (!pageReady || !isPageVisible() || isLeader) return false;
  if (Date.now() - pageReadyAtMs > STARTUP_CLAIM_WINDOW_MS) return false;
  return leaderClientId === '';
}

/**
 * 构造心跳中的末尾助手楼层 swipe 字段（仅在已打开聊天时调用）。
 *
 * 与 `shouldInterceptSwipeRight` 共用 {@link readTailSwipeState} 的判定，
 * 保证前端「是否会触发新生成」和服务端「Case C 识别」永远看到同一份状态。
 */
function heartbeatTailSwipeFields(
  context: SillyTavernContext | null,
): { tailIsAssistant: boolean; tailSwipeCount: number; tailSwipeIndex: number } {
  const tail = readTailSwipeState(context);
  if (!tail.tailIsAssistant) {
    return { tailIsAssistant: false, tailSwipeCount: 0, tailSwipeIndex: 0 };
  }
  return {
    tailIsAssistant: true,
    tailSwipeCount: tail.tailSwipeCount,
    tailSwipeIndex: tail.tailSwipeIndex,
  };
}

/** 构造当前心跳载荷：欢迎页 / 无打开聊天时身份字段强制空串。 */
function buildHeartbeatPayload(): HeartbeatPayload {
  const context = getContext();
  generating = isReallyGenerating(context);
  const open = hasOpenChat(context);
  const conversationId = currentUiConversationId();
  // Step 16：已经打开了聊天即说明冷启动完成，绝不再上报 appReady=false。
  if (open) markStAppReady('open_chat');
  // Step 14-Fix3：待机持续超过阈值后，内存可能已被其它主控页改写。
  // 这里按心跳节奏评估，加载页阶段绝不生效。
  evaluateStandbyStaleness();

  return {
    clientId,
    // Step 16：显式声明酒馆前端是否已完成冷启动。旧服务端忽略该字段，
    // 显式 false 时服务端只记录在线状态、跳过 right_switch 对账。
    appReady: heartbeatAppReady(context),
    // 独立窗口上报实时跟随的活跃会话；内置面板严格上报宿主绑定 ID。
    conversationId: conversationId || undefined,
    hostBound: client.isStandaloneWindow() ? Boolean(conversationId) : hostBound,
    // 欢迎页 / 无打开聊天必须上报空串，绝不残留上一位角色或聊天。
    characterName: open ? currentCharacterName(context) : '',
    chatId: open ? currentChatId(context) : '',
    avatar: open ? currentAvatar(context) : '',
    hasOpenChat: open,
    // Step 14-Fix2 / 14-Fix6：主控隐藏后 1.2s 宽限期内仍按可见上报，给防抖
    // 落盘留时间；宽限期结束后按真实隐藏上报，仅用于状态观察 / failover 选
    // 可见候选——服务端绝不据此让其它页抢走存活主控。
    // Step 4：空白页交接给新对话的 15 秒让位窗口内强制上报 visible=false，
    // 避免 2 秒定时心跳反悔翻回 visible=true 阻断新 Aux Pane 接棒。
    visible:
      Date.now() < handoffYieldedUntil
        ? false
        : isLeader
          ? Date.now() < leaderHiddenGraceUntil || document.visibilityState === 'visible'
          : document.visibilityState === 'visible',
    chatLength: Array.isArray(context?.chat) ? context.chat.length : 0,
    generating,
    apiConnected: isApiConnected(),
    lastEventId,
    // Step 18：服务端据此识别「并行 Swipe」与 Case C（末尾助手楼层 + 已翻到
    // 最后一页 = 玩家点 `>` 会触发新生成）。欢迎页 / 无聊天时一律省略，
    // 既有旧服务端忽略这些可选字段即可。
    ...(open ? heartbeatTailSwipeFields(context) : {}),
    // Step 14-Fix6：仅在服务端确无存活主控时才顺带申请，绝不互踢存活主控。
    ...(shouldClaimLeaderOnHeartbeat() ? { claimLeader: true } : {}),
  };
}

/** 上报心跳前先按 ST 官方标志校准真实生成态。 */
function sendHeartbeat(): void {
  const payload = buildHeartbeatPayload();
  // 一旦真的带上 claim 即视为启动探测已消费；未就绪时保留 pending，
  // 交由「就绪窗口内首次无存活主控」的心跳申请。
  // 本页已是主控 / 已确认存在存活主控（含后台隐藏）时，同样结束本次启动探测。
  if (payload.claimLeader === true || isLeader) {
    startupLeaderClaimPending = false;
  } else if (pageReady && leaderClientId !== '') {
    startupLeaderClaimPending = false;
  }
  void client
    .heartbeat(payload)
    .then((response) => {
      // Step 14-Fix8：心跳响应是获取「是否真有其它 clientId 上台」最及时
      // 的通道（后台节流恢复后第一拍即可拿到），必须逐拍喂给判定器。
      observeLeaderSnapshot(response);
      // Step 14-Fix9：心跳响应也可能携带失效绑定清理提示（去重展示）。
      handleStaleBindingNotice(response?.staleBindingNotice, 'heartbeat');
    })
    .catch(() => {
      if (appEnabled) setPhase('reconnecting');
    });
}

/**
 * 后台静默页心跳降频（Step 14-Fix2）。
 *
 * `!isLeader && document.visibilityState === 'hidden'` 时拉长到 15 秒，
 * 降低隐藏僵尸 WebView 的 CPU / 日志开销；一旦可见或成为主控立即恢复正常。
 */
function desiredHeartbeatInterval(): number {
  if (!isLeader && !isDocumentVisible()) return STANDBY_HIDDEN_HEARTBEAT_MS;
  return ACTIVE_HEARTBEAT_MS;
}

/** 按当前主控 / 可见性重建心跳定时器（间隔不变时保持原定时器）。 */
function syncHeartbeatInterval(): void {
  if (heartbeatTimer === null) return;
  const next = desiredHeartbeatInterval();
  if (next === heartbeatIntervalMs) return;
  window.clearInterval(heartbeatTimer);
  heartbeatIntervalMs = next;
  heartbeatTimer = window.setInterval(sendHeartbeat, next);
}

/**
 * 即时心跳（Step 13B）：`CHAT_CHANGED` / `APP_READY` 等事件调用。
 *
 * - 30ms 微防抖由 `BridgeClient.sendHeartbeatNow()` 保证同 tick 只发一次；
 * - 80ms 复核：ST 内部聊天状态可能异步刷新，再按最新上下文校验一次，
 *   确保 `characterName` / `chatId` / `hasOpenChat` 100% 准确。
 */
function sendHeartbeatNow(): void {
  client.sendHeartbeatNow(buildHeartbeatPayload(), 30);
  if (heartbeatNowVerifyTimer !== null) {
    window.clearTimeout(heartbeatNowVerifyTimer);
  }
  heartbeatNowVerifyTimer = window.setTimeout(() => {
    heartbeatNowVerifyTimer = null;
    sendHeartbeat();
  }, 80);
}

/**
 * 前台唤醒是否应立刻补发一次心跳（阶段 ②）。
 *
 * 三重前置：主控在岗、SSE 长连接正常、当前没有真实的生成在跑。
 * 任一不满足都交回常规心跳节奏，绝不在生成途中插入额外请求。
 */
function maybeImmediateForegroundHeartbeat(): boolean {
  if (!isLeader) return false;
  if (isReallyGenerating(getContext())) return false;
  if (waitingForTurn || activeTurnToken.length > 0) return false;
  try {
    return client.isSseOpen();
  } catch {
    return false;
  }
}

function startHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  // Step 16 冷启动兜底：扩展可能晚于 SillyTavern 的 APP_READY 注入，
  // 监听挂上时事件早已派发完毕。8s 内仍未收到 APP_READY 且仍无打开聊天时，
  // 必须主动把前端标记为就绪，否则心跳会永久携带 appReady=false。
  window.setTimeout(() => {
    if (stAppReady) return;
    markStAppReady('fallback_timeout');
  }, ST_APP_READY_FALLBACK_MS);
  heartbeatIntervalMs = desiredHeartbeatInterval();
  heartbeatTimer = window.setInterval(sendHeartbeat, heartbeatIntervalMs);

  // 页面刚启动：允许首轮心跳在「页面就绪 + 可见 + 无可见主控」时顺带
  // 申请主控。Step 14-Fix3：普通新开页绝不再无条件强踢现有可见主控；
  // 真正是否携带 `claimLeader` 由 `shouldClaimLeaderOnHeartbeat()` 逐次判定。
  // 若本页是接管重载后的新页，改由显式 claim 锁定主控，绝不并发抢权。
  startupLeaderClaimPending = !reloadedForReclaim && isDocumentVisible();
  sendHeartbeat();

  document.addEventListener('visibilitychange', () => {
    // 切换 AGY 对话面板时立即刷新服务端主节点优先级。
    // Step 14-Fix6：主控在线（含后台隐藏）期间绝不丢权，自动申请严格仅在
    // 服务端无存活主控（`leaderClientId === ''`）时生效。
    // Step 14-Fix3：统一走 maybeAutoClaimHiddenLeader()（内含 pageReady +
    // 可见性 + 无存活主控前置守卫），绝不无条件抢权。
    if (isDocumentVisible()) {
      syncHeartbeatInterval();
      handleMainVisibilityChange();
      maybeAutoClaimHiddenLeader();
      void sendHeartbeat();
      // 阶段 ②：手机切回前台立即心跳一次（毫秒级），让锁屏期间完成的回复
      // 立刻补写回，或让排队中的 `/prepare` 立刻被派发。仅 SSE 正常且不在
      // 生成中时触发，绝不与官方生成链路抢时序。
      if (maybeImmediateForegroundHeartbeat()) {
        sendTrace('foreground_immediate_heartbeat');
        sendHeartbeatNow();
      }
      return;
    }

    // 变为隐藏：
    // - 主控页先 flush 落盘，并等 1200ms 确认仍隐藏才上报 visible:false
    //   供状态观察 / failover 选可见候选；因为服务端不再据此让其它页抢权，
    //   本页切回前台时零静默待机、零强制刷新；
    // - 静默页只做心跳降频，绝不发请求打扰服务端。
    if (isLeader) {
      handleMainVisibilityChange();
    } else {
      syncHeartbeatInterval();
    }
  });
}

/**
 * 主控隐藏 1200ms 后的显式上报：强制 `visible: false`。
 *
 * Step 14-Fix6 方案 2：该上报仅用于状态观察 / failover 选可见候选，
 * **绝不**授权其它待机页自动抢权（服务端对存活主控一律拒绝自动申请）。
 * 不等待下一次常规心跳。主控切回前台时因为从未失去主控，零静默待机。
 */
function sendHiddenLeaderHeartbeat(): void {
  const payload = buildHeartbeatPayload();
  payload.visible = false;
  void client
    .heartbeat(payload)
    .then((response) => {
      handleStaleBindingNotice(response?.staleBindingNotice, 'hidden_heartbeat');
    })
    .catch(() => {
      // 失败交给常规心跳重试。
    });
}

/**
 * 主控隐藏前 1.2s 落盘兜底（Step 14-Fix2 / 14-Fix6）。
 *
 * 解决「刚切预设立刻切会话」的防抖保存丢失：ST 的 `saveSettingsDebounced`
 * 可能在页面隐藏后不再触发；这里先 flush 一次，再等 1200ms 确认仍隐藏，
 * 才上报 `visible: false` 供服务端记录主控可见性（不涉及主控交接）。
 * 主控在线期间绝不因隐藏丢权，切回前台时零静默待机、零强制刷新。
 */
function handleMainVisibilityChange(): void {
  if (hiddenReportTimer !== null) {
    window.clearTimeout(hiddenReportTimer);
    hiddenReportTimer = null;
  }
  if (!isLeader) {
    leaderHiddenGraceUntil = 0;
    // 静默页重新可见：仅当服务端确无存活主控时安静尝试接管（服务端仍会二次校验）。
    if (isDocumentVisible()) {
      if (leaderClientId === '') maybeAutoClaimHiddenLeader();
    }
    return;
  }
  if (isDocumentVisible()) {
    leaderHiddenGraceUntil = 0;
    return;
  }

  flushSettingsBeforeHidden();
  leaderHiddenGraceUntil = Date.now() + HIDDEN_REPORT_DELAY_MS;
  hiddenReportTimer = window.setTimeout(() => {
    hiddenReportTimer = null;
    if (isLeader && !isDocumentVisible()) {
      sendTrace('leader_hidden_reported', { delayMs: HIDDEN_REPORT_DELAY_MS });
      sendHiddenLeaderHeartbeat();
    }
  }, HIDDEN_REPORT_DELAY_MS);
}

/* ------------------------------------------------------------------ *
 * 状态条动作
 * ------------------------------------------------------------------ */

async function onToggle(): Promise<void> {
  // 静默待机页的切换按钮已被 UI 隐藏；这里再做零副作用兜底（无 toast）。
  if (!isLeader) {
    sendTrace('toggle_ignored_standby');
    return;
  }
  // 免初始化自动预建期间避免连点重复开档（开启分支最坏多等一次请求）。
  if (toggleInFlight) return;
  toggleInFlight = true;
  try {
    await runToggle();
  } finally {
    toggleInFlight = false;
  }
}

async function runToggle(): Promise<void> {
  const next = !appEnabled;
  const context = getContext();
  const open = hasOpenChat(context);
  let targetConversationId = currentUiConversationId();

  // P0 空白 `+` 页防误绑：Aux Pane 解锁态下本页尚无宿主会话 ID 时，开启桥接
  // **绝不**走 `client.toggle()`。服务端会在缺省 conversationId 时回退绑定全局
  // `activeConversationId`，把另一个仍在开发中的会话误绑成酒馆会话。
  // 这里无条件先走预约（`preferCreate: false`）：壳页在用户回车首句时一步开新档，
  // 绑定目标由新建会话自己决定，绝不借用任何全局活跃会话。
  if (next && shouldArmNextSessionForBlankPage()) {
    // 未打开酒馆聊天时函数内部只做温和引导，绝不下发 toggle 请求。
    await armNextSessionForBlankPage();
    return;
  }

  // 独立窗口处于设置页 / 空白页：先复核一次服务端最新配置。
  // Step 13C：旧会话 leaving 后的 2–3 秒空窗期绝不直接报错；若过渡窗内
  // 已拿到新 activeConversationId，则立即继续正常显式绑定。
  if (next && client.isStandaloneWindow() && !targetConversationId) {
    let activeConversation = '';
    let stillSwitching = switchingLeft;
    try {
      const config = await client.fetchConfig();
      activeConversation = String(config?.activeConversationId ?? '').trim();
      stillSwitching = config?.switchingLeft === true || switchingLeft;
      if (!activeConversation && stillSwitching) {
        // 600ms 短等一次：覆盖宿主 GET 正在路上的常见 2–3 秒切换窗口。
        await delay(600);
        const confirmed = await client.fetchConfig();
        activeConversation = String(confirmed?.activeConversationId ?? '').trim();
        stillSwitching = confirmed?.switchingLeft === true;
      }
    } catch {
      // 配置接口暂不可达时保留本地过渡态，走温和提示而非硬报错。
    }

    if (activeConversation) {
      targetConversationId = activeConversation;
      client.adoptConversationId(activeConversation);
      switchingLeft = false;
      try {
        // 按最新活跃会话拉一次完整配置，立即更新按钮与绑定身份。
        const fresh = await client.fetchConfig(activeConversation);
        switchingLeft = fresh?.switchingLeft === true;
        client.applyServerPayload(fresh);
        applyRemoteBindingState(client.getBindingState());
      } catch {
        // 配置拉取失败不阻塞显式绑定：后续 setEnabled 仍会携带新会话。
      }
      refreshLayerBadge();
    } else {
      // 独立浏览器 + 酒馆里已打开聊天 + AGY 停在空白 New Conversation 页：
      // **绝不**直接弹「请先在 AGY 选中具体对话」把用户挡回去。这里先走免初始化
      // 自动预建（0 打字一步建档并绑定）；LS 不可用时它会自动降级为预约并给出
      // 明确提示。只有预建真的失败时才落回下面的初始化引导。
      if (!stillSwitching && open) {
        const auto = await autoPrecreateForToggle();
        if (auto === 'bound') {
          // 服务端已预建并直接绑定（同时持久化开关）：补齐本地开启态与配置联检，
          // 绝不重发 toggle，避免二次重绑覆盖刚建立的新会话绑定。
          applyEnabledState(true);
          void ensureBridgeReady({ silent: true });
          sendHeartbeatNow();
          return;
        }
        if (auto === 'pending') {
          // 预约槽位与用户提示均由 autoPrecreateForToggle() 落地：安静收口。
          return;
        }
      }
      switchingLeft = stillSwitching;
      applyEnabledState(false);
      refreshLayerBadge();
      toast(
        stillSwitching ? 'info' : 'warning',
        stillSwitching
          ? 'AGY 会话切换仍在同步中，请稍候 1–2 秒，或直接在 AGY 发消息即可自动同步'
          : '请先在 AGY 选中具体对话，再开启桥接',
      );
      return;
    }
  }

  try {
    const result = await client.setEnabled(next, {
      conversationId: targetConversationId || undefined,
      clientId,
      // 欢迎页明确传空串；服务端据此清空旧绑定而不是误用上一位角色。
      characterName: open ? currentCharacterName(context) : '',
      chatId: open ? currentChatId(context) : '',
      avatar: open ? currentAvatar(context) : '',
    });

    if (result.requiresActiveConversation === true) {
      applyEnabledState(false);
      toast(
        'warning',
        result.message ?? '请先在 AGY 选中具体对话，再开启桥接',
      );
      return;
    }

    // 服务端确认目标 AGY 会话已被删除（`/ui/toggle` 的准实时清理分支）：
    // 立刻把本页退回空白 `+` 页，忘掉已死的 hostConversationId，
    // 否则用户必须先点一次 `+` 才能再次「开启桥接」。
    // 注：服务端契约携带 `error` 字段，而 `UiToggleResponse` 类型暂未声明它
    // （bridge-client.ts 不在本次改动范围内），这里按运行时载荷安全读取。
    const toggleError = String(
      (result as { error?: unknown } | null | undefined)?.error ?? '',
    ).trim();
    if (toggleError === 'conversation_deleted') {
      resetToBlankAuxPage('conversation_deleted');
      // Aux Pane 解锁态：删除即意味着用户想开新档，直接帮他把预约做掉，
      // 第一次点击就能进入「已就绪」状态，绝不再要求第二次点击。
      if (auxPaneBridge.isHostCapable()) {
        await armNextSessionForBlankPage();
        return;
      }
      toast(
        'warning',
        result.message || '目标 AGY 会话已不存在，请新建会话后重新开启桥接',
      );
      return;
    }

    // 空白草稿页尚无 conversationId：服务端拒绝创建全局通配开关。
    // 免初始化路径优先：有打开的角色聊天时直接预建同名空白会话并绑定聚焦，
    // 用户无需切到官方输入框敲 !init；LS 不可用时服务端自动降级为预约。
    if (result.requiresInit === true) {
      const auto = await autoPrecreateForToggle();
      if (auto === 'bound') {
        // 预建已由服务端直接绑定并持久化开关：补齐本地开启态与配置联检，
        // 绝不重发 toggle（避免二次重绑覆盖刚建立的新会话绑定）。
        applyEnabledState(true);
        void ensureBridgeReady({ silent: true });
        sendHeartbeatNow();
        return;
      }
      if (auto === 'pending') return;
      applyEnabledState(false);
      toast(
        'warning',
        result.message ??
          '当前新会话尚未初始化 ID，请在 AGY 输入框发送 !init（或 !on）开启当前会话桥接',
      );
      return;
    }

    // 主动重绑结果优先落到本地，避免等待 SSE 往返造成按钮闪烁。
    pausedByMismatch = result.pausedByMismatch === true;
    mismatchReason = pausedByMismatch ? mismatchReason : '';
    if (result.enabled === true) {
      // 新服务端会同时下发绑定目标；旧服务端缺字段时保留本地已知身份，
      // 但显式空串（欢迎页重绑）仍按服务端结果清空。
      if (
        result.boundCharacterName !== undefined ||
        result.boundChatId !== undefined
      ) {
        boundCharacterName = String(result.boundCharacterName ?? '');
        boundChatId = String(result.boundChatId ?? '');
      }
    }

    // 用户点击「关闭桥接」属于显式还原：允许突破 paused / switching 限制。
    applyEnabledState(
      result.enabled === true,
      next === false ? 'local' : 'remote',
    );
    refreshLayerBadge();
    // 开启桥接即自动联检：重启后新的 bridgeSecret 会在此同步进 secrets.json 并 Connect。
    if (result.enabled === true) {
      void ensureBridgeReady({ silent: true });
      // 立即用显式重绑后的身份校准服务端观测。
      sendHeartbeatNow();
    }
    if (result.enabled) {
      const boundTarget = formatBoundTargetLabel(
        boundCharacterName,
        boundChatId,
      );
      // Step 17：明确告知这次绑定归属哪个 AGY 会话，避免跨会话误判。
      const scopeHint = formatConversationScopeHint(
        formatConversationShortId(currentUiConversationId()),
      );
      if (boundTarget) {
        toast('success', `已绑定到「${boundTarget}」${scopeHint}`);
      } else {
        toast('info', `桥接已开启 · 待选择聊天${scopeHint}`);
      }
    } else {
      toast('info', '桥接已关闭');
    }
    // 关闭桥接后按钮必然隐藏：顺手解除武装态，绝不让「确认换新？」残留。
    if (result.enabled !== true) disarmFreshSessionConfirm();
    if (!result.enabled) {
      if (generating) {
        try {
          getContext()?.stopGeneration?.();
        } catch {
          // 忽略。
        }
      }
      // 关闭桥接后等待 ST 收尾，清理中止回合残留的空助手占位。
      window.setTimeout(() => {
        void pruneTrailingEmptyAssistantMessage();
      }, 250);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setPhase('error', `切换失败：${message}`);
    toast('error', `切换失败：${message}`);
  }
}

async function onBind(): Promise<void> {
  if (!isLeader) {
    sendTrace('bind_ignored_standby');
    return;
  }
  setPhase('preparing', '正在切换到 AGY 配置…');
  try {
    // 手动「切至 AGY 配置」强制执行 autoBind + Profile 激活，绝不复用旧的短路结果。
    const ready = await ensureAutoBoundAndConnected({ silent: false });
    if (!ready) throw new Error('酒馆尚未连接到 AGY Bridge API');
    setPhase(appEnabled ? 'ready' : 'off', '已切换到 AGY 配置');
    refreshProfileLabel();
    window.setTimeout(() => bar?.setDetail(null), 2_500);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setPhase('error', `切换失败：${message}`);
    toast('error', `切换 AGY 配置失败：${message}`);
  }
}

/**
 * 手动「还原原 API」：
 * 1. 若桥接仍开启，先显式关闭（关闭请求失败也继续本地还原）；
 * 2. 还原用户原 Connection Profile，并调用 Worker A `/restore-api` 还原运行时 Secret；
 * 3. 刷新面板连接配置显示。
 */
async function onRestoreApi(): Promise<void> {
  // 静默待机页的「还原原 API」按钮已被隐藏；零副作用兜底。
  if (!isLeader) {
    sendTrace('restore_ui_ignored_standby');
    return;
  }
  // 生成中绝不切配置：登记到回合结束后执行，先给用户明确反馈。
  if (isTurnInProgress()) {
    pendingRestoreAfterTurn = true;
    pendingRestoreExplicit = true;
    setPhase('starting', '生成中，将在回合结束后还原用户原 API');
    toast('info', '当前正在生成，已安排回合结束后还原用户原 API');
    return;
  }

  setPhase('starting', '正在还原用户原 API…');
  try {
    if (appEnabled) {
      try {
        // 关闭桥接只关心会话 / 客户端身份，无需携带聊天绑定元数据。
        await client.toggle(
          false,
          currentUiConversationId() || undefined,
          clientId,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[agy-tavern-bridge] disable bridge before restore failed', message);
      }
      applyEnabledState(false, 'local');
      // Step 16：这是**唯一**允许还原旧 API 的显式入口（用户主动点击按钮）。
      explicitRestoreRequested = true;
      await (restoreInFlight ?? scheduleRestoreUserConnection({ explicit: true }));
      explicitRestoreRequested = false;
    } else {
      await restoreUserConnectionNow();
    }

    refreshProfileLabel();
    setPhase('off', '已还原用户原 API');
    toast('success', '已还原为用户原 API 配置');
    window.setTimeout(() => bar?.setDetail(null), 2_500);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setPhase('error', `还原失败：${message}`);
    toast('error', `还原原 API 失败：${message}`);
  }
}

/**
 * 当前是否处于「空白 `+` 页」需要强制走 `armNextSession` 的开启桥接分支。
 *
 * 判据严格限定为 Aux Pane 解锁态（`auxPaneBridge.isHostCapable()`）且本页
 * 没有宿主会话 ID（`!hostBound || !hostConversationId.trim()`）。
 * 满足时必须先预约、由壳页一步开新档，绝不能因为全局 `activeConversationId`
 * 或 `client.getConversationId()` 非空就掉进 `client.toggle()` 造成误绑。
 */
function shouldArmNextSessionForBlankPage(): boolean {
  if (!auxPaneBridge.isHostCapable()) return false;
  return !hostBound || !hostConversationId.trim();
}

/**
 * 空白 `+` 页开启桥接的唯一通路：预约新会话（`preferCreate: false`）。
 *
 * 预约成功后必须立即更新 `currentPendingBind`，这样用户紧接着在底部输入框
 * 回车发送时 `canStartNewConversation()` 会立刻返回 `true`，
 * 一步开新档才能真正放行。
 */
async function armNextSessionForBlankPage(): Promise<void> {
  // 进入本分支时开关必为关闭（runToggle 仅在该条件下判定 next），
  // 因此这里绝不调用 applyEnabledState：空白页只做预约，不产生开关副作用。
  if (!hasOpenChat(getContext())) {
    refreshLayerBadge();
    toast('warning', '请先在酒馆打开一个角色聊天，再开启桥接');
    sendTrace('toggle_blank_page_no_chat');
    return;
  }
  const identity = readCurrentChatIdentity();
  let res: Awaited<ReturnType<typeof client.armNextSession>>;
  try {
    res = await client.armNextSession({
      chatId: identity.chatId,
      charName: identity.characterName,
      // 空白页绝不让服务端代办建会话：改为预约，由用户回车首句时一步开新档。
      preferCreate: false,
    });
  } catch {
    refreshLayerBadge();
    toast('error', '预约新会话失败，请稍后重试');
    sendTrace('toggle_blank_page_failed', { reason: 'request_error' });
    return;
  }
  if (res.ok && res.pendingBind) {
    // 必须立即落地预约槽位：用户紧接着在底部输入框回车时，
    // canStartNewConversation() 依赖它才能立刻返回 true 放行一步开新档。
    currentPendingBind = res.pendingBind;
    bar?.setPendingBind(res.pendingBind);
    // 真机验收：空白页点击后状态栏长期无明显变化，用户误以为没开启成功。
    // 这里必须在状态栏详情与 toast 两处同时给出「已就绪」的确定反馈。
    bar?.setDetail('已就绪 · 在底部输入框发送首句即自动建档并绑定');
    refreshLayerBadge();
    toast('success', '已就绪：直接在酒馆底部发送首句即可自动建档');
    sendTrace('toggle_blank_page_armed', {
      expiresAt: res.pendingBind.expiresAt,
    });
    return;
  }
  refreshLayerBadge();
  toast('warning', res.message || '预约新会话失败，请稍后重试');
  sendTrace('toggle_blank_page_failed', {
    reason: res.message ? 'server_rejected' : 'empty_response',
  });
}

/**
 * 开启桥接分支：免初始化自动预建空白同名 AGY 会话并直接绑定。
 *
 * 返回值语义：
 * - `bound`：服务端已预建并完成绑定，调用方直接按开启态收尾；
 * - `pending`：LS 不可用，已降级为 `pendingBind` 预约并提示用户；
 * - `failed`：无有效聊天或预建失败，调用方回退到初始化引导提示。
 */
async function autoPrecreateForToggle(): Promise<
  'bound' | 'pending' | 'failed'
> {
  const identity = readCurrentChatIdentity();
  if (!identity.chatId && !identity.characterName) {
    sendTrace('toggle_precreate_skipped', { reason: 'no_chat_identity' });
    return 'failed';
  }
  let res: Awaited<ReturnType<typeof client.armNextSession>>;
  const useStartNewFlow = auxPaneBridge.isHostCapable();
  try {
    res = await client.armNextSession({
      chatId: identity.chatId,
      charName: identity.characterName,
      ...(useStartNewFlow ? { preferCreate: false } : {}),
    });
  } catch {
    sendTrace('toggle_precreate_failed', { reason: 'request_error' });
    return 'failed';
  }
  if (res.ok && res.mode === 'created' && res.conversationId) {
    applyPrecreatedConversation(res.conversationId, res.title);
    sendTrace('toggle_precreate_bound', {
      cid: shortId(res.conversationId),
    });
    return 'bound';
  }
  if (res.ok && res.pendingBind) {
    currentPendingBind = res.pendingBind;
    bar?.setPendingBind(res.pendingBind);
    applyEnabledState(false);
    // 独立浏览器里预约槽位落地后，状态栏详情必须同步说清楚「下一步做什么」，
    // 否则用户点完看不出任何变化，误以为没生效（预约态本身不点亮开关）。
    bar?.setDetail(
      useStartNewFlow
        ? '已就绪 · 在酒馆输入框发送首句即自动建档并绑定'
        : '已预约 · 在新建的 AGY 对话发送首句即自动绑定',
    );
    refreshLayerBadge();
    toast(
      'info',
      useStartNewFlow
        ? '已就绪：直接在底部输入框发送首句，即可自动创建并绑定新对话'
        : '已预约新会话：新建对话并在其中发送首句即可自动绑定并开启桥接，无需手动初始化',
    );
    sendTrace('toggle_precreate_pending', {
      reason: useStartNewFlow ? 'aux_start_new' : 'ls_unavailable',
    });
    return 'pending';
  }
  sendTrace('toggle_precreate_failed', {
    reason: res.message ? 'server_rejected' : 'empty_response',
  });
  return 'failed';
}

/**
 * 落定服务端预建成功的新 AGY 会话（Step 2.2 免初始化自动预建）。
 *
 * 服务端已在 `CreateConversation` 后完成改名预绑，并针对新会话广播状态；
 * 这里必须把前端本地会话 ID 一并切到新会话，否则紧随其后的 `STATUS_UPDATE`
 * 会被 `isForeignHostConversationPayload` 判成
 * `status_ignored_foreign_conversation` 直接丢弃，面板停留在旧会话视野。
 *
 * 同步顺序固定为：本地会话身份 → 关闭预约槽位 → 面板切换聚焦 → 成功提示。
 */
function applyPrecreatedConversation(
  conversationId: string,
  title?: string,
): void {
  const cid = String(conversationId ?? '').trim();
  const label = String(title ?? '').trim() || (cid ? cid.slice(0, 8) : '');
  if (!cid) return;

  // 复用显式重绑通道：同步内存身份、客户端跟随 ID 与 URL hash，
  // 并清空旧会话残留的暂停态 / 绑定身份 / 层状态。
  adoptBoundConversationId(cid);
  // 预约槽位此时已被服务端在预建成功时清空，本地视图同步收口。
  currentPendingBind = null;
  bar?.setPendingBind(null);
  if (auxPaneBridge.isHostCapable()) {
    // 即将切换焦点到新建对话：锁定 15 秒让位窗口并立即上报 visible=false，
    // 让新对话的 Aux Pane 上线即无缝接棒主控。
    handoffYieldedUntil = Date.now() + 15_000;
    client.sendHeartbeatNow({ ...buildHeartbeatPayload(), visible: false }, 0);
    auxPaneBridge.requestToggleConversation(cid);
  }
  refreshLayerBadge();
  toast('success', `已创建并绑定新对话：${label}`);
}

/**
 * 一键重同步：标记下轮全量装配（0 打字，不占用 Antigravity 楼层）。
 *
 * 未绑定会话 / 未开启桥接时只做引导提示，绝不发请求；请求期间禁用按钮防连点。
 */
/** Step 2.2：预约新会话（一键开档）/ 取消预约。 */
/**
 * 当前面板实际归属的 AGY 会话 ID（不依赖 `hostBound`）。
 *
 * 硬性区分两条链路：
 * - 内嵌面板：宿主 iframe URL hash 注入的 `hostConversationId` 优先；
 * - 外部浏览器 / 无头链路：`hostBound === false`，只能靠
 *   `client.getConversationId()`（`/ui/config` / 心跳 / `STATUS_UPDATE` 下发）
 *   与最近一次回合的 `activeConversationId` 兜底。
 *
 * 绝不再用 `hostBound` 作为唯一判据：否则外部浏览器永远取不到会话 ID。
 */
function currentBoundConversationId(): string {
  const hosted = hostConversationId.trim();
  if (hosted) return hosted;
  const followed = client.getConversationId().trim();
  if (followed) return followed;
  // 独立窗口的权威来源只有服务端下发的 `activeConversationId`：回合残留值与
  // 旧聊天身份都属于上一会话，若拿来兜底会把空白页误判成「已绑定」。
  if (client.isStandaloneWindow()) return '';
  return activeConversationId.trim();
}

/**
 * 当前是否已绑定到具体 AGY 会话（全路线共用，绝不强依赖 `hostBound`）。
 *
 * 独立窗口严格只认服务端下发的会话 ID（切到欢迎页即解绑）；内嵌面板额外
 * 允许用宿主绑定到的聊天身份兜底（壳页 hash 偶尔晚到）。
 */
function hasBoundConversation(): boolean {
  if (currentBoundConversationId()) return true;
  if (client.isStandaloneWindow()) return false;
  return Boolean(boundChatId.trim() || boundCharacterName.trim());
}

/**
 * 「✨ 换新会话」按钮的显隐真值（全路线放开）。
 *
 * 判据：**当前聊天已绑定会话 + 已开启桥接** 且（服务端声明可建档 或 内嵌面板
 * 解锁态）。三条链路（桌面外部浏览器 / 内嵌面板 / 持有效凭据的无头链路）
 * 完全一致；空白 `+` 页与未开启桥接的会话一律保持隐藏。
 */
function shouldShowFreshSessionButton(): boolean {
  if (!appEnabled || !hasBoundConversation()) return false;
  return canCreateConversation === true || isAuxPaneUnlocked();
}

/* ------------------------------------------------------------------ *
 * 会话模型（新建 / 换新会话使用的模型）
 * ------------------------------------------------------------------ */

/**
 * 把当前模型状态同步到状态栏下拉菜单（纯展示，绝不发请求）。
 *
 * 已停用模型会被 `buildModelSelectOptions` 渲染成高亮告警项并强制选中，
 * 让用户立刻重选，避免静默回落到其它档位。
 */
function syncModelSelect(): void {
  const target = bar as Partial<Pick<StatusBarHandle, 'setModelOptions'>> | null;
  if (!target || typeof target.setModelOptions !== 'function') return;
  try {
    target.setModelOptions({
      models: availableModels,
      selectedModel,
      staleSelectedModel,
      available: modelsAvailable,
    });
  } catch {
    // 面板已卸载 / DOM 已销毁时安全忽略。
  }
}

/**
 * 吸收服务端载荷中的模型字段（`/ui/config` / `HELLO` / `STATUS_UPDATE`）。
 *
 * 字段缺失保持旧值；空串严格写入（切回「默认模型」必须能清掉旧选择）。
 */
function applyModelFields(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const raw = payload as Record<string, unknown>;
  let changed = false;
  if (typeof raw.selectedModel === 'string') {
    const next = raw.selectedModel.trim();
    if (next !== selectedModel) {
      selectedModel = next;
      changed = true;
    }
  }
  if (typeof raw.staleSelectedModel === 'boolean') {
    const next = raw.staleSelectedModel;
    if (next !== staleSelectedModel) {
      staleSelectedModel = next;
      changed = true;
    }
  }
  if (typeof raw.canCreateConversation === 'boolean') {
    const next = raw.canCreateConversation;
    if (next !== canCreateConversation) {
      canCreateConversation = next;
      // 能力位变化直接影响「✨ 换新会话」显隐，必须立即复核一次。
      changed = true;
      syncFreshSessionButtonVisibility();
      // 同一能力位还决定「预约新会话 / ＋ 新建会话」文案：立即刷新，绝不滞后。
      syncArmNextSessionButton();
    }
  }
  if (changed) syncModelSelect();
}

/**
 * 拉取可用模型列表并刷新下拉菜单（幂等 + 静默容错）。
 *
 * `available === false` 时（远端没有模型能力）静默保持「默认模型 + 已保存值」，
 * 绝不抛错、绝不弹任何告警；联网失败时允许下一次重试。
 */
async function loadAvailableModels(force = false): Promise<void> {
  if (modelsLoadInFlight) return;
  if (modelsLoadedOnce && !force) return;
  modelsLoadInFlight = true;
  try {
    const response = await client.listModels({ refresh: force });
    modelsAvailable = response.available;
    if (response.available) {
      availableModels = response.models;
      modelsLoadedOnce = true;
      // 服务端当前值优先（多页签一致）；仅在服务端未下发时保留本地选择。
      if (response.selectedModel) selectedModel = response.selectedModel;
      staleSelectedModel = response.staleSelectedModel;
    }
  } catch {
    // 模型列表属于纯增强能力：任何异常都静默收口。
  } finally {
    modelsLoadInFlight = false;
    syncModelSelect();
  }
}

/**
 * 保存全局「新建会话默认模型」并给出轻提示。
 *
 * 请求体固定为 `{ model }`；空串表示恢复产品默认模型。
 */
async function onSelectModel(modelId: string): Promise<void> {
  const next = String(modelId ?? '').trim();
  const previous = selectedModel;
  selectedModel = next;
  staleSelectedModel = false;
  syncModelSelect();
  let response: Awaited<ReturnType<typeof client.saveModel>>;
  try {
    response = await client.saveModel(next);
  } catch {
    response = { ok: false, selectedModel: next };
  }
  if (!response.ok) {
    selectedModel = previous;
    syncModelSelect();
    toast('warning', '保存会话模型失败，已恢复原选择');
    sendTrace('model_select_failed', { reason: 'request_error' });
    return;
  }
  selectedModel = response.selectedModel;
  staleSelectedModel = response.staleSelectedModel === true;
  if (next && staleSelectedModel) {
    toast('warning', '所选模型已停用，请重新选择一个可用模型');
  } else if (next) {
    const label =
      availableModels.find((model) => model.id === next)?.label || next;
    toast('success', `已设为新建会话默认模型：${label}`);
  } else {
    toast('info', '已恢复默认模型');
  }
  syncModelSelect();
  // 保存后按服务端最新结果复核一次可用性（停用 / 恢复默认都立刻反映）。
  void loadAvailableModels(true);
  sendTrace('model_select_saved', { stale: staleSelectedModel });
}

/**
 * 读取当前可用于建档的模型 ID（空串 = 跟随默认模型）。
 *
 * 已停用模型绝不透传：由调用方先提醒用户重选，避免静默回落到高消耗档位。
 */
function effectiveSelectedModel(): string {
  if (staleSelectedModel) return '';
  return selectedModel.trim();
}

/**
 * 把「预约新会话 / ＋ 新建会话」按钮的能力态同步到状态条（纯展示）。
 *
 * 持有效 LS 凭据（`canCreateConversation === true`）时点击是「立刻 0 Token
 * 创建新会话并绑定」，无凭据降级态才是 5 分钟预约；文案必须严格跟随能力，
 * 且预约倒计时态的「取消预约 (m:ss)」不受影响。
 */
function syncArmNextSessionButton(): void {
  const target = bar as Partial<Pick<StatusBarHandle, 'setArmNextSessionState'>> | null;
  if (!target || typeof target.setArmNextSessionState !== 'function') return;
  try {
    target.setArmNextSessionState({ canCreateConversation });
  } catch {
    // 面板已卸载 / DOM 已销毁时安全忽略。
  }
}

/** 把「✨ 换新会话」按钮的显隐同步到状态条（缺省回调时永久隐藏）。 */
function syncFreshSessionButtonVisibility(): void {
  // `bar` 在加载期 / 单测沙箱里可能根本不是状态条对象：先做形状校验再调用，
  // 避免为了一个次级按钮的显隐而让主链路抛出异常。
  const target = bar as Partial<Pick<StatusBarHandle, 'setFreshSessionVisible'>> | null;
  if (!target || typeof target.setFreshSessionVisible !== 'function') return;
  try {
    target.setFreshSessionVisible(shouldShowFreshSessionButton());
  } catch {
    // 面板已卸载 / DOM 已销毁时安全忽略。
  }
}

/* ------------------------------------------------------------------ *
 * 「✨ 换新会话」原位二次点击确认
 * ------------------------------------------------------------------ */

/**
 * 原位二次点击确认的有效窗口（毫秒）。
 *
 * 硬红线：**绝不使用 `window.confirm`**。实机验证发现桌面端内嵌 Aux Pane
 * iframe 会静默拦截原生确认框并直接返回 `false`，导致点击「✨ 换新会话」
 * 毫无反应。这里改为按钮自身切换成「确认换新？」高亮态，5 秒内再次点击才
 * 真正下发请求 —— 零模态弹窗，在所有 iframe / WebView / 移动端 100% 可用。
 */
const FRESH_SESSION_CONFIRM_WINDOW_MS = 5_000;

/**
 * 已停用模型的拦截文案（文案红线：零方位词 / 零产品长词）。
 *
 * 建档前必须先重选可用模型：静默使用已停用模型会回落到其它档位，
 * 消耗与预期不符，因此这里明确拦截并给出可执行指引。
 */
const MODEL_STALE_BLOCK_MESSAGE =
  '当前所选会话模型已停用，请先在状态栏重选可用模型（或切回「默认模型」）后再建档';

/** 二次点击确认的武装截止时间戳（`0` 表示未武装）。 */
let freshSessionArmedUntil = 0;
/** 武装态自动失效定时器（到点自动恢复按钮原始文案）。 */
let freshSessionArmTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 解除「✨ 换新会话」的二次点击确认武装态。
 *
 * 幂等：清除定时器、把截止时间归零，并让按钮恢复 `'✨ 换新会话'` 原始文案。
 * 绝不清空按钮显隐，也绝不触碰任何既有 DOM 契约。
 */
function disarmFreshSessionConfirm(): void {
  if (freshSessionArmTimer !== null) {
    clearTimeout(freshSessionArmTimer);
    freshSessionArmTimer = null;
  }
  freshSessionArmedUntil = 0;
  // 面板可能已卸载 / 尚未挂载：可选调用，绝不让次级按钮拖垮主链路。
  bar?.setFreshSessionArmed?.(false);
}

/**
 * 「✨ 换新会话」：为当前酒馆聊天创建全新干净的 AGY 会话并自动切换绑定。
 *
 * 全程 0 模型消耗：服务端只做 CreateConversation + 改名预绑，
 * 下一句仍按当前酒馆选定楼层无损接续；旧会话原样保留在会话列表中。
 *
 * 防误点改为**按钮原位二次点击确认**（5 秒有效窗口），全程零模态弹窗。
 */
async function onFreshSession(): Promise<void> {
  // 回合锁 / 生成中绝不换新：并发切换会话会让本轮回复落到已解绑的旧会话。
  if (generating || auxPaneBridge.isTurnLocked()) {
    // 拦截顺手解除武装态：绝不让「确认换新？」卡在按钮上误导下一次点击。
    disarmFreshSessionConfirm();
    toast('info', '当前回合正在生成中，请等待本轮完成后再换新会话');
    return;
  }
  const ctx = getContext();
  if (!hasOpenChat(ctx)) {
    toast('warning', '请先在酒馆打开一个角色聊天');
    return;
  }
  // 停用模型保护：已保存模型失效时绝不进入武装态、更绝不静默建档
  // （静默使用已停用模型会回落到其它档位，消耗与预期不符）。
  if (staleSelectedModel) {
    disarmFreshSessionConfirm();
    toast('warning', MODEL_STALE_BLOCK_MESSAGE);
    syncModelSelect();
    return;
  }
  // 原位二次点击确认：零模态弹窗，绝不依赖任何宿主原生确认框。
  const now = Date.now();
  if (now >= freshSessionArmedUntil) {
    // 第 1 次点击：只做武装，绝不下发任何网络请求。
    freshSessionArmedUntil = now + FRESH_SESSION_CONFIRM_WINDOW_MS;
    if (freshSessionArmTimer !== null) clearTimeout(freshSessionArmTimer);
    freshSessionArmTimer = setTimeout(() => {
      freshSessionArmTimer = null;
      disarmFreshSessionConfirm();
    }, FRESH_SESSION_CONFIRM_WINDOW_MS);
    bar?.setFreshSessionArmed?.(true);
    toast(
      'info',
      '5 秒内再次点击「确认换新？」，将 0 消耗创建全新干净会话并自动切换绑定',
    );
    return;
  }
  // 第 2 次点击（仍在 5 秒窗口内）：立即解除武装态并真正执行换新。
  disarmFreshSessionConfirm();
  const identity = readCurrentChatIdentity();
  const model = effectiveSelectedModel();
  // 外部浏览器 / 无头链路没有宿主 iframe hash，必须先回落到服务端下发的
  // 绑定会话 ID，绝不让空 `hostConversationId` 把建档请求打成「未分类对话」。
  const sourceCid = currentBoundConversationId();
  let res: Awaited<ReturnType<typeof client.armNextSession>>;
  try {
    res = await client.armNextSession({
      chatId: identity.chatId,
      charName: identity.characterName,
      preferCreate: true,
      freshSession: true,
      ...(sourceCid ? { sourceConversationId: sourceCid } : {}),
      ...(model ? { model } : {}),
    });
  } catch {
    toast('warning', '创建全新会话失败，原会话绑定未受影响');
    sendTrace('fresh_session_failed', { reason: 'request_error' });
    return;
  }
  if (res.ok && res.mode === 'created' && res.conversationId) {
    sendTrace('fresh_session_created', { cid: shortId(res.conversationId) });
    // 内嵌面板解锁态：保持现有自动切屏行为（壳页直接聚焦新会话）。
    if (auxPaneBridge.isHostCapable()) {
      toast('success', '已创建全新干净会话并切换绑定，正在切换…');
      // 期望切到新会话：锁 15 秒让位窗口并立即上报 visible=false，
      // 让新会话的 Aux Pane 上线即无缝接棒主控（与预建落定流程一致）。
      handoffYieldedUntil = Date.now() + 15_000;
      client.sendHeartbeatNow({ ...buildHeartbeatPayload(), visible: false }, 0);
      auxPaneBridge.requestToggleConversation(res.conversationId);
      return;
    }
    // 外部浏览器 / 无头链路：没有壳页可代切，先把本地会话身份切到新会话
    // （URL hash 一并更新，刷新后仍停留在新会话），再给出明确可执行指引。
    adoptBoundConversationId(res.conversationId);
    toast('success', '已创建并切换绑定到新会话，请前往 Antigravity 打开该同名会话继续对话');
    return;
  }
  sendTrace('fresh_session_failed', {
    reason: res.message ? 'server_rejected' : 'empty_response',
  });
  toast('warning', res.message || '创建全新会话失败，原会话绑定未受影响');
}

async function onToggleArmNextSession(): Promise<void> {
  if (armNextInFlight) return;
  armNextInFlight = true;
  try {
    if (currentPendingBind && currentPendingBind.expiresAt > Date.now()) {
      await client.disarmNextSession();
      currentPendingBind = null;
      bar?.setPendingBind(null);
      toast('info', '已取消新会话预约');
      return;
    }
    const identity = readCurrentChatIdentity();
    if (!identity.chatId && !identity.characterName) {
      toast('warning', '请先打开一个角色聊天后再预约新会话');
      return;
    }
    // 停用模型保护：绝不在模型失效时静默建档。
    if (staleSelectedModel) {
      toast('warning', MODEL_STALE_BLOCK_MESSAGE);
      syncModelSelect();
      return;
    }
    // 透传原会话 ID：预建会话据此归属到原会话所在项目，
    // 绝不因缺少归属而掉进「未分类对话」。
    const sourceCid = hostBound ? hostConversationId.trim() : '';
    const model = effectiveSelectedModel();
    const res = await client.armNextSession({
      chatId: identity.chatId,
      charName: identity.characterName,
      ...(sourceCid ? { sourceConversationId: sourceCid } : {}),
      ...(model ? { model } : {}),
    });
    if (res.ok && res.mode === 'created' && res.conversationId) {
      applyPrecreatedConversation(res.conversationId, res.title);
    } else if (res.ok && res.pendingBind) {
      currentPendingBind = res.pendingBind;
      bar?.setPendingBind(res.pendingBind);
      toast('success', '已预约新会话（5 分钟内新建对话首句将自动绑定）');
    } else {
      toast('warning', res.message || '预约新会话失败');
    }
  } finally {
    armNextInFlight = false;
  }
}

async function onRequestSync(): Promise<void> {
  if (syncInFlight) return;
  if (!isLeader) {
    sendTrace('sync_ignored_standby');
    return;
  }

  const currentCid = currentUiConversationId();
  if (!currentCid) {
    toast(
      'info',
      client.isStandaloneWindow()
        ? '未选中 AGY 具体对话；请先选中具体对话，再点击重同步。'
        : '当前面板尚未绑定会话 ID，请先在 AGY 官方输入框发送 !init（或 !on）。',
    );
    return;
  }
  if (!appEnabled) {
    toast(
      'info',
      '桥接尚未开启，请先点击「开启桥接」或在 AGY 输入框发送 !on / !init。',
    );
    return;
  }

  syncInFlight = true;
  bar?.setSyncBusy(true);
  sendTrace('ui_sync_requested', { layerCount, forceFullNextTurn });

  try {
    const result = await client.requestSync(currentCid);
    if (!result.ok) {
      sendTrace('ui_sync_failed', { layerCount });
      toast('error', result.message || '重同步失败，请稍后重试。');
      return;
    }

    // 服务端可能顺带返回重绑后的 conversationId（空白草稿首次 !init 等）。
    if (result.conversationId && result.conversationId !== hostConversationId) {
      adoptBoundConversationId(result.conversationId);
    }
    const nextCount = Number(result.layerCount);
    if (Number.isFinite(nextCount) && nextCount >= 0) {
      layerCount = Math.trunc(nextCount);
    }
    // 可点击的重同步按钮语义固定为「下一轮全量」，成功后立即进入待同步高亮态。
    forceFullNextTurn = true;
    refreshLayerBadge();
    sendTrace('ui_sync_applied', { layerCount, forceFullNextTurn: true });
    toast(
      'success',
      '已标记下轮全量重同步（不占 AGY 楼层），下一条消息生效',
    );
  } catch {
    // requestSync 本身已兜底；这里只防御极端序列化 / UI 异常。
    sendTrace('ui_sync_failed', { layerCount });
    toast('error', '无法连接 Bridge 服务');
  } finally {
    syncInFlight = false;
    bar?.setSyncBusy(false);
  }
}

/** 静默复制文本：优先 Clipboard API，失败时回退 `execCommand('copy')`。 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    const clipboard = navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续回退到 execCommand。
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-1000px';
    textarea.style.left = '-1000px';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    const copied =
      typeof document.execCommand === 'function' &&
      document.execCommand('copy');
    textarea.remove();
    return copied === true;
  } catch {
    return false;
  }
}

/**
 * 一键宽屏：在外部浏览器打开带 `#agyConversationId=` 的回环地址，并同时复制。
 *
 * 宿主 WebView 可能禁止 `window.open`，因此复制成功时仍然提示用户手动粘贴；
 * 无论如何都绝不影响桥接主链路。
 */
async function onOpenWidescreen(): Promise<void> {
  const url = buildWidescreenUrl(
    window.location.origin,
    currentUiConversationId(),
  );
  let opened = false;
  try {
    const popup = window.open(url, '_blank', 'noopener,noreferrer');
    opened = Boolean(popup);
  } catch {
    opened = false;
  }

  const copied = await copyTextToClipboard(url);
  if (copied) {
    toast(
      'info',
      '已尝试打开宽屏视图，并已复制地址（可在浏览器粘贴打开）',
    );
  } else if (opened) {
    toast(
      'info',
      '已尝试打开宽屏视图；若未弹出，请复制当前地址在浏览器中打开。',
    );
  } else {
    toast('info', `未能自动打开宽屏视图，请手动在浏览器访问：${url}`);
  }
}

/* ------------------------------------------------------------------ *
 * 初始化
 * ------------------------------------------------------------------ */

/** 首屏主动拉取一次当前会话配置（只同步开关与 Bridge 绑定，不恢复聊天）。 */
async function loadInitialUiConfig(): Promise<void> {
  try {
    const requested = currentUiConversationId();
    let config = await client.getConfig(requested || undefined);

    // Step 14-Fix：首屏显式同步 leader → 静默待机 UI（GET 也可能早于挂载）。
    applyLeaderState(client.getLeaderState());
    if (client.isStandaloneWindow()) {
      // 旧 URL hash 打开但左侧已切到新会话：补拉当前活跃会话的配置。
      const active = String(config?.activeConversationId ?? '').trim();
      if (active && active !== requested) {
        config = await client.getConfig(active);
      }
      // 绑定状态由 BridgeClient 统一吸收，这里只按最新快照渲染。
      applyRemoteBindingState(client.getBindingState());
    } else {
      if (typeof config?.enabled === 'boolean') {
        applyEnabledState(config.enabled);
      }
      pausedByMismatch = config?.pausedByMismatch === true;
      switchingLeft = config?.switchingLeft === true;
      mismatchReason = '';
      boundCharacterName = String(config?.boundCharacterName ?? '');
      boundChatId = String(config?.boundChatId ?? '');
      refreshLayerBadge();
      void autoOpenBoundChatIfWelcome();
    }

    if (config?.bridgeV1Url && config?.bridgeModel) {
      lastBinding = createConnectionBinding(config);
    }
    // Step 13D：`/ui/config` 已由 BridgeClient 吸收 currentChatBinding；
    // 这里再兜底刷新一次唯一状态胶囊，确保首屏（尤其内置面板）立即就绪。
    refreshLayerBadge();

    // Step 14：启动初始化只静默建 Profile；明确 enabled=true 时才自动切入。
    await syncBridgeConnectionOnStartup({
      enabled: config?.enabled === true,
      binding: lastBinding,
    });
  } catch {
    // 配置接口暂不可达时仍继续后续绑定联检。
  }
}

/**
 * 初始化后台保活控制器并把它接到展开面板按钮上（Task 18 模块 1A）。
 *
 * 全部逻辑在同步栈内完成：按钮点击回调直接调用
 * `toggleFromGesture()`，绝不先 `await`，满足移动端自动播放手势校验。
 */
function installAudioKeepalive(): AudioKeepaliveController {
  if (audioKeepalive) return audioKeepalive;
  const controller = createAudioKeepaliveController({
    onStateChange: (state: AudioKeepaliveState) => {
      try {
        bar?.setAudioKeepaliveState(state);
      } catch {
        // 面板尚未挂载 / 已卸载时安全忽略。
      }
    },
  });
  audioKeepalive = controller;
  return controller;
}

/** 页面卸载 / 清理：释放保活音频、MediaSession 与一次性手势监听。 */
function disposeAudioKeepalive(): void {
  const controller = audioKeepalive;
  audioKeepalive = null;
  try {
    controller?.dispose();
  } catch {
    // 清理期异常绝不影响页面卸载。
  }
}

/**
 * 页面入口：**第一步**读取引擎模式，再彻底一分为二。
 *
 * - 分支 A（engineMode === 'acp'）：直接运行完全独立的 acp-bootstrap.ts 并
 *   立即 return —— 绝不加载 ui-lock 锁框 / audio-keepalive / leader-standby /
 *   standby-guard / aux-pane-bridge 发送劫持 / !go 捕获条 / pausedByMismatch /
 *   reconcile-assistant 等任何安全模式模块。
 * - 分支 B（engineMode === 'safe'，默认）：运行原汁原味的安全模式前端。
 */
async function bootstrap(): Promise<void> {
  if (initialized) return;
  initialized = true;

  // 首跳分叉：先读引擎模式，任何失败一律安全回落 `safe`。
  const bootMode = await resolveBootEngineMode(client);
  if (bootMode.engineMode === 'acp') {
    // 分支 A：全新的独立极简 ACP 前端，运行完立即 return。
    sendTrace('boot_branch_acp');
    // 真实酒馆冷启动时 SillyTavern.getContext() 与 #send_form 都尚未就绪：
    // 此时开跑会让 ACP 状态栏挂错锚点、GENERATION_STARTED / CHAT_CHANGED 永远
    // 绑不上，手势预登记随之抢跑失效。必须先等这两个就绪信号再启动。
    // 两者都做安全兜底：超时只记录告警，绝不抛错阻断整页（原生直聊优先）。
    try {
      await waitForContext();
    } catch (error) {
      console.warn('[agy-tavern-bridge] acp wait for ST context timed out', error);
    }
    try {
      await waitForSelector('#send_form');
    } catch (error) {
      console.warn('[agy-tavern-bridge] acp wait for #send_form timed out', error);
    }
    try {
      // ACP 模式必须使用全新、零安全模式回调的独立 BridgeClient：
      // 严禁复用顶层挂载了 handleBackgroundLlmRejected / notifyCardTriggerCaptured 等
      // 安全模式回调的 client，彻底杜绝安全模式 !go 捕获条与状态回调串台。
      const acpClient = new BridgeClient();
      const handle = await bootAcpMode({
        client: acpClient,
        lockedByEnv: bootMode.lockedByEnv === true,
        canRestartService: bootMode.canRestartService === true,
      });
      // bfcache 契约：手机浏览器切后台会把整页冻结进 bfcache 并派发 pagehide
      // （event.persisted === true），此时页面并未真正卸载——若照旧卸载，切回前台后
      // 整条 ACP 状态栏与收起胶囊将永久消失。只有非 bfcache 冻结（真正离开本页）
      // 才允许 dispose；pageshow 以 persisted 恢复时顺手做一次零副作用的挂载自愈。
      // 两个监听器一次性定义：宿主缺少 PageTransitionEvent 类型也不影响注册。
      const onAcpPageHide = (event?: PageTransitionEvent): void => {
        if (event?.persisted === true) return;
        handle.dispose();
      };
      const onAcpPageShow = (event?: PageTransitionEvent): void => {
        if (event?.persisted !== true) return;
        try {
          handle.ensureMounted?.();
        } catch (error) {
          console.warn('[agy-tavern-bridge] acp ensureMounted after bfcache restore failed', error);
        }
      };
      window.addEventListener('pagehide', onAcpPageHide);
      window.addEventListener('beforeunload', () => handle.dispose());
      window.addEventListener('pageshow', onAcpPageShow);
    } catch (error) {
      console.error('[agy-tavern-bridge] acp bootstrap failed', error);
    }
    return;
  }
  // 分支 B：安全模式（原汁原味，零 ACP 混搭）。
  sendTrace('boot_branch_safe', { acpAvailable: bootMode.acpAvailable });

  // Launcher 的「浏览器打开 / 重新打开酒馆」会给本页附带一次性 `agy_takeover=1`：
  // 最早期消费它（抹除 URL 参数 + 置位内存标记），保证后续手动 F5 刷新不再重复
  // 触发接管，同时让整个启动过程都以「本页要抢主控」为最高优先级前提。
  installExplicitTakeover();

  // Task 18 模块 1A：先建控制器（读取已记住的保活偏好 → `armed`），
  // 再挂载面板，保证首个 `setAudioKeepaliveState` 就是最终状态。
  //
  const keepalive = installAudioKeepalive();
  window.addEventListener('pagehide', disposeAudioKeepalive);
  window.addEventListener('beforeunload', disposeAudioKeepalive);
  // 页面卸载期浏览器主动中止的 generate 绝不误报 /ui/turn-error（见 pageUnloading）。
  installPageUnloadGuard();

  // Step 14-Fix2：尽早安装写盘闸门（首屏配置写入之前即生效）。
  installWriteGuard();
  // Step 14-Fix3：加载就绪门禁尽早安装（DOM 轮询 + 10s 兜底），
  // 拿到 ST context 后再补挂 APP_READY，确保加载期绝不误标陈旧 / 自我重载。
  installPageReadyGate(null);

  const context = await waitForContext();
  await waitForSelector('#send_form');

  // 补挂 APP_READY：ST 加载页真正结束的主信号。
  installPageReadyGate(context);

  auxPaneBridge.install();
  installSendLock({
    onCardActionCaptured: (action) => reportPendingCardActionCaptured(action),
    onCardActionCleared: () => reportPendingCardActionCleared(),
    /**
     * 是否拦截 `.swipe_right` 新增并行生成（overswipe）。
     *
     * 只有「最后一条非 system 消息 = 开场白之后的助手楼层」且已经停在**最后一页**
     * 时才拦截为新生成；其余全部放行酒馆原生切换：
     * - 浏览已有并行版本（`1/3` → `2/3`）；
     * - 浏览角色开场白的多版本（`mesIndex === 0`）；
     * - 点击非末尾楼层。
     */
    shouldInterceptSwipeRight: (trigger) => {
      const mesElement = trigger.closest?.('.mes') ?? null;
      const rawMesId = mesElement?.getAttribute('mesid');
      if (rawMesId === null || rawMesId === undefined) return false;
      const mesId = Number(rawMesId);
      if (!Number.isFinite(mesId) || mesId < 0) return false;
      const tail = readTailSwipeState(getContext());
      return (
        tail.tailIsAssistant &&
        mesId === tail.mesIndex &&
        tail.mesIndex > 0 &&
        tail.tailSwipeIndex >= tail.tailSwipeCount - 1
      );
    },
    onAuxUserAction: (event, action, text) => {
      // 路由红线：发送目标严格只认本页真实绑定的 `hostConversationId`，
      // 绝不调用会回退到全局旧 `activeConversationId` 的 `currentUiConversationId()`：
      // 空白 `+` 页必须走「一步开新档」，已有会话页必须命中本会话自身。
      const cid = hostBound ? hostConversationId.trim() : '';
      if (!cid) {
        // 空白 `+` 页：只有 `send` 允许一步开新档，重抽 / 滑动 / 续写无会话可依附。
        if (action !== 'send') {
          toast('info', '请先点击状态栏「开启桥接」并发送首句');
          return false;
        }
        const title =
          currentPendingBind?.charName ||
          readCurrentChatIdentity().characterName ||
          'Tavern';
        const result = auxPaneBridge.dispatchUserAction({
          event,
          action,
          userText: text,
          conversationId: cid,
          startNewConversation: true,
          title,
        });
        if (!result.dispatched && result.reason === 'turn_in_flight') {
          toast('info', '当前回合正在生成中，请等待本轮完成');
        }
        if (!result.dispatched && result.reason === 'start_not_pending') {
          // 空白 `+` 页未预约：明确引导先开启桥接，绝不静默创建未绑定对话。
          toast('info', '请先点击状态栏「开启桥接」再发送首句');
        }
        // 停用模型拦截的用户提示由 onStaleModelBlocked 统一给出，此处不重复弹窗。
        return result.dispatched;
      }
      if (!appEnabled) {
        // 已有会话页但本会话尚未开启桥接：绝不发 `agy-aux-send`，也绝不占回合锁。
        toast('info', '请先点击状态栏「开启桥接」再发送');
        return false;
      }
      if (pausedByMismatch) {
        // 暂停态发送保护：聊天不一致已被服务端暂停时，直接引导用户先切回原
        // 绑定聊天或重新绑定，绝不发 `agy-aux-send`、绝不占回合锁。
        toast('warning', '当前会话因聊天不一致已暂停，请先切回原绑定聊天或重新绑定');
        return false;
      }
      // 末尾助手楼层的并行 Swipe 状态随代发请求透传给壳页：服务端据此
      // 精确识别「并行 Swipe」与 Case C（玩家已在最后一页点 `>`）。
      const tail = readTailSwipeState(getContext());
      const result = auxPaneBridge.dispatchUserAction({
        event,
        action,
        userText: text,
        conversationId: cid,
        ...(tail.tailIsAssistant
          ? { tailSwipeCount: tail.tailSwipeCount, tailSwipeIndex: tail.tailSwipeIndex }
          : {}),
      });
      if (!result.dispatched && result.reason === 'turn_in_flight') {
        toast('info', '当前回合正在生成中，请等待本轮完成');
      }
      return result.dispatched;
    },
  });
  /**
   * 「用量与控制台」弹窗（安全模式统一入口）。
   *
   * 危险操作一律 5 秒原地二次点击确认；官方额度只在人类手动点击时单次请求，
   * 绝不后台轮询。
   */
  try {
    consoleModal = createConsoleModal({
      document,
      client: client as unknown as ConsoleModalClient,
      toast: (message: string) => toast('warning', message),
      engineMode: 'safe',
      lockedByEnv: describeEngineModeSwitchBlocked({ lockedByEnv: true }) !== '',
      canRestartService: false,
      onSwitchMode: (mode) => {
        if (mode === 'acp') void onSwitchToAcpMode();
      },
      onClearUsage: () => client.clearAcpUsage(),
      onRestartService: () => client.restartService(),
    });
    document.body.append(consoleModal.root as HTMLElement);
  } catch {
    // 弹窗挂载失败绝不影响状态栏主链路。
    consoleModal = null;
  }

  bar = mountStatusBar({
    onToggle: () => void onToggle(),
    onBind: () => void onBind(),
    onRestoreApi: () => void onRestoreApi(),
    onSync: () => void onRequestSync(),
    onToggleArmNextSession: () => void onToggleArmNextSession(),
    // 0 模型消耗：为当前酒馆聊天创建全新干净的 AGY 会话并自动切换绑定。
    onFreshSession: () => void onFreshSession(),
    // 会话模型下拉菜单：选择即保存全局默认模型（新建 / 换新会话时生效）。
    onSelectModel: (modelId) => void onSelectModel(modelId),
    // 极简模式切换入口：确认后走 `POST /ui/engine-mode` 并整页重载进入 ACP 分支。
    onSwitchEngineMode: (confirm) => {
      if (confirm === true) void onSwitchToAcpMode();
    },
    // W4 统一入口：「控制台」开关按钮打开同一个「用量与控制台」弹窗（默认控制中心）。
    onOpenConsole: () => {
      consoleModal?.toggle('control');
    },
    onWidescreen: () => void onOpenWidescreen(),
    // Step 14-Fix：静默待机态显式接管主控。
    onClaimLeader: () => requestLeaderClaim({ force: true, notify: true }),
    // Task 18 模块 1A：同步调用控制器，绝不先 await（移动端手势校验）。
    onToggleAudioKeepalive: () => {
      keepalive.toggleFromGesture();
    },
  });
  bar.setAudioKeepaliveState(keepalive.getState());
  // 统一入口：先按首跳快照渲染一次弹窗状态，再异步刷新可用态。
  consoleModal?.updateState({
    engineMode: 'safe',
    lockedByEnv: bootMode.lockedByEnv === true,
    canRestartService: bootMode.canRestartService === true,
  });
  bar.setEngineModeSwitchState?.({});
  void refreshEngineModeAvailability();
  // 显式接管窗口内首帧绝不显示待机遮罩（抢主控由状态刷新链路立刻完成）。
  if (!shouldSkipStandbyOverlay()) {
    bar.setStandby(!isLeader, { deferred: leaderDeferred });
  }
  installLeaderClaimTriggers();
  installLauncherReloadListener();  // Step 13D-Fix：反向归属已合并进桥接条唯一状态胶囊，不再挂载独立底栏。
  // 首屏先把当前聊天身份记录下来，避免第一次 APP_READY 误判为「切换」。
  lastChatIdentityKey = hasOpenChat(context)
    ? `${currentCharacterName(context)}::${currentChatId(context)}`
    : '';
  bgRejectPill = mountBackgroundRejectPill(bar.root, {
    onOpen: () => showLatestBackgroundRejectNotice(),
    onDismiss: () => bgRejectTracker.dismiss(),
  });
  // 徽标挂载前若已收到拦截事件，恢复累计次数与提示。
  if (bgRejectTracker.badgeVisible) {
    bgRejectPill.show(
      bgRejectTracker.rejectedCount,
      bgRejectTracker.noticeText,
    );
  }
  bar.setEnabled(false);
  bar.setPhase('starting');
  refreshLayerBadge();
  // 首屏先按已保存值渲染「默认模型 + 已保存值」，再异步拉取可用模型列表；
  // 远端不可用时静默保持现状，绝不阻断状态栏主链路。
  syncModelSelect();
  void loadAvailableModels();
  refreshProfileLabel();

  bindGenerationEvents(context);
  installWelcomeDiagnostics(context);

  client.on('_open', () => {
    if (appEnabled) setPhase(generating ? 'waiting' : 'ready');
    else setPhase('off');
    // SSE 首连完成即可复核显式接管：命中时立刻抢主控，绝不停在待机遮罩上。
    maybeRunExplicitTakeover('stream_open');
  });
  client.on('_error', () => {
    if (appEnabled) setPhase('reconnecting');
  });
  client.on('HELLO', (payload, envelope) => {
    void onHello(payload as BridgeHelloPayload, envelope);
  });
  client.on('STATUS_UPDATE', (payload, envelope) => {
    const statusPayload = payload as {
      pendingBind?: PendingBindSnapshot | null;
      remoteLan?: boolean;
      activeConversationId?: string;
      boundConversationId?: string;
      boundCharacterName?: string;
      boundConversationTitle?: string;
    } | null;
    const hadPendingBind = currentPendingBind !== null;
    if (statusPayload && 'pendingBind' in statusPayload) {
      currentPendingBind = statusPayload.pendingBind ?? null;
      bar?.setPendingBind(currentPendingBind);
    }
    // Step 4 双保险：pendingBind 刚被新建对话认领且本页签在 Aux Pane 内时，
    // 同步本地会话 ID 并主动触发 toggleConversation 切焦点到新建对话。
    if (
      hadPendingBind &&
      statusPayload &&
      statusPayload.pendingBind === null &&
      auxPaneBridge.isHostCapable()
    ) {
      const claimedCid = String(
        statusPayload.boundConversationId ||
          statusPayload.activeConversationId ||
          '',
      ).trim();
      if (claimedCid && claimedCid !== currentUiConversationId()) {
        adoptBoundConversationId(claimedCid);
        handoffYieldedUntil = Date.now() + 15_000;
        client.sendHeartbeatNow({ ...buildHeartbeatPayload(), visible: false }, 0);
        auxPaneBridge.requestToggleConversation(claimedCid);
      }
    }
    // Step 4：远程 NAS 酒馆 + 桌面端 Aux Pane 单向中继改名（零端口暴露）。
    if (statusPayload?.remoteLan === true && auxPaneBridge.isHostCapable()) {
      const relayCid = String(statusPayload.activeConversationId ?? '').trim();
      const relayTitle = String(
        statusPayload.boundConversationTitle || statusPayload.boundCharacterName || '',
      ).trim();
      const relayKey = `${relayCid}|${relayTitle}`;
      if (relayCid && relayTitle && relayKey !== lastRelayedRenameKey) {
        lastRelayedRenameKey = relayKey;
        auxPaneBridge.requestLocalRename(relayCid, relayTitle);
      }
    }
    if (statusPayload && 'contextUsage' in statusPayload) {
      consoleModal?.updateState({
        contextUsage: normalizeAcpContextUsage(
          (statusPayload as { contextUsage?: unknown }).contextUsage,
        ),
      });
    }
    if (
      statusPayload &&
      typeof (statusPayload as { canRestartService?: unknown }).canRestartService ===
        'boolean'
    ) {
      consoleModal?.updateState({
        canRestartService:
          (statusPayload as { canRestartService?: boolean }).canRestartService ===
          true,
      });
    }
    onStatusUpdate(payload, envelope);
  });
  client.on('PREPARE_TURN', (payload, envelope) => {
    updateLastEventId(envelope);
    armMaximizeWaitAlert();
    void handlePrepareTurn(payload as PrepareTurnPayload);
  });
  client.on('TURN_COMPLETED', (payload, envelope) => {
    updateLastEventId(envelope);
    clearMaximizeWaitAlert();
    auxPaneBridge.releaseTurnLock();
    handleTurnCompleted(payload as TurnCompletedPayload);
  });
  client.on('TURN_ABORTED', (payload, envelope) => {
    updateLastEventId(envelope);
    clearMaximizeWaitAlert();
    auxPaneBridge.releaseTurnLock();
    handleTurnAborted(payload as TurnAbortedPayload);
  });
  client.on('HOOK_ALERT', (payload, envelope) => {
    updateLastEventId(envelope);
    clearMaximizeWaitAlert();
    // 缺省 / 普通异常停摆告警照常释放回合锁；「运行中 60 秒无新输出提醒」
    // 显式带 releaseLock: false 时只提醒用户检查确认弹窗，绝不提前解锁，
    // 否则长文卡顿期间玩家再点一次就会并发生成出第二轮。
    if ((payload as { releaseLock?: boolean } | null)?.releaseLock !== false) {
      auxPaneBridge.releaseTurnLock();
    }
    const alert = payload as { message?: string } | null;
    const msg = String(alert?.message ?? 'Hook 捕获异常中断，请检查 Antigravity 对话区');
    bar?.setDetail(msg);
    toast('warning', msg);
  });

  installEngineModeChangedListener();
  client.connect({ clientId, conversationId: hostConversationId, hostBound });
  startHeartbeat();

  // Step 14-Fix2：若本页是「接管重载」后的新页（≤8s 内写入过 reclaim 键），
  // 首轮即申请一次自动主控（固定 `onlyIfLeaderHidden: true`，仅在无存活主控
  // 时成功；绝不强踢存活主控——含后台隐藏的主控），确保不再与旧页互相抢权
  // 形成重载死循环。
  if (reloadedForReclaim) {
    startupLeaderClaimPending = false;
    claimLeaderAfterReclaim();
    // 兜底解冻：无论 claim 结果如何，最多 8s 后必须解除重载冻结，
    // 根治 `reloadingForTakeover` 永久写盘冻结的风险。
    window.setTimeout(() => {
      if (!reloadingForTakeover) return;
      reloadingForTakeover = false;
      sendTrace('reclaim_freeze_released', { reason: 'watchdog' });
    }, RECLAIM_TTL_MS);
  }

  // 欢迎页 / Recent Chats / 角色聊天打开完全交给 ST 原生逻辑。
  void loadInitialUiConfig();

  // 显式接管：拿到首份 `/ui/config` 与主控快照后立刻复核一次抢主控；
  // 若服务端此刻仍在生成（返回 deferred），保护窗口内的后续状态刷新会继续尝试。
  if (explicitTakeoverRequested) {
    window.setTimeout(() => maybeRunExplicitTakeover('startup_settled'), 0);
  }

  // 若 SSE 暂未送达 HELLO，也在页面稳定后做一次静默绑定检查。
  window.setTimeout(() => void ensureBridgeBinding(), 1_500);
}

void bootstrap().catch((error) => {
  console.error('[agy-tavern-bridge] bootstrap failed', error);
});
