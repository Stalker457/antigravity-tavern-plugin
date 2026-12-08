/**
 * 「提示词查看器」独立弹窗（单视图：分轮查看）。
 *
 * 设计要点：
 * 1. 纯原生 DOM —— 零 node:* 导入、零第三方库、零 window.confirm / window.alert；
 * 2. 全部提示词 / 回复正文一律以 textContent 逐字渲染，绝不剥离或隐藏
 *    <tableEdit> / <User_Input> / <thinking> 等任何 XML / HTML 标签；
 * 3. 默认全部折叠，只展示 20 字以内的纯文本开场预览，点击才展开原文；
 * 4. 每轮内固定两条独立分区：「↑ 发送」与「↓ 回复」，一眼区分内容去向；
 * 5. 用户可见文案零方位词、零美元费用字段。
 *
 * 这里导出的纯格式化函数全部无副作用，便于单测直调。
 */
import { beginCopyText, type ClipboardCopyAttempt } from './clipboard.js';
import type { BridgeClient } from './bridge-client.js';
import type {
  AcpPromptSegment,
  AcpPromptSegmentRole,
  AcpPromptTurn,
  AcpPromptsResponse,
} from './bridge-client.js';

/* ------------------------------------------------------------------ *
 * 节点 ID / 类名 / 文案常量（全部零方位词）
 * ------------------------------------------------------------------ */

/** 弹窗浮层根节点 ID（非阻塞透明层，点击与滚动穿透到底层酒馆）。 */
export const PROMPT_INSPECTOR_BACKDROP_ID = 'agy-prompt-inspector-backdrop';
/** 弹窗内容面板 ID。 */
export const PROMPT_INSPECTOR_MODAL_ID = 'agy-prompt-inspector-modal';
/** 边缘收起标签 ID。 */
export const PROMPT_INSPECTOR_DOCK_ID = 'agy-prompt-inspector-dock';
/** 弹窗标题。 */
export const PROMPT_INSPECTOR_TITLE = '提示词查看器';
/**
 * 边缘收起按钮文案常量。
 *
 * 保留导出仅为兼容既有外部导入；按钮自身已改为纯 CSS 图标，
 * 不再渲染任何文字，无障碍名称统一走 tooltip 常量。
 */
export const PROMPT_INSPECTOR_DOCK_TEXT = '收边';
/** 边缘收起按钮 tooltip。 */
export const PROMPT_INSPECTOR_DOCK_TOOLTIP = '收起至浏览器边缘，随时点击展开';
/** 边缘标签展开 tooltip。 */
export const PROMPT_INSPECTOR_UNDOCK_TOOLTIP = '点击展开提示词查看器';
/** 边缘标签展示短标题。 */
export const PROMPT_INSPECTOR_DOCK_TAB_LABEL = '提示词';
/** 关闭按钮文案。 */
export const PROMPT_INSPECTOR_CLOSE_TEXT = '×';
/** 关闭按钮 tooltip。 */
export const PROMPT_INSPECTOR_CLOSE_TOOLTIP = '关闭提示词查看器';
/** 最大化按钮文案（未最大化时）。 */
export const PROMPT_INSPECTOR_MAXIMIZE_TEXT = '⛶';
/** 最大化按钮文案（已最大化时）。 */
export const PROMPT_INSPECTOR_RESTORE_TEXT = '❐';
/** 最大化按钮 tooltip。 */
export const PROMPT_INSPECTOR_MAXIMIZE_TOOLTIP = '最大化';
/** 还原按钮 tooltip。 */
export const PROMPT_INSPECTOR_RESTORE_TOOLTIP = '还原';
/** 工具栏「全部展开」文案。 */
export const PROMPT_INSPECTOR_EXPAND_ALL_TEXT = '全部展开';
/** 工具栏「全部折叠」文案。 */
export const PROMPT_INSPECTOR_COLLAPSE_ALL_TEXT = '全部折叠';
/** 工具栏「刷新」文案。 */
export const PROMPT_INSPECTOR_REFRESH_TEXT = '刷新';
/** 排序按钮文案（默认：最新在前）。 */
export const PROMPT_INSPECTOR_SORT_DESC_TEXT = '最新在前';
/** 排序按钮文案（切换后：最早在前）。 */
export const PROMPT_INSPECTOR_SORT_ASC_TEXT = '最早在前';
/** 排序按钮 tooltip（当前为倒序）。 */
export const PROMPT_INSPECTOR_SORT_DESC_TOOLTIP =
  '当前按最新轮次优先排列，点击切换为最早轮次优先';
/** 排序按钮 tooltip（当前为正序）。 */
export const PROMPT_INSPECTOR_SORT_ASC_TOOLTIP =
  '当前按最早轮次优先排列，点击切换为最新轮次优先';
/** 搜索占位文案。 */
export const PROMPT_INSPECTOR_SEARCH_PLACEHOLDER = '搜索内容或标签…';
/** 「仅显示匹配」复选文案。 */
export const PROMPT_INSPECTOR_ONLY_MATCHED_TEXT = '仅显示匹配';
/** 加载态文案。 */
export const PROMPT_INSPECTOR_LOADING_TEXT = '正在读取 ACP 提示词记录…';
/** 空态文案。 */
export const PROMPT_INSPECTOR_EMPTY_TEXT = '当前会话暂无提示词记录';
/** 读取失败兜底文案。 */
export const PROMPT_INSPECTOR_ERROR_TEXT = '提示词记录读取失败，请点击「刷新」重试';
/** 搜索无命中时的占位文案。 */
export const PROMPT_INSPECTOR_NO_MATCH_TEXT = '没有匹配的消息';
/** 「↑ 发送」分区标题。 */
export const PROMPT_INSPECTOR_SEND_LANE_TITLE = '↑ 发送';
/** 「↓ 回复」分区标题。 */
export const PROMPT_INSPECTOR_REPLY_LANE_TITLE = '↓ 回复';
/** 复制按钮文案。 */
export const PROMPT_INSPECTOR_COPY_TEXT = '复制';
/** 复制成功后的短暂反馈文案。 */
export const PROMPT_INSPECTOR_COPIED_TEXT = '已复制';
/**
 * 复制失败时的反馈文案。
 *
 * 硬红线：剪贴板真的没写进去时**绝不谎报「已复制」** —— 局域网非 HTTPS、
 * iOS 低电量模式、浏览器权限被拒等场景都必须让用户看到失败并改为手动选中。
 */
export const PROMPT_INSPECTOR_COPY_FAILED_TEXT = '复制失败';
/** 复制失败后的补充说明（tooltip，引导手动选中原文）。 */
export const PROMPT_INSPECTOR_COPY_FAILED_TOOLTIP =
  '未能写入剪贴板，请展开原文后手动选中复制';
/** 复制反馈持续时长（毫秒）。 */
export const PROMPT_INSPECTOR_COPY_FLASH_MS = 1_200;
/** 复制失败反馈的持续时长（毫秒，略长于成功态便于用户看清）。 */
export const PROMPT_INSPECTOR_COPY_FAILED_FLASH_MS = 1_800;
/** 搜索命中标签文案。 */
export const PROMPT_INSPECTOR_HIT_TEXT = '命中';
/** 弹窗最小宽度（像素）。 */
export const PROMPT_INSPECTOR_MIN_WIDTH = 520;
/** 弹窗最小高度（像素）。 */
export const PROMPT_INSPECTOR_MIN_HEIGHT = 380;
/** 弹窗默认宽度上限（像素）。 */
export const PROMPT_INSPECTOR_DEFAULT_WIDTH = 900;
/** 弹窗默认高度上限（像素）。 */
export const PROMPT_INSPECTOR_DEFAULT_HEIGHT = 650;
/** 视口边缘保留的安全留白（像素）。 */
export const PROMPT_INSPECTOR_VIEWPORT_GUTTER = 16;
/** 思考分段的展示标签。 */
export const PROMPT_INSPECTOR_THOUGHT_LABEL = '思考';
/** 回复正文分段的展示标签。 */
export const PROMPT_INSPECTOR_REPLY_LABEL = '正文';

/** 角色徽章文案表（与服务端 role 枚举逐项对齐）。 */
export const ACP_PROMPT_ROLE_LABELS: Readonly<Record<AcpPromptSegmentRole, string>> = {
  agy_system: 'AGY system',
  system: 'system',
  user: 'user',
  assistant: 'assistant',
  preset_delta: '预设变更',
  incremental: '增量',
  sync: '历史同步',
  prefill_hint: '预填',
  notice: '提示',
};

/* ------------------------------------------------------------------ *
 * 纯格式化函数（无副作用，便于单测直调）
 * ------------------------------------------------------------------ */

