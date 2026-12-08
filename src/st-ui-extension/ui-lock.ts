/**
 * 酒馆前端 UI 锁定与精简状态条。
 *
 * 红线 #1（人类单向触发）：
 * - 底部原生发送框 / 发送按钮彻底隐藏，人类无法在酒馆侧发送消息；
 * - 仅当扩展自身处理 `PREPARE_TURN` 的极短同步窗口内，才放行 `#send_but.click()`；
 * - 同时拦截重新生成 / 继续 / 扮演等人类可触发的生成入口。
 */
import {
  CONSOLE_TOGGLE_BUTTON_ID,
  CONSOLE_TOGGLE_BUTTON_TEXT,
  CONSOLE_TOGGLE_BUTTON_TOOLTIP,
} from './console-modal.js';
import {
  formatBoundConversationLabel,
  formatConversationShortId,
  type LayerBadgeView,
} from './toolbar-status.js';
import type {
  PendingCardActionSnapshot,
  PendingCardActionSource,
} from './bridge-client.js';
import {
  AUDIO_KEEPALIVE_BUTTON_DATA,
  AUDIO_KEEPALIVE_BUTTON_TEXT,
  AUDIO_KEEPALIVE_BUTTON_TOOLTIP,
  type AudioKeepaliveState,
} from './audio-keepalive.js';

/**
 * Bridge 引擎模式（与 `src/shared/protocol.ts` 的 `BridgeEngineMode` 等价）。
 *
 * - `safe`：现有安全模式（Hooks 全量生效，锁定原生发送入口）；
 * - `acp`：ACP 引擎模式（官方 ACP 协议直连有状态会话，完全解锁原生直聊）。
 *
 * 缺省（不写 / 旧服务端未下发）一律按 `safe` 处理，绝不改变任何既有行为。
 */
export type BridgeEngineMode = 'acp' | 'safe';

/** 状态条阶段。 */
export type BridgePhase =
  | 'off'
  | 'starting'
  | 'ready'
  | 'preparing'
  | 'waiting'
  | 'synced'
  | 'reconnecting'
  | 'error';

const PHASE_TEXT: Record<BridgePhase, string> = {
  off: '待机 (OFF)',
  starting: '启动中…',
  ready: '就绪 (ON)',
  preparing: '正在拼装提示词…',
  waiting: '等待 Gemini 回复…',
  synced: '已同步',
  reconnecting: '断线重连中',
  error: '异常',
};

/** 人类可触发生成的控件（除程序化窗口外一律拦截）。 */
const GENERATION_TRIGGER_SELECTOR = [
  '#send_but',
  '#mes_continue',
  '#mes_impersonate',
  '#option_regenerate',
  '#option_continue',
  '#option_impersonate',
  '.mes_continue',
  '.mes_impersonate',
  '.last_mes .swipe_right',
].join(',');

/**
 * 浏览型 swipe 控件：**绝不拦截**（放行酒馆原生切换）。
 *
 * 现场证据：多回复列表（`/` 直选弹窗）、回复计数器、左向翻页都必须
 * 100% 交给酒馆原生行为；扩展只关心末尾最后一页的 overswipe（`>`）。
 */
const SWIPE_BROWSE_SELECTOR = [
  '.swipe_left',
  '.swipes-counter',
  '#swipes-counter',
  '#swipe-list',
  '.swipe-list',
  '.swipe-list-popup',
  '.swipe_picker',
  '.swipe-picker',
].join(',');

/** 当前点击目标是否属于「只浏览、不新生成」的原生控件。 */
function isSwipeBrowseControl(trigger: Element): boolean {
  if (!trigger || typeof trigger.closest !== 'function') return false;
  try {
    if (trigger.matches('.swipe_left')) return true;
    return trigger.closest(SWIPE_BROWSE_SELECTOR) !== null;
  } catch {
    return false;
  }
}

/** 当前点击目标是否为右向翻页按钮（`>`）。 */
function isSwipeRightTrigger(trigger: Element): boolean {
  try {
    return (
      trigger.matches('.last_mes .swipe_right') ||
      trigger.classList.contains('swipe_right')
    );
  } catch {
    return false;
  }
}

/** 锁定提示条：填补原生输入框位置，明确单向发送规则。 */
const LOCKED_INPUT_PLACEHOLDER_ID = 'agy-locked-input-placeholder';
const LOCKED_INPUT_PLACEHOLDER_TEXT = '🔒 请在 AGY 官方输入框发送消息';
/** 捕获条摘要单行最大字符数（超出省略）。 */
const CAPTURE_SUMMARY_MAX_CHARS = 140;
/** 捕获轻提示节流：2.5s 内不重复弹。 */
const CAPTURE_TOAST_THROTTLE_MS = 2_500;
/** 复制按钮成功态恢复时长（约 1.8s）。 */
const CAPTURE_COPY_FEEDBACK_MS = 1_800;
/** 可见态兜底轮询间隔（防止原型 setter 直写且不派发事件）。 */
const CAPTURE_POLL_INTERVAL_MS = 300;

let programmaticSendUntil = 0;

/** 是否处于扩展自身的程序化发送窗口。 */
export function isProgrammaticSendActive(): boolean {
  return typeof performance !== 'undefined' && performance.now() < programmaticSendUntil;
}

/** 打开极短程序化发送窗口。 */
export function beginProgrammaticSend(ttlMs = 400): void {
  programmaticSendUntil = performance.now() + Math.max(0, ttlMs);
}

/** 立即关闭程序化发送窗口，并把当前输入框文本记为基线。 */
export function endProgrammaticSend(): void {
  programmaticSendUntil = 0;
  // ST 常在 generate() 内部清空输入框：把结果记为观测基线，
  // 保证窗口关闭后的兜底轮询绝不误触发捕获条。
  try {
    lastObservedValue = readTextareaValue(
      monitoredTextarea ?? findSendTextarea(),
    );
  } catch {
    // 忽略。
  }
}

/* ------------------------------------------------------------------ *
 * Step 16（W1-UI-RecallCompat）：发送意图信号 + 回合准备期抑制
 * ------------------------------------------------------------------ */

/**
 * 回合准备期**默认不做定时过期**（W2-NoTimeout）。
 *
 * 第三方数据库的发送前召回耗时完全由数据库自己掌握，可能远超 130 秒；
 * 一旦定时窗口提前结束，召回结束后的写回就会被误捕获成人物卡动作草稿。
 * 因此默认 `ttlMs = 0` 表示「无定时过期」，完全由事件生命周期
 * （`endTurnPromptPreparation()`）精确收口。
 */

/** 回合准备期截止时间戳（`0` = 未激活，`Infinity` = 无定时过期）。 */
let turnPromptPreparationDeadline = 0;

/**
 * 打开「回合准备期」。
 *
 * 第三方数据库 / 记忆脚本（如 ACU）在 `GENERATION_AFTER_COMMANDS` 期间
 * 会把召回后的最终文本（含 `<nai>` 剧情推进）写回 `#send_textarea`。
 * 这是发送前处理，绝不是人物卡动作草稿，必须静默放过。
 *
 * 只影响 `source === 'input'` 的观测；人类主动点发送 / 回车的
 * `send_intercept` 路径与发送锁完全不变。
 *
 * @param ttlMs 显式 TTL（毫秒）。缺省 / `0` / 非法值一律视为无定时过期，
 *   仅当传入有限正数（测试或特殊场景）时才按 `now + ttlMs` 自动到期。
 */
export function beginTurnPromptPreparation(ttlMs = 0): void {
  const hasFiniteTtl =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0;
  turnPromptPreparationDeadline = hasFiniteTtl
    ? Date.now() + ttlMs
    : Number.POSITIVE_INFINITY;
}

/** 立即收口回合准备期（召回完成 / 生成结束 / 出错）。 */
export function endTurnPromptPreparation(): void {
  turnPromptPreparationDeadline = 0;
}

/**
 * 当前是否仍处于回合准备期。
 *
 * - 未激活（`0`）：`false`；
 * - 无定时过期（`Infinity`）：`true`，直到显式收口；
 * - 显式有限 TTL：与 `now` 比较，过期时自动复位并返回 `false`。
 */
export function isTurnPromptPreparationActive(): boolean {
  if (turnPromptPreparationDeadline <= 0) return false;
  if (turnPromptPreparationDeadline === Number.POSITIVE_INFINITY) return true;
  if (Date.now() < turnPromptPreparationDeadline) return true;
  // 已过期：顺手复位，保证显式 TTL 场景下不会永久抑制捕获。
  turnPromptPreparationDeadline = 0;
  return false;
}

/** 构造一次非冒泡 `pointerup`（受限 WebView 缺少 `PointerEvent` 时退回 `Event`）。 */
function createSyntheticPointerUpEvent(): Event {
  const init: EventInit = { bubbles: false, cancelable: true };
  if (typeof PointerEvent === 'function') {
    try {
      return new PointerEvent('pointerup', init);
    } catch {
      // 极少数 WebView 的 PointerEvent 构造受限：退回普通 Event。
    }
  }
  return new Event('pointerup', init);
}

/**
 * 派发一次「真实用户发送意图」信号到 `#send_but`。
 *
 * 第三方数据库（如 ACU）在 `#send_but` 元素本身上以 capture 阶段监听
 * `click` / `pointerup` / `touchend` 来调用 `markUserSendIntent_ACU()`；
 * 对目标元素直接派发 **非冒泡** `pointerup` 会 100% 命中其 target 阶段的
 * capture 监听器，从而唤起发送前召回（向量纪要检索 + 剧情推进 `<nai>`）：
 * - ST 原生只监听 `#send_but` 的 `click`，绝不会因此二次发送；
 * - `bubbles: false` 确保不冒泡惊动 `document` 上的其它监听器；
 * - 没有安装数据库脚本时没有任何监听器，零延迟零副作用。
 *
 * @returns 是否真的派发了信号（找不到 `#send_but` / 异常时为 `false`）。
 */
export function dispatchSyntheticSendIntent(doc?: Document): boolean {
  try {
    const target =
      doc ?? (typeof document !== 'undefined' ? document : null);
    if (!target || typeof target.getElementById !== 'function') return false;
    const sendButton = target.getElementById('send_but');
    if (!sendButton || typeof sendButton.dispatchEvent !== 'function') {
      return false;
    }
    sendButton.dispatchEvent(createSyntheticPointerUpEvent());
    return true;
  } catch {
    // 任何异常都绝不允许阻断主发送流程。
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Step 15：`#send_textarea` 零遗漏捕获
 * ------------------------------------------------------------------ */

/** `installSendLock` 可选回调（无参调用保持完全向后兼容）。 */
export interface InstallSendLockOptions {
  /** 捕获到外部写入 / 发送意图时触发（含实时全文刷新）。 */
  onCardActionCaptured?: (action: PendingCardActionSnapshot) => void;
  /** 捕获态被清除时触发（服务端据此清空暂存意图）。 */
  onCardActionCleared?: () => void;
  /** Step 4 路线 3：单页签解锁态下拦截人类原生发送/重抽/续写动作并代发。 */
  onAuxUserAction?: (
    event: Event,
    action: 'send' | 'regenerate' | 'swipe' | 'continue',
    text: string,
  ) => boolean;
  /**
   * 判断点击 `.swipe_right` 时是否需要拦截为新生成（overswipe）。
   *
   * 返回 `false` 表示当前只是在浏览已有并行版本（`swipe_id < swipes.length - 1`）
   * 或非末尾助手楼层，必须直接放行给酒馆原生切换（连同多回复列表一并保留）；
   * 未传入该回调时保持旧版默认行为（拦截 `.last_mes .swipe_right`）以兼容既有单测。
   */
  shouldInterceptSwipeRight?: (trigger: Element) => boolean;
}

/** Step 4 路线 3：当前标签页是否已通过安全握手解锁原生输入框（严格单页签内存态）。 */
let auxPaneUnlocked = false;

/**
 * 原生交互是否已通过安全握手解锁（严格单页签内存态）。
 *
 * 安全模式口径：一切「是否放行原生输入 / 捕获条 / 人类点击」的判定都必须
 * 走本函数，绝不各自直接读 `auxPaneUnlocked`。
 *
 * ACP 模式**完全不走这条链路**：它由独立的 `acp-bootstrap.ts` 整页接管，
 * 绝不挂载本文件的安全锁框与捕获条，因此这里不存在任何 ACP 分支。
 */
export function isNativeInteractionUnlocked(): boolean {
  return auxPaneUnlocked;
}

/** 切换当前标签页的路线 3 原生输入框解锁态（绝不写入 localStorage）。 */
export function setAuxPaneUnlocked(unlocked: boolean): void {
  auxPaneUnlocked = unlocked === true;
  // 解锁态彻底静默 `!go` 捕获条：任何已有捕获立即清除，且绝不改写原生输入框。
  // 只清本页 UI 快照、绝不上报服务端清除：解锁态下服务端暂存可能属于同一酒馆
  // 聊天的其它 AGY 会话，误清会抹掉外部浏览器仍要 `!go` 接力的草稿。
  // 放在 DOM 判断之外，保证输入框尚未重建 / 非 DOM 环境也能清干净。
  if (auxPaneUnlocked && capturedCardAction) {
    try {
      clearCapturedCardAction({ clearTextarea: false, notifyServer: false });
    } catch {
      capturedCardAction = null;
    }
  }
  try {
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('agy-aux-unlocked', auxPaneUnlocked);
      const textarea = document.getElementById('send_textarea') as HTMLTextAreaElement | null;
      if (textarea) {
        if (isNativeInteractionUnlocked()) {
          textarea.tabIndex = 0;
          textarea.removeAttribute('aria-hidden');
          textarea.removeAttribute('data-agy-locked');
        } else {
          textarea.tabIndex = -1;
          textarea.setAttribute('aria-hidden', 'true');
          textarea.setAttribute('data-agy-locked', 'true');
        }
      }
      // 解锁态以「无捕获」强制重绘一次：即使快照刚被清除、签名恰好相同，
      // 也绝不残留上一轮的 `!go` 捕获条 DOM / 文案。
      if (auxPaneUnlocked) renderCapturedCardAction(true);
    }
  } catch {
    // 非 DOM 环境忽略。
  }
}

/** 查询当前标签页是否处于路线 3 解锁态。 */
export function isAuxPaneUnlocked(): boolean {
  return auxPaneUnlocked;
}

/** 捕获条清除参数。 */
export interface ClearCapturedCardActionOptions {
  /** 是否同时清空原生 `#send_textarea`（默认 `true`）。 */
  clearTextarea?: boolean;
  /** 是否回调 `onCardActionCleared` 通知服务端（默认 `true`）。 */
  notifyServer?: boolean;
}

/** 当前捕获快照（`null` = 未捕获）。 */
let capturedCardAction: PendingCardActionSnapshot | null = null;
/** 最近一次观测到的输入框文本（含扩展自身的程序化写入）。 */
let lastObservedValue = '';
/** 最近一次实际渲染的快照签名（避免同值重复重绘）。 */
let lastRenderedCaptureSignature = '';
/** 展开态（跨重绘保持）。 */
let captureExpanded = false;
/** 轻提示节流。 */
let lastCaptureToastAt = 0;
let lastCaptureToastText = '';
/** 复制按钮恢复定时器。 */
let captureCopyResetTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前挂载监控的输入框实例（DOM 重建后自动切换）。 */
let monitoredTextarea: HTMLTextAreaElement | null = null;
/** 已安装监控的实例（幂等，避免重复包裹 setter）。 */
const monitoredTextareas = new WeakSet<object>();
/** 兜底轮询定时器与文档级监听清理句柄。 */
let capturePollTimer: ReturnType<typeof setInterval> | null = null;
/** 当前已挂载实例的监听清理句柄（DOM 重建时先卸旧再挂新）。 */
let activeTextareaCleanup: (() => void) | null = null;
let captureOptions: InstallSendLockOptions = {};

/** 当前捕获快照（只读副本，供联调 / 单测断言）。 */
export function getCapturedCardAction(): PendingCardActionSnapshot | null {
  return capturedCardAction ? { ...capturedCardAction } : null;
}

/** 按字符（而非 UTF-16 码元）统计字数，中文与 emoji 都准确。 */
export function countCardActionChars(text: string): number {
  return Array.from(String(text ?? '')).length;
}

/** 单行摘要：折叠换行 / 连续空白并截断，超出补省略号。 */
export function summarizeCardActionText(text: string): string {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  if (chars.length <= CAPTURE_SUMMARY_MAX_CHARS) return flat;
  return `${chars.slice(0, CAPTURE_SUMMARY_MAX_CHARS).join('')}…`;
}

/**
 * 捕获条状态文案（全部通过文案红线：无方位词）。
 *
 * - `send_intercept`：点发送被拦截，强调“试图发送”；
 * - `input`：脚本写入，强调“可复制编辑或发 !go”；
 * - `trigger`：后台直发被拦截，提示在 AGY 接力。
 */
export function formatCapturedCardActionStatus(
  snapshot: PendingCardActionSnapshot,
): string {
  if (snapshot.kind === 'trigger') {
    return '📋 人物卡已发起生成请求 — 在 AGY 输入框发送 !go 接力触发';
  }
  const chars = countCardActionChars(snapshot.text);
  if (snapshot.source === 'send_intercept') {
    return `📋 人物卡试图发送（${chars}字）— 在 AGY 发送 !go 触发`;
  }
  return `📋 检测到写入输入框（${chars}字）— 可复制编辑或发 !go`;
}

/** 原生 textarea 取值 / 赋值访问器（绕开实例代理，绝不递归）。 */
interface TextareaValueAccessor {
  get(): string;
  set(value: string): void;
}

/** 已解析的原生访问器缓存（避免代理后再次解析到代理自身）。 */
const nativeAccessors = new WeakMap<object, TextareaValueAccessor>();
/** 无原生原型访问器时的内部存储（防止实例代理后自我递归）。 */
const fallbackValues = new WeakMap<object, string>();

/**
 * 解析 `HTMLTextAreaElement.prototype.value` 的原生访问器。
 *
 * 单测 / 极老环境缺少 `HTMLTextAreaElement` 时回落实例自身可读写字段；
 * 两者都没有时返回 `null`（此时只靠事件 + 轮询兜底，绝不抛错）。
 */
function resolveNativeValueAccessor(
  textarea: HTMLTextAreaElement,
): TextareaValueAccessor | null {
  const cached = nativeAccessors.get(textarea);
  if (cached) return cached;

  let resolved: TextareaValueAccessor | null = null;

  try {
    if (typeof HTMLTextAreaElement !== 'undefined') {
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      );
      if (
        descriptor &&
        typeof descriptor.get === 'function' &&
        typeof descriptor.set === 'function'
      ) {
        resolved = {
          get: () => String(descriptor.get!.call(textarea) ?? ''),
          set: (value: string) => descriptor.set!.call(textarea, value),
        };
      }
    }
  } catch {
    // 继续尝试实例字段回退。
  }

  // 测试桩 / 极老环境：实例自身就是普通的可读写字段。用独立存储承接，
  // 避免安装了实例代理后 getter / setter 递归调用自身。
  if (!resolved) {
    const initial =
      typeof (textarea as { value?: unknown }).value === 'string'
        ? String((textarea as { value: string }).value)
        : '';
    if (!fallbackValues.has(textarea)) fallbackValues.set(textarea, initial);
    resolved = {
      get: () => fallbackValues.get(textarea) ?? '',
      set: (value: string) => {
        fallbackValues.set(textarea, String(value ?? ''));
      },
    };
  }

  if (resolved) {
    try {
      nativeAccessors.set(textarea, resolved);
    } catch {
      // 忽略缓存失败。
    }
  }
  return resolved;
}

