import {
  type AcpContextUsage,
  type AcpContextBreakdown,
  type AcpUsageOverview,
  type OfficialQuotaPool,
  type OfficialQuotaSnapshot,
  type AcpSessionPolicy,
  type AcpAutoRefreshConfig,
  type AcpSessionRefreshHint,
  type AcpCacheTtlSource,
  type AcpCacheFreshnessInfo,
} from './acp-types.js';
import {
  createDefaultAcpAutoRefreshConfig,
  normalizeAcpAutoRefreshConfig,
  normalizeAcpSessionPolicy,
  normalizeAcpSessionRefreshHint,
  normalizeAcpCacheFreshness,
  normalizeAcpContextUsage,
} from './acp-normalizers.js';
import {
  ACP_MODE_BADGE_TEXT,
  ACP_MODE_BADGE_ID,
  ACP_CACHE_BADGE_ID,
  ACP_MODE_BADGE_TOOLTIP,
  type AcpUsageLike,
  type AcpCacheHitView,
  computeAcpCacheHit,
} from './acp-constants.js';
import {
  ACP_CONTEXT_BADGE_ID,
  CONSOLE_TOGGLE_BUTTON_ID,
  CONSOLE_TOGGLE_BUTTON_TEXT,
  CONSOLE_TOGGLE_BUTTON_TOOLTIP,
  formatCompactTokenCount,
  formatContextBadge,
  formatPercent,
  formatQuotaResetText,
  type ConsoleTab,
} from './console-modal.js';

/* ------------------------------------------------------------------ *
 * 文案常量（全部零方向词、零模态弹窗）
 * ------------------------------------------------------------------ */

/** 独立 ACP 状态栏根节点 ID（与安全模式面板 ID 完全区分）。 */
export const ACP_STATUS_BAR_ID = 'agy-tavern-status-bar';
/** 状态栏官方剩余额度双环胶囊 ID。 */
export const ACP_QUOTA_BADGE_ID = 'agy-acp-quota-badge';
/** 状态栏悬浮详情卡片（上下文窗口 / Token 用量）浮动门户 ID。 */
export const ACP_POPOVER_PORTAL_ID = 'agy-acp-popover-portal';
/** 收起后挂进快捷回复按钮栏的紧凑恢复胶囊 ID。 */
export const ACP_COLLAPSE_TRIGGER_ID = 'agy-acp-collapse-trigger';
/** 无快捷回复栏时的轻量居中回退行 ID。 */
export const ACP_FALLBACK_BAR_ID = 'agy-acp-fallback-bar';
/**
 * ACP 会话信息 ID。
 *
 * 会话 ID 详情已收进「用量与控制台」弹窗的控制中心 Tab：外部极简状态栏
 * 只保留 5 项核心元素，因此这里只保留常量供既有外部引用继续解析。
 */
export const ACP_SESSION_INFO_ID = 'agy-bound-conversation-info';
/** 模型下拉框 ID（与安全模式同名同契约，便于共用样式与用户肌肉记忆）。 */
export const ACP_MODEL_SELECT_ID = 'agy-model-select';
/**
 * 模式胶囊的状态文案（就绪 / 生成中 / 已连接 / 断线）。
 *
 * `disconnected` / `reconnecting` 是 **SSE 通道自身** 的连通态，与上游
 * `acpConnected`（ACP 子进程是否连上）严格分开：通道断了却继续显示绿灯
 * 「ACP 已连接」会让人类在手机切后台、路由器抖动、服务重启时完全摸不着头脑。
 */
export const ACP_STATUS_TEXT = {
  ready: 'ACP 就绪',
  generating: 'ACP 生成中',
  connected: 'ACP 已连接',
  reconnecting: 'ACP 正在重连',
  disconnected: 'ACP 连接已断开',
} as const;
/**
 * 模型下拉框加载占位文案。
 *
 * ACP 模式恒有具体的真实模型 ID，不存在「跟随默认模型」这一档：列表就绪前只
 * 显示这个禁用的加载占位，绝不合成空值哨兵选项误导用户。
 */
export const ACP_MODEL_LOADING_LABEL = '加载模型中…';
/**
 * 模型列表因未登录 / 云端暂不可用时的占位文案。
 *
 * 红线：下拉框绝不允许永远卡在「加载模型中…」，必须落到可读的不可用态。
 */
export const ACP_MODEL_UNAVAILABLE_LABEL = '模型暂不可用（请先登录）';
/** 零可用节点时模型下拉框的占位文案（点击直达控制台添加运行节点）。 */
export const ACP_MODEL_NEEDS_NODE_LABEL = '待添加运行节点';
/** 零可用节点时模型下拉框的 tooltip。 */
export const ACP_MODEL_NEEDS_NODE_TOOLTIP = '尚未配置运行节点，点击打开控制台添加远端节点';
/** 已保存模型当前不可用时的选项文案后缀。 */
export const ACP_MODEL_UNAVAILABLE_SUFFIX = '（暂不可用）';
/** 模型列表不可用且服务端未给出可读原因时的兜底 tooltip。 */
export const ACP_MODEL_UNAVAILABLE_TOOLTIP =
  '未登录或模型列表暂不可用，请打开控制台完成登录';
/**
 * 旧「跟随默认模型」哨兵文案（仅为既有外部引用保留导出）。
 *
 * ACP 前端**不再渲染**该选项：`agy acp` 永远运行一个具体模型 ID，合成空值
 * 选项会让下拉框在下一轮跳到别的档位。
 */
export const ACP_MODEL_DEFAULT_LABEL = '默认模型';
/** 模型下拉框 tooltip。 */
export const ACP_MODEL_SELECT_TOOLTIP = '切换当前 ACP 会话使用的模型（立即生效并同步全端）';
/** 上下文悬停卡片末尾「查看提示词 ›」入口文案。 */
export const ACP_PROMPT_INSPECTOR_LINK_TEXT = '查看提示词 ›';
/** 「查看提示词 ›」入口 tooltip。 */
export const ACP_PROMPT_INSPECTOR_LINK_TOOLTIP = '查看本轮发往 ACP 的完整提示词原文';
/** 说明按钮文案（点击原位展开合规与风险说明）。 */
export const ACP_NOTICE_BUTTON_TEXT = '说明';
/** 切回安全模式按钮文案。 */
export const ACP_SWITCH_SAFE_BUTTON_TEXT = '切换安全模式';
/** 换新会话按钮文案。 */
export const ACP_FRESH_SESSION_BUTTON_TEXT = '✨ 换新会话';
/**
 * AI 正在生成回复时点击「✨ 换新会话」的拦截提示。
 *
 * 换新会直接丢弃正在跑的会话，因此生成期间必须拦住并说清楚原因。
 */
export const ACP_FRESH_SESSION_BUSY_TEXT =
  '正在生成回复，请先停止或等待回复完成后再换新会话';
/**
 * 贴签链路异常时的一次性轻提示。
 *
 * 本地待签状态已回滚，下一次发往 ACP 的请求仍会重新尝试签发，因此文案只做
 * 低调告知，绝不渲染任何错误码或载荷细节。
 */
export const ACP_TURN_TICKET_RETRY_TEXT = '本轮意图登记异常，已自动重试，请重新发送一次';
/** 换新会话的第二击确认文案（原位 2 次点击，零模态弹窗）。 */
export const ACP_FRESH_SESSION_ARMED_TEXT = '确认换新？';
/** 换新会话请求进行中的禁用态文案（防重入，点击一律不再发请求）。 */
export const ACP_FRESH_SESSION_PENDING_TEXT = '换新中…';
/** 换新会话成功后的短暂确认文案（约 2 秒后自动恢复默认文案）。 */
export const ACP_FRESH_SESSION_DONE_TEXT = '✓ 已换新';
/** 换新会话成功后的轻提示文案。 */
export const ACP_FRESH_SESSION_SUCCESS_TEXT =
  '已换新会话，下一轮将从全新上下文开始';
/** 换新会话成功确认态的展示时长（毫秒），到期自动恢复默认文案。 */
export const ACP_FRESH_SESSION_DONE_FLASH_MS = 2_000;
/** 换新会话二次点击确认窗口（毫秒）。 */
export const ACP_FRESH_SESSION_CONFIRM_WINDOW_MS = 5_000;
/* ------------------------------------------------------------------ *
 * Batch 2：会话保鲜提醒 / 无状态徽章 / 方案 C 缓存热度指示灯
 *（全部零 setInterval、零后台请求、零方位词）
 * ------------------------------------------------------------------ */

/** 「✨ 换新会话」按钮上温和提示圆点的触发标记。 */
export const ACP_REFRESH_HINT_FLAG = 'refreshHint';
/** 换新按钮已带提醒时的 tooltip 后缀。 */
export const ACP_FRESH_SESSION_HINT_SUFFIX = '（点击两次确认换新会话）';

/** 状态栏「无状态」警示徽章的类名。 */
export const ACP_STATELESS_BADGE_CLASS = 'agy-acp-stateless-badge';
/** 状态栏「无状态」警示徽章文案。 */
export const ACP_STATELESS_BADGE_TEXT = '无状态';
/** 状态栏「无状态」警示徽章 tooltip（零方位词）。 */
export const ACP_STATELESS_BADGE_TOOLTIP =
  '当前为每轮无状态实验模式，不走前缀缓存、耗额较高；可在控制中心切回常规增量';

/** 状态栏「无状态」警示徽章节点 ID。 */
export const ACP_STATELESS_BADGE_ID = 'agy-acp-stateless-badge';
/** 方案 C 缓存热度指示灯节点 ID。 */
export const ACP_FRESHNESS_PILL_ID = 'agy-acp-freshness-pill';
/** 方案 C 缓存热度指示灯的类名。 */
export const ACP_FRESHNESS_PILL_CLASS = 'agy-acp-freshness-pill';
/** 缓存热度指示灯本地文本刷新间隔（毫秒，单次 setTimeout 递归自调度）。 */
export const ACP_FRESHNESS_TICK_MS = 60_000;

/** 缓存热度分档。 */
export type CacheFreshnessHeat = 'hidden' | 'neutral' | 'fresh' | 'aging' | 'cold';

/** 缓存热度指示灯的渲染视图。 */
export interface CacheFreshnessView {
  visible: boolean;
  text: string;
  title: string;
  heat: CacheFreshnessHeat;
}

/** 缓存 TTL 来源的中文说明（measured / reference / unknown）。 */
export function describeCacheTtlSource(
  source: AcpCacheTtlSource | null | undefined,
): string {
  if (source === 'measured') return '本机实测';
  if (source === 'reference') return '模型参考';
  return '暂缺样本';
}

/** 把秒级间隔格式化为紧凑文本（不到 1 分钟 / Xm / XhYm）。 */
export function formatCacheElapsedText(elapsedSec: number): string {
  const safe = Number.isFinite(elapsedSec) && elapsedSec > 0 ? Math.floor(elapsedSec) : 0;
  if (safe < 60) return '<1m';
  if (safe < 3600) return Math.floor(safe / 60) + 'm';
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  return minutes > 0 ? hours + 'h' + minutes + 'm' : hours + 'h';
}

/**
 * 格式化「距上轮间隔 / 缓存热度指示灯」的完整渲染视图（纯函数，零副作用）。
 *
 * 红线：只做客观计时与温和热度分档，**绝不**触发任何计时器、网络请求或写盘；
 * 计时器由调用方（bootAcpMode）用单次 setTimeout 递归自调度负责。
 *
 * @param info 服务端下发的缓存保鲜估算（null / 非法值时整体隐藏）。
 * @param nowMs 当前毫秒时间戳（可注入，便于单测精确控制）。
 */
export function formatCacheFreshnessIndicator(
  info: AcpCacheFreshnessInfo | null | undefined,
  nowMs?: number,
): CacheFreshnessView {
  const hidden: CacheFreshnessView = { visible: false, text: '', title: '', heat: 'hidden' };
  if (!info || typeof info !== 'object') return hidden;
  const lastTurnAt = Number(info.lastTurnAt);
  if (!Number.isFinite(lastTurnAt) || lastTurnAt <= 0) return hidden;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const elapsedSec = Math.max(0, Math.floor((now - lastTurnAt) / 1000));
  const text = '距上轮 ' + formatCacheElapsedText(elapsedSec);
  const elapsedLabel = formatCacheElapsedText(elapsedSec);

  const rawTtl = Number(info.estimatedTtlSec);
  const ttlSec =
    info.estimatedTtlSec === null || !Number.isFinite(rawTtl) || rawTtl <= 0
      ? null
      : rawTtl;
  if (ttlSec === null || info.ttlSource === 'unknown') {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（当前模型暂缺缓存有效期样本，仅作客观计时）',
      heat: 'neutral',
    };
  }

  const sourceLabel = describeCacheTtlSource(info.ttlSource);
  const ttlMinutes = Math.max(1, Math.round(ttlSec / 60));
  if (elapsedSec < ttlSec * 0.8) {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（' +
        sourceLabel +
        '缓存有效期约 ' +
        ttlMinutes +
        ' 分钟），当前仍在前缀缓存有效期内',
      heat: 'fresh',
    };
  }
  if (elapsedSec < ttlSec) {
    return {
      visible: true,
      text,
      title:
        '距离上一轮已过 ' +
        elapsedLabel +
        '（' +
        sourceLabel +
        '缓存有效期约 ' +
        ttlMinutes +
        ' 分钟），已接近缓存有效期边界，下一轮可能开始掉缓存',
      heat: 'aging',
    };
  }
  return {
    visible: true,
    text,
    title:
      '距离上一轮已过 ' +
      elapsedLabel +
      '（' +
      sourceLabel +
      '缓存有效期约 ' +
      ttlMinutes +
      ' 分钟），下轮可能已掉缓存；若上下文偏高，可顺手点「✨ 换新会话」。',
    heat: 'cold',
  };
}

/** 未建会话时的会话信息占位文案。 */
export const ACP_SESSION_EMPTY_TEXT = '未建会话（首轮自动创建）';
/** 折叠 / 展开状态栏按钮文案。 */
export const ACP_COLLAPSE_TEXT = '收起';
export const ACP_EXPAND_TEXT = '展开';
/** 折叠 / 展开状态栏按钮 tooltip（收起态与展开态各一份）。 */
export const ACP_COLLAPSE_TOOLTIP = '收起状态栏详情（只保留一行精简状态，点击可随时恢复）';
export const ACP_EXPAND_TOOLTIP = '展开状态栏详情（恢复模型与会话信息）';
/** 模式已被环境变量锁定时的 tooltip（不出现任何方向词）。 */
export const ACP_SWITCH_SAFE_LOCKED_TOOLTIP =
  '当前模式已由环境变量锁定，暂不支持在界面切换';

/** 暂停 / 开启 / 卸载时隐藏桥接节点的统一类名（样式见 style.css）。 */
export const ACP_PAUSED_HIDDEN_CLASS = 'agy-bridge-paused-hidden';