/** 去掉定点小数末尾多余的 0（14.60 → 14.6，10.00 → 10）。 */
function trimFixed(value: number, digits: number): string {
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

/** 两位补零。 */
function pad2(value: number): string {
  return String(Math.max(0, Math.trunc(value))).padStart(2, '0');
}

/**
 * 紧凑 Token 数文案（与弹窗其余 Token 展示完全同源）。
 *
 * - 非法 / 非正数一律收口为 0，绝不渲染 NaN；
 * - >= 1M → 2 位小数的 M；>= 10K → 1 位小数的 K；其余按千分位整数。
 */
export function formatPromptTokens(n: number): string {
  const numeric = Number(n);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  const value = Math.trunc(numeric);
  if (value >= 1_000_000) return trimFixed(value / 1_000_000, 2) + 'M';
  if (value >= 10_000) return trimFixed(value / 1_000, 1) + 'K';
  return value.toLocaleString('en-US');
}

/**
 * 折叠态纯文本开场预览。
 *
 * 先把所有空白折叠成单个空格并去除首尾空白，再截断到 maxChars 字并补一个
 * 省略号；绝不改动原文大小写，也绝不做任何标签剥离。
 */
export function formatPreviewSnippet(text: string, maxChars = 20): string {
  const source = String(text ?? '');
  const compact = source.replace(/\s+/g, ' ').trim();
  const rawLimit = Number(maxChars);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 20;
  if (compact.length <= limit) return compact;
  return compact.slice(0, limit) + '…';
}

/**
 * 计算相对酒馆原始 Prompt 的节省比例（0..100，保留一位小数）。
 *
 * 原始值缺失 / 原始不大于实发 / 非法值时一律返回 0，绝不渲染负数或 NaN%。
 */
export function calcSavedTokenPercent(raw: number | null, sent: number): number {
  if (raw === null || raw === undefined) return 0;
  const rawNumeric = Number(raw);
  const sentNumeric = Number(sent);
  if (!Number.isFinite(rawNumeric) || !Number.isFinite(sentNumeric)) return 0;
  if (rawNumeric <= 0 || rawNumeric <= sentNumeric) return 0;
  return Math.round((1 - sentNumeric / rawNumeric) * 1000) / 10;
}

/**
 * 轮次头部的 Token 摘要文案。
 *
 * - 有可信的原始估算且确实省了 Token：原始 ~X → 实发 ~Y toks（省 Z%）；
 * - 其余（原始值缺失 / 原始不大于实发）：实发 ~Y toks。
 */
export function formatTurnTokenSummary(turn: AcpPromptTurn): string {
  const sentNumeric = Number(turn?.sentTokens);
  const sent =
    Number.isFinite(sentNumeric) && sentNumeric > 0 ? Math.trunc(sentNumeric) : 0;
  const sentText = '实发 ~' + formatPromptTokens(sent) + ' toks';
  const raw = turn?.rawStTokens;
  if (raw === null || raw === undefined) return sentText;
  const rawNumeric = Number(raw);
  if (!Number.isFinite(rawNumeric) || rawNumeric <= sent) return sentText;
  return (
    '原始 ~' +
    formatPromptTokens(rawNumeric) +
    ' → ' +
    sentText +
    '（省 ' +
    trimFixed(calcSavedTokenPercent(rawNumeric, sent), 1) +
    '%）'
  );
}

/**
 * 轮次时间文案 HH:MM:SS。
 *
 * 服务端可能给 ISO 时间串，也可能直接给本地时间文本；两种都能正确收敛，
 * 完全无法识别时回落 --:--:--，绝不渲染 Invalid Date。
 */
export function formatTurnClock(timestamp: string): string {
  const raw = String(timestamp ?? '').trim();
  if (!raw) return '--:--:--';
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    const date = new Date(parsed);
    if (!Number.isNaN(date.getTime())) {
      return (
        pad2(date.getHours()) +
        ':' +
        pad2(date.getMinutes()) +
        ':' +
        pad2(date.getSeconds())
      );
    }
  }
  const matched = /(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (matched) {
    const hours = Number(matched[1] ?? '0');
    const minutes = Number(matched[2] ?? '0');
    const seconds = Number(matched[3] ?? '0');
    if (Number.isFinite(hours) && Number.isFinite(minutes) && Number.isFinite(seconds)) {
      return pad2(hours) + ':' + pad2(minutes) + ':' + pad2(seconds);
    }
  }
  return '--:--:--';
}

/**
 * 读取单轮的新增未命中输入（非有限值 / 非正数一律收口为 0）。
 *
 * ACP 返回的 `actualInputTokens` **只含新增未命中输入**，不含 `cacheReadTokens`；
 * 这一点与 `src/st-server-plugin/acp-usage-ledger.ts` 的 `computeCacheHitRate`
 * 口径逐字一致，因此这里先把两侧都收敛成非负整数再参与运算。
 */
function readTurnInputTokens(turn: AcpPromptTurn): number {
  const input = Number(turn?.actualInputTokens);
  return Number.isFinite(input) && input > 0 ? input : 0;
}

/** 读取单轮的缓存命中读取量（口径同 {@link readTurnInputTokens}）。 */
function readTurnCacheTokens(turn: AcpPromptTurn): number {
  const cached = Number(turn?.cacheReadTokens);
  return Number.isFinite(cached) && cached > 0 ? cached : 0;
}

/**
 * 单轮缓存命中率百分比文案。
 *
 * 与后端账本 `computeCacheHitRate` **完全同口径**：分母恒为
 * `新增未命中输入 + 缓存读取`。旧实现用 `cached / input`，长对话下
 * `cached >> input` 会被钳位成恒定的 100%，这里彻底修正。
 *
 * 无缓存读取 / 分母非正时回落 `0%`。
 */
export function formatTurnCachePercent(turn: AcpPromptTurn): string {
  const input = readTurnInputTokens(turn);
  const cached = readTurnCacheTokens(turn);
  if (cached <= 0) return '0%';
  const denominator = input + cached;
  if (denominator <= 0) return '0%';
  const percent = Math.min(100, Math.max(0, (cached / denominator) * 100));
  return trimFixed(percent, 1) + '%';
}

/**
 * 单轮**总输入** Token 数（= 新增未命中输入 + 缓存读取）。
 *
 * 与统计栏「上下文 X toks」口径自洽：单轮头部展示总输入而不是仅新增输入，
 * 否则用户会看到「输入很小、缓存很高」的自相矛盾数字。
 * 两项皆非法时返回 0。
 */
export function formatTurnTotalInputTokens(turn: AcpPromptTurn): number {
  return readTurnInputTokens(turn) + readTurnCacheTokens(turn);
}

/**
 * 单轮输入的悬停明细 tooltip。
 *
 * 形如 `总输入 66.6K（新增 16.2K + 缓存读取 50.4K）`；两项都没有可信数据时
 * 返回空串（调用方不挂 title，绝不给人类留一个空洞的悬停提示）。
 */
export function formatTurnInputTooltip(turn: AcpPromptTurn): string {
  const input = readTurnInputTokens(turn);
  const cached = readTurnCacheTokens(turn);
  const total = input + cached;
  if (total <= 0) return '';
  return (
    '总输入 ' +
    formatPromptTokens(total) +
    '（新增 ' +
    formatPromptTokens(input) +
    ' + 缓存读取 ' +
    formatPromptTokens(cached) +
    '）'
  );
}

/* ------------------------------------------------------------------ *
 * 弹窗控制器
 * ------------------------------------------------------------------ */

/** 弹窗依赖的 BridgeClient 子集（便于单测注入假客户端）。 */
export type PromptInspectorClient = Pick<BridgeClient, 'getAcpPrompts'>;

/** 打开弹窗时可指定的目标会话。 */
export interface PromptInspectorTarget {
  sessionId?: string;
  chatKey?: string;
  /** 打开后自动定位并高亮的轮次号（缺省不定位）。 */
  focusTurnNumber?: number;
}

/** createPromptInspectorModal 的可注入依赖。 */
export interface PromptInspectorOptions {
  client?: PromptInspectorClient;
  /** 注入的文档对象（缺省读取全局 document）。 */
  doc?: Document;
  /** 注入的窗口对象（缺省读取全局 window）。 */
  win?: Window;
  /** 弹窗关闭时的回调（含 Esc / 遮罩 / × 三种关闭来源）。 */
  onClose?: () => void;
}

/** 弹窗控制器句柄。 */
export interface PromptInspectorHandle {
  /** 弹窗浮层根节点（创建即挂载，destroy 时自动移除）。 */
  root: HTMLElement;
  /** 打开弹窗并按需读取目标会话的提示词记录（若已收边则自动展开）。 */
  open(target?: PromptInspectorTarget): Promise<void>;
  /** 关闭弹窗（同时收起边缘标签，保留已读取的数据与折叠状态）。 */
  close(): void;
  /** 收起到浏览器边缘，方便随时一键展开。 */
  dock(): void;
  /** 从边缘标签恢复悬浮窗口。 */
  undock(): void;
  /** 弹窗是否打开（含收边待命态）。 */
  isOpen(): boolean;
  /** 当前是否处于浏览器边缘收起态。 */
  isDocked(): boolean;
  /** 卸载：解绑全部事件、清理定时器并移除自建节点。 */
  destroy(): void;
}

/** 统一后的条目视图（发送分段 / 思考 / 正文共用同一行渲染逻辑）。 */
interface InspectorItem {
  id: string;
  label: string;
  roleKey: string;
  tokens: number;
  content: string;
}

/** 一轮的可视快照（已按搜索条件过滤）。 */
interface VisibleTurn {
  turn: AcpPromptTurn;
  sent: InspectorItem[];
  reply: InspectorItem[];
}

/** 事件绑定目标的最小形状（Fake DOM / 真实 DOM 通吃）。 */
interface EventTargetLike {
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
}

/** 创建 DOM 节点（带类名与文本）。 */
function createNode<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 创建按钮（统一 type / 类名 / 文案）。 */
function createButton(
  doc: Document,
  className: string,
  text: string,
): HTMLButtonElement {
  const button = createNode(doc, 'button', className, text);
  button.type = 'button';
  return button;
}

/** 安全绑定事件（缺失 / 抛错一律静默跳过）。 */
function attach(
  target: EventTargetLike | null | undefined,
  type: string,
  listener: (event: any) => void,
): void {
  try {
    target?.addEventListener?.(type, listener);
  } catch {
    // 环境不支持该事件：静默跳过，绝不影响其余交互。
  }
}

/** 安全解绑事件。 */
function detach(
  target: EventTargetLike | null | undefined,
  type: string,
  listener: (event: any) => void,
): void {
  try {
    target?.removeEventListener?.(type, listener);
  } catch {
    // 解绑失败绝不影响卸载流程。
  }
}

/**
 * 写入剪贴板并返回**真实结果**（局域网非 HTTPS 场景走 execCommand 降级）。
 *
 * 与旧实现的本质区别：以前不论写没写进去都硬编码「已复制」，局域网
 * `http://192.168.x.x:8000` 下 navigator.clipboard 恒不可用 → 用户看到「已复制」
 * 但粘贴出来是空的。现在一律复用共享 {@link beginCopyText}，
 * 由调用方按真实布尔值切换按钮文案，绝不谎报成功。
 *
 * 红线：点击处理函数在**同步栈内**直接调用本函数，绝不先 await 任何其它操作，
 * 保证 execCommand('copy') 仍持有用户点击产生的 user activation。
 */
function writeClipboard(text: string, doc?: Document): ClipboardCopyAttempt {
  return beginCopyText(text, doc);
}

/**
 * 创建「提示词查看器」弹窗控制器。
 *
 * 返回句柄可直接挂到上下文悬停卡片的「查看提示词 ›」入口，或控制台
 * 「调用明细」的行点击回调上；弹窗根节点在创建时即挂载（destroy 时移除）。
 */
export function createPromptInspectorModal(
  options: PromptInspectorOptions = {},
): PromptInspectorHandle {
  const doc: Document =
    options.doc ?? (globalThis as unknown as { document: Document }).document;
  const win: Window | undefined =
    options.win ?? (globalThis as unknown as { window?: Window }).window;
  const client = options.client;
  const onClose = typeof options.onClose === 'function' ? options.onClose : () => {};

  /* ---------------- 本地状态 ---------------- */
  let disposed = false;
  let opened = false;
  let loading = false;
  let errorText = '';
  let data: AcpPromptsResponse | null = null;
  let targetSessionId = '';
  let targetChatKey = '';
  let focusTurnNumber = 0;
  let searchText = '';
  let onlyMatched = false;
  /** 轮次排列方向：默认倒序（最新在前），点击排序按钮在正序 / 倒序之间切换。 */
  let sortOrder: 'desc' | 'asc' = 'desc';
  let maximized = false;
  let docked = false;
  let currentWidth = 0;
  let currentHeight = 0;
  let currentLeft = 0;
  let currentTop = 0;
  let hasPosition = false;
  let savedWidth = 0;
  let savedHeight = 0;
  let savedLeft = 0;
  let savedTop = 0;
  let dockTop = 0;
  let hasDockTop = false;
  let requestSeq = 0;
  let resizing = false;
  let dragging = false;
  let dockDragged = false;
  const openIds = new Set<string>();
  const collapsedTurns = new Set<number>();
  const collapsedLanes = new Set<string>();
  const copyTimers = new Set<ReturnType<typeof setTimeout>>();

  /* ---------------- 根节点骨架 ---------------- */
  const backdrop = createNode(doc, 'div', 'agy-pi-backdrop agy-hidden');
  backdrop.id = PROMPT_INSPECTOR_BACKDROP_ID;
  backdrop.dataset.open = 'false';
  backdrop.dataset.docked = 'false';

  const modal = createNode(doc, 'div', 'agy-pi-modal');
  modal.id = PROMPT_INSPECTOR_MODAL_ID;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'false');
  modal.setAttribute('aria-label', PROMPT_INSPECTOR_TITLE);
  modal.dataset.open = 'false';
  modal.dataset.maximized = 'false';
  modal.dataset.docked = 'false';

  const dockTab = createButton(doc, 'agy-pi-dock agy-hidden', '');
  dockTab.id = PROMPT_INSPECTOR_DOCK_ID;
  dockTab.dataset.agyAction = 'undock';
  dockTab.dataset.open = 'false';
  dockTab.title = PROMPT_INSPECTOR_UNDOCK_TOOLTIP;
  dockTab.setAttribute('aria-label', PROMPT_INSPECTOR_UNDOCK_TOOLTIP);
  const dockArrow = createNode(doc, 'span', 'agy-pi-dock-arrow', '‹');
  const dockLabel = createNode(doc, 'span', 'agy-pi-dock-label', PROMPT_INSPECTOR_DOCK_TAB_LABEL);
  const dockBadge = createNode(doc, 'span', 'agy-pi-dock-badge agy-hidden', '');
  dockTab.append(dockArrow, dockLabel, dockBadge);

  /* ---------------- 标题栏 ---------------- */
  const head = createNode(doc, 'div', 'agy-pi-head');
  const titleWrap = createNode(doc, 'div', 'agy-pi-title-wrap');
  const title = createNode(doc, 'span', 'agy-pi-title', PROMPT_INSPECTOR_TITLE);
  const modelPill = createNode(doc, 'span', 'agy-pi-model-pill', '--');
  const sessionLabel = createNode(doc, 'span', 'agy-pi-session', '');
  titleWrap.append(title, modelPill, sessionLabel);

  const actions = createNode(doc, 'div', 'agy-pi-actions');
  // 排序切换按钮：默认「最新在前」（倒序），点击在正序 / 倒序之间往返切换。
  const sortButton = createButton(
    doc,
    'agy-pi-btn agy-pi-sort-btn',
    PROMPT_INSPECTOR_SORT_DESC_TEXT,
  );
  sortButton.dataset.agyAction = 'toggle-sort';
  sortButton.dataset.sort = 'desc';
  sortButton.title = PROMPT_INSPECTOR_SORT_DESC_TOOLTIP;
  sortButton.setAttribute('aria-label', PROMPT_INSPECTOR_SORT_DESC_TOOLTIP);
  const expandAllButton = createButton(doc, 'agy-pi-btn', PROMPT_INSPECTOR_EXPAND_ALL_TEXT);
  expandAllButton.dataset.agyAction = 'expand-all';
  expandAllButton.title = PROMPT_INSPECTOR_EXPAND_ALL_TEXT;
  const collapseAllButton = createButton(
    doc,
    'agy-pi-btn',
    PROMPT_INSPECTOR_COLLAPSE_ALL_TEXT,
  );
  collapseAllButton.dataset.agyAction = 'collapse-all';
  collapseAllButton.title = PROMPT_INSPECTOR_COLLAPSE_ALL_TEXT;
  const refreshButton = createButton(doc, 'agy-pi-btn', PROMPT_INSPECTOR_REFRESH_TEXT);
  refreshButton.dataset.agyAction = 'refresh';
  refreshButton.title = PROMPT_INSPECTOR_REFRESH_TEXT;
  const dockButton = createButton(doc, 'agy-pi-btn agy-pi-dock-btn', '');
  dockButton.dataset.agyAction = 'dock';
  dockButton.title = PROMPT_INSPECTOR_DOCK_TOOLTIP;
  dockButton.setAttribute('aria-label', PROMPT_INSPECTOR_DOCK_TOOLTIP);
  // 收边按钮纯图标化：圆角矩形边框 + 内部实心竖条，全部由 style.css 绘制。
  const dockGlyph = createNode(doc, 'span', 'agy-dock-glyph');
  dockGlyph.setAttribute('aria-hidden', 'true');
  dockGlyph.append(createNode(doc, 'span', 'agy-dock-glyph-bar'));
  dockButton.append(dockGlyph);
  const maxButton = createButton(
    doc,
    'agy-pi-btn agy-pi-max-btn',
    PROMPT_INSPECTOR_MAXIMIZE_TEXT,
  );
  maxButton.dataset.agyAction = 'toggle-maximize';
  maxButton.dataset.state = 'normal';
  maxButton.title = PROMPT_INSPECTOR_MAXIMIZE_TOOLTIP;
  const closeButton = createButton(
    doc,
    'agy-pi-btn agy-pi-close',
    PROMPT_INSPECTOR_CLOSE_TEXT,
  );
  closeButton.dataset.agyAction = 'close';
  closeButton.title = PROMPT_INSPECTOR_CLOSE_TOOLTIP;
  closeButton.setAttribute('aria-label', PROMPT_INSPECTOR_CLOSE_TOOLTIP);
  actions.append(
    sortButton,
    expandAllButton,
    collapseAllButton,
    refreshButton,
    dockButton,
    maxButton,
    closeButton,
  );
  head.append(titleWrap, actions);

  /* ---------------- 工具栏（统计 + 搜索） ---------------- */
  const subBar = createNode(doc, 'div', 'agy-pi-subbar');
  const statsRow = createNode(doc, 'div', 'agy-pi-stats');
  const contextText = createNode(doc, 'span', 'agy-pi-stat agy-pi-stat-context', '');
  const countText = createNode(doc, 'span', 'agy-pi-stat agy-pi-stat-count', '');
  const savedText = createNode(doc, 'span', 'agy-pi-stat agy-pi-stat-saved', '');
  savedText.dataset.visible = 'false';
  statsRow.append(contextText, countText, savedText);

  const searchRow = createNode(doc, 'div', 'agy-pi-search-row');
  const searchInput = createNode(doc, 'input', 'agy-pi-search');
  searchInput.type = 'text';
  searchInput.setAttribute('placeholder', PROMPT_INSPECTOR_SEARCH_PLACEHOLDER);
  searchInput.setAttribute('aria-label', PROMPT_INSPECTOR_SEARCH_PLACEHOLDER);
  searchInput.value = '';
  const onlyMatchedLabel = createNode(doc, 'label', 'agy-pi-only-matched');
  const onlyMatchedInput = createNode(doc, 'input', 'agy-pi-only-matched-input');
  onlyMatchedInput.type = 'checkbox';
  const onlyMatchedText = createNode(
    doc,
    'span',
    'agy-pi-only-matched-text',
    PROMPT_INSPECTOR_ONLY_MATCHED_TEXT,
  );
  onlyMatchedLabel.append(onlyMatchedInput, onlyMatchedText);
  searchRow.append(searchInput, onlyMatchedLabel);
  subBar.append(statsRow, searchRow);

  /* ---------------- 内容滚动区 ---------------- */
  const body = createNode(doc, 'div', 'agy-pi-body');

  /* ---------------- 三个缩放手柄 ---------------- */
  const resizeE = createNode(doc, 'div', 'agy-pi-resize-e');
  resizeE.dataset.agyAction = 'resize-e';
  const resizeS = createNode(doc, 'div', 'agy-pi-resize-s');
  resizeS.dataset.agyAction = 'resize-s';
  const resizeSE = createNode(doc, 'div', 'agy-pi-resize-se');
  resizeSE.dataset.agyAction = 'resize-se';

  modal.append(head, subBar, body, resizeE, resizeS, resizeSE);
  backdrop.append(modal, dockTab);

  if (doc?.body) {
    try {
      doc.body.append(backdrop);
    } catch {
      // 挂载失败时由调用方自行 append root。
    }
  }

  /* ---------------- 视口与尺寸计算 ---------------- */

  const readViewport = (): { width: number; height: number } => {
    const rawWin = win as unknown as
      | { innerWidth?: number; innerHeight?: number }
      | undefined;
    const width = Number(rawWin?.innerWidth);
    const height = Number(rawWin?.innerHeight);
    return {
      width: Number.isFinite(width) && width > 0 ? width : 1280,
      height: Number.isFinite(height) && height > 0 ? height : 720,
    };
  };

  /**
   * 把窗口尺寸夹取到视口可用范围内。
   *
   * 最小保护尺寸同样要随视口收敛：横屏 844x390 等矮视口下，
   * `Math.max(MIN_HEIGHT, 可用高度)` 会强行撑破屏幕，因此这里先把
   * 最小值收敛到可用高度内，再用它做下界夹取。
   */
  const clampSize = (
    width: number,
    height: number,
  ): { width: number; height: number } => {
    const view = readViewport();
    const availWidth = Math.max(240, view.width - PROMPT_INSPECTOR_VIEWPORT_GUTTER * 2);
    const availHeight = Math.max(220, view.height - PROMPT_INSPECTOR_VIEWPORT_GUTTER * 2);
    const effectiveMinWidth = Math.min(PROMPT_INSPECTOR_MIN_WIDTH, availWidth);
    const effectiveMinHeight = Math.min(PROMPT_INSPECTOR_MIN_HEIGHT, availHeight);
    const wantWidth = Number.isFinite(width)
      ? Math.round(width)
      : PROMPT_INSPECTOR_DEFAULT_WIDTH;
    const wantHeight = Number.isFinite(height)
      ? Math.round(height)
      : PROMPT_INSPECTOR_DEFAULT_HEIGHT;
    return {
      width: Math.min(availWidth, Math.max(effectiveMinWidth, wantWidth)),
      height: Math.min(availHeight, Math.max(effectiveMinHeight, wantHeight)),
    };
  };

  /**
   * 把弹窗位置夹取到视口内：窗口四边始终完整可见，绝不只剩一条可见窄带。
   *
   * - 起始边界固定为视口安全留白；
   * - 终止边界 = 视口尺寸 - 窗口尺寸 - 安全留白；
   * - 窗口大于视口时终止边界退化为起始边界，标题栏依旧停在可抓取的位置。
   */
  const clampPosition = (
    left: number,
    top: number,
    width: number,
    height: number,
  ): { left: number; top: number } => {
    const view = readViewport();
    const gutter = PROMPT_INSPECTOR_VIEWPORT_GUTTER;
    const minLeft = gutter;
    const maxLeft = Math.max(minLeft, view.width - width - gutter);
    const minTop = gutter;
    const maxTop = Math.max(minTop, view.height - height - gutter);
    return {
      left: Math.min(maxLeft, Math.max(minLeft, Math.round(left))),
      top: Math.min(maxTop, Math.max(minTop, Math.round(top))),
    };
  };

  /** 写入位置（只写 left / top，绝不触碰 width / height 等尺寸属性）。 */
  const writePosition = (left: number, top: number): void => {
    currentLeft = left;
    currentTop = top;
    hasPosition = true;
    modal.style.left = left + 'px';
    modal.style.top = top + 'px';
  };

  const applySize = (width: number, height: number): void => {
    const next = clampSize(width, height);
    currentWidth = next.width;
    currentHeight = next.height;
    modal.style.width = next.width + 'px';
    modal.style.height = next.height + 'px';
    // 放大后若窗口边缘越出视口，立即按新尺寸重新夹取位置，
    // 保证缩放手柄与标题栏始终留在可点击区域内。
    if (hasPosition) {
      const clamped = clampPosition(
        currentLeft,
        currentTop,
        next.width,
        next.height,
      );
      writePosition(clamped.left, clamped.top);
    }
  };

  const applyPosition = (left: number, top: number): void => {
    const size = measureSize();
    const next = clampPosition(left, top, size.width, size.height);
    writePosition(next.left, next.top);
  };

  const ensureInitialPosition = (): void => {
    if (maximized) return;
    const view = readViewport();
    const size = clampSize(
      currentWidth > 0 ? currentWidth : Math.min(PROMPT_INSPECTOR_DEFAULT_WIDTH, view.width * 0.92),
      currentHeight > 0 ? currentHeight : Math.min(PROMPT_INSPECTOR_DEFAULT_HEIGHT, view.height * 0.84),
    );
    if (!hasPosition) {
      const left = Math.max(
        PROMPT_INSPECTOR_VIEWPORT_GUTTER,
        Math.round((view.width - size.width) / 2),
      );
      const top = Math.max(
        PROMPT_INSPECTOR_VIEWPORT_GUTTER,
        Math.round((view.height - size.height) / 2),
      );
      applyPosition(left, top);
      return;
    }
    applyPosition(currentLeft, currentTop);
  };

  /**
   * 纵向拖动收边标签：只写 top，绝不覆写 bottom / left / height。
   *
   * 使用函数声明而非 const 箭头函数：`dock()` 与标签拖动都要在模块装配
   * 完成后才调用它，避免与 `readViewport` 形成初始化期的循环依赖。
   */
  function applyDockTop(top: number): void {
    const view = readViewport();
    const minTop = 48;
    const maxTop = Math.max(minTop, view.height - 120);
    dockTop = Math.min(maxTop, Math.max(minTop, Math.round(top)));
    hasDockTop = true;
    dockTab.style.top = dockTop + 'px';
  }

  const measureSize = (): { width: number; height: number } => {
    if (currentWidth > 0 && currentHeight > 0) {
      return { width: currentWidth, height: currentHeight };
    }
    try {
      const candidate = modal as unknown as {
        getBoundingClientRect?: () => { width?: number; height?: number };
      };
      if (typeof candidate.getBoundingClientRect === 'function') {
        const rect = candidate.getBoundingClientRect();
        const width = Number(rect?.width);
        const height = Number(rect?.height);
        if (
          Number.isFinite(width) &&
          width > 0 &&
          Number.isFinite(height) &&
          height > 0
        ) {
          return { width, height };
        }
      }
    } catch {
      // 非浏览器布局环境：直接回落默认尺寸。
    }
    const view = readViewport();
    return {
      width: Math.min(PROMPT_INSPECTOR_DEFAULT_WIDTH, view.width * 0.92),
      height: Math.min(PROMPT_INSPECTOR_DEFAULT_HEIGHT, view.height * 0.84),
    };
  };

  /* ---------------- 拖拽缩放（pointerdown + setPointerCapture） ---------------- */

  const startResize = (mode: 'e' | 's' | 'se', event: any): void => {
    if (disposed || maximized || resizing) return;
    const startX = Number(event?.clientX) || 0;
    const startY = Number(event?.clientY) || 0;
    const base = measureSize();
    const handleTarget = event?.currentTarget as EventTargetLike | null;
    resizing = true;
    try {
      event?.preventDefault?.();
    } catch {
      // 无 preventDefault 的合成事件：忽略即可。
    }
    try {
      const handle = handleTarget as { setPointerCapture?: (id: any) => void } | null;
      if (handle && typeof handle.setPointerCapture === 'function') {
        handle.setPointerCapture(event?.pointerId);
      }
    } catch {
      // 指针捕获不被支持：退化为普通移动监听。
    }

    const onMove = (moveEvent: any): void => {
      if (!resizing) return;
      const dx = (Number(moveEvent?.clientX) || 0) - startX;
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      applySize(
        mode === 's' ? base.width : base.width + dx,
        mode === 'e' ? base.height : base.height + dy,
      );
    };

    const finish = (upEvent: any): void => {
      resizing = false;
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
      try {
        const handle = handleTarget as {
          releasePointerCapture?: (id: any) => void;
        } | null;
        if (handle && typeof handle.releasePointerCapture === 'function') {
          handle.releasePointerCapture(upEvent?.pointerId);
        }
      } catch {
        // 释放指针捕获失败绝不影响后续拖拽。
      }
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  };

  attach(resizeE as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('e', event);
  });
  attach(resizeS as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('s', event);
  });
  attach(resizeSE as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startResize('se', event);
  });

  /* ---------------- 标题栏拖动移动 ---------------- */

  const startDrag = (event: any): void => {
    if (disposed || maximized || resizing || dragging || docked) return;
    if (typeof event?.button === 'number' && event.button !== 0) return;
    const rawTarget = event?.target as { closest?: (sel: string) => unknown } | null;
    if (rawTarget && typeof rawTarget.closest === 'function') {
      if (rawTarget.closest('button, input, select, textarea, a, .agy-pi-actions')) return;
    }
    ensureInitialPosition();
    const startX = Number(event?.clientX) || 0;
    const startY = Number(event?.clientY) || 0;
    const baseLeft = currentLeft;
    const baseTop = currentTop;
    const handleTarget = head as unknown as EventTargetLike;
    dragging = true;
    modal.classList.add('is-dragging');
    try {
      event?.preventDefault?.();
    } catch {
      // 无 preventDefault 的合成事件忽略即可。
    }
    try {
      const handle = handleTarget as { setPointerCapture?: (id: any) => void };
      if (typeof handle.setPointerCapture === 'function') {
        handle.setPointerCapture(event?.pointerId);
      }
    } catch {
      // 不支持指针捕获时退化为全局移动监听。
    }

    const onMove = (moveEvent: any): void => {
      if (!dragging) return;
      const dx = (Number(moveEvent?.clientX) || 0) - startX;
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      applyPosition(baseLeft + dx, baseTop + dy);
    };

    const finish = (upEvent: any): void => {
      dragging = false;
      modal.classList.remove('is-dragging');
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
      try {
        const handle = handleTarget as { releasePointerCapture?: (id: any) => void };
        if (typeof handle.releasePointerCapture === 'function') {
          handle.releasePointerCapture(upEvent?.pointerId);
        }
      } catch {
        // 释放捕获失败不影响后续交互。
      }
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  };

  attach(head as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    startDrag(event);
  });

  /* ---------------- 边缘标签纵向拖动 ---------------- */

  attach(dockTab as unknown as EventTargetLike, 'pointerdown', (event: any) => {
    if (disposed || !docked) return;
    if (typeof event?.button === 'number' && event.button !== 0) return;
    const startY = Number(event?.clientY) || 0;
    const view = readViewport();
    const baseTop = hasDockTop ? dockTop : Math.round(view.height * 0.32);
    let moved = false;
    dockDragged = false;
    const handleTarget = dockTab as unknown as EventTargetLike;

    const onMove = (moveEvent: any): void => {
      const dy = (Number(moveEvent?.clientY) || 0) - startY;
      if (!moved && Math.abs(dy) < 5) return;
      moved = true;
      dockDragged = true;
      applyDockTop(baseTop + dy);
    };

    const finish = (): void => {
      detach(doc as unknown as EventTargetLike, 'pointermove', onMove);
      detach(doc as unknown as EventTargetLike, 'pointerup', finish);
      detach(doc as unknown as EventTargetLike, 'pointercancel', finish);
      detach(handleTarget, 'pointermove', onMove);
      detach(handleTarget, 'pointerup', finish);
      detach(handleTarget, 'pointercancel', finish);
    };

    attach(doc as unknown as EventTargetLike, 'pointermove', onMove);
    attach(doc as unknown as EventTargetLike, 'pointerup', finish);
    attach(doc as unknown as EventTargetLike, 'pointercancel', finish);
    attach(handleTarget, 'pointermove', onMove);
    attach(handleTarget, 'pointerup', finish);
    attach(handleTarget, 'pointercancel', finish);
  });

  /* ---------------- 边缘收起 / 展开 ---------------- */

  /**
   * 收边标签首次落位的明确 `top` 像素值。
   *
   * 酒馆手机端 `html` 高度会退化为 0，CSS 里的视口百分比一旦退化，
   * 两枚收边标签就会全部挤到同一个纵坐标而重叠。因此首次收边时
   * 直接按视口高度算出明确像素值，排在用量控制台标签之前且互不重叠。
   */
  const resolveDockTop = (view: { height: number }): number => {
    return Math.max(16, Math.round(view.height * 0.28));
  };

  const dock = (): void => {
    if (disposed || !opened || docked) return;
    docked = true;
    modal.classList.add('agy-hidden');
    modal.dataset.docked = 'true';
    backdrop.dataset.docked = 'true';
    dockTab.classList.remove('agy-hidden');
    dockTab.dataset.open = 'true';
    // 首次收边即写入明确像素值：绝不听任 % 在退化包含块里算成 0。
    if (!hasDockTop) {
      applyDockTop(resolveDockTop(readViewport()));
      return;
    }
    dockTab.style.top = dockTop + 'px';
  };

  const undock = (): void => {
    if (disposed || !opened || !docked) return;
    docked = false;
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.docked = 'false';
    backdrop.dataset.docked = 'false';
    if (!maximized) ensureInitialPosition();
  };

  /* ---------------- 最大化 / 还原 ---------------- */

  const toggleMaximize = (): void => {
    if (disposed) return;
    if (maximized) {
      maximized = false;
      modal.classList.remove('is-maximized');
      modal.dataset.maximized = 'false';
      maxButton.textContent = PROMPT_INSPECTOR_MAXIMIZE_TEXT;
      maxButton.title = PROMPT_INSPECTOR_MAXIMIZE_TOOLTIP;
      maxButton.dataset.state = 'normal';
      if (savedWidth > 0 && savedHeight > 0) {
        applySize(savedWidth, savedHeight);
      } else {
        currentWidth = 0;
        currentHeight = 0;
        modal.style.width = '';
        modal.style.height = '';
      }
      if (hasPosition) {
        applyPosition(savedLeft, savedTop);
      } else {
        ensureInitialPosition();
      }
      return;
    }
    ensureInitialPosition();
    const base = measureSize();
    savedWidth = base.width;
    savedHeight = base.height;
    savedLeft = currentLeft;
    savedTop = currentTop;
    maximized = true;
    modal.classList.add('is-maximized');
    modal.dataset.maximized = 'true';
    maxButton.textContent = PROMPT_INSPECTOR_RESTORE_TEXT;
    maxButton.title = PROMPT_INSPECTOR_RESTORE_TOOLTIP;
    maxButton.dataset.state = 'maximized';
    modal.style.left = PROMPT_INSPECTOR_VIEWPORT_GUTTER + 'px';
    modal.style.top = PROMPT_INSPECTOR_VIEWPORT_GUTTER + 'px';
    const view = readViewport();
    applySize(
      view.width - PROMPT_INSPECTOR_VIEWPORT_GUTTER * 2,
      view.height - PROMPT_INSPECTOR_VIEWPORT_GUTTER * 2,
    );
  };

  /* ---------------- 条目构建 ---------------- */

  const toSentItem = (segment: AcpPromptSegment): InspectorItem => ({
    id: String(segment.id ?? ''),
    label: ACP_PROMPT_ROLE_LABELS[segment.role] ?? '提示',
    roleKey: String(segment.role ?? 'notice'),
    tokens: Math.max(0, Math.trunc(Number(segment.tokens) || 0)),
    content: String(segment.content ?? ''),
  });

  const toBlockItem = (
    block: { id: string; tokens: number; content: string },
    label: string,
    roleKey: string,
    fallbackId: string,
  ): InspectorItem => ({
    id: block.id || fallbackId,
    label,
    roleKey,
    tokens: Math.max(0, Math.trunc(Number(block.tokens) || 0)),
    content: String(block.content ?? ''),
  });

  const normalizeQuery = (): string => String(searchText ?? '').trim().toLowerCase();

  const itemMatches = (item: InspectorItem, query: string): boolean => {
    if (!query) return false;
    if (item.content.toLowerCase().includes(query)) return true;
    if (item.label.toLowerCase().includes(query)) return true;
    return item.roleKey.toLowerCase().includes(query);
  };

  const collectVisibleTurns = (): VisibleTurn[] => {
    const query = normalizeQuery();
    const filtering = onlyMatched && query.length > 0;
    const source = Array.isArray(data?.turns) ? data!.turns : [];
    const visible: VisibleTurn[] = [];
    for (const turn of source) {
      const segments = Array.isArray(turn.sentSegments) ? turn.sentSegments : [];
      const sentItems = segments.map((segment) => toSentItem(segment));
      const replyItems: InspectorItem[] = [];
      if (turn.thought && String(turn.thought.content ?? '')) {
        replyItems.push(
          toBlockItem(
            turn.thought,
            PROMPT_INSPECTOR_THOUGHT_LABEL,
            'thought',
            'turn-' + turn.turnNumber + '-thought',
          ),
        );
      }
      if (turn.reply && String(turn.reply.content ?? '')) {
        replyItems.push(
          toBlockItem(
            turn.reply,
            PROMPT_INSPECTOR_REPLY_LABEL,
            'reply',
            'turn-' + turn.turnNumber + '-reply',
          ),
        );
      }
      const sent = filtering
        ? sentItems.filter((item) => itemMatches(item, query))
        : sentItems;
      const reply = filtering
        ? replyItems.filter((item) => itemMatches(item, query))
        : replyItems;
      if (filtering && sent.length === 0 && reply.length === 0) continue;
      visible.push({ turn, sent, reply });
    }
    // 默认倒序（最新在前）：排序只影响渲染顺序，绝不改动轮次号与折叠状态。
    visible.sort((a, b) =>
      sortOrder === 'desc'
        ? b.turn.turnNumber - a.turn.turnNumber
        : a.turn.turnNumber - b.turn.turnNumber,
    );
    return visible;
  };

  /** 同步排序按钮的文案 / tooltip / dataset（与 sortOrder 严格一一对应）。 */
  const paintSortButton = (): void => {
    const desc = sortOrder === 'desc';
    sortButton.textContent = desc
      ? PROMPT_INSPECTOR_SORT_DESC_TEXT
      : PROMPT_INSPECTOR_SORT_ASC_TEXT;
    sortButton.title = desc
      ? PROMPT_INSPECTOR_SORT_DESC_TOOLTIP
      : PROMPT_INSPECTOR_SORT_ASC_TOOLTIP;
    sortButton.setAttribute(
      'aria-label',
      desc ? PROMPT_INSPECTOR_SORT_DESC_TOOLTIP : PROMPT_INSPECTOR_SORT_ASC_TOOLTIP,
    );
    sortButton.dataset.sort = desc ? 'desc' : 'asc';
  };

  /* ---------------- 单个条目渲染 ---------------- */

  const buildItem = (item: InspectorItem, query: string): HTMLElement => {
    const isOpen = openIds.has(item.id);
    const hit = itemMatches(item, query);
    const card = createNode(doc, 'div', 'agy-pi-item');
    card.dataset.itemId = item.id;
    card.dataset.role = item.roleKey;
    card.dataset.open = isOpen ? 'true' : 'false';
    if (hit) card.dataset.hit = 'true';

    const itemHead = createNode(doc, 'div', 'agy-pi-item-head');
    const left = createNode(doc, 'div', 'agy-pi-item-left');
    const roleBadge = createNode(doc, 'span', 'agy-pi-role', item.label);
    roleBadge.dataset.role = item.roleKey;
    const preview = createNode(
      doc,
      'span',
      'agy-pi-preview',
      formatPreviewSnippet(item.content),
    );
    preview.title = '展开后可查看完整原文';
    left.append(roleBadge, preview);

    const right = createNode(doc, 'div', 'agy-pi-item-right');
    if (hit) {
      right.append(createNode(doc, 'span', 'agy-pi-hit', PROMPT_INSPECTOR_HIT_TEXT));
    }
    right.append(
      createNode(doc, 'span', 'agy-pi-tokens', formatPromptTokens(item.tokens) + ' toks'),
    );

    const copyButton = createButton(doc, 'agy-pi-copy', PROMPT_INSPECTOR_COPY_TEXT);
    copyButton.dataset.agyAction = 'copy-item';
    copyButton.dataset.copied = 'false';
    copyButton.title = PROMPT_INSPECTOR_COPY_TEXT;
    attach(copyButton as unknown as EventTargetLike, 'click', (event: any) => {
      try {
        event?.preventDefault?.();
        event?.stopPropagation?.();
      } catch {
        // 合成事件缺少这些方法时忽略。
      }
      // 红线：同步栈内立刻发起复制（真实浏览器里 execCommand 必须保留手势）。
      const attempt = writeClipboard(item.content, doc);
      let flashTimer: ReturnType<typeof setTimeout> | null = null;
      /** 按**真实**写入结果切换按钮文案：false 时绝不谎报「已复制」。 */
      const flash = (ok: boolean): void => {
        if (flashTimer !== null) clearTimeout(flashTimer);
        copyButton.textContent = ok
          ? PROMPT_INSPECTOR_COPIED_TEXT
          : PROMPT_INSPECTOR_COPY_FAILED_TEXT;
        copyButton.dataset.copied = ok ? 'true' : 'false';
        // 失败态额外给出可读 tooltip，引导用户展开原文手动选中。
        copyButton.title = ok
          ? PROMPT_INSPECTOR_COPIED_TEXT
          : PROMPT_INSPECTOR_COPY_FAILED_TOOLTIP;
        flashTimer = setTimeout(() => {
          if (flashTimer !== null) copyTimers.delete(flashTimer);
          flashTimer = null;
          copyButton.textContent = PROMPT_INSPECTOR_COPY_TEXT;
          copyButton.dataset.copied = 'false';
          copyButton.title = PROMPT_INSPECTOR_COPY_TEXT;
        }, ok ? PROMPT_INSPECTOR_COPY_FLASH_MS : PROMPT_INSPECTOR_COPY_FAILED_FLASH_MS);
        copyTimers.add(flashTimer);
      };
      // 第一帧先按同步结果落一版反馈（局域网 execCommand 当场可知）；
      // 真正的 Promise 落定后再校正一次——被拒时一定会翻成「复制失败」。
      flash(attempt.immediate);
      void attempt.result.then(flash, () => flash(false));
    });

    const chevron = createNode(
      doc,
      'span',
      'agy-pi-chevron' + (isOpen ? ' is-open' : ''),
      isOpen ? '▾' : '▸',
    );
    right.append(copyButton, chevron);
    itemHead.append(left, right);
    card.append(itemHead);

    if (isOpen) {
      // 红线：正文只能用 textContent 逐字写入，绝不 innerHTML、绝不剥离标签。
      const pre = createNode(doc, 'pre', 'agy-pi-raw');
      pre.textContent = item.content;
      card.append(pre);
    }

    attach(itemHead as unknown as EventTargetLike, 'click', () => {
      if (openIds.has(item.id)) openIds.delete(item.id);
      else openIds.add(item.id);
      render();
    });

    return card;
  };

  /* ---------------- 分区（泳道）渲染 ---------------- */

  const buildLane = (
    turnNumber: number,
    kind: 'send' | 'reply',
    titleText: string,
    tokensText: string,
    items: InspectorItem[],
    query: string,
  ): HTMLElement => {
    const laneKey = turnNumber + ':' + kind;
    const laneCollapsed = collapsedLanes.has(laneKey);
    const lane = createNode(doc, 'section', 'agy-pi-lane agy-pi-lane-' + kind);
    lane.dataset.lane = kind;
    lane.dataset.collapsed = laneCollapsed ? 'true' : 'false';
    const laneHead = createNode(doc, 'div', 'agy-pi-lane-head');
    laneHead.title = laneCollapsed ? '点击展开该分区' : '点击折叠该分区';
    const laneMeta = createNode(doc, 'span', 'agy-pi-lane-meta');
    laneMeta.append(
      createNode(doc, 'span', 'agy-pi-lane-count', items.length + ' 段'),
      createNode(doc, 'span', 'agy-pi-lane-tokens', tokensText),
      createNode(
        doc,
        'span',
        'agy-pi-chevron' + (laneCollapsed ? '' : ' is-open'),
        laneCollapsed ? '▸' : '▾',
      ),
    );
    laneHead.append(
      createNode(doc, 'span', 'agy-pi-lane-title', titleText),
      laneMeta,
    );
    attach(laneHead as unknown as EventTargetLike, 'click', () => {
      if (collapsedLanes.has(laneKey)) collapsedLanes.delete(laneKey);
      else collapsedLanes.add(laneKey);
      render();
    });
    lane.append(laneHead);
    if (!laneCollapsed) {
      for (const item of items) lane.append(buildItem(item, query));
    }
    return lane;
  };

  /* ---------------- 单轮渲染 ---------------- */

  const buildTurn = (visible: VisibleTurn, query: string): HTMLElement => {
    const turn = visible.turn;
    const collapsed = collapsedTurns.has(turn.turnNumber);
    const group = createNode(doc, 'section', 'agy-pi-turn');
    group.dataset.turnNumber = String(turn.turnNumber);
    group.dataset.collapsed = collapsed ? 'true' : 'false';
    if (focusTurnNumber > 0 && focusTurnNumber === turn.turnNumber) {
      group.classList.add('is-focus');
    }

    const turnHead = createNode(doc, 'div', 'agy-pi-turn-head');
    const turnLeft = createNode(doc, 'div', 'agy-pi-turn-left');
    const modeBadge = createNode(
      doc,
      'span',
      'agy-pi-mode-badge',
      turn.mode === 'incremental' ? '增量' : '全量',
    );
    modeBadge.dataset.mode = turn.mode === 'incremental' ? 'incremental' : 'full';
    turnLeft.append(
      createNode(doc, 'span', 'agy-pi-turn-title', '第 ' + turn.turnNumber + ' 轮'),
      modeBadge,
      createNode(doc, 'span', 'agy-pi-turn-tokens', formatTurnTokenSummary(turn)),
    );

    const turnRight = createNode(doc, 'div', 'agy-pi-turn-right');
    // 「输入」展示的是**总输入**（新增未命中 + 缓存读取），与统计栏上下文占用口径自洽。
    const totalInput = formatTurnTotalInputTokens(turn);
    const inputTooltip = formatTurnInputTooltip(turn);
    const inputNode = createNode(
      doc,
      'span',
      'agy-pi-turn-meta agy-pi-turn-input',
      '输入 ' + (totalInput > 0 ? formatPromptTokens(totalInput) : '--'),
    );
    // 悬停给出「总输入 / 新增未命中 / 缓存读取」三段明细；无数据时不挂空洞 tooltip。
    if (inputTooltip) {
      inputNode.title = inputTooltip;
      inputNode.setAttribute('aria-label', inputTooltip);
    }
    inputNode.dataset.total = String(totalInput);
    turnRight.append(inputNode);
    const cacheNode = createNode(
      doc,
      'span',
      'agy-pi-turn-meta agy-pi-turn-cache',
      '缓存 ' + formatTurnCachePercent(turn),
    );
    cacheNode.dataset.hot = Number(turn.cacheReadTokens) > 0 ? 'true' : 'false';
    if (inputTooltip) {
      cacheNode.title = inputTooltip;
      cacheNode.setAttribute('aria-label', inputTooltip);
    }
    turnRight.append(cacheNode);
    const outputTokens = Number(turn.outputTokens);
    turnRight.append(
      createNode(
        doc,
        'span',
        'agy-pi-turn-meta',
        '输出 ' +
          (Number.isFinite(outputTokens) && outputTokens > 0
            ? formatPromptTokens(outputTokens)
            : '--'),
      ),
    );
    turnRight.append(
      createNode(doc, 'span', 'agy-pi-turn-time', formatTurnClock(turn.timestamp)),
      createNode(
        doc,
        'span',
        'agy-pi-chevron' + (collapsed ? '' : ' is-open'),
        collapsed ? '▸' : '▾',
      ),
    );
    turnHead.append(turnLeft, turnRight);
    group.append(turnHead);

    attach(turnHead as unknown as EventTargetLike, 'click', () => {
      if (collapsedTurns.has(turn.turnNumber)) collapsedTurns.delete(turn.turnNumber);
      else collapsedTurns.add(turn.turnNumber);
      render();
    });

    if (collapsed) return group;

    const turnBody = createNode(doc, 'div', 'agy-pi-turn-body');
    if (visible.sent.length > 0) {
      let sentSum = 0;
      for (const item of visible.sent) sentSum += item.tokens;
      turnBody.append(
        buildLane(
          turn.turnNumber,
          'send',
          PROMPT_INSPECTOR_SEND_LANE_TITLE,
          '~' + formatPromptTokens(turn.sentTokens || sentSum) + ' toks',
          visible.sent,
          query,
        ),
      );
    }
    if (visible.reply.length > 0) {
      let replySum = 0;
      for (const item of visible.reply) replySum += item.tokens;
      const declared = Number(turn.outputTokens);
      const replyTotal =
        Number.isFinite(declared) && declared > 0 ? declared : replySum;
      turnBody.append(
        buildLane(
          turn.turnNumber,
          'reply',
          PROMPT_INSPECTOR_REPLY_LANE_TITLE,
          formatPromptTokens(replyTotal) + ' toks',
          visible.reply,
          query,
        ),
      );
    }
    group.append(turnBody);
    return group;
  };

  /* ---------------- 统计行 ---------------- */

  const renderStats = (visible: VisibleTurn[]): void => {
    const used = Number(data?.contextUsedTokens);
    contextText.textContent =
      '上下文 ' +
      (Number.isFinite(used) && used > 0 ? formatPromptTokens(used) : '--') +
      ' toks';

    let segmentCount = 0;
    for (const entry of visible) segmentCount += entry.sent.length + entry.reply.length;
    countText.textContent = visible.length + ' 轮 · ' + segmentCount + ' 段';

    const saved = Number(data?.totalSavedTokens);
    if (Number.isFinite(saved) && saved > 0) {
      savedText.textContent = 'Diff 已省 ~' + formatPromptTokens(saved) + ' toks';
      savedText.dataset.visible = 'true';
      savedText.classList.remove('agy-hidden');
    } else {
      savedText.textContent = '';
      savedText.dataset.visible = 'false';
      savedText.classList.add('agy-hidden');
    }

    const model = String(data?.model ?? '').trim();
    modelPill.textContent = model || '--';
    modelPill.title = model;
    const sessionId = String(data?.sessionId ?? targetSessionId ?? '').trim();
    sessionLabel.textContent = sessionId ? sessionId.slice(0, 8) : '';
    sessionLabel.title = sessionId;

    const totalTurns = Array.isArray(data?.turns) ? data!.turns.length : 0;
    if (totalTurns > 0) {
      dockBadge.textContent = String(totalTurns);
      dockBadge.classList.remove('agy-hidden');
    } else {
      dockBadge.textContent = '';
      dockBadge.classList.add('agy-hidden');
    }
  };

  /* ---------------- 总渲染 ---------------- */

  function render(): void {
    if (disposed) return;

    if (loading) {
      renderStats([]);
      body.replaceChildren(
        createNode(doc, 'p', 'agy-pi-state', PROMPT_INSPECTOR_LOADING_TEXT),
      );
      return;
    }
    if (errorText) {
      renderStats([]);
      body.replaceChildren(
        createNode(doc, 'p', 'agy-pi-state agy-pi-state-error', errorText),
      );
      return;
    }
    const turns = Array.isArray(data?.turns) ? data!.turns : [];
    if (turns.length === 0) {
      renderStats([]);
      body.replaceChildren(
        createNode(doc, 'p', 'agy-pi-state', PROMPT_INSPECTOR_EMPTY_TEXT),
      );
      return;
    }

    const visible = collectVisibleTurns();
    renderStats(visible);
    if (visible.length === 0) {
      body.replaceChildren(
        createNode(doc, 'p', 'agy-pi-state', PROMPT_INSPECTOR_NO_MATCH_TEXT),
      );
      return;
    }

    const query = normalizeQuery();
    const nodes: HTMLElement[] = [];
    for (const entry of visible) nodes.push(buildTurn(entry, query));
    body.replaceChildren(...nodes);

    if (focusTurnNumber <= 0) return;
    for (const node of nodes) {
      if (node.dataset.turnNumber !== String(focusTurnNumber)) continue;
      try {
        const scrollable = node as unknown as {
          scrollIntoView?: (options?: unknown) => void;
        };
        if (typeof scrollable.scrollIntoView === 'function') {
          scrollable.scrollIntoView({ block: 'center' });
        }
      } catch {
        // 非浏览器布局环境忽略滚动定位。
      }
      break;
    }
  }

  /* ---------------- 数据加载（纯按需，绝不轮询） ---------------- */

  const reload = async (): Promise<void> => {
    if (disposed) return;
    const seq = ++requestSeq;
    loading = true;
    errorText = '';
    openIds.clear();
    render();
    let response: AcpPromptsResponse | null = null;
    try {
      if (client) {
        response = await client.getAcpPrompts({
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(targetChatKey ? { chatKey: targetChatKey } : {}),
        });
      }
    } catch {
      response = null;
    }
    if (disposed || seq !== requestSeq) return;
    loading = false;
    data = response;
    errorText = !response || response.ok === false ? PROMPT_INSPECTOR_ERROR_TEXT : '';
    render();
  };

  /* ---------------- 工具栏交互 ---------------- */

  attach(expandAllButton as unknown as EventTargetLike, 'click', () => {
    if (disposed) return;
    collapsedTurns.clear();
    collapsedLanes.clear();
    const source = Array.isArray(data?.turns) ? data!.turns : [];
    for (const turn of source) {
      const segments = Array.isArray(turn.sentSegments) ? turn.sentSegments : [];
      for (const segment of segments) openIds.add(String(segment.id ?? ''));
      if (turn.thought && String(turn.thought.content ?? '')) {
        openIds.add(turn.thought.id || 'turn-' + turn.turnNumber + '-thought');
      }
      if (turn.reply && String(turn.reply.content ?? '')) {
        openIds.add(turn.reply.id || 'turn-' + turn.turnNumber + '-reply');
      }
    }
    render();
  });

  attach(collapseAllButton as unknown as EventTargetLike, 'click', () => {
    if (disposed) return;
    openIds.clear();
    const source = Array.isArray(data?.turns) ? data!.turns : [];
    for (const turn of source) collapsedTurns.add(turn.turnNumber);
    render();
  });

  attach(sortButton as unknown as EventTargetLike, 'click', () => {
    if (disposed) return;
    sortOrder = sortOrder === 'desc' ? 'asc' : 'desc';
    paintSortButton();
    render();
  });

  attach(refreshButton as unknown as EventTargetLike, 'click', () => {
    void reload();
  });

  attach(dockButton as unknown as EventTargetLike, 'click', () => {
    dock();
  });

  attach(dockTab as unknown as EventTargetLike, 'click', () => {
    if (dockDragged) {
      dockDragged = false;
      return;
    }
    undock();
  });

  attach(maxButton as unknown as EventTargetLike, 'click', () => {
    toggleMaximize();
  });

  attach(closeButton as unknown as EventTargetLike, 'click', () => {
    close();
  });

  attach(searchInput as unknown as EventTargetLike, 'input', () => {
    searchText = String(searchInput.value ?? '');
    render();
  });

  const onOnlyMatchedChange = (): void => {
    onlyMatched = onlyMatchedInput.checked === true;
    render();
  };
  attach(onlyMatchedInput as unknown as EventTargetLike, 'change', onOnlyMatchedChange);
  attach(onlyMatchedInput as unknown as EventTargetLike, 'input', onOnlyMatchedChange);

  /* ---------------- 打开 / 关闭 ---------------- */

  const onDocumentKeyDown = (event: any): void => {
    const key = String(event?.key ?? '');
    if (key !== 'Escape' && key !== 'Esc') return;
    if (!opened || docked) return;
    close();
  };

  function close(): void {
    if (!opened) return;
    opened = false;
    docked = false;
    backdrop.classList.add('agy-hidden');
    backdrop.dataset.open = 'false';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'false';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    detach(doc as unknown as EventTargetLike, 'keydown', onDocumentKeyDown);
    for (const timer of copyTimers) clearTimeout(timer);
    copyTimers.clear();
    try {
      onClose();
    } catch {
      // 关闭回调异常绝不影响弹窗自身状态。
    }
  }

  // 首屏前先同步一次排序按钮（默认「最新在前」），保证文案 / tooltip / dataset 一致。
  paintSortButton();

  const open = async (target: PromptInspectorTarget = {}): Promise<void> => {
    if (disposed) return;
    targetSessionId = String(target?.sessionId ?? '').trim();
    targetChatKey = String(target?.chatKey ?? '').trim();
    const nextFocus = Number(target?.focusTurnNumber);
    if (Number.isFinite(nextFocus) && nextFocus > 0) {
      focusTurnNumber = Math.trunc(nextFocus);
    }
    collapsedTurns.clear();
    collapsedLanes.clear();
    opened = true;
    docked = false;
    backdrop.classList.remove('agy-hidden');
    backdrop.dataset.open = 'true';
    backdrop.dataset.docked = 'false';
    modal.classList.remove('agy-hidden');
    modal.dataset.open = 'true';
    modal.dataset.docked = 'false';
    dockTab.classList.add('agy-hidden');
    dockTab.dataset.open = 'false';
    ensureInitialPosition();
    attach(doc as unknown as EventTargetLike, 'keydown', onDocumentKeyDown);
    render();
    await reload();
  };

  const destroy = (): void => {
    if (disposed) return;
    close();
    disposed = true;
    requestSeq += 1;
    for (const timer of copyTimers) clearTimeout(timer);
    copyTimers.clear();
    detach(doc as unknown as EventTargetLike, 'keydown', onDocumentKeyDown);
    detach(win as unknown as EventTargetLike, 'resize', onViewportResize);
    try {
      backdrop.remove();
    } catch {
      // 节点已被外部移除时忽略。
    }
  };

  /* ---------------- 视口尺寸变化：竖屏转横屏瞬间自动收敛 ---------------- */

  /**
   * 视口尺寸变化后按新视口重算尺寸与位置。
   *
   * 手机竖屏转横屏时可用高度会骤降（例如 844x390），若不重算，
   * 已打开的弹窗会保持旧的大尺寸并越出屏幕边界。
   */
  const onViewportResize = (): void => {
    // 最大化态由 CSS 的 calc(100vw/100vh) 自适应，无需再写内联尺寸。
    if (disposed || !opened || docked || maximized) return;
    applySize(
      currentWidth > 0 ? currentWidth : PROMPT_INSPECTOR_DEFAULT_WIDTH,
      currentHeight > 0 ? currentHeight : PROMPT_INSPECTOR_DEFAULT_HEIGHT,
    );
    if (hasPosition) applyPosition(currentLeft, currentTop);
  };
  attach(win as unknown as EventTargetLike, 'resize', onViewportResize);

  return {
    root: backdrop,
    open,
    close,
    dock,
    undock,
    isOpen: () => opened,
    isDocked: () => docked,
    destroy,
  };
}