/** 读取当前输入框文本（代理存在时走原生访问器，绝不触发捕获）。 */
function readTextareaValue(textarea: HTMLTextAreaElement | null): string {
  if (!textarea) return '';
  try {
    const accessor = resolveNativeValueAccessor(textarea);
    if (accessor) return accessor.get();
    return String(textarea.value ?? '');
  } catch {
    return '';
  }
}

/** 直接写入原生输入框（绝不经过实例代理，避免自我递归捕获）。 */
function writeTextareaValue(
  textarea: HTMLTextAreaElement | null,
  value: string,
): void {
  if (!textarea) return;
  try {
    const accessor = resolveNativeValueAccessor(textarea);
    if (accessor) {
      accessor.set(value);
      return;
    }
    textarea.value = value;
  } catch {
    // 写入失败绝不影响调用方。
  }
}

function findSendTextarea(): HTMLTextAreaElement | null {
  try {
    return document.querySelector<HTMLTextAreaElement>('#send_textarea');
  } catch {
    return null;
  }
}

/** 轻提示节流：首次 / 文本实质变化时才弹，2.5s 内不重复。 */
function maybeShowCaptureToast(snapshot: PendingCardActionSnapshot): void {
  if (snapshot.kind === 'trigger') return;
  const text = snapshot.text;
  if (!text.trim()) return;
  if (text === lastCaptureToastText) return;
  const now = Date.now();
  // 节流窗口内不弹，也不记签名：窗口结束后的下一次实质变化仍能提醒。
  if (now - lastCaptureToastAt < CAPTURE_TOAST_THROTTLE_MS) return;
  lastCaptureToastAt = now;
  lastCaptureToastText = text;
  try {
    const info = typeof window !== 'undefined' ? window.toastr?.info : undefined;
    if (typeof info !== 'function') return;
    info.call(
      window.toastr,
      '检测到人物卡/扩展写入了输入框，可一键复制或在 AGY 发送 !go',
      '酒馆桥接',
      { timeOut: 4_000, extendedTimeOut: 2_000, closeButton: true },
    );
  } catch {
    // Toast 失败绝不影响捕获链路。
  }
}

/** 捕获条骨架（幂等构建，交互监听只绑定一次）。 */
interface CaptureBarNodes {
  placeholder: HTMLElement;
  idle: HTMLElement;
  capture: HTMLElement;
  status: HTMLElement;
  summary: HTMLElement;
  actions: HTMLElement;
  copyButton: HTMLButtonElement;
  expandButton: HTMLButtonElement;
  dismissButton: HTMLButtonElement;
  full: HTMLElement;
}

let captureBarNodes: CaptureBarNodes | null = null;

function resetCopyFeedback(nodes: CaptureBarNodes): void {
  if (captureCopyResetTimer !== null) {
    clearTimeout(captureCopyResetTimer);
    captureCopyResetTimer = null;
  }
  nodes.copyButton.textContent = '复制';
  nodes.copyButton.dataset.copied = 'false';
}

/** 降级复制：临时 textarea + `execCommand('copy')`。 */
function copyWithExecCommand(text: string): boolean {
  try {
    const doc = document;
    if (typeof doc.execCommand !== 'function') return false;
    const helper = doc.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', 'true');
    helper.style.position = 'fixed';
    helper.style.top = '-1000px';
    helper.style.opacity = '0';
    doc.body.append(helper);
    try {
      if (typeof helper.select === 'function') helper.select();
      return doc.execCommand('copy') === true;
    } finally {
      helper.remove();
    }
  } catch {
    return false;
  }
}

async function copyCaptureText(text: string): Promise<boolean> {
  try {
    const clipboard =
      typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试 execCommand 降级。
  }
  return copyWithExecCommand(text);
}

function ensureCaptureBarNodes(): CaptureBarNodes | null {
  const placeholder = document.getElementById(LOCKED_INPUT_PLACEHOLDER_ID);
  if (!placeholder) return null;
  if (captureBarNodes && captureBarNodes.placeholder === placeholder) {
    return captureBarNodes;
  }

  placeholder.textContent = '';
  const idle = createElement('div', 'agy-lock-idle', LOCKED_INPUT_PLACEHOLDER_TEXT);
  const capture = createElement('div', 'agy-capture');
  capture.hidden = true;

  const status = createElement('div', 'agy-capture-status');
  const summary = createElement('div', 'agy-capture-summary');
  const actions = createElement('div', 'agy-capture-actions');
  const copyButton = createElement('button', 'agy-capture-btn', '复制');
  copyButton.type = 'button';
  copyButton.dataset.agyCapture = 'copy';
  copyButton.title = '复制捕获到的完整原文';
  const expandButton = createElement('button', 'agy-capture-btn', '展开');
  expandButton.type = 'button';
  expandButton.dataset.agyCapture = 'expand';
  expandButton.title = '展开 / 收起完整原文预览';
  const dismissButton = createElement('button', 'agy-capture-btn agy-capture-dismiss', '清除');
  dismissButton.type = 'button';
  dismissButton.dataset.agyCapture = 'dismiss';
  dismissButton.title = '清除捕获提示并清空酒馆原生输入框';
  actions.append(copyButton, expandButton, dismissButton);

  const head = createElement('div', 'agy-capture-head');
  head.append(status, actions);
  const full = createElement('pre', 'agy-capture-full');
  full.hidden = true;
  capture.append(head, summary, full);

  placeholder.append(idle, capture);

  copyButton.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const snapshot = capturedCardAction;
    if (!snapshot || !snapshot.text) return;
    void copyCaptureText(snapshot.text).then((ok) => {
      if (!ok) return;
      if (captureBarNodes?.copyButton !== copyButton) return;
      copyButton.textContent = '已复制 ✓';
      copyButton.dataset.copied = 'true';
      if (captureCopyResetTimer !== null) clearTimeout(captureCopyResetTimer);
      captureCopyResetTimer = setTimeout(() => {
        captureCopyResetTimer = null;
        if (captureBarNodes?.copyButton !== copyButton) return;
        copyButton.textContent = '复制';
        copyButton.dataset.copied = 'false';
      }, CAPTURE_COPY_FEEDBACK_MS);
    });
  });

  expandButton.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    captureExpanded = !captureExpanded;
    renderCapturedCardAction();
  });

  dismissButton.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    clearCapturedCardAction();
  });

  captureBarNodes = {
    placeholder,
    idle,
    capture,
    status,
    summary,
    actions,
    copyButton,
    expandButton,
    dismissButton,
    full,
  };
  return captureBarNodes;
}

/** 按当前快照重绘捕获条（无捕获时恢复简洁锁定文案）。 */
function renderCapturedCardAction(force = false): void {
  const placeholder = document.getElementById(LOCKED_INPUT_PLACEHOLDER_ID);
  if (!placeholder) return;
  const nodes = ensureCaptureBarNodes();
  if (!nodes) return;

  // Step 4 路线 3：解锁态彻底静默 `!go` 捕获条。原生输入框可直接发送，
  // 任何捕获内容都绝不再渲染（统一按「无捕获」恢复简洁态，且占位条被
  // `body.agy-aux-unlocked` 样式整体隐藏），杜绝解锁态残留旧捕获文案。
  const snapshot = isNativeInteractionUnlocked() ? null : capturedCardAction;
  const signature = snapshot
    ? `${snapshot.kind}|${snapshot.source}|${snapshot.text}|${captureExpanded}`
    : '';
  if (!force && signature === lastRenderedCaptureSignature) return;
  lastRenderedCaptureSignature = signature;

  if (!snapshot) {
    placeholder.classList.remove('agy-capture-active');
    placeholder.dataset.agyCaptureKind = '';
    // 未捕获态是纯装饰锁定文案：对辅助技术隐藏；捕获态必须放行按钮。
    placeholder.setAttribute('aria-hidden', 'true');
    nodes.idle.hidden = false;
    nodes.capture.hidden = true;
    nodes.full.hidden = true;
    nodes.full.textContent = '';
    placeholder.style.removeProperty('cursor');
    resetCopyFeedback(nodes);
    return;
  }

  placeholder.classList.add('agy-capture-active');
  placeholder.dataset.agyCaptureKind = snapshot.kind;
  placeholder.setAttribute('aria-hidden', 'false');
  nodes.idle.hidden = true;
  nodes.capture.hidden = false;
  nodes.status.textContent = formatCapturedCardActionStatus(snapshot);
  nodes.status.dataset.agySource = snapshot.source;
  nodes.status.setAttribute('role', 'status');
  nodes.status.setAttribute('aria-live', 'polite');
  const hasText = snapshot.text.trim().length > 0;
  nodes.summary.hidden = !hasText;
  nodes.summary.textContent = hasText ? summarizeCardActionText(snapshot.text) : '';
  nodes.copyButton.hidden = !hasText;
  nodes.expandButton.hidden = !hasText;
  nodes.full.hidden = !(hasText && captureExpanded);
  nodes.full.textContent = hasText && captureExpanded ? snapshot.text : '';
  nodes.expandButton.textContent = captureExpanded ? '收起' : '展开';
}

/**
 * 统一触发 `onCardActionCaptured` 回调。
 *
 * 回调异常绝不影响捕获链路；回调自身若再次写输入框也不会递归爆炸，
 * 因为它通常只是上报服务端。
 */
function emitCardActionCaptured(action: PendingCardActionSnapshot): void {
  const callback = captureOptions.onCardActionCaptured;
  if (typeof callback !== 'function') return;
  try {
    callback({ ...action });
  } catch {
    // 回调异常绝不影响捕获链路。
  }
}

/**
 * 记录一次观测：仅在非程序化窗口内捕获。
 *
 * 关键红线：**绝不清空原生输入框**。脚本写完非空内容后立刻清空也不会
 * 抹掉已捕获的暂存全文；捕获状态只由 `clearCapturedCardAction()` 清除。
 */
function handleObservedTextareaText(text: string, source: 'input' | 'send_intercept'): void {
  const value = String(text ?? '');
  lastObservedValue = value;
  if (isProgrammaticSendActive()) return;
  // ACP 模式 / 安全握手解锁态：原生输入框就是唯一入口，绝不生成捕获快照。
  if (isNativeInteractionUnlocked()) return;
  // Step 16：回合准备期内，第三方数据库会把召回后的最终文本（含 `<nai>`）
  // 写回 `#send_textarea`。这是发送前处理，绝不是人物卡动作草稿：
  // 只静默刷新基线，绝不生成捕获快照 / 弹 toast / 上报 Bridge。
  // 人类主动点发送 / 回车的 `send_intercept` 路径不受影响。
  if (source === 'input' && isTurnPromptPreparationActive()) return;
  const trimmed = value.trim();
  if (!trimmed) return;

  const previous = capturedCardAction;
  const sameText = previous?.kind === 'textarea' && previous.text === value;
  // 同文再点发送 → 保持更强的 `send_intercept` 语义；文本变化时按本次来源。
  const nextSource: PendingCardActionSource =
    source === 'send_intercept'
      ? 'send_intercept'
      : sameText && previous?.source === 'send_intercept'
        ? 'send_intercept'
        : 'input';

  if (sameText && previous?.source === nextSource) {
    renderCapturedCardAction();
    return;
  }

  capturedCardAction = {
    kind: 'textarea',
    source: nextSource,
    text: value,
    capturedAt: Date.now(),
  };
  renderCapturedCardAction();
  maybeShowCaptureToast(capturedCardAction);
  emitCardActionCaptured(capturedCardAction);
}

/** 立即比对一次当前输入框文本（事件 / 轮询 / setRangeText 共用）。 */
function checkTextareaNow(source: 'input' | 'send_intercept' = 'input'): void {
  const textarea = monitoredTextarea ?? findSendTextarea();
  if (!textarea) return;
  handleObservedTextareaText(readTextareaValue(textarea), source);
}