/** 会话信息行文案（纯函数，便于单测直调）。 */
export function formatAcpSessionInfo(sessionId: unknown): string {
  const raw = String(sessionId ?? '').trim();
  if (!raw) return ACP_SESSION_EMPTY_TEXT;
  const short = raw.length > 8 ? raw.slice(0, 8) : raw;
  return 'ACP 会话: #' + short;
}

/**
 * 缓存命中率视图（无数据 / 分母为 0 时返回 null 表示隐藏）。
 *
 * 外部极简状态栏已不再渲染缓存胶囊：命中率收进「用量与控制台」弹窗。
 * 该纯函数与 ACP_CACHE_BADGE_ID 常量继续导出，只为不破坏既有外部引用。
 */
export function formatAcpCacheBadge(
  usage?: AcpUsageLike | null,
): AcpCacheHitView | null {
  return computeAcpCacheHit(usage);
}

/** 兼容再导出：缓存胶囊节点 ID（弹窗接管后外部状态栏不再使用）。 */
export { ACP_CACHE_BADGE_ID };

/**
 * ACP 状态胶囊文案（按 SSE 通道态 / 上游连接态 / 生成态取值）。
 *
 * 判定优先级（从高到低）：
 * 1. `sseOpen === false` 且曾建立过连接 → 「正在重连」（通道掉了，浏览器会自动重连）；
 * 2. `sseOpen === false` 且从未连上 → 「连接已断开」；
 * 3. 生成中 → 「ACP 生成中」；
 * 4. 上游已连接 → 「ACP 已连接」；
 * 5. 其余 → 「ACP 就绪」。
 *
 * 兼容旧调用：不传 `sseOpen` / `sawConnection` 时行为与历史版本逐字一致。
 */
export function formatAcpStatusText(
  state: {
    connected?: boolean;
    generating?: boolean;
    /** `null` / 缺省 = 通道态未知（刚发起连接）；只有明确 false 才降级。 */
    sseOpen?: boolean | null;
    sawConnection?: boolean;
  } = {},
): string {
  // SSE 通道态的优先级最高：通道断了绝不能再显示绿灯「ACP 已连接」。
  if (state.sseOpen === false) {
    return state.sawConnection === true
      ? ACP_STATUS_TEXT.reconnecting
      : ACP_STATUS_TEXT.disconnected;
  }
  if (state.generating === true) return ACP_STATUS_TEXT.generating;
  if (state.connected === true) return ACP_STATUS_TEXT.connected;
  return ACP_STATUS_TEXT.ready;
}

/**
 * 把服务端下发的模型选择同步到下拉框（纯函数，便于单测直调）。
 *
 * 多端同步场景下另一端的模型切换会经 SSE 下发 `selectedModel`：这里只在对应
 * option 已经存在时切换。模型列表尚未加载完成时绝不把下拉框打到空值上，
 * 也绝不在用户正下拉选择时打断交互。
 */
export function applySelectedModel(
  select: HTMLSelectElement | null | undefined,
  selected: unknown,
): boolean {
  if (!select) return false;
  const wanted = String(selected ?? '').trim();
  // 空串一律拒绝：ACP 模块恒有具体模型 ID，绝不把真实选择打回空值 / 占位。
  if (!wanted) return false;
  if (select.value === wanted) return false;
  const options: ArrayLike<{ value: string }> = select.options;
  const found =
    options && typeof options.length === 'number'
      ? Array.from(options).some((option) => option.value === wanted)
      : false;
  if (!found) return false;
  select.value = wanted;
  return true;
}


/* ------------------------------------------------------------------ *
 * 极简 DOM 构建助手
 * ------------------------------------------------------------------ */

/**
 * 安全写入属性。
 *
 * 极简 Fake DOM 可能不实现 `setAttribute`：这里做容错包装，
 * 绝不让一个装饰性属性写入失败拖垮整条状态切换链路。
 */
function safeSetAttribute(
  element: { setAttribute?: (name: string, value: string) => void } | null | undefined,
  name: string,
  value: string,
): void {
  try {
    element?.setAttribute?.(name, value);
  } catch {
    // 属性写入失败绝不影响主链路。
  }
}

/** 安全移除属性（同样容忍极简 Fake DOM 缺失该方法）。 */
function safeRemoveAttribute(
  element: { removeAttribute?: (name: string) => void } | null | undefined,
  name: string,
): void {
  try {
    element?.removeAttribute?.(name);
  } catch {
    // 属性移除失败绝不影响主链路。
  }
}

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

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 构建纯原生 SVG 环形进度圈（零第三方依赖）。
 *
 * - `loading=true`：显示持续旋转的动态加载弧，让用户一眼感知正在后台获取数据；
 * - `percent=null`：显示暗灰底环（无数据占位）；
 * - 其余按百分比绘制从 12 点钟方向顺时针展开的进度弧。
 */
export function buildProgressRingSvg(
  percent: number | null,
  tone: 'blue' | 'green' | 'orange' | 'red' | 'muted',
  loading = false,
): string {
  const cls = 'agy-ring-svg agy-ring-tone-' + tone + (loading ? ' is-loading' : '');
  const track =
    '<circle class="agy-ring-track" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" />';
  if (loading) {
    return (
      '<svg class="' +
      cls +
      '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
      track +
      '<circle class="agy-ring-arc agy-ring-spin" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="14 27" />' +
      '</svg>'
    );
  }
  if (percent === null || !Number.isFinite(percent)) {
    return (
      '<svg class="' +
      cls +
      '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
      track +
      '</svg>'
    );
  }
  const clamped = Math.min(100, Math.max(0, Number(percent)));
  const filled = Math.round(((clamped / 100) * RING_CIRCUMFERENCE) * 100) / 100;
  const rest = Math.max(0, Math.round((RING_CIRCUMFERENCE - filled) * 100) / 100);
  return (
    '<svg class="' +
    cls +
    '" viewBox="0 0 18 18" width="14" height="14" aria-hidden="true">' +
    track +
    '<circle class="agy-ring-arc" cx="9" cy="9" r="6.5" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="' +
    filled +
    ' ' +
    rest +
    '" transform="rotate(-90 9 9)" />' +
    '</svg>'
  );
}

/** 剩余额度色调（越少越警惕：>=70 绿，30~69 橙，<30 红）。 */
function quotaRemainingTone(percent: number | null): 'green' | 'orange' | 'red' | 'muted' {
  if (percent === null || !Number.isFinite(percent)) return 'muted';
  if (percent >= 70) return 'green';
  if (percent >= 30) return 'orange';
  return 'red';
}

/** 从池名称生成超短前缀（Gemini -> G，Claude/GPT -> C，其余取首字母）。 */
function poolShortPrefix(poolName: string): string {
  const lower = poolName.toLowerCase();
  if (lower.includes('gemini')) return 'G';
  if (lower.includes('claude') || lower.includes('gpt')) return 'C';
  const match = /[A-Za-z0-9]/.exec(poolName);
  return match ? match[0].toUpperCase() : '';
}

/** 根据当前选中的模型挑选最贴合的额度池，未命中时回落首个池子。 */
function pickQuotaPool(
  pools: ReadonlyArray<OfficialQuotaPool>,
  selectedModelId: string,
): OfficialQuotaPool | null {
  if (!Array.isArray(pools) || pools.length === 0) return null;
  const lower = String(selectedModelId ?? '').toLowerCase();
  if (/claude|sonnet|opus|haiku|gpt|o1|o3|o4/.test(lower)) {
    const claudePool = pools.find((p) => /claude|gpt/i.test(p.pool));
    if (claudePool) return claudePool;
  }
  const geminiPool = pools.find((p) => /gemini/i.test(p.pool));
  return geminiPool ?? pools[0] ?? null;
}

/** 状态栏官方额度双环胶囊的格式化视图（纯函数，便于单测）。 */
export interface StatusBarQuotaView {
  fiveHourPercent: number | null;
  weeklyPercent: number | null;
  fiveHourLabel: string;
  weeklyLabel: string;
  fiveHourTone: 'green' | 'orange' | 'red' | 'muted';
  weeklyTone: 'green' | 'orange' | 'red' | 'muted';
  loading: boolean;
  /** 额度胶囊 tooltip 首行文案：`当前账号：<真实邮箱>`。 */
  accountLabelText: string;
  tooltip: string;
}

/** 额度胶囊 tooltip 首行的「当前账号」前缀（与控制台额度卡片同源）。 */
export const ACP_QUOTA_ACCOUNT_PREFIX = '当前账号：';
/** 确认未登录时的精简占位文案。 */
export const ACP_QUOTA_ACCOUNT_UNNAMED_TEXT = '未登录';
/** 零可用节点时额度/账号胶囊的占位文案（区分未配置节点与未登录）。 */
export const ACP_QUOTA_ACCOUNT_NO_NODE_TEXT = '未配置节点';
/**
 * 已确认登录但本次没读到邮箱时的占位文案（#8）。
 *
 * 与 console-modal.ts 的 CONSOLE_ACCOUNT_SIGNED_IN_UNNAMED_TEXT 逐字一致：
 * 状态栏额度胶囊 tooltip 首行与控制中心当前账号行必须完全一致。
 */
export const ACP_QUOTA_ACCOUNT_SIGNED_IN_UNNAMED_TEXT = '已登录（未读到邮箱）';
export const ACP_QUOTA_ACCOUNT_UNKNOWN_TEXT = '登录状态待确认';

/**
 * 账号展示文案（#8 三态 + 未知态 + 零节点空态，纯函数；两处展示共用同一份判定）。
 *
 * 0. 无可用节点 → 「未配置节点」；
 * 1. 有真实邮箱 → 展示邮箱；
 * 2. 无邮箱但已确认登录 → 「已登录（未读到邮箱）」；
 * 3. 无邮箱且远端明确回报 unknown → 「登录状态待确认」；
 * 4. 其余（真正未登录）→ 「未登录」。
 */
export function resolveAccountDisplayText(
  accountLabel: unknown,
  authenticated: boolean = false,
  noAvailableNodes: boolean = false,
  authState?: 'authenticated' | 'unauthenticated' | 'unknown',
): string {
  if (noAvailableNodes) return ACP_QUOTA_ACCOUNT_NO_NODE_TEXT;
  const label = String(accountLabel ?? '').trim();
  if (label) return label;
  if (authenticated || authState === 'authenticated') {
    return ACP_QUOTA_ACCOUNT_SIGNED_IN_UNNAMED_TEXT;
  }
  if (authState === 'unknown') {
    return ACP_QUOTA_ACCOUNT_UNKNOWN_TEXT;
  }
  return ACP_QUOTA_ACCOUNT_UNNAMED_TEXT;
}
/**
 * 额度刷新冷却期内重复点击额度胶囊时的短时 Toast 文案。
 *
 * 与控制台「刷新额度」/ 账号 ↻ 的冷却短提示严格同源，绝不含剩余秒数拼接。
 */
export const ACP_QUOTA_COOLDOWN_HINT_TEXT = '30秒后可再次查询';
/** 本地冷却兜底窗口（秒）：服务端未下发剩余秒数时按此起步，绝不连点轰炸后端。 */
export const ACP_QUOTA_COOLDOWN_FALLBACK_SEC = 30;
export { formatQuotaCooldownHint } from './acp-normalizers.js';

/**
 * 格式化状态栏官方额度双环胶囊（如 `G5h 93% | G周 49%`）。
 *
 * tooltip 首行恒为 `当前账号：<展示名>`（#8 三态）：
 * 真实邮箱 → 「已登录（未读到邮箱）」→ 「未登录」；绝不留空行。
 */
export function formatStatusBarQuota(
  quota: OfficialQuotaSnapshot | null | undefined,
  selectedModelId = '',
  loading = false,
  nowMs: number = Date.now(),
  accountLabel = '',
  authenticated = false,
  noAvailableNodes = false,
  authState?: 'authenticated' | 'unauthenticated' | 'unknown',
): StatusBarQuotaView {
  const pools = quota?.pools ?? [];
  const activePool = pickQuotaPool(pools, selectedModelId);
  const prefix = activePool ? poolShortPrefix(activePool.pool) : '';
  const fiveHourPct = activePool?.fiveHour ? Math.round(activePool.fiveHour.remainingPercent) : null;
  const weeklyPct = activePool?.weekly ? Math.round(activePool.weekly.remainingPercent) : null;

  const accountLabelText =
    ACP_QUOTA_ACCOUNT_PREFIX +
    resolveAccountDisplayText(accountLabel, authenticated, noAvailableNodes, authState);

  const lines: string[] = [accountLabelText];
  if (noAvailableNodes) {
    lines.push('尚未配置运行节点 · 点击打开控制台添加远端节点');
  } else if (loading) {
    lines.push('正在获取官方剩余额度…');
  }
  if (pools.length > 0) {
    for (const pool of pools) {
      const p5 = pool.fiveHour
        ? `${Math.round(pool.fiveHour.remainingPercent)}% (${formatQuotaResetText(pool.fiveHour, nowMs)})`
        : '--';
      const pw = pool.weekly
        ? `${Math.round(pool.weekly.remainingPercent)}% (${formatQuotaResetText(pool.weekly, nowMs)})`
        : '--';
      lines.push(`${pool.pool}：5小时 ${p5} · 每周 ${pw}`);
    }
    if (quota?.fetchedAt) {
      const d = new Date(quota.fetchedAt);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      lines.push(`上次获取 ${hh}:${mm} · 点击重新获取`);
    } else {
      lines.push('点击刷新官方剩余额度');
    }
  } else if (!loading) {
    lines.push('点击获取官方剩余额度');
  }

  return {
    fiveHourPercent: fiveHourPct,
    weeklyPercent: weeklyPct,
    fiveHourLabel:
      fiveHourPct !== null ? `${prefix}5h ${fiveHourPct}%` : `${prefix || ''}5h --`,
    weeklyLabel:
      weeklyPct !== null ? `${prefix}周 ${weeklyPct}%` : `${prefix || ''}周 --`,
    fiveHourTone: quotaRemainingTone(fiveHourPct),
    weeklyTone: quotaRemainingTone(weeklyPct),
    loading,
    accountLabelText,
    tooltip: lines.join('\n'),
  };
}

/**
 * 判断节点是否仍连接在文档中。
 *
 * 真实 DOM 直接读原生 `isConnected`；FakeDOM / 受限桩环境没有该属性时，
 * 沿 `parentElement` 一路上溯到 `doc.body` 兜底判定（绝不做任何 DOM 写操作）。
 */
function isNodeConnected(doc: Document, node: Element | null | undefined): boolean {
  if (!node) return false;
  const native = (node as unknown as { isConnected?: unknown }).isConnected;
  if (typeof native === 'boolean') return native;
  let current: Element | null = node;
  for (let guard = 0; current && guard < 10_000; guard += 1) {
    if (current === doc.body) return true;
    current = current.parentElement;
  }
  return false;
}

/**
 * 元素是否被显式隐藏。
 *
 * 只看零布局成本的显式标记：`hidden` 属性、`agy-hidden` 类、行内
 * `display:none` / `visibility:hidden`。任何属性缺失都按「未隐藏」处理。
 */
function isElementMarkedHidden(element: Element | null | undefined): boolean {
  if (!element) return true;
  const probe = element as unknown as {
    hidden?: unknown;
    classList?: { contains?: (name: string) => boolean } | null;
    style?: { display?: string; visibility?: string } | null;
  };
  if (probe.hidden === true) return true;
  try {
    if (probe.classList?.contains?.('agy-hidden') === true) return true;
  } catch {
    // 受限环境 classList 不可用：忽略，继续看行内样式。
  }
  if (probe.style?.display === 'none') return true;
  if (probe.style?.visibility === 'hidden') return true;
  return false;
}

/**
 * 读取元素计算样式。
 *
 * 依次尝试 `ownerDocument.defaultView` → `window` → 全局 `getComputedStyle`；
 * FakeDOM / 无布局环境一律优雅降级返回 null（绝不抛错）。
 */
function readComputedStyleOf(element: Element): CSSStyleDeclaration | null {
  const call = (owner: unknown): CSSStyleDeclaration | null => {
    const getter = (owner as { getComputedStyle?: (el: Element) => CSSStyleDeclaration } | null)
      ?.getComputedStyle;
    if (typeof getter !== 'function') return null;
    return getter.call(owner, element);
  };
  try {
    const view = (element.ownerDocument as unknown as { defaultView?: unknown } | null)
      ?.defaultView;
    const fromView = call(view);
    if (fromView) return fromView;
  } catch {
    // 忽略：继续尝试窗口 / 全局实现。
  }
  try {
    const fromWindow = call((globalThis as unknown as { window?: unknown }).window);
    if (fromWindow) return fromWindow;
  } catch {
    // 忽略：继续尝试全局实现。
  }
  try {
    return call(globalThis);
  } catch {
    // 无布局环境：按「可见」处理。
    return null;
  }
}

/** 计算样式判定显隐（无 `getComputedStyle` 环境一律按「可见」处理）。 */
function isComputedHidden(element: Element): boolean {
  const style = readComputedStyleOf(element);
  if (!style) return false;
  const display = String(style.display ?? '');
  const visibility = String(style.visibility ?? '');
  return display === 'none' || visibility === 'hidden';
}

/**
 * 定位酒馆输入区可见的快捷回复按钮栏（与 HELP / New Chat 同行）。
 *
 * SillyTavern 的 `ButtonUi.refresh()` 会整块销毁重建 `#qr--bar`，其内部可能同时
 * 存在隐藏的空壳与真正承载按钮的 `.qr--buttons`：这里逐个筛选，跳过被显式隐藏
 * 的容器，只返回第一个真正可见的 `.qr--buttons`；无可见容器时返回 null，
 * 由调用方回退到 `#agy-acp-fallback-bar`。
 */
function findVisibleQrButtons(doc: Document): HTMLElement | null {
  const qrBar =
    doc.getElementById('qr--bar') ??
    (typeof doc.querySelector === 'function'
      ? (doc.querySelector('.qr--bar') as HTMLElement | null)
      : null);
  if (!qrBar) return null;
  // 快捷回复栏整体不可见时，其下任何子容器同样不可见：直接按「无可见栏」处理。
  if (isElementMarkedHidden(qrBar) || isComputedHidden(qrBar)) return null;
  const candidates = Array.from(qrBar.querySelectorAll('.qr--buttons'));
  for (const candidate of candidates) {
    if (isElementMarkedHidden(candidate) || isComputedHidden(candidate)) continue;
    return candidate as HTMLElement;
  }
  return null;
}

/** 向上寻找 `node` 在 `host` 下的直接子容器（用于回退行精确定位）。 */
function topLevelChildWithin(host: HTMLElement, node: HTMLElement | null): HTMLElement | null {
  let current = node;
  while (current && current.parentElement && current.parentElement !== host) {
    current = current.parentElement;
  }
  return current && current.parentElement === host ? current : null;
}

/** 把收起后的紧凑恢复胶囊挂载到快捷回复栏（无快捷回复栏时回退到发送表单轻量行）。 */
function ensureAcpTriggerMounted(doc: Document, trigger: HTMLButtonElement): void {
  const buttons = findVisibleQrButtons(doc);
  if (buttons) {
    if (trigger.parentElement !== buttons) buttons.append(trigger);
    const fallback = doc.getElementById(ACP_FALLBACK_BAR_ID);
    if (fallback && !fallback.querySelector('#' + ACP_COLLAPSE_TRIGGER_ID)) {
      fallback.remove();
    }
    return;
  }
  let fallback = doc.getElementById(ACP_FALLBACK_BAR_ID);
  if (!fallback) {
    fallback = createNode(doc, 'div', 'agy-fallback-bar agy-acp-fallback-bar');
    fallback.id = ACP_FALLBACK_BAR_ID;
  }
  const sendForm = doc.getElementById('send_form');
  const nonQrItems = doc.getElementById('nonQRFormItems');
  if (sendForm) {
    const anchor = topLevelChildWithin(sendForm, nonQrItems);
    if (anchor) {
      if (fallback.parentElement !== sendForm || fallback.nextSibling !== anchor) {
        sendForm.insertBefore(fallback, anchor);
      }
    } else if (fallback.parentElement !== sendForm) {
      sendForm.append(fallback);
    }
  } else if (fallback.parentElement !== doc.body) {
    doc.body.append(fallback);
  }
  if (trigger.parentElement !== fallback) fallback.append(trigger);
}

/**
 * 由宿主提供的状态徽章及辅助说明。
 */
export interface AcpStatusPresentation {
  label: string;
  status: string;
  title?: string;
  busy?: boolean;
  route?: 'unknown' | 'bridge' | 'external' | 'switching' | 'paused';
  clickable?: boolean;
}

export interface AcpStatusBarHandle {
  setPresentation?(presentation: AcpStatusPresentation): void;
  root: HTMLElement;
  badge: HTMLElement;
  /** 上下文百分比胶囊（ID：agy-acp-context-badge，内含纯原生 SVG 环形进度圈，悬停弹出上下文窗口卡片）。 */
  contextBadge: HTMLElement;
  /** 缓存命中率胶囊（ID：agy-acp-cache-badge，内含纯原生 SVG 环形进度圈，悬停弹出 Token 用量卡片）。 */
  cacheBadge: HTMLElement;
  /** 官方剩余额度双环胶囊（ID：agy-acp-quota-badge，点击按需获取，绝不自动轮询）。 */
  quotaBadge: HTMLElement;
  /** 模型下拉菜单。 */
  modelSelect: HTMLSelectElement;
  /** ✨ 换新会话按钮。 */
  freshSessionButton: HTMLElement;
  /** 「无状态」警示徽章（默认隐藏，仅 stateless 策略下显示）。 */
  statelessBadge: HTMLElement;
  /** 方案 C 缓存热度指示灯（默认隐藏，零 setInterval）。 */
  freshnessPill: HTMLElement;
  /** 「控制台」开关按钮。 */
  consoleToggleButton: HTMLElement;
  /** 折叠按钮。 */
  collapseButton: HTMLElement;
  /** 收起后挂进快捷回复栏的紧凑恢复胶囊。 */
  collapseTrigger: HTMLButtonElement;
  /** 悬浮详情卡片门户节点（悬停上下文 / 缓存胶囊时弹出）。 */
  popoverPortal: HTMLElement;
  setStatusText: (text: string, route?: 'unknown' | 'bridge' | 'external' | 'switching' | 'paused') => void;
  /** 刷新上下文百分比胶囊与上下文窗口悬浮卡片数据。 */
  setContextUsage: (
    usage?: AcpContextUsage | null,
    breakdown?: AcpContextBreakdown | null,
  ) => void;
  /** 刷新缓存命中率胶囊与 Token 用量悬浮卡片数据。 */
  setCacheUsage: (
    overview?: AcpUsageOverview | null,
    lastUsage?: AcpUsageLike | null,
  ) => void;
  /** 刷新状态栏官方剩余额度双环胶囊（支持加载态与多模型池自动匹配）。 */
  setQuotaState: (
    quota: OfficialQuotaSnapshot | null | undefined,
    options?: {
      loading?: boolean;
      selectedModel?: string;
      accountLabel?: string;
      /** #8：已确认登录但未读到邮箱时须展示「已登录（未读到邮箱）」。 */
      authenticated?: boolean;
      /** 远端认证三态：unknown 且无邮箱/登录证据时展示「登录状态待确认」。 */
      authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    },
  ) => void;
  /** 同步额度胶囊 tooltip 首行的当前登录账号展示名（空串按三态回落）。 */
  setAccountLabel: (accountLabel: string, authenticated?: boolean) => void;
  /** 同步「零可用节点」空状态（区分未配置节点与未登录，绝不被网络异常回退误触发）。 */
  setNoAvailableNodes: (noAvailableNodes: boolean) => void;
  closeModelMenu: () => void;
  setModelOptions: (
    models: ReadonlyArray<{ id: string; label: string }>,
    selected?: string,
  ) => void;
  /**
   * 模型列表不可用（未登录 / 云端暂不可用）时的显式收口。
   *
   * 红线：必须退出「加载模型中…」加载态，给出可读占位与 tooltip，
   * 绝不让下拉框永远冻结在加载文案上。
   */
  setModelUnavailable: (options?: {
    /** 服务端下发的已保存模型（可能当前不可用）。 */
    selectedModel?: string;
    /** 服务端下发的可读原因（如「请先登录」）。 */
    reason?: string;
  }) => void;
  /**
   * 换新会话按钮四态切换（idle / armed / pending / done）。
   *
   * 只有 pending 会真正设置原生 disabled（请求在路上，双击必须绝对无效）；
   * 其余三态保持可点击，保证人类任何一次点击都能得到可读反馈。
   */
  setFreshSessionState: (state: AcpFreshSessionState) => void;
  /** 兼容入口：true → armed，false → idle。 */
  setFreshSessionArmed: (armed: boolean) => void;
  /**
   * 「✨ 换新会话」智能提醒微高亮。
   *
   * hint 非空时给按钮挂上 `data-refresh-hint="true"`（温和呼吸圆点）并把原因
   * 文案拼进 title；hint 为空时移除标记并恢复四态文案的原始 title。
   */
  setSessionRefreshHint: (hint: AcpSessionRefreshHint | null) => void;
  /** 「无状态」警示徽章显隐（仅 `stateless` 策略下显示，防忘关）。 */
  setSessionPolicy: (policy: AcpSessionPolicy) => void;
  setAutoRefreshStatus?: (config: AcpAutoRefreshConfig, sessionTurnCount: number) => void;
  /**
   * 方案 C「距上轮间隔 / 缓存热度指示灯」。
   *
   * 纯渲染：只把服务端下发的客观计时与热度分档画出来，**绝不**发请求，
   * 也**绝不**自己起任何 `setInterval` 轮询。
   */
  setCacheFreshness: (
    info: AcpCacheFreshnessInfo | null | undefined,
    nowMs?: number,
  ) => void;
  /** 按当前时间就地重绘一次热度指示灯文本（可见性恢复 / 本地每分钟自调度）。 */
  repaintCacheFreshness: (nowMs?: number) => void;
  setCollapsed: (collapsed: boolean) => void;
  /**
   * 暂停态显隐（「扩展程序」菜单暂停 / 开启 / 准备卸载时调用）。
   *
   * 只切换 `.agy-bridge-paused-hidden`（`display: none !important`），绝不销毁
   * 任何节点：开启时一次调用即可完整恢复，也不会残留事件监听。
   */
  setPausedHidden: (hidden: boolean) => void;
  /**
   * 自愈检查（O(1)、零轮询、纯读为主）。
   *
   * - 收起态：恢复胶囊必须仍连接在可见 `.qr--buttons`（有可见栏时）或
   *   `#agy-acp-fallback-bar`（无可见栏时），否则立即原位重挂；
   * - 展开态：状态栏根节点必须仍连接在文档中，被第三方脚本移出时立即插回
   *   `#send_form` 之前（无 `#send_form` 时回退到 `doc.body`）。
   *
   * 已正常挂载时完全零 DOM 写操作，可安全地在任意高频回调中调用。
   */
  ensureMounted: () => void;
  /** 彻底清理收起胶囊、悬浮门户与监听（在 bootAcpMode.dispose 中调用）。 */
  cleanup: () => void;
}

/** 「✨ 换新会话」按钮的四态。 */
export type AcpFreshSessionState = 'idle' | 'armed' | 'pending' | 'done';

/** 格式化千分位整数（纯数字，非法值回落 0）。 */
function formatIntegerWithCommas(n: number): string {
  const numeric = Number(n);
  if (!Number.isFinite(numeric) || numeric <= 0) return '0';
  return Math.trunc(numeric).toLocaleString('en-US');
}

/** 缓存命中率环形色调（>= 80 绿，>= 50 蓝，< 50 橙，无数据灰）。 */
function cacheRingTone(percent: number | null): 'green' | 'blue' | 'orange' | 'muted' {
  if (percent === null || !Number.isFinite(percent)) return 'muted';
  if (percent >= 80) return 'green';
  if (percent >= 50) return 'blue';
  return 'orange';
}

export function shouldUseCustomModelMenu(ua: string, tauriHost: boolean): boolean {
  return (tauriHost || /TauriTavern/i.test(ua)) && /Linux/i.test(ua) &&
    /AppleWebKit|WebKitGTK/i.test(ua) && !/Chrome|Chromium|Edg|Android|Firefox/i.test(ua);
}

/**
 * 挂载独立 ACP 状态栏（极简单行结构，完全不依赖安全模式锁框逻辑）。
 *
 * 排布顺序：
 * `ACP 模式` → 模型下拉 → `上下文 XX%`（悬停弹窗）→ `缓存 XX.X%`（悬停弹窗）→
 * 官方额度双环胶囊（点击刷新）→ `✨ 换新会话` → 弹性留白 → `控制台` → `收起`。
 * 原「ACP 就绪 / 生成中」状态文字已收纳进控制台「控制中心」。
 */