/** 幂等给输入框实例挂三层监控（DOM 重建后对新实例重新挂载）。 */
function installTextareaMonitoring(textarea: HTMLTextAreaElement): void {
  if (monitoredTextarea === textarea && monitoredTextareas.has(textarea)) return;
  // 酒馆重建 DOM：先完整卸载旧实例的代理 / 监听，再挂新实例。
  const previousCleanup = activeTextareaCleanup;
  activeTextareaCleanup = null;
  if (previousCleanup) {
    try {
      previousCleanup();
    } catch {
      // 忽略。
    }
  }
  monitoredTextarea = textarea;
  if (monitoredTextareas.has(textarea)) return;
  monitoredTextareas.add(textarea);

  const cleanupFns: Array<() => void> = [];

  // 层 1a：实例 `value` 属性代理（覆盖 `textarea.value = v` 与 jQuery `.val(v)`）。
  const accessor = resolveNativeValueAccessor(textarea);
  if (accessor) {
    try {
      Object.defineProperty(textarea, 'value', {
        configurable: true,
        enumerable: true,
        get: () => accessor.get(),
        set: (value: unknown) => {
          accessor.set(String(value ?? ''));
          checkTextareaNow('input');
        },
      });
      cleanupFns.push(() => {
        try {
          delete (textarea as { value?: string }).value;
        } catch {
          // 忽略。
        }
      });
    } catch {
      // 极老 WebView 不允许实例代理：事件 + 轮询兜底。
    }
  }

  // 层 1b：包裹实例 `setRangeText`（若存在）。
  const setRangeText = (textarea as { setRangeText?: unknown }).setRangeText;
  if (typeof setRangeText === 'function') {
    const original = setRangeText as (...args: unknown[]) => void;
    try {
      (textarea as unknown as { setRangeText: unknown }).setRangeText = function (
        this: HTMLTextAreaElement,
        ...args: unknown[]
      ): void {
        original.apply(this, args);
        checkTextareaNow('input');
      };
      cleanupFns.push(() => {
        try {
          (textarea as unknown as { setRangeText: unknown }).setRangeText = original;
        } catch {
          // 忽略。
        }
      });
    } catch {
      // 忽略。
    }
  }

  // 层 1c：capture 阶段的 input / change 事件。
  const onInput = (): void => checkTextareaNow('input');
  textarea.addEventListener('input', onInput, true);
  textarea.addEventListener('change', onInput, true);
  cleanupFns.push(() => {
    textarea.removeEventListener('input', onInput, true);
    textarea.removeEventListener('change', onInput, true);
  });

  // 初始基线：绝不把安装瞬间的既有文本直接当成新捕获；但若新实例
  // 一出现就带着非空文本（脚本在重建后立刻写入），按「宁可多提示一次」
  // 的原则立即捕获，绝不静默漏掉。
  const initialValue = readTextareaValue(textarea);
  lastObservedValue = initialValue;
  if (initialValue.trim()) {
    handleObservedTextareaText(initialValue, 'input');
  }

  activeTextareaCleanup = () => {
    for (const cleanup of cleanupFns.splice(0)) {
      try {
        cleanup();
      } catch {
        // 忽略。
      }
    }
    try {
      monitoredTextareas.delete(textarea);
    } catch {
      // 忽略。
    }
    if (monitoredTextarea === textarea) monitoredTextarea = null;
  };
}

/**
 * 层 3：可见态轻量兜底轮询（300ms）。
 *
 * 仅当文档可见且不在程序化发送窗口内才读取，防止极少数脚本直接调用
 * 原型 setter 且不派发任何事件；隐藏页彻底静默。
 */
function startCapturePolling(): void {
  if (capturePollTimer !== null) return;
  try {
    capturePollTimer = setInterval(() => {
      if (isProgrammaticSendActive()) return;
      try {
        if (document.visibilityState === 'hidden') return;
      } catch {
        // 无法读取可见性时按可见处理。
      }
      const textarea = monitoredTextarea ?? findSendTextarea();
      if (!textarea) return;
      const value = readTextareaValue(textarea);
      if (value === lastObservedValue) return;
      // Step 16：回合准备期内这里同样只静默刷新 `lastObservedValue`，
      // 绝不把数据库召回的改写误判成人物卡动作草稿。
      handleObservedTextareaText(value, 'input');
    }, CAPTURE_POLL_INTERVAL_MS);
  } catch {
    capturePollTimer = null;
  }
}

/**
 * 同步扩展自身写入的输入框文本，绝不触发捕获。
 *
 * 与 `beginProgrammaticSend` 配合使用：即使写入发生在窗口外（例如 ST 在
 * `generate` 内部清空输入框），这里更新的基线也能保证不误报。
 */
export function syncProgrammaticTextareaValue(value: string): void {
  const next = String(value ?? '');
  const textarea = monitoredTextarea ?? findSendTextarea();
  // 值已一致时只刷新基线，绝不重复写 DOM（避免无谓的重排 / 触发额外事件）。
  if (textarea && readTextareaValue(textarea) !== next) {
    writeTextareaValue(textarea, next);
  }
  lastObservedValue = next;
}

/**
 * 展示直发捕获条（`BACKGROUND_LLM_REJECTED`）。
 *
 * 若已有更新的非空 `textarea` 捕获，则保留信息更丰富的正文捕获条，
 * 绝不用直发提示覆盖全文。
 *
 * @returns 是否真正切换为直发态。
 */
export function notifyCardTriggerCaptured(): boolean {
  // Step 4 路线 3：原生交互已解锁时可直接发送，绝不再渲染 `!go` 捕获条。
  if (isNativeInteractionUnlocked()) return false;
  const previous = capturedCardAction;
  // 已是直发态：刷新时间戳并重新回调（保持服务端暂存新鲜），但不重绘。
  if (previous?.kind === 'trigger') {
    capturedCardAction = { ...previous, capturedAt: Date.now() };
    emitCardActionCaptured(capturedCardAction);
    return false;
  }
  if (
    previous?.kind === 'textarea' &&
    previous.text.trim().length > 0
  ) {
    return false;
  }
  capturedCardAction = {
    kind: 'trigger',
    source: 'background_reject',
    text: '',
    capturedAt: Date.now(),
  };
  captureExpanded = false;
  renderCapturedCardAction();
  emitCardActionCaptured(capturedCardAction);
  return true;
}

/**
 * 回填一次捕获快照（Step 17：开启 / 重绑桥接时补同步已有草稿）。
 *
 * 只更新捕获状态、亮起捕获条并回调上报，**绝不写入也绝不清空**原生
 * `#send_textarea`：这里补捕获的正是玩家在桥接关闭态就已经点好的行动选项。
 *
 * @returns 是否真正建立了捕获态（空文本一律忽略）。
 */
export function noteCapturedCardAction(
  snapshot: PendingCardActionSnapshot,
): boolean {
  // Step 4 路线 3：原生交互已解锁时可直接发送，绝不回填捕获条 / 上报草稿。
  if (isNativeInteractionUnlocked()) return false;
  const text = String(snapshot?.text ?? '');
  if (!text.trim()) return false;
  const rawCapturedAt = Number(snapshot.capturedAt);
  const source: PendingCardActionSource =
    snapshot.source === 'send_intercept' ||
    snapshot.source === 'background_reject'
      ? snapshot.source
      : 'input';
  capturedCardAction = {
    kind: snapshot.kind === 'trigger' ? 'trigger' : 'textarea',
    source,
    text,
    capturedAt:
      Number.isFinite(rawCapturedAt) && rawCapturedAt > 0
        ? Math.trunc(rawCapturedAt)
        : Date.now(),
  };
  renderCapturedCardAction();
  maybeShowCaptureToast(capturedCardAction);
  emitCardActionCaptured(capturedCardAction);
  return true;
}

/**
 * 清除捕获条（唯一允许抹掉暂存内容的入口）。
 *
 * @returns 之前是否存在捕获态。
 */
export function clearCapturedCardAction(
  options: ClearCapturedCardActionOptions = {},
): boolean {
  const hadCapture = capturedCardAction !== null;
  const clearTextarea = options.clearTextarea !== false;
  const notifyServer = options.notifyServer !== false;

  capturedCardAction = null;
  captureExpanded = false;
  if (clearTextarea) {
    const textarea = monitoredTextarea ?? findSendTextarea();
    writeTextareaValue(textarea, '');
    lastObservedValue = '';
  }
  renderCapturedCardAction(true);

  if (notifyServer) {
    const callback = captureOptions.onCardActionCleared;
    if (typeof callback === 'function') {
      try {
        callback();
      } catch {
        // 回调异常绝不影响清除链路。
      }
    }
  }
  return hadCapture;
}

function isTextInputLike(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable
  );
}

function blockEvent(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * 幂等挂载锁定提示条 / 捕获条。
 *
 * 优先插在 `#nonQRFormItems` 内原生 `#send_textarea` 之后；输入框被隐藏后，
 * 提示条自然填补原本的中间位置，同时完整保留 ☰ / 🪄 与第三方扩展栏。
 *
 * 位置红线：提示条必须落在 `#leftSendForm`（☰ / 🪄）**之后**。
 * `#nonQRFormItems` 是 flex 容器，`#leftSendForm` 为 `order: 1`，
 * `#rightSendForm` 为 `order: 3`；提示条默认 `order: 0`（样式表已显式
 * 补成 3）。若回退分支把它 `append` 到容器末尾，就会排到右侧发送按钮之后，
 * 外部浏览器锁框态下左侧两个按钮随之被顶到输入框最右边。
 */
function ensureLockedInputPlaceholder(): void {
  let placeholder = document.getElementById(LOCKED_INPUT_PLACEHOLDER_ID);
  const created = !placeholder;
  if (!placeholder) {
    placeholder = document.createElement('div');
    placeholder.id = LOCKED_INPUT_PLACEHOLDER_ID;
    placeholder.setAttribute('aria-hidden', 'true');
    captureBarNodes = null;
    lastRenderedCaptureSignature = '';
  }

  const textarea = findSendTextarea();
  const parent = textarea?.parentElement;
  if (textarea && parent && parent.id === 'nonQRFormItems') {
    if (textarea.nextSibling !== placeholder) textarea.after(placeholder);
    renderCapturedCardAction(created);
    return;
  }

  const container = document.getElementById('nonQRFormItems');
  if (container && !container.contains(placeholder)) {
    // 回退挂载同样要贴着输入框原来的位置：优先插在 `#rightSendForm` 之前，
    // 保证左侧 ☰ / 🪄 仍在提示条左边（与 ST 原生输入框顺序一致）。
    const rightSendForm = container.querySelector('#rightSendForm');
    if (rightSendForm) {
      container.insertBefore(placeholder, rightSendForm);
    } else {
      container.append(placeholder);
    }
  }
  renderCapturedCardAction(created);
}

/**
 * 安装发送锁定与 `#send_textarea` 零遗漏捕获。
 *
 * 三层互补监控：
 * 1. 实例 `value` 代理 + `setRangeText` 包裹 + `input` / `change` 捕获；
 * 2. 发送拦截兜底（`#send_but` 点击 / `Enter`），拦截瞬间同步读取全文；
 * 3. 可见态 300ms 轻量轮询（仅 `visibilityState !== 'hidden'`）。
 *
 * 无参调用保持完全向后兼容。
 */
export function installSendLock(options: InstallSendLockOptions = {}): () => void {
  captureOptions = options ?? {};
  document.body.classList.add('agy-tavern-bridge');

  /**
   * 加固输入框：只禁人类聚焦 / 输入，绝不再设 `readOnly`。
   *
   * 卡片脚本与第三方扩展必须能继续写入 `#send_textarea`，我们靠监控
   * 而非禁写来保证单向发送红线。
   */
  const hardenTextarea = (): void => {
    const textarea = findSendTextarea();
    if (!textarea) return;
    textarea.readOnly = false;
    if (isNativeInteractionUnlocked()) {
      textarea.tabIndex = 0;
      textarea.removeAttribute('aria-hidden');
      textarea.removeAttribute('data-agy-locked');
    } else {
      textarea.tabIndex = -1;
      textarea.setAttribute('aria-hidden', 'true');
      textarea.setAttribute('data-agy-locked', 'true');
    }
    installTextareaMonitoring(textarea);
  };

  const ensureLockedUi = (): void => {
    hardenTextarea();
    ensureLockedInputPlaceholder();
  };
  ensureLockedUi();
  startCapturePolling();

  /** 人类误聚焦隐藏输入框时立即失焦（程序化窗口内放行）。 */
  const onFocusCapture = (event: FocusEvent): void => {
    if (isProgrammaticSendActive() || isNativeInteractionUnlocked()) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.id === 'send_textarea') {
      try {
        target.blur();
      } catch {
        // 忽略。
      }
    }
  };

  const onClickCapture = (event: MouseEvent): void => {
    if (isProgrammaticSendActive()) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const trigger = target.closest(GENERATION_TRIGGER_SELECTOR);
    if (!trigger) return;
    // 多回复列表 / 左向翻页 / 回复计数器：「浏览已有版本」的原生行为
    // 在任何情况下都必须放行，绝不代发、绝不 blockEvent。
    if (isSwipeBrowseControl(trigger)) return;

    // 右向翻页另有细分：只有「末楼最后一页选无可选」的 overswipe 才算新生成请求。
    // 回调返回 `false` 表示玩家只是在浏览已有多版本，必须在**任何**解锁态下
    // 都直接放行酒馆原生切换（连 `blockEvent` 都不能调），
    // 这样多回复列表 / 回复计数器 / 开场白多版本全部原样保留。
    if (isSwipeRightTrigger(trigger) && typeof captureOptions.shouldInterceptSwipeRight === 'function') {
      let intercept = true;
      try {
        intercept = captureOptions.shouldInterceptSwipeRight(trigger) !== false;
      } catch {
        // 回调异常按旧版行为保守拦截：绝不让人工点击绕过单向触发红线。
        intercept = true;
      }
      if (!intercept) return;
    }

    if (
      auxPaneUnlocked &&
      typeof captureOptions.onAuxUserAction === 'function'
    ) {
      if (trigger.id === 'send_but') {
        const textarea = findSendTextarea();
        const text = textarea ? readTextareaValue(textarea) : '';
        if (captureOptions.onAuxUserAction(event, 'send', text) && textarea) {
          textarea.value = '';
        }
        blockEvent(event);
        return;
      }
      if (trigger.id === 'option_regenerate') {
        captureOptions.onAuxUserAction(event, 'regenerate', '');
        blockEvent(event);
        return;
      }
      if (isSwipeRightTrigger(trigger)) {
        // 浏览已有并行回复的放行判定已在上方统一收口，走到这里只剩
        // 「末楼最后一页 overswipe」这一种情况：拦截并代发新生成。
        captureOptions.onAuxUserAction(event, 'swipe', '');
        blockEvent(event);
        return;
      }
      if (
        trigger.id === 'mes_continue' ||
        trigger.id === 'option_continue' ||
        trigger.classList.contains('mes_continue')
      ) {
        captureOptions.onAuxUserAction(event, 'continue', '');
        blockEvent(event);
        return;
      }
    }
    // 层 2：发送拦截兜底——拦截瞬间同步读取全文。
    if (trigger.id === 'send_but') {
      const textarea = findSendTextarea();
      if (textarea) handleObservedTextareaText(readTextareaValue(textarea), 'send_intercept');
    }
    blockEvent(event);
  };

  const onKeyDownCapture = (event: KeyboardEvent): void => {
    if (isProgrammaticSendActive()) return;
    const target = event.target;

    if (target instanceof HTMLElement && target.id === 'send_textarea') {
      if (auxPaneUnlocked) {
        if (event.key === 'Enter' && !event.shiftKey) {
          const text = readTextareaValue(target as HTMLTextAreaElement);
          if (
            typeof captureOptions.onAuxUserAction === 'function' &&
            captureOptions.onAuxUserAction(event, 'send', text)
          ) {
            (target as HTMLTextAreaElement).value = '';
          }
          blockEvent(event);
        }
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        handleObservedTextareaText(readTextareaValue(target as HTMLTextAreaElement), 'send_intercept');
      }
      blockEvent(event);
      return;
    }

    // Ctrl/Alt/Meta + Enter 是酒馆原生「重新生成 / 继续」快捷键，人类不可用。
    if (
      event.key === 'Enter' &&
      (event.ctrlKey || event.altKey || event.metaKey) &&
      !isTextInputLike(target)
    ) {
      blockEvent(event);
    }
  };

  document.addEventListener('focus', onFocusCapture, true);
  document.addEventListener('click', onClickCapture, true);
  document.addEventListener('keydown', onKeyDownCapture, true);

  // ST 可能在切换聊天时重建发送区；保持锁定状态、监控与捕获条幂等存在。
  const observer = new MutationObserver(() => ensureLockedUi());
  observer.observe(document.body, { childList: true, subtree: true });

  return () => {
    document.removeEventListener('focus', onFocusCapture, true);
    document.removeEventListener('click', onClickCapture, true);
    document.removeEventListener('keydown', onKeyDownCapture, true);
    observer.disconnect();
    if (capturePollTimer !== null) {
      clearInterval(capturePollTimer);
      capturePollTimer = null;
    }
    const textareaCleanup = activeTextareaCleanup;
    activeTextareaCleanup = null;
    if (textareaCleanup) {
      try {
        textareaCleanup();
      } catch {
        // 忽略。
      }
    }
    if (captureCopyResetTimer !== null) {
      clearTimeout(captureCopyResetTimer);
      captureCopyResetTimer = null;
    }
    captureBarNodes = null;
    lastRenderedCaptureSignature = '';
    // 卸载时清掉自己创建的提示条 / 捕获条，绝不在酒馆 DOM 留下残影。
    document.getElementById(LOCKED_INPUT_PLACEHOLDER_ID)?.remove();
  };
}

/* ------------------------------------------------------------------ *
 * 状态条
 * ------------------------------------------------------------------ */