export function mountAcpStatusBar(
  doc: Document,
  hooks: {
    onSelectModel?: (modelId: string) => void;
    onFreshSession?: () => void;
    /** 打开「用量与控制台」弹窗（指定 tab 时直达对应页签；缺省时由控制台开关按上次页签记忆切换开合）。 */
    onOpenConsole?: (tab?: ConsoleTab) => void;
    /** 零可用节点时点击「待添加运行节点」或账号胶囊，直达控制台添加远端节点。 */
    onOpenAddNode?: () => void;
    /** 打开「提示词查看器」（上下文悬停卡片末尾的入口）。 */
    onInspectPrompts?: (opts: { sessionId?: string; chatKey?: string; nodeId?: string }) => void;
    /** 人类手动点击状态栏额度胶囊时触发一次按需获取（绝不自动轮询）。 */
    onRefreshQuota?: () => void;
    onBlocked?: () => void;
    onToggleCollapsed?: (collapsed: boolean) => void;
  } = {},
): AcpStatusBarHandle {
  doc.getElementById(ACP_STATUS_BAR_ID)?.remove();
  doc.getElementById(ACP_COLLAPSE_TRIGGER_ID)?.remove();
  doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
  doc.getElementById(ACP_POPOVER_PORTAL_ID)?.remove();

  const root = createNode(doc, 'div', 'agy-acp-status-bar');
  root.id = ACP_STATUS_BAR_ID;
  root.dataset.engineMode = 'acp';

  /* ---------------- 唯一一行：按顺序排布 ---------------- */
  const row = createNode(doc, 'div', 'agy-acp-row agy-acp-status-row');

  // 1. ACP 模式胶囊（状态文案已移入控制台，本节点仅保留 data-acp-status 驱动生成脉动）
  const badge = createNode(doc, 'button', 'agy-acp-badge', ACP_MODE_BADGE_TEXT);
  badge.id = ACP_MODE_BADGE_ID;
  badge.dataset.acpMode = 'true';
  badge.dataset.acpStatus = 'ready';
  badge.title = ACP_MODE_BADGE_TOOLTIP;
  badge.type = 'button';
  const live = createNode(doc, 'span', 'agy-acp-live');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');

  // 2. 模型选择下拉菜单（紧贴 ACP 模式胶囊）
  const modelSelect = createNode(doc, 'select', 'agy-model-select');
  modelSelect.id = ACP_MODEL_SELECT_ID;
  modelSelect.dataset.agyAction = 'model-select';
  modelSelect.title = ACP_MODEL_SELECT_TOOLTIP;
  modelSelect.setAttribute('aria-label', ACP_MODEL_SELECT_TOOLTIP);

  const renderModelLoadingPlaceholder = (): void => {
    const placeholder = createNode(doc, 'option', undefined, ACP_MODEL_LOADING_LABEL);
    placeholder.value = '';
    placeholder.disabled = true;
    modelSelect.disabled = true;
    modelSelect.replaceChildren(placeholder);
    modelSelect.value = '';
  };

  // 3. 上下文百分比胶囊（纯原生 SVG 环形进度圈 + 悬停弹出「上下文窗口」卡片）
  const contextBadge = createNode(doc, 'button', 'agy-acp-context-badge');
  contextBadge.id = ACP_CONTEXT_BADGE_ID;
  contextBadge.type = 'button';
  contextBadge.dataset.agyAction = 'open-console-usage';
  contextBadge.dataset.level = 'normal';
  contextBadge.setAttribute('role', 'status');
  contextBadge.setAttribute('aria-live', 'polite');
  const contextRingSlot = createNode(doc, 'span', 'agy-ring-slot');
  const contextTextNode = createNode(doc, 'span', 'agy-acp-context-text', '上下文 --');
  contextBadge.append(contextRingSlot, contextTextNode);

  // 4. 缓存命中率胶囊（纯原生 SVG 环形进度圈 + 悬停弹出「Token 用量」卡片）
  const cacheBadge = createNode(doc, 'button', 'agy-acp-cache-badge');
  cacheBadge.id = ACP_CACHE_BADGE_ID;
  cacheBadge.type = 'button';
  cacheBadge.dataset.agyAction = 'open-console-usage';
  cacheBadge.dataset.level = 'normal';
  cacheBadge.setAttribute('role', 'status');
  cacheBadge.setAttribute('aria-live', 'polite');
  const cacheRingSlot = createNode(doc, 'span', 'agy-ring-slot');
  const cacheTextNode = createNode(doc, 'span', 'agy-acp-cache-text', '缓存 --');
  cacheBadge.append(cacheRingSlot, cacheTextNode);

  // 5. 官方剩余额度双环胶囊（平时不轮询，点击按需获取并呈现清晰旋转加载态）
  const quotaBadge = createNode(doc, 'button', 'agy-acp-quota-badge');
  quotaBadge.id = ACP_QUOTA_BADGE_ID;
  quotaBadge.type = 'button';
  quotaBadge.dataset.agyAction = 'refresh-quota';
  quotaBadge.dataset.loading = 'false';
  const quota5hSlot = createNode(doc, 'span', 'agy-acp-quota-item');
  const quota5hRing = createNode(doc, 'span', 'agy-ring-slot');
  const quota5hText = createNode(doc, 'span', 'agy-acp-quota-text', '5h --');
  quota5hSlot.append(quota5hRing, quota5hText);
  const quotaSep = createNode(doc, 'span', 'agy-acp-quota-sep', '|');
  const quotaWeekSlot = createNode(doc, 'span', 'agy-acp-quota-item');
  const quotaWeekRing = createNode(doc, 'span', 'agy-ring-slot');
  const quotaWeekText = createNode(doc, 'span', 'agy-acp-quota-text', '周 --');
  quotaWeekSlot.append(quotaWeekRing, quotaWeekText);
  quotaBadge.append(quota5hSlot, quotaSep, quotaWeekSlot);

  // 6. ✨ 换新会话按钮
  const freshSessionButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-fresh-session',
    ACP_FRESH_SESSION_BUTTON_TEXT,
  );
  freshSessionButton.type = 'button';
  freshSessionButton.id = 'agy-acp-fresh-session-btn';
  freshSessionButton.dataset.agyAction = 'fresh-session';
  freshSessionButton.dataset.armed = 'false';
  freshSessionButton.dataset.compactText = ACP_FRESH_SESSION_BUTTON_TEXT.replace(/^✨\s*/, '');
  freshSessionButton.title = ACP_FRESH_SESSION_BUTTON_TEXT;

  // 6b. 「无状态」警示徽章（默认隐藏，仅 stateless 策略下显示，防忘关）
  const statelessBadge = createNode(
    doc,
    'span',
    ACP_STATELESS_BADGE_CLASS + ' agy-hidden',
    ACP_STATELESS_BADGE_TEXT,
  );
  statelessBadge.id = ACP_STATELESS_BADGE_ID;
  statelessBadge.dataset.policy = 'stateless';
  statelessBadge.dataset.activePolicy = 'sticky';
  statelessBadge.dataset.visible = 'false';
  statelessBadge.title = ACP_STATELESS_BADGE_TOOLTIP;
  safeSetAttribute(statelessBadge, 'aria-label', ACP_STATELESS_BADGE_TOOLTIP);
  safeSetAttribute(statelessBadge, 'role', 'status');

  // 6c. 方案 C「距上轮间隔 / 缓存热度指示灯」（默认隐藏，零 setInterval）
  const freshnessPill = createNode(doc, 'span', ACP_FRESHNESS_PILL_CLASS + ' agy-hidden', '');
  freshnessPill.id = ACP_FRESHNESS_PILL_ID;
  freshnessPill.dataset.heat = 'hidden';
  safeSetAttribute(freshnessPill, 'role', 'status');
  safeSetAttribute(freshnessPill, 'aria-live', 'polite');

  // 弹性留白：将「控制台」与「收起」成组靠向行末
  const spacer = createNode(doc, 'span', 'agy-acp-spacer');
  spacer.setAttribute('aria-hidden', 'true');

  // 7. 控制台按钮（与收起按钮紧邻）
  const consoleToggleButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-console-toggle',
    CONSOLE_TOGGLE_BUTTON_TEXT,
  );
  consoleToggleButton.type = 'button';
  consoleToggleButton.id = CONSOLE_TOGGLE_BUTTON_ID;
  consoleToggleButton.dataset.agyAction = 'open-console';
  consoleToggleButton.title = CONSOLE_TOGGLE_BUTTON_TOOLTIP;
  consoleToggleButton.setAttribute('aria-label', CONSOLE_TOGGLE_BUTTON_TOOLTIP);

  // 8. 收起按钮
  const collapseButton = createNode(
    doc,
    'button',
    'agy-acp-btn agy-acp-collapse',
    ACP_COLLAPSE_TEXT,
  );
  collapseButton.type = 'button';
  collapseButton.dataset.agyAction = 'collapse';
  collapseButton.setAttribute('aria-expanded', 'true');
  collapseButton.title = ACP_COLLAPSE_TOOLTIP;

  // 收起态紧凑恢复胶囊：收进快捷回复按钮栏（与 HELP / New Chat 同行），零额外占行。
  const collapseTrigger = createNode(
    doc,
    'button',
    'qr--button menu_button interactable agy-acp-collapse-trigger',
  );
  collapseTrigger.type = 'button';
  collapseTrigger.id = ACP_COLLAPSE_TRIGGER_ID;
  collapseTrigger.dataset.agyAction = 'expand-acp-bar';
  collapseTrigger.dataset.status = 'ready';
  collapseTrigger.title = ACP_EXPAND_TOOLTIP;
  collapseTrigger.setAttribute('aria-label', ACP_EXPAND_TOOLTIP);
  const triggerDot = createNode(doc, 'span', 'agy-acp-trigger-dot');
  const triggerLabel = createNode(doc, 'span', 'agy-acp-trigger-label', 'ACP');
  collapseTrigger.append(triggerDot, triggerLabel);

  // 悬浮详情卡片浮动门户（挂在 body，彻底免受祖先 overflow 裁切）
  const popoverPortal = createNode(doc, 'div', 'agy-acp-popover-portal agy-hidden');
  popoverPortal.id = ACP_POPOVER_PORTAL_ID;
  popoverPortal.dataset.kind = '';
  // 触控模式下点按卡片内部（含「查看提示词 ›」/「查看用量统计 ›」）绝不触发外部关闭。
  popoverPortal.dataset.agyPopoverKeep = 'true';
  popoverPortal.setAttribute('role', 'tooltip');
  doc.body?.append(popoverPortal);

  row.append(
    badge,
    modelSelect,
    contextBadge,
    cacheBadge,
    quotaBadge,
    freshSessionButton,
    statelessBadge,
    freshnessPill,
    spacer,
    consoleToggleButton,
    collapseButton,
  );
  root.append(row, live);
  const exclusive = [modelSelect, contextBadge, cacheBadge, freshSessionButton, statelessBadge, freshnessPill];
  for (const control of exclusive) {
    control.dataset.acpExclusive = 'true';
    const block = (event: Event) => {
      if (root.dataset.route !== 'external' && root.dataset.route !== 'switching') return;
      if (event.type === 'keydown' && (event as KeyboardEvent).key === 'Tab') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'click' || event.type === 'keydown' || event.type === 'change') hooks.onBlocked?.();
    };
    for (const type of ['pointerdown', 'mousedown', 'click', 'keydown', 'change', 'pointerenter', 'focus']) {
      control.addEventListener(type, block, true);
    }
  }

  /* ---------------- 本地渲染状态 ---------------- */
  let collapsed = false;
  let lastContextText = '';
  let lastContextUsage: AcpContextUsage | null = null;
  let lastContextBreakdown: AcpContextBreakdown | null = null;
  let lastUsageOverview: AcpUsageOverview | null = null;
  let lastTurnUsage: AcpUsageLike | null = null;
  let lastQuotaSnapshot: OfficialQuotaSnapshot | null = null;
  /** 当前「✨ 换新会话」按钮的四态（setSessionRefreshHint 恢复 title 时复用）。 */
  let currentFreshState: AcpFreshSessionState = 'idle';
  /** 最近一次下发的缓存保鲜估算（本地每分钟文本刷新与可见性重绘共用）。 */
  let lastCacheFreshness: AcpCacheFreshnessInfo | null = null;
  let quotaLoading = false;
  let selectedModelForQuota = '';
  /** 额度胶囊 tooltip 首行展示的当前登录账号名（网页登录 / 账号刷新后同步）。 */
  let lastAccountLabel = '';
  /**
   * 是否已确认登录（#8）。
   *
   * 为 `true` 且 `lastAccountLabel` 为空时，tooltip 首行展示
   * 「已登录（未读到邮箱）」，绝不回落成「未登录」。
   */
  let lastAuthenticated = false;
  /** 服务端确认零可用节点（绝不被网络异常回退误触发）。 */
  let noAvailableNodesState = false;
  let qrObserver: MutationObserver | null = null;
  /** 展开态父容器观察器（`#send_form` 的父节点）。 */
  let hostObserver: MutationObserver | null = null;
  /**
   * 状态栏是否已由调用方插入挂载位。
   *
   * 只有首次确认 root 真的连接在文档中之后，才会启用「被移出即插回」的自愈，
   * 避免在挂载方尚未插入时抢先把状态栏塞进 `doc.body`。
   */
  let mountedOnce = false;
  /** 重入锁：`ensureAcpTriggerMounted` 自身会改 `#send_form` 子树，必须防死循环。 */
  let remounting = false;
  let currentStatusCode = 'ready';

  /* ---------------- 悬浮卡片控制器（上下文窗口 / Token 用量） ---------------- */
  let activePopover: 'context' | 'cache' | null = null;
  let popoverCloseTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPopoverClose = (): void => {
    if (popoverCloseTimer !== null) {
      clearTimeout(popoverCloseTimer);
      popoverCloseTimer = null;
    }
  };

  const hidePopover = (): void => {
    cancelPopoverClose();
    activePopover = null;
    popoverPortal.dataset.kind = '';
    popoverPortal.classList.add('agy-hidden');
    contextBadge.classList.remove('is-popover-open');
    cacheBadge.classList.remove('is-popover-open');
  };

  const scheduleHidePopover = (): void => {
    cancelPopoverClose();
    popoverCloseTimer = setTimeout(() => {
      popoverCloseTimer = null;
      hidePopover();
    }, 180);
  };

  /** 读取当前视口尺寸：优先注入的 window，其次全局，最后回落到安全默认值。 */
  const readPopoverViewport = (): { width: number; height: number } => {
    const candidates = [
      (globalThis as { window?: { innerWidth?: number; innerHeight?: number } }).window,
      globalThis as { innerWidth?: number; innerHeight?: number },
    ];
    for (const candidate of candidates) {
      const width = Number(candidate?.innerWidth);
      const height = Number(candidate?.innerHeight);
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        return { width, height };
      }
    }
    return { width: 1280, height: 720 };
  };

  /** 距视口边缘的固定安全留白：整张卡片四边必须 100% 落在视口内。 */
  const POPOVER_VIEWPORT_GUTTER = 8;
  /** 卡片与锚点胶囊之间的间距。 */
  const POPOVER_ANCHOR_GAP = 8;
  /** 卡片高度的安全预估值（无真实布局的 Fake DOM 下回落到此值）。 */
  const POPOVER_FALLBACK_CARD_HEIGHT = 224;
  /** 测量卡片实际高度；布局不可用时回落到安全预估值。 */
  const measurePopoverHeight = (): number => {
    try {
      const candidate = popoverPortal as unknown as {
        getBoundingClientRect?: () => { height?: number };
        offsetHeight?: number;
      };
      if (typeof candidate.getBoundingClientRect === 'function') {
        const height = Number(candidate.getBoundingClientRect()?.height);
        if (Number.isFinite(height) && height > 0) return Math.round(height);
      }
      const offset = Number(candidate.offsetHeight);
      if (Number.isFinite(offset) && offset > 0) return Math.round(offset);
    } catch {
      // 非浏览器布局环境：直接回落到安全预估值。
    }
    return POPOVER_FALLBACK_CARD_HEIGHT;
  };

  /**
   * 把悬浮卡片放进视口内的 `top` + `left` 像素坐标。
   *
   * 酒馆手机端会把 `body` 设为 `position: fixed` 且 `html` 高度退化为 0，
   * 任何依赖 `bottom` 的定位都会相对退化的包含块计算而飞到视口之外，
   * 因此这里彻底弃用 `bottom`，只用**视口尺寸**推导明确的 `top` 像素值：
   *
   * - 优先摆在锚点之前（{@link POPOVER_ANCHOR_GAP} 之上）；
   * - 空间不足时改摆在锚点之后；
   * - 最后严格夹紧在 `[gutter, vh - 卡片高度 - gutter]`，四边全部可见。
   */
  const positionPopover = (anchor: HTMLElement): void => {
    if (typeof anchor.getBoundingClientRect !== 'function') return;
    const view = readPopoverViewport();
    const vw = view.width;
    const vh = view.height;
    const rect = anchor.getBoundingClientRect();
    let anchorTop = rect.top;
    if (typeof root.getBoundingClientRect === 'function') {
      try {
        const barRect = root.getBoundingClientRect();
        if (
          Number.isFinite(barRect.top) &&
          Number.isFinite(barRect.height) &&
          barRect.height > 0 &&
          barRect.top > 0
        ) {
          anchorTop = Math.min(anchorTop, barRect.top);
        }
      } catch {
        // 非浏览器布局环境忽略状态栏边界测量。
      }
    }
    const cardWidth = Math.min(360, Math.max(240, vw - 16));
    popoverPortal.style.width = cardWidth + 'px';
    popoverPortal.style.maxHeight = '';
    popoverPortal.style.overflowY = '';
    const cardHeight = measurePopoverHeight();
    const spaceAbove = Math.floor(anchorTop - POPOVER_ANCHOR_GAP - POPOVER_VIEWPORT_GUTTER);
    const spaceBelow = Math.floor(vh - rect.bottom - POPOVER_ANCHOR_GAP - POPOVER_VIEWPORT_GUTTER);
    let finalTop: number;
    if (cardHeight <= spaceAbove) {
      finalTop = Math.round(anchorTop - cardHeight - POPOVER_ANCHOR_GAP);
    } else if (spaceAbove >= spaceBelow && spaceAbove >= 120) {
      // 窄屏大字号下卡片超出可用可视空间：限高并开启内部滚动，避免遮挡状态栏。
      popoverPortal.style.maxHeight = spaceAbove + 'px';
      popoverPortal.style.overflowY = 'auto';
      finalTop = POPOVER_VIEWPORT_GUTTER;
    } else {
      const belowTop = Math.round(rect.bottom + POPOVER_ANCHOR_GAP);
      const maxTop = Math.max(
        POPOVER_VIEWPORT_GUTTER,
        vh - cardHeight - POPOVER_VIEWPORT_GUTTER,
      );
      finalTop = Math.min(maxTop, Math.max(POPOVER_VIEWPORT_GUTTER, belowTop));
    }
    const maxLeft = Math.max(
      POPOVER_VIEWPORT_GUTTER,
      vw - cardWidth - POPOVER_VIEWPORT_GUTTER,
    );
    const finalLeft = Math.min(
      maxLeft,
      Math.max(POPOVER_VIEWPORT_GUTTER, Math.round(rect.left)),
    );
    popoverPortal.style.bottom = 'auto';
    popoverPortal.style.top = finalTop + 'px';
    popoverPortal.style.left = finalLeft + 'px';
  };

  const buildContextPopoverContent = (): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-popover-card agy-popover-context');
    const head = createNode(doc, 'div', 'agy-popover-head');
    const titleWrap = createNode(doc, 'div', 'agy-popover-title');
    const iconSlot = createNode(doc, 'span', 'agy-popover-icon');
    iconSlot.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
      '<path d="M12 2L2 7l10 5 10-5-10-5z" stroke-linejoin="round"/>' +
      '<path d="M2 12l10 5 10-5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M2 17l10 5 10-5" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>';
    titleWrap.append(iconSlot, createNode(doc, 'span', undefined, '上下文窗口'));

    const usage = lastContextUsage;
    const used = usage ? Math.max(0, usage.used) : 0;
    const size = usage ? Math.max(0, usage.size) : 0;
    const pct = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
    const summaryText =
      size > 0
        ? formatCompactTokenCount(used) +
          ' / ' +
          formatCompactTokenCount(size) +
          ' (' +
          formatPercent(pct) +
          ')'
        : '暂无数据';
    head.append(titleWrap, createNode(doc, 'span', 'agy-popover-ratio', summaryText));
    card.append(head);

    const bd = lastContextBreakdown;
    const prefixTokens = bd ? bd.prefixSystemTokens : 0;
    const inlineTokens = bd ? bd.inlineSystemTokens : 0;
    const userTokens = bd ? bd.userTokens : 0;
    const assistantTokens = bd ? bd.assistantTokens : 0;
    const overheadTokens = bd ? bd.frameworkOverheadTokens : used;
    const remainTokens = size > 0 ? Math.max(0, size - used) : 0;

    // 多色分段进度条（占整个窗口容量比例）
    const bar = createNode(doc, 'div', 'agy-popover-bar');
    const segDefs: Array<[number, string]> = [
      [prefixTokens, '#f97316'],
      [inlineTokens, '#8b9dc3'],
      [userTokens, '#a855f7'],
      [assistantTokens, '#60a5fa'],
      [overheadTokens, '#64748b'],
    ];
    for (const [tokens, color] of segDefs) {
      if (size <= 0 || tokens <= 0) continue;
      const seg = createNode(doc, 'i', 'agy-popover-seg');
      seg.style.width = Math.max(0.8, Math.min(100, (tokens / size) * 100)) + '%';
      seg.style.background = color;
      bar.append(seg);
    }
    card.append(bar);

    // 两列明细分项（总和严格等于 ACP 实测 used + 剩余可用 = size）
    const grid = createNode(doc, 'div', 'agy-popover-grid-2');
    const rows: Array<{ label: string; tokens: number; color: string; accent?: boolean }> = [
      { label: '前缀系统', tokens: prefixTokens, color: '#f97316' },
      { label: '内联注入', tokens: inlineTokens, color: '#8b9dc3' },
      { label: '用户消息', tokens: userTokens, color: '#a855f7' },
      { label: '模型回复', tokens: assistantTokens, color: '#60a5fa' },
      { label: 'ACP 框架', tokens: overheadTokens, color: '#64748b' },
      { label: '剩余可用', tokens: remainTokens, color: '#334155', accent: true },
    ];
    for (const item of rows) {
      const rowEl = createNode(doc, 'div', 'agy-popover-kv');
      const leftEl = createNode(doc, 'span', 'agy-popover-kv-label');
      const dot = createNode(doc, 'i', 'agy-popover-square');
      dot.style.background = item.color;
      leftEl.append(dot, createNode(doc, 'span', undefined, item.label));
      const valEl = createNode(
        doc,
        'span',
        'agy-popover-kv-val' + (item.accent ? ' is-accent' : ''),
        size > 0 ? formatCompactTokenCount(item.tokens) : '--',
      );
      rowEl.append(leftEl, valEl);
      grid.append(rowEl);
    }
    card.append(grid);

    const foot = createNode(
      doc,
      'div',
      'agy-popover-foot',
      size > 0 ? '总占用取自 ACP 实测 · 各段按消息权重对齐' : '发起对话后自动展示上下文构成',
    );
    card.append(foot);

    // 末尾操作行：与 Token 用量卡片的「查看用量统计 ›」完全对称，
    // 点击后立刻收起悬停卡片并打开提示词查看器。
    const bottom = createNode(doc, 'div', 'agy-popover-bottom');
    const spacer = createNode(doc, 'span', 'agy-popover-totals');
    const promptLink = createNode(
      doc,
      'button',
      'agy-popover-link agy-popover-link-prompts',
      ACP_PROMPT_INSPECTOR_LINK_TEXT,
    );
    promptLink.type = 'button';
    promptLink.dataset.agyAction = 'popover-open-prompts';
    promptLink.title = ACP_PROMPT_INSPECTOR_LINK_TOOLTIP;
    promptLink.setAttribute('aria-label', ACP_PROMPT_INSPECTOR_LINK_TOOLTIP);
    promptLink.addEventListener('click', (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      hidePopover();
      hooks.onInspectPrompts?.({});
    });
    bottom.append(spacer, promptLink);
    card.append(bottom);
    return card;
  };

  const buildCachePopoverContent = (): HTMLElement => {
    const card = createNode(doc, 'div', 'agy-popover-card agy-popover-cache');
    const head = createNode(doc, 'div', 'agy-popover-head');
    const titleWrap = createNode(doc, 'div', 'agy-popover-title');
    const iconSlot = createNode(doc, 'span', 'agy-popover-icon');
    iconSlot.innerHTML =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">' +
      '<ellipse cx="12" cy="5" rx="8" ry="3"/>' +
      '<path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/>' +
      '<path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/>' +
      '</svg>';
    const ov = lastUsageOverview;
    const scopeLabel = ov?.scope === 'chat' ? '当前会话' : '今日累计';
    titleWrap.append(iconSlot, createNode(doc, 'span', undefined, 'Token 用量'));
    head.append(titleWrap, createNode(doc, 'span', 'agy-popover-scope', scopeLabel));
    card.append(head);

    const total = ov ? ov.totalTokens : 0;
    const cached = ov ? ov.cachedReadTokens : 0;
    const uncached = ov ? ov.newInputTokens : 0;
    const output = ov ? ov.outputTokens : 0;
    const hitRate = ov?.cacheHitRate ?? computeAcpCacheHit(lastTurnUsage)?.percent ?? null;

    const hero = createNode(doc, 'div', 'agy-popover-hero');
    const heroNumWrap = createNode(doc, 'div', 'agy-popover-hero-num');
    heroNumWrap.append(
      createNode(doc, 'strong', 'agy-popover-big', formatIntegerWithCommas(total)),
      createNode(doc, 'span', 'agy-popover-unit', 'toks'),
    );
    const hitBadge = createNode(
      doc,
      'span',
      'agy-popover-hit-badge',
      hitRate !== null ? formatPercent(hitRate) : '--',
    );
    hero.append(heroNumWrap, hitBadge);
    card.append(hero);

    // 三色占比进度条（蓝=缓存读取、灰蓝=未缓存输入、浅灰=输出）
    const bar = createNode(doc, 'div', 'agy-popover-bar');
    const denom = cached + uncached + output;
    if (denom > 0) {
      const segs: Array<[number, string]> = [
        [cached, '#4f86f7'],
        [uncached, '#64748b'],
        [output, '#94a3b8'],
      ];
      for (const [val, color] of segs) {
        if (val <= 0) continue;
        const seg = createNode(doc, 'i', 'agy-popover-seg');
        seg.style.width = Math.max(1, (val / denom) * 100) + '%';
        seg.style.background = color;
        bar.append(seg);
      }
    }
    card.append(bar);

    // 三列构成明细
    const cols = createNode(doc, 'div', 'agy-popover-grid-3');
    const makeMetric = (label: string, val: number): HTMLElement => {
      const box = createNode(doc, 'div', 'agy-popover-metric');
      box.append(createNode(doc, 'div', 'agy-popover-metric-label', label));
      const vRow = createNode(doc, 'div', 'agy-popover-metric-val');
      vRow.append(
        createNode(doc, 'strong', undefined, formatCompactTokenCount(val)),
        createNode(doc, 'span', 'agy-popover-unit', ' toks'),
      );
      box.append(vRow);
      return box;
    };
    cols.append(
      makeMetric('缓存读取', cached),
      makeMetric('未缓存输入', uncached),
      makeMetric('输出', output),
    );
    card.append(cols);

    // 底部行：今日用量 / 本月用量 + 查看用量统计 ›
    const bottom = createNode(doc, 'div', 'agy-popover-bottom');
    const totalsGroup = createNode(doc, 'div', 'agy-popover-totals');
    totalsGroup.append(
      makeMetric('今日用量', ov ? ov.todayTotalTokens : 0),
      makeMetric('本月用量', ov ? ov.monthTotalTokens : 0),
    );
    const linkBtn = createNode(doc, 'button', 'agy-popover-link', '查看用量统计 ›');
    linkBtn.type = 'button';
    linkBtn.dataset.agyAction = 'popover-open-usage';
    linkBtn.addEventListener('click', (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      hidePopover();
      hooks.onOpenConsole?.('usage');
    });
    bottom.append(totalsGroup, linkBtn);
    card.append(bottom);

    return card;
  };

  /** 气泡渲染：额度胶囊已彻底移除悬浮卡片，只剩上下文与缓存两种情况。 */
  const renderActivePopover = (): void => {
    if (!activePopover || collapsed) return;
    const content =
      activePopover === 'context'
        ? buildContextPopoverContent()
        : buildCachePopoverContent();
    popoverPortal.replaceChildren(content);
    popoverPortal.dataset.kind = activePopover;
    popoverPortal.classList.remove('agy-hidden');
    contextBadge.classList.toggle('is-popover-open', activePopover === 'context');
    cacheBadge.classList.toggle('is-popover-open', activePopover === 'cache');
    const kind = activePopover;
    const anchor = kind === 'context' ? contextBadge : cacheBadge;
    positionPopover(anchor);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (activePopover === kind && !collapsed) {
          positionPopover(anchor);
        }
      });
    }
  };

  const openPopover = (kind: 'context' | 'cache'): void => {
    if (collapsed) return;
    cancelPopoverClose();
    activePopover = kind;
    renderActivePopover();
  };

  /* ---------------- 触控 / 无悬停环境识别 ---------------- */

  /** 最近一次指针交互的类型与时间戳（触控合成 mouseenter 的判定依据）。 */
  let lastPointerType = '';
  let lastPointerAt = 0;
  /** 最近一次指针类型为 mouse 的时间戳：真实鼠标交互优先，绝不误判为触控。 */
  let lastMouseAt = 0;
  /** 触控指针类型的有效期：超过该窗口的旧记录不再影响判定。 */
  const TOUCH_POINTER_TTL_MS = 800;

  const isPointerKind = (value: unknown): value is 'touch' | 'pen' | 'mouse' =>
    value === 'touch' || value === 'pen' || value === 'mouse';

  /** 记录胶囊上的最近一次指针类型（触控设备点按时为 touch / pen）。 */
  const recordPointerType = (event: Event): void => {
    const pointerType = (event as PointerEvent)?.pointerType;
    if (!isPointerKind(pointerType)) return;
    lastPointerType = pointerType;
    lastPointerAt = Date.now();
    if (pointerType === 'mouse') lastMouseAt = lastPointerAt;
  };

  /** 无悬停媒体查询是否命中（触屏 / 手写笔设备；不支持则视为有悬停）。 */
  const prefersNoHover = (): boolean => {
    const candidates = [
      (globalThis as { window?: { matchMedia?: unknown } }).window,
      globalThis as { matchMedia?: unknown },
    ];
    for (const candidate of candidates) {
      const matchMedia = candidate?.matchMedia as
        | ((query: string) => { matches?: boolean } | null)
        | undefined;
      if (typeof matchMedia !== 'function') continue;
      try {
        const result = matchMedia.call(candidate, '(hover: none), (pointer: coarse)');
        if (result && typeof result === 'object' && 'matches' in result) {
          return result.matches === true;
        }
      } catch {
        // 媒体查询不被支持：继续尝试下一个候选对象。
      }
    }
    return false;
  };

  /**
   * 当前交互是否属于触控 / 无悬停模式。
   *
   * - 最近 {@link TOUCH_POINTER_TTL_MS} 内胶囊上出现过 `touch` / `pen` 指针 → 触控；
   * - 或环境本身无悬停（`hover: none` / `pointer: coarse`），且最近没有鼠标指针；
   * - 桌面鼠标交互永远返回 false，保持既有的悬停手感。
   */
  const isTouchLikeInteraction = (): boolean => {
    const now = Date.now();
    const recentPointer =
      lastPointerType && now - lastPointerAt <= TOUCH_POINTER_TTL_MS
        ? lastPointerType
        : '';
    if (recentPointer === 'touch' || recentPointer === 'pen') return true;
    if (recentPointer === 'mouse') return false;
    if (lastMouseAt > 0 && now - lastMouseAt <= TOUCH_POINTER_TTL_MS) return false;
    return prefersNoHover();
  };

  /**
   * 触控模式下由 click 稳定驱动的胶囊切换。
   *
   * 同一 kind 已展开则收起；否则直接展开对应卡片，绝不误开控制台。
   */
  const togglePopoverForTouch = (kind: 'context' | 'cache'): void => {
    if (collapsed) return;
    if (activePopover === kind && !popoverPortal.classList.contains('agy-hidden')) {
      hidePopover();
      return;
    }
    openPopover(kind);
  };

  /** 触控模式下点按卡片 / 胶囊之外的任意位置即收起卡片。 */
  const isInsidePopoverTree = (node: unknown): boolean => {
    const target = node as { closest?: (selector: string) => unknown } | null;
    if (target && typeof target.closest === 'function') {
      try {
        if (target.closest('[data-agy-popover-keep]')) return true;
      } catch {
        // 选择器不被支持时回落到下面的包含关系判定。
      }
    }
    const container = target as unknown as (Node & { parentElement?: unknown }) | null;
    let cursor: any = container;
    while (cursor) {
      if (cursor === popoverPortal || cursor === contextBadge || cursor === cacheBadge) {
        return true;
      }
      cursor = cursor.parentElement ?? cursor.parentNode ?? null;
    }
    return false;
  };

  const onPopoverDocDismiss = (event: Event): void => {
    if (!activePopover) return;
    if (!isTouchLikeInteraction()) return;
    if (isInsidePopoverTree(event?.target)) return;
    hidePopover();
  };

  const onBadgePointerDown = (event: Event): void => recordPointerType(event);

  // 红线：额度胶囊不再挂任何气泡，因此只为上下文 / 缓存胶囊登记指针类型。
  for (const badge of [contextBadge, cacheBadge]) {
    badge.addEventListener('pointerdown', onBadgePointerDown);
  }
  doc.addEventListener('pointerdown', onPopoverDocDismiss);
  doc.addEventListener('click', onPopoverDocDismiss);

  contextBadge.addEventListener('mouseenter', () => {
    // 触控设备会先合成 mouseenter：触控模式下忽略，交给 click 稳定切换。
    if (isTouchLikeInteraction()) return;
    openPopover('context');
  });
  contextBadge.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });
  cacheBadge.addEventListener('mouseenter', () => {
    if (isTouchLikeInteraction()) return;
    openPopover('cache');
  });
  cacheBadge.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });
  popoverPortal.addEventListener('mouseenter', () => cancelPopoverClose());
  popoverPortal.addEventListener('mouseleave', () => {
    if (isTouchLikeInteraction()) return;
    scheduleHidePopover();
  });

  const onPopoverDocKeyDown = (event: Event): void => {
    if (!activePopover) return;
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape' || key === 'Esc') hidePopover();
  };
  doc.addEventListener('keydown', onPopoverDocKeyDown);

  const syncTriggerSummary = (): void => {
    const route = root.dataset.route;
    const external = route === 'external' || route === 'switching';
    collapseTrigger.title = external ? '当前正在使用外部 API，ACP 未接管；点击展开可一键切回 ACP' : ACP_EXPAND_TOOLTIP;
    collapseTrigger.setAttribute('aria-label', collapseTrigger.title);
    triggerLabel.textContent = !external && route !== 'unknown' && lastContextText ? 'ACP · ' + lastContextText : 'ACP';
    collapseTrigger.dataset.status = external ? 'external' : route === 'unknown' ? 'unknown' : currentStatusCode;
  };

  const stopQrObserver = (): void => {
    if (qrObserver) {
      try {
        qrObserver.disconnect();
      } catch {
        // ignore
      }
      qrObserver = null;
    }
  };

  /**
   * 稳定观察宿主：`#send_form` 是酒馆输入区的稳定父容器。
   *
   * 红线：**绝不**把观察器挂在 `#qr--bar` 上——SillyTavern 的 `ButtonUi.refresh()`
   * 会整块 `remove()` 旧 `#qr--bar` 再插入一个全新节点，挂在它自身的观察器
   * 随之一起失效，收起胶囊会永久丢失在已销毁的旧子树里。
   */
  const resolveStableHost = (): HTMLElement | null => {
    const sendForm = doc.getElementById('send_form');
    if (sendForm) return sendForm;
    return (doc.body as HTMLElement | null) ?? null;
  };

  /** 收起态自愈：胶囊断链或不在可见按钮行内时立即原位重挂（带重入锁）。 */
  const healCollapsedTrigger = (): void => {
    if (!collapsed || remounting) return;
    const buttons = findVisibleQrButtons(doc);
    // 有可见按钮行时胶囊必须恰在其中；无可见按钮行时必须落在回退行内。
    const inVisibleButtons = buttons !== null && collapseTrigger.parentElement === buttons;
    const inFallback =
      buttons === null && collapseTrigger.parentElement === doc.getElementById(ACP_FALLBACK_BAR_ID);
    if (isNodeConnected(doc, collapseTrigger) && (inVisibleButtons || inFallback)) return;
    remounting = true;
    try {
      ensureAcpTriggerMounted(doc, collapseTrigger);
    } catch {
      // 受限环境重挂失败绝不抛出：下一次自愈检查会再次尝试。
    } finally {
      remounting = false;
    }
    // 重挂过程中若观察器因宿主替换被清空，确保它仍处于监听状态。
    if (!qrObserver) startQrObserver();
  };

  const startQrObserver = (): void => {
    stopQrObserver();
    const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof MO !== 'function') return;
    const host = resolveStableHost();
    if (!host) return;
    try {
      qrObserver = new MO(() => {
        healCollapsedTrigger();
      });
      qrObserver.observe(host, { childList: true, subtree: true });
    } catch {
      qrObserver = null;
    }
  };

  /**
   * 展开态自愈：把状态栏根节点插回 `#send_form` 之前。
   *
   * 第三方脚本（或 DOM 重建）把 `#agy-tavern-status-bar` 移出文档时，
   * 这里负责把它原位插回；无 `#send_form` 时回退到 `doc.body`。
   */
  const reattachStatusBar = (): void => {
    if (collapsed || isNodeConnected(doc, root)) return;
    if (!mountedOnce) return;
    const anchor = doc.getElementById('send_form');
    try {
      if (anchor?.parentElement) anchor.parentElement.insertBefore(root, anchor);
      else doc.body.append(root);
    } catch {
      // 受限环境插入失败绝不抛出：下一次自愈检查会再次尝试。
    }
  };

  const stopHostObserver = (): void => {
    if (hostObserver) {
      try {
        hostObserver.disconnect();
      } catch {
        // ignore
      }
      hostObserver = null;
    }
  };

  /** 展开态父容器观察器（零轮询，只监听 `#form_sheld` / `#send_form` 的直接子节点变化）。 */
  const startHostObserver = (): void => {
    stopHostObserver();
    // 只在状态栏首次插入挂载位之后才开始观察（避免观察自身插入动作）。
    if (collapsed || !mountedOnce) return;
    const MO = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof MO !== 'function') return;
    const sendForm = doc.getElementById('send_form');
    const host: Element | null = sendForm?.parentElement ?? sendForm ?? doc.body ?? null;
    if (!host) return;
    try {
      hostObserver = new MO(() => {
        if (collapsed) return;
        reattachStatusBar();
      });
      hostObserver.observe(host, { childList: true });
    } catch {
      hostObserver = null;
    }
  };

  /**
   * 收起 / 展开状态栏。
   *
   * 收起时彻底隐藏整条 `#agy-tavern-status-bar`，把紧凑恢复胶囊挂进快捷回复栏
   * （与 `HELP` / `New Chat` 同行），真正释放整行空间；点击胶囊即刻还原展开。
   */
  /**
   * 暂停态显隐唯一切换点（只改类名，绝不销毁节点）。
   *
   * 隐藏时顺手收起悬浮卡片，避免一个被隐藏的状态栏仍挂着可见气泡。
   */
  const setPausedHidden = (hidden: boolean): void => {
    const want = hidden === true;
    root.classList.toggle(ACP_PAUSED_HIDDEN_CLASS, want);
    collapseTrigger.classList.toggle(ACP_PAUSED_HIDDEN_CLASS, want);
    doc.getElementById(ACP_FALLBACK_BAR_ID)?.classList.toggle(
      ACP_PAUSED_HIDDEN_CLASS,
      want,
    );
    if (want) { hidePopover(); hideModelMenu(); }
  };

  const setCollapsed = (next: boolean): void => {
    collapsed = next === true;
    if (collapsed) { hidePopover(); hideModelMenu(); }
    root.dataset.collapsed = collapsed ? 'true' : 'false';
    root.classList.toggle('agy-hidden', collapsed);
    collapseButton.textContent = collapsed ? ACP_EXPAND_TEXT : ACP_COLLAPSE_TEXT;
    collapseButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    collapseButton.title = collapsed ? ACP_EXPAND_TOOLTIP : ACP_COLLAPSE_TOOLTIP;
    if (collapsed) {
      syncTriggerSummary();
      ensureAcpTriggerMounted(doc, collapseTrigger);
      startQrObserver();
      stopHostObserver();
    } else {
      stopQrObserver();
      collapseTrigger.remove();
      doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
      reattachStatusBar();
      if (mountedOnce) startHostObserver();
    }
    hooks.onToggleCollapsed?.(collapsed);
  };

  /**
   * 切换「✨ 换新会话」按钮的四态外观。
   *
   * - idle：默认文案，可点击（生成期由 .is-busy 做视觉禁用，点击仍会给出可读提示）；
   * - armed：原位二次确认态，可点击；
   * - pending：请求在路上，原生 disabled +「换新中…」，双击绝对无效；
   * - done：成功确认态，可点击（再次点击会重新走第 1 次武装）。
   */
  const setFreshSessionState = (state: AcpFreshSessionState): void => {
    const next: AcpFreshSessionState =
      state === 'armed' || state === 'pending' || state === 'done' ? state : 'idle';
    currentFreshState = next;
    const armed = next === 'armed';
    freshSessionButton.dataset.armed = armed ? 'true' : 'false';
    freshSessionButton.dataset.freshState = next;
    freshSessionButton.classList.toggle('is-armed', armed);
    freshSessionButton.classList.toggle('is-pending', next === 'pending');
    freshSessionButton.classList.toggle('is-done', next === 'done');
    freshSessionButton.disabled = next === 'pending';
    // 极简 Fake DOM 可能不实现属性助手：一律走容错包装，绝不让状态切换抛错。
    safeSetAttribute(freshSessionButton, 'aria-pressed', armed ? 'true' : 'false');
    if (next === 'pending') {
      safeSetAttribute(freshSessionButton, 'aria-busy', 'true');
      freshSessionButton.textContent = ACP_FRESH_SESSION_PENDING_TEXT;
      freshSessionButton.dataset.compactText = '';
      freshSessionButton.title = ACP_FRESH_SESSION_PENDING_TEXT;
      return;
    }
    safeRemoveAttribute(freshSessionButton, 'aria-busy');
    if (next === 'done') {
      freshSessionButton.textContent = ACP_FRESH_SESSION_DONE_TEXT;
      freshSessionButton.dataset.compactText = '';
      freshSessionButton.title = ACP_FRESH_SESSION_SUCCESS_TEXT;
      return;
    }
    freshSessionButton.textContent = armed
      ? ACP_FRESH_SESSION_ARMED_TEXT
      : ACP_FRESH_SESSION_BUTTON_TEXT;
    freshSessionButton.dataset.compactText = armed
      ? ''
      : ACP_FRESH_SESSION_BUTTON_TEXT.replace(/^✨\s*/, '');
    // 带提醒圆点时 title 必须保留原因文案，绝不被四态切换顺手抹掉。
    const hintTitle = freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG] === 'true'
      ? String(freshSessionButton.title ?? '')
      : '';
    if (hintTitle) {
      freshSessionButton.title = hintTitle;
    } else {
      freshSessionButton.title = armed
        ? ACP_FRESH_SESSION_ARMED_TEXT
        : ACP_FRESH_SESSION_BUTTON_TEXT;
    }
  };

  /** 兼容入口：既有单测与外部调用只用布尔语义。 */
  const setFreshSessionArmed = (next: boolean): void => {
    setFreshSessionState(next === true ? 'armed' : 'idle');
  };

  let currentSessionPolicy: AcpSessionPolicy = 'sticky';
  let currentAutoRefreshConfig: AcpAutoRefreshConfig = createDefaultAcpAutoRefreshConfig();
  let currentSessionTurnCount = 0;
  let currentRefreshHint: AcpSessionRefreshHint | null = null;

  const formatAutoRefreshProgressText = (): string => {
    if (currentSessionPolicy !== 'auto_refresh') return '';
    const parts: string[] = [];
    if (currentAutoRefreshConfig.byTurns) {
      parts.push(
        '已聊 ' +
          String(currentSessionTurnCount) +
          '/' +
          String(currentAutoRefreshConfig.maxTurns) +
          ' 轮',
      );
    }
    if (currentAutoRefreshConfig.byContext) {
      parts.push(
        '上下文阈值 ' +
          String(Math.round(currentAutoRefreshConfig.maxContextTokens / 1000)) +
          'K',
      );
    }
    return parts.length > 0 ? '定期换新：' + parts.join(' · ') : '';
  };

  const syncFreshSessionTitle = (): void => {
    const progress = formatAutoRefreshProgressText();
    if (currentRefreshHint) {
      const reason = String(currentRefreshHint.message ?? '').trim();
      const base = reason
        ? reason + ACP_FRESH_SESSION_HINT_SUFFIX
        : ACP_FRESH_SESSION_BUTTON_TEXT + ACP_FRESH_SESSION_HINT_SUFFIX;
      freshSessionButton.title = progress ? base + '（' + progress + '）' : base;
      return;
    }
    if (currentFreshState === 'done') {
      freshSessionButton.title = ACP_FRESH_SESSION_SUCCESS_TEXT;
      return;
    }
    if (currentFreshState === 'armed') {
      freshSessionButton.title = ACP_FRESH_SESSION_ARMED_TEXT;
      return;
    }
    freshSessionButton.title = progress
      ? ACP_FRESH_SESSION_BUTTON_TEXT + '（' + progress + '）'
      : ACP_FRESH_SESSION_BUTTON_TEXT;
  };

  /**
   * 「✨ 换新会话」智能提醒微高亮。
   *
   * hint 非空时给按钮打上 data-refresh-hint 标记（CSS 画一枚温和呼吸圆点），
   * 并把原因文案拼进 title；hint 为空时移除标记并恢复四态文案的原始 title。
   * 红线：只改属性与文本，绝不发请求、绝不弹窗、绝不打断生成。
   */
  const setSessionRefreshHint = (hint: AcpSessionRefreshHint | null): void => {
    const normalized = hint === null ? null : normalizeAcpSessionRefreshHint(hint);
    currentRefreshHint = normalized;
    try {
      if (normalized) {
        freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG] = 'true';
        syncFreshSessionTitle();
        return;
      }
      delete freshSessionButton.dataset[ACP_REFRESH_HINT_FLAG];
      // 恢复当前四态文案对应的原始 title（绝不留上一轮提醒的原因）。
      setFreshSessionState(currentFreshState);
      syncFreshSessionTitle();
    } catch {
      // 极简 Fake DOM 缺少 dataset 时静默跳过，绝不影响主链路。
    }
  };

  /**
   * 「无状态」警示徽章显隐（防忘关）。
   *
   * 仅 policy === 'stateless' 时显示，其余一律隐藏；不改变任何开关行为。
   */
  const setSessionPolicy = (policy: AcpSessionPolicy): void => {
    const next = normalizeAcpSessionPolicy(policy);
    currentSessionPolicy = next;
    const active = next === 'stateless';
    // data-policy 是徽章的**身份标记**（恒为 stateless），当前生效策略另存
    // 到 data-active-policy，避免样式选择器随策略漂移而失效。
    statelessBadge.dataset.policy = 'stateless';
    statelessBadge.dataset.activePolicy = next;
    statelessBadge.dataset.visible = active ? 'true' : 'false';
    statelessBadge.classList.toggle('agy-hidden', !active);
    syncFreshSessionTitle();
  };

  /** 更新定期自动换新进度提示（用于丰富换新按钮 tooltip）。 */
  const setAutoRefreshStatus = (
    config: AcpAutoRefreshConfig,
    sessionTurnCount: number,
  ): void => {
    currentAutoRefreshConfig = normalizeAcpAutoRefreshConfig(config);
    currentSessionTurnCount = Math.max(0, Math.trunc(Number(sessionTurnCount) || 0));
    syncFreshSessionTitle();
  };

  /**
   * 刷新方案 C「距上轮间隔 / 缓存热度指示灯」。
   *
   * 红线：**零 setInterval、零后台网络请求** —— 这里只按传入的时间戳重算纯文本；
   * 每分钟的文本刷新由调用方的单次 setTimeout 递归自调度负责。
   */
  const setCacheFreshness = (
    info: AcpCacheFreshnessInfo | null | undefined,
    nowMs?: number,
  ): void => {
    const normalized = info === null || info === undefined ? null : normalizeAcpCacheFreshness(info);
    lastCacheFreshness = normalized;
    const view = formatCacheFreshnessIndicator(normalized, nowMs ?? Date.now());
    freshnessPill.dataset.heat = view.heat;
    freshnessPill.textContent = view.text;
    const compactFreshness = view.text.replace(/^距(?=上轮)/, '');
    freshnessPill.dataset.compactText = compactFreshness !== view.text ? compactFreshness : '';
    freshnessPill.title = view.title;
    safeSetAttribute(freshnessPill, 'aria-label', view.title);
    freshnessPill.classList.toggle('agy-hidden', !view.visible);
  };

  /** 本地重绘一次热度指示灯文本（visibilitychange / 每分钟自调度共用）。 */
  const repaintCacheFreshness = (nowMs?: number): void => {
    if (!lastCacheFreshness) return;
    setCacheFreshness(lastCacheFreshness, nowMs);
  };

  /** 刷新上下文百分比胶囊（纯原生 SVG 环形进度圈 + 颜色分级 + 悬浮卡片联动）。 */
  const setContextUsage = (
    usage?: AcpContextUsage | null,
    breakdown?: AcpContextBreakdown | null,
  ): void => {
    const normalized = normalizeAcpContextUsage(usage);
    lastContextUsage = normalized;
    if (breakdown !== undefined) lastContextBreakdown = breakdown;
    else if (!normalized) lastContextBreakdown = null;
    const view = formatContextBadge(normalized);
    const hasUsage = Boolean(normalized);
    const ringTone = !hasUsage
      ? 'muted'
      : view.level === 'danger'
        ? 'red'
        : view.level === 'warn'
          ? 'orange'
          : 'blue';
    contextRingSlot.innerHTML = buildProgressRingSvg(hasUsage ? view.percent : null, ringTone, false);
    contextTextNode.textContent = view.text;
    contextBadge.title = view.tooltip;
    contextBadge.setAttribute('aria-label', view.tooltip);
    contextBadge.dataset.level = view.level;
    contextBadge.dataset.percent = String(view.percent);
    lastContextText = hasUsage ? view.text.replace(/^上下文\s*/, '') : '';
    if (collapsed) syncTriggerSummary();
    if (activePopover === 'context') renderActivePopover();
  };

  /** 刷新缓存命中率胶囊与「Token 用量」悬浮卡片数据。 */
  const setCacheUsage = (
    overview?: AcpUsageOverview | null,
    lastUsage?: AcpUsageLike | null,
  ): void => {
    if (overview !== undefined) lastUsageOverview = overview;
    if (lastUsage !== undefined) lastTurnUsage = lastUsage;
    const hitFromTurn = computeAcpCacheHit(lastTurnUsage);
    const percent =
      lastUsageOverview?.cacheHitRate !== undefined && lastUsageOverview?.cacheHitRate !== null
        ? lastUsageOverview.cacheHitRate
        : hitFromTurn?.percent ?? null;
    const tone = cacheRingTone(percent);
    cacheRingSlot.innerHTML = buildProgressRingSvg(percent, tone, false);
    cacheTextNode.textContent = percent !== null ? '缓存 ' + formatPercent(percent) : '缓存 --';
    cacheBadge.dataset.percent = percent !== null ? String(percent) : '';
    cacheBadge.dataset.level =
      percent === null ? 'normal' : percent >= 80 ? 'good' : percent < 50 ? 'warn' : 'normal';
    const tip =
      percent !== null
        ? '缓存命中 ' + formatPercent(percent) + ' · 点击打开用量统计'
        : '缓存命中暂不可用 · 点击打开用量统计';
    cacheBadge.title = tip;
    cacheBadge.setAttribute('aria-label', tip);
    if (activePopover === 'cache') renderActivePopover();
  };

  let lastAuthState: 'authenticated' | 'unauthenticated' | 'unknown' | undefined;
  /** 刷新状态栏官方剩余额度双环胶囊（支持明显加载动效与多池自动切换）。 */
  const paintQuotaBadge = (): void => {
    const view = formatStatusBarQuota(
      lastQuotaSnapshot,
      selectedModelForQuota || modelSelect.value,
      quotaLoading,
      Date.now(),
      lastAccountLabel,
      lastAuthenticated,
      noAvailableNodesState,
      lastAuthState,
    );
    quotaBadge.dataset.account = noAvailableNodesState
      ? 'no-nodes'
      : lastAccountLabel
        ? 'set'
        : lastAuthenticated || lastAuthState === 'authenticated'
          ? 'signed-in-unnamed'
          : lastAuthState === 'unknown'
            ? 'unknown'
            : 'unset';
    quotaBadge.dataset.loading = quotaLoading ? 'true' : 'false';
    quotaBadge.classList.toggle('is-loading', quotaLoading);
    quotaBadge.setAttribute('aria-busy', quotaLoading ? 'true' : 'false');
    quotaBadge.title = view.tooltip;
    quotaBadge.setAttribute('aria-label', view.tooltip);
    if (noAvailableNodesState) {
      quota5hRing.innerHTML = buildProgressRingSvg(null, 'muted', false);
      quota5hText.textContent = ACP_QUOTA_ACCOUNT_NO_NODE_TEXT;
      quota5hText.dataset.compactText = '';
      quotaWeekText.dataset.compactText = '';
      quotaSep.classList.add('agy-hidden');
      quotaWeekSlot.classList.add('agy-hidden');
    } else if (quotaLoading) {
      quota5hRing.innerHTML = buildProgressRingSvg(null, 'blue', true);
      quota5hText.textContent = '获取额度中…';
      quota5hText.dataset.compactText = '';
      quotaWeekText.dataset.compactText = '';
      quotaSep.classList.add('agy-hidden');
      quotaWeekSlot.classList.add('agy-hidden');
    } else {
      quota5hRing.innerHTML = buildProgressRingSvg(view.fiveHourPercent, view.fiveHourTone, false);
      quota5hText.textContent = view.fiveHourLabel;
      const compact5h = view.fiveHourLabel.replace(/^[A-Za-z]+(?=5h\b)/, '');
      quota5hText.dataset.compactText = compact5h !== view.fiveHourLabel ? compact5h : '';
      quotaSep.classList.remove('agy-hidden');
      quotaWeekSlot.classList.remove('agy-hidden');
      quotaWeekRing.innerHTML = buildProgressRingSvg(view.weeklyPercent, view.weeklyTone, false);
      quotaWeekText.textContent = view.weeklyLabel;
      const compactWeek = view.weeklyLabel.replace(/^[A-Za-z]+(?=周)/, '');
      quotaWeekText.dataset.compactText = compactWeek !== view.weeklyLabel ? compactWeek : '';
    }
  };

  const setQuotaState = (
    quota: OfficialQuotaSnapshot | null | undefined,
    opts: {
      loading?: boolean;
      selectedModel?: string;
      accountLabel?: string;
      authenticated?: boolean;
      authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    } = {},
  ): void => {
    if (quota !== undefined) lastQuotaSnapshot = quota;
    if (typeof opts.loading === 'boolean') quotaLoading = opts.loading;
    if (typeof opts.selectedModel === 'string') selectedModelForQuota = opts.selectedModel;
    if (typeof opts.accountLabel === 'string') {
      lastAccountLabel = opts.accountLabel.trim();
      if (lastAccountLabel) lastAuthenticated = true;
    }
    if (typeof opts.authenticated === 'boolean') lastAuthenticated = opts.authenticated;
    if (opts.authState !== undefined) lastAuthState = opts.authState;
    else if (typeof opts.authenticated === 'boolean') lastAuthState = opts.authenticated ? 'authenticated' : 'unauthenticated';
    paintQuotaBadge();
  };

  /** 同步额度胶囊 tooltip 中的当前账号展示名（空串按已登录态回落到中性文案）。 */
  const setAccountLabel = (
    accountLabel: string,
    authenticated?: boolean,
  ): void => {
    const next = String(accountLabel ?? '').trim();
    lastAccountLabel = next;
    if (typeof authenticated === 'boolean') {
      lastAuthenticated = authenticated;
    } else {
      // 未显式给 authenticated 时按邮箱推断：非空 = 已登录，显式清空 = 未登录。
      lastAuthenticated = Boolean(next);
    }
    paintQuotaBadge();
  };

  collapseButton.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    setCollapsed(!collapsed);
  });

  collapseTrigger.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    setCollapsed(false);
  });

  // 上下文胶囊：桌面鼠标点击打开「用量统计」Tab；触控无悬停设备点击稳定切换上下文卡片。
  contextBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (isTouchLikeInteraction()) {
      togglePopoverForTouch('context');
      return;
    }
    hidePopover();
    hooks.onOpenConsole?.('usage');
  });

  // 缓存命中率胶囊：桌面鼠标点击打开「用量统计」Tab；触控无悬停设备点击稳定切换 Token 用量卡片。
  cacheBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (isTouchLikeInteraction()) {
      togglePopoverForTouch('cache');
      return;
    }
    hidePopover();
    hooks.onOpenConsole?.('usage');
  });

  const renderModelNeedsNodePlaceholder = (): void => {
    const placeholder = createNode(doc, 'option', undefined, ACP_MODEL_NEEDS_NODE_LABEL);
    placeholder.value = '';
    modelSelect.replaceChildren(placeholder);
    modelSelect.disabled = false;
    modelSelect.value = '';
    modelSelect.dataset.noNodes = 'true';
    modelSelect.title = ACP_MODEL_NEEDS_NODE_TOOLTIP;
    modelSelect.setAttribute('aria-label', ACP_MODEL_NEEDS_NODE_TOOLTIP);
  };

  const setNoAvailableNodes = (noNodes: boolean): void => {
    const next = noNodes === true;
    if (next) hideModelMenu();
    noAvailableNodesState = next;
    if (next) {
      renderModelNeedsNodePlaceholder();
    } else if (modelSelect.dataset.noNodes === 'true') {
      modelSelect.dataset.noNodes = 'false';
      renderModelLoadingPlaceholder();
    }
    paintQuotaBadge();
  };

  // 官方额度双环胶囊：**零气泡**。
  // 桌面鼠标点击与手机触屏轻点一律直达额度刷新（顺手收起已展开的上下文 / 缓存卡片），
  // 绝不再被悬浮卡片拦截，也绝不额外发起除刷新以外的任何请求。
  // 零可用节点时改为直达控制台添加节点。
  quotaBadge.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    hidePopover();
    if (noAvailableNodesState) {
      if (hooks.onOpenAddNode) hooks.onOpenAddNode();
      else hooks.onOpenConsole?.('control');
      return;
    }
    hooks.onRefreshQuota?.();
  });

  // 「控制台」开关：已打开时直接关闭；未打开时按上次记忆页签打开（首次默认控制中心）。
  consoleToggleButton.addEventListener('click', (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    hidePopover();
    hooks.onOpenConsole?.();
  });

  const useCustomModelMenu = (() => {
    try {
      const host = doc.defaultView as (Window & {
        __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown; TauriTavern?: unknown;
      }) | null;
      return shouldUseCustomModelMenu(host?.navigator?.userAgent ?? '',
        Boolean(host?.__TAURI__ || host?.__TAURI_INTERNALS__ || host?.TauriTavern));
    } catch {
      return false;
    }
  })();

  let modelMenuEl: HTMLElement | null = null;
  let modelMenuOpen = false;
  let menuDisposed = false;
  let menuItems: HTMLButtonElement[] = [];
  const menuBlocked = () => menuDisposed || collapsed || noAvailableNodesState || modelSelect.disabled ||
    root.classList.contains(ACP_PAUSED_HIDDEN_CLASS) || modelSelect.getAttribute('aria-disabled') === 'true' ||
    root.dataset.route === 'external' || root.dataset.route === 'switching' || root.dataset.route === 'paused';

  const hideModelMenu = (): void => {
    modelMenuOpen = false;
    menuItems = [];
    if (modelMenuEl) {
      modelMenuEl.remove();
      modelMenuEl = null;
    }
    if (useCustomModelMenu) safeSetAttribute(modelSelect, 'aria-expanded', 'false');
  };

  const openModelMenu = (): void => {
    hidePopover();
    hideModelMenu();
    if (menuBlocked()) return;
    const rawOptions = Array.from(
      (modelSelect.options ?? modelSelect.children) as ArrayLike<HTMLOptionElement>,
    );
    if (!rawOptions.some(opt => !opt.disabled)) return;

    const menu = createNode(doc, 'div', 'agy-model-menu');
    menu.id = 'agy-acp-model-menu';
    safeSetAttribute(menu, 'role', 'listbox');
    safeSetAttribute(menu, 'aria-label', ACP_MODEL_SELECT_TOOLTIP);

    for (const opt of rawOptions) {
      const item = createNode(doc, 'button', 'agy-model-menu-item', String(opt.textContent ?? opt.value));
      item.type = 'button';
      item.disabled = Boolean(opt.disabled);
      item.tabIndex = -1;
      if (!item.disabled) menuItems.push(item);
      const nextVal = opt.value;
      const isSelected = opt.value === modelSelect.value;
      safeSetAttribute(item, 'role', 'option');
      safeSetAttribute(item, 'aria-selected', isSelected ? 'true' : 'false');
      item.addEventListener('click', (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (modelMenuEl !== menu) return;
        const valid = !menuBlocked() && !item.disabled && Array.from(modelSelect.options)
          .some(option => option.value === nextVal && !option.disabled);
        hideModelMenu();
        modelSelect.focus?.();
        if (!valid) return;
        if (modelSelect.value !== nextVal) {
          modelSelect.value = nextVal;
          selectedModelForQuota = nextVal;
          paintQuotaBadge();
          hooks.onSelectModel?.(nextVal);
        }
      });
      menu.append(item);
    }

    const rect = typeof modelSelect.getBoundingClientRect === 'function'
      ? modelSelect.getBoundingClientRect()
      : { left: 16, top: 640, width: 174, height: 26, right: 190, bottom: 666 };
    const winH = doc.defaultView?.innerHeight ?? doc.documentElement?.clientHeight ?? 720;
    const winW = doc.defaultView?.innerWidth ?? doc.documentElement?.clientWidth ?? 1280;
    const above = rect.top - 14;
    const below = winH - rect.bottom - 14;
    const down = above < 140 && below > above;
    const space = down ? below : above;
    if (space < 16 || rect.top < 0 || rect.bottom > winH) {
      menuItems = [];
      return;
    }
    const width = Math.min(Math.max(180, rect.width), 320, winW - 16);
    menu.style.width = width + 'px';
    menu.style.left = Math.max(8, Math.min(rect.left, winW - width - 8)) + 'px';
    menu.style.maxHeight = Math.min(320, Math.floor(space)) + 'px';
    menu.style.bottom = down ? 'auto' : (winH - rect.top + 6) + 'px';
    menu.style.top = down ? (rect.bottom + 6) + 'px' : 'auto';

    doc.body?.append(menu);
    modelMenuEl = menu;
    modelMenuOpen = true;
    safeSetAttribute(modelSelect, 'aria-expanded', 'true');
    const current = menuItems.find(item => item.getAttribute('aria-selected') === 'true');
    (current ?? menuItems[0])?.focus?.();
  };

  const onModelMenuDocPointerDown = (event: Event): void => {
    if (!modelMenuOpen) return;
    const target = event.target as Node | null;
    if (target && (modelMenuEl?.contains?.(target) || modelSelect.contains?.(target) || target === modelSelect)) {
      return;
    }
    hideModelMenu();
  };

  const onModelMenuDocKeyDown = (event: Event): void => {
    if (!modelMenuOpen) return;
    const key = (event as KeyboardEvent).key;
    const index = menuItems.indexOf(event.target as HTMLButtonElement);
    if (index < 0 && key !== 'Escape' && key !== 'Tab') return;
    const last = menuItems.length - 1;
    let next = index;
    switch (key) {
      case 'ArrowUp': next = Math.max(0, index - 1); break;
      case 'ArrowDown': next = Math.min(last, index + 1); break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'Enter': case ' ': menuItems[index]?.click(); break;
      case 'Tab': case 'Escape':
        hideModelMenu();
        modelSelect.focus?.();
        break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next !== index) menuItems[next]?.focus?.();
  };

  const onViewportChange = (event: Event) => {
    if (modelMenuEl && event.target !== modelMenuEl) hideModelMenu();
  };
  if (useCustomModelMenu) {
    safeSetAttribute(modelSelect, 'aria-controls', 'agy-acp-model-menu');
    safeSetAttribute(modelSelect, 'aria-expanded', 'false');
    doc.defaultView?.addEventListener('resize', onViewportChange);
    doc.defaultView?.addEventListener('scroll', onViewportChange, true);
    doc.addEventListener('mousedown', onModelMenuDocPointerDown);
    doc.addEventListener('keydown', onModelMenuDocKeyDown);
    modelSelect.addEventListener('mousedown', (event: Event) => {
      if (noAvailableNodesState || modelSelect.disabled) return;
      if (root.dataset.route === 'external' || root.dataset.route === 'switching') return;
      event.preventDefault();
      event.stopPropagation();
      if (modelMenuOpen) hideModelMenu();
      else openModelMenu();
    });
    modelSelect.addEventListener('keydown', (event: Event) => {
      const key = (event as KeyboardEvent).key;
      if (key === 'Enter' || key === ' ' || key === 'ArrowUp' || key === 'ArrowDown') {
        if (noAvailableNodesState || modelSelect.disabled) return;
        if (root.dataset.route === 'external' || root.dataset.route === 'switching') return;
        event.preventDefault();
        if (modelMenuOpen) hideModelMenu();
        else openModelMenu();
      }
    });
  }

  freshSessionButton.addEventListener('click', () => hooks.onFreshSession?.());
  modelSelect.addEventListener('click', (event: Event) => {
    if (!noAvailableNodesState) return;
    event.preventDefault();
    event.stopPropagation();
    if (hooks.onOpenAddNode) hooks.onOpenAddNode();
    else hooks.onOpenConsole?.('control');
  });
  modelSelect.addEventListener('change', () => {
    if (noAvailableNodesState) {
      if (hooks.onOpenAddNode) hooks.onOpenAddNode();
      else hooks.onOpenConsole?.('control');
      return;
    }
    selectedModelForQuota = modelSelect.value;
    paintQuotaBadge();
    hooks.onSelectModel?.(modelSelect.value);
  });

  setContextUsage(null, null);
  setCacheUsage(null, null);
  paintQuotaBadge();
  setFreshSessionArmed(false);
  // 首屏先按默认（sticky / 无提醒 / 无热度样本）收口，绝不留任何半初始化外观；
  // 随后 HELLO 一到就由 setSessionPolicy / setSessionRefreshHint /
  // setCacheFreshness 覆盖成服务端真实状态。
  setSessionPolicy('sticky');
  setSessionRefreshHint(null);
  setCacheFreshness(null);
  setCollapsed(false);
  renderModelLoadingPlaceholder();
  // 首个自愈信号：bootAcpMode 在调用方把 root 插进挂载位之后会立即调用一次
  // ensureMounted()，届时才真正开始观察展开态父容器（绝不观察自身插入动作）。

  /**
   * 统一自愈入口（O(1) 检查，已挂载时零 DOM 写操作）。
   *
   * - 收起态：胶囊必须连接且位于可见 `.qr--buttons` 或 `#agy-acp-fallback-bar`；
   * - 展开态：状态栏根节点必须仍连接在文档中，否则原位插回 `#send_form` 之前。
   */
  const ensureMounted = (): void => {
    if (collapsed) {
      healCollapsedTrigger();
      return;
    }
    if (isNodeConnected(doc, root)) mountedOnce = true;
    reattachStatusBar();
    if (!hostObserver && mountedOnce) startHostObserver();
  };

  return {
    root,
    badge,
    contextBadge: contextBadge as unknown as HTMLElement,
    cacheBadge: cacheBadge as unknown as HTMLElement,
    quotaBadge: quotaBadge as unknown as HTMLElement,
    modelSelect,
    freshSessionButton,
    statelessBadge,
    freshnessPill,
    consoleToggleButton,
    collapseButton,
    collapseTrigger,
    popoverPortal,
    setPresentation: ({
      label,
      status,
      title = label,
      busy = false,
      route = 'bridge',
      clickable = false,
    }) => {
      root.dataset.route = route;
      badge.textContent = label;
      badge.title = title;
      currentStatusCode = status;
      badge.dataset.acpStatus = status;
      badge.disabled = !clickable;
      safeSetAttribute(badge, 'aria-busy', String(busy));
      live.textContent = title;
      const blockControls = busy || route === 'external' || route === 'switching' || route === 'paused';
      for (const control of exclusive) safeSetAttribute(control, 'aria-disabled', String(blockControls));
      if (blockControls) {
        hidePopover();
        hideModelMenu();
      }
      if (collapsed) syncTriggerSummary();
    },
    setStatusText: (text: string, route = 'bridge') => {
      root.dataset.route = route;
      const external = route === 'external';
      const busy = route === 'switching';
      const label = external ? '切回 ACP' : busy ? '切回中…' :
        route === 'unknown' ? '检测中' : route === 'paused' ? '已暂停' : ACP_MODE_BADGE_TEXT;
      if (badge.textContent !== label) badge.textContent = label;
      badge.disabled = !external;
      badge.setAttribute('aria-busy', String(busy));
      const announcement = route === 'bridge' ? text : label;
      if (live.textContent !== announcement) live.textContent = announcement;
      if (external || busy || route === 'paused') { hidePopover(); hideModelMenu(); }
      for (const control of exclusive) control.setAttribute('aria-disabled', String(external || busy));
      currentStatusCode =
        text === ACP_STATUS_TEXT.generating
          ? 'generating'
          : text === ACP_STATUS_TEXT.connected
            ? 'connected'
            : 'ready';
      badge.dataset.acpStatus = route === 'bridge' ? currentStatusCode : route;
      badge.title = route === 'bridge' ? text + ' · ' + ACP_MODE_BADGE_TOOLTIP : label;
      if (collapsed) syncTriggerSummary();
    },
    setContextUsage,
    setCacheUsage,
    setQuotaState,
    setAccountLabel,
    setNoAvailableNodes,
    closeModelMenu: hideModelMenu,
    setModelOptions: (
      models: ReadonlyArray<{ id: string; label: string }>,
      selected = '',
    ) => {
      hideModelMenu();
      const wanted = String(selected ?? '').trim();
      const seen = new Set<string>();
      const options: Array<{ value: string; label: string }> = [];
      for (const model of models ?? []) {
        const id = String(model?.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        options.push({ value: id, label: String(model?.label ?? '').trim() || id });
      }
      if (options.length === 0) {
        if (noAvailableNodesState) {
          renderModelNeedsNodePlaceholder();
        } else {
          renderModelLoadingPlaceholder();
        }
        return;
      }
      modelSelect.dataset.noNodes = 'false';
      modelSelect.replaceChildren(
        ...options.map((option) => {
          const node = createNode(doc, 'option', undefined, option.label);
          node.value = option.value;
          return node;
        }),
      );
      modelSelect.disabled = false;
      modelSelect.title = ACP_MODEL_SELECT_TOOLTIP;
      modelSelect.setAttribute('aria-label', ACP_MODEL_SELECT_TOOLTIP);
      modelSelect.value = seen.has(wanted) ? wanted : options[0]!.value;
      selectedModelForQuota = modelSelect.value;
      paintQuotaBadge();
    },
    setModelUnavailable: (options = {}) => {
      hideModelMenu();
      if (noAvailableNodesState) {
        renderModelNeedsNodePlaceholder();
        selectedModelForQuota = '';
        paintQuotaBadge();
        return;
      }
      const savedModel = String(options?.selectedModel ?? '').trim();
      const reason = String(options?.reason ?? '').trim();
      // 有已保存值：保留真实模型 ID，只在文案上标注暂不可用（绝不伪造空值档位）。
      const placeholder = savedModel
        ? createNode(
            doc,
            'option',
            undefined,
            savedModel + ACP_MODEL_UNAVAILABLE_SUFFIX,
          )
        : createNode(doc, 'option', undefined, ACP_MODEL_UNAVAILABLE_LABEL);
      placeholder.value = savedModel;
      // 没有真实可选模型：占位项禁用且不可交互，但**绝不停留在加载文案**。
      placeholder.disabled = !savedModel;
      modelSelect.dataset.noNodes = 'false';
      modelSelect.replaceChildren(placeholder);
      modelSelect.disabled = true;
      modelSelect.value = savedModel;
      modelSelect.title = reason || ACP_MODEL_UNAVAILABLE_TOOLTIP;
      selectedModelForQuota = savedModel;
      paintQuotaBadge();
    },
    setFreshSessionState,
    setFreshSessionArmed,
    setSessionRefreshHint,
    setSessionPolicy,
    setAutoRefreshStatus,
    setCacheFreshness,
    repaintCacheFreshness,
    setCollapsed,
    setPausedHidden,
    ensureMounted,
    cleanup: () => {
      hideModelMenu();
      if (useCustomModelMenu) {
        menuDisposed = true;
        doc.defaultView?.removeEventListener('resize', onViewportChange);
        doc.defaultView?.removeEventListener('scroll', onViewportChange, true);
        doc.removeEventListener('mousedown', onModelMenuDocPointerDown);
        doc.removeEventListener('keydown', onModelMenuDocKeyDown);
      }
      hidePopover();
      // 暂停态类名必须一并摘除，避免热重载后状态栏被永久隐藏。
      root.classList.remove(ACP_PAUSED_HIDDEN_CLASS);
      doc.removeEventListener('keydown', onPopoverDocKeyDown);
      doc.removeEventListener('pointerdown', onPopoverDocDismiss);
      doc.removeEventListener('click', onPopoverDocDismiss);
      for (const badge of [contextBadge, cacheBadge]) {
        badge.removeEventListener('pointerdown', onBadgePointerDown);
      }
      popoverPortal.remove();
      stopQrObserver();
      stopHostObserver();
      collapseTrigger.remove();
      doc.getElementById(ACP_FALLBACK_BAR_ID)?.remove();
      root.remove();
    },
  };
}