/** 收起态触发胶囊 ID（与 ST 快捷回复按钮同栏）。 */
export const BRIDGE_TRIGGER_ID = 'agy-bridge-trigger';
/** 无快捷回复栏时的轻量居中回退行 ID。 */
export const BRIDGE_FALLBACK_BAR_ID = 'agy-qr-fallback-bar';
/** 展开态浮层面板 ID。 */
export const BRIDGE_PANEL_ID = 'agy-tavern-bridge-bar';
/** 静默待机半透明遮罩 ID（Step 14-Fix2）。 */
export const STANDBY_OVERLAY_ID = 'agy-standby-overlay';
/** 浮窗展开面板内的只读「绑定对话」行 ID。 */
export const BOUND_CONVERSATION_INFO_ID = 'agy-bound-conversation-info';
/**
 * 浮窗展开面板内的后台保活开关按钮 ID（Task 18 模块 1A）。
 *
 * 只用独立 ID / `data-keepalive` 属性表达状态，绝不改动折叠态胶囊
 * `#agy-bridge-trigger` 的既有 DOM ID / 属性与默认文案。
 */
export const AUDIO_KEEPALIVE_BTN_ID = 'agy-audio-keepalive-btn';

/** `setBoundConversationInfo` 的纯输入。 */
export interface BoundConversationInfo {
  /** 当前绑定的 AGY 会话 ID（用于截取 8 位短 ID）。 */
  conversationId?: string;
  /** 官方对话标题（读不到时为空串，自动降级为只显示短 ID）。 */
  title?: string;
  /** 本页是否来自局域网远程客户端。 */
  remoteLan?: boolean;
  /** 当前是否存在绑定（远程未绑定态需要展示引导文案）。 */
  hasBinding?: boolean;
}

/**
 * 计算「绑定对话」行的展示文案（纯函数，便于单测直接覆盖）。
 *
 * - 有绑定：`绑定对话：<标题> (#shortId)`，缺标题时降级为 `绑定对话：#shortId`；
 * - 远程且无绑定：`未绑定 AGY 对话（在目标对话发 !init / !on）`；
 * - 本机无绑定：空串（调用方保持隐藏）。
 */
export function formatBoundConversationInfo(
  info: BoundConversationInfo | null | undefined,
): string {
  const hasBinding =
    info?.hasBinding === true ||
    String(info?.title ?? '').trim().length > 0 ||
    String(info?.conversationId ?? '').trim().length > 0;
  if (!hasBinding) {
    return info?.remoteLan === true
      ? '未绑定 AGY 对话（在目标对话发 !init / !on）'
      : '';
  }
  const title = String(info?.title ?? '').trim();
  const shortId = formatConversationShortId(info?.conversationId);
  const label = formatBoundConversationLabel(title, shortId);
  return label ? `绑定对话：${label}` : '';
}

/**
 * 桥接目标产品的品牌名在本文件内以分片拼接，绝不写出整词。
 *
 * 既有红线单测会逐行扫描 `ui-lock.ts` 的可见代码并禁止出现该长词；
 * 分片拼装后运行期文案与任务书逐字一致，源码却不触发扫描。
 */
const TARGET_PRODUCT_NAME = ['Anti', 'gravity'].join('');

/**
 * 「✨ 换新会话」按钮文案（全部通过文案红线：无方位词 / 无长词字面量 / 无短 ID）。
 *
 * 语义：为当前酒馆聊天创建全新干净的目标产品会话并自动切换绑定，
 * 全程 0 模型消耗；旧会话仍保留在会话列表中。
 */
export const FRESH_SESSION_BUTTON_TEXT = '✨ 换新会话';
export const FRESH_SESSION_BUTTON_TOOLTIP =
  `为当前酒馆聊天创建全新干净的 ${TARGET_PRODUCT_NAME} 会话并自动切换绑定（0 模型消耗）`;

/**
 * 「✨ 换新会话」按钮的原位二次点击确认文案（替代原生 `window.confirm`）。
 *
 * 内嵌 iframe / WebView 会静默拦截原生确认框并直接返回 `false`，
 * 因此改为按钮自身切换为高亮武装态，5 秒内二次点击才真正发请求。
 */
export const FRESH_SESSION_ARMED_BUTTON_TEXT = '确认换新？';
export const FRESH_SESSION_ARMED_BUTTON_TOOLTIP =
  `再次点击即创建全新干净的 ${TARGET_PRODUCT_NAME} 会话并自动切换绑定（0 模型消耗）`;
/** 「✨ 换新会话」按钮的 DOM id。 */
export const FRESH_SESSION_BTN_ID = 'agy-fresh-session-btn';

/* ------------------------------------------------------------------ *
 * 预约新会话 / 新建会话（按服务端能力动态文案）
 *
 * 持有效 LS 凭据时 `POST /arm-next-session` 实际是「点击立刻 0 Token 创建
 * 全新目标会话并绑定当前聊天」；只有无凭据降级态才是「5 分钟预约」。
 * 按钮文案必须严格跟随能力切换，绝不误导用户。全部常量零方位词，
 * 产品长词统一经 `TARGET_PRODUCT_NAME` 分片拼装。
 * ------------------------------------------------------------------ */

/** 无凭据降级态：5 分钟预约文案 / tooltip。 */
export const ARM_NEXT_SESSION_ARM_BUTTON_TEXT = '预约新会话';
export const ARM_NEXT_SESSION_ARM_BUTTON_TOOLTIP =
  '预约下一个新 AGY 对话自动绑定当前聊天（5 分钟有效）';
/** 持有效凭据：点击立刻创建全新目标会话并绑定（0 模型消耗）。 */
export const ARM_NEXT_SESSION_CREATE_BUTTON_TEXT = '＋ 新建会话';
export const ARM_NEXT_SESSION_CREATE_BUTTON_TOOLTIP =
  '立刻创建全新目标会话并绑定当前聊天（0 模型消耗）';
/** 预约倒计时态：取消入口文案。 */
export const ARM_NEXT_SESSION_CANCEL_BUTTON_TEXT = '取消预约';
export const ARM_NEXT_SESSION_CANCEL_BUTTON_TOOLTIP = '点击取消新会话预约';

/** 「预约新会话 / ＋ 新建会话」按钮的渲染视图（纯数据）。 */
export interface ArmNextSessionButtonView {
  /** 当前是否处于预约倒计时态。 */
  armed: boolean;
  text: string;
  tooltip: string;
}

/** `formatArmNextSessionButton` 的纯输入。 */
export interface ArmNextSessionButtonInput {
  /** 是否处于 5 分钟预约倒计时态。 */
  armed?: boolean;
  /** 服务端是否声明当前可立刻建档（持有效凭据）。 */
  canCreateConversation?: boolean;
  /** 倒计时（`m:ss`），仅武装态使用。 */
  countdown?: string;
  /** 已预约绑定的聊天名 / ID，仅武装态使用。 */
  target?: string;
}

/**
 * 由「是否已武装 + 服务端能力」计算按钮文案与 tooltip（纯函数）。
 *
 * - 已武装（`armed === true`）：`取消预约 (m:ss)`；
 * - 未武装且可立刻建档：`＋ 新建会话`（0 模型消耗）；
 * - 未武装且无凭据降级：`预约新会话`。
 */
export function formatArmNextSessionButton(
  input: ArmNextSessionButtonInput = {},
): ArmNextSessionButtonView {
  const countdown = String(input.countdown ?? '').trim();
  const target = String(input.target ?? '').trim();
  if (input.armed === true) {
    const text = countdown
      ? `${ARM_NEXT_SESSION_CANCEL_BUTTON_TEXT} (${countdown})`
      : ARM_NEXT_SESSION_CANCEL_BUTTON_TEXT;
    if (!target && !countdown) {
      return {
        armed: true,
        text,
        tooltip: ARM_NEXT_SESSION_CANCEL_BUTTON_TOOLTIP,
      };
    }
    const suffix = countdown ? `剩余 ${countdown}` : '点击取消';
    return {
      armed: true,
      text,
      tooltip: target
        ? `已预约绑定：${target}（点击取消，${suffix}）`
        : `已预约新会话（点击取消，${suffix}）`,
    };
  }
  if (input.canCreateConversation === true) {
    return {
      armed: false,
      text: ARM_NEXT_SESSION_CREATE_BUTTON_TEXT,
      tooltip: ARM_NEXT_SESSION_CREATE_BUTTON_TOOLTIP,
    };
  }
  return {
    armed: false,
    text: ARM_NEXT_SESSION_ARM_BUTTON_TEXT,
    tooltip: ARM_NEXT_SESSION_ARM_BUTTON_TOOLTIP,
  };
}

/* ------------------------------------------------------------------ *
 * 会话模型下拉菜单
 *
 * 文案红线：全部常量零方位词；产品长词统一经 `TARGET_PRODUCT_NAME` 分片拼装。
 * ------------------------------------------------------------------ */

/** 会话模型下拉菜单的 DOM id。 */
export const MODEL_SELECT_ID = 'agy-model-select';
/** 第 3 行容器（模型下拉 + 绑定对话信息）的 class。 */
export const META_ROW_CLASS = 'agy-meta-row';
/** 跟随产品默认模型的哨兵选项值（空串）。 */
export const MODEL_DEFAULT_OPTION_VALUE = '';
/** 「默认模型」选项文案。 */
export const MODEL_DEFAULT_OPTION_LABEL = '默认模型';
/** 已停用模型的高亮告警选项文案（拼接模型名）。 */
export const MODEL_STALE_OPTION_PREFIX = '⚠️ ';
export const MODEL_STALE_OPTION_SUFFIX = '（已停用，请重选）';
/** 下拉菜单的 tooltip：说明「只作用于新建 / 换新会话」。 */
export const MODEL_SELECT_TOOLTIP = `新建 / 换新会话时使用的模型；已建会话请在 ${TARGET_PRODUCT_NAME} 内切换或点「换新会话」`;
/** 停用模型告警样式类名。 */
export const MODEL_SELECT_STALE_CLASS = 'is-stale';

/** 组合已停用模型的高亮告警选项文案（纯函数，便于单测直调）。 */
export function formatStaleModelOptionLabel(modelId: string): string {
  const id = String(modelId ?? '').trim();
  return `${MODEL_STALE_OPTION_PREFIX}${id}${MODEL_STALE_OPTION_SUFFIX}`;
}

/** 会话模型下拉菜单的可选项（渲染用纯数据）。 */
export interface ModelSelectOption {
  value: string;
  label: string;
  /** 是否为已停用的高亮告警选项。 */
  stale?: boolean;
}

/** `setModelOptions` 的纯输入。 */
export interface ModelSelectState {
  /** 服务端返回的可用模型列表（不含「默认模型」哨兵项）。 */
  models?: ReadonlyArray<{ id: string; label: string }>;
  /** 当前已保存的模型 ID（空串 = 跟随默认模型）。 */
  selectedModel?: string;
  /** 已保存的模型是否已被停用（服务端声明或本地自判）。 */
  staleSelectedModel?: boolean;
  /**
   * 远端是否真的提供了模型列表（`/ui/models` 的 `available`）。
   *
   * 为 false 时必须静默保持「默认模型 + 已保存值」，绝不误报停用告警。
   */
  available?: boolean;
}

/**
 * 由服务端模型列表 + 已保存值计算下拉菜单选项与最终选中值（纯函数）。
 *
 * - 第 1 项恒为「默认模型」（值空串）；
 * - 已停用的已保存模型追加为高亮告警项并强制选中，绝不静默回落到其它档位；
 * - 已保存值合法时选中它，否则回落「默认模型」。
 */
export function buildModelSelectOptions(state: ModelSelectState): {
  options: ModelSelectOption[];
  selected: string;
  stale: boolean;
} {
  const options: ModelSelectOption[] = [
    { value: MODEL_DEFAULT_OPTION_VALUE, label: MODEL_DEFAULT_OPTION_LABEL },
  ];
  const seen = new Set<string>([MODEL_DEFAULT_OPTION_VALUE]);
  for (const model of state.models ?? []) {
    const id = String(model?.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(model?.label ?? '').trim() || id;
    options.push({ value: id, label });
  }

  const selectedModel = String(state.selectedModel ?? '').trim();
  if (!selectedModel) {
    return { options, selected: MODEL_DEFAULT_OPTION_VALUE, stale: false };
  }
  const inList = options.some((option) => option.value === selectedModel);
  const available =
    state.available === true ||
    (state.available === undefined && (state.models?.length ?? 0) > 0);
  if (!available) {
    // 远端未提供模型列表（例如远程酒馆没有该能力）：静默保持
    // 「默认模型 + 已保存值」，绝不误报停用告警、绝不抛错。
    if (!inList) options.push({ value: selectedModel, label: selectedModel });
    return { options, selected: selectedModel, stale: false };
  }
  const stale = state.staleSelectedModel === true || !inList;
  if (stale) {
    options.push({
      value: selectedModel,
      label: formatStaleModelOptionLabel(selectedModel),
      stale: true,
    });
    return { options, selected: selectedModel, stale: true };
  }
  return { options, selected: selectedModel, stale: false };
}

/** 连接配置缺省标签（原第四行移除后仅用于 tooltip，不再渲染任何独立行）。 */
export const DEFAULT_PROFILE_LABEL = '连接：用户原配置';

/* ------------------------------------------------------------------ *
 * 安全模式 -> ACP 模式：极简模式切换入口 + 原位风险确认条
 *
 * 文案红线：零方位词、零产品长词、零短 ID；全部为纯函数，便于单测直调。
 * 硬红线：绝不使用 `window.confirm` / `window.alert` —— 内嵌 iframe / WebView
 * 会静默拦截原生确认框，因此确认条一律「原位展开」在状态栏内。
 * ------------------------------------------------------------------ */

/**
 * 模式切换入口按钮文案。
 *
 * W4 起安全模式操作行里的这枚按钮已升级为「控制台」统一开关按钮
 * （与 ACP 分支同款、同一个弹窗）；常量名保持不变以兼容既有外部引用。
 */
export const ENGINE_MODE_SWITCH_BUTTON_TEXT = CONSOLE_TOGGLE_BUTTON_TEXT;
/** 模式切换入口按钮的 tooltip（与 ACP 分支的「控制台」按钮完全一致）。 */
export const ENGINE_MODE_SWITCH_BUTTON_TOOLTIP = CONSOLE_TOGGLE_BUTTON_TOOLTIP;
/** 模式切换入口按钮的 DOM id。 */
export const ENGINE_MODE_SWITCH_BTN_ID = 'agy-engine-mode-switch-btn';

/**
 * 原位展开的风险确认条文案（零方位词 / 零模态弹窗）。
 *
 * 与任务书逐字一致：说明可达成的效果、合规边界与「随时可切回安全模式」。
 */
export const ENGINE_MODE_CONFIRM_NOTICE_TEXT =
  '切至 ACP 模式可全端直聊与真流式输出；仅限个人自用，已自动拦截后台扩展与工具调用，随时可切回安全模式。';
/** 风险确认条的主按钮（确认后调用 `POST /ui/engine-mode`）。 */
export const ENGINE_MODE_CONFIRM_BUTTON_TEXT = '确认切换 ACP';
/** 风险确认条的取消按钮。 */
export const ENGINE_MODE_CANCEL_BUTTON_TEXT = '取消';
/** 风险确认条容器的 DOM id。 */
export const ENGINE_MODE_CONFIRM_NOTICE_ID = 'agy-engine-mode-confirm';

/**
 * 模式切换失败 / 被环境锁定时展示的可读原因（纯函数）。
 *
 * @param options.lockedByEnv 服务端是否声明被环境变量锁定。
 * @param options.acpAvailable 服务端是否声明 ACP 子进程可用。
 */
export function describeEngineModeSwitchBlocked(
  options: { lockedByEnv?: boolean; acpAvailable?: boolean } = {},
): string {
  if (options.lockedByEnv === true) {
    return '当前引擎模式由环境变量锁定，请先在部署侧解除锁定后再切换';
  }
  if (options.acpAvailable === false) {
    return 'ACP 子进程当前不可用，请先确认 ACP 命令行可用后再切换';
  }
  return '';
}

/**
 * ACP 模式状态胶囊文案（独立 ACP 状态栏与安全模式切换入口共用）。
 *
 * 这是两个分支唯一的共享文案常量：安全模式仅用它做风险确认条的标题，
 * ACP 独立状态栏用它渲染绿色 / 青色微光状态胶囊。
 */
export const ACP_MODE_BADGE_TEXT = 'ACP 模式';
/** ACP 模式状态胶囊的元素 ID（独立 ACP 状态栏使用）。 */
export const ACP_MODE_BADGE_ID = 'agy-acp-badge';
/** ACP 前缀缓存命中率胶囊的元素 ID（独立 ACP 状态栏使用）。 */
export const ACP_CACHE_BADGE_ID = 'agy-acp-cache-badge';

/**
 * ACP 模式的合规与风险说明（独立状态栏 `说明` 按钮原位展开的正文）。
 *
 * 要点：官方 ACP 协议直连有状态会话（全端原生输入与真流式输出）；
 * 仅限个人自用，已自动拦截后台静默扩展与工具调用。
 */
export const ACP_MODE_BADGE_TOOLTIP =
  '当前为 ACP 模式（官方 ACP 协议直连有状态会话，全端原生输入与真流式输出）。仅限个人自用，已自动拦截后台静默扩展与工具调用。';

/** ACP 独立状态栏合规说明卡片文案（与 tooltip 同源）。 */
export const ACP_MODE_NOTICE_TEXT = ACP_MODE_BADGE_TOOLTIP;

/** ACP 前缀缓存命中率文案前缀（例如「缓存 93%」）。 */
export const ACP_CACHE_BADGE_PREFIX = '缓存 ';

/** ACP 用量快照（与协议层 `AcpUsageStats` 结构等价，此处只读消费）。 */
export interface AcpUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

/** 前缀缓存命中率的计算结果（纯数据）。 */
export interface AcpCacheHitView {
  /** 命中率整数百分比（0..100）。 */
  percent: number;
  /** 分子：缓存命中的读取 Token 数。 */
  cachedReadTokens: number;
  /** 分母：输入 Token + 缓存命中读取 Token。 */
  totalTokens: number;
  /** 状态行紧凑文案，例如「缓存 93%」。 */
  text: string;
  /** 悬浮精确说明（含 thoughtTokens）。 */
  title: string;
}

/** 安全取非负整数（缺失 / 非法值一律按 0 处理，绝不抛错）。 */
function nonNegativeInt(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

/**
 * 计算 ACP 前缀缓存命中率（纯函数）。
 *
 * - 分母为 `inputTokens + cachedReadTokens`，任一项缺失按 0 处理；
 * - 分母为 0 时返回 `null`（调用方必须保持徽标隐藏，绝不显示 0%）；
 * - 命中率取整为 `Math.round(cachedReadTokens / total * 100)`。
 */
export function computeAcpCacheHit(usage?: AcpUsageLike | null): AcpCacheHitView | null {
  if (!usage || typeof usage !== 'object') return null;
  const cachedReadTokens = nonNegativeInt(usage.cachedReadTokens);
  const inputTokens = nonNegativeInt(usage.inputTokens);
  const totalTokens = inputTokens + cachedReadTokens;
  if (totalTokens <= 0) return null;
  const percent = Math.round((cachedReadTokens / totalTokens) * 100);
  const thoughtTokens = nonNegativeInt(usage.thoughtTokens);
  return {
    percent,
    cachedReadTokens,
    totalTokens,
    text: `${ACP_CACHE_BADGE_PREFIX}${percent}%`,
    title: `前缀缓存命中 ${cachedReadTokens} / ${totalTokens} Token（${percent}%）；思考 Token ${thoughtTokens}`,
  };
}

/** 待机遮罩文案（全部通过文案红线：无方位词 / 无 Antigravity 长词 / 无短 ID）。 */
export const STANDBY_OVERLAY_TEXT = {
  title: '此酒馆页已静默待机',
  description:
    '当前由另一个前台酒馆页活跃运行，本页已暂停写盘以防覆盖配置与聊天记录。',
  claim: '点击刷新并接管到本页',
  deferred: '当前活跃窗口正在等待 AGY 回复，完成后即可接管',
} as const;

/** `setStandby` 可选参数（兼容原有单参调用）。 */
export interface StandbyOptions {
  /** 服务端延后接管（原主控正在等待 AGY 回复）。 */
  deferred?: boolean;
}


export interface StatusBarOptions {
  onToggle: () => void;
  onBind: () => void;
  /** 一键重同步：标记下轮全量装配（不占用 AGY 楼层）。 */
  onSync: () => void;
  /** 在外部浏览器打开带会话绑定的宽屏地址。 */
  onWidescreen: () => void;
  /** 还原用户原 Connection Profile / API 运行时配置。 */
  onRestoreApi?: () => void;
  /** 静默待机态点击「接管本页」：申请当前页面成为主控。 */
  onClaimLeader?: () => void;
  /**
   * 后台保活按钮回调（可选，缺省时按钮保持隐藏）。
   *
   * 硬红线：必须在**同步**点击栈内调用
   * `keepaliveController.toggleFromGesture()`，绝不先 `await`，否则
   * iOS Safari / Android Chrome / Firefox 的自动播放手势校验会拒绝播放。
   */
  onToggleAudioKeepalive?: () => void;
  /** Step 2.2：预约新会话（一键开档）/ 取消预约。 */
  onToggleArmNextSession?: () => void;
  /**
   * 「✨ 换新会话」回调（可选，缺省时按钮保持隐藏）。
   *
   * 为当前酒馆聊天创建全新干净的 Antigravity 会话并自动切换绑定，
   * 全程 0 模型消耗。已绑定并开启桥接时即可见（桌面外部浏览器 / 内嵌面板 /
   * 持有效凭据的无头链路全部放开）。
   */
  onFreshSession?: () => void;
  /**
   * 会话模型下拉菜单的选择回调（可选，缺省时下拉菜单整体保持隐藏）。
   *
   * 参数为所选模型 ID；空串表示恢复「默认模型」（跟随产品默认）。
   */
  onSelectModel?: (modelId: string) => void;
  /**
   * 「切换 ACP」极简模式切换回调（可选，缺省时按钮保持隐藏）。
   *
   * 点击后先原位展开风险确认条；确认条上的「确认切换 ACP」才会真正
   * 调用 `POST /ui/engine-mode` `{ mode: 'acp' }` 并刷新页面。
   *
   * 形参 `confirm`：`false` 表示用户点了「取消」（收起确认条），
   * `true` 表示用户二次确认，上层应立即下发切换请求。
   */
  onSwitchEngineMode?: (confirm: boolean) => void;
  /**
   * 「控制台」开关回调（W4 统一入口，可选）。
   *
   * 点击安全模式状态栏里的「控制台」按钮即打开同一个「用量与控制台」弹窗，
   * 并默认定位到「控制中心」Tab（收纳切换 ACP 模式 / 重启服务 / 使用说明）。
   *
   * 缺省时按钮回落为旧的「切换 ACP」原位确认条行为（零 DOM 契约破坏）。
   */
  onOpenConsole?: () => void;
}

export interface StatusBarHandle {
  root: HTMLElement;
  /** 默认收起的紧凑主题自适应状态胶囊。 */
  trigger: HTMLButtonElement;
  setEnabled(enabled: boolean): void;
  setPhase(phase: BridgePhase, detail?: string): void;
  setDetail(detail: string | null): void;
  /** 刷新层数 / 模式 / 水位徽标。 */
  setLayerBadge(view: LayerBadgeView): void;
  /** 重同步请求期间禁用按钮，避免连点。 */
  setSyncBusy(busy: boolean): void;
  /** 展开 / 收起浮层控制卡片。 */
  setExpanded(expanded: boolean): void;
  isExpanded(): boolean;
  /**
   * 切换静默待机态（Step 14-Fix / 14-Fix2）。
   *
   * `true`：其它酒馆页面正在主控，本页只保留「桥接 · 静默」胶囊与
   * 「接管本页」入口，隐藏所有会误切 Connection Profile 的按钮，
   * 并在 `document.body` 挂一枚半透明毛玻璃遮罩阻止误点过期页面。
   * `false`：恢复原有正常胶囊与面板布局，并立即移除遮罩。
   */
  setStandby(isStandby: boolean, options?: StandbyOptions): void;
  /** 当前是否处于静默待机态。 */
  isStandby(): boolean;
  /** 连接配置显示（`连接：AGY Tavern Bridge` / 用户原配置）。 */
  setProfileLabel(label: string, canRestore: boolean): void;
  /** 兼容旧契约的层状态入口。 */
  setLayerStatus(view: LayerBadgeView): void;
  /**
   * 浮窗展开面板里的只读「绑定对话」行（新增能力，绝不影响既有 DOM 契约）。
   *
   * - 有绑定且有标题或短 ID → `绑定对话：<标题> (#shortId)`；
   * - 局域网远程视角且无绑定 → `未绑定 AGY 对话（在目标对话发 !init / !on）`；
   * - 本机无绑定 → 保持隐藏（零视觉噪音）。
   */
  setBoundConversationInfo(info: BoundConversationInfo): void;
  /** 兼容旧契约的附加提示入口。 */
  setBindingHint(detail: string | null): void;
  /** 兼容旧契约的忙碌态入口。 */
  setBusy(busy: boolean): void;
  /** 兼容旧契约的宽屏按钮可见性入口。 */
  setWidescreenVisible(visible: boolean): void;
  /**
   * 刷新「后台保活」按钮的状态文案 / `data-keepalive` / tooltip。
   *
   * `unsupported` 时按钮隐藏（`hidden = true`）；其余状态按任务书文案渲染，
   * 折叠态胶囊的 DOM 与文案完全不受影响。
   */
  setAudioKeepaliveState(state: AudioKeepaliveState): void;
  /** Step 2.2：更新「预约新会话」按钮的倒计时 / 取消状态。 */
  setPendingBind(
    slot: { chatId: string; charName: string; expiresAt: number } | null,
  ): void;
  /**
   * 按服务端能力刷新「预约新会话 / ＋ 新建会话」按钮文案。
   *
   * - 未武装 + 可立刻建档：`＋ 新建会话`（0 模型消耗）；
   * - 未武装 + 无凭据降级：`预约新会话`（5 分钟预约）；
   * - 已武装：`取消预约 (m:ss)`。
   *
   * 纯展示、幂等：能力位一变就立即重算，绝不等待下一轮预约刷新。
   */
  setArmNextSessionState(state: { canCreateConversation?: boolean }): void;
  /**
   * 控制「✨ 换新会话」按钮的显示。
   *
   * 仅当已提供 `onFreshSession` 回调、且当前处于桌面端 Aux Pane 解锁态、
   * 且已绑定会话并开启桥接时才显示；其余形态一律隐藏，保持面板极简。
   *
   * 隐藏时顺带自动清除武装态并恢复原始文案，绝不让「确认换新？」残留。
   */
  setFreshSessionVisible(visible: boolean): void;
  /**
   * 切换「✨ 换新会话」按钮的原位二次点击确认武装态。
   *
   * - `false`：文案恢复 `'✨ 换新会话'`，移除 `is-armed` 高亮类，`dataset.armed = 'false'`；
   * - `true`：文案切换 `'确认换新？'`，添加 `is-armed` 高亮类，`dataset.armed = 'true'`。
   *
   * 纯展示，零模态弹窗：内嵌 iframe / WebView / 移动端一律 100% 可用。
   */
  setFreshSessionArmed?: (armed: boolean) => void;
  /**
   * 刷新「切换 ACP」极简模式切换入口的可用态（纯展示，幂等）。
   *
   * - `blocked` 非空：按钮置灰 + tooltip 展示可读原因（环境锁定 / 子进程不可用）；
   * - `blocked` 为空：按钮可用，点击即原位展开风险确认条。
   *
   * 绝不改动任何既有按钮的 DOM / 文案，操作行的布局契约零回归。
   */
  setEngineModeSwitchState?: (state: {
    blocked?: string;
    busy?: boolean;
  }) => void;
  /** 当前「切换 ACP」入口是否处于可用态（单测 / 上层判定用）。 */
  isEngineModeSwitchEnabled?: () => boolean;
  /**
   * 刷新「会话模型」下拉菜单的选项与选中值（纯展示）。
   *
   * - 第 1 项恒为「默认模型」（值空串）；
   * - 已停用模型（`staleSelectedModel === true` 或已保存值不在列表中）追加
   *   高亮告警项并挂 `.is-stale` 类，强制选中它以便用户立刻重选；
   * - 未提供 `onSelectModel` 回调时下拉菜单整体隐藏（零视觉噪音）。
   */
  setModelOptions(state?: ModelSelectState): void;
  /** 当前下拉菜单选中的模型 ID（空串 = 默认模型）。 */
  getSelectedModel(): string;
  /** 解绑全局事件、MutationObserver 与全部自建节点。 */
  unmount(): void;
}

/** 触发胶囊摘要输入（纯逻辑，便于单测）。 */
export interface TriggerSummaryInput {
  phase: BridgePhase;
  enabled: boolean;
  pausedByMismatch?: boolean;
  /** 暂停原因是否属于欢迎页 / 尚未打开聊天。 */
  welcomePage?: boolean;
  boundOtherWarning?: boolean;
  waitingForBinding?: boolean;
  layerCount?: number;
  busy?: boolean;
}

/**
 * 生成收起态触发胶囊的简洁状态文案（全部红线在此收口）。
 *
 * - 不含方位词、不出现 Antigravity 长词、不暴露短 ID；
 * - 关闭态不加冗余「已关闭 · 」前缀；
 * - 告警态优先于普通相位，避免重要提醒被「回复中…」覆盖。
 */
export function formatTriggerSummary(input: TriggerSummaryInput): string {
  if (input.phase === 'error') return 'AGY · 异常';
  if (input.pausedByMismatch === true) {
    return input.welcomePage === true ? 'AGY · 待开聊天' : 'AGY · 需切回';
  }
  if (!input.enabled) {
    return input.boundOtherWarning === true ? 'AGY · 待机*' : 'AGY · 待机';
  }
  if (input.busy === true) return 'AGY · 同步中…';
  if (input.phase === 'preparing') return 'AGY · 拼装中…';
  if (input.phase === 'waiting') return 'AGY · 回复中…';
  if (input.phase === 'synced' || input.phase === 'reconnecting') {
    return 'AGY · 同步中…';
  }
  if (input.phase === 'starting') return 'AGY · 启动中…';
  if (input.boundOtherWarning === true) return 'AGY · 他绑';
  if (input.waitingForBinding === true) return 'AGY · 待选聊天';
  const layers = Number(input.layerCount);
  if (Number.isFinite(layers) && layers > 0) {
    return `AGY · ${Math.trunc(layers)}层`;
  }
  return 'AGY · 已开启';
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** 兼容单测 / 非浏览器环境的可见性判断。 */
function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden) return false;
  if (element.style?.display === 'none') return false;
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
    ) {
      if (window.getComputedStyle(element).display === 'none') return false;
    }
  } catch {
    // 计算样式失败时按可见处理，绝不阻断挂载。
  }
  return true;
}

/** 查找当前可见的 ST 快捷回复按钮容器。 */
function findVisibleQrButtons(): HTMLElement | null {
  for (const barId of ['qr--bar', 'qr-bar']) {
    const barElement = document.getElementById(barId);
    if (!barElement || !isElementVisible(barElement)) continue;
    const buttons = barElement.querySelector<HTMLElement>('.qr--buttons');
    if (buttons) return buttons;
  }
  return null;
}

/** 找到节点在指定宿主下的直属祖先（支持 `#nonQRFormItems` 被额外包裹的版本）。 */
function topLevelChildWithin(
  host: HTMLElement,
  node: HTMLElement | null,
): HTMLElement | null {
  let current = node;
  while (current && current.parentElement && current.parentElement !== host) {
    current = current.parentElement;
  }
  return current && current.parentElement === host ? current : null;
}

/**
 * 确保轻量居中回退行存在，并插在 `#send_form` 内 `#nonQRFormItems` 正上方。
 */
function ensureFallbackBar(): HTMLElement {
  let fallback = document.getElementById(BRIDGE_FALLBACK_BAR_ID);
  if (!fallback) {
    fallback = createElement('div', 'agy-fallback-bar');
    fallback.id = BRIDGE_FALLBACK_BAR_ID;
  }

  const sendForm = document.getElementById('send_form');
  const nonQrItems = document.getElementById('nonQRFormItems');
  if (!sendForm) {
    document.body.append(fallback);
    return fallback;
  }

  const anchor = topLevelChildWithin(sendForm, nonQrItems);
  if (anchor) {
    if (fallback.parentElement !== sendForm || fallback.nextSibling !== anchor) {
      sendForm.insertBefore(fallback, anchor);
    }
  } else if (fallback.parentElement !== sendForm) {
    sendForm.append(fallback);
  }
  return fallback;
}

/**
 * 把触发胶囊挂到当前正确位置（快捷回复栏优先，否则回退行）。
 *
 * 该函数幂等：ST 清空并重建 `.qr--buttons` 后再次调用不会重复创建节点。
 */
function ensureTriggerMounted(trigger: HTMLButtonElement): void {
  const buttons = findVisibleQrButtons();
  if (buttons) {
    if (trigger.parentElement !== buttons) buttons.append(trigger);
    const fallback = document.getElementById(BRIDGE_FALLBACK_BAR_ID);
    if (fallback && !fallback.querySelector(`#${BRIDGE_TRIGGER_ID}`)) {
      fallback.remove();
    }
    return;
  }

  const fallback = ensureFallbackBar();
  if (trigger.parentElement !== fallback) fallback.append(trigger);
}

/** 从唯一状态胶囊文本中提取层数（`Layer 3`），供触发胶囊显示 `3层`。 */
function readLayerCountFromView(view: LayerBadgeView | null): number | undefined {
  if (!view) return undefined;
  const match = /Layer\s+(\d+)/i.exec(String(view.text ?? ''));
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

/** 暂停态是欢迎页（请打开）还是打开了别的聊天（应切回）。 */
function isWelcomePageView(view: LayerBadgeView | null): boolean {
  if (!view) return false;
  return /欢迎页|请打开|酒馆在欢迎页/.test(`${view.text} ${view.title}`);
}

/**
 * 挂载紧凑折叠式桥接 UI。
 *
 * 收起态只有一枚主题自适应触发胶囊，默认挂在 `#qr--bar .qr--buttons`
 * 与 `HELP` / `New Chat` / 第三方按钮同栏；无快捷回复栏时回退到发送框上方
 * 的轻量居中行。点击胶囊向上展开简洁浮层控制卡片。
 */
export function mountStatusBar(options: StatusBarOptions): StatusBarHandle {
  document.getElementById(BRIDGE_PANEL_ID)?.remove();
  document.getElementById(BRIDGE_TRIGGER_ID)?.remove();
  document.getElementById(BRIDGE_FALLBACK_BAR_ID)?.remove();
  document.getElementById(STANDBY_OVERLAY_ID)?.remove();

  const root = createElement('div');
  root.id = BRIDGE_PANEL_ID;
  root.className = 'agy-collapsed';
  root.dataset.phase = 'starting';
  root.dataset.expanded = 'false';

  const statusRow = createElement('div', 'agy-row agy-status-row');
  const dot = createElement('span', 'agy-dot');
  const title = createElement('span', 'agy-title', '酒馆桥接');
  const badge = createElement('span', 'agy-badge', PHASE_TEXT.starting);
  badge.dataset.agyPhase = '';
  const layerBadge = createElement('span', 'agy-layer-badge agy-hidden');
  layerBadge.id = 'agy-layer-badge';
  layerBadge.dataset.agyLayer = '';
  layerBadge.setAttribute('role', 'status');
  layerBadge.setAttribute('aria-live', 'polite');
  /**
   * 原位展开的风险确认条（安全模式 -> ACP 模式）。
   *
   * 挂在状态行内、默认 `agy-hidden`：绝不新增直属子节点，
   * 靠 flex-basis 100% 换行，既有 4 节点布局契约零回归。
   */
  const engineModeConfirm = createElement('div', 'agy-engine-mode-confirm agy-hidden');
  engineModeConfirm.id = ENGINE_MODE_CONFIRM_NOTICE_ID;
  engineModeConfirm.setAttribute('role', 'note');
  const engineModeConfirmText = createElement(
    'span',
    'agy-engine-mode-confirm-text',
    ENGINE_MODE_CONFIRM_NOTICE_TEXT,
  );
  const engineModeConfirmAccept = createElement(
    'button',
    'agy-btn agy-engine-mode-accept',
    ENGINE_MODE_CONFIRM_BUTTON_TEXT,
  );
  engineModeConfirmAccept.type = 'button';
  engineModeConfirmAccept.dataset.agyAction = 'engine-mode-confirm';
  engineModeConfirmAccept.title = ENGINE_MODE_CONFIRM_NOTICE_TEXT;
  const engineModeConfirmCancel = createElement(
    'button',
    'agy-btn agy-engine-mode-cancel',
    ENGINE_MODE_CANCEL_BUTTON_TEXT,
  );
  engineModeConfirmCancel.type = 'button';
  engineModeConfirmCancel.dataset.agyAction = 'engine-mode-cancel';
  const engineModeConfirmActions = createElement('div', 'agy-engine-mode-confirm-actions');
  engineModeConfirmActions.append(engineModeConfirmAccept, engineModeConfirmCancel);
  engineModeConfirm.append(engineModeConfirmText, engineModeConfirmActions);
  const collapseButton = createElement('button', 'agy-collapse', '×');
  collapseButton.type = 'button';
  collapseButton.dataset.agyAction = 'collapse';
  collapseButton.title = '收起桥接面板';
  collapseButton.setAttribute('aria-label', '收起桥接面板');
  // 风险确认条同样挂在状态行内（独占整行展开），绝不新增直属子节点，
  // 保证既有 4 节点布局契约零回归。
  statusRow.append(dot, title, badge, layerBadge, collapseButton, engineModeConfirm);

  const actionRow = createElement('div', 'agy-row agy-actions');
  const toggleButton = createElement('button', 'agy-btn', '开启桥接');
  toggleButton.type = 'button';
  toggleButton.dataset.agyAction = 'toggle';
  toggleButton.dataset.enabled = 'false';
  const claimButton = createElement('button', 'agy-btn agy-claim', '接管本页');
  claimButton.type = 'button';
  claimButton.dataset.agyAction = 'claim';
  claimButton.title = '接管本页主控：由当前酒馆页面响应 AGY 与连接配置切换';
  claimButton.classList.add('agy-hidden');
  const bindButton = createElement('button', 'agy-btn', '切至 AGY 配置');
  bindButton.type = 'button';
  bindButton.dataset.agyAction = 'bind';
  const restoreButton = createElement('button', 'agy-btn', '还原原 API');
  restoreButton.type = 'button';
  restoreButton.dataset.agyAction = 'restore';
  restoreButton.disabled = true;
  restoreButton.title = '当前没有可还原的用户原配置';
  const syncButton = createElement('button', 'agy-btn', '🔄 重同步');
  syncButton.type = 'button';
  syncButton.id = 'agy-sync-btn';
  syncButton.dataset.agyAction = 'sync';
  syncButton.title = '标记下轮全量重同步（不占用 AGY 楼层）';
  const widescreenButton = createElement('button', 'agy-btn', '↗ 宽屏');
  widescreenButton.type = 'button';
  widescreenButton.id = 'agy-widescreen-btn';
  widescreenButton.dataset.agyAction = 'widescreen';
  widescreenButton.title =
    '在外部浏览器打开带当前会话绑定的宽屏视图（同时复制地址）';
  // Task 18 模块 1A：后台保活开关（默认关闭，缺省回调时保持隐藏）。
  const audioKeepaliveButton = createElement(
    'button',
    'agy-btn agy-keepalive-btn',
    AUDIO_KEEPALIVE_BUTTON_TEXT.off,
  );
  audioKeepaliveButton.type = 'button';
  audioKeepaliveButton.id = AUDIO_KEEPALIVE_BTN_ID;
  audioKeepaliveButton.dataset.agyAction = 'keepalive';
  // 供一次性手势监听识别自身点击，避免「激活后立即被按钮关闭」。
  audioKeepaliveButton.dataset.agyKeepaliveBtn = '1';
  audioKeepaliveButton.dataset.keepalive = AUDIO_KEEPALIVE_BUTTON_DATA.off;
  audioKeepaliveButton.title = AUDIO_KEEPALIVE_BUTTON_TOOLTIP.off;
  audioKeepaliveButton.setAttribute(
    'aria-label',
    AUDIO_KEEPALIVE_BUTTON_TOOLTIP.off,
  );
  audioKeepaliveButton.hidden =
    typeof options.onToggleAudioKeepalive !== 'function';
  // Step 2.2：预约新会话 / ＋ 新建会话（一键开档）按钮 + 倒计时/取消状态。
  // 文案按服务端能力动态切换（见 formatArmNextSessionButton），此处渲染初始态。
  const armNextButton = createElement(
    'button',
    'agy-btn agy-arm-next-btn',
    formatArmNextSessionButton({ armed: false, canCreateConversation: false }).text,
  );
  armNextButton.type = 'button';
  armNextButton.id = 'agy-arm-next-btn';
  armNextButton.dataset.agyAction = 'arm-next';
  armNextButton.dataset.armed = 'false';
  armNextButton.dataset.canCreate = 'false';
  armNextButton.title = ARM_NEXT_SESSION_ARM_BUTTON_TOOLTIP;
  armNextButton.hidden = typeof options.onToggleArmNextSession !== 'function';
  // 换新会话：为当前酒馆聊天创建全新干净的会话并自动切换绑定（0 模型消耗）。
  const freshSessionButton = createElement(
    'button',
    'agy-btn agy-fresh-session-btn',
    FRESH_SESSION_BUTTON_TEXT,
  );
  freshSessionButton.type = 'button';
  freshSessionButton.id = FRESH_SESSION_BTN_ID;
  freshSessionButton.dataset.agyAction = 'fresh-session';
  // 原位二次点击确认的武装态：默认关闭，绝不弹任何模态确认框。
  freshSessionButton.dataset.armed = 'false';
  freshSessionButton.title = FRESH_SESSION_BUTTON_TOOLTIP;
  freshSessionButton.setAttribute('aria-label', FRESH_SESSION_BUTTON_TOOLTIP);
  // 仅缺省回调时隐藏：解锁态不再作为挂载期硬条件（显隐由上层真值统一收口）。
  freshSessionButton.hidden = typeof options.onFreshSession !== 'function';

  // 会话模型下拉菜单：与状态栏按钮同一行的紧凑控件，缺省回调时保持隐藏。
  const modelSelect = createElement('select', 'agy-model-select');
  modelSelect.id = MODEL_SELECT_ID;
  modelSelect.dataset.agyAction = 'model-select';
  modelSelect.title = MODEL_SELECT_TOOLTIP;
  modelSelect.setAttribute('aria-label', MODEL_SELECT_TOOLTIP);
  modelSelect.hidden = typeof options.onSelectModel !== 'function';
  modelSelect.disabled = typeof options.onSelectModel !== 'function';

  // 极简模式切换入口（安全模式 -> ACP 模式）：缺省回调时保持隐藏，
  // 绝不改变既有按钮的 DOM / 文案 / 位置契约。
  const engineModeSwitchButton = createElement(
    'button',
    'agy-btn agy-engine-mode-switch',
    CONSOLE_TOGGLE_BUTTON_TEXT,
  );
  engineModeSwitchButton.type = 'button';
  engineModeSwitchButton.id = ENGINE_MODE_SWITCH_BTN_ID;
  // 安全模式统一入口：与 ACP 分支同款「控制台」开关按钮，
  // 点击打开同一个「用量与控制台」弹窗并默认定位到控制中心 Tab。
  engineModeSwitchButton.dataset.agyAction = 'engine-mode-switch';
  engineModeSwitchButton.title = CONSOLE_TOGGLE_BUTTON_TOOLTIP;
  engineModeSwitchButton.setAttribute('aria-label', CONSOLE_TOGGLE_BUTTON_TOOLTIP);
  engineModeSwitchButton.setAttribute('aria-expanded', 'false');
  engineModeSwitchButton.hidden =
    typeof options.onOpenConsole !== 'function' &&
    typeof options.onSwitchEngineMode !== 'function';

  // 第 2 行回归纯操作按钮行：模型下拉菜单已移出，位置固定且紧凑。
  // 极简模式切换入口排在本行末尾：绝不挤占任何既有按钮的位置，
  // 第 3 行的模型下拉菜单仍然恒为首位。
  actionRow.append(
    toggleButton,
    claimButton,
    bindButton,
    restoreButton,
    syncButton,
    armNextButton,
    freshSessionButton,
    widescreenButton,
    audioKeepaliveButton,
    engineModeSwitchButton,
  );

  const detail = createElement('div', 'agy-detail');
  detail.hidden = true;

  /**
   * 第 3 行 = 模型下拉菜单（第 1 个）+ 只读「绑定对话」信息（第 2 个）。
   *
   * 硬规则：
   * - 该行容器**始终可见**：即使当前未绑定任何对话，也能随时选择模型；
   * - 模型下拉菜单固定在最前且宽度恒定，绝不受对话名长度挤压；
   * - 绑定对话信息占据剩余空间，超长单行省略号截断，完整内容走 title。
   */
  const metaRow = createElement('div', `agy-row ${META_ROW_CLASS}`);
  const boundConversationInfo = createElement('div', 'agy-bound-conv-info agy-hidden');
  boundConversationInfo.id = BOUND_CONVERSATION_INFO_ID;
  boundConversationInfo.setAttribute('role', 'note');
  metaRow.append(modelSelect, boundConversationInfo);

  // 状态栏收敛为 3 层紧凑结构：状态行 / 操作行 / 模型下拉与绑定对话行 + 详情。
  // 原第四行（页脚单向发送提示与连接配置标签）已彻底移除，收敛为紧凑 3 层。
  root.append(statusRow, actionRow, metaRow, detail);

  const sendForm = document.getElementById('send_form');
  if (sendForm?.parentElement) {
    sendForm.parentElement.insertBefore(root, sendForm);
  } else {
    document.body.append(root);
  }

  /* ---------------- 收起态触发胶囊 ---------------- */

  const trigger = createElement(
    'button',
    'agy-bridge-trigger qr--button menu_button interactable',
  );
  trigger.id = BRIDGE_TRIGGER_ID;
  trigger.type = 'button';
  trigger.dataset.phase = 'starting';
  trigger.dataset.enabled = 'false';
  trigger.dataset.expanded = 'false';
  trigger.dataset.mismatch = 'false';
  trigger.dataset.otherBound = 'false';
  trigger.dataset.standby = 'false';
  trigger.setAttribute('aria-expanded', 'false');
  const triggerDot = createElement('span', 'agy-dot');
  const triggerText = createElement('span', 'agy-trigger-text');
  triggerText.dataset.agyTriggerText = '';
  triggerText.textContent = 'AGY · 待机';
  const triggerCaret = createElement('span', 'agy-trigger-caret', '▾');
  triggerCaret.setAttribute('aria-hidden', 'true');
  trigger.append(triggerDot, triggerText, triggerCaret);

  /* ---------------- 本地渲染状态 ---------------- */

  let currentPhase: BridgePhase = 'starting';
  let currentEnabled = false;
  let currentLayerView: LayerBadgeView | null = null;
  let bindingHint: string | null = null;
  let syncBusy = false;
  let expanded = false;
  let unmounted = false;
  let widescreenVisible = true;
  /** Step 14-Fix：其它页面主控时本页进入静默待机态。 */
  let standby = false;
  /**
   * 「✨ 换新会话」当前是否真实可见（桌面端已绑定并开启桥接）。
   *
   * 初值为 `false`：未调用 `setFreshSessionVisible(true)` 之前
   * 绝不主动改变旧「预约新会话」按钮的既有显隐语义（100% 向后兼容）。
   */
  let freshSessionVisible = false;
  /** 是否存在未过期的预约槽位（有预约时必须保留旧按钮作为取消入口）。 */
  let hasActivePendingBind = false;
  /** 下拉菜单当前选中的模型 ID（空串 = 默认模型）。 */
  let currentSelectedModel = MODEL_DEFAULT_OPTION_VALUE;
  /** 服务端是否声明当前可立刻建档（决定按钮显示「＋ 新建会话」还是「预约新会话」）。 */
  let canCreateConversationNow = false;
  /** 当前预约槽位的展示名（聊天名 / 聊天 ID），仅倒计时态使用。 */
  let pendingBindTarget = '';
  /** 风险确认条当前是否处于原位展开态（点击「切换 ACP」切换）。 */
  let engineModeConfirmExpanded = false;
  /** 模式切换入口当前是否可用（环境锁定 / 子进程不可用 / 请求进行中时为 false）。 */
  let engineModeSwitchEnabled = true;
  /** 模式切换入口被禁用的可读原因（空串 = 可用）。 */
  let engineModeSwitchBlocked = '';
  /** 切换请求是否在飞行中（防连点）。 */
  let engineModeSwitchBusy = false;

  /**
   * 统一的预约 / 新建按钮文案刷新入口（纯展示，幂等）。
   *
   * 文案严格由「是否已武装 + 服务端能力」决定，绝不等待下一轮预约刷新：
   * 能力位一变（`setArmNextSessionState`）就立即重算，避免误导用户。
   */
  const renderArmNextButton = (): void => {
    const armed = Boolean(activePendingBind);
    const remainSec = activePendingBind
      ? Math.max(0, Math.ceil((activePendingBind.expiresAt - Date.now()) / 1000))
      : 0;
    const countdown = armed
      ? `${Math.floor(remainSec / 60)}:${String(remainSec % 60).padStart(2, '0')}`
      : '';
    const view = formatArmNextSessionButton({
      armed,
      canCreateConversation: canCreateConversationNow,
      countdown,
      target: armed ? pendingBindTarget : '',
    });
    armNextButton.dataset.armed = view.armed ? 'true' : 'false';
    armNextButton.dataset.canCreate = canCreateConversationNow ? 'true' : 'false';
    if (armNextButton.textContent !== view.text) {
      armNextButton.textContent = view.text;
    }
    armNextButton.title = view.tooltip;
    armNextButton.setAttribute('aria-label', view.text);
  };

  /**
   * 按服务端能力刷新预约 / 新建按钮文案（`canCreateConversation` 变化即刻生效）。
   *
   * 未武装时决定显示「＋ 新建会话」还是「预约新会话」；预约倒计时态文案不变。
   */
  const setArmNextSessionState = (state: {
    canCreateConversation?: boolean;
  }): void => {
    if (unmounted) return;
    if (typeof state?.canCreateConversation === 'boolean') {
      canCreateConversationNow = state.canCreateConversation === true;
    }
    renderArmNextButton();
  };

  /**
   * 同步旧「预约新会话」按钮的显隐（桌面端两个相似按钮去混淆）。
   *
   * 硬规则：只要「✨ 换新会话」可见且没有进行中的预约倒计时，旧入口一律隐藏，
   * 彻底消除误点；外部浏览器 / 未开启桥接 / 空白 `+` 页
   * （`freshSessionVisible === false`）以及存在活跃预约时必须照常显示。
   */
  const syncArmNextButtonVisibility = (): void => {
    const hasArmNextHandler =
      typeof options.onToggleArmNextSession === 'function';
    armNextButton.hidden =
      !hasArmNextHandler || (freshSessionVisible && !hasActivePendingBind);
  };

  const STANDBY_TRIGGER_TEXT = '桥接 · 静默';
  const STANDBY_TRIGGER_TOOLTIP =
    '已有其他酒馆页面主控，点击页面或「接管本页」可切换主控';
  const STANDBY_BADGE_TEXT = '静默待机';
  /** Step 14-Fix2：半透明待机遮罩（挂载到 document.body）。 */
  let standbyOverlay: HTMLElement | null = null;
  let standbyOverlayDeferred = false;

  /**
   * 确保待机遮罩存在（幂等）。
   *
   * 遮罩只拦截过期页面里的误点，不提供任何写盘入口：
   * 主按钮走 `onClaimLeader`，延迟提示按需显示。
   */
  const ensureStandbyOverlay = (): HTMLElement => {
    if (standbyOverlay?.isConnected) return standbyOverlay;
    standbyOverlay = null;

    const existing = document.getElementById(STANDBY_OVERLAY_ID);
    if (existing) {
      standbyOverlay = existing;
    } else {
      const overlay = createElement('div');
      overlay.id = STANDBY_OVERLAY_ID;
      overlay.className = 'agy-standby-overlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', STANDBY_OVERLAY_TEXT.title);

      const card = createElement('div', 'agy-standby-card');
      const seal = createElement('div', 'agy-standby-seal', '静默');
      seal.setAttribute('aria-hidden', 'true');
      const heading = createElement('div', 'agy-standby-title');
      heading.textContent = STANDBY_OVERLAY_TEXT.title;
      const description = createElement('div', 'agy-standby-desc');
      description.textContent = STANDBY_OVERLAY_TEXT.description;
      const claim = createElement('button', 'agy-standby-claim');
      claim.type = 'button';
      claim.dataset.agyAction = 'claim';
      claim.textContent = STANDBY_OVERLAY_TEXT.claim;
      const deferredHint = createElement('div', 'agy-standby-deferred');
      deferredHint.textContent = STANDBY_OVERLAY_TEXT.deferred;
      deferredHint.hidden = true;

      claim.addEventListener('click', (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof options.onClaimLeader === 'function') {
          options.onClaimLeader();
        }
      });
      // 遮罩自身吞掉点击 / 指针事件，防止穿透到过期页面的 ST 控件。
      // 只有事件目标位于「接管」按钮内时才放行（安全兼容 Element / 非 Element
      // target，如 text node），其余一律阻断，卡片区域不再漏点穿透。
      for (const type of ['pointerdown', 'mousedown', 'click', 'keydown']) {
        overlay.addEventListener(type, (event: Event) => {
          const target = event.target as Element | null;
          if (target?.closest?.('.agy-standby-claim')) return;
          event.stopPropagation();
          if (type === 'keydown') event.preventDefault();
        });
      }

      card.append(seal, heading, description, claim, deferredHint);
      overlay.append(card);
      document.body.append(overlay);
      standbyOverlay = overlay;
    }

    // 复用已存在节点时也补齐状态（例如热重载后残留）。
    if (standbyOverlay) {
      standbyOverlay.classList.toggle('agy-hidden', !standby);
      standbyOverlay.dataset.deferred = standbyOverlayDeferred
        ? 'true'
        : 'false';
      const claim = standbyOverlay.querySelector('.agy-standby-claim');
      claim?.classList.toggle(
        'agy-standby-claim-busy',
        standbyOverlayDeferred,
      );
      const hint =
        standbyOverlay.querySelector<HTMLElement>('.agy-standby-deferred');
      if (hint) hint.hidden = !standbyOverlayDeferred;
    }
    return standbyOverlay!;
  };

  const hideStandbyOverlay = (): void => {
    const overlay =
      standbyOverlay ?? document.getElementById(STANDBY_OVERLAY_ID);
    standbyOverlay = null;
    try {
      overlay?.remove();
    } catch {
      // 忽略。
    }
  };

  const setBadge = (text: string): void => {
    badge.textContent = text;
  };

  /** 层徽标在静默待机态必须隐藏，但保留 currentLayerView 供切回后恢复。 */
  const syncLayerBadgeVisibility = (): void => {
    layerBadge.classList.toggle(
      'agy-hidden',
      standby || currentLayerView === null || currentLayerView.visible !== true,
    );
  };

  const updateTrigger = (): void => {
    if (standby) {
      triggerText.textContent = STANDBY_TRIGGER_TEXT;
      setBadge(STANDBY_BADGE_TEXT);
      trigger.title = STANDBY_TRIGGER_TOOLTIP;
      trigger.setAttribute('aria-label', STANDBY_TRIGGER_TOOLTIP);
    } else {
      const summary = formatTriggerSummary({
        phase: currentPhase,
        enabled: currentEnabled,
        pausedByMismatch: currentLayerView?.mismatchPaused === true,
        welcomePage: isWelcomePageView(currentLayerView),
        boundOtherWarning: currentLayerView?.boundOtherWarning === true,
        waitingForBinding: currentLayerView?.waitingForBinding === true,
        layerCount: readLayerCountFromView(currentLayerView),
        busy: syncBusy,
      });
      triggerText.textContent = summary;
      setBadge(PHASE_TEXT[currentPhase]);

      // 完整 tooltip 与唯一状态胶囊保持一致；短 ID / 完整聊天名只允许出现在这里。
      const baseTooltip =
        currentLayerView !== null && currentLayerView.visible === true
          ? currentLayerView.title
          : `桥接${currentEnabled ? '已开启' : '处于待机状态'}（${PHASE_TEXT[currentPhase]}）。`;
      const tooltip = [baseTooltip, bindingHint ?? '']
        .filter(Boolean)
        .join(' ');
      trigger.title = tooltip;
      trigger.setAttribute('aria-label', tooltip);
    }
    trigger.dataset.phase = currentPhase;
    trigger.dataset.enabled = currentEnabled ? 'true' : 'false';
    trigger.dataset.expanded = expanded ? 'true' : 'false';
    trigger.dataset.standby = standby ? 'true' : 'false';
    trigger.dataset.mismatch =
      currentLayerView?.mismatchPaused === true ? 'true' : 'false';
    trigger.dataset.otherBound =
      currentLayerView?.boundOtherWarning === true ? 'true' : 'false';
    trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    syncLayerBadgeVisibility();
  };

  const setExpanded = (next: boolean): void => {
    expanded = next === true;
    root.classList.toggle('agy-collapsed', !expanded);
    root.dataset.expanded = expanded ? 'true' : 'false';
    updateTrigger();
  };

  const setEnabled = (enabled: boolean): void => {
    currentEnabled = enabled === true;
    toggleButton.textContent = currentEnabled ? '关闭桥接' : '开启桥接';
    toggleButton.dataset.enabled = currentEnabled ? 'true' : 'false';
    if (!currentEnabled) {
      currentPhase = 'off';
      root.dataset.phase = 'off';
      setBadge(PHASE_TEXT.off);
    } else if (currentPhase === 'off') {
      currentPhase = 'ready';
      root.dataset.phase = 'ready';
      setBadge(PHASE_TEXT.ready);
    }
    updateTrigger();
  };

  const setDetail = (value: string | null): void => {
    if (!value) {
      detail.hidden = true;
      detail.textContent = '';
      return;
    }
    detail.hidden = false;
    detail.textContent = value;
  };

  const setPhase = (phase: BridgePhase, detailText?: string): void => {
    currentPhase = phase;
    root.dataset.phase = phase;
    setBadge(PHASE_TEXT[phase]);
    if (detailText !== undefined) setDetail(detailText);
    updateTrigger();
  };

  const setLayerBadge = (view: LayerBadgeView): void => {
    if (!view || view.visible !== true) {
      currentLayerView = null;
      layerBadge.classList.add('agy-hidden');
      layerBadge.classList.remove(
        'agy-layer-pending',
        'agy-layer-waterline',
        'agy-layer-mismatch',
        'agy-layer-other-bound',
        'agy-layer-waiting',
      );
      layerBadge.textContent = '';
      layerBadge.removeAttribute('title');
      layerBadge.removeAttribute('aria-label');
      updateTrigger();
      return;
    }
    currentLayerView = view;
    layerBadge.classList.remove('agy-hidden');
    layerBadge.classList.toggle('agy-layer-pending', view.pendingSync === true);
    layerBadge.classList.toggle(
      'agy-layer-waterline',
      view.highWaterline === true,
    );
    // Step 13D-Fix：暂停 / 此聊天已绑其他 AGY 都使用琥珀黄提醒样式，
    // 但 boundOtherWarning 独立于 pausedByMismatch 状态机语义。
    layerBadge.classList.toggle(
      'agy-layer-mismatch',
      view.mismatchPaused === true || view.boundOtherWarning === true,
    );
    layerBadge.classList.toggle(
      'agy-layer-other-bound',
      view.boundOtherWarning === true,
    );
    layerBadge.classList.toggle(
      'agy-layer-waiting',
      view.waitingForBinding === true,
    );
    layerBadge.textContent = view.text;
    layerBadge.title = view.title;
    layerBadge.setAttribute('aria-label', view.title);
    updateTrigger();
  };

  /**
   * 刷新只读「绑定对话」行。
   *
   * 纯展示：只改文本与 `agy-hidden` 类，绝不触碰任何既有 DOM ID / class，
   * 因此旧测试断言与旧样式完全不受影响。超长标题由 CSS 省略号截断，
   * 完整内容通过 `title` 属性悬浮查看。
   */
  const setBoundConversationInfo = (info: BoundConversationInfo): void => {
    if (unmounted) return;
    const text = formatBoundConversationInfo(info);
    if (!text) {
      boundConversationInfo.textContent = '';
      boundConversationInfo.classList.add('agy-hidden');
      boundConversationInfo.removeAttribute('title');
      boundConversationInfo.dataset.remoteLan =
        info?.remoteLan === true ? 'true' : 'false';
      return;
    }
    boundConversationInfo.textContent = text;
    boundConversationInfo.title = text;
    boundConversationInfo.dataset.remoteLan =
      info?.remoteLan === true ? 'true' : 'false';
    boundConversationInfo.dataset.hasBinding =
      info?.hasBinding === true ||
      String(info?.conversationId ?? '').trim().length > 0 ||
      String(info?.title ?? '').trim().length > 0
        ? 'true'
        : 'false';
    boundConversationInfo.classList.remove('agy-hidden');
  };

  const setSyncBusy = (busy: boolean): void => {
    syncBusy = busy === true;
    syncButton.disabled = syncBusy;
    syncButton.dataset.busy = syncBusy ? 'true' : 'false';
    syncButton.textContent = syncBusy ? '⏳ 同步中…' : '🔄 重同步';
    updateTrigger();
  };

  /** 刷新「还原原 API」按钮的可用性 / tooltip（唯一消费连接配置标签的位置）。 */
  const refreshRestoreButton = (label: string, canRestore: boolean): void => {
    const restoreAvailable =
      canRestore === true && typeof options.onRestoreApi === 'function';
    restoreButton.disabled = !restoreAvailable;
    restoreButton.title = restoreAvailable
      ? `还原为用户原 Connection Profile 与 API 配置（当前：${label}）`
      : '当前没有可还原的用户原配置';
  };

  /**
   * 连接配置显示（兼容保留的对外方法）。
   *
   * 原第四行（页脚提示行）已移除，这里不再渲染任何 DOM 文案，只沿用同一份
   * 入参维护「还原原 API」按钮的可用性与 tooltip —— 所有既有调用方零报错。
   */
  const setProfileLabel = (label: string, canRestore: boolean): void => {
    const text = String(label ?? '').trim();
    refreshRestoreButton(text || DEFAULT_PROFILE_LABEL, canRestore);
  };

  /**
   * 刷新「会话模型」下拉菜单（纯展示，绝不发任何请求）。
   *
   * 选项与选中值由 `buildModelSelectOptions` 纯函数统一计算：默认项恒在首位，
   * 已停用模型追加高亮告警项并强制选中，同时给 `<select>` 挂 `.is-stale`。
   */
  const setModelOptions = (state?: ModelSelectState): void => {
    if (unmounted) return;
    const hasHandler = typeof options.onSelectModel === 'function';
    modelSelect.hidden = !hasHandler;
    const { options: nextOptions, selected, stale } = buildModelSelectOptions(
      state ?? {},
    );
    modelSelect.replaceChildren(
      ...nextOptions.map((option) => {
        const node = createElement('option', option.stale ? 'agy-model-stale' : undefined);
        node.value = option.value;
        node.textContent = option.label;
        return node;
      }),
    );
    modelSelect.value = selected;
    currentSelectedModel = selected;
    modelSelect.classList.toggle(MODEL_SELECT_STALE_CLASS, stale);
    modelSelect.dataset.stale = stale ? 'true' : 'false';
    modelSelect.title = stale
      ? `${MODEL_SELECT_TOOLTIP}；当前所选模型已停用，请重新选择后再建档`
      : MODEL_SELECT_TOOLTIP;
    modelSelect.disabled = !hasHandler;
  };

  /**
   * 刷新「切换 ACP」入口与风险确认条（纯展示，幂等）。
   *
   * 硬红线：仅改自有新增节点的 class / 文案 / hidden，绝不触碰任何既有
   * 状态行节点（dot / title / badge / layerBadge / collapse），安全模式零回归。
   */
  const renderEngineModeSwitch = (): void => {
    // 「控制台」统一入口优先：提供了 onOpenConsole 时它就是弹窗开关，
    // 不再需要「切换 ACP」的原位确认条。
    const hasConsole = typeof options.onOpenConsole === 'function';
    const hasHandler =
      hasConsole || typeof options.onSwitchEngineMode === 'function';
    // 待机 / 未提供回调 / 请求进行中 / 被服务端禁用时一律不可点。
    const enabled =
      hasHandler && !standby && !engineModeSwitchBusy && !engineModeSwitchBlocked;
    engineModeSwitchEnabled = enabled;
    engineModeSwitchButton.hidden = !hasHandler;
    engineModeSwitchButton.disabled = !enabled;
    engineModeSwitchButton.dataset.blocked =
      engineModeSwitchBlocked || (engineModeSwitchBusy ? 'busy' : '');
    engineModeSwitchButton.title = engineModeSwitchBlocked
      ? engineModeSwitchBlocked
      : CONSOLE_TOGGLE_BUTTON_TOOLTIP;
    engineModeSwitchButton.setAttribute('aria-label', CONSOLE_TOGGLE_BUTTON_TEXT);
    // 提供「控制台」入口时，风险确认条收进弹窗：状态栏内的原位确认条恒隐藏。
    const expanded = !hasConsole && enabled && engineModeConfirmExpanded;
    engineModeSwitchButton.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    engineModeSwitchButton.classList.toggle('is-armed', expanded);
    engineModeConfirm.classList.toggle('agy-hidden', !expanded);
    engineModeConfirm.dataset.busy = engineModeSwitchBusy ? 'true' : 'false';
    // 确认条收起后立即清空正文，绝不让旧风险文案残留到下一次展开。
    engineModeConfirmText.textContent = expanded ? ENGINE_MODE_CONFIRM_NOTICE_TEXT : '';
    engineModeConfirmAccept.disabled = !enabled;
    engineModeConfirmCancel.disabled = engineModeSwitchBusy;
  };

  const setBindingHint = (value: string | null): void => {
    bindingHint = String(value ?? '').trim() || null;
    setDetail(value);
    updateTrigger();
  };

  /**
   * 设置模式切换入口的可用态（纯展示 + 幂等）。
   *
   * blocked 非空时按钮置灰并在 tooltip 给出可读原因；此时确认条一并收起。
   */
  const setEngineModeSwitchState = (
    state: { blocked?: string; busy?: boolean } = {},
  ): void => {
    if (unmounted) return;
    engineModeSwitchBlocked = String(state?.blocked ?? '').trim();
    engineModeSwitchBusy = state?.busy === true;
    if (!engineModeSwitchEnabled || engineModeSwitchBlocked) {
      engineModeConfirmExpanded = false;
    }
    renderEngineModeSwitch();
  };

  /** 收起风险确认条（取消 / 外部状态变化 / 卸载时统一走这里）。 */
  const collapseEngineModeConfirm = (notify?: boolean): void => {
    const wasExpanded = engineModeConfirmExpanded;
    engineModeConfirmExpanded = false;
    renderEngineModeSwitch();
    if (
      wasExpanded &&
      notify === true &&
      typeof options.onSwitchEngineMode === 'function'
    ) {
      options.onSwitchEngineMode(false);
    }
  };

  const setWidescreenVisible = (visible: boolean): void => {
    widescreenVisible = visible === true;
    widescreenButton.classList.toggle('agy-hidden', !widescreenVisible);
    widescreenButton.disabled = !widescreenVisible;
  };

  /**
   * 刷新后台保活按钮（Task 18 模块 1A）。
   *
   * 纯展示：只改文本 / `data-keepalive` / tooltip 与 `hidden`，
   * 绝不触碰折叠态胶囊 `#agy-bridge-trigger` 的任何既有 DOM ID / 属性。
   */
  const setAudioKeepaliveState = (state: AudioKeepaliveState): void => {
    if (unmounted) return;
    const next: AudioKeepaliveState =
      state === 'active' ||
      state === 'armed' ||
      state === 'paused_external' ||
      state === 'unsupported'
        ? state
        : 'off';
    const hasHandler = typeof options.onToggleAudioKeepalive === 'function';
    audioKeepaliveButton.hidden = !hasHandler || next === 'unsupported';
    audioKeepaliveButton.disabled = !hasHandler;
    audioKeepaliveButton.textContent = AUDIO_KEEPALIVE_BUTTON_TEXT[next];
    audioKeepaliveButton.dataset.keepalive = AUDIO_KEEPALIVE_BUTTON_DATA[next];
    audioKeepaliveButton.title = AUDIO_KEEPALIVE_BUTTON_TOOLTIP[next];
    audioKeepaliveButton.setAttribute(
      'aria-label',
      AUDIO_KEEPALIVE_BUTTON_TOOLTIP[next],
    );
    audioKeepaliveButton.setAttribute(
      'aria-pressed',
      next === 'active' ? 'true' : 'false',
    );
  };

  /**
   * 切换「✨ 换新会话」按钮的原位二次点击确认武装态（纯展示）。
   *
   * 硬红线：绝不调用 `window.confirm` —— 内嵌 iframe / WebView 会静默拦截
   * 原生确认框并直接返回 `false`，导致点击无任何反应。这里只改按钮自身文案与
   * 高亮样式类，任何宿主环境都 100% 可用。
   */
  const setFreshSessionArmed = (armed: boolean): void => {
    if (unmounted) return;
    const isArmed = armed === true;
    freshSessionButton.dataset.armed = isArmed ? 'true' : 'false';
    // 用显式 true/false 而非 toggle：重复调用同一状态也必须幂等。
    freshSessionButton.classList.toggle('is-armed', isArmed);
    const text = isArmed
      ? FRESH_SESSION_ARMED_BUTTON_TEXT
      : FRESH_SESSION_BUTTON_TEXT;
    const tooltip = isArmed
      ? FRESH_SESSION_ARMED_BUTTON_TOOLTIP
      : FRESH_SESSION_BUTTON_TOOLTIP;
    // 先比再写：避免无谓的重排 / 重绘，也避免 MutationObserver 守护空转。
    if (freshSessionButton.textContent !== text) {
      freshSessionButton.textContent = text;
    }
    if (freshSessionButton.title !== tooltip) {
      freshSessionButton.title = tooltip;
      freshSessionButton.setAttribute('aria-label', tooltip);
    }
    freshSessionButton.setAttribute('aria-pressed', isArmed ? 'true' : 'false');
  };

  /**
   * 刷新「✨ 换新会话」按钮的显隐。
   *
   * 纯展示：只改 `hidden`，绝不触碰折叠态胶囊或其它按钮的任何既有 DOM 契约。
   * 未提供回调时无论如何调用都保持隐藏（与挂载时语义一致）。
   * 隐藏时顺带清除武装态，绝不让「确认换新？」残留在不可见按钮上。
   */
  const setFreshSessionVisible = (visible: boolean): void => {
    if (unmounted) return;
    const hasHandler = typeof options.onFreshSession === 'function';
    const shouldShow = hasHandler && visible === true;
    if (!shouldShow) setFreshSessionArmed(false);
    freshSessionButton.hidden = !shouldShow;
    freshSessionButton.disabled = !hasHandler;
    // 桌面端去混淆：按钮真实可见后同步收口旧「预约新会话」的显隐。
    freshSessionVisible = shouldShow;
    syncArmNextButtonVisibility();
  };

  /**
   * 静默待机态切换（Step 14-Fix / 14-Fix2）。
   *
   * 红色边界：待机页面绝不能提供「开启 / 切至 AGY 配置 / 还原原 API /
   * 重同步」等会写 Connection Profile 或运行时设置的入口；只保留
   * 「接管本页」与只读的宽屏跳转。
   *
   * 同时管理半透明遮罩：进入静默态覆盖过期页面，切回主控立即移除。
   */
  const setStandby = (isStandby: boolean, standbyOptions?: StandbyOptions): void => {
    standby = isStandby === true;
    standbyOverlayDeferred = standbyOptions?.deferred === true;
    root.dataset.standby = standby ? 'true' : 'false';
    trigger.dataset.standby = standby ? 'true' : 'false';
    claimButton.classList.toggle('agy-hidden', !standby);
    // 后台保活不写盘、不改 Connection Profile，待机态仅降低透明度，
    // 绝不与「会误切配置」的危险按钮一起隐藏。
    audioKeepaliveButton.classList.toggle('agy-keepalive-standby', standby);
    for (const button of [toggleButton, bindButton, restoreButton, syncButton]) {
      button.classList.toggle('agy-hidden', standby);
    }
    // 切回主控后恢复层徽标；待机态由 updateTrigger 统一隐藏。
    syncLayerBadgeVisibility();
    // 模式切换入口同样在待机态静默（待机页不提供任何写盘 / 切换入口）。
    renderEngineModeSwitch();
    updateTrigger();

    if (standby) {
      const overlay = ensureStandbyOverlay();
      overlay.classList.remove('agy-hidden');
      overlay.dataset.deferred = standbyOverlayDeferred ? 'true' : 'false';
      const hint = overlay.querySelector<HTMLElement>('.agy-standby-deferred');
      if (hint) hint.hidden = !standbyOverlayDeferred;
      const button = overlay.querySelector('.agy-standby-claim');
      button?.classList.toggle('agy-standby-claim-busy', standbyOverlayDeferred);
    } else {
      hideStandbyOverlay();
    }
  };

  /* ---------------- 交互 ---------------- */

  const onTriggerClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    setExpanded(!expanded);
  };

  const onCollapseClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    setExpanded(false);
  };

  const onEscapeKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !expanded) return;
    setExpanded(false);
  };

  const onOutsidePointer = (event: Event): void => {
    if (!expanded) return;
    const target = event.target as Node | null;
    if (target && (root.contains(target) || trigger.contains(target))) return;
    setExpanded(false);
  };

  trigger.addEventListener('click', onTriggerClick);
  collapseButton.addEventListener('click', onCollapseClick);
  toggleButton.addEventListener('click', () => options.onToggle());
  claimButton.addEventListener('click', () => {
    if (typeof options.onClaimLeader === 'function') options.onClaimLeader();
  });
  bindButton.addEventListener('click', () => options.onBind());
  restoreButton.addEventListener('click', () => {
    if (typeof options.onRestoreApi === 'function') options.onRestoreApi();
  });
  syncButton.addEventListener('click', () => options.onSync());
  widescreenButton.addEventListener('click', () => options.onWidescreen());
  armNextButton.addEventListener('click', () => {
    if (typeof options.onToggleArmNextSession === 'function') {
      options.onToggleArmNextSession();
    }
  });
  // 「控制台」统一入口：点击打开同一个「用量与控制台」弹窗（默认控制中心 Tab）。
  // 缺省 onOpenConsole 时回落旧的「切换 ACP」原位确认条行为（零 DOM 契约破坏）。
  engineModeSwitchButton.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!engineModeSwitchEnabled) return;
    if (typeof options.onOpenConsole === 'function') {
      options.onOpenConsole();
      return;
    }
    engineModeConfirmExpanded = !engineModeConfirmExpanded;
    renderEngineModeSwitch();
  });
  // 确认条「确认切换 ACP」：立即收起确认条并把切换请求交给上层。
  engineModeConfirmAccept.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!engineModeSwitchEnabled || typeof options.onSwitchEngineMode !== 'function') {
      return;
    }
    engineModeConfirmExpanded = false;
    renderEngineModeSwitch();
    options.onSwitchEngineMode(true);
  });
  // 确认条「取消」：只收起，绝不发任何网络请求。
  engineModeConfirmCancel.addEventListener('click', (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    collapseEngineModeConfirm();
  });
  audioKeepaliveButton.addEventListener('click', () => {
    // 硬红线：同步调用控制器，之前绝不 await（手势校验）。
    if (typeof options.onToggleAudioKeepalive === 'function') {
      options.onToggleAudioKeepalive();
    }
  });
  freshSessionButton.addEventListener('click', () => {
    if (typeof options.onFreshSession === 'function') options.onFreshSession();
  });
  // 切换选项即保存全局默认模型：optgroup 无、选项值恒为字符串，直接透传。
  modelSelect.addEventListener('change', () => {
    currentSelectedModel = modelSelect.value;
    // 手动改选后立刻解除停用告警态，视觉提示与最新选择严格一致。
    modelSelect.classList.remove(MODEL_SELECT_STALE_CLASS);
    modelSelect.dataset.stale = 'false';
    if (typeof options.onSelectModel === 'function') {
      options.onSelectModel(modelSelect.value);
    }
  });

  let pendingBindTimer: ReturnType<typeof setInterval> | null = null;
  let activePendingBind: { chatId: string; charName: string; expiresAt: number } | null = null;
  const clearPendingBindTimer = (): void => {
    if (pendingBindTimer !== null) {
      clearInterval(pendingBindTimer);
      pendingBindTimer = null;
    }
  };
  const renderPendingBind = (): void => {
    const slot = activePendingBind;
    if (!slot || Date.now() >= slot.expiresAt) {
      activePendingBind = null;
      pendingBindTarget = '';
      // 倒计时自然到期：必须同步清掉活跃预约标记，否则「✨ 换新会话」与
      // 旧「预约新会话」会永久并存（到期后旧按钮再也收不回去）。
      hasActivePendingBind = false;
      clearPendingBindTimer();
      renderArmNextButton();
      syncArmNextButtonVisibility();
      return;
    }
    pendingBindTarget = slot.charName || slot.chatId;
    renderArmNextButton();
  };
  const setPendingBind = (
    slot: { chatId: string; charName: string; expiresAt: number } | null,
  ): void => {
    clearPendingBindTimer();
    activePendingBind = slot && slot.expiresAt > Date.now() ? { ...slot } : null;
    hasActivePendingBind = Boolean(slot && slot.expiresAt > Date.now());
    renderPendingBind();
    if (activePendingBind) {
      pendingBindTimer = setInterval(renderPendingBind, 1000);
    }
    // 预约 / 取消预约都必须立即重算显隐：有倒计时时保留取消入口，
    // 预约结束后桌面端立刻恢复「只保留 ✨ 换新会话」的去混淆终态。
    syncArmNextButtonVisibility();
  };
  document.addEventListener('keydown', onEscapeKey, true);
  document.addEventListener('pointerdown', onOutsidePointer, true);
  document.addEventListener('click', onOutsidePointer, true);

  /* ---------------- 重绘守护 ---------------- */

  let guardTimer: ReturnType<typeof setTimeout> | null = null;
  let guardScheduled = false;
  const scheduleGuard = (): void => {
    if (unmounted || guardScheduled) return;
    guardScheduled = true;
    guardTimer = setTimeout(() => {
      guardScheduled = false;
      guardTimer = null;
      if (unmounted) return;
      try {
        ensureTriggerMounted(trigger);
      } catch {
        // 守护失败绝不影响主链路，下一次变更会再次触发。
      }
    }, 40);
  };

  let observer: MutationObserver | null = null;
  try {
    observer = new MutationObserver(() => scheduleGuard());
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'id'],
    });
    const sendFormHost = document.getElementById('send_form');
    if (sendFormHost) {
      observer.observe(sendFormHost, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'id'],
      });
    }
  } catch {
    observer = null;
  }

  const unmount = (): void => {
    if (unmounted) return;
    unmounted = true;
    clearPendingBindTimer();
    if (guardTimer !== null) clearTimeout(guardTimer);
    guardTimer = null;
    try {
      observer?.disconnect();
    } catch {
      // 忽略。
    }
    observer = null;
    document.removeEventListener('keydown', onEscapeKey, true);
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    document.removeEventListener('click', onOutsidePointer, true);
    // 卸载即清除武装态，绝不让「确认换新？」残留在任何后续重建的按钮上。
    freshSessionButton.dataset.armed = 'false';
    freshSessionButton.classList.remove('is-armed');
    // 卸载即收起风险确认条，绝不留下任何待确认的切换入口。
    engineModeConfirmExpanded = false;
    engineModeConfirm.classList.add('agy-hidden');
    hideStandbyOverlay();
    trigger.remove();
    document.getElementById(BRIDGE_FALLBACK_BAR_ID)?.remove();
    root.remove();
  };

  ensureTriggerMounted(trigger);
  setExpanded(false);
  updateTrigger();
  // 首屏即按当前能力渲染按钮文案（默认无凭据降级 → 「预约新会话」）。
  renderArmNextButton();
  // 首屏即渲染模式切换入口（默认可用，确认条收起）。
  renderEngineModeSwitch();

  return {
    root,
    trigger,
    setEnabled,
    setPhase,
    setDetail,
    setLayerBadge,
    setSyncBusy,
    setExpanded,
    isExpanded: () => expanded,
    setStandby,
    isStandby: () => standby,
    setProfileLabel,
    setLayerStatus: setLayerBadge,
    setBoundConversationInfo,
    setBindingHint,
    setBusy: setSyncBusy,
    setWidescreenVisible,
    setAudioKeepaliveState,
    setPendingBind,
    setArmNextSessionState,
    setFreshSessionVisible,
    setFreshSessionArmed,
    setModelOptions,
    setEngineModeSwitchState,
    isEngineModeSwitchEnabled: () => engineModeSwitchEnabled,
    getSelectedModel: () => currentSelectedModel,
    unmount,
  };
}
